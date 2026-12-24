import type { ProviderCredentialMode, ProviderPathMode } from "../../../shared/provider-presets"; // 引入 PQS-01 显式路径与鉴权模式类型
import type { ProviderModelMetadata } from "../../../shared/rpc"; // 引入 PQS-02 逐模型元数据共享类型
import type { SecretRef } from "../../../shared/types"; // 引入 T0 共享凭据逻辑键类型

// 改动原因：定义 M1 Providers 模块内部持久化、热缓存与测试接缝类型；业务背景：支撑多账号池、路由组、冷却封顶与三厂商 OAuth 配置（03 §3.2/§4.5/§5.1）；影响范围：server/modules/providers/

export type ProviderProtocol = "openai_chat" | "openai_responses" | "anthropic_messages" | "gemini"; // 支持的四类 LLM 线协议
export type OAuthProviderId = "codex" | "claude" | "antigravity"; // 支持 OAuth 登录的三厂商标识
export type AccountRuntimeState = "active" | "cooldown" | "auth_expired" | "disabled"; // 账号四态运行状态

export const COOLDOWN_POLICY_VERSION = "pcc-cooldown-v1" as const; // 冷却策略版本常量（供测试采集核验）
export const BASE_COOLDOWN_MS = 5_000; // 首次瞬态失败基础冷却时间（5s）
export const MAX_COOLDOWN_MS = 300_000; // 单次冷却最大封顶上限（5m，防 429 风暴锁死账号）
export const OAUTH_SESSION_TTL_MS = 10 * 60 * 1000; // OAuth 授权会话默认有效期（10 分钟）
export const OAUTH_REFRESH_WINDOW_MS = 5 * 60 * 1000; // OAuth Access Token 提前刷新窗口（到期前 5 分钟）
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000; // 上游建连默认超时（10s，03 §4.5）
export const DEFAULT_READ_TIMEOUT_MS = 120_000; // 上游读响应默认超时（120s，03 §4.5）

export interface StoredUpstreamAccount { // 持久化于 config.json providers.accounts 的非敏感账号结构（严禁存明文密钥）
  accountId: string; // 账号唯一 ID
  label: string; // 用户展示标签
  protocol: ProviderProtocol; // 上游线协议类型
  authType: "api_key" | "oauth"; // 鉴权模式
  oauthProvider?: OAuthProviderId; // OAuth 厂商标识（仅 authType === "oauth"）
  baseUrl: string; // 上游基础 URL
  pathMode?: ProviderPathMode; // PQS-01 可选路径模式（缺省等价 legacy）
  credentialMode?: ProviderCredentialMode; // PQS-01 可选鉴权模式（缺省等价 protocol-default）
  secretRef: SecretRef; // API Key 或 OAuth Access Token 在 SecretsVault 中的引用键
  refreshSecretRef?: SecretRef; // OAuth Refresh Token 在 SecretsVault 中的引用键
  pendingRetireSecretRefs?: SecretRef[]; // 改动原因：PQS-05D 持久化切入环回免 Key 时尚未完成退役的旧 Vault 引用，供普通与重启重试续作；影响范围：server/modules/providers/
  tokenExpiresAt?: number | null; // OAuth Access Token 过期毫秒时间戳（按注入 Clock 判定）
  oauthMetadata?: Record<string, string>; // 脱敏 OAuth 附加元数据（如 chatgptAccountId、projectId）
  disabled: boolean; // 是否人工禁用
  state: AccountRuntimeState; // 运行态（active/cooldown/auth_expired/disabled）
  cooldownUntil: number | null; // 冷却截止毫秒时间戳（无冷却时为 null）
  consecutiveFailures: number; // 连续限流/5xx 失败计数（用于指数退避）
  credentialEpoch: number; // 单调递增凭据纪元（防旧 OAuth 刷新覆盖新凭据或误标失效）
  models: string[]; // 账号声明支持的模型列表
  modelMetadata?: ProviderModelMetadata[]; // PQS-02 可选逐模型元数据（缺省兼容老账号）
}

export type RoutingStrategy = "priority" | "weighted" | "round_robin" | "lowest_latency"; // 路由组选路策略枚举
export type OutboundRedactionMode = "off" | "redact" | "block"; // 出站脱敏策略枚举（默认 off）
export type ReasoningEffortLevel = "low" | "medium" | "high" | "xhigh"; // 路由组默认推理强度枚举

export interface ModelRewriteRule { // 按序匹配并改写上游目标模型名的规则
  pattern: string;
  replacement: string;
}

export interface OutboundPolicy { // 路由组级出站脱敏与默认参数覆写策略（全部可选）
  redactionMode?: OutboundRedactionMode; // 默认 "off"
  customPatterns?: string[]; // 可选自定义敏感正则列表
  systemPromptPrefix?: string; // 可选系统提示词前缀
  systemPromptSuffix?: string; // 可选系统提示词后缀
  defaultTemperature?: number; // 请求未显式指定时填充默认采样温度
  defaultReasoningEffort?: ReasoningEffortLevel; // 请求未显式指定时填充默认推理强度
}

export interface RoutingGroupMemberCapabilities { // 成员能力声明（未声明视作支持/不限，保持向后兼容）
  vision?: boolean; // 是否支持图片/文档多模态输入（仅显式 false 时排除多模态请求）
  maxContextTokens?: number; // 成员最大上下文估算 Token 阈值
}

