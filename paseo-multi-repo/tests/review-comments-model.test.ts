import assert from "node:assert/strict"; // 引入严格断言模块验证路由、脱敏、二次复核与 SDK 0.18.1 投递契约
import test from "node:test"; // 引入 Node 原生测试框架遵循仓库单测规范
import type { DiffHunk, RepoBinding } from "../shared/schema"; // 引入已冻结的共享模型类型
import { buildRepoSessionCreateOptions } from "../client/sidebar/sidebar-model"; // 引入既有子仓 Worker 构造器用于逐字段比对
import type { DiffReviewComment } from "../client/store/ui-store"; // 引入批注记录类型
import {
  buildFixCommentsPrompt, // 唯一最终 Prompt 构造与脱敏出口
  buildWorkspaceRootSessionCreateOptions, // 聚合 Lead 会话根构造器
  createFixCommentsDispatchBarrier, // 防连点并发屏障
  dispatchFixCommentsBatch, // 逐仓独立投递协调器
  extractContextLines, // 前后最多 3 行代码上下文摘录
  groupDraftCommentsByRepo, // 按子仓分组待发 draft 批注
  isAgentBusyForDispatch, // 统一运行态忙碌判定
  resolveDefaultFixRoute, // 3 级默认路由解析（复用 sidebar-model）
  resolveSplitCellAnchor, // Split 视图左右行锚点解析
  resolveUnifiedLineAnchor, // Unified 视图增删/上下文行锚点解析
  sanitizeDispatchErrorMessage, // 失败 toast/日志脱敏与防整段代码泄露
  sanitizePromptSensitiveText, // 统一凭据/令牌脱敏纯函数
  type FixCommentAgentSnapshot, // 兼容 PluginAgentSnapshot 的最小 Agent 视图
  type FixCommentsDispatchSdk, // Paseo 0.18.1 SDK 最小调用接口
} from "../client/changes/review-comments-model"; // 引入待验证的 T3 纯逻辑模块

const WORKSPACE_ID = "ws-multi-01"; // 测试用多仓工作区 ID
const HOST_ID = "host-local"; // 测试用宿主 ID
const WORKSPACE_KEY = `${HOST_ID}:${WORKSPACE_ID}`; // 测试用工作区作用域键

const REPO_A: RepoBinding = { // 测试子仓 A 定义
  id: "repo-a", // 子仓 ID
  projectId: "proj-a", // 改动原因：补齐 RepoBinding 必填 projectId 字段通过 tsc 校验；业务背景：对齐 shared/schema 冻结契约；影响范围：review-comments-model.test.ts 夹具
  alias: "api", // 子仓别名
  repoRoot: "/repos/api", // 改动原因：改用 RepoBinding 规范字段 repoRoot 替代非法 sourceRepoPath；业务背景：通过严格类型检查；影响范围：review-comments-model.test.ts 夹具
  worktreePath: "/worktrees/ws-multi-01/api", // 子仓 worktree 绝对路径
  branch: "feat/mrp2-a", // 子仓当前分支
  baseBranch: "main", // 对比基准分支
}; // 结束 REPO_A

const REPO_B: RepoBinding = { // 测试子仓 B 定义
  id: "repo-b", // 子仓 ID
  projectId: "proj-b", // 补齐 RepoBinding 必填 projectId 字段通过 tsc 校验
  alias: "web", // 子仓别名
  repoRoot: "/repos/web", // 改用 RepoBinding 规范字段 repoRoot 对齐冻结契约
  worktreePath: "/worktrees/ws-multi-01/web", // 子仓 worktree 绝对路径
  branch: "feat/mrp2-b", // 子仓当前分支
  baseBranch: "main", // 对比基准分支
}; // 结束 REPO_B

const ALL_REPOS: readonly RepoBinding[] = [REPO_A, REPO_B]; // 测试工作区子仓列表

/** 构造测试用 Agent 快照夹具。 */
function makeAgent(
  overrides: Partial<FixCommentAgentSnapshot> & { readonly id: string },
): FixCommentAgentSnapshot { // 辅助 Agent 构造器
  return { // 返回完整合规快照
    hostId: HOST_ID, // 同宿主
    workspaceId: WORKSPACE_ID, // 同工作区
    provider: "claude/sonnet", // 默认模型
    status: "idle", // 默认空闲
    title: "默认会话", // 默认标题
    cwd: "/worktrees/ws-multi-01", // 默认工作区根 cwd
    backgroundWork: { count: 0 }, // 默认无后台工作
    updatedAt: "2026-12-01T00:00:00.000Z", // 默认更新时间
    ...overrides, // 应用自定义覆写
  }; // 结束返回
} // 结束 makeAgent

/** 构造测试用 DiffReviewComment 夹具。 */
function makeComment(
  overrides: Partial<DiffReviewComment> & { readonly id: string; readonly repoId: string; readonly repoAlias: string },
): DiffReviewComment { // 辅助批注构造器
  return { // 返回合法 draft 批注
    workspaceKey: WORKSPACE_KEY, // 工作区键
    filePath: "src/index.ts", // 文件路径
    scope: "unstaged", // 变更作用域
    side: "new", // 新行侧
    lineNumber: 12, // 1-based 行号
    contextLines: [" const a = 1;", "+const b = 2;"], // 正常代码上下文
    body: "请补全错误处理", // 普通批注意见
    status: "draft", // 默认草稿态
    updatedAt: "2026-12-01T00:00:00.000Z", // 更新时间
    ...overrides, // 应用覆写
  }; // 结束返回
} // 结束 makeComment

