import { useSyncExternalStore } from "react";
import type { FileDiffScope } from "../../shared/schema"; // 改动原因：引入 FileDiffScope 联合类型；业务背景：CONTRACT-MRP2001-06 批注作用域强类型约束；影响范围：DiffReviewComment 与 sanitizeState
import { toHostScopedKey } from "../sidebar/sidebar-model";
import { readLocalJson, subscribeLocalStorage, writeLocalJson } from "../web";

export { toHostScopedKey };

export const UI_STORE_STORAGE_KEY = "paseo-multi-repo.ui-state.v1";

/** MRP2-001：单条行级 Review 批注正文最大字符上限（03 §4.8 / TC-MRP2001-21）。 */
export const MAX_REVIEW_COMMENT_LENGTH = 4000; // 前台新增/编辑 >4000 拒绝保存，历史脏快照重载截断至前 4000 字

/** MRP2-001：单个工作区允许保存的 Review 批注条数上限（03 §4.8 / TC-MRP2001-21）。 */
export const MAX_REVIEW_COMMENTS_PER_WORKSPACE = 200; // 199->200 接受，200->201 拒绝并提示先清理已发批注

/** MRP2-001：单条批注附带代码上下文行数上限（目标行及前后最多各 3 行，CONTRACT-MRP2001-06）。 */
export const MAX_REVIEW_CONTEXT_LINES = 7; // 防止持久化体积膨胀触发 localStorage 配额上限

/** MRP2-001：单行代码上下文截断字符上限（CONTRACT-MRP2001-06）。 */
export const MAX_REVIEW_CONTEXT_LINE_LENGTH = 300; // 单行压缩截断保护存储配额

export type DiffViewMode = "unified" | "split";

/** MRW-001：单仓工作区隔离模式枚举，持久化记住用户最近选择的单仓打开方式（DEC-MRW001-06）。 */
export type SingleRepoIsolationMode = "branch-off" | "local" | "checkout-branch"; // 支持新建 Worktree 分支、直开本地目录与检出已有分支三种模式

/** MRP2-001：行级 Review 批注锚点侧（旧行或新行，CONTRACT-MRP2001-06）。 */
export type DiffReviewCommentSide = "old" | "new"; // 对齐 Unified/Split 增删行及上下文行锚点

/** MRP2-001：行级 Review 批注生命周期状态（草稿或已派修，CONTRACT-MRP2001-06）。 */
export type DiffReviewCommentStatus = "draft" | "sent"; // 草稿参与 Fix comments，已发可重开或清空

/** MRP2-001：行级 Diff Review 批注持久化数据结构（CONTRACT-MRP2001-06）。 */
export interface DiffReviewComment { // 导出行级批注契约供 DiffViewer、FixCommentsModal 与 review-comments-model 复用
  readonly id: string; // 唯一批注 ID（格式 rc_<timestamp>_<rand>）
  readonly workspaceKey: string; // Host-qualified 工作区键（toHostScopedKey(hostId, workspaceId)）
  readonly repoId: string; // 所属子仓 ID
  readonly repoAlias: string; // 所属子仓展示别名
  readonly filePath: string; // 子仓内相对文件路径
  readonly scope: FileDiffScope; // 来源 Diff 作用域（staged | unstaged | untracked | commit）
  readonly commitSha?: string; // scope === "commit" 时记录来源提交 SHA
  readonly side: DiffReviewCommentSide; // 锚点侧（old | new）
  readonly lineNumber: number; // 1-based 正整数行号
  readonly contextLines: readonly string[]; // 目标行及前后最多各 3 行上下文（<=7 行、单行 <=300 字）
  readonly body: string; // 批注正文（trim 后 >=1 字符，上限 4000 字符）
  readonly status: DiffReviewCommentStatus; // 草稿/已发状态
  readonly sentToAgentId?: string; // 已投递的目标 Agent ID（新建会话回写 PaseoAgentHandle.id）
  readonly sentAt?: string; // 标记已发的 ISO-8601 时间戳
  readonly updatedAt: string; // 最近更新的 ISO-8601 时间戳
} // 结束 DiffReviewComment 接口

/** MRP2-001：新增行级批注入参结构。 */
export interface AddReviewCommentInput { // 导出新增批注参数类型
  readonly workspaceKey: string; // Host-qualified 工作区作用域键
  readonly repoId: string; // 子仓 ID
  readonly repoAlias: string; // 子仓别名
  readonly filePath: string; // 相对文件路径
  readonly scope: FileDiffScope; // Diff 作用域
  readonly commitSha?: string; // 可选来源提交 SHA
  readonly side: DiffReviewCommentSide; // 行锚点侧
  readonly lineNumber: number; // 1-based 行号
  readonly contextLines: readonly string[]; // 目标行上下文摘录
  readonly body: string; // 用户输入的批注正文
} // 结束 AddReviewCommentInput 接口

/** MRP2-001：批注增改动作受控错误码枚举。 */
export type ReviewCommentMutationErrorCode = // 区分前端可恢复校验失败类型
  | "INVALID_INPUT" // 锚点或基础元数据缺失/非法
  | "EMPTY_BODY" // 纯空白批注正文
  | "BODY_TOO_LONG" // 超出 4000 字符上限
  | "WORKSPACE_LIMIT_EXCEEDED" // 超出单工作区 200 条上限
  | "NOT_FOUND"; // 目标批注不存在

/** MRP2-001：批注新增/编辑统一返回结构（不抛未捕获异常，保留调用方编辑框原文）。 */
export interface ReviewCommentMutationResult { // 导出结构化写入结果
  readonly ok: boolean; // 是否写入内存态成功
  readonly comment?: DiffReviewComment; // 成功时返回最新批注快照
  readonly code?: ReviewCommentMutationErrorCode; // 失败时的受控错误码
  readonly error?: string; // 面向用户的中文失败提示
  readonly persisted: boolean; // 本次是否已真实落盘 localStorage
  readonly storageDegraded: boolean; // 当前 store 是否处于存储降级态
} // 结束 ReviewCommentMutationResult 接口

export interface UiStoreState {
  /** 折叠的项目分组 key 集合（已按 Host 作用域隔离）。 */
  readonly collapsedProjects: Readonly<Record<string, true>>;
  /** 统一列表按项目分组（git:<commonDir> / project:<projectId>）的折叠状态集合（默认 {} 全展开）。 */
  readonly collapsedProjectGroups: Readonly<Record<string, boolean>>;
  /** 折叠子仓列表的多仓工作区 Host-qualified key 集合。 */
  readonly collapsedMultiWorkspaces: Readonly<Record<string, true>>;
  /** MSG-001：折叠子会话列表的多仓子仓 key 集合（格式 `${workspaceKey}:${repo.id}`，默认 {} 全展开，CONTRACT-MSG001-04）。 */
  readonly collapsedMultiRepos: Readonly<Record<string, true>>; // 黑名单式存储：未登记即默认展开，兼容旧版 v1 快照
  /**
   * 显式展开子会话列表的父 Agent Host-qualified key 集合。
   * 默认为空对象 `{}`，保证所有父会话的子会话在初始加载时全部折叠。
   */
  readonly expandedParentAgents: Readonly<Record<string, true>>;
  /** 各多仓工作区（Host-qualified key）当前聚焦的子仓 ID，供侧边栏与 Diff 面板联动。 */
  readonly focusedRepoByWorkspace: Readonly<Record<string, string>>;
  /** Diff 视图模式偏好（Unified / Split）。 */
  readonly diffViewMode: DiffViewMode;
  /** Diff 代码行是否自动折行（false 时启用横向滚动）。 */
  readonly diffWrapLines: boolean;
  /** 顶部工具栏与搜索区是否折叠（持久化保存，折叠后为会话列表腾出更多纵向空间）。 */
  readonly toolbarCollapsed: boolean;
  readonly hostHeaderNavCollapsed: boolean; // 独立保存宿主顶部导航折叠偏好。
  /** MRW-001：新建工作区向导中单仓模式的默认隔离策略，默认 `"branch-off"`（DEC-MRW001-06）。 */
  readonly singleRepoIsolationMode: SingleRepoIsolationMode; // 持久化设备级单仓隔离模式偏好，避免污染 host 级 pluginSettings
  /** MRP2-001：按 Host-qualified workspaceKey 严格隔离的行级 Review 批注集合（默认 {}，兼容旧 v1 快照）。 */
  readonly reviewCommentsByWorkspace: Readonly<Record<string, readonly DiffReviewComment[]>>; // 改动原因：持久化行级 Review 批注；业务背景：CONTRACT-MRP2001-06；影响范围：ui-store 与 Changes 面板
  /** MRP2-001：纯内存态存储降级标志（不落盘）；当 writeLocalJson 返回 false 时置 true，下次成功落盘自动清零。 */
  readonly storageDegraded: boolean; // 改动原因：透出 Web localStorage 配额溢出/隐私模式降级态；业务背景：TC-MRP2001-22；影响范围：MultiRepoChangesPanel 降级横幅
  // 决策 C：移除多余的 showEmptyWorkspaces 开关字段，空工作区规则由侧边栏模型固定收敛
}