export interface StoredRoutingGroupMember { // 路由组成员配置（扩展字段全部可选，零破坏向后兼容）
  accountId: string;
  upstreamModel: string;
  weight?: number; // 加权选路权重（正整数 1..100，缺省 1）
  rpmLimit?: number; // 每分钟请求数上限（正整数）
  tpmLimit?: number; // 每分钟估算 Token 上限（正整数）
  maxConcurrency?: number; // 单成员最大并发请求数（正整数）
  capabilities?: RoutingGroupMemberCapabilities; // 可选多模态/上下文能力约束
}

export interface StoredRoutingGroup { // 持久化于 config.json providers.groups 的路由组结构
  groupId: string; // 路由组唯一 ID
  name: string; // 路由组唯一名称（重名拒绝）
  modelAlias: string; // 对外暴露的统一模型别名
  disabled?: boolean; // 改动原因：支持路由组停用标志（缺省等价 false）；影响范围：server/modules/providers/
  updatedAt?: string; // B1a：最近一次配置变更 ISO 时间戳（toggle_group 等轻量更新记录）
  strategy?: RoutingStrategy; // 可选选路策略（缺省 "priority"）
  maxAttempts?: number; // 可选单次请求最多尝试成员数（1..10，缺省严格保持 2 以兼容 TC-012）
  modelRewriteRules?: ModelRewriteRule[]; // 可选模型名正则改写规则列表
  outboundPolicy?: OutboundPolicy; // 可选出站脱敏与默认参数覆写策略
  members: StoredRoutingGroupMember[]; // 按声明顺序排列的成员账号与上游模型映射
}

export interface ProvidersConfigSection { // ConfigStore 中 "providers" 分区的完整结构
  accounts: StoredUpstreamAccount[]; // 上游账号集合
  groups: StoredRoutingGroup[]; // 路由组集合
}

export interface OAuthProviderEndpointConfig { // 单厂商 OAuth 端点配置（支持测试注入本地确定性 Mock）
  authorizeUrl: string; // 浏览器授权入口 URL
  tokenUrl: string; // 换取与刷新 Token 的端点 URL
  clientId: string; // OAuth Client ID
  clientSecret?: string; // 可选 OAuth Client Secret
  redirectUri: string; // 回调 URI
  callbackPort?: number; // 可选本地环回回调端口（如 Codex 1455）
  callbackPath?: string; // 本地回调路径（默认 /auth/callback）
  defaultBaseUrl: string; // 登录成功后默认关联的上游 API Base URL
  codeAssistBaseUrl?: string; // Antigravity 专用 Cloud Code Assist 端点（loadCodeAssist/onboardUser）
  bootstrapUrl?: string; // Claude 专用可选 bootstrap 端点
}

export interface ProvidersModuleOptions { // 测试与可观测接缝注入选项（生产全量省略）
  maxGatewayBodyBytes?: number; // 可选覆盖网关请求体字节上限（缺省读取 Host Settings 或回退 16MB）
  connectTimeoutMs?: number; // 覆盖建连超时预算
  readTimeoutMs?: number; // 覆盖读响应超时预算（如 TC-012 注入 80ms）
  discoveryTimeoutMs?: number; // PQS-02：覆盖模型发现总超时预算（默认 10s）
  discoveryMaxPages?: number; // PQS-02：覆盖模型发现最大分页页数（默认 10）
  discoveryMaxBytes?: number; // PQS-02：覆盖模型发现单次发现最大响应字节数（默认 2MiB）
  discoveryMaxModels?: number; // PQS-02：覆盖模型发现最大保留模型条数（默认 500）
  oauthEndpoints?: Partial<Record<OAuthProviderId, Partial<OAuthProviderEndpointConfig>>>; // 覆盖 OAuth 端点指向本地 Mock
  onCommitDecision?: (event: { // 记录 OAuth 刷新提交裁决便于 TC-015 断言顺序与原因
    accountId: string;
    startEpoch: number;
    currentEpoch: number | null;
    outcome: "refresh_success" | "refresh_failure";
    applied: boolean;
    reason: string;
  }) => void;
  onGatewayRequestStart?: (event: { // 记录网关 handler 入口单调时间戳（供 TC-011 采时）
    pathname: string;
    monotonicStartMs: number;
  }) => void;
  probeTimeoutMs?: number; // 改动原因：支持测试覆盖探测超时预算（服务端封顶 10_000ms）；影响范围：server/modules/providers/
  quotaTimeoutMs?: number; // 配额查询超时预算（服务端封顶 8_000ms）
  quotaCacheTtlMs?: number; // 配额内存缓存 TTL（默认 60_000ms）
  quotaTransport?: (req: { // 配额查询受控传输接缝（供单测注入本地 Mock，严禁公网真实凭据请求）
    url: string;
    method: "GET" | "POST";
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
    maxBytes: number;
  }) => Promise<{ statusCode: number; bodyText: string }>;
  probeTransport?: (req: { // 改动原因：提供受控测试探测传输接缝（避免单测发公网请求并校验超时封顶）；影响范围：server/modules/providers/
    account: StoredUpstreamAccount;
    url: URL;
    headers: Record<string, string>;
    body: Record<string, unknown>;
    timeoutMs: number;
  }) => Promise<{ ok: boolean; statusCode?: number; message: string }>;
  onAfterDeleteAccountSecrets?: (accountId: string) => Promise<void>; // 改动原因：提供并发屏障测试钩子（delete_account 清 Vault 后、store.mutate 前）；影响范围：server/modules/providers/
  onAfterUpsertGroupLock?: (accountIds: string[]) => Promise<void>; // 改动原因：提供并发屏障测试钩子（upsert_group 获账号锁后、store.mutate 前）；影响范围：server/modules/providers/
}
