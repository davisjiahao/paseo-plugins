import fs from "node:fs/promises"; // 引入只读读取 tx-journal.json API
import { GATEWAY_TOKEN_ENV_VAR, TX_JOURNAL_MAX_TERMINAL_ENTRIES } from "../../shared/constants"; // 引入环境变量名与 journal 保留条数上限
import type { RestoreOutput, TakeoverOutput } from "../../shared/rpc"; // 引入接管与还原出参联合类型
import {
  type FileVersionAnchor,
  type ManagedTargetId,
  type PreviewTakeoverResult,
  type SnapshotManifest,
  type TakeoverDimension,
  type TakeoverSettings,
  type TargetInspection,
  type TxJournalEntry,
  TxJournalEntrySchema,
  type TxKind,
  type TxState,
} from "../../shared/types"; // 引入事务日志与快照领域类型
import { type AtomicFsOptions, sha256Buffer, writeFileAtomic } from "./atomic-fs"; // 改动原因：引入 sha256Buffer 计算计划指纹摘要；影响范围：takeover-tx.ts
import {
  anchorsFromPreloaded,
  type ClientAdapter,
  preloadManagedFiles,
  type ProvidersCatalogSnapshot,
  type TakeoverWriteContext,
} from "./adapters/types"; // 改动原因：引入只读 PCC 目录快照与单次预加载辅助函数；影响范围：takeover-tx.ts
import type { Clock } from "./clock"; // 引入可注入时钟
import { type FileWriteLockRegistry, sharedFileWriteLockRegistry } from "./file-write-lock"; // 改动原因：接入跨模块物理文件写锁注册表；影响范围：takeover-tx.ts
import type { PathResolver } from "./paths"; // 引入可注入路径解析器
import type { Redactor } from "./redactor"; // 引入脱敏器
import type { SecretsVault } from "./secrets-vault"; // 引入凭据库
import { HermesClientAdapter } from "./adapters/hermes";
import { assertSafeNoSymlinkPath } from "./adapters/isolated-types";
import { validateSettings } from "./takeover-settings";
import type { SnapshotService } from "./snapshot-service"; // 引入不可变快照服务

// 改动原因：实现 03 §3.1 完整接管与双前像还原事务引擎（预览锚点复核、目标互斥锁、全局 journalMutex 串行写、终态重试 1 次耗尽返回 unknown_journal_persist_failed、activeOps 与 UI Unknown 统一对账）；业务背景：闭合 TC-002..005 全部安全恢复与并发边界；影响范围：index.server.ts、TakeoverModal、tests/core/

interface TxJournalDocument { // tx-journal.json 顶层持久化结构
  version: 1; // 格式版本 1
  entries: Record<string, TxJournalEntry>; // 按 opId 索引的事务日志映射
}

export interface TakeoverTransactionOptions extends AtomicFsOptions { // TakeoverTransactionManager 构造选项
  paths: PathResolver; // 路径解析器
  clock: Clock; // 可注入时钟
  redactor: Redactor; // 脱敏器
  secrets: SecretsVault; // 凭据库
  snapshots: SnapshotService; // 快照服务
  adapters: ReadonlyMap<ManagedTargetId, ClientAdapter>; // 7 目标适配器映射表
  fileWriteLocks?: FileWriteLockRegistry; // 改动原因：可选注入跨模块共享物理文件写锁注册表（默认复用进程单例）；影响范围：takeover-tx.ts
  getHermesServers?: () => readonly { serverId: string }[];
  getProvidersCatalog?: () => ProvidersCatalogSnapshot; // 改动原因：可选注入只读 PCC 启用目录快照以绑定计划指纹与适配器映射；影响范围：takeover-tx.ts
  getActivePort: () => number | null; // 动态查询当前活跃监听端口（null 表示网关未就绪）
  hasGatewayTokenEnv?: (expectedGatewayToken?: string) => boolean; // 检测进程环境 PASEO_CC_GATEWAY_TOKEN 是否与当前 Vault Token 严格一致（修复 S04）
  onTxUpdated?: (entry: TxJournalEntry) => void; // 事务状态变更事件回调
}

export interface TakeoverInput { // pcc.cli.takeover 入参
  opId: string; // 客户端生成的唯一操作 ID
  targetId: ManagedTargetId; // 受管目标 ID
  dimensions: TakeoverDimension[]; // 接管维度列表
  expectedFiles: FileVersionAnchor[]; // 预览阶段返回的锚点列表
  settings?: TakeoverSettings;
  planFingerprint?: string; // 改动原因：可选携带预览计划指纹供锁内防漂移校验，省略时保持旧请求兼容；影响范围：takeover-tx.ts
}

export interface RestoreInput { // pcc.cli.restore 入参
  opId: string; // 还原操作独立 opId
  snapshotId: string; // 目标源快照 ID
}

export interface TxGetResult { // pcc.tx.get 统一对账返回结构
  found: boolean; // journal 中是否找到该 opId
  activeInProcess: boolean; // 该 opId 是否仍在当前进程互斥锁内活跃执行
  tx?: TxJournalEntry; // 命中的事务条目
}

export type ReconcileOutcome = // UI Unknown 对账统一裁决结果（03 §3.1 4 条规则）
  | { resolution: "pending_in_process"; message: string } // 进程内仍在执行，保持等待禁重提
  | { resolution: "done"; message: string } // 磁盘与终态确认已完成
  | { resolution: "ready_retry"; message: string } // 已安全回滚或未发生变更，允许新 opId 重试
  | { resolution: "drifted_repreview"; message: string } // 无 journal 且磁盘相对预览漂移，须重新预览
  | {
      resolution: "manual_recovery";
      message: string;
      preOpSnapshotPath: string;
      sourceSnapshotPath?: string;
    }; // 二次回滚失败或混合半态，展示快照路径人工恢复

