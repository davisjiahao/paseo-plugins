import fs from "node:fs/promises"; // 引入异步文件系统 API 读取 SKILL.md
import path from "node:path"; // 引入路径工具定位权威源 SKILL.md
import { isMap, isPair, isScalar, LineCounter, parseDocument } from "yaml"; // 引入完整 YAML 解析器执行严格语法、唯一键与类型校验（修复 S14）
import { type AtomicFsOptions, ensureDirSafe, statPermissionMode, writeFileAtomic } from "../../core/atomic-fs"; // 引入原子写、目录创建与权限读取工具
import { type FileWriteLockRegistry, sharedFileWriteLockRegistry } from "../../core/file-write-lock"; // B1b：引入物理文件写锁保护并发新建 Skill
import type { PathResolver } from "../../core/paths"; // 引入可注入路径解析器
import type { Redactor } from "../../core/redactor"; // 引入统一脱敏器避免错误回显泄露凭据
import { isSandboxEscapeError, isValidCreateSkillSlug, isValidSkillSlug, type SkillErrorResult } from "./types"; // 引入 Slug 校验与共享错误类型

// 改动原因：使用完整 yaml 包 parseDocument 校验 SKILL.md front matter 整段语法、唯一键与必填 name/description 字符串类型，同时保留原源码字节区间实现仅改正文 100% 保真原子保存（修复 S14）；业务背景：满足 AC-PCC-pcc-013 与 TC-PCC-pcc-021；影响范围：server/modules/skills/doc-editor.ts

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

interface TopLevelKeySpan { // 记录 front matter 中单个顶层键占据的行号区间（由 yaml LineCounter 精确映射）
  key: string; // 顶层键名
  startLine: number; // 起始行下标（0-based）
  endLine: number; // 结束行下标（含，0-based）
}

interface StrictFrontMatterAnalysis { // 完整 yaml.parseDocument 严格校验后的元数据与源码行区间结果（修复 S14）
  readonly spans: TopLevelKeySpan[]; // 顶层键源码行区间（供定点替换 name/description）
  readonly jsMap: Record<string, unknown>; // 严格解析后的顶层键值映射（用于类型校验）
}

/**
 * 使用完整 `yaml` 包的 `parseDocument`（开启 uniqueKeys 与 strict）校验整段 front matter 语法与结构，
 * 并利用 LineCounter 计算每个顶层键的精确源码行区间供保真定点替换（修复 S14）。
 */
