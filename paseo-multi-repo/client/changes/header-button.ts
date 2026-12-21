import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { openWorkspacePluginPanel, type WorkspaceLayoutPanelClientHost } from "../panel-navigation";
import { listMultiRepoWorkspacesRpc } from "../../shared/rpc";
import { resolveWorkspacePlanningPhase } from "../../shared/schema";

type HeaderButtonHost = Pick<PluginClientContext, "paseo" | "rpc" | "addHeaderButton"> &
  WorkspaceLayoutPanelClientHost;

const BATCH_DEBOUNCE_MS = 180;

/**
 * 观察客户端活跃工作区列表，仅为「多项目工作区」动态注册/移除头部 `Changes` 或规划态 `规划进度` 快捷按钮。
 */
export function registerMultiRepoHeaderButtons(
  client: HeaderButtonHost,
  panelId: string,
  planningPanelId?: string,
): () => void {
  const buttons = new Map<string, PluginButtonRegistration>();
  const planningButtons = new Map<string, PluginButtonRegistration>();
  const knownIds = new Set([] as string[]);
  const pendingIds = new Set([] as string[]);
  const lifetime = new AbortController();

  let batchTimer: NodeJS.Timeout | number | null = null;
  let inFlight = false;
  let flushAgain = false;

  const ensureButton = (workspaceId: string) => {
    if (lifetime.signal.aborted || buttons.has(workspaceId)) return;
    const registration = client.addHeaderButton({
      id: "multi-repo-changes-shortcut",
      workspaceId,
      button: {
        title: "打开多仓 Changes / Diff 面板（支持 Next/Previous repo 快捷切仓）",
        icon: "GitCompare",
        label: "Changes",
        behavior: {
          kind: "action",
          onPress: () => {
            openWorkspacePluginPanel(client, panelId, {
              workspaceId,
              location: "workspace",
            });
          },
        },
      },
    });
    buttons.set(workspaceId, registration);
  };

  const ensurePlanningButton = (workspaceId: string) => {
    if (lifetime.signal.aborted || !planningPanelId || planningButtons.has(workspaceId)) return;
    const registration = client.addHeaderButton({
      id: "multi-repo-planning-shortcut",
      workspaceId,
      button: {
        title: "打开 AI 规划与建仓进度面板",
        icon: "Bot",
        label: "规划进度",
        behavior: {
          kind: "action",
          onPress: () => {
            openWorkspacePluginPanel(client, planningPanelId, {
              workspaceId,
              location: "workspace",
            });
          },
        },
      },
    });
    planningButtons.set(workspaceId, registration);
  };

  const dropButton = (workspaceId: string) => {
    const reg = buttons.get(workspaceId);
    if (reg) {
      reg.remove();
      buttons.delete(workspaceId);
    }
    const planReg = planningButtons.get(workspaceId);
    if (planReg) {
      planReg.remove();
      planningButtons.delete(workspaceId);
    }
  };

  const forgetWorkspace = (workspaceId: string) => {
    knownIds.delete(workspaceId);
    pendingIds.delete(workspaceId);
    dropButton(workspaceId);
  };

  const flushPending = async () => {
    if (lifetime.signal.aborted || pendingIds.size === 0) return;
    if (inFlight) {
      flushAgain = true;
      return;
    }
    const batch = [...pendingIds].filter((id) => knownIds.has(id));
    pendingIds.clear();
    if (batch.length === 0) return;

    inFlight = true;
    try {
      const result = await client.rpc(listMultiRepoWorkspacesRpc, { workspaceIds: batch });
      if (lifetime.signal.aborted) return;
      const multiRepoById = new Map(result.workspaces.map((item) => [item.workspaceId, item.meta]));
      for (const id of batch) {
        if (!knownIds.has(id)) continue;
        const meta = multiRepoById.get(id);
        if (!meta) {
          dropButton(id);
          continue;
        }
        const phase = resolveWorkspacePlanningPhase(meta);
        if (phase !== "ready" && planningPanelId) {
          const changesReg = buttons.get(id);
          if (changesReg) {
            changesReg.remove();
            buttons.delete(id);
          }
          ensurePlanningButton(id);
        } else {
          const planReg = planningButtons.get(id);
          if (planReg) {
            planReg.remove();
            planningButtons.delete(id);
          }
          ensureButton(id);
        }
      }
    } catch (err) {
      if (!lifetime.signal.aborted) {
        console.warn("[paseo-multi-repo] 检测多仓工作区头部按钮失败:", err);
      }
    } finally {
      inFlight = false;
      if (flushAgain && !lifetime.signal.aborted) {
        flushAgain = false;
        void flushPending();
      }
    }
  };

  const scheduleCheck = (workspaceId: string) => {
    knownIds.add(workspaceId);
    pendingIds.add(workspaceId);
    if (batchTimer !== null) return;
    batchTimer = setTimeout(() => {
      batchTimer = null;
      void flushPending();
    }, BATCH_DEBOUNCE_MS);
  };

  void client.paseo.workspaces
    .list({ subscribe: {} })
    .then(({ subscription }) => {
      if (lifetime.signal.aborted) {
        void subscription.release();
        return;
      }
      const stop = subscription.subscribe({
        snapshot: ({ entries }) => {
          const nextIds = new Set(entries.map((ws) => ws.id));
          for (const existingId of [...knownIds]) {
            if (!nextIds.has(existingId)) {
              forgetWorkspace(existingId);
            }
          }
          for (const id of nextIds) {
            scheduleCheck(id);
          }
        },
        update: (message) => {
          if (message.type !== "workspace_update") return;
          const payload = message.payload;
          if (payload.kind === "upsert") {
            scheduleCheck(payload.workspace.id);
          } else {
            forgetWorkspace(payload.id);
          }
        },
      });
      lifetime.signal.addEventListener("abort", () => {
        stop();
        void subscription.release();
      });
    })
    .catch((err) => {
      if (!lifetime.signal.aborted) {
        console.warn("[paseo-multi-repo] 订阅工作区列表以挂载头部按钮失败:", err);
      }
    });

  return () => {
    lifetime.abort();
    if (batchTimer !== null) {
      clearTimeout(batchTimer);
      batchTimer = null;
    }
    for (const workspaceId of new Set([...buttons.keys(), ...planningButtons.keys()])) {
      dropButton(workspaceId);
    }
    knownIds.clear();
    pendingIds.clear();
  };
}
