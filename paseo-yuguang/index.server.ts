import {
  defineAgentTool,
  type AgentToolDefinition,
  type PluginServerContext,
  type PluginSettingsState,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  configureBindingRpc,
  getReadOnlySummaryRpc,
  getStateRpc,
  listSourcesRpc,
  publishSourceSnapshotRpc,
  queryMattersRpc,
  revokeAuthorizationRpc,
  summaryStreamSubscription,
  switchEngineRpc,
  syncHostSessionsRpc,
  yuguangSettings,
  yuguangSettingsSchema,
} from "./shared/contracts.ts";
import {
  YUGUANG_PLUGIN_ID,
  type AssistantScope,
  type HostAgentSummary,
  type HostPendingPermission,
  type HostWorkspaceSummary,
} from "./shared/identity.ts";
import {
  PROJECTION_CONTRACT_MINOR,
  PROJECTION_CONTRACT_VERSION,
} from "./shared/projection.ts";
import { createCoreAdapter, resolveCoreHome } from "./server/core-adapter.ts";
import type { PaseoHostReader } from "./server/paseo-session-source.ts";
import { YuguangService, type YuguangServiceOptions } from "./server/yuguang-service.ts";

export interface YuguangServerOverrides extends YuguangServiceOptions {
  readonly service?: YuguangService;
}

export interface YuguangServerInstance {
  readonly service: YuguangService;
  readonly dispose: () => Promise<void>;
}

const MAX_HOST_LIST_PAGES = 50;

interface LoosePendingPermissionLike {
  readonly id?: string;
  readonly title?: string | null;
  readonly name?: string;
  readonly kind?: string;
}

