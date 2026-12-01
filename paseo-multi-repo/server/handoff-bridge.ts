import crypto from "node:crypto"; // 改动原因：引入 Node 加密库生成幂等投递所需的随机 messageId；业务背景：TC-MRS001-19 两步 send 幂等契约；影响范围：server/handoff-bridge.ts
import type { PaseoAgentConfig, PaseoWorkspaceAgentCreateOptions } from "@getpaseo/client"; // 改动原因：引入真实 Paseo SDK 0.18.1 Agent 创建配置类型（P0-03）；业务背景：以真实 SDK 契约约束 config.provider 组合格式，杜绝手写任意 Record 掩盖参数错误；影响范围：server/handoff-bridge.ts
import type { MultiRepoMeta, UpgradedFromHandoff, UpgradeHandoffResult } from "../shared/schema"; // 改动原因：仅依赖本插件自身共享 Schema 类型（严禁引用 context-handoff/）；业务背景：DEC-MRS001-02 自包含跨工作区 Handoff 桥接；影响范围：server/handoff-bridge.ts

// 改动原因：定义分页拉取与摘要体积硬边界常量；业务背景：TC-MRS001-19 约束最近 500 条 + 截断补头 15 条 + 严格 <= 4096 UTF-8 字节；影响范围：server/handoff-bridge.ts
const TIMELINE_PAGE_LIMIT = 200; // 单次 timeline.refetch 最大条数
const TIMELINE_MAX_TAIL_ENTRIES = 500; // 尾部逆向分页最大保留条数
const TIMELINE_HEAD_PATCH_LIMIT = 15; // 发生截断时补拉的头部锚点条数
const SUMMARY_MAX_UTF8_BYTES = 4096; // 投递摘要的严格 UTF-8 字节上限
const LAST_ERROR_MAX_CHARS = 1000; // 持久化 lastError 字段最大字符长度（对齐 UpgradedFromHandoffSchema）
const MAX_TIMELINE_PAGES = 20; // 防御异常游标死循环的最大翻页上限

/**
 * 改动原因：定义源会话刷新快照的最小结构；
 * 业务背景：同时兼容 Paseo SDK 包装格式 `{ agent }` 与扁平快照，读取归属与模型配置；
 * 影响范围：server/handoff-bridge.ts、server/provisioner.ts。
 */
export interface HandoffBridgeAgentSnapshot { // 源会话刷新快照最小子集
  readonly id?: string; // 会话 ID
  readonly workspaceId?: string | null; // 所属工作区 ID（用于正向归属校验）
  readonly provider?: string | null; // 模型提供方
  readonly model?: string | null; // 模型 ID
  readonly runtimeInfo?: { readonly model?: string | null } | null; // 改动原因：补充 SDK 0.18.1 runtimeInfo.model 兜底字段（P0-03）；业务背景：源会话顶层 model 为空时可读取运行时模型；影响范围：server/handoff-bridge.ts
  readonly currentModeId?: string | null; // 当前会话模式 ID
  readonly thinkingOptionId?: string | null; // 思考强度选项
  readonly effectiveThinkingOptionId?: string | null; // 实际生效思考强度选项（兜底）
  readonly options?: Record<string, unknown> | null; // 提供方扩展选项
  readonly title?: string | null; // 会话展示标题
  readonly archivedAt?: string | null; // 归档时间戳（非空视为不可移交）
  readonly background?: boolean | null; // 后台会话标记（为 true 视为不可移交）
  readonly internal?: boolean | null; // 内部会话标记（为 true 视为不可移交）
} // 结束 HandoffBridgeAgentSnapshot 定义

/**
 * 改动原因：定义 timeline 分页游标结构；
 * 业务背景：适配 Paseo `timeline.refetch` 的 `tail` / `before` / `after` 游标翻页协议；
 * 影响范围：server/handoff-bridge.ts。
 */
export interface HandoffBridgeTimelineCursor { // 时间线游标结构
  readonly epoch?: string; // 时间线纪元标识
  readonly seq?: number; // 时间线条目序号
} // 结束 HandoffBridgeTimelineCursor 定义

/**
 * 改动原因：定义真实协议 `AgentTimelineSeqRangeSchema` 序列范围结构（P1-01）；
 * 业务背景：对齐 `@getpaseo/protocol` 0.18.1 `sourceSeqRanges` 字段以支持折叠条目准确去重；
 * 影响范围：server/handoff-bridge.ts。
 */
export interface HandoffBridgeTimelineSeqRange { // 原始序列号区间结构
  readonly startSeq: number; // 区间起始序号
  readonly endSeq: number; // 区间结束序号
} // 结束 HandoffBridgeTimelineSeqRange 定义

/**
 * 改动原因：按 `@getpaseo/protocol` 0.18.1 `AgentTimelineEntryPayloadSchema` 定义单条 timeline 结构（P1-01）；
 * 业务背景：真实协议使用 `seqStart`/`seqEnd`/`sourceSeqRanges` 而非 `seq`，避免 `entry.seq` 为 undefined 吞掉全部后续消息；
 * 影响范围：server/handoff-bridge.ts。
 */
export interface HandoffBridgeTimelineEntry { // 单条时间线条目结构（主契约采用 seqStart/seqEnd/sourceSeqRanges）
  readonly seqStart?: number; // 真实协议条目起始序号
  readonly seqEnd?: number; // 真实协议条目结束序号
  readonly sourceSeqRanges?: readonly HandoffBridgeTimelineSeqRange[]; // 真实协议折叠前的原始序号区间集合
  readonly seq?: number; // 历史单测最小兼容字段（当且仅当 seqStart/seqEnd 均缺失时回退）
  readonly item?: unknown; // 时间线载荷由 SDK 解码，摘要读取前再检查可用字段
  readonly timestamp?: string; // 可选时间戳
  readonly turnId?: string; // 可选回合 ID
} // 结束 HandoffBridgeTimelineEntry 定义

/**
 * 改动原因：定义 timeline.refetch 返回的分页响应结构；
 * 业务背景：对齐 Paseo FetchAgentTimelinePayload 结构，支持判断截断与补头；
 * 影响范围：server/handoff-bridge.ts、server/provisioner.ts。
 */
export interface HandoffBridgeTimelinePage { // 时间线分页响应结构
  readonly epoch?: string | null; // 纪元标识
  readonly window?: { // 完整时间线序号窗口
    readonly minSeq?: number; // 最小序号
    readonly maxSeq?: number; // 最大序号
    readonly nextSeq?: number; // 下一待分配序号
  } | null; // 允许窗口字段为空
  readonly startCursor?: HandoffBridgeTimelineCursor | null; // 当前页起始游标（供 before 翻页）
  readonly endCursor?: HandoffBridgeTimelineCursor | null; // 当前页结束游标（供 after 翻页）
  readonly hasOlder?: boolean; // 是否仍有更早条目
  readonly hasNewer?: boolean; // 是否仍有更新条目
  readonly entries?: readonly HandoffBridgeTimelineEntry[]; // 当前页条目列表
  readonly error?: unknown; // 协议级错误字段
} // 结束 HandoffBridgeTimelinePage 定义

/**
 * 改动原因：导出自包含跨工作区 Handoff 所需的最小宿主 Paseo API 契约；
 * 业务背景：零依赖 `context-handoff/` 插件，既兼容真实 `@getpaseo/client` 也兼容单测 mock 与 `ProvisionerPaseoApi`；
 * 影响范围：server/handoff-bridge.ts、server/provisioner.ts、tests/handoff-bridge.test.ts。
 */
export interface HandoffBridgePaseoApi { // Handoff 最小宿主 API 契约
  readonly workspaces: { // 目标工作区会话创建能力
    ref(workspaceId: string): { // 按工作区 ID 获取句柄
      readonly id?: string; // 可选工作区 ID
      readonly agents?: { // 工作区下创建会话子接口
        create?(options: PaseoWorkspaceAgentCreateOptions & { cwd?: string }): Promise<{ readonly id: string }>; // 改动原因：收紧为真实 PaseoWorkspaceAgentCreateOptions 类型（P0-03）；业务背景：强制编译期核验 config.provider 为组合格式且不传裸 model；影响范围：HandoffBridgePaseoApi
      }; // 结束 agents 子接口
    }; // 结束工作区句柄
  }; // 结束 workspaces 子接口
  readonly agents?: { // 源/目标会话刷新、时间线拉取与消息投递能力
    ref?(agentId: string): { // 按会话 ID 获取句柄
      refresh?(): Promise< // 按 SDK 无参调用读取单个会话快照（兼容包装与扁平格式）
        | HandoffBridgeAgentSnapshot // 扁平快照格式
        | { readonly agent?: HandoffBridgeAgentSnapshot | null } // Paseo SDK 包装格式
        | null // 不存在返回 null
      >; // 结束 refresh 定义
      readonly timeline?: { // 时间线只读子接口
        refetch?(options?: Record<string, unknown>): Promise<HandoffBridgeTimelinePage | null>; // 分页拉取时间线
      }; // 结束 timeline 子接口
      send?(text: string, options?: { messageId?: string }): Promise<unknown>; // 幂等投递摘要消息
    }; // 结束会话句柄
  }; // 结束 agents 子接口
} // 结束 HandoffBridgePaseoApi 定义

