import type {
  BatchCommitRepoResult, // 引入跨仓批量提交单仓结果类型（CONTRACT-MRP2001-02）
  FileDiff, // 引入单文件 Diff 数据结构用于判断 Hunk 级写操作资格
  FileDiffScope, // 引入文件 Diff 作用域枚举区分工作区与历史提交
  GitActionErrorCode, // 引入受控业务错误码枚举精准分支处置
  GitActionOutput, // 引入单仓 Git 写操作结果类型（CONTRACT-MRP2001-01）
  RepoChangesItem, // 引入含 Phase 2 可选字段的单仓变更快照类型
  RepoSummary, // 引入子仓摘要类型读取 unpushedCount
} from "../../shared/schema"; // 依赖 shared 契约层，保持零 RN/DOM/Node 依赖便于单测
import { MULTI_REPO_WORKSPACES_QUERY_KEY } from "./diff-model"; // 复用工作区元数据共享查询键前缀

/** Phase 2 宽窄屏自适应断点（03 §5.3：宽屏 >=680px 双栏，窄屏 <680px 单栏）。 */
export const WIDE_LAYOUT_BREAKPOINT = 680; // 与 MultiRepoChangesPanel 统一复用 680px 断点

/** 窄屏主交互按钮最小触控热区（03 §5.3 / NFR-MRP2001-03：>= 44 CSS px）。 */
export const NARROW_TOUCH_TARGET_SIZE = 44; // 满足移动端与窄屏触控热区硬要求

/** Commit Message 最大字符上限（RULE-MRP2001-03 / shared CommitMessageSchema 对齐）。 */
export const MAX_COMMIT_MESSAGE_LENGTH = 16_384; // 防止超长提交说明触发后端校验拒绝

/** 单文件已阅状态枚举（03 §5.2 状态机：未阅 / 已阅 / 已变更待重审）。 */
export type FileReviewStatus = "unreviewed" | "reviewed" | "stale"; // 与 PRD 状态机三态严格一致

/** Hunk 级写操作资格评估结果（供 DiffViewer 精准显隐按钮与展示禁用原因）。 */
export interface HunkWriteEligibility { // 导出 Hunk 写操作资格结构体
  readonly allowed: boolean; // 是否允许执行任意 Hunk 级写操作
  readonly canStage: boolean; // 是否允许 Stage Hunk（仅 unstaged 有效）
  readonly canUnstage: boolean; // 是否允许 Unstage Hunk（仅 staged 有效）
  readonly canDiscard: boolean; // 是否允许 Discard Hunk（仅 unstaged 有效）
  readonly disabledReason: string | null; // 禁用时面向用户的明确中文原因
} // 结束 HunkWriteEligibility 接口

/** `watchSummary` 订阅中 `metaFingerprint` 变迁判定结果（03 §4.7 L715）。 */
export interface MetaFingerprintTransitionResult { // 导出元数据指纹迁移结果结构体
  readonly nextBaseline: string | undefined; // 更新后的 ref 基线值
  readonly shouldInvalidateWorkspacesMeta: boolean; // 是否必须立即失效 MULTI_REPO_WORKSPACES_QUERY_KEY
  readonly reason: "missing_incoming" | "cold_start_baseline" | "fingerprint_changed" | "unchanged"; // 迁移原因标签便于测试断言
} // 结束 MetaFingerprintTransitionResult 接口

/** 03 §4.7 写操作触发的缓存失效输入联合类型。 */
export type ChangesCacheInvalidationAction = // 精确覆盖 Phase 2 全部 4 个写 RPC 的缓存失效分支
  | { // 分支 1：单仓 Git 写操作（gitActionRpc）
      readonly type: "gitAction"; // 标识单仓写动作
      readonly action: GitActionOutput["action"]; // 8 类具体写动作名
      readonly repoId: string; // 目标子仓 ID（绝不波及兄弟仓）
      readonly commitSucceeded?: boolean; // Commit & Push 半成功时标示 Commit 已落盘
      readonly prunedReviewedCount?: number; // 服务端回收的已阅条目数
      readonly code?: GitActionErrorCode; // 错误码（如 HUNK_STALE 触发目标 Diff 自动刷新）
    } // 结束单仓写操作分支
  | { // 分支 2：跨仓批量提交（batchCommitRpc）
      readonly type: "batchCommit"; // 标识跨仓批量提交
      readonly succeededRepoIds: readonly string[]; // 本批实际提交成功的子仓 ID 列表
    } // 结束批量提交分支
  | { // 分支 3：切换子仓对比基准（setBaseBranchRpc）
      readonly type: "setBaseBranch"; // 标识切换 Base Branch
      readonly repoId: string; // 目标子仓 ID
    } // 结束切 Base 分支
  | { // 分支 4：切换文件已阅状态（setFileReviewedRpc）
      readonly type: "setFileReviewed"; // 标识切换已阅
      readonly repoId: string; // 目标子仓 ID
    }; // 结束切换已阅分支