function createEmptyState(): UiStoreState {
  return {
    collapsedProjects: {},
    collapsedProjectGroups: {}, // 统一列表项目分组默认全部展开
    collapsedMultiWorkspaces: {},
    collapsedMultiRepos: {}, // MSG-001：多仓各子仓默认全部展开（未记录即展开）
    expandedParentAgents: {},
    focusedRepoByWorkspace: {},
    diffViewMode: "unified",
    diffWrapLines: true,
    // 顶部工具栏默认展开，供用户按需收起（决策 C 已移除 showEmptyWorkspaces 开关）
    toolbarCollapsed: false,
    hostHeaderNavCollapsed: false, // 首次使用仍显示宿主顶部导航。
    singleRepoIsolationMode: "branch-off", // 默认新建 Worktree 分支模式，与既有单仓行为保持安全一致
    reviewCommentsByWorkspace: {}, // 改动原因：默认空对象兼容旧 v1 快照；业务背景：TC-MRP2001-20；影响范围：初始状态
    storageDegraded: false, // 改动原因：纯内存降级标志默认 false；业务背景：TC-MRP2001-22；影响范围：初始状态
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeBooleanFlags(raw: unknown): Record<string, true> {
  if (!isPlainRecord(raw)) return {};
  const result: Record<string, true> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k && v === true) {
      result[k] = true;
    }
  }
  return result;
}

function sanitizeStringMap(raw: unknown): Record<string, string> {
  if (!isPlainRecord(raw)) return {};
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k && typeof v === "string" && v.length > 0) {
      result[k] = v;
    }
  }
  return result;
}

function sanitizeSingleRepoIsolationMode(raw: unknown): SingleRepoIsolationMode { // 校验并清洗单仓隔离模式持久化值，兼容旧快照与非法枚举
  if (raw === "branch-off" || raw === "local" || raw === "checkout-branch") { // 仅放行受支持的三种合法隔离枚举
    return raw; // 返回有效持久化值
  } // 结束合法枚举判定
  return "branch-off"; // 旧版 v1 快照缺失或包含非法值时安全回退默认 "branch-off"
} // 结束单仓模式清洗辅助

function isValidDiffScope(raw: unknown): raw is FileDiffScope { // 校验 Diff 作用域合法枚举（CONTRACT-MRP2001-06）
  return raw === "staged" || raw === "unstaged" || raw === "untracked" || raw === "commit"; // 仅放行四类已冻结作用域
} // 结束作用域枚举校验

function isValidCommentSide(raw: unknown): raw is DiffReviewCommentSide { // 校验行锚点侧枚举
  return raw === "old" || raw === "new"; // 仅放行 old / new
} // 结束锚点侧校验

function isValidCommentStatus(raw: unknown): raw is DiffReviewCommentStatus { // 校验批注状态枚举
  return raw === "draft" || raw === "sent"; // 仅放行 draft / sent
} // 结束状态枚举校验

function sanitizeContextLines(raw: unknown): string[] { // 清洗上下文代码行数组（<=7 行、单行 <=300 字）
  if (!Array.isArray(raw)) return []; // 非数组回退空上下文
  const lines: string[] = []; // 收集清洗后的有效代码行
  for (const entry of raw) { // 遍历原始行条目
    if (lines.length >= MAX_REVIEW_CONTEXT_LINES) break; // 截断至最多 7 行（目标行 + 前后各 3 行）
    if (typeof entry === "string") { // 仅保留字符串元素
      lines.push(entry.slice(0, MAX_REVIEW_CONTEXT_LINE_LENGTH)); // 单行截断至 300 字符以内
    } // 结束类型判断
  } // 结束遍历
  return lines; // 返回有界上下文数组
} // 结束上下文清洗函数

function sanitizeReviewComment(wsKey: string, raw: unknown): DiffReviewComment | null { // 清洗单条历史批注记录（TC-MRP2001-20/21）
  if (!isPlainRecord(raw)) return null; // 非对象直接剔除
  const id = typeof raw.id === "string" && raw.id.length > 0 ? raw.id : null; // 必须具非空 ID
  const recordWsKey =
    typeof raw.workspaceKey === "string" && raw.workspaceKey.length > 0 ? raw.workspaceKey : null; // 必须具非空工作区键
  const repoId = typeof raw.repoId === "string" && raw.repoId.length > 0 ? raw.repoId : null; // 必须具非空子仓 ID
  const repoAlias =
    typeof raw.repoAlias === "string" && raw.repoAlias.length > 0 ? raw.repoAlias : null; // 必须具非空子仓别名
  const filePath =
    typeof raw.filePath === "string" && raw.filePath.length > 0 ? raw.filePath : null; // 必须具非空相对路径
  const updatedAt =
    typeof raw.updatedAt === "string" && raw.updatedAt.length > 0 ? raw.updatedAt : null; // 必须具非空更新时间
  if (
    !id ||
    !recordWsKey ||
    recordWsKey !== wsKey || // 严格防跨工作区串台污染
    !repoId ||
    !repoAlias ||
    !filePath ||
    !updatedAt ||
    !isValidDiffScope(raw.scope) ||
    !isValidCommentSide(raw.side) ||
    !isValidCommentStatus(raw.status) ||
    typeof raw.lineNumber !== "number" ||
    !Number.isInteger(raw.lineNumber) ||
    raw.lineNumber < 1 ||
    typeof raw.body !== "string"
  ) {
    return null; // 缺必要字段或非法枚举静默剔除
  } // 结束必填字段校验
  if (raw.contextLines !== undefined && !Array.isArray(raw.contextLines)) { // 非法非数组上下文记录剔除
    return null; // 防止脏字段污染
  } // 结束上下文形态校验
  // QA-05 / TC-MRP2001-21：历史脏快照中 >4000 字符正文确定性截断取前 4000 字符，不静默丢弃整条批注
  const normalizedBody =
    raw.body.length > MAX_REVIEW_COMMENT_LENGTH
      ? raw.body.slice(0, MAX_REVIEW_COMMENT_LENGTH) // 确定性保留前 4000 字符
      : raw.body; // 未超限原样保留
  if (normalizedBody.trim().length === 0) { // trim 后纯空白静默剔除
    return null; // 拒绝空正文记录
  } // 结束空白校验
  const commitSha =
    typeof raw.commitSha === "string" && raw.commitSha.length > 0 ? raw.commitSha : undefined; // 可选来源提交 SHA
  const sentToAgentId =
    raw.status === "sent" && typeof raw.sentToAgentId === "string" && raw.sentToAgentId.length > 0
      ? raw.sentToAgentId // 仅已发态保留目标 Agent ID
      : undefined; // 草稿态清空残留目标 ID
  const sentAt =
    raw.status === "sent" && typeof raw.sentAt === "string" && raw.sentAt.length > 0
      ? raw.sentAt // 仅已发态保留发送时间戳
      : undefined; // 草稿态不保留发送时间
  return { // 返回完整合规批注对象
    id, // 保留原 ID
    workspaceKey: wsKey, // 绑定当前工作区键
    repoId, // 保留子仓 ID
    repoAlias, // 保留子仓别名
    filePath, // 保留文件路径
    scope: raw.scope, // 保留作用域
    ...(commitSha ? { commitSha } : {}), // 条件写入 commitSha
    side: raw.side, // 保留行锚点侧
    lineNumber: raw.lineNumber, // 保留 1-based 行号
    contextLines: sanitizeContextLines(raw.contextLines), // 清洗有界上下文行
    body: normalizedBody, // 写入清洗后正文
    status: raw.status, // 保留状态
    ...(sentToAgentId ? { sentToAgentId } : {}), // 条件写入 sentToAgentId
    ...(sentAt ? { sentAt } : {}), // 条件写入 sentAt
    updatedAt, // 保留更新时间
  }; // 结束对象组装
} // 结束 sanitizeReviewComment