/**
 * 改动原因：定义 `executeUpgradeHandoff` 的完整入参结构；
 * 业务背景：封装首次升级与幂等重试共用的 Handoff 状态机，并通过回调解耦元数据落盘；
 * 影响范围：server/handoff-bridge.ts、server/provisioner.ts、tests/handoff-bridge.test.ts。
 */
export interface ExecuteUpgradeHandoffParams { // Handoff 编排主入口参数
  readonly paseo: HandoffBridgePaseoApi; // 宿主 Paseo API 最小子集
  readonly targetWorkspaceId: string; // 目标新多仓工作区 ID
  readonly targetTitle: string; // 目标新多仓展示标题
  readonly targetMeta: MultiRepoMeta; // 目标新多仓元数据（用于渲染拓扑摘要）
  readonly sourceWorkspaceId: string; // 源原生单仓工作区 ID
  readonly sourceAgentId: string; // 待移交的源会话 ID
  readonly isRetry: boolean; // 是否为重试调用
  readonly existingHandoff?: UpgradedFromHandoff; // 已持久化的 Handoff 状态（用于续传与幂等直返）
  readonly persistHandoffState: (next: UpgradedFromHandoff) => Promise<void>; // 状态变更持久化回调
} // 结束 ExecuteUpgradeHandoffParams 定义

