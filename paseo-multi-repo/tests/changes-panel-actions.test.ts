import assert from "node:assert/strict"; // 引入严格断言模块用于验证行为与静态审计结果
import fs from "node:fs"; // 引入文件系统模块供 TC-MRP2001-29 源码静态审计读取客户端文件
import path from "node:path"; // 引入路径工具构造跨平台源码绝对路径
import test from "node:test"; // 引入 Node 原生测试运行器遵循仓库统一单测风格
import { fileURLToPath } from "node:url"; // 引入 URL 转路径辅助定位插件根目录
import ts from "typescript"; // 引入 TypeScript 编译器用于精确 AST 静态检查（零正则误报）
import { QueriesObserver, QueryClient } from "@tanstack/react-query";
import type { BatchCommitRepoResult, FileDiff, RepoChangesItem } from "../shared/schema"; // 引入 T1 已冻结的共享类型契约
import {
  MAX_COMMIT_MESSAGE_LENGTH, // 引入提交说明 16384 字符上限常量（RULE-MRP2001-03）
  NARROW_TOUCH_TARGET_SIZE, // 引入窄屏 44px 触控热区常量（NFR-MRP2001-03）
  WIDE_LAYOUT_BREAKPOINT, // 引入 680px 宽窄屏断点常量（REQ-MRP2001-09）
  buildFileDiffQueryKey, // 引入单仓 Diff 查询键前缀构造器（03 §4.7）
  buildRepoChangesDetailQueryKey, // 改动原因：引入含 baseBranch 的明细查询键构造器用于单测锁定 QA-D01/QA-D07；业务背景：防迟到响应回跳与跨端切 Base 自动重拉；影响范围：tests/changes-panel-actions.test.ts
  buildRepoChangesQueryKey, // 引入单仓变更查询键前缀构造器（03 §4.7）
  buildSummaryQueryKey, // 引入工作区摘要查询键构造器（03 §4.7）
  canSubmitSingleRepoCommit, // 引入单仓提交按钮启用判定函数（AC-MRP2001-04）
  canToggleFileReview, // 引入文件作用域是否允许写已阅判定函数（REQ-MRP2001-06）
  computeAmendToggleMessage, // 引入勾选 Amend 时提交说明预填与手写保护函数（AC-MRP2001-04）
  computeCacheInvalidationKeys, // 引入 03 §4.7 逐写操作缓存失效矩阵计算函数（TC-MRP2001-28）
  computeFailedBatchRepoIds, // 引入跨仓批量提交失败仓筛选函数（AC-MRP2001-06）
  countRepoReviewStats, // 引入子仓未阅/已阅/已变更计数统计函数（REQ-MRP2001-06）
  evaluateHunkWriteEligibility, // 引入 Hunk 级写操作资格与禁用原因判定函数（AC-MRP2001-02）
  evaluateMetaFingerprintUpdate, // 引入 watchSummary 冷启动与跨端 metaFingerprint 状态机（03 §4.7）
  formatPhase2RpcError, // 引入 Phase 2 RPC 错误兼容与客户端脱敏兜底函数（03 §6）
  getBatchCommitEligibleRepos, // 引入跨仓批量提交候选仓筛选函数（仅含 Staged，AC-MRP2001-06）
  resolveEffectiveBaseBranch, // 改动原因：引入权威 Base 分支解析函数用于单测锁定 QA-D01/QA-D07；业务背景：验证 repo.baseBranch 优先于旧明细缓存；影响范围：tests/changes-panel-actions.test.ts
  resolveFileReviewStatus, // 引入单文件 unreviewed/reviewed/stale 状态判定函数（03 §5.2）
  resolveRepoChangesQueryState, // 改动原因：引入 get_repo_changes 门控解析器验证消除 initial 双拉；业务背景：确保每个 repo fingerprint 只请求一次；影响范围：tests/changes-panel-actions.test.ts
  resolveScopedWorkspaceSummary, // 改动原因：引入 liveSummary workspace 作用域派生函数覆盖切仓首帧竞态；业务背景：R2 CR P1；影响范围：tests/changes-panel-actions.test.ts
  resolveSafeRepoCommitCapabilities, // 引入兼容旧服务端缺省字段的安全能力解析函数（03 §6）
  shouldExpandCommitBoxByDefault, // 引入单仓提交区默认展开判定函数（03 §5.3）
  toReviewedFileKey, // 引入 `${repoId}:${filePath}` 规范键构造器（RULE-MRP2001-06）
  validateCommitMessage, // 引入提交说明非空与 16384 长度校验函数（RULE-MRP2001-03）
} from "../client/changes/changes-actions-model"; // 引入 T2 抽取的纯逻辑模块（零 RN/DOM 依赖）
import { MULTI_REPO_WORKSPACES_QUERY_KEY } from "../client/changes/diff-model"; // 引入共享多仓元数据查询键常量
import { toHostScopedKey } from "../client/sidebar/sidebar-model"; // 复用真实 host+workspace 作用域键构造函数

// 计算插件根目录绝对路径，供源码静态审计遍历 `client/` 与校验图标白名单
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."); // 定位 paseo-multi-repo 根目录
// 定义 03 §5.4 要求的 9 个 Phase 2 新增图标白名单，用于核验 client-icons.test.ts 同步更新
const PHASE2_NEW_ICONS = [ // Phase 2 新增 9 个经本机 Paseo 0.18.1 实测核验的 Lucide 图标名
  "Minus", // 文件级与 Hunk 级 Unstage 图标
  "Undo2", // 已追踪文件/Hunk 还原 Discard 图标
  "GitCommitHorizontal", // 单仓 Commit / Amend 图标
  "Upload", // 独立 Push 与 Commit & Push 图标
  "Eye", // 文件未阅态「标为已阅」入口图标
  "MessageSquarePlus", // Diff 行内新增 Review 批注图标（T3 预留白名单）
  "MessageSquareText", // Fix comments 入口与已有批注图标（T3 预留白名单）
  "Send", // Fix comments 确认发送与重发图标（T3 预留白名单）
  "Check", // 保存内联批注草稿确认图标（T3 预留白名单）
] as const; // 冻结数组确保图标名严格不可变

// 定义禁止在非 web.ts 客户端源码中直接引用的 DOM / 浏览器全局标识符集合（TC-MRP2001-29）
const FORBIDDEN_DOM_GLOBALS = new Set<string>([ // 浏览器 DOM 全局对象与宿主类型黑名单
  "window", // 禁止直接访问全局 window
  "document", // 禁止直接访问全局 document
  "HTMLElement", // 禁止引用 HTML 元素 DOM 类型
  "HTMLDivElement", // 禁止引用 div DOM 类型
  "HTMLInputElement", // 禁止引用 input DOM 类型
  "HTMLButtonElement", // 禁止引用 button DOM 类型
  "HTMLTextAreaElement", // 禁止引用 textarea DOM 类型
  "MouseEvent", // 禁止引用原生 DOM 鼠标事件类型
  "KeyboardEvent", // 禁止引用原生 DOM 键盘事件类型
  "localStorage", // localStorage 仅允许经 client/web.ts 封装访问
  "sessionStorage", // sessionStorage 禁止在跨端组件直接访问
]); // 结束 DOM 全局黑名单

/**
 * 构造最小合法 `RepoChangesItem` 测试夹具，便于按需覆写 Phase 2 可选字段验证新旧服务端兼容。
 */