interface LoosePaseoAgentLike {
  readonly id?: string;
  readonly workspaceId?: string | null;
  readonly parentAgentId?: string | null;
  readonly provider?: string;
  readonly status?: "initializing" | "idle" | "running" | "error" | "closed";
  readonly title?: string | null;
  readonly cwd?: string;
  readonly background?: boolean;
  readonly archivedAt?: string | null;
  readonly requiresAttention?: boolean;
  readonly attentionReason?: "finished" | "error" | "permission" | null;
  readonly pendingPermissions?: readonly LoosePendingPermissionLike[];
  readonly activeTurn?: {
    readonly turnId?: string;
    readonly startedAt?: string | null;
  } | null;
  readonly lastActivityAt?: string;
  readonly updatedAt?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

interface LoosePaseoWorkspaceLike {
  readonly id?: string;
  readonly projectId?: string;
  readonly workspaceDirectory?: string;
  readonly directory?: string;
  readonly projectRootPath?: string;
  readonly name?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

interface LoosePaseoApiLike {
  readonly hosts?: {
    readonly list?: () => Promise<{
      readonly self?: { readonly serverId?: string; readonly label?: string };
    }>;
  };
  readonly agents?: {
    readonly list?: (options?: {
      readonly page?: { readonly cursor?: string; readonly limit?: number };
    }) => Promise<{
      readonly entries?: ReadonlyArray<{ readonly agent?: LoosePaseoAgentLike }>;
      readonly pageInfo?: { readonly hasMore?: boolean; readonly nextCursor?: string | null };
    }>;
  };
  readonly workspaces?: {
    readonly list?: (options?: {
      readonly page?: { readonly cursor?: string; readonly limit?: number };
    }) => Promise<{
      readonly entries?: ReadonlyArray<LoosePaseoWorkspaceLike>;
      readonly pageInfo?: { readonly hasMore?: boolean; readonly nextCursor?: string | null };
    }>;
  };
}

function extractPendingPermissions(
  raw: readonly LoosePendingPermissionLike[] | undefined,
): HostPendingPermission[] {
  if (!Array.isArray(raw)) return [];
  const out: HostPendingPermission[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) continue;
    out.push({
      id,
      ...(item.title !== undefined ? { title: item.title } : {}),
      ...(typeof item.name === "string" ? { name: item.name } : {}),
      ...(typeof item.kind === "string" ? { kind: item.kind } : {}),
    });
  }
  return out;
}

function createHostReaderFromPaseo(
  getPaseo: () => LoosePaseoApiLike | null,
): PaseoHostReader {
  let cachedServerId: string | null = null;

  const resolveTrustedHostId = async (): Promise<string> => {
    const api = getPaseo();
    if (!api?.hosts?.list) {
      throw new Error("当前宿主未暴露 hosts.list() 可信身份接口");
    }
    const dir = await api.hosts.list();
    const serverId = typeof dir?.self?.serverId === "string" ? dir.self.serverId.trim() : "";
    if (!serverId) {
      throw new Error("宿主 hosts.list() 返回空 self.serverId");
    }
    cachedServerId = serverId;
    return serverId;
  };

  return {
    resolveTrustedHostId,

    async listAgents(): Promise<readonly HostAgentSummary[]> {
      const api = getPaseo();
      if (!api?.agents?.list) {
        throw new Error("当前宿主未暴露 agents.list 只读接口");
      }
      const hostId = cachedServerId ?? (await resolveTrustedHostId());
      const collected: HostAgentSummary[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      let completed = false;

      for (let pageIndex = 0; pageIndex < MAX_HOST_LIST_PAGES; pageIndex += 1) {
        const res = await api.agents.list({
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
        });
        for (const entry of res.entries ?? []) {
          const a = entry.agent;
          if (!a?.id) continue;
          const pendingPerms = extractPendingPermissions(a.pendingPermissions);
          const activeTurnId =
            typeof a.activeTurn?.turnId === "string" ? a.activeTurn.turnId.trim() : "";
          const activeTurn = activeTurnId
            ? {
                turnId: activeTurnId,
                startedAt:
                  typeof a.activeTurn?.startedAt === "string" ? a.activeTurn.startedAt : null,
              }
            : null;
          collected.push({
            id: a.id,
            hostId,
            workspaceId: a.workspaceId ?? null,
            parentAgentId: a.parentAgentId ?? null,
            provider: a.provider?.trim() || "unknown",
            status: a.status ?? "idle",
            title: a.title ?? null,
            cwd: a.cwd,
            background: a.background,
            archivedAt: a.archivedAt ?? null,
            requiresAttention: a.requiresAttention,
            attentionReason: a.attentionReason ?? null,
            pendingPermissionsCount: Array.isArray(a.pendingPermissions)
              ? a.pendingPermissions.length
              : 0,
            ...(pendingPerms.length > 0 ? { pendingPermissions: pendingPerms } : {}),
            ...(activeTurn ? { activeTurn } : {}),
            lastActivityAt: a.lastActivityAt,
            updatedAt: a.updatedAt,
            labels: a.labels ? { ...a.labels } : undefined,
            metadata: a.metadata ? { ...a.metadata } : undefined,
          });
        }
        const hasMore = res.pageInfo?.hasMore === true;
        const nextCursor = res.pageInfo?.nextCursor ?? undefined;
        if (!hasMore) {
          completed = true;
          break;
        }
        // S11/QA-14: hasMore=true 但游标缺失或重复 -> 必须显式报错降级，绝不静默截断伪造可信零值
        if (!nextCursor || seenCursors.has(nextCursor)) {
          throw new Error("宿主 agents.list 分页游标异常中断，拒绝视为完整零值");
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }

      if (!completed) {
        throw new Error(`宿主 agents.list 超过 ${MAX_HOST_LIST_PAGES} 页上限未读完，拒绝视为完整零值`);
      }
      return collected;
    },

    async listWorkspaces(): Promise<readonly HostWorkspaceSummary[]> {
      const api = getPaseo();
      // QA-15B: 缺失 workspaces.list 无法核验 Bot/RD 工作区边界，必须报错降级而非静默返回 []
      if (!api?.workspaces?.list) {
        throw new Error("当前宿主未暴露 workspaces.list 只读接口，无法核验工作区准入边界");
      }
      const hostId = cachedServerId ?? (await resolveTrustedHostId());
      const collected: HostWorkspaceSummary[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      let completed = false;

      for (let pageIndex = 0; pageIndex < MAX_HOST_LIST_PAGES; pageIndex += 1) {
        const res = await api.workspaces.list({
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
        });
        for (const ws of res.entries ?? []) {
          if (!ws?.id) continue;
          // QA-07/A03: 严格按锁定 SDK WorkspaceDescriptorPayload.workspaceDirectory 为主，兼容 directory
          const resolvedDir = ws.workspaceDirectory ?? ws.directory;
          collected.push({
            id: ws.id,
            hostId,
            projectId: ws.projectId,
            workspaceDirectory: resolvedDir,
            directory: resolvedDir,
            projectRootPath: ws.projectRootPath,
            name: ws.name ?? null,
            metadata: ws.metadata ? { ...ws.metadata } : undefined,
          });
        }
        const hasMore = res.pageInfo?.hasMore === true;
        const nextCursor = res.pageInfo?.nextCursor ?? undefined;
        if (!hasMore) {
          completed = true;
          break;
        }
        if (!nextCursor || seenCursors.has(nextCursor)) {
          throw new Error("宿主 workspaces.list 分页游标异常中断，拒绝视为完整目录");
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }

      if (!completed) {
        throw new Error(`宿主 workspaces.list 超过 ${MAX_HOST_LIST_PAGES} 页上限未读完，拒绝视为完整目录`);
      }
      return collected;
    },
  };
}

function parseSettingsState(
  state: PluginSettingsState<typeof yuguangSettingsSchema>,
):
  | { readonly ok: true; readonly data: ReturnType<typeof yuguangSettingsSchema.parse> }
  | { readonly ok: false; readonly reason: string } {
  if (state.status !== "ready") {
    const errDetail =
      "error" in state && typeof state.error === "string" && state.error.trim()
        ? `：${state.error.trim()}`
        : "";
    return {
      ok: false,
      reason: `status=${state.status}${errDetail}`,
    };
  }
  const parsed = yuguangSettingsSchema.safeParse(state.values);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const path = firstIssue?.path?.join(".") || "values";
    return {
      ok: false,
      reason: `schema 校验失败（${path}: ${firstIssue?.message ?? "invalid"}）`,
    };
  }
  return { ok: true, data: parsed.data };
}

/**
 * 余光统一个人助理 Paseo 插件服务端装配入口。
 * - 使用锁定 @getpaseo/plugin@0.19.1 真实扩展点：registerSettings / addHook / defineAgentTool / handle(RPC + Subscription)
 * - 只读查询沿用原授权；仅已迁移并通过校验的办理引擎可在原会话排队一次固定只读续办
 */
export function createYuguangServer(
  server: PluginServerContext,
  overrides: YuguangServerOverrides = {},
): YuguangServerInstance {
  const coreHome = overrides.coreHome ?? resolveCoreHome();
  const service =
    overrides.service ??
    new YuguangService({
      ...overrides,
      coreHome,
      requireSettingsInit: true,
    });
  const core = createCoreAdapter(coreHome, service);
  const now = overrides.now ?? (() => Date.now());
  let cachedPaseo: LoosePaseoApiLike | null = null;
  let disposed = false;
  const activeSubClosers = new Set<() => void>();

  const observePaseo = (paseo: unknown) => {
    if (paseo && typeof paseo === "object") {
      const next = paseo as LoosePaseoApiLike;
      if (cachedPaseo !== next) {
        cachedPaseo = next;
        service.setHostReader(createHostReaderFromPaseo(() => cachedPaseo));
      }
    }
  };

  // F04: 每次挂载均绑定完整授权作用域 (hostId, userScope, assistantId, engineId, authGeneration)，旧工具跨代次/同 ID 重绑一律拒绝
  const createScopedQueryTool = (mountedScope: AssistantScope): AgentToolDefinition =>
    defineAgentTool({
      name: "yuguang_query_matters",
      title: "余光只读事项查询",
      description:
        "查询当前绑定个人助理作用域下的统一只读事项投影与来源健康状态（与侧栏/提醒摘要严格同源，无写操作）。",
      input: z.object({}),
      execute: async (_input, context) => {
        observePaseo(context.paseo);
        if (!service.isToolScopeStillValid(mountedScope, context.agent.id)) {
          const deniedProjection = {
            contractVersion: PROJECTION_CONTRACT_VERSION,
            contractMinor: PROJECTION_CONTRACT_MINOR,
            pluginId: YUGUANG_PLUGIN_ID,
            readOnlyMode: true as const,
            availability: "unauthorized" as const,
            trustworthyZero: false,
            degradedReasons: ["stale_tool_scope_or_authorization_changed"],
            scope: null,
            engineId: service.getState().activeEngineId,
            updatedAt: new Date(now()).toISOString(),
            duty: {
              state: "unknown" as const,
              listening: false,
              verified: false,
              lastReceiveAt: null,
              lastApprovalAt: null,
              scopeLabel: null,
            },
            counts: {
              waitingDecision: 0,
              inProgress: 0,
              todoTotal: 0,
              discoveryCount: 0,
              doneCount: 0,
            },
            waitingDecision: [],
            inProgress: [],
            discoveries: [],
            sources: [],
            ignoredOrdinaryChatCount: 0,
            deduplicatedEventCount: 0,
            outOfOrderDroppedCount: 0,
            replacesNativeTaskCounts: false as const,
            replacesApprovalCounts: false as const,
          };
          return {
            isError: true,
            text: "当前工具授权已失效、已撤权或已切换作用域，拒绝跨授权域读取。",
            structuredContent: deniedProjection,
          };
        }

        const projection = await service.queryMatters({
          hostId: mountedScope.hostId,
          userScope: mountedScope.userScope,
          assistantId: mountedScope.assistantId,
        });
        const text = [
          `状态：${projection.availability}`,
          `待决定：${projection.counts.waitingDecision}，进行中：${projection.counts.inProgress}，新发现（不计待办）：${projection.counts.discoveryCount}`,
          projection.degradedReasons.length > 0
            ? `降级说明：${projection.degradedReasons.join("; ")}`
            : "来源状态：正常",
        ].join(" | ");
        return {
          text,
          structuredContent: projection,
        };
      },
    });

  // 1. 宿主设置注册（默认停用 enabled=false；R11 显式区分 pending/invalid/ready，绝不忽略读取失败或退回 default 域）
  const settingsHandle = server.registerSettings(yuguangSettings);
  let receivedSettingsUpdate = false;
  const settingsInitPromise = settingsHandle
    .read()
    .then((state) => {
      if (disposed || receivedSettingsUpdate) return;
      const parsed = parseSettingsState(state);
      if (parsed.ok) {
        service.applySettings(
          overrides.staleTtlMs !== undefined
            ? { ...parsed.data, staleTtlMs: overrides.staleTtlMs }
            : parsed.data,
          { fromStartupRead: true },
        );
        core.updateSettings(parsed.data);
      } else {
        service.markSettingsInvalid(`宿主初始设置未就绪或校验失败（${parsed.reason}）`);
      }
    })
    .catch((err) => {
      if (disposed || receivedSettingsUpdate) return;
      const msg = err instanceof Error ? err.message : String(err);
      service.markSettingsInvalid(`宿主初始设置读取失败：${msg}`);
    });
  service.attachSettingsInitPromise(settingsInitPromise);

  const removeSettingsSub = settingsHandle.subscribe((state) => {
    if (disposed) return;
    receivedSettingsUpdate = true;
    const parsed = parseSettingsState(state);
    if (parsed.ok) {
      service.applySettings(parsed.data, { fromStartupRead: false });
      core.updateSettings(parsed.data);
    } else {
      // RD03-B4: 启动前保持 fail-closed，运行期已 ready 时拒收坏更新并保留上次合法绑定与缓存
      core.updateSettings();
      service.handleInvalidSettingsUpdate(`宿主设置更新无效（${parsed.reason}）`);
    }
  });

  const preparePaseo = (paseo: unknown) => {
    observePaseo(paseo);
    return core.prepare(settingsInitPromise);
  };

  // 2. 锁定 SDK 生命周期 Hook：只读观察 + 仅对完整通过资格校验的已绑定个人助理挂载作用域绑定只读工具
  const currentHostId = () => service.getState().hostId;
  const nowIso = () => new Date(now()).toISOString();

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    observePaseo(paseo);
    service.observeHook({
      eventName: "agent.open.before",
      hostId: currentHostId(),
      agentId: request.agentId,
      workspaceId: request.workspaceId,
      provider: request.provider,
      title: request.title,
      metadata: request.metadata,
      labels: request.labels,
      observedAt: nowIso(),
    });

    if (!request.background && request.purpose === "interactive") {
      // S02/QA-08 + F01 + F04: 仅在身份完整通过资格校验为 bound 且请求本身合规时挂载作用域绑定工具
      const mountedScope = service.resolveBoundToolScope({
        agentId: request.agentId,
        workspaceId: request.workspaceId,
        provider: request.provider,
        cwd: request.cwd,
        background: request.background,
        purpose: request.purpose,
        labels: request.labels,
        metadata: request.metadata,
      });
      if (mountedScope) {
        service.recordInteractiveSessionOpen(request.agentId, true, mountedScope.authGeneration);
        const existingTools = Array.isArray(request.tools) ? request.tools : [];
        const scopedTool = createScopedQueryTool(mountedScope);
        const withoutOld = existingTools.filter((t) => t.name !== scopedTool.name);
        return {
          ...request,
          tools: [...withoutOld, scopedTool],
        };
      }
      service.recordInteractiveSessionOpen(request.agentId, false, null);
    }
    return undefined;
  });

  const removeCreateHook = server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    await preparePaseo(paseo);
    service.observeHook({
      eventName: "agent.create.after",
      hostId: currentHostId(),
      agentId: agent.id,
      workspaceId: agent.workspaceId,
      parentAgentId: agent.parentAgentId,
      provider: agent.provider,
      title: agent.title,
      metadata: agent.metadata,
      observedAt: nowIso(),
    });
  });