function analyzeFrontMatterStrictly(
  rawFrontMatter: string,
): { ok: true; data: StrictFrontMatterAnalysis } | { ok: false; message: string } {
  const lineCounter = new LineCounter(); // 记录源码字符偏移到行列号的映射表
  const doc = parseDocument(rawFrontMatter, {
    uniqueKeys: true, // 禁止任何层级出现重复键
    strict: true, // 启用严格 YAML 1.2 语法校验（拦截未知字段下非法嵌套映射如 label: one: two）
    lineCounter, // 追踪所有 AST 节点的精确源码区间
  });

  if (doc.errors.length > 0) { // 任一语法或重复键错误立即拒绝（修复 S14）
    const first = doc.errors[0]!; // 取首个语法错误定位
    return {
      ok: false,
      message: `front matter YAML 语法错误：${first.message.split("\n")[0] ?? first.message}`,
    };
  }

  if (!doc.contents || !isMap(doc.contents)) { // front matter 根节点必须为 YAML 映射对象
    return {
      ok: false,
      message: "SKILL.md 的 front matter 顶层必须为合法的 YAML 键值映射",
    };
  }

  const lines = rawFrontMatter.split(/\r?\n/); // 拆分行用于边界校验
  const maxLineIndex = Math.max(0, lines.length - 1); // 合法最大行号
  const spans: TopLevelKeySpan[] = []; // 收集顶层键精确行区间

  for (const item of doc.contents.items) { // 遍历顶层映射每一对键值
    if (!isPair(item) || !isScalar(item.key) || typeof item.key.value !== "string") { // 顶层键必须为合法字符串标量
      return {
        ok: false,
        message: "SKILL.md 的 front matter 顶层键必须为合法字符串",
      };
    }
    const keyRange = item.key.range; // 读取键起始字符偏移
    if (!keyRange) { // 防御性校验偏移存在
      return {
        ok: false,
        message: `无法定位 front matter 键 "${item.key.value}" 的源码区间`,
      };
    }
    const keyStartOffset = keyRange[0]; // 键起始字节位置
    const valueNode = item.value as { range?: [number, number, number] | null } | null; // 读取值节点偏移
    const rawEndOffset = valueNode?.range?.[1] ?? keyRange[1]; // 键值内容结束位置（不含后续多余空行）
    const clampedEndOffset = Math.max(keyStartOffset, rawEndOffset > keyStartOffset ? rawEndOffset - 1 : keyStartOffset); // 回退 1 字符避免尾随换行跨入下一行
    const startPos = lineCounter.linePos(keyStartOffset); // 计算 1-based 起始行
    const endPos = lineCounter.linePos(clampedEndOffset); // 计算 1-based 结束行
    const startLine = Math.min(maxLineIndex, Math.max(0, startPos.line - 1)); // 转为 0-based 起始行
    const endLine = Math.min(maxLineIndex, Math.max(startLine, endPos.line - 1)); // 转为 0-based 结束行
    spans.push({
      key: item.key.value,
      startLine,
      endLine,
    });
  }

  let jsValue: unknown; // 转为纯 JS 值执行严格类型校验
  try {
    jsValue = doc.toJS(); // 若含未定义别名或非法转换则抛出异常
  } catch (err) {
    return {
      ok: false,
      message: `front matter YAML 求值失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!jsValue || typeof jsValue !== "object" || Array.isArray(jsValue)) { // 复核求值结果为纯映射对象
    return {
      ok: false,
      message: "SKILL.md 的 front matter 顶层必须解析为键值对象",
    };
  }

  return {
    ok: true,
    data: {
      spans,
      jsMap: jsValue as Record<string, unknown>,
    },
  };
}

/**
 * 解析完整 SKILL.md 内容：校验首尾 `---` 分隔符、完整 YAML 语法及必填 `name`/`description` 非空字符串类型（修复 S14）。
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
  const analyzed = analyzeFrontMatterStrictly(rawFrontMatter); // 使用完整 yaml.parseDocument 执行严格校验（修复 S14）
  if (!analyzed.ok) {
    return {
      ok: false,
      code: "INVALID_FRONT_MATTER",
      message: analyzed.message,
    };
  }

  const rawName = analyzed.data.jsMap.name; // 读取解析后的 name 字段
  const rawDesc = analyzed.data.jsMap.description; // 读取解析后的 description 字段
  if (typeof rawName !== "string" || rawName.trim().length === 0) { // 必填 name 必须为非空字符串（拒绝数字/布尔/数组/对象）
    return {
      ok: false,
      code: "INVALID_FRONT_MATTER",
      message: "SKILL.md 的 front matter 必须包含非空字符串字段 name",
    };
  }
  if (typeof rawDesc !== "string" || rawDesc.trim().length === 0) { // 必填 description 必须为非空字符串（拒绝数字/布尔/数组/对象）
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
        name: rawName.trim(),
        description: rawDesc.trim(),
        keys: analyzed.data.spans.map((s) => s.key),
      },
      body,
    },
  };
}

/**
 * 将字符串编码为安全的单行 YAML 标量（仅在包含特殊字符时加双引号，保持可读性并防注入）。
 */
function formatYamlScalarValue(value: string): string { // 格式化 YAML 单行标量（含 YAML 1.2 数值/布尔/空值/特殊字面量或语法字符时强制双引号编码）
  const needsQuote =
    value.length === 0 ||
    value !== value.trim() ||
    /[:#[\]{}&*!|>'"%@`\\,\n\r]/.test(value) ||
    /^[-?](\s|$)/.test(value) ||
    /^(?:---|\.\.\.)$/.test(value) ||
    /^(?:true|false|yes|no|on|off|y|n|null|~)$/i.test(value) ||
    /^[+-]?(?:\d[\d_]*(?:\.\d[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?$/.test(value) ||
    /^[+-]?0[xXoObB][0-9a-fA-F_]+$/.test(value) ||
    /^[+-]?\.(?:inf|nan)$/i.test(value);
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
  const analyzed = analyzeFrontMatterStrictly(rawFrontMatter); // 先经完整 yaml 解析定位现有键的行区间
  if (!analyzed.ok) return analyzed; // 原 front matter 非法时拒绝修改

  const lines = rawFrontMatter.split(/\r?\n/); // 拆分原行数组
  const edits: Array<{ startLine: number; endLine: number; replacement: string }> = []; // 收集待定点替换区间
  const appended: string[] = []; // 收集需追加的新键（若原缺失）

  for (const key of ["name", "description"] as const) {
    const nextVal = updates[key]; // 读取显式传入的更新值
    if (nextVal === undefined) continue; // 未传则保持原样不动
    const formattedLine = `${key}: ${formatYamlScalarValue(nextVal)}`; // 生成目标 YAML 行
    const span = analyzed.data.spans.find((s) => s.key === key); // 查找原键区间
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
  readonly fileWriteLocks?: FileWriteLockRegistry; // B1b：可选物理文件写锁注册表（默认进程级单例）
}

/**
 * 负责权威源 `~/.agents/skills/<slug>/SKILL.md` 的在线读取、新建、front matter 严格校验与保真原子写盘。
 */
export class SkillDocEditor {
  private readonly deps: SkillDocEditorDeps; // 持有注入依赖
  private readonly fileWriteLocks: FileWriteLockRegistry; // B1b：持有共享写锁防止并发重名新建竞态

  constructor(deps: SkillDocEditorDeps) { // 构造文档编辑器实例
    this.deps = deps; // 保存依赖
    this.fileWriteLocks = deps.fileWriteLocks ?? sharedFileWriteLockRegistry;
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

  /**
   * B1b：安全新建权威源 `~/.agents/skills/<slug>/SKILL.md`：
   * - 严格校验 `slug` 符合 `/^[a-z0-9][a-z0-9_-]{0,63}$/` 阻断路径穿越与隐藏点名；
   * - 校验权威源根目录 `realpath` 防软链逃逸；
   * - 目标目录或 `SKILL.md` 已存在时明确拒绝（严禁静默覆盖）；
   * - 使用安全单行 YAML 标量序列化 `name`/`description` 防换行注入与 `---` 围栏逃逸，走写锁原子落盘。
   */
  async createDoc(input: {
    slug: string;
    name: string;
    description: string;
    body: string;
  }): Promise<{ ok: true; skillId: string; path: string } | SkillErrorResult> {
    const { slug, name, description, body } = input;
    if (!isValidCreateSkillSlug(slug)) {
      return {
        ok: false,
        code: "INVALID_SKILL_SLUG",
        message: `非法技能标识 "${slug}"：仅允许小写字母或数字开头，包含 a-z、0-9、_、- 且长度 1-64`,
      };
    }

    const trimmedName = name.trim();
    const trimmedDescription = description.trim();
    if (trimmedName.length === 0) {
      return {
        ok: false,
        code: "INVALID_FRONT_MATTER",
        message: "字段 name 不能为空",
      };
    }
    if (trimmedDescription.length === 0) {
      return {
        ok: false,
        code: "INVALID_FRONT_MATTER",
        message: "字段 description 不能为空",
      };
    }

    // 使用安全单行 YAML 标量编码（含换行/特殊字符时以 JSON 双引号转义为单行，彻底阻断 YAML 键注入与 --- 围栏逃逸）
    const safeNameScalar = formatYamlScalarValue(trimmedName);
    const safeDescScalar = formatYamlScalarValue(trimmedDescription);
    const normalizedBody = body.length === 0 || body.endsWith("\n") ? body : `${body}\n`;
    const nextContent = `---\nname: ${safeNameScalar}\ndescription: ${safeDescScalar}\n---\n${normalizedBody}`;

    // 落盘前通过完整 yaml.parseDocument 二次严格核验，确保顶层键严格仅有 ["name", "description"]
    const verified = parseSkillDocument(nextContent);
    if (
      !verified.ok ||
      verified.doc.frontMatter.keys.length !== 2 ||
      verified.doc.frontMatter.keys[0] !== "name" ||
      verified.doc.frontMatter.keys[1] !== "description"
    ) {
      return {
        ok: false,
        code: "INVALID_FRONT_MATTER",
        message: verified.ok
          ? "生成的 YAML front matter 键结构校验失败，已拒绝写入"
          : verified.message,
      };
    }

    const authorityDir = this.deps.paths.skillsAuthorityDir();
    const skillDir = path.join(authorityDir, slug);
    const skillFilePath = path.join(skillDir, "SKILL.md");

    return this.fileWriteLocks.withLock(skillFilePath, async () => {
      let createdSkillDir = false; // 仅标记本次调用新建的 skillDir，用于异常时最佳努力清理空目录
      try {
        // 1. 写前沙箱根守卫校验（拦截指向沙箱外的权威源软链或越界路径）
        await this.deps.fsOptions.writableRootGuard?.(authorityDir, "mkdir");
        await this.deps.fsOptions.writableRootGuard?.(skillDir, "mkdir");
        await this.deps.fsOptions.writableRootGuard?.(skillFilePath, "write");

        // 2. 若权威源已存在，执行 realpath 归属校验，彻底阻断路径穿越与软链逃逸
        let authorityReal: string | null = null;
        try {
          authorityReal = await fs.realpath(authorityDir);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            throw err;
          }
        }
        if (authorityReal) {
          const expectedInside = path.resolve(authorityReal, slug);
          const rel = path.relative(authorityReal, expectedInside);
          if (rel !== slug || rel.startsWith("..") || path.isAbsolute(rel)) {
            return {
              ok: false,
              code: "SANDBOX_ESCAPE_BLOCKED",
              message: `技能目标路径逃逸权威根目录: ${slug}`,
            };
          }
        }

        // 3. 使用 lstat 严格检查目录与 SKILL.md 是否已存在（含悬空软链），严禁静默覆盖
        for (const checkPath of [skillDir, skillFilePath]) {
          try {
            await fs.lstat(checkPath);
            return {
              ok: false,
              code: "SKILL_ALREADY_EXISTS",
              message: `技能 "${slug}" 已存在，禁止覆盖现有目录或 SKILL.md`,
            };
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code !== "ENOENT" && code !== "ENOTDIR") {
              throw err;
            }
          }
        }

        // 4. 安全创建权威源与技能目录，并在落盘前复核 skillDir 的 realpath 严格落在 authorityReal 下
        await ensureDirSafe(authorityDir, this.deps.fsOptions);
        const resolvedAuthReal = await fs.realpath(authorityDir);
        await ensureDirSafe(skillDir, this.deps.fsOptions);
        createdSkillDir = true;
        const resolvedSkillDirReal = await fs.realpath(skillDir);
        if (resolvedSkillDirReal !== path.join(resolvedAuthReal, slug)) {
          await fs.rmdir(skillDir).catch(() => undefined);
          return {
            ok: false,
            code: "SANDBOX_ESCAPE_BLOCKED",
            message: `技能目录真实路径校验失败（疑似软链逃逸权威根目录）: ${slug}`,
          };
        }

        // 5. 原子写入 SKILL.md（0644 权限）
        await writeFileAtomic(skillFilePath, nextContent, {
          ...this.deps.fsOptions,
          fileMode: 0o644,
        });

        return { ok: true, skillId: slug, path: skillFilePath };
      } catch (err) {
        if (createdSkillDir) {
          await fs.rmdir(skillDir).catch(() => undefined); // 写盘失败时最佳努力回收本次新建的空目录，避免重试误撞 SKILL_ALREADY_EXISTS
        }
        if (isSandboxEscapeError(err)) {
          return {
            ok: false,
            code: "SANDBOX_ESCAPE_BLOCKED",
            message: this.deps.redactor.redactString((err as Error).message),
          };
        }
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          code: "SKILL_CREATE_FAILED",
          message: this.deps.redactor.redactString(`新建 SKILL.md 失败：${msg}`),
        };
      }
    });
  }
}
