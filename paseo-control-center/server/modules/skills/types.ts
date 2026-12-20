import path from "node:path"; // 引入路径工具拼接 AGY 扩展路径与校验目录
import { defineRpc } from "@getpaseo/plugin"; // 引入 Paseo 强类型 RPC 构造器定义 M3 扩展契约
import { z } from "zod"; // 引入 Zod 定义 M3 领域 Schema 与扩展 RPC 入出参
import type { PathResolver } from "../../core/paths"; // 引入可注入路径解析器（禁顶层捕获 os.homedir）

// 改动原因：冻结 M3 Skills 服务端领域类型、5-CLI 目录映射、Slug 安全校验及显式修复/AGY只读扩展 RPC 契约；业务背景：支撑 CONTRACT-PCC-pcc-008 与 DEC-PCC-pcc-008 零冲突治理；影响范围：server/modules/skills/

export const SKILL_CLI_TARGETS = ["agy", "codex", "claude", "pi", "opencode"] as const; // 5 个受管 CLI 固定展示与扫描顺序

export const SkillCliTargetIdSchema = z.enum(SKILL_CLI_TARGETS); // 5 CLI 目标标识 Zod 枚举
export type SkillCliTargetId = z.infer<typeof SkillCliTargetIdSchema>; // 5 CLI 目标联合类型

export const SkillLinkStateSchema = z.enum([ // 单 CLI 软链 6 种治理状态（与 shared/rpc.ts 严格一致）
  "linked", // 软链存在且真实解析指向权威源 ~/.agents/skills/<slug>
  "unlinked", // CLI 技能目录下不存在同名条目
  "broken", // 软链存在但指向目标不存在或环链
  "drifted", // 软链存在且目标可读，但指向非权威源的其他路径
  "conflict_dir", // 同名位置存在非软链实体目录（禁止静默删除或覆写）
  "conflict_file", // 同名位置存在普通文件或其他非软链节点（禁止静默删除或覆写）
]);
export type SkillLinkState = z.infer<typeof SkillLinkStateSchema>; // 软链 6 态联合类型

export interface SkillLinkEntry { // 单技能在单 CLI 下的软链探测明细
  state: SkillLinkState; // 6 态判定结果
  linkPath: string; // 目标 CLI 目录下的完整路径
  actualTarget: string | null; // 符号链接目标路径（非软链或未链接时为 null）
}

export interface SkillSummary { // 权威源单个合法技能及其 5-CLI 软链状态矩阵
  slug: string; // 权威源目录名
  name: string; // SKILL.md front matter name（解析失败时回退 slug）
  description?: string; // SKILL.md front matter description（可选）
  skillFilePath: string; // ~/.agents/skills/<slug>/SKILL.md 绝对路径
  links: Record<SkillCliTargetId, SkillLinkEntry>; // 5 CLI 完整状态矩阵
}

export interface SkillsScanResult { // pcc.skills.list 完整返回数据结构
  ok: true; // 查询成功标记
  authorityDir: string; // 当前解析出的权威源目录绝对路径
  skills: SkillSummary[]; // 按 slug 升序排列的技能列表
}

export const AgyReadonlyEntrySchema = z.object({ // AGY 扩展只读目录内的单条目探测记录
  slug: z.string(), // 条目名称
  state: z.enum(["linked", "broken", "drifted", "conflict_dir", "conflict_file"]), // 条目类型/软链状态
  entryPath: z.string(), // 条目完整路径
  actualTarget: z.string().nullable(), // 符号链接目标（非软链为 null）
  conflictsWithPrimary: z.boolean(), // 是否与主目录 ~/.gemini/skills/ 存在同名条目
});
export type AgyReadonlyEntry = z.infer<typeof AgyReadonlyEntrySchema>; // AGY 只读条目类型

export const AgyReadonlyDirReportSchema = z.object({ // AGY 单个扩展只读目录扫描报告
  dirPath: z.string(), // 扩展目录绝对路径
  exists: z.boolean(), // 目录是否存在
  entries: z.array(AgyReadonlyEntrySchema), // 目录内全部非隐藏条目报告
});
export type AgyReadonlyDirReport = z.infer<typeof AgyReadonlyDirReportSchema>; // AGY 扩展目录报告类型

export const AgySkillsJsonReportSchema = z.object({ // ~/.gemini/config/skills.json 只读解析报告
  filePath: z.string(), // skills.json 绝对路径
  exists: z.boolean(), // 文件是否存在
  validJson: z.boolean(), // JSON 语法是否合法
  referencesAuthorityDir: z.boolean(), // 是否声明引用权威源 ~/.agents/skills
  declaredPaths: z.array(z.string()), // 提取出的所有声明路径
  summary: z.string(), // 面向 UI 的脱敏只读摘要
  parseError: z.string().optional(), // JSON 解析异常时的脱敏错误提示
});
export type AgySkillsJsonReport = z.infer<typeof AgySkillsJsonReportSchema>; // AGY skills.json 报告类型

