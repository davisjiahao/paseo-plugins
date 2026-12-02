import type { ProviderCredentialMode, ProviderPathMode } from "../../../shared/provider-presets"; // 引入路径与鉴权模式类型
import type {
  ImportItemKind,
  ImportPreviewSkipCode,
  ImportPreviewStatus,
  ImportSourceId,
  ImportSourceStatus,
  ProviderModelMetadata,
} from "../../../shared/rpc"; // 引入共享快速导入来源、类别、跳过码与状态枚举及逐模型元数据契约（T01b）
import type { PathResolver } from "../../core/paths"; // 引入可注入路径解析器
import type { Redactor } from "../../core/redactor"; // 引入统一多编码脱敏器
import type { McpTransportKind } from "../mcp/types"; // 引入 MCP 传输协议类型
import type { ProviderProtocol } from "../providers/types"; // 引入 Provider 四协议类型

// 改动原因：定义跨工具快速导入服务端抽象接口与扩展点（含 T01b Magpie TOCTOU 测试接缝与 routing_group 候选类型）；业务背景：QI-01 落地 MCP 6 源读取，QI-02 接入 Provider，T01b 扩展 zcode 静态 Key 与路由组安全导入（03 §4.2 C）；影响范围：server/modules/imports/

export interface MagpiePathCheckHookContext { // 改动原因：Magpie 路径预检后测试接缝上下文；业务背景：在 lstat 预检与 O_NOFOLLOW 打开之间验证 TOCTOU 符号链接/硬替换防护（T01b）；影响范围：imports/types.ts、provider-readers.ts
  readonly fileName: string; // 当前检查的 Magpie 文件名
  readonly filePath: string; // 受控目录内完整文件路径
}

export interface ImportsModuleOptions { // 改动原因：导入模块可注入测试接缝选项（生产全量省略）；业务背景：支持单测注入 onAfterMagpiePathCheck 验证 O_NOFOLLOW + fstat(dev,ino) 防护（T01b）；影响范围：imports/types.ts、index.ts、service.ts
  readonly onAfterMagpiePathCheck?: (ctx: MagpiePathCheckHookContext) => Promise<void> | void; // 路径预检后、句柄打开前的测试钩子
}

export interface ImportReaderContext { // 传入每个只读源解析器的隔离上下文
  readonly paths: PathResolver; // 沙箱可控路径解析器
  readonly redactor: Redactor; // 统一脱敏器
  readonly activePort: number; // 当前控制中心回环监听端口（用于检测网关自引用）
  readonly env: NodeJS.ProcessEnv; // 当前运行时环境变量快照（用于检测 ${VAR} / {env:VAR} 解析状态）
  readonly onAfterMagpiePathCheck?: (ctx: MagpiePathCheckHookContext) => Promise<void> | void; // 改动原因：透传 Magpie TOCTOU 测试接缝到读取器（T01b）；影响范围：imports/service.ts、provider-readers.ts
}

export interface ParsedMcpImportCandidate { // 单条解析后的 MCP 候选配置（严禁直接序列化回客户端）
  readonly itemId: string; // 同次预览内稳定的条目标识
  readonly sourceId: ImportSourceId; // 来源工具 ID
  readonly kind: "mcp"; // 条目类别固定为 mcp
  readonly safeName: string; // 脱敏后的展示名称
  readonly serverId: string; // 保留原始大小写（已 trim）的目标 serverId
  readonly normalizedKey: string; // 去空白小写后的判重/冲突规范化键
  readonly transport: McpTransportKind | "unknown"; // 解析后的传输协议
  readonly command?: string; // stdio 可执行命令
  readonly args?: string[]; // stdio 命令行参数（仅服务端持有，绝不透传预览）
  readonly cwd?: string; // stdio 工作目录
  readonly url?: string; // HTTP/SSE 完整端点 URL（仅服务端持有）
  readonly env?: Record<string, string>; // 原始环境变量（仅服务端拆分写入 Vault）
  readonly headers?: Record<string, string>; // 原始请求头（仅服务端拆分写入 Vault）
  readonly endpointHint?: string; // 脱敏后的安全摘要（stdio 仅命令名；http/sse 剥离 userinfo 与 query）
  readonly sourceDisabled: boolean; // 源配置中是否显式禁用
  readonly hasSecrets: boolean; // 是否包含需入 Vault 的敏感字段
  readonly needsCredentials: boolean; // 是否存在未解析环境变量或待补齐凭据
  readonly unsupportedReason?: string; // 不支持原因（如 userinfo URL、网关自引用、缺必填字段）
  readonly canonicalHash: string; // 用于跨源与既有配置语义判重/冲突的规范摘要
  readonly itemDigest: string; // 用于校验 apply 阶段预览是否漂移（stale）的完整摘要
}