function anchorsEqual(a: readonly FileVersionAnchor[], b: readonly FileVersionAnchor[]): boolean { // 严格比较两组文件版本锚点（路径、存在性、SHA-256 全量匹配）
  if (a.length !== b.length || new Set(b.map((f) => f.path)).size !== b.length) return false; // 文件数不同即漂移
  const mapA = new Map(a.map((item) => [item.path, item])); // 按绝对路径建索引
  for (const itemB of b) { // 逐项核对
    const itemA = mapA.get(itemB.path); // 查找同路径项
    if (!itemA) return false; // 缺少路径即不匹配
    if (itemA.existed !== itemB.existed) return false; // 存在性变化（缺失→创建 或 存在→删除）即漂移
    if (itemA.sha256 !== itemB.sha256) return false; // 字节哈希变化即漂移
  }
  return true; // 全部文件锚点一致
}

function filesMatchManifest(files: readonly FileVersionAnchor[], manifest: SnapshotManifest): boolean { // 对比只读扫描文件锚点与快照清单是否 100% 字节与存在性一致
  const byPath = new Map(files.map((item) => [item.path, item])); // 建立磁盘锚点索引
  for (const entry of manifest.files) { // 遍历快照内全部文件
    const current = byPath.get(entry.originalPath); // 查找对应磁盘锚点
    if (!current) return false; // 扫描结果缺失该文件
    if (current.existed !== entry.existed) return false; // 存在性不匹配
    if (current.sha256 !== entry.sha256) return false; // SHA-256 不匹配
  }
  return true; // 全部文件 100% 一致
}

/**
 * UI Unknown 统一对账纯函数（严格对应 03 §3.1 4 条规则与 TC-005 矩阵），供客户端 UI 与单元测试共用。
 */
export function reconcileUnknownTransaction(params: {
  kind: "takeover" | "restore"; // 事务类别
  txGet: TxGetResult; // pcc.tx.get 返回值
  scan: TargetInspection; // pcc.cli.scan 实时探测结果
  expectedFiles?: readonly FileVersionAnchor[]; // takeover 预览锚点（仅 takeover 无 journal 时使用）
  effectiveConfigOk?: boolean; // takeover 对账时有效语义读回是否通过
  preOpSnapshotManifest?: SnapshotManifest; // preOpSnapshotId（takeover 原前像或 restore 的 preRestoreImage）清单
  sourceSnapshotManifest?: SnapshotManifest; // restore 的 sourceSnapshotId 清单
}): ReconcileOutcome { // 严格按 03 §3.1 规则 1–4 依次裁决
  const { kind, txGet, scan } = params; // 解构核心入参

  // 规则 1：进程内仍在锁中执行，无论磁盘现状如何均保持等待禁止重提
  if (txGet.activeInProcess) {
    return {
      resolution: "pending_in_process",
      message: "操作仍在当前进程互斥锁内执行，请等待完成，切勿重复提交",
    };
  }

  // 规则 2：journal 已落明确终态（committed / rolled_back / rollback_failed）
  if (txGet.found && txGet.tx && txGet.tx.state !== "in_progress") {
    const tx = txGet.tx; // 取明确终态记录
    if (tx.state === "committed") {
      return { resolution: "done", message: kind === "takeover" ? "接管事务已提交完成" : "还原事务已提交完成" };
    }
    if (tx.state === "rolled_back") {
      return {
        resolution: "ready_retry",
        message: kind === "takeover" ? "接管失败并已自动回滚至原配置，可安全重试" : "还原失败并已自动回滚至还原前像，可安全重试",
      };
    }
    return {
      resolution: "manual_recovery",
      message: "二次回滚失败，请依据快照路径执行人工恢复",
      preOpSnapshotPath: tx.preOpSnapshotPath,
      ...(tx.sourceSnapshotPath ? { sourceSnapshotPath: tx.sourceSnapshotPath } : {}),
    };
  }

  // 规则 3：不活跃但 journal 停留在 in_progress（崩溃残留或终态两次写失败）
  if (txGet.found && txGet.tx && txGet.tx.state === "in_progress") {
    const tx = txGet.tx; // 取进行中记录
    if (kind === "takeover") { // Takeover 对账分支
      if (params.effectiveConfigOk ?? scan.status === "TakenOver") { // 有效配置已完全生效
        return { resolution: "done", message: "核对磁盘有效配置已生效，接管已完成" };
      }
      if (params.preOpSnapshotManifest && filesMatchManifest(scan.files, params.preOpSnapshotManifest)) { // 100% 匹配原前像
        return { resolution: "ready_retry", message: "核对磁盘与操作前快照 100% 一致，已安全回滚可重试" };
      }
      return {
        resolution: "manual_recovery",
        message: "检测到接管半态，请使用原前像快照路径人工恢复",
        preOpSnapshotPath: tx.preOpSnapshotPath,
      };
    }
    // Restore 对账分支：依次比对 sourceSnapshotId 与 preRestoreImageId
    if (params.sourceSnapshotManifest && filesMatchManifest(scan.files, params.sourceSnapshotManifest)) {
      return { resolution: "done", message: "核对磁盘与源快照 100% 一致，还原已完成" };
    }
    if (params.preOpSnapshotManifest && filesMatchManifest(scan.files, params.preOpSnapshotManifest)) {
      return { resolution: "ready_retry", message: "核对磁盘与还原前像 100% 一致，可安全重试" };
    }
    return {
      resolution: "manual_recovery",
      message: "检测到还原半态，请参照源快照与还原前像双路径人工恢复",
      preOpSnapshotPath: tx.preOpSnapshotPath,
      ...(tx.sourceSnapshotPath ? { sourceSnapshotPath: tx.sourceSnapshotPath } : {}),
    };
  }

  // 规则 4：found === false 且 activeInProcess === false（未达、前置拒绝或还原直接 idempotent）
  if (kind === "takeover") { // Takeover 无 journal 对账：比对预览时的 expectedFiles
    if (params.expectedFiles && anchorsEqual(scan.files, params.expectedFiles)) {
      return { resolution: "ready_retry", message: "目标配置未变化，可安全重试接管" };
    }
    return { resolution: "drifted_repreview", message: "目标配置已相对预览发生漂移，请重新预览后再确认" };
  }
  // Restore 无 journal 对账：直接比对 sourceSnapshotId（兼容 idempotent 回包丢失）
  if (params.sourceSnapshotManifest && filesMatchManifest(scan.files, params.sourceSnapshotManifest)) {
    return { resolution: "done", message: "当前磁盘已与源快照完全一致（含幂等回包丢失场景）" };
  }
  return { resolution: "ready_retry", message: "尚未完成还原，请使用新 opId 安全重试" };
}

