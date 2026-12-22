import { createTrackedAgentStore } from "../../../client/agent-store";
import { syncSubagentDock, unmountSubagentDock } from "../../../client/web";
import type { SubagentSnapshotLike } from "../../../shared/subagents";

const lights = {
  surface0: "#fff", surface1: "#f6f8fb", surface2: "#e8edf5", border: "#c7cfdb",
  foreground: "#182132", foregroundMuted: "#475871", accent: "#1757ac",
  accentForeground: "#fff", statusSuccess: "#177245", statusWarning: "#925000",
  statusDanger: "#ab2639",
};
const darks = {
  surface0: "#191e27", surface1: "#222934", surface2: "#303a4a", border: "#49566b",
  foreground: "#f5f7ff", foregroundMuted: "#bdc9dc", accent: "#81b6ff",
  accentForeground: "#111522", statusSuccess: "#6edba1", statusWarning: "#ffbe6b",
  statusDanger: "#ff8293",
};
const issues = [
  { kind: "looping" as const, severity: "high" as const, key: "looping:same:read", text: "原地打转" },
  { kind: "repeat_fail" as const, severity: "high" as const, key: "repeated-fail:build", text: "重复失败" },
];
const evaluation = {
  liveIssues: issues, activeHighIssues: issues, slowTools: [], repeatedFails: [],
  stallMs: null, stuckText: null, testStatus: null, todos: [], hasIncompleteTodo: false,
  todoDrift: false, hasActiveAlert: true, efficiencyBits: [],
};
const mainId = "qa-main";
const scenario = new URL(location.href).searchParams.get("case");
// 暗色用例使用容量 2 的真实 Store，并模拟打开的主面板，便于稳定触发 LRU。
const store = createTrackedAgentStore(scenario === "idle" ? { maxLastKnownUsageEntries: 2 } : undefined);
if (scenario === "idle") store.pinAgent(mainId);
const iso = (ms: number) => new Date(ms).toISOString();
// 暗色用例留出时间轴空间，先推进 47 秒元数据，再提交 5 秒前的真实新消息时间。
const mountedAt = Date.now() - (scenario === "idle" ? 60_000 : 0);
const standardUsage = {
  contextWindowUsedTokens: 82000, inputTokens: 1800, cachedInputTokens: 87000, outputTokens: 164,
};
const active = {
  id: mainId, provider: "antigravity", status: "running", createdAt: iso(mountedAt - 1_110_000),
  activeTurn: { turnId: "qa-turn", startedAt: iso(mountedAt - 252_000) },
  updatedAt: iso(mountedAt), lastUsage: standardUsage,
} as const;
const child = {
  id: "qa-child", parentAgentId: mainId, title: "子 Agent", provider: "codex", status: "running",
  createdAt: iso(mountedAt - 45_000), updatedAt: iso(mountedAt),
} as const;
const withAlerts = scenario === "narrow" || scenario === "mobile";
const children = ["zero", "fallback", "empty"].includes(scenario ?? "") ? [] : [child];
const theme = { colors: scenario === "idle" ? darks : lights };
document.body.style.backgroundColor = theme.colors.surface1;
let visible = true;
let ticks = 0;
let timer = 0;
const clicks: string[] = [];
const errors: string[] = [];
window.addEventListener("error", (event) => errors.push(event.message));
window.addEventListener("unhandledrejection", (event) => errors.push(String(event.reason)));

function render() {
  const mainAgent = store.get(mainId);
  syncSubagentDock({
    platform: "web", anchorEl: document.querySelector("#anchor"), parentAgentId: mainId,
    visible, subagents: children, archivingIds: new Set(), theme,
    hud: {
      mainAgent, mainAgentStatus: mainAgent?.status, mainAgentUsage: store.getLastKnownUsage(mainId),
      mainAgentTurnTiming: store.getTurnTiming(mainId), activeTurnId: mainAgent?.activeTurn?.turnId,
      evaluation: withAlerts ? evaluation : null,
      remoteState: withAlerts ? {
        agentId: mainId, summary: null, summaryRunning: false, subagentSummaries: {},
        autoSteer: { turnId: "qa-turn", count: 1, maxPerTurn: 2, lastSteerAt: iso(mountedAt), lastIssueKey: issues[0].key },
      } : null,
    },
    onSteer: (issueKey) => { clicks.push(`steer:${issueKey}`); },
    onRefreshSummary: () => { clicks.push("refresh"); },
    onToggleCollapse: () => { clicks.push("collapse"); visible = false; render(); },
    onSelectSubagent: () => {}, onArchiveSubagent: async () => {},
  });
}

const unsubscribe = store.subscribe(mainId, render);
const partial = { contextWindowUsedTokens: 89000 };
const invalid: SubagentSnapshotLike = { id: mainId, provider: active.provider, status: "idle", updatedAt: "invalid" };
if (scenario === "empty" || scenario === "fallback") {
  store.upsert(scenario === "fallback" ? { ...invalid, lastUsage: { contextWindowUsedTokens: 82400 } } : invalid);
} else {
  store.upsert(active);
}
if (scenario === "running") {
  // 宿主替身仅提供每秒重渲染通知，时间取浏览器实时时钟，文案由真实组件生成。
  timer = window.setInterval(() => { ticks += 1; render(); }, 1000);
}
const idleAt = mountedAt + 3000;
Object.assign(window, { dockQA: {
  clicks, errors,
  tickEvidence: () => ({ ticks, ageMs: Date.now() - mountedAt }),
  usage: () => ({ snapshot: store.get(mainId)?.lastUsage, merged: store.getLastKnownUsage(mainId) }),
  stream: () => { store.upsert({ ...active, lastUsage: partial, updatedAt: iso(Date.now()) }); },
  idle: () => store.upsert({ ...active, status: "idle", activeTurn: null, updatedAt: iso(idleAt), lastUsage: partial }),
  unrelatedIdleUpdate: () => store.upsert({
    ...active, status: "idle", activeTurn: null, updatedAt: iso(idleAt + 47000), lastUsage: partial,
  }),
  // 重放已结算回合的原始 running 快照，携带更旧的 Token 用量。
  replayOldRunning: () => store.upsert(active),
  // 普通会话写入超限后，采集淘汰结果供浏览器断言。
  pressureUsageCache: () => {
    for (const id of ["qa-other-1", "qa-other-2", "qa-other-3"]) {
      store.upsert({ ...active, id });
    }
    return {
      oldTiming: store.getTurnTiming("qa-other-1"), oldUsage: store.getLastKnownUsage("qa-other-1"),
      newestRetained: Boolean(store.getTurnTiming("qa-other-3") && store.getLastKnownUsage("qa-other-3")),
    };
  },
  // 宿主发送新消息时仍携带旧 activeTurn，保留该字段以验证回合起点纠正。
  restartWithOldTurn: () => {
    const now = Date.now();
    store.upsert({ ...active, lastUserMessageAt: iso(now - 5000), updatedAt: iso(now), lastUsage: partial });
  },
} });
window.addEventListener("pagehide", () => {
  window.clearInterval(timer);
  unsubscribe();
  // 与暗色用例的模拟面板挂载对应，结束时释放保护引用。
  if (scenario === "idle") store.unpinAgent(mainId);
  unmountSubagentDock("web", mainId);
});
