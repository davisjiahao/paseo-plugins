import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const rnStubUrl = new URL("./helpers/react-native-stub.ts", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react-native" && context.parentURL?.includes("/client/")) {
      return { url: rnStubUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
import {
  buildTaskFlowModel,
  type TaskFlowAgentInput,
  type TaskFlowWorkspaceInput,
} from "../shared/sidebar-task-flow";
import {
  DEFAULT_MULTI_REPO_SETTINGS,
  type MultiRepoMeta,
  type MultiRepoSettings,
} from "../shared/schema";
import {
  ATTENTION_BRIDGE_CALLER_PLUGIN,
  ATTENTION_BRIDGE_ENV_VAR,
  ATTENTION_BRIDGE_PROTOCOL_VERSION,
  DEFAULT_P1_ESCALATE_AFTER_SECONDS,
  emitAttentionEvent,
  emitResolveAttention,
  resolveAttentionBridgePaths,
  sendDesktopNotificationSafe,
  type AttentionBridgeEvent,
} from "../server/attention-client";
import {
  AiSessionPlanningRegistry,
  abandonEmptyWorkspace,
  approveAndCommitPlan,
  startAiSessionPlanning,
  submitPlanningProposal,
  unlockPlanningSession,
  type AiSessionPlanningPaseoApi,
} from "../server/ai-session-planning";
import { MultiRepoIndex } from "../server/multi-repo-index";

const execFileAsync = promisify(execFile);

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  clear(): void {
    this.map.clear();
  }
}

function makeBaseMeta(overrides: Partial<MultiRepoMeta> = {}): MultiRepoMeta {
  return {
    version: 1,
    kind: "multi-repo",
    slug: "task-demo",
    rootDir: "/Users/alice/.paseo/multi-workspaces/task-demo",
    repos: [],
    serviceAuditLog: [],
    pendingMembers: [],
    detachedMembers: [],
    reviewedHashes: {},
    ...overrides,
  };
}

async function initTempGitRepo(dir: string, branch = "main"): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await execFileAsync("git", ["init", "-b", branch], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Test Bot"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await fs.writeFile(path.join(dir, "README.md"), "# temp\n", "utf8");
  await execFileAsync("git", ["add", "README.md"], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: dir });
}

interface FakeWorkspaceState {
  id: string;
  name: string;
  directory: string;
  metadata: Record<string, unknown>;
  archived: boolean;
}

function createMockPlanningPaseo(
  projects: Array<{ id: string; rootPath: string; displayName: string }>,
) {
  const workspaces = new Map<string, FakeWorkspaceState>();
  const agents = new Map<
    string,
    { id: string; workspaceId: string; archived: boolean; metadata: Record<string, unknown>; labels: Record<string, string> }
  >();
  let wsSeq = 0;
  let agSeq = 0;

  const makeWsHandle = (ws: FakeWorkspaceState) => ({
    id: ws.id,
    name: ws.name,
    directory: ws.directory,
    metadata: ws.metadata,
    current() {
      return {
        id: ws.id,
        name: ws.name,
        directory: ws.directory,
        metadata: ws.metadata,
      };
    },
    async refresh() {
      return {
        id: ws.id,
        name: ws.name,
        directory: ws.directory,
        metadata: ws.metadata,
      };
    },
    async update(patch: { metadata?: Record<string, unknown> }) {
      if (patch.metadata) {
        ws.metadata = { ...ws.metadata, ...patch.metadata };
      }
      return this.current();
    },
    async setMetadata(patch: Record<string, unknown>): Promise<void> {
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) {
          delete ws.metadata[k];
        } else {
          ws.metadata[k] = v;
        }
      }
    },
    async archive() {
      ws.archived = true;
      return { workspaceId: ws.id, error: null };
    },
    agents: {
      async create(opts: { labels?: Record<string, string>; metadata?: Record<string, unknown> }) {
        agSeq += 1;
        const id = `ag-${agSeq}`;
        agents.set(id, {
          id,
          workspaceId: ws.id,
          archived: false,
          metadata: { ...(opts.metadata ?? {}) },
          labels: { ...(opts.labels ?? {}) },
        });
        return {
          id,
          async send() {
            return {};
          },
        };
      },
    },
  });

  const paseo: AiSessionPlanningPaseoApi = {
    projects: {
      async list() {
        return {
          projects: projects.map((p) => ({
            projectId: p.id,
            projectRootPath: p.rootPath,
            projectDisplayName: p.displayName,
            kind: "git" as const,
          })),
          entries: projects.map((p) => ({
            id: p.id,
            rootPath: p.rootPath,
            displayName: p.displayName,
            kind: "git" as const,
          })),
        };
      },
    },
    workspaces: {
      async list() {
        return {
          entries: [...workspaces.values()]
            .filter((w) => !w.archived)
            .map((w) => ({
              id: w.id,
              name: w.name,
              directory: w.directory,
              metadata: w.metadata,
            })),
        };
      },
      async create(opts: {
        name?: string;
        directory?: string;
        path?: string;
        isolation?: { path?: string };
        metadata?: Record<string, unknown>;
      }) {
        wsSeq += 1;
        const id = `ws-${wsSeq}`;
        const rawMeta = opts.metadata?.multiRepo as { rootDir?: string } | undefined;
        const resolvedDir =
          opts.directory ?? opts.path ?? opts.isolation?.path ?? rawMeta?.rootDir ?? "";
        const ws: FakeWorkspaceState = {
          id,
          name: opts.name ?? id,
          directory: resolvedDir,
          metadata: { ...(opts.metadata ?? {}) },
          archived: false,
        };
        workspaces.set(id, ws);
        return makeWsHandle(ws);
      },
      ref(id: string) {
        const ws = workspaces.get(id);
        if (!ws) {
          throw new Error(`workspace not found: ${id}`);
        }
        return makeWsHandle(ws);
      },
    },
    agents: {
      async list() {
        return {
          entries: [...agents.values()].map((a) => ({
            id: a.id,
            workspaceId: a.workspaceId,
            archivedAt: a.archived ? new Date().toISOString() : null,
            metadata: a.metadata,
            labels: a.labels,
          })),
          pageInfo: { hasMore: false },
        };
      },
      async create(opts: { workspaceId?: string; labels?: Record<string, string>; metadata?: Record<string, unknown> }) {
        agSeq += 1;
        const id = `ag-${agSeq}`;
        agents.set(id, {
          id,
          workspaceId: opts.workspaceId ?? "",
          archived: false,
          metadata: { ...(opts.metadata ?? {}) },
          labels: { ...(opts.labels ?? {}) },
        });
        return {
          id,
          async send() {
            return {};
          },
        };
      },
      ref(agentId: string) {
        const rec = agents.get(agentId);
        return {
          async send() {
            return {};
          },
          async archive() {
            if (rec) rec.archived = true;
          },
          async setMetadata(patch: Record<string, unknown>) {
            if (!rec) return;
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete rec.metadata[k];
              else rec.metadata[k] = v;
            }
          },
          async refresh() {
            if (!rec) return null;
            return {
              id: rec.id,
              workspaceId: rec.workspaceId,
              archivedAt: rec.archived ? new Date().toISOString() : null,
              metadata: rec.metadata,
              labels: rec.labels,
            };
          },
        };
      },
    },
    providers: {
      async listAvailable() {
        return {
          providers: [{ provider: "claude", available: true }],
          fetchedAt: new Date().toISOString(),
          requestId: "req-avail",
        };
      },
      async listModes(provider: string) {
        return {
          provider,
          fetchedAt: new Date().toISOString(),
          requestId: "req-modes",
          modes: [
            { id: "plan", label: "Plan" },
            { id: "auto", label: "Auto" },
          ],
        };
      },
      async listModels(provider: string) {
        return {
          provider,
          fetchedAt: new Date().toISOString(),
          requestId: "req-models",
          models: [{ provider, id: "claude-sonnet-4-5", label: "Sonnet", isDefault: true, isSelectable: true }],
        };
      },
    },
  };

  return { paseo, workspaces, agents };
}