// 改动原因：定义敏感凭据脱敏正则规则集；业务背景：防止源会话中的 Bearer/API Key/Cookie/私钥等凭据泄露至新会话摘要或错误日志；影响范围：redactSecrets
const SECRET_PATTERNS: ReadonlyArray<{ readonly pattern: RegExp; readonly replacement: string }> = [ // 按高危到通用顺序编排脱敏规则
  { // 匹配多行 PEM 私钥块
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, // 覆盖 RSA/EC/OPENSSH 等私钥块
    replacement: "[REDACTED_PRIVATE_KEY]", // 替换为统一私钥脱敏占位符
  }, // 结束 PEM 规则
  { // 匹配 Authorization Bearer 凭据头与裸 Bearer Token
    pattern: /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{4,}/gi, // 命中 Bearer 后紧跟的令牌值
    replacement: "$1 [REDACTED]", // 保留 Bearer 前缀、遮盖令牌正文
  }, // 结束 Bearer 规则
  { // 匹配 Basic Auth 凭据头
    pattern: /\b(Basic)\s+[A-Za-z0-9+/=]{6,}/gi, // 命中 Basic Base64 凭据
    replacement: "$1 [REDACTED]", // 保留 Basic 前缀、遮盖凭据正文
  }, // 结束 Basic 规则
  { // 改动原因：新增结构化 JSON/日志引号包裹敏感字段脱敏规则（P1-05）；业务背景：覆盖 `"token": "..."`、`"api_key": "..."`、`"password": "..."`、`"authorization": "..."` 及转义引号形态防止原凭据泄露；影响范围：redactSecrets
    pattern: /((?:\\?["'])(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|session[_-]?id|set-cookie|cookie|authorization|token|password|passwd|pwd|secret)(?:\\?["'])\s*[:=]\s*)(?:\\?"(?:[^"\\\r\n]|\\.)*\\?"|\\?'(?:[^'\\\r\n]|\\.)*\\?'|[^\s,}\]"']+)/gi, // 精准匹配 JSON 引号键及其引号/非引号值
    replacement: '$1"[REDACTED]"', // 保留引号键名与分隔符、遮盖敏感值正文
  }, // 结束结构化引号字段规则
  { // 改动原因：扩展通用键值规则纳入 authorization 并修剪右括号边界（P1-05）；业务背景：同步覆盖无引号日志与 HTTP 头中的 authorization 等敏感键值；影响范围：redactSecrets
    pattern: /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|session[_-]?id|set-cookie|cookie|authorization|token|password|passwd|pwd|secret)\b(\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;"'}\]]+)/gi, // 精准命中 key=value 或 key: value 形式
    replacement: "$1$2[REDACTED]", // 保留字段名与分隔符、遮盖敏感值
  }, // 结束键值对规则
  { // 匹配常见云厂商/平台令牌前缀（GitHub/OpenAI/Slack/AWS 等）
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat|sk|pk|xoxb|xoxp|xoxa|xoxr|AKIA)[_-]?[A-Za-z0-9_-]{8,}\b/g, // 命中高置信度令牌前缀
    replacement: "[REDACTED]", // 整体替换为脱敏占位符
  }, // 结束前缀规则
]; // 结束脱敏规则集

/**
 * 改动原因：对摘要正文或错误信息执行敏感凭据脱敏；
 * 业务背景：TC-MRS001-19 要求投递给目标 Lead 的摘要及落盘 lastError 严禁残留 Bearer/api_key/cookie/token 等敏感值；
 * 影响范围：server/handoff-bridge.ts、tests/handoff-bridge.test.ts。
 */
export function redactSecrets(text: string): string { // 导出敏感信息脱敏纯函数
  if (!text) return ""; // 空字符串直接返回
  let redacted = text; // 初始化待脱敏副本
  for (const rule of SECRET_PATTERNS) { // 依次套用全部脱敏规则
    redacted = redacted.replace(rule.pattern, rule.replacement); // 执行全局正则替换
  } // 结束规则遍历
  return redacted; // 返回脱敏结果
} // 结束 redactSecrets

/**
 * 改动原因：按 UTF-8 字节数严格截断文本而不破坏多字节字符与代理对；
 * 业务背景：TC-MRS001-19 要求投递摘要严格 <= 4096 UTF-8 字节，且避免中文/Emoji 被按码元截断产生乱码；
 * 影响范围：server/handoff-bridge.ts、tests/handoff-bridge.test.ts。
 */
export function truncateUtf8Bytes(text: string, maxBytes: number): string { // 导出严格 UTF-8 字节截断纯函数
  if (maxBytes <= 0 || !text) return ""; // 上限非法或文本为空时返回空串
  if (Buffer.byteLength(text, "utf8") <= maxBytes) { // 已在字节预算内时原样返回
    return text; // 零额外拷贝直接返回
  } // 结束无需截断判断

  const suffix = "\n...[truncated]"; // 定义截断尾部提示标记
  const suffixBytes = Buffer.byteLength(suffix, "utf8"); // 计算提示标记字节数
  const useSuffix = maxBytes > suffixBytes + 4; // 预算充足时才附加截断标记
  const budget = useSuffix ? maxBytes - suffixBytes : maxBytes; // 计算正文可用字节上限

  let usedBytes = 0; // 已累计字节数
  const chunks: string[] = []; // 按完整 Unicode 码点收集安全前缀
  for (const codePoint of text) { // 使用字符串迭代器按完整 Unicode 码点遍历避免拆分代理对
    const charBytes = Buffer.byteLength(codePoint, "utf8"); // 计算当前码点 UTF-8 字节数
    if (usedBytes + charBytes > budget) { // 超出预算立即停止累加
      break; // 结束遍历
    } // 结束预算判断
    chunks.push(codePoint); // 收录当前完整码点
    usedBytes += charBytes; // 累加已用字节数
  } // 结束码点遍历

  return useSuffix ? `${chunks.join("")}${suffix}` : chunks.join(""); // 拼装最终安全截断文本
} // 结束 truncateUtf8Bytes

// 改动原因：收紧 thinkingOptionId 正向语义与前置谓词正则并独立抽离语义正则（P1-04 F3）；业务背景：防止 "thinkingOptionId is valid but model is invalid" 跨子句/换主语误判及结构化 issues 缺少原因校验触发二次 -no-thinking create；影响范围：isUnsupportedThinkingOptionError
const THINKING_FIELD_TOKEN_RE = /^thinking(?:optionid|_option(?:_id)?|\s+option)$/i; // 精确匹配结构化字段名
const THINKING_ERROR_CODE_RE = /^(?:unsupported|invalid|unknown|disallowed)_thinking_option(?:_id)?$/i; // 精确匹配结构化错误码
const THINKING_REASON_SEMANTIC_RE = /\b(?:unsupported|not\s+supported|does\s+not\s+support|invalid|unknown|unrecognized|rejected|disallowed|not\s+allowed)\b/i; // 统一匹配不支持/无效语义谓词
const THINKING_BEFORE_REASON_RE = /\b["'`]?thinking(?:OptionId|_option(?:_id)?|\s+option)["'`]?(?:\s*=\s*(?:["'`][^\s"'`,.;()]{1,32}["'`]|[A-Za-z0-9._-]{1,32})|\s+(?:value\s+)?["'`][^\s"'`,.;()]{1,32}["'`])?(?:\s*[:=]\s*|\s+(?:(?:is|are|was|were)\s+)?(?:(?:an?|currently)\s+)?)(?:unsupported|not\s+supported|does\s+not\s+support|invalid|unknown|unrecognized|rejected|disallowed|not\s+allowed)\b/i; // 仅允许紧邻赋值或直接系动词修饰，严禁跨越 but/and/model/valid 等子句
const REASON_BEFORE_THINKING_RE = /\b(?:unsupported|not\s+supported|does\s+not\s+support|invalid|unknown|unrecognized|rejected|disallowed|not\s+allowed)\s+(?:value\s+(?:for|of)\s+|parameter\s+|field\s+|option\s+)?["'`]?thinking(?:OptionId|_option(?:_id)?|\s+option)["'`]?\b/i; // 谓词在前、thinkingOptionId 紧跟修饰

/**
 * 改动原因：精准识别仅由 `thinkingOptionId` 不支持导致的建会话错误（P1-04）；
 * 业务背景：TC-MRS001-19 严禁在超时、模型无效等无关错误时误触发 `-no-thinking` 降级创建造成双建会话；
 * 影响范围：server/handoff-bridge.ts、tests/handoff-bridge.test.ts。
 */
export function isUnsupportedThinkingOptionError(err: unknown): boolean { // 导出精确 thinkingOptionId 降级错误判定纯函数
  if (err && typeof err === "object") { // 改动原因：结构化错误优先核验 issues/details 列表再评估顶层 code/field（P1-04）；业务背景：防止混合错误或超时 issues 借顶层字段误触发二次 -no-thinking create；影响范围：server/handoff-bridge.ts
    const record = err as Record<string, unknown>; // 读取结构化属性
    const issues = Array.isArray(record.issues) ? record.issues : Array.isArray(record.details) ? record.details : null; // 改动原因：提前提取 Zod/校验数组 issues/details（P1-04）；业务背景：混合包装错误下 issues 必须优先于顶层 code/field 排他生效；影响范围：isUnsupportedThinkingOptionError
    if (issues && issues.length > 0) { // 改动原因：先于顶层 rawCode/explicitField 核验结构化问题列表（P1-04）；业务背景：避免外层 UNSUPPORTED_THINKING_OPTION 或 field=thinkingOptionId 掩盖 model 等其他字段错误；影响范围：isUnsupportedThinkingOptionError
      let hasFieldScopedIssue = false; // 标记列表中是否存在字段级结构化校验项
      let hasOtherFieldIssue = false; // 标记是否存在非 thinkingOptionId 字段错误
      let matchedThinkingIssue = false; // 标记是否存在明确归因且语义不支持的 thinkingOptionId 项
      for (const issue of issues) { // 遍历全部结构化问题条目
        if (!issue || typeof issue !== "object") continue; // 忽略非对象项
        const item = issue as Record<string, unknown>; // 转为对象视图
        const itemCode = typeof item.code === "string" ? item.code.trim() : ""; // 提取单项自身错误码
        const pathParts = Array.isArray(item.path) ? item.path.map((p) => String(p).trim()).filter(Boolean) : []; // 提取规范化路径数组
        const fieldName = typeof item.field === "string" ? item.field.trim() : typeof item.param === "string" ? item.param.trim() : ""; // 提取单项字段名
        const targetsThinking = pathParts.some((p) => THINKING_FIELD_TOKEN_RE.test(p)) || (fieldName ? THINKING_FIELD_TOKEN_RE.test(fieldName) : false); // 判定该项是否指向 thinkingOptionId
        const hasCodeMatch = Boolean(itemCode && THINKING_ERROR_CODE_RE.test(itemCode)); // 判定该项自身错误码是否明确命中 thinking 不支持码
        if (targetsThinking || hasCodeMatch) { // 该项指向 thinkingOptionId 字段或携带其专属错误码
          hasFieldScopedIssue = true; // 记为存在字段级结构化项
          const itemReason = [item.message, item.reason].filter((v): v is string => typeof v === "string" && v.trim().length > 0).join(" "); // 仅读取该项自身 message/reason，绝不回落外层错误串味
          if (hasCodeMatch || (itemReason && THINKING_REASON_SEMANTIC_RE.test(itemReason))) { // 必须同时满足专属错误码或单项不支持/无效语义
            matchedThinkingIssue = true; // 记录单项命中
          } // 结束单项语义校验
        } else if (pathParts.length > 0 || fieldName) { // 存在明确指向非 thinkingOptionId 的其他字段错误
          hasFieldScopedIssue = true; // 记为存在字段级结构化项
          hasOtherFieldIssue = true; // 存在其他字段错误时绝不允许仅剥离 thinkingOptionId 重试
        } // 结束字段分流
      } // 结束 issues 遍历
      if (hasOtherFieldIssue) { // 改动原因：存在非 thinkingOptionId 字段错误时无视顶层 code/field 立即返回 false（P1-04）；业务背景：混合错误严禁误降级；影响范围：isUnsupportedThinkingOptionError
        return false; // 防止其他字段错误触发无效二次 create
      } // 结束其他字段短路
      if (hasFieldScopedIssue) { // 改动原因：存在字段级结构化项时以单项语义校验结果为唯一依据（P1-04）；业务背景：防止仅含 temporary timeout 的 issues 借顶层 code 绕过；影响范围：isUnsupportedThinkingOptionError
        return matchedThinkingIssue; // 仅当单项语义确为不支持/无效时返回 true
      } // 结束字段级结构化列表短路
    } // 结束 issues 判定

    const rawCode = typeof record.code === "string" ? record.code.trim() : ""; // 改动原因：仅在不存在字段级结构化问题列表后评估顶层错误码（P1-04）；业务背景：保留纯顶层 code 合法降级能力；影响范围：isUnsupportedThinkingOptionError
    if (rawCode && THINKING_ERROR_CODE_RE.test(rawCode)) { // 命中明确的 thinkingOption 不支持错误码
      return true; // 结构化确诊
    } // 结束错误码判定

    const explicitField = // 改动原因：仅在不存在字段级结构化问题列表与顶层错误码后评估顶层显式字段（P1-04）；业务背景：保留纯顶层 field 合法降级能力；影响范围：isUnsupportedThinkingOptionError
      typeof record.field === "string" // 读取 field 属性
        ? record.field.trim() // 去除首尾空白
        : typeof record.param === "string" // 兼容 param 属性
          ? record.param.trim() // 去除首尾空白
          : ""; // 无显式字段名时为空串
    if (explicitField) { // 结构化错误已明确归因到具体字段时，仅当该字段为 thinkingOptionId 才允许返回 true
      if (!THINKING_FIELD_TOKEN_RE.test(explicitField)) { // 明确指向 model 等其他字段时立刻短路返回 false
        return false; // 拒绝误降级
      } // 结束其他字段短路
      const msg = formatUnknownError(err); // 提取关联描述
      return THINKING_REASON_SEMANTIC_RE.test(msg); // 复用统一语义正则核验存在不支持/无效语义
    } // 结束显式字段判定
  } // 结束结构化判定

  const message = formatUnknownError(err); // 提取错误描述文本
  if (!message) return false; // 空错误文本不触发降级
  return REASON_BEFORE_THINKING_RE.test(message) || THINKING_BEFORE_REASON_RE.test(message); // 仅当不支持/无效语义直接修饰 thinkingOptionId 时返回 true
} // 结束 isUnsupportedThinkingOptionError

/**
 * 改动原因：统一格式化任意异常为可读字符串；
 * 业务背景：供错误判定、脱敏落盘与返回体构造复用；
 * 影响范围：server/handoff-bridge.ts 内部。
 */
function formatUnknownError(err: unknown): string { // 将未知异常转为文本
  if (err instanceof Error) return err.message; // 优先取 Error.message
  if (typeof err === "string") return err; // 字符串原样返回
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") { // 兼容类 Error 对象
    return (err as { message: string }).message; // 返回对象 message 字段
  } // 结束类 Error 对象判断
  return String(err ?? ""); // 兜底字符串化
} // 结束 formatUnknownError

/**
 * 改动原因：对持久化 `lastError` 执行脱敏并裁剪至 Schema 1000 字符上限；
 * 业务背景：避免错误堆栈包含敏感 token 或超长字符串破坏 UpgradedFromHandoffSchema 校验；
 * 影响范围：server/handoff-bridge.ts 内部。
 */
function sanitizeLastError(message: string): string { // 脱敏并限长错误信息
  const redacted = redactSecrets(message).trim(); // 先执行敏感凭据脱敏并去首尾空白
  if (redacted.length <= LAST_ERROR_MAX_CHARS) { // 未超限时直接返回
    return redacted || "Unknown handoff error"; // 兜底非空错误描述
  } // 结束未超限判断
  return `${redacted.slice(0, LAST_ERROR_MAX_CHARS - 3)}...`; // 截断并附省略号满足 max(1000) 约束
} // 结束 sanitizeLastError

/**
 * 改动原因：兼容解包 `agents.ref(id).refresh()` 的 `{ agent }` 包装结构与扁平快照；
 * 业务背景：真实 `@getpaseo/client` 返回 `{ agent }` 而部分历史测试桩返回扁平对象；
 * 影响范围：server/handoff-bridge.ts 内部。
 */
function unwrapAgentSnapshot( // 统一解包会话刷新响应
  raw: HandoffBridgeAgentSnapshot | { readonly agent?: HandoffBridgeAgentSnapshot | null } | null | undefined, // 原始 refresh 返回值
): HandoffBridgeAgentSnapshot | null { // 返回归一化快照或 null
  if (!raw || typeof raw !== "object") return null; // 空值或非对象返回 null
  if ("agent" in raw) { // 命中 `{ agent }` 包装格式
    return raw.agent ?? null; // 解包内部 agent 对象
  } // 结束包装分支
  return raw as HandoffBridgeAgentSnapshot; // 返回扁平快照
} // 结束 unwrapAgentSnapshot

/**
 * 改动原因：统一解析真实 `@getpaseo/protocol` 0.18.1 `seqStart`/`seqEnd`/`sourceSeqRanges` 序列边界与去重键（P1-01）；
 * 业务背景：真实协议无 `entry.seq`，直接以 `entry.seq` 为主键会导致 `undefined` 冲突吞掉所有后续消息；
 * 影响范围：server/handoff-bridge.ts。
 */
function resolveTimelineEntryBounds(entry: HandoffBridgeTimelineEntry): { // 解析单条时间线条目的权威序号区间与唯一去重键
  readonly startSeq: number; // 区间起点（用于排序与补头判断）
  readonly endSeq: number; // 区间终点（用于展示范围）
  readonly dedupKey: string; // 跨页重叠去重主键
} | null { // 无法提取合法数字序号时返回 null
  const validRanges = Array.isArray(entry.sourceSeqRanges) // 筛选合法的 sourceSeqRanges 区间
    ? entry.sourceSeqRanges.filter( // 逐项校验数字区间合法性
        (r): r is HandoffBridgeTimelineSeqRange =>
          Boolean(r) && typeof r.startSeq === "number" && Number.isFinite(r.startSeq) && typeof r.endSeq === "number" && Number.isFinite(r.endSeq), // 校验起止为有限数字
      ) // 结束过滤
    : []; // 缺失时置空数组

  const hasSeqStart = typeof entry.seqStart === "number" && Number.isFinite(entry.seqStart); // 判定 seqStart 是否合法
  const hasSeqEnd = typeof entry.seqEnd === "number" && Number.isFinite(entry.seqEnd); // 判定 seqEnd 是否合法
  const hasLegacySeq = typeof entry.seq === "number" && Number.isFinite(entry.seq); // 兼容历史测试桩 seq

  let startSeq: number | null = null; // 计算后起点
  let endSeq: number | null = null; // 计算后终点
  if (hasSeqStart || hasSeqEnd) { // 主路径：优先使用真实协议 seqStart / seqEnd
    startSeq = hasSeqStart ? entry.seqStart! : entry.seqEnd!; // 起点回退终点
    endSeq = hasSeqEnd ? entry.seqEnd! : entry.seqStart!; // 终点回退起点
  } else if (validRanges.length > 0) { // 次选：基于 sourceSeqRanges 计算起止区间
    startSeq = Math.min(...validRanges.map((r) => r.startSeq)); // 取最小起点
    endSeq = Math.max(...validRanges.map((r) => r.endSeq)); // 取最大终点
  } else if (hasLegacySeq) { // 历史单测最小兼容兜底
    startSeq = entry.seq!; // 起点等于旧 seq
    endSeq = entry.seq!; // 终点等于旧 seq
  } // 结束边界推导

  if (startSeq === null || endSeq === null) { // 缺失任何合法数字序号时跳过防止 [#undefined]
    return null; // 返回空
  } // 结束空检查

  const normalizedRangeKey = validRanges.length > 0 // 若存在 sourceSeqRanges 则纳入规范区间签名增强折叠条目去重准确性
    ? [...validRanges] // 浅拷贝避免修改入参
        .sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq) // 升序归一
        .map((r) => `${r.startSeq}-${r.endSeq}`) // 序列化单区间
        .join(",") // 拼接全区间签名
    : `${startSeq}-${endSeq}`; // 无 sourceSeqRanges 时直接用起止区间

  return { // 返回边界与唯一去重主键
    startSeq, // 排序与窗口比对起点
    endSeq, // 展示终点
    dedupKey: `${startSeq}:${endSeq}:${normalizedRangeKey}`, // 跨页去重主键
  }; // 结束返回
} // 结束 resolveTimelineEntryBounds

/**
 * 改动原因：按 `@getpaseo/protocol` 0.18.1 `ToolCallDetail` 抽取工具调用核心摘要（P1-01）；
 * 业务背景：保留 shell/read/edit/write/search/fetch/worktree_setup/sub_agent/plain_text/plan 关键信息并交给外层脱敏；
 * 影响范围：server/handoff-bridge.ts 内部。
 */
function formatToolCallSummary(item: Record<string, unknown>): string { // 从真实 tool_call item 构造可读单行摘要
  const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : "tool"; // 读取工具名
  const status = typeof item.status === "string" && item.status.trim() ? item.status.trim() : ""; // 读取执行状态
  const detail = item.detail && typeof item.detail === "object" ? (item.detail as Record<string, unknown>) : null; // 读取协议 detail 对象

  let detailText = ""; // 存放 detail 关键描述
  if (detail) { // 按协议 detail.type 分支提取必要字段
    const detailType = typeof detail.type === "string" ? detail.type : ""; // 读取 detail 类型
    if (detailType === "shell" && typeof detail.command === "string") { // shell 命令
      const exitSuffix = typeof detail.exitCode === "number" ? ` (exit=${detail.exitCode})` : ""; // 附带退出码
      detailText = `${detail.command}${exitSuffix}`; // 组装命令摘要
    } else if ((detailType === "read" || detailType === "edit" || detailType === "write") && typeof detail.filePath === "string") { // 文件读写编辑
      detailText = `${detailType} ${detail.filePath}`; // 组装路径摘要
    } else if (detailType === "search" && typeof detail.query === "string") { // 搜索查询
      detailText = `query=${detail.query}`; // 组装搜索摘要
    } else if (detailType === "fetch" && typeof detail.url === "string") { // 网络抓取
      detailText = detail.url; // 组装 URL 摘要
    } else if (detailType === "worktree_setup") { // worktree 初始化
      const branch = typeof detail.branchName === "string" ? detail.branchName : ""; // 分支名
      const wtPath = typeof detail.worktreePath === "string" ? detail.worktreePath : ""; // 目录
      detailText = [branch, wtPath].filter(Boolean).join(" @ "); // 组装 worktree 摘要
    } else if (detailType === "sub_agent") { // 子代理调用
      const desc = typeof detail.description === "string" ? detail.description : typeof detail.subAgentType === "string" ? detail.subAgentType : ""; // 描述
      detailText = desc; // 赋值子代理摘要
    } else if ((detailType === "plain_text" || detailType === "plan") && typeof detail.text === "string") { // 纯文本或计划
      detailText = detail.text; // 赋值正文
    } else if (typeof detail.label === "string") { // 兜底读取 label
      detailText = detail.label; // 赋值标签
    } // 结束 detail.type 分流
  } // 结束 detail 解析

  const errText = status === "failed" && item.error !== undefined && item.error !== null ? ` error=${formatUnknownError(item.error)}` : ""; // 失败工具附带错误摘要
  const head = status ? `${name}[${status}]` : name; // 组装名称与状态头
  return detailText ? `${head}: ${detailText}${errText}` : `${head}${errText}`; // 返回完整工具摘要
} // 结束 formatToolCallSummary

/**
 * 改动原因：按 `@getpaseo/protocol` 0.18.1 `AgentTimelineItem` 全量抽取可读摘要行并立即脱敏（P1-01）；
 * 业务背景：覆盖 user_message/assistant_message/reasoning/tool_call/todo/error/notification，使用真实 seqStart/seqEnd 标注序号杜绝 [#undefined]；
 * 影响范围：server/handoff-bridge.ts 内部。
 */
function extractTimelineLine(entry: HandoffBridgeTimelineEntry): string | null { // 提取单条时间线文本摘要行
  const bounds = resolveTimelineEntryBounds(entry); // 解析真实协议序列边界
  if (!bounds) return null; // 缺失合法序号跳过防止 [#undefined]

  const payload = entry.item; // 读取原始条目载荷
  if (!payload || typeof payload !== "object") return null; // 仅从对象中读取字段
  const item = payload as Record<string, unknown>; // 字段仍为 unknown，按摘要所需逐一校验
  const typeRaw = typeof item.type === "string" ? item.type : ""; // 读取消息类型
  const roleLabel = // 映射精简角色前缀
    typeRaw === "user_message" || typeRaw === "user" // 用户消息
      ? "User" // 标记用户
      : typeRaw === "assistant_message" || typeRaw === "assistant" // 助手消息
        ? "Assistant" // 标记助手
        : typeRaw === "tool_call" // 工具调用
          ? "Tool" // 标记工具
          : typeRaw === "todo" // 待办清单
            ? "Todo" // 标记待办
            : typeRaw // 保留其他显式类型名
              ? typeRaw // 使用原类型
              : "Event"; // 兜底事件标签

  let text = ""; // 提取后的文本正文
  if (typeRaw === "tool_call") { // 协议 tool_call 按 name + detail 抽取
    text = formatToolCallSummary(item); // 生成工具摘要
  } else if (typeRaw === "todo" && Array.isArray(item.items)) { // 协议 todo 按 items 数组抽取
    text = item.items // 格式化全部待办项
      .map((rawTask) => { // 逐项提取状态与文本
        if (!rawTask || typeof rawTask !== "object") return ""; // 忽略非法项
        const task = rawTask as Record<string, unknown>; // 转为对象视图
        const taskText = typeof task.text === "string" ? task.text.trim() : ""; // 读取任务正文
        if (!taskText) return ""; // 空正文跳过
        const mark = task.completed === true || task.status === "completed" ? "[x]" : task.status === "in_progress" ? "[~]" : "[ ]"; // 标注进度符号
        return `${mark} ${taskText}`; // 组装单条待办
      }) // 结束映射
      .filter(Boolean) // 过滤空项
      .join("; "); // 分号拼接
  } else if (typeof item.text === "string") { // 优先读取标准 text 字段（user_message/assistant_message/reasoning）
    text = item.text; // 赋值正文
  } else if (typeof item.message === "string") { // 协议 error / notification 使用 message 字段
    text = item.message; // 赋值消息
  } else if (typeof item.content === "string") { // 兼容字符串 content 字段
    text = item.content; // 赋值正文
  } else if (Array.isArray(item.content)) { // 兼容分片数组 content 字段
    text = item.content // 拼接全部文本片段
      .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "")) // 提取分片文本
      .filter(Boolean) // 剔除空片段
      .join(" "); // 空格拼接
  } // 结束正文字段提取

  const cleaned = redactSecrets(text).replace(/\s+/g, " ").trim(); // 立即脱敏并压缩空白换行
  if (!cleaned) return null; // 无有效正文跳过
  const seqLabel = bounds.startSeq === bounds.endSeq ? `#${bounds.startSeq}` : `#${bounds.startSeq}-${bounds.endSeq}`; // 使用真实序列起止号渲染标签
  return `[${seqLabel} ${roleLabel}] ${truncateUtf8Bytes(cleaned, 220)}`; // 限制单条长度避免挤占整篇预算
} // 结束 extractTimelineLine

