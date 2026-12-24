import { useSyncExternalStore } from "react";
import { Platform } from "react-native"; // 合并保留本地未提交：引入平台判断，隔离 Web 同步 localStorage 与移动端异步设备级持久化通道
import type { FileDiffScope, UiDeviceSettings } from "../../shared/schema"; // 合并双边类型导入：Phase 2 批注作用域 FileDiffScope 与本地设备级 11 字段 UiDeviceSettings
import { toHostScopedKey, type SidebarSortMode } from "../sidebar/sidebar-model"; // 复用侧边栏排序模式类型避免循环导入
import { readLocalJson, subscribeLocalStorage, writeLocalJson } from "../web";

export { toHostScopedKey, type SidebarSortMode };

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

/** Task-First 焊点 1B：侧栏视图模式（`"tasks"` 纯任务流 / `"repos"` 既有仓库树 + Bots）。 */
export type SidebarViewMode = "tasks" | "repos";

/** MRW-001：单仓工作区隔离模式枚举，持久化记住用户最近选择的单仓打开方式（DEC-MRW001-06）。 */
export type SingleRepoIsolationMode = "branch-off" | "local" | "checkout-branch"; // 支持新建 Worktree 分支、直开本地目录与检出已有分支三种模式

/** MRP2-001：行级 Review 批注锚点侧（旧行或新行，CONTRACT-MRP2001-06）。 */
export type DiffReviewCommentSide = "old" | "new"; // 合并保留 Phase 2：对齐 Unified/Split 增删行及上下文行锚点

/** MRP2-001：行级 Review 批注生命周期状态（草稿或已派修，CONTRACT-MRP2001-06）。 */
export type DiffReviewCommentStatus = "draft" | "sent"; // 合并保留 Phase 2：草稿参与 Fix comments，已发可重开或清空