/** 单仓安全提交能力快照（兼顾旧服务端缺省字段时的 fail-closed 降级）。 */
export interface SafeRepoCommitCapabilities { // 导出单仓提交区能力结构体
  readonly canAmend: boolean; // 是否允许勾选 Amend（缺失时保守 false）
  readonly amendDisabledReason: string; // 不可 Amend 时展示的中文原因
  readonly hasHead: boolean; // 当前子仓是否存在至少一个 HEAD 提交
  readonly detachedHead: boolean; // 当前子仓是否处于 Detached HEAD
  readonly lastCommitMessage: string; // 可 Amend 时用于预填的最近一次提交说明
  readonly unpushedCount: number; // 未推送提交计数
  readonly stagedCount: number; // 当前 Staged 文件数
  readonly worktreeHashes: Readonly<Record<string, string>>; // 变更文件组合指纹映射（缺失时降级为空对象）
} // 结束 SafeRepoCommitCapabilities 接口

/** 构造工作区摘要 Query Key（与 MultiRepoChangesPanel summaryQuery 严格一致）。 */
export function buildSummaryQueryKey(hostId: string, workspaceId: string): readonly string[] { // 构造 summary 缓存键
  return ["multiRepo", "summary", hostId, workspaceId] as const; // 返回四段式只读元组
} // 结束 buildSummaryQueryKey

/** 构造目标子仓变更 Query Key 前缀（按 repoId 精准失效，避免重抓兄弟仓）。 */
export function buildRepoChangesQueryKey( // 构造单仓 repoChanges 前缀键
  hostId: string, // 宿主 ID
  workspaceId: string, // 工作区 ID
  repoId: string, // 目标子仓 ID
): readonly string[] { // 返回前缀数组
  return ["multiRepo", "repoChanges", hostId, workspaceId, repoId] as const; // 精准匹配该仓全部 fingerprint 与 baseBranch 变体
} // 结束 buildRepoChangesQueryKey

/**
 * 按当前 `workspaceScopeKey`（`toHostScopedKey(host.id, workspaceId)`）与 `workspaceId` 双重作用域过滤 `liveSummary`，派生 `effectiveSummary` 与 `summaryReady`。
 * 原因：切换工作区或跨 Host 同裸 `workspaceId` 切换首帧 `useEffect` 清空旧 `liveSummary` 尚未执行时，防止旧摘要泄漏导致误用旧 fingerprint 或触发 `"initial"` 请求。
 */
export function resolveScopedWorkspaceSummary<T extends { readonly workspaceId: string }>(params: {
  readonly workspaceId: string;
  readonly workspaceScopeKey: string;
  readonly summaryData: T | null | undefined;
  readonly summaryIsSuccess: boolean;
  readonly liveSummary: T | null | undefined;
  readonly liveSummaryScopeKey: string | null | undefined;
}): {
  readonly scopedLiveSummary: T | null;
  readonly effectiveSummary: T | null;
  readonly summaryReady: boolean;
} {
  const scopedLiveSummary =
    params.liveSummary != null &&
    params.workspaceScopeKey.length > 0 &&
    params.liveSummaryScopeKey === params.workspaceScopeKey &&
    params.liveSummary.workspaceId === params.workspaceId
      ? params.liveSummary
      : null;
  const effectiveSummary = params.summaryData ?? scopedLiveSummary ?? null;
  const summaryReady = params.summaryIsSuccess || scopedLiveSummary !== null;
  return { scopedLiveSummary, effectiveSummary, summaryReady };
}

/**
 * 解析单仓 `get_repo_changes` 查询是否允许发起及对应的指纹缓存键。
 * 原因：区分 summary pending 与 summary ready（已成功或已收到 liveSummary）：
 * - pending 且无真实指纹时禁用查询，消除首屏 `"initial"` -> 真实指纹的双拉；
 * - summary ready 但缺少目标仓指纹（或 summary 失败）时允许发起一次 `"initial"` 查询，避免把 disabled query 的 fallback 当作真实空结果。
 */