/**
 * 改动原因：执行 500 尾部逆向分页 + 截断时补拉头部 15 条的跨页去重拉取（P1-01）；
 * 业务背景：TC-MRS001-19 要求按真实 `seqStart`/`seqEnd`/`sourceSeqRanges` 跨页去重并在超 500 条截断时通过 `after` 补齐头部关键需求锚点；
 * 影响范围：server/handoff-bridge.ts 内部。
 */
async function collectSourceTimeline( // 拉取并去重源会话时间线（尾部 500 + 截断补头 15）
  refetch: (options?: Record<string, unknown>) => Promise<HandoffBridgeTimelinePage | null>, // 时间线 refetch 句柄
): Promise<{ // 返回按序号升序去重后的头部与尾部条目集合
  headEntries: HandoffBridgeTimelineEntry[]; // 截断补拉的头部条目（未截断时为空）
  tailEntries: HandoffBridgeTimelineEntry[]; // 尾部最多 500 条去重条目
  truncated: boolean; // 是否触发了 500 条截断
}> { // 开始分页采集
  const tailByKey = new Map<string, { readonly entry: HandoffBridgeTimelineEntry; readonly startSeq: number; readonly endSeq: number }>(); // 按真实序列范围主键维护尾部去重映射
  let lastPage = await refetch({ direction: "tail", limit: TIMELINE_PAGE_LIMIT }); // 第 1 页：拉取尾部最新 200 条
  if (!lastPage || lastPage.error) { // 协议层报错时上抛进入外层容错
    throw new Error(`拉取源会话时间线失败: ${formatUnknownError(lastPage?.error ?? "空响应")}`); // 抛出明确失败原因
  } // 结束首页校验

  let epoch = lastPage.epoch ?? lastPage.startCursor?.epoch ?? undefined; // 记录时间线纪元
  let minWindowSeq = typeof lastPage.window?.minSeq === "number" ? lastPage.window.minSeq : undefined; // 记录时间线全局最小序号

  const mergePageIntoTail = (entries: readonly HandoffBridgeTimelineEntry[] | undefined): number => { // 合并单页至尾部 Map 并返回新增条数
    let added = 0; // 统计本页新增唯一条目数
    for (const entry of entries ?? []) { // 遍历当页条目
      const bounds = resolveTimelineEntryBounds(entry); // 解析真实协议序列边界与去重主键
      if (!bounds) continue; // 忽略非法无序号条目
      if (!tailByKey.has(bounds.dedupKey)) { // 仅收录未见过的新序列范围，自动消除页边界重叠
        tailByKey.set(bounds.dedupKey, { entry, startSeq: bounds.startSeq, endSeq: bounds.endSeq }); // 登记唯一条目
        added += 1; // 累加新增计数
      } // 结束去重判断
    } // 结束当页遍历
    return added; // 返回新增数
  }; // 结束合并辅助

  mergePageIntoTail(lastPage.entries); // 合并首页尾部条目

  let pageCount = 1; // 已拉取页数计数
  while ( // 仍有更早条目且未达到 500 条上限时继续向历史翻页
    lastPage.hasOlder && // 服务端表明还有更早记录
    lastPage.startCursor && // 存在有效向上游标
    tailByKey.size < TIMELINE_MAX_TAIL_ENTRIES && // 尚未达到 500 条上限
    pageCount < MAX_TIMELINE_PAGES // 未触发防死循环页数上限
  ) { // 发起 before 翻页
    const remaining = TIMELINE_MAX_TAIL_ENTRIES - tailByKey.size; // 计算剩余配额
    const nextLimit = Math.min(TIMELINE_PAGE_LIMIT, remaining); // 本页最多拉取 200 或剩余配额
    const beforePage = await refetch({ // 调用 before 方向翻页
      direction: "before", // 向更早历史方向
      limit: nextLimit, // 限流拉取条数
      cursor: lastPage.startCursor, // 传入上一页起始游标
    }); // 结束翻页请求
    pageCount += 1; // 递增页数
    if (!beforePage || beforePage.error) { // 翻页报错时抛出进入外层容错
      throw new Error(`向历史翻页拉取源会话时间线失败: ${formatUnknownError(beforePage?.error ?? "空响应")}`); // 抛出清晰异常
    } // 结束错误判定
    if (!epoch) { // 若首页未带 epoch 则补充记录
      epoch = beforePage.epoch ?? beforePage.startCursor?.epoch ?? undefined; // 同步纪元
    } // 结束纪元补充
    if (typeof beforePage.window?.minSeq === "number") { // 同步全局最小序号
      minWindowSeq = beforePage.window.minSeq; // 更新最小序号
    } // 结束最小序号更新
    const added = mergePageIntoTail(beforePage.entries); // 合并本页并去重
    lastPage = beforePage; // 推进页指针
    if (added === 0) { // 若页边界重叠导致本页零新增，立刻停止避免死循环
      break; // 退出翻页循环
    } // 结束零新增防死循环保护
  } // 结束 before 翻页循环

  const sortedTailAll = Array.from(tailByKey.values()).sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq); // 按真实 seqStart/seqEnd 升序排列
  const slicedTailRecords = sortedTailAll.slice(-TIMELINE_MAX_TAIL_ENTRIES); // 严格截留最新的 500 条
  const earliestCollectedSeq = slicedTailRecords.length > 0 ? slicedTailRecords[0]!.startSeq : undefined; // 计算尾部集合中最早的起始序号
  const truncated = Boolean( // 判定是否发生了截断（还有更早条目未被尾部 500 条覆盖）
    lastPage.hasOlder || // 最后一页仍提示存在更早历史
      (minWindowSeq !== undefined && earliestCollectedSeq !== undefined && earliestCollectedSeq > minWindowSeq), // 或已收集最早序号大于窗口最小序号
  ); // 结束截断判定

  const headRecords: Array<{ readonly entry: HandoffBridgeTimelineEntry; readonly startSeq: number; readonly endSeq: number; readonly dedupKey: string }> = []; // 存放补拉头部条目
  if (truncated) { // 仅在发生截断时补拉头部 15 条关键初始上下文
    const afterStartSeq = minWindowSeq !== undefined && minWindowSeq > 0 ? minWindowSeq - 1 : 0; // 构造小于 minSeq 的起始游标以包含首条
    const headCursor: HandoffBridgeTimelineCursor = epoch ? { epoch, seq: afterStartSeq } : { seq: afterStartSeq }; // 组装 after 游标
    const headPage = await refetch({ // 调用 after 方向补拉头部 15 条
      direction: "after", // 从头部向后拉取
      limit: TIMELINE_HEAD_PATCH_LIMIT, // 限制补拉 15 条
      cursor: headCursor, // 传入头部游标
    }); // 结束补头请求
    if (headPage && !headPage.error) { // 补头成功时去重收录
      const seenHead = new Set<string>(); // 头部自身去重集合（按真实序列键）
      for (const entry of headPage.entries ?? []) { // 遍历头部条目
        const bounds = resolveTimelineEntryBounds(entry); // 解析真实序列边界
        if (!bounds || seenHead.has(bounds.dedupKey)) continue; // 跳过非法或重复序列范围
        seenHead.add(bounds.dedupKey); // 登记头部序列主键
        headRecords.push({ entry, startSeq: bounds.startSeq, endSeq: bounds.endSeq, dedupKey: bounds.dedupKey }); // 收录头部条目
      } // 结束头部遍历
      headRecords.sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq); // 按真实 seqStart/seqEnd 升序排列头部锚点
    } // 结束补头成功分支
  } // 结束截断补头逻辑

  const headKeySet = new Set(headRecords.map((r) => r.dedupKey)); // 构造头部去重主键集合防止头尾重复展示
  const dedupedTailEntries = slicedTailRecords // 从尾部剔除已包含在头部的条目
    .filter((r) => { // 逐项过滤已出现在头部锚点的条目
      const bounds = resolveTimelineEntryBounds(r.entry); // 解析主键
      return bounds !== null && !headKeySet.has(bounds.dedupKey); // 保留未在头部展示的尾部条目
    }) // 结束过滤
    .map((r) => r.entry); // 还原条目列表
  return { headEntries: headRecords.map((r) => r.entry), tailEntries: dedupedTailEntries, truncated }; // 返回头尾去重集合与截断标志
} // 结束 collectSourceTimeline