function sanitizeReviewCommentsByWorkspace(
  raw: unknown,
): Record<string, readonly DiffReviewComment[]> { // 清洗工作区维度的批注映射，兼容旧 v1 快照与损坏字段
  if (!isPlainRecord(raw)) return {}; // 缺失或非对象安全回退 {}
  const result: Record<string, readonly DiffReviewComment[]> = {}; // 存放合法工作区批注列表
  for (const [wsKey, rawList] of Object.entries(raw)) { // 逐工作区清洗
    if (!wsKey || !Array.isArray(rawList)) continue; // 忽略空键或非数组条目
    const seenIds = new Set<string>(); // 防止单工作区内重复 ID
    const cleaned: DiffReviewComment[] = []; // 当前工作区合法批注列表
    for (const item of rawList) { // 遍历历史批注条目
      if (cleaned.length >= MAX_REVIEW_COMMENTS_PER_WORKSPACE) break; // 单工作区硬上限 200 条保护
      const sanitized = sanitizeReviewComment(wsKey, item); // 清洗单条记录
      if (!sanitized || seenIds.has(sanitized.id)) continue; // 剔除非法或重复 ID 记录
      seenIds.add(sanitized.id); // 登记已收录 ID
      cleaned.push(sanitized); // 保留合法记录
    } // 结束条目循环
    if (cleaned.length > 0) { // 仅收录存在合法批注的工作区键
      result[wsKey] = cleaned; // 写入清洗结果
    } // 结束非空判断
  } // 结束工作区循环
  return result; // 返回清洗后的批注字典
} // 结束 sanitizeReviewCommentsByWorkspace

function sanitizeState(raw: unknown): UiStoreState {
  if (!isPlainRecord(raw)) {
    return createEmptyState();
  }
  return {
    collapsedProjects: sanitizeBooleanFlags(raw.collapsedProjects),
    collapsedProjectGroups: sanitizeBooleanFlags(raw.collapsedProjectGroups), // 兼容旧版 v1 快照：缺失时回退空对象全展开
    collapsedMultiWorkspaces: sanitizeBooleanFlags(raw.collapsedMultiWorkspaces),
    collapsedMultiRepos: sanitizeBooleanFlags(raw.collapsedMultiRepos), // MSG-001：清洗子仓折叠标记，兼容旧 v1 快照并剔除非 true 坏值
    expandedParentAgents: sanitizeBooleanFlags(raw.expandedParentAgents),
    focusedRepoByWorkspace: sanitizeStringMap(raw.focusedRepoByWorkspace),
    diffViewMode: raw.diffViewMode === "split" ? "split" : "unified",
    diffWrapLines: typeof raw.diffWrapLines === "boolean" ? raw.diffWrapLines : true,
    // 兼容旧版 localStorage 快照：缺省字段安全回退默认值，旧快照若含冗余字段则自动忽略（决策 D）
    toolbarCollapsed: typeof raw.toolbarCollapsed === "boolean" ? raw.toolbarCollapsed : false,
    hostHeaderNavCollapsed: raw.hostHeaderNavCollapsed === true, // 旧 v1 快照缺少该字段时保持展开。
    singleRepoIsolationMode: sanitizeSingleRepoIsolationMode(raw.singleRepoIsolationMode), // 兼容旧 v1 快照与非法枚举值，保留其余全部有效偏好
    reviewCommentsByWorkspace: sanitizeReviewCommentsByWorkspace(raw.reviewCommentsByWorkspace), // 改动原因：清洗并兼容旧 v1 快照缺失或非法批注字段；业务背景：TC-MRP2001-20/21；影响范围：反序列化恢复
    storageDegraded: false, // 改动原因：storageDegraded 仅维护在内存态，从存储加载初始化为 false；业务背景：TC-MRP2001-22；影响范围：重载状态
  };
}

/** 剥离纯内存字段（storageDegraded），确保 localStorage 仅保存可持久化快照。 */
function toPersistedState(state: UiStoreState): Omit<UiStoreState, "storageDegraded"> { // 改动原因：防止纯内存态降级标志落盘污染 v1 快照；业务背景：TC-MRP2001-22；影响范围：updateState 与 resetUiStoreForTest
  const { storageDegraded: _ignored, ...persisted } = state; // 解构剔除 storageDegraded
  return persisted; // 返回纯持久化载荷
} // 结束 toPersistedState

function loadStateFromStorage(): UiStoreState {
  const raw = readLocalJson(UI_STORE_STORAGE_KEY, null as unknown);
  return sanitizeState(raw);
}

let currentState: UiStoreState = loadStateFromStorage();
const listeners = new Set<() => void>();
let unsubscribeStorage: (() => void) | null = null;
// 改动原因：维护降级期间尚未落盘的批注变更集合（P1-04）；业务背景：跨标签页 storage 事件触发时不能覆盖当前页内存中的新增/编辑/删除草稿，且需保持 storageDegraded=true 直至含本地改动的写入成功；影响范围：ui-store.ts
const pendingCommentUpserts = new Map<string, Map<string, DiffReviewComment>>(); // workspaceKey -> (commentId -> 最新未落盘批注)
const pendingCommentDeletes = new Map<string, Set<string>>(); // workspaceKey -> 未落盘删除的批注 ID 集合

function hasPendingCommentChanges(): boolean { // 判断当前是否存在尚未成功落盘的本地批注变更
  for (const map of pendingCommentUpserts.values()) { // 检查待写新增/更新映射
    if (map.size > 0) return true; // 存在未落盘新增或编辑
  } // 结束新增/更新检查
  for (const set of pendingCommentDeletes.values()) { // 检查待写删除集合
    if (set.size > 0) return true; // 存在未落盘删除
  } // 结束删除检查
  return false; // 无待写批注变更
} // 结束 hasPendingCommentChanges

function clearPendingCommentChanges(): void { // 成功落盘后清空全部未落盘批注台账
  pendingCommentUpserts.clear(); // 清空新增/更新台账
  pendingCommentDeletes.clear(); // 清空删除台账
} // 结束 clearPendingCommentChanges

/**
 * 改动原因：新增批注容量超限冲突检测函数（P1-04）。
 * 业务背景：同工作区并发达到 200 条上限时，跨标签页合并后的内存列表可能达到 201+ 条；
 * 由于冷启动重载 `sanitizeReviewCommentsByWorkspace` 会按 200 条上限截断末尾条目，
 * 严禁将超过 200 条的状态视为可无损落盘或清空待写台账与 `storageDegraded`。
 * 影响范围：updateState / ensureStorageSubscription。
 */
function hasOverflowedCommentWorkspace( // 检查是否存在超过单工作区 200 条重载上限的工作区
  commentsByWs: Readonly<Record<string, readonly DiffReviewComment[]>>, // 待校验工作区批注映射
): boolean { // 任一工作区超过 200 条返回 true
  for (const list of Object.values(commentsByWs)) { // 逐工作区检查批注总数
    if (list.length > MAX_REVIEW_COMMENTS_PER_WORKSPACE) { // 超过 200 条则在重载时必然触发截断丢稿
      return true; // 命中超限冲突
    } // 结束上限比对
  } // 结束遍历
  return false; // 全部工作区均可在 200 条上限内完整无损重载
} // 结束 hasOverflowedCommentWorkspace