test("TC-MRP2001-23: 3 级默认路由（A 仓最新 running > 旧 idle 且均可改选、B 回退最近 Lead、无专属且无 Lead 或仅兄弟 Worker 时默认新建且兄弟零投递、过滤 closed/archived）", () => { // 覆盖 TC-MRP2001-23 全量断言
  const agentAOldIdle = makeAgent({ // A 仓较旧的 idle 专属会话
    id: "ag-a-idle-old",
    status: "idle",
    title: "[api] 老会话",
    metadata: { multiRepoRepoAlias: "api", multiRepoRepoId: "repo-a" },
    updatedAt: "2026-12-01T00:01:00.000Z",
  });
  const agentANewRunning = makeAgent({ // A 仓更新的 running 专属会话（应优先于较旧 idle）
    id: "ag-a-running-new",
    status: "running",
    title: "[api] 新会话",
    metadata: { multiRepoRepoAlias: "api", multiRepoRepoId: "repo-a" },
    updatedAt: "2026-12-01T00:05:00.000Z",
  });
  const agentAClosed = makeAgent({ // A 仓最新但已 closed 的会话（必须过滤）
    id: "ag-a-closed",
    status: "closed",
    title: "[api] 已关闭",
    metadata: { multiRepoRepoAlias: "api", multiRepoRepoId: "repo-a" },
    updatedAt: "2026-12-01T00:10:00.000Z",
  });
  const agentAArchived = makeAgent({ // A 仓最新但已 archived 的会话（必须过滤）
    id: "ag-a-archived",
    status: "idle",
    archivedAt: "2026-12-01T00:09:00.000Z",
    title: "[api] 已归档",
    metadata: { multiRepoRepoAlias: "api", multiRepoRepoId: "repo-a" },
    updatedAt: "2026-12-01T00:11:00.000Z",
  });
  const leadOld = makeAgent({ // 较旧聚合 Lead 会话
    id: "ag-lead-old",
    status: "idle",
    title: "聚合总控旧会话",
    updatedAt: "2026-12-01T00:02:00.000Z",
  });
  const leadNew = makeAgent({ // 最近聚合 Lead 会话（B 仓无专属时应回退此项）
    id: "ag-lead-new",
    status: "idle",
    title: "聚合总控新会话",
    updatedAt: "2026-12-01T00:06:00.000Z",
  });

  const mixedAgents = [agentAOldIdle, agentANewRunning, agentAClosed, agentAArchived, leadOld, leadNew]; // 混合场景快照

  // 1) A 仓优先选中更新的 running 专属会话，同时候选中保留较旧 idle 供用户改选，closed/archived 全部过滤
  const routeA = resolveDefaultFixRoute("repo-a", mixedAgents, ALL_REPOS); // 解析 A 仓默认路由
  assert.equal(routeA.defaultTarget.kind, "existing-agent"); // 默认命中已有会话
  if (routeA.defaultTarget.kind === "existing-agent") { // 类型收窄断言
    assert.equal(routeA.defaultTarget.agentId, "ag-a-running-new"); // 更新的 running 优先于更旧 idle
    assert.equal(routeA.defaultTarget.role, "repo-worker"); // 标识为子仓专属 Worker
    assert.equal(routeA.defaultTarget.busy, true); // 标示实时忙碌态
    assert.equal(routeA.defaultTarget.recommendedBusyBehavior, "steer"); // 运行中首次推荐 steer
  }
  const selectableIdsA = routeA.candidateAgents.map((c) => c.agent.id); // 提取 A 仓全部可选会话 ID
  assert.ok(selectableIdsA.includes("ag-a-running-new")); // 包含新 running
  assert.ok(selectableIdsA.includes("ag-a-idle-old")); // 包含旧 idle 供一键改选
  assert.equal(selectableIdsA.includes("ag-a-closed"), false); // 过滤 closed
  assert.equal(selectableIdsA.includes("ag-a-archived"), false); // 过滤 archived

  // 2) B 仓无专属会话 -> 回退最近聚合 Lead（leadNew）
  const routeB = resolveDefaultFixRoute("repo-b", mixedAgents, ALL_REPOS); // 解析 B 仓默认路由
  assert.equal(routeB.defaultTarget.kind, "existing-agent"); // 回退命中 Lead
  if (routeB.defaultTarget.kind === "existing-agent") { // 类型收窄断言
    assert.equal(routeB.defaultTarget.agentId, "ag-lead-new"); // 选最近聚合 Lead
    assert.equal(routeB.defaultTarget.role, "workspace-lead"); // 标识为聚合 Lead
    assert.equal(routeB.defaultTarget.busy, false); // idle 状态
  }
  // 严禁把 A 仓专属 Worker 混入 B 仓候选列表
  assert.equal(routeB.candidateAgents.some((c) => c.agent.id.startsWith("ag-a-")), false); // 兄弟仓 Worker 零混入

  // 3) 全无会话 -> 默认 create-repo-session
  const routeEmpty = resolveDefaultFixRoute("repo-a", [], ALL_REPOS); // 空会话场景
  assert.equal(routeEmpty.defaultTarget.kind, "create-repo-session"); // 默认新建目标子仓会话
  assert.equal(routeEmpty.candidateAgents.length, 0); // 无已有会话候选

  // 4) 仅有兄弟仓 Worker（B 仓有 Worker，无 A 仓 Worker 且无 Lead）-> A 仓默认 create-repo-session，兄弟仓 Worker 零投递
  const onlySiblingWorkers = [
    makeAgent({
      id: "ag-b-worker-only",
      status: "idle",
      title: "[web] 仅 B 仓 Worker",
      metadata: { multiRepoRepoAlias: "web", multiRepoRepoId: "repo-b" },
      updatedAt: "2026-12-01T00:08:00.000Z",
    }),
  ];
  const routeOnlySibling = resolveDefaultFixRoute("repo-a", onlySiblingWorkers, ALL_REPOS); // 仅有兄弟仓 Worker 场景
  assert.equal(routeOnlySibling.defaultTarget.kind, "create-repo-session"); // 必须落第 3 级新建目标子仓会话
  assert.equal(routeOnlySibling.candidateAgents.length, 0); // 兄弟仓 Worker 不得进入候选
}); // 结束 TC-MRP2001-23 测试

