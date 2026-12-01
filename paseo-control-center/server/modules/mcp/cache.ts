import fs from "node:fs/promises"; // 引入异步文件读取以只读加载 mcp-cache.json
import type { Tool } from "@modelcontextprotocol/sdk/types.js"; // 引入标准 MCP Tool 元数据类型
import { type AtomicFsOptions, writeFileAtomic } from "../../core/atomic-fs"; // 引入带沙箱守卫的原子写盘工具
import type { Clock } from "../../core/clock"; // 引入可注入时钟记录缓存更新时间
import type { PathResolver } from "../../core/paths"; // 引入可注入路径解析器
import type { Redactor } from "../../core/redactor"; // 引入统一脱敏器防止异常工具描述泄露敏感值
import type { McpCacheDocument, McpCachedServerEntry } from "./types"; // 引入缓存数据结构

// 改动原因：实现持久化 MCP 工具元数据缓存 McpMetadataCache；业务背景：支持热会话 0 磁盘/0 网络 I/O 快速响应 tools/list（TC-017 <=100ms）与按 configRevision 淘汰旧缓存（TC-019），且绝不写入明文凭据；影响范围：server/modules/mcp/

export interface McpMetadataCacheOptions { // McpMetadataCache 构造选项
  paths: PathResolver; // 路径解析器（提供 mcp-cache.json 路径）
  clock: Clock; // 可注入时钟
  redactor: Redactor; // 脱敏器（写入磁盘前兜底清洗可能误带凭据的描述）
  fsOptions: AtomicFsOptions; // 沙箱写根守卫与写观测钩子
}

export class McpMetadataCache { // 内存热缓存 + 0600 原子持久化 mcp-cache.json 管理器
  private readonly paths: PathResolver; // 路径解析器
  private readonly clock: Clock; // 时钟实例
  private readonly redactor: Redactor; // 脱敏器实例
  private readonly fsOptions: AtomicFsOptions; // 原子写选项
  private readonly entries = new Map<string, McpCachedServerEntry>(); // 内存热缓存（serverId -> 元数据条目）
  private writeQueue: Promise<void> = Promise.resolve(); // 串行落盘队列防并发竞态覆写

  constructor(options: McpMetadataCacheOptions) { // 构造阶段仅初始化内存表，绝不静默写盘（TC-001）
    this.paths = options.paths; // 保存路径解析器
    this.clock = options.clock; // 保存时钟
    this.redactor = options.redactor; // 保存脱敏器
    this.fsOptions = options.fsOptions; // 保存沙箱文件系统接缝
  }

  async load(): Promise<void> { // 启动阶段只读加载已存在的 mcp-cache.json（文件不存在或损坏时不写盘）
    const cachePath = this.paths.mcpCachePath(); // 解析 mcp-cache.json 绝对路径
    let raw: string; // 暂存文件文本
    try {
      raw = await fs.readFile(cachePath, "utf8"); // 只读读取缓存文件
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return; // 首次启动无缓存属正常态
      return; // 读取异常按冷缓存降级处理，不阻断启动
    }
    try {
      const parsed = JSON.parse(raw) as Partial<McpCacheDocument>; // 解析 JSON 文档
      if (!parsed || parsed.version !== 1 || !parsed.servers || typeof parsed.servers !== "object") {
        return; // 非法结构按冷缓存忽略，绝不覆写坏文件
      }
      this.entries.clear(); // 清空旧内存表
      for (const [serverId, entry] of Object.entries(parsed.servers)) { // 恢复逐条有效缓存
        if (!entry || typeof entry !== "object" || !Array.isArray(entry.tools)) continue; // 跳过坏条目
        this.entries.set(serverId, {
          serverId,
          configRevision:
            typeof entry.configRevision === "number" && Number.isInteger(entry.configRevision)
              ? entry.configRevision
              : 0,
          updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : this.clock.isoNow(),
          tools: structuredClone(entry.tools),
        }); // 写入内存热缓存
      }
    } catch {
      // JSON 解析损坏时安全退回空内存缓存
    }
  }

  get(serverId: string): McpCachedServerEntry | undefined { // O(1) 读取单上游缓存元数据（0 磁盘 I/O）
    return this.entries.get(serverId); // 返回内存条目（供热路径快速遍历）
  }

  getTools(serverId: string, expectedRevision?: number): Tool[] { // 读取指定上游工具列表（可选按 configRevision 过滤旧版本）
    const entry = this.entries.get(serverId); // 查询内存热缓存
    if (!entry) return []; // 未命中返回空数组
    if (expectedRevision !== undefined && entry.configRevision !== expectedRevision) { // 版本不匹配视为过期缓存
      return []; // 拒绝暴露旧修订版本工具
    }
    return entry.tools; // 返回工具元数据列表
  }

  has(serverId: string): boolean { // 查询是否已缓存指定上游工具元数据
    return this.entries.has(serverId); // 内存判断
  }

  async set(serverId: string, configRevision: number, tools: readonly Tool[]): Promise<void> { // 写入单上游工具元数据并原子持久化至 mcp-cache.json
    const sanitizedTools = tools.map((tool) => this.redactor.redactUnknown(structuredClone(tool))); // 脱敏并深拷贝工具元数据确保零秘钥落盘
    this.entries.set(serverId, {
      serverId,
      configRevision,
      updatedAt: this.clock.isoNow(),
      tools: sanitizedTools,
    }); // 立即更新内存热缓存
    await this.persist(); // 串行原子落盘
  }

  async delete(serverId: string): Promise<void> { // 立即清除单上游工具元数据缓存并同步磁盘（TC-019）
    const existed = this.entries.delete(serverId); // 从内存热缓存摘除
    if (!existed) return; // 本来不存在则无需写盘
    await this.persist(); // 串行原子落盘
  }

  async clearAll(): Promise<void> { // 清空全部缓存（用于整体重置或清理）
    if (this.entries.size === 0) return; // 已空无需写盘
    this.entries.clear(); // 清空内存
    await this.persist(); // 同步落盘
  }

  private persist(): Promise<void> { // 将当前内存元数据快照原子落盘（0700 目录 + 0600 文件）
    const run = async (): Promise<void> => {
      const servers: Record<string, McpCachedServerEntry> = {}; // 组装持久化字典
      for (const [sid, entry] of this.entries.entries()) { // 复制全部缓存条目
        servers[sid] = entry;
      }
      const doc: McpCacheDocument = {
        version: 1,
        servers,
      }; // 构造标准版本 1 缓存文档
      const serialized = `${JSON.stringify(doc, null, 2)}\n`; // 格式化 JSON 便于审计
      await writeFileAtomic(this.paths.mcpCachePath(), serialized, {
        ...this.fsOptions,
        dirMode: 0o700,
        fileMode: 0o600,
      }); // 走受沙箱守卫保护的原子写盘
    };
    const promise = this.writeQueue.then(run, run); // 串行排队落盘
    this.writeQueue = promise.then(
      () => undefined,
      () => undefined,
    ); // 防止前序异常阻断后续落盘
    return promise; // 返回本次持久化 Promise
  }
}
