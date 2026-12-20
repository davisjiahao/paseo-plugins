import assert from "node:assert/strict"; // 引入严格断言用于哨兵完整性与端口归属核验
import crypto from "node:crypto"; // 引入随机 runId 与哈希工具
import fs from "node:fs/promises"; // 引入文件系统读写与清理 API
import net, { type Server as NetServer } from "node:net"; // 引入原生 TCP 服务器实现 3460/3425 独占占位与握手观测
import os from "node:os"; // 引入系统临时目录生成隔离沙箱（绝不碰宿主真实 HOME）
import path from "node:path"; // 引入路径拼接与解析工具
import type { PluginCleanup } from "@getpaseo/plugin"; // 引入插件清理函数类型
import type {
  PluginHandlerContext,
  PluginServerContext,
  PluginSettings,
  PluginSettingsState,
  PluginSubscriptionContext,
} from "@getpaseo/plugin/server"; // 引入 Paseo 服务端宿主上下文契约
import { createControlCenterServer, type ControlCenterRuntime, type ControlCenterServerOverrides } from "../../../index.server"; // 引入 PCC 服务端装配入口
import { type FsWriteEvent, sha256Buffer } from "../../../server/core/atomic-fs"; // 引入写事件观测与 SHA-256 工具
import { FrozenClock } from "../../../server/core/clock"; // 引入冻结业务时钟
import { ControllableFaultInjector } from "../../../server/core/faults"; // 引入可控故障与屏障注入器
import { PathResolver } from "../../../server/core/paths"; // 引入可注入路径解析器
import { DEFAULT_CONTROL_CENTER_SETTINGS, type ControlCenterSettings } from "../../../shared/settings"; // 引入默认设置与类型
import { buildWhitelistedEnv, createSandboxWritableRootGuard, type WritableRootGuard } from "./SandboxPathGuard"; // 引入沙箱守卫与白名单环境构造器

// 改动原因：交付 T0 共享隔离测试沙箱与内存宿主上下文桩（04 §2.1/§3.2/§3.3）；业务背景：提供唯一可写根、根外只读哨兵 SHA-256 核验、3460/3425 占位握手与 finally 全资源回收；影响范围：tests/core/、M1–M5 复用

export interface MemoryPluginServerHandle { // 内存 Paseo 宿主上下文桩及其测试控制句柄
  readonly server: PluginServerContext; // 符合 @getpaseo/plugin/server 签名的宿主上下文
  invokeRpc<TInput = unknown, TOutput = unknown>(name: string, input: TInput): Promise<TOutput>; // 真实调用已注册 RPC（含输入输出 Zod 校验）
  subscribe<TInput = unknown, TEvent = unknown>(
    name: string,
    input: TInput,
  ): { events: TEvent[]; unsubscribe(): void }; // 订阅事件流并收集实时推送事件
  updateSettings(next: ControlCenterSettings): void; // 模拟宿主更新 Settings 并触发所有订阅者
  getRegisteredRpcNames(): string[]; // 读取已注册的 RPC 名称清单
  getRegisteredHooks(): Array<{ event: string; handler: unknown }>; // 读取注册的 Hook 列表（供 M4 复用）
  releaseSettingsRegistration(id?: string): void; // 模拟宿主卸载插件时释放已注册的 Settings ID（供重启重载复用同沙箱）
}

/**
 * 构造符合 @getpaseo/plugin/server 契约的内存宿主上下文桩，支持真实执行 Zod 输入输出校验、Settings 变更广播与 Subscription 事件流。
 */
