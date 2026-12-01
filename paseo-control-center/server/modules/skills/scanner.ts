import fs from "node:fs/promises"; // 引入异步文件系统 API 执行严格只读扫描
import path from "node:path"; // 引入路径工具拼接并解析软链目标
import type { PathResolver } from "../../core/paths"; // 引入可注入路径解析器
import { extractSkillMetadataForScan } from "./doc-editor"; // 引入 SKILL.md 元数据摘要提取函数
import {
  type AgyReadonlyDirReport,
  type AgyReadonlyEntry,
  type AgyReadonlyInfo,
  type AgySkillsJsonReport,
  isValidSkillSlug,
  resolveAgyReadonlyPaths,
  resolveCliSkillsDir,
  SKILL_CLI_TARGETS,
  type SkillCliTargetId,
  type SkillLinkEntry,
  type SkillSummary,
  type SkillsScanResult,
} from "./types"; // 引入 M3 领域类型与路径映射

// 改动原因：实现严格只读的 Skills 权威源与 5-CLI 软链状态矩阵扫描器；业务背景：覆盖 ~/.agents/skills/ 权威目录、5-CLI 6 态识别（兼容相对与绝对软链）以及 AGY 扩展路径与 skills.json 只读冲突展示（DEC-PCC-pcc-008 / TC-PCC-pcc-021）；影响范围：server/modules/skills/scanner.ts

/**
 * 解析并比对单个 CLI 软链路径的真实状态（6 态之一），全程严格只读 0 写入。
 */
export async function inspectSingleSkillLink(
  linkPath: string,
  authoritySkillRealPath: string,
): Promise<SkillLinkEntry> {
  let lstat: Awaited<ReturnType<typeof fs.lstat>>; // 不解引用获取节点元信息
  try {
    lstat = await fs.lstat(linkPath); // 读取目标路径 lstat
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code; // 检查系统错误码
    if (code === "ENOENT" || code === "ENOTDIR") { // 不存在或父级未创建均判定为未链接
      return { state: "unlinked", linkPath, actualTarget: null };
    }
    throw err; // 其余意外 IO/权限异常上抛
  }

  if (lstat.isDirectory()) { // 目标位置是实体目录 -> 冲突，严禁静默覆盖
    return { state: "conflict_dir", linkPath, actualTarget: null };
  }
  if (!lstat.isSymbolicLink()) { // 目标位置是普通文件或其他非软链节点 -> 冲突，严禁静默覆盖
    return { state: "conflict_file", linkPath, actualTarget: null };
  }

  // 目标确认为符号链接：读取原始目标并解析真实路径（天然兼容相对软链 ../../.agents/skills/... 与绝对软链）
  const rawTarget = await fs.readlink(linkPath); // 读取原始符号链接指向
  try {
    const resolvedReal = await fs.realpath(linkPath); // 跟随软链解析最终真实路径（兼容 macOS /var -> /private/var）
    if (resolvedReal === authoritySkillRealPath) { // 真实路径与权威源一致 -> linked
      return { state: "linked", linkPath, actualTarget: resolvedReal };
    }
    return { state: "drifted", linkPath, actualTarget: resolvedReal }; // 目标存在但指向其他路径 -> drifted
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code; // 断链或循环链接错误码
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
      return { state: "broken", linkPath, actualTarget: rawTarget }; // 目标不存在 -> broken，返回原始悬空指向
    }
    throw err; // 其他意外错误上抛
  }
}

/**
 * 递归收集 JSON 对象中所有类似路径的字符串值（用于只读剖析 AGY skills.json）。
 */