export function resolveRepoChangesQueryState(params: {
  readonly summaryFingerprint: string | null | undefined;
  readonly summaryReady: boolean;
  readonly summaryFailed: boolean;
}): {
  readonly enabled: boolean;
  readonly repoFingerprint: string;
} {
  const trimmed = params.summaryFingerprint?.trim();
  if (trimmed) {
    return { enabled: true, repoFingerprint: trimmed };
  }
  if (params.summaryReady || params.summaryFailed) {
    return { enabled: true, repoFingerprint: "initial" };
  }
  return { enabled: false, repoFingerprint: "initial" };
}

/**
 * 构造单仓 `get_repo_changes` 精确缓存键（同时绑定 Git `repoFingerprint` 与权威 `baseBranch`）。
 * 原因：修复 QA-D01（切 Base 前发出的迟到明细响应覆写缓存致 UI 回跳）与 QA-D07（跨端切 Base 仅刷元数据但 Git 指纹不变致接收端明细停留在旧 Base）。
 * 业务背景：切换对比基准不修改工作树，Git fingerprint 不变，必须将权威 baseBranch 纳入明细查询键实现迟到隔离与跨端自动重拉。
 * 影响范围：MultiRepoChangesPanel 的 repoQueries 订阅与 TC-MRP2001-28/37/40。
 */
export function buildRepoChangesDetailQueryKey( // 改动原因：导出含 baseBranch 的单仓变更明细完整查询键；业务背景：修复 QA-D01 与 QA-D07；影响范围：MultiRepoChangesPanel 与单测
  hostId: string, // 宿主 ID
  workspaceId: string, // 工作区 ID
  repoId: string, // 目标子仓 ID
  repoFingerprint: string, // 当前子仓 Git 工作树指纹
  baseBranch: string, // 权威工作区元数据中的对比基准分支名
): readonly string[] { // 返回七段式只读元组（保持前五段与 buildRepoChangesQueryKey 前缀完全一致）
  return [ // 拼装完整明细查询键
    ...buildRepoChangesQueryKey(hostId, workspaceId, repoId), // 复用前五段前缀确保 invalidateQueries 精准命中
    repoFingerprint, // 绑定 Git 工作树指纹避免兄弟仓无谓重抓
    baseBranch, // 绑定权威基准分支隔离迟到旧响应并驱动跨端自动重拉 commits/unpushed/diff
  ] as const; // 返回不可变键数组
} // 结束 buildRepoChangesDetailQueryKey

/**
 * 解析子仓头部胶囊与弹窗默认展示的有效对比基准分支（权威工作区元数据优先）。
 * 原因：修复 QA-D01/QA-D07 中旧 `repoChanges.baseBranch` 缓存覆盖最新 `repoMeta.baseBranch` 导致胶囊回跳或跨端不同步的问题。
 * 业务背景：`meta.repos[].baseBranch` 由 `setBaseBranch` 回写与 `metaFingerprint` 广播权威同步，应作为展示主源。
 * 影响范围：RepoChangesSection 头部 Base 胶囊与 handleOpenBaseBranchPicker 初始选中值。
 */
export function resolveEffectiveBaseBranch( // 改动原因：收敛权威 baseBranch 优先级解析至纯函数便于单测锁定；业务背景：修复 QA-D01 与 QA-D07；影响范围：MultiRepoChangesPanel
  repoMetaBaseBranch: string | null | undefined, // 来自工作区权威元数据 meta.repos[].baseBranch 的基准分支
  repoChangesBaseBranch: string | null | undefined, // 来自 get_repo_changes 明细快照的回退基准分支
): string { // 返回最终展示用的非空基准分支名
  const authoritative = repoMetaBaseBranch?.trim(); // 优先读取权威工作区元数据中的基准分支并去首尾空白
  if (authoritative) return authoritative; // 权威元数据非空时严格采用，杜绝旧明细缓存回跳
  return repoChangesBaseBranch?.trim() ?? ""; // 仅在权威字段缺省时安全回退明细快照中的基准分支
} // 结束 resolveEffectiveBaseBranch

/** 构造目标子仓 Diff Query Key 前缀（按 repoId 精准失效，避免重抓兄弟仓 Diff）。 */
export function buildFileDiffQueryKey( // 构造单仓 fileDiff 前缀键
  hostId: string, // 宿主 ID
  workspaceId: string, // 工作区 ID
  repoId: string, // 目标子仓 ID
): readonly string[] { // 返回前缀数组
  return ["multiRepo", "fileDiff", hostId, workspaceId, repoId] as const; // 精准匹配该仓全部文件 Diff 变体
} // 结束 buildFileDiffQueryKey