test("TC-MRP2001-24: Unified/Split 行锚点与边界前后 3 行上下文、脱敏一致性（send/Worker create/Lead create/预览逐字一致）、SDK 0.18.1 调用形态与零 queue", async () => { // 覆盖 TC-MRP2001-24 全部断言
  // 1) Unified & Split 行锚点与文件边界前后最多 3 行上下文
  const hunk: DiffHunk = { // 构造 8 行 Hunk 测试首尾与中间边界
    header: "@@ -1,6 +1,7 @@",
    oldStart: 1,
    oldCount: 6,
    newStart: 1,
    newCount: 7,
    lines: [
      { kind: "context", oldLineNumber: 1, newLineNumber: 1, content: "line-1" },
      { kind: "remove", oldLineNumber: 2, newLineNumber: null, content: "removed-2" },
      { kind: "add", oldLineNumber: null, newLineNumber: 2, content: "added-2" },
      { kind: "context", oldLineNumber: 3, newLineNumber: 3, content: "line-3" },
      { kind: "context", oldLineNumber: 4, newLineNumber: 4, content: "line-4" },
      { kind: "context", oldLineNumber: 5, newLineNumber: 5, content: "line-5" },
      { kind: "add", oldLineNumber: null, newLineNumber: 6, content: "added-6" },
      { kind: "context", oldLineNumber: 6, newLineNumber: 7, content: "line-7-end" },
    ],
    split: [
      { old: { lineNumber: 1, kind: "context", content: "line-1" }, new: { lineNumber: 1, kind: "context", content: "line-1" } },
      { old: { lineNumber: 2, kind: "remove", content: "removed-2" }, new: { lineNumber: 2, kind: "add", content: "added-2" } },
      { old: null, new: { lineNumber: 6, kind: "add", content: "added-6" } },
    ],
  };

  // Unified 抽样删除行与新增行
  assert.deepEqual(resolveUnifiedLineAnchor(hunk.lines[1]!), { side: "old", lineNumber: 2 }); // 删除行 -> old L2
  assert.deepEqual(resolveUnifiedLineAnchor(hunk.lines[2]!), { side: "new", lineNumber: 2 }); // 新增行 -> new L2
  // Split 抽样删除行与新增行
  assert.deepEqual(resolveSplitCellAnchor("old", hunk.split[1]!.old), { side: "old", lineNumber: 2 }); // Split 左栏删除行
  assert.deepEqual(resolveSplitCellAnchor("new", hunk.split[1]!.new), { side: "new", lineNumber: 2 }); // Split 右栏新增行
  assert.equal(resolveSplitCellAnchor("old", hunk.split[2]!.old), null); // 空占位栏返回 null

  // 文件顶部边界：目标在下标 1（前面仅 1 行），后面最多 3 行 -> 共 1 + 1 + 3 = 5 行
  const topCtx = extractContextLines(hunk, "old", 2);
  assert.equal(topCtx.length, 5); // 不越界且后向截齐 3 行
  assert.equal(topCtx[0], " line-1"); // 首行保留
  assert.equal(topCtx[1], "-removed-2"); // 目标行保留
  assert.equal(topCtx[4], " line-4"); // 向后第 3 行

  // 文件底部边界：目标在下标 6（后面仅 1 行），前面最多 3 行 -> 共 3 + 1 + 1 = 5 行
  const bottomCtx = extractContextLines(hunk, "new", 6);
  assert.equal(bottomCtx.length, 5); // 前向最多 3 行且尾部不越界
  assert.equal(bottomCtx[0], " line-3"); // 向前第 3 行
  assert.equal(bottomCtx[3], "+added-6"); // 目标行
  assert.equal(bottomCtx[4], " line-7-end"); // 末行

  // 2) 统一脱敏：分别在批注正文与代码上下文植入合成 URL 凭据、Authorization Bearer/Basic 值与独立令牌
  const synthUrlCredBody = "https://alice:body_url_secret_01@git.example.com/a.git"; // 正文合成 URL 凭据
  const synthAuthBearerBody = "Authorization: Bearer body_bearer_secret_02"; // 正文合成 Bearer 头
  const synthAuthBasicBody = "Authorization: Basic Ym9keV9iYXNpY19zZWNyZXRfMDM="; // 正文合成 Basic 头
  const synthTokenBody = "ghp_bodyTokenSecret04abcdef123456"; // 正文合成 GitHub 令牌
  const synthStandaloneBearerBody = "Bearer body_standalone_tok_05"; // 正文独立 Bearer 令牌

  const synthUrlCredCtx = "const u = 'https://bob:ctx_url_secret_11@api.example.com/v1';"; // 上下文合成 URL 凭据
  const synthAuthBearerCtx = "// Authorization: Bearer ctx_bearer_secret_12"; // 上下文合成 Bearer 头
  const synthAuthBasicCtx = "// Authorization: Basic Y3R4X2Jhc2ljX3NlY3JldF8xMw=="; // 上下文合成 Basic 头
  const synthTokenCtx = "const key = 'sk-ctxSecretToken14abcdef123456';"; // 上下文合成 sk- 令牌
  const synthNormalCtx = "const timeoutMs = 15000; // keep-normal-code"; // 正常代码上下文

  const secretsToCheck = [ // 全部合成明文秘密列表（在任何输出中均必须零命中）
    "body_url_secret_01",
    "body_bearer_secret_02",
    "Ym9keV9iYXNpY19zZWNyZXRfMDM=",
    "ghp_bodyTokenSecret04abcdef123456",
    "body_standalone_tok_05",
    "ctx_url_secret_11",
    "ctx_bearer_secret_12",
    "Y3R4X2Jhc2ljX3NlY3JldF8xMw==",
    "sk-ctxSecretToken14abcdef123456",
  ]; // 结束秘密清单

  const draftA = makeComment({ // A 仓待发 draft 批注
    id: "rc-a-1",
    repoId: "repo-a",
    repoAlias: "api",
    filePath: "src/auth/client.ts",
    scope: "unstaged",
    side: "new",
    lineNumber: 42,
    contextLines: [synthUrlCredCtx, synthAuthBearerCtx, synthAuthBasicCtx, synthTokenCtx, synthNormalCtx],
    body: [
      "请勿硬编码凭据，清理以下示例：",
      synthUrlCredBody,
      synthAuthBearerBody,
      synthAuthBasicBody,
      synthTokenBody,
      synthStandaloneBearerBody,
    ].join("\n"),
  });
  const sentIgnoredA = makeComment({ // A 仓已发 sent 批注（不得混入待发分组）
    id: "rc-a-sent",
    repoId: "repo-a",
    repoAlias: "api",
    status: "sent",
    sentToAgentId: "ag-old",
    body: "已发不应再次打包",
  });
  const draftB = makeComment({ // B 仓待发 draft 批注
    id: "rc-b-1",
    repoId: "repo-b",
    repoAlias: "web",
    filePath: "src/App.tsx",
    scope: "staged",
    side: "old",
    lineNumber: 8,
    contextLines: ["-oldRender()"],
    body: "仅属 B 仓的批注",
  });

  // 按仓分组仅包含 draft 且逐仓隔离
  const grouped = groupDraftCommentsByRepo([draftA, sentIgnoredA, draftB], ALL_REPOS); // 分组待发草稿
  assert.equal(grouped.length, 2); // A 与 B 两组
  assert.deepEqual(grouped[0]?.comments.map((c) => c.id), ["rc-a-1"]); // A 组仅含 A draft
  assert.deepEqual(grouped[1]?.comments.map((c) => c.id), ["rc-b-1"]); // B 组仅含 B draft

  // 弹窗预览 Prompt：检查脱敏精度与正常信息完整保留
  const previewPromptA = buildFixCommentsPrompt(REPO_A, [draftA]); // 生成弹窗最终预览文本
  for (const secret of secretsToCheck) { // 明文凭据零命中
    assert.equal(previewPromptA.includes(secret), false, `预览 Prompt 泄露了明文凭据: ${secret}`);
  }
  assert.ok(previewPromptA.includes("https://***@git.example.com/a.git")); // URL 凭据脱敏为 ://***@
  assert.ok(previewPromptA.includes("https://***@api.example.com/v1")); // 上下文 URL 凭据脱敏为 ://***@
  assert.ok(previewPromptA.includes("Authorization: [REDACTED]")); // Authorization 整值脱敏为 [REDACTED]
  assert.ok(previewPromptA.includes("Bearer [REDACTED]")); // 独立 Bearer 令牌脱敏
  assert.ok(previewPromptA.includes("[REDACTED]")); // 高危令牌前缀脱敏
  // 完整保留文件、行号、绝对路径/分支、普通批注意见与正常上下文
  assert.ok(previewPromptA.includes("src/auth/client.ts"));
  assert.ok(previewPromptA.includes("新行 L42"));
  assert.ok(previewPromptA.includes(REPO_A.worktreePath));
  assert.ok(previewPromptA.includes(REPO_A.branch));
  assert.ok(previewPromptA.includes("请勿硬编码凭据"));
  assert.ok(previewPromptA.includes(synthNormalCtx));
  assert.equal(previewPromptA.includes("仅属 B 仓的批注"), false); // 每仓仅含本仓 draft

  // 校验独立纯函数 sanitizePromptSensitiveText 对 AKIA / glpat- / xoxb- 同样脱敏
  assert.equal(sanitizePromptSensitiveText("AKIA1234567890ABCDEF"), "[REDACTED]");
  assert.equal(sanitizePromptSensitiveText("glpat-abcdefghij1234"), "[REDACTED]");
  assert.equal(sanitizePromptSensitiveText("xoxb-1234567890-abcdef"), "[REDACTED]");

  // 3) 校验 SDK 0.18.1 全部投递路径：idle send、busy steer、busy interrupt、新建 Worker、新建 Lead；严禁 queue/initialPrompt/top-level create/外层 cwd/workspaceId
  const sendCalls: Array<{ readonly agentId: string; readonly prompt: string; readonly options?: unknown }> = []; // 记录全部 send 调用
  const wsCreateCalls: Array<{ readonly workspace: string; readonly options: Record<string, unknown> }> = []; // 记录全部 workspaces.ref(ws).agents.create 调用
  const topLevelCreateCalls: unknown[] = []; // 严禁调用顶层 agents.create

  let nextCreatedHandleId = "handle-real-worker-999"; // 故意与任何夹具目标键不同，核对回写来自 handle.id
  const mockSdk: FixCommentsDispatchSdk & { readonly agents: { create?: (o: unknown) => Promise<unknown> } } = {
    agents: {
      ref: (agentRefOrId) => {
        const id = typeof agentRefOrId === "string" ? agentRefOrId : agentRefOrId.id;
        return {
          send: async (prompt, options) => {
            sendCalls.push({ agentId: id, prompt, options });
          },
        };
      },
      create: async (opts: unknown) => {
        topLevelCreateCalls.push(opts);
        return { id: "forbidden-top-level" };
      },
    },
    workspaces: {
      ref: (ws) => {
        const wsId = typeof ws === "string" ? ws : ws.id;
        return {
          agents: {
            create: async (options) => {
              wsCreateCalls.push({ workspace: wsId, options: options as unknown as Record<string, unknown> });
              return { id: nextCreatedHandleId };
            },
          },
        };
      },
    },
  };

  const idleAgent = makeAgent({ id: "ag-idle-1", status: "idle" });
  const runningAgent = makeAgent({ id: "ag-run-1", status: "running" });

  // 3a) idle 直发：send(prompt) 无第 2 参数且与预览逐字一致
  const sentCallbacks: Array<{ repoId: string; ids: readonly string[]; agentId: string }> = [];
  const idleRes = await dispatchFixCommentsBatch({
    workspaceId: WORKSPACE_ID,
    workspaceRef: WORKSPACE_ID,
    workspaceName: "multi-demo",
    groups: [{ repo: REPO_A, comments: [draftA], action: { kind: "existing-agent", agentId: "ag-idle-1", expectedBusy: false } }],
    sdk: mockSdk,
    getLatestAgents: () => [idleAgent],
    resolveProviderModel: async () => "claude/sonnet",
    onRepoSucceeded: (repoId, ids, agentId) => sentCallbacks.push({ repoId, ids, agentId }),
  });
  assert.equal(idleRes[0]?.ok, true);
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0]?.agentId, "ag-idle-1");
  assert.equal(sendCalls[0]?.options, undefined); // idle 直发不传 activeTurnBehavior
  assert.equal(sendCalls[0]?.prompt, previewPromptA); // 与弹窗最终预览逐字一致
  assert.deepEqual(sentCallbacks[0], { repoId: "repo-a", ids: ["rc-a-1"], agentId: "ag-idle-1" });

  // 3b) running 显式 steer 与 interrupt 各 1 次，全程 queue 0 次
  await dispatchFixCommentsBatch({
    workspaceId: WORKSPACE_ID,
    workspaceRef: WORKSPACE_ID,
    groups: [{ repo: REPO_A, comments: [draftA], action: { kind: "existing-agent", agentId: "ag-run-1", expectedBusy: true, busyBehavior: "steer" } }],
    sdk: mockSdk,
    getLatestAgents: () => [runningAgent],
    resolveProviderModel: async () => "claude/sonnet",
    onRepoSucceeded: () => {},
  });
  await dispatchFixCommentsBatch({
    workspaceId: WORKSPACE_ID,
    workspaceRef: WORKSPACE_ID,
    groups: [{ repo: REPO_A, comments: [draftA], action: { kind: "existing-agent", agentId: "ag-run-1", expectedBusy: true, busyBehavior: "interrupt" } }],
    sdk: mockSdk,
    getLatestAgents: () => [runningAgent],
    resolveProviderModel: async () => "claude/sonnet",
    onRepoSucceeded: () => {},
  });
  assert.deepEqual(sendCalls[1]?.options, { activeTurnBehavior: "steer" });
  assert.deepEqual(sendCalls[2]?.options, { activeTurnBehavior: "interrupt" });
  assert.equal(sendCalls.some((c) => (c.options as { activeTurnBehavior?: string } | undefined)?.activeTurnBehavior === "queue"), false);

  // 3c) 新建子仓 Worker：经 workspaces.ref(ws).agents.create({ config, title, metadata, labels, prompt })，比对 buildRepoSessionCreateOptions，handle.id 回写 sentToAgentId
  nextCreatedHandleId = "handle-worker-xyz-777";
  const workerCallbacks: Array<{ repoId: string; ids: readonly string[]; agentId: string }> = [];
  const workerRes = await dispatchFixCommentsBatch({
    workspaceId: WORKSPACE_ID,
    workspaceRef: WORKSPACE_ID,
    groups: [{ repo: REPO_A, comments: [draftA], action: { kind: "create-repo-session" } }],
    sdk: mockSdk,
    getLatestAgents: () => [],
    resolveProviderModel: async () => "claude/sonnet",
    onRepoSucceeded: (repoId, ids, agentId) => workerCallbacks.push({ repoId, ids, agentId }),
  });
  assert.equal(workerRes[0]?.ok, true);
  assert.equal(workerRes[0]?.sentToAgentId, "handle-worker-xyz-777"); // 使用真实 PaseoAgentHandle.id
  assert.equal(workerCallbacks[0]?.agentId, "handle-worker-xyz-777");
  assert.equal(topLevelCreateCalls.length, 0); // 顶层 agents.create 调用为 0
  const workerCall = wsCreateCalls[0]!;
  assert.equal(workerCall.workspace, WORKSPACE_ID);
  assert.equal("initialPrompt" in workerCall.options, false); // 严禁传 initialPrompt
  assert.equal("cwd" in workerCall.options, false); // 严禁传外层 cwd
  assert.equal("workspaceId" in workerCall.options, false); // 严禁传外层 workspaceId
  assert.equal(workerCall.options.prompt, previewPromptA); // 与预览逐字相同且已脱敏
  const expectedWorkerOpts = buildRepoSessionCreateOptions({
    workspaceId: WORKSPACE_ID,
    repo: REPO_A,
    providerModel: "claude/sonnet",
    title: workerCall.options.title as string,
  });
  assert.deepEqual(workerCall.options.config, expectedWorkerOpts.config);
  assert.equal(workerCall.options.title, expectedWorkerOpts.title);
  assert.deepEqual(workerCall.options.metadata, {
    multiRepoRole: "service-worker",
    multiRepoWorkspaceId: WORKSPACE_ID,
    multiRepoRepoId: REPO_A.id,
    multiRepoRepoAlias: REPO_A.alias,
    multiRepoWorktreePath: REPO_A.worktreePath,
  });
  assert.deepEqual(workerCall.options.labels, expectedWorkerOpts.labels);

  // 3d) 新建聚合 Lead：仅传根构造器的 config/title 与 prompt，无子仓 metadata/labels
  nextCreatedHandleId = "handle-lead-abc-888";
  const leadCallbacks: Array<{ repoId: string; ids: readonly string[]; agentId: string }> = [];
  const leadRes = await dispatchFixCommentsBatch({
    workspaceId: WORKSPACE_ID,
    workspaceRef: WORKSPACE_ID,
    workspaceName: "multi-demo",
    groups: [{ repo: REPO_A, comments: [draftA], action: { kind: "create-workspace-session" } }],
    sdk: mockSdk,
    getLatestAgents: () => [],
    resolveProviderModel: async () => "claude/sonnet",
    onRepoSucceeded: (repoId, ids, agentId) => leadCallbacks.push({ repoId, ids, agentId }),
  });
  assert.equal(leadRes[0]?.ok, true);
  assert.equal(leadRes[0]?.sentToAgentId, "handle-lead-abc-888");
  assert.equal(leadCallbacks[0]?.agentId, "handle-lead-abc-888");
  const leadCall = wsCreateCalls[1]!;
  const expectedLeadOpts = buildWorkspaceRootSessionCreateOptions({
    providerModel: "claude/sonnet",
    workspaceName: "multi-demo",
    title: leadCall.options.title as string,
  });
  assert.deepEqual(Object.keys(leadCall.options).sort(), ["config", "prompt", "title"]); // 严格仅传 config/title/prompt
  assert.deepEqual(leadCall.options.config, expectedLeadOpts.config);
  assert.equal(leadCall.options.title, expectedLeadOpts.title);
  assert.equal(leadCall.options.prompt, previewPromptA); // 同样经唯一出口脱敏且逐字一致
  assert.equal("metadata" in leadCall.options, false); // 严禁子仓 metadata
  assert.equal("labels" in leadCall.options, false); // 严禁子仓 labels
  assert.equal("initialPrompt" in leadCall.options, false); // 严禁 initialPrompt
  assert.equal("cwd" in leadCall.options, false); // 严禁外层 cwd
  assert.equal("workspaceId" in leadCall.options, false); // 严禁外层 workspaceId
}); // 结束 TC-MRP2001-24 测试