function collectStringsFromJson(node: unknown, out: string[]): void { // 递归遍历任意 JSON 值
  if (typeof node === "string") {
    if (node.includes("/") || node.includes("\\") || node.startsWith("~")) { // 仅收集路径样式字符串
      out.push(node);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectStringsFromJson(item, out); // 遍历数组元素
    return;
  }
  if (node && typeof node === "object") {
    for (const val of Object.values(node as Record<string, unknown>)) {
      collectStringsFromJson(val, out); // 遍历对象字段
    }
  }
}

/**
 * Skills 权威源与 5-CLI 软链状态矩阵只读扫描器（全程保证 0 磁盘写入）。
 */
export class SkillsScanner {
  private readonly paths: PathResolver; // 持有可注入路径解析器

  constructor(paths: PathResolver) { // 构造扫描器实例
    this.paths = paths; // 绑定路径解析器
  }

  /**
   * 扫描 `~/.agents/skills/` 中全部包含合法 `SKILL.md` 的技能目录，并汇总 5 CLI 的 6 态软链矩阵。
   */
  async scanMatrix(): Promise<SkillsScanResult> {
    const authorityDir = this.paths.skillsAuthorityDir(); // 实时解析权威源目录 ~/.agents/skills
    let dirEntries: Array<import("node:fs").Dirent>; // 目录项列表
    try {
      dirEntries = await fs.readdir(authorityDir, { withFileTypes: true }); // 只读列举权威源目录
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code; // 处理权威源目录尚未建立的情况
      if (code === "ENOENT") {
        return { ok: true, authorityDir, skills: [] }; // 目录不存在时返回空列表且零写盘
      }
      throw err; // 其他权限/IO 异常上抛
    }

    const skills: SkillSummary[] = []; // 收集有效技能列表
    const sortedEntries = [...dirEntries].sort((a, b) => a.name.localeCompare(b.name)); // 按目录名稳定升序排列

    for (const entry of sortedEntries) {
      const slug = entry.name; // 目录或软链名作为技能 slug
      if (slug.startsWith(".") || !isValidSkillSlug(slug)) continue; // 自动忽略 .DS_Store 等隐藏项或非法名称

      const skillDir = path.join(authorityDir, slug); // 技能目录路径
      const skillFilePath = path.join(skillDir, "SKILL.md"); // 技能文档路径

      // 通过 stat 跟随权威源内部软链（如 brainstorming -> ...），确认其指向包含 SKILL.md 的目录
      let skillMdStat: Awaited<ReturnType<typeof fs.stat>>;
      try {
        skillMdStat = await fs.stat(skillFilePath); // 检查 SKILL.md 是否可读文件
      } catch {
        continue; // 无 SKILL.md（如纯分类文件夹或普通文件）不列为独立技能
      }
      if (!skillMdStat.isFile()) continue; // SKILL.md 必须为常规文件

      const rawDoc = await fs.readFile(skillFilePath, "utf8"); // 只读读取 SKILL.md 提取元数据摘要
      const meta = extractSkillMetadataForScan(rawDoc, slug); // 解析 name 与 description
      const authSkillReal = await fs.realpath(skillDir).catch(() => path.resolve(skillDir)); // 解析权威源真实路径基准

      const links = {} as Record<SkillCliTargetId, SkillLinkEntry>; // 构造 5 CLI 状态矩阵
      for (const targetId of SKILL_CLI_TARGETS) {
        const cliDir = resolveCliSkillsDir(this.paths, targetId); // 解析目标 CLI 技能目录
        const linkPath = path.join(cliDir, slug); // 拼接目标软链路径
        links[targetId] = await inspectSingleSkillLink(linkPath, authSkillReal); // 探测 6 态结果
      }

      skills.push({
        slug,
        name: meta.name,
        description: meta.description,
        skillFilePath,
        links,
      });
    }

    return { ok: true, authorityDir, skills }; // 返回完整只读扫描结果
  }

  /**
   * 仅只读扫描 AGY 其余路径（~/.gemini/config/skills/、~/.gemini/antigravity/skills/）与声明式 ~/.gemini/config/skills.json。
   */
  async scanAgyReadonlyInfo(): Promise<AgyReadonlyInfo> {
    const primaryDir = this.paths.agySkillsDir(); // AGY 唯一受管主软链目录 ~/.gemini/skills
    const authorityDir = this.paths.skillsAuthorityDir(); // 权威源目录 ~/.agents/skills
    const authorityReal = await fs.realpath(authorityDir).catch(() => path.resolve(authorityDir)); // 权威源真实路径
    const { configSkillsDir, antigravitySkillsDir, skillsJsonPath } = resolveAgyReadonlyPaths(this.paths); // 派生 AGY 只读路径

    // 采集主目录现有条目名集合，用于标注扩展目录中哪些项与 ~/.gemini/skills/ 发生同名冲突
    const primarySlugs = new Set<string>();
    try {
      const primaryItems = await fs.readdir(primaryDir); // 只读列举主目录
      for (const name of primaryItems) {
        if (!name.startsWith(".")) primarySlugs.add(name); // 忽略隐藏文件
      }
    } catch {
      // 主目录不存在时视为空集合，零写入
    }

    const extraDirs: AgyReadonlyDirReport[] = []; // 收集 2 个扩展只读目录报告
    for (const dirPath of [configSkillsDir, antigravitySkillsDir]) {
      extraDirs.push(await this.scanReadonlyExtraDir(dirPath, authorityReal, primarySlugs)); // 逐目录只读扫描
    }

    const skillsJson = await this.scanAgySkillsJson(skillsJsonPath, authorityDir, authorityReal); // 只读解析 skills.json
    return {
      ok: true,
      primaryDir,
      extraDirs,
      skillsJson,
    };
  }

  /**
   * 只读扫描单个 AGY 扩展目录内的全部非隐藏条目及其与权威源/主目录的冲突关系。
   */
  private async scanReadonlyExtraDir(
    dirPath: string,
    authorityReal: string,
    primarySlugs: ReadonlySet<string>,
  ): Promise<AgyReadonlyDirReport> {
    let names: string[]; // 目录条目名称列表
    try {
      names = (await fs.readdir(dirPath)).filter((name) => !name.startsWith(".")).sort((a, b) => a.localeCompare(b)); // 过滤隐藏项并排序
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return { dirPath, exists: false, entries: [] }; // 目录不存在直接返回 exists=false
      }
      throw err; // 其他异常上抛
    }

    const entries: AgyReadonlyEntry[] = []; // 收集只读条目状态
    for (const slug of names) {
      const entryPath = path.join(dirPath, slug); // 条目完整路径
      const expectedAuthReal = await fs
        .realpath(path.join(authorityReal, slug))
        .catch(() => path.join(authorityReal, slug)); // 计算权威源同名技能的真实路径
      const inspected = await inspectSingleSkillLink(entryPath, expectedAuthReal); // 复用 6 态分类器
      if (inspected.state === "unlinked") continue; // 并发删除导致的瞬时缺失安全跳过
      entries.push({
        slug,
        state: inspected.state,
        entryPath,
        actualTarget: inspected.actualTarget,
        conflictsWithPrimary: primarySlugs.has(slug), // 标注是否与主软链目录 ~/.gemini/skills/ 同名并存
      });
    }

    return { dirPath, exists: true, entries }; // 返回只读目录报告
  }

  /**
   * 只读读取并解析 ~/.gemini/config/skills.json，识别其是否声明引用 ~/.agents/skills。
   */
  private async scanAgySkillsJson(
    filePath: string,
    authorityDir: string,
    authorityReal: string,
  ): Promise<AgySkillsJsonReport> {
    let raw: string; // 文件原始文本
    try {
      raw = await fs.readFile(filePath, "utf8"); // 只读读取
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return {
          filePath,
          exists: false,
          validJson: false,
          referencesAuthorityDir: false,
          declaredPaths: [],
          summary: "未发现 ~/.gemini/config/skills.json 声明式配置文件",
        };
      }
      throw err; // 其余意外错误上抛
    }

    try {
      const parsed = JSON.parse(raw) as unknown; // 解析 JSON 结构
      const declaredPaths: string[] = []; // 收集声明路径
      collectStringsFromJson(parsed, declaredPaths); // 提取所有路径样式字符串
      const uniquePaths = [...new Set(declaredPaths)]; // 去重保持清晰
      const homeDir = this.paths.homeDir(); // 当前沙箱/宿主 HOME
      const referencesAuthorityDir = uniquePaths.some((candidate) => { // 检查是否指向权威目录 ~/.agents/skills
        const expanded = candidate.startsWith("~/") ? path.join(homeDir, candidate.slice(2)) : candidate; // 展开 ~ 前缀
        const resolved = path.resolve(expanded); // 规范化路径
        return (
          resolved === path.resolve(authorityDir) ||
          resolved === authorityReal ||
          candidate.includes(".agents/skills")
        );
      });
      return {
        filePath,
        exists: true,
        validJson: true,
        referencesAuthorityDir,
        declaredPaths: uniquePaths,
        summary: referencesAuthorityDir
          ? `声明式 skills.json 已引用权威目录（共检出 ${uniquePaths.length} 条路径，仅只读展示）`
          : `声明式 skills.json 存在（共检出 ${uniquePaths.length} 条路径，未直接引用权威目录，仅只读展示）`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err); // 提取解析异常
      return {
        filePath,
        exists: true,
        validJson: false,
        referencesAuthorityDir: false,
        declaredPaths: [],
        summary: "声明式 skills.json 存在但 JSON 解析失败（只读展示，禁止自动改写）",
        parseError: msg,
      };
    }
  }
}