/**
 * 按 03-tech-spec §4.7 缓存刷新矩阵精确计算待失效的 React Query Keys。
 * 原因：避免粗粒度全工作区重抓拖慢多仓性能，同时确保半成功提交、HUNK_STALE 与已阅回收零陈旧状态。
 * 业务背景：所有 Phase 2 写操作与错误恢复均调用本函数驱动 queryClient.invalidateQueries。
 * 影响范围：MultiRepoChangesPanel、BatchCommitModal 及 TC-MRP2001-28 单测。
 */
export function computeCacheInvalidationKeys( // 计算精准缓存失效键列表
  hostId: string, // 当前宿主 ID
  workspaceId: string, // 当前工作区 ID
  input: ChangesCacheInvalidationAction, // 触发失效的写动作描述
): readonly (readonly string[])[] { // 返回有序且去重的失效键列表
  const summaryKey = buildSummaryQueryKey(hostId, workspaceId); // 公共摘要查询键

  if (input.type === "setFileReviewed") { // 分支：文件已阅切换
    return [MULTI_REPO_WORKSPACES_QUERY_KEY]; // 仅失效工作区元数据查询键同步 reviewedHashes
  } // 结束 setFileReviewed 分支

  if (input.type === "setBaseBranch") { // 分支：切换对比基准分支
    return [ // 发起端立即失效元数据 + 摘要 + 目标仓变更（重算 <base>..HEAD）
      MULTI_REPO_WORKSPACES_QUERY_KEY, // 同步 meta.repos[].baseBranch
      summaryKey, // 刷新摘要中的 baseBranch 与 unpushedCount
      buildRepoChangesQueryKey(hostId, workspaceId, input.repoId), // 仅刷新目标仓 Commits 列表
    ]; // 结束键列表
  } // 结束 setBaseBranch 分支

  if (input.type === "batchCommit") { // 分支：跨仓批量提交
    const uniqueSucceeded = Array.from(new Set(input.succeededRepoIds.filter(Boolean))); // 去重且过滤空 ID
    if (uniqueSucceeded.length === 0) return []; // 无成功仓时不失效任何缓存，保留失败仓状态
    const keys: (readonly string[])[] = [summaryKey]; // 刷新工作区汇总摘要
    for (const repoId of uniqueSucceeded) { // 逐个成功仓追加精准缓存键（不波及失败仓与兄弟仓）
      keys.push(buildRepoChangesQueryKey(hostId, workspaceId, repoId)); // 失效该成功仓变更列表
      keys.push(buildFileDiffQueryKey(hostId, workspaceId, repoId)); // 失效该成功仓文件 Diff
    } // 结束成功仓遍历
    keys.push(MULTI_REPO_WORKSPACES_QUERY_KEY); // 同步批量提交后服务端回收的 reviewedHashes
    return keys; // 返回精确键列表
  } // 结束 batchCommit 分支

  // 分支：单仓 gitActionRpc 写操作
  const repoChangesKey = buildRepoChangesQueryKey(hostId, workspaceId, input.repoId); // 目标仓变更键
  const fileDiffKey = buildFileDiffQueryKey(hostId, workspaceId, input.repoId); // 目标仓 Diff 键

  if (input.code === "HUNK_STALE") { // HUNK_STALE 特殊恢复：自动刷新当前文件 Diff 与目标仓变更快照
    return [summaryKey, repoChangesKey, fileDiffKey]; // 不失效工作区元数据与兄弟仓
  } // 结束 HUNK_STALE 分支

  switch (input.action) { // 按 8 类动作严格对照 03 §4.7 表逐一分发
    case "stageFile": // 文件级 Stage
    case "unstageFile": // 文件级 Unstage
    case "stageHunk": // Hunk 级 Stage
    case "unstageHunk": // Hunk 级 Unstage
      return [summaryKey, repoChangesKey, fileDiffKey]; // 仅刷新目标仓，零重复 IO 兄弟仓
    case "discardFile": // 文件级 Discard（可能回收已阅记录）
    case "discardHunk": // Hunk 级 Discard（可能回收已阅记录）
    case "commit": // 单仓 Commit / Amend / Commit & Push（含 Commit 成功而 Push 失败半成功）
      return [summaryKey, repoChangesKey, fileDiffKey, MULTI_REPO_WORKSPACES_QUERY_KEY]; // 额外失效工作区元数据同步回收后的 reviewedHashes
    case "push": // 独立 Push
      return [summaryKey, repoChangesKey]; // 刷新 unpushedCount 与 canAmend（已推后立即禁 Amend）
  } // 结束动作分发
} // 结束 computeCacheInvalidationKeys

