import fs from "node:fs/promises"; // 引入异步文件读取 API
import { type AtomicFsOptions, writeFileAtomic } from "./atomic-fs"; // 引入原子写盘工具
import type { PathResolver } from "./paths"; // 引入可注入路径解析器
import type { SharedMcpUpstreamView } from "../../shared/types"; // 引入 M2 写 / M4 读共享 MCP 上游视图类型

// 改动原因：实现 T0 ConfigStore 内存热缓存配置存储与 M2→M4 共享只读查询 getEnabledMcpUpstreams()；业务背景：消除热路径磁盘 I/O（NFR-01）并冻结 M2/M4 退场共享视图（03 §4.2.1）；影响范围：server/core/、M1–M4

export type ConfigSection = "providers" | "mcp" | "skills" | "hooks" | "runtime"; // 5 个受管配置分区联合类型

export interface CompanionConfigUpdate { // 混合导入需要在同一次写盘中更新另一个分区
  readonly section: ConfigSection; // 由调用方指定第二个持久化分区
  readonly mutate: (prev: unknown) => unknown; // 在同一个 ConfigStore 写队列中执行
} // 继续复用同一原子文档边界

export interface ConfigStore { // 冻结给 M1–M4 消费的配置存储契约（03 §4.2.1）
  read<T>(section: ConfigSection): T; // 从内存热缓存读取指定分区（0 磁盘 I/O）
  update<T>(section: ConfigSection, mutator: (prev: T) => T, companion?: CompanionConfigUpdate): Promise<{ configVersion: number; value: T }>; // 串行原子更新指定分区并递增 configVersion
  getEnabledMcpUpstreams(): ReadonlyArray<SharedMcpUpstreamView>; // M4 退场扫描只读消费，动态实时反映 M2 当前启用上游
  getConfigVersion(): number; // 读取当前配置版本号
  load(): Promise<void>; // 启动时只读加载 config.json（文件不存在不写盘）
}

interface ConfigDocument { // config.json 顶层持久化文档结构
  version: 1; // 文档格式版本 1
  configVersion: number; // 单调递增修改版本号
  sections: Record<ConfigSection, unknown>; // 按模块隔离的 5 个配置分区
}

export interface FileConfigStoreOptions extends AtomicFsOptions { // FileConfigStore 构造选项
  paths: PathResolver; // 可注入路径解析器
}

function createDefaultSections(): Record<ConfigSection, unknown> { // 生成初始空分区默认值
  return {
    providers: { accounts: [], groups: [] }, // M1 默认空账号与路由组
    mcp: { servers: [], endpoints: {} }, // M2 默认空 MCP 上游与端点策略
    skills: { notes: {} }, // M3 默认空 Skills 扩展配置
    hooks: { paseoRules: [], selfChecks: {} }, // M4 默认空 Paseo Hook 规则与退场自检缓存
    runtime: { lastPort: null }, // T0 运行态非敏感元数据
  };
}

function extractMcpUpstreamViews(mcpSection: unknown): SharedMcpUpstreamView[] { // 从 mcp 分区安全提取 SharedMcpUpstreamView 列表
  if (!mcpSection || typeof mcpSection !== "object") return []; // 非对象返回空列表
  const rawServers = (mcpSection as Record<string, unknown>).servers; // 读取 servers 字段
  const items: unknown[] = Array.isArray(rawServers)
    ? rawServers
    : rawServers && typeof rawServers === "object"
      ? Object.values(rawServers as Record<string, unknown>)
      : []; // 同时兼容数组与 Record 形态

  const result: SharedMcpUpstreamView[] = []; // 收集符合契约的上游视图
  for (const item of items) { // 遍历上游项
    if (!item || typeof item !== "object") continue; // 跳过非对象项
    const rec = item as Record<string, unknown>; // 窄化为键值对象
    const serverId = typeof rec.serverId === "string" ? rec.serverId : typeof rec.id === "string" ? rec.id : ""; // 兼容 serverId/id
    const name = typeof rec.name === "string" ? rec.name : serverId; // 提取名称
    const transport = rec.transport; // 提取传输协议
    const enabled = rec.enabled === true; // 严格布尔判定启用态
    const url = typeof rec.url === "string" ? rec.url : undefined; // 提取 HTTP/SSE URL
    const configRevision =
      typeof rec.configRevision === "number" && Number.isInteger(rec.configRevision) && rec.configRevision >= 0
        ? rec.configRevision
        : 0; // 提取配置修订号
    if (!serverId) continue; // 缺少 serverId 跳过
    if (transport !== "stdio" && transport !== "http" && transport !== "sse") continue; // 非法传输类型跳过
    result.push({
      serverId,
      name,
      transport,
      enabled,
      ...(url !== undefined ? { url } : {}),
      configRevision,
    }); // 写入标准视图
  }
  return result; // 返回提取列表
}

export class FileConfigStore implements ConfigStore { // 基于本地 config.json 的热缓存配置存储实现
  private readonly paths: PathResolver; // 路径解析器
  private readonly fsOptions: AtomicFsOptions; // 原子写与沙箱接缝选项
  private doc: ConfigDocument; // 内存热缓存文档
  private loaded = false; // 标记是否已完成首次磁盘加载，防止未加载前 update() 用空默认文档覆写已有 config.json
  private writeQueue: Promise<void> = Promise.resolve(); // 读写串行队列防 load/update 竞态覆写

