import crypto from "node:crypto"; // 引入随机后缀生成唯一快照 ID
import fs from "node:fs/promises"; // 引入文件系统读写接口
import path from "node:path"; // 引入快照目录与 blob 路径拼接
import {
  type ManagedTargetId,
  type SnapshotFileEntry,
  type SnapshotKind,
  type SnapshotManifest,
  SnapshotManifestSchema,
  type SnapshotSummary,
  type TakeoverDimension,
} from "../../shared/types"; // 引入快照清单与摘要契约类型
import {
  type AtomicFsOptions,
  ensureDirSafe,
  type PreloadedFileEntry,
  readFileAnchor,
  removeFileSafe,
  sha256Buffer,
  writeFileAtomic,
} from "./atomic-fs"; // 引入带沙箱守卫的原子文件工具与单次预加载快照类型
import { HermesClientAdapter } from "./adapters/hermes";
import { AgyClientAdapter } from "./adapters/agy";
import { assertSafeNoSymlinkPath } from "./adapters/isolated-types";
import type { Clock } from "./clock"; // 引入可注入时钟
import type { PathResolver } from "./paths"; // 引入可注入路径解析器

// 改动原因：实现 CONTRACT-PCC-pcc-005 不可变快照服务（0700/0600 权限、全量 SHA-256 完整性校验、existed=false 删除恢复与磁盘一致性比对）；业务背景：支撑 Takeover 与双前像 Restore 零数据丢失（TC-002/004）；影响范围：server/core/takeover-tx.ts、M4 hooks

export interface SnapshotCreateMeta { // 拍摄快照附加元数据（03 §4.2.1）
  opId: string; // 关联操作 opId
  profile?: string;
  kind: SnapshotKind; // 快照类别（takeover / restore_pre_image / hook_edit）
  dimensions?: TakeoverDimension[]; // 关联接管维度
  port: number; // 当时网关端口
  preloadedFiles?: ReadonlyMap<string, PreloadedFileEntry>; // 可选单次预加载缓存（写前复验磁盘未漂移后直接复用其字节，零二次读分叉）
}

export interface SnapshotRestoreOptions { // 恢复快照时的可选事务参数
  opId?: string; // 关联操作 opId
  isRollback?: boolean; // 是否处于失败反向回滚阶段（决定故障点 stage 与逆序恢复）
}

export interface SnapshotService { // 冻结给 T0 与 M4 消费的快照服务接口（03 §4.2.1）
  create(targetId: ManagedTargetId, files: string[], meta: SnapshotCreateMeta): Promise<SnapshotManifest>; // 拍摄不可变快照
  verifyIntegrity(
    snapshotId: string,
  ): Promise<{ ok: true; manifest: SnapshotManifest } | { ok: false; code: "SNAPSHOT_CORRUPT"; message: string }>; // 全量核验 manifest 与全部 blob 哈希
  restoreFiles(snapshotId: string, options?: SnapshotRestoreOptions): Promise<void>; // 逐文件原子恢复（existed=false 删除新建文件）
  list(targetId?: ManagedTargetId): Promise<SnapshotSummary[]>; // 列出历史快照摘要（按时间倒序）
  matchesCurrentDisk(manifest: SnapshotManifest): Promise<boolean>; // 判断当前磁盘存在性与字节哈希是否与指定快照 100% 一致
}

export interface FileSnapshotServiceOptions extends AtomicFsOptions { // FileSnapshotService 构造选项
  paths: PathResolver; // 路径解析器
  clock: Clock; // 可注入时钟
}

export class FileSnapshotService implements SnapshotService { // 基于 ~/.paseo/control-center/snapshots/<id>/ 的本地快照实现
  private readonly paths: PathResolver; // 路径解析器
  private readonly clock: Clock; // 可注入时钟
  private readonly fsOptions: AtomicFsOptions; // 原子写与沙箱接缝选项
  private seq = 0; // 进程内单调递增序号，确保同毫秒内多份快照 ID 绝对唯一

  constructor(options: FileSnapshotServiceOptions) { // 初始化快照服务
    this.paths = options.paths; // 保存路径解析器
    this.clock = options.clock; // 保存时钟
    this.fsOptions = {
      writableRootGuard: options.writableRootGuard,
      faults: options.faults,
      onWriteEvent: options.onWriteEvent,
    }; // 保存文件系统接缝选项
  }