  const removeTurnBeforeHook = server.addHook(
    "agent.turn.before",
    async (payload, context) => {
      const { agent, turnId } = payload;
      await preparePaseo(context.paseo);
      const daily = await core.forEvent(context, agent.id, { hookName: "agent.turn.before", turnId });
      if (daily) await daily.runtime.onTurnBefore(payload, daily.context);
      service.observeHook({
        eventName: "agent.turn.before",
        hostId: currentHostId(),
        agentId: agent.id,
        workspaceId: agent.workspaceId,
        parentAgentId: agent.parentAgentId,
        provider: agent.provider,
        title: agent.title,
        turnId,
        metadata: agent.metadata,
        observedAt: nowIso(),
      });
    },
  );

  const removeTurnAfterHook = server.addHook(
    "agent.turn.after",
    async (payload, context) => {
      const { agent, turnId, outcome } = payload;
      await preparePaseo(context.paseo);
      const daily = await core.forEvent(context, agent.id, { hookName: "agent.turn.after", turnId });
      if (daily) await daily.runtime.onTurnAfter(payload, daily.context);
      service.observeHook({
        eventName: "agent.turn.after",
        hostId: currentHostId(),
        agentId: agent.id,
        workspaceId: agent.workspaceId,
        parentAgentId: agent.parentAgentId,
        provider: agent.provider,
        title: agent.title,
        turnId,
        turnOutcome: outcome.kind,
        metadata: agent.metadata,
        observedAt: nowIso(),
      });
    },
  );