test("TC-MRP2001-25: 确认瞬间运行态二次复核（running/initializing/backgroundWork/closed/消失均阻断保 draft）与 steer 抛错零自动降级", async () => { // 覆盖 TC-MRP2001-25 全场景
  const draftA = makeComment({ id: "rc-25", repoId: "repo-a", repoAlias: "api" }); // 待发草稿
  let sendCount = 0; // 记录 SDK send 调用次数
  let createCount = 0; // 记录 SDK create 调用次数
  let steerShouldThrow = true; // 控制 steer 模拟旧宿主抛错

  const mockSdk: FixCommentsDispatchSdk = {
    agents: {
      ref: () => ({
        send: async (_prompt, options) => {
          sendCount += 1;
          if (options?.activeTurnBehavior === "steer" && steerShouldThrow) {
            throw new Error("Unsupported activeTurnBehavior: steer");
          }
        },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async () => {
            createCount += 1;
            return { id: "handle-fallback-new" };
          },
        },
      }),
    },
  };

  // 校验统一忙碌判定覆盖三种忙碌形态
  assert.equal(isAgentBusyForDispatch(makeAgent({ id: "1", status: "running" })), true);
  assert.equal(isAgentBusyForDispatch(makeAgent({ id: "2", status: "initializing" })), true);
  assert.equal(isAgentBusyForDispatch(makeAgent({ id: "3", status: "idle", backgroundWork: { count: 1 } })), true);
  assert.equal(isAgentBusyForDispatch(makeAgent({ id: "4", status: "idle", backgroundWork: { count: 0 } })), false);

  // 1) 开弹窗时 idle（expectedBusy: false），确认前分别切为 running / initializing / backgroundWork.count > 0：全部阻断并首次推荐 steer
  const busyCases: readonly FixCommentAgentSnapshot[] = [
    makeAgent({ id: "ag-target", status: "running" }),
    makeAgent({ id: "ag-target", status: "initializing" }),
    makeAgent({ id: "ag-target", status: "idle", backgroundWork: { count: 2 } }),
  ];
  for (const latestSnapshot of busyCases) { // 逐一验证三类刚转忙碌场景
    let markedSent = 0;
    const res = await dispatchFixCommentsBatch({
      workspaceId: WORKSPACE_ID,
      workspaceRef: WORKSPACE_ID,
      groups: [{ repo: REPO_A, comments: [draftA], action: { kind: "existing-agent", agentId: "ag-target", expectedBusy: false } }],
      sdk: mockSdk,
      getLatestAgents: () => [latestSnapshot],
      resolveProviderModel: async () => "claude/sonnet",
      onRepoSucceeded: () => {
        markedSent += 1;
      },
    });
    assert.equal(res[0]?.ok, false); // 必须阻断
    assert.equal(res[0]?.outcome, "blocked_became_busy"); // 明确标记刚转运行态
    assert.equal(res[0]?.keepDraft, true); // 保留 draft
    assert.equal(res[0]?.recommendedBehavior, "steer"); // 首次推荐 steer
    assert.deepEqual(res[0]?.recommendedFallbacks, ["steer", "interrupt", "create-repo-session"]); // 三选一齐全
    assert.equal(markedSent, 0); // 绝不标记 sent
    assert.equal(sendCount, 0); // 零 SDK 调用
  }

  // 2) 确认前切为 closed 或从快照消失：阻断保 draft 并提示换目标
  for (const latestList of [[makeAgent({ id: "ag-target", status: "closed" })], [] as FixCommentAgentSnapshot[]]) {
    const res = await dispatchFixCommentsBatch({
      workspaceId: WORKSPACE_ID,
      workspaceRef: WORKSPACE_ID,
      groups: [{ repo: REPO_A, comments: [draftA], action: { kind: "existing-agent", agentId: "ag-target", expectedBusy: false } }],
      sdk: mockSdk,
      getLatestAgents: () => latestList,
      resolveProviderModel: async () => "claude/sonnet",
      onRepoSucceeded: () => assert.fail("closed/消失场景不得标记 sent"),
    });
    assert.equal(res[0]?.ok, false);
    assert.equal(res[0]?.outcome, "blocked_closed");
    assert.equal(res[0]?.keepDraft, true);
    assert.equal(sendCount, 0);
  }

  // 3) 用户明确选 steer 后模拟旧宿主抛错：保 draft、改推新建/interrupt、0 自动调用
  const runningSnap = makeAgent({ id: "ag-target", status: "running" });
  const steerFailRes = await dispatchFixCommentsBatch({
    workspaceId: WORKSPACE_ID,
    workspaceRef: WORKSPACE_ID,
    groups: [{ repo: REPO_A, comments: [draftA], action: { kind: "existing-agent", agentId: "ag-target", expectedBusy: true, busyBehavior: "steer" } }],
    sdk: mockSdk,
    getLatestAgents: () => [runningSnap],
    resolveProviderModel: async () => "claude/sonnet",
    onRepoSucceeded: () => assert.fail("steer 失败绝不可标记 sent"),
  });
  assert.equal(steerFailRes[0]?.ok, false);
  assert.equal(steerFailRes[0]?.outcome, "steer_failed");
  assert.equal(steerFailRes[0]?.keepDraft, true); // 保留 draft
  assert.deepEqual(steerFailRes[0]?.recommendedFallbacks, ["create-repo-session", "interrupt"]); // 改推新建或 interrupt
  assert.equal(sendCount, 1); // 仅发生 1 次 steer 调用，绝不自动回退 interrupt
  assert.equal(createCount, 0); // 绝不自动新建会话

  // 4) 用户再次明确选新建或 interrupt 才真正投递
  let succeededCount = 0;
  const fallbackInterrupt = await dispatchFixCommentsBatch({
    workspaceId: WORKSPACE_ID,
    workspaceRef: WORKSPACE_ID,
    groups: [{ repo: REPO_A, comments: [draftA], action: { kind: "existing-agent", agentId: "ag-target", expectedBusy: true, busyBehavior: "interrupt" } }],
    sdk: mockSdk,
    getLatestAgents: () => [runningSnap],
    resolveProviderModel: async () => "claude/sonnet",
    onRepoSucceeded: () => {
      succeededCount += 1;
    },
  });
  assert.equal(fallbackInterrupt[0]?.ok, true);
  assert.equal(sendCount, 2);
  assert.equal(succeededCount, 1);

  const fallbackCreate = await dispatchFixCommentsBatch({
    workspaceId: WORKSPACE_ID,
    workspaceRef: WORKSPACE_ID,
    groups: [{ repo: REPO_A, comments: [draftA], action: { kind: "create-repo-session" } }],
    sdk: mockSdk,
    getLatestAgents: () => [runningSnap],
    resolveProviderModel: async () => "claude/sonnet",
    onRepoSucceeded: () => {
      succeededCount += 1;
    },
  });
  assert.equal(fallbackCreate[0]?.ok, true);
  assert.equal(createCount, 1);
  assert.equal(succeededCount, 2);
}); // 结束 TC-MRP2001-25 测试

