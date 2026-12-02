import crypto from "node:crypto"; // 引入随机字节生成本地网关 Bearer Token
import fs from "node:fs/promises"; // 引入文件系统读写与权限检查 API
import path from "node:path"; // 引入父目录路径提取工具
import { GATEWAY_TOKEN_SECRET_REF } from "../../shared/constants"; // 引入本地网关 Token 固定密钥引用名
import type { SecretKind, SecretRef } from "../../shared/types"; // 引入凭据引用与分类类型
import {
  type AtomicFsOptions,
  ensureDirSafe,
  statPermissionMode,
  writeFileAtomic,
} from "./atomic-fs"; // 引入带沙箱守卫与权限校验的原子写盘工具
import type { Clock } from "./clock"; // 引入可注入时钟记录凭据更新时间
import type { PathResolver } from "./paths"; // 引入可注入路径解析器
import { maskSecret, type Redactor } from "./redactor"; // 引入脱敏器同步注册敏感值

// 改动原因：实现 CONTRACT-PCC-pcc-006 SecretsVault（0700/0600 强制权限、chmod 失败硬拒绝、坏 JSON 零覆写与内存热缓存）；业务背景：保护上游 API Key/OAuth 凭据与本地网关 Token（TC-006/NFR-01）；影响范围：server/core/、M1、M2

export type VaultErrorCode = "SECRETS_PERM_ERROR" | "SECRETS_CORRUPT"; // Vault 结构化错误码枚举

export class VaultError extends Error { // Vault 专用结构化异常（保留错误码供 RPC/测试断言）
  readonly code: VaultErrorCode; // 结构化拒绝码

  constructor(code: VaultErrorCode, message: string) { // 构造带 code 的错误对象
    super(message); // 传递可读消息
    this.name = "VaultError"; // 标记错误名
    this.code = code; // 保存错误码
  }
}

interface StoredSecretRecord { // secrets.json 内单条凭据落盘结构
  kind: SecretKind; // 凭据分类
  value: string; // 凭据明文值（仅存于 0600 secrets.json）
  updatedAt: string; // 最近更新 ISO 时间戳
}

interface VaultFilePayload { // secrets.json 顶层持久化结构
  version: 1; // 固定格式版本号 1
  gatewayTokenEpoch: number; // 本地网关 Bearer Token 单调纪元
  entries: Record<string, StoredSecretRecord>; // 按 SecretRef 索引的凭据字典
}

export interface SecretsVaultOptions extends AtomicFsOptions { // SecretsVault 构造选项
  paths: PathResolver; // 路径解析器
  clock: Clock; // 可注入时钟
  redactor: Redactor; // 统一脱敏器
  logger?: Pick<Console, "warn" | "error">; // 脱敏告警日志输出器
}

export interface SecretsVault { // 冻结给 M1–M4 与 T0 消费的最小接口（03 §4.2.1）
  get(ref: SecretRef): string | undefined; // 读内存热缓存（0 热路径磁盘 I/O）
  set(ref: SecretRef, kind: SecretKind, value: string): Promise<void>; // 原子写 0600 + stat 校验
  delete(ref: SecretRef): Promise<void>; // 原子删除指定凭据
  getGatewayToken(): { token: string; epoch: number; masked: string }; // 读取当前本地网关 Token 与纪元
  rotateGatewayToken(): Promise<{ epoch: number; masked: string }>; // 轮换本地网关 Token 并递增纪元
  verifyOrTightenPermissions(): Promise<
    { ok: true; warned?: boolean } | { ok: false; code: VaultErrorCode; message: string }
  >; // 校验或收紧目录 0700 / 文件 0600 权限并检测 JSON 完整性
  reload(): Promise<{ ok: true; warned?: boolean } | { ok: false; code: VaultErrorCode; message: string }>; // 重新加载并校验磁盘 secrets.json
  verifyRefExistsOnDisk(ref: SecretRef): Promise<boolean>; // 复用 Vault 权限与完整性校验核实磁盘旧引用仍合法存在（用于失败补偿）
  has(ref: SecretRef): boolean; // 查询内存热缓存是否存在某键
  listRefs(): SecretRef[]; // 列出全部已存储 SecretRef（绝不返回明文）
  getLastError(): { code: VaultErrorCode; message: string } | null; // 读取最近一次阻断性权限或损坏错误
}