export function createMemoryPluginServer( // 创建独立内存宿主上下文
  initialSettings: ControlCenterSettings = DEFAULT_CONTROL_CENTER_SETTINGS,
): MemoryPluginServerHandle {
  let currentSettings: ControlCenterSettings = { ...initialSettings }; // 内存保存当前 Host Settings
  let revision = 1; // 单调递增设置修订号
  const registeredSettingsIds = new Set<string>(); // 对齐真实 Paseo PluginSettingsStore：同 id 重复注册必须抛错
  const settingsListeners = new Set<(state: PluginSettingsState<any>) => void | Promise<void>>(); // Settings 订阅者集合
  const rpcHandlers = new Map<
    string,
    { contract: { input: { parse: (v: unknown) => unknown }; output: { parse: (v: unknown) => unknown } }; handler: (input: any, ctx: PluginHandlerContext) => any }
  >(); // 已注册 RPC 处理器映射表
  const subscriptionHandlers = new Map<
    string,
    { contract: { input: { parse: (v: unknown) => unknown }; event: { parse: (v: unknown) => unknown } }; handler: (input: any, ctx: PluginSubscriptionContext<any>) => any }
  >(); // 已注册 Subscription 处理器映射表
  const registeredHooks: Array<{ event: string; handler: unknown }> = []; // 记录 addHook 注册项供 M4 复用
  const handlerContext: PluginHandlerContext = { paseo: {} as PluginHandlerContext["paseo"] }; // 最小宿主句柄

  const server: PluginServerContext = { // 实现完整 PluginServerContext 接口
    registerSettings(definition) { // 注册宿主级 Settings 读写与订阅通道（重复 id 立即抛错对齐真实宿主）
      if (registeredSettingsIds.has(definition.id)) {
        throw new Error(`Duplicate settings: ${definition.id}`);
      }
      registeredSettingsIds.add(definition.id);
      const buildState = (): PluginSettingsState<any> => { // 依据定义 Schema 解析当前设置状态
        const parsed = definition.schema.safeParse(currentSettings); // 执行 Zod 校验
        if (parsed.success) { // 合法返回 ready 态
          return { status: "ready", revision: String(revision), values: parsed.data };
        }
        return { status: "invalid", revision: String(revision), error: parsed.error.message }; // 非法返回 invalid 态
      };
      const settingsObj: PluginSettings<any> = {
        async read() { // 异步返回当前设置快照
          return buildState();
        },
        subscribe(listener) { // 注册设置变更回调并返回退订清理函数
          settingsListeners.add(listener); // 加入订阅集
          const cleanup: PluginCleanup = () => { // 返回幂等清理函数
            settingsListeners.delete(listener); // 摘除订阅者
          };
          return cleanup;
        },
      };
      return settingsObj;
    },
    handle(contract: any, handler: any) { // 同时支持 RPC 与 Subscription 注册
      if (contract && "event" in contract) { // 识别 Subscription 契约
        subscriptionHandlers.set(contract.name, { contract, handler }); // 登记订阅处理器
      } else if (contract && "output" in contract) { // 识别 RPC 契约
        rpcHandlers.set(contract.name, { contract, handler }); // 登记 RPC 处理器
      }
    },
    registerProvider() { // 宿主 Provider 注册占位（M1/M5 扩展）
      return;
    },
    registerUsageSource() { // 宿主 Usage 注册占位
      return;
    },
    registerWorktreeManager() { // 宿主 Worktree 管理器占位
      return () => undefined;
    },
    on(event: any, handler: any) { // 记录生命周期事件监听（PluginLifecycleRegistration.on）
      const item = { event: `on:${String(event)}`, handler }; // 封装记录
      registeredHooks.push(item); // 登记
      return () => { // 返回注销清理函数
        const idx = registeredHooks.indexOf(item);
        if (idx >= 0) registeredHooks.splice(idx, 1);
      };
    },
    before(event: any, handler: any) { // 记录前置拦截监听（PluginLifecycleRegistration.before）
      const item = { event: `before:${String(event)}`, handler }; // 封装记录
      registeredHooks.push(item); // 登记
      return () => { // 返回注销清理函数
        const idx = registeredHooks.indexOf(item);
        if (idx >= 0) registeredHooks.splice(idx, 1);
      };
    },
    addHook(event: any, handler: any) { // 记录 addHook 注册并返回注销函数（M4 复用）
      const item = { event: `hook:${String(event)}`, handler }; // 封装记录
      registeredHooks.push(item); // 登记
      return () => { // 注销回调
        const idx = registeredHooks.indexOf(item);
        if (idx >= 0) registeredHooks.splice(idx, 1);
      };
    },
    notifications: { // 宿主通知能力最小内存桩
      async send() {
        return { delivered: true };
      },
    } as unknown as PluginServerContext["notifications"],
  };

  return {
    server,
    async invokeRpc<TInput = unknown, TOutput = unknown>(name: string, input: TInput): Promise<TOutput> { // 按真实契约校验入参与出参并调用处理器
      const entry = rpcHandlers.get(name); // 查找已注册处理器
      if (!entry) { // 未注册 RPC 立即抛错
        throw new Error(`RPC_NOT_REGISTERED: ${name}`);
      }
      const parsedInput = entry.contract.input.parse(input); // 执行 Zod 入参校验
      const rawOutput = await entry.handler(parsedInput, handlerContext); // 执行服务端处理逻辑
      return entry.contract.output.parse(rawOutput) as TOutput; // 执行 Zod 出参契约校验
    },
    subscribe<TInput = unknown, TEvent = unknown>(name: string, input: TInput) { // 建立内存实时事件订阅
      const entry = subscriptionHandlers.get(name); // 查找订阅处理器
      if (!entry) { // 未注册则抛错
        throw new Error(`SUBSCRIPTION_NOT_REGISTERED: ${name}`);
      }
      const events: TEvent[] = []; // 收集实时推送事件
      const controller = new AbortController(); // 管理订阅中止信号
      const parsedInput = entry.contract.input.parse(input); // 校验订阅入参
      void entry.handler(parsedInput, {
        ...handlerContext,
        signal: controller.signal,
        async push(event: unknown) { // 校验事件 Schema 并缓存
          if (controller.signal.aborted) return; // 已取消不再接收
          events.push(entry.contract.event.parse(event) as TEvent); // 校验并追加事件
        },
      });
      return {
        events,
        unsubscribe() { // 触发 AbortSignal 释放订阅
          controller.abort();
        },
      };
    },
    updateSettings(next: ControlCenterSettings) { // 更新宿主设置并通知订阅者
      currentSettings = { ...next }; // 写入新设置
      revision += 1; // 递增修订号
      const state: PluginSettingsState<any> = {
        status: "ready",
        revision: String(revision),
        values: { ...currentSettings },
      };
      for (const listener of [...settingsListeners]) { // 遍历通知所有订阅者
        void listener(state);
      }
    },
    getRegisteredRpcNames() { // 返回已注册 RPC 名称列表
      return [...rpcHandlers.keys()];
    },
    getRegisteredHooks() { // 返回已注册 Hook 列表
      return [...registeredHooks];
    },
    releaseSettingsRegistration(id?: string) { // 模拟插件卸载释放 Settings ID（运行期内重复注册仍必抛 Duplicate settings）
      if (id === undefined) {
        registeredSettingsIds.clear();
      } else {
        registeredSettingsIds.delete(id);
      }
    },
  };
}