  private nextSnapshotId(targetId: ManagedTargetId, kind: SnapshotKind): string { // 生成可读且全局唯一的快照 ID
    this.seq += 1; // 递增进程内序号
    const ts = this.clock.isoNow().replace(/[-:.TZ]/g, ""); // 格式化紧凑 UTC 时间戳
    const rand = crypto.randomBytes(4).toString("hex"); // 附加 8 位随机十六进制后缀
    return `snap_${ts}_${targetId}_${kind}_${this.seq}_${rand}`; // 拼接不可冲突快照 ID
  }

  // 还原依据原配置档重新计算路径，不能直接信任快照清单中的绝对路径。
  private async checkScope(target: ManagedTargetId, files: string[], profile?: string): Promise<void> {
    if (target !== "hermes" && target !== "agy") return;
    const allowed = target === "hermes"
      ? new HermesClientAdapter(this.paths, profile).getManagedFiles()
      : [...new AgyClientAdapter(this.paths).getManagedFiles(), this.paths.agyHooksConfigPath()];
    if (!files.length || files.some((file) => !allowed.includes(file))) throw new Error("快照路径与目标不匹配");
    for (const file of files) await assertSafeNoSymlinkPath(this.paths.homeDir(), file);
  }

  async create(targetId: ManagedTargetId, files: string[], meta: SnapshotCreateMeta): Promise<SnapshotManifest> { // 拍摄指定目标文件集的不可变快照（目录 0700、文件 0600）
    const faultStage = meta.kind === "restore_pre_image" ? "restore_pre_image" : "snapshot_create"; // 区分接管前像与还原前像故障点
    await this.fsOptions.faults?.check({ stage: faultStage, opId: meta.opId, targetId }); // 触发快照创建故障注入点

    const uniqueFiles = Array.from(new Set(files));
    await this.checkScope(targetId, uniqueFiles, meta.profile);
    if (meta.preloadedFiles) { // 在首个持久化写入（ensureDirSafe）之前校验磁盘未在锁等待/故障点后漂移
      for (const originalPath of uniqueFiles) {
        const expected = meta.preloadedFiles.get(originalPath);
        if (!expected) continue;
        const liveAnchor = await readFileAnchor(originalPath);
        if (liveAnchor.existed !== expected.existed || liveAnchor.sha256 !== expected.sha256) {
          const staleErr = new Error(`目标文件在快照创建前发生变化: ${originalPath}`) as Error & { code?: string };
          staleErr.code = "PREVIEW_STALE";
          throw staleErr;
        }
      }
    }

    const snapshotId = this.nextSnapshotId(targetId, meta.kind); // 分配唯一快照 ID
    const snapshotPath = this.paths.snapshotDir(snapshotId); // 计算快照目录路径

    await ensureDirSafe(this.paths.snapshotsDir(), { ...this.fsOptions, mode: 0o700, opId: meta.opId }); // 确保根 snapshots 目录 0700
    await ensureDirSafe(snapshotPath, { ...this.fsOptions, mode: 0o700, opId: meta.opId }); // 确保单次快照目录 0700

    const entries: SnapshotFileEntry[] = []; // 收集逐文件备份元数据
    for (let i = 0; i < uniqueFiles.length; i += 1) { // 依次备份每个目标文件
      const originalPath = uniqueFiles[i]!; // 当前目标文件绝对路径
      const preloaded = meta.preloadedFiles?.get(originalPath);
      let content: Buffer | null = null; // 文件字节缓存
      let mode: number | null = null; // 原文件权限位
      if (preloaded) {
        content = preloaded.bytes;
        mode = preloaded.mode;
      } else {
        try {
          const [buf, stat] = await Promise.all([fs.readFile(originalPath), fs.stat(originalPath)]); // 读取原字节与原权限
          content = buf; // 保存字节
          mode = stat.mode & 0o777; // 提取低 9 位权限
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") { // 非 ENOENT 读取异常直接中止
            throw err;
          }
        }
      }

      if (content !== null) { // 文件存在时落盘独立 blob 并记录 SHA-256
        const sha256 = sha256Buffer(content); // 计算字节 SHA-256
        const blobName = `file-${i}.blob`; // 生成固定 blob 文件名
        const blobPath = path.join(snapshotPath, blobName); // 拼接 blob 绝对路径
        await writeFileAtomic(blobPath, content, {
          ...this.fsOptions,
          dirMode: 0o700,
          fileMode: 0o600,
          opId: meta.opId,
        }); // 0600 原子落盘原字节
        entries.push({
          originalPath,
          existed: true,
          sha256,
          blobName,
          mode,
        }); // 记录存在态条目
      } else { // 文件原本不存在时显式记录 existed=false（还原时删除新建文件）
        entries.push({
          originalPath,
          existed: false,
          sha256: null,
          blobName: null,
          mode: null,
        }); // 记录缺失态条目
      }
    }

