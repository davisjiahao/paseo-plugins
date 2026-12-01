import assert from "node:assert/strict";
import test from "node:test";
import {
  basenameOfPath,
  buildMultiRepoWorkspaceCreateInput,
  buildSingleRepoWorkspaceCreateInput,
  deriveWorkspaceKind, // 引入单/多仓形态自动推导函数（TC-MRW001-01）
  formatWorkspacePreviewPath,
  generateAutoSlug, // 引入无冲突自动 slug 生成函数（TC-MRW001-01）
  isRetryableAutoSlugError, // 引入自动 slug/分支冲突可重试异常判定函数（TC-MRW001-01）
  resolveDefaultBranchName, // 引入默认分支名拼装函数（TC-MRW001-01）
  resolveDefaultWorkspaceTitle, // 引入默认工作区标题生成函数（TC-MRW001-01）
  resolveUniqueAutoSlug, // 引入有限次去重自动 slug 解析函数（TC-MRW001-01）
  resolveWorkspaceSlug, // 引入标题优先、非 ASCII 回退 autoSlug 解析函数（TC-MRW001-01）
  slugifyTitle,
  suggestUniqueAlias,
} from "../client/wizard/repo-utils";

test("TC-MRW001-03: buildSingleRepoWorkspaceCreateInput 支持 branch-off 补齐 refName 与 checkout-branch 映射", () => { // 验证 CONTRACT-04 单仓 SDK 入参契约
  // 省略 isolationMode 默认走 branch-off，同时补齐 refName 与 baseBranch，并透传规范化 worktreeSlug
  const withSlug = buildSingleRepoWorkspaceCreateInput({ // 构造默认 branch-off 且带 slug 的输入
    title: "  修复支付超时  ", // 验证首尾空白裁剪
    slug: "  fix-pay-timeout ", // 验证 worktreeSlug 首尾空白裁剪
    repoRoot: "/repos/pay-svc", // 单仓根路径
    projectId: "proj-pay", // 项目 ID
    baseBranch: "  base/custom ", // 基准分支同时写入 refName 与 baseBranch
    branch: "  feat/fix-pay-timeout ", // 目标新分支名
  }); // 结束构造
  assert.deepEqual(withSlug, { // 校验 branch-off 完整输出结构
    title: "修复支付超时", // 裁剪后标题
    source: { // worktree 源定义
      kind: "worktree", // 固定 worktree 类型
      cwd: "/repos/pay-svc", // 仓库根路径
      projectId: "proj-pay", // 归属项目 ID
      action: "branch-off", // 默认新建分支动作
      refName: "base/custom", // 补齐宿主实际读取的 refName（DEC-MRW001-04）
      baseBranch: "base/custom", // 保留 baseBranch 兼容字段
      branchName: "feat/fix-pay-timeout", // 新分支名
      worktreeSlug: "fix-pay-timeout", // 透传目录 slug
    }, // 结束 source
  }); // 结束断言

  // slug 为空串时省略 worktreeSlug，交由宿主生成
  const withoutSlug = buildSingleRepoWorkspaceCreateInput({ // 构造无 slug 的 branch-off 输入
    title: "Order Hotfix", // 标题
    slug: "   ", // 空白 slug 应被省略
    repoRoot: "/repos/order-svc", // 仓库根路径
    projectId: "proj-order", // 项目 ID
    baseBranch: "develop", // 基准分支
    branch: "fix/order", // 目标分支
  }); // 结束构造
  assert.equal("worktreeSlug" in withoutSlug.source, false); // 确认省略 worktreeSlug
  assert.equal(withoutSlug.source.kind, "worktree"); // 确认 worktree 类型
  assert.equal(withoutSlug.source.action, "branch-off"); // 确认动作
  assert.equal(withoutSlug.source.refName, "develop"); // 确认 refName 与 baseBranch 一致

  // 检出已有分支模式（checkout-branch）：映射 action="checkout" + refName=branch，且不包含 branchName/baseBranch
  const checkoutWithSlug = buildSingleRepoWorkspaceCreateInput({ // 构造带 slug 的检出模式输入
    title: "  pay-svc · feat/local-only  ", // 标题
    slug: "  ws-1130-ab12 ", // 可选目录 slug
    repoRoot: "/repos/pay-svc", // 仓库根路径
    projectId: "proj-pay", // 项目 ID
    branch: "  feat/local-only ", // 待检出分支
    isolationMode: "checkout-branch", // 显式指定检出模式
  }); // 结束构造
  assert.deepEqual(checkoutWithSlug, { // 严格比对检出模式输出对象
    title: "pay-svc · feat/local-only", // 裁剪后标题
    source: { // worktree 检出源定义
      kind: "worktree", // worktree 类型
      cwd: "/repos/pay-svc", // 仓库根路径
      projectId: "proj-pay", // 项目 ID
      action: "checkout", // 映射为宿主枚举 checkout
      refName: "feat/local-only", // 检出目标分支写入 refName
      worktreeSlug: "ws-1130-ab12", // 透传 worktreeSlug
    }, // 结束 source
  }); // 结束断言
  assert.equal("branchName" in checkoutWithSlug.source, false); // 确认不含新建分支字段
  assert.equal("baseBranch" in checkoutWithSlug.source, false); // 确认不含基准分支字段

  const checkoutWithoutSlug = buildSingleRepoWorkspaceCreateInput({ // 构造省略 slug 的检出模式输入
    title: "pay-svc · origin/feat/remote-only", // 标题
    repoRoot: "/repos/pay-svc", // 仓库根路径
    projectId: "proj-pay", // 项目 ID
    branch: "origin/feat/remote-only", // 远端分支名
    isolationMode: "checkout-branch", // 检出模式
  }); // 结束构造
  assert.equal("worktreeSlug" in checkoutWithoutSlug.source, false); // 省略 slug 时该键缺席
  assert.equal(checkoutWithoutSlug.source.action, "checkout"); // 动作仍为 checkout
  assert.equal(checkoutWithoutSlug.source.refName, "origin/feat/remote-only"); // 远端分支正确透传
}); // 结束 TC-MRW001-03 测试