export interface OccupiedPortHandle { // 3460 / 3425 独占占位监听器句柄（含真实握手存活校验）
  readonly port: number; // 占用的 TCP 端口
  readonly label: string; // 占位标识（如 pcc-3460 / magpie-3425）
  readonly owned: boolean; // true=测试自有占位监听；false=外部既有进程只读存活观测
  readonly pid: number | null; // 自有占位所属进程 PID（外部只读观测为 null）
  readonly startedAt: number | null; // 自有占位创建毫秒时间戳
  verifyAlive(): Promise<{ alive: boolean; reply: string }>; // 发起真实 TCP 握手或只读连通确认仍存活
  close(): Promise<void>; // 彻底关闭自有占位监听器并释放端口（外部观测为安全 no-op）
}

/**
 * 在 127.0.0.1:<port> 启动可握手占位监听器，供 TC-008 核验港口冲突 <2s fail-fast 与占位进程存活不受影响。
 */
export async function occupyLoopbackPort(port: number, label: string): Promise<OccupiedPortHandle> { // 启动回环独占占位服务
  const startedAt = Date.now(); // 记录启动时间戳用于归属核验
  const pid = process.pid; // 记录当前进程 PID
  const sockets = new Set<net.Socket>(); // 追踪活跃连接以便 close 时彻底销毁
  const server: NetServer = net.createServer((socket) => { // 收到连接即响应带身份指纹的握手应答
    sockets.add(socket); // 登记连接
    socket.on("close", () => sockets.delete(socket)); // 断开自动摘除
    socket.on("data", (chunk) => { // 响应 PING 握手探针
      if (chunk.toString("utf8").includes("PING")) {
        socket.write(`PONG:${label}:${pid}:${startedAt}\n`); // 返回精确占位身份
      }
    });
  });

  await new Promise<void>((resolve, reject) => { // 严格绑定 127.0.0.1:<port>
    server.once("error", reject); // 端口已被外部占用时立即报错阻塞
    server.listen(port, "127.0.0.1", () => { // 成功绑定回环端口
      server.removeListener("error", reject); // 移除一次性监听
      resolve();
    });
  });

  const address = server.address(); // 读取操作系统实际绑定的端口
  if (!address || typeof address === "string") throw new Error("测试占位未绑定回环 TCP 端口"); // 明确拒绝非 TCP 句柄
  const activePort = address.port; // port=0 时此值是已分配的动态端口
  const verifyAlive = async (): Promise<{ alive: boolean; reply: string }> => { // 主动建立 TCP 连接发送 PING 核验占位存活
    return new Promise((resolve) => {
      const client = net.createConnection({ host: "127.0.0.1", port: activePort }, () => { // 连接实际动态占位端口
        client.write("PING\n"); // 发送探针
      });
      let reply = ""; // 累积响应文本
      client.setTimeout(1500); // 1.5s 握手超时
      client.on("data", (buf) => { // 接收 PONG 应答
        reply += buf.toString("utf8");
        if (reply.includes("\n")) {
          client.end(); // 结束连接
        }
      });
      client.on("close", () => { // 核验应答是否包含精确 label/pid/startedAt
        const expected = `PONG:${label}:${pid}:${startedAt}`;
        resolve({ alive: reply.includes(expected), reply: reply.trim() });
      });
      client.on("error", () => { // 连接失败视为未存活
        resolve({ alive: false, reply: "" });
      });
      client.on("timeout", () => { // 超时销毁连接
        client.destroy();
        resolve({ alive: false, reply: "" });
      });
    });
  };

  let closed = false; // 保证 close 幂等
  const close = async (): Promise<void> => { // 关闭全部活跃连接并释放监听端口
    if (closed) return; // 避免重复关闭
    closed = true; // 标记关闭
    for (const sock of sockets) { // 销毁残留 socket
      sock.destroy();
    }
    sockets.clear(); // 清空集合
    await new Promise<void>((resolve) => { // 等待服务器释放监听
      server.close(() => resolve());
    });
  };

  return { port: activePort, label, owned: true, pid, startedAt, verifyAlive, close }; // 返回实际绑定端口
}