/**
 * 评估 `watchSummarySubscription` 回调中的 `metaFingerprint` 变迁（03 §4.7 L715）。
 * 原因：实现冷启动空 summary 缓存首次建立基线并同步可能过期的元数据，以及后续跨端变更即时失效。
 * 业务背景：setBaseBranch 与 setFileReviewed 不改 Git 工作树指纹，全靠 metaFingerprint 驱动远端客户端刷新。
 * 影响范围：MultiRepoChangesPanel 订阅回调与 TC-MRP2001-28 / TC-MRP2001-40。
 */
export function evaluateMetaFingerprintUpdate( // 评估订阅事件中的元数据指纹变化
  prevFingerprint: string | undefined, // 上次缓存的指纹基线（冷启动为空时为 undefined）
  incomingFingerprint: string | undefined, // 本次推送事件携带的指纹（旧服务端可能缺失）
): MetaFingerprintTransitionResult { // 返回下一次基线与是否需要失效元数据缓存
  if (incomingFingerprint === undefined) { // 旧服务端未下发 metaFingerprint 时保守跳过
    return { // 保持现状，不误触发失效
      nextBaseline: prevFingerprint, // 保留旧基线
      shouldInvalidateWorkspacesMeta: false, // 跳过失效
      reason: "missing_incoming", // 标记缺省兼容原因
    }; // 结束返回
  } // 结束缺省判定

  if (prevFingerprint === undefined) { // 冷启动空 summary 缓存首次收到有效指纹（03 §4.7 L715）
    return { // 建立指纹基线并主动失效一次以拉齐可能陈旧的元数据缓存
      nextBaseline: incomingFingerprint, // 锁定初始基线 F0
      shouldInvalidateWorkspacesMeta: true, // 立即失效 MULTI_REPO_WORKSPACES_QUERY_KEY
      reason: "cold_start_baseline", // 标记冷启动基线建立
    }; // 结束返回
  } // 结束冷启动判定

  if (prevFingerprint !== incomingFingerprint) { // 指纹发生变化（另一端修改已阅或切 Base）
    return { // 更新基线并立即触发元数据重读
      nextBaseline: incomingFingerprint, // 推进基线至最新指纹 F1
      shouldInvalidateWorkspacesMeta: true, // 立即失效 MULTI_REPO_WORKSPACES_QUERY_KEY
      reason: "fingerprint_changed", // 标记跨端元数据变更
    }; // 结束返回
  } // 结束变更判定

  return { // 指纹相同：幂等无操作，避免重复拉取元数据
    nextBaseline: prevFingerprint, // 维持原基线
    shouldInvalidateWorkspacesMeta: false, // 不重复失效
    reason: "unchanged", // 标记同值幂等
  }; // 结束返回
} // 结束 evaluateMetaFingerprintUpdate

/** 构造规范化文件已阅存储键（RULE-MRP2001-06：`${repoId}:${filePath}`）。 */
export function toReviewedFileKey(repoId: string, filePath: string): string { // 构造已阅映射键名
  return `${repoId}:${filePath}`; // 与服务端 setFileReviewedRpc 键格式严格一致
} // 结束 toReviewedFileKey

/** 判定当前 Diff 作用域是否允许标记已阅（仅工作区改动允许，历史 Commit 严禁写入）。 */
export function canToggleFileReview(scope: FileDiffScope): boolean { // 判定作用域已阅权限
  return scope !== "commit"; // 历史提交为只读快照，不写入 reviewedHashes
} // 结束 canToggleFileReview

/**
 * 根据持久化 `meta.reviewedHashes` 与服务端最新 `worktreeHashes` 计算单文件已阅状态（03 §4.7 / §5.2）。
 * 原因：将仅 Stage/Unstage 零误失效、内容变动自动变 Stale 的判定收口至单一纯函数。
 * 影响范围：ChangedFileRow、Diff 头部已阅按钮与子仓未阅计数。
 */
export function resolveFileReviewStatus(params: { // 计算单文件三态已阅状态
  readonly repoId: string; // 子仓 ID
  readonly filePath: string; // 仓库内相对路径
  readonly reviewedHashes?: Readonly<Record<string, string>>; // 持久化的已阅指纹映射
  readonly worktreeHashes?: Readonly<Record<string, string>>; // 服务端当前工作区组合指纹映射
}): FileReviewStatus { // 返回 unreviewed | reviewed | stale
  const recorded = params.reviewedHashes?.[toReviewedFileKey(params.repoId, params.filePath)]; // 读取已记录指纹
  if (!recorded) return "unreviewed"; // 无记录即为未审阅
  const current = params.worktreeHashes?.[params.filePath]; // 读取最新工作区组合指纹
  return current !== undefined && current === recorded ? "reviewed" : "stale"; // 相等保已阅，不等或缺失转已变更
} // 结束 resolveFileReviewStatus

