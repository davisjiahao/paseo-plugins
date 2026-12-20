import type { FormFieldStatus } from "../../shell/FormField"; // 复用公共表单状态枚举
import type { ClientSkillCliTargetId } from "./rpc"; // 复用 5-CLI 目标枚举

// 改动原因：落地 B2b Skill 模板新建脚手架纯前端辅助模块；业务背景：提供 3 套高频 Skill 模板、与后端严格一致的 slug 规范化与边界校验、安全 YAML front matter Markdown 预览及 AGY 只读排除策略；影响范围：client/tabs/skills/skill-create-helpers.ts

/**
 * 与服务端 server/modules/skills/types.ts 的 CREATE_SKILL_SLUG_REGEX 严格对齐：
 * 仅允许小写字母或数字开头，后接 a-z、0-9、_、-，总长度 1–64，彻底阻断路径穿越与隐藏点名。
 */
export const CREATE_SKILL_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export type SkillCreateTemplateId = "workflow" | "runbook" | "tooling"; // 3 套新建 Skill 模板枚举

export interface SkillCreateTemplate { // 单套 Skill 模板定义
  readonly id: SkillCreateTemplateId;
  readonly label: string;
  readonly summary: string;
  readonly defaultName: string;
  readonly defaultDescription: string;
  readonly defaultBody: string;
}

export const SKILL_CREATE_TEMPLATES: readonly SkillCreateTemplate[] = [ // 3 套场景化 Skill 模板
  {
    id: "workflow",
    label: "工作流规范",
    summary: "定义标准研发流程、边界红线与交付验收清单",
    defaultName: "标准研发工作流",
    defaultDescription: "约定需求拆解、最小改动实现与上线前验证检查项的标准执行规范。",
    defaultBody: [
      "# 工作流目标",
      "",
      "明确本技能适用的任务边界、执行步骤与完成定义。",
      "",
      "## 执行步骤",
      "",
      "1. 先定位核心入口文件并核对既有约束。",
      "2. 保持最小增量改动，避免波及无关模块。",
      "3. 执行定向校验与回归测试，输出真实结果摘要。",
      "",
      "## 红线约束",
      "",
      "- 未经授权不执行破坏性操作或修改外部环境。",
      "- 所有关键结论必须附带实际验证依据。",
    ].join("\n"),
  },
  {
    id: "runbook",
    label: "排查手册",
    summary: "沉淀故障现象定位、只读诊断命令与回滚预案",
    defaultName: "线上故障排查手册",
    defaultDescription: "提供只读日志与链路排查步骤、常见根因对照表以及安全止血建议。",
    defaultBody: [
      "# 排查范围",
      "",
      "适用于接口超时、错误率飙升或配置漂移等常见故障的快速定位。",
      "",
      "## 诊断步骤",
      "",
      "1. 确认影响范围、变更时间窗与最近发布记录。",
      "2. 仅执行只读查询采集错误日志、链路追踪与健康检查状态。",
      "3. 根据证据锁定根因，输出最小化修复或回滚方案。",
      "",
      "## 安全提示",
      "",
      "- 严禁在排查报告中回显明文 Token、密钥或敏感个人信息。",
    ].join("\n"),
  },
  {
    id: "tooling",
    label: "工具脚本",
    summary: "封装 CLI 工具调用约定、参数示例与容错处理",
    defaultName: "工程工具使用指南",
    defaultDescription: "记录常用命令行工具的安全调用方式、参数模板及常见报错排解。",
    defaultBody: [
      "# 工具说明",
      "",
      "描述本工具的核心能力、前置依赖与推荐使用场景。",
      "",
      "## 常用命令模板",
      "",
      "```bash",
      "# 示例：执行只读检查",
      "npm run typecheck",
      "```",
      "",
      "## 常见异常处理",
      "",
      "- 命令超时：缩小目标范围并检查本地网络或进程锁状态。",
      "- 权限不足：核对可执行权限位与目标工作目录归属。",
    ].join("\n"),
  },
];

export interface SkillCreateLinkTargetOption { // 可选软链目标 CLI 视图配置
  readonly targetId: ClientSkillCliTargetId;
  readonly label: string;
  readonly selectable: boolean;
  readonly readonly: boolean;
  readonly readonlyReason?: string;
}

export const SKILL_CREATE_LINK_TARGETS: readonly SkillCreateLinkTargetOption[] = [ // 5 CLI 目标（自动排除只读 AGY 并附只读说明）
  {
    targetId: "codex",
    label: "Codex CLI",
    selectable: true,
    readonly: false,
  },
  {
    targetId: "claude",
    label: "Claude Code",
    selectable: true,
    readonly: false,
  },
  {
    targetId: "pi",
    label: "Pi Agent",
    selectable: true,
    readonly: false,
  },
  {
    targetId: "opencode",
    label: "OpenCode",
    selectable: true,
    readonly: false,
  },
  {
    targetId: "agy",
    label: "AGY (~/.gemini/skills)",
    selectable: false,
    readonly: true,
    readonlyReason: "AGY 存在多目录与声明式 skills.json 只读边界，新建 Skill 不支持自动写入 AGY 软链",
  },
];

