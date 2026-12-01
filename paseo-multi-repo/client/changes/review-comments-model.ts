import type { AgentRef, WorkspaceRef } from "@getpaseo/plugin/client"; // 引入 Paseo 0.18.1 句柄引用类型（纯类型导入零运行时依赖）
import type { DiffHunk, DiffLineNode, RepoBinding, SplitPair } from "../../shared/schema"; // 改动原因：改为从 shared/schema 导入已导出的 SplitPair 并派生 SplitCell；业务背景：消除 tsc TS2305 且严禁修改已冻结 shared/*；影响范围：resolveSplitCellAnchor 类型签名

/** Split Diff 单侧单元格类型（由 shared/schema 的 SplitPair 派生，零契约改动）。 */
export type SplitCell = NonNullable<SplitPair["old"]>; // 派生自 SplitPair 确保与服务端结构严格一致
import {
  buildRepoSessionCreateOptions, // 复用既有子仓 Worker 会话构造器确保 metadata/labels 完全一致
  buildWorkspaceRootSessionCreateOptions, // 复用聚合 Lead 会话根构造器（严禁写子仓标签）
  partitionMultiRepoAgents, // 复用多仓会话互斥分区纯函数，保证与侧边栏归属口径 100% 一致
  type AgentLike, // 复用最小 Agent 快照接口
} from "../sidebar/sidebar-model"; // 复用侧边栏归属模型，零 RN/DOM 依赖
import type {
  DiffReviewComment, // 改动原因：改用纯类型导入避免运行期经 ui-store 间接拉入 react-native；业务背景：确保 review-comments-model 可在纯 Node/tsx 单测独立运行；影响范围：review-comments-model.ts 顶层导入
  DiffReviewCommentSide, // 复用行锚点侧纯类型，零运行时副作用
} from "../store/ui-store"; // 纯类型导入确保模块严格零 RN/DOM 运行时依赖

/** 单行代码上下文截断字符上限（与 ui-store.ts 保持 300 字符一致，本地声明避免值导入触发 react-native）。 */
const MAX_REVIEW_CONTEXT_LINE_LENGTH = 300; // 改动原因：本地声明常量解耦运行时值依赖；业务背景：消除 tsx 单测 TransformError；影响范围：extractReviewContextLines 与单行截断逻辑

export { buildWorkspaceRootSessionCreateOptions }; // 统一对外再导出 Lead 根构造器便于调用方与单测引用

/** Diff 代码行批注锚点坐标（1-based 行号 + old/new 侧）。 */
export interface ReviewLineAnchor { // 导出行锚点结构体
  readonly side: DiffReviewCommentSide; // 旧版本行（old）或新版本行（new）
  readonly lineNumber: number; // 1-based 正整数行号
} // 结束 ReviewLineAnchor

/** Fix comments 路由与二次复核所需的最小 Agent 快照视图（兼容 PluginAgentSnapshot 与单测夹具）。 */
export interface FixCommentAgentSnapshot extends AgentLike { // 扩展 AgentLike 增加时间戳、归档与后台工作计数
  readonly updatedAt?: string | null; // 最近更新时间（用于按新近度排序）
  readonly lastActivityAt?: string | null; // 最近活跃时间（回退排序字段）
  readonly createdAt?: string | null; // 创建时间（次级回退排序字段）
  readonly archivedAt?: string | null; // 归档时间戳（非空即视为已归档，路由过滤）
  readonly archived?: boolean; // 兼容布尔归档标记
  readonly backgroundWork?: { readonly count: number } | null; // 后台任务计数（>0 视为忙碌）
  readonly ref?: AgentRef; // 可选 Paseo 0.18.1 AgentRef 句柄引用
} // 结束 FixCommentAgentSnapshot

/** 已有目标会话的角色归类（仅允许子仓专属 Worker 或聚合 Lead，绝不含兄弟仓 Worker）。 */
export type FixCommentTargetRole = "repo-worker" | "workspace-lead"; // 用于 UI 标识候选来源

/** 弹窗下拉可选的已有会话条目。 */
export interface FixCommentCandidateAgent { // 导出候选会话条目结构
  readonly agent: FixCommentAgentSnapshot; // 原始会话快照
  readonly role: FixCommentTargetRole; // 角色分类
  readonly busy: boolean; // 当前是否忙碌（running / initializing / backgroundWork > 0）
} // 结束 FixCommentCandidateAgent

/** 单仓默认推荐的目标投递策略。 */
export type FixCommentDefaultTarget = // 3 级默认路由结果联合类型
  | { // 命中已有会话（第 1 级子仓专属或第 2 级聚合 Lead）
      readonly kind: "existing-agent"; // 投递至已有会话
      readonly agentId: string; // 默认目标会话 ID
      readonly role: FixCommentTargetRole; // 会话角色
      readonly busy: boolean; // 是否忙碌
      readonly recommendedBusyBehavior?: "steer"; // 忙碌时首次默认推荐 steer（绝无 queue）
    } // 结束已有会话分支
  | { // 第 3 级：无子仓专属且无 Lead（含仅有兄弟仓 Worker 场景）
      readonly kind: "create-repo-session"; // 新建目标子仓 Worker 会话
    }; // 结束新建子仓分支

/** 单仓路由解析完整输出（含默认目标与可供改选的全部合法候选会话）。 */
export interface FixCommentRouteResolution { // 导出路由解析结果
  readonly repoId: string; // 目标子仓 ID
  readonly defaultTarget: FixCommentDefaultTarget; // 3 级默认目标
  readonly candidateAgents: readonly FixCommentCandidateAgent[]; // 可选已有会话列表（本仓 Worker 优先，其次聚合 Lead，绝不含兄弟仓 Worker）
} // 结束 FixCommentRouteResolution

/** 按子仓分组后的待发草稿批注组。 */
export interface RepoDraftCommentGroup { // 导出分仓待发组结构
  readonly repo: RepoBinding; // 对应子仓元数据绑定
  readonly comments: readonly DiffReviewComment[]; // 仅含该仓 status === "draft" 的批注
} // 结束 RepoDraftCommentGroup

/** 单仓最终确认执行的投递动作（类型层面彻底排除人类消息禁止的 "queue"）。 */
export type FixCommentsDispatchAction = // 导出投递动作联合类型
  | { // 向已有会话发送
      readonly kind: "existing-agent"; // 已有会话分支
      readonly agentId: string; // 目标 Agent ID
      readonly expectedBusy: boolean; // 弹窗确认前用户所见的忙碌态（false 表示原为 idle 直发）
      readonly busyBehavior?: "steer" | "interrupt"; // 忙碌时用户明确二选一（硬禁 "queue"）
    } // 结束已有会话动作
  | { // 新建目标子仓 Worker 会话
      readonly kind: "create-repo-session"; // 子仓 Worker 分支
      readonly title?: string; // 可选自定义会话标题
    } // 结束新建子仓动作
  | { // 新建聚合 Lead 会话
      readonly kind: "create-workspace-session"; // 聚合 Lead 分支
      readonly title?: string; // 可选自定义会话标题
    }; // 结束新建聚合动作