test("TC-MRW001-01: 形态推导、自动命名、唯一 4 位后缀避冲突、耗尽报错与可重试冲突识别", () => { // 验证 CONTRACT-04 形态与命名引擎
  // 1. deriveWorkspaceKind 覆盖 0/1/2 仓、1 仓模板与双仓模板
  assert.equal(deriveWorkspaceKind(0), "empty"); // 0 仓 -> empty
  assert.equal(deriveWorkspaceKind(1), "single"); // 手选 1 仓 -> single
  assert.equal(deriveWorkspaceKind(2), "multi"); // 2 仓 -> multi
  assert.equal(deriveWorkspaceKind(1, "set-single-template"), "multi"); // 套用 1 仓模板 -> multi（AC-MRW001-01）
  assert.equal(deriveWorkspaceKind(2, "set-dual-template"), "multi"); // 套用双仓模板 -> multi

  // 2. 固定日期 11 月 30 日与可控 4 位后缀，校验自动 slug、标题规整与默认分支/标题
  const fixedDate = new Date(2026, 10, 30, 10, 0, 0); // 本地时间 2026-11-30
  const autoSlug = generateAutoSlug(fixedDate, "a1b2"); // 生成固定测试 slug
  assert.equal(autoSlug, "ws-1130-a1b2"); // 严格格式 ws-MMDD-<4位>
  assert.match(generateAutoSlug(fixedDate), /^ws-1130-[a-z0-9]{4}$/); // 随机后缀同样严格符合 4 位小写字母数字

  assert.equal(resolveWorkspaceSlug("", autoSlug), "ws-1130-a1b2"); // 空白标题回退 autoSlug
  assert.equal(resolveWorkspaceSlug("   ", autoSlug), "ws-1130-a1b2"); // 仅空格标题回退 autoSlug
  assert.equal(resolveWorkspaceSlug("支付联调", autoSlug), "ws-1130-a1b2"); // 纯中文标题回退 autoSlug 而非固定 multi-ws
  assert.equal(resolveWorkspaceSlug("Fix API", autoSlug), "fix-api"); // 有效 ASCII 标题规整为 fix-api

  assert.equal(resolveDefaultBranchName("ws-1130-a1b2"), "feat/ws-1130-a1b2"); // 默认前缀 feat/
  assert.equal(resolveDefaultBranchName("ws-1130-a1b2", ""), "ws-1130-a1b2"); // 空前缀直接返回 slug

  assert.equal( // 单仓 branch-off 默认标题为仓库名
    resolveDefaultWorkspaceTitle({ kind: "single", repoNames: ["single-svc"], isolationMode: "branch-off" }), // 单仓新建分支
    "single-svc", // 期望仓库名
  ); // 结束断言
  assert.equal( // 单仓 checkout-branch 默认标题为「仓库名 · 分支」
    resolveDefaultWorkspaceTitle({ kind: "single", repoNames: ["single-svc"], isolationMode: "checkout-branch", checkoutBranch: "feat/local-only" }), // 单仓检出分支
    "single-svc · feat/local-only", // 期望组合标题
  ); // 结束断言
  assert.equal( // 多仓套用模板优先取模板名
    resolveDefaultWorkspaceTitle({ kind: "multi", repoNames: ["svc-a", "svc-b"], selectedSetName: "订单+支付" }), // 带模板名
    "订单+支付", // 期望模板名
  ); // 结束断言
  assert.equal( // 双仓无模板时为「仓1 + 仓2」
    resolveDefaultWorkspaceTitle({ kind: "multi", repoNames: ["svc-a", "svc-b"] }), // 双仓无模板
    "svc-a + svc-b", // 期望双仓拼接
  ); // 结束断言
  assert.equal( // ≥3 仓无模板时为「仓1 等 N 仓」
    resolveDefaultWorkspaceTitle({ kind: "multi", repoNames: ["svc-a", "svc-b", "svc-c"] }), // 三仓无模板
    "svc-a 等 3 仓", // 期望省略标题
  ); // 结束断言

  // 3. 分支在 takenBranches 中占用时自动换下一合法 4 位后缀（大小写不敏感）
  const seq1 = ["dup1", "dup2", "ok9z"]; // 可控后缀序列：前两次撞分支，第三次成功
  let idx1 = 0; // 序列游标
  const resBranchAvoid = resolveUniqueAutoSlug(new Set(["FEAT/WS-1130-DUP1", "feat/ws-1130-dup2"]), { // 模拟大小写不同占用分支
    now: fixedDate, // 固定 11 月 30 日
    nextSuffix: () => seq1[idx1++] ?? "zzzz", // 按序返回后缀
  }); // 结束解析
  assert.deepEqual(resBranchAvoid, { ok: true, slug: "ws-1130-ok9z" }); // 跳过已占分支并保持严格 4 位后缀

  // 4. 聚合目录撞名（takenSlugs）时最多 3 次自动换 4 位后缀重试成功
  const seq2 = ["dir1", "dir2", "dir3", "win4"]; // 模拟前 3 次目录撞名，第 4 次成功
  let idx2 = 0; // 序列游标
  const resSlugAvoid = resolveUniqueAutoSlug(new Set(), { // 分支无冲突仅目录撞名
    now: fixedDate, // 固定日期
    takenSlugs: new Set(["ws-1130-dir1", "ws-1130-dir2", "ws-1130-dir3"]), // 已有同名聚合目录
    nextSuffix: () => seq2[idx2++] ?? "zzzz", // 按序返回后缀
  }); // 结束解析
  assert.deepEqual(resSlugAvoid, { ok: true, slug: "ws-1130-win4" }); // 自动换 4 位后缀成功
  assert.match(resSlugAvoid.slug, /^ws-\d{4}-[a-z0-9]{4}$/); // 严格符合 4 位格式

  // 5. 有限次全部耗尽时返回 { ok: false, error }，绝不追加超长时间戳后缀
  const resExhausted = resolveUniqueAutoSlug(new Set(["feat/ws-1130-busy"]), { // 每次候选均撞名
    now: fixedDate, // 固定日期
    maxAttempts: 10, // 显式限定 10 次重试上限
    nextSuffix: () => "busy", // 固定返回已占用后缀模拟耗尽
  }); // 结束解析
  assert.equal(resExhausted.ok, false); // 必须返回失败结果
  if (!resExhausted.ok) { // 收窄分支校验错误提示
    assert.match(resExhausted.error, /高级设置|分支|目录/); // 给出明确引导提示
  } // 结束收窄

  // 6. 可重试冲突错误标识判定（严格仅在消息前缀位置识别服务端契约码，路径内嵌标记、无前缀自然语言/原生英文与回滚不完整一律不可重试）
  assert.equal(isRetryableAutoSlugError(new Error("[SLUG_CONFLICT] 工作区目录已存在，拒绝覆盖: /tmp/ws")), true); // 命中目录撞名契约前缀
  assert.equal(isRetryableAutoSlugError(new Error("[BRANCH_CONFLICT] 分支 \"feat/ws-1130-a1b2\" 已被现有 worktree 占用")), true); // 命中分支占用契约前缀
  assert.equal(isRetryableAutoSlugError(new Error("Error: [SLUG_CONFLICT] 工作区目录已存在，拒绝覆盖: /tmp/ws")), true); // 允许带 Error: 前导的目录撞名契约前缀
  assert.equal(isRetryableAutoSlugError(new Error('Error: [BRANCH_CONFLICT] 分支 "feat/ws-1130-a1b2" 已被现有 worktree 占用')), true); // 允许带 Error: 前导的分支占用契约前缀
  assert.equal(isRetryableAutoSlugError(new Error("Request failed: [SLUG_CONFLICT] 工作区目录已存在")), true); // 覆盖 Paseo 0.18.1 RPC Request failed: 前缀包装下的目录撞名冲突判定，确保 TC-15 触发自动换 4 位后缀重试
  assert.equal(isRetryableAutoSlugError(new Error("Request failed: [BRANCH_CONFLICT] 分支已被占用")), true); // 覆盖 Paseo 0.18.1 RPC Request failed: 前缀包装下的分支占用冲突判定，确保自动换 4 位后缀重试生效
  assert.equal(isRetryableAutoSlugError(new Error("Request failed: [ROLLBACK_INCOMPLETE] 回滚未完成")), false); // 覆盖 Paseo 0.18.1 RPC Request failed: 前缀包装下的回滚不完整错误，确保严禁自动重试避免孤儿资源
  assert.equal(isRetryableAutoSlugError(new Error("Request failed: EACCES: permission denied, mkdir /tmp/[SLUG_CONFLICT]/ws")), false); // 覆盖 Paseo 0.18.1 RPC 包装下路径内嵌 [SLUG_CONFLICT] 的权限错误，确保不误判为可重试冲突
  assert.equal(isRetryableAutoSlugError(new Error("EACCES: permission denied, mkdir /tmp/[SLUG_CONFLICT]/ws")), false); // CR R3：路径中内嵌 [SLUG_CONFLICT] 字面量的权限错误绝不可误判为可重试冲突
  assert.equal(isRetryableAutoSlugError(new Error("EACCES: permission denied, mkdir /tmp/[BRANCH_CONFLICT]/ws")), false); // CR R3：路径中内嵌 [BRANCH_CONFLICT] 字面量的权限错误绝不可误判为可重试冲突
  assert.equal(isRetryableAutoSlugError(new Error("工作区目录已存在，拒绝覆盖: /tmp/ws")), false); // P1-5：无 [SLUG_CONFLICT] 契约前缀的自然语言目录撞名文案不可重试
  assert.equal(isRetryableAutoSlugError(new Error('分支 "feat/ws-1130-a1b2" 已被现有 worktree 占用 (/tmp/wt)')), false); // P1-5：无 [BRANCH_CONFLICT] 契约前缀的自然语言分支占用文案不可重试
  assert.equal(isRetryableAutoSlugError(new Error("fatal: 'feat/ws-1130-a1b2' is already used by worktree at '/tmp/wt'")), false); // P1-5：无契约前缀的原生 git 英文冲突文案不可重试
  assert.equal(isRetryableAutoSlugError(new Error("daemon network timeout")), false); // 非冲突网络错误不可重试
  assert.equal(isRetryableAutoSlugError(new Error("仓库目录不存在或不可访问")), false); // 仓库缺失错误不可重试
  assert.equal(
    isRetryableAutoSlugError(
      new Error('[ROLLBACK_INCOMPLETE] 创建多仓工作区失败且回滚清理未完全成功。原始错误：分支 "feat/a" 已被现有 worktree 占用 (/tmp/wt)'),
    ),
    false, // P1-5：含 [ROLLBACK_INCOMPLETE] 时即使附带原始分支占用文本也严禁自动重试
  ); // 结束回滚不完整不可重试断言
}); // 结束 TC-MRW001-01 测试