function recordPendingCommentDiff( // 在落盘失败时提取并累积本次批注差集（支持多次连续降级变更）
  prevByWs: Readonly<Record<string, readonly DiffReviewComment[]>>, // 写入前的批注快照
  nextByWs: Readonly<Record<string, readonly DiffReviewComment[]>>, // 写入后的批注快照
): void { // 增量写入 pendingCommentUpserts 与 pendingCommentDeletes
  if (prevByWs === nextByWs) return; // 批注对象引用未变时直接短路
  const workspaceKeys = new Set<string>([...Object.keys(prevByWs), ...Object.keys(nextByWs)]); // 汇总涉及的全部工作区键
  for (const wsKey of workspaceKeys) { // 逐工作区计算条目级差集
    const prevList = prevByWs[wsKey] ?? []; // 前态批注数组
    const nextList = nextByWs[wsKey] ?? []; // 后态批注数组
    if (prevList === nextList) continue; // 单工作区引用未变跳过
    const prevMap = new Map<string, DiffReviewComment>(prevList.map((item) => [item.id, item])); // 构建前态 ID 索引
    const nextMap = new Map<string, DiffReviewComment>(nextList.map((item) => [item.id, item])); // 构建后态 ID 索引

    for (const [id, nextItem] of nextMap.entries()) { // 记录新增或内容/状态发生变更的条目
      const prevItem = prevMap.get(id); // 查找前态同 ID 条目
      if (!prevItem || prevItem !== nextItem) { // 新增或对象变更均登记为待落盘 upsert
        let upsertBucket = pendingCommentUpserts.get(wsKey); // 获取该工作区待写桶
        if (!upsertBucket) { // 懒初始化工作区桶
          upsertBucket = new Map<string, DiffReviewComment>(); // 创建新桶
          pendingCommentUpserts.set(wsKey, upsertBucket); // 登记映射
        } // 结束懒初始化
        upsertBucket.set(id, nextItem); // 覆盖为最新未落盘批注版本
        pendingCommentDeletes.get(wsKey)?.delete(id); // 若此前曾删除同 ID 则撤回删除标记
      } // 结束变更判定
    } // 结束 upsert 扫描

    for (const id of prevMap.keys()) { // 记录被移除的条目
      if (!nextMap.has(id)) { // 前态存在而后态移除
        let deleteBucket = pendingCommentDeletes.get(wsKey); // 获取该工作区删除桶
        if (!deleteBucket) { // 懒初始化删除桶
          deleteBucket = new Set<string>(); // 创建集合
          pendingCommentDeletes.set(wsKey, deleteBucket); // 登记映射
        } // 结束懒初始化
        deleteBucket.add(id); // 登记未落盘删除 ID
        pendingCommentUpserts.get(wsKey)?.delete(id); // 移除该 ID 的未落盘新增/编辑记录
      } // 结束移除判定
    } // 结束删除扫描
  } // 结束工作区遍历
} // 结束 recordPendingCommentDiff

function mergeExternalStateWithPendingComments(external: UiStoreState): UiStoreState { // 将外部 storage 快照与本页未落盘批注合并，同时保留跨标签页改动与本地草稿
  const affectedKeys = new Set<string>([ // 收集所有含未落盘批注变更的工作区键
    ...pendingCommentUpserts.keys(), // 含待写新增/更新的工作区
    ...pendingCommentDeletes.keys(), // 含待写删除的工作区
  ]); // 结束工作区集合构建
  const mergedCommentsByWorkspace: Record<string, readonly DiffReviewComment[]> = { // 以最新外部快照为基底保留其他标签页改动
    ...external.reviewCommentsByWorkspace, // 浅拷贝外部批注映射
  }; // 结束基底拷贝

  for (const wsKey of affectedKeys) { // 逐工作区叠加本页未落盘批注变更
    const baseList = mergedCommentsByWorkspace[wsKey] ?? []; // 外部快照中该工作区的批注列表
    const deleteSet = pendingCommentDeletes.get(wsKey); // 本页未落盘删除集合
    const upsertMap = pendingCommentUpserts.get(wsKey); // 本页未落盘新增/更新映射
    const appliedUpsertIds = new Set<string>(); // 记录已原地覆盖的 ID 避免重复追加
    const mergedList: DiffReviewComment[] = []; // 组装合并后的列表

    for (const item of baseList) { // 先保留外部非删除项，并用本地更新原地替换同 ID 条目
      if (deleteSet?.has(item.id)) continue; // 遵守本页未落盘删除
      const localUpdated = upsertMap?.get(item.id); // 检查本页是否有未落盘更新
      if (localUpdated) { // 本地版本优先保留
        mergedList.push(localUpdated); // 写入本地未落盘版本
        appliedUpsertIds.add(item.id); // 标记已合并
      } else { // 保留外部其他标签页条目
        mergedList.push(item); // 保留外部条目
      } // 结束单条合并
    } // 结束外部列表遍历

    if (upsertMap) { // 追加本页降级期间新增且外部尚不存在的批注草稿
      for (const [id, localItem] of upsertMap.entries()) { // 遍历待写新增项
        if (!appliedUpsertIds.has(id)) { // 尚未合并的新增条目追加到末尾
          mergedList.push(localItem); // 保留本地新增草稿
        } // 结束去重追加
      } // 结束新增遍历
    } // 结束 upsert 叠加

    if (mergedList.length === 0) { // 合并后为空则清理空键
      delete mergedCommentsByWorkspace[wsKey]; // 删除空键
    } else { // 写回合并结果
      mergedCommentsByWorkspace[wsKey] = mergedList; // 保存合并后的批注数组
    } // 结束写回
  } // 结束受影响工作区合并

  return { // 返回融合外部变更与本地待写批注的新状态，并强制维持 storageDegraded=true 直至真正落盘成功
    ...external, // 保留其他标签页的侧栏/折叠/其他工作区等最新改动
    reviewCommentsByWorkspace: mergedCommentsByWorkspace, // 合并后的批注映射
    storageDegraded: true, // 未落盘变更尚未成功写入前严禁提前清除降级态
  }; // 结束合并状态返回
} // 结束 mergeExternalStateWithPendingComments

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

function ensureStorageSubscription(): void {
  if (unsubscribeStorage || listeners.size === 0) return;
  unsubscribeStorage = subscribeLocalStorage(UI_STORE_STORAGE_KEY, () => {
    const external = loadStateFromStorage(); // 读取其他标签页落盘的最新外部快照
    // 改动原因：降级期间收到跨标签页 storage 事件时合并保留本地待写批注，且无待写批注的降级态也不得提前清零 storageDegraded（P1-04）；业务背景：必须严格遵守仅本页成功无损写入返回 true 才清零 storageDegraded 的约定；影响范围：ensureStorageSubscription
    if (currentState.storageDegraded) { // 当前处于降级态时绝不因外部 storage 事件提前清零降级标记
      currentState = hasPendingCommentChanges()
        ? mergeExternalStateWithPendingComments(external) // 有待写批注时合并保留本地草稿（含超限 201+ 条内存保留）并维持 storageDegraded=true
        : { ...external, storageDegraded: true }; // 无待写批注的降级态同步外部变更，但保持 storageDegraded=true 直至本页成功写入
    } else { // 正常非降级态直接采用最新外部快照
      currentState = external; // 同步跨标签页快照
    } // 结束降级态分流
    emitChange();
  });
}

function teardownStorageSubscriptionIfIdle(): void {
  if (listeners.size === 0 && unsubscribeStorage) {
    unsubscribeStorage();
    unsubscribeStorage = null;
  }
}

