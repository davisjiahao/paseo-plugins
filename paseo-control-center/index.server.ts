import type { PluginCleanup } from "@getpaseo/plugin"; // 引入 Paseo 统一插件清理回调类型
import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server"; // 引入 Paseo 服务端宿主上下文与设置状态类型
import { DEFAULT_GATEWAY_PORT, GATEWAY_TOKEN_ENV_VAR, LOCALHOST_BIND_HOST, MANAGED_TARGET_IDS } from "./shared/constants"; // 引入默认端口、环境变量名与 7 目标顺序常量
import {
  cliDetectBinariesRpc, // B1b：引入本机 CLI 二进制只读白名单探测 RPC 契约
  cliPreviewTakeoverRpc,
  cliRestoreRpc,
  cliScanRpc,
  cliSnapshotsRpc,
  cliTakeoverRpc,
  eventsStreamSubscription,
  runtimeRestartRpc,
  runtimeRotateTokenRpc,
  runtimeStatusRpc,
  txGetRpc,
} from "./shared/rpc"; // 引入 T0 管理面 RPC 与事件流订阅契约
import {
  type ControlCenterSettings,
  ControlCenterSettingsSchema,
  DEFAULT_CONTROL_CENTER_SETTINGS,
  controlCenterSettings,
} from "./shared/settings"; // 引入轻量三字段 Host Settings 契约
import type { ManagedTargetId, RuntimeStatusView, TargetInspection } from "./shared/types"; // 引入共享运行态与目标探测类型
import { hermesMcpServers, normalizeMcpStoredConfig } from "./server/modules/mcp/types";
import { withKimiCodeMetadata } from "./server/modules/providers/helpers/kimi-code-metadata";
import { createClientAdapters, inspectTargetScopes, type ProvidersCatalogSnapshot } from "./server/core/adapters"; // 改动原因：引入只读启用目录快照类型供 TakeoverTx 注入；影响范围：index.server.ts
import type { AtomicFsOptions } from "./server/core/atomic-fs"; // 引入沙箱守卫与写事件观测选项类型
import { type BinaryProbeRunner, detectCliBinaries } from "./server/core/cli-binaries"; // B1b：引入只读白名单 CLI 二进制探测服务
import { type Clock, SystemClock } from "./server/core/clock"; // 引入可注入时钟
import { FileConfigStore } from "./server/core/config-store"; // 引入热缓存配置存储
import { type FaultInjector, NoopFaultInjector } from "./server/core/faults"; // 引入故障注入接缝
import { type FileWriteLockRegistry, sharedFileWriteLockRegistry } from "./server/core/file-write-lock"; // 改动原因：引入跨模块共享物理文件写锁注册表与类型（T02b-2）；影响范围：index.server.ts
import { LocalHttpServer } from "./server/core/http-server"; // 引入单端口回环数据面 HTTP 服务
import { DisposableRegistry } from "./server/core/lifecycle"; // 引入统一生命周期资源注册表
import type { ModuleContext, PccEventKind, ServerModuleRegistrar } from "./server/core/module-context"; // 引入模块上下文与注册器类型
import { PathResolver } from "./server/core/paths"; // 引入可注入路径解析器
import { Redactor } from "./server/core/redactor"; // 引入统一多编码脱敏器
import { FileSecretsVault } from "./server/core/secrets-vault"; // 引入 0600 本地凭据库
import { FileSnapshotService } from "./server/core/snapshot-service"; // 引入不可变快照服务
import { TakeoverTransactionManager } from "./server/core/takeover-tx"; // 引入接管与双前像还原事务管理器
import { registerHooksModule } from "./server/modules/hooks"; // 引入 M4 Hooks 空壳槽
import { registerImportsModule } from "./server/modules/imports"; // 引入 QI-01 跨工具快速导入模块
import { registerMcpModule } from "./server/modules/mcp"; // 引入 M2 MCP 空壳槽
import { createProvidersModuleRegistrar, getProvidersStore } from "./server/modules/providers";
import { resolveRoutingGroupPlan } from "./server/modules/providers/router/gateway";
import { rememberPaseoApi, schedulePaseoProviderRefresh } from "./server/modules/providers/agent-sync"; // 接管与还原后异步同步 Paseo 模型目录
import { accountHasUsableCredential } from "./server/modules/providers/helpers/upstream-request"; // 改动原因：复用账号可用凭据判定过滤未就绪账号；影响范围：index.server.ts
import type { ProvidersConfigSection } from "./server/modules/providers/types"; // 改动原因：读取 ConfigStore providers 分区构造启用目录快照；影响范围：index.server.ts
import { registerSkillsModule } from "./server/modules/skills"; // 引入 M3 Skills 空壳槽

