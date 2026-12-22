import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import contribute from "../../../index.client";
import { isSubagentDockMounted } from "../../../client/web";
import { readDockUiState } from "../../../client/ui-state";
import type { SubagentSnapshotLike } from "../../../shared/subagents";

const scenario = new URL(location.href).searchParams.get("case") ?? "light";
const now = Date.now();
const iso = (offset = 0) => new Date(now + offset).toISOString();
const mainId = "qa-main";
const baseUsage = { contextWindowUsedTokens: 82000, inputTokens: 1800, cachedInputTokens: 87000, outputTokens: 164 };
const main: SubagentSnapshotLike = {
  id: mainId, workspaceId: "qa-ws", provider: "codex", status: "running",
  createdAt: iso(-1_110_000), updatedAt: iso(), lastUsage: baseUsage,
  activeTurn: { turnId: "turn-main", startedAt: iso(-252_000) },
};
const baseChild: SubagentSnapshotLike = {
  id: "", parentAgentId: mainId, workspaceId: "qa-ws", provider: "antigravity",
  model: "antigravity/gemini-4-hydrogen", status: "running", createdAt: iso(-120_000),
  updatedAt: iso(), lastUsage: { contextWindowUsedTokens: 18000, outputTokens: 320 },
};
const children: SubagentSnapshotLike[] = [
  { ...baseChild, id: "done", title: "已完成 · 汇总回归证据", status: "idle", updatedAt: iso(-1_000) },
  { ...baseChild, id: "older", title: "较早 · 复核移动端交互", updatedAt: iso(-19_000) },
  { ...baseChild, id: "attention", title: "告警 · 检查服务依赖", requiresAttention: true, updatedAt: iso(-29_000),
    activeTurn: { turnId: "turn-child", startedAt: iso(-120_000) } },
  { ...baseChild, id: "newer", title: "较新 · 验证 Dock 渲染", updatedAt: iso(-9_000) },
].filter((child) => scenario !== "three" || child.id !== "done");
const agents = [main, ...children];
const fakeBlocked = "未观察到明确阻塞；但 PRD 编辑尚未完成…";
const realBlocked = [
  "测试环境的账号同步服务返回 503，导致依赖认证的接口验收全部暂停。",
  "生产一致性检查已确认配置版本正确，连接池和凭据加载均已通过，唯一失败点位于认证服务的上游路由。",
  "需要环境维护人确认服务实例健康状态并完成路由恢复，随后重新运行鉴权、回调和取消重试三条链路。",
  "恢复前无法签署接口验收。排查记录已保存，恢复后按顺序复验请求追踪、状态回写和审计日志，并核对重复请求的处理结果。",
  "最后一项是重新生成完整的回归报告并确认服务恢复时间。",
].join("");
const summary = {
  goal: "完成会话状态面板的布局和交互验收",
  progressDone: "已通过类型检查与基线测试",
  progressCurrent: "核对滚动位置、告警清洗和触控命中",
  blocked: scenario === "fake" ? fakeBlocked : realBlocked,
  reviewFindings: [{ issue: "复核滚动位置与摘要按钮节点", severity: "medium", fixed: false }],
  runner: "pi", model: "qa-fixture", updatedAt: iso(),
};
const remote = {
  agentId: mainId, summary, summaryRunning: false,
  autoSteer: { turnId: "turn-main", count: 0, maxPerTurn: 2, lastSteerAt: null, lastIssueKey: null },
  subagentSummaries: {
    attention: { agentId: "attention", summary: { ...summary, goal: "检查依赖环境", blocked: fakeBlocked }, summaryRunning: false },
    newer: { agentId: "newer", summary: null, summaryRunning: true },
    older: { agentId: "older", summary: { ...summary, goal: "验证窄屏触控", blocked: undefined }, summaryRunning: false },
  },
};
const dispatch = [
  "PROMPT=$(cat <<'EOF'", "请运行 npm test 并汇报结果", "EOF", ")",
  'paseo-profile-run --profile worker-agy-neon --prompt "$PROMPT"',
].join("\n");
const shellEntry = {
  turnId: "turn-main", timestamp: iso(-6_000), item: {
    type: "tool_call", callId: "dispatch", name: "shell", status: "completed", error: null,
    detail: { type: "shell", command: dispatch, output: "", exitCode: 0 },
  },
};
function entriesFor(id: string) {
  const entries = id === mainId ? [shellEntry] : [];
  if ((scenario !== "high" && id !== "attention") || (id !== mainId && id !== "attention")) return entries;
  for (const [i, age] of [25_000, 14_000].entries()) {
    entries.push({
      turnId: id === mainId ? "turn-main" : "turn-child", timestamp: iso(-age),
      item: { type: "tool_call", callId: id + i, name: "read", status: "failed",
        error: "ENOENT", detail: { type: "read", filePath: "/fixture/" + id + "-config.json" } },
    });
  }
  return entries;
}
const light = {
  surface0: "#ffffff", surface1: "#f6f8fb", surface2: "#e8edf5", border: "#c7cfdb",
  foreground: "#182132", foregroundMuted: "#475871", accent: "#1757ac",
  accentForeground: "#ffffff", statusSuccess: "#177245", statusWarning: "#925000", statusDanger: "#ab2639",
};
const dark = {
  surface0: "#191e27", surface1: "#222934", surface2: "#303a4a", border: "#49566b",
  foreground: "#f5f7ff", foregroundMuted: "#bdc9dc", accent: "#81b6ff",
  accentForeground: "#111522", statusSuccess: "#6edba1", statusWarning: "#ffbe6b", statusDanger: "#ff8293",
};
let colors = light;
document.body.style.backgroundColor = colors.surface1;
let upsert: (event: unknown) => void;
let button: any;
let ticks = 0;
let timer: number | undefined;
let refreshes = 0;
let closing = false;
const errors: string[] = [];
Object.assign(window, { qaErrors: errors });
window.addEventListener("error", (event) => errors.push(event.message));
window.addEventListener("unhandledrejection", (event) => errors.push(String(event.reason)));