/** Paseo 0.18.1 Client SDK 最小投递调用接口（严禁顶层 agents.create 与 activeTurnBehavior: "queue"）。 */
export interface FixCommentsDispatchSdk { // 导出最小 SDK 契约便于单测注入与运行时强类型约束
  readonly agents: { // Agent 句柄操作集合
    ref(agent: string | AgentRef): { // 按 Agent ID 或 AgentRef 获取句柄
      send(
        text: string, // 经唯一出口脱敏后的 Prompt
        options?: { readonly activeTurnBehavior?: "steer" | "interrupt" }, // 严禁传 "queue"
      ): Promise<void>; // 异步发送
    }; // 结束 Agent 句柄
  }; // 结束 agents
  readonly workspaces: { // 工作区句柄操作集合
    ref(workspace: string | WorkspaceRef): { // 按工作区 ID 或 WorkspaceRef 获取句柄
      agents: { // 工作区下新建 Agent 命名空间
        create(options: { // 严格匹配 PaseoWorkspaceAgentCreateOptions（无 cwd、无 workspaceId、使用 prompt 而非 initialPrompt）
          readonly config: { readonly provider: string }; // 模型配置
          readonly title?: string; // 会话标题
          readonly prompt: string; // 公开首条消息字段（严禁 initialPrompt）
          readonly metadata?: Record<string, unknown>; // 仅子仓 Worker 传入
          readonly labels?: Record<string, string>; // 仅子仓 Worker 传入
        }): Promise<{ readonly id: string }>; // 返回 PaseoAgentHandle，取 handle.id 回写 sentToAgentId
      }; // 结束 workspace.agents
    }; // 结束工作区句柄
  }; // 结束 workspaces
} // 结束 FixCommentsDispatchSdk

/** 单仓投递结果状态分类（供 FixCommentsModal 精准渲染降级引导与仅重试失败仓）。 */
export type FixCommentsRepoDispatchOutcome = // 导出结果状态枚举
  | "sent" // 成功投递至已有会话
  | "created_repo_session" // 成功新建子仓 Worker 会话并投递
  | "created_workspace_session" // 成功新建聚合 Lead 会话并投递
  | "blocked_became_busy" // 确认瞬间目标由 idle 转为忙碌，已阻断保留 draft
  | "blocked_closed" // 确认瞬间目标已 closed/归档/消失，已阻断保留 draft
  | "blocked_reassigned" // 改动原因：新增目标会话归属变更阻断状态码（P1-07）；业务背景：弹窗打开期间会话改归兄弟仓或退出合法候选集时阻断投递并保草稿；影响范围：dispatchRepoFixComments / FixCommentsModal
  | "steer_failed" // 用户明确选 steer 后宿主抛错，保 draft 且零自动降级
  | "send_failed" // 普通 send 或 interrupt 失败/超时
  | "create_failed" // 新建会话失败/超时
  | "provider_missing"; // 未解析到可用 Provider/Model

/** 单仓投递降级建议动作标识。 */
export type FixCommentsFallbackSuggestion = // 供弹窗高亮渲染降级按钮
  | "steer" // 引导当前忙碌会话
  | "interrupt" // 强制打断当前会话
  | "create-repo-session" // 改用新建目标子仓会话
  | "select-other"; // 改选其他可用会话

/** 单仓投递执行结果明细。 */
export interface FixCommentsRepoDispatchResult { // 导出单仓结果结构
  readonly repoId: string; // 子仓 ID
  readonly repoAlias: string; // 子仓别名
  readonly ok: boolean; // 是否投递成功（仅 true 时调用方将该仓转 sent）
  readonly outcome: FixCommentsRepoDispatchOutcome; // 精确结果分类
  readonly keepDraft: boolean; // 失败/阻断时固定为 true，表明该仓批注仍留作 draft
  readonly sentToAgentId?: string; // 成功时的目标 Agent ID（新建时为真实 handle.id）
  readonly prompt?: string; // 本次实际构造的脱敏 Prompt
  readonly latestAgentStatus?: FixCommentAgentSnapshot["status"]; // 二次复核观测到的最新状态
  readonly recommendedBehavior?: "steer"; // 首次转忙碌时推荐行为
  readonly recommendedFallbacks?: readonly FixCommentsFallbackSuggestion[]; // 降级选项列表
  readonly isTimeout?: boolean; // 是否命中请求超时（提示核对会话记录，不断定未送达）
  readonly message?: string; // 脱敏且无整段代码泄露的中文提示
} // 结束 FixCommentsRepoDispatchResult

/** 单仓投递批次项配置。 */
export interface FixCommentsBatchGroupInput { // 导出单仓批次入参
  readonly repo: RepoBinding; // 目标子仓元数据
  readonly comments: readonly DiffReviewComment[]; // 该仓待发 draft 批注列表
  readonly action: FixCommentsDispatchAction; // 用户确认的目标动作
} // 结束 FixCommentsBatchGroupInput

/** 批量投递总协调入参。 */
export interface DispatchFixCommentsBatchInput { // 导出批量投递入参结构
  readonly workspaceId: string; // 多仓工作区 ID
  readonly workspaceRef: string | WorkspaceRef; // Paseo 工作区句柄引用
  readonly workspaceName?: string; // 工作区展示名（供 Lead 会话默认标题使用）
  readonly repos?: readonly RepoBinding[]; // 改动原因：透传工作区全量子仓定义（P1-07）；业务背景：确认瞬间重算目标仓合法候选集，拦截兄弟仓 Worker 归属变更错投；影响范围：dispatchFixCommentsBatch / dispatchRepoFixComments
  readonly getLatestRepos?: () => readonly RepoBinding[]; // 改动原因：支持确认瞬间读取最新仓绑定快照（P1-07）；业务背景：防止弹窗打开期间发生 attach/detach 导致闭包仓列表陈旧；影响范围：dispatchFixCommentsBatch / dispatchRepoFixComments
  readonly groups: readonly FixCommentsBatchGroupInput[]; // 待逐仓投递的分组列表
  readonly sdk: FixCommentsDispatchSdk; // Paseo 0.18.1 Client SDK 实例
  readonly getLatestAgents: () => readonly FixCommentAgentSnapshot[]; // 确认瞬间读取最新 Agent 快照的函数
  readonly resolveProviderModel: (repo: RepoBinding) => Promise<string | null>; // 新建会话前按需解析默认模型
  readonly onRepoSucceeded?: (repoId: string, commentIds: readonly string[], sentToAgentId: string) => void; // 单仓成功即时回调（用于仅将该仓转 sent）
} // 结束 DispatchFixCommentsBatchInput

/** 并发防连点屏障句柄（双击确认仅放行首个在途批次，其余直接返回 null）。 */
export interface FixCommentsDispatchBarrier { // 导出并发屏障接口
  readonly isRunning: () => boolean; // 查询当前是否有在途投递
  readonly run: <T>(task: () => Promise<T>) => Promise<T | null>; // 互斥执行异步任务，重入返回 null
} // 结束 FixCommentsDispatchBarrier