/**
 * 统计单个子仓内去重工作区变更文件的已阅、已变更（Stale）与未阅数量。
 * 原因：同一文件可能同时出现在 staged 与 unstaged，需按路径去重保证计数准确。
 * 影响范围：RepoChangesSection 头部未阅/已变更进度指示。
 */
export function countRepoReviewStats( // 统计单仓审阅进度
  repo: Pick<RepoChangesItem, "repoId" | "staged" | "unstaged" | "worktreeHashes">, // 子仓变更快照
  reviewedHashes?: Readonly<Record<string, string>>, // 工作区持久化已阅映射
): { readonly total: number; readonly reviewed: number; readonly stale: number; readonly unreviewed: number } { // 返回四项统计
  const uniquePaths = new Set<string>(); // 按文件路径去重集合
  for (const item of repo.staged) uniquePaths.add(item.path); // 纳入暂存文件路径
  for (const item of repo.unstaged) uniquePaths.add(item.path); // 纳入未暂存与未跟踪路径

  let reviewed = 0; // 已阅文件计数
  let stale = 0; // 已变更待重审计数
  let unreviewed = 0; // 未审阅计数
  for (const filePath of uniquePaths) { // 遍历去重后的全部工作区变更文件
    const status = resolveFileReviewStatus({ // 计算单文件三态
      repoId: repo.repoId, // 当前子仓 ID
      filePath, // 当前文件路径
      reviewedHashes, // 工作区持久化映射
      worktreeHashes: repo.worktreeHashes, // 当前组合指纹映射
    }); // 结束状态计算
    if (status === "reviewed") reviewed++; // 累加已阅
    else if (status === "stale") stale++; // 累加已变更
    else unreviewed++; // 累加未阅
  } // 结束路径遍历

  return { total: uniquePaths.size, reviewed, stale, unreviewed }; // 返回汇总进度
} // 结束 countRepoReviewStats

/**
 * 评估当前 `FileDiff` 是否具备执行 Hunk 级写操作的资格（03 §4.3 step 3 & §5.3）。
 * 原因：在二进制、大文件截断、无 Hunk（纯 rename/纯 chmod/空文件）、Untracked 或历史 Commit 场景主动禁用并告知原因。
 * 影响范围：DiffViewer Hunk 头部操作按钮渲染与禁用提示横幅。
 */
export function evaluateHunkWriteEligibility(diff: FileDiff | null | undefined): HunkWriteEligibility { // 评估 Hunk 级写操作资格
  if (!diff) { // 未加载 Diff
    return { allowed: false, canStage: false, canUnstage: false, canDiscard: false, disabledReason: "未加载文件 Diff" }; // 禁用并说明
  } // 结束空 diff 判定
  if (diff.error) { // 读取 Diff 失败
    return { allowed: false, canStage: false, canUnstage: false, canDiscard: false, disabledReason: "Diff 读取失败，无法执行 Hunk 级操作" }; // 禁用并说明
  } // 结束错误态判定
  if (diff.scope === "commit") { // 历史提交只读 Diff
    return { allowed: false, canStage: false, canUnstage: false, canDiscard: false, disabledReason: "历史提交 Diff 仅支持预览，不可执行 Hunk 级修改" }; // 禁用并说明
  } // 结束 commit 判定
  if (diff.scope === "untracked") { // 未跟踪文件无补丁基准
    return { allowed: false, canStage: false, canUnstage: false, canDiscard: false, disabledReason: "未跟踪文件不支持 Hunk 级操作，请使用文件级 Stage 或 Discard" }; // 禁用并说明
  } // 结束 untracked 判定
  if (diff.isBinary) { // 二进制文件严禁补丁切分
    return { allowed: false, canStage: false, canUnstage: false, canDiscard: false, disabledReason: "二进制文件不支持 Hunk 级操作，请使用文件级操作" }; // 禁用并说明
  } // 结束二进制判定
  if (diff.truncated) { // 截断大文件禁止按索引盲写未见 Hunk
    return { allowed: false, canStage: false, canUnstage: false, canDiscard: false, disabledReason: "大文件 Diff 已截断，已禁用 Hunk 级操作以防误写（请加载完整 Diff 或使用文件级操作）" }; // 禁用并说明
  } // 结束截断判定
  if (diff.hunks.length === 0) { // 纯重命名、纯 chmod 或空文件无内容 Hunk
    return { allowed: false, canStage: false, canUnstage: false, canDiscard: false, disabledReason: "当前文件无内容 Hunk（可能为纯重命名、空文件或仅权限变更），不支持 Hunk 级操作" }; // 禁用并说明
  } // 结束无 hunk 判定
  if (diff.scope === "unstaged") { // 合法未暂存文本 Diff：可 Stage Hunk / Discard Hunk
    return { allowed: true, canStage: true, canUnstage: false, canDiscard: true, disabledReason: null }; // 放行未暂存 Hunk 写
  } // 结束 unstaged 判定
  return { allowed: true, canStage: false, canUnstage: true, canDiscard: false, disabledReason: null }; // 合法已暂存文本 Diff：可 Unstage Hunk
} // 结束 evaluateHunkWriteEligibility