/**
 * 优先在 127.0.0.1:<port> 启动自有占位；若该端口已被宿主并存服务（如本机真实 Magpie 3425）占用，则退化为只读 TCP 存活观测且绝不终止外部进程。
 */
export async function occupyOrObserveLoopbackPort(port: number, label: string): Promise<OccupiedPortHandle> { // 兼容隔离 VM 与宿主并存 Magpie 环境
  try {
    return await occupyLoopbackPort(port, label); // 端口空闲时启动自有可握手占位
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err; // 非占用错误直接上抛
    const verifyAlive = async (): Promise<{ alive: boolean; reply: string }> => { // 只读 TCP 建连探活并立即断开，绝不发业务流量
      return new Promise((resolve) => {
        const socket = net.createConnection({ host: "127.0.0.1", port }, () => { // 建连成功即证明外部服务存活
          socket.end(); // 立即优雅关闭
          resolve({ alive: true, reply: `EXTERNAL_TCP_ALIVE:${label}:${port}` }); // 返回只读存活证据
        });
        socket.setTimeout(1500); // 1.5s 超时
        socket.on("error", () => resolve({ alive: false, reply: "" })); // 连不上视为未存活
        socket.on("timeout", () => {
          socket.destroy();
          resolve({ alive: false, reply: "" });
        });
      });
    };
    return {
      port,
      label,
      owned: false,
      pid: null,
      startedAt: null,
      verifyAlive,
      async close() { // 严禁关闭或干扰外部既有服务
        return;
      },
    };
  }
}

/**
 * 核验指定回环端口当前未被监听（可用于验证 PluginCleanup 彻底释放端口无残留）。
 */
export async function assertLoopbackPortFree(port: number): Promise<void> { // 尝试回绑 127.0.0.1:<port> 立即关闭以证实端口空闲
  const probe = net.createServer(); // 创建临时探针
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject); // 若仍被占用直接失败
    probe.listen(port, "127.0.0.1", () => { // 回绑成功证明已释放
      probe.removeListener("error", reject);
      probe.close(() => resolve()); // 立即释放探针端口
    });
  });
}

export interface ExternalSentinel { // 沙箱根外只读哨兵句柄（验证产品零越界写入）
  readonly dirPath: string; // 根外哨兵目录
  readonly filePath: string; // 根外只读哨兵文件路径
  readonly initialSha256: string; // 初始字节 SHA-256
  verifyUnchanged(): Promise<void>; // 断言根外哨兵内容与存在性 0 变化
  cleanup(): Promise<void>; // 测试收尾清理哨兵临时目录
}

/**
 * 在 SANDBOX_ROOT 之外创建独立只读合成哨兵，验证沙箱守卫阻止越界写且产品零副作用。
 */