/**
 * 解析 Unified Diff 单行的批注锚点坐标（TC-MRP2001-24）。
 * 删除行锚定 `old` 侧旧行号；新增行锚定 `new` 侧新行号；上下文行优先 `new` 侧新行号。
 */
export function resolveUnifiedLineAnchor(line: DiffLineNode): ReviewLineAnchor | null { // 解析 Unified 行锚点
  if (line.kind === "remove") { // 删除行仅存在旧版本行号
    return line.oldLineNumber !== null && line.oldLineNumber >= 1
      ? { side: "old", lineNumber: line.oldLineNumber } // 返回 old 侧锚点
      : null; // 缺失行号返回 null
  } // 结束删除行判断
  if (line.kind === "add") { // 新增行仅存在新版本行号
    return line.newLineNumber !== null && line.newLineNumber >= 1
      ? { side: "new", lineNumber: line.newLineNumber } // 返回 new 侧锚点
      : null; // 缺失行号返回 null
  } // 结束新增行判断
  if (line.newLineNumber !== null && line.newLineNumber >= 1) { // 上下文行优先锚定新版本行号
    return { side: "new", lineNumber: line.newLineNumber }; // 返回 new 侧锚点
  } // 结束新行号优先
  if (line.oldLineNumber !== null && line.oldLineNumber >= 1) { // 回退旧版本行号
    return { side: "old", lineNumber: line.oldLineNumber }; // 返回 old 侧锚点
  } // 结束旧行号回退
  return null; // 无有效行号
} // 结束 resolveUnifiedLineAnchor

/**
 * 解析 Split Diff 左栏（`old`）或右栏（`new`）单元格的批注锚点坐标（TC-MRP2001-24）。
 */
export function resolveSplitCellAnchor( // 解析 Split 单元格锚点
  side: DiffReviewCommentSide, // 单元格所在栏位（old | new）
  cell: SplitCell | null | undefined, // 对应栏位行数据
): ReviewLineAnchor | null { // 返回锚点或 null（空占位单元格不可批注）
  if (!cell || !Number.isInteger(cell.lineNumber) || cell.lineNumber < 1) { // 空占位或非法行号忽略
    return null; // 不可批注
  } // 结束合法性检查
  return { side, lineNumber: cell.lineNumber }; // 返回精确侧与 1-based 行号
} // 结束 resolveSplitCellAnchor

/**
 * 从目标 `DiffHunk` 中摘录目标行及前后最多各 `radius`（默认 3）行代码上下文（CONTRACT-MRP2001-06 / TC-MRP2001-24）。
 * 文件/Hunk 边界自动钳制不越界，每行带统一 diff 符号前缀（`+`/`-`/` `）并截断至 <=300 字符。
 */
export function extractContextLines( // 摘录目标行前后最多 3 行代码上下文
  hunk: DiffHunk, // 当前行所属 Hunk
  side: DiffReviewCommentSide, // 目标行侧（old | new）
  lineNumber: number, // 目标 1-based 行号
  radius = 3, // 前后最大上下文行数（默认 3，总计 <= 7 行）
): string[] { // 返回格式化上下文行数组
  const safeRadius = Math.max(0, Math.min(3, Math.floor(radius))); // 钳制半径不超过 3 行
  const lines = hunk.lines; // 读取 Hunk 原始行序列
  let targetIndex = -1; // 记录命中的目标行下标

  for (let i = 0; i < lines.length; i++) { // 逐行定位精确匹配锚点
    const node = lines[i]!; // 当前行节点
    if (side === "old" && node.oldLineNumber === lineNumber) { // 命中旧行号
      targetIndex = i; // 记录下标
      if (node.kind === "remove") break; // 删除行精确优先立即命中
    } else if (side === "new" && node.newLineNumber === lineNumber) { // 命中新行号
      targetIndex = i; // 记录下标
      if (node.kind === "add") break; // 新增行精确优先立即命中
    } // 结束匹配判断
  } // 结束遍历

  if (targetIndex < 0) return []; // 未找到目标行返回空上下文
  const start = Math.max(0, targetIndex - safeRadius); // 边界钳制前向起点
  const end = Math.min(lines.length, targetIndex + safeRadius + 1); // 边界钳制后向终点（含目标行）
  const out: string[] = []; // 收集格式化代码行
  for (let i = start; i < end; i++) { // 提取区间内全部行
    const node = lines[i]!; // 读取行节点
    const prefix = node.kind === "add" ? "+" : node.kind === "remove" ? "-" : " "; // 保留 Unified 符号前缀
    out.push(`${prefix}${node.content}`.slice(0, MAX_REVIEW_CONTEXT_LINE_LENGTH)); // 单行截断 <=300 字符
  } // 结束提取
  return out; // 返回上下文片段
} // 结束 extractContextLines

/**
 * 统一凭据/令牌脱敏纯函数（03 §4.8 / P1-09 / TC-MRP2001-24）：
 * 1) URL 内嵌凭据（`://user:pass@` 与高危/令牌形态 `://token@`）→ `://***@`；
 * 2) HTTP 认证头 `Authorization: ...` 整值 → `Authorization: [REDACTED]`；
 * 3) 独立 `Bearer`/`Basic` 认证令牌 → `$1 [REDACTED]`；
 * 4) 常见高危密钥/令牌前缀（`ghp_`/`gho_`/`ghu_`/`ghs_`/`github_pat_`/`glpat-`/`sk-`/`xox[baprs]-`/`AKIA...`）→ `[REDACTED]`。
 * 完整保留文件路径、行号、绝对路径、分支名、普通批注意见与正常代码上下文。
 */
export function sanitizePromptSensitiveText(text: string): string { // 导出统一 Prompt 与错误脱敏纯函数
  if (!text) return text; // 空串直接返回
  return text // 按 03 §4.8 顺序执行 4 条脱敏规则
    .replace(/(:\/\/)([^/\s:@]+):([^/\s@]+)@/g, "$1***@") // 规则 1a：遮蔽 URL 中 user:pass@ 凭据
    .replace( // 规则 1b：遮蔽 URL 中含敏感令牌或 >=8 字符单段凭据的 ://token@
      /(:\/\/)(?:(?:gh[pous]_|github_pat_|glpat-|sk-|xox[baprs]-|AKIA)[A-Za-z0-9._~+/-]+|[^/\s:@]{8,})@/g,
      "$1***@",
    )
    .replace(/Authorization\s*:\s*[^\r\n]+/gi, "Authorization: [REDACTED]") // 规则 2：遮蔽完整 Authorization 请求头值
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]") // 规则 3：遮蔽独立 Bearer/Basic 令牌
    .replace( // 规则 4：遮蔽常见高危密钥与平台个人访问令牌前缀
      /\b(?:(?:gh[pous]|github_pat)_[A-Za-z0-9_]{6,}|glpat-[A-Za-z0-9_-]{6,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16})\b/g,
      "[REDACTED]",
    ); // 结束链式脱敏
} // 结束 sanitizePromptSensitiveText