function updateState(updater: (prev: UiStoreState) => UiStoreState): boolean { // 改动原因：增加单工作区 200 条可无损重载校验，杜绝超限截断态误判落盘成功并丢失本地草稿（P1-04）；业务背景：03 §4.8 / TC-MRP2001-22 / R2 P1-04；影响范围：全部 UI 状态写动作
  const prev = currentState; // 记录更新前状态供未落盘时提取批注差集
  const next = updater(prev); // 计算下一状态快照
  if (next === prev) return !prev.storageDegraded; // 未变更时短路返回当前持久化健康态
  // 改动原因：若合并后任一工作区批注总数超过 200 条硬上限，直接写入会导致冷启动重载截断末尾本地草稿（P1-04）；业务背景：保持内存完整可见、维持待写台账与 storageDegraded=true，直至用户清理空间到 <=200 条后才真正落盘并清零降级态；影响范围：updateState
  const overflowed = hasOverflowedCommentWorkspace(next.reviewCommentsByWorkspace); // 检测是否存在超过 200 条无法无损重载的工作区
  const persisted = overflowed
    ? false // 超限冲突期间严禁把会被截断的状态视作成功持久化
    : writeLocalJson(UI_STORE_STORAGE_KEY, toPersistedState(next)); // 仅在全部工作区 <=200 条可完整无损重载时执行落盘
  if (persisted) { // 仅当包含全部本地未落盘改动的完整可无损重载快照真正写入成功时，才清空待写台账并清零 storageDegraded
    clearPendingCommentChanges(); // 清空降级待写批注集合
  } else { // 写入失败或处于超限冲突：增量记录本次批注差集，保留本地草稿与删除意图以抵御后续跨标签页 storage 事件
    recordPendingCommentDiff(prev.reviewCommentsByWorkspace, next.reviewCommentsByWorkspace); // 累积未落盘批注变更
  } // 结束台账维护
  const nextDegraded = !persisted; // 失败或超限维持 true（保内存草稿），仅完整无损落盘成功后清零 false
  currentState =
    next.storageDegraded === nextDegraded
      ? next // 降级态无变化复用对象
      : { ...next, storageDegraded: nextDegraded }; // 同步刷新内存态 storageDegraded 驱动面板横幅显隐
  emitChange(); // 通知全部订阅组件刷新
  return persisted; // 返回本次是否真实完整无损落盘
} // 结束 updateState

function toggleFlagRecord(
  record: Readonly<Record<string, boolean>>,
  key: string,
): Record<string, true> {
  if (!key) {
    const copy: Record<string, true> = {};
    for (const [k, v] of Object.entries(record)) {
      if (v) copy[k] = true;
    }
    return copy;
  }
  const next: Record<string, true> = {};
  for (const [k, v] of Object.entries(record)) {
    if (v) next[k] = true;
  }
  if (next[key]) {
    delete next[key];
  } else {
    next[key] = true;
  }
  return next;
}

export function getUiStoreSnapshot(): UiStoreState {
  return currentState;
}

export function subscribeUiStore(listener: () => void): () => void {
  listeners.add(listener);
  ensureStorageSubscription();
  return () => {
    listeners.delete(listener);
    teardownStorageSubscriptionIfIdle();
  };
}

/**
 * 订阅设备级 UI Store（`useSyncExternalStore` 保证并发渲染一致性）。
 */
export function useUiStore(): UiStoreState {
  return useSyncExternalStore(subscribeUiStore, getUiStoreSnapshot, getUiStoreSnapshot);
}

export function toggleProject(projectKey: string): void {
  if (!projectKey) return;
  updateState((prev) => ({
    ...prev,
    collapsedProjects: toggleFlagRecord(prev.collapsedProjects, projectKey),
  }));
}

/** 切换并持久化统一侧边栏单仓项目分组的折叠状态。 */
export function toggleProjectGroupCollapsed(groupKey: string): void {
  if (!groupKey) return; // 空分组键忽略，避免污染持久化键空间
  updateState((prev) => ({
    ...prev,
    collapsedProjectGroups: toggleFlagRecord(prev.collapsedProjectGroups, groupKey), // 复用布尔开关记录工具并同步写回 localStorage
  }));
}

export function toggleMultiWorkspace(workspaceId: string): void {
  if (!workspaceId) return;
  updateState((prev) => ({
    ...prev,
    collapsedMultiWorkspaces: toggleFlagRecord(prev.collapsedMultiWorkspaces, workspaceId),
  }));
}

/**
 * MSG-001：切换并持久化单个多仓子仓的会话列表折叠状态（CONTRACT-MSG001-04）。
 * 原因：点击子仓行左侧折叠箭头时需独立折叠/展开该子仓下的归位会话，而不干扰其他子仓与 Diff 聚焦态。
 * 业务背景：`repoKey` 统一格式 `${workspaceKey}:${repo.id}`，按 Host/工作区/子仓三级隔离。
 * 影响范围：`MultiRepoSidebar.tsx` 子仓行折叠箭头与 `ui-store.test.ts`。
 */
export function toggleMultiRepo(repoKey: string): void { // 切换单个子仓折叠态
  if (!repoKey) return; // 空键安全忽略，防止污染持久化存储
  updateState((prev) => ({ // 复用统一更新与 localStorage 同步入口
    ...prev, // 保留其余所有 UI 偏好字段
    collapsedMultiRepos: toggleFlagRecord(prev.collapsedMultiRepos, repoKey), // 存在则删（展开），不存在则设 true（折叠）
  })); // 完成状态提交
} // 结束 toggleMultiRepo

/**
 * MSG-001：显式展开单个多仓子仓会话列表（若当前本就展开则 no-op 不触发存储写入与订阅通知，CONTRACT-MSG001-04）。
 * 原因：用户在已折叠的子仓上点击 `+` 新建会话成功后，须立刻展开该子仓让新建会话立即可见。
 * 业务背景：保持幂等性避免无意义的 localStorage 写入与组件重渲染。
 * 影响范围：`MultiRepoSidebar.tsx` 的 `handleCreateRepoSession` 与 `ui-store.test.ts`。
 */
export function expandMultiRepo(repoKey: string): void { // 显式展开指定子仓
  if (!repoKey) return; // 空键直接忽略
  updateState((prev) => { // 复用统一状态更新通道
    if (!Object.prototype.hasOwnProperty.call(prev.collapsedMultiRepos, repoKey)) { // 目标子仓本就未折叠（含防原型键误判）
      return prev; // 返回原引用使 updateState 直接短路，不写存储不通知 listener
    } // 结束幂等短路判定
    const next: Record<string, true> = { ...prev.collapsedMultiRepos }; // 浅拷贝剩余折叠记录
    delete next[repoKey]; // 移除目标子仓折叠键使其恢复展开
    return { // 返回新状态快照
      ...prev, // 保留其他全部 UI 状态
      collapsedMultiRepos: next, // 更新后的子仓折叠表
    };
  }); // 完成状态更新
} // 结束 expandMultiRepo

/**
 * MSG-001：一键展开所有已折叠的多仓子仓（若已为空则 no-op 不触发多余通知，CONTRACT-MSG001-04）。
 * 原因：工具栏「展开子会话」需同步恢复被折叠的子仓行，且当仅存在折叠子仓时也允许一键恢复全展开。
 * 业务背景：与 `expandAllSubAgents` 协同，不改变「折叠子会话」仅收起父子会话树的语义。
 * 影响范围：`MultiRepoSidebar.tsx` 顶部工具栏按钮与 `ui-store.test.ts`。
 */
export function expandAllMultiRepos(): void { // 一键展开所有多仓子仓
  updateState((prev) => { // 复用统一状态更新通道
    if (Object.keys(prev.collapsedMultiRepos).length === 0) { // 已为空表时直接短路
      return prev; // 返回原引用避免多余写入与订阅通知
    } // 结束空表短路判定
    return { // 返回清空折叠表后的新状态
      ...prev, // 保留其余所有 UI 状态
      collapsedMultiRepos: {}, // 清空全部子仓折叠记录恢复全展开
    };
  }); // 完成状态提交
} // 结束 expandAllMultiRepos

export function toggleParentAgent(parentAgentId: string): void {
  if (!parentAgentId) return;
  updateState((prev) => ({
    ...prev,
    expandedParentAgents: toggleFlagRecord(prev.expandedParentAgents, parentAgentId),
  }));
}

/**
 * 一键全部折叠所有父会话的子会话。
 */
export function collapseAllSubAgents(): void {
  updateState((prev) => {
    if (Object.keys(prev.expandedParentAgents).length === 0) {
      return prev;
    }
    return {
      ...prev,
      expandedParentAgents: {},
    };
  });
}

/**
 * 一键展开指定的全部父会话子会话。
 */
export function expandAllSubAgents(parentAgentIds: readonly string[]): void {
  const nextExpanded: Record<string, true> = {};
  for (const id of parentAgentIds) {
    if (id) {
      nextExpanded[id] = true;
    }
  }
  updateState((prev) => ({
    ...prev,
    expandedParentAgents: nextExpanded,
  }));
}

/**
 * 记录某个工作区当前聚焦的子仓 ID；传 null 或空串可清除聚焦状态。
 */
