import fs from "node:fs/promises"; // 引入异步文件系统 API 读取 SKILL.md
import path from "node:path"; // 引入路径工具定位权威源 SKILL.md
import { type AtomicFsOptions, statPermissionMode, writeFileAtomic } from "../../core/atomic-fs"; // 引入原子写与权限读取工具
import type { PathResolver } from "../../core/paths"; // 引入可注入路径解析器
import type { Redactor } from "../../core/redactor"; // 引入统一脱敏器避免错误回显泄露凭据
import { isSandboxEscapeError, isValidSkillSlug, type SkillErrorResult } from "./types"; // 引入 Slug 校验与共享错误类型

// 改动原因：实现 SKILL.md 在线读取、YAML front matter 严格校验与保真原子保存；业务背景：满足 AC-PCC-pcc-013 与 TC-PCC-pcc-021（必填 name/description、保留未知字段与注释、非法格式拒绝且原文件 0 字节变动）；影响范围：server/modules/skills/doc-editor.ts

export interface ParsedSkillFrontMatter { // 解析成功的 YAML front matter 结构化摘要
  raw: string; // 原始 front matter 文本（不含首尾 --- 行，用于零变动原样保留）
  eol: "\n" | "\r\n"; // 原文件使用的换行符风格
  name: string; // 必填非空技能名称
  description: string; // 必填非空技能描述
  keys: string[]; // 检测到的全部顶层键名（按原序）
}

export interface ParsedSkillDocument { // 完整 SKILL.md 拆分结果
  frontMatter: ParsedSkillFrontMatter; // 校验通过的前置元数据
  body: string; // 剥离前置元数据后的 Markdown 正文
}

export type FrontMatterParseResult =
  | { ok: true; doc: ParsedSkillDocument } // 解析与校验均通过
  | { ok: false; code: "INVALID_FRONT_MATTER"; message: string }; // 语法或必填项不合法

interface TopLevelKeySpan { // 记录 front matter 中单个顶层键占据的行号区间（含其缩进多行块）
  key: string; // 顶层键名
  startLine: number; // 起始行下标（0-based）
  endLine: number; // 结束行下标（含，0-based）
  value: string; // 解析后的标量字符串值（非纯标量或复杂块为原始文本）
  isComplex: boolean; // 是否为嵌套映射/列表等非字符串结构
}

/**
 * 解析单行 YAML 标量值并检测未闭合引号或括号语法错误。
 */