/** 判定捕获异常是否属于请求超时（超时严禁断定未投递，须引导核对会话记录，TC-MRP2001-26）。 */
export function isDispatchTimeoutError(err: unknown): boolean { // 导出超时错误判定辅助
  const raw = err instanceof Error ? `${err.name} ${err.message}` : String(err ?? ""); // 提取错误名与消息
  return /timeout|timed\s*out|ETIMEDOUT|AbortError|deadline/i.test(raw); // 匹配常见超时错误模式
} // 结束 isDispatchTimeoutError

/**
 * 对失败 toast、错误条与日志文本执行二次脱敏并剥离整段代码块，防止泄露凭据或大段代码（TC-MRP2001-26）。
 */
export function sanitizeDispatchErrorMessage(err: unknown): string { // 导出失败提示脱敏函数
  const raw = err instanceof Error ? err.message : String(err ?? "投递失败"); // 提取原始错误信息
  const withoutCodeBlocks = raw.replace(/```[\s\S]*?```/g, "[代码片段已省略]"); // 剥离可能夹带的整段 fenced 代码块
  const sanitized = sanitizePromptSensitiveText(withoutCodeBlocks) // 执行统一凭据脱敏
    .replace(/\r?\n+/g, " ") // 折叠多行日志避免 toast 溢出整段代码
    .replace(/\s{2,}/g, " ") // 规范化连续空白
    .trim(); // 去除首尾空白
  if (!sanitized) return "投递失败，请稍后重试"; // 空文本兜底
  return sanitized.length > 220 ? `${sanitized.slice(0, 220)}…` : sanitized; // 截断过长异常文本
} // 结束 sanitizeDispatchErrorMessage

/**
 * 唯一最终修复 Prompt 构造出口（03 §4.8 / P1-09 / TC-MRP2001-24）：
 * - 同时服务 FixCommentsModal 预览区块与实际 SDK 投递（`send` / `create`），确保预览与实际发送逐字一致；
 * - 对全部批注正文与代码上下文强制执行 `sanitizePromptSensitiveText` 脱敏。
 */
export function buildFixCommentsPrompt( // 导出唯一 Prompt 构造器
  repo: Pick<RepoBinding, "alias" | "worktreePath" | "branch">, // 目标子仓元数据
  comments: readonly DiffReviewComment[], // 该仓选中的待发 draft 批注
): string { // 返回脱敏后的结构化 Markdown Prompt
  const sections: string[] = [ // 组装顶部子仓路径与范围硬约束
    `请按以下 Code Review 批注修复子仓库 \`${repo.alias}\` 的问题：`, // 明确子仓别名
    `- 目标子仓路径：\`${repo.worktreePath}\`（分支：\`${repo.branch}\`）`, // 明确绝对路径与当前分支（遵循 SRC-MRP2001-04）
    "- 范围约束：仅修改上述子仓路径内的相关文件。", // 强化子仓写边界约束
  ]; // 结束头部声明

  comments.forEach((comment, index) => { // 逐条格式化该仓待发批注
    const scopeLabel = // 格式化来源作用域说明
      comment.scope === "commit" && comment.commitSha
        ? `commit ${comment.commitSha.slice(0, 7)}` // 历史提交附短 SHA
        : comment.scope; // 工作区作用域原样展示
    const sideLabel = comment.side === "old" ? "旧行" : "新行"; // 映射中文侧标签
    const sanitizedContext = comment.contextLines.map((line) => sanitizePromptSensitiveText(line)); // 脱敏每行代码上下文
    const sanitizedBody = sanitizePromptSensitiveText(comment.body); // 脱敏批注正文
    const quotedBody = sanitizedBody.replace(/\r?\n/g, "\n> "); // 多行正文保持 Markdown 引用块连续

    const itemLines: string[] = [ // 组装单条批注小节
      "", // 空行分隔提升可读性
      `### ${index + 1}. \`${comment.filePath}\`（${scopeLabel}，${sideLabel} L${comment.lineNumber}）`, // 文件、作用域与精确行号
    ]; // 结束标题行
    if (sanitizedContext.length > 0) { // 存在上下文时附代码块
      itemLines.push("```", ...sanitizedContext, "```"); // 拼接脱敏后的代码上下文
    } // 结束上下文判断
    itemLines.push(`> Review 意见：${quotedBody}`); // 写入脱敏后的审阅意见
    sections.push(itemLines.join("\n")); // 追加单条小节
  }); // 结束批注遍历

  return sections.join("\n"); // 输出最终唯一 Prompt 文本
} // 结束 buildFixCommentsPrompt

/**
 * 统一忙碌判定函数（03 §4.8 L774 / TC-MRP2001-25）：
 * `running`、`initializing` 或 `backgroundWork.count > 0` 均判定为忙碌，需用户明确选择 steer / interrupt / 新建。
 */
export function isAgentBusyForDispatch( // 导出统一忙碌态判定函数
  agent: Pick<FixCommentAgentSnapshot, "status" | "backgroundWork">, // 目标会话状态与后台工作快照
): boolean { // 返回是否处于忙碌态
  return (
    agent.status === "running" || // 正在执行当前轮次
    agent.status === "initializing" || // 会话尚未初始化完成
    (agent.backgroundWork?.count ?? 0) > 0 // 存在运行中的后台任务/监控
  ); // 结束忙碌判定
} // 结束 isAgentBusyForDispatch

/** 判定会话是否符合 Fix comments 可路由条件（过滤 closed、已归档与隐藏后台 helper）。 */
export function isAgentEligibleForFixRouting(agent: FixCommentAgentSnapshot): boolean { // 导出可路由会话过滤器
  if (agent.status === "closed") return false; // 过滤已关闭会话（TC-MRP2001-23）
  if (Boolean(agent.archivedAt) || agent.archived === true) return false; // 过滤已归档会话（TC-MRP2001-23）
  if (agent.background === true) return false; // 过滤不面向用户的后台 helper 会话
  return true; // 放行活跃/空闲候选会话
} // 结束 isAgentEligibleForFixRouting

/** 解析会话新近度毫秒时间戳（优先 updatedAt，其次 lastActivityAt，再次 createdAt）。 */
function getAgentRecencyMs(agent: FixCommentAgentSnapshot): number { // 计算会话排序权重
  const raw = agent.updatedAt ?? agent.lastActivityAt ?? agent.createdAt ?? ""; // 依次读取时间字段
  if (!raw) return 0; // 无时间戳回退 0
  const parsed = Date.parse(raw); // 解析 ISO-8601 时间
  return Number.isFinite(parsed) ? parsed : 0; // 非法时间回退 0
} // 结束 getAgentRecencyMs

/** 按最近活跃时间降序排列候选会话列表（更新的会话优先，包含更新的 running 优先于更旧 idle，TC-MRP2001-23）。 */
function sortAgentsByRecencyDesc<A extends FixCommentAgentSnapshot>(agents: readonly A[]): A[] { // 稳定降序排序
  return [...agents].sort((a, b) => getAgentRecencyMs(b) - getAgentRecencyMs(a)); // 按最新更新时间降序
} // 结束 sortAgentsByRecencyDesc