export const AgyReadonlyInfoSchema = z.object({ // AGY 多路径只读冲突与声明式配置全量视图
  ok: z.literal(true), // 扫描成功标记
  primaryDir: z.string(), // 固定受管主软链目录 ~/.gemini/skills
  extraDirs: z.array(AgyReadonlyDirReportSchema), // 仅只读展示的扩展目录（~/.gemini/config/skills、~/.gemini/antigravity/skills）
  skillsJson: AgySkillsJsonReportSchema, // 仅只读展示的声明式配置 ~/.gemini/config/skills.json
});
export type AgyReadonlyInfo = z.infer<typeof AgyReadonlyInfoSchema>; // AGY 只读视图类型

export const skillsRepairLinkRpc = defineRpc({ // M3 显式修复断链或漂移软链 RPC（仅对 lstat 确认的符号链接执行替换）
  name: "pcc.skills.repair_link", // 模块命名空间合规 RPC 名
  input: z.object({
    slug: z.string().min(1), // 待修复技能目录名
    targetId: SkillCliTargetIdSchema, // 目标 CLI
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      slug: z.string(),
      targetId: z.string(),
      state: z.literal("linked"),
    }),
    z.object({
      ok: z.literal(false),
      code: z.string(),
      message: z.string(),
    }),
  ]),
});

export const skillsAgyReadonlyRpc = defineRpc({ // M3 只读查询 AGY 扩展技能路径与 skills.json 冲突来源 RPC
  name: "pcc.skills.agy_readonly_info", // 模块命名空间合规 RPC 名
  input: z.object({}), // 无入参
  output: AgyReadonlyInfoSchema, // 返回完整只读报告
});

export interface SkillMutationSuccess { // 软链启停或修复成功响应
  ok: true; // 成功标志
  slug: string; // 技能目录名
  targetId: SkillCliTargetId; // 目标 CLI
  state: "linked" | "unlinked"; // 操作完成后的确切软链状态
}

export interface SkillErrorResult { // Skills 模块统一结构化错误响应
  ok: false; // 失败标志
  code: string; // 结构化错误码（如 SKILL_PATH_CONFLICT、INVALID_FRONT_MATTER、SANDBOX_ESCAPE_BLOCKED）
  message: string; // 脱敏后的中文说明（含精确路径与类型）
}

export type SkillMutationResult = SkillMutationSuccess | SkillErrorResult; // 软链操作返回联合

export const CREATE_SKILL_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/; // B1b：新建 Skill 严格 slug 白名单（阻断路径穿越/隐藏点名/特殊字符）

/**
 * 校验 Skill slug 是否安全：严禁空串、`.`、`..`、路径分隔符或控制字符，阻断路径穿越攻击。
 */
export function isValidSkillSlug(slug: string): boolean { // 严格校验单级目录名
  if (!slug || slug === "." || slug === "..") return false; // 拒绝空值及当前/父级目录引用
  if (slug.includes("/") || slug.includes("\\") || slug.includes("\0")) return false; // 拒绝任何路径分隔符与空字节
  if (/[\r\n\t]/.test(slug)) return false; // 拒绝换行与制表符
  return true; // 通过安全校验
}

/**
 * B1b：新建 Skill 时的严格白名单 slug 校验（仅允许小写字母/数字开头，后接小写字母/数字/_/-，总长 1..64）。
 */
export function isValidCreateSkillSlug(slug: string): boolean {
  return CREATE_SKILL_SLUG_REGEX.test(slug);
}

/**
 * 通过可注入 PathResolver 解析单个 CLI 对应的受管主技能目录（严禁使用静态 os.homedir）。
 */
export function resolveCliSkillsDir(paths: PathResolver, targetId: SkillCliTargetId): string { // 统一 5-CLI 主目录解析
  switch (targetId) {
    case "agy":
      return paths.agySkillsDir(); // DEC-008：AGY 主软链目录固定为 ~/.gemini/skills/
    case "codex":
      return paths.codexSkillsDir(); // Codex 技能目录 ~/.codex/skills/
    case "claude":
      return paths.claudeSkillsDir(); // Claude Code 技能目录 ~/.claude/skills/
    case "pi":
      return paths.piSkillsDir(); // Pi 技能目录 ~/.pi/agent/skills/
    case "opencode":
      return paths.opencodeSkillsDir(); // OpenCode 技能目录 $XDG_CONFIG_HOME/opencode/skills/
  }
}

/**
 * 返回 AGY 仅只读展示的其余技能目录与声明式配置文件路径（全部由 PathResolver 派生以遵守沙箱隔离）。
 */
export function resolveAgyReadonlyPaths(paths: PathResolver): {
  configSkillsDir: string;
  antigravitySkillsDir: string;
  skillsJsonPath: string;
} { // 派生 AGY 只读扩展路径集合
  const home = paths.homeDir(); // 实时读取沙箱/宿主 HOME
  return {
    configSkillsDir: path.join(home, ".gemini", "config", "skills"), // AGY 扩展目录 1
    antigravitySkillsDir: path.join(home, ".gemini", "antigravity", "skills"), // AGY 扩展目录 2
    skillsJsonPath: path.join(home, ".gemini", "config", "skills.json"), // AGY 声明式 skills.json
  };
}

/**
 * 判断异常是否来自 SandboxPathGuard 的越界逃逸拦截。
 */
export function isSandboxEscapeError(err: unknown): boolean { // 统一识别 SANDBOX_ESCAPE_BLOCKED 错误
  return err instanceof Error && err.message.includes("SANDBOX_ESCAPE_BLOCKED"); // 检查标准前缀
}