function parseYamlScalar(rawValue: string, key: string): { ok: true; value: string; isComplex: boolean } | { ok: false; message: string } {
  const trimmed = rawValue.trim(); // 去除首尾空白便于语法判定
  if (trimmed.length === 0) { // 空值可能意味着下方存在缩进子块（映射或列表）
    return { ok: true, value: "", isComplex: false };
  }

  // 检查双引号字符串（支持标准转义，未闭合直接报错）
  if (trimmed.startsWith('"')) {
    let escaped = false; // 跟踪反斜杠转义态
    let closedAt = -1; // 记录闭合双引号下标
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i]; // 当前字符
      if (escaped) {
        escaped = false; // 消费转义字符
        continue;
      }
      if (ch === "\\") {
        escaped = true; // 开启转义
        continue;
      }
      if (ch === '"') {
        closedAt = i; // 找到闭合引号
        break;
      }
    }
    if (closedAt < 0) { // 未找到闭合双引号
      return { ok: false, message: `front matter 字段 "${key}" 存在未闭合的双引号` };
    }
    const trailing = trimmed.slice(closedAt + 1).trim(); // 校验引号后仅允许空或注释
    if (trailing.length > 0 && !trailing.startsWith("#")) {
      return { ok: false, message: `front matter 字段 "${key}" 双引号后存在非法尾部字符` };
    }
    try {
      const decoded = JSON.parse(trimmed.slice(0, closedAt + 1)) as string; // 借标准 JSON 字符串解码转义序列
      return { ok: true, value: decoded, isComplex: false };
    } catch {
      return { ok: false, message: `front matter 字段 "${key}" 双引号转义格式非法` };
    }
  }

  // 检查单引号字符串（YAML 单引号内用 '' 表示单引号，未闭合直接报错）
  if (trimmed.startsWith("'")) {
    let closedAt = -1; // 记录闭合单引号下标
    let decoded = ""; // 累积解码后的字符串
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i]; // 当前字符
      if (ch === "'") {
        if (trimmed[i + 1] === "'") { // YAML 连续双单引号转义为单引号
          decoded += "'";
          i += 1; // 跳过第二个单引号
          continue;
        }
        closedAt = i; // 找到闭合单引号
        break;
      }
      decoded += ch; // 追加普通字符
    }
    if (closedAt < 0) { // 未找到闭合单引号
      return { ok: false, message: `front matter 字段 "${key}" 存在未闭合的单引号` };
    }
    const trailing = trimmed.slice(closedAt + 1).trim(); // 校验引号后仅允许空或注释
    if (trailing.length > 0 && !trailing.startsWith("#")) {
      return { ok: false, message: `front matter 字段 "${key}" 单引号后存在非法尾部字符` };
    }
    return { ok: true, value: decoded, isComplex: false };
  }

  // 检查内联数组 [...] 或内联对象 {...} 括号平衡性
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    const closeChar = trimmed.startsWith("[") ? "]" : "}"; // 对应闭合括号
    const stack: string[] = []; // 括号配对栈
    let inSingle = false; // 是否处于单引号内
    let inDouble = false; // 是否处于双引号内
    let escaped = false; // 双引号内转义标记
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i]; // 当前字符
      if (inDouble) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inDouble = false;
        }
        continue;
      }
      if (inSingle) {
        if (ch === "'") {
          if (trimmed[i + 1] === "'") {
            i += 1; // 跳过转义单引号
          } else {
            inSingle = false;
          }
        }
        continue;
      }
      if (ch === '"') {
        inDouble = true;
      } else if (ch === "'") {
        inSingle = true;
      } else if (ch === "[" || ch === "{") {
        stack.push(ch === "[" ? "]" : "}"); // 压入期望闭合符
      } else if (ch === "]" || ch === "}") {
        if (stack.pop() !== ch) { // 括号不匹配
          return { ok: false, message: `front matter 字段 "${key}" 存在不匹配的括号 "${ch}"` };
        }
      }
    }
    if (inSingle || inDouble || stack.length > 0 || !trimmed.includes(closeChar)) { // 存在未闭合引号或括号
      return { ok: false, message: `front matter 字段 "${key}" 存在未闭合的内联结构或引号` };
    }
    return { ok: true, value: trimmed, isComplex: true };
  }

  // 去除普通标量末尾的独立注释（仅当 # 前存在空白时视为注释）
  const commentIdx = trimmed.search(/\s+#/); // 查找行尾 YAML 注释
  const unquoted = (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim(); // 截断注释并去首尾空格
  return { ok: true, value: unquoted, isComplex: false };
}

/**
 * 解析并严格校验 YAML front matter 内部行，返回顶层键区间表（供必填检查与保真定点替换）。
 */
function parseFrontMatterSpans(rawFrontMatter: string): { ok: true; spans: TopLevelKeySpan[] } | { ok: false; message: string } {
  const lines = rawFrontMatter.split(/\r?\n/); // 拆分行（兼容 LF/CRLF）
  const spans: TopLevelKeySpan[] = []; // 收集全部顶层键区间
  const seenKeys = new Set<string>(); // 防止重复顶层键导致歧义

  let i = 0; // 行游标
  while (i < lines.length) {
    const line = lines[i]; // 当前行文本
    const trimmed = line.trim(); // 去除首尾空白
    if (trimmed.length === 0 || trimmed.startsWith("#")) { // 跳过空行与注释行
      i += 1;
      continue;
    }
    if (line.startsWith("\t")) { // YAML 规范严禁使用制表符缩进
      return { ok: false, message: `front matter 第 ${i + 1} 行包含非法制表符缩进` };
    }
    if (/^\s+/.test(line)) { // 无归属顶层键的孤立缩进行
      return { ok: false, message: `front matter 第 ${i + 1} 行存在无父级键的非法缩进` };
    }

    // 匹配顶层映射键 `key: value`
    const match = /^([A-Za-z0-9_.-]+)\s*:(.*)$/.exec(line); // 校验顶层键名与冒号
    if (!match) {
      return { ok: false, message: `front matter 第 ${i + 1} 行不是合法的 YAML 键值映射` };
    }
    const key = match[1]; // 提取顶层键名
    const rest = match[2] ?? ""; // 提取冒号后的值部分
    if (seenKeys.has(key)) { // 拒绝重复顶层键
      return { ok: false, message: `front matter 包含重复顶层字段 "${key}"` };
    }
    seenKeys.add(key); // 记录已出现键名

    const trimmedRest = rest.trim(); // 去除值首尾空白
    const isBlockScalar = /^[|>][+-]?\d*$/.test(trimmedRest); // 检测 YAML 多行块标量（|、|-、>、>- 等）
    const startLine = i; // 记录本键起始行
    let endLine = i; // 记录本键结束行

    if (isBlockScalar) { // 收集多行块标量下的所有缩进行与中间空行
      const blockLines: string[] = []; // 保存块正文行
      i += 1;
      while (i < lines.length) {
        const nextLine = lines[i]; // 检查下一行
        if (nextLine.startsWith("\t")) { // 禁止制表符缩进
          return { ok: false, message: `front matter 第 ${i + 1} 行包含非法制表符缩进` };
        }
        if (nextLine.trim().length === 0) { // 空行可能位于块中间
          blockLines.push("");
          endLine = i;
          i += 1;
          continue;
        }
        if (/^\s+/.test(nextLine)) { // 缩进行属于该块标量
          blockLines.push(nextLine.trim());
          endLine = i;
          i += 1;
          continue;
        }
        break; // 遇到下一个顶层行则结束当前块
      }
      const joined = trimmedRest.startsWith(">") ? blockLines.filter(Boolean).join(" ") : blockLines.join("\n").trim(); // 按折叠或字面语义拼接
      spans.push({ key, startLine, endLine, value: joined, isComplex: false });
      continue;
    }

    if (trimmedRest.length === 0) { // 冒号后为空：收集后续缩进的嵌套映射或序列
      let hasChild = false; // 标记是否真的存在子节点
      i += 1;
      while (i < lines.length) {
        const nextLine = lines[i]; // 检查后续行
        if (nextLine.startsWith("\t")) { // 禁止制表符缩进
          return { ok: false, message: `front matter 第 ${i + 1} 行包含非法制表符缩进` };
        }
        const nextTrimmed = nextLine.trim(); // 去空白
        if (nextTrimmed.length === 0 || nextTrimmed.startsWith("#")) { // 注释或空行跳过
          i += 1;
          continue;
        }
        if (/^\s+/.test(nextLine)) { // 缩进子节点（列表项或嵌套键值对）
          hasChild = true;
          endLine = i;
          i += 1;
          continue;
        }
        break; // 遇到下一个顶层行停止
      }
      spans.push({ key, startLine, endLine, value: "", isComplex: hasChild });
      continue;
    }

    // 单行标量或内联结构解析
    const scalarRes = parseYamlScalar(trimmedRest, key); // 解析并校验引号/括号
    if (!scalarRes.ok) {
      return scalarRes; // 语法非法立即返回错误
    }
    spans.push({ key, startLine, endLine, value: scalarRes.value, isComplex: scalarRes.isComplex });
    i += 1; // 推进至下一行
  }

  return { ok: true, spans }; // 全部行校验通过
}

/**
 * 解析完整 SKILL.md 内容：校验首尾 `---` 分隔符、YAML 语法及必填 `name`/`description` 字段。
 */
export function parseSkillDocument(rawContent: string): FrontMatterParseResult {
  const eol: "\n" | "\r\n" = rawContent.includes("\r\n") ? "\r\n" : "\n"; // 保留原文件换行风格
  const openMatch = /^---[ \t]*(\r?\n)/.exec(rawContent); // 首行必须为严格 YAML front matter 开围栏
  if (!openMatch) {
    return {
      ok: false,
      code: "INVALID_FRONT_MATTER",
      message: "SKILL.md 缺少合法的 YAML front matter 起始分隔符 (---)",
    };
  }

  const afterOpen = rawContent.slice(openMatch[0].length); // 截取开围栏之后的文本
  const closeMatch = /^---[ \t]*(?:\r?\n|$)/m.exec(afterOpen); // 查找独立一行的闭合围栏
  if (!closeMatch || closeMatch.index === undefined) {
    return {
      ok: false,
      code: "INVALID_FRONT_MATTER",
      message: "SKILL.md 的 YAML front matter 缺少闭合分隔符 (---)",
    };
  }

  // 截取 front matter 内部原始文本（去掉闭合围栏前紧邻的一个换行符）
  let rawFrontMatter = afterOpen.slice(0, closeMatch.index);
  if (rawFrontMatter.endsWith("\r\n")) {
    rawFrontMatter = rawFrontMatter.slice(0, -2); // 剥离末尾 CRLF
  } else if (rawFrontMatter.endsWith("\n")) {
    rawFrontMatter = rawFrontMatter.slice(0, -1); // 剥离末尾 LF
  }

  if (rawFrontMatter.trim().length === 0) { // 空 front matter 缺少必填项
    return {
      ok: false,
      code: "INVALID_FRONT_MATTER",
      message: "SKILL.md 的 YAML front matter 不能为空，必须包含 name 与 description",
    };
  }

  const body = afterOpen.slice(closeMatch.index + closeMatch[0].length); // 提取正文部分（原样保留正文换行）
  const parsedSpans = parseFrontMatterSpans(rawFrontMatter); // 执行 YAML 行级校验
  if (!parsedSpans.ok) {
    return {
      ok: false,
      code: "INVALID_FRONT_MATTER",
      message: parsedSpans.message,
    };
  }

  const nameSpan = parsedSpans.spans.find((s) => s.key === "name"); // 定位必填 name 字段
  const descSpan = parsedSpans.spans.find((s) => s.key === "description"); // 定位必填 description 字段
  if (!nameSpan || nameSpan.isComplex || nameSpan.value.trim().length === 0) {
    return {
      ok: false,
      code: "INVALID_FRONT_MATTER",
      message: "SKILL.md 的 front matter 必须包含非空字符串字段 name",
    };
  }
  if (!descSpan || descSpan.isComplex || descSpan.value.trim().length === 0) {
    return {
      ok: false,
      code: "INVALID_FRONT_MATTER",
      message: "SKILL.md 的 front matter 必须包含非空字符串字段 description",
    };
  }

  return {
    ok: true,
    doc: {
      frontMatter: {
        raw: rawFrontMatter,
        eol,
        name: nameSpan.value.trim(),
        description: descSpan.value.trim(),
        keys: parsedSpans.spans.map((s) => s.key),
      },
      body,
    },
  };
}

/**
 * 将字符串编码为安全的单行 YAML 标量（仅在包含特殊字符时加双引号，保持可读性并防注入）。
 */
function formatYamlScalarValue(value: string): string { // 格式化 YAML 单行标量
  const needsQuote =
    value !== value.trim() ||
    /[:#[\]{}&*!|>'"%@`\n\r]/.test(value) ||
    /^(true|false|null|~|\d+(\.\d+)?)$/i.test(value); // 包含特殊语法字符或布尔/数字字面量时加双引号
  return needsQuote ? JSON.stringify(value) : value; // 安全输出纯标量或 JSON 双引号串
}

/**
 * 仅定点替换 front matter 中的 name/description 对应行区间，100% 保留所有未知字段、嵌套结构与注释。
 */
function patchFrontMatterMetadata(
  rawFrontMatter: string,
  eol: "\n" | "\r\n",
  updates: { name?: string; description?: string },
): { ok: true; raw: string } | { ok: false; message: string } {
  const parsed = parseFrontMatterSpans(rawFrontMatter); // 先定位现有键的行区间
  if (!parsed.ok) return parsed; // 原 front matter 非法时拒绝修改

  const lines = rawFrontMatter.split(/\r?\n/); // 拆分原行数组
  const edits: Array<{ startLine: number; endLine: number; replacement: string }> = []; // 收集待定点替换区间
  const appended: string[] = []; // 收集需追加的新键（若原缺失）

  for (const key of ["name", "description"] as const) {
    const nextVal = updates[key]; // 读取显式传入的更新值
    if (nextVal === undefined) continue; // 未传则保持原样不动
    const formattedLine = `${key}: ${formatYamlScalarValue(nextVal)}`; // 生成目标 YAML 行
    const span = parsed.spans.find((s) => s.key === key); // 查找原键区间
    if (span) {
      edits.push({ startLine: span.startLine, endLine: span.endLine, replacement: formattedLine }); // 定点替换原区间
    } else {
      appended.push(formattedLine); // 追加缺失键
    }
  }

  // 按行号倒序应用区间替换，保证前置行号不发生偏移
  edits.sort((a, b) => b.startLine - a.startLine);
  for (const edit of edits) {
    lines.splice(edit.startLine, edit.endLine - edit.startLine + 1, edit.replacement); // 精准替换该键占据的行
  }
  if (appended.length > 0) {
    lines.push(...appended); // 追加缺失字段
  }
  return { ok: true, raw: lines.join(eol) }; // 按原换行风格拼回 front matter
}

/**
 * 为只读扫描提取 SKILL.md 元数据摘要（即便个别历史文件 front matter 不规范也不阻断全量扫描）。
 */
export function extractSkillMetadataForScan(rawContent: string, fallbackSlug: string): { name: string; description?: string } {
  const parsed = parseSkillDocument(rawContent); // 优先使用严格解析器提取
  if (parsed.ok) {
    return { name: parsed.doc.frontMatter.name, description: parsed.doc.frontMatter.description }; // 返回标准元数据
  }
  // 回退提取松散 name/description 字段，避免历史不规范文件导致扫描崩塌
  const nameMatch = /^name\s*:\s*(.+)$/m.exec(rawContent); // 尝试提取 name
  const descMatch = /^description\s*:\s*(.+)$/m.exec(rawContent); // 尝试提取 description
  const rawName = nameMatch?.[1]?.trim().replace(/^["']|["']$/g, ""); // 清理首尾引号
  const rawDesc = descMatch?.[1]?.trim().replace(/^["']|["']$/g, ""); // 清理首尾引号
  return {
    name: rawName && rawName.length > 0 ? rawName : fallbackSlug, // 缺失时回退目录 slug
    description: rawDesc && rawDesc.length > 0 ? rawDesc : undefined, // 缺失时省略
  };
}

export interface SkillDocEditorDeps { // SkillDocEditor 依赖注入集合
  readonly paths: PathResolver; // 可注入路径解析器
  readonly redactor: Redactor; // 统一脱敏器
  readonly fsOptions: AtomicFsOptions; // 含沙箱守卫与写观测的原子文件选项
}

/**
 * 负责权威源 `~/.agents/skills/<slug>/SKILL.md` 的在线读取、front matter 严格校验与保真原子写盘。
 */
export class SkillDocEditor {
  private readonly deps: SkillDocEditorDeps; // 持有注入依赖

  constructor(deps: SkillDocEditorDeps) { // 构造文档编辑器实例
    this.deps = deps; // 保存依赖
  }

  /**
   * 只读获取指定技能的 SKILL.md 原始文本与剥离 front matter 后的正文（0 写入）。
   */
  async readDoc(
    slug: string,
  ): Promise<{ ok: true; slug: string; rawContent: string; body: string } | SkillErrorResult> {
    if (!isValidSkillSlug(slug)) { // 阻断非法路径穿越 slug
      return { ok: false, code: "INVALID_SKILL_SLUG", message: `非法技能标识 "${slug}"` };
    }
    const skillFilePath = path.join(this.deps.paths.skillsAuthorityDir(), slug, "SKILL.md"); // 拼装权威源 SKILL.md 路径
    try {
      const rawContent = await fs.readFile(skillFilePath, "utf8"); // 只读读取完整文本
      const parsed = parseSkillDocument(rawContent); // 尝试按标准 front matter 拆分正文
      const body = parsed.ok ? parsed.doc.body : rawContent; // 合法时剥离 front matter，历史异常文件原样返回供查看
      return { ok: true, slug, rawContent, body }; // 返回完整读结果
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") { // 技能或 SKILL.md 不存在
        return { ok: false, code: "SKILL_NOT_FOUND", message: `权威源中未找到技能 "${slug}" 的 SKILL.md` };
      }
      const msg = err instanceof Error ? err.message : String(err); // 提取错误消息
      return { ok: false, code: "SKILL_READ_FAILED", message: this.deps.redactor.redactString(`读取 SKILL.md 失败：${msg}`) };
    }
  }

  /**
   * 校验 YAML front matter 合法性并原子保存 SKILL.md：
   * - 非法 front matter、空 name/description 立即拒绝且原文件 0 字节变动；
   * - 仅编辑正文时 100% 字节原样保留原 front matter（含未知字段、嵌套结构与注释）；
   * - 合法显式修改 name/description 时仅定点替换对应字段，保留其余未知字段。
   */
  async saveDoc(input: {
    slug: string;
    body: string;
    name?: string;
    description?: string;
  }): Promise<{ ok: true; slug: string } | SkillErrorResult> {
    const { slug, body, name, description } = input; // 解构入参
    if (!isValidSkillSlug(slug)) { // 阻断路径穿越 slug
      return { ok: false, code: "INVALID_SKILL_SLUG", message: `非法技能标识 "${slug}"` };
    }

    // 1. 显式传入的 name / description 必须是非空单行合法字符串
    if (name !== undefined) {
      const trimmedName = name.trim(); // 去首尾空白
      if (trimmedName.length === 0 || /[\r\n]/.test(trimmedName) || trimmedName === "---") {
        return {
          ok: false,
          code: "INVALID_FRONT_MATTER",
          message: "字段 name 必须为非空单行文本，已拒绝保存且原文件未修改",
        };
      }
    }
    if (description !== undefined) {
      const trimmedDesc = description.trim(); // 去首尾空白
      if (trimmedDesc.length === 0 || /(^|\r?\n)---[ \t]*(\r?\n|$)/.test(trimmedDesc)) {
        return {
          ok: false,
          code: "INVALID_FRONT_MATTER",
          message: "字段 description 必须为非空文本且不可包含 front matter 分隔符，已拒绝保存且原文件未修改",
        };
      }
    }

    const skillFilePath = path.join(this.deps.paths.skillsAuthorityDir(), slug, "SKILL.md"); // 定位目标权威源 SKILL.md
    let existingRaw: string; // 原文件内容
    let existingMode = 0o644; // 保留原文件权限位（默认 0644）
    try {
      existingRaw = await fs.readFile(skillFilePath, "utf8"); // 读取磁盘原文件
      existingMode = await statPermissionMode(skillFilePath).catch(() => 0o644); // 读取原权限位
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { ok: false, code: "SKILL_NOT_FOUND", message: `权威源中未找到技能 "${slug}" 的 SKILL.md` };
      }
      const msg = err instanceof Error ? err.message : String(err); // 捕获读取错误
      return { ok: false, code: "SKILL_READ_FAILED", message: this.deps.redactor.redactString(`读取原 SKILL.md 失败：${msg}`) };
    }

    let nextContent: string; // 待写入的完整文件内容

    // 2. 若调用方在 body 中直接提交了含 `---` 开围栏的完整文档，则整体按 front matter + body 严格校验
    if (/^---[ \t]*(?:\r?\n|$)/.test(body)) {
      const rawParsed = parseSkillDocument(body); // 严格校验提交的完整 front matter
      if (!rawParsed.ok) {
        return rawParsed; // 非法 front matter 立即拒绝且原文件 0 修改
      }
      let nextFmRaw = rawParsed.doc.frontMatter.raw; // 提取校验通过的 front matter
      if (name !== undefined || description !== undefined) { // 若同时传了显式字段覆盖，定点合并
        const patched = patchFrontMatterMetadata(nextFmRaw, rawParsed.doc.frontMatter.eol, {
          name: name?.trim(),
          description: description?.trim(),
        });
        if (!patched.ok) {
          return { ok: false, code: "INVALID_FRONT_MATTER", message: patched.message };
        }
        nextFmRaw = patched.raw;
      }
      const eol = rawParsed.doc.frontMatter.eol; // 保持换行符风格
      nextContent = `---${eol}${nextFmRaw}${eol}---${eol}${rawParsed.doc.body}`; // 拼装完整文本
    } else {
      // 3. 常规编辑：校验原文件 front matter 合法性，未显式改动元数据时 100% 字节原样保留原 front matter
      const existingParsed = parseSkillDocument(existingRaw); // 校验磁盘现有 front matter
      if (!existingParsed.ok) {
        return {
          ok: false,
          code: "INVALID_FRONT_MATTER",
          message: `现有 SKILL.md 前置元数据不合法（${existingParsed.message}），已拒绝保存且原文件未修改`,
        };
      }
      const { raw: existingFmRaw, eol, name: oldName, description: oldDesc } = existingParsed.doc.frontMatter; // 解构既有元数据
      const trimmedName = name !== undefined ? name.trim() : undefined; // 规范化新 name
      const trimmedDesc = description !== undefined ? description.trim() : undefined; // 规范化新 description
      const nameChanged = trimmedName !== undefined && trimmedName !== oldName; // 检查 name 是否实际变更
      const descChanged = trimmedDesc !== undefined && trimmedDesc !== oldDesc; // 检查 description 是否实际变更

      let finalFmRaw = existingFmRaw; // 默认 100% 字节原样保留既有 front matter（含所有未知字段与注释）
      if (nameChanged || descChanged) { // 仅当显式修改 name/description 时才执行定点行级更新
        const patched = patchFrontMatterMetadata(existingFmRaw, eol, {
          name: nameChanged ? trimmedName : undefined,
          description: descChanged ? trimmedDesc : undefined,
        });
        if (!patched.ok) {
          return { ok: false, code: "INVALID_FRONT_MATTER", message: patched.message };
        }
        finalFmRaw = patched.raw; // 采用定点替换后的 front matter
      }
      nextContent = `---${eol}${finalFmRaw}${eol}---${eol}${body}`; // 重组完整 SKILL.md 内容
    }

    // 4. 写盘前二次校验最终文档，确保输出绝对合法
    const finalCheck = parseSkillDocument(nextContent); // 复核最终完整文档
    if (!finalCheck.ok) {
      return finalCheck; // 异常直接拒绝且 0 写盘
    }

    // 5. 经由 T0 原子写盘工具（含 SandboxPathGuard 校验与临时文件 fsync+rename）落盘
    try {
      await writeFileAtomic(skillFilePath, nextContent, {
        ...this.deps.fsOptions,
        fileMode: existingMode, // 保留原有文件权限位（如 0644）
      });
      return { ok: true, slug }; // 返回保存成功
    } catch (err) {
      if (isSandboxEscapeError(err)) { // 沙箱越界返回结构化错误码
        return { ok: false, code: "SANDBOX_ESCAPE_BLOCKED", message: this.deps.redactor.redactString((err as Error).message) };
      }
      const msg = err instanceof Error ? err.message : String(err); // 捕获写盘异常
      return { ok: false, code: "SKILL_SAVE_FAILED", message: this.deps.redactor.redactString(`保存 SKILL.md 失败：${msg}`) };
    }
  }
}