test("TC-MRP2001-26: 多仓部分失败仅成功仓转 sent、超时提示核对会话、防连点并发屏障、显式重试仅调用失败仓、失败日志零凭据与整段代码泄露", async () => { // 覆盖 TC-MRP2001-26 全部断言
  const draftA = makeComment({ id: "rc-26-a", repoId: "repo-a", repoAlias: "api" });
  const draftB = makeComment({ id: "rc-26-b", repoId: "repo-b", repoAlias: "web" });

  const callsByAgent = new Map<string, number>(); // 统计各目标调用次数
  const seenOptions: unknown[] = []; // 记录全部 send options 核验零 queue
  let failBMode: "timeout" | "reject" | "succeed" = "timeout"; // 控制 B 仓失败/恢复形态

  const mockSdk: FixCommentsDispatchSdk = {
    agents: {
      ref: (agentRefOrId) => {
        const id = typeof agentRefOrId === "string" ? agentRefOrId : agentRefOrId.id;
        return {
          send: async (_prompt, options) => {
            callsByAgent.set(id, (callsByAgent.get(id) ?? 0) + 1);
            seenOptions.push(options);
            // 轻微异步延迟以便验证并发屏障拦截双击
            await new Promise((resolve) => setTimeout(resolve, 15));
            if (id === "ag-b") {
              if (failBMode === "timeout") {
                throw new Error(
                  "Request timed out after 30000ms for https://ops:secret_toast_99@git.example.com/b.git Authorization: Bearer leak_tok_99 ```ts\nconst fullCodeLeak = 123456;\n```",
                );
              }
              if (failBMode === "reject") {
                throw new Error("create rejected: ghp_leakTokenReject12345678");
              }
            }
          },
        };
      },
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async () => ({ id: "unused" }),
        },
      }),
    },
  };

  const agents = [makeAgent({ id: "ag-a", status: "idle" }), makeAgent({ id: "ag-b", status: "idle" })];
  const sentRepoIds: string[] = [];
  const barrier = createFixCommentsDispatchBarrier(); // 构造并发防连点屏障

  const runDispatch = () =>
    barrier.run(() =>
      dispatchFixCommentsBatch({
        workspaceId: WORKSPACE_ID,
        workspaceRef: WORKSPACE_ID,
        groups: [
          { repo: REPO_A, comments: [draftA], action: { kind: "existing-agent", agentId: "ag-a", expectedBusy: false } },
          { repo: REPO_B, comments: [draftB], action: { kind: "existing-agent", agentId: "ag-b", expectedBusy: false } },
        ],
        sdk: mockSdk,
        getLatestAgents: () => agents,
        resolveProviderModel: async () => "claude/sonnet",
        onRepoSucceeded: (repoId) => sentRepoIds.push(repoId),
      }),
    );

  // 并发双击确认：第 1 次执行，第 2 次被屏障直接拦截，每仓严格仅触发 1 次
  const [firstRun, secondRun] = await Promise.all([runDispatch(), runDispatch()]);
  assert.equal(secondRun, null); // 第二次双击被屏障拦截
  assert.ok(firstRun); // 第一次返回两仓结果
  assert.equal(callsByAgent.get("ag-a"), 1); // A 仅调用 1 次
  assert.equal(callsByAgent.get("ag-b"), 1); // B 仅调用 1 次

  // 仅 A 标 sent，B 保持 draft；超时提示核对会话记录且不断定未投递
  assert.deepEqual(sentRepoIds, ["repo-a"]); // 仅 A 触发 onRepoSucceeded
  const resA = firstRun.find((r) => r.repoId === "repo-a")!;
  const resB = firstRun.find((r) => r.repoId === "repo-b")!;
  assert.equal(resA.ok, true);
  assert.equal(resB.ok, false);
  assert.equal(resB.keepDraft, true);
  assert.equal(resB.isTimeout, true);
  assert.match(resB.message ?? "", /核对.*会话/); // 提示核对会话记录
  assert.equal(/未投递|没有发送成功|未送达/.test(resB.message ?? ""), false); // 不断定未投递

  // 校验失败提示与脱敏日志不含合成凭据与整段代码
  assert.equal((resB.message ?? "").includes("secret_toast_99"), false);
  assert.equal((resB.message ?? "").includes("leak_tok_99"), false);
  assert.equal((resB.message ?? "").includes("fullCodeLeak"), false);
  const sanitizedReject = sanitizeDispatchErrorMessage(
    new Error("failed https://u:p_secret_88@host/r Authorization: Basic dXNlcjpwYXNz ```\nconst wholeBlock = 1;\n```"),
  );
  assert.equal(sanitizedReject.includes("p_secret_88"), false);
  assert.equal(sanitizedReject.includes("dXNlcjpwYXNz"), false);
  assert.equal(sanitizedReject.includes("wholeBlock"), false);

  // 显式重试失败仓 B：仅调用 B 一次，A 不重发
  failBMode = "succeed";
  const retryRes = await barrier.run(() =>
    dispatchFixCommentsBatch({
      workspaceId: WORKSPACE_ID,
      workspaceRef: WORKSPACE_ID,
      groups: [{ repo: REPO_B, comments: [draftB], action: { kind: "existing-agent", agentId: "ag-b", expectedBusy: false } }],
      sdk: mockSdk,
      getLatestAgents: () => agents,
      resolveProviderModel: async () => "claude/sonnet",
      onRepoSucceeded: (repoId) => sentRepoIds.push(repoId),
    }),
  );
  assert.ok(retryRes);
  assert.equal(retryRes[0]?.ok, true);
  assert.equal(callsByAgent.get("ag-a"), 1); // A 仍为 1 次
  assert.equal(callsByAgent.get("ag-b"), 2); // B 仅增加 1 次重试
  assert.deepEqual(sentRepoIds, ["repo-a", "repo-b"]); // B 重试后转 sent

  // 全部调用无 queue
  assert.equal(
    seenOptions.some((o) => (o as { activeTurnBehavior?: string } | undefined)?.activeTurnBehavior === "queue"),
    false,
  );
}); // 结束 TC-MRP2001-26 测试