function makeRepoChanges(overrides: Partial<RepoChangesItem> & { repoId: string }): RepoChangesItem { // 辅助夹具构造器
  return { // 返回完整合规的单仓变更对象
    alias: overrides.repoId, // 默认别名与 repoId 一致
    branch: "feat/phase2", // 默认工作分支名
    baseBranch: "main", // 默认对比基准分支名
    staged: [], // 默认无暂存文件
    unstaged: [], // 默认无未暂存文件
    commits: [], // 默认无领先提交
    fingerprint: `fp-${overrides.repoId}`, // 默认指纹
    error: null, // 默认无采集错误
    ...overrides, // 应用测试自定义覆写项
  }; // 结束对象返回
} // 结束 makeRepoChanges 辅助

/**
 * 构造最小合法 `FileDiff` 测试夹具，覆盖文本/二进制/截断/无 Hunk/作用域等 Hunk 资格边界。
 */
function makeFileDiff(overrides: Partial<FileDiff> = {}): FileDiff { // 辅助 Diff 夹具构造器
  return { // 返回标准单文件 Diff 结构
    repoId: "repo-api", // 默认所属子仓
    path: "src/app.ts", // 默认文件路径
    scope: "unstaged", // 默认未暂存作用域
    commitSha: null, // 默认非历史提交
    isBinary: false, // 默认文本文件
    truncated: false, // 默认未截断
    totalLines: 12, // 默认总行数
    diffHash: "0123456789abcdef", // 默认 16 位原始 diffHash
    hunks: [ // 默认包含 1 个有效 Hunk
      { // Hunk 0 定义
        header: "@@ -1,2 +1,3 @@", // 标准 unified hunk 头
        oldStart: 1, // 旧起始行
        oldCount: 2, // 旧行数
        newStart: 1, // 新起始行
        newCount: 3, // 新行数
        lines: [{ kind: "add", oldLineNumber: null, newLineNumber: 2, content: "const x = 1;" }], // 单条新增行
        split: [{ old: null, new: { lineNumber: 2, kind: "add", content: "const x = 1;" } }], // 对应 split 行
      }, // 结束 Hunk 0
    ], // 结束 hunks 数组
    error: null, // 默认无错
    ...overrides, // 合并用例覆写字段
  }; // 结束对象返回
} // 结束 makeFileDiff 辅助

// 定义允许按 Platform.OS === "web" 隔离封装宿主 DOM 能力的 Web 专用桥接模块
const WEB_ONLY_DOM_BRIDGE_FILES = new Set<string>([ // 改动原因：补齐 Phase 1 既有 Web 专用样式桥接文件豁免；业务背景：host-nav-collapse.ts 严格受 Platform.OS === "web" 守卫并有独立单测；影响范围：TC-MRP2001-29 静态审计
  "client/web.ts", // TC-MRP2001-29 显式豁免的 Web 存储与事件封装
  "client/sidebar/host-nav-collapse.ts", // Phase 1 既有受 Platform.OS === "web" 守卫的宿主顶部导航折叠样式控制器
  "client/sidebar/host-nav-rail.ts", // 新增宿主全局导航窄图标栏 DOM 桥接，仅在 Platform.OS === "web" 时启用
]); // 结束 Web 专用桥接豁免列表

/**
 * 递归枚举插件全部客户端源码文件（可选排除受 Platform.OS === "web" 守卫的 Web 桥接模块以满足 TC-MRP2001-29 静态审计边界）。
 */
function collectClientSourceFiles(excludeWebBridges: boolean): string[] { // 递归扫描客户端 TS/TSX 源码
  const files: string[] = [path.join(PLUGIN_ROOT, "index.client.tsx")]; // 纳入客户端入口文件
  const clientDir = path.join(PLUGIN_ROOT, "client"); // 客户端目录根路径
  const walk = (dir: string) => { // 深度优先遍历目录
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) { // 遍历当前目录项
      const fullPath = path.join(dir, entry.name); // 拼接绝对路径
      if (entry.isDirectory()) { // 子目录继续递归
        walk(fullPath); // 递归扫描子目录
      } else if (/\.(ts|tsx)$/.test(entry.name)) { // 仅收集 TS/TSX 文件
        const rel = path.relative(PLUGIN_ROOT, fullPath).replace(/\\/g, "/"); // 统一 POSIX 相对路径
        if (excludeWebBridges && WEB_ONLY_DOM_BRIDGE_FILES.has(rel)) continue; // 豁免已登记的 Web 专用桥接文件
        files.push(fullPath); // 记录待审计文件
      } // 结束文件类型判断
    } // 结束目录项循环
  }; // 结束递归遍历函数
  walk(clientDir); // 从 client/ 开始遍历
  return files.sort(); // 排序确保失败输出确定性
} // 结束 collectClientSourceFiles