const root = createRoot(document.querySelector("#pill")!);
function renderPill() {
  if (!button || closing) return;
  const props = { context: "agent", agentId: mainId, workspaceId: "qa-ws", host: { id: "qa-host" },
    layout: { platform: "web" }, theme: { colors }, size: 14, color: colors.foreground };
  root.render(h("button", { id: "qa-pill", type: "button", title: button.title,
    onClick: button.behavior.onPress }, h(button.icon, props), button.label));
}
function installToolbar() {
  const composer = document.querySelector("#composer")!;
  const toolbar = document.createElement("div");
  toolbar.setAttribute("data-testid", "agent-controls-toolbar");
  composer.append(toolbar);
}
if (scenario !== "late" && scenario !== "premount") installToolbar();
const dispose = contribute({
  addComposerPill(options: any) {
    button = options.button;
    renderPill();
    return { update(patch: any) { Object.assign(button, patch); renderPill(); }, remove() {} };
  },
  addSettingsScreen: () => () => {},
  addTimelineRenderer: () => () => {},
  paseo: {
    agents: {
      list: async () => ({ entries: agents.map((agent) => ({ agent })), pageInfo: { hasMore: false },
        subscription: { release() {} } }),
      subscribe(fn: typeof upsert) { upsert = fn; return () => {}; },
      ref: (id: string) => ({ timeline: {
        subscribe: () => () => {},
        refetch: async () => ({ agent: agents.find((agent) => agent.id === id), entries: entriesFor(id) }),
      }}),
    },
  },
  async rpc(contract: any) {
    if (contract.name === "session-dock.refresh-summary") refreshes++;
    return contract.output.parse({ ok: true, code: "OK", state: remote, message: "QA fixture" });
  },
} as any);

function tick() {
  ticks++;
  upsert({ kind: "upsert", agent: { ...main, updatedAt: new Date().toISOString(),
    lastUsage: { ...baseUsage, contextWindowUsedTokens: 82_000 + ticks * 1_000 } } });
}
Object.assign(window, { dockQA: {
  errors, dispatch, realBlocked, fakeBlocked,
  snapshot: () => ({ mounted: isSubagentDockMounted(mainId), state: readDockUiState(mainId),
    ticks, refreshes, errors: [...errors], pillTitle: button?.title, pillLabel: button?.label }),
  installToolbar,
  // 改变真实结构签名，同时保留原时间戳和行高，供重绘后的滚动断言使用。
  renameOlder(title: string) {
    const older = children.find((child) => child.id === "older")!;
    upsert({ kind: "upsert", agent: { ...older, title } });
  },
  setDark() { colors = dark; document.body.style.backgroundColor = colors.surface1; renderPill(); },
  startTicks(ms: number) { clearInterval(timer); timer = window.setInterval(tick, ms); },
  stopTicks() { clearInterval(timer); },
} });
window.addEventListener("pagehide", () => {
  closing = true;
  clearInterval(timer);
  dispose();
  root.unmount();
});
