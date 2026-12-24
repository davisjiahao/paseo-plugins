import type { ModuleContext, ServerModuleRegistrar } from "../../core/module-context"; // 引入 T0 模块上下文与注册器签名
import { OAuthService, ProvidersStore } from "./oauth/service"; // 引入热缓存存储与三厂商 OAuth 服务
import { ProviderQuotaService } from "./quota"; // 引入脱敏剩余额度与余额查询服务
import { ProvidersGateway } from "./router/gateway"; // 引入四协议 Canonical IR 网关
import { MagpieModelSync } from "./magpie-model-sync"; // 监听 Magpie 本地目录并同步真实模型能力与档位
import { registerProvidersRpcHandlers } from "./rpc"; // 引入 11 条管理面 RPC 注册器
import type { ProvidersModuleOptions } from "./types"; // 引入可选测试接缝配置

// 改动原因：替换 M1 Providers 服务端模块空壳入口；业务背景：装配热缓存存储、三厂商 OAuth、四协议 Canonical IR 网关与 11 条管理面 RPC，并保留可注入测试工厂（03 §2.4/§4.2.1/§8.2）；影响范围：server/modules/providers/

export interface ProvidersModuleHandle { // 暴露给集成/单测的可控内部句柄（生产通过 registerProvidersModule 零侵入装配）
  readonly store: ProvidersStore; // 热缓存配置存储与 AccountCommitMutex
  readonly oauth: OAuthService; // 三厂商 OAuth 会话与单飞刷新服务
  readonly gateway: ProvidersGateway; // 四协议 LLM 网关（含 ThinkingSignatureCache）
  readonly quota: ProviderQuotaService; // 只读脱敏额度与余额内存服务
}

const PROVIDERS_STORE_BY_CTX = new WeakMap<ModuleContext, ProvidersStore>(); // 按 ModuleContext 关联热缓存 ProvidersStore 供快速导入共用（QI-02）

export function getProvidersStore(ctx: ModuleContext): ProvidersStore | undefined { // 获取当前上下文关联的 ProvidersStore（仅在 Providers 模块挂载后可用）
  return PROVIDERS_STORE_BY_CTX.get(ctx); // 返回只读引用以复用统一互斥锁与热镜像
}

export function createProvidersModuleRegistrar( // 构造带可控测试接缝的模块注册器（供 TC-010..015 注入超时/OAuth Mock 端点）
  options: ProvidersModuleOptions = {},
  onReady?: (handle: ProvidersModuleHandle) => void,
): ServerModuleRegistrar {
  return (ctx: ModuleContext): void => {
    const store = new ProvidersStore(ctx); // 初始化热路径内存镜像与账号互斥锁
    PROVIDERS_STORE_BY_CTX.set(ctx, store); // 登记上下文关联的 store 供导入模块共用线性化边界
    const oauth = new OAuthService(ctx, store, options); // 初始化三厂商 OAuth 服务
    const quota = new ProviderQuotaService(ctx, store, options); // 初始化只读脱敏剩余额度服务（仅内存缓存）
    const gateway = new ProvidersGateway(ctx, store, oauth, options); // 初始化四协议网关
    gateway.registerRoutes(); // 挂载 /v1/chat/completions, /v1/responses, /v1/messages, /v1/messages/count_tokens, /v1/embeddings, /v1beta/models, /v1/models
    registerProvidersRpcHandlers(ctx, store, oauth, options, gateway, quota); // 注册全部 pcc.providers.* 与 pcc.oauth.* RPC（含 get_quotas 与 gateway_events）
    new MagpieModelSync(ctx, store).start(); // 后台只读监听 Magpie 状态；失败保留 PCC 最后有效元数据
    onReady?.({ store, oauth, gateway, quota }); // 回传测试观测句柄
  };
}

export const registerProvidersModule: ServerModuleRegistrar = createProvidersModuleRegistrar(); // 默认生产导出，严格匹配 T0 ServerModuleRegistrar 签名

export * from "./types"; // 导出模块共享类型与冷却常量
export * from "./router/cooldown"; // 导出错误分类器与限流头解析工具供测试断言
export * from "./router/rate-limiter"; // 导出成员限流器供单测验证
export * from "./router/latency-tracker"; // 导出延迟追踪器供单测验证
export * from "./router/middleware"; // 导出出站脱敏中间件与轻量流水环供单测验证
export * from "./helpers/edge-sanitizers"; // 导出边缘清洗工具与签名缓存供测试验证
export * from "./quota"; // 导出配额解析器与服务供单测验证