export class TakeoverTransactionManager { // 接管与双前像还原事务编排器
  private readonly paths: PathResolver; // 路径解析器
  private readonly clock: Clock; // 可注入时钟
  private readonly redactor: Redactor; // 脱敏器
  private readonly secrets: SecretsVault; // 凭据库
  private readonly snapshots: SnapshotService; // 快照服务
  private readonly adapters: ReadonlyMap<ManagedTargetId, ClientAdapter>; // 7 目标适配器
  private readonly fileWriteLocks: FileWriteLockRegistry; // 改动原因：持有跨模块物理文件写锁注册表；影响范围：takeover-tx.ts
  private readonly getHermesServers: TakeoverTransactionOptions["getHermesServers"];
  private readonly getProvidersCatalog?: () => ProvidersCatalogSnapshot; // 改动原因：持有只读 PCC 启用目录查询接缝；影响范围：takeover-tx.ts
  private readonly getActivePort: () => number | null; // 活跃端口回调
  private readonly hasGatewayTokenEnv: (expectedGatewayToken?: string) => boolean; // 环境变量一致性检测回调（修复 S04）
  private readonly onTxUpdated?: (entry: TxJournalEntry) => void; // 变更事件回调
  private readonly fsOptions: AtomicFsOptions; // 文件系统接缝选项

  private readonly lockedTargets = new Set<ManagedTargetId>(); // 目标级互斥锁集合（同步检查防并发双写）
  private readonly activeOps = new Map<string, { targetId: ManagedTargetId; kind: TxKind }>(); // 进程内活跃操作集合（支撑 activeInProcess）
  private journalMutex: Promise<void> = Promise.resolve(); // 全局 tx-journal.json 串行锁（防止跨目标并发丢记录）

  constructor(options: TakeoverTransactionOptions) { // 初始化事务管理器
    this.paths = options.paths; // 保存路径解析器
    this.clock = options.clock; // 保存时钟
    this.redactor = options.redactor; // 保存脱敏器
    this.secrets = options.secrets; // 保存凭据库
    this.snapshots = options.snapshots; // 保存快照服务
    this.adapters = options.adapters; // 保存适配器表
    this.fileWriteLocks = options.fileWriteLocks ?? sharedFileWriteLockRegistry; // 改动原因：默认绑定进程级共享物理文件写锁；影响范围：takeover-tx.ts
    this.getHermesServers = options.getHermesServers;
    this.getProvidersCatalog = options.getProvidersCatalog; // 改动原因：保存只读目录读取回调（未注入保持 undefined）；影响范围：takeover-tx.ts
    this.getActivePort = options.getActivePort; // 保存活跃端口回调
    this.hasGatewayTokenEnv =
      options.hasGatewayTokenEnv ??
      ((expectedGatewayToken?: string) => { // 仅当 env[PASEO_CC_GATEWAY_TOKEN] 存在且严格等于当前 Vault Token 时启用 env 引用（修复 S04）
        const envToken = this.paths.getEnv()[GATEWAY_TOKEN_ENV_VAR]?.trim(); // 读取当前注入环境中的网关 Token
        if (!envToken) return false; // 环境变量缺失或空白时回退局部 Token 交付
        return Boolean(expectedGatewayToken) && envToken === expectedGatewayToken; // 严禁过期或不匹配 env 值冒充有效引用
      });
    this.onTxUpdated = options.onTxUpdated; // 保存事件回调
    this.fsOptions = {
      writableRootGuard: options.writableRootGuard,
      faults: options.faults,
      onWriteEvent: options.onWriteEvent,
    }; // 保存文件系统选项
  }

  private getAdapter(targetId: ManagedTargetId, profile?: string): ClientAdapter | null { // 获取指定目标适配器
    // 每次按显式作用域构造。非法目录绝不降级成 default。
    if (targetId === "hermes") {
      if (profile !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(profile)) return null;
      return new HermesClientAdapter(this.paths, profile);
    }
    const adapter = this.adapters.get(targetId); // 查表
    if (!adapter) { // 理论上由 Zod 枚举保证不缺失
      throw new Error(`未找到受管目标适配器: ${targetId}`);
    }
    return adapter; // 返回适配器
  }

  private buildWriteContext(activePort: number, target: ManagedTargetId, dims: TakeoverDimension[], settings?: TakeoverSettings, opId?: string): TakeoverWriteContext { // 组装适配器预览与落盘上下文（锁内单次冻结）
    const tokenInfo = this.secrets.getGatewayToken(); // 读取当前本地网关 Token（热缓存）
    const servers = target === "hermes" && dims.includes("mcp") ? this.getHermesServers?.() ?? [] : undefined;
    const frozenCatalog = this.getProvidersCatalog ? this.getProvidersCatalog() : undefined; // 改动原因：锁内一次性冻结启用目录快照，杜绝校验后二次求值漂移；影响范围：takeover-tx.ts
    return {
      activePort,
      settings,
      ...(servers && { mcpServerIds: servers.map((s) => s.serverId), mcpCatalogDigest: sha256Buffer(JSON.stringify(servers)) }),
      gatewayToken: tokenInfo.token,
      gatewayTokenEpoch: tokenInfo.epoch,
      useEnvRef: Boolean(tokenInfo.token) && this.hasGatewayTokenEnv(tokenInfo.token), // 传入当前 Vault 网关 Token 做严格相等校验（修复 S04）
      envVarName: GATEWAY_TOKEN_ENV_VAR,
      redactor: this.redactor,
      opId,
      fsOptions: this.fsOptions,
      ...(frozenCatalog ? { getProvidersCatalog: () => frozenCatalog } : {}), // 改动原因：仅在已注入目录时暴露冻结快照，未注入时保持 undefined；影响范围：takeover-tx.ts
    }; // 返回完整写入上下文
  }

