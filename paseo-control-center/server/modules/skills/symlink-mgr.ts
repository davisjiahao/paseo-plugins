import fs from "node:fs/promises"; // 引入异步文件系统 API 执行排他 symlink 与受控 unlink
import path from "node:path"; // 引入路径工具构造权威源与目标软链路径
import { type AtomicFsOptions, ensureDirSafe } from "../../core/atomic-fs"; // 引入受沙箱守卫保护的目录创建与写观测接缝
import type { FaultInjector } from "../../core/faults"; // 引入可控故障/屏障注入接缝（用于 TC-022 TOCTOU 竞态验证）
import type { PathResolver } from "../../core/paths"; // 引入可注入路径解析器
import type { Redactor } from "../../core/redactor"; // 引入统一脱敏器
import { inspectSingleSkillLink } from "./scanner"; // 复用只读单链状态判定函数
import {
  isSandboxEscapeError,
  isValidSkillSlug,
  resolveCliSkillsDir,
  type SkillCliTargetId,
  type SkillMutationResult,
} from "./types"; // 引入共享领域类型、路径映射与 Slug 安全校验

// 改动原因：实现排他防竞态 5-CLI Skill 软链治理器 ExclusiveSymlinkMgr；业务背景：严格落地 DEC-PCC-pcc-008 与 TC-PCC-pcc-022（lstat 预检 + 排他 fs.symlink，遇实体目录/普通文件或 EEXIST 竞态立即拒绝且 unlink/rm 次数严格为 0，禁用仅删符号链接绝不删权威源，修复仅替换已确认的符号链接）；影响范围：server/modules/skills/symlink-mgr.ts

export interface SymlinkMgrDeps { // ExclusiveSymlinkMgr 构造依赖
  readonly paths: PathResolver; // 可注入路径解析器
  readonly faults: FaultInjector; // 故障与竞态屏障注入器
  readonly redactor: Redactor; // 统一脱敏器
  readonly fsOptions: AtomicFsOptions; // 含 writableRootGuard 与 onWriteEvent 的文件系统接缝
  readonly beforeSymlink?: (ctx: {
    slug: string;
    targetId: SkillCliTargetId;
    sourceDir: string;
    linkPath: string;
  }) => Promise<void> | void; // 可选单测直注屏障接缝（位于 lstat 确认不存在之后、fs.symlink 之前）
}

/**
 * 将冲突类型转为带明确类型与精确路径的中文拒绝说明。
 */
function formatConflictMessage(
  conflictKind: "conflict_dir" | "conflict_file" | "existing_entry",
  linkPath: string,
  viaEexist = false,
): string {
  const kindLabel =
    conflictKind === "conflict_dir"
      ? "实体目录 (conflict_dir)"
      : conflictKind === "conflict_file"
        ? "普通文件 (conflict_file)"
        : "已存在非空目标"; // 明确区分目录与文件冲突类型
  const raceTag = viaEexist ? "（排他创建遇 EEXIST 竞态）" : ""; // 标明是否命中内核 EEXIST 排他拦截
  return `目标路径存在${kindLabel}${raceTag}，已拒绝覆写且未执行删除：${linkPath}`; // 返回含精确类型与路径的错误文案
}

/**
 * 排他防竞态 5-CLI Skill 软链治理器（严格遵守 SandboxPathGuard realpath 校验与零覆写红线）。
 */
export class ExclusiveSymlinkMgr {
  private readonly deps: SymlinkMgrDeps; // 持有全部依赖接缝

  constructor(deps: SymlinkMgrDeps) { // 构造软链治理器
    this.deps = deps; // 绑定依赖
  }