test("buildMultiRepoWorkspaceCreateInput: 构造多仓库模式 createWorkspaceRpc 标准入参", () => {
  const repos = [
    {
      projectId: "proj-a",
      repoRoot: "/repos/a",
      alias: "svc-a",
      baseBranch: "main",
      branch: "feat/multi",
    },
    {
      projectId: "proj-b",
      repoRoot: "/repos/b",
      alias: "svc-b",
      baseBranch: "main",
      branch: "feat/multi",
    },
  ] as const;

  const withSet = buildMultiRepoWorkspaceCreateInput({
    title: "  Multi Order ",
    slug: " multi-order ",
    selectedSetId: "set-core",
    repos,
  });
  assert.deepEqual(withSet, {
    title: "Multi Order",
    slug: "multi-order",
    setId: "set-core",
    repos: [...repos],
  });
  // 返回新数组引用，避免外部变更污染入参数组
  assert.notEqual(withSet.repos, repos);

  const withoutSet = buildMultiRepoWorkspaceCreateInput({
    title: "Multi Adhoc",
    slug: "multi-adhoc",
    repos,
  });
  assert.equal("setId" in withoutSet, false);
  assert.equal(withoutSet.repos.length, 2);
});

test("repo-utils 路径与别名辅助函数：中文回退、大小写不敏感去重与路径预览", () => {
  assert.equal(basenameOfPath("/Users/dev/my-repo///"), "my-repo");
  assert.equal(basenameOfPath("C:\\work\\win-repo\\"), "win-repo");
  assert.equal(slugifyTitle("纯中文标题"), "multi-ws");
  assert.equal(slugifyTitle("Order Service V2"), "order-service-v2");
  assert.equal(suggestUniqueAlias("Api", ["api", "API-2"]), "api-3");
  assert.equal(formatWorkspacePreviewPath("/tmp/multi/", "demo"), "/tmp/multi/demo");
});