  private computeCatalogDigest(catalog?: ProvidersCatalogSnapshot): string { // 改动原因：对冻结的启用路由组与启用账号模型生成规范 SHA-256 摘要；影响范围：takeover-tx.ts
    if (!catalog) return "__no_catalog__"; // 未注入目录时返回固定哨兵标记
    const normalized = {
      groups: [...catalog.groups]
        .map((g) => ({ groupId: g.groupId, name: g.name, modelAlias: g.modelAlias, members: g.members }))
        .sort((a, b) => a.groupId.localeCompare(b.groupId) || a.modelAlias.localeCompare(b.modelAlias)),
      accounts: [...catalog.accounts]
        .map((a) => ({
          accountId: a.accountId,
          label: a.label,
          protocol: a.protocol,
          models: [...a.models].sort(),
          modelMetadata: a.modelMetadata,
        }))
        .sort((a, b) => a.accountId.localeCompare(b.accountId)),
    };
    return sha256Buffer(JSON.stringify(normalized)); // 返回规范化目录摘要
  }

  private computePlanFingerprint(params: { // 改动原因：计算覆盖目标、维度、锚点、启用目录与网关参数的完整计划指纹；影响范围：takeover-tx.ts
    targetId: ManagedTargetId;
    dimensions: readonly TakeoverDimension[];
    expectedFiles: readonly FileVersionAnchor[];
    ctx: TakeoverWriteContext;
  }): string {
    const sortedDimensions = [...new Set(params.dimensions)].sort(); // 规范排序去重维度
    const normalizedFiles = [...params.expectedFiles]
      .map((f) => ({ path: f.path, existed: f.existed, sha256: f.sha256 }))
      .sort((a, b) => a.path.localeCompare(b.path)); // 规范排序文件锚点
    const enabledProvidersCatalogDigest = this.computeCatalogDigest(params.ctx.getProvidersCatalog?.()); // 取同一冻结 ctx 的目录摘要
    const gatewayTokenHash = sha256Buffer(params.ctx.gatewayToken); // 仅取网关 Token 哈希绝不落明文
    return sha256Buffer(
      JSON.stringify({
        targetId: params.targetId,
        sortedDimensions,
        expectedFiles: normalizedFiles,
        enabledProvidersCatalogDigest,
        settings: params.ctx.settings,
        mcpCatalogDigest: params.ctx.mcpCatalogDigest,
        epoch: params.ctx.gatewayTokenEpoch,
        activePort: params.ctx.activePort,
        gatewayTokenHash,
        useEnvRef: params.ctx.useEnvRef,
      }),
    );
  }