  const removePermBeforeHook = server.addHook(
    "agent.permission.before",
    async (payload, context) => {
      const { agent, request } = payload;
      await preparePaseo(context.paseo);
      const daily = await core.forEvent(context, agent.id);
      if (daily) await daily.runtime.onPermissionBefore(payload, daily.context);
      service.observeHook({
        eventName: "agent.permission.before",
        hostId: currentHostId(),
        agentId: agent.id,
        workspaceId: agent.workspaceId,
        parentAgentId: agent.parentAgentId,
        provider: agent.provider,
        title: agent.title,
        permissionRequestId: request.id,
        permissionTitle: request.title,
        permissionKind: typeof request.kind === "string" ? request.kind : null,
        permissionName: typeof request.name === "string" ? request.name : null,
        metadata: agent.metadata,
        observedAt: nowIso(),
      });
    },
  );

  const removePermAfterHook = server.addHook(
    "agent.permission.after",
    async (payload, context) => {
      const { agent, requestId } = payload;
      await preparePaseo(context.paseo);
      const daily = await core.forEvent(context, agent.id);
      if (daily) await daily.runtime.onPermissionAfter(payload, daily.context);
      service.observeHook({
        eventName: "agent.permission.after",
        hostId: currentHostId(),
        agentId: agent.id,
        workspaceId: agent.workspaceId,
        parentAgentId: agent.parentAgentId,
        provider: agent.provider,
        title: agent.title,
        permissionRequestId: requestId,
        metadata: agent.metadata,
        observedAt: nowIso(),
      });
    },
  );