test("TC-MRP2001-28: 03 §4.7 逐写操作缓存失效矩阵精确命中目标仓且不误扫兄弟仓", () => { // 覆盖所有写动作缓存失效路径
  const hostId = "host-local"; // 模拟宿主 ID
  const wsId = "ws-multi-01"; // 模拟多仓工作区 ID
  const summaryKey = buildSummaryQueryKey(hostId, wsId); // 期望工作区摘要查询键
  const repoAChangesKey = buildRepoChangesQueryKey(hostId, wsId, "repo-a"); // 期望 A 仓变更查询键前缀
  const repoADiffKey = buildFileDiffQueryKey(hostId, wsId, "repo-a"); // 期望 A 仓 Diff 查询键前缀
  const repoBChangesKey = buildRepoChangesQueryKey(hostId, wsId, "repo-b"); // 期望 B 仓变更查询键前缀

  // 1) stageFile / unstageFile / stageHunk / unstageHunk：仅失效 summary + 目标仓 repoChanges + 目标仓 fileDiff，不失效 workspaces 元数据
  for (const action of ["stageFile", "unstageFile", "stageHunk", "unstageHunk"] as const) { // 遍历 4 类暂存/撤暂存动作
    const keys = computeCacheInvalidationKeys(hostId, wsId, { // 计算失效键列表
      type: "gitAction", // 单仓写操作分支
      action, // 当前动作
      repoId: "repo-a", // 目标 A 仓
    }); // 结束计算
    assert.deepEqual(keys, [summaryKey, repoAChangesKey, repoADiffKey], `${action} 失效键必须精确匹配`); // 核对精确键集
    assert.equal(keys.some((k) => k[0] === MULTI_REPO_WORKSPACES_QUERY_KEY[0] && k[1] === MULTI_REPO_WORKSPACES_QUERY_KEY[1]), false); // 不误失效 workspaces 元数据
    assert.equal(keys.some((k) => k.includes("repo-b")), false); // 绝不重抓兄弟 B 仓
  } // 结束暂存动作循环

  // 2) HUNK_STALE 错误：必须自动失效目标仓 summary + repoChanges + fileDiff 促使刷新最新 Diff
  const staleKeys = computeCacheInvalidationKeys(hostId, wsId, { // 计算 HUNK_STALE 失效键
    type: "gitAction", // 单仓写操作分支
    action: "stageHunk", // Hunk 动作
    repoId: "repo-a", // 目标 A 仓
    code: "HUNK_STALE", // 命中过期错误码
  }); // 结束计算
  assert.deepEqual(staleKeys, [summaryKey, repoAChangesKey, repoADiffKey]); // 验证自动刷新目标 Diff 与变更快照

  // 3) discardFile / discardHunk / 单仓 commit（含 Commit 成功但 Push 失败半成功）：额外失效 MULTI_REPO_WORKSPACES_QUERY_KEY
  for (const action of ["discardFile", "discardHunk", "commit"] as const) { // 遍历回收已阅的 3 类写动作
    const keys = computeCacheInvalidationKeys(hostId, wsId, { // 计算失效键
      type: "gitAction", // 单仓写操作分支
      action, // 当前动作
      repoId: "repo-a", // 目标 A 仓
      commitSucceeded: action === "commit", // 标示本地提交已落盘
      prunedReviewedCount: 1, // 模拟回收 1 条已阅记录
    }); // 结束计算
    assert.deepEqual(keys, [summaryKey, repoAChangesKey, repoADiffKey, MULTI_REPO_WORKSPACES_QUERY_KEY]); // 验证额外失效工作区元数据
  } // 结束回收已阅动作循环

  // 4) Commit & Push 半成功（Commit 成功但 Push 失败）：仍必须刷新提交状态与元数据
  const partialCommitKeys = computeCacheInvalidationKeys(hostId, wsId, { // 构造 Commit 成功 + Push 失败场景
    type: "gitAction", // 单仓写操作
    action: "commit", // commit 动作
    repoId: "repo-a", // 目标 A 仓
    commitSucceeded: true, // 本地提交成功
    code: "PUSH_REJECTED", // 推送被远端拒绝
  }); // 结束计算
  assert.deepEqual(partialCommitKeys, [summaryKey, repoAChangesKey, repoADiffKey, MULTI_REPO_WORKSPACES_QUERY_KEY]); // 核对半成功仍完整刷新提交态

  // 5) 独立 push：仅失效 summary + 目标仓 repoChanges（刷新 unpushedCount 与 canAmend）
  const pushKeys = computeCacheInvalidationKeys(hostId, wsId, { // 计算独立 Push 失效键
    type: "gitAction", // 单仓写操作
    action: "push", // 独立 Push
    repoId: "repo-a", // 目标 A 仓
  }); // 结束计算
  assert.deepEqual(pushKeys, [summaryKey, repoAChangesKey]); // 验证不无谓重抓 Diff 与元数据

  // 6) batchCommit 部分成功：仅刷新成功仓 + summary + MULTI_REPO_WORKSPACES_QUERY_KEY，失败仓与兄弟仓零重抓
  const batchKeys = computeCacheInvalidationKeys(hostId, wsId, { // 计算部分成功批量提交失效键
    type: "batchCommit", // 批量提交分支
    succeededRepoIds: ["repo-a", "repo-a"], // 传入重复成功仓 ID 验证内部去重
  }); // 结束计算
  assert.deepEqual(batchKeys, [summaryKey, repoAChangesKey, repoADiffKey, MULTI_REPO_WORKSPACES_QUERY_KEY]); // 仅含去重后的 A 仓
  assert.equal(batchKeys.some((k) => k.includes("repo-b")), false); // 失败的 B 仓零重抓
  assert.deepEqual(computeCacheInvalidationKeys(hostId, wsId, { type: "batchCommit", succeededRepoIds: [] }), []); // 0 成功仓不失效任何缓存

  // 7) setBaseBranch：发起端立即失效 MULTI_REPO_WORKSPACES_QUERY_KEY + summary + 目标仓 repoChanges
  const baseKeys = computeCacheInvalidationKeys(hostId, wsId, { // 计算切换基准分支失效键
    type: "setBaseBranch", // 切 Base 分支
    repoId: "repo-b", // 目标 B 仓
  }); // 结束计算
  assert.deepEqual(baseKeys, [MULTI_REPO_WORKSPACES_QUERY_KEY, summaryKey, repoBChangesKey]); // 校验精确键序

  // 8) setFileReviewed：发起端失效 MULTI_REPO_WORKSPACES_QUERY_KEY
  const reviewKeys = computeCacheInvalidationKeys(hostId, wsId, { // 计算切换已阅失效键
    type: "setFileReviewed", // 已阅切换分支
    repoId: "repo-a", // 目标 A 仓
  }); // 结束计算
  assert.deepEqual(reviewKeys, [MULTI_REPO_WORKSPACES_QUERY_KEY]); // 仅失效工作区元数据查询键
}); // 结束缓存失效矩阵单测

test("TC-MRP2001-28: 权威 repo.baseBranch 优先展示且纳入明细 queryKey 隔离迟到响应与驱动跨端自动重拉（QA-D01/QA-D07）", () => { // 改动原因：新增单测锁定 Base 胶囊优先级与明细 queryKey 隔离机制；业务背景：根治 QA-D01 宽屏 Base 回跳与 QA-D07 双端 Base 不同步；影响范围：changes-actions-model.ts 与 MultiRepoChangesPanel.tsx
  // 1) 权威工作区元数据 repo.baseBranch 必须优先于旧缓存 repoChanges.baseBranch，仅在缺省时安全回退
  assert.equal(resolveEffectiveBaseBranch("develop", "main"), "develop"); // 旧明细缓存仍为 main 时绝不回跳，严格展示权威 develop
  assert.equal(resolveEffectiveBaseBranch("  develop-40  ", "main"), "develop-40"); // 自动裁剪空白并保持权威基准优先
  assert.equal(resolveEffectiveBaseBranch("", "main"), "main"); // 权威字段为空串时回退明细缓存
  assert.equal(resolveEffectiveBaseBranch(undefined, "release/1.0"), "release/1.0"); // 权威字段缺失时回退明细缓存
  assert.equal(resolveEffectiveBaseBranch(null, undefined), ""); // 双缺失兜底空串

  // 2) 明细 queryKey 必须同时包含 Git fingerprint 与权威 baseBranch，且前五段严格对齐 buildRepoChangesQueryKey 前缀
  const prefixA = buildRepoChangesQueryKey("host-1", "ws-1", "repo-a"); // 目标 A 仓前缀键
  const keyMain = buildRepoChangesDetailQueryKey("host-1", "ws-1", "repo-a", "git-fp-same", "main"); // 切 Base 前旧明细键
  const keyDevelop = buildRepoChangesDetailQueryKey("host-1", "ws-1", "repo-a", "git-fp-same", "develop"); // 切 Base 后新明细键（Git 指纹未变）
  const keyBrother = buildRepoChangesDetailQueryKey("host-1", "ws-1", "repo-b", "git-fp-b", "main"); // 兄弟 B 仓明细键

  assert.deepEqual(keyMain.slice(0, prefixA.length), prefixA); // 旧键前五段精确匹配失效前缀
  assert.deepEqual(keyDevelop.slice(0, prefixA.length), prefixA); // 新键前五段精确匹配失效前缀
  assert.notDeepEqual(keyMain, keyDevelop); // Git 指纹不变但 baseBranch 变化时必须产生独立 queryKey：隔离迟到旧响应并驱动跨端自动重拉
  assert.equal(keyDevelop[keyDevelop.length - 1], "develop"); // 末段精确绑定权威 baseBranch
  assert.deepEqual(keyBrother, ["multiRepo", "repoChanges", "host-1", "ws-1", "repo-b", "git-fp-b", "main"]); // 兄弟仓键不受目标仓切换影响
}); // 结束 Base 缓存隔离与展示优先级单测