test("P1-07: 确认瞬间目标会话归属改为兄弟仓 Worker 或失格时触发 blocked_reassigned、零 SDK 调用且保留草稿", async () => { // 改动原因：补充 P1-07 回归单测；业务背景：弹窗打开期间若所选会话改绑到兄弟仓 Worker 或丧失 Lead 资格，确认瞬间必须重算候选集并阻断错投；影响范围：client/changes/review-comments-model.ts
  const draftA = makeComment({ id: "rc-p107-a", repoId: REPO_A.id, repoAlias: REPO_A.alias, body: "仅属于 api 仓的批注" }); // 构造 A 仓草稿

  let sendCount = 0; // 统计 SDK send 调用次数
  let createCount = 0; // 统计 SDK create 调用次数
  let succeededCount = 0; // 统计 onRepoSucceeded 回调次数

  const mockSdk: FixCommentsDispatchSdk = { // 构造严格计数的 Mock SDK
    agents: {
      ref: () => ({
        send: async () => {
          sendCount += 1; // 记录 send 调用
        },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async () => {
            createCount += 1; // 记录 create 调用
            return { id: "ag-created-p107" }; // 返回模拟新 ID
          },
        },
      }),
    },
  }; // 结束 Mock SDK

  // 1) 弹窗打开时 ag-target 是 A 仓合法 Worker 候选
  const initialAgentA = makeAgent({
    id: "ag-target",
    status: "idle",
    cwd: REPO_A.worktreePath,
    metadata: { multiRepoRole: "service-worker", multiRepoRepoId: REPO_A.id, multiRepoRepoAlias: REPO_A.alias },
    labels: { "paseo.multi-repo.role": "service-worker", "paseo.multi-repo.repo-id": REPO_A.id, "paseo.multi-repo.repo-alias": REPO_A.alias },
  });
  const initialRoute = resolveDefaultFixRoute(REPO_A.id, [initialAgentA], ALL_REPOS); // 验证初始路由合法
  assert.equal(initialRoute.candidateAgents.some((c) => c.agent.id === "ag-target"), true); // 初始确为合法候选

  // 2) 确认瞬间同一 ID 会话已改归属为兄弟仓 B 的 Worker（仍为 idle）
  const reassignedToRepoB = makeAgent({
    id: "ag-target",
    status: "idle",
    cwd: REPO_B.worktreePath,
    metadata: { multiRepoRole: "service-worker", multiRepoRepoId: REPO_B.id, multiRepoRepoAlias: REPO_B.alias },
    labels: { "paseo.multi-repo.role": "service-worker", "paseo.multi-repo.repo-id": REPO_B.id, "paseo.multi-repo.repo-alias": REPO_B.alias },
  });

  const resWithAllRepos = await dispatchFixCommentsBatch({
    workspaceId: WORKSPACE_ID,
    workspaceRef: WORKSPACE_ID,
    repos: ALL_REPOS,
    getLatestRepos: () => ALL_REPOS,
    groups: [{ repo: REPO_A, comments: [draftA], action: { kind: "existing-agent", agentId: "ag-target", expectedBusy: false } }],
    sdk: mockSdk,
    getLatestAgents: () => [reassignedToRepoB],
    resolveProviderModel: async () => "claude/sonnet",
    onRepoSucceeded: () => {
      succeededCount += 1; // 绝不应触发
    },
  });
  assert.equal(resWithAllRepos.length, 1); // 返回单仓结果
  assert.equal(resWithAllRepos[0]?.ok, false); // 阻断投递
  assert.equal(resWithAllRepos[0]?.outcome, "blocked_reassigned"); // 归类为归属变更阻断
  assert.equal(resWithAllRepos[0]?.keepDraft, true); // 保留草稿
  assert.deepEqual(resWithAllRepos[0]?.recommendedFallbacks, ["select-other", "create-repo-session"]); // 引导重选或新建
  assert.equal(sendCount, 0, "归属改为兄弟仓后严禁调用 SDK send"); // 零 send 调用
  assert.equal(createCount, 0, "严禁自动新建会话"); // 零 create 调用
  assert.equal(succeededCount, 0, "草稿不得转为 sent"); // 零成功回调

  // 3) 即使调用方未传完整 repos 列表，双保险 isExplicitlyBoundToOtherRepoWorker 依然拦截
  const resSingleRepoFallback = await dispatchFixCommentsBatch({
    workspaceId: WORKSPACE_ID,
    workspaceRef: WORKSPACE_ID,
    groups: [{ repo: REPO_A, comments: [draftA], action: { kind: "existing-agent", agentId: "ag-target", expectedBusy: false } }],
    sdk: mockSdk,
    getLatestAgents: () => [reassignedToRepoB],
    resolveProviderModel: async () => "claude/sonnet",
    onRepoSucceeded: () => {
      succeededCount += 1;
    },
  });
  assert.equal(resSingleRepoFallback[0]?.ok, false); // 同样阻断
  assert.equal(resSingleRepoFallback[0]?.outcome, "blocked_reassigned"); // 同样返回 blocked_reassigned
  assert.equal(resSingleRepoFallback[0]?.keepDraft, true); // 保留草稿
  assert.equal(sendCount, 0); // 依然零调用
  assert.equal(createCount, 0); // 依然零创建

  // 4) 会话父子关系变化（原本是 Lead，确认瞬间变为兄弟仓 Worker 的子代理）也必须触发 blocked_reassigned
  const becameSiblingSubagent = makeAgent({
    id: "ag-lead",
    status: "idle",
    cwd: "/worktrees/ws-multi-01",
    parentAgentId: "ag-sibling-parent",
  });
  const siblingParent = makeAgent({
    id: "ag-sibling-parent",
    status: "idle",
    cwd: REPO_B.worktreePath,
    metadata: { multiRepoRole: "service-worker", multiRepoRepoId: REPO_B.id, multiRepoRepoAlias: REPO_B.alias },
  });
  const resSubagentChange = await dispatchFixCommentsBatch({
    workspaceId: WORKSPACE_ID,
    workspaceRef: WORKSPACE_ID,
    repos: ALL_REPOS,
    getLatestRepos: () => ALL_REPOS,
    groups: [{ repo: REPO_A, comments: [draftA], action: { kind: "existing-agent", agentId: "ag-lead", expectedBusy: false } }],
    sdk: mockSdk,
    getLatestAgents: () => [siblingParent, becameSiblingSubagent],
    resolveProviderModel: async () => "claude/sonnet",
    onRepoSucceeded: () => {
      succeededCount += 1;
    },
  });
  assert.equal(resSubagentChange[0]?.ok, false); // 阻断错投
  assert.equal(resSubagentChange[0]?.outcome, "blocked_reassigned"); // 返回归属变更阻断
  assert.equal(resSubagentChange[0]?.keepDraft, true); // 保留草稿
  assert.equal(sendCount, 0); // 全程零 send 调用
  assert.equal(succeededCount, 0); // 全程零转 sent
}); // 结束 P1-07 回归单测