/**
 * 改动原因：构建脱敏且严格 <= 4096 UTF-8 字节的跨工作区 Handoff 引导摘要；
 * 业务背景：优先保留新多仓拓扑信息与截断补头锚点（如 HEAD_MARKER_1），再逆序填充最近尾部对话并双保险脱敏截断；
 * 影响范围：server/handoff-bridge.ts 内部。
 */
function buildUpgradeHandoffSummary(params: { // 组装结构化脱敏交接摘要
  targetTitle: string; // 目标多仓标题
  targetMeta: MultiRepoMeta; // 目标多仓元数据
  sourceWorkspaceId: string; // 源单仓 ID
  sourceAgentId: string; // 源会话 ID
  sourceTitle?: string | null; // 源会话标题
  headEntries: readonly HandoffBridgeTimelineEntry[]; // 头部锚点条目
  tailEntries: readonly HandoffBridgeTimelineEntry[]; // 尾部进展条目
  truncated: boolean; // 是否发生截断
}): string { // 返回严格 <= 4096 UTF-8 字节的脱敏摘要
  const repoLines = params.targetMeta.repos.map( // 渲染目标多仓成员清单
    (repo) => `- ${repo.alias}: branch=${repo.branch}, base=${repo.baseBranch}, path=${repo.worktreePath}`, // 单仓拓扑一行
  ); // 结束成员清单映射

  const headerSection = [ // 组装摘要顶部元信息块
    `# 单仓升级多仓上下文交接（${params.targetTitle}）`, // 交接标题
    `目标工作区 slug: ${params.targetMeta.slug}`, // 目标 slug
    `聚合根目录: ${params.targetMeta.rootDir}`, // 目标聚合目录
    `来源单仓工作区: ${params.sourceWorkspaceId} / 源会话: ${params.sourceAgentId}${params.sourceTitle ? ` (${params.sourceTitle})` : ""}`, // 溯源信息
    "## 多仓成员拓扑", // 拓扑小节标题
    ...repoLines, // 成员列表
  ].join("\n"); // 拼接头部元信息

  const headLines = params.headEntries // 提取头部锚点可读行
    .map((entry) => extractTimelineLine(entry)) // 转换并脱敏每条头部消息
    .filter((line): line is string => Boolean(line)); // 过滤空行

  const tailLines = params.tailEntries // 提取尾部进展可读行
    .map((entry) => extractTimelineLine(entry)) // 转换并脱敏每条尾部消息
    .filter((line): line is string => Boolean(line)); // 过滤空行

  const sections: string[] = [redactSecrets(headerSection)]; // 初始化最终分段列表
  if (headLines.length > 0) { // 若存在截断补头条目，优先置于摘要前半段确保头部锚点永不被裁掉
    const boundedHeadBlock = truncateUtf8Bytes( // 将头部锚点块控制在 1400 字节内以给近期进展留足预算
      `## 初始上下文锚点（头部摘录）\n${headLines.join("\n")}`, // 头部小节正文
      1400, // 头部块字节上限
    ); // 结束头部限流
    sections.push(boundedHeadBlock); // 追加头部锚点小节
  } // 结束头部小节拼装

  const footerNote = params.truncated // 附加截断与只读来源提示
    ? "\n> 注：源会话历史超过 500 条，已保留头部初始锚点与近期进展；原单仓及旧会话保持只读未改动。" // 截断说明
    : "\n> 注：原单仓及旧会话保持只读未改动，请直接在新多仓工作区继续推进。"; // 常规说明

  const basePrefix = sections.join("\n\n"); // 当前已用头部与锚点文本
  const reservedBytes = // 预留前缀、尾部标题与页脚的 UTF-8 字节开销
    Buffer.byteLength(basePrefix, "utf8") + // 前缀字节数
    Buffer.byteLength("\n\n## 近期对话进展\n", "utf8") + // 尾部小节标题字节数
    Buffer.byteLength(footerNote, "utf8") + // 页脚说明字节数
    32; // 安全余量字节

  const tailBudget = Math.max(0, SUMMARY_MAX_UTF8_BYTES - reservedBytes); // 计算近期对话可用字节预算
  if (tailLines.length > 0 && tailBudget > 0) { // 逆序挑选最新尾部行填满预算后恢复正序展示
    const pickedReversed: string[] = []; // 暂存逆序选中的尾部行
    let used = 0; // 已占用尾部字节数
    for (let i = tailLines.length - 1; i >= 0; i--) { // 从最新一条向前遍历
      const line = tailLines[i]!; // 取出当前行
      const lineBytes = Buffer.byteLength(`${line}\n`, "utf8"); // 计算本行含换行字节数
      if (used + lineBytes > tailBudget) { // 超出剩余预算即停止继续向前收录
        break; // 结束逆序填充
      } // 结束预算检查
      pickedReversed.push(line); // 收录本行
      used += lineBytes; // 累加字节数
    } // 结束逆序遍历
    if (pickedReversed.length > 0) { // 若至少选中 1 条尾部记录则恢复时间正序追加
      pickedReversed.reverse(); // 还原为从旧到新顺序
      sections.push(`## 近期对话进展\n${pickedReversed.join("\n")}`); // 追加近期进展小节
    } // 结束尾部追加
  } // 结束尾部预算填充

  const assembled = `${sections.join("\n\n")}${footerNote}`; // 拼装完整摘要文本
  return truncateUtf8Bytes(redactSecrets(assembled), SUMMARY_MAX_UTF8_BYTES); // 最终双保险脱敏并严格截断至 <= 4096 UTF-8 字节
} // 结束 buildUpgradeHandoffSummary