/**
 * 安全解析单仓提交能力（03 §4.7 & §6 兼容矩阵：旧服务端缺省时 fail-closed 禁 Amend、worktreeHashes 降级为空对象）。
 */
export function resolveSafeRepoCommitCapabilities( // 安全解析单仓提交区能力
  repoChanges: RepoChangesItem, // 服务端返回的单仓变更快照
  repoSummary?: RepoSummary, // 可选的实时工作区摘要条目
): SafeRepoCommitCapabilities { // 返回零 undefined 的安全能力对象
  const canAmend = repoChanges.canAmend === true; // 仅显式 true 时允许 Amend，缺省保守 false
  const amendDisabledReason = // 解析禁用原因文案
    repoChanges.amendDisabledReason || // 优先使用服务端给出的精确原因
    (canAmend ? "" : "当前提交状态不允许 Amend（或服务端尚未提供 Amend 安全校验）"); // 缺省时兜底安全中文提示
  return { // 组装完整能力对象
    canAmend, // 是否允许 Amend
    amendDisabledReason, // 禁用原因
    hasHead: repoChanges.hasHead === true, // 缺省按无 HEAD 保守处理
    detachedHead: repoChanges.detachedHead === true, // 缺省按非 detached 处理
    lastCommitMessage: canAmend ? (repoChanges.lastCommitMessage ?? "") : "", // 仅允许 Amend 时透出上次提交说明
    unpushedCount: repoSummary?.unpushedCount ?? 0, // 读取未推提交计数
    stagedCount: repoChanges.staged.length, // 当前暂存文件数
    worktreeHashes: repoChanges.worktreeHashes ?? {}, // 缺省安全降级为空对象
  }; // 结束返回
} // 结束 resolveSafeRepoCommitCapabilities

/**
 * 切换 Amend 勾选框时计算提交说明文本：
 * 勾选 Amend 且当前输入框为空白时预填 `lastCommitMessage`（去尾部多余换行）；若用户已有手写内容则原样保留绝不覆盖。
 */
export function computeAmendToggleMessage(params: { // 计算 Amend 切换后的提交说明
  readonly nextAmend: boolean; // 目标 Amend 开关状态
  readonly currentMessage: string; // 用户当前输入框内容
  readonly lastCommitMessage?: string; // 服务端返回的最近一次提交说明
}): string { // 返回应写入输入框的文本
  if (params.nextAmend && params.currentMessage.trim().length === 0 && params.lastCommitMessage?.trim()) { // 仅勾选且输入框为空时预填
    return params.lastCommitMessage.replace(/\r?\n+$/, ""); // 去掉 git log %B 末尾多余换行保持输入框整洁
  } // 结束预填分支
  return params.currentMessage; // 取消勾选或用户已手写时严格保留原文
} // 结束 computeAmendToggleMessage

/**
 * 校验提交说明（RULE-MRP2001-03：去空白非空且长度 <= 16384 字符）。
 */
export function validateCommitMessage(message: string): { // 校验单仓与批量提交说明
  readonly valid: boolean; // 是否合法
  readonly error: string | null; // 失败提示
  readonly remaining: number; // 剩余可用字符数
} { // 返回校验结果
  const remaining = MAX_COMMIT_MESSAGE_LENGTH - message.length; // 计算字符余量
  if (message.trim().length === 0) { // 纯空白拒绝
    return { valid: false, error: "请输入提交说明", remaining }; // 返回空内容提示
  } // 结束空串检查
  if (message.length > MAX_COMMIT_MESSAGE_LENGTH) { // 超出 16384 字符上限
    return { valid: false, error: `提交说明超出 ${MAX_COMMIT_MESSAGE_LENGTH} 字符上限`, remaining }; // 返回超限提示
  } // 结束长度检查
  return { valid: true, error: null, remaining }; // 校验通过
} // 结束 validateCommitMessage