  /**
   * 校验权威源 `~/.agents/skills/<slug>/SKILL.md` 真实存在并返回权威目录绝对路径与 realpath。
   */
  private async resolveAuthoritySkill(
    slug: string,
  ): Promise<{ ok: true; sourceDir: string; sourceReal: string } | { ok: false; code: string; message: string }> {
    const sourceDir = path.join(this.deps.paths.skillsAuthorityDir(), slug); // 拼接权威源技能目录
    const skillMdPath = path.join(sourceDir, "SKILL.md"); // 拼接必需的 SKILL.md 路径
    try {
      const st = await fs.stat(skillMdPath); // 确认 SKILL.md 存在且为文件（跟随权威源自身软链）
      if (!st.isFile()) {
        return { ok: false, code: "SKILL_NOT_FOUND", message: `权威源路径缺少合法 SKILL.md：${sourceDir}` };
      }
      const sourceReal = await fs.realpath(sourceDir).catch(() => path.resolve(sourceDir)); // 计算权威源真实路径
      return { ok: true, sourceDir, sourceReal }; // 返回权威源路径
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { ok: false, code: "SKILL_NOT_FOUND", message: `权威源中未找到技能 "${slug}"（缺少 SKILL.md）` };
      }
      const msg = err instanceof Error ? err.message : String(err); // 提取其他 IO 异常
      return { ok: false, code: "SKILL_AUTHORITY_ERROR", message: this.deps.redactor.redactString(`校验权威源失败：${msg}`) };
    }
  }

  /**
   * 仅当 CLI 技能父目录尚不存在时安全创建它（经过 writableRootGuard，避免多余 mkdir 事件）。
   */
  private async ensureCliSkillsDirExists(cliSkillsDir: string): Promise<void> {
    try {
      const lstat = await fs.lstat(cliSkillsDir); // 检查父目录本身（不解引用，防止符号链接父目录绕过守卫）
      if (lstat.isSymbolicLink()) { // 若父目录本身是软链，必须经 writableRootGuard 校验其真实指向在沙箱内
        await this.deps.fsOptions.writableRootGuard?.(cliSkillsDir, "symlink");
      }
      return; // 父目录已存在无需重复 mkdir
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; // 非 ENOENT 上抛
    }
    await ensureDirSafe(cliSkillsDir, this.deps.fsOptions); // 不存在时通过受守卫的 ensureDirSafe 创建
  }

  /**
   * 在 EEXIST 竞态捕获后以只读 lstat 识别实际冲突类型（严禁在此处调用任何 unlink/rm）。
   */
  private async classifyConflictAfterEexist(linkPath: string): Promise<"conflict_dir" | "conflict_file" | "existing_entry"> {
    try {
      const st = await fs.lstat(linkPath); // 只读查看竞态创建出的节点类型
      if (st.isDirectory()) return "conflict_dir"; // 实体目录冲突
      if (!st.isSymbolicLink()) return "conflict_file"; // 普通文件冲突
      return "existing_entry"; // 其他并发软链冲突
    } catch {
      return "existing_entry"; // 极端并发下无法读取时保守归类
    }
  }

  /**
   * 启用软链：lstat 预检 + 原子排他 `fs.symlink(sourceDir, linkPath)`，遇冲突或 EEXIST 立即拒绝且 0 次 unlink/rm。
   */
  async enableLink(slug: string, targetId: SkillCliTargetId): Promise<SkillMutationResult> {
    if (!isValidSkillSlug(slug)) { // 阻断路径穿越 slug
      return { ok: false, code: "INVALID_SKILL_SLUG", message: `非法技能标识 "${slug}"` };
    }
    const auth = await this.resolveAuthoritySkill(slug); // 校验权威源存在合法 SKILL.md
    if (!auth.ok) return auth; // 权威源缺失直接拒绝

    const cliSkillsDir = resolveCliSkillsDir(this.deps.paths, targetId); // 解析目标 CLI 主技能目录
    const linkPath = path.join(cliSkillsDir, slug); // 拼接目标软链路径

    try {
      // 1. 任何写/软链前必须经 SandboxPathGuard realpath 校验（覆盖权威源与目标路径及软链父目录）
      await this.deps.fsOptions.writableRootGuard?.(auth.sourceDir, "symlink");
      await this.deps.fsOptions.writableRootGuard?.(linkPath, "symlink");
      await this.ensureCliSkillsDirExists(cliSkillsDir); // 必要时安全创建父目录
      await this.deps.fsOptions.writableRootGuard?.(linkPath, "symlink"); // 二次复核父目录就绪后的真实落点

      // 2. 真实 lstat 预检（严禁对实体目录或普通文件调用 unlink/rm）
      const inspected = await inspectSingleSkillLink(linkPath, auth.sourceReal); // 探测当前 6 态
      if (inspected.state === "linked") { // 已指向权威源时幂等成功
        return { ok: true, slug, targetId, state: "linked" };
      }
      if (inspected.state === "conflict_dir" || inspected.state === "conflict_file") {
        return {
          ok: false,
          code: "SKILL_PATH_CONFLICT",
          message: formatConflictMessage(inspected.state, linkPath, false),
        };
      }
      if (inspected.state === "broken" || inspected.state === "drifted") { // 断链或漂移要求走显式修复动作
        return {
          ok: false,
          code: "SKILL_LINK_NEEDS_REPAIR",
          message: `目标路径当前为 ${inspected.state} 软链（${linkPath}），请执行显式修复动作`,
        };
      }

      // 3. lstat 确认不存在（unlinked）后、排他 fs.symlink 之前触发可控屏障点（供 TC-022 注入 TOCTOU EEXIST）
      await this.deps.faults.check({ stage: "file_write", targetId, filePath: linkPath });
      await this.deps.beforeSymlink?.({ slug, targetId, sourceDir: auth.sourceDir, linkPath });

      // 4. 直接执行内核原子排他 fs.symlink（遇 EEXIST 立即捕获并拒绝，严禁 unlink/rm）
      try {
        await fs.symlink(auth.sourceDir, linkPath); // 排他创建指向权威源的符号链接
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") { // TOCTOU 竞态命中内核排他保护
          const kind = await this.classifyConflictAfterEexist(linkPath); // 只读识别冲突类型
          return {
            ok: false,
            code: "SKILL_PATH_CONFLICT",
            message: formatConflictMessage(kind, linkPath, true),
          };
        }
        throw err; // 其他系统错误上抛至外层统一处理
      }

      return { ok: true, slug, targetId, state: "linked" }; // 返回创建成功
    } catch (err) {
      if (isSandboxEscapeError(err)) { // 沙箱逃逸守卫阻断
        return { ok: false, code: "SANDBOX_ESCAPE_BLOCKED", message: this.deps.redactor.redactString((err as Error).message) };
      }
      const msg = err instanceof Error ? err.message : String(err); // 提取错误摘要
      return { ok: false, code: "SKILL_SYMLINK_FAILED", message: this.deps.redactor.redactString(`创建软链失败：${msg}`) };
    }
  }

  /**
   * 禁用软链：仅当 `lstat` 确认为符号链接时才调用 `fs.unlink`，绝不删除权威源、实体目录或普通文件。
   */
  async disableLink(slug: string, targetId: SkillCliTargetId): Promise<SkillMutationResult> {
    if (!isValidSkillSlug(slug)) { // 阻断非法 slug
      return { ok: false, code: "INVALID_SKILL_SLUG", message: `非法技能标识 "${slug}"` };
    }

    const cliSkillsDir = resolveCliSkillsDir(this.deps.paths, targetId); // 解析目标 CLI 技能目录
    const linkPath = path.join(cliSkillsDir, slug); // 拼接待移除软链路径

    try {
      let lstat: Awaited<ReturnType<typeof fs.lstat>>; // 不解引用探测目标节点
      try {
        lstat = await fs.lstat(linkPath); // 预检目标类型
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") { // 本就不存在时幂等返回 unlinked
          return { ok: true, slug, targetId, state: "unlinked" };
        }
        throw err; // 其余异常上抛
      }

      // 强拦截非符号链接：绝不对实体目录或普通文件执行 unlink/rm
      if (lstat.isDirectory()) {
        return {
          ok: false,
          code: "SKILL_PATH_CONFLICT",
          message: formatConflictMessage("conflict_dir", linkPath, false),
        };
      }
      if (!lstat.isSymbolicLink()) {
        return {
          ok: false,
          code: "SKILL_PATH_CONFLICT",
          message: formatConflictMessage("conflict_file", linkPath, false),
        };
      }

      // 仅对已确认的符号链接执行沙箱守卫校验与 unlink（不跟随软链，权威源绝对安全）
      await this.deps.fsOptions.writableRootGuard?.(linkPath, "unlink");
      this.deps.fsOptions.onWriteEvent?.({ action: "unlink", path: linkPath, ts: Date.now() }); // 记录受控 unlink 事件
      await fs.unlink(linkPath); // 仅删除软链自身
      return { ok: true, slug, targetId, state: "unlinked" }; // 返回已移除状态
    } catch (err) {
      if (isSandboxEscapeError(err)) { // 沙箱逃逸拦截
        return { ok: false, code: "SANDBOX_ESCAPE_BLOCKED", message: this.deps.redactor.redactString((err as Error).message) };
      }
      const msg = err instanceof Error ? err.message : String(err); // 提取异常说明
      return { ok: false, code: "SKILL_UNLINK_FAILED", message: this.deps.redactor.redactString(`移除软链失败：${msg}`) };
    }
  }

  /**
   * 显式修复断链或漂移软链：仅当 `lstat` 确认为符号链接时先 `unlink` 旧链再排他 `fs.symlink` 指向权威源。
   */
  async repairLink(slug: string, targetId: SkillCliTargetId): Promise<SkillMutationResult> {
    if (!isValidSkillSlug(slug)) { // 阻断非法 slug
      return { ok: false, code: "INVALID_SKILL_SLUG", message: `非法技能标识 "${slug}"` };
    }
    const auth = await this.resolveAuthoritySkill(slug); // 确认权威源存在合法 SKILL.md
    if (!auth.ok) return auth; // 权威源缺失拒绝修复

    const cliSkillsDir = resolveCliSkillsDir(this.deps.paths, targetId); // 解析 CLI 主目录
    const linkPath = path.join(cliSkillsDir, slug); // 拼接目标软链路径

    try {
      await this.deps.fsOptions.writableRootGuard?.(auth.sourceDir, "symlink"); // 校验权威源位于沙箱内

      let lstat: Awaited<ReturnType<typeof fs.lstat>>; // 预检目标路径真实类型
      try {
        lstat = await fs.lstat(linkPath); // 不解引用探测
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          return {
            ok: false,
            code: "SKILL_LINK_NOT_FOUND",
            message: `目标路径不存在待修复软链（${linkPath}），请直接使用启用操作`,
          };
        }
        throw err;
      }

      // 严禁在修复分支删除实体目录或普通文件
      if (lstat.isDirectory()) {
        return {
          ok: false,
          code: "SKILL_PATH_CONFLICT",
          message: formatConflictMessage("conflict_dir", linkPath, false),
        };
      }
      if (!lstat.isSymbolicLink()) {
        return {
          ok: false,
          code: "SKILL_PATH_CONFLICT",
          message: formatConflictMessage("conflict_file", linkPath, false),
        };
      }

      // 若已是有效指向权威源的软链，则幂等返回 linked
      const current = await inspectSingleSkillLink(linkPath, auth.sourceReal);
      if (current.state === "linked") {
        return { ok: true, slug, targetId, state: "linked" };
      }

      // 1. 仅移除已确认为符号链接的断链/漂移软链
      await this.deps.fsOptions.writableRootGuard?.(linkPath, "unlink");
      this.deps.fsOptions.onWriteEvent?.({ action: "unlink", path: linkPath, ts: Date.now() });
      await fs.unlink(linkPath);

      // 2. 重建前再次校验沙箱落点与可控屏障点，采用排他 fs.symlink 绝不二次删除
      await this.deps.fsOptions.writableRootGuard?.(linkPath, "symlink");
      await this.deps.faults.check({ stage: "file_write", targetId, filePath: linkPath });
      await this.deps.beforeSymlink?.({ slug, targetId, sourceDir: auth.sourceDir, linkPath });

      try {
        await fs.symlink(auth.sourceDir, linkPath); // 排他创建指向权威源的新软链
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") { // 若 unlink 后被并发进程抢占，立即拒绝绝不再删
          const kind = await this.classifyConflictAfterEexist(linkPath);
          return {
            ok: false,
            code: "SKILL_PATH_CONFLICT",
            message: formatConflictMessage(kind, linkPath, true),
          };
        }
        throw err;
      }

      return { ok: true, slug, targetId, state: "linked" }; // 返回修复成功
    } catch (err) {
      if (isSandboxEscapeError(err)) { // 沙箱逃逸拦截
        return { ok: false, code: "SANDBOX_ESCAPE_BLOCKED", message: this.deps.redactor.redactString((err as Error).message) };
      }
      const msg = err instanceof Error ? err.message : String(err); // 提取异常摘要
      return { ok: false, code: "SKILL_REPAIR_FAILED", message: this.deps.redactor.redactString(`修复软链失败：${msg}`) };
    }
  }
}