    const manifest: SnapshotManifest = { // 组装完整不可变快照清单
      version: 1,
      snapshotId,
      snapshotPath,
      targetId,
      opId: meta.opId,
      kind: meta.kind,
      profile: meta.profile,
      ...(meta.dimensions ? { dimensions: [...meta.dimensions] } : {}),
      port: meta.port,
      createdAt: this.clock.isoNow(),
      files: entries,
    };

    const manifestPath = path.join(snapshotPath, "manifest.json"); // 计算 manifest.json 路径
    await writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
      ...this.fsOptions,
      dirMode: 0o700,
      fileMode: 0o600,
      opId: meta.opId,
    }); // 0600 原子写清单（清单落盘视为快照持久化完成）
    return manifest; // 返回已持久化清单
  }

  async verifyIntegrity(
    snapshotId: string,
  ): Promise<{ ok: true; manifest: SnapshotManifest } | { ok: false; code: "SNAPSHOT_CORRUPT"; message: string }> { // 全量校验快照清单与每个 blob 文件的 SHA-256 完整性
    const snapshotPath = this.paths.snapshotDir(snapshotId); // 定位快照目录
    const manifestPath = path.join(snapshotPath, "manifest.json"); // 定位清单文件

    let rawManifest: string; // 暂存清单原文
    try {
      rawManifest = await fs.readFile(manifestPath, "utf8"); // 读取 manifest.json
    } catch {
      return { ok: false, code: "SNAPSHOT_CORRUPT", message: `快照清单缺失或不可读: ${snapshotId}` }; // 缺失清单判定损坏
    }

    let parsedJson: unknown; // 暂存 JSON 解析结果
    try {
      parsedJson = JSON.parse(rawManifest); // 解析 JSON
    } catch {
      return { ok: false, code: "SNAPSHOT_CORRUPT", message: `快照清单 JSON 语法损坏: ${snapshotId}` }; // 坏 JSON 判定损坏
    }

    const validated = SnapshotManifestSchema.safeParse(parsedJson); // 使用 Zod 严格校验结构
    if (!validated.success || validated.data.snapshotId !== snapshotId) { // 结构不符或 ID 不匹配判定损坏
      return { ok: false, code: "SNAPSHOT_CORRUPT", message: `快照清单结构校验失败: ${snapshotId}` };
    }

    const manifest = validated.data;
    try {
      await this.checkScope(manifest.targetId, manifest.files.map((f) => f.originalPath), manifest.profile);
    } catch {
      return { ok: false, code: "SNAPSHOT_CORRUPT", message: "快照目标路径不安全或与配置档不符" };
    }
    for (const entry of manifest.files) { // 逐条核对 blob 存在性与字节哈希
      if (!entry.existed) { // 原不存在条目必须无 blob 与无 sha256
        if (entry.blobName !== null || entry.sha256 !== null) {
          return { ok: false, code: "SNAPSHOT_CORRUPT", message: `快照缺失条目元数据异常: ${entry.originalPath}` };
        }
        continue; // 校验下一条
      }
      if (!entry.blobName || !entry.sha256) { // 原存在条目缺少 blobName 或 sha256
        return { ok: false, code: "SNAPSHOT_CORRUPT", message: `快照条目缺少 blob 或哈希: ${entry.originalPath}` };
      }
      const blobPath = path.join(snapshotPath, entry.blobName); // 定位 blob 文件
      try {
        const bytes = await fs.readFile(blobPath); // 读取 blob 原始字节
        const actualHash = sha256Buffer(bytes); // 重算 SHA-256
        if (actualHash !== entry.sha256) { // 任一字节被篡改立即失败
          return {
            ok: false,
            code: "SNAPSHOT_CORRUPT",
            message: `快照文件哈希不匹配: ${entry.blobName}`,
          };
        }
      } catch {
        return {
          ok: false,
          code: "SNAPSHOT_CORRUPT",
          message: `快照备份文件缺失或不可读: ${entry.blobName}`,
        };
      }
    }

    return { ok: true, manifest }; // 全部文件完整无损
  }

  async matchesCurrentDisk(manifest: SnapshotManifest): Promise<boolean> { // 判断当前磁盘全部目标文件是否与指定快照 100% 一致
    for (const entry of manifest.files) { // 逐文件对比存在性与 SHA-256
      const current = await readFileAnchor(entry.originalPath); // 只读计算磁盘当前锚点
      if (current.existed !== entry.existed) return false; // 存在性不一致返回 false
      if (current.sha256 !== entry.sha256) return false; // 字节哈希不一致返回 false
    }
    return true; // 全部文件存在性与字节 100% 匹配
  }

  async restoreFiles(snapshotId: string, options: SnapshotRestoreOptions = {}): Promise<void> { // 按已校验快照逐文件原子恢复（失败时不吞错交由事务层回滚）
    const check = await this.verifyIntegrity(snapshotId); // 恢复前强制校验快照完整性
    if (!check.ok) { // 损坏快照严禁写入目标文件
      const err = new Error(check.message) as Error & { code?: string }; // 构造带 code 的错误
      err.code = check.code; // 附带 SNAPSHOT_CORRUPT
      throw err; // 立即中止
    }

    const { manifest } = check; // 获取已校验清单
    const snapshotPath = this.paths.snapshotDir(snapshotId); // 快照目录路径
    const orderedEntries = options.isRollback ? [...manifest.files].reverse() : manifest.files; // 回滚阶段逆序恢复，正常还原按顺序恢复
    const stage = options.isRollback ? "rollback_restore" : "restore_file"; // 映射故障注入阶段

    for (let i = 0; i < orderedEntries.length; i += 1) { // 逐文件执行恢复
      const entry = orderedEntries[i]!; // 当前条目
      await this.fsOptions.faults?.check({
        stage,
        opId: options.opId,
        targetId: manifest.targetId,
        filePath: entry.originalPath,
        fileIndex: i,
      }); // 触发恢复或回滚阶段故障注入点

      await this.checkScope(manifest.targetId, [entry.originalPath], manifest.profile);
      if (entry.existed && entry.blobName) { // 原文件存在时按 blob 原字节原子写回
        const bytes = await fs.readFile(path.join(snapshotPath, entry.blobName)); // 读取原始字节
        await writeFileAtomic(entry.originalPath, bytes, {
          ...this.fsOptions,
          fileMode: entry.mode ?? 0o600,
          opId: options.opId,
        }); // 原子恢复字节与权限
      } else { // 原文件不存在时删除接管/变更阶段新建的文件
        await removeFileSafe(entry.originalPath, {
          ...this.fsOptions,
          opId: options.opId,
        }); // 安全删除新建文件（忽略 ENOENT）
      }
    }
  }

  async list(targetId?: ManagedTargetId): Promise<SnapshotSummary[]> { // 只读列出历史快照摘要（按 createdAt 倒序）
    const rootDir = this.paths.snapshotsDir(); // 快照根目录
    let dirEntries: string[]; // 目录列表
    try {
      dirEntries = await fs.readdir(rootDir); // 读取所有快照子目录名
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return []; // 尚无快照返回空数组（零写入）
      throw err; // 其余错误上抛
    }

    const summaries: SnapshotSummary[] = []; // 收集有效快照摘要
    for (const id of dirEntries) { // 遍历子目录
      const manifestPath = path.join(rootDir, id, "manifest.json"); // 拼清单路径
      try {
        const raw = await fs.readFile(manifestPath, "utf8"); // 读取清单
        const parsed = SnapshotManifestSchema.safeParse(JSON.parse(raw)); // 校验格式
        if (!parsed.success) continue; // 忽略非合法清单
        const m = parsed.data; // 取合法清单
        if (targetId && m.targetId !== targetId) continue; // 按目标过滤
        summaries.push({
          snapshotId: m.snapshotId,
          snapshotPath: m.snapshotPath,
          targetId: m.targetId,
          opId: m.opId,
          kind: m.kind,
          profile: m.profile,
          ...(m.dimensions ? { dimensions: m.dimensions } : {}),
          port: m.port,
          createdAt: m.createdAt,
          fileCount: m.files.length,
        }); // 收集精简摘要
      } catch {
        // 忽略临时或不可读目录项，避免单条坏快照阻断列表展示
      }
    }

    summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt)); // 按时间倒序排列
    return summaries; // 返回排序后摘要列表
  }
}