export function setFocusedRepo(workspaceId: string, repoId: string | null): void {
  if (!workspaceId) return;
  updateState((prev) => {
    const nextFocused: Record<string, string> = { ...prev.focusedRepoByWorkspace };
    if (!repoId) {
      if (!(workspaceId in nextFocused)) return prev;
      delete nextFocused[workspaceId];
    } else {
      if (nextFocused[workspaceId] === repoId) return prev;
      nextFocused[workspaceId] = repoId;
    }
    return {
      ...prev,
      focusedRepoByWorkspace: nextFocused,
    };
  });
}

/**
 * 切换并持久化 Diff 视图模式（Unified / Split）。
 */
export function setDiffViewMode(mode: DiffViewMode): void {
  updateState((prev) => {
    if (prev.diffViewMode === mode) return prev;
    return {
      ...prev,
      diffViewMode: mode,
    };
  });
}

/**
 * 切换并持久化 Diff 自动折行 / 横向滚动偏好。
 */
export function setDiffWrapLines(wrap: boolean): void {
  updateState((prev) => {
    if (prev.diffWrapLines === wrap) return prev;
    return {
      ...prev,
      diffWrapLines: wrap,
    };
  });
}

/**
 * 切换顶部工具栏收起/展开状态并持久化（满足需求 1 节省侧边栏纵向空间）。
 */
export function toggleToolbarCollapsed(): void {
  updateState((prev) => ({
    ...prev,
    toolbarCollapsed: !prev.toolbarCollapsed,
  }));
}

/**
 * 显式设置顶部工具栏收起/展开状态并持久化。
 */
export function setToolbarCollapsed(collapsed: boolean): void {
  updateState((prev) => {
    if (prev.toolbarCollapsed === collapsed) return prev;
    return {
      ...prev,
      toolbarCollapsed: collapsed,
    };
  });
}

export function toggleHostHeaderNavCollapsed(): void { // 响应插件工具栏的一键收起或展开。
  setHostHeaderNavCollapsed(!currentState.hostHeaderNavCollapsed); // 反转最新偏好并复用统一写入入口。
} // 结束宿主导航状态切换。

export function setHostHeaderNavCollapsed(collapsed: boolean): void { // 显式设置宿主导航偏好。
  updateState((prev) => { // 沿用 v1 快照持久化和状态订阅。
    if (prev.hostHeaderNavCollapsed === collapsed) return prev; // 相同值无需再次写入或通知。
    return { ...prev, hostHeaderNavCollapsed: collapsed }; // 保留其余插件偏好。
  }); // 完成状态提交。
} // 结束宿主导航状态设置。

/**
 * MRW-001：显式切换并持久化单仓工作区隔离模式（DEC-MRW001-06），影响新建工作区向导单仓默认选项。
 */
export function setSingleRepoIsolationMode(mode: SingleRepoIsolationMode): void { // 导出单仓隔离模式写入入口
  const safeMode = sanitizeSingleRepoIsolationMode(mode); // 运行时兜底清洗，防止非法字符串写入存储
  updateState((prev) => { // 复用统一状态更新与 localStorage 同步通道
    if (prev.singleRepoIsolationMode === safeMode) return prev; // 值未变化时跳过写入与订阅通知
    return { ...prev, singleRepoIsolationMode: safeMode }; // 保留其余全部 UI 状态字段
  }); // 结束状态更新
} // 结束单仓模式持久化函数

// 决策 C：已移除 toggleShowEmptyWorkspaces / setShowEmptyWorkspaces，保持 UI Store 最小够用

let reviewCommentSeq = 0; // 递增序号避免同一毫秒批量创建批注产生 ID 碰撞

/** 生成唯一批注 ID（格式 `rc_<timestamp>_<seq>_<rand4>`）。 */
function generateReviewCommentId(): string { // 改动原因：保证单毫秒连续新增 200 条批注零 ID 冲突；业务背景：TC-MRP2001-21；影响范围：addReviewComment
  reviewCommentSeq += 1; // 递增单调序号
  const rand4 = Math.random().toString(36).slice(2, 6).padEnd(4, "0"); // 4 位随机后缀
  return `rc_${Date.now()}_${reviewCommentSeq}_${rand4}`; // 返回全局唯一 ID
} // 结束 generateReviewCommentId

/** 查询指定工作区全部行级 Review 批注（严格按 workspaceKey 隔离）。 */
export function getWorkspaceReviewComments( // 改动原因：提供只读工作区批注选择器；业务背景：CONTRACT-MRP2001-06；影响范围：面板、弹窗与单测
  state: UiStoreState, // 当前 UI Store 快照
  workspaceKey: string, // Host-qualified 工作区键
): readonly DiffReviewComment[] { // 返回不可变数组（无记录返回空数组）
  if (!workspaceKey) return []; // 空键返回空列表
  return state.reviewCommentsByWorkspace[workspaceKey] ?? []; // 仅返回目标工作区批注
} // 结束 getWorkspaceReviewComments

/** 统计指定工作区待发（`status === "draft"`）批注条数，供顶栏徽标与 Fix comments 按钮使用。 */
export function countDraftReviewComments(state: UiStoreState, workspaceKey: string): number { // 改动原因：统一待发草稿计数口径；业务背景：TC-MRP2001-20；影响范围：顶栏与 Diff 头部徽标
  const list = getWorkspaceReviewComments(state, workspaceKey); // 读取当前工作区批注
  let count = 0; // 累计草稿条数
  for (const item of list) { // 遍历批注
    if (item.status === "draft") count += 1; // 仅计入 draft 状态
  } // 结束遍历
  return count; // 返回待发总数
} // 结束 countDraftReviewComments

/** 筛选当前打开 Diff 文件（按 repoId + filePath + scope + commitSha）的全部行级批注。 */
export function getFileReviewComments( // 改动原因：供 DiffViewer 精确挂载到对应文件与作用域行；业务背景：Diff 行内批注展示；影响范围：MultiRepoChangesPanel 与 DiffViewer
  state: UiStoreState, // 当前 Store 快照
  workspaceKey: string, // Host-qualified 工作区键
  repoId: string, // 目标子仓 ID
  filePath: string, // 目标文件相对路径
  scope: FileDiffScope, // 当前 Diff 作用域
  commitSha?: string | null, // 历史提交 Diff 时的 commitSha
): readonly DiffReviewComment[] { // 返回匹配的批注列表
  const list = getWorkspaceReviewComments(state, workspaceKey); // 获取工作区批注
  return list.filter( // 精确匹配文件与作用域
    (item) =>
      item.repoId === repoId && // 同子仓
      item.filePath === filePath && // 同路径
      item.scope === scope && // 同作用域
      (scope !== "commit" || (item.commitSha ?? null) === (commitSha ?? null)), // commit 作用域额外匹配 commitSha
  ); // 结束过滤
} // 结束 getFileReviewComments

/**
 * MRP2-001：新增行级 Review 批注草稿（CONTRACT-MRP2001-06 / TC-MRP2001-21）。
 * - 拒绝纯空白正文与 >4000 字符正文（保留调用方编辑器原文）；
 * - 单工作区硬上限 200 条（超限拒绝并引导清理已发，不影响其他工作区）；
 * - 若底层 localStorage 配额溢出，保留内存草稿并置 `storageDegraded = true`。
 */