/**
 * 改动原因：按 `@getpaseo/client` 0.18.1 `parseProviderModel` 规范组合 `provider/model` 选择值（P0-03）；
 * 业务背景：真实 SDK 要求 `config.provider` 为 `"provider/model"` 组合格式并由此解析 `model`，裸 `provider` 会在到达 daemon 前抛格式错；
 * 影响范围：server/handoff-bridge.ts。
 */
function resolveProviderModelSelection(snapshot: HandoffBridgeAgentSnapshot | null): string { // 解析并校验组合 provider/model 选择值
  const rawProvider = typeof snapshot?.provider === "string" ? snapshot.provider.trim() : ""; // 读取并修剪 provider
  const rawModel = // 优先读取快照顶层 model，其次回退 runtimeInfo.model
    typeof snapshot?.model === "string" && snapshot.model.trim()
      ? snapshot.model.trim()
      : typeof snapshot?.runtimeInfo?.model === "string" && snapshot.runtimeInfo.model.trim()
        ? snapshot.runtimeInfo.model.trim()
        : ""; // 缺失模型时置空

  if (!rawProvider) { // 缺少 provider 无法满足 SDK 契约
    throw new Error("源会话快照缺少 provider 字段，无法构造 Paseo SDK 所需的 \"provider/model\" 配置"); // 抛出明确契约错误
  } // 结束空 provider 检查

  const slashIdx = rawProvider.indexOf("/"); // 检查 provider 是否本身已是组合选择值
  if (slashIdx > 0 && slashIdx < rawProvider.length - 1) { // 已满足合法 "provider/model" 形式
    return rawProvider; // 直接返回组合选择值
  } // 结束已组合判定

  if (!rawModel) { // 仅有裸 provider 且无 model 时绝不向 SDK 传入非法裸 provider
    throw new Error(`源会话快照缺少 model 字段 (provider=${rawProvider})，无法构造 Paseo SDK 所需的 "provider/model" 配置`); // 抛出明确契约错误
  } // 结束缺失 model 检查

  const normalizedProvider = rawProvider.replace(/\/+$/, ""); // 剔除尾部冗余斜杠
  const normalizedModel = rawModel.replace(/^\/+/, ""); // 剔除头部冗余斜杠
  if (!normalizedProvider || !normalizedModel) { // 二次确认组合段非空
    throw new Error(`源会话模型配置非法 (provider=${rawProvider}, model=${rawModel})，无法构造 "provider/model"`); // 拒绝非法组合
  } // 结束组合非空检查

  return `${normalizedProvider}/${normalizedModel}`; // 返回符合 SDK parseProviderModel 要求的组合选择值
} // 结束 resolveProviderModelSelection