  const removeCloseHook = server.addHook("agent.close.after", async (payload, context) => {
    const { agent } = payload;
    await preparePaseo(context.paseo);
    const daily = await core.forEvent(context, agent.id);
    if (daily) await daily.runtime.onCloseAfter(payload, daily.context);
    service.observeHook({
      eventName: "agent.close.after",
      hostId: currentHostId(),
      agentId: agent.id,
      workspaceId: agent.workspaceId,
      parentAgentId: agent.parentAgentId,
      provider: agent.provider,
      title: agent.title,
      metadata: agent.metadata,
      observedAt: nowIso(),
    });
  });

  const removeArchiveHook = server.addHook("agent.archive.after", async (payload, context) => {
    const { agent } = payload;
    await preparePaseo(context.paseo);
    const daily = await core.forEvent(context, agent.id);
    if (daily) await daily.runtime.onArchiveAfter(payload, daily.context);
    service.observeHook({
      eventName: "agent.archive.after",
      hostId: currentHostId(),
      agentId: agent.id,
      workspaceId: agent.workspaceId,
      parentAgentId: agent.parentAgentId,
      provider: agent.provider,
      title: agent.title,
      metadata: agent.metadata,
      observedAt: nowIso(),
    });
  });

  // 3. RPC 与只读摘要流式订阅注册
  server.handle(getStateRpc, async (_input, { paseo }) => {
    await preparePaseo(paseo);
    return service.getState();
  });