export function addReviewComment(input: AddReviewCommentInput): ReviewCommentMutationResult { // 导出新增批注写动作
  if ( // 基础锚点字段合法性校验
    !input.workspaceKey ||
    !input.repoId ||
    !input.repoAlias ||
    !input.filePath ||
    !isValidDiffScope(input.scope) ||
    !isValidCommentSide(input.side) ||
    !Number.isInteger(input.lineNumber) ||
    input.lineNumber < 1
  ) {
    return { // 返回锚点非法错误
      ok: false, // 未保存
      code: "INVALID_INPUT", // 非法参数码
      error: "批注行锚点参数无效，无法保存", // 中文提示
      persisted: false, // 未写入存储
      storageDegraded: currentState.storageDegraded, // 透传当前降级态
    }; // 结束错误返回
  } // 结束基础校验

  if (typeof input.body !== "string" || input.body.trim().length === 0) { // 纯空白拒绝
    return { // 返回空白拒绝结果
      ok: false, // 未保存
      code: "EMPTY_BODY", // 空白错误码
      error: "批注内容不能为空", // 中文提示
      persisted: false, // 未写存储
      storageDegraded: currentState.storageDegraded, // 透传当前降级态
    }; // 结束返回
  } // 结束空白检查

  if (input.body.length > MAX_REVIEW_COMMENT_LENGTH) { // 前台超 4000 字符明确拒绝保存，保留调用方编辑器原文
    return { // 返回超限拒绝结果
      ok: false, // 未保存
      code: "BODY_TOO_LONG", // 超限错误码
      error: `批注内容超出 ${MAX_REVIEW_COMMENT_LENGTH} 字符上限（当前 ${input.body.length} 字符），请精简后再保存`, // 明确提示上限与当前字数
      persisted: false, // 未写存储
      storageDegraded: currentState.storageDegraded, // 透传当前降级态
    }; // 结束返回
  } // 结束超限检查

  const existing = currentState.reviewCommentsByWorkspace[input.workspaceKey] ?? []; // 读取目标工作区现有批注列表
  if (existing.length >= MAX_REVIEW_COMMENTS_PER_WORKSPACE) { // 单工作区 200 条上限拦截
    return { // 返回上限拒绝结果并提示清理已发
      ok: false, // 未保存
      code: "WORKSPACE_LIMIT_EXCEEDED", // 上限错误码
      error: `当前工作区批注已达 ${MAX_REVIEW_COMMENTS_PER_WORKSPACE} 条上限，请先清理已发批注后再新增`, // 引导清理已发
      persisted: false, // 未写存储
      storageDegraded: currentState.storageDegraded, // 透传当前降级态
    }; // 结束返回
  } // 结束上限检查

  const now = new Date().toISOString(); // 记录当前 ISO-8601 时间戳
  const comment: DiffReviewComment = { // 构造新草稿记录
    id: generateReviewCommentId(), // 生成唯一 ID
    workspaceKey: input.workspaceKey, // 绑定工作区键
    repoId: input.repoId, // 绑定子仓 ID
    repoAlias: input.repoAlias, // 绑定子仓别名
    filePath: input.filePath, // 绑定文件路径
    scope: input.scope, // 绑定作用域
    ...(input.commitSha ? { commitSha: input.commitSha } : {}), // 可选写入 commitSha
    side: input.side, // 绑定行锚点侧
    lineNumber: input.lineNumber, // 绑定 1-based 行号
    contextLines: sanitizeContextLines(input.contextLines), // 清洗并截断上下文行
    body: input.body, // 原样保存已校验 <=4000 字正文
    status: "draft", // 新增默认为待发草稿态
    updatedAt: now, // 更新时间
  }; // 结束记录构造

  const persisted = updateState((prev) => { // 写入内存态并尝试持久化
    const prevList = prev.reviewCommentsByWorkspace[input.workspaceKey] ?? []; // 读取最新前态列表
    return { // 返回包含新批注的状态快照
      ...prev, // 保留其余全部偏好与工作区
      reviewCommentsByWorkspace: { // 更新目标工作区批注数组
        ...prev.reviewCommentsByWorkspace, // 保留其他工作区隔离数据
        [input.workspaceKey]: [...prevList, comment], // 追加新批注
      }, // 结束映射更新
    }; // 结束新快照
  }); // 结束状态更新

  return { // 返回成功写入结果及真实落盘标志
    ok: true, // 内存写入成功
    comment, // 返回新建批注
    persisted, // 真实 writeLocalJson 落盘结果
    storageDegraded: currentState.storageDegraded, // 同步返回当前降级标志
  }; // 结束返回
} // 结束 addReviewComment

/**
 * MRP2-001：编辑已有行级 Review 批注正文（TC-MRP2001-20/21：空白或 >4000 字符拒绝保存并保留原持久稿）。
 */
export function updateReviewComment( // 导出编辑批注写动作
  workspaceKey: string, // Host-qualified 工作区键
  id: string, // 目标批注 ID
  body: string, // 拟保存的新正文
): ReviewCommentMutationResult { // 返回结构化结果
  if (!workspaceKey || !id) { // 缺少键或 ID 拒绝
    return { // 返回非法入参结果
      ok: false, // 未更新
      code: "INVALID_INPUT", // 非法参数码
      error: "批注标识无效", // 中文提示
      persisted: false, // 未写存储
      storageDegraded: currentState.storageDegraded, // 透传降级态
    }; // 结束返回
  } // 结束基础校验

  if (typeof body !== "string" || body.trim().length === 0) { // 纯空白拒绝
    return { // 保留原持久稿
      ok: false, // 未更新
      code: "EMPTY_BODY", // 空白错误码
      error: "批注内容不能为空", // 中文提示
      persisted: false, // 未写存储
      storageDegraded: currentState.storageDegraded, // 透传降级态
    }; // 结束返回
  } // 结束空白检查

  if (body.length > MAX_REVIEW_COMMENT_LENGTH) { // 超 4000 字符拒绝并保留原持久稿
    return { // 返回超限拒绝
      ok: false, // 未更新
      code: "BODY_TOO_LONG", // 超限错误码
      error: `批注内容超出 ${MAX_REVIEW_COMMENT_LENGTH} 字符上限（当前 ${body.length} 字符），请精简后再保存`, // 明确超限提示
      persisted: false, // 未写存储
      storageDegraded: currentState.storageDegraded, // 透传降级态
    }; // 结束返回
  } // 结束长度检查

  const list = currentState.reviewCommentsByWorkspace[workspaceKey] ?? []; // 读取目标工作区批注
  const idx = list.findIndex((item) => item.id === id); // 查找目标条目下标
  if (idx < 0) { // 未找到目标批注
    return { // 返回不存在错误
      ok: false, // 未更新
      code: "NOT_FOUND", // 不存在错误码
      error: "未找到待编辑的批注", // 中文提示
      persisted: false, // 未写存储
      storageDegraded: currentState.storageDegraded, // 透传降级态
    }; // 结束返回
  } // 结束查找判断

  const updated: DiffReviewComment = { // 构造更新后批注对象
    ...list[idx]!, // 保留原锚点、状态与上下文
    body, // 写入新正文
    updatedAt: new Date().toISOString(), // 刷新更新时间
  }; // 结束构造

  const persisted = updateState((prev) => { // 提交更新并尝试持久化
    const prevList = prev.reviewCommentsByWorkspace[workspaceKey] ?? []; // 读取最新前态列表
    const targetIdx = prevList.findIndex((item) => item.id === id); // 再次确认索引
    if (targetIdx < 0) return prev; // 若已删除则 no-op
    const nextList = [...prevList]; // 浅拷贝数组
    nextList[targetIdx] = updated; // 原地替换目标批注
    return { // 返回更新后的完整状态
      ...prev, // 保留其余所有偏好
      reviewCommentsByWorkspace: { // 更新目标工作区批注列表
        ...prev.reviewCommentsByWorkspace, // 保留其他工作区
        [workspaceKey]: nextList, // 写入更新列表
      }, // 结束映射更新
    }; // 结束新快照
  }); // 结束状态更新

  return { // 返回更新结果
    ok: true, // 内存更新成功
    comment: updated, // 返回更新后批注
    persisted, // 真实落盘结果
    storageDegraded: currentState.storageDegraded, // 当前降级状态
  }; // 结束返回
} // 结束 updateReviewComment

/** MRP2-001：删除指定工作区内的单条批注（仅影响目标项，返回是否实际删除）。 */
export function deleteReviewComment(workspaceKey: string, id: string): boolean { // 导出删除批注动作
  if (!workspaceKey || !id) return false; // 空键安全忽略
  let deleted = false; // 标记是否命中删除
  updateState((prev) => { // 更新状态并尝试持久化
    const prevList = prev.reviewCommentsByWorkspace[workspaceKey]; // 读取目标工作区批注
    if (!prevList || prevList.length === 0) return prev; // 无数据直接短路
    const nextList = prevList.filter((item) => item.id !== id); // 过滤移除目标 ID
    if (nextList.length === prevList.length) return prev; // 未命中直接短路
    deleted = true; // 标记命中删除
    const nextMap = { ...prev.reviewCommentsByWorkspace }; // 浅拷贝工作区映射
    if (nextList.length === 0) { // 若该工作区已无剩余批注则清理空键
      delete nextMap[workspaceKey]; // 移除空键保持存储精简
    } else { // 仍有剩余批注
      nextMap[workspaceKey] = nextList; // 写回过滤后列表
    } // 结束空列表判断
    return { ...prev, reviewCommentsByWorkspace: nextMap }; // 提交新快照
  }); // 结束更新
  return deleted; // 返回删除结果
} // 结束 deleteReviewComment