export function getSelectableSkillLinkTargetIds(): ClientSkillCliTargetId[] { // 返回允许勾选软链的目标 CLI 列表（严格排除 agy）
  return SKILL_CREATE_LINK_TARGETS.filter((item) => item.selectable && !item.readonly).map((item) => item.targetId);
}

export function sanitizeSkillLinkTargets(targets: readonly ClientSkillCliTargetId[]): ClientSkillCliTargetId[] { // 过滤掉只读 agy 并去重保序
  const allowed = new Set(getSelectableSkillLinkTargetIds());
  const out: ClientSkillCliTargetId[] = [];
  for (const target of targets) {
    if (allowed.has(target) && !out.includes(target)) {
      out.push(target);
    }
  }
  return out;
}

/**
 * 将用户输入的技能名称规范化为合法 slug 建议值：
 * 小写化、非法字符转连字符、压缩连续连字符、剥离首尾非字母数字，并截断至 64 字符。
 */
export function suggestSkillSlug(name: string): string {
  const normalized = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_]+$/, "")
    .slice(0, 64)
    .replace(/[-_]+$/, "");

  return CREATE_SKILL_SLUG_REGEX.test(normalized) ? normalized : "";
}

export interface SkillFieldValidationResult { // Skill 表单域校验结果
  readonly status: FormFieldStatus;
  readonly message: string | null;
}

/**
 * 严格对齐后端 `/^[a-z0-9][a-z0-9_-]{0,63}$/` 校验新建 Skill slug，显式拦截路径穿越、大写与超长。
 */
export function validateSkillSlugInput(slug: string): SkillFieldValidationResult {
  if (slug.length === 0) {
    return { status: "error", message: "请输入技能标识 slug（例如 release-check）" };
  }
  if (slug !== slug.trim()) {
    return { status: "error", message: "slug 首尾不可包含空格或换行" };
  }
  if (slug.includes("/") || slug.includes("\\") || slug.includes("..")) {
    return { status: "error", message: "禁止包含路径分隔符或路径穿越序列（/、\\、..）" };
  }
  if (/[A-Z]/.test(slug)) {
    return { status: "error", message: "slug 仅支持小写字母，禁止包含大写字母" };
  }
  if (slug.length > 64) {
    return { status: "error", message: `slug 长度（${slug.length}）超过 64 字符上限` };
  }
  if (!/^[a-z0-9]/.test(slug)) {
    return { status: "error", message: "slug 必须以小写字母（a-z）或数字（0-9）开头" };
  }
  if (!CREATE_SKILL_SLUG_REGEX.test(slug)) {
    return { status: "error", message: "仅允许小写字母、数字、连字符（-）和下划线（_），长度 1–64" };
  }
  return {
    status: "valid",
    message: `格式合法，将创建 ~/.agents/skills/${slug}/SKILL.md`,
  };
}

export function validateSkillNameInput(name: string): SkillFieldValidationResult { // 校验必填单行 name
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    return { status: "error", message: "请输入技能展示名称（name）" };
  }
  if (/[\r\n]/.test(trimmed) || trimmed === "---") {
    return { status: "error", message: "技能名称必须为单行文本且不可为 ---" };
  }
  return { status: "valid", message: null };
}

export function validateSkillDescriptionInput(description: string): SkillFieldValidationResult { // 校验必填 description
  const trimmed = description.trim();
  if (trimmed.length === 0) {
    return { status: "error", message: "请输入技能简介（description），便于各 Agent 识别触发时机" };
  }
  if (/(^|\r?\n)---[ \t]*(\r?\n|$)/.test(trimmed)) {
    return { status: "error", message: "简介中不可包含独立的 --- 分隔符行" };
  }
  return { status: "valid", message: null };
}

function formatSafeYamlScalar(value: string): string { // 与后端 formatYamlScalarValue 一致的安全单行 YAML 标量转义
  const trimmed = value.trim();
  const needsQuote =
    trimmed.length === 0 ||
    value !== trimmed ||
    /[:#[\]{}&*!|>'"%@`\n\r]/.test(trimmed) ||
    /^(true|false|null|~|\d+(\.\d+)?)$/i.test(trimmed);
  return needsQuote ? JSON.stringify(trimmed) : trimmed;
}

/**
 * 渲染完整 SKILL.md 预览文本（自动生成安全 YAML front matter + Markdown 正文）。
 */
export function renderSkillPreviewMarkdown(input: {
  readonly name: string;
  readonly description: string;
  readonly body: string;
}): string {
  const safeName = formatSafeYamlScalar(input.name || "未命名技能");
  const safeDesc = formatSafeYamlScalar(input.description || "请补充技能触发条件与用途说明");
  const normalizedBody = input.body.length === 0 || input.body.endsWith("\n") ? input.body : `${input.body}\n`;
  return `---\nname: ${safeName}\ndescription: ${safeDesc}\n---\n\n${normalizedBody}`;
}