export interface ParsedProviderImportCandidate { // QI-02 解析后的 Provider 候选配置（明文 apiKey 仅服务端持有，绝不透传预览）
  readonly itemId: string; // 同次预览内稳定的条目标识
  readonly sourceId: ImportSourceId; // 来源工具 ID
  readonly kind: "provider"; // 条目类别固定为 provider
  readonly safeName: string; // 脱敏后的展示名称
  readonly label: string; // 保留原始大小写（已 trim）的目标账号标签
  readonly normalizedKey: string; // 协议 + 规范化标签判重键（${protocol}:${label.trim().toLowerCase()}）
  readonly transportOrProtocol: ProviderProtocol | "unknown"; // 映射后的四协议或未知
  readonly protocol: ProviderProtocol | "unknown"; // 目标上游线协议
  readonly pathMode?: ProviderPathMode; // PQS-04B：可选路径模式（缺省等价 legacy）
  readonly credentialMode?: ProviderCredentialMode; // PQS-04B：可选鉴权模式（缺省等价 protocol-default）
  readonly baseUrl?: string; // 规范化后的 HTTP(S) 上游基址（仅服务端持有）
  readonly apiKey?: string; // 静态 API Key 原文（仅服务端写入 SecretsVault，绝不回传前端）
  readonly models: string[]; // 明确声明的模型列表
  readonly modelMetadata: ProviderModelMetadata[]; // PQS-03：归一化后的逐模型元数据（省略或空等价于 []）
  readonly endpointHint?: string; // 脱敏后的安全端点摘要（剥离 userinfo 与 query）
  readonly sourceDisabled: boolean; // 源工具中是否禁用（如 Magpie off）
  readonly hasSecrets: boolean; // 是否包含可写入 SecretsVault 的静态 API Key
  readonly needsCredentials: boolean; // 是否缺少静态 Key 或仅为环境变量引用（导入保存为禁用态）
  readonly secretStatus?: "present" | "missing"; // 改动原因：凭据存在性安全标记（零明文、零掩码）（T01b）；影响范围：imports/types.ts、provider-readers.ts、service.ts
  readonly skipCode?: ImportPreviewSkipCode; // 改动原因：结构化跳过原因码（T01b）；影响范围：imports/types.ts、provider-readers.ts、service.ts
  readonly unsupportedReason?: string; // 不支持原因（Bearer-only Anthropic、OAuth、userinfo URL、自引用等）
  readonly canonicalHash: string; // 用于跨源与既有账号语义判重/冲突的规范摘要
  readonly itemDigest: string; // 用于校验 apply 阶段预览是否漂移（stale）的完整摘要
}

export interface ParsedRoutingGroupMemberCandidate { // 改动原因：Magpie 路由组成员候选映射结构；业务背景：关联源 providerId 与可满足该成员的候选 itemId/normalizedKey（T01b）；影响范围：imports/types.ts、provider-readers.ts、service.ts
  readonly providerId: string; // 源配置中成员所属 Provider 标识（如 kimi-code、zcode）
  readonly upstreamModel: string; // 剥离 effort 后缀后的上游模型名（如 k3.1-pro、GLM-5.4）
  readonly targetDependencyIds: readonly string[]; // 可满足该成员的同源合格 Provider itemId 列表（按优先级排序）
  readonly targetNormalizedKeys: readonly string[]; // 可满足该成员的 Provider 规范键列表（用于匹配既有 PCC 账号）
}