/** MRP2-001：将指定工作区的一批批注标为已发（记录 `status="sent"`、`sentToAgentId` 与 `sentAt`）。 */
export function markReviewCommentsSent( // 导出批量标记已发动作（仅由成功投递的仓库调用）
  workspaceKey: string, // Host-qualified 工作区键
  ids: readonly string[], // 待标为已发的批注 ID 列表
  agentId: string, // 实际投递或新建返回的 Agent ID（handle.id）
  sentAt?: string, // 可选显式发送时间戳（默认当前 ISO-8601）
): number { // 返回实际更新条数
  if (!workspaceKey || !agentId || ids.length === 0) return 0; // 无效入参安全忽略
  const idSet = new Set(ids.filter(Boolean)); // 构建快速查找集合
  if (idSet.size === 0) return 0; // 空集合直接返回
  const timestamp = sentAt ?? new Date().toISOString(); // 统一本次已发时间戳
  let updatedCount = 0; // 统计受影响条目数
  updateState((prev) => { // 更新目标工作区批注状态
    const prevList = prev.reviewCommentsByWorkspace[workspaceKey]; // 读取前态列表
    if (!prevList || prevList.length === 0) return prev; // 无记录短路
    let changed = false; // 记录是否有实际状态变化
    const nextList = prevList.map((item) => { // 遍历工作区批注
      if (!idSet.has(item.id)) return item; // 非目标条目原样保留
      changed = true; // 标记已发生变更
      updatedCount += 1; // 递增已更新计数
      return { // 迁移至 sent 状态并记录目标会话与时间
        ...item, // 保留锚点与正文
        status: "sent" as const, // 转为已发状态
        sentToAgentId: agentId, // 记录真实目标 Agent ID
        sentAt: timestamp, // 记录发送时间
        updatedAt: timestamp, // 同步更新时间
      }; // 结束单条迁移
    }); // 结束遍历
    if (!changed) return prev; // 未命中任何目标则短路
    return { // 提交新状态快照
      ...prev, // 保留其余字段
      reviewCommentsByWorkspace: { // 更新目标工作区列表
        ...prev.reviewCommentsByWorkspace, // 保留其他工作区
        [workspaceKey]: nextList, // 写入新列表
      }, // 结束映射更新
    }; // 结束返回
  }); // 结束状态更新
  return updatedCount; // 返回实际标记条数
} // 结束 markReviewCommentsSent

/** MRP2-001：将单条已发批注重新打开为草稿（`sent -> draft`，清除历史 `sentToAgentId`/`sentAt`）。 */
export function reopenReviewComment(workspaceKey: string, id: string): DiffReviewComment | null { // 导出重开批注动作
  if (!workspaceKey || !id) return null; // 空键安全返回
  let result: DiffReviewComment | null = null; // 承接更新后的批注快照
  updateState((prev) => { // 更新目标条目
    const prevList = prev.reviewCommentsByWorkspace[workspaceKey]; // 读取前态列表
    if (!prevList || prevList.length === 0) return prev; // 无记录短路
    const idx = prevList.findIndex((item) => item.id === id); // 查找目标条目
    if (idx < 0) return prev; // 未找到短路
    const target = prevList[idx]!; // 读取目标条目
    if (target.status === "draft") { // 本就为草稿态直接返回原对象不重复写存储
      result = target; // 回传当前草稿对象
      return prev; // 短路避免多余持久化
    } // 结束幂等短路
    const { sentToAgentId: _oldAgent, sentAt: _oldSentAt, ...rest } = target; // 清除历史投递字段
    const reopened: DiffReviewComment = { // 构造重开后的草稿条目
      ...rest, // 保留原锚点、正文与上下文
      status: "draft", // 恢复待发草稿态
      updatedAt: new Date().toISOString(), // 刷新更新时间
    }; // 结束构造
    result = reopened; // 记录返回值
    const nextList = [...prevList]; // 浅拷贝列表
    nextList[idx] = reopened; // 替换目标条目
    return { // 提交新快照
      ...prev, // 保留其他状态
      reviewCommentsByWorkspace: { // 写入目标工作区
        ...prev.reviewCommentsByWorkspace, // 保留其他工作区
        [workspaceKey]: nextList, // 更新后的数组
      }, // 结束映射
    }; // 结束返回
  }); // 结束更新
  return result; // 返回重开后批注或 null
} // 结束 reopenReviewComment

/** MRP2-001：清空指定工作区内全部已发（`status === "sent"`）批注，保留全部草稿与其他工作区。 */
export function clearSentReviewComments(workspaceKey: string): number { // 导出清空已发批注动作
  if (!workspaceKey) return 0; // 空键安全忽略
  let removedCount = 0; // 统计被清理条数
  updateState((prev) => { // 更新状态
    const prevList = prev.reviewCommentsByWorkspace[workspaceKey]; // 读取目标工作区批注
    if (!prevList || prevList.length === 0) return prev; // 无记录短路
    const remaining = prevList.filter((item) => item.status !== "sent"); // 仅保留非 sent 草稿
    removedCount = prevList.length - remaining.length; // 计算实际移除条数
    if (removedCount === 0) return prev; // 无已发条目时短路不写存储
    const nextMap = { ...prev.reviewCommentsByWorkspace }; // 浅拷贝映射
    if (remaining.length === 0) { // 清空后无剩余时移除空键
      delete nextMap[workspaceKey]; // 删除空键
    } else { // 仍有剩余草稿
      nextMap[workspaceKey] = remaining; // 写回剩余草稿
    } // 结束空判断
    return { ...prev, reviewCommentsByWorkspace: nextMap }; // 提交更新
  }); // 结束更新
  return removedCount; // 返回清理条数
} // 结束 clearSentReviewComments

/** 导出纯快照清洗函数（无副作用，供独立校验 localStorage 持久化快照与兼容性单测使用）。 */
export function sanitizeUiStoreState(raw: unknown): UiStoreState { // 改动原因：暴露无副作用快照清洗函数；业务背景：TC-MRP2001-22 需在不污染内存 store 单例的前提下独立验证 localStorage 持久层内容；影响范围：ui-store.ts 与 ui-store.test.ts
  return sanitizeState(raw); // 复用同一清洗逻辑确保与冷启动加载行为 100% 一致
} // 结束 sanitizeUiStoreState

/** 从底层存储立即重新加载并清洗 UI Store（供恢复同步与单测校验历史快照清洗使用）。 */
export function reloadUiStoreFromStorage(): UiStoreState { // 改动原因：提供显式重载入口用于清洗历史脏快照与跨端同步；业务背景：TC-MRP2001-21；影响范围：ui-store 与单测
  clearPendingCommentChanges(); // 显式全量重载时清空残留待写批注台账，避免旧测试/状态泄漏
  currentState = loadStateFromStorage(); // 重新读取并清洗持久化快照（storageDegraded 归零）
  emitChange(); // 通知订阅方同步最新快照
  return currentState; // 返回重载后的完整快照
} // 结束 reloadUiStoreFromStorage

/**
 * 单测专用：重置内存态并同步清理持久化存储，恢复默认全折叠初始状态。
 */
export function resetUiStoreForTest(): void {
  clearPendingCommentChanges(); // 复位未落盘批注台账保障测试隔离
  const empty = createEmptyState(); // 生成干净默认态
  const persisted = writeLocalJson(UI_STORE_STORAGE_KEY, toPersistedState(empty)); // 写入纯持久化字段
  currentState = persisted ? empty : { ...empty, storageDegraded: true }; // 同步内存态降级标志
  emitChange();
}