  server.handle(configureBindingRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    const finish = core.beginChange();
    let bound = false;
    try {
      const result = await service.configureBinding(input);
      bound = input.enabled && result.state.identity.status === "bound" &&
        result.state.identity.scope?.assistantId === input.assistantId;
      return result;
    } finally {
      finish(bound);
    }
  });

  server.handle(switchEngineRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    const finish = core.beginChange();
    try {
      return await service.switchEngine(input);
    } finally {
      finish();
    }
  });

  server.handle(revokeAuthorizationRpc, (input, { paseo }) => {
    observePaseo(paseo);
    const result = service.revokeAuthorization(input.reason);
    core.revokePin();
    return result;
  });

  server.handle(syncHostSessionsRpc, async (input, { paseo }) => {
    const ready = preparePaseo(paseo);
    if (ready) await ready;
    return await service.syncHostSessions(input.hostId);
  });

  server.handle(queryMattersRpc, async (input, { paseo }) => {
    const ready = preparePaseo(paseo);
    if (ready) await ready;
    return await service.queryMatters(input);
  });

  server.handle(getReadOnlySummaryRpc, async (input, { paseo }) => {
    const ready = preparePaseo(paseo);
    if (ready) await ready;
    return await service.getReadOnlySummary(input);
  });

  server.handle(listSourcesRpc, async (_input, { paseo }) => {
    const ready = preparePaseo(paseo);
    if (ready) await ready;
    const sources = await service.listSources();
    return { sources: [...sources] };
  });

  server.handle(publishSourceSnapshotRpc, async (input, { paseo }) => {
    const ready = preparePaseo(paseo);
    if (ready) await ready;
    return await service.publishSourceSnapshot(input);
  });

  // S01/QA-05/ACP-05: 按锁定 SDK 与 Paseo subscription-handlers.js 契约保持订阅活跃直至 abort/dispose 或授权代次变更（绝不跨授权域延续旧订阅）
  server.handle(summaryStreamSubscription, async (input, { paseo, push, signal }) => {
    const ready = preparePaseo(paseo);
    if (ready) await ready;
    const openedAuthGen = service.getState().authGeneration;

    return new Promise<void>((resolve) => {
      let finished = false;
      let emitting = false;
      let dirty = false;

      const finish = () => {
        if (finished) return;
        finished = true;
        unsubscribe();
        activeSubClosers.delete(finish);
        resolve();
      };

      const runEmitLoop = async () => {
        if (emitting || finished || disposed || signal.aborted) return;
        emitting = true;
        try {
          do {
            dirty = false;
            if (finished || disposed || signal.aborted) break;
            if (service.getState().authGeneration !== openedAuthGen) {
              finish();
              break;
            }
            const summary = await service.getReadOnlySummary(input);
            if (finished || disposed || signal.aborted) break;
            if (service.getState().authGeneration !== openedAuthGen) {
              finish();
              break;
            }
            await push(summary).catch(() => undefined);
          } while (dirty && !finished && !disposed && !signal.aborted);
        } finally {
          emitting = false;
        }
      };

      const scheduleEmit = () => {
        if (finished || disposed || signal.aborted) return;
        if (service.getState().authGeneration !== openedAuthGen) {
          finish();
          return;
        }
        dirty = true;
        void runEmitLoop();
      };

      const unsubscribe = service.subscribeSummary(scheduleEmit);
      activeSubClosers.add(finish);

      if (disposed || signal.aborted) {
        finish();
        return;
      }

      signal.addEventListener("abort", finish, { once: true });
      scheduleEmit();
    });
  });

  const dispose = async () => {
    disposed = true;
    for (const closeSub of [...activeSubClosers]) {
      closeSub();
    }
    activeSubClosers.clear();
    removeSettingsSub();
    removeOpenHook();
    removeCreateHook();
    removeTurnBeforeHook();
    removeTurnAfterHook();
    removePermBeforeHook();
    removePermAfterHook();
    removeCloseHook();
    removeArchiveHook();
    cachedPaseo = null;
    service.setHostReader(null);
    await core.dispose();
  };

  return { service, dispose };
}

export default function contribute(server: PluginServerContext) {
  const instance = createYuguangServer(server);
  return instance.dispose;
}