/** 判定单仓提交按钮是否可点击（非忙碌 + 提交说明合法 + 有 Staged 或合法 Amend）。 */
export function canSubmitSingleRepoCommit(params: { // 判定单仓 Commit / Commit & Push 可用性
  readonly message: string; // 当前输入提交说明
  readonly stagedCount: number; // 当前 Staged 文件数
  readonly amend: boolean; // 是否勾选 Amend
  readonly canAmend: boolean; // 服务端是否允许 Amend
  readonly busy: boolean; // 当前子仓是否有写操作执行中
}): boolean { // 返回按钮是否启用
  if (params.busy) return false; // 写操作执行期间禁用防连点
  if (!validateCommitMessage(params.message).valid) return false; // 提交说明不合法禁用
  if (params.amend) return params.canAmend; // 勾选 Amend 时仅需服务端允许 Amend（允许仅改上次说明）
  return params.stagedCount > 0; // 普通提交必须存在至少 1 个 Staged 文件
} // 结束 canSubmitSingleRepoCommit

/** 判定单仓提交区是否应默认展开（03 §5.3 L899：有 Staged、可 Amend 或有未推送提交时默认展开）。 */
export function shouldExpandCommitBoxByDefault(params: { // 判定提交区默认展开态
  readonly stagedCount: number; // Staged 文件数
  readonly canAmend: boolean; // 是否可 Amend
  readonly unpushedCount: number; // 未推提交数
}): boolean { // 返回是否默认展开
  return params.stagedCount > 0 || params.canAmend || params.unpushedCount > 0; // 无变动空仓默认折叠保持列表清爽
} // 结束 shouldExpandCommitBoxByDefault

/**
 * 客户端兜底错误脱敏：遮蔽 URL 内嵌凭据与 Authorization 头整值，避免异常文本意外回显凭据（03 §4.2）。
 */
export function sanitizeClientErrorText(raw: string): string { // 客户端二次脱敏防线
  return raw // 依次遮蔽常见凭据形态
    .replace(/(:\/\/)([^/\s:@]+):([^/\s@]+)@/g, "$1***@") // 遮蔽 user:pass@host URL 凭据
    .replace(/(:\/\/)([^/\s:@]{8,})@/g, "$1***@") // 遮蔽 token@host URL 凭据
    .replace(/Authorization\s*:\s*[^\r\n]+/gi, "Authorization: [REDACTED]"); // 遮蔽完整 Authorization 头值
} // 结束 sanitizeClientErrorText

/**
 * 格式化 Phase 2 RPC 捕获异常：识别旧服务端未注册新 RPC 的兼容错误并引导重载（03 §6 L933）。
 */
export function formatPhase2RpcError(err: unknown): { readonly message: string; readonly isRpcMissing: boolean } { // 格式化 RPC 异常
  const raw = err instanceof Error ? err.message : String(err ?? "未知错误"); // 提取原始错误消息
  const sanitized = sanitizeClientErrorText(raw).trim() || "操作执行失败"; // 执行客户端兜底脱敏
  const isRpcMissing = /rpc.*not\s+found|unknown\s+rpc|method.*not\s+found|not\s+registered/i.test(sanitized); // 识别旧服务端缺新 RPC 错误
  if (isRpcMissing) { // 命中新旧版本短暂不一致场景
    return { // 返回明确重载指引，确保 UI 零崩溃
      message: "当前插件服务端尚未加载最新 Phase 2 接口，请重启/重载插件服务端后重试。", // 面向用户的中文恢复指引
      isRpcMissing: true, // 标记为 RPC 缺失
    }; // 结束返回
  } // 结束缺失分支
  return { message: sanitized, isRpcMissing: false }; // 常规脱敏错误信息
} // 结束 formatPhase2RpcError

/** 筛选跨仓批量提交弹窗候选子仓（AC-MRP2001-06 + W3：仅列出包含 Staged 变更且非只读参考仓的子仓）。 */
export function getBatchCommitEligibleRepos(repos: readonly RepoChangesItem[]): RepoChangesItem[] { // 筛选可批量提交子仓
  return repos.filter((repo) => repo.staged.length > 0 && repo.role !== "reference"); // 仅保留存在暂存文件且非只读参考仓的子仓
} // 结束 getBatchCommitEligibleRepos

/** 从跨仓批量提交结果中提取失败子仓 ID 列表，供一键仅勾选失败仓重试（不重提交已成功仓或已安全跳过参考仓）。 */
export function computeFailedBatchRepoIds(results: readonly BatchCommitRepoResult[]): string[] { // 提取失败子仓 ID
  return results.filter((item) => !item.ok && !item.skipped).map((item) => item.repoId); // 仅保留 ok===false 且非 skipped 的子仓
} // 结束 computeFailedBatchRepoIds