/**
 * 改动原因：从源会话快照提取符合真实 `PaseoAgentConfig` 契约的目标 Lead 创建配置（P0-03）；
 * 业务背景：仅设置组合 `config.provider`（`${provider}/${model}`）、不传分离 `config.model`，并支持按需剥离 `thinkingOptionId`；
 * 影响范围：server/handoff-bridge.ts 内部。
 */
function buildTargetAgentConfig( // 构造符合 PaseoAgentConfig 的目标 Lead 创建配置
  snapshot: HandoffBridgeAgentSnapshot | null, // 源会话快照
  options?: { omitThinkingOption?: boolean }, // 是否剥离 thinkingOptionId
): PaseoAgentConfig { // 返回严格类型化的 PaseoAgentConfig
  const config: PaseoAgentConfig = { // 初始化必填组合 provider/model
    provider: resolveProviderModelSelection(snapshot), // 严格组合为 "provider/model"（严禁传分离 model 字段）
  }; // 结束必填字段初始化
  if (snapshot?.currentModeId) config.modeId = snapshot.currentModeId; // 继承会话权限模式
  const thinkingOptionId = snapshot?.thinkingOptionId ?? snapshot?.effectiveThinkingOptionId ?? undefined; // 优先取显式思考强度，其次取生效值
  if (!options?.omitThinkingOption && thinkingOptionId) { // 仅未要求剥离且存在值时携带 thinkingOptionId
    config.thinkingOptionId = thinkingOptionId; // 继承思考强度选项
  } // 结束思考强度配置
  if (snapshot?.options && Object.keys(snapshot.options).length > 0) { // 继承非空提供方扩展选项
    config.options = { ...snapshot.options } as PaseoAgentConfig["options"]; // 浅拷贝防止外部篡改
  } // 结束扩展选项配置
  return config; // 返回最终配置对象
} // 结束 buildTargetAgentConfig

/**
 * 改动原因：执行存量单仓升级多仓的自包含跨工作区 Handoff 状态机（TC-MRS001-17/19/21）；
 * 业务背景：
 * 1. 已 `succeeded` 且含 `targetAgentId` 立即幂等直返（零外部调用、零写盘）；
 * 2. 首次路径先 `agents.ref(sourceAgentId).refresh()` 正向校验归属与资格，失败绝不写入 `sourceAgentId`；
 * 3. 校验通过先落盘 `sourceAgentId`/`idempotencyKey`/`messageId`，再拉取 500+15 去重时间线与构建脱敏摘要；
 * 4. 无 `targetAgentId` 调 `agents.create`（写入 3 个兼容标签；仅 `isUnsupportedThinkingOptionError` 降级 `-no-thinking`），成功后立即落盘 `targetAgentId`；
 * 5. 两步 `send(summary, { messageId })`（瞬态失败同 `messageId` 重试 1 次），绝不归档或写入旧会话；
 * 影响范围：server/handoff-bridge.ts、server/provisioner.ts、tests/handoff-bridge.test.ts。
 */