async function readBridgeEvents(eventsDir: string): Promise<AttentionBridgeEvent[]> {
  let names: string[] = [];
  try {
    names = (await fs.readdir(eventsDir)).filter((n) => n.startsWith("evt-") && n.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const events: AttentionBridgeEvent[] = [];
  for (const name of names) {
    const raw = await fs.readFile(path.join(eventsDir, name), "utf8");
    events.push(JSON.parse(raw) as AttentionBridgeEvent);
  }
  return events;
}

test("1. sidebar-task-flow 4 态归类、组内紧急度排序与路径零泄漏", () => {
  const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
  const hostId = "host-local";
  const keyOf = (id: string) => `${encodeURIComponent(hostId)}:${id}`;

  const workspaces: TaskFlowWorkspaceInput[] = [
    {
      id: "ws-proposal",
      hostId,
      name: "/Users/alice/worktrees/coupon-wt",
      title: "车险续保报价页增加优惠券叠加试算",
      createdAt: "2026-12-22T11:59:30.000Z",
    },
    {
      id: "ws-perm",
      hostId,
      name: "mq-retry",
      title: "核保回执 MQ 消费幂等重试补齐",
      createdAt: "2026-12-22T11:55:00.000Z",
    },
    {
      id: "ws-failed",
      hostId,
      name: "failed-ws",
      title: "修改 /Users/alice/repo/uranus 失败",
      createdAt: "2026-12-22T11:50:00.000Z",
    },
    {
      id: "ws-provisioning",
      hostId,
      name: "prov-ws",
      title: "MCP 网关熔断超时配置热更新",
      createdAt: "2026-12-22T11:40:00.000Z",
    },
    {
      id: "ws-running",
      hostId,
      name: "run-ws",
      kind: "worktree",
      branch: "feat/quote-metrics",
      title: "平安官网报价异常埋点补齐",
      createdAt: "2026-12-22T11:30:00.000Z",
    },
    {
      id: "ws-delivered",
      hostId,
      name: "done-ws",
      title: "保单详情接口新增渠道来源透传",
      indicator: "done",
      createdAt: "2026-12-22T10:00:00.000Z",
    },
    {
      id: "ws-planning",
      hostId,
      name: "plan-ws",
      title: "只读探索配置中心回滚能力",
      createdAt: "2026-12-22T09:00:00.000Z",
    },
    {
      id: "ws-unlocked",
      hostId,
      name: "draft-ws",
      title: "0 仓纯讨论方案评审",
      createdAt: "2026-12-21T09:00:00.000Z",
    },
    {
      id: "ws-empty",
      hostId,
      name: "/Users/alice/empty-local-dir",
      createdAt: "2026-12-20T09:00:00.000Z",
    },
  ];

  const multiRepoMap = new Map<string, MultiRepoMeta>([
    [
      keyOf("ws-proposal"),
      makeBaseMeta({
        planningPhase: "proposal_ready",
        planningSession: { agentId: "ag-plan-1", status: "active" },
        pendingPlan: {
          planVersion: 2,
          summary: "车险续保报价页增加优惠券叠加试算（检查 /Users/alice/.paseo/multi-workspaces/demo）",
          repos: [
            {
              key: "r1",
              selected: true,
              serviceName: "uranus",
              alias: "uranus",
              sourceKind: "registered",
              projectId: "p1",
              repoRoot: "/Users/alice/code/uranus",
              gitUrl: null,
              branchMode: "branch-off",
              baseBranch: "main",
              branch: "feat/coupon",
              reason: "主仓",
              availableLocalBranches: [],
              availableRemoteBranches: [],
              occupiedByWorktrees: {},
              blockingIssues: [],
            },
            {
              key: "r2",
              selected: true,
              serviceName: "matrix",
              alias: "matrix",
              sourceKind: "registered",
              projectId: "p2",
              repoRoot: "/Users/alice/code/matrix",
              gitUrl: null,
              branchMode: "branch-off",
              baseBranch: "main",
              branch: "feat/coupon",
              reason: "下游",
              availableLocalBranches: [],
              availableRemoteBranches: [],
              occupiedByWorktrees: {},
              blockingIssues: [],
            },
          ],
          warnings: [],
          externalLinkBlocked: false,
          updatedAt: "2026-12-22T11:59:50.000Z",
        },
      }),
    ],
    [
      keyOf("ws-failed"),
      makeBaseMeta({
        planningPhase: "failed",
        batchProgress: {
          txnId: "txn-fail",
          status: "failed",
          total: 2,
          completed: 0,
          steps: [],
          error: "git worktree add failed",
          updatedAt: "2026-12-22T11:51:00.000Z",
        },
      }),
    ],
    [
      keyOf("ws-provisioning"),
      makeBaseMeta({
        planningPhase: "provisioning",
        externalIssueIdentifier: "PROJ-1091",
        batchProgress: {
          txnId: "txn-run",
          status: "running",
          total: 3,
          completed: 2,
          steps: [],
          updatedAt: "2026-12-22T11:58:00.000Z",
        },
      }),
    ],
    [
      keyOf("ws-delivered"),
      makeBaseMeta({
        planningPhase: "ready",
        externalIssueIdentifier: "PROJ-1084",
        devLeadSession: { agentId: "ag-lead-done", status: "active" },
        repos: [
          {
            id: "repo-1",
            projectId: "p1",
            alias: "uranus",
            repoRoot: "/Users/alice/code/uranus",
            worktreePath: "/Users/alice/.paseo/multi-workspaces/done-ws/uranus",
            baseBranch: "main",
            branch: "feat/done",
          },
        ],
        batchProgress: {
          txnId: "txn-done",
          status: "completed",
          total: 1,
          completed: 1,
          steps: [],
          updatedAt: "2026-12-22T10:05:00.000Z",
        },
      }),
    ],
    [
      keyOf("ws-planning"),
      makeBaseMeta({
        planningPhase: "planning",
        planningSession: { agentId: "ag-plan-ro", status: "active" },
      }),
    ],
    [
      keyOf("ws-unlocked"),
      makeBaseMeta({
        planningPhase: "ready",
        planningSession: { agentId: "ag-unlocked", status: "unlocked" },
        repos: [],
      }),
    ],
  ]);

  const agentsMap = new Map<string, readonly TaskFlowAgentInput[]>([
    [
      keyOf("ws-proposal"),
      [{ id: "ag-plan-1", hostId, workspaceId: "ws-proposal", status: "idle" }],
    ],
    [
      keyOf("ws-perm"),
      [
        {
          id: "ag-perm",
          hostId,
          workspaceId: "ws-perm",
          status: "idle",
          requiresAttention: true,
          attentionReason: "permission",
          metadata: { "external.issueIdentifier": "PROJ-1098" },
        },
      ],
    ],
    [
      keyOf("ws-running"),
      [
        { id: "ag-r1", hostId, workspaceId: "ws-running", status: "running" },
        { id: "ag-r2", hostId, workspaceId: "ws-running", status: "running" },
      ],
    ],
    [
      keyOf("ws-delivered"),
      [{ id: "ag-lead-done", hostId, workspaceId: "ws-delivered", status: "idle", attentionReason: "finished" }],
    ],
    [
      keyOf("ws-planning"),
      [{ id: "ag-plan-ro", hostId, workspaceId: "ws-planning", status: "idle" }],
    ],
    [
      keyOf("ws-unlocked"),
      [{ id: "ag-unlocked", hostId, workspaceId: "ws-unlocked", status: "idle" }],
    ],
  ]);

  const model = buildTaskFlowModel({
    workspaces,
    agentsByWorkspaceKey: agentsMap,
    multiRepoByWorkspaceKey: multiRepoMap,
    nowMs,
  });

  assert.equal(model.hiddenWorkspaceCount, 1, "仅统计未出现在 dailyItems 与 rdGroups 中的纯空底层工作区数量");
  assert.equal(model.totalTasks, 8, "纯空工作区不应污染任务流卡片");
  assert.equal(model.totalDailyItems, 0);

  const byGroup = new Map(model.groups.map((g) => [g.key, g.items]));
  assert.deepEqual(
    byGroup.get("needs_me")?.map((c) => c.workspaceId),
    ["ws-perm", "ws-failed", "ws-proposal"],
    "等我处理组应按紧急度排序：权限审批(10) > 建仓失败(25) > 提案待确认(30)",
  );
  assert.equal(byGroup.get("needs_me")?.[0]?.rightTag, "PROJ-1098");
  assert.equal(byGroup.get("needs_me")?.[2]?.targetAction, "open_planning");
  assert.equal(byGroup.get("needs_me")?.[2]?.targetAgentId, "ag-plan-1");

  assert.deepEqual(
    byGroup.get("ai_working")?.map((c) => c.workspaceId),
    ["ws-provisioning", "ws-running"],
  );
  assert.equal(byGroup.get("ai_working")?.[0]?.progressPercent, 67);
  assert.equal(byGroup.get("ai_working")?.[0]?.rightTag, "67%");

  assert.deepEqual(
    byGroup.get("delivered")?.map((c) => c.workspaceId),
    ["ws-delivered"],
  );
  assert.equal(byGroup.get("delivered")?.[0]?.rightTag, "PROJ-1084");

  assert.deepEqual(
    byGroup.get("discussing")?.map((c) => c.workspaceId),
    ["ws-planning", "ws-unlocked"],
  );

  // 严禁在任务流卡片任何字段中暴露本地目录路径、家目录或 git worktree 路径
  const serialized = JSON.stringify(model);
  assert.equal(serialized.includes("/Users/"), false, `任务流卡片不得包含本地目录路径: ${serialized}`);
  assert.equal(serialized.includes(".paseo/multi-workspaces"), false, "任务流卡片不得暴露 worktree 目录");
  assert.equal(serialized.includes("worktreePath"), false, "任务流卡片不得包含 worktreePath 字段");
  assert.equal(serialized.includes("repoRoot"), false, "任务流卡片不得包含 repoRoot 字段");
});

test("2. ui-store sidebarViewMode 持久化、恢复与旧快照兼容清洗", async () => {
  const originalWindow = (globalThis as Record<string, unknown>).window;
  const originalLocalStorage = (globalThis as Record<string, unknown>).localStorage;
  const storage = new MemoryStorage();
  const fakeWindow = {
    localStorage: storage,
    addEventListener() {},
    removeEventListener() {},
  };
  (globalThis as Record<string, unknown>).window = fakeWindow;
  (globalThis as Record<string, unknown>).localStorage = storage;

  try {
    const store = await import("../client/store/ui-store");
    store.resetUiStoreForTest();
    assert.equal(store.getSidebarViewMode(), "repos", "默认应向后兼容既有仓库树视图");

    store.setSidebarViewMode("tasks");
    assert.equal(store.getSidebarViewMode(), "tasks");
    assert.equal(store.getUiStoreSnapshot().sidebarViewMode, "tasks");

    // 模拟冷启动重载：持久化必须恢复 "tasks"
    const persistedRaw = storage.getItem(store.UI_STORE_STORAGE_KEY);
    assert.ok(persistedRaw, "应已写入 localStorage");
    assert.equal(JSON.parse(persistedRaw!).sidebarViewMode, "tasks");

    const reloaded = store.reloadUiStoreFromStorage();
    assert.equal(reloaded.sidebarViewMode, "tasks");

    // 模拟历史旧快照缺失 sidebarViewMode 或携带非法枚举值 -> 安全回退 "repos"
    assert.equal(store.sanitizeUiStoreState({ toolbarCollapsed: true }).sidebarViewMode, "repos");
    assert.equal(store.sanitizeUiStoreState({ sidebarViewMode: "invalid-mode" }).sidebarViewMode, "repos");

    // 确认 14 字段移动端设备序列化契约不被破坏
    const deviceSerialized = store.serializeDeviceUiState(store.getUiStoreSnapshot());
    assert.equal("sidebarViewMode" in deviceSerialized, false);

    // 切回仓库树并验证持久化
    store.setSidebarViewMode("repos");
    assert.equal(store.reloadUiStoreFromStorage().sidebarViewMode, "repos");
  } finally {
    (globalThis as Record<string, unknown>).window = originalWindow;
    (globalThis as Record<string, unknown>).localStorage = originalLocalStorage;
  }
});

test("3. attention-client 原子写入、权限 0o700/0o600、symlink 拒写、脱敏与桌面通知安全窄化", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-attn-test-"));
  try {
    const bridgeDir = path.join(tempRoot, "attention-bridge");
    const emitRes = await emitAttentionEvent(
      {
        priority: "P1",
        kind: "planning_proposal_ready",
        title: "提案就绪 Bearer sk-secret-1234567890",
        summary: "路径 /Users/alice/secret/repo 含 token awt_abc1234567890xyz",
        workspaceId: "ws-1",
        agentId: "ag-1",
        desktopStatus: "suppressed",
        escalateAfterSeconds: DEFAULT_P1_ESCALATE_AFTER_SECONDS,
        dedupKey: "proposal_ready:ws-1:v1",
        actions: [
          {
            id: "open_paseo",
            label: "打开",
            style: "primary",
            actionType: "open_paseo",
            payload: { workspaceId: "ws-1" },
          },
        ],
      },
      { bridgeDir, logger: { warn() {} } },
    );

    assert.equal(emitRes.ok, true);
    assert.ok(emitRes.eventId);
    assert.ok(emitRes.filePath);

    const rootStat = await fs.lstat(bridgeDir);
    const eventsStat = await fs.lstat(path.join(bridgeDir, "events"));
    const fileStat = await fs.lstat(emitRes.filePath!);
    assert.equal(rootStat.mode & 0o777, 0o700, "根目录权限必须为 0o700");
    assert.equal(eventsStat.mode & 0o777, 0o700, "events 目录权限必须为 0o700");
    assert.equal(fileStat.mode & 0o777, 0o600, "事件文件权限必须为 0o600");

    const parsed = JSON.parse(await fs.readFile(emitRes.filePath!, "utf8")) as AttentionBridgeEvent;
    assert.equal(parsed.version, ATTENTION_BRIDGE_PROTOCOL_VERSION);
    assert.equal(parsed.callerPlugin, ATTENTION_BRIDGE_CALLER_PLUGIN);
    assert.equal(parsed.priority, "P1");
    assert.equal(parsed.desktopStatus, "suppressed");
    assert.equal(parsed.escalateAfterSeconds, 180);
    assert.equal(parsed.title.includes("sk-secret-1234567890"), false, "必须脱敏 Bearer 秘钥");
    assert.equal(parsed.summary.includes("/Users/alice"), false, "必须脱敏家目录路径");
    assert.equal(parsed.summary.includes("awt_abc1234567890xyz"), false, "必须脱敏 awt_* 令牌");

    // symlink 拒写：目标为符号链接时 fail-open 返回 ok:false 且绝不写入真实目标
    const realTarget = path.join(tempRoot, "real-dir");
    await fs.mkdir(realTarget, { recursive: true });
    const symlinkBridge = path.join(tempRoot, "symlink-bridge");
    await fs.symlink(realTarget, symlinkBridge);

    const symlinkRes = await emitAttentionEvent(
      {
        priority: "P1",
        kind: "planning_proposal_ready",
        title: "should fail",
        summary: "should not write through symlink",
        dedupKey: "proposal_ready:ws-sym:v1",
      },
      { bridgeDir: symlinkBridge, logger: { warn() {} } },
    );
    assert.equal(symlinkRes.ok, false, "symlink 目录必须拒写");
    assert.deepEqual(await fs.readdir(realTarget), [], "不得穿透 symlink 创建子目录或文件");

    // emitResolveAttention 格式校验
    const resolveRes = await emitResolveAttention(
      "proposal_ready:ws-1:v1",
      { workspaceId: "ws-1" },
      { bridgeDir, logger: { warn() {} } },
    );
    assert.equal(resolveRes.ok, true);
    const resolvedObj = JSON.parse(await fs.readFile(resolveRes.filePath!, "utf8")) as AttentionBridgeEvent;
    assert.equal(resolvedObj.kind, "resolve_attention");
    assert.equal(resolvedObj.resolveDedupKey, "proposal_ready:ws-1:v1");

    // sendDesktopNotificationSafe 运行时兼容 suppressed / sent / deduplicated / rate_limited / unsupported
    assert.equal(
      await sendDesktopNotificationSafe(
        { notifications: { send: async () => ({ status: "suppressed", reason: "focused" }) } },
        { title: "t", body: "b" },
      ),
      "suppressed",
    );
    assert.equal(
      await sendDesktopNotificationSafe(
        { send: async () => ({ status: "sent", notificationId: "n1" }) },
        { title: "t", body: "b" },
      ),
      "sent",
    );
    assert.equal(
      await sendDesktopNotificationSafe(
        { send: async () => ({ status: "rate_limited" }) },
        { title: "t", body: "b" },
      ),
      "rate_limited",
    );
    assert.equal(
      await sendDesktopNotificationSafe(
        {
          send: async () => {
            throw new Error("host notification crashed");
          },
        },
        { title: "t", body: "b" },
      ),
      "unsupported",
    );
    assert.equal(await sendDesktopNotificationSafe(undefined, { title: "t", body: "b" }), "unsupported");

    // 回归 1（CR P1-1 / QA-W2-04）：/events 结尾环境变量仍按信箱根目录解析，统一拼接 /events
    const prevBridgeEnv = process.env[ATTENTION_BRIDGE_ENV_VAR];
    const eventsSuffixedRoot = path.join(tempRoot, "env-bridge", "events");
    try {
      process.env[ATTENTION_BRIDGE_ENV_VAR] = eventsSuffixedRoot;
      const resolvedPaths = resolveAttentionBridgePaths();
      assert.equal(resolvedPaths.rootDir, path.resolve(eventsSuffixedRoot));
      assert.equal(resolvedPaths.eventsDir, path.join(path.resolve(eventsSuffixedRoot), "events"));

      const envEmitRes = await emitAttentionEvent(
        {
          priority: "P2",
          kind: "workspace_provision_done",
          title: "events 后缀路径测试",
          summary: "验证统一拼接 /events",
          dedupKey: "events_suffix:test:1",
        },
        { logger: { warn() {} } },
      );
      assert.equal(envEmitRes.ok, true);
      assert.equal(
        path.dirname(envEmitRes.filePath!),
        path.join(path.resolve(eventsSuffixedRoot), "events"),
      );
    } finally {
      if (prevBridgeEnv === undefined) delete process.env[ATTENTION_BRIDGE_ENV_VAR];
      else process.env[ATTENTION_BRIDGE_ENV_VAR] = prevBridgeEnv;
    }

    // 提醒 v1 要求整数秒，非法延迟交给接收端按默认值处理，不得截断成 0 立即升级。
    const fractionalRes = await emitAttentionEvent(
      {
        priority: "P1",
        kind: "planning_proposal_ready",
        title: "小数秒延迟测试",
        summary: "非法延迟不影响提醒投递",
        escalateAfterSeconds: 0.15,
        actions: [
          { id: "a".repeat(49), label: "超限", actionType: "dismiss", payload: {} },
          { id: "a".repeat(48), label: "关闭", actionType: "dismiss", payload: {} },
        ],
        dedupKey: "fractional_delay:ws-1:v1",
      },
      { bridgeDir, logger: { warn() {} } },
    );
    assert.equal(fractionalRes.ok, true);
    const fractionalParsed = JSON.parse(
      await fs.readFile(fractionalRes.filePath!, "utf8"),
    ) as AttentionBridgeEvent;
    assert.equal(fractionalParsed.escalateAfterSeconds, undefined);
    assert.deepEqual(fractionalParsed.actions?.map((button) => button.id), ["a".repeat(48)]);

    const outOfRangeRes = await emitAttentionEvent(
      {
        priority: "P1",
        kind: "planning_proposal_ready",
        title: "超出上限测试",
        summary: "超过 86400 不落盘",
        escalateAfterSeconds: 86_401,
        dedupKey: "out_of_range_delay:ws-1:v1",
      },
      { bridgeDir, logger: { warn() {} } },
    );
    assert.equal(outOfRangeRes.ok, true);
    const outOfRangeParsed = JSON.parse(
      await fs.readFile(outOfRangeRes.filePath!, "utf8"),
    ) as AttentionBridgeEvent;
    assert.equal(outOfRangeParsed.escalateAfterSeconds, undefined);

    // 回归 3（QA-W2-03）：运行时拦截非法 priority（如 P3），直接返回 invalid_priority 且绝不落盘
    const p3BridgeDir = path.join(tempRoot, "p3-never-created");
    const p3Res = await emitAttentionEvent(
      {
        priority: "P3" as unknown as "P1",
        kind: "batch_progress",
        title: "不应落盘的过程事件",
        summary: "ignored",
        dedupKey: "p3:should-block",
      },
      { bridgeDir: p3BridgeDir, logger: { warn() {} } },
    );
    assert.deepEqual(p3Res, { ok: false, reason: "invalid_priority" });
    await assert.rejects(() => fs.lstat(p3BridgeDir), { code: "ENOENT" });
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("4. ai-session-planning 提案 P1 / 开工取消 / 建仓成功 P2 / 失败 P1 / 解锁取消 / 故障 fail-open", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-plan-attn-"));
  try {
    const repoDir = path.join(tempRoot, "repo-alpha");
    await initTempGitRepo(repoDir, "main");
    const wsBaseDir = path.join(tempRoot, "multi-workspaces");
    const attentionDir = path.join(tempRoot, "attention-bridge");
    const eventsDir = path.join(attentionDir, "events");

    const settings: MultiRepoSettings = {
      ...DEFAULT_MULTI_REPO_SETTINGS,
      workspaceBaseDir: wsBaseDir,
      ai: {
        ...DEFAULT_MULTI_REPO_SETTINGS.ai,
        requireServiceMapSource: false,
      },
    };

    const { paseo } = createMockPlanningPaseo([
      { id: "proj-alpha", rootPath: repoDir, displayName: "repo-alpha" },
    ]);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    const desktopCalls: Array<{ title: string; body: string; key?: string }> = [];
    const mockNotifications = {
      async send(input: { title: string; body: string; key?: string }) {
        desktopCalls.push(input);
        return { status: "suppressed", reason: "focused" };
      },
    };

    // (A) 启动空多仓并提交提案 -> 写 P1 planning_proposal_ready
    const started = await startAiSessionPlanning(
      paseo,
      settings,
      { requirementText: "给 repo-alpha 补齐通知桥接", externalIssueId: "iss-1", externalIssueIdentifier: "PROJ-2001" },
      { registry, index, notifications: mockNotifications, attentionBridgeDir: attentionDir },
    );

    const submitted = await submitPlanningProposal(
      paseo,
      settings,
      started.workspaceId,
      {
        summary: "选定 repo-alpha 完成通知桥接",
        planSource: "local_index",
        fallbackReason: "单测本地仓库",
        repos: [
          {
            alias: "alpha",
            selected: true,
            projectId: "proj-alpha",
            repoRoot: repoDir,
            sourceKind: "registered",
            branchMode: "branch-off",
            baseBranch: "main",
            branch: "feat/w2-attn-ok",
          },
        ],
      },
      { registry, index, notifications: mockNotifications, attentionBridgeDir: attentionDir },
    );
    assert.equal(submitted.planningPhase, "proposal_ready");

    let events = await readBridgeEvents(eventsDir);
    const p1Proposal = events.find((e) => e.kind === "planning_proposal_ready");
    assert.ok(p1Proposal, "提案就绪必须写入 planning_proposal_ready");
    assert.equal(p1Proposal.priority, "P1");
    assert.equal(p1Proposal.escalateAfterSeconds, 180);
    assert.equal(p1Proposal.dedupKey, `proposal_ready:${started.workspaceId}:v1`);
    assert.equal(p1Proposal.desktopStatus, "suppressed");
    assert.equal(p1Proposal.issueIdentifier, "PROJ-2001");
    assert.ok(p1Proposal.actions?.some((a) => a.actionType === "open_paseo"));
    assert.ok(p1Proposal.actions?.some((a) => a.actionType === "dismiss"));

    // (B) 确认开工 -> 写 resolve_attention 取消 P1，后台建仓完成 -> 写 P2 workspace_provision_done
    const approved = await approveAndCommitPlan(
      paseo,
      settings,
      {
        workspaceId: started.workspaceId,
        expectedPlanVersion: 1,
      },
      { registry, index, notifications: mockNotifications, attentionBridgeDir: attentionDir },
    );
    const activeTask = registry.activeBatchTasks.get(started.workspaceId);
    if (activeTask) {
      await activeTask.promise;
    }

    events = await readBridgeEvents(eventsDir);
    const resolveAfterApprove = events.find(
      (e) =>
        e.kind === "resolve_attention" &&
        e.resolveDedupKey === `proposal_ready:${started.workspaceId}:v1`,
    );
    assert.ok(resolveAfterApprove, "确认开工后必须写入 resolve_attention 取消 P1");

    const p2Done = events.find((e) => e.kind === "workspace_provision_done");
    assert.ok(p2Done, "建仓成功后必须写入 P2 workspace_provision_done");
    assert.equal(p2Done.priority, "P2");
    assert.equal(p2Done.dedupKey, `provision_done:${started.workspaceId}:${approved.txnId}`);
    assert.equal(p2Done.issueIdentifier, "PROJ-2001");
    assert.equal(p2Done.desktopStatus, "suppressed");

    // 确认没有任何中间进度（P3）写入信箱
    assert.equal(
      events.some((e) => e.kind === "batch_progress"),
      false,
      "中间进度 P3 严禁写入信箱",
    );

    // (C) 后台建仓失败 -> 写 P1 workspace_provision_failed
    const startedFail = await startAiSessionPlanning(
      paseo,
      settings,
      { requirementText: "测试建仓失败通知" },
      { registry, index, notifications: mockNotifications, attentionBridgeDir: attentionDir },
    );
    await submitPlanningProposal(
      paseo,
      settings,
      startedFail.workspaceId,
      {
        summary: "触发失败测试",
        planSource: "local_index",
        fallbackReason: "单测",
        repos: [
          {
            alias: "alpha",
            selected: true,
            projectId: "proj-alpha",
            repoRoot: repoDir,
            sourceKind: "registered",
            branchMode: "branch-off",
            baseBranch: "main",
            branch: "feat/w2-attn-fail",
          },
        ],
      },
      { registry, index, notifications: mockNotifications, attentionBridgeDir: attentionDir },
    );
    const approvedFail = await approveAndCommitPlan(
      paseo,
      settings,
      { workspaceId: startedFail.workspaceId, expectedPlanVersion: 1 },
      {
        registry,
        index,
        notifications: mockNotifications,
        attentionBridgeDir: attentionDir,
        onBeforeRepoAttachForTest: async () => {
          throw new Error("simulated attach boom for /Users/alice/secret Bearer tok_999999999");
        },
      },
    );
    const failTask = registry.activeBatchTasks.get(startedFail.workspaceId);
    if (failTask) {
      await failTask.promise;
    }

    events = await readBridgeEvents(eventsDir);
    const p1Failed = events.find(
      (e) =>
        e.kind === "workspace_provision_failed" &&
        e.dedupKey === `provision_failed:${startedFail.workspaceId}:${approvedFail.txnId}`,
    );
    assert.ok(p1Failed, "建仓失败后必须写入 P1 workspace_provision_failed");
    assert.equal(p1Failed.priority, "P1");
    assert.equal(p1Failed.escalateAfterSeconds, 180);
    assert.equal(p1Failed.summary.includes("/Users/alice"), false, "失败摘要必须脱敏家目录");
    assert.equal(p1Failed.summary.includes("tok_999999999"), false, "失败摘要必须脱敏秘钥");

    // (D) 解锁规划会话 & 放弃空工作区 -> 写 resolve_attention；且桥接目录损坏/通知抛错 fail-open 不阻断主流程
    const brokenBridge = path.join(tempRoot, "broken-symlink");
    await fs.symlink(tempRoot, brokenBridge);
    const throwingNotifications = {
      async send() {
        throw new Error("notifications unavailable");
      },
    };

    const startedUnlock = await startAiSessionPlanning(
      paseo,
      settings,
      { requirementText: "纯讨论解锁测试" },
      { registry, index, notifications: throwingNotifications, attentionBridgeDir: brokenBridge },
    );
    const failOpenSubmit = await submitPlanningProposal(
      paseo,
      settings,
      startedUnlock.workspaceId,
      {
        summary: "测试 fail-open 提案",
        planSource: "local_index",
        fallbackReason: "单测",
        repos: [],
      },
      { registry, index, notifications: throwingNotifications, attentionBridgeDir: brokenBridge },
    );
    assert.equal(failOpenSubmit.planningPhase, "proposal_ready", "桥接故障与通知异常绝不阻断主流程");

    const unlocked = await unlockPlanningSession(
      paseo,
      settings,
      { workspaceId: startedUnlock.workspaceId },
      { registry, index, notifications: mockNotifications, attentionBridgeDir: attentionDir },
    );
    assert.equal(unlocked.unlocked, true);

    const startedAbandon = await startAiSessionPlanning(
      paseo,
      settings,
      { requirementText: "放弃空工作区测试" },
      { registry, index, notifications: mockNotifications, attentionBridgeDir: attentionDir },
    );
    await submitPlanningProposal(
      paseo,
      settings,
      startedAbandon.workspaceId,
      {
        summary: "测试放弃取消 P1",
        planSource: "local_index",
        fallbackReason: "单测",
        repos: [],
      },
      { registry, index, notifications: mockNotifications, attentionBridgeDir: attentionDir },
    );
    const abandoned = await abandonEmptyWorkspace(
      paseo,
      settings,
      { workspaceId: startedAbandon.workspaceId },
      { registry, index, notifications: mockNotifications, attentionBridgeDir: attentionDir },
    );
    assert.equal(abandoned.abandoned, true);

    events = await readBridgeEvents(eventsDir);
    assert.ok(
      events.some(
        (e) =>
          e.kind === "resolve_attention" &&
          e.resolveDedupKey === `proposal_ready:${startedUnlock.workspaceId}:v1`,
      ),
      "解锁规划会话后必须写入 resolve_attention",
    );
    assert.ok(
      events.some(
        (e) =>
          e.kind === "resolve_attention" &&
          e.resolveDedupKey === `proposal_ready:${startedAbandon.workspaceId}:v1`,
      ),
      "放弃空工作区后必须写入 resolve_attention",
    );

    assert.ok(desktopCalls.length >= 3, "提案就绪、建仓成功与失败均应调用桌面通知");
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("5. CR P1-2: Lead 启动失败（devLeadSession.status === failed）仅发脱敏 P1 workspace_dev_lead_failed，绝不误发 P2 workspace_provision_done", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-lead-fail-attn-"));
  try {
    const repoDir = path.join(tempRoot, "repo-beta");
    await initTempGitRepo(repoDir, "main");
    const wsBaseDir = path.join(tempRoot, "multi-workspaces");
    const attentionDir = path.join(tempRoot, "attention-bridge");
    const eventsDir = path.join(attentionDir, "events");

    const settings: MultiRepoSettings = {
      ...DEFAULT_MULTI_REPO_SETTINGS,
      workspaceBaseDir: wsBaseDir,
      ai: {
        ...DEFAULT_MULTI_REPO_SETTINGS.ai,
        requireServiceMapSource: false,
      },
    };

    const { paseo } = createMockPlanningPaseo([
      { id: "proj-beta", rootPath: repoDir, displayName: "repo-beta" },
    ]);
    // 包装 workspaces.ref 与 agents.create，仅在创建开发 Lead 会话时抛错（携带敏感路径与令牌）
    const origRef = paseo.workspaces.ref.bind(paseo.workspaces);
    paseo.workspaces.ref = (id: string) => {
      const handle = origRef(id);
      const origCreate = handle.agents!.create!.bind(handle.agents);
      return {
        ...handle,
        agents: {
          ...handle.agents,
          async create(opts: Parameters<typeof origCreate>[0]) {
            if (opts.labels?.["paseo.multi-repo.role"] === "lead") {
              throw new Error(
                "createAgentInWorkspace boom at /Users/alice/secret Bearer sk-lead-secret-999999",
              );
            }
            return origCreate(opts);
          },
        },
      };
    };

    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();
    const desktopCalls: Array<{ title: string; body: string; key?: string; open?: unknown }> = [];
    const mockNotifications = {
      async send(input: { title: string; body: string; key?: string; open?: unknown }) {
        desktopCalls.push(input);
        return { status: "sent" };
      },
    };

    const started = await startAiSessionPlanning(
      paseo,
      settings,
      { requirementText: "验证 Lead 启动失败通知分流", externalIssueId: "iss-lead-1", externalIssueIdentifier: "PROJ-3009" },
      { registry, index, notifications: mockNotifications, attentionBridgeDir: attentionDir },
    );

    await submitPlanningProposal(
      paseo,
      settings,
      started.workspaceId,
      {
        summary: "选定 repo-beta 验证 Lead 失败告警",
        planSource: "local_index",
        fallbackReason: "单测",
        repos: [
          {
            alias: "beta",
            selected: true,
            projectId: "proj-beta",
            repoRoot: repoDir,
            sourceKind: "registered",
            branchMode: "branch-off",
            baseBranch: "main",
            branch: "feat/w2-lead-fail",
          },
        ],
      },
      { registry, index, notifications: mockNotifications, attentionBridgeDir: attentionDir },
    );

    const approved = await approveAndCommitPlan(
      paseo,
      settings,
      { workspaceId: started.workspaceId, expectedPlanVersion: 1 },
      { registry, index, notifications: mockNotifications, attentionBridgeDir: attentionDir },
    );
    const activeTask = registry.activeBatchTasks.get(started.workspaceId);
    if (activeTask) {
      await activeTask.promise;
    }

    const updatedMeta = index.get(started.workspaceId);
    assert.equal(updatedMeta?.devLeadSession?.status, "failed");

    const events = await readBridgeEvents(eventsDir);
    const leadFailedEvt = events.find((e) => e.kind === "workspace_dev_lead_failed");
    assert.ok(leadFailedEvt, "Lead 启动失败必须写入 workspace_dev_lead_failed");
    assert.equal(leadFailedEvt.priority, "P1");
    assert.equal(leadFailedEvt.escalateAfterSeconds, 180);
    assert.equal(leadFailedEvt.dedupKey, `dev_lead_failed:${started.workspaceId}:${approved.txnId}`);
    assert.equal(leadFailedEvt.workspaceId, started.workspaceId);
    assert.equal(leadFailedEvt.issueIdentifier, "PROJ-3009");
    assert.equal(leadFailedEvt.desktopStatus, "sent");
    assert.equal(leadFailedEvt.summary.includes("createAgentInWorkspace boom"), true, "应命中 createAgentInWorkspace 抛错分支");
    assert.equal(leadFailedEvt.summary.includes("/Users/alice"), false, "失败摘要必须脱敏家目录");
    assert.equal(leadFailedEvt.summary.includes("sk-lead-secret-999999"), false, "失败摘要必须脱敏秘钥");
    assert.ok(
      leadFailedEvt.actions?.some(
        (a) => a.actionType === "open_paseo" && a.payload.workspaceId === started.workspaceId,
      ),
      "必须附带 open_paseo workspace 动作",
    );
    assert.ok(
      leadFailedEvt.actions?.some((a) => a.actionType === "dismiss"),
      "必须附带 dismiss 动作",
    );

    assert.equal(
      events.some((e) => e.kind === "workspace_provision_done"),
      false,
      "Lead 启动失败时绝不能发出成功态 P2 workspace_provision_done",
    );
    assert.equal(
      desktopCalls.some((c) => c.title.includes("多仓建仓完成")),
      false,
      "Lead 启动失败时绝不能发送建仓完成桌面通知",
    );
    const leadFailDesktop = desktopCalls.find((c) => c.key === `dev_lead_failed:${started.workspaceId}:${approved.txnId}`);
    assert.ok(leadFailDesktop, "必须发送脱敏后的开发 Lead 启动失败桌面通知");
    assert.equal(leadFailDesktop.body.includes("/Users/alice"), false);
    assert.equal(leadFailDesktop.body.includes("sk-lead-secret-999999"), false);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test("6. 移动端 390px 硬门禁与 QA-W2-06 文案去重静态守卫", async () => {
  const pluginRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const taskFlowSrc = await fs.readFile(path.join(pluginRoot, "client", "sidebar", "TaskFlowSidebar.tsx"), "utf8");
  const sidebarSrc = await fs.readFile(path.join(pluginRoot, "client", "sidebar", "MultiRepoSidebar.tsx"), "utf8");
  const chatBarSrc = await fs.readFile(path.join(pluginRoot, "client", "wizard", "PlanningChatBar.tsx"), "utf8");
  const indexClientSrc = await fs.readFile(path.join(pluginRoot, "index.client.tsx"), "utf8");

  // 1. QA-W2-06：图标旁不再出现重复的 + / ✦ / ✓ 符号
  assert.equal(taskFlowSrc.includes("+ 新需求"), false, "TaskFlowSidebar Plus 图标旁不得重复 +");
  assert.equal(sidebarSrc.includes("✦ 任务流"), false, "MultiRepoSidebar Sparkles 图标旁不得重复 ✦");
  assert.equal(chatBarSrc.includes("✓ 确认建单并开干"), false, "PlanningChatBar 不得重复 ✓ 符号");

  // 2. 零 HTML DOM 硬门禁
  const htmlDomRegex = /<(?:div|span|button|input|textarea|select|form|table|tr|td|th|ul|li|p|a|img|h[1-6]|section|header|footer|nav)\b|window\.document|document\.createElement|innerHTML|dangerouslySetInnerHTML/;
  assert.equal(htmlDomRegex.test(taskFlowSrc), false, "TaskFlowSidebar 严禁使用 HTML DOM");
  assert.equal(htmlDomRegex.test(chatBarSrc), false, "PlanningChatBar 严禁使用 HTML DOM");

  // 3. TaskFlowSidebar 任务行 open_planning 直入规划会话，新需求极简提交经 navigateAndDismiss 进入规划会话，且不再强跳独立大屏
  assert.match(
    sidebarSrc,
    /card\.targetAction === "open_planning"[\s\S]*?handleOpenAgentWithDismiss\(/,
    "handleOpenTaskFlowCard 的 open_planning 路径必须直入规划会话而非跳独立大屏",
  );
  assert.match(
    sidebarSrc,
    /handleStartTaskFlowRequirement[\s\S]*?startAiSessionPlanning\(\{ requirementText: trimmed \}\)[\s\S]*?navigateAndDismiss\(/,
    "TaskFlowSidebar 新需求提交必须直调 startAiSessionPlanning 并经 navigateAndDismiss 进入新规划会话",
  );
  assert.equal(indexClientSrc.includes("addSidebarHeaderItem"), false, "不得再向宿主侧栏头部注册重复建区入口");
  assert.equal(indexClientSrc.includes("onOpenAiCreateScreen"), false, "不得再透传废弃的 onOpenAiCreateScreen");
  assert.equal(indexClientSrc.includes("openPlanningPanel"), false, "不得再保留旧独立规划大屏强跳逻辑");
});