/**
 * 将工作区批注按子仓分组（仅收集 `status === "draft"` 且属于已知 `repos` 的批注，按 `repos` 顺序排列）。
 */
export function groupDraftCommentsByRepo( // 导出按仓分组纯函数
  comments: readonly DiffReviewComment[], // 当前工作区全部批注
  repos: readonly RepoBinding[], // 当前工作区子仓定义
): RepoDraftCommentGroup[] { // 返回仅含待发草稿的子仓分组列表
  const byRepoId = new Map<string, DiffReviewComment[]>(); // 按 repoId 聚合同仓草稿
  for (const comment of comments) { // 遍历工作区批注
    if (comment.status !== "draft") continue; // 严禁混入已发 sent 批注
    const bucket = byRepoId.get(comment.repoId) ?? []; // 获取或初始化子仓桶
    bucket.push(comment); // 追加至对应子仓桶
    byRepoId.set(comment.repoId, bucket); // 回写映射
  } // 结束遍历

  const groups: RepoDraftCommentGroup[] = []; // 按工作区 repos 声明顺序输出分组
  for (const repo of repos) { // 遍历工作区全部子仓
    const repoDrafts = byRepoId.get(repo.id); // 读取该仓草稿
    if (repoDrafts && repoDrafts.length > 0) { // 仅产出至少含 1 条待发草稿的子仓组
      groups.push({ repo, comments: repoDrafts }); // 追加分组
    } // 结束非空判断
  } // 结束子仓循环
  return groups; // 返回分组数组
} // 结束 groupDraftCommentsByRepo

/**
 * 复用 `sidebar-model.ts`（`partitionMultiRepoAgents`）为目标子仓解析 3 级默认投递路由（03 §4.8 / TC-MRP2001-23）：
 * 1) 过滤 `closed` / `archived` / 隐藏 `background` 会话；
 * 2) 第 1 级：该子仓专属最近活跃会话（按 `updatedAt` 降序，更新的 running 优先于更旧 idle，且全部可选）；
 * 3) 第 2 级：无本仓专属会话时，回退至聚合 Lead 最近活跃会话；
 * 4) 第 3 级：既无本仓专属又无聚合 Lead（含仅有兄弟仓 Worker 场景），默认 `create-repo-session`；
 * 5) 兄弟仓专属 Worker 严禁进入候选或被投递。
 */
export function resolveDefaultFixRoute( // 导出 3 级默认路由解析纯函数
  repoId: string, // 目标子仓 ID
  agents: readonly FixCommentAgentSnapshot[], // 当前工作区全部 Agent 快照
  repos: readonly RepoBinding[], // 当前多仓工作区子仓定义列表
): FixCommentRouteResolution { // 返回默认目标与合法候选列表
  const eligible = agents.filter(isAgentEligibleForFixRouting); // 第 1 步：过滤 closed / archived / background
  const partition = partitionMultiRepoAgents(eligible, repos); // 第 2 步：复用侧边栏互斥分区算法保持口径唯一

  const targetRepoGroup = partition.repoGroups.find((g) => g.repo.id === repoId); // 定位目标子仓互斥桶
  const repoWorkers = sortAgentsByRecencyDesc( // 改动原因：对齐 MultiRepoSessionGroup.agents 字段修复运行时 TypeError；业务背景：partitionMultiRepoAgents 已返回归位至该仓的平铺会话列表；影响范围：resolveDefaultFixRoute
    targetRepoGroup ? targetRepoGroup.agents : [], // 读取目标仓归位会话列表
  ); // 结束子仓排序
  const leadAgents = sortAgentsByRecencyDesc( // 改动原因：对齐 MultiRepoAgentPartition.unassignedAgents 字段修复运行时 TypeError；业务背景：partitionMultiRepoAgents 已返回聚合区平铺会话列表；影响范围：resolveDefaultFixRoute
    partition.unassignedAgents, // 读取聚合区会话列表
  ); // 结束 Lead 排序

  // 汇总可供用户改选的合法会话：本仓专属 Worker 靠前，聚合 Lead 在后，兄弟仓 Worker 严格隔离零混入
  const candidateAgents: FixCommentCandidateAgent[] = [
    ...repoWorkers.map((agent) => ({ // 本仓专属 Worker 列表
      agent, // 会话快照
      role: "repo-worker" as const, // 角色标识
      busy: isAgentBusyForDispatch(agent), // 实时忙碌态
    })), // 结束 Worker 映射
    ...leadAgents.map((agent) => ({ // 聚合 Lead 列表
      agent, // 会话快照
      role: "workspace-lead" as const, // 角色标识
      busy: isAgentBusyForDispatch(agent), // 实时忙碌态
    })), // 结束 Lead 映射
  ]; // 结束候选组装

  if (repoWorkers.length > 0) { // 第 1 级：优先本仓专属最近会话
    const top = repoWorkers[0]!; // 取最近活跃的本仓会话
    const busy = isAgentBusyForDispatch(top); // 判定忙碌态
    return { // 返回第 1 级默认目标
      repoId, // 目标子仓 ID
      defaultTarget: { // 指向本仓最近会话
        kind: "existing-agent", // 已有会话
        agentId: top.id, // 目标 ID
        role: "repo-worker", // 子仓 Worker
        busy, // 忙碌标志
        ...(busy ? { recommendedBusyBehavior: "steer" as const } : {}), // 忙碌时首次默认推荐 steer
      }, // 结束默认目标
      candidateAgents, // 返回全部合法可选会话
    }; // 结束返回
  } // 结束第 1 级

  if (leadAgents.length > 0) { // 第 2 级：无本仓专属会话则回退最近聚合 Lead
    const topLead = leadAgents[0]!; // 取最近活跃聚合 Lead
    const busy = isAgentBusyForDispatch(topLead); // 判定忙碌态
    return { // 返回第 2 级默认目标
      repoId, // 目标子仓 ID
      defaultTarget: { // 指向聚合 Lead
        kind: "existing-agent", // 已有会话
        agentId: topLead.id, // 目标 ID
        role: "workspace-lead", // 聚合 Lead
        busy, // 忙碌标志
        ...(busy ? { recommendedBusyBehavior: "steer" as const } : {}), // 忙碌时首次默认推荐 steer
      }, // 结束默认目标
      candidateAgents, // 返回可选 Lead 列表
    }; // 结束返回
  } // 结束第 2 级

  return { // 第 3 级：无本仓专属且无 Lead（含仅有兄弟仓 Worker 场景）默认新建目标子仓会话
    repoId, // 目标子仓 ID
    defaultTarget: { kind: "create-repo-session" }, // 默认新建目标子仓 Worker 会话
    candidateAgents: [], // 无合法已有会话（绝不暴露兄弟仓 Worker）
  }; // 结束第 3 级返回
} // 结束 resolveDefaultFixRoute

/**
 * 创建防连点并发屏障（TC-MRP2001-26）：同一时间仅允许一个投递批次运行，重复点击直接返回 `null`。
 */