export interface ParsedRoutingGroupImportCandidate { // 改动原因：Magpie 路由组导入候选结构；业务背景：支持预览与原子提交 providers.json.groups（T01b）；影响范围：imports/types.ts、provider-readers.ts、service.ts
  readonly itemId: string; // 同次预览内稳定的路由组条目标识
  readonly sourceId: ImportSourceId; // 来源工具 ID（magpie）
  readonly kind: "routing_group"; // 条目类别固定为 routing_group
  readonly safeName: string; // 脱敏后的路由组展示名称
  readonly groupName: string; // 目标路由组唯一名称
  readonly modelAlias: string; // 对外暴露的统一模型别名（如 group/normal）
  readonly normalizedKey: string; // 小写规范化模型别名（如 group/normal）
  readonly transportOrProtocol: "routing_group"; // 统一类别标签
  readonly disabled: boolean; // 路由组默认停用标志
  readonly members: readonly ParsedRoutingGroupMemberCandidate[]; // 按顺序排列的组成员映射
  readonly dependencyIds: readonly string[]; // 全部组成员依赖的候选账号 itemId 去重列表
  readonly endpointHint?: string; // 脱敏摘要（成员模型数说明）
  readonly sourceDisabled: boolean; // 源工具中是否禁用
  readonly hasSecrets: false; // 路由组自身不含凭据
  readonly needsCredentials: false; // 路由组自身无需补配凭据
  readonly skipCode?: ImportPreviewSkipCode; // 可选跳过码
  readonly unsupportedReason?: string; // 不支持原因（如成员列表为空或格式无效）
  readonly canonicalHash: string; // 路由组语义判重摘要
  readonly itemDigest: string; // 路由组漂移摘要
}

export type ImportCandidate =
  | ParsedMcpImportCandidate
  | ParsedProviderImportCandidate
  | ParsedRoutingGroupImportCandidate; // 改动原因：统一候选条目联合类型纳入路由组（T01b）；影响范围：server/modules/imports/

export interface SourceReadResult { // 单个来源读取器执行结果
  readonly status: ImportSourceStatus; // ready / missing / error
  readonly errorCode?: "INVALID_SOURCE_PATH"; // 改动原因：来源级结构化路径校验错误码（T01b）；影响范围：imports/types.ts、provider-readers.ts、service.ts
  readonly errorMessage?: string; // 仅 error 时返回的脱敏安全提示（严禁含原生解析异常正文）
  readonly magpieFilesDigest?: string; // 改动原因：Magpie 三文件整源 SHA-256 摘要，供 apply 阶段拦截 SOURCE_DRIFT（T01b）；影响范围：imports/types.ts、provider-readers.ts、service.ts
  readonly candidates: ImportCandidate[]; // 检出的候选条目列表
}

export interface SourceReader { // 可插拔只读来源读取器接口（QI-01 注册 6 源 MCP，QI-02 可追加 Provider 读取器）
  readonly sourceId: ImportSourceId; // 来源 ID
  readonly displayName: string; // 来源中文展示名
  readonly kind: ImportItemKind; // 产出条目类别
  readonly fileDisplayHint: string; // 脱敏配置文件路径展示文案
  read(ctx: ImportReaderContext): Promise<SourceReadResult>; // 严格只读扫描实现
}

export interface EvaluatedImportCandidate { // 经过批内与既有配置判重评估后的内部条目
  readonly candidate: ImportCandidate; // 原始解析候选
  readonly status: ImportPreviewStatus; // 评估后五态
  readonly detailNote?: string; // 面向 UI 的脱敏状态说明
}