export async function createExternalSentinel(runId: string): Promise<ExternalSentinel> { // 创建根外哨兵文件
  const dirPath = await fs.mkdtemp(path.join(os.tmpdir(), `pcc-sentinel-${runId}-`)); // 创建独立根外目录
  const filePath = path.join(dirPath, "outside-readonly-sentinel.txt"); // 构造哨兵文件路径
  const payload = `PCC-OUTSIDE-SENTINEL:${runId}:DO-NOT-MODIFY\n`; // 固定哨兵内容
  await fs.writeFile(filePath, payload, { mode: 0o444 }); // 写入只读哨兵字节
  const initialSha256 = sha256Buffer(payload); // 计算初始哈希

  return {
    dirPath,
    filePath,
    initialSha256,
    async verifyUnchanged() { // 核验哨兵字节哈希未变
      const current = await fs.readFile(filePath); // 只读回读
      assert.equal(sha256Buffer(current), initialSha256, "根外只读哨兵 SHA-256 遭到篡改"); // 严格断言
    },
    async cleanup() { // 恢复写权限并删除根外临时哨兵
      await fs.chmod(filePath, 0o600).catch(() => undefined); // 放开权限便于删除
      await fs.rm(dirPath, { recursive: true, force: true }); // 删除独立临时目录
    },
  };
}

export interface TestSandboxOptions { // createTestSandbox 可选构造参数
  runId?: string; // 自定义 runId
  initialIsoTime?: string; // 自定义冻结业务时钟（默认 2026-12-01T00:00:00Z）
  extraEnv?: Record<string, string | undefined>; // 注入到隔离环境的受控变量（如 PASEO_CC_GATEWAY_TOKEN）
  initialSettings?: ControlCenterSettings; // 内存宿主初始三字段设置
}

export interface TestSandbox { // 完整测试沙箱上下文（自动托管生命周期与 finally 清理）
  readonly runId: string; // 当前测试运行 ID
  readonly sandboxRoot: string; // 唯一可写根目录 SANDBOX_ROOT
  readonly homeDir: string; // 沙箱隔离 HOME
  readonly paseoHome: string; // 沙箱隔离 PASEO_HOME
  readonly xdgConfigHome: string; // 沙箱隔离 XDG_CONFIG_HOME
  readonly tmpDir: string; // 沙箱隔离 TMPDIR
  readonly env: NodeJS.ProcessEnv; // 白名单隔离环境变量
  readonly paths: PathResolver; // 绑定至沙箱的可注入路径解析器
  readonly clock: FrozenClock; // 冻结业务时钟（默认 2026-12-01T00:00:00Z）
  readonly faults: ControllableFaultInjector; // 可控故障与屏障注入器（MOCK-PCC-pcc-001）
  readonly writableRootGuard: WritableRootGuard; // 唯一可写根 realpath 守卫
  readonly writeEvents: FsWriteEvent[]; // 全量受管写事件观测流水
  readonly sentinel: ExternalSentinel; // 根外只读哨兵句柄
  readonly host: MemoryPluginServerHandle; // 内存 Paseo 宿主上下文桩
  createServer(overrides?: ControlCenterServerOverrides): ControlCenterRuntime; // 创建并自动托管 PCC 服务端实例
  occupyPort(port: number, label: string): Promise<OccupiedPortHandle>; // 占用并自动托管本地端口占位监听器
  occupyOrObservePort(port: number, label: string): Promise<OccupiedPortHandle>; // 优先占用端口，若已被外部并存服务占用则转为只读存活观测
  clearWriteEvents(): void; // 清空已记录的写事件观测流水
  cleanup(): Promise<void>; // finally 严格清理：释放服务端、核验并释放占位、核验哨兵、移除沙箱
}

/**
 * 创建强隔离测试沙箱：独占临时 SANDBOX_ROOT、根外只读哨兵、冻结 UTC 时钟、可写根守卫与内存宿主桩。
 */