test("get_repo_changes 查询门控区分 pending 与 ready 缺仓，避免首屏双拉与永久空态", async () => {
  // 1) 纯函数状态表核验
  assert.deepEqual(
    resolveRepoChangesQueryState({ summaryFingerprint: undefined, summaryReady: false, summaryFailed: false }),
    { enabled: false, repoFingerprint: "initial" },
  );
  assert.deepEqual(
    resolveRepoChangesQueryState({ summaryFingerprint: "   ", summaryReady: false, summaryFailed: false }),
    { enabled: false, repoFingerprint: "initial" },
  );
  assert.deepEqual(
    resolveRepoChangesQueryState({ summaryFingerprint: undefined, summaryReady: true, summaryFailed: false }),
    { enabled: true, repoFingerprint: "initial" },
  );
  assert.deepEqual(
    resolveRepoChangesQueryState({ summaryFingerprint: "fp-a1", summaryReady: true, summaryFailed: false }),
    { enabled: true, repoFingerprint: "fp-a1" },
  );
  assert.deepEqual(
    resolveRepoChangesQueryState({ summaryFingerprint: undefined, summaryReady: false, summaryFailed: true }),
    { enabled: true, repoFingerprint: "initial" },
  );
  assert.deepEqual(
    resolveRepoChangesQueryState({ summaryFingerprint: "fp-live", summaryReady: true, summaryFailed: true }),
    { enabled: true, repoFingerprint: "fp-live" },
  );

  // 2) 使用真实 TanStack QueryClient + QueriesObserver 验证请求次数
  const queryClient = new QueryClient();
  const requests: string[] = [];
  const repos = [
    { id: "repo-a", baseBranch: "main" },
    { id: "repo-b", baseBranch: "main" },
  ];
  const makeOptions = (
    fingerprints: Record<string, string | undefined>,
    summaryReady: boolean,
    summaryFailed = false,
  ) =>
    repos.map((repo) => {
      const { enabled, repoFingerprint } = resolveRepoChangesQueryState({
        summaryFingerprint: fingerprints[repo.id],
        summaryReady,
        summaryFailed,
      });
      return {
        queryKey: buildRepoChangesDetailQueryKey("host-1", "ws-1", repo.id, repoFingerprint, repo.baseBranch),
        enabled,
        staleTime: Number.POSITIVE_INFINITY,
        queryFn: async () => {
          requests.push(`${repo.id}:${repoFingerprint}`);
          return { workspaceId: "ws-1", repos: [] };
        },
      };
    });

  const observer = new QueriesObserver(queryClient, makeOptions({}, false));
  const unsubscribe = observer.subscribe(() => {});
  try {
    // pending 态：不得发起 initial 请求
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(requests, [], "summary pending 且无真实 fingerprint 时不得发起 initial 请求");

    // 真实 fingerprint 就绪：每仓仅请求一次
    observer.setQueries(makeOptions({ "repo-a": "fp-a1", "repo-b": "fp-b1" }, true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(requests, ["repo-a:fp-a1", "repo-b:fp-b1"]);

    // 相同 fingerprint 重复刷新：零额外请求
    observer.setQueries(makeOptions({ "repo-a": "fp-a1", "repo-b": "fp-b1" }, true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(requests, ["repo-a:fp-a1", "repo-b:fp-b1"]);

    // 仅 repo-a 指纹变化：只重拉 repo-a 新指纹，repo-b 零重复请求
    observer.setQueries(makeOptions({ "repo-a": "fp-a2", "repo-b": "fp-b1" }, true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(requests, ["repo-a:fp-a1", "repo-b:fp-b1", "repo-a:fp-a2"]);
  } finally {
    unsubscribe();
    queryClient.clear();
  }

  // 2b) summaryReady=true（summary 成功或 liveSummary 已到）但缺少 repo-b：允许一次 initial 查询，不把 disabled fallback 当作真实空结果
  const partialClient = new QueryClient();
  const partialRequests: string[] = [];
  const makePartialOptions = (fingerprints: Record<string, string | undefined>, summaryReady: boolean) =>
    repos.map((repo) => {
      const { enabled, repoFingerprint } = resolveRepoChangesQueryState({
        summaryFingerprint: fingerprints[repo.id],
        summaryReady,
        summaryFailed: false,
      });
      return {
        queryKey: buildRepoChangesDetailQueryKey("host-1", "ws-1", repo.id, repoFingerprint, repo.baseBranch),
        enabled,
        staleTime: Number.POSITIVE_INFINITY,
        queryFn: async () => {
          partialRequests.push(`${repo.id}:${repoFingerprint}`);
          return { workspaceId: "ws-1", repos: [] };
        },
      };
    });
  const partialObserver = new QueriesObserver(partialClient, makePartialOptions({ "repo-a": "fp-a1" }, true));
  const unsubPartial = partialObserver.subscribe(() => {});
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(partialRequests, ["repo-a:fp-a1", "repo-b:initial"]);

    // 重复推送相同部分摘要：repo-b initial 与 repo-a fp-a1 均不重复请求
    partialObserver.setQueries(makePartialOptions({ "repo-a": "fp-a1" }, true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(partialRequests, ["repo-a:fp-a1", "repo-b:initial"]);
  } finally {
    unsubPartial();
    partialClient.clear();
  }

  // 3) 核验 MultiRepoChangesPanel.tsx 实际接入 resolveScopedWorkspaceSummary、liveSummaryScopeKey、summaryReady、summaryFailed 与 enabled
  const panelSource = fs.readFileSync(
    path.join(PLUGIN_ROOT, "client/changes/MultiRepoChangesPanel.tsx"),
    "utf8",
  );
  assert.match(panelSource, /const \[liveSummaryScopeKey, setLiveSummaryScopeKey\] = useState<string \| null>\(null\);/);
  assert.match(panelSource, /setLiveSummaryScopeKey\(null\);/);
  assert.match(panelSource, /setLiveSummaryScopeKey\(workspaceKey\);/);
  assert.match(panelSource, /const \{ effectiveSummary, summaryReady \} = resolveScopedWorkspaceSummary\(\{/);
  assert.match(panelSource, /workspaceScopeKey:\s*workspaceKey,/);
  assert.match(panelSource, /\bliveSummaryScopeKey,/);
  assert.match(panelSource, /\[meta\.repos, queryClient, summaryQueryKey, workspaceId, workspaceKey\]/);
  assert.match(panelSource, /resolveRepoChangesQueryState\(/);
  assert.match(panelSource, /summaryReady,/);
  assert.match(panelSource, /summaryFailed:\s*summaryQuery\.isError/);
  assert.match(panelSource, /\benabled,/);
});

test("workspace 切换首帧旧 liveSummary 不得泄漏至新 workspace 的 effectiveSummary/summaryReady 或触发请求", async () => {
  const oldScopeKey = toHostScopedKey("host-1", "ws-old");
  const newScopeKey = toHostScopedKey("host-1", "ws-new");
  const oldLiveSummary = {
    workspaceId: "ws-old",
    repos: [{ repoId: "repo-a", fingerprint: "fp-old-ws" }],
  };
  const newSummary = {
    workspaceId: "ws-new",
    repos: [{ repoId: "repo-a", fingerprint: "fp-new-ws" }],
  };

  // 1) 新工作区首帧：useEffect 尚未清空旧 liveSummary，summaryQuery 仍在 pending
  const firstFrame = resolveScopedWorkspaceSummary({
    workspaceId: "ws-new",
    workspaceScopeKey: newScopeKey,
    summaryData: undefined,
    summaryIsSuccess: false,
    liveSummary: oldLiveSummary,
    liveSummaryScopeKey: oldScopeKey,
  });
  assert.equal(firstFrame.scopedLiveSummary, null);
  assert.equal(firstFrame.effectiveSummary, null);
  assert.equal(firstFrame.summaryReady, false);

  // 2) 用真实 QueriesObserver 断言首帧既不使用旧 fingerprint，也不发 initial 请求
  const queryClient = new QueryClient();
  const requests: string[] = [];
  const makeWsNewOptions = (
    liveSummary: typeof oldLiveSummary | null,
    liveSummaryScopeKey: string | null,
    summaryData?: typeof newSummary,
  ) => {
    const { effectiveSummary, summaryReady } = resolveScopedWorkspaceSummary({
      workspaceId: "ws-new",
      workspaceScopeKey: newScopeKey,
      summaryData,
      summaryIsSuccess: summaryData !== undefined,
      liveSummary,
      liveSummaryScopeKey,
    });
    const fp = effectiveSummary?.repos.find((r) => r.repoId === "repo-a")?.fingerprint;
    const { enabled, repoFingerprint } = resolveRepoChangesQueryState({
      summaryFingerprint: fp,
      summaryReady,
      summaryFailed: false,
    });
    return [
      {
        queryKey: buildRepoChangesDetailQueryKey("host-1", "ws-new", "repo-a", repoFingerprint, "main"),
        enabled,
        staleTime: Number.POSITIVE_INFINITY,
        queryFn: async () => {
          requests.push(`ws-new:repo-a:${repoFingerprint}`);
          return { workspaceId: "ws-new", repos: [] };
        },
      },
    ];
  };

  const observer = new QueriesObserver(queryClient, makeWsNewOptions(oldLiveSummary, oldScopeKey, undefined));
  const unsubscribe = observer.subscribe(() => {});
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(requests, [], "旧 ws-old liveSummary 不得在新 ws-new 首帧触发 fp-old-ws 或 initial 请求");

    // 3) 仅当 workspaceScopeKey 与 liveSummary.workspaceId 同时匹配时才启用真实 fingerprint 请求
    observer.setQueries(makeWsNewOptions(newSummary, newScopeKey, undefined));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(requests, ["ws-new:repo-a:fp-new-ws"]);
  } finally {
    unsubscribe();
    queryClient.clear();
  }
});

test("跨 Host 同裸 workspaceId 切换首帧旧 liveSummary 不得泄漏或触发旧 fingerprint/initial 请求", async () => {
  const sharedWorkspaceId = "ws-same";
  const hostAScopeKey = toHostScopedKey("host-a", sharedWorkspaceId);
  const hostBScopeKey = toHostScopedKey("host-b", sharedWorkspaceId);
  const hostALiveSummary = {
    workspaceId: sharedWorkspaceId,
    repos: [{ repoId: "repo-a", fingerprint: "fp-host-a" }],
  };
  const hostBLiveSummary = {
    workspaceId: sharedWorkspaceId,
    repos: [{ repoId: "repo-a", fingerprint: "fp-host-b" }],
  };

  // 1) 同裸 workspaceId 但 scopeKey 不同或缺失/为空时必须拒绝旧 liveSummary
  for (const invalidScopeKey of [hostAScopeKey, null, undefined, ""]) {
    const result = resolveScopedWorkspaceSummary({
      workspaceId: sharedWorkspaceId,
      workspaceScopeKey: hostBScopeKey,
      summaryData: undefined,
      summaryIsSuccess: false,
      liveSummary: hostALiveSummary,
      liveSummaryScopeKey: invalidScopeKey,
    });
    assert.equal(result.scopedLiveSummary, null);
    assert.equal(result.effectiveSummary, null);
    assert.equal(result.summaryReady, false);
  }
  // 防御空 workspaceScopeKey 与空 liveSummaryScopeKey 误相等
  assert.equal(
    resolveScopedWorkspaceSummary({
      workspaceId: sharedWorkspaceId,
      workspaceScopeKey: "",
      summaryData: undefined,
      summaryIsSuccess: false,
      liveSummary: hostALiveSummary,
      liveSummaryScopeKey: "",
    }).scopedLiveSummary,
    null,
  );

  // 2) 用真实 QueriesObserver 验证跨 Host 首帧零请求（既无 fp-host-a 也无 initial）
  const queryClient = new QueryClient();
  const requests: string[] = [];
  const makeHostBOptions = (
    liveSummary: typeof hostALiveSummary | null,
    liveSummaryScopeKey: string | null,
  ) => {
    const { effectiveSummary, summaryReady } = resolveScopedWorkspaceSummary({
      workspaceId: sharedWorkspaceId,
      workspaceScopeKey: hostBScopeKey,
      summaryData: undefined,
      summaryIsSuccess: false,
      liveSummary,
      liveSummaryScopeKey,
    });
    const fp = effectiveSummary?.repos.find((r) => r.repoId === "repo-a")?.fingerprint;
    const { enabled, repoFingerprint } = resolveRepoChangesQueryState({
      summaryFingerprint: fp,
      summaryReady,
      summaryFailed: false,
    });
    return [
      {
        queryKey: buildRepoChangesDetailQueryKey("host-b", sharedWorkspaceId, "repo-a", repoFingerprint, "main"),
        enabled,
        staleTime: Number.POSITIVE_INFINITY,
        queryFn: async () => {
          requests.push(`host-b:${sharedWorkspaceId}:repo-a:${repoFingerprint}`);
          return { workspaceId: sharedWorkspaceId, repos: [] };
        },
      },
    ];
  };

  const observer = new QueriesObserver(queryClient, makeHostBOptions(hostALiveSummary, hostAScopeKey));
  const unsubscribe = observer.subscribe(() => {});
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(requests, [], "host-a 同裸 workspaceId 的旧 liveSummary 不得在 host-b 首帧触发 fp-host-a 或 initial 请求");

    // 3) 缺失 scopeKey 同样不得泄漏
    observer.setQueries(makeHostBOptions(hostALiveSummary, null));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(requests, []);

    // 4) host-b 的实时摘要携带匹配 scopeKey 到达后，仅请求一次 host-b 新指纹
    observer.setQueries(makeHostBOptions(hostBLiveSummary, hostBScopeKey));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(requests, ["host-b:ws-same:repo-a:fp-host-b"]);
  } finally {
    unsubscribe();
    queryClient.clear();
  }
});

test("TC-MRP2001-28: watchSummary 冷启动 metaFingerprint 建基线失效、同值幂等、变化立即失效与旧服务端缺省兼容", () => { // 覆盖 03 §4.7 L715 与 TC-40 状态机
  // 1) 冷启动空 summary 缓存（prev === undefined）首次收到 F0：建立基线并立即失效 MULTI_REPO_WORKSPACES_QUERY_KEY
  const coldStart = evaluateMetaFingerprintUpdate(undefined, "fp-00000000000001"); // 模拟冷启动首包推送
  assert.deepEqual(coldStart, { // 验证冷启动行为
    nextBaseline: "fp-00000000000001", // 写入新基线
    shouldInvalidateWorkspacesMeta: true, // 必须立即失效同步可能过期的元数据
    reason: "cold_start_baseline", // 精确迁移原因
  }); // 结束断言

  // 2) 同值重复推送：幂等不重复触发失效
  const same = evaluateMetaFingerprintUpdate(coldStart.nextBaseline, "fp-00000000000001"); // 模拟重复收到 F0
  assert.deepEqual(same, { // 验证幂等不重复失效
    nextBaseline: "fp-00000000000001", // 基线保持不变
    shouldInvalidateWorkspacesMeta: false, // 绝不重复失效
    reason: "unchanged", // 同值未变化
  }); // 结束断言

  // 3) 远端另一客户端更新已阅或切 Base 导致 F1 !== F0：更新基线并立即失效
  const changed = evaluateMetaFingerprintUpdate(same.nextBaseline, "fp-00000000000002"); // 模拟收到新指纹 F1
  assert.deepEqual(changed, { // 验证变化即时失效
    nextBaseline: "fp-00000000000002", // 推进基线至 F1
    shouldInvalidateWorkspacesMeta: true, // 立即失效元数据缓存
    reason: "fingerprint_changed", // 指纹变更原因
  }); // 结束断言

  // 4) 旧服务端未返回 metaFingerprint（incoming === undefined）：保守跳过不误触发失效且保留旧基线
  const legacy = evaluateMetaFingerprintUpdate(changed.nextBaseline, undefined); // 模拟旧服务端推送
  assert.deepEqual(legacy, { // 验证向后兼容
    nextBaseline: "fp-00000000000002", // 原基线保留
    shouldInvalidateWorkspacesMeta: false, // 不误失效
    reason: "missing_incoming", // 缺省跳过原因
  }); // 结束断言
}); // 结束 metaFingerprint 状态机单测

test("TC-MRP2001-28: 文件已阅/Stale 状态判定、未阅统计与作用域边界", () => { // 覆盖 03 §5.2 与 AC-08/09
  const key = toReviewedFileKey("repo-a", "src/index.ts"); // 构造标准已阅键
  assert.equal(key, "repo-a:src/index.ts"); // 核对键值格式

  // 无 key -> unreviewed
  assert.equal(
    resolveFileReviewStatus({
      repoId: "repo-a",
      filePath: "src/index.ts",
      reviewedHashes: {},
      worktreeHashes: { "src/index.ts": "aaaa1111bbbb2222" },
    }),
    "unreviewed",
  ); // 验证未标已阅态

  // key 存在且等于当前组合 worktreeHash（含仅 Stage/Unstage 保持同值）-> reviewed
  assert.equal(
    resolveFileReviewStatus({
      repoId: "repo-a",
      filePath: "src/index.ts",
      reviewedHashes: { "repo-a:src/index.ts": "aaaa1111bbbb2222" },
      worktreeHashes: { "src/index.ts": "aaaa1111bbbb2222" },
    }),
    "reviewed",
  ); // 验证指纹匹配保持已阅

  // key 存在但内容变动导致组合 worktreeHash 不等 -> stale
  assert.equal(
    resolveFileReviewStatus({
      repoId: "repo-a",
      filePath: "src/index.ts",
      reviewedHashes: { "repo-a:src/index.ts": "aaaa1111bbbb2222" },
      worktreeHashes: { "src/index.ts": "cccc3333dddd4444" },
    }),
    "stale",
  ); // 验证内容变更自动转已变更

  // 统计同一文件同时位于 staged + unstaged 时按路径去重统计
  const repo = makeRepoChanges({ // 构造含 3 个去重文件的子仓
    repoId: "repo-a", // 子仓 ID
    staged: [{ path: "a.ts", oldPath: null, status: "modified", additions: 1, deletions: 0, isBinary: false }], // a.ts 同时在 staged
    unstaged: [ // unstaged 含 a.ts(同路径)、b.ts、c.ts
      { path: "a.ts", oldPath: null, status: "modified", additions: 2, deletions: 0, isBinary: false }, // 与 staged 同路径
      { path: "b.ts", oldPath: null, status: "modified", additions: 3, deletions: 1, isBinary: false }, // 第二个文件
      { path: "c.ts", oldPath: null, status: "untracked", additions: 5, deletions: 0, isBinary: false }, // 第三个未跟踪文件
    ], // 结束 unstaged
    worktreeHashes: { "a.ts": "h1", "b.ts": "h2-new", "c.ts": "h3" }, // 服务端返回组合指纹
  }); // 结束夹具构造
  const stats = countRepoReviewStats(repo, { "repo-a:a.ts": "h1", "repo-a:b.ts": "h2-old" }); // 计算已阅统计
  assert.deepEqual(stats, { total: 3, reviewed: 1, stale: 1, unreviewed: 1 }); // 校验去重总计与三态计数

  // 历史 commit 作用域不允许写已阅，其余工作区作用域允许
  assert.equal(canToggleFileReview("commit"), false); // 历史提交禁止写已阅
  assert.equal(canToggleFileReview("staged"), true); // staged 允许
  assert.equal(canToggleFileReview("unstaged"), true); // unstaged 允许
  assert.equal(canToggleFileReview("untracked"), true); // untracked 允许
}); // 结束已阅状态机单测

test("TC-MRP2001-28: Hunk 写操作资格与二进制/截断/无 Hunk/Untracked/Commit 禁用判定", () => { // 覆盖 AC-02 与 03 §4.3
  const unstagedOk = evaluateHunkWriteEligibility(makeFileDiff({ scope: "unstaged" })); // 常规未暂存文本 Diff
  assert.deepEqual(unstagedOk, { // 应启用 Stage Hunk 与 Discard Hunk
    allowed: true, // 允许 Hunk 写
    canStage: true, // 允许暂存 Hunk
    canUnstage: false, // 不可取消暂存
    canDiscard: true, // 允许丢弃 Hunk
    disabledReason: null, // 无禁用原因
  }); // 结束断言

  const stagedOk = evaluateHunkWriteEligibility(makeFileDiff({ scope: "staged" })); // 常规已暂存文本 Diff
  assert.deepEqual(stagedOk, { // 应仅启用 Unstage Hunk
    allowed: true, // 允许 Hunk 写
    canStage: false, // 不可重复暂存
    canUnstage: true, // 允许取消暂存 Hunk
    canDiscard: false, // 已暂存视图不直接丢弃工作树 Hunk
    disabledReason: null, // 无禁用原因
  }); // 结束断言

  // 二进制、截断、无 Hunk（纯 rename/纯 chmod）、untracked、commit 均必须禁用并给出明确中文原因
  for (const [label, diff] of [ // 枚举 5 类必须禁用的边界场景
    ["binary", makeFileDiff({ isBinary: true })], // 二进制文件
    ["truncated", makeFileDiff({ truncated: true })], // 超限截断大文件
    ["no-hunks", makeFileDiff({ hunks: [] })], // 纯 rename / 纯 chmod / 空文件
    ["untracked", makeFileDiff({ scope: "untracked" })], // 未跟踪文件
    ["commit", makeFileDiff({ scope: "commit", commitSha: "abc1234" })], // 历史提交只读 Diff
  ] as const) { // 结束场景枚举
    const res = evaluateHunkWriteEligibility(diff); // 判定 Hunk 资格
    assert.equal(res.allowed, false, `${label} 必须禁用 Hunk 级写操作`); // 确认禁用
    assert.equal(res.canStage, false); // 不可 Stage Hunk
    assert.equal(res.canUnstage, false); // 不可 Unstage Hunk
    assert.equal(res.canDiscard, false); // 不可 Discard Hunk
    assert.ok(res.disabledReason && res.disabledReason.length > 0, `${label} 必须给出明确禁用原因`); // 确认非空中文提示
  } // 结束禁用场景循环
}); // 结束 Hunk 写资格单测

test("TC-MRP2001-28: 单仓 Commit/Amend 预填、旧服务端缺省降级、错误脱敏与批量提交筛选", () => { // 覆盖 AC-04/05/06 与 03 §6
  // 1) 旧服务端缺失全部 Phase 2 可选字段时：fail-closed 禁用 Amend 且 worktreeHashes 安全降级为空对象
  const legacyCaps = resolveSafeRepoCommitCapabilities(makeRepoChanges({ repoId: "repo-legacy" })); // 缺省字段解析
  assert.equal(legacyCaps.canAmend, false); // 保守禁用 Amend
  assert.equal(legacyCaps.lastCommitMessage, ""); // 不泄漏历史消息
  assert.deepEqual(legacyCaps.worktreeHashes, {}); // 空指纹表
  assert.ok(legacyCaps.amendDisabledReason.length > 0); // 有中文禁用原因

  // 2) 新服务端允许 Amend 时：勾选 Amend 在输入框为空时预填 lastCommitMessage，已有手写内容时不覆盖
  assert.equal(
    computeAmendToggleMessage({
      nextAmend: true,
      currentMessage: "   ",
      lastCommitMessage: "feat: previous commit\n",
    }),
    "feat: previous commit",
  ); // 空白输入框自动预填并去尾换行
  assert.equal(
    computeAmendToggleMessage({
      nextAmend: true,
      currentMessage: "fix: handwritten message",
      lastCommitMessage: "feat: previous commit",
    }),
    "fix: handwritten message",
  ); // 严禁覆盖用户已手写内容

  // 3) Commit Message 校验：空串拒绝，16384 接受，16385 拒绝
  assert.equal(validateCommitMessage("   \n\t ").valid, false); // 纯空白拒绝
  assert.equal(validateCommitMessage("a".repeat(MAX_COMMIT_MESSAGE_LENGTH)).valid, true); // 精确上限放行
  assert.equal(validateCommitMessage("a".repeat(MAX_COMMIT_MESSAGE_LENGTH + 1)).valid, false); // 超限拒绝

  // 4) 单仓提交启用条件与默认展开规则
  assert.equal(canSubmitSingleRepoCommit({ message: "feat: x", stagedCount: 0, amend: false, canAmend: false, busy: false }), false); // 无 staged 非 amend 禁用
  assert.equal(canSubmitSingleRepoCommit({ message: "feat: x", stagedCount: 0, amend: true, canAmend: true, busy: false }), true); // 可 amend 时允许仅改提交说明
  assert.equal(canSubmitSingleRepoCommit({ message: "feat: x", stagedCount: 1, amend: false, canAmend: false, busy: true }), false); // 执行中防连点禁用
  assert.equal(shouldExpandCommitBoxByDefault({ stagedCount: 0, canAmend: false, unpushedCount: 0 }), false); // 空仓默认折叠
  assert.equal(shouldExpandCommitBoxByDefault({ stagedCount: 0, canAmend: false, unpushedCount: 1 }), true); // 有未推提交默认展开

  // 5) 新 Client 对旧 Server 缺新 RPC 时优雅提示重载 + 客户端错误二次脱敏
  const missingRpc = formatPhase2RpcError(new Error("RPC method multi_repo.git_action not found")); // 模拟旧服务端未注册新 RPC
  assert.equal(missingRpc.isRpcMissing, true); // 识别为 RPC 缺失
  assert.match(missingRpc.message, /重启|重载/); // 引导用户重载服务端
  const leaked = formatPhase2RpcError(
    new Error("push failed https://user:secret_token_999@git.example.com/repo.git Authorization: Bearer tok_abc123"),
  ); // 模拟含凭据异常文本
  assert.equal(leaked.message.includes("secret_token_999"), false); // URL 凭据已被脱敏
  assert.equal(leaked.message.includes("tok_abc123"), false); // Bearer 令牌已被脱敏

  // 6) 跨仓批量提交候选仓过滤与失败仓提取
  const eligible = getBatchCommitEligibleRepos([ // 过滤仅保留含 staged 变更的子仓
    makeRepoChanges({ repoId: "repo-a", staged: [{ path: "a.ts", oldPath: null, status: "modified", additions: 1, deletions: 0, isBinary: false }] }), // 含 staged
    makeRepoChanges({ repoId: "repo-b", unstaged: [{ path: "b.ts", oldPath: null, status: "modified", additions: 2, deletions: 0, isBinary: false }] }), // 仅 unstaged
  ]); // 结束过滤
  assert.deepEqual(eligible.map((r) => r.repoId), ["repo-a"]); // 仅保留 A 仓
  const failedResults: BatchCommitRepoResult[] = [ // 模拟部分成功部分失败结果
    { repoId: "repo-a", alias: "api", ok: true, shortSha: "a1b2c3d" }, // A 成功
    { repoId: "repo-b", alias: "web", ok: false, code: "GIT_ERROR", error: "hook failed" }, // B 失败
  ]; // 结束结果集
  assert.deepEqual(computeFailedBatchRepoIds(failedResults), ["repo-b"]); // 一键重试仅勾选失败仓 B

  // 7) 宽窄屏断点与移动端热区常量锚定
  assert.equal(WIDE_LAYOUT_BREAKPOINT, 680); // 680px 断点
  assert.equal(NARROW_TOUCH_TARGET_SIZE, 44); // 44px 窄屏触控热区
}); // 结束单仓/批量提交逻辑单测

test("TC-MRP2001-29: 源码静态审计（零 HTML/DOM、无 Phase 1 只读残留、9 新图标白名单齐全、无整仓 Discard）", () => { // 全量 AST 与源码合规审计
  // 1) 确认新增弹窗文件存在且均已落盘
  const confirmModalPath = path.join(PLUGIN_ROOT, "client/changes/ConfirmDiscardModal.tsx"); // ConfirmDiscardModal 路径
  const batchModalPath = path.join(PLUGIN_ROOT, "client/changes/BatchCommitModal.tsx"); // BatchCommitModal 路径
  const fixCommentsModalPath = path.join(PLUGIN_ROOT, "client/changes/FixCommentsModal.tsx"); // 改动原因：将 T3 新增的 FixCommentsModal 纳入静态审计；业务背景：TC-MRP2001-29 要求覆盖全部 Phase 2 新增弹窗；影响范围：TC-MRP2001-29
  assert.ok(fs.existsSync(confirmModalPath), "缺少 ConfirmDiscardModal.tsx"); // 核验存在
  assert.ok(fs.existsSync(batchModalPath), "缺少 BatchCommitModal.tsx"); // 核验存在
  assert.ok(fs.existsSync(fixCommentsModalPath), "缺少 FixCommentsModal.tsx"); // 改动原因：核验 FixCommentsModal 已落盘；业务背景：T3 交付检查；影响范围：TC-MRP2001-29

  // 2) 对 client/（除 web.ts）及 index.client.tsx 做 TypeScript AST 审计：零小写 HTML JSX、零 DOM 全局、零 createElement 字符串绕过
  const domViolations: string[] = []; // 收集违规位置明细
  for (const filePath of collectClientSourceFiles(true)) { // 遍历全部跨端客户端源码
    const rel = path.relative(PLUGIN_ROOT, filePath); // 相对路径用于报错定位
    const sourceText = fs.readFileSync(filePath, "utf8"); // 读取源文本
    const scriptKind = filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS; // 区分 TSX/TS 解析模式
    const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKind); // 构建 AST

    const report = (node: ts.Node, reason: string) => { // 统一记录违规行列号
      const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)); // 计算 1-based 行号
      domViolations.push(`${rel}:${pos.line + 1}:${pos.character + 1} ${reason}`); // 归档违规信息
    }; // 结束报告辅助

    const visit = (node: ts.Node) => { // 递归遍历 AST 节点
      // 2a) 检查 JSX 标签名：禁止小写 HTML 元素（如 <div>、<span>、<button>、<input>）
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) { // 命中 JSX 元素开标签或自闭合标签
        if (ts.isIdentifier(node.tagName) && /^[a-z]/.test(node.tagName.text)) { // 小写开头即为 HTML 标签
          report(node.tagName, `禁止 HTML JSX 标签 <${node.tagName.text}>`); // 记录违规
        } // 结束小写判断
      } // 结束 JSX 标签检查

      // 2b) 检查 createElement("div", ...) 字符串绕过
      if (ts.isCallExpression(node)) { // 命中函数调用表达式
        const calleeText = node.expression.getText(sourceFile); // 获取被调表达式文本
        if (calleeText === "createElement" || calleeText.endsWith(".createElement")) { // 命中 createElement 调用
          const firstArg = node.arguments[0]; // 读取首个元素类型参数
          if (firstArg && (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg))) { // 首个参数为字符串字面量
            report(firstArg, `禁止 createElement("${firstArg.text}") 绕过 JSX 检查`); // 记录违规
          } // 结束字符串参数判定
        } // 结束 createElement 判定
      } // 结束调用检查

      // 2c) 检查 DOM 全局变量与 DOM 类型引用（排除属性名/键名/参数名）
      if (ts.isIdentifier(node) && FORBIDDEN_DOM_GLOBALS.has(node.text)) { // 命中黑名单标识符
        const parent = node.parent; // 读取父 AST 节点上下文
        const isSafePropertyOrDeclaration = // 排除合法对象属性名、参数名或字面量键
          (ts.isPropertyAccessExpression(parent) && parent.name === node) || // obj.window 等属性访问
          (ts.isPropertyAssignment(parent) && parent.name === node) || // { document: ... } 对象键
          (ts.isPropertySignature(parent) && parent.name === node) || // interface 属性名
          (ts.isParameter(parent) && parent.name === node); // 函数形参名
        if (!isSafePropertyOrDeclaration) { // 确认真实引用了 DOM 全局或类型
          report(node, `禁止在跨端客户端引用 DOM 全局/类型 "${node.text}"`); // 记录违规
        } // 结束安全豁免判定
      } // 结束标识符检查

      ts.forEachChild(node, visit); // 继续遍历子节点
    }; // 结束 visit
    visit(sourceFile); // 启动单文件遍历
  } // 结束文件循环
  assert.deepEqual(domViolations, [], `发现 HTML/DOM 跨端红线违规：\n${domViolations.join("\n")}`); // 断言零违规

  // 2d) 核验既有 Web 专用样式桥接文件仍受 Platform.OS === "web" 守卫保护，防止意外放开到原生端
  const hostNavSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "client/sidebar/host-nav-collapse.ts"), "utf8"); // 改动原因：反向守卫豁免桥接文件；业务背景：确保仅在 Web 平台触达 document；影响范围：TC-MRP2001-29
  assert.ok(hostNavSrc.includes('Platform.OS === "web"'), "host-nav-collapse.ts 必须保持 Platform.OS === \"web\" 跨端守卫"); // 断言跨端守卫存在
  const hostNavRailSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "client/sidebar/host-nav-rail.ts"), "utf8"); // 新增 Web DOM 桥接文件必须显式维持平台守卫
  assert.ok(hostNavRailSrc.includes('Platform.OS === "web"'), "host-nav-rail.ts 必须保持 Platform.OS === \"web\" 跨端守卫"); // 断言跨端守卫存在

  // 3) 检查 client/changes/ 下已彻底移除 Phase 1 只读文案且不存在整仓一键 Discard 入口
  const changesDir = path.join(PLUGIN_ROOT, "client/changes"); // 变更面板源码目录
  for (const name of fs.readdirSync(changesDir)) { // 遍历目录下所有源码文件
    if (!/\.(ts|tsx)$/.test(name)) continue; // 仅检查 TS/TSX 文件
    const content = fs.readFileSync(path.join(changesDir, name), "utf8"); // 读取源码文本
    assert.equal(content.includes("只读 Diff 预览（Phase 1）"), false, `${name} 仍残留 Phase 1 只读文案`); // 禁止残留旧文案
    assert.equal(content.includes("查看只读 Diff"), false, `${name} 仍残留只读 Diff 空态文案`); // 禁止残留旧空态文案
    assert.equal(/Discard All|一键\s*Discard|清空整仓|丢弃全部/.test(content), false, `${name} 不得提供整仓一键 Discard 入口`); // 防误删红线
  } // 结束 changes 目录检查

  // 4) 确认新增弹窗、单仓提交区、Diff 查看器与变更面板使用 theme.colors.* 且含 accessibilityLabel（零裸十六进制硬编码色值）
  const commitBoxPath = path.join(PLUGIN_ROOT, "client/changes/RepoCommitBox.tsx"); // 改动原因：纳入 RepoCommitBox 一起做主题与无障碍审计；业务背景：保障全量新增 T2 组件合规；影响范围：TC-MRP2001-29
  const panelPath = path.join(PLUGIN_ROOT, "client/changes/MultiRepoChangesPanel.tsx"); // 改动原因：纳入改造后的主面板一起校验零裸 hex 与无障碍标签；业务背景：TC-MRP2001-29；影响范围：TC-MRP2001-29
  const diffViewerPath = path.join(PLUGIN_ROOT, "client/changes/DiffViewer.tsx"); // 改动原因：将 T3 改造后的 DiffViewer 纳入主题/无障碍/零裸 hex 静态审计；业务背景：TC-MRP2001-29 全覆盖；影响范围：TC-MRP2001-29
  for (const uiPath of [confirmModalPath, batchModalPath, fixCommentsModalPath, commitBoxPath, panelPath, diffViewerPath]) { // 改动原因：追加 diffViewerPath 与 fixCommentsModalPath 纳入全量静态审计；业务背景：TC-MRP2001-29；影响范围：TC-MRP2001-29
    const modalSrc = fs.readFileSync(uiPath, "utf8"); // 读取组件源码
    assert.ok(modalSrc.includes("theme.colors."), `${path.basename(uiPath)} 必须使用 theme.colors.* 令牌`); // 主题令牌检查
    assert.ok(modalSrc.includes("accessibilityLabel"), `${path.basename(uiPath)} 必须包含 accessibilityLabel`); // 无障碍标签检查
    assert.equal(/#[0-9a-fA-F]{6}\b/.test(modalSrc), false, `${path.basename(uiPath)} 不得硬编码裸十六进制颜色`); // 零硬编码色值
  } // 结束组件合规检查

  // 5) 核验 tests/client-icons.test.ts 已同步收录全部 9 个 Phase 2 新增图标
  const iconsTestSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "tests/client-icons.test.ts"), "utf8"); // 读取图标测试白名单文件
  for (const iconName of PHASE2_NEW_ICONS) { // 逐一校验 9 个新增图标
    assert.ok(
      iconsTestSrc.includes(`"${iconName}"`),
      `tests/client-icons.test.ts 缺失 03 §5.4 要求的 Phase 2 图标 "${iconName}"`,
    ); // 断言已在白名单中
  } // 结束图标白名单检查
}); // 结束 TC-MRP2001-29 静态审计单测