test("TC-MRS001-15: suggestUniqueAlias 大小写不敏感避让聚合根保留文件名（.multi-repo.json、AGENTS.md）且不误伤 claude.md", () => { // 改动原因：验证 1-repo 与多仓子仓别名避开受管根目录保留文件；业务背景：防止 macOS APFS 大小写不敏感下子仓目录覆盖 AGENTS.md 或 .multi-repo.json；影响范围：repo-utils.ts suggestUniqueAlias
  assert.equal(suggestUniqueAlias("AGENTS.md", []), "agents.md-2"); // 大写 AGENTS.md 命中保留名自动递延 -2
  assert.equal(suggestUniqueAlias("agents.md", []), "agents.md-2"); // 小写 agents.md 命中保留名自动递延 -2
  assert.equal(suggestUniqueAlias("Agents.MD", ["AGENTS.md-2"]), "agents.md-3"); // 叠加已占别名时继续递延至 -3
  assert.equal(suggestUniqueAlias(".multi-repo.json", []), "multi-repo.json"); // 保留元数据文件名前导点被规整为安全片段，绝不产出 .multi-repo.json
  assert.equal(suggestUniqueAlias("CLAUDE.md", []), "claude.md"); // 方案 C 仅保留 AGENTS.md，不误占 claude.md
}); // 结束 TC-MRS001-15 suggestUniqueAlias 保留文件名避让测试