export async function executeUpgradeHandoff( // 导出跨工作区 Handoff 主编排函数
  params: ExecuteUpgradeHandoffParams, // 完整编排入参
): Promise<UpgradeHandoffResult> { // 返回结构化交接结果
  // 1. 已成功状态直接幂等返回，零 refresh / 零 refetch / 零 create / 零 send / 零持久化写盘
  if (params.existingHandoff?.status === "succeeded" && params.existingHandoff.targetAgentId) { // 命中已完成终态
    return { // 幂等直返
      status: "succeeded", // 成功态
      sourceAgentId: params.existingHandoff.sourceAgentId ?? params.sourceAgentId, // 保留源会话 ID
      newAgentId: params.existingHandoff.targetAgentId, // 返回既有目标 Lead ID
    }; // 结束幂等直返
  } // 结束已完成短路

  const sourceAgentRef = params.paseo.agents?.ref?.(params.sourceAgentId); // 获取源会话引用句柄

  // 2. 刷新源会话快照并执行正向归属与资格校验（失败绝不写入 sourceAgentId）
  let sourceSnapshot: HandoffBridgeAgentSnapshot | null = null; // 存放解包后的源会话快照
  if (typeof sourceAgentRef?.refresh === "function") { // 宿主提供 refresh 能力时执行拉取
    try { // 捕获刷新异常按不匹配或故障处理
      sourceSnapshot = unwrapAgentSnapshot(await sourceAgentRef.refresh()); // 刷新并解包快照
    } catch (err) { // 刷新异常在首次路径阻断绑定，在重试路径容错上抛
      const errMsg = `[UPGRADE_SOURCE_MISMATCH] 无法读取源会话 (${params.sourceAgentId}) 快照: ${formatUnknownError(err)}`; // 构造归属校验失败错误
      const safeError = sanitizeLastError(errMsg); // 改动原因：统一清洗首次 refresh 失败错误后再落盘与返回给 RPC（P1-05）；业务背景：杜绝原始异常中的敏感凭据经 RPC 响应泄露；影响范围：executeUpgradeHandoff
      if (!params.isRetry) { // 首次路径严禁写入 sourceAgentId
        await params.persistHandoffState({ // 仅落盘失败态与脱敏错误
          status: "failed", // 失败状态
          lastError: safeError, // 脱敏错误摘要
          updatedAt: new Date().toISOString(), // 当前时间戳
        }); // 结束落盘
        return { status: "failed", error: safeError }; // 统一返回脱敏后的错误文本
      } // 结束首次路径处理
      throw new Error(safeError); // 改动原因：重试路径改为抛出经 sanitizeLastError 脱敏后的错误对象（P1-05 F3）；业务背景：保留重试拒绝语义与 [UPGRADE_SOURCE_MISMATCH] 前缀且杜绝原始异常凭据泄露；影响范围：executeUpgradeHandoff
    } // 结束刷新异常捕获
  } // 结束 refresh 调用

  const isSourceValid = Boolean( // 严格校验源会话归属与活跃资格
    sourceSnapshot && // 快照必须存在
      sourceSnapshot.workspaceId === params.sourceWorkspaceId && // 必须属于源原生单仓工作区
      !sourceSnapshot.archivedAt && // 严禁已归档会话
      !sourceSnapshot.background && // 严禁后台会话
      !sourceSnapshot.internal, // 严禁内部会话
  ); // 结束资格判定

  if (!params.isRetry && !isSourceValid) { // 首次路径正向校验不通过：零 refetch/create/send 且严禁写入 sourceAgentId
    const mismatchError = sanitizeLastError( // 改动原因：对来源不匹配错误同样走统一脱敏裁剪管线（P1-05）；业务背景：全失败路径响应与落盘完全一致；影响范围：executeUpgradeHandoff
      `[UPGRADE_SOURCE_MISMATCH] 源会话 (${params.sourceAgentId}) 不存在、已归档/受限或不属于源工作区 (${params.sourceWorkspaceId})`, // 构造标准错误码消息
    ); // 结束脱敏
    await params.persistHandoffState({ // 仅记录失败态与脱敏原因，绝不持久化非法 sourceAgentId
      status: "failed", // 标记失败
      lastError: mismatchError, // 脱敏并限长落盘
      updatedAt: new Date().toISOString(), // 更新时间
    }); // 结束失败态落盘
    return { // 返回受控失败结果
      status: "failed", // 失败状态
      error: mismatchError, // 返回明确且脱敏后的错误码
    }; // 结束返回
  } // 结束首次来源校验拦截

  // 3. 正向校验通过后（或重试已由锁内验完源绑定），先持久化合法 sourceAgentId / idempotencyKey / messageId
  const idempotencyKey = // 复用既有稳定幂等键或生成首次稳定幂等键
    params.existingHandoff?.idempotencyKey ?? `upgrade-handoff:${params.targetWorkspaceId}:${params.sourceAgentId}`; // 稳定格式 upgrade-handoff:<targetWs>:<sourceAgent>
  const messageId = params.existingHandoff?.messageId ?? crypto.randomUUID(); // 复用既有消息 ID 或生成新 UUID
  let targetAgentId = params.existingHandoff?.targetAgentId; // 读取已持久化的目标 Lead ID（若存在）

  const buildPersistedState = ( // 构造符合 Schema 的持久化状态对象
    status: UpgradedFromHandoff["status"], // 目标状态
    lastError?: string, // 可选脱敏错误
  ): UpgradedFromHandoff => ({ // 返回完整持久化对象
    status, // 写入状态
    sourceAgentId: params.sourceAgentId, // 写入合法源会话 ID
    ...(targetAgentId ? { targetAgentId } : {}), // 若已创建目标会话则保留 targetAgentId
    idempotencyKey, // 保留稳定幂等键
    messageId, // 保留稳定消息 ID
    ...(lastError ? { lastError: sanitizeLastError(lastError) } : {}), // 失败时写入脱敏且 <= 1000 字符的错误
    updatedAt: new Date().toISOString(), // 写入 ISO-8601 UTC 更新时间
  }); // 结束状态构造辅助

  // 首次执行或先前尚未持久化幂等键/消息 ID 时，必须在 timeline.refetch 与 agents.create 之前先落盘
  if (
    !params.existingHandoff?.sourceAgentId || // 尚未落盘源会话绑定
    !params.existingHandoff?.idempotencyKey || // 尚未落盘幂等键
    !params.existingHandoff?.messageId // 尚未落盘消息 ID
  ) { // 执行前置持久化
    try { // 改动原因：前置落盘异常同样执行脱敏后上抛（P1-05 F3）；业务背景：防止底层存储或宿主 metadata 错误中夹带敏感凭据越过服务边界；影响范围：executeUpgradeHandoff
      await params.persistHandoffState(buildPersistedState("failed", params.existingHandoff?.lastError)); // 先持久化绑定与幂等字段确保故障可续传
    } catch (persistErr) { // 拦截前置落盘异常并脱敏上抛
      throw new Error(sanitizeLastError(formatUnknownError(persistErr))); // 脱敏并限长后拒绝，零 create/send
    } // 结束前置落盘脱敏保护
  } // 结束前置落盘

  try { // 进入可续传 Handoff 核心执行区（任何故障落盘 failed 并保留已推进状态）
    // 4. 分页拉取源会话时间线（500 尾 + 截断补头 15 去重）并生成脱敏 <= 4096 UTF-8 字节摘要
    const refetchFn = sourceAgentRef?.timeline?.refetch; // 读取 timeline.refetch 方法
    if (typeof refetchFn !== "function") { // 宿主缺少时间线拉取能力时报错中止
      throw new Error("当前 Paseo 宿主不支持 agents.ref(id).timeline.refetch，无法提取源会话上下文"); // 抛出清晰能力缺失异常
    } // 结束能力检查
    const { headEntries, tailEntries, truncated } = await collectSourceTimeline((opts) => refetchFn(opts)); // 拉取并去重时间线
    const summary = buildUpgradeHandoffSummary({ // 构建脱敏且严格 <= 4096 字节的摘要
      targetTitle: params.targetTitle, // 目标多仓标题
      targetMeta: params.targetMeta, // 目标多仓拓扑元数据
      sourceWorkspaceId: params.sourceWorkspaceId, // 源单仓 ID
      sourceAgentId: params.sourceAgentId, // 源会话 ID
      sourceTitle: sourceSnapshot?.title ?? null, // 源会话标题
      headEntries, // 头部锚点条目
      tailEntries, // 尾部进展条目
      truncated, // 截断标记
    }); // 结束摘要构建

    // 5. 若尚未持久化 targetAgentId，则在目标多仓创建新 Lead 会话并立持久化 targetAgentId
    if (!targetAgentId) { // 仅在无已创建目标会话时执行 create（已有则直接跳过防双建）
      const createFn = params.paseo.workspaces.ref(params.targetWorkspaceId).agents?.create; // 获取目标工作区建会话方法
      if (typeof createFn !== "function") { // 宿主不支持建会话时报错
        throw new Error("当前 Paseo 宿主不支持 workspaces.ref(id).agents.create，无法创建目标 Lead 会话"); // 抛出能力缺失异常
      } // 结束能力校验

      const labels: Record<string, string> = { // 严格写入 3 个兼容与治理标签（零依赖 context-handoff 代码）
        "context-handoff.from-agent": params.sourceAgentId, // 兼容标签：记录来源会话 ID
        "paseo.session-role": "main", // 治理标签：标记新多仓主控 Lead 角色
        "paseo.multi-repo.upgraded-from-workspace": params.sourceWorkspaceId, // 溯源标签：记录源单仓工作区 ID
      }; // 结束标签定义

      const primaryConfig = buildTargetAgentConfig(sourceSnapshot); // 构建继承源会话参数的首选配置
      const createTitle = sourceSnapshot?.title ? `${sourceSnapshot.title} (Multi-Repo)` : params.targetTitle; // 派生新 Lead 展示标题

      let created: { readonly id: string }; // 接收新建会话句柄
      try { // 首次使用主幂等键创建目标会话
        created = await createFn({ // 调用目标工作区 agents.create
          config: primaryConfig, // 透传继承配置
          cwd: params.targetMeta.rootDir, // 绑定到多仓聚合根目录
          title: createTitle, // 设定展示标题
          labels, // 写入 3 个标准标签
          idempotencyKey, // 使用持久化稳定幂等键
        }); // 结束首次 create
      } catch (createErr) { // 仅在明确为不支持 thinkingOptionId 错误且确实携带了 thinkingOptionId 时触发唯一一次降级重试
        if (primaryConfig.thinkingOptionId !== undefined && isUnsupportedThinkingOptionError(createErr)) { // 严格限定精确错误类型，绝不在超时/断连时降级
          const fallbackConfig = buildTargetAgentConfig(sourceSnapshot, { omitThinkingOption: true }); // 仅剥离 thinkingOptionId 保留其余配置
          created = await createFn({ // 使用 -no-thinking 后缀幂等键降级创建
            config: fallbackConfig, // 降级配置
            cwd: params.targetMeta.rootDir, // 保持聚合根目录
            title: createTitle, // 保持标题
            labels, // 保持 3 个标准标签
            idempotencyKey: `${idempotencyKey}-no-thinking`, // 仅此降级路径使用独立幂等键
          }); // 结束降级 create
        } else { // 一般网络超时、丢回包或其他异常直接上抛，保留原 idempotencyKey 供后续续传复用
          throw createErr; // 严禁误触发第二条 create
        } // 结束错误分流
      } // 结束 create 异常捕获

      targetAgentId = created.id; // 记录新建目标 Lead ID
      // 关键顺序：create 成功后必须在首次 send 之前立即持久化 targetAgentId，确保后续 send 失败续传跳过 create
      await params.persistHandoffState(buildPersistedState("failed")); // 立即落盘 targetAgentId
    } // 结束目标会话创建阶段

    // 6. 两步幂等投递摘要：首次 send 失败时复用同一 messageId 自动重试 1 次（绝不写入或归档旧会话）
    const targetAgentRef = params.paseo.agents?.ref?.(targetAgentId); // 获取目标 Lead 会话句柄
    const sendFn = targetAgentRef?.send; // 获取消息投递方法
    if (typeof sendFn !== "function") { // 宿主缺少 send 能力时报错
      throw new Error(`当前 Paseo 宿主不支持 agents.ref(${targetAgentId}).send，无法投递交接摘要`); // 抛出能力缺失异常
    } // 结束能力检查

    try { // 第 1 次使用持久化 messageId 投递摘要
      await sendFn(summary, { messageId }); // 幂等发送摘要
    } catch { // 瞬态异常时复用完全相同的 messageId 重试 1 次，由服务端按 messageId 去重防双发
      await sendFn(summary, { messageId }); // 同 messageId 重试投递
    } // 结束两步幂等投递

    // 7. 投递成功，落盘 succeeded 终态并返回
    await params.persistHandoffState(buildPersistedState("succeeded")); // 持久化成功终态
    return { // 返回成功结果
      status: "succeeded", // 成功状态
      sourceAgentId: params.sourceAgentId, // 源会话 ID
      newAgentId: targetAgentId, // 新建目标 Lead ID
    }; // 结束成功返回
  } catch (err) { // 任何阶段故障均落盘 failed + lastError，同时保留已推进的 idempotencyKey/messageId/targetAgentId
    const rawError = formatUnknownError(err); // 提取原始错误消息
    const safeError = redactSecrets(rawError); // 脱敏错误消息
    try { // 尝试将失败态写回持久化存储
      await params.persistHandoffState(buildPersistedState("failed", safeError)); // 落盘失败态与已推进字段
    } catch { // 持久化自身异常不覆盖原始 Handoff 失败原因
      // 保留主错误返回给调用方展示与重试
    } // 结束失败落盘保护
    return { // 返回结构化失败结果（若已建好目标会话则携带 newAgentId 供诊断与续传核验）
      status: "failed", // 失败状态
      sourceAgentId: params.sourceAgentId, // 源会话 ID
      ...(targetAgentId ? { newAgentId: targetAgentId } : {}), // 已创建目标会话时一并返回其 ID
      error: safeError, // 返回脱敏后的失败原因
    }; // 结束失败返回
  } // 结束主执行异常捕获
} // 结束 executeUpgradeHandoff