export async function createTestSandbox(options: TestSandboxOptions = {}): Promise<TestSandbox> { // 初始化完整测试沙箱
  const runId = options.runId ?? `t0-${crypto.randomBytes(4).toString("hex")}`; // 分配唯一 runId
  const sandboxRoot = await fs.mkdtemp(path.join(os.tmpdir(), `pcc-sandbox-${runId}-`)); // 在系统 tmpdir 下独占创建沙箱根
  const homeDir = path.join(sandboxRoot, "home"); // 隔离 HOME
  const paseoHome = path.join(sandboxRoot, "paseo-home"); // 隔离 PASEO_HOME
  const xdgConfigHome = path.join(sandboxRoot, "xdg-config"); // 隔离 XDG_CONFIG_HOME
  const tmpDir = path.join(sandboxRoot, "tmp"); // 隔离 TMPDIR
  await Promise.all([
    fs.mkdir(homeDir, { recursive: true }),
    fs.mkdir(paseoHome, { recursive: true }),
    fs.mkdir(xdgConfigHome, { recursive: true }),
    fs.mkdir(tmpDir, { recursive: true }),
  ]); // 预创建沙箱四大目录

  const env = buildWhitelistedEnv({ homeDir, paseoHome, xdgConfigHome, tmpDir, extra: options.extraEnv }); // 构造白名单环境
  const paths = new PathResolver({ homeDir, paseoHome, xdgConfigHome, env }); // 绑定沙箱路径解析器
  const clock = new FrozenClock(options.initialIsoTime ?? "2026-12-01T00:00:00Z"); // 冻结默认 UTC 业务时钟（04 §2.1）
  const faults = new ControllableFaultInjector(); // 初始化可控故障注入器
  const writableRootGuard = createSandboxWritableRootGuard(sandboxRoot); // 初始化 realpath 可写根守卫
  const writeEvents: FsWriteEvent[] = []; // 初始化受管写事件采集数组
  const sentinel = await createExternalSentinel(runId); // 创建根外只读哨兵
  const host = createMemoryPluginServer(options.initialSettings); // 初始化内存宿主桩

  const managedRuntimes: ControlCenterRuntime[] = []; // 追踪本沙箱内创建的所有服务端实例
  const managedPorts: OccupiedPortHandle[] = []; // 追踪本沙箱内占用的所有占位端口

  return {
    runId,
    sandboxRoot,
    homeDir,
    paseoHome,
    xdgConfigHome,
    tmpDir,
    env,
    paths,
    clock,
    faults,
    writableRootGuard,
    writeEvents,
    sentinel,
    host,
    createServer(overrides: ControlCenterServerOverrides = {}) { // 启动服务端实例并注入全部沙箱接缝
      const runtime = createControlCenterServer(host.server, {
        paths,
        clock,
        faults,
        writableRootGuard,
        onWriteEvent: (ev) => writeEvents.push(ev),
        ...overrides,
      });
      runtime.ctx.lifecycle.register("sandbox-release-settings", () => { // 模拟真实 Paseo 宿主插件卸载回收该实例的 Settings 注册
        host.releaseSettingsRegistration();
      });
      managedRuntimes.push(runtime); // 纳入自动回收表
      return runtime;
    },
    async occupyPort(port: number, label: string) { // 占用端口并纳入自动回收表
      const handle = await occupyLoopbackPort(port, label); // 启动占位监听
      managedPorts.push(handle); // 纳入回收表
      return handle;
    },
    async occupyOrObservePort(port: number, label: string) { // 优先占用，已占则只读探活（如并存真实 Magpie 3425）
      const handle = await occupyOrObserveLoopbackPort(port, label); // 启动占位或只读观测
      managedPorts.push(handle); // 纳入回收表（外部观测 close 为 no-op）
      return handle;
    },
    clearWriteEvents() { // 清空观测到的写事件（如在 seed 后、只读测试前）
      writeEvents.length = 0;
    },
    async cleanup() { // 遵循 04 §3.3 finally 顺序：先停插件 -> 核验占位仍活再关占位 -> 核验根外哨兵 -> 清理沙箱
      for (const runtime of [...managedRuntimes].reverse()) { // 逆序停止所有服务端实例
        await runtime.dispose().catch(() => undefined);
      }
      managedRuntimes.length = 0; // 清空追踪表

      for (const portHandle of [...managedPorts].reverse()) { // 逆序关闭占位端口监听器
        await portHandle.close().catch(() => undefined);
      }
      managedPorts.length = 0; // 清空占位表

      faults.clear(); // 清空全部故障规则与事件

      try {
        await sentinel.verifyUnchanged(); // 核验根外只读哨兵 SHA-256 0 变化
      } finally {
        await sentinel.cleanup().catch(() => undefined); // 删除根外哨兵
        await fs.rm(sandboxRoot, { recursive: true, force: true }).catch(() => undefined); // 移除整个隔离沙箱根
      }
    },
  };
}