export function createFixCommentsDispatchBarrier(): FixCommentsDispatchBarrier { // 导出并发屏障工厂
  let running = false; // 同步锁标志（同帧内即可拦截双击）
  return { // 返回屏障句柄
    isRunning: () => running, // 读取在途状态
    run: async <T>(task: () => Promise<T>): Promise<T | null> => { // 互斥执行异步任务
      if (running) return null; // 已在执行中直接拦截重复点击
      running = true; // 立即同步加锁
      try { // 执行实际投递任务
        return await task(); // 等待批次结束并返回结果
      } finally { // 无论成功失败均释放锁
        running = false; // 恢复可触发态
      } // 结束 try/finally
    }, // 结束 run
  }; // 结束句柄返回
} // 结束 createFixCommentsDispatchBarrier

/**
 * 改动原因：双保险检查会话是否显式声明为其他子仓专属 `service-worker`（P1-07）。
 * 业务背景：即便调用方未传入完整多仓列表（如仅含单个仓的最小调用），也能基于会话 metadata/labels 拦截已归属兄弟仓的 Worker。
 * 影响范围：dispatchRepoFixComments。
 */
function isExplicitlyBoundToOtherRepoWorker( // 双保险识别显式属于其他子仓的 service-worker 会话
  agent: FixCommentAgentSnapshot, // 确认瞬间最新会话快照
  targetRepo: RepoBinding, // 当前待投递目标子仓
): boolean { // 明确指向其他子仓 Worker 时返回 true
  const meta = (agent.metadata ?? null) as Record<string, unknown> | null; // 读取会话 metadata
  const labels = (agent.labels ?? null) as Record<string, string> | null; // 读取会话 labels
  const role =
    (typeof meta?.multiRepoRole === "string" ? meta.multiRepoRole : undefined) ??
    labels?.["paseo.multi-repo.role"]; // 读取多仓角色标识
  if (role !== "service-worker") return false; // 仅对子仓专属 Worker 做显式仓标识比对
  const boundRepoId =
    (typeof meta?.multiRepoRepoId === "string" ? meta.multiRepoRepoId.trim() : "") ||
    (labels?.["paseo.multi-repo.repo-id"]?.trim() ?? ""); // 读取绑定 repoId
  if (boundRepoId && boundRepoId !== targetRepo.id) return true; // 显式绑定到其他 repoId 直接拦截
  const boundAlias =
    (typeof meta?.multiRepoRepoAlias === "string" ? meta.multiRepoRepoAlias.trim() : "") ||
    (labels?.["paseo.multi-repo.repo-alias"]?.trim() ?? ""); // 读取绑定 alias
  if (boundAlias && boundAlias !== targetRepo.alias) return true; // 显式绑定到其他 alias 直接拦截
  return false; // 未发现他仓绑定冲突
} // 结束 isExplicitlyBoundToOtherRepoWorker

/**
 * 执行单个子仓的确认瞬间实时快照二次复核与 Paseo 0.18.1 SDK 投递（03 §3.3 / §4.8 / TC-MRP2001-24..26 / P1-07）。
 */