  constructor(options: FileConfigStoreOptions) { // 初始化内存默认态（不触发任何磁盘写入）
    this.paths = options.paths; // 保存路径解析器
    this.fsOptions = {
      writableRootGuard: options.writableRootGuard,
      faults: options.faults,
      onWriteEvent: options.onWriteEvent,
    }; // 保存文件系统选项
    this.doc = {
      version: 1,
      configVersion: 0,
      sections: createDefaultSections(),
    }; // 初始化内存默认配置
  }

  private async loadFromDisk(): Promise<void> { // 内部只读加载实现（需在 writeQueue 串行区内调用）
    const configPath = this.paths.configPath(); // 获取 config.json 路径
    let raw: string; // 暂存磁盘文本
    try {
      raw = await fs.readFile(configPath, "utf8"); // 读取磁盘配置
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") { // 首次启动无配置文件属正常态
        this.loaded = true; // 确认磁盘无旧配置，允许后续 update() 基于默认态落盘
        return; // 保持默认内存态且零写入
      }
      throw err; // 其余读取错误上抛（保持 loaded=false，禁止覆盖不可读文件）
    }
    const parsed = JSON.parse(raw) as Partial<ConfigDocument>; // 解析持久化 JSON
    const defaults = createDefaultSections(); // 准备缺失分区兜底
    this.doc = {
      version: 1,
      configVersion:
        typeof parsed.configVersion === "number" && Number.isInteger(parsed.configVersion) && parsed.configVersion >= 0
          ? parsed.configVersion
          : 0,
      sections: {
        providers: parsed.sections?.providers ?? defaults.providers,
        mcp: parsed.sections?.mcp ?? defaults.mcp,
        skills: parsed.sections?.skills ?? defaults.skills,
        hooks: parsed.sections?.hooks ?? defaults.hooks,
        runtime: parsed.sections?.runtime ?? defaults.runtime,
      },
    }; // 合并恢复各分区热缓存
    this.loaded = true; // 标记已完成首次磁盘水合
  }

  async load(): Promise<void> { // 启动只读加载 config.json（不存在时保留默认内存态，绝不静默写盘）
    const promise = this.writeQueue.then(() => this.loadFromDisk(), () => this.loadFromDisk()); // 与写队列串行，避免 load/update 竞态
    this.writeQueue = promise.then(
      () => undefined,
      () => undefined,
    );
    return promise;
  }

  read<T>(section: ConfigSection): T { // 从内存热缓存读取分区快照（0 磁盘 I/O）
    return structuredClone(this.doc.sections[section]) as T; // 返回深拷贝防止调用方直接污染热缓存
  }

  async update<T>(section: ConfigSection, mutator: (prev: T) => T, companion?: CompanionConfigUpdate): Promise<{ configVersion: number; value: T }> { // 串行更新分区并原子落盘
    const run = async (): Promise<{ configVersion: number; value: T }> => {
      if (!this.loaded) { // 防御底线：任何模块在 load() 前触发写盘时，必先水合磁盘既有 config.json，杜绝空壳覆写
        await this.loadFromDisk();
      }
      const prevCopy = structuredClone(this.doc.sections[section]) as T; // 复制当前分区作为输入
      const nextValue = mutator(prevCopy); // 执行业务更新函数
      const companionSection = companion && { // 在原子提交前从最新配置计算配套分区
        [companion.section]: structuredClone(companion.mutate(structuredClone(this.doc.sections[companion.section]))), // 独立快照防止原地改写热缓存
      }; // 配套分区校验失败时两者均不落盘
      const nextVersion = this.doc.configVersion + 1; // 递增全局版本号
      const nextDoc: ConfigDocument = {
        version: 1,
        configVersion: nextVersion,
        sections: {
          ...this.doc.sections,
          ...companionSection, // MCP 与 Provider 同批一次落盘
          [section]: structuredClone(nextValue),
        },
      }; // 构造完整新文档
      const serialized = `${JSON.stringify(nextDoc, null, 2)}\n`; // 序列化配置 JSON
      await writeFileAtomic(this.paths.configPath(), serialized, {
        ...this.fsOptions,
        dirMode: 0o700,
        fileMode: 0o600,
      }); // 原子写盘并保持 0700/0600 权限
      this.doc = nextDoc; // 落盘成功后切换内存热缓存
      return { configVersion: nextVersion, value: structuredClone(nextValue) }; // 返回新版本与值副本
    };
    const promise = this.writeQueue.then(run, run); // 串行排队
    this.writeQueue = promise.then(
      () => undefined,
      () => undefined,
    ); // 保持队列链健康
    return promise; // 返回本次更新结果
  }

  getEnabledMcpUpstreams(): ReadonlyArray<SharedMcpUpstreamView> { // 实时返回所有启用中的 MCP 上游只读视图（供 M4 退场扫描）
    return extractMcpUpstreamViews(this.doc.sections.mcp).filter((item) => item.enabled); // 仅返回 enabled === true 的项
  }

  getConfigVersion(): number { // 返回当前配置单调版本号
    return this.doc.configVersion; // 纯内存读取
  }
}
