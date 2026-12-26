import type { PluginServerContext } from "@getpaseo/plugin/server"; // 引入 Paseo 服务端插件上下文类型
import type { ControlCenterSettings } from "../../shared/settings"; // 引入宿主轻量设置快照类型（供单句柄透传）
import type { ManagedTargetId, RuntimeStatusView } from "../../shared/types"; // 引入受管目标与运行态视图类型
import type { AtomicFsOptions } from "./atomic-fs"; // 引入文件系统接缝选项
import type { ClientAdapter, ProvidersCatalogSnapshot } from "./adapters/types"; // 引入客户端适配器接口
import type { Clock } from "./clock"; // 引入可注入时钟
import type { ConfigStore } from "./config-store"; // 引入配置存储接口
import type { FaultInjector } from "./faults"; // 引入故障注入接口
import type { FileWriteLockRegistry } from "./file-write-lock"; // 改动原因：引入跨模块共享物理文件写锁注册表类型（T02b-2）；影响范围：module-context.ts
import type { LocalHttpRouter } from "./http-server"; // 引入本地数据面路由注册器
import type { DisposableRegistry } from "./lifecycle"; // 引入生命周期资源注册表
import type { PathResolver } from "./paths"; // 引入可注入路径解析器
import type { Redactor } from "./redactor"; // 引入统一脱敏器
import type { SecretsVault } from "./secrets-vault"; // 引入凭据库接口
import type { SnapshotService } from "./snapshot-service"; // 引入不可变快照服务
import type { TakeoverTransactionManager } from "./takeover-tx"; // 引入接管事务管理器

// 改动原因：冻结 T0 向 M1–M4 暴露的唯一上下文契约 ModuleContext 与模块挂载签名 ServerModuleRegistrar；业务背景：保证 4-worktree 零冲突并行开发（03 §2.4/§4.2.1）；影响范围：index.server.ts、server/modules/{providers,mcp,skills,hooks}/

export type PccEventKind =
  | "runtime_changed"
  | "target_changed"
  | "tx_updated"
  | "mcp_changed"
  | "providers_changed"
  | "hooks_changed"; // 统一实时推送事件类别（与 shared/rpc.ts pcc.events.stream 保持一致）

export interface ModuleContext { // T0 冻结并注入 M1–M4 的全部核心服务集合
  readonly server: PluginServerContext; // Paseo 插件宿主服务端上下文（用于 registerRpc / addHook 等）
  readonly paths: PathResolver; // 可注入路径解析器（禁顶层捕获 os.homedir）
  readonly clock: Clock; // 可注入业务与单调时钟
  readonly faults: FaultInjector; // 可控故障注入点
  readonly lifecycle: DisposableRegistry; // 统一生命周期资源回收注册表
  readonly redactor: Redactor; // 统一多编码脱敏器
  readonly secrets: SecretsVault; // 0600 凭据库与热缓存
  readonly config: ConfigStore; // 热缓存配置存储（含 getEnabledMcpUpstreams）
  readonly snapshots: SnapshotService; // 不可变快照服务
  readonly httpRouter: LocalHttpRouter; // 127.0.0.1 单端口数据面路由注册器
  readonly adapters: ReadonlyMap<ManagedTargetId, ClientAdapter>; // 7 目标客户端适配器只读表
  readonly tx: TakeoverTransactionManager; // 接管与还原事务管理器
  readonly fileWriteLocks?: FileWriteLockRegistry; // 改动原因：向 Hooks 等模块透传跨模块物理文件写锁注册表（T02b-2）；影响范围：module-context.ts、index.server.ts、hooks/
  readonly fsOptions: AtomicFsOptions; // 含沙箱可写根守卫与写观测的原子文件选项
  readonly getClaudeCatalog?: () => Promise<(ProvidersCatalogSnapshot & {
    routeFor(id: string): "group" | "account_model" | null;
    recheckAt?: number;
  }) | null>; // null 表示未接管，读取失败必须抛出
  readonly getRuntimeStatus: () => RuntimeStatusView; // 读取当前最新运行态快照
  readonly emitEvent: (kind: PccEventKind, summary: string) => void; // 向 pcc.events.stream 推送脱敏事件
  readonly waitForReady?: () => Promise<void>; // 等待启动阶段异步配置/凭据水合完成（供 contribute 同步注册的 addHook 分发器首事件等待，修复 S13）
  readonly getSettings?: () => ControlCenterSettings; // 只读读取当前最新 Host Settings（由入口单句柄注册并透传，避免模块重复 registerSettings）
  readonly onSettingsChange?: (listener: (settings: ControlCenterSettings) => void) => () => void; // 订阅 Host Settings 变更并返回退订回调
}

export type ServerModuleRegistrar = (ctx: ModuleContext) => void | Promise<void>; // 4 个服务端模块统一导出签名（03 §4.2.1）