const VALID_SECRET_KINDS = new Set<SecretKind>([ // 合法凭据分类集合（与 shared/types.ts SecretKind 对齐）
  "gateway_token",
  "api_key",
  "oauth_access",
  "oauth_refresh",
  "mcp_secret",
]);

export class FileSecretsVault implements SecretsVault { // 基于本地 0600 secrets.json 的凭据库实现
  private readonly paths: PathResolver; // 路径解析器
  private readonly clock: Clock; // 时钟实例
  private readonly redactor: Redactor; // 脱敏器实例
  private readonly fsOptions: AtomicFsOptions; // 沙箱与故障注入配置
  private readonly logger: Pick<Console, "warn" | "error">; // 告警日志器

  private readonly cache = new Map<SecretRef, StoredSecretRecord>(); // 内存热缓存（消除热路径磁盘 I/O）
  private gatewayTokenEpoch = 0; // 本地网关 Token 纪元
  private lastError: { code: VaultErrorCode; message: string } | null = null; // 阻断性状态（损坏或权限拒绝）
  private writeQueue: Promise<void> = Promise.resolve(); // 写操作串行队列防并发覆写

  constructor(options: SecretsVaultOptions) { // 初始化 Vault 实例（构造阶段不执行磁盘写入）
    this.paths = options.paths; // 保存路径解析器
    this.clock = options.clock; // 保存时钟
    this.redactor = options.redactor; // 保存脱敏器
    this.logger = options.logger ?? console; // 保存日志器
    this.fsOptions = { // 保存文件系统接缝选项
      writableRootGuard: options.writableRootGuard,
      faults: options.faults,
      onWriteEvent: options.onWriteEvent,
    };
  }

  private enqueueWrite<T>(task: () => Promise<T>): Promise<T> { // 串行化所有写盘动作
    const next = this.writeQueue.then(task, task); // 在前一写任务完成后执行
    this.writeQueue = next.then(
      () => undefined,
      () => undefined,
    ); // 保持队列链不中断
    return next; // 返回本次任务结果
  }

  private assertHealthy(): void { // 若处于权限错误或文件损坏状态则立即拒绝读写
    if (this.lastError) { // 存在阻断性故障时禁止旁路读写
      throw new VaultError(this.lastError.code, this.lastError.message); // 抛出精确结构化错误码
    }
  }