export async function dispatchRepoFixComments( // 导出单仓投递执行函数
  params: { // 单仓投递参数
    readonly workspaceId: string; // 多仓工作区 ID
    readonly workspaceRef: string | WorkspaceRef; // 工作区句柄引用
    readonly workspaceName?: string; // 可选工作区名
    readonly repos?: readonly RepoBinding[]; // 改动原因：可选工作区全量子仓列表；业务背景：P1-07 重算目标仓合法候选集；影响范围：dispatchRepoFixComments
    readonly getLatestRepos?: () => readonly RepoBinding[]; // 改动原因：可选确认瞬间最新仓绑定读取器；业务背景：P1-07 抵御弹窗期间拓扑变更；影响范围：dispatchRepoFixComments
    readonly group: FixCommentsBatchGroupInput; // 当前子仓待发分组与确认动作
    readonly sdk: FixCommentsDispatchSdk; // Paseo 0.18.1 SDK 客户端
    readonly getLatestAgents: () => readonly FixCommentAgentSnapshot[]; // 实时快照读取函数
    readonly resolveProviderModel: (repo: RepoBinding) => Promise<string | null>; // 按需解析模型函数
  },
): Promise<FixCommentsRepoDispatchResult> { // 返回结构化单仓投递结果
  const { workspaceId, workspaceRef, workspaceName, repos, getLatestRepos, group, sdk, getLatestAgents, resolveProviderModel } = params; // 解构参数
  const { repo, comments, action } = group; // 提取子仓、待发草稿与动作
  // 唯一最终 Prompt 构造出口：与弹窗预览 100% 同源脱敏，确保逐字一致
  const prompt = buildFixCommentsPrompt(repo, comments); // 生成脱敏修复 Prompt

  if (action.kind === "existing-agent") { // 分支 A：投递至已有会话（先执行确认瞬间实时二次复核：关闭/归属/忙碌）
    const latestAgents = getLatestAgents(); // 确认瞬间读取最新 Agent 列表
    const latestRepos = getLatestRepos?.() ?? repos ?? [repo]; // 确认瞬间读取最新工作区仓绑定集合
    const latest = latestAgents.find((a) => a.id === action.agentId); // 精确查找目标会话

    if (!latest || latest.status === "closed" || Boolean(latest.archivedAt) || latest.archived === true) { // 目标已关闭/归档/消失 -> 阻断保 draft
      return { // 返回阻断结果引导改选或新建
        repoId: repo.id, // 子仓 ID
        repoAlias: repo.alias, // 子仓别名
        ok: false, // 未发送
        outcome: "blocked_closed", // 已关闭/消失阻断码
        keepDraft: true, // 保留 draft
        latestAgentStatus: latest?.status, // 记录最新状态
        recommendedFallbacks: ["create-repo-session", "select-other"], // 引导新建或改选
        message: "目标会话已关闭或不可用，请改选其他会话或新建目标子仓会话。", // 中文提示
      }; // 结束阻断返回
    } // 结束关闭检查

    // P1-07：确认瞬间用最新会话与仓绑定重算该仓合法候选集，并叠加他仓 service-worker 双保险，杜绝会话归属变更后错投兄弟仓
    const latestRoute = resolveDefaultFixRoute(repo.id, latestAgents, latestRepos); // 复用侧边栏互斥分区重算目标仓合法候选集
    const stillValidCandidate = latestRoute.candidateAgents.some((c) => c.agent.id === action.agentId); // 核验所选 agentId 仍在合法候选集内
    if (!stillValidCandidate || isExplicitlyBoundToOtherRepoWorker(latest, repo)) { // 已不属于目标仓或合法 Lead 候选时阻断投递并保草稿
      return { // 返回归属变更阻断结果
        repoId: repo.id, // 子仓 ID
        repoAlias: repo.alias, // 子仓别名
        ok: false, // 未发送
        outcome: "blocked_reassigned", // 归属或候选资格变更阻断码
        keepDraft: true, // 严格保留 draft
        latestAgentStatus: latest.status, // 附带最新状态
        recommendedFallbacks: ["select-other", "create-repo-session"], // 引导重新选择目标会话或新建目标子仓会话
        message: "目标会话的归属或可用状态已变更，不再属于当前子仓合法候选，请重新选择目标会话或新建目标子仓会话。", // 明确中文指引
      }; // 结束归属变更阻断返回
    } // 结束归属重验

    const latestBusy = isAgentBusyForDispatch(latest); // 实时复核最新忙碌态（running / initializing / backgroundWork > 0）
    if (latestBusy && (!action.expectedBusy || !action.busyBehavior)) { // 原为 idle 或未明确选忙碌策略却刚转忙碌 -> 阻断保 draft
      return { // 返回阻断结果并首次推荐 steer 三选一
        repoId: repo.id, // 子仓 ID
        repoAlias: repo.alias, // 子仓别名
        ok: false, // 阻断发送
        outcome: "blocked_became_busy", // 刚转运行态阻断码
        keepDraft: true, // 保留 draft
        latestAgentStatus: latest.status, // 附带最新运行态
        recommendedBehavior: "steer", // 首次默认推荐 steer
        recommendedFallbacks: ["steer", "interrupt", "create-repo-session"], // 展示运行态三选一（绝无 queue）
        message: "目标会话刚变为运行中，请选择引导（steer）、打断（interrupt）或新建目标子仓会话。", // 中文提示
      }; // 结束阻断返回
    } // 结束刚转忙碌检查

    const agentTarget = latest.ref ?? latest.id; // 优先透传 AgentRef，否则用 agentId
    if (!latestBusy) { // 场景 A1：目标空闲 -> 直发 send(prompt)（不传 activeTurnBehavior）
      try { // 发起空闲直发
        await sdk.agents.ref(agentTarget).send(prompt); // 严禁传任何多余 options
        return { // 返回成功结果
          repoId: repo.id, // 子仓 ID
          repoAlias: repo.alias, // 子仓别名
          ok: true, // 投递成功
          outcome: "sent", // 已发状态
          keepDraft: false, // 允许转 sent
          sentToAgentId: latest.id, // 回写目标会话 ID
          prompt, // 返回实际投递文本
        }; // 结束成功返回
      } catch (err) { // 捕获空闲发送失败或超时
        const isTimeout = isDispatchTimeoutError(err); // 识别是否超时
        return { // 返回失败结果，保留 draft
          repoId: repo.id, // 子仓 ID
          repoAlias: repo.alias, // 子仓别名
          ok: false, // 投递失败
          outcome: "send_failed", // 发送失败码
          keepDraft: true, // 保留 draft
          isTimeout, // 透出超时标志
          recommendedFallbacks: ["create-repo-session"], // 可改用新建会话
          message: isTimeout
            ? "请求超时，消息可能已送达目标会话，请先核对目标会话记录后再决定是否重试。" // 超时严禁断定未投递
            : `发送失败：${sanitizeDispatchErrorMessage(err)}`, // 脱敏失败详情
        }; // 结束失败返回
      } // 结束 catch
    } // 结束空闲直发分支

    // 场景 A2：目标忙碌且用户已明确选定 steer 或 interrupt（运行时二次硬拦截非法 queue）
    const behavior = action.busyBehavior; // 读取用户明确选择的行为
    if (behavior !== "steer" && behavior !== "interrupt") { // 运行时防线：绝不允许任何非 steer/interrupt 值（含 queue）到达 SDK
      return { // 阻断非法模式
        repoId: repo.id, // 子仓 ID
        repoAlias: repo.alias, // 子仓别名
        ok: false, // 阻断发送
        outcome: "blocked_became_busy", // 要求重新选择
        keepDraft: true, // 保留 draft
        recommendedBehavior: "steer", // 推荐 steer
        recommendedFallbacks: ["steer", "interrupt", "create-repo-session"], // 合法三选一
        message: "请选择合法的忙碌投递方式（steer / interrupt / 新建子仓会话）。", // 中文提示
      }; // 结束防线返回
    } // 结束防线检查

    try { // 按用户明确选择调用 send(prompt, { activeTurnBehavior })
      await sdk.agents.ref(agentTarget).send(prompt, { activeTurnBehavior: behavior }); // 仅允许 steer 或 interrupt
      return { // 返回成功结果
        repoId: repo.id, // 子仓 ID
        repoAlias: repo.alias, // 子仓别名
        ok: true, // 投递成功
        outcome: "sent", // 已发
        keepDraft: false, // 允许转 sent
        sentToAgentId: latest.id, // 目标会话 ID
        prompt, // 实际投递文本
      }; // 结束成功返回
    } catch (err) { // 捕获 steer 被旧宿主拒绝或 interrupt 失败
      const isTimeout = isDispatchTimeoutError(err); // 识别是否超时
      if (behavior === "steer") { // steer 抛错：保留 draft，改推新建/interrupt，绝不自动调用降级
        return { // 返回 steer 失败引导结果
          repoId: repo.id, // 子仓 ID
          repoAlias: repo.alias, // 子仓别名
          ok: false, // 投递失败
          outcome: "steer_failed", // 标记 steer 失败
          keepDraft: true, // 严格保留 draft
          isTimeout, // 透出超时标志
          recommendedFallbacks: ["create-repo-session", "interrupt"], // 改推新建目标子仓会话或强制打断
          message: isTimeout
            ? "steer 请求超时，消息可能已送达目标会话，请先核对目标会话记录，或改用新建目标子仓会话 / 强制打断（interrupt）。"
            : `引导（steer）失败：${sanitizeDispatchErrorMessage(err)}。已保留草稿，请改用新建目标子仓会话或强制打断（interrupt）。`,
        }; // 结束 steer 失败返回
      } // 结束 steer 失败分支
      return { // interrupt 失败结果
        repoId: repo.id, // 子仓 ID
        repoAlias: repo.alias, // 子仓别名
        ok: false, // 投递失败
        outcome: "send_failed", // 发送失败码
        keepDraft: true, // 保留 draft
        isTimeout, // 超时标志
        recommendedFallbacks: ["create-repo-session"], // 引导改用新建会话
        message: isTimeout
          ? "请求超时，消息可能已送达目标会话，请先核对目标会话记录后再决定是否重试。"
          : `发送失败：${sanitizeDispatchErrorMessage(err)}`,
      }; // 结束 interrupt 失败返回
    } // 结束 catch
  } // 结束已有会话分支

  // 分支 B：新建会话（先解析可用 Provider/Model）
  const providerModel = await resolveProviderModel(repo); // 按需解析合法 "provider/model"
  if (!providerModel) { // 无可用 Provider/Model 时优雅阻断保留 draft
    return { // 返回模型缺失提示
      repoId: repo.id, // 子仓 ID
      repoAlias: repo.alias, // 子仓别名
      ok: false, // 未创建
      outcome: "provider_missing", // 缺少模型配置
      keepDraft: true, // 保留 draft
      message: "未找到可用模型，请先在 Paseo 中配置默认 Provider 后重试。", // 中文指引
    }; // 结束返回
  } // 结束模型校验

  if (action.kind === "create-repo-session") { // 分支 B1：新建子仓 Worker 会话（复用 buildRepoSessionCreateOptions）
    const rawOptions = buildRepoSessionCreateOptions({ // 调用标准子仓 Worker 构造器
      workspaceId, // 工作区 ID
      repo, // 目标子仓绑定
      providerModel, // 模型标识
      title: action.title ?? `Fix comments · ${repo.alias}`, // 构造器会自动补齐 `[alias]` 前缀
    }); // 结束选项构造
    // 严格解构仅透传 PaseoWorkspaceAgentCreateOptions 允许字段，剔除外层 cwd 与 workspaceId
    const { config, title, metadata, labels } = rawOptions; // 保证不传外层 cwd / workspaceId / initialPrompt
    try { // 经工作区句柄创建 Worker 会话并透传公开字段 prompt
      const handle = await sdk.workspaces.ref(workspaceRef).agents.create({ // Paseo 0.18.1 官方工作区创建路径
        config, // 模型配置
        title, // 子仓前缀标题
        metadata, // 含 multiRepoRole:"service-worker" 与全量子仓字段
        labels, // 含 paseo.multi-repo.* 子仓标签
        prompt, // 经唯一出口脱敏后的最终 Prompt
      }); // 等待返回 PaseoAgentHandle
      return { // 返回创建并投递成功结果
        repoId: repo.id, // 子仓 ID
        repoAlias: repo.alias, // 子仓别名
        ok: true, // 投递成功
        outcome: "created_repo_session", // 新建子仓会话成功
        keepDraft: false, // 允许将该仓标为 sent
        sentToAgentId: handle.id, // 严格回写返回的真实 handle.id
        prompt, // 返回实际投递文本
      }; // 结束成功返回
    } catch (err) { // 捕获新建 Worker 会话异常
      const isTimeout = isDispatchTimeoutError(err); // 判定是否超时
      return { // 返回失败结果，保留 draft
        repoId: repo.id, // 子仓 ID
        repoAlias: repo.alias, // 子仓别名
        ok: false, // 创建失败
        outcome: "create_failed", // 新建失败码
        keepDraft: true, // 保留 draft
        isTimeout, // 超时标志
        message: isTimeout
          ? "新建子仓会话超时，会话可能已创建，请先核对会话列表记录后再决定是否重试。"
          : `新建子仓会话失败：${sanitizeDispatchErrorMessage(err)}`,
      }; // 结束失败返回
    } // 结束 catch
  } // 结束新建子仓 Worker 分支

  // 分支 B2：新建聚合 Lead 会话（复用 buildWorkspaceRootSessionCreateOptions，严禁带任何子仓 metadata/labels）
  const rootOptions = buildWorkspaceRootSessionCreateOptions({ // 调用聚合根会话构造器
    providerModel, // 模型标识
    workspaceName, // 工作区名
    title: action.title, // 可选标题
  }); // 结束选项构造
  try { // 仅传 config / title / prompt 调用 workspaces.ref(ws).agents.create
    const handle = await sdk.workspaces.ref(workspaceRef).agents.create({ // 严格仅传 3 个公开字段
      config: rootOptions.config, // 模型配置
      title: rootOptions.title, // 聚合会话标题
      prompt, // 经唯一出口脱敏后的最终 Prompt
    }); // 等待返回 PaseoAgentHandle
    return { // 返回创建并投递成功结果
      repoId: repo.id, // 子仓 ID
      repoAlias: repo.alias, // 子仓别名
      ok: true, // 投递成功
      outcome: "created_workspace_session", // 新建聚合 Lead 会话成功
      keepDraft: false, // 允许将该仓标为 sent
      sentToAgentId: handle.id, // 严格回写返回的真实 handle.id
      prompt, // 返回实际投递文本
    }; // 结束成功返回
  } catch (err) { // 捕获新建 Lead 会话异常
    const isTimeout = isDispatchTimeoutError(err); // 判定是否超时
    return { // 返回失败结果，保留 draft
      repoId: repo.id, // 子仓 ID
      repoAlias: repo.alias, // 子仓别名
      ok: false, // 创建失败
      outcome: "create_failed", // 新建失败码
      keepDraft: true, // 保留 draft
      isTimeout, // 超时标志
      message: isTimeout
        ? "新建聚合会话超时，会话可能已创建，请先核对会话列表记录后再决定是否重试。"
        : `新建聚合会话失败：${sanitizeDispatchErrorMessage(err)}`,
    }; // 结束失败返回
  } // 结束 catch
} // 结束 dispatchRepoFixComments