// 改动原因：实现 paseo-control-center 服务端统一入口 createControlCenterServer 与默认 contribute；业务背景：装配 T0 核心底座、9 条管理面 RPC、事件流与 4 个零冲突模块槽，保证启动与只读扫描 0 磁盘写入且关闭时释放全部端口与句柄（03 §2.4/§4.2.1）；影响范围：index.server.ts

export interface ControlCenterServerOverrides extends AtomicFsOptions { // 测试与隔离环境可注入覆盖项（生产全量省略）
  paths?: PathResolver; // 自定义沙箱路径解析器
  clock?: Clock; // 自定义冻结/可控时钟
  faults?: FaultInjector; // 自定义故障与屏障注入器
  initialPort?: number; // 显式覆盖初始监听端口（如 3461 或动态 0）
  bindHost?: string; // 仅用于负面测试验证非回环绑定拒绝（默认 127.0.0.1）
  autoStartHttp?: boolean; // 是否在启动阶段自动监听本地 HTTP 数据面（默认 true）
  hasGatewayTokenEnv?: (expectedGatewayToken?: string) => boolean; // 自定义检测网关 Token 环境变量是否与当前 Vault 一致（修复 S04）
  fileWriteLocks?: FileWriteLockRegistry; // 改动原因：支持测试或宿主显式注入共享物理文件写锁注册表（T02b-2）；影响范围：index.server.ts
  binaryProbeRunner?: BinaryProbeRunner; // B1b：可选单测离线二进制探测 runner 接缝
  binaryProbeTimeoutMs?: number; // B1b：可选单目标二进制探测超时覆盖（仍硬封顶 <=2000ms）
  modules?: readonly ServerModuleRegistrar[]; // 可选覆盖挂载模块列表
}

export interface ControlCenterRuntime { // createControlCenterServer 返回的可控运行时句柄
  readonly ctx: ModuleContext; // 完整 T0 模块上下文
  readonly httpServer: LocalHttpServer; // 本地回环 HTTP 数据面实例
  readonly readyPromise: Promise<void>; // 启动只读加载与初始监听完成 Promise
  getStatus(): RuntimeStatusView; // 读取最新运行态视图
  scanTargets(targetId?: ManagedTargetId): Promise<{
    ok: true;
    activePort: number;
    gatewayTokenEpoch: number;
    targets: TargetInspection[];
  }>; // 执行严格只读 7 目标扫描（0 写入）
  restartHttp(port?: number): Promise<RuntimeStatusView>; // 应用指定或当前配置端口重启数据面
  dispose(): Promise<void>; // 执行统一生命周期释放（停服、清订阅与句柄）
}

interface EventPayload { // pcc.events.stream 单条脱敏推送事件
  kind: PccEventKind; // 事件分类
  ts: string; // ISO-8601 时间戳
  summary: string; // 经 Redactor 脱敏后的摘要
}

function extractSettings( // 从 Paseo Host Settings 状态中安全解析三字段设置
  state: PluginSettingsState<typeof ControlCenterSettingsSchema>,
): ControlCenterSettings {
  if (state.status !== "ready") return DEFAULT_CONTROL_CENTER_SETTINGS; // 非 ready 状态回退默认设置
  const parsed = ControlCenterSettingsSchema.safeParse(state.values); // 严格 Zod 校验
  return parsed.success ? parsed.data : DEFAULT_CONTROL_CENTER_SETTINGS; // 校验失败回退默认设置
}

/**
 * 组装并启动 Paseo Control Center 服务端底座（支持测试接缝注入；启动与扫描严格 0 磁盘写入）。
 */