  private async readJournalDocument(): Promise<TxJournalDocument> { // 只读加载 tx-journal.json（不存在返回空结构，零写盘）
    const journalPath = this.paths.txJournalPath(); // 获取 journal 路径
    try {
      const raw = await fs.readFile(journalPath, "utf8"); // 读取磁盘文本
      const parsed = JSON.parse(raw) as Partial<TxJournalDocument>; // 解析 JSON
      const entries: Record<string, TxJournalEntry> = {}; // 过滤并验证所有合法条目
      if (parsed.entries && typeof parsed.entries === "object") {
        for (const [key, val] of Object.entries(parsed.entries)) {
          const check = TxJournalEntrySchema.safeParse(val); // Zod 校验条目
          if (check.success) entries[key] = check.data; // 保留合法条目
        }
      }
      return { version: 1, entries }; // 返回规范化文档
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") { // 首次尚无 journal 文件属正常空态
        return { version: 1, entries: {} };
      }
      throw err; // 其余 IO/语法错误上抛
    }
  }

  private pruneTerminalEntries(entries: Record<string, TxJournalEntry>): Record<string, TxJournalEntry> { // 保留全部 in_progress 记录与最近 100 条终态记录（03 §3.1）
    const all = Object.values(entries); // 取出全部记录
    const inProgress = all.filter((item) => item.state === "in_progress"); // 保留全部进行中记录
    const terminal = all
      .filter((item) => item.state !== "in_progress")
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, TX_JOURNAL_MAX_TERMINAL_ENTRIES); // 仅保留最近 100 条终态记录
    const next: Record<string, TxJournalEntry> = {}; // 重建索引映射
    for (const item of [...inProgress, ...terminal]) {
      next[item.opId] = item; // 按 opId 写回
    }
    return next; // 返回裁剪后字典
  }

  private async runWithJournalMutex<T>(task: () => Promise<T>): Promise<T> { // 全局互斥串行访问 tx-journal.json
    const next = this.journalMutex.then(task, task); // 排队等待前序 journal 操作完成
    this.journalMutex = next.then(
      () => undefined,
      () => undefined,
    ); // 保持互斥链不因单次异常断裂
    return next; // 返回执行结果
  }

  private async persistJournalEntry(
    entry: TxJournalEntry,
    stage: "journal_init" | "journal_terminal",
    attempt = 1,
  ): Promise<void> { // 在全局 journalMutex 内原子更新单条事务记录
    await this.runWithJournalMutex(async () => {
      await this.fsOptions.faults?.check({
        stage,
        opId: entry.opId,
        targetId: entry.targetId,
        attempt,
      }); // 触发 journal 初始或终态故障注入点
      const doc = await this.readJournalDocument(); // 在锁内读取最新文档防丢失其他目标记录
      doc.entries[entry.opId] = entry; // 更新当前 opId 条目
      const pruned: TxJournalDocument = {
        version: 1,
        entries: this.pruneTerminalEntries(doc.entries),
      }; // 执行终态条数上限裁剪
      await writeFileAtomic(this.paths.txJournalPath(), `${JSON.stringify(pruned, null, 2)}\n`, {
        ...this.fsOptions,
        dirMode: 0o700,
        fileMode: 0o600,
        opId: entry.opId,
      }); // 0600 原子替换 tx-journal.json
    });
    this.onTxUpdated?.(entry); // 推送事务更新事件
  }

  private async persistTerminalStateWithRetry(
    baseEntry: TxJournalEntry,
    finalState: Exclude<TxState, "in_progress">,
    errorText?: string,
  ): Promise<{ ok: true; entry: TxJournalEntry } | { ok: false; error: string }> { // 终态写失败重试 1 次，仍失败交由上层返 unknown_journal_persist_failed
    let lastErr = "终态 journal 写入失败"; // 记录末次脱敏错误
    for (let attempt = 1; attempt <= 2; attempt += 1) { // 最多尝试 2 次（首次 + 重试 1 次）
      const nextEntry: TxJournalEntry = {
        ...baseEntry,
        state: finalState,
        updatedAt: this.clock.isoNow(),
        ...(errorText ? { error: this.redactor.redactString(errorText) } : {}),
      }; // 构造终态记录
      try {
        await this.persistJournalEntry(nextEntry, "journal_terminal", attempt); // 全局锁原子写终态
        return { ok: true, entry: nextEntry }; // 落盘成功立即返回
      } catch (err) {
        lastErr = this.redactor.redactString((err as Error)?.message ?? String(err)); // 记录失败原因并进入重试
      }
    }
    return { ok: false, error: lastErr }; // 两次均失败返回错误（磁盘仍保留 in_progress）
  }

  async previewTakeover(targetId: ManagedTargetId, dimensions: TakeoverDimension[], settings?: TakeoverSettings): Promise<PreviewTakeoverResult> { // 只读预览接管差异并生成版本锚点（零写入）
    const adapter = this.getAdapter(targetId, settings?.profile);
    if (!adapter) return { ok: true, allowed: false, code: "PARSE_ERROR", message: "非法 Hermes 配置档" };
    const invalidDim = dimensions.find((dim) => !adapter.applicableDimensions.includes(dim)); // 优先检查维度适用性
    if (invalidDim) { // AGY providers / Paseo mcp 返回 DIMENSION_NOT_APPLICABLE
      return {
        ok: true,
        allowed: false,
        code: "DIMENSION_NOT_APPLICABLE",
        message: `${adapter.displayName} 不适用 ${invalidDim} 维度接管`,
      };
    }

    const activePort = this.getActivePort(); // 检查本地数据面是否就绪
    if (activePort === null) { // 端口未监听或冲突时禁止接管
      return {
        ok: true,
        allowed: false,
        code: "GATEWAY_NOT_READY",
        message: "本地控制中心网关未就绪，请先解决端口冲突并启动服务",
      };
    }

    const ctx = this.buildWriteContext(activePort, targetId, dimensions, settings);
    const reason = await validateSettings(adapter, dimensions, ctx);
    if (reason) return { ok: true, allowed: false, code: "PARSE_ERROR", message: reason };
    const preview = await adapter.previewTakeover(dimensions, ctx); // 委托适配器只读生成锚点与脱敏 Diff
    if (!preview.allowed) {
      return {
        ...preview,
        message: this.redactor.redactString(preview.message),
      };
    }
    const safeWarnings = preview.warnings?.length
      ? [...new Set(preview.warnings.map((w) => this.redactor.redactString(w)))]
      : undefined;
    const planFingerprint = this.computePlanFingerprint({ // 改动原因：为允许的预览结果附加完整计划指纹，覆盖目录与网关四维状态；影响范围：takeover-tx.ts
      targetId,
      dimensions,
      expectedFiles: preview.expectedFiles,
      ctx,
    });
    return {
      ...preview,
      ...(safeWarnings ? { warnings: safeWarnings } : {}),
      planFingerprint,
    };
  }

  async takeover(input: TakeoverInput): Promise<TakeoverOutput> { // 执行带锁、锚点防漂移、快照前像与自动回滚的接管事务
    const { opId, targetId, dimensions, expectedFiles, planFingerprint } = input; // 解构入参（含可选 planFingerprint）
    const adapter = this.getAdapter(targetId, input.settings?.profile);
    if (!adapter) return { status: "rejected", opId, code: "PARSE_ERROR", message: "非法 Hermes 配置档" };
    if ((input.settings || targetId === "hermes") && !planFingerprint) {
      return { status: "rejected", opId, code: "PREVIEW_STALE", message: "请先预览本次配置变更" };
    }

    if (this.lockedTargets.has(targetId)) { // 同目标已有在途操作，立即拒绝 CONCURRENT_OP（零写入）
      return {
        status: "rejected",
        opId,
        code: "CONCURRENT_OP",
        message: `目标 ${targetId} 正在执行其他接管或还原事务，请稍后重试`,
      };
    }

    this.lockedTargets.add(targetId); // 获取目标互斥锁
    this.activeOps.set(opId, { targetId, kind: "takeover" }); // 注册进程内活跃 opId
    try {
      await this.fsOptions.faults?.check({ stage: "lock_entered", opId, targetId }); // 并发同步观测点

      const invalidDim = dimensions.find((dim) => !adapter.applicableDimensions.includes(dim)); // 锁内复核维度适用性
      if (invalidDim) {
        return {
          status: "rejected",
          opId,
          code: "DIMENSION_NOT_APPLICABLE",
          message: `${adapter.displayName} 不适用 ${invalidDim} 维度接管`,
        };
      }

      const managedFiles = adapter.getManagedFiles(dimensions); // 获取本次选中维度涉及的文件集合
      return await this.fileWriteLocks.withLocks(managedFiles, async () => { // 改动原因：在跨模块物理文件写锁内冻结唯一端口与 ctx 并完成防漂移校验、快照与落盘，消除跨模块并发竞态；影响范围：takeover-tx.ts
        const activePort = this.getActivePort(); // 锁内读取唯一端口快照，防止等锁期间端口切换导致指纹/写盘错配
        if (activePort === null) {
          return {
            status: "rejected",
            opId,
            code: "GATEWAY_NOT_READY",
            message: "本地控制中心网关未就绪，拒绝写入目标配置",
          };
        }

        // 预加载早于适配器写入，先阻断预览后被换成软链的 profile。
        if (targetId === "hermes" || targetId === "agy") {
          try {
            for (const file of managedFiles) await assertSafeNoSymlinkPath(this.paths.homeDir(), file);
          } catch {
            return { status: "rejected", opId, code: "PREVIEW_STALE", message: "受管路径不安全或已发生变化" };
          }
        }
        const preloadedFiles = await preloadManagedFiles(managedFiles); // 锁内单次读取并冻结字节/权限/锚点供校验、预览、快照与写盘共用
        const ctx: TakeoverWriteContext = {
          ...this.buildWriteContext(activePort, targetId, dimensions, input.settings, opId),
          preloadedFiles,
        }; // 在物理写锁内构建唯一冻结上下文

        // 锁内重算全部涉及文件的实时锚点，与 expectedFiles 逐一比对防预览漂移（PREVIEW_STALE）
        const liveAnchors = await anchorsFromPreloaded(managedFiles, preloadedFiles); // 从预加载快照零二次读盘派生实时锚点
        if (!anchorsEqual(liveAnchors, expectedFiles)) { // 任一文件字节变化、新建或删除均立即拒绝
          return {
            status: "rejected",
            opId,
            code: "PREVIEW_STALE",
            message: "目标配置文件在预览后已发生变化，请重新预览确认",
          };
        }

        // 若携带 planFingerprint，复核四维完整计划指纹（目标文件、启用目录、端口/Token、useEnvRef）；省略时向后兼容仅校验 expectedFiles
        const reason = await validateSettings(adapter, dimensions, ctx);
        if (planFingerprint !== undefined) {
          const liveFingerprint = this.computePlanFingerprint({
            targetId,
            dimensions,
            expectedFiles: liveAnchors,
            ctx,
          });
          if (liveFingerprint !== planFingerprint) { // 任一维度漂移立即拒绝 PREVIEW_STALE（零写入）
            return {
              status: "rejected",
              opId,
              code: "PREVIEW_STALE",
              message: "预览后目标配置、启用模型目录或本地网关参数已发生变化，请重新预览确认",
            };
          }
        }

        // 写盘前先由适配器预览校验语法是否损坏（PARSE_ERROR 零写入，复用同一冻结 ctx 与预加载缓存）
        if (reason) return { status: "rejected", opId, code: "PARSE_ERROR", message: reason };
        const preflight = await adapter.previewTakeover(dimensions, ctx); // 只读校验文件语法
        if (!preflight.allowed) { // 语法损坏或其他前置拒绝直接返回
          return {
            status: "rejected",
            opId,
            code: preflight.code,
            message: this.redactor.redactString(preflight.message),
          };
        }

        // 模型与 MCP 配置热更新不持有目标文件锁。快照期间及写后读回期间都可能撤销授权。
        const planChanged = () => {
          if (!planFingerprint || !ctx.settings) return false;
          const port = this.getActivePort();
          return port === null || this.computePlanFingerprint({
            targetId, dimensions, expectedFiles: liveAnchors,
            ctx: this.buildWriteContext(port, targetId, dimensions, ctx.settings, opId),
          }) !== planFingerprint;
        };

        // 步骤 2：拍摄不可变 Takeover Snapshot（失败返回 SNAPSHOT_FAILED，若磁盘在快照点前漂移返回 PREVIEW_STALE，零目标写）
        let preOpSnapshot: SnapshotManifest;
        try {
          preOpSnapshot = await this.snapshots.create(targetId, managedFiles, {
            opId,
            kind: "takeover",
            profile: targetId === "hermes" ? input.settings?.profile ?? "default" : undefined,
            dimensions,
            port: activePort,
            preloadedFiles,
          });
        } catch (err) {
          if ((err as Error & { code?: string })?.code === "PREVIEW_STALE") {
            return {
              status: "rejected",
              opId,
              code: "PREVIEW_STALE",
              message: "目标配置文件在快照拍摄前已发生变化，请重新预览确认",
            };
          }
          const msg = this.redactor.redactString((err as Error)?.message ?? String(err));
          return { status: "rejected", opId, code: "SNAPSHOT_FAILED", message: `拍摄接管前像快照失败: ${msg}` };
        }

        if (planChanged()) {
          return { status: "rejected", opId, code: "PREVIEW_STALE", message: "快照期间模型目录、服务授权或网关已变化" };
        }

        // 步骤 3：全局锁原子写入初始 journal（in_progress）；失败返回 JOURNAL_INIT_FAILED，零目标写
        const initEntry: TxJournalEntry = {
          opId,
          kind: "takeover",
          targetId,
          state: "in_progress",
          preOpSnapshotId: preOpSnapshot.snapshotId,
          preOpSnapshotPath: preOpSnapshot.snapshotPath,
          createdAt: this.clock.isoNow(),
          updatedAt: this.clock.isoNow(),
        };
        try {
          await this.persistJournalEntry(initEntry, "journal_init", 1); // 持久化 in_progress
        } catch (err) {
          const msg = this.redactor.redactString((err as Error)?.message ?? String(err));
          return { status: "rejected", opId, code: "JOURNAL_INIT_FAILED", message: `初始化事务日志失败: ${msg}` };
        }

        // 步骤 4：逐文件原子写 + 有效配置语义读回校验（复用同一冻结 ctx）
        let applyError: string | null = null;
        try {
          await adapter.applyTakeover(dimensions, ctx); // 执行最小有效写入
          await this.fsOptions.faults?.check({ stage: "verify_effective", opId, targetId }); // 触发读回阶段故障点
          const verify = await adapter.verifyEffectiveConfig(dimensions, activePort, ctx.gatewayToken, ctx); // 语法+有效点位语义校验（传入冻结 ctx 放行合法保留项）
          if (!verify.ok) { // 语义读回失败视为写入失败并触发回滚
            applyError = verify.reason;
          } else if (planChanged()) {
            applyError = "写入期间模型目录、服务授权或网关已变化";
          }
        } catch (err) {
          applyError = this.redactor.redactString((err as Error)?.message ?? String(err)); // 捕获写入异常
        }

        // 全部通过：落盘终态 committed（失败重试 1 次）
        if (applyError === null) {
          const persisted = await this.persistTerminalStateWithRetry(initEntry, "committed"); // 持久化 committed
          if (persisted.ok) {
            return {
              status: "committed",
              opId,
              snapshotId: preOpSnapshot.snapshotId,
              targetStatus: "TakenOver",
            };
          }
          return {
            status: "unknown_journal_persist_failed",
            opId,
            attemptedFinalState: "committed",
            snapshotId: preOpSnapshot.snapshotId,
            snapshotPath: preOpSnapshot.snapshotPath,
            error: persisted.error,
          };
        }

        // 步骤 5：写入或读回失败，反向恢复 preOpSnapshotId
        try {
          await this.snapshots.restoreFiles(preOpSnapshot.snapshotId, { opId, isRollback: true }); // 反向原子恢复前像
        } catch (rollbackErr) {
          const combinedErr = this.redactor.redactString(
            `接管失败(${applyError})且自动回滚失败(${(rollbackErr as Error)?.message ?? String(rollbackErr)})`,
          ); // 汇总双失败脱敏文案
          const persisted = await this.persistTerminalStateWithRetry(initEntry, "rollback_failed", combinedErr); // 持久化 rollback_failed
          if (persisted.ok) {
            return {
              status: "rollback_failed",
              opId,
              snapshotId: preOpSnapshot.snapshotId,
              snapshotPath: preOpSnapshot.snapshotPath,
              error: combinedErr,
            };
          }
          return {
            status: "unknown_journal_persist_failed",
            opId,
            attemptedFinalState: "rollback_failed",
            snapshotId: preOpSnapshot.snapshotId,
            snapshotPath: preOpSnapshot.snapshotPath,
            error: `${combinedErr}; journal=${persisted.error}`,
          };
        }

        // 自动回滚成功：持久化终态 rolled_back（失败重试 1 次）
        const persisted = await this.persistTerminalStateWithRetry(initEntry, "rolled_back", applyError);
        if (persisted.ok) {
          return {
            status: "rolled_back",
            opId,
            snapshotId: preOpSnapshot.snapshotId,
            error: applyError,
          };
        }
        return {
          status: "unknown_journal_persist_failed",
          opId,
          attemptedFinalState: "rolled_back",
          snapshotId: preOpSnapshot.snapshotId,
          snapshotPath: preOpSnapshot.snapshotPath,
          error: `${applyError}; journal=${persisted.error}`,
        };
      }); // 释放跨模块物理文件写锁
    } finally {
      this.activeOps.delete(opId); // 释放进程内活跃标记
      this.lockedTargets.delete(targetId); // 释放目标互斥锁
    }
  }

  async restore(input: RestoreInput): Promise<RestoreOutput> { // 执行双前像一键还原事务（源校验 -> 幂等检查 -> 独立还原前像 -> 恢复 -> 失败回滚至还原前像）
    const { opId, snapshotId } = input; // 解构入参

    // 预检源快照完整性并确定目标 targetId（损坏直接拒绝 SNAPSHOT_CORRUPT，零目标写、零前像写）
    const preCheck = await this.snapshots.verifyIntegrity(snapshotId);
    if (!preCheck.ok) {
      return { status: "rejected", opId, code: "SNAPSHOT_CORRUPT", message: preCheck.message };
    }
    const targetId = preCheck.manifest.targetId; // 从合法快照取得所属目标
    const preCheckFiles = preCheck.manifest.files.map((item) => item.originalPath); // 提取物理锁覆盖路径集合

    if (this.lockedTargets.has(targetId)) { // 目标正在被并发操作占用
      return {
        status: "rejected",
        opId,
        code: "CONCURRENT_OP",
        message: `目标 ${targetId} 正在执行其他接管或还原事务，请稍后重试`,
      };
    }

    this.lockedTargets.add(targetId); // 获取目标互斥锁
    this.activeOps.set(opId, { targetId, kind: "restore" }); // 注册进程内活跃 opId
    try {
      await this.fsOptions.faults?.check({ stage: "lock_entered", opId, targetId }); // 并发同步观测点

      return await this.fileWriteLocks.withLocks(preCheckFiles, async () => { // 跨模块物理文件写锁串行化还原与 Hooks 编辑
        // 锁内全量复核源快照完整性（防锁等待期间快照被篡改）
        const verified = await this.snapshots.verifyIntegrity(snapshotId);
        if (!verified.ok) {
          return { status: "rejected", opId, code: "SNAPSHOT_CORRUPT", message: verified.message };
        }
        const sourceManifest = verified.manifest;
        if (JSON.stringify(sourceManifest) !== JSON.stringify(preCheck.manifest)) {
          return { status: "rejected", opId, code: "SNAPSHOT_CORRUPT", message: "等待锁期间源快照已变化" };
        }

        // 步骤 2：幂等检查（磁盘已与源快照 100% 字节与存在性一致则零写盘直接返回 idempotent）
        if (await this.snapshots.matchesCurrentDisk(sourceManifest)) {
          return {
            status: "idempotent",
            opId,
            sourceSnapshotId: sourceManifest.snapshotId,
          };
        }

        // 步骤 3：拍摄独立还原前像 preRestoreImageId（失败返回 PRE_IMAGE_FAILED，零目标写）
        const targetFiles = sourceManifest.files.map((item) => item.originalPath); // 提取源快照覆盖的全部目标路径
        let preRestoreImage: SnapshotManifest;
        try {
          preRestoreImage = await this.snapshots.create(targetId, targetFiles, {
            opId,
            kind: "restore_pre_image",
            profile: sourceManifest.profile,
            dimensions: sourceManifest.dimensions,
            port: this.getActivePort() ?? sourceManifest.port,
          });
        } catch (err) {
          const msg = this.redactor.redactString((err as Error)?.message ?? String(err));
          return { status: "rejected", opId, code: "PRE_IMAGE_FAILED", message: `拍摄还原前像快照失败: ${msg}` };
        }

        // 全局锁写初始 journal（in_progress，双路径均落盘）
        const initEntry: TxJournalEntry = {
          opId,
          kind: "restore",
          targetId,
          state: "in_progress",
          sourceSnapshotId: sourceManifest.snapshotId,
          sourceSnapshotPath: sourceManifest.snapshotPath,
          preOpSnapshotId: preRestoreImage.snapshotId,
          preOpSnapshotPath: preRestoreImage.snapshotPath,
          createdAt: this.clock.isoNow(),
          updatedAt: this.clock.isoNow(),
        };
        try {
          await this.persistJournalEntry(initEntry, "journal_init", 1); // 写初始 journal
        } catch (err) {
          const msg = this.redactor.redactString((err as Error)?.message ?? String(err));
          return { status: "rejected", opId, code: "JOURNAL_INIT_FAILED", message: `初始化还原事务日志失败: ${msg}` };
        }

        // 步骤 4：按 sourceSnapshotId 逐文件原子恢复
        let restoreError: string | null = null;
        try {
          await this.snapshots.restoreFiles(sourceManifest.snapshotId, { opId, isRollback: false }); // 执行源快照恢复
        } catch (err) {
          restoreError = this.redactor.redactString((err as Error)?.message ?? String(err)); // 捕获中途故障
        }

        // 正常还原完成：写终态 committed（失败重试 1 次）
        if (restoreError === null) {
          const persisted = await this.persistTerminalStateWithRetry(initEntry, "committed");
          if (persisted.ok) {
            return {
              status: "restored",
              opId,
              sourceSnapshotId: sourceManifest.snapshotId,
              preRestoreImageId: preRestoreImage.snapshotId,
            };
          }
          return {
            status: "unknown_journal_persist_failed",
            opId,
            attemptedFinalState: "committed",
            sourceSnapshotId: sourceManifest.snapshotId,
            sourceSnapshotPath: sourceManifest.snapshotPath,
            preRestoreImageId: preRestoreImage.snapshotId,
            preRestoreImagePath: preRestoreImage.snapshotPath,
            error: persisted.error,
          };
        }

        // 还原中途失败：反向回滚至本次还原开始前的独立前像 preRestoreImageId
        try {
          await this.snapshots.restoreFiles(preRestoreImage.snapshotId, { opId, isRollback: true }); // 回滚至还原前像
        } catch (rollbackErr) {
          const combinedErr = this.redactor.redactString(
            `还原失败(${restoreError})且回滚至还原前像失败(${(rollbackErr as Error)?.message ?? String(rollbackErr)})`,
          ); // 汇总双失败消息
          const persisted = await this.persistTerminalStateWithRetry(initEntry, "rollback_failed", combinedErr);
          if (persisted.ok) {
            return {
              status: "rollback_failed",
              opId,
              sourceSnapshotId: sourceManifest.snapshotId,
              sourceSnapshotPath: sourceManifest.snapshotPath,
              preRestoreImageId: preRestoreImage.snapshotId,
              preRestoreImagePath: preRestoreImage.snapshotPath,
              error: combinedErr,
            };
          }
          return {
            status: "unknown_journal_persist_failed",
            opId,
            attemptedFinalState: "rollback_failed",
            sourceSnapshotId: sourceManifest.snapshotId,
            sourceSnapshotPath: sourceManifest.snapshotPath,
            preRestoreImageId: preRestoreImage.snapshotId,
            preRestoreImagePath: preRestoreImage.snapshotPath,
            error: `${combinedErr}; journal=${persisted.error}`,
          };
        }

        // 成功回滚至还原前像：写终态 rolled_back（失败重试 1 次）
        const persisted = await this.persistTerminalStateWithRetry(initEntry, "rolled_back", restoreError);
        if (persisted.ok) {
          return {
            status: "rolled_back_to_pre_restore",
            opId,
            sourceSnapshotId: sourceManifest.snapshotId,
            preRestoreImageId: preRestoreImage.snapshotId,
            error: restoreError,
          };
        }
        return {
          status: "unknown_journal_persist_failed",
          opId,
          attemptedFinalState: "rolled_back",
          sourceSnapshotId: sourceManifest.snapshotId,
          sourceSnapshotPath: sourceManifest.snapshotPath,
          preRestoreImageId: preRestoreImage.snapshotId,
          preRestoreImagePath: preRestoreImage.snapshotPath,
          error: `${restoreError}; journal=${persisted.error}`,
        };
      });
    } finally {
      this.activeOps.delete(opId); // 释放活跃 opId
      this.lockedTargets.delete(targetId); // 释放目标互斥锁
    }
  }

  async getTx(opId: string): Promise<TxGetResult> { // 只读查询指定 opId 的持久化状态与进程内活跃状态（UI Unknown 对账入口）
    const activeInProcess = this.activeOps.has(opId); // 先查进程内锁活跃表
    const doc = await this.readJournalDocument(); // 只读加载 tx-journal.json
    const tx = doc.entries[opId]; // 检索记录
    if (!tx) { // journal 未记录该 opId
      return { found: false, activeInProcess };
    }
    return { found: true, activeInProcess, tx }; // 返回完整事务记录与活跃态
  }
}