/**
 * 逐仓独立执行 Fix comments 批量投递（03 §3.3 / TC-MRP2001-26）：
 * 一仓成功即刻回调 `onRepoSucceeded` 仅将该仓转 `sent`；另一仓失败或阻断保持 `draft` 互不牵连。
 */
export async function dispatchFixCommentsBatch( // 导出多仓独立投递协调器
  input: DispatchFixCommentsBatchInput, // 批量投递完整上下文
): Promise<FixCommentsRepoDispatchResult[]> { // 返回每仓独立结果列表
  const results: FixCommentsRepoDispatchResult[] = []; // 收集全部子仓结果
  const fallbackRepos = input.repos ?? input.groups.map((g) => g.repo); // P1-07：透传全量仓列表（缺省回退本次批次子仓集）
  for (const group of input.groups) { // 逐仓独立投递，避免单仓异常中断其他仓
    if (group.comments.length === 0) continue; // 跳过空草稿分组
    const repoResult = await dispatchRepoFixComments({ // 执行单仓复核与 SDK 投递
      workspaceId: input.workspaceId, // 工作区 ID
      workspaceRef: input.workspaceRef, // 工作区句柄引用
      workspaceName: input.workspaceName, // 工作区展示名
      repos: fallbackRepos, // 透传工作区子仓列表供重算候选集
      getLatestRepos: input.getLatestRepos, // 透传确认瞬间最新子仓读取器
      group, // 当前子仓分组与目标动作
      sdk: input.sdk, // Paseo 0.18.1 SDK
      getLatestAgents: input.getLatestAgents, // 实时快照读取函数
      resolveProviderModel: input.resolveProviderModel, // 模型解析回调
    }); // 等待该仓投递结束
    if (repoResult.ok && repoResult.sentToAgentId) { // 仅成功仓立即标记为 sent
      input.onRepoSucceeded?.( // 回调上层将本仓对应批注转 sent 并写 sentToAgentId
        group.repo.id, // 成功子仓 ID
        group.comments.map((c) => c.id), // 本仓全部已投递批注 ID
        repoResult.sentToAgentId, // 真实目标或新建会话 handle.id
      ); // 结束成功回调
    } // 结束成功判断
    results.push(repoResult); // 记录本仓结果
  } // 结束逐仓遍历
  return results; // 返回全部分仓结果
} // 结束 dispatchFixCommentsBatch