export function createControlCenterServer( // 构造完整服务端运行时并向 Paseo 宿主注册全部 T0 契约
  server: PluginServerContext,
  overrides: ControlCenterServerOverrides = {},
): ControlCenterRuntime {
  const paths = overrides.paths ?? new PathResolver(); // 初始化按需路径解析器（禁顶层捕获 os.homedir）
  const clock = overrides.clock ?? new SystemClock(); // 初始化时钟
  const faults = overrides.faults ?? new NoopFaultInjector(); // 初始化故障注入器
  const lifecycle = new DisposableRegistry(); // 初始化统一生命周期注册表
  const redactor = new Redactor(); // 初始化统一多编码脱敏器
  const fsOptions: AtomicFsOptions = { // 聚合沙箱写根守卫、故障注入与写事件观测钩子
    writableRootGuard: overrides.writableRootGuard,
    faults,
    onWriteEvent: overrides.onWriteEvent,
  };

  const secrets = new FileSecretsVault({ // 初始化 0600 凭据库与内存热缓存（构造阶段零写盘）
    paths,
    clock,
    redactor,
    ...fsOptions,
  });
  const config = new FileConfigStore({ // 初始化 5 分区内存热缓存配置存储（构造阶段零写盘）
    paths,
    ...fsOptions,
  });
  const snapshots = new FileSnapshotService({ // 初始化不可变快照服务
    paths,
    clock,
    ...fsOptions,
  });
  const httpServer = new LocalHttpServer({ // 初始化 127.0.0.1 单端口数据面服务（非回环在构造期立即拒绝）
    secrets,
    lifecycle,
    redactor,
    bindHost: overrides.bindHost,
  });
  const adapters = createClientAdapters(paths); // 初始化全部 7 目标客户端适配器

  const subscribers = new Set<(event: EventPayload) => void>(); // 维护当前活跃的 pcc.events.stream 订阅者
  lifecycle.register("events-subscribers", () => { // 关闭插件时清空所有订阅回调防止悬挂引用
    subscribers.clear(); // 释放订阅者集合
  });

  const settingsChangeListeners = new Set<(settings: ControlCenterSettings) => void>(); // 维护模块只读设置变更订阅者（单句柄透传）
  lifecycle.register("settings-change-listeners", () => { // 关闭插件时清空所有设置变更监听器
    settingsChangeListeners.clear();
  });

  let cachedSettings: ControlCenterSettings = DEFAULT_CONTROL_CENTER_SETTINGS; // 缓存最新 Host Settings
  const notifySettingsChange = (next: ControlCenterSettings): void => { // 向所有通过 ModuleContext 订阅设置的模块广播最新设置
    for (const listener of [...settingsChangeListeners]) {
      try {
        listener(next);
      } catch {
        // 单订阅者回调异常不阻断其他模块与主流程
      }
    }
  };
  let configuredPort = overrides.initialPort ?? DEFAULT_GATEWAY_PORT; // 当前期望监听端口
  let portConflict = false; // 最近一次启动是否遇到 EADDRINUSE 端口冲突
  let errorCode: RuntimeStatusView["errorCode"] = null; // 最近一次结构化运行错误码
  let errorMessage: string | null = null; // 最近一次脱敏后的运行故障提示

  const emitEvent = (kind: PccEventKind, summary: string): void => { // 向全部事件订阅者广播脱敏事件
    if (kind === "providers_changed" && /^(oauth_committed|oauth_refresh_failed|account_auth_expired|account_cooldown):/.test(summary)) {
      void schedulePaseoProviderRefresh(ctx, "claude");
    }
    const payload: EventPayload = { // 构造脱敏事件载荷
      kind,
      ts: clock.isoNow(),
      summary: redactor.redactString(summary),
    };
    for (const notify of [...subscribers]) { // 快照遍历避免回调内退订影响迭代
      try {
        notify(payload); // 触发推送
      } catch {
        // 单订阅者推送异常不阻断其他订阅者与主流程
      }
    }
  };

  const getStatus = (): RuntimeStatusView => { // 汇总实时运行态视图（绝不暴露明文凭据）
    const tokenView = secrets.getGatewayToken(); // 从内存热缓存读取网关 Token 纪元与掩码（0 磁盘 I/O）
    const vaultErr = secrets.getLastError(); // 读取凭据库权限/损坏错误
    const activePort = httpServer.getActivePort(); // 读取真实监听端口（未监听时为 null）
    const effectiveCode = vaultErr?.code ?? errorCode; // 优先呈现阻断级凭据库错误码
    const effectiveMessage = vaultErr ? redactor.redactString(vaultErr.message) : errorMessage; // 脱敏错误说明
    return {
      ready: httpServer.isListening() && vaultErr === null, // 仅当数据面监听就绪且 Vault 健康时为 true
      bindHost: LOCALHOST_BIND_HOST, // 固定 127.0.0.1
      configuredPort, // 当前期望端口
      activePort, // 真实绑定端口或 null
      portConflict, // 端口冲突标志
      errorCode: effectiveCode, // 结构化错误码
      errorMessage: effectiveMessage, // 脱敏故障说明
      gatewayTokenEpoch: tokenView.epoch, // 当前 Token 纪元
      gatewayTokenMasked: tokenView.masked, // 脱敏掩码
      configVersion: config.getConfigVersion(), // ConfigStore 当前版本
    };
  };

  const getProvidersCatalog = (section = config.read<ProvidersConfigSection>("providers")): ProvidersCatalogSnapshot => {
    const groups = (section.groups ?? [])
      .filter((g) => !g.disabled) // 过滤已停用路由组
      .map((g) => ({
        groupId: g.groupId,
        name: g.name,
        modelAlias: g.modelAlias,
        members: g.members.map((member) => ({ accountId: member.accountId, upstreamModel: member.upstreamModel })),
      }));
    const accounts = (section.accounts ?? [])
      .filter((a) => !a.disabled && accountHasUsableCredential(a, secrets)) // 过滤人工禁用或缺失可用凭据的账号
      .map((a) => ({
        accountId: a.accountId,
        label: a.label,
        protocol: a.protocol,
        models: [...a.models],
        modelMetadata: withKimiCodeMetadata(a.baseUrl, a.models, a.modelMetadata),
      }));
    return { groups, accounts }; // 返回冻结目录视图
  };

  const fileWriteLocks = overrides.fileWriteLocks ?? sharedFileWriteLockRegistry; // 改动原因：统一由服务端入口向 TakeoverTx 与 Hooks 注入同一物理文件写锁注册表（T02b-2）；影响范围：index.server.ts

  const tx = new TakeoverTransactionManager({ // 初始化接管与双前像还原事务管理器
    paths,
    clock,
    redactor,
    secrets,
    snapshots,
    adapters,
    fileWriteLocks, // 改动原因：注入跨模块物理文件写锁注册表；影响范围：index.server.ts
    getHermesServers: () => hermesMcpServers(normalizeMcpStoredConfig(config.read("mcp")), { secrets, paths }),
    getProvidersCatalog, // 改动原因：注入只读启用 PCC 目录供计划指纹与适配器同源校验；影响范围：index.server.ts
    getActivePort: () => httpServer.getActivePort(), // 实时查询本地数据面是否就绪
    hasGatewayTokenEnv:
      overrides.hasGatewayTokenEnv ??
      ((expectedGatewayToken?: string) => { // 仅当环境变量存在且严格等于当前 Vault 网关 Token 时才启用 env 引用模式（修复 S04）
        const envToken = paths.getEnv()[GATEWAY_TOKEN_ENV_VAR]?.trim(); // 读取注入环境中的网关 Token 值
        if (!envToken) return false; // 环境变量为空时禁止使用 env 引用
        return Boolean(expectedGatewayToken) && envToken === expectedGatewayToken; // 与当前 Vault 网关 Token 严格相等才放行 env 引用
      }),
    onTxUpdated: (entry) => { // 事务状态变更时广播脱敏事件
      emitEvent("tx_updated", `${entry.kind}:${entry.targetId}:${entry.state}`); // 仅发状态摘要不带文件内容
    },
    ...fsOptions,
  });

  let resolveReady!: () => void; // 提前构造真实引导屏障，避免模块注册同步阶段调 ctx.waitForReady() 拿到假 Promise.resolve()
  let rejectReady!: (err: unknown) => void;
  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const ctx: ModuleContext = { // 组装冻结给 M1–M4 的只读 ModuleContext
    server,
    paths,
    clock,
    faults,
    lifecycle,
    redactor,
    secrets,
    config,
    snapshots,
    httpRouter: httpServer,
    adapters,
    tx,
    fileWriteLocks, // 改动原因：向 Hooks 等服务端模块注入同一共享物理文件写锁注册表（T02b-2）；影响范围：index.server.ts
    fsOptions,
    getClaudeCatalog: async () => {
      // 复用既有接管校验与启用目录，绝不将凭据或接管文件传给 Paseo。
      const { targets: [target] } = await scanTargets("claude");
      const status = target.dimensionStatuses.providers;
      if (status === "parse_error") throw new Error("Claude settings unavailable");
      if (status !== "taken_over" || !httpServer.isListening()) return null;
      const section = getProvidersStore(ctx)?.getHotSection();
      if (!section) throw new Error("Providers unavailable");
      const now = clock.now();
      let recheckAt: number | undefined;
      for (const { disabled, state, cooldownUntil } of section.accounts) {
        if (!disabled && state !== "auth_expired" && cooldownUntil !== null && cooldownUntil > now) {
          recheckAt = Math.min(recheckAt ?? Infinity, cooldownUntil);
        }
      }
      return {
        ...getProvidersCatalog(section), recheckAt,
        routeFor(id: string) {
          // 与推理网关使用同一热快照、时点和凭据检查。禁用前缀兜底及组名遮蔽的直连项。
          const plan = resolveRoutingGroupPlan(section, id, now, secrets);
          if (!plan.foundRoute || plan.resolvedModel !== id || !plan.candidates.length) return null;
          if (plan.source === "group") return plan.group?.modelAlias === id ? "group" : null;
          return "account_model";
        },
      };
    },
    getRuntimeStatus: getStatus,
    emitEvent,
    waitForReady: () => readyPromise, // 暴露启动异步水合屏障，防止 contribute 同步注册的 Hook 在配置就绪前丢弃首事件（修复 S13）
    getSettings: () => cachedSettings, // 暴露只读最新 Host Settings 快照（单句柄透传）
    onSettingsChange: (listener) => { // 允许业务模块安全订阅 Host Settings 变更而不重复调用 registerSettings
      settingsChangeListeners.add(listener);
      return () => {
        settingsChangeListeners.delete(listener);
      };
    },
  };

  const settingsHandle = server.registerSettings(controlCenterSettings); // 注册 Host 级轻量设置（全插件唯一 registerSettings 调用点）
  const unsubscribeSettings = settingsHandle.subscribe((state) => { // 监听设置变更并更新期望端口缓存与模块订阅者
    cachedSettings = extractSettings(state); // 解析最新合法设置
    if (overrides.initialPort === undefined) { // 仅当未通过测试覆盖锁定端口时跟随设置端口
      configuredPort = cachedSettings.port; // 同步期望端口
    }
    notifySettingsChange(cachedSettings); // 向已订阅模块广播最新设置
    emitEvent("runtime_changed", `settings_updated:port=${configuredPort}`); // 推送设置变更通知
  });
  lifecycle.register("settings-subscription", unsubscribeSettings); // 关闭时注销设置订阅

  const startHttpOnPort = async (targetPort: number): Promise<RuntimeStatusView> => { // 按显式端口启动本地 HTTP 数据面（绝不静默换端口）
    configuredPort = targetPort; // 记录目标端口
    const vaultErr = secrets.getLastError(); // 启动前复核凭据库健康状态
    if (vaultErr) { // 凭据库损坏或权限被拒时阻断监听
      portConflict = false; // 非端口冲突
      errorCode = vaultErr.code; // 记录凭据库错误码
      errorMessage = redactor.redactString(vaultErr.message); // 脱敏错误说明
      return getStatus(); // 返回阻断态
    }
    const started = await httpServer.start(targetPort); // 尝试在 127.0.0.1:<targetPort> 监听（<2s fail-fast）
    if (started.ok) { // 监听成功
      portConflict = false; // 清除冲突状态
      errorCode = null; // 清除错误码
      errorMessage = null; // 清除错误信息
    } else { // 监听失败（PORT_IN_USE 或其他系统错误）
      portConflict = started.code === "PORT_IN_USE"; // 精确标记端口冲突
      errorCode = started.code ?? "SERVER_START_FAILED"; // 记录结构化错误码
      errorMessage = redactor.redactString(started.message ?? "本地数据面启动失败"); // 脱敏错误信息
    }
    return getStatus(); // 返回最新运行态
  };

  const restartHttp = async (port?: number): Promise<RuntimeStatusView> => { // 停止现有监听并在指定或最新配置端口重启数据面
    await readyPromise; // 等待初始引导流程收敛
    let nextPort = port; // 优先采用显式入参端口
    if (nextPort === undefined) { // 省略时读取最新 Host Settings
      try {
        const state = await settingsHandle.read(); // 读宿主设置
        cachedSettings = extractSettings(state); // 解析设置
        notifySettingsChange(cachedSettings); // 同步最新设置给订阅模块
        nextPort = cachedSettings.port; // 提取目标端口
      } catch {
        nextPort = configuredPort; // 读取失败时沿用当前期望端口
      }
    }
    await httpServer.stop(); // 先彻底关闭旧监听释放端口
    const status = await startHttpOnPort(nextPort); // 在新端口尝试绑定
    void schedulePaseoProviderRefresh(ctx, "claude");
    emitEvent("runtime_changed", `http_restarted:port=${status.activePort ?? status.configuredPort}`); // 广播运行态变化
    return status; // 返回新运行态
  };

  const scanTargets = async ( // 对全部或单个受管目标执行严格只读扫描（0 写盘）
    targetId?: ManagedTargetId,
  ): Promise<{
    ok: true;
    activePort: number;
    gatewayTokenEpoch: number;
    targets: TargetInspection[];
  }> => {
    await readyPromise; // 等待初始只读加载完成
    const scanPort = httpServer.getActivePort() ?? configuredPort; // 参照当前活跃端口（冲突时退回期望端口）
    const tokenView = secrets.getGatewayToken(); // 读取当前 Token 纪元（内存只读，0 写盘）
    const ids: readonly ManagedTargetId[] = targetId ? [targetId] : MANAGED_TARGET_IDS; // 确定目标列表顺序
    const targets: TargetInspection[] = []; // 收集探测结果
    for (const id of ids) { // 按确定顺序逐目标探测
      const adapter = adapters.get(id); // 获取对应适配器
      if (!adapter) continue; // 防御性跳过未注册目标
      targets.push((await inspectTargetScopes(paths, adapter, scanPort, tokenView.epoch, tokenView.token || undefined)).live); // 执行纯只读探测并校验 Token 一致性
    }
    return {
      ok: true,
      activePort: scanPort,
      gatewayTokenEpoch: tokenView.epoch,
      targets,
    };
  };

  // ==================== 注册 T0 9 条核心管理面 RPC 与 1 条实时事件订阅 ====================

  server.handle(cliScanRpc, async (input, handlerCtx) => { // 1. 只读扫描 7 目标状态（零写入）
    rememberPaseoApi(ctx, handlerCtx?.paseo);
    return scanTargets(input.targetId); // 返回六态探测结果
  });

  server.handle(cliDetectBinariesRpc, async (input) => { // 1b. B1b：纯只读白名单本机 CLI 二进制探测（零写盘）
    await readyPromise;
    return detectCliBinaries({
      targets: input.targets,
      env: paths.getEnv(),
      redactor,
      runner: overrides.binaryProbeRunner,
      timeoutMs: overrides.binaryProbeTimeoutMs,
    });
  });

  server.handle(cliPreviewTakeoverRpc, async (input) => { // 2. 预览接管脱敏 Diff 与锁内锚点（零写入）
    await readyPromise; // 等待启动引导完成
    const res = await tx.previewTakeover(input.targetId, input.dimensions, input.settings); // 委托事务管理器计算预览
    if (!res.allowed) {
      return { ...res, message: redactor.redactString(res.message) };
    }
    if (res.warnings?.length) {
      return { ...res, warnings: [...new Set(res.warnings.map((w) => redactor.redactString(w)))] };
    }
    return res;
  });

  server.handle(cliTakeoverRpc, async (input, handlerCtx) => { // 3. 显式确认接管目标配置
    rememberPaseoApi(ctx, handlerCtx?.paseo);
    await readyPromise; // 等待启动引导完成
    const result = await tx.takeover(input); // 执行带预览锚点复核与回滚的接管事务
    if (result.status === "committed") { // 接管提交后广播目标变更事件
      emitEvent("target_changed", `takeover_committed:${input.targetId}`); // 推送脱敏通知
      if ((input.targetId === "pi" || input.targetId === "opencode" || input.targetId === "claude") && input.dimensions.includes("providers")) {
        schedulePaseoProviderRefresh(ctx, input.targetId, { paseo: handlerCtx?.paseo }); // 异步刷新 Paseo 全局与全工作区模型目录缓存
      }
    }
    return result; // 返回判别联合结果
  });

  server.handle(cliRestoreRpc, async (input, handlerCtx) => { // 4. 按源快照执行双前像一键还原
    rememberPaseoApi(ctx, handlerCtx?.paseo);
    await readyPromise; // 等待启动引导完成
    const result = await tx.restore(input); // 执行带 preRestoreImage 保护的还原事务
    if (result.status === "restored") { // 还原成功后广播目标变更事件
      emitEvent("target_changed", `restore_committed:${input.snapshotId}`); // 推送脱敏通知
      const txInfo = await tx.getTx(input.opId);
      if (txInfo.tx?.targetId === "pi" || txInfo.tx?.targetId === "opencode" || txInfo.tx?.targetId === "claude") {
        schedulePaseoProviderRefresh(ctx, txInfo.tx.targetId, { paseo: handlerCtx?.paseo }); // 还原后异步刷新 Paseo 模型目录缓存
      }
    }
    return result; // 返回判别联合结果
  });

  server.handle(cliSnapshotsRpc, async (input) => { // 5. 查询历史快照列表
    await readyPromise; // 等待启动引导完成
    const list = await snapshots.list(input.targetId); // 按时间倒序读取快照清单
    return { ok: true as const, snapshots: list }; // 返回快照摘要列表
  });

  server.handle(txGetRpc, async (input) => { // 6. 查询事务日志与进程内锁状态（供 UI Unknown 对账）
    await readyPromise; // 等待启动引导完成
    return tx.getTx(input.opId); // 返回 found + activeInProcess + tx
  });

  server.handle(runtimeStatusRpc, async (_input, handlerCtx) => { // 7. 查询本地数据面运行态与脱敏 Token 纪元
    rememberPaseoApi(ctx, handlerCtx?.paseo);
    await readyPromise; // 等待启动引导完成
    return getStatus(); // 返回运行态视图
  });

  server.handle(runtimeRestartRpc, async (input, handlerCtx) => { // 8. 重启本地数据面（支持改端口后生效）
    rememberPaseoApi(ctx, handlerCtx?.paseo);
    return restartHttp(input.port); // 执行停服与重绑
  });

  server.handle(runtimeRotateTokenRpc, async (_input, handlerCtx) => { // 9. 轮换本地网关 Bearer Token 并递增纪元
    await readyPromise; // 等待启动引导完成
    const rotated = await secrets.rotateGatewayToken(); // 原子写入 0600 secrets.json 并更新热缓存
    void schedulePaseoProviderRefresh(ctx, "claude", { paseo: handlerCtx?.paseo });
    emitEvent("runtime_changed", `gateway_token_rotated:epoch=${rotated.epoch}`); // 广播纪元变更
    return { ok: true as const, epoch: rotated.epoch, masked: rotated.masked }; // 仅返回纪元与脱敏掩码
  });

  server.handle(eventsStreamSubscription, (_input, { push, signal, paseo }) => { // 10. 注册统一实时事件流订阅
    void schedulePaseoProviderRefresh(ctx, "claude", { paseo }); // 已接管的用户首次打开 PCC 时也能校准
    const listener = (event: EventPayload): void => { // 封装单订阅者异步推送回调
      if (signal.aborted) return; // 已中止订阅不再推送
      void push(event).catch(() => { // 忽略客户端断连引起的推送拒绝
        subscribers.delete(listener); // 自动摘除失效订阅者
      });
    };
    subscribers.add(listener); // 登记活跃订阅者
    signal.addEventListener(
      "abort",
      () => { // 客户端断开或插件停止时立即摘除
        subscribers.delete(listener); // 清理订阅句柄
      },
      { once: true },
    );
  });

  // ==================== 装配业务模块（含 M1–M4 与快速导入模块） ====================
  const registrars: readonly ServerModuleRegistrar[] = overrides.modules ?? [
    createProvidersModuleRegistrar({
      onCommitDecision: event => {
        if (event.applied && event.outcome === "refresh_success") void schedulePaseoProviderRefresh(ctx, "claude");
      },
    }),
    registerMcpModule,
    registerSkillsModule,
    registerHooksModule,
    registerImportsModule,
  ];
  const modulePromises: Array<Promise<void>> = []; // 收集可能异步初始化的模块挂载 Promise
  for (const registerModule of registrars) { // 按顺序挂载 4 个业务模块
    const maybePromise = registerModule(ctx); // 传入冻结的 ModuleContext
    if (maybePromise) { // 仅在返回 Promise 时纳管等待
      modulePromises.push(maybePromise); // 加入就绪屏障
    }
  }

  // ==================== 启动阶段只读引导（严格 0 磁盘写入） ====================
  void (async () => { // 启动时只读加载配置与凭据，按需拉起回环数据面（绑定到前置声明供 addHook 与后台同步任务等待，修复 S13）
    try {
      await Promise.all(modulePromises); // 等待全部模块完成路由与 RPC 挂载
      await config.load(); // 只读加载 config.json（文件不存在零写盘）
      const vaultRes = await secrets.reload(); // 只读加载 secrets.json（仅已存在且权限过宽时收紧）
      if (!vaultRes.ok) { // 记录凭据库损坏或权限拒绝错误
        errorCode = vaultRes.code; // 暴露结构化错误码
        errorMessage = redactor.redactString(vaultRes.message); // 暴露脱敏错误信息
      }
      try { // 启动阶段无条件只读加载完整 Host Settings（确保 maxGatewayBodyBytes 等非端口字段生效），仅端口赋值受 initialPort 门控
        const state = await settingsHandle.read(); // 读取 Host Settings
        cachedSettings = extractSettings(state); // 解析并缓存完整设置
        if (overrides.initialPort === undefined) { // 未强制覆盖端口时同步期望端口
          configuredPort = cachedSettings.port;
        }
        notifySettingsChange(cachedSettings); // 将启动水合的设置同步给各订阅模块
      } catch {
        if (overrides.initialPort === undefined) {
          configuredPort = DEFAULT_GATEWAY_PORT; // 读取失败退回 3460
        }
      }
      if (overrides.autoStartHttp !== false && vaultRes.ok) { // 默认拉起本地 127.0.0.1 数据面
        await startHttpOnPort(configuredPort); // 尝试监听（冲突 <2s fail-fast）
      }
      resolveReady(); // 全部只读加载与端口监听完成后再放行等待方
    } catch (err) {
      rejectReady(err); // 透传启动失败原因
    }
  })();

  const dispose = async (): Promise<void> => { // 统一关闭清理回调（供 PluginCleanup 与测试 finally 调用）
    await readyPromise.catch(() => undefined); // 等待启动流程收敛避免竞态残余监听
    await lifecycle.disposeAll(); // 逆序释放 HTTP Server、设置订阅与所有托管子进程
  };

  return {
    ctx,
    httpServer,
    readyPromise,
    getStatus,
    scanTargets,
    restartHttp,
    dispose,
  };
}

/**
 * Paseo 服务端插件默认入口（返回 PluginCleanup，卸载或重载时释放本地监听端口与全部句柄）。
 */
export default function contribute(server: PluginServerContext): PluginCleanup { // 符合 @getpaseo/plugin PluginServerContribution 签名
  const runtime = createControlCenterServer(server); // 创建并启动默认服务端实例
  return () => runtime.dispose(); // 返回异步清理函数供宿主在关闭/卸载时释放全部资源
}