/** MRP2-001：行级 Diff Review 批注持久化数据结构（CONTRACT-MRP2001-06）。 */
export interface DiffReviewComment { // 合并保留 Phase 2：导出行级批注契约供 DiffViewer、FixCommentsModal 与 review-comments-model 复用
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
export interface AddReviewCommentInput { // 合并保留 Phase 2：导出新增批注参数类型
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
export type ReviewCommentMutationErrorCode = // 合并保留 Phase 2：区分前端可恢复校验失败类型
  | "INVALID_INPUT" // 锚点或基础元数据缺失/非法
  | "EMPTY_BODY" // 纯空白批注正文
  | "BODY_TOO_LONG" // 超出 4000 字符上限
  | "WORKSPACE_LIMIT_EXCEEDED" // 超出单工作区 200 条上限
  | "NOT_FOUND"; // 目标批注不存在

/** MRP2-001：批注新增/编辑统一返回结构（不抛未捕获异常，保留调用方编辑框原文）。 */
export interface ReviewCommentMutationResult { // 合并保留 Phase 2：导出结构化写入结果
  readonly ok: boolean; // 是否写入内存态成功
  readonly comment?: DiffReviewComment; // 成功时返回最新批注快照
  readonly code?: ReviewCommentMutationErrorCode; // 失败时的受控错误码
  readonly error?: string; // 面向用户的中文失败提示
  readonly persisted: boolean; // 本次是否已真实落盘 localStorage
  readonly storageDegraded: boolean; // 当前 store 是否处于存储降级态
} // 结束 ReviewCommentMutationResult 接口

/** 新建会话选智能体弹窗的上次选择记忆（支持预设 Profile 与自定义 Provider/Model 两种模式）。 */
export type LastSessionSelection = // 合并保留本地未提交：供多仓聚合根与子仓 `+` 弹窗复用上次选型，避免每次重复切回常用智能体
  | { readonly kind: "profile"; readonly profileId: string } // 记住上次使用的预设 Profile ID
  | { readonly kind: "custom"; readonly provider: string; readonly model?: string }; // 记住上次使用的自定义 Provider 与可选模型 ID

/** Phase 1：新建多仓工作区上次成功选仓组合记忆（纯本地设备偏好，不污染 RepositorySet 与 UiDeviceSettingsSchema）。 */
export interface LastMultiRepoSelection {
  readonly projectIds: readonly string[];
  readonly baseBranches: Readonly<Record<string, string>>;
  readonly savedAt: string;
}

/** 个人助理常驻 Hermes ACP 主会话绑定记忆（按 Host 隔离，纯本地设备偏好，不污染 14 字段 UiDeviceSettingsSchema）。 */
export interface PersonalAssistantBinding {
  readonly hostId: string;
  readonly agentId: string;
  readonly workspaceId?: string;
  readonly boundAt: string;
}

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
  /** MRH-001：用户显式手动折叠的父 Agent key 集合（用于压制运行中后代自动展开）。 */
  readonly collapsedParentAgents: Readonly<Record<string, true>>;
  /** MRH-001：用户显式手动展开的嵌套父工作区 key 集合。 */
  readonly expandedParentWorkspaces: Readonly<Record<string, true>>;
  /** MRH-001：用户显式手动折叠的嵌套父工作区 key 集合（用于压制运行中后代自动展开）。 */
  readonly collapsedParentWorkspaces: Readonly<Record<string, true>>;
  /** 各多仓工作区（Host-qualified key）当前聚焦的子仓 ID，供侧边栏与 Diff 面板联动。 */
  readonly focusedRepoByWorkspace: Readonly<Record<string, string>>;
  /** Diff 视图模式偏好（Unified / Split）。 */
  readonly diffViewMode: DiffViewMode;
  /** Diff 代码行是否自动折行（false 时启用横向滚动）。 */
  readonly diffWrapLines: boolean;
  /** 顶部工具栏与搜索区是否折叠（持久化保存，折叠后为会话列表腾出更多纵向空间）。 */
  readonly toolbarCollapsed: boolean;
  readonly hostHeaderNavCollapsed: boolean; // 独立保存宿主顶部导航折叠偏好。
  /** V2：桌面 Web 顶部 36px 图标条最右侧双向切换开关（false=默认视觉收起原生菜单，true=展开原生菜单）。 */
  readonly hostNativeMenuExpanded: boolean;
  /** 侧栏视图模式偏好（`"tasks"` 任务流 / `"repos"` 仓库树，默认 `"repos"` 兼容既有侧栏）。 */
  readonly sidebarViewMode: SidebarViewMode;
  /** 侧栏工作区与会话排序偏好（设备级持久化，默认 `"status"` 按状态排序）。 */
  readonly sidebarSortMode: SidebarSortMode; // 改动原因：默认排序由 default 升级为 status；业务背景：SSF-001 侧栏按状态排序；影响范围：ui-store.ts、RepoSetsScreen.tsx、MultiRepoSidebar.tsx
  /** SSF-001：标记 Web 端是否已完成历史 `"default"` 到 `"status"` 的一次迁移（手选 `"default"` 时保持 `true`）。 */
  readonly sidebarSortDefaultMigrated: boolean; // 改动原因：新增 Web 端默认排序一次性迁移标记；业务背景：DEC-SSF001-01 区分历史默认与手选 default；影响范围：ui-store.ts 与 ui-store.test.ts
  /** MRW-001：新建工作区向导中单仓模式的默认隔离策略，默认 `"branch-off"`（DEC-MRW001-06）。 */
  readonly singleRepoIsolationMode: SingleRepoIsolationMode; // 持久化设备级单仓隔离模式偏好，避免污染 host 级 pluginSettings
  /** MRP2-001：按 Host-qualified workspaceKey 严格隔离的行级 Review 批注集合（默认 {}，兼容旧 v1 快照）。 */
  readonly reviewCommentsByWorkspace: Readonly<Record<string, readonly DiffReviewComment[]>>; // 合并保留 Phase 2：持久化行级 Review 批注
  /** MRP2-001：纯内存态存储降级标志（不落盘）；当 writeLocalJson 返回 false 时置 true，下次成功落盘自动清零。 */
  readonly storageDegraded: boolean; // 合并保留 Phase 2：透出 Web localStorage 配额溢出/隐私模式降级态
  /** 新建会话弹窗最近一次成功创建所用的智能体/Profile 偏好，默认 `null`。 */
  readonly lastSessionSelection: LastSessionSelection | null; // 合并保留本地未提交：持久化设备级会话选型记忆，影响 CreateSessionModal 默认预选
  /** Phase 1：最近一次成功新建多仓的仓库与基准分支组合记忆，默认 `null`。 */
  readonly lastMultiRepoSelection: LastMultiRepoSelection | null;
  /** 个人助理常驻 Hermes ACP 主会话绑定表（按 hostId 隔离，默认 `{}`，兼容旧 v1 快照）。 */
  readonly personalAssistantBindingByHost: Readonly<Record<string, PersonalAssistantBinding>>;
  // 决策 C：移除多余的 showEmptyWorkspaces 开关字段，空工作区规则由侧边栏模型固定收敛
}

function createEmptyState(): UiStoreState {
  return {
    collapsedProjects: {},
    collapsedProjectGroups: {}, // 统一列表项目分组默认全部展开
    collapsedMultiWorkspaces: {},
    collapsedMultiRepos: {}, // MSG-001：多仓各子仓默认全部展开（未记录即展开）
    expandedParentAgents: {},
    collapsedParentAgents: {},
    expandedParentWorkspaces: {},
    collapsedParentWorkspaces: {},
    focusedRepoByWorkspace: {},
    diffViewMode: "unified",
    diffWrapLines: true,
    // 顶部工具栏默认展开，供用户按需收起（决策 C 已移除 showEmptyWorkspaces 开关）
    toolbarCollapsed: false,
    hostHeaderNavCollapsed: false, // 首次使用仍显示宿主顶部导航。
    hostNativeMenuExpanded: false, // V2 默认收起原生纵向大菜单，仅展示顶部 36px 全局模块图标条。
    sidebarViewMode: "repos", // 焊点 1B：默认保持既有仓库树，支持一键切换任务流并持久化
    sidebarSortMode: "status", // 改动原因：全新空状态默认按状态排序；业务背景：SSF-001 新默认排序档位；影响范围：createEmptyState
    sidebarSortDefaultMigrated: true, // 改动原因：空状态直接标记已迁移为 true；业务背景：DEC-SSF001-01 消除写出 status/false；影响范围：createEmptyState 与落盘载荷
    singleRepoIsolationMode: "branch-off", // 默认新建 Worktree 分支模式，与既有单仓行为保持安全一致
    reviewCommentsByWorkspace: {}, // 合并保留 Phase 2：默认空对象兼容旧 v1 快照
    storageDegraded: false, // 合并保留 Phase 2：纯内存降级标志默认 false
    lastSessionSelection: null, // 合并保留本地未提交：首次使用无记忆时交由弹窗按历史会话与 agentProfiles 顺序推导
    lastMultiRepoSelection: null,
    personalAssistantBindingByHost: {},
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

function sanitizeSidebarViewMode(raw: unknown): SidebarViewMode {
  return raw === "tasks" || raw === "repos" ? raw : "repos";
}

function isValidSidebarSortMode(raw: unknown): raw is SidebarSortMode { // 校验值是否为五档合法排序枚举之一，供清洗与跨标签过渡期合并复用
  return raw === "status" || raw === "default" || raw === "recent_activity" || raw === "newest" || raw === "name"; // 仅放行五档合法排序枚举
}

function sanitizeSidebarSortMode(raw: unknown): SidebarSortMode { // 改动原因：扩充 status 为合法首档并更新非法值兜底；业务背景：SSF-001 五档排序清洗；影响范围：ui-store.ts
  if (isValidSidebarSortMode(raw)) { // 放行五档合法排序枚举
    return raw; // 原样返回合法排序值
  } // 结束合法枚举判定
  return "status"; // 改动原因：缺失或非法值安全回退新默认 "status"；业务背景：TC-SSF001-02；影响范围：sanitizeSidebarSortMode
}

/** SSF-001：在内存中将未迁移历史 `"default"`、缺失或坏值直接归一为 `status/true`，保留已迁移手选 `"default"` 与其他合法模式。 */
function resolveMigratedSortState( // 改动原因：抽离 Web 端排序值与迁移标记统一清洗纯函数；业务背景：DEC-SSF001-01 冷读零写盘并在内存中直接归一；影响范围：sanitizeState
  rawMode: unknown, // 持久化快照中的原始排序字段
  rawMigrated: unknown, // 持久化快照中的原始迁移标记字段
): { readonly sidebarSortMode: SidebarSortMode; readonly sidebarSortDefaultMigrated: true } { // 始终返回合法排序值与 true 迁移标记
  const safeMode = sanitizeSidebarSortMode(rawMode); // 先将非法/缺失值清洗为 status
  if (safeMode === "default" && rawMigrated !== true) { // 未带迁移标记的历史 default 直接在内存中迁移为 status
    return { sidebarSortMode: "status", sidebarSortDefaultMigrated: true }; // 冷读内存归一，不写盘
  } // 结束历史未迁移 default 判断
  return { sidebarSortMode: safeMode, sidebarSortDefaultMigrated: true }; // 手选 default(true) 及其余合法模式均标记已迁移 true
} // 结束 resolveMigratedSortState

function isValidDiffScope(raw: unknown): raw is FileDiffScope { // 合并保留 Phase 2：校验 Diff 作用域合法枚举（CONTRACT-MRP2001-06）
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

/** 清洗并校验新建会话上次选择持久化值，兼容旧版 v1 localStorage 快照与异常脏数据。 */
function sanitizeLastSessionSelection(raw: unknown): LastSessionSelection | null { // 合并保留本地未提交：防止旧快照缺字段或损坏结构导致弹窗初始化异常
  if (!isPlainRecord(raw)) return null; // 非普通对象直接回退 null
  if (raw.kind === "profile") { // 校验预设 Profile 模式结构
    const profileId = typeof raw.profileId === "string" ? raw.profileId.trim() : ""; // 读取并去除首尾空白
    return profileId ? { kind: "profile", profileId } : null; // 非空 profileId 才视为合法记忆
  } // 结束 profile 分支
  if (raw.kind === "custom") { // 校验自定义智能体模式结构
    const provider = typeof raw.provider === "string" ? raw.provider.trim() : ""; // 读取并清洗 provider 名称
    if (!provider) return null; // 缺失 provider 时丢弃脏记录
    const model = typeof raw.model === "string" ? raw.model.trim() : ""; // 读取可选模型名
    return model ? { kind: "custom", provider, model } : { kind: "custom", provider }; // 仅在模型非空时写入 model 键保持结构整洁
  } // 结束 custom 分支
  return null; // 未知 kind 安全回退 null
} // 结束上次选择清洗辅助

/** 判断两个 LastSessionSelection 值是否等价，供 setLastSessionSelection 幂等短路避免多余写盘与通知。 */
function isSameSessionSelection( // 合并保留本地未提交：避免重复写入相同偏好触发无意义重渲染
  a: LastSessionSelection | null, // 原状态值
  b: LastSessionSelection | null, // 待写入新值
): boolean { // 返回是否完全一致
  if (a === b) return true; // 同为 null 或同引用直接相等
  if (!a || !b || a.kind !== b.kind) return false; // 任一为 null 或模式不同则不等
  if (a.kind === "profile" && b.kind === "profile") { // 比较 profileId
    return a.profileId === b.profileId; // profile 模式比对 ID
  } // 结束 profile 比较
  if (a.kind === "custom" && b.kind === "custom") { // 比较自定义 provider 与可选 model
    return a.provider === b.provider && (a.model ?? "") === (b.model ?? ""); // 自定义模式比对 provider 与模型
  } // 结束 custom 比较
  return false; // 兜底返回不等
} // 结束等值比较辅助

/** Phase 1：清洗并校验 LastMultiRepoSelection，非法或缺项目列表时安全回退 null。 */
function sanitizeLastMultiRepoSelection(raw: unknown): LastMultiRepoSelection | null {
  if (!isPlainRecord(raw) || !Array.isArray(raw.projectIds)) return null;
  const seen = new Set<string>();
  const projectIds: string[] = [];
  for (const item of raw.projectIds) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    projectIds.push(trimmed);
  }
  if (projectIds.length < 2) return null;
  const baseBranches: Record<string, string> = {};
  if (isPlainRecord(raw.baseBranches)) {
    for (const [k, v] of Object.entries(raw.baseBranches)) {
      if (typeof k === "string" && k.trim() && typeof v === "string" && v.trim()) {
        baseBranches[k.trim()] = v.trim();
      }
    }
  }
  const savedAt =
    typeof raw.savedAt === "string" && raw.savedAt.trim()
      ? raw.savedAt.trim()
      : new Date(0).toISOString();
  return { projectIds, baseBranches, savedAt };
}

/** 清洗并校验按 Host 隔离的个人助理主会话绑定表，剔除空键、跨 Host 错配或损坏条目。 */
function sanitizePersonalAssistantBindingByHost(
  raw: unknown,
): Record<string, PersonalAssistantBinding> {
  if (!isPlainRecord(raw)) return {};
  const result: Record<string, PersonalAssistantBinding> = {};
  for (const [hostKey, entry] of Object.entries(raw)) {
    const cleanHostKey = hostKey.trim();
    if (!cleanHostKey || !isPlainRecord(entry)) continue;
    const hostId = typeof entry.hostId === "string" ? entry.hostId.trim() : "";
    const agentId = typeof entry.agentId === "string" ? entry.agentId.trim() : "";
    if (!hostId || hostId !== cleanHostKey || !agentId) continue;
    const workspaceId =
      typeof entry.workspaceId === "string" && entry.workspaceId.trim()
        ? entry.workspaceId.trim()
        : undefined;
    const boundAt =
      typeof entry.boundAt === "string" && entry.boundAt.trim()
        ? entry.boundAt.trim()
        : new Date(0).toISOString();
    result[cleanHostKey] = {
      hostId,
      agentId,
      ...(workspaceId ? { workspaceId } : {}),
      boundAt,
    };
  }
  return result;
}

function sanitizeState(raw: unknown): UiStoreState {
  if (!isPlainRecord(raw)) {
    return createEmptyState();
  }
  const migratedSort = resolveMigratedSortState(raw.sidebarSortMode, raw.sidebarSortDefaultMigrated); // 改动原因：冷读时在内存直接完成历史 default 迁移且零写盘；业务背景：DEC-SSF001-01；影响范围：sanitizeState
  return {
    collapsedProjects: sanitizeBooleanFlags(raw.collapsedProjects),
    collapsedProjectGroups: sanitizeBooleanFlags(raw.collapsedProjectGroups), // 兼容旧版 v1 快照：缺失时回退空对象全展开
    collapsedMultiWorkspaces: sanitizeBooleanFlags(raw.collapsedMultiWorkspaces),
    collapsedMultiRepos: sanitizeBooleanFlags(raw.collapsedMultiRepos), // MSG-001：清洗子仓折叠标记，兼容旧 v1 快照并剔除非 true 坏值
    expandedParentAgents: sanitizeBooleanFlags(raw.expandedParentAgents),
    collapsedParentAgents: sanitizeBooleanFlags(raw.collapsedParentAgents),
    expandedParentWorkspaces: sanitizeBooleanFlags(raw.expandedParentWorkspaces),
    collapsedParentWorkspaces: sanitizeBooleanFlags(raw.collapsedParentWorkspaces),
    focusedRepoByWorkspace: sanitizeStringMap(raw.focusedRepoByWorkspace),
    diffViewMode: raw.diffViewMode === "split" ? "split" : "unified",
    diffWrapLines: typeof raw.diffWrapLines === "boolean" ? raw.diffWrapLines : true,
    // 兼容旧版 localStorage 快照：缺省字段安全回退默认值，旧快照若含冗余字段则自动忽略（决策 D）
    toolbarCollapsed: typeof raw.toolbarCollapsed === "boolean" ? raw.toolbarCollapsed : false,
    hostHeaderNavCollapsed: raw.hostHeaderNavCollapsed === true, // 旧 v1 快照缺少该字段时保持展开。
    hostNativeMenuExpanded: raw.hostNativeMenuExpanded === true, // 兼容旧快照：缺省默认收起原生菜单。
    sidebarViewMode: sanitizeSidebarViewMode(raw.sidebarViewMode), // 焊点 1B：兼容旧快照缺失与非法枚举
    sidebarSortMode: migratedSort.sidebarSortMode, // 改动原因：采用内存归一后的排序模式；业务背景：TC-SSF001-02；影响范围：sanitizeState
    sidebarSortDefaultMigrated: migratedSort.sidebarSortDefaultMigrated, // 改动原因：始终置为 true 防止后续普通写盘写出 status/false；业务背景：DEC-SSF001-01；影响范围：sanitizeState
    singleRepoIsolationMode: sanitizeSingleRepoIsolationMode(raw.singleRepoIsolationMode), // 兼容旧 v1 快照与非法枚举值，保留其余全部有效偏好
    reviewCommentsByWorkspace: sanitizeReviewCommentsByWorkspace(raw.reviewCommentsByWorkspace), // 合并保留 Phase 2：清洗并兼容旧 v1 快照缺失或非法批注字段
    storageDegraded: false, // 合并保留 Phase 2：storageDegraded 仅维护在内存态，从存储加载初始化为 false
    lastSessionSelection: sanitizeLastSessionSelection(raw.lastSessionSelection), // 合并保留本地未提交：兼容旧 v1 快照与坏值，保留其余全部 UI 偏好
    lastMultiRepoSelection: sanitizeLastMultiRepoSelection(raw.lastMultiRepoSelection),
    personalAssistantBindingByHost: sanitizePersonalAssistantBindingByHost(raw.personalAssistantBindingByHost),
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
/** SSF-001：记录 Web 端显式切换排序但写盘失败的待提交偏好，防降级期间被 storage 事件或普通写覆盖。 */
let pendingSortPreference: { readonly mode: SidebarSortMode; readonly migrated: true } | null = null; // 改动原因：新增排序降级待写台账；业务背景：DEC-SSF001-01 支持同值重试、事件保留与后续普通写一并落盘；影响范围：updateState、ensureStorageSubscription、setSidebarSortMode、reloadUiStoreFromStorage、resetUiStoreForTest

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

/** 非 Web 端需要按「键级增量」追踪的 5 个布尔标志 Map 字段，防止水合或冲突重试时整张 Map 覆写磁盘其他键。 */
const BOOLEAN_FLAG_MAP_KEYS = [ // 枚举全部 `Record<string, true>` 设备级映射字段，供增量 diff 与基底重放统一遍历
  "collapsedProjects", // 项目分组折叠映射
  "collapsedProjectGroups", // 统一侧边栏单仓项目分组折叠映射
  "collapsedMultiWorkspaces", // 多仓工作区折叠映射
  "collapsedMultiRepos", // 多仓子仓折叠映射
  "expandedParentAgents", // 父会话子列表展开映射
  "collapsedParentAgents", // 父会话子列表显式折叠映射
  "expandedParentWorkspaces", // 嵌套父工作区展开映射
  "collapsedParentWorkspaces", // 嵌套父工作区显式折叠映射
] as const; // 冻结为只读元组以派生精确键联合类型

type BooleanFlagMapKey = (typeof BOOLEAN_FLAG_MAP_KEYS)[number]; // 5 个布尔标志 Map 字段联合键类型

/** 结构化的未确认本地设备设置增量：Map 字段按键记录 set/delete，标量字段按字段记录最新值。 */
interface PendingDevicePatch { // 同时支撑冷启动水合合并（P1-1）、冲突重试基底重放（P1-2）与卸载/故障保底续写（P1-3/P1-4）
  readonly flagMaps: { // 5 个布尔标志 Map 字段的按键增量表（true 表示显式设置，null 表示显式删除）
    readonly [K in BooleanFlagMapKey]: Map<string, true | null>; // 使用 Map 规避原型链键冲突并清晰表达删除意图
  }; // 结束布尔标志 Map 增量集合
  readonly focusedRepoByWorkspace: Map<string, string | null>; // 聚焦子仓 Map 按键增量（非空串表示设置，null 表示显式删除）
  diffViewMode?: DiffViewMode; // 未确认的 Diff 视图模式修改（undefined 表示本地未改动）
  diffWrapLines?: boolean; // 未确认的 Diff 自动折行修改（undefined 表示本地未改动）
  toolbarCollapsed?: boolean; // 未确认的顶部工具栏折叠修改（undefined 表示本地未改动）
  singleRepoIsolationMode?: SingleRepoIsolationMode; // 未确认的单仓隔离模式修改（undefined 表示本地未改动）
  lastSessionSelection?: LastSessionSelection | null; // 未确认的会话选型记忆修改（null 表示显式清空，undefined 表示未改动）
} // 结束 PendingDevicePatch 定义

const DEVICE_PERSIST_DEBOUNCE_MS = 250; // 250ms 防抖合批间隔（落在 250-300ms 区间），降低移动端高频交互 AsyncStorage 写入放大
const SAME_REVISION_RETRY_DELAY_MS = 100; // 临时写失败后 reload 返回同一 revision 时的短退避间隔，兼顾 React 异步提交与有界恢复
const MAX_CONFLICT_RETRIES = 2; // 遇到 revision 并发冲突或临时写失败时最多自动 reload + 重放 2 次，避免死循环重试

/** 与 Paseo SDK `SettingsState<typeof UiDeviceSettingsSchema>` 对齐的最小运行时状态接口，便于桥接层与单测无耦合注入。 */
export interface DeviceUiSettingsStateLike { // 抽象设备设置状态形状，供 ui-store 调度器直接驱动 save / reload 与状态降级
  readonly status: "loading" | "error" | "invalid" | "ready"; // 当前设置生命周期状态（与 contracts.d.ts 精确对齐）
  readonly values?: unknown; // ready 状态下的已持久化设置文档
  readonly revision?: string; // ready / invalid 状态下的乐观锁文档版本号
  readonly error?: string; // error / invalid 状态下的错误描述
  readonly saving?: boolean; // 是否处于宿主保存中标记
  readonly saveError?: string | null; // 最近一次 save 失败错误信息
  readonly save: (values: UiDeviceSettings, revision: string) => Promise<boolean>; // 按当前 revision 整文档保存，返回是否成功
  readonly reload: () => Promise<void>; // 重新加载设备端最新文档与 revision 供冲突重试
} // 结束 DeviceUiSettingsStateLike 定义

/** 桥接层注册到模块级调度器的持久化端点接口（通过实时读取 ref 保证拿到最新 revision 与方法）。 */
export interface DeviceUiPersistenceEndpoint { // 供单个挂载入口（Sidebar / ChangesPanel / CreateWorkspaceScreen）提供实时设置句柄
  getState(): DeviceUiSettingsStateLike | null; // 读取该挂载点最新的 SettingsState 快照
} // 结束 DeviceUiPersistenceEndpoint 定义

/** 绑定持久化端点后返回的生命周期控制句柄（支持状态推进通知与卸载释放）。 */
export interface DeviceUiPersistenceBinding { // 供 React 桥接层在设置状态变更时唤醒调度器并在卸载时触发主端点交接
  notifyUpdated(): void; // 当 useSettings 状态或 revision 变化时通知调度器推进待写/重试队列
  dispose(): void; // 端点卸载时注销并自动将写盘权交接给剩余已注册端点
} // 结束 DeviceUiPersistenceBinding 定义

interface RegisteredDeviceEndpoint { // 内部登记项：为每个挂载端点分配自增唯一 ID 以实现严格去重与卸载交接
  readonly id: number; // 端点唯一标识
  readonly endpoint: DeviceUiPersistenceEndpoint; // 桥接层提供的实时状态访问器
} // 结束 RegisteredDeviceEndpoint 定义

interface AwaitingReloadRetryState { // 当 reload() 触发 React 异步重渲染尚未提交新 revision 或同 revision 退避重试时的挂起上下文
  readonly prevRevision: string; // 失败前的旧 revision，用于识别新 revision 到达或同 revision 退避触发
  readonly retryCount: number; // 已消耗的重试次数，确保跨挂起总重试次数严格不突破上限
} // 结束 AwaitingReloadRetryState 定义

function createEmptyPendingDevicePatch(): PendingDevicePatch { // 创建一份干净的空增量补丁对象，避免共享 Map 引用
  return { // 返回独立初始化的各 Map 字段补丁
    flagMaps: { // 为 5 个布尔标志 Map 分别创建空 Map
      collapsedProjects: new Map<string, true | null>(), // 项目折叠按键增量
      collapsedProjectGroups: new Map<string, true | null>(), // 项目分组折叠按键增量
      collapsedMultiWorkspaces: new Map<string, true | null>(), // 多仓工作区折叠按键增量
      collapsedMultiRepos: new Map<string, true | null>(), // 多仓子仓折叠按键增量
      expandedParentAgents: new Map<string, true | null>(), // 父会话展开按键增量
      collapsedParentAgents: new Map<string, true | null>(), // 父会话显式折叠按键增量
      expandedParentWorkspaces: new Map<string, true | null>(), // 嵌套父工作区展开按键增量
      collapsedParentWorkspaces: new Map<string, true | null>(), // 嵌套父工作区显式折叠按键增量
    }, // 结束布尔标志 Map 初始化
    focusedRepoByWorkspace: new Map<string, string | null>(), // 聚焦子仓按键增量
  }; // 结束空补丁对象返回
} // 结束 createEmptyPendingDevicePatch

function isEmptyPendingDevicePatch(patch: PendingDevicePatch): boolean { // 判断增量补丁是否为空（作为是否有未确认待写修改的唯一事实源）
  for (const key of BOOLEAN_FLAG_MAP_KEYS) { // 逐一检查 5 个布尔标志 Map 增量
    if (patch.flagMaps[key].size > 0) { // 存在任意按键设置或删除记录即非空
      return false; // 返回非空
    } // 结束单 Map 检查
  } // 结束 5 个布尔 Map 遍历
  if (patch.focusedRepoByWorkspace.size > 0) { // 检查聚焦子仓 Map 增量
    return false; // 存在按键变更即非空
  } // 结束聚焦子仓检查
  return ( // 当且仅当 5 个标量/对象字段均未记录修改时视为空补丁
    patch.diffViewMode === undefined && // Diff 视图模式未改
    patch.diffWrapLines === undefined && // Diff 折行开关未改
    patch.toolbarCollapsed === undefined && // 工具栏折叠开关未改
    patch.singleRepoIsolationMode === undefined && // 单仓隔离模式未改
    patch.lastSessionSelection === undefined // 上次会话选型未改
  ); // 结束标量检查
} // 结束 isEmptyPendingDevicePatch

function mergePendingDevicePatches( // 合并两份未确认增量：较新的 newer 意图覆盖较旧的 older（用于 save 失败回滚与在途新改动合成）
  older: PendingDevicePatch, // 较早产生的增量（例如刚失败的 inFlightPatch）
  newer: PendingDevicePatch, // 较晚产生的增量（例如 await save 期间新发生的本地修改）
): PendingDevicePatch { // 返回全新合并后的增量对象
  const merged = createEmptyPendingDevicePatch(); // 创建独立目标补丁避免原地污染
  for (const key of BOOLEAN_FLAG_MAP_KEYS) { // 合并 5 个布尔标志 Map 的按键意图
    for (const [entryKey, op] of older.flagMaps[key]) { // 先写入较旧的按键设置/删除记录
      merged.flagMaps[key].set(entryKey, op); // 复制旧记录
    } // 结束旧 Map 遍历
    for (const [entryKey, op] of newer.flagMaps[key]) { // 再以较新的按键意图覆盖同键（实现 set->delete->set 折叠）
      merged.flagMaps[key].set(entryKey, op); // 新意图覆盖旧意图
    } // 结束新 Map 遍历
  } // 结束 5 个布尔 Map 合并
  for (const [wsKey, op] of older.focusedRepoByWorkspace) { // 先写入较旧的聚焦子仓按键记录
    merged.focusedRepoByWorkspace.set(wsKey, op); // 复制旧记录
  } // 结束旧聚焦子仓遍历
  for (const [wsKey, op] of newer.focusedRepoByWorkspace) { // 再以较新的聚焦子仓意图覆盖同键
    merged.focusedRepoByWorkspace.set(wsKey, op); // 新意图覆盖旧意图
  } // 结束新聚焦子仓遍历
  merged.diffViewMode = newer.diffViewMode !== undefined ? newer.diffViewMode : older.diffViewMode; // 合并 Diff 视图模式（新优先）
  merged.diffWrapLines = newer.diffWrapLines !== undefined ? newer.diffWrapLines : older.diffWrapLines; // 合并 Diff 折行开关（新优先）
  merged.toolbarCollapsed = newer.toolbarCollapsed !== undefined ? newer.toolbarCollapsed : older.toolbarCollapsed; // 合并工具栏折叠开关（新优先）
  merged.singleRepoIsolationMode = // 合并单仓隔离模式（新优先）
    newer.singleRepoIsolationMode !== undefined ? newer.singleRepoIsolationMode : older.singleRepoIsolationMode; // 取新值或保留旧值
  merged.lastSessionSelection = // 合并上次会话选型（显式区分 undefined 未改与 null 清空）
    newer.lastSessionSelection !== undefined ? newer.lastSessionSelection : older.lastSessionSelection; // 取新值或保留旧值
  return merged; // 返回合成增量
} // 结束 mergePendingDevicePatches

function recordDeviceStateDiffIntoPatch( // 计算 prev -> next 在 11 个设备持久化字段上的精确差异并折叠写入目标 patch
  target: PendingDevicePatch, // 待累加写入的未确认增量容器
  prev: UiStoreState, // 变更前的内存状态快照
  next: UiStoreState, // 变更后的内存状态快照
): boolean { // 返回本次变更是否触及任一设备级持久化字段（自动忽略 hostHeaderNavCollapsed）
  let changed = false; // 记录是否命中至少一处设备字段差异
  for (const key of BOOLEAN_FLAG_MAP_KEYS) { // 逐一按「键粒度」比对 5 个布尔标志 Map 字段
    const prevMap = prev[key]; // 读取变更前映射
    const nextMap = next[key]; // 读取变更后映射
    if (prevMap === nextMap) continue; // 引用未变时直接跳过
    for (const [entryKey, rawVal] of Object.entries(nextMap)) { // 扫描新映射中新增或变为 true 的键
      const nextTruthy = rawVal === true; // 规范化新值
      const prevTruthy = Object.prototype.hasOwnProperty.call(prevMap, entryKey) && prevMap[entryKey] === true; // 规范化旧值
      if (nextTruthy !== prevTruthy) { // 仅记录真实发生变化的键，未动过的键不写入 patch
        target.flagMaps[key].set(entryKey, nextTruthy ? true : null); // 设为 true 记 set，否则记 delete
        if (nextTruthy) { // 互斥展开/折叠键：写入目标键时同步记录删除反向键，防止水合/冲突重放残留旧互斥键
          if (key === "expandedParentAgents") target.flagMaps.collapsedParentAgents.set(entryKey, null);
          else if (key === "collapsedParentAgents") target.flagMaps.expandedParentAgents.set(entryKey, null);
          else if (key === "expandedParentWorkspaces") target.flagMaps.collapsedParentWorkspaces.set(entryKey, null);
          else if (key === "collapsedParentWorkspaces") target.flagMaps.expandedParentWorkspaces.set(entryKey, null);
        }
        changed = true; // 标记命中设备字段变更
      } // 结束单键变化判定
    } // 结束新映射遍历
    for (const [entryKey, rawVal] of Object.entries(prevMap)) { // 扫描旧映射中被移除的键
      const prevTruthy = rawVal === true; // 仅关注原本有效的 true 键
      const nextTruthy = Object.prototype.hasOwnProperty.call(nextMap, entryKey) && nextMap[entryKey] === true; // 检查新映射是否仍为 true
      if (prevTruthy && !nextTruthy) { // 原本存在现已移除则记录显式 delete 标记
        target.flagMaps[key].set(entryKey, null); // 写入删除意图（覆盖此前同键 set）
        changed = true; // 标记命中设备字段变更
      } // 结束移除键判定
    } // 结束旧映射遍历
  } // 结束 5 个布尔标志 Map 扫描

  if (prev.focusedRepoByWorkspace !== next.focusedRepoByWorkspace) { // 按键粒度比对工作区聚焦子仓 Map
    for (const [wsKey, repoId] of Object.entries(next.focusedRepoByWorkspace)) { // 扫描新增或变更指向的工作区键
      const prevRepoId = Object.prototype.hasOwnProperty.call(prev.focusedRepoByWorkspace, wsKey) // 防原型键读取旧值
        ? prev.focusedRepoByWorkspace[wsKey] // 取得旧聚焦子仓 ID
        : undefined; // 原先无记录
      if (repoId && repoId !== prevRepoId) { // 聚焦子仓发生变化时记录显式 set 意图
        target.focusedRepoByWorkspace.set(wsKey, repoId); // 写入新子仓 ID
        changed = true; // 标记命中设备字段变更
      } // 结束单键新增/修改判定
    } // 结束新聚焦表遍历
    for (const [wsKey, prevRepoId] of Object.entries(prev.focusedRepoByWorkspace)) { // 扫描被清空的工作区键
      const nextRepoId = Object.prototype.hasOwnProperty.call(next.focusedRepoByWorkspace, wsKey) // 防原型键读取新值
        ? next.focusedRepoByWorkspace[wsKey] // 取得新聚焦子仓 ID
        : undefined; // 已被移除
      if (prevRepoId && !nextRepoId) { // 原本有聚焦现已清空则记录显式 delete 意图
        target.focusedRepoByWorkspace.set(wsKey, null); // 写入删除标记
        changed = true; // 标记命中设备字段变更
      } // 结束删除判定
    } // 结束旧聚焦表遍历
  } // 结束 focusedRepoByWorkspace 比对

  if (prev.diffViewMode !== next.diffViewMode) { // 比对 Diff 视图模式标量
    target.diffViewMode = next.diffViewMode; // 记录最新 Diff 视图模式
    changed = true; // 标记命中变更
  } // 结束 diffViewMode 比对
  if (prev.diffWrapLines !== next.diffWrapLines) { // 比对 Diff 自动折行标量
    target.diffWrapLines = next.diffWrapLines; // 记录最新折行偏好
    changed = true; // 标记命中变更
  } // 结束 diffWrapLines 比对
  if (prev.toolbarCollapsed !== next.toolbarCollapsed) { // 比对工具栏折叠标量
    target.toolbarCollapsed = next.toolbarCollapsed; // 记录最新工具栏折叠偏好
    changed = true; // 标记命中变更
  } // 结束 toolbarCollapsed 比对
  if (prev.singleRepoIsolationMode !== next.singleRepoIsolationMode) { // 比对单仓隔离模式标量
    target.singleRepoIsolationMode = next.singleRepoIsolationMode; // 记录最新单仓隔离模式
    changed = true; // 标记命中变更
  } // 结束 singleRepoIsolationMode 比对
  if (!isSameSessionSelection(prev.lastSessionSelection, next.lastSessionSelection)) { // 比对上次新建会话选型对象
    target.lastSessionSelection = next.lastSessionSelection; // 记录最新选型（含显式 null 清空）
    changed = true; // 标记命中变更
  } // 结束 lastSessionSelection 比对
  return changed; // 返回是否需要进入设备持久化队列
} // 结束 recordDeviceStateDiffIntoPatch

function applyPendingDevicePatchToBase( // 合并适配：以清洗后的磁盘文档为基底重放 11 字段本地增量，同时保留 Web 导航态与 Phase 2 内存批注/降级态
  baseRawValues: unknown, // 来自磁盘水合、冲突 reload 或新就绪端点的原始文档
  patch: PendingDevicePatch, // 尚未落盘确认的按键/按字段本地增量
  hostHeaderNavCollapsed: boolean, // 当前内存中的 Web 专属宿主导航折叠态（绝不被覆盖）
  sidebarSortMode: SidebarSortMode, // 原生 ui_state 合并时保留内存中的排序值。
  sidebarSortDefaultMigrated: boolean, // 改动原因：原生 ui_state 合并时同步保留内存中的默认排序迁移标记；业务背景：补齐 UiStoreState 新增字段；影响范围：applyPendingDevicePatchToBase
  reviewCommentsByWorkspace: Readonly<Record<string, readonly DiffReviewComment[]>>, // 合并保留 Phase 2：设备设置不含批注字段，水合/重载时保留当前内存批注集合
  storageDegraded: boolean, // 合并保留 Phase 2：纯内存降级态不被非 Web 设备水合覆写
): UiStoreState { // 返回合并后的完整合法 UiStoreState 快照
  const cleaned = sanitizeState(baseRawValues); // 清洗基底文档过滤非法脏数据并补齐缺省值
  const applyBooleanMap = (baseMap: Readonly<Record<string, boolean>>, delta: Map<string, true | null>): Record<string, true> => { // 辅助：在单个布尔 Map 基底上重放按键 set/delete
    const merged: Record<string, true> = sanitizeBooleanFlags(baseMap); // 拷贝并规范化磁盘基底 Map，完整保留未动过的其他键
    for (const [entryKey, op] of delta) { // 仅重放本地显式操作过的键
      if (op === true) { // 显式设置该键为 true
        merged[entryKey] = true; // 写入本地设置值
      } else { // 显式删除该键
        delete merged[entryKey]; // 从磁盘基底移除该键
      } // 结束单键操作分支
    } // 结束按键增量重放
    return merged; // 返回合并后的布尔标志 Map
  }; // 结束 applyBooleanMap 辅助

  const mergedFocusedRepo: Record<string, string> = { ...cleaned.focusedRepoByWorkspace }; // 拷贝磁盘基底聚焦子仓 Map
  for (const [wsKey, op] of patch.focusedRepoByWorkspace) { // 仅重放本地显式改动的聚焦工作区键
    if (op !== null && op.length > 0) { // 显式设置为非空子仓 ID
      mergedFocusedRepo[wsKey] = op; // 覆盖或新增该工作区聚焦子仓
    } else { // 显式清空聚焦状态
      delete mergedFocusedRepo[wsKey]; // 从基底移除该工作区键
    } // 结束单键操作分支
  } // 结束聚焦子仓重放

  const expandedParentAgents = applyBooleanMap(cleaned.expandedParentAgents, patch.flagMaps.expandedParentAgents);
  const collapsedParentAgents = applyBooleanMap(cleaned.collapsedParentAgents, patch.flagMaps.collapsedParentAgents);
  for (const [entryKey, op] of patch.flagMaps.expandedParentAgents) {
    if (op === true) delete collapsedParentAgents[entryKey];
  }
  for (const [entryKey, op] of patch.flagMaps.collapsedParentAgents) {
    if (op === true) delete expandedParentAgents[entryKey];
  }

  const expandedParentWorkspaces = applyBooleanMap(cleaned.expandedParentWorkspaces, patch.flagMaps.expandedParentWorkspaces);
  const collapsedParentWorkspaces = applyBooleanMap(cleaned.collapsedParentWorkspaces, patch.flagMaps.collapsedParentWorkspaces);
  for (const [entryKey, op] of patch.flagMaps.expandedParentWorkspaces) {
    if (op === true) delete collapsedParentWorkspaces[entryKey];
  }
  for (const [entryKey, op] of patch.flagMaps.collapsedParentWorkspaces) {
    if (op === true) delete expandedParentWorkspaces[entryKey];
  }

  return { // 以原有 11 个设备偏好和其余内存字段组装快照。
    collapsedProjects: applyBooleanMap(cleaned.collapsedProjects, patch.flagMaps.collapsedProjects), // 基底 + 按键增量重放项目折叠表
    collapsedProjectGroups: applyBooleanMap(cleaned.collapsedProjectGroups, patch.flagMaps.collapsedProjectGroups), // 基底 + 按键增量重放项目分组折叠表
    collapsedMultiWorkspaces: applyBooleanMap(cleaned.collapsedMultiWorkspaces, patch.flagMaps.collapsedMultiWorkspaces), // 基底 + 按键增量重放多仓工作区折叠表
    collapsedMultiRepos: applyBooleanMap(cleaned.collapsedMultiRepos, patch.flagMaps.collapsedMultiRepos), // 基底 + 按键增量重放多仓子仓折叠表
    expandedParentAgents, // 基底 + 按键增量重放父会话展开表（已清除冲突折叠键）
    collapsedParentAgents, // 基底 + 按键增量重放父会话显式折叠表（已清除冲突展开键）
    expandedParentWorkspaces, // 基底 + 按键增量重放父工作区展开表（已清除冲突折叠键）
    collapsedParentWorkspaces, // 基底 + 按键增量重放父工作区显式折叠表（已清除冲突展开键）
    focusedRepoByWorkspace: mergedFocusedRepo, // 基底 + 按键增量重放聚焦子仓表
    diffViewMode: patch.diffViewMode !== undefined ? patch.diffViewMode : cleaned.diffViewMode, // 重放或保留磁盘 Diff 视图模式
    diffWrapLines: patch.diffWrapLines !== undefined ? patch.diffWrapLines : cleaned.diffWrapLines, // 重放或保留磁盘 Diff 折行偏好
    toolbarCollapsed: patch.toolbarCollapsed !== undefined ? patch.toolbarCollapsed : cleaned.toolbarCollapsed, // 重放或保留磁盘工具栏折叠偏好
    hostHeaderNavCollapsed, // 显式保持 Web 专属宿主导航折叠态原样不动
    hostNativeMenuExpanded: currentState.hostNativeMenuExpanded, // 显式保持 Web 专属原生菜单双向开关态原样不动
    sidebarViewMode: currentState.sidebarViewMode, // 保持侧栏视图模式不被 14 字段设备文档基底覆盖
    sidebarSortMode, // ui_state 的历史数据不能覆盖内存排序值。
    sidebarSortDefaultMigrated, // 改动原因：保留当前内存迁移标记不被 ui_state 基底覆盖；业务背景：SSF-001；影响范围：applyPendingDevicePatchToBase
    singleRepoIsolationMode: // 重放或保留磁盘单仓隔离模式
      patch.singleRepoIsolationMode !== undefined ? patch.singleRepoIsolationMode : cleaned.singleRepoIsolationMode, // 取增量值或基底值
    reviewCommentsByWorkspace, // 合并保留 Phase 2：保留内存中的工作区行级批注集合（避免被 11 字段设备文档覆盖清空）
    storageDegraded, // 合并保留 Phase 2：保留当前内存态存储降级标记
    lastSessionSelection: // 重放或保留磁盘上次新建会话选型
      patch.lastSessionSelection !== undefined ? patch.lastSessionSelection : cleaned.lastSessionSelection, // 取增量值或基底值
    lastMultiRepoSelection: currentState.lastMultiRepoSelection,
    personalAssistantBindingByHost: currentState.personalAssistantBindingByHost,
  }; // 结束合并快照构造
} // 结束 applyPendingDevicePatchToBase

let hasHydratedFromDeviceSettings = false; // 标记非 Web 端是否已完成首次设备设置水合，防止未水合前写盘覆盖历史数据
let pendingDevicePatch: PendingDevicePatch = createEmptyPendingDevicePatch(); // 尚未进入在途 save 的本地未确认增量（兼作水合前脏增量与待写队列）
let inFlightDevicePatch: PendingDevicePatch | null = null; // 当前正在 await save 提交中的增量快照，失败时无损合回 pendingDevicePatch
let lastSyncedDeviceRevision: string | null = null; // 最近一次已完成水合、基底合并或保存确认的文档 revision，用于识别新端点/冲突文档变化
let nextDeviceEndpointId = 1; // 端点登记自增编号，确保每个挂载实例可精确注销
const devicePersistenceEndpoints: RegisteredDeviceEndpoint[] = []; // 当前已挂载的全部设备持久化端点队列（支持多入口去重与故障交接）
let activeDeviceEndpointId: number | null = null; // 当前唯一持有写盘权的活跃端点 ID，防止多入口重复写盘
let devicePersistTimer: ReturnType<typeof setTimeout> | null = null; // 模块级单一防抖定时器句柄
let sameRevisionRetryTimer: ReturnType<typeof setTimeout> | null = null; // 临时写失败后同 revision 有界重试短退避定时器句柄
let inFlightDeviceSave = false; // 串行写盘互斥标记，确保任意时刻至多一个 save/reload 流程在执行
let awaitingReloadRetry: AwaitingReloadRetryState | null = null; // 冲突 reload 后等待 React 提交新 revision 或短退避重试的挂起状态
let devicePersistPausedAfterExhaustion = false; // 重试上限耗尽或降级暂停自动重试标记（防死循环，同时保留 pendingDevicePatch 不丢弃）
let exhaustedDeviceRevision: string | null = null; // 触发自动重试暂停时的版本号，防止同版本 saveError 重渲染导致无限重试
let deviceSyncGeneration = 0; // 测试重置代数标记，使旧异步写盘流程在 reset 后立即失效不污染新用例

function isWebPlatform(): boolean { // 判断当前运行平台是否为 Web，确保 Web 端全程维持同步 localStorage 零退化
  return Platform.OS === "web"; // 仅当 Platform.OS 严格等于 "web" 时走浏览器同步存储通道
} // 结束 isWebPlatform

/**
 * 将完整 `UiStoreState` 序列化为设备级持久化文档 `UiDeviceSettings`（仅含 11 个跨端字段，显式剔除 `hostHeaderNavCollapsed`）。
 * 原因：保证提交给 `deviceUiSettings.save` 的载荷严格符合 `UiDeviceSettingsSchema` 且不泄漏 Web DOM 专属字段。
 * 影响范围：移动端设备级防抖写盘调度器与 `tests/device-ui-store-sync.test.ts`。
 */
export function serializeDeviceUiState(state: UiStoreState): UiDeviceSettings { // 导出设备级状态序列化函数
  return { // 返回全量清洗后的独立普通对象，满足 JSON 序列化与 Schema 约束
    collapsedProjects: sanitizeBooleanFlags(state.collapsedProjects), // 清洗并浅拷贝项目折叠映射
    collapsedProjectGroups: sanitizeBooleanFlags(state.collapsedProjectGroups), // 清洗并浅拷贝项目分组折叠映射
    collapsedMultiWorkspaces: sanitizeBooleanFlags(state.collapsedMultiWorkspaces), // 清洗并浅拷贝多仓工作区折叠映射
    collapsedMultiRepos: sanitizeBooleanFlags(state.collapsedMultiRepos), // 清洗并浅拷贝多仓子仓折叠映射
    expandedParentAgents: sanitizeBooleanFlags(state.expandedParentAgents), // 清洗并浅拷贝父会话展开映射
    collapsedParentAgents: sanitizeBooleanFlags(state.collapsedParentAgents), // 清洗并浅拷贝父会话显式折叠映射
    expandedParentWorkspaces: sanitizeBooleanFlags(state.expandedParentWorkspaces), // 清洗并浅拷贝父工作区展开映射
    collapsedParentWorkspaces: sanitizeBooleanFlags(state.collapsedParentWorkspaces), // 清洗并浅拷贝父工作区显式折叠映射
    focusedRepoByWorkspace: sanitizeStringMap(state.focusedRepoByWorkspace), // 清洗并浅拷贝工作区聚焦子仓映射
    diffViewMode: state.diffViewMode === "split" ? "split" : "unified", // 兜底校验 Diff 视图模式枚举
    diffWrapLines: typeof state.diffWrapLines === "boolean" ? state.diffWrapLines : true, // 兜底校验 Diff 折行开关
    toolbarCollapsed: typeof state.toolbarCollapsed === "boolean" ? state.toolbarCollapsed : false, // 兜底校验工具栏折叠开关
    singleRepoIsolationMode: sanitizeSingleRepoIsolationMode(state.singleRepoIsolationMode), // 兜底校验单仓隔离模式枚举
    lastSessionSelection: sanitizeLastSessionSelection(state.lastSessionSelection), // 兜底校验上次新建会话选型
  }; // 结束序列化对象构造
} // 结束 serializeDeviceUiState

/** 查询非 Web 端是否已完成首次设备级设置水合，供多挂载入口跳过重复水合避免覆盖待落盘改动。 */
export function hasHydratedDeviceUiStore(): boolean { // 导出只读水合完成状态查询
  return hasHydratedFromDeviceSettings; // 返回当前模块级水合标记
} // 结束 hasHydratedDeviceUiStore

function clearDevicePersistTimer(): void { // 安全清理模块级单一防抖定时器，防止组件全卸载或单测结束时泄漏句柄
  if (devicePersistTimer !== null) { // 仅当存在活动定时器时执行清理
    clearTimeout(devicePersistTimer); // 取消待触发的防抖任务
    devicePersistTimer = null; // 置空句柄便于后续重新调度
  } // 结束定时器存在判定
} // 结束 clearDevicePersistTimer

function clearSameRevisionRetryTimer(): void { // 安全清理同 revision 短退避重试定时器，防止新 revision 到达、卸载或单测重置时误触发
  if (sameRevisionRetryTimer !== null) { // 仅当存在活动退避定时器时执行清理
    clearTimeout(sameRevisionRetryTimer); // 取消挂起的同 revision 退避重试
    sameRevisionRetryTimer = null; // 置空句柄
  } // 结束退避定时器存在判定
} // 结束 clearSameRevisionRetryTimer

function getActiveDevicePersistenceEndpoint(): DeviceUiPersistenceEndpoint | null { // 获取当前唯一拥有写盘权的活跃端点
  if (activeDeviceEndpointId !== null) { // 优先沿用既定活跃端点，保持多入口同时挂载时的确定性去重
    const active = devicePersistenceEndpoints.find((item) => item.id === activeDeviceEndpointId); // 按 ID 查找活跃端点
    if (active) { // 命中仍在挂载中的活跃端点
      return active.endpoint; // 直接返回该端点执行写盘
    } // 结束命中判断
  } // 结束既有活跃端点查找
  const readyCandidate = devicePersistenceEndpoints.find((item) => item.endpoint.getState()?.status === "ready"); // 无活跃端点时优先挑选已 ready 的端点接管
  const chosen = readyCandidate ?? devicePersistenceEndpoints[0] ?? null; // 退而选择最早注册的可用端点
  activeDeviceEndpointId = chosen ? chosen.id : null; // 锁定新晋活跃端点 ID
  return chosen ? chosen.endpoint : null; // 返回选中的端点或 null
} // 结束 getActiveDevicePersistenceEndpoint

function syncBaseWithEndpointStateIfNeeded(settingsState: DeviceUiSettingsStateLike): void { // 当端点 revision 已推进至未合并版本时，以新文档为基底重放本地未确认增量并同步更新内存态
  if (isWebPlatform() || !hasHydratedFromDeviceSettings) { // Web 端或尚未完成首次水合时不执行冲突/重挂载基底合并
    return; // 直接短路
  } // 结束前置守卫
  if (settingsState.status !== "ready" || !settingsState.revision) { // 仅在 ready 且携带有效 revision 时具备可信磁盘基底
    return; // 暂不合并
  } // 结束状态守卫
  if (settingsState.revision === lastSyncedDeviceRevision) { // 已基于该 revision 同步过，无需重复合并与广播
    return; // 幂等短路
  } // 结束 revision 幂等守卫
  if (!isPlainRecord(settingsState.values)) { // 兼容未填充 values 字段的极简测试桩：仅记录 revision 推进，不清空现有内存态
    lastSyncedDeviceRevision = settingsState.revision; // 记录已同步版本号
    return; // 安全返回
  } // 结束 values 形状检查
  const combinedPatch = inFlightDevicePatch // 若存在在途补丁则与最新待写补丁合并后再重放，确保零增量丢失
    ? mergePendingDevicePatches(inFlightDevicePatch, pendingDevicePatch) // 较新改动覆盖旧在途改动
    : pendingDevicePatch; // 无在途补丁时直接重放 pendingDevicePatch
  const nextState = applyPendingDevicePatchToBase( // 以磁盘最新文档为基底重放本地增量（保留另一写入者偏好、Web 导航态与 Phase 2 批注内存态）
    settingsState.values, // 最新磁盘文档
    combinedPatch, // 全部未确认本地增量
    currentState.hostHeaderNavCollapsed, // 保持 Web 专属宿主导航折叠态原样不动
    currentState.sidebarSortMode, // 端点重新同步时保留内存排序值。
    currentState.sidebarSortDefaultMigrated, // 改动原因：端点重新同步时同步保留排序迁移标记；业务背景：SSF-001；影响范围：syncBaseWithEndpointStateIfNeeded
    currentState.reviewCommentsByWorkspace, // 合并保留 Phase 2：保留内存态行级批注集合不被设备基底覆写
    currentState.storageDegraded, // 合并保留 Phase 2：保留当前内存态存储降级标记
  ); // 完成基底合并计算
  lastSyncedDeviceRevision = settingsState.revision; // 标记已吸收该 revision 磁盘基底
  currentState = nextState; // 同步更新内存快照以反映磁盘最新偏好与本地增量
  emitChange(); // 通知订阅者刷新界面
} // 结束 syncBaseWithEndpointStateIfNeeded

function scheduleSameRevisionRetry(): void { // 启动同 revision 短退避重试定时器，避免临时 I/O 写失败后永久停等
  if (sameRevisionRetryTimer !== null || !awaitingReloadRetry || isWebPlatform() || !hasHydratedFromDeviceSettings) { // 已有定时器或状态不满足时避免重复建表
    return; // 直接返回
  } // 结束前置守卫
  const scheduledGeneration = deviceSyncGeneration; // 捕获当前测试代数，防止 reset 后旧定时器误触
  sameRevisionRetryTimer = setTimeout(() => { // 安排短退避到期后检查状态并发起有界同 revision 重试
    sameRevisionRetryTimer = null; // 到期后清空句柄
    if (scheduledGeneration !== deviceSyncGeneration) { // 若期间发生测试重置则立即放弃
      return; // 直接返回
    } // 结束代数校验
    if (!awaitingReloadRetry || inFlightDeviceSave || isWebPlatform() || !hasHydratedFromDeviceSettings) { // 状态已变更时不再触发
      return; // 直接返回
    } // 结束状态守卫
    if (isEmptyPendingDevicePatch(pendingDevicePatch)) { // 无待写增量时直接清理挂起
      awaitingReloadRetry = null; // 清空挂起状态
      return; // 直接返回
    } // 结束空增量守卫
    const state = getActiveDevicePersistenceEndpoint()?.getState(); // 读取最新活跃端点状态
    if (!state) { // P1-4：若期间全部入口卸载，保留 pendingDevicePatch 等新端点挂载补写
      awaitingReloadRetry = null; // 清理旧端点挂起上下文
      return; // 不丢弃 pendingDevicePatch
    } // 结束无端点分支
    if (state.status !== "ready" || !state.revision) { // 非 ready 态暂不发起写盘（loading 等待 notifyUpdated，error/invalid 保持降级）
      if (state.status === "error" || state.status === "invalid") { // 异常态退出等待态
        awaitingReloadRetry = null; // 清理挂起上下文
      } // 结束异常态清理
      return; // 直接返回
    } // 结束非 ready 守卫
    const nextRetryCount = awaitingReloadRetry.retryCount; // 取出已消耗的重试计数确保严格有界
    awaitingReloadRetry = null; // 清除挂起上下文进入正式重试
    syncBaseWithEndpointStateIfNeeded(state); // 若期间 revision 实际已推进则先合入最新磁盘基底
    void flushDevicePersist(nextRetryCount); // 在同一 revision 或新 revision 上执行有界重试
  }, SAME_REVISION_RETRY_DELAY_MS); // 使用短退避时间窗口
} // 结束 scheduleSameRevisionRetry

function scheduleDevicePersist(): void { // 调度模块级单一防抖写盘（非 Web、已水合、存在活跃 ready 端点且有未确认增量时生效）
  if (isWebPlatform() || !hasHydratedFromDeviceSettings || isEmptyPendingDevicePatch(pendingDevicePatch)) { // Web 端、未水合前或无待写增量时严禁启动写盘定时器
    return; // 直接短路不建定时器
  } // 结束前置守卫
  if (devicePersistPausedAfterExhaustion) { // 重试上限耗尽暂停自动重试期间不再重新调度防死循环
    return; // 保持 pendingDevicePatch 待后续新操作或恢复唤醒
  } // 结束耗尽暂停守卫
  const active = getActiveDevicePersistenceEndpoint(); // 检查是否存在可用写盘端点
  if (!active) { // P1-4：当前没有任何入口组件挂载时保留 pendingDevicePatch 等待下次挂载补写
    return; // 暂不启动定时器
  } // 结束端点可用性判定
  const activeState = active.getState(); // 读取活跃端点当前生命周期状态
  if (!activeState || activeState.status !== "ready") { // loading 等待 notifyUpdated 唤醒，error/invalid 保持静默降级不建无效定时器
    return; // 暂缓调度
  } // 结束端点就绪态检查
  if (inFlightDeviceSave) { // 若当前正有写盘流程在途，等其 finally 结束后再自动串行续调
    return; // 保证绝不并发执行两次 save
  } // 结束在途互斥判定
  clearDevicePersistTimer(); // 重置防抖窗口实现高频操作 250ms 合批
  devicePersistTimer = setTimeout(() => { // 安排防抖到期后的串行落盘任务
    devicePersistTimer = null; // 到期后清空定时器句柄
    void flushDevicePersist(0); // 启动新一轮带重试上限的串行写盘
  }, DEVICE_PERSIST_DEBOUNCE_MS); // 使用 250ms 防抖间隔
} // 结束 scheduleDevicePersist

async function flushDevicePersist(initialRetryCount: number): Promise<void> { // 串行执行设备级 save，支持冲突基底合并重放、同 revision 退避重试与卸载保底
  if (isWebPlatform()) { // Web 端安全守卫：绝不执行移动端异步持久化
    pendingDevicePatch = createEmptyPendingDevicePatch(); // 清理非 Web 增量缓存
    inFlightDevicePatch = null; // 清理在途增量
    awaitingReloadRetry = null; // 清理挂起重试上下文
    clearSameRevisionRetryTimer(); // 清理退避定时器
    devicePersistPausedAfterExhaustion = false; // 重置暂停标记
    exhaustedDeviceRevision = null; // 重置耗尽版本记录
    return; // 立即返回
  } // 结束 Web 守卫
  if (!hasHydratedFromDeviceSettings || inFlightDeviceSave || isEmptyPendingDevicePatch(pendingDevicePatch)) { // 未水合、已有在途写盘或无待写增量时直接退出
    return; // 直接退出
  } // 结束水合与并发守卫
  const initialEndpoint = getActiveDevicePersistenceEndpoint(); // 获取当前活跃写盘端点
  if (!initialEndpoint) { // P1-4：若已全部卸载则保留 pendingDevicePatch 等待下次挂载补写
    return; // 直接返回
  } // 结束端点检查
  const initialState = initialEndpoint.getState(); // 读取端点最新设置状态
  if (!initialState || initialState.status === "loading") { // 端点仍在加载时保留 pendingDevicePatch 等待 notifyUpdated 唤醒
    return; // 暂缓落盘
  } // 结束 loading 判定
  if (initialState.status === "error" || initialState.status === "invalid") { // 宿主设置处于异常/损坏态时静默降级为内存态不写盘
    awaitingReloadRetry = null; // 清理重试挂起
    clearSameRevisionRetryTimer(); // 清理退避定时器
    return; // 不抛异常安全退出
  } // 结束异常态降级

  inFlightDeviceSave = true; // 获取模块级串行写盘锁
  awaitingReloadRetry = null; // 进入正式执行后清除旧的挂起标记
  clearSameRevisionRetryTimer(); // 清除旧的退避定时器
  devicePersistPausedAfterExhaustion = false; // 开始新一轮写盘流程时解除旧暂停标记
  exhaustedDeviceRevision = null; // 清空旧耗尽版本记录
  const runGeneration = deviceSyncGeneration; // 捕获当前测试代数用于识别 reset 中断
  let retryCount = initialRetryCount; // 继承冲突/故障重试计数，严格限制跨挂起总重试次数

  try { // 全程捕获并确保 finally 释放串行锁与续调尾随变更
    while (runGeneration === deviceSyncGeneration) { // 仅在同一运行代内循环，测试重置后立即退出
      if (isEmptyPendingDevicePatch(pendingDevicePatch)) { // 无未确认增量时立即结束
        return; // 安全退出
      } // 结束空增量守卫
      const endpoint = getActiveDevicePersistenceEndpoint(); // 每轮重取活跃端点，兼容重试期间主端点卸载交接
      if (!endpoint) { // P1-4：所有端点已卸载时安全中止且严禁清空 pendingDevicePatch
        return; // 保留 pendingDevicePatch 供后续挂载补写
      } // 结束端点校验
      const startEndpoint = endpoint; // P1-4：保留发起本次保存的端点引用，用于在 save 成功后识别期间是否发生端点卸载或切换
      const settingsState = startEndpoint.getState(); // 读取发起本次写盘时的最新 SettingsState 快照
      if (!settingsState || settingsState.status === "loading") { // 若重新进入 loading 则暂停等待 notifyUpdated
        return; // 退出本轮
      } // 结束 loading 判定
      if (settingsState.status === "error" || settingsState.status === "invalid") { // 异常或无效态立即静默降级停止写盘
        return; // 安全退出
      } // 结束降级判定
      const revision = settingsState.revision; // 读取当前文档乐观锁版本号
      if (!revision) { // 防御性守卫：缺少 revision 时无法安全提交
        return; // 安全退出
      } // 结束 revision 守卫

      syncBaseWithEndpointStateIfNeeded(settingsState); // P1-2/P1-4：发车前若端点 revision 已推进则先以新磁盘文档为基底重放本地增量

      const batchPatch = pendingDevicePatch; // 拍下本轮即将提交的未确认增量作为 inFlightPatch
      inFlightDevicePatch = batchPatch; // 记录在途增量以便 save 失败或卸载时无损合回
      pendingDevicePatch = createEmptyPendingDevicePatch(); // 清空 pendingDevicePatch 以独立承接 await save 期间产生的新本地改动

      const snapshot = serializeDeviceUiState(currentState); // 序列化已完成基底合并的 11 字段完整设备快照
      let saved = false; // 标记本次 save 调用是否成功落盘
      let saveThrew = false; // 标记 save 是否意外抛错
      try { // 即使宿主声明 save 不抛错，仍做防御性捕获防止未捕获 Promise 拒绝
        saved = await settingsState.save(snapshot, revision); // 按当前 revision 提交整份 11 字段设备快照
      } catch { // 意外抛错时记录标志，交由下方统一回滚增量并安全降级
        saveThrew = true; // 标记本次调用抛错
      } // 结束 save 捕获

      if (runGeneration !== deviceSyncGeneration) { // 若在 await 期间发生测试重置，立即丢弃结果
        return; // 直接退出
      } // 结束代数校验

      if (saved) { // 保存成功：仅确认旧保存对应的在途增量，若期间发生端点卸载或切换则严禁误标新端点 revision 已同步
        inFlightDevicePatch = null; // 确认本批增量已落盘，释放 inFlightPatch 避免后续基底合并重复重放
        const currentEndpoint = getActiveDevicePersistenceEndpoint(); // 重新读取当前活跃端点，判断 await save 期间是否发生卸载或切换为新端点
        const postSuccessState = currentEndpoint?.getState(); // 读取当前活跃端点状态用于同步版本号或合并新端点磁盘基底
        if (currentEndpoint === startEndpoint) { // 仍是同一端点时沿用原逻辑，直接记录本次保存确认后的最新 revision
          lastSyncedDeviceRevision = // 记录已同步 revision，避免后续同版本重复合并
            postSuccessState?.status === "ready" && postSuccessState.revision // 优先采用宿主同步推进后的新 revision
              ? postSuccessState.revision // 记录新 revision
              : revision; // 若宿主异步推进则先记录本次确认 revision
        } else { // P1-4：保存期间旧端点已卸载或切换为新端点，严禁直接把新端点 revision 标为已同步
          lastSyncedDeviceRevision = null; // 先清零已同步版本，确保新端点的磁盘基底不会被跳过
          if (postSuccessState?.status === "ready") { // 若新端点已处于 ready 态则立即合入其实际 values 与待确认的 pendingDevicePatch
            syncBaseWithEndpointStateIfNeeded(postSuccessState); // 合并新端点实际 values 与 pendingDevicePatch 到 currentState 并广播，同时仅在合并完成后标记新端点 revision 已同步
          } // 若新端点仍在 loading 或暂无活跃端点，保持 lastSyncedDeviceRevision 为 null，待其就绪时由正常流程合并基底
        } // 结束保存成功后的端点一致性判定
        return; // 若 await save 期间产生了新本地改动，pendingDevicePatch 非空，将由 finally 续调下一轮串行写盘
      } // 结束保存成功分支

      // P1-2/P1-3/P1-4：save 返回 false 或抛错，将 inFlightPatch 无损合回 pendingDevicePatch（期间新本地改动覆盖旧在途改动）
      pendingDevicePatch = mergePendingDevicePatches(batchPatch, pendingDevicePatch); // 合并旧在途增量与期间新本地增量
      inFlightDevicePatch = null; // 释放已合回的在途快照

      const postSaveState = getActiveDevicePersistenceEndpoint()?.getState(); // 保存失败后检查当前是否仍有活跃端点
      if (!postSaveState) { // P1-4：最后一个入口在 await save 期间卸载，严禁清空 pendingDevicePatch
        awaitingReloadRetry = null; // 复位挂起上下文与重试计数，待新端点挂载重新起跑
        clearSameRevisionRetryTimer(); // 清理退避定时器
        return; // 保留 pendingDevicePatch 等待新端点挂载自动补写
      } // 结束无端点保底分支
      if (saveThrew || postSaveState.status === "error" || postSaveState.status === "invalid") { // 异常抛错或进入 error/invalid 态时停止本轮重试
        devicePersistPausedAfterExhaustion = true; // 暂停自动重试防止异常风暴
        exhaustedDeviceRevision = postSaveState.revision ?? revision; // 记录暂停时版本
        return; // 保留 pendingDevicePatch 且不抛错
      } // 结束异常态检查
      if (postSaveState.status === "loading") { // 若 await save 期间切换至仍在 loading 的端点，暂不调用 reload，保留 pendingDevicePatch 等待 ready 唤醒
        return; // 退出本轮，由后续 notifyUpdated 转为 ready 后合并基底并补写
      } // 结束 loading 暂缓检查

      if (retryCount >= MAX_CONFLICT_RETRIES) { // P1-3：重试次数耗尽（最多自动重试 2 次）时停止本轮自动重试，但保留 pendingDevicePatch
        devicePersistPausedAfterExhaustion = true; // 标记本轮自动重试已耗尽，阻断 finally 死循环续调
        exhaustedDeviceRevision = postSaveState.revision ?? revision; // 记录耗尽时版本防止 saveError 重渲染循环触发
        return; // 绝不抛错且不静默丢弃 pendingDevicePatch
      } // 结束重试上限判定

      if (postSaveState.status === "ready" && postSaveState.revision && postSaveState.revision !== revision) { // 若 await save 期间端点已切换或推进到新 revision，直接合并基底后重试
        retryCount += 1; // 消耗一次重试额度
        syncBaseWithEndpointStateIfNeeded(postSaveState); // 以新文档为基底重放合并后的 pendingDevicePatch
        continue; // 直接进入下一轮 save 重试
      } // 结束快速推进分支

      retryCount += 1; // 消耗一次冲突/故障重试额度
      let reloadThrew = false; // 标记 reload 是否意外抛错
      try { // 调用 reload 拉取最新磁盘版本与 revision
        await postSaveState.reload(); // 触发宿主重新加载设置文档
      } catch { // reload 异常时静默降级不抛未捕获错误
        reloadThrew = true; // 记录 reload 抛错标志
      } // 结束 reload 捕获

      if (runGeneration !== deviceSyncGeneration) { // 若在 reload 期间发生测试重置，立即中止
        return; // 直接退出
      } // 结束代数校验

      const afterReloadState = getActiveDevicePersistenceEndpoint()?.getState(); // 读取 reload 完成后的端点状态
      if (!afterReloadState) { // P1-4：最后一个入口在 await reload 期间卸载，严禁清空 pendingDevicePatch
        awaitingReloadRetry = null; // 复位挂起上下文，待新端点挂载后以新计数重跑
        clearSameRevisionRetryTimer(); // 清理退避定时器
        return; // 保留 pendingDevicePatch 等待新端点挂载自动补写
      } // 结束 reload 期间卸载保底分支
      if (reloadThrew || afterReloadState.status === "error" || afterReloadState.status === "invalid") { // 重载失败或进入异常/无效态时停止本轮重试
        devicePersistPausedAfterExhaustion = true; // 暂停自动重试防止异常风暴
        exhaustedDeviceRevision = afterReloadState.revision ?? revision; // 记录暂停时版本
        return; // 保留 pendingDevicePatch 且不抛错
      } // 结束重载后状态检查

      if (afterReloadState.status === "ready" && afterReloadState.revision && afterReloadState.revision !== revision) { // P1-2：reload 同步返回新 revision，立即以新文档为基底重放本地增量
        syncBaseWithEndpointStateIfNeeded(afterReloadState); // 同步合并 r2 磁盘文档与 pendingDevicePatch 并更新内存态
        continue; // 立即用合并后的最新文档与新 revision 发起重试保存
      } // 结束同步新 revision 分支

      // P1-3：status 为 loading 或 reload 返回同一 revision（可能是 React 异步提交新 revision，也可能是临时 I/O 故障）
      awaitingReloadRetry = { // 记录挂起恢复所需的失败前版本与已用重试次数
        prevRevision: revision, // 待对比的失败前版本号
        retryCount, // 透传已消耗的重试计数确保有界
      }; // 结束挂起对象构造
      if (afterReloadState.status === "ready" && afterReloadState.revision === revision) { // 已是 ready 且版本未变时启动短退避重试，避免临时写失败后永久停等
        scheduleSameRevisionRetry(); // 启动短退避定时器（若期间收到新 revision 的 notifyUpdated 将提前取消并立即重放）
      } // 结束同 revision 短退避分支
      return; // 释放串行锁等待新 revision 通知或短退避定时器唤醒
    } // 结束重试循环
  } finally { // 无论成功、挂起还是降级均释放串行互斥锁
    if (runGeneration === deviceSyncGeneration) { // 仅在未被测试重置中断时更新模块锁
      inFlightDeviceSave = false; // 释放串行写盘锁
      inFlightDevicePatch = null; // 防御性清空在途引用（异常退出前已全部合回）
      if ( // 仅当存在未确认增量、未处于挂起等待态且未因上限耗尽暂停时续调下一轮防抖写盘
        !isEmptyPendingDevicePatch(pendingDevicePatch) && // 存在在途期间新产生的待写增量
        !awaitingReloadRetry && // 当前未在等待 reload 结果或短退避重试
        !devicePersistPausedAfterExhaustion // 未达到重试上限暂停态
      ) { // 满足续调条件
        scheduleDevicePersist(); // 触发尾随变更防抖调度
      } // 结束尾随变更续调
    } // 结束代数守卫
  } // 结束 finally
} // 结束 flushDevicePersist

function handleDevicePersistenceUpdated(): void { // 当桥接层观测到 SettingsState 状态或 revision 更新时推进调度器
  if (isWebPlatform() || !hasHydratedFromDeviceSettings || inFlightDeviceSave) { // Web 端、未水合或正在写盘时无需额外干预
    return; // 直接返回
  } // 结束前置守卫
  const state = getActiveDevicePersistenceEndpoint()?.getState(); // 读取当前活跃端点状态
  if (!state) { // 无活跃端点时忽略（保留 pendingDevicePatch）
    return; // 直接返回
  } // 结束空端点判断
  if (state.status === "error" || state.status === "invalid") { // 端点进入错误/无效态时停止定时器与挂起等待，但不丢弃 pendingDevicePatch
    awaitingReloadRetry = null; // 清除挂起重试
    clearSameRevisionRetryTimer(); // 取消短退避定时器
    clearDevicePersistTimer(); // 取消任何未触发防抖定时器
    return; // 安全退出
  } // 结束降级分支
  if (state.status !== "ready") { // 仍在 loading 时继续等待
    return; // 暂不处理
  } // 结束 loading 判定
  if (awaitingReloadRetry) { // 若正处于 reload 后的挂起等待态，区分新 revision 立即重放与同 revision 短退避重试
    if (state.revision && state.revision !== awaitingReloadRetry.prevRevision) { // P1-2/P1-3：确认拿到了更新后的 revision，取消退避定时器并立即合并重放
      const nextRetryCount = awaitingReloadRetry.retryCount; // 取出已用重试次数
      awaitingReloadRetry = null; // 清空挂起状态避免重复唤醒
      clearSameRevisionRetryTimer(); // 提前取消同 revision 短退避定时器
      syncBaseWithEndpointStateIfNeeded(state); // 以最新磁盘文档为基底重放未确认本地增量并同步更新内存态
      void flushDevicePersist(nextRetryCount); // 立即重放合并后的快照完成冲突恢复
      return; // 完成冲突恢复触发
    } // 结束新 revision 判定
    if (state.revision === awaitingReloadRetry.prevRevision && sameRevisionRetryTimer === null) { // P1-3：从 loading 回到 ready 且仍是同一 revision 时启动短退避有界重试
      scheduleSameRevisionRetry(); // 启动同 revision 短退避重试
    } // 结束同 revision ready 补偿分支
    return; // 挂起期间不走常规防抖分支
  } // 结束冲突挂起恢复分支
  if (isEmptyPendingDevicePatch(pendingDevicePatch)) { // 无未确认本地增量时无需写盘
    return; // 直接返回
  } // 结束空增量检查
  if (devicePersistPausedAfterExhaustion) { // 若此前因上限耗尽暂停，仅当观测到新 revision 时才解除暂停恢复调度
    if (!state.revision || state.revision === exhaustedDeviceRevision) { // 同版本下保持暂停，防止 saveError 重渲染触发死循环
      return; // 继续保持暂停
    } // 结束同版本拦截
    devicePersistPausedAfterExhaustion = false; // 新 revision 到达说明磁盘状态已更新，解除暂停
    exhaustedDeviceRevision = null; // 清空耗尽版本记录
  } // 结束耗尽恢复判断
  syncBaseWithEndpointStateIfNeeded(state); // P1-4：若就绪端点携带未合并的新 revision，先以磁盘文档为基底重放 pendingDevicePatch
  if (!devicePersistTimer) { // 若之前因 loading 或卸载暂缓落盘且尚无活动定时器，现在恢复防抖调度
    scheduleDevicePersist(); // 启动防抖落盘
  } // 结束待写唤醒
} // 结束 handleDevicePersistenceUpdated

/**
 * 注册移动端设备级 UI Store 持久化执行端点（支持多入口挂载去重与主端点卸载自动交接）。
 * 原因：Sidebar / ChangesPanel / CreateWorkspaceScreen 三个顶层入口可能同时挂载，需在模块级收敛为单一写盘者。
 * 影响范围：`client/store/use-device-ui-store-sync.ts` 与 `tests/device-ui-store-sync.test.ts`。
 */
export function bindDeviceUiStorePersistence(endpoint: DeviceUiPersistenceEndpoint): DeviceUiPersistenceBinding { // 导出端点注册函数
  const id = nextDeviceEndpointId++; // 分配本挂载实例唯一 ID
  devicePersistenceEndpoints.push({ id, endpoint }); // 加入已挂载端点队列
  if (activeDeviceEndpointId === null) { // 首个注册端点（或全部卸载后重挂载的新端点）自动获得唯一写盘权
    activeDeviceEndpointId = id; // 锁定当前活跃端点
  } // 结束首端点锁定
  if (!isWebPlatform() && hasHydratedFromDeviceSettings && !isEmptyPendingDevicePatch(pendingDevicePatch)) { // P1-4：挂载新端点且存在未确认增量时恢复写盘调度
    devicePersistPausedAfterExhaustion = false; // 新端点挂载时复位历史重试耗尽暂停状态
    exhaustedDeviceRevision = null; // 清空历史耗尽版本记录
    if (!inFlightDeviceSave) { // 仅当当前无在途写盘时立即检查基底合并与调度补写
      const activeState = getActiveDevicePersistenceEndpoint()?.getState(); // 读取当前活跃端点状态
      if (activeState?.status === "ready") { // 新端点已就绪时先按需基于新 revision 合并基底再调度补写
        syncBaseWithEndpointStateIfNeeded(activeState); // 避免以旧内存快照覆写磁盘最新偏好
        if (!devicePersistTimer && !awaitingReloadRetry) { // 尚无待执行定时任务时启动补写调度
          scheduleDevicePersist(); // 触发防抖补写
        } // 结束定时器检查
      } // 结束 ready 态检查
    } // 结束非在途检查
  } // 结束待写补调度
  let disposed = false; // 幂等卸载保护标记，防止重复调用 dispose 误伤其他端点
  return { // 返回端点生命周期控制句柄
    notifyUpdated: () => { // 桥接层渲染后通知状态更新
      if (disposed) return; // 已卸载端点忽略通知
      handleDevicePersistenceUpdated(); // 唤醒调度器处理 ready/revision 更新
    }, // 结束 notifyUpdated
    dispose: () => { // 端点卸载清理与写盘权交接
      if (disposed) return; // 重复释放幂等短路
      disposed = true; // 标记已释放
      const index = devicePersistenceEndpoints.findIndex((item) => item.id === id); // 查找当前端点索引
      if (index !== -1) { // 从活跃队列移除当前端点
        devicePersistenceEndpoints.splice(index, 1); // 删除已卸载端点
      } // 结束移除
      if (activeDeviceEndpointId === id) { // 若卸载的是当前唯一活跃写盘者，必须立刻交接给剩余端点
        activeDeviceEndpointId = null; // 释放原活跃锁
        const nextActive = getActiveDevicePersistenceEndpoint(); // 挑选剩余端点接管写盘权
        awaitingReloadRetry = null; // 清除绑定于旧端点的挂起重试上下文
        clearSameRevisionRetryTimer(); // 取消绑定于旧端点的同 revision 短退避定时器
        if (!nextActive) { // P1-4：全部入口卸载后清理定时器避免泄漏，但严禁清空 pendingDevicePatch
          clearDevicePersistTimer(); // 清除挂起防抖定时器
        } else if (!isWebPlatform() && hasHydratedFromDeviceSettings && !isEmptyPendingDevicePatch(pendingDevicePatch)) { // 有新端点接管且存在未落盘增量时交接补写
          devicePersistPausedAfterExhaustion = false; // 新端点接管时复位重试耗尽暂停态
          exhaustedDeviceRevision = null; // 清空耗尽版本记录
          if (!inFlightDeviceSave) { // 无在途写盘时立即按需同步基底并调度
            const nextState = nextActive.getState(); // 读取接管端点最新状态
            if (nextState?.status === "ready") { // 接管端点已就绪时先合并最新基底再写盘
              syncBaseWithEndpointStateIfNeeded(nextState); // 防止旧快照覆写新端点磁盘偏好
              if (!devicePersistTimer) { // 尚无活动防抖定时器时发起调度
                scheduleDevicePersist(); // 交给新活跃端点落盘
              } // 结束定时器检查
            } // 结束 ready 态检查
          } // 结束非在途检查
        } // 结束交接判定
      } // 结束活跃端点交接
    }, // 结束 dispose
  }; // 结束绑定句柄返回
} // 结束 bindDeviceUiStorePersistence

/**
 * 使用移动端设备级 Settings 文档水合 UI Store（仅非 Web 端生效；按键/按字段重放 `pendingDevicePatch` 且不改写 `hostHeaderNavCollapsed`）。
 * 原因：冷启动异步读取 AsyncStorage 完成时，需恢复全部 11 个持久化字段，同时按键保留水合前用户抢先修改与磁盘同 Map 其他键。
 * 业务背景：严禁触发 `writeLocalJson` 或无增量回写造成保存死循环；若水合前存在未确认增量，则以磁盘为基底重放后自动补写一次落盘。
 * 影响范围：`client/store/use-device-ui-store-sync.ts` 与 `tests/device-ui-store-sync.test.ts`。
 */
export function hydrateUiStoreFromDeviceSettings(values: unknown): void { // 导出非 Web 设备级水合入口
  if (isWebPlatform()) { // Web 端严禁被设备级异步存储覆盖，保证 localStorage 同步权威与零退化
    return; // Web 端直接无操作返回
  } // 结束 Web 守卫
  const hadPendingPatch = !isEmptyPendingDevicePatch(pendingDevicePatch); // 记录水合前是否存在用户抢先修改的未确认增量
  const nextState = applyPendingDevicePatchToBase( // P1-1：以清洗后的磁盘文档为基底，仅按键/按字段重放 pendingDevicePatch 并保留 Phase 2 内存批注
    values, // 磁盘持久化文档基底
    pendingDevicePatch, // 水合前用户抢先执行的精确增量（保留而不清空，供后续若遇冲突时继续无损重放）
    currentState.hostHeaderNavCollapsed, // 显式保持 Web 专属宿主导航折叠态原样不动
    currentState.sidebarSortMode, // 首次水合时保留内存排序值。
    currentState.sidebarSortDefaultMigrated, // 改动原因：首次水合时同步保留排序迁移标记；业务背景：SSF-001；影响范围：hydrateUiStoreFromDeviceSettings
    currentState.reviewCommentsByWorkspace, // 合并保留 Phase 2：保留内存态行级批注集合不被设备水合覆写
    currentState.storageDegraded, // 合并保留 Phase 2：保留当前内存态存储降级标记
  ); // 完成基底合并快照构造
  hasHydratedFromDeviceSettings = true; // 标记首次设备水合已完成，后续用户修改可正常防抖写盘
  const activeState = getActiveDevicePersistenceEndpoint()?.getState(); // 读取当前活跃端点以记录首次水合对应的 revision 基线
  lastSyncedDeviceRevision = activeState?.status === "ready" && activeState.revision ? activeState.revision : null; // 锁定当前磁盘版本基线
  currentState = nextState; // 提交合并后的内存快照（严禁调用 writeLocalJson）
  emitChange(); // 通知所有 React 订阅者以恢复后的偏好重渲染
  if (hadPendingPatch) { // 仅当水合前存在用户抢先修改时，触发一次补写调度将合并后的完整最新状态落盘
    devicePersistPausedAfterExhaustion = false; // 确保水合补写不受旧暂停态影响
    exhaustedDeviceRevision = null; // 清空耗尽版本记录
    awaitingReloadRetry = null; // 清理可能残留的旧挂起上下文
    clearSameRevisionRetryTimer(); // 清理旧退避定时器
    scheduleDevicePersist(); // 调度一次防抖持久化写盘（无增量时不触发，彻底杜绝保存死循环）
  } // 结束抢先修改补写分支
} // 结束 hydrateUiStoreFromDeviceSettings

/**
 * 单测专用：彻底重置设备级异步持久化调度器、定时器、未确认增量与已注册端点，防止跨用例状态或定时器泄漏。
 */
export function resetDeviceUiStoreSyncForTest(): void { // 导出设备同步测试清理函数
  deviceSyncGeneration += 1; // 推进运行代数使任何遗留在途 Promise 立即失效
  clearDevicePersistTimer(); // 清理所有挂起的防抖定时器
  clearSameRevisionRetryTimer(); // 清理所有挂起的同 revision 退避定时器
  hasHydratedFromDeviceSettings = false; // 恢复未水合初始状态
  pendingDevicePatch = createEmptyPendingDevicePatch(); // 清空未确认本地增量
  inFlightDevicePatch = null; // 清空在途增量快照
  lastSyncedDeviceRevision = null; // 清空已同步版本号记录
  devicePersistenceEndpoints.length = 0; // 清空全部已注册持久化端点
  activeDeviceEndpointId = null; // 释放活跃端点占用
  inFlightDeviceSave = false; // 重置在途互斥锁
  awaitingReloadRetry = null; // 清空冲突重载挂起上下文
  devicePersistPausedAfterExhaustion = false; // 重置重试上限暂停标记
  exhaustedDeviceRevision = null; // 重置耗尽版本号记录
} // 结束 resetDeviceUiStoreSyncForTest

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

function ensureStorageSubscription(): void {
  if (unsubscribeStorage || listeners.size === 0) return;
  unsubscribeStorage = subscribeLocalStorage(UI_STORE_STORAGE_KEY, () => {
    const external = loadStateFromStorage(); // 读取其他标签页落盘的最新外部快照
    // 改动原因：降级期间收到跨标签页 storage 事件时同时保护本地待写批注与待写排序偏好（pendingSortPreference）；业务背景：DEC-SSF001-01 + P1-04 禁止外部事件覆盖本地未落盘排序选择并保持 storageDegraded=true；影响范围：ensureStorageSubscription
    if (currentState.storageDegraded || pendingSortPreference !== null) { // 处于存储降级或存在待提交排序偏好时绝不被外部快照直接覆盖或提前清零降级态
      const mergedBase = hasPendingCommentChanges() // 先按既有机制合并待写批注差集
        ? mergeExternalStateWithPendingComments(external) // 有待写批注时合并保留本地草稿（含超限 201+ 条内存保留）并维持 storageDegraded=true
        : { ...external, storageDegraded: true }; // 无待写批注时同步其余外部变更并维持降级标记
      currentState = pendingSortPreference // 若存在写失败保留的排序偏好，则优先恢复该偏好与迁移标记
        ? {
            ...mergedBase,
            sidebarSortMode: pendingSortPreference.mode, // 保留本地尚未落盘的排序选择
            sidebarSortDefaultMigrated: pendingSortPreference.migrated, // 保留已迁移标记 true
            storageDegraded: true, // 真实落盘成功前维持降级状态
          }
        : mergedBase; // 无待写排序时直接采用合并结果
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

function updateState(
  updater: (prev: UiStoreState) => UiStoreState,
  options?: { readonly sortIntent?: SidebarSortMode }, // 改动原因：标记显式排序更新意图以维护 pendingSortPreference 台账；业务背景：DEC-SSF001-01；影响范围：updateState 与 setSidebarSortMode
): boolean { // 合并整合：保留 Phase 2 无损落盘校验/降级台账与 boolean 返回值，同时保留本地非 Web 端 11 字段防抖设备持久化调度
  const prev = currentState; // 记录更新前状态供未落盘批注差集与设备字段差异提取复用
  let next = updater(prev); // 计算下一状态快照
  if (next === prev) return !prev.storageDegraded; // 未变更时幂等短路并返回当前持久化健康态
  if (options?.sortIntent === undefined) { // 改动原因：非排序写入前协调 pendingSortPreference 与跨标签已提交排序；业务背景：DEC-SSF001-01；影响范围：updateState
    if (pendingSortPreference !== null) { // 降级待写排序优先保留并随本次普通写一并尝试落盘
      if (
        next.sidebarSortMode !== pendingSortPreference.mode ||
        next.sidebarSortDefaultMigrated !== pendingSortPreference.migrated
      ) {
        next = {
          ...next,
          sidebarSortMode: pendingSortPreference.mode, // 保持待提交排序偏好不被旧状态冲掉
          sidebarSortDefaultMigrated: pendingSortPreference.migrated, // 保持已迁移标记
        };
      }
    } else if (
      isWebPlatform() && // 仅 Web 端从 localStorage 读取最新已提交快照（非 Web 端保留内存排序）
      next.sidebarSortMode === prev.sidebarSortMode && // 本次更新未主动修改排序模式
      next.sidebarSortDefaultMigrated === prev.sidebarSortDefaultMigrated // 本次更新未修改迁移标记
    ) {
      const rawDisk = readLocalJson(UI_STORE_STORAGE_KEY, null as unknown); // 写前只读核对磁盘最新快照，保护另一标签页已提交的排序选择
      if (isPlainRecord(rawDisk)) {
        // 升级过渡期兼容：已迁移快照全量采信；未刷新的旧标签页无迁移标记但显式写有合法非 "default" 排序枚举时同样采信，仅拦截无标记 "default"/缺失/非法值
        const hasMigratedFlag = rawDisk.sidebarSortDefaultMigrated === true;
        const hasExplicitNonDefaultSort =
          isValidSidebarSortMode(rawDisk.sidebarSortMode) && rawDisk.sidebarSortMode !== "default";
        if (hasMigratedFlag || hasExplicitNonDefaultSort) {
          const diskSort = sanitizeSidebarSortMode(rawDisk.sidebarSortMode); // 清洗磁盘最新排序枚举
          if (diskSort !== next.sidebarSortMode || next.sidebarSortDefaultMigrated !== true) { // 若磁盘排序与本页不同则先合并再写盘
            next = {
              ...next,
              sidebarSortMode: diskSort, // 合并保住另一标签页或未刷新旧标签最新合法排序
              sidebarSortDefaultMigrated: true, // 合并保住迁移标记
            };
          }
        }
      }
    }
  } // 结束写前排序合并保护
  // 合并保留 Phase 2（P1-04）：若任一工作区批注超过 200 条硬上限，保持内存完整与降级态，严禁截断写入
  const overflowed = hasOverflowedCommentWorkspace(next.reviewCommentsByWorkspace); // 检测是否存在超过 200 条无法无损重载的工作区
  const persisted = overflowed
    ? false // 超限冲突期间严禁把会被截断的状态视作成功持久化
    : writeLocalJson(UI_STORE_STORAGE_KEY, toPersistedState(next)); // Web 端写入剥离 storageDegraded 的快照（非 Web 端内部自动 no-op 并返回 true）
  if (persisted) { // 完整无损落盘成功后清空未落盘批注与排序台账并允许清零降级态
    clearPendingCommentChanges(); // 清空降级待写批注集合
    pendingSortPreference = null; // 改动原因：真实写盘成功后清空待写排序台账；业务背景：DEC-SSF001-01；影响范围：updateState
  } else { // 写入失败或超限冲突：增量记录批注差集与待提交排序偏好抵御跨标签页覆盖
    recordPendingCommentDiff(prev.reviewCommentsByWorkspace, next.reviewCommentsByWorkspace); // 累积未落盘批注变更
    if (options?.sortIntent !== undefined) { // 改动原因：显式切换排序写盘失败时在内存保留待提交偏好；业务背景：DEC-SSF001-01；影响范围：updateState
      pendingSortPreference = { mode: options.sortIntent, migrated: true }; // 记录最新待提交排序偏好以支持同值重试与后续普通写落盘
    }
  } // 结束台账维护
  const nextDegraded = !persisted; // 失败或超限维持 true，仅完整无损落盘成功后清零 false
  currentState =
    next.storageDegraded === nextDegraded
      ? next // 降级态无变化复用对象
      : { ...next, storageDegraded: nextDegraded }; // 同步刷新内存态 storageDegraded 驱动面板横幅显隐
  if (!isWebPlatform()) { // 合并保留本地未提交：非 Web 端将 11 个设备持久化字段差异折叠写入 pendingDevicePatch（自动忽略 hostHeaderNavCollapsed）
    const hasDeviceFieldChange = recordDeviceStateDiffIntoPatch(pendingDevicePatch, prev, currentState); // 计算 prev->currentState 键级/字段级增量并合并进待写补丁
    if (hasDeviceFieldChange) { // 仅当设备字段实际变更时解除暂停态并调度 250ms 防抖写盘
      devicePersistPausedAfterExhaustion = false; // 新本地改动启动全新写盘周期，解除历史上限耗尽暂停态
      exhaustedDeviceRevision = null; // 清空历史耗尽版本号记录
      awaitingReloadRetry = null; // 新的用户操作开始全新写盘周期，清理旧冲突挂起
      clearSameRevisionRetryTimer(); // 取消旧周期的同 revision 退避定时器
      scheduleDevicePersist(); // 触发 250ms 防抖合批调度（未水合前内部自动暂缓等待水合合并）
    } // 结束设备字段调度分支
  } // 结束非 Web 设备持久化分支
  emitChange(); // 通知全部订阅组件刷新
  return persisted; // 返回本次是否真实完整无损落盘（供 Phase 2 批注写动作回传 persisted）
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
 * 显式展开指定多仓工作区（若当前本就展开则幂等 no-op 不写存储也不通知订阅者）。
 * 原因：在折叠状态的多仓工作区顶行点击 `+` 创建聚合根会话后，需自动展开该工作区让新建会话立即可见。
 * 业务背景：与 `expandMultiRepo` 保持一致的幂等语义，不干扰其他工作区折叠态。
 * 影响范围：`MultiRepoSidebar.tsx` 聚合根创建成功回调与 `ui-store.test.ts`。
 */
export function expandMultiWorkspace(workspaceId: string): void { // 显式展开指定多仓工作区
  if (!workspaceId) return; // 空工作区键安全忽略
  updateState((prev) => { // 走统一持久化与广播通道
    if (!Object.prototype.hasOwnProperty.call(prev.collapsedMultiWorkspaces, workspaceId)) { // 本就处于展开态时直接短路
      return prev; // 返回原引用避免多余写入和重渲染
    } // 结束幂等短路判断
    const next: Record<string, true> = { ...prev.collapsedMultiWorkspaces }; // 浅拷贝剩余工作区折叠表
    delete next[workspaceId]; // 移除当前工作区的折叠标记恢复展开
    return { // 构造新状态快照
      ...prev, // 保留其余 UI 状态
      collapsedMultiWorkspaces: next, // 写入更新后的折叠映射
    };
  }); // 完成提交
} // 结束 expandMultiWorkspace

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

/**
 * 计算侧边栏父节点（父会话或嵌套父工作区）在渲染期的有效展开态。
 * 优先级：搜索临时展开 > 用户显式折叠（压制运行中自动展开） > 运行中自动展开 || 用户显式展开。
 */
export function isSidebarNodeExpanded({
  key,
  hasRunningDescendant,
  explicitExpandedMap,
  explicitCollapsedMap,
  tempExpandedKeys,
}: {
  readonly key: string;
  readonly hasRunningDescendant: boolean;
  readonly explicitExpandedMap: Readonly<Record<string, true>>;
  readonly explicitCollapsedMap: Readonly<Record<string, true>>;
  readonly tempExpandedKeys?: ReadonlySet<string>;
}): boolean {
  if (tempExpandedKeys?.has(key)) {
    return true;
  }
  if (Boolean(explicitCollapsedMap[key])) {
    return false;
  }
  return hasRunningDescendant || Boolean(explicitExpandedMap[key]);
}

function setFlagKey(record: Readonly<Record<string, true>>, key: string): Record<string, true> {
  if (record[key]) return { ...record };
  return { ...record, [key]: true };
}

function deleteFlagKey(record: Readonly<Record<string, true>>, key: string): Record<string, true> {
  if (!record[key]) return { ...record };
  const next = { ...record };
  delete next[key];
  return next;
}

export function toggleParentAgent(parentAgentId: string, currentEffectiveExpanded?: boolean): void {
  if (!parentAgentId) return;
  updateState((prev) => {
    if (currentEffectiveExpanded === true) {
      return {
        ...prev,
        expandedParentAgents: deleteFlagKey(prev.expandedParentAgents, parentAgentId),
        collapsedParentAgents: setFlagKey(prev.collapsedParentAgents, parentAgentId),
      };
    }
    if (currentEffectiveExpanded === false) {
      return {
        ...prev,
        expandedParentAgents: setFlagKey(prev.expandedParentAgents, parentAgentId),
        collapsedParentAgents: deleteFlagKey(prev.collapsedParentAgents, parentAgentId),
      };
    }
    const nextExpanded = toggleFlagRecord(prev.expandedParentAgents, parentAgentId);
    return {
      ...prev,
      expandedParentAgents: nextExpanded,
      collapsedParentAgents: nextExpanded[parentAgentId]
        ? deleteFlagKey(prev.collapsedParentAgents, parentAgentId)
        : prev.collapsedParentAgents,
    };
  });
}

/**
 * 切换嵌套父工作区（D2）的展开/折叠偏好；支持传入当前有效展开态以压制运行中自动展开。
 */
export function toggleParentWorkspace(workspaceKey: string, currentEffectiveExpanded?: boolean): void {
  if (!workspaceKey) return;
  updateState((prev) => {
    if (currentEffectiveExpanded === true) {
      return {
        ...prev,
        expandedParentWorkspaces: deleteFlagKey(prev.expandedParentWorkspaces, workspaceKey),
        collapsedParentWorkspaces: setFlagKey(prev.collapsedParentWorkspaces, workspaceKey),
      };
    }
    if (currentEffectiveExpanded === false) {
      return {
        ...prev,
        expandedParentWorkspaces: setFlagKey(prev.expandedParentWorkspaces, workspaceKey),
        collapsedParentWorkspaces: deleteFlagKey(prev.collapsedParentWorkspaces, workspaceKey),
      };
    }
    const nextExpanded = toggleFlagRecord(prev.expandedParentWorkspaces, workspaceKey);
    return {
      ...prev,
      expandedParentWorkspaces: nextExpanded,
      collapsedParentWorkspaces: nextExpanded[workspaceKey]
        ? deleteFlagKey(prev.collapsedParentWorkspaces, workspaceKey)
        : prev.collapsedParentWorkspaces,
    };
  });
}

/**
 * 一键全部折叠所有父会话与嵌套父工作区；对当前含运行中后代的节点写入显式折叠表以防弹回。
 */
export function collapseAllSubAgents(
  runningParentAgentKeys: readonly string[] = [],
  runningParentWorkspaceKeys: readonly string[] = [],
): void {
  updateState((prev) => {
    const nextCollapsedAgents: Record<string, true> = { ...prev.collapsedParentAgents };
    let addedCollapsedAgent = false;
    for (const key of runningParentAgentKeys) {
      if (key && !nextCollapsedAgents[key]) {
        nextCollapsedAgents[key] = true;
        addedCollapsedAgent = true;
      }
    }
    const nextCollapsedWorkspaces: Record<string, true> = { ...prev.collapsedParentWorkspaces };
    let addedCollapsedWorkspace = false;
    for (const key of runningParentWorkspaceKeys) {
      if (key && !nextCollapsedWorkspaces[key]) {
        nextCollapsedWorkspaces[key] = true;
        addedCollapsedWorkspace = true;
      }
    }
    if (
      Object.keys(prev.expandedParentAgents).length === 0 &&
      Object.keys(prev.expandedParentWorkspaces).length === 0 &&
      !addedCollapsedAgent &&
      !addedCollapsedWorkspace
    ) {
      return prev;
    }
    return {
      ...prev,
      expandedParentAgents: {},
      expandedParentWorkspaces: {},
      collapsedParentAgents: nextCollapsedAgents,
      collapsedParentWorkspaces: nextCollapsedWorkspaces,
    };
  });
}

/**
 * 一键展开指定的全部父会话与嵌套父工作区，并清空显式折叠压制记录。
 */
export function expandAllSubAgents(
  parentAgentIds: readonly string[],
  parentWorkspaceKeys: readonly string[] = [],
): void {
  const nextExpanded: Record<string, true> = {};
  for (const id of parentAgentIds) {
    if (id) {
      nextExpanded[id] = true;
    }
  }
  const nextExpandedWorkspaces: Record<string, true> = {};
  for (const wsKey of parentWorkspaceKeys) {
    if (wsKey) {
      nextExpandedWorkspaces[wsKey] = true;
    }
  }
  updateState((prev) => ({
    ...prev,
    expandedParentAgents: nextExpanded,
    expandedParentWorkspaces: nextExpandedWorkspaces,
    collapsedParentAgents: {},
    collapsedParentWorkspaces: {},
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
 * MRS-001 (DEC-MRS001-07 / 衔接 MRP2-001 @ 39f3610)：移除工作区内指定子仓后，原子清理对应局部 UI 状态。
 * 改动原因：避免已删子仓在 collapsedMultiRepos、focusedRepoByWorkspace 与 reviewCommentsByWorkspace 中残留孤立键导致焦点/批注异常。
 * 业务背景：覆盖 TC-MRS001-03 与 Phase 2 行级批注清理，走统一 updateState 保证与 storageDegraded/pendingCommentChanges 降级合并 100% 一致。
 * 影响范围：ui-store.ts、DetachRepoConfirmModal.tsx 及 MultiRepoChangesPanel.tsx。
 */
export function cleanupDetachedRepoUiState( // 导出移除子仓后的局部 UI 状态清理动作
  workspaceKey: string, // Host-qualified 工作区键（`${hostId}:${workspaceId}`）
  removedRepoId: string, // 已被移除的目标子仓 ID
  remainingRepoIds?: readonly string[], // 可选剩余子仓 ID 列表，用于回退聚焦首剩余仓
): void { // 无返回值，通过 updateState 通知订阅方
  const normalizedWorkspaceKey = workspaceKey.trim(); // 规范化工作区键
  const normalizedRemovedId = removedRepoId.trim(); // 规范化待删子仓 ID
  if (!normalizedWorkspaceKey || !normalizedRemovedId) return; // 空键安全短路

  const collapseKey = `${normalizedWorkspaceKey}:${normalizedRemovedId}`; // 拼装子仓折叠态复合键
  const fallbackRepoId = // 解析首个合法且不同于已删仓的剩余子仓 ID 作为回退焦点
    (remainingRepoIds ?? []) // 缺省视为无剩余仓
      .map((id) => id.trim()) // 裁剪空白
      .find((id) => Boolean(id) && id !== normalizedRemovedId) ?? null; // 取首剩余仓或 null

  updateState((prev) => { // 复用统一 updateState 触发持久化及降级 pendingCommentChanges 差集追踪
    let changed = false; // 追踪是否发生实际状态变更，无变更时短路不写盘

    // 1) 清理目标子仓折叠黑名单键，严禁影响兄弟仓与其他工作区键
    let nextCollapsed = prev.collapsedMultiRepos; // 默认复用原折叠映射引用
    if (Object.prototype.hasOwnProperty.call(prev.collapsedMultiRepos, collapseKey)) { // 命中待删子仓折叠键
      const copy = { ...prev.collapsedMultiRepos }; // 浅拷贝折叠映射
      delete copy[collapseKey]; // 删除目标子仓折叠键
      nextCollapsed = copy; // 切换新映射引用
      changed = true; // 标记发生变更
    } // 结束折叠键清理

    // 2) 若当前聚焦恰好命中已删子仓，则回退至首剩余仓或删除工作区聚焦键
    let nextFocused = prev.focusedRepoByWorkspace; // 默认复用原聚焦映射引用
    if (prev.focusedRepoByWorkspace[normalizedWorkspaceKey] === normalizedRemovedId) { // 仅当当前聚焦正是已删仓时调整
      const copy = { ...prev.focusedRepoByWorkspace }; // 浅拷贝聚焦映射
      if (fallbackRepoId) { // 存在剩余子仓时回退聚焦首剩余仓
        copy[normalizedWorkspaceKey] = fallbackRepoId; // 写入回退子仓 ID
      } else { // 无剩余子仓时移除空聚焦键
        delete copy[normalizedWorkspaceKey]; // 删除工作区聚焦键
      } // 结束回退分支
      nextFocused = copy; // 切换新映射引用
      changed = true; // 标记发生变更
    } // 结束聚焦清理

    // 3) 衔接 MRP2-001：同步清除目标工作区内已删仓的全部行级 Review 批注，保留兄弟仓与其他工作区
    let nextComments = prev.reviewCommentsByWorkspace; // 默认复用原批注映射引用
    const prevWsComments = prev.reviewCommentsByWorkspace[normalizedWorkspaceKey]; // 读取当前工作区批注列表
    if (prevWsComments && prevWsComments.length > 0) { // 仅当目标工作区存在批注时检查过滤
      const keptComments = prevWsComments.filter((item) => item.repoId !== normalizedRemovedId); // 仅剔除 repoId 命中已删仓的批注
      if (keptComments.length !== prevWsComments.length) { // 确有批注被剔除时才写回
        const copy = { ...prev.reviewCommentsByWorkspace }; // 浅拷贝工作区批注映射
        if (keptComments.length === 0) { // 若该工作区已无剩余批注则删除工作区空键
          delete copy[normalizedWorkspaceKey]; // 移除空键保持存储精简
        } else { // 仍有兄弟仓批注时原样保留
          copy[normalizedWorkspaceKey] = keptComments; // 写回兄弟仓剩余批注
        } // 结束空列表判断
        nextComments = copy; // 切换新批注映射引用
        changed = true; // 标记发生变更
      } // 结束过滤命中判断
    } // 结束行级批注清理

    if (!changed) return prev; // 三项均无变化时短路返回 prev，避免冗余写盘与通知
    return { // 返回原子更新后的完整状态快照
      ...prev, // 保留其余 UI 状态字段
      collapsedMultiRepos: nextCollapsed, // 写回清理后的折叠映射
      focusedRepoByWorkspace: nextFocused, // 写回回退后的聚焦映射
      reviewCommentsByWorkspace: nextComments, // 写回清理后的工作区批注映射
    }; // 结束快照构造
  }); // 结束 updateState 调用
} // 结束 cleanupDetachedRepoUiState

/**
 * 改动原因：MRS-001 F2 P1-06 新增工作区成员权威清单对账清理动作，闭环跨端/Agent 移除非聚焦子仓后的批注与折叠态残留。
 * 业务背景：当 MultiRepoChangesPanel 未打开或用户焦点仍在兄弟仓 A 时，另一端或 Agent 移除子仓 B 后仅会刷新 MULTI_REPO_WORKSPACES_QUERY_KEY；
 * 通过统一 updateState 一次性移除该工作区下所有不在权威非空 activeRepoIds 中的折叠键、批注及失效焦点，完整兼容 pendingCommentChanges 与 storageDegraded 降级合并。
 * 影响范围：ui-store.ts、MultiRepoSidebar.tsx、MultiRepoChangesPanel.tsx 及 tests/ui-store.test.ts。
 */
export function reconcileWorkspaceReposUiState( // 导出权威成员清单对账清理动作
  workspaceKey: string, // Host-qualified 工作区键（`${hostId}:${workspaceId}`）
  activeRepoIds: readonly string[], // 服务端已加载的权威非空当前成员子仓 ID 清单
): boolean { // 返回本次对账是否实际清理了失效状态（幂等无变更返回 false）
  const normalizedWorkspaceKey = workspaceKey.trim(); // 规范化目标工作区键
  if (!normalizedWorkspaceKey) return false; // 空工作区键安全短路，防误清

  const normalizedActiveIds: string[] = []; // 按服务端权威顺序收集有效非空子仓 ID（首项作为焦点回退目标）
  const activeSet = new Set<string>(); // 构建 O(1) 权威成员查找集合
  for (const rawId of activeRepoIds) { // 遍历入参权威子仓 ID
    const id = rawId.trim(); // 裁剪空白
    if (!id || activeSet.has(id)) continue; // 忽略空串与重复项
    activeSet.add(id); // 登记有效子仓 ID
    normalizedActiveIds.push(id); // 保留有序清单用于回退聚焦首剩余仓
  } // 结束权威集合构造
  if (activeSet.size === 0) return false; // 严禁在未加载或空快照时误清任何本地批注/折叠/聚焦态

  const collapsePrefix = `${normalizedWorkspaceKey}:`; // 目标工作区在 collapsedMultiRepos 中的隔离键前缀
  const fallbackRepoId = normalizedActiveIds[0] ?? null; // 焦点指向已删仓时的回退目标（首个剩余有效子仓）
  let reconciled = false; // 记录本次是否产生真实清理变更供调用方观测与单测校验

  updateState((prev) => { // 复用统一 updateState 通道，确保持久化及 storageDegraded/pendingCommentChanges 差集追踪完全一致
    let changed = false; // 追踪当前原子更新是否发生任意维度变更，无变更时短路返回 prev 防多余通知与渲染循环

    // 1) 清理目标工作区下所有 repoId 不在 activeSet 中的 collapsedMultiRepos 键（严禁误伤兄弟仓与其他工作区键）
    let nextCollapsed = prev.collapsedMultiRepos; // 默认复用原折叠映射引用
    let collapsedCopy: Record<string, true> | null = null; // 按需浅拷贝避免无变更时分配新对象
    for (const key of Object.keys(prev.collapsedMultiRepos)) { // 遍历全部子仓折叠键
      if (!key.startsWith(collapsePrefix)) continue; // 仅扫描当前目标 workspaceKey 下的键，保障跨工作区严格隔离
      const repoId = key.slice(collapsePrefix.length); // 提取复合键后缀对应的子仓 ID
      if (!activeSet.has(repoId)) { // 命中已不在权威清单中的失效子仓折叠键
        if (!collapsedCopy) { // 首次命中时初始化浅拷贝
          collapsedCopy = { ...prev.collapsedMultiRepos }; // 浅拷贝原折叠表保留兄弟仓与其他工作区
        } // 结束惰性拷贝
        delete collapsedCopy[key]; // 删除失效子仓折叠键
        changed = true; // 标记发生实际变更
      } // 结束失效判定
    } // 结束折叠键扫描
    if (collapsedCopy) { // 若有清理则替换为新折叠映射
      nextCollapsed = collapsedCopy; // 切换新折叠映射引用
    } // 结束折叠映射赋值

    // 2) 若当前工作区聚焦仓已不在权威清单中，回退至首个剩余子仓（若为空则删键）
    let nextFocused = prev.focusedRepoByWorkspace; // 默认复用原聚焦映射引用
    if (Object.prototype.hasOwnProperty.call(prev.focusedRepoByWorkspace, normalizedWorkspaceKey)) { // 仅当当前工作区存在聚焦键时校验
      const currentFocusedRepoId = prev.focusedRepoByWorkspace[normalizedWorkspaceKey]; // 读取当前聚焦子仓 ID
      if (!currentFocusedRepoId || !activeSet.has(currentFocusedRepoId)) { // 聚焦子仓已不在权威成员清单中
        const copy = { ...prev.focusedRepoByWorkspace }; // 浅拷贝聚焦表保留其他工作区
        if (fallbackRepoId) { // 存在剩余有效子仓时回退聚焦首个剩余仓
          copy[normalizedWorkspaceKey] = fallbackRepoId; // 写入回退聚焦子仓 ID
        } else { // 兜底无剩余仓时删除空聚焦键
          delete copy[normalizedWorkspaceKey]; // 删除失效聚焦键
        } // 结束回退判断
        nextFocused = copy; // 切换新聚焦映射引用
        changed = true; // 标记发生实际变更
      } // 结束聚焦失效判断
    } // 结束聚焦检查

    // 3) 清理当前工作区下所有 repoId 不在 activeSet 中的行级 Review 批注（若清空则删除 workspaceKey 空键）
    let nextComments = prev.reviewCommentsByWorkspace; // 默认复用原批注映射引用
    const prevWsComments = prev.reviewCommentsByWorkspace[normalizedWorkspaceKey]; // 读取目标工作区批注列表
    if (prevWsComments && prevWsComments.length > 0) { // 仅当目标工作区存在批注时对账过滤
      const keptComments = prevWsComments.filter((item) => activeSet.has(item.repoId)); // 仅保留仍属于权威成员的批注
      if (keptComments.length !== prevWsComments.length) { // 存在已移除子仓残留批注时才写回
        const copy = { ...prev.reviewCommentsByWorkspace }; // 浅拷贝批注映射保留其他工作区
        if (keptComments.length === 0) { // 该工作区批注被全部清空时移除空键保持存储精简
          delete copy[normalizedWorkspaceKey]; // 删除 workspaceKey 空键
        } else { // 仍有保留仓批注时原样写回
          copy[normalizedWorkspaceKey] = keptComments; // 写回剩余有效批注
        } // 结束空列表判定
        nextComments = copy; // 切换新批注映射引用
        changed = true; // 标记发生实际变更
      } // 结束批注差异判定
    } // 结束批注对账

    if (!changed) return prev; // 无任何失效键时直接返回原引用，确保 100% 幂等且零多余写盘/重渲染
    reconciled = true; // 标记本次对账完成有效清理
    return { // 返回原子清理后的完整状态快照
      ...prev, // 保留其余所有 UI 偏好字段
      collapsedMultiRepos: nextCollapsed, // 写回清理后的折叠表
      focusedRepoByWorkspace: nextFocused, // 写回对齐后的聚焦表
      reviewCommentsByWorkspace: nextComments, // 写回对账后的工作区批注表
    }; // 结束新快照构造
  }); // 结束 updateState 调用

  return reconciled; // 返回是否执行了真实状态清理
} // 结束 reconcileWorkspaceReposUiState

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

export function toggleHostNativeMenuExpanded(): void {
  setHostNativeMenuExpanded(!currentState.hostNativeMenuExpanded);
}

export function setHostNativeMenuExpanded(expanded: boolean): void {
  updateState((prev) => {
    if (prev.hostNativeMenuExpanded === expanded) return prev;
    return { ...prev, hostNativeMenuExpanded: expanded };
  });
}

/** 读取当前侧栏视图模式（`"tasks"` | `"repos"`）。 */
export function getSidebarViewMode(): SidebarViewMode {
  return currentState.sidebarViewMode;
}

/** 切换并持久化侧栏视图模式（非法值安全回退 `"repos"`）。 */
export function setSidebarViewMode(mode: SidebarViewMode): void {
  const safeMode = sanitizeSidebarViewMode(mode);
  updateState((prev) => {
    if (prev.sidebarViewMode === safeMode) return prev;
    return { ...prev, sidebarViewMode: safeMode };
  });
}

/**
 * 切换并持久化侧栏排序偏好（保存即刷新，非法值安全回退 `"status"`；降级态下允许同值重试绕开早退）。
 */
export function setSidebarSortMode(mode: SidebarSortMode): void {
  const safeMode = sanitizeSidebarSortMode(mode); // 改动原因：非法值安全清洗回退 status；业务背景：SSF-001；影响范围：setSidebarSortMode
  updateState(
    (prev) => { // 改动原因：当存在 pendingSortPreference 时绕开同值早退强制重试写盘；业务背景：DEC-SSF001-01；影响范围：setSidebarSortMode
      if (
        prev.sidebarSortMode === safeMode &&
        prev.sidebarSortDefaultMigrated === true &&
        pendingSortPreference === null
      ) {
        return prev; // 无变化且无待落盘排序时幂等短路
      }
      return {
        ...prev,
        sidebarSortMode: safeMode, // 写入目标排序模式
        sidebarSortDefaultMigrated: true, // 显式标记已完成默认排序迁移（含用户手选 default）
      };
    },
    { sortIntent: safeMode }, // 标记显式排序写意图以便失败时登记 pendingSortPreference
  );
}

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

/**
 * 读取最近一次通过新建会话弹窗创建的智能体/Profile 偏好。
 * 原因：供 `CreateSessionModal` 打开时优先预选上次成功使用的配置。
 * 影响范围：`MultiRepoSidebar.tsx`、`CreateSessionModal.tsx` 与 `ui-store.test.ts`。
 */
export function getLastSessionSelection(): LastSessionSelection | null { // 导出便捷读取入口
  return currentState.lastSessionSelection; // 直接返回当前内存快照中的记忆值
} // 结束读取函数

/**
 * 持久化记录最近一次新建会话弹窗选用的智能体/Profile 偏好（值未变时幂等 no-op）。
 * 原因：修复用户每次新建会话都被强制重置为固定默认智能体的体验痛点。
 * 影响范围：`MultiRepoSidebar.tsx` 弹窗创建成功回调与 `ui-store.test.ts`。
 */
export function setLastSessionSelection(selection: LastSessionSelection | null): void { // 导出上次选型持久化写入入口
  const safeSelection = selection === null ? null : sanitizeLastSessionSelection(selection); // 写入前清洗空白与非法字段
  updateState((prev) => { // 复用统一持久化与跨标签同步通道
    if (isSameSessionSelection(prev.lastSessionSelection, safeSelection)) return prev; // 值等价时短路不触发写盘和通知
    return { ...prev, lastSessionSelection: safeSelection }; // 保留其余全部 UI 状态字段
  }); // 结束状态更新
} // 结束上次选型持久化函数

/** Phase 1：读取上次多仓组合记忆。 */
export function getLastMultiRepoSelection(): LastMultiRepoSelection | null {
  return currentState.lastMultiRepoSelection;
}

/** Phase 1：持久化写入上次多仓组合记忆（`projectIds` / `baseBranches` / `savedAt`）。 */
export function setLastMultiRepoSelection(selection: LastMultiRepoSelection | null): void {
  const safe = selection === null ? null : sanitizeLastMultiRepoSelection(selection);
  updateState((prev) => ({
    ...prev,
    lastMultiRepoSelection: safe,
  }));
}

/** 持久化绑定指定 Host 下的个人助理常驻 Hermes ACP 主会话（幂等短路，绝不污染 14 字段 UiDeviceSettingsSchema）。 */
export interface PersonalAssistantBindingSettingsStateLike {
  readonly status: "loading" | "error" | "invalid" | "ready";
  readonly values?: { readonly bindingByHost?: Readonly<Record<string, PersonalAssistantBinding>> };
  readonly revision?: string;
  readonly saving: boolean;
  readonly saveError: string | null;
  readonly save: (
    values: { readonly bindingByHost: Readonly<Record<string, PersonalAssistantBinding>> },
    revision: string,
  ) => Promise<boolean>;
  readonly reload: () => Promise<void>;
}

export interface PersonalAssistantDevicePersistenceEndpoint {
  getState(): PersonalAssistantBindingSettingsStateLike | null;
}

let hasHydratedAssistantBindingsFromDevice = false;
const pendingAssistantBindingOps = new Map<string, PersonalAssistantBinding | null>();
let assistantBindingEndpoints: Array<{ readonly id: number; readonly endpoint: PersonalAssistantDevicePersistenceEndpoint }> = [];
let nextAssistantBindingEndpointId = 1;
let inFlightAssistantBindingSave = false;
let pausedAssistantRevision: string | null = null;

export function isPersonalAssistantBindingReady(): boolean {
  return isWebPlatform() || hasHydratedAssistantBindingsFromDevice;
}
let assistantBindingSyncGeneration = 0;

function getActiveAssistantBindingEndpoint(): PersonalAssistantDevicePersistenceEndpoint | null {
  return assistantBindingEndpoints[0]?.endpoint ?? null;
}

function mergeAssistantBindingsWithPendingOps(
  base: Readonly<Record<string, PersonalAssistantBinding>>,
  ops: ReadonlyMap<string, PersonalAssistantBinding | null>,
): Record<string, PersonalAssistantBinding> {
  const merged: Record<string, PersonalAssistantBinding> = { ...base };
  for (const [hostId, op] of ops.entries()) {
    if (op === null) {
      delete merged[hostId];
    } else {
      merged[hostId] = op;
    }
  }
  return merged;
}

function isSamePersonalAssistantBindingMap(
  a: Readonly<Record<string, PersonalAssistantBinding>>,
  b: Readonly<Record<string, PersonalAssistantBinding>>,
): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    const va = a[k];
    const vb = b[k];
    if (!va || !vb) return false;
    if (va.hostId !== vb.hostId || va.agentId !== vb.agentId || va.workspaceId !== vb.workspaceId) {
      return false;
    }
  }
  return true;
}

export function hydratePersonalAssistantBindingsFromDeviceSettings(rawValues: unknown): void {
  const rawRecord = isPlainRecord(rawValues) ? rawValues : {};
  const diskCleaned = sanitizePersonalAssistantBindingByHost(rawRecord.bindingByHost);
  const merged = mergeAssistantBindingsWithPendingOps(diskCleaned, pendingAssistantBindingOps);
  // 空文档首次水合也需发布新快照，唤醒正在等待绑定的侧栏。
  const first = !hasHydratedAssistantBindingsFromDevice;
  hasHydratedAssistantBindingsFromDevice = true;
  if (first || !isSamePersonalAssistantBindingMap(currentState.personalAssistantBindingByHost, merged)) {
    currentState = {
      ...currentState,
      personalAssistantBindingByHost: merged,
    };
    emitChange();
  }
}

async function flushPersonalAssistantBindingsToDevice(): Promise<void> {
  if (isWebPlatform()) return;
  if (pendingAssistantBindingOps.size === 0) return;
  if (inFlightAssistantBindingSave) return;
  const endpoint = getActiveAssistantBindingEndpoint();
  const settings = endpoint?.getState();
  if (!settings || settings.status !== "ready" || !settings.revision || settings.saving) {
    return;
  }
  if (pausedAssistantRevision === settings.revision) return;
  pausedAssistantRevision = null;
  if (!hasHydratedAssistantBindingsFromDevice) {
    hydratePersonalAssistantBindingsFromDeviceSettings(settings.values);
  }
  const gen = assistantBindingSyncGeneration;
  const opsSnapshot = new Map(pendingAssistantBindingOps);
  pendingAssistantBindingOps.clear();
  const diskBase = sanitizePersonalAssistantBindingByHost(settings.values?.bindingByHost);
  const nextDoc = mergeAssistantBindingsWithPendingOps(diskBase, opsSnapshot);

  inFlightAssistantBindingSave = true;
  try {
    let saved = false;
    try {
      saved = await settings.save({ bindingByHost: nextDoc }, settings.revision);
    } catch {
      saved = false;
    }
    if (gen !== assistantBindingSyncGeneration) return;
    if (!saved) {
      // 本次写入期间没有新操作时暂停同版本，reload 导致的重复通知不能重启写入。
      if (!pendingAssistantBindingOps.size) pausedAssistantRevision = settings.revision;
      // 保存失败时无损回填未确认增量（保留期间新增的更新），并尝试一次 reload
      for (const [hostId, op] of opsSnapshot.entries()) {
        if (!pendingAssistantBindingOps.has(hostId)) {
          pendingAssistantBindingOps.set(hostId, op);
        }
      }
      try {
        await settings.reload();
      } catch {
        // 忽略 reload 失败，等待下次状态推进或用户重试
      }
    }
  } finally {
    if (gen === assistantBindingSyncGeneration) {
      inFlightAssistantBindingSave = false;
      if (pendingAssistantBindingOps.size) void flushPersonalAssistantBindingsToDevice();
    }
  }
}

/** R4：注册非 Web 端个人助理绑定独立设备设置持久化端点（不污染 14 字段 ui_state）。 */
export function bindPersonalAssistantDevicePersistence(
  endpoint: PersonalAssistantDevicePersistenceEndpoint,
): DeviceUiPersistenceBinding {
  const id = nextAssistantBindingEndpointId++;
  assistantBindingEndpoints.push({ id, endpoint });
  return {
    notifyUpdated() {
      if (isWebPlatform()) return;
      const settings = endpoint.getState();
      if (!settings || settings.status !== "ready") return;
      if (!hasHydratedAssistantBindingsFromDevice) {
        hydratePersonalAssistantBindingsFromDeviceSettings(settings.values);
      }
      if (pendingAssistantBindingOps.size > 0) {
        void flushPersonalAssistantBindingsToDevice();
      }
    },
    dispose() {
      assistantBindingEndpoints = assistantBindingEndpoints.filter((item) => item.id !== id);
    },
  };
}

export function setPersonalAssistantBinding(
  hostId: string,
  binding: PersonalAssistantBinding,
): void {
  const cleanHost = hostId.trim();
  const cleanAgent = binding.agentId.trim();
  if (!cleanHost || !cleanAgent || binding.hostId.trim() !== cleanHost) return;
  const cleanWorkspaceId = binding.workspaceId?.trim() || undefined;
  const normalized: PersonalAssistantBinding = {
    hostId: cleanHost,
    agentId: cleanAgent,
    ...(cleanWorkspaceId ? { workspaceId: cleanWorkspaceId } : {}),
    boundAt: binding.boundAt?.trim() || new Date().toISOString(),
  };
  let changed = false;
  updateState((prev) => {
    const existing = prev.personalAssistantBindingByHost[cleanHost];
    if (
      existing &&
      existing.agentId === normalized.agentId &&
      existing.workspaceId === normalized.workspaceId
    ) {
      return prev;
    }
    changed = true;
    return {
      ...prev,
      personalAssistantBindingByHost: {
        ...prev.personalAssistantBindingByHost,
        [cleanHost]: normalized,
      },
    };
  });
  if (changed && !isWebPlatform()) {
    pausedAssistantRevision = null;
    pendingAssistantBindingOps.set(cleanHost, normalized);
    void flushPersonalAssistantBindingsToDevice();
  }
}

/** 清除指定 Host 下失效或不再需要的个人助理绑定记录（仅清理本地 UI 偏好，绝不触碰真实会话数据）。 */
export function clearPersonalAssistantBinding(hostId: string): void {
  const cleanHost = hostId.trim();
  if (!cleanHost) return;
  let changed = false;
  updateState((prev) => {
    if (!(cleanHost in prev.personalAssistantBindingByHost)) return prev;
    changed = true;
    const next = { ...prev.personalAssistantBindingByHost };
    delete next[cleanHost];
    return {
      ...prev,
      personalAssistantBindingByHost: next,
    };
  });
  if (changed && !isWebPlatform()) {
    pausedAssistantRevision = null;
    pendingAssistantBindingOps.set(cleanHost, null);
    void flushPersonalAssistantBindingsToDevice();
  }
}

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
  pendingSortPreference = null; // 改动原因：全量重载时清空待写排序台账防止旧状态残留；业务背景：DEC-SSF001-01；影响范围：reloadUiStoreFromStorage
  currentState = loadStateFromStorage(); // 重新读取并清洗持久化快照（storageDegraded 归零）
  emitChange(); // 通知订阅方同步最新快照
  return currentState; // 返回重载后的完整快照
} // 结束 reloadUiStoreFromStorage

/**
 * 单测专用：重置内存态并同步清理持久化存储，恢复默认全折叠初始状态。
 */
export function resetUiStoreForTest(): void {
  clearPendingCommentChanges(); // 合并保留 Phase 2：复位未落盘批注台账保障测试隔离
  pendingSortPreference = null; // 改动原因：单测重置时清空待写排序台账保证用例隔离；业务背景：TC-SSF001-02；影响范围：resetUiStoreForTest
  clearDevicePersistTimer(); // 合并保留本地未提交：同步取消挂起防抖定时器，防止跨用例异步写盘泄漏
  clearSameRevisionRetryTimer(); // 合并保留本地未提交：同步取消同 revision 短退避定时器防止泄漏
  pendingDevicePatch = createEmptyPendingDevicePatch(); // 合并保留本地未提交：清空未确认本地增量恢复干净起点
  inFlightDevicePatch = null; // 合并保留本地未提交：清空在途增量快照
  lastSyncedDeviceRevision = null; // 合并保留本地未提交：清空已同步版本基线
  hasHydratedFromDeviceSettings = false; // 合并保留本地未提交：重置首次设备水合状态
  awaitingReloadRetry = null; // 合并保留本地未提交：清空冲突重载挂起状态
  devicePersistPausedAfterExhaustion = false; // 合并保留本地未提交：重置重试耗尽暂停标记
  exhaustedDeviceRevision = null; // 合并保留本地未提交：重置耗尽版本号记录
  hasHydratedAssistantBindingsFromDevice = false; // R4：重置原生个人助理绑定水合标记
  pendingAssistantBindingOps.clear(); // R4：清空待写个人助理绑定队列
  assistantBindingEndpoints = []; // R4：清空个人助理绑定端点登记
  inFlightAssistantBindingSave = false; // R4：重置在途写盘标记
  pausedAssistantRevision = null;
  assistantBindingSyncGeneration += 1; // R4：递增代数阻断旧异步回调污染新用例
  const empty = createEmptyState(); // 合并保留 Phase 2：生成干净默认态
  const persisted = writeLocalJson(UI_STORE_STORAGE_KEY, toPersistedState(empty)); // 合并保留 Phase 2：写入剥离 storageDegraded 的纯持久化字段
  currentState = persisted ? empty : { ...empty, storageDegraded: true }; // 合并保留 Phase 2：同步内存态降级标志
  emitChange();
}