  private parsePayload(rawText: string): VaultFilePayload | null { // 严格解析并校验 secrets.json 结构
    let parsed: unknown; // 暂存反序列化结果
    try {
      parsed = JSON.parse(rawText); // 解析 JSON 文本
    } catch {
      return null; // 语法损坏返回 null（严禁自动覆盖修复）
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null; // 顶层必须为普通对象
    const obj = parsed as Record<string, unknown>; // 窄化为键值记录
    if (obj.version !== 1) return null; // 版本必须为 1
    if (typeof obj.gatewayTokenEpoch !== "number" || !Number.isInteger(obj.gatewayTokenEpoch) || obj.gatewayTokenEpoch < 0) {
      return null; // Token 纪元必须为非负整数
    }
    if (!obj.entries || typeof obj.entries !== "object" || Array.isArray(obj.entries)) return null; // entries 必须为对象
    const entries: Record<string, StoredSecretRecord> = {}; // 组装校验通过的凭据映射
    for (const [ref, entry] of Object.entries(obj.entries as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null; // 单项结构必须合法
      const rec = entry as Record<string, unknown>; // 窄化单条凭据
      if (
        typeof rec.kind !== "string" ||
        !VALID_SECRET_KINDS.has(rec.kind as SecretKind) ||
        typeof rec.value !== "string" ||
        typeof rec.updatedAt !== "string" ||
        rec.updatedAt.trim().length === 0
      ) {
        return null; // 字段类型、凭据分类或更新时间戳不符视为损坏
      }
      entries[ref] = {
        kind: rec.kind as SecretKind,
        value: rec.value,
        updatedAt: rec.updatedAt,
      }; // 写入校验后的条目
    }
    return {
      version: 1,
      gatewayTokenEpoch: obj.gatewayTokenEpoch,
      entries,
    }; // 返回完整合法载荷
  }

  private syncCacheFromPayload(payload: VaultFilePayload): void { // 将磁盘合法载荷同步至内存热缓存与脱敏器
    this.cache.clear(); // 清空旧缓存
    this.gatewayTokenEpoch = payload.gatewayTokenEpoch; // 恢复 Token 纪元
    for (const [ref, rec] of Object.entries(payload.entries)) { // 遍历所有凭据条目
      this.cache.set(ref, rec); // 放入内存热缓存
      this.redactor.registerSecret(rec.value); // 注册到全局脱敏器防止明文泄漏
    }
  }

  private buildPayloadFromCache(): VaultFilePayload { // 将当前内存热缓存序列化为标准载荷
    const entries: Record<string, StoredSecretRecord> = {}; // 构建纯对象映射
    for (const [ref, rec] of this.cache.entries()) { // 复制全部凭据
      entries[ref] = rec; // 保持字段完整
    }
    return {
      version: 1,
      gatewayTokenEpoch: this.gatewayTokenEpoch,
      entries,
    }; // 返回版本 1 载荷
  }

  async verifyOrTightenPermissions(): Promise<
    { ok: true; warned?: boolean } | { ok: false; code: VaultErrorCode; message: string }
  > { // 校验并按需收紧目录 0700 / 文件 0600 权限，同时检测 JSON 是否损坏（零覆写）
    const secretsPath = this.paths.secretsPath(); // 获取 secrets.json 路径
    const dirPath = path.dirname(secretsPath); // 获取所属目录路径
    let warned = false; // 记录是否触发了宽权限自动收紧告警

    try {
      const dirMode = await statPermissionMode(dirPath); // 检查目录权限（目录不存在时抛 ENOENT）
      if (dirMode !== 0o700) { // 目录权限过宽（如 0755）
        await this.fsOptions.faults?.check({ stage: "chmod_dir", filePath: dirPath }); // 触发目录 chmod 故障注入点
        await this.fsOptions.writableRootGuard?.(dirPath, "chmod"); // 沙箱写前守卫
        this.fsOptions.onWriteEvent?.({ action: "chmod", path: dirPath, mode: 0o700, ts: this.clock.now() }); // 记录权限收紧事件
        await fs.chmod(dirPath, 0o700); // 收紧目录至 0700
        const afterDirMode = await statPermissionMode(dirPath); // 二次 stat 核验权限生效
        if (afterDirMode !== 0o700) { // 收紧后仍非 0700 则硬拒绝
          throw new Error(`目录权限收紧后仍为 0${afterDirMode.toString(8)}`);
        }
        warned = true; // 标记已产生脱敏告警
        this.logger.warn(`[pcc:vault] 检测到目录权限 0${dirMode.toString(8)} 过宽，已收紧至 0700`); // 打印无敏感值告警
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") { // ENOENT 表示尚未初始化目录，其余错误均拒绝
        const message = this.redactor.redactString(`无法保障 Vault 目录 0700 权限: ${(err as Error).message}`); // 脱敏错误消息
        this.lastError = { code: "SECRETS_PERM_ERROR", message }; // 记录阻断状态
        return { ok: false, code: "SECRETS_PERM_ERROR", message }; // 返回权限拒绝码
      }
    }

    let fileExists = false; // 标记 secrets.json 当前是否存在
    try {
      const fileMode = await statPermissionMode(secretsPath); // 读取文件权限位
      fileExists = true; // 文件存在
      if (fileMode !== 0o600) { // 文件权限过宽（如 0644）
        await this.fsOptions.faults?.check({ stage: "chmod_file", filePath: secretsPath }); // 触发文件 chmod 故障注入点
        await this.fsOptions.writableRootGuard?.(secretsPath, "chmod"); // 沙箱写前守卫
        this.fsOptions.onWriteEvent?.({ action: "chmod", path: secretsPath, mode: 0o600, ts: this.clock.now() }); // 记录收紧事件
        await fs.chmod(secretsPath, 0o600); // 收紧文件至 0600
        const afterFileMode = await statPermissionMode(secretsPath); // 二次 stat 复核权限
        if (afterFileMode !== 0o600) { // 收紧失败则硬拒绝
          throw new Error(`文件权限收紧后仍为 0${afterFileMode.toString(8)}`);
        }
        warned = true; // 标记已收紧并告警
        this.logger.warn(`[pcc:vault] 检测到 secrets.json 权限 0${fileMode.toString(8)} 过宽，已收紧至 0600`); // 输出脱敏告警
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") { // 非 ENOENT 表示权限收紧失败
        const message = this.redactor.redactString(`无法保障 secrets.json 0600 权限: ${(err as Error).message}`); // 脱敏错误消息
        this.lastError = { code: "SECRETS_PERM_ERROR", message }; // 记录权限错误
        return { ok: false, code: "SECRETS_PERM_ERROR", message }; // 返回权限拒绝码
      }
    }

    if (fileExists) { // 仅当文件存在时执行只读解析校验，绝不覆写坏文件
      let rawText: string; // 暂存磁盘原始文本
      try {
        rawText = await fs.readFile(secretsPath, "utf8"); // 读取 secrets.json 原始文本
      } catch (err) {
        const message = this.redactor.redactString(`读取 secrets.json 失败: ${(err as Error).message}`); // 脱敏错误
        this.lastError = { code: "SECRETS_PERM_ERROR", message }; // 记录权限/IO 错误
        return { ok: false, code: "SECRETS_PERM_ERROR", message }; // 返回拒绝
      }
      const payload = this.parsePayload(rawText); // 解析并验证 JSON 结构
      if (!payload) { // 坏 JSON 或非法结构：零覆写，保持原文件字节不动
        const message = "secrets.json 格式损坏，已拒绝读写并保留原始文件以防覆盖"; // 明确阻断提示
        this.lastError = { code: "SECRETS_CORRUPT", message }; // 锁定损坏状态
        return { ok: false, code: "SECRETS_CORRUPT", message }; // 返回 SECRETS_CORRUPT
      }
      this.syncCacheFromPayload(payload); // 同步有效载荷到热缓存
    }

    this.lastError = null; // 全部检查通过，清除错误标记
    return warned ? { ok: true, warned: true } : { ok: true }; // 返回健康结果
  }

  async reload(): Promise<{ ok: true; warned?: boolean } | { ok: false; code: VaultErrorCode; message: string }> { // 重新校验权限并从磁盘重载
    return this.verifyOrTightenPermissions(); // 复用权限与完整性检查流程
  }

  async verifyRefExistsOnDisk(ref: SecretRef): Promise<boolean> { // 复用 Vault 严格权限与完整性校验核实旧引用仍合法存在，用于失败补偿门禁
    // 改动原因：PQS-05E 修复 check.ok 走 cache.has(ref) 在 ENOENT 缺失文件时误信旧热缓存的问题，统一落入磁盘 readFile + parsePayload 实证；业务背景：防止活跃 secrets.json 缺失时补偿恢复旧绑定并丢弃 pendingRetireSecretRefs；影响范围：secrets-vault.ts、providers/rpc.ts 补偿门禁
    const check = await this.verifyOrTightenPermissions(); // 执行权限收紧预检与完整性检查（保留 ENOENT 初始化健康态与故障态语义）
    if (!check.ok && check.code === "SECRETS_CORRUPT") { // 检测到文件或条目损坏时直接拒绝
      return false; // 文件或条目损坏（缺 kind/updatedAt 或顶层状态异常）保留故障态并禁止恢复旧绑定
    }
    // 无论 check.ok（含 ENOENT 缺文件场景）还是 SECRETS_PERM_ERROR（保留 lastError 阻断态），均须读取实际磁盘文件并以 parsePayload 校验
    try {
      const rawText = await fs.readFile(this.paths.secretsPath(), "utf8"); // 读取活跃 Vault 磁盘文件（缺失或不可读则抛错拒绝）
      const payload = this.parsePayload(rawText); // 复用严格结构与条目完整性校验
      if (!payload) { // 不可解析或字段校验失败
        return false; // 不可解析或结构校验失败禁止恢复旧绑定
      }
      return Object.hasOwn(payload.entries, ref); // 仅以真实磁盘有效载荷中的键存在性作为补偿依据
    } catch {
      return false; // 活跃 Vault 文件缺失或不可读时禁止恢复旧绑定
    }
  }

  private async persistCache(): Promise<void> { // 将当前内存热缓存原子写入 secrets.json 并做权限强校验
    const secretsPath = this.paths.secretsPath(); // 目标路径
    const dirPath = path.dirname(secretsPath); // 父目录路径
    const content = `${JSON.stringify(this.buildPayloadFromCache(), null, 2)}\n`; // 格式化 JSON 便于审计

    let committedOnDisk = false; // 标记原子 rename 是否已将新内容落盘
    let permissionDriftOnDisk = false; // 标记真实磁盘目录/文件权限校验失败（需阻断后续热读直至 reload）
    try {
      await ensureDirSafe(dirPath, { ...this.fsOptions, mode: 0o700 }); // 确保父目录 0700
      const dirMode = await statPermissionMode(dirPath); // 复核目录权限
      if (dirMode !== 0o700) { // 目录权限不符硬拒绝
        permissionDriftOnDisk = true; // 实际磁盘目录权限异常需阻断热读
        throw new Error(`Vault 目录权限校验失败: 0${dirMode.toString(8)}`);
      }
      await writeFileAtomic(secretsPath, content, { ...this.fsOptions, dirMode: 0o700, fileMode: 0o600 }); // 原子写并收紧临时文件 0600
      committedOnDisk = true; // 新版 secrets.json 已通过原子 rename 落盘
      const fileMode = await statPermissionMode(secretsPath); // 写后 stat 复核 0600
      if (fileMode !== 0o600) { // 文件权限不符硬拒绝
        permissionDriftOnDisk = true; // 已落盘文件权限异常需阻断热读直至 reload 收紧
        throw new Error(`secrets.json 权限校验失败: 0${fileMode.toString(8)}`);
      }
    } catch (err) {
      if (err instanceof VaultError) throw err; // 已有结构化码直接透传
      const rawMsg = (err as Error).message ?? String(err); // 提取原始错误
      if (rawMsg.includes("SANDBOX_ESCAPE_BLOCKED")) throw err; // 沙箱逃逸错误直接透传不吞掉
      const message = this.redactor.redactString(`写入 secrets.json 权限/落盘失败: ${rawMsg}`); // 脱敏错误
      if (committedOnDisk || permissionDriftOnDisk) { // 仅当新文件已落盘或实际目录/文件权限异常时置阻断态；未落盘原子写失败保持原有健康可重试态
        this.lastError = { code: "SECRETS_PERM_ERROR", message }; // 记录权限错误
      }
      throw new VaultError("SECRETS_PERM_ERROR", message); // 转换为 SECRETS_PERM_ERROR
    }
  }

  private async ensureWritablePreflight(): Promise<void> { // 任何写入前均先校验磁盘状态与权限，杜绝覆写坏文件
    const check = await this.verifyOrTightenPermissions(); // 执行权限与损坏预检
    if (!check.ok) { // 权限或 JSON 损坏立即阻断
      throw new VaultError(check.code, check.message); // 抛结构化错误
    }
  }

  get(ref: SecretRef): string | undefined { // 从内存热缓存读取凭据（0 磁盘 I/O；损坏/权限拒绝对外显式报错）
    this.assertHealthy(); // 若处于损坏或权限拒绝态则立即抛出 VaultError
    return this.cache.get(ref)?.value; // 纯内存 O(1) 读取
  }

  has(ref: SecretRef): boolean { // 检查指定 SecretRef 是否已存在
    this.assertHealthy(); // 阻断态直接抛错
    return this.cache.has(ref); // 返回内存存在性
  }

  listRefs(): SecretRef[] { // 返回全部已登记键名列表（绝不含明文）
    this.assertHealthy(); // 阻断态直接抛错
    return Array.from(this.cache.keys()); // 返回键数组
  }

  getLastError(): { code: VaultErrorCode; message: string } | null { // 查询当前阻断性故障详情
    return this.lastError ? { ...this.lastError } : null; // 返回副本防止外部篡改
  }

  async set(ref: SecretRef, kind: SecretKind, value: string): Promise<void> { // 原子写入单条凭据并同步热缓存与脱敏器
    await this.enqueueWrite(async () => {
      await this.ensureWritablePreflight(); // 写前核验权限与现有文件完整性
      const prev = this.cache.get(ref); // 备份旧记录以便写盘失败回滚内存
      this.cache.set(ref, { kind, value, updatedAt: this.clock.isoNow() }); // 预更新内存记录
      try {
        await this.persistCache(); // 原子落盘 0600
      } catch (err) {
        if (!this.lastError) { // 未在落盘后进入阻断态时回滚内存旧值，保持与未变动磁盘一致
          if (prev) this.cache.set(ref, prev); // 写盘失败恢复内存旧值
          else this.cache.delete(ref); // 原不存在则移除
        }
        throw err; // 上抛错误
      }
      this.redactor.registerSecret(value); // 落盘成功后登记脱敏值
    });
  }

  async delete(ref: SecretRef): Promise<void> { // 原子删除单条凭据
    await this.enqueueWrite(async () => {
      await this.ensureWritablePreflight(); // 写前校验完整性与权限
      const prev = this.cache.get(ref); // 备份旧值
      if (!prev) return; // 不存在时幂等返回
      this.cache.delete(ref); // 先从缓存移除
      try {
        await this.persistCache(); // 原子落盘
      } catch (err) {
        if (!this.lastError) { // 仅当原子写未落盘替换磁盘文件时恢复内存热缓存，确保内存与磁盘一致且可重试
          this.cache.set(ref, prev); // 失败恢复内存
        }
        throw err; // 上抛错误
      }
    });
  }

  getGatewayToken(): { token: string; epoch: number; masked: string } { // 获取当前本地网关 Bearer Token（若尚未初始化则返回内存临时令牌）
    this.assertHealthy(); // 阻断态立即抛错
    const existing = this.cache.get(GATEWAY_TOKEN_SECRET_REF); // 查询内存热缓存
    if (existing) { // 已存在持久化或内存令牌
      return {
        token: existing.value,
        epoch: this.gatewayTokenEpoch,
        masked: maskSecret(existing.value),
      };
    }
    // 原因：在只读启动阶段（尚未产生写入且 secrets.json 不存在时）仍需生成进程内有效回环鉴权令牌，避免启动阶段触发静默写盘（TC-001）；影响范围：getGatewayToken。
    const generated = `pcc_${crypto.randomBytes(24).toString("hex")}`; // 生成 52 字符高熵令牌
    this.gatewayTokenEpoch = Math.max(1, this.gatewayTokenEpoch); // 设为纪元 1
    this.cache.set(GATEWAY_TOKEN_SECRET_REF, {
      kind: "gateway_token",
      value: generated,
      updatedAt: this.clock.isoNow(),
    }); // 暂存内存热缓存
    this.redactor.registerSecret(generated); // 立即注册到脱敏器
    return {
      token: generated,
      epoch: this.gatewayTokenEpoch,
      masked: maskSecret(generated),
    }; // 返回令牌视图
  }

  async ensureGatewayTokenPersisted(): Promise<{ token: string; epoch: number; masked: string }> { // 在显式写操作（如接管或轮换）前确保网关令牌已持久化至 0600 secrets.json
    return this.enqueueWrite(async () => {
      await this.ensureWritablePreflight(); // 核验权限与文件完整性
      const existing = this.cache.get(GATEWAY_TOKEN_SECRET_REF); // 检查是否已有令牌
      if (existing && this.gatewayTokenEpoch > 0) { // 已存在时检查文件是否已落盘
        try {
          await fs.access(this.paths.secretsPath()); // 确认磁盘文件存在
          return { token: existing.value, epoch: this.gatewayTokenEpoch, masked: maskSecret(existing.value) };
        } catch {
          // 尚未落盘则继续持久化
        }
      }
      const token = existing?.value ?? `pcc_${crypto.randomBytes(24).toString("hex")}`; // 复用内存令牌或生成新令牌
      const prevEpoch = this.gatewayTokenEpoch; // 备份旧纪元
      const prevRec = existing; // 备份旧记录
      this.gatewayTokenEpoch = Math.max(1, this.gatewayTokenEpoch); // 确保纪元 >= 1
      this.cache.set(GATEWAY_TOKEN_SECRET_REF, {
        kind: "gateway_token",
        value: token,
        updatedAt: this.clock.isoNow(),
      }); // 写入缓存
      try {
        await this.persistCache(); // 原子落盘 0600
      } catch (err) {
        this.gatewayTokenEpoch = prevEpoch; // 失败回滚内存纪元
        if (prevRec) this.cache.set(GATEWAY_TOKEN_SECRET_REF, prevRec);
        else this.cache.delete(GATEWAY_TOKEN_SECRET_REF);
        throw err; // 上抛错误
      }
      this.redactor.registerSecret(token); // 注册脱敏
      return { token, epoch: this.gatewayTokenEpoch, masked: maskSecret(token) }; // 返回已持久化令牌
    });
  }

  async rotateGatewayToken(): Promise<{ epoch: number; masked: string }> { // 显式轮换本地网关 Token 并单调递增纪元（使旧自检失效）
    return this.enqueueWrite(async () => {
      await this.ensureWritablePreflight(); // 写前核验权限与 JSON 完整性
      const nextToken = `pcc_${crypto.randomBytes(24).toString("hex")}`; // 生成全新高熵令牌
      const prevEpoch = this.gatewayTokenEpoch; // 备份旧纪元
      const prevRec = this.cache.get(GATEWAY_TOKEN_SECRET_REF); // 备份旧记录
      this.gatewayTokenEpoch = Math.max(1, prevEpoch + 1); // 单调递增纪元
      this.cache.set(GATEWAY_TOKEN_SECRET_REF, {
        kind: "gateway_token",
        value: nextToken,
        updatedAt: this.clock.isoNow(),
      }); // 更新内存记录
      try {
        await this.persistCache(); // 原子落盘 0600
      } catch (err) {
        this.gatewayTokenEpoch = prevEpoch; // 落盘失败恢复旧纪元
        if (prevRec) this.cache.set(GATEWAY_TOKEN_SECRET_REF, prevRec);
        else this.cache.delete(GATEWAY_TOKEN_SECRET_REF);
        throw err; // 上抛错误
      }
      this.redactor.registerSecret(nextToken); // 登记新令牌到脱敏器
      return { epoch: this.gatewayTokenEpoch, masked: maskSecret(nextToken) }; // 返回新纪元与脱敏掩码
    });
  }
}
