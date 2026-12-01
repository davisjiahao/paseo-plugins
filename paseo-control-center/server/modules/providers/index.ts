import type { ModuleContext, ServerModuleRegistrar } from "../../core/module-context"; // 引入 T0 模块上下文与注册器签名
import { OAuthService, ProvidersStore } from "./oauth/service"; // 引入热缓存存储与三厂商 OAuth 服务
import { ProvidersGateway } from "./router/gateway"; // 引入四协议 Canonical IR 网关
import { registerProvidersRpcHandlers } from "./rpc"; // 引入 11 条管理面 RPC 注册器
import type { ProvidersModuleOptions } from "./types"; // 引入可选测试接缝配置

// 改动原因：替换 M1 Providers 服务端模块空壳入口；业务背景：装配热缓存存储、三厂商 OAuth、四协议 Canonical IR 网关与 11 条管理面 RPC，并保留可注入测试工厂（03 §2.4/§4.2.1/§8.2）；影响范围：server/modules/providers/

export interface ProvidersModuleHandle { // 暴露给集成/单测的可控内部句柄（生产通过 registerProvidersModule 零侵入装配）
  readonly store: ProvidersStore; // 热缓存配置存储与 AccountCommitMutex
  readonly oauth: OAuthService; // 三厂商 OAuth 会话与单飞刷新服务
  readonly gateway: ProvidersGateway; // 四协议 LLM 网关（含 ThinkingSignatureCache）
}

export function createProvidersModuleRegistrar( // 构造带可控测试接缝的模块注册器（供 TC-010..015 注入超时/OAuth Mock 端点）
  options: ProvidersModuleOptions = {},
  onReady?: (handle: ProvidersModuleHandle) => void,
): ServerModuleRegistrar {
  return (ctx: ModuleContext): void => {
    const store = new ProvidersStore(ctx); // 初始化热路径内存镜像与账号互斥锁
    const oauth = new OAuthService(ctx, store, options); // 初始化三厂商 OAuth 服务
    const gateway = new ProvidersGateway(ctx, store, oauth, options); // 初始化四协议网关
    gateway.registerRoutes(); // 挂载 /v1/chat/completions, /v1/responses, /v1/messages, /v1beta/models, /v1/models
    registerProvidersRpcHandlers(ctx, store, oauth); // 注册全部 11 条 pcc.providers.* 与 pcc.oauth.* RPC
    onReady?.({ store, oauth, gateway }); // 回传测试观测句柄
  };
}

export const registerProvidersModule: ServerModuleRegistrar = createProvidersModuleRegistrar(); // 默认生产导出，严格匹配 T0 ServerModuleRegistrar 签名

export * from "./types"; // 导出模块共享类型与冷却常量
export * from "./router/cooldown"; // 导出错误分类器与限流头解析工具供测试断言
export * from "./helpers/edge-sanitizers"; // 导出边缘清洗工具与签名缓存供测试验证
