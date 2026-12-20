import type { McpToolSchemaView, mcpCallToolRpc } from "../../../shared/rpc"; // 引入 P4-A MCP 工具元数据与试调契约类型
import type { SemanticTone, StatusBadgeMeta } from "../../shell/tokens"; // 引入语义色调与徽标类型
import type { McpServerItemView } from "./mcp-tab-state"; // 引入 MCP 服务列表项只读类型

// 改动原因：P4-B 抽离「MCP 工具试调」弹窗纯函数工具层（inputSchema 字段提取、表单↔JSON 安全同步、参数类型校验与转换、单调 opId 守卫、结果映射与老服务端降级）；影响范围：client/tabs/mcp/

export type McpCallToolOutput = typeof mcpCallToolRpc.output["_output"];
export type McpSchemaFieldKind = "string" | "number" | "integer" | "boolean" | "enum" | "json";

export const MCP_TESTER_DEFAULT_TIMEOUT_SEC = 30;
export const MCP_TESTER_MIN_TIMEOUT_SEC = 1;
export const MCP_TESTER_MAX_TIMEOUT_SEC = 60;

export interface McpSchemaFieldSpec { // 供动态表单渲染的单字段描述
  readonly name: string;
  readonly kind: McpSchemaFieldKind;
  readonly required: boolean;
  readonly description?: string;
  readonly enumValues?: readonly unknown[];
  readonly defaultValue?: unknown;
}

export interface MonotonicMcpOpGuard { // 单调操作序号守卫，防晚回包覆盖最新查询或调用结果
  begin(): number;
  isCurrent(opId: number): boolean;
  invalidate(): void;
}

export function createMonotonicMcpOpGuard(): MonotonicMcpOpGuard {
  let seq = 0;
  return {
    begin() {
      seq += 1;
      return seq;
    },
    isCurrent(opId: number) {
      return opId > 0 && opId === seq;
    },
    invalidate() {
      seq += 1;
    },
  };
}

export interface McpServerTestEligibility { // 判断某 MCP 服务行是否允许打开试调弹窗
  readonly allowed: boolean;
  readonly reason?: string;
}

export function canTestMcpServer(
  server: Pick<McpServerItemView, "enabled" | "needsCredentials">,
): McpServerTestEligibility {
  if (!server.enabled) {
    return { allowed: false, reason: "该服务已停用，请先启用后再试调工具" };
  }
  if (server.needsCredentials) {
    return { allowed: false, reason: "该服务缺少必填凭据，请先补齐凭据后再试调工具" };
  }
  return { allowed: true };
}

export function filterMcpToolSchemas(
  tools: readonly McpToolSchemaView[],
  query: string,
): McpToolSchemaView[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...tools];
  return tools.filter(
    (tool) =>
      tool.name.toLowerCase().includes(q) ||
      (tool.description ?? "").toLowerCase().includes(q),
  );
}

function resolveSchemaFieldKind(propSchema: Record<string, unknown>): {
  kind: McpSchemaFieldKind;
  enumValues?: readonly unknown[];
} {
  if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
    return { kind: "enum", enumValues: propSchema.enum };
  }
  const rawType = propSchema.type;
  const primaryType = Array.isArray(rawType)
    ? rawType.find((item) => typeof item === "string" && item !== "null")
    : typeof rawType === "string"
      ? rawType
      : undefined;

  switch (primaryType) {
    case "string":
      return { kind: "string" };
    case "integer":
      return { kind: "integer" };
    case "number":
      return { kind: "number" };
    case "boolean":
      return { kind: "boolean" };
    case "object":
    case "array":
      return { kind: "json" };
    default:
      // 未声明 type 但有 properties / items 时视作复杂 JSON 字段
      if (propSchema.properties || propSchema.items) {
        return { kind: "json" };
      }
      return { kind: "string" };
  }
}

/**
 * 从 MCP 工具的 JSON Schema 提取可渲染表单字段列表（必填字段优先排前，保留原序）。
 */
export function extractMcpSchemaFields(
  inputSchema: Record<string, unknown> | undefined,
): McpSchemaFieldSpec[] {
  if (!inputSchema || typeof inputSchema !== "object") return [];
  const rawProps = inputSchema.properties;
  if (!rawProps || typeof rawProps !== "object" || Array.isArray(rawProps)) return [];

  const requiredSet = new Set<string>(
    Array.isArray(inputSchema.required)
      ? inputSchema.required.filter((item): item is string => typeof item === "string")
      : [],
  );

  const fields: McpSchemaFieldSpec[] = [];
  for (const [name, rawDef] of Object.entries(rawProps as Record<string, unknown>)) {
    const def = rawDef && typeof rawDef === "object" && !Array.isArray(rawDef)
      ? (rawDef as Record<string, unknown>)
      : {};
    const { kind, enumValues } = resolveSchemaFieldKind(def);
    fields.push({
      name,
      kind,
      required: requiredSet.has(name),
      description: typeof def.description === "string" ? def.description : undefined,
      enumValues,
      defaultValue: Object.prototype.hasOwnProperty.call(def, "default") ? def.default : undefined,
    });
  }

  // 必填项置前便于快速填写，同级保持原有顺序
  return [
    ...fields.filter((f) => f.required),
    ...fields.filter((f) => !f.required),
  ];
}

export function formatEnumOptionLabel(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

/**
 * 为提取出的字段生成初始字符串化表单值（若 schema 提供 default 则自动回填）。
 */
export function buildInitialMcpFormValues(
  fields: readonly McpSchemaFieldSpec[],
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of fields) {
    if (field.defaultValue !== undefined) {
      if (field.kind === "json") {
        values[field.name] = JSON.stringify(field.defaultValue, null, 2);
      } else if (field.kind === "boolean") {
        values[field.name] = field.defaultValue === true ? "true" : field.defaultValue === false ? "false" : "";
      } else if (field.kind === "enum") {
        values[field.name] = formatEnumOptionLabel(field.defaultValue);
      } else {
        values[field.name] = String(field.defaultValue);
      }
    } else {
      values[field.name] = "";
    }
  }
  return values;
}

export interface BuildMcpArgsResultOk {
  readonly ok: true;
  readonly args: Record<string, unknown>;
}

export interface BuildMcpArgsResultErr {
  readonly ok: false;
  readonly message: string;
  readonly fieldErrors: Record<string, string>;
}

/**
 * 校验表单字段并按 inputSchema 类型转换为强类型 JSON 参数对象。
 */
export function buildMcpArgsFromForm(
  fields: readonly McpSchemaFieldSpec[],
  values: Readonly<Record<string, string>>,
): BuildMcpArgsResultOk | BuildMcpArgsResultErr {
  const args: Record<string, unknown> = {};
  const fieldErrors: Record<string, string> = {};

  for (const field of fields) {
    const raw = values[field.name] ?? "";
    const trimmed = raw.trim();

    if (field.kind === "string") {
      if (raw.length === 0) {
        if (field.required) {
          fieldErrors[field.name] = `必填项「${field.name}」不能为空`;
        }
        continue;
      }
      args[field.name] = raw;
      continue;
    }

    if (!trimmed) {
      if (field.required) {
        fieldErrors[field.name] = `必填项「${field.name}」不能为空`;
      }
      continue;
    }

    if (field.kind === "number" || field.kind === "integer") {
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed)) {
        fieldErrors[field.name] = `「${field.name}」必须为有效数字`;
        continue;
      }
      if (field.kind === "integer" && !Number.isInteger(parsed)) {
        fieldErrors[field.name] = `「${field.name}」必须为整数`;
        continue;
      }
      args[field.name] = parsed;
      continue;
    }

    if (field.kind === "boolean") {
      if (trimmed === "true") {
        args[field.name] = true;
      } else if (trimmed === "false") {
        args[field.name] = false;
      } else {
        fieldErrors[field.name] = `「${field.name}」必须为 true 或 false`;
      }
      continue;
    }

    if (field.kind === "enum") {
      const matched = (field.enumValues ?? []).find((item) => formatEnumOptionLabel(item) === raw || formatEnumOptionLabel(item) === trimmed);
      if (matched === undefined) {
        fieldErrors[field.name] = `「${field.name}」不在允许的枚举选项范围内`;
        continue;
      }
      args[field.name] = matched;
      continue;
    }

    // complex json (object / array)
    try {
      args[field.name] = JSON.parse(trimmed);
    } catch (err) {
      const detail = err instanceof Error ? err.message : "格式无效";
      fieldErrors[field.name] = `「${field.name}」JSON 解析失败：${detail}`;
    }
  }

  const errorKeys = Object.keys(fieldErrors);
  if (errorKeys.length > 0) {
    return {
      ok: false,
      message: fieldErrors[errorKeys[0]!]!,
      fieldErrors,
    };
  }
  return { ok: true, args };
}

export function parseMcpRawArgsJson(
  raw: string,
): { ok: true; args: Record<string, unknown> } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, args: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    const detail = err instanceof Error ? err.message : "语法错误";
    return { ok: false, message: `参数 JSON 解析失败：${detail}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, message: "工具入参 JSON 根节点必须为对象（例如 {}）。" };
  }
  return { ok: true, args: parsed as Record<string, unknown> };
}

export function serializeMcpArgsToJson(args: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(args, null, 2);
}

/**
 * 尽最大努力按各字段声明的 schema kind 独立转型并序列化为 JSON 字符串：
 * 留空项（含未填必填项）跳过不写，仅某字段自身无法按类型解析时才回退为原始字符串，
 * 避免因另一必填项为空把已填的数字/布尔/枚举/JSON 全部劣化成字符串。
 */
export function buildBestEffortMcpArgsJsonFromForm(
  fields: readonly McpSchemaFieldSpec[],
  values: Readonly<Record<string, string>>,
): string {
  const args: Record<string, unknown> = {};

  for (const field of fields) {
    const raw = values[field.name] ?? "";
    const trimmed = raw.trim();

    if (field.kind === "string") {
      if (raw.length === 0) continue;
      args[field.name] = raw;
      continue;
    }

    if (!trimmed) {
      continue;
    }

    if (field.kind === "integer") {
      const parsed = Number(trimmed);
      args[field.name] = Number.isFinite(parsed) && Number.isInteger(parsed) ? parsed : raw;
      continue;
    }

    if (field.kind === "number") {
      const parsed = Number(trimmed);
      args[field.name] = Number.isFinite(parsed) ? parsed : raw;
      continue;
    }

    if (field.kind === "boolean") {
      if (trimmed === "true") {
        args[field.name] = true;
      } else if (trimmed === "false") {
        args[field.name] = false;
      } else {
        args[field.name] = raw;
      }
      continue;
    }

    if (field.kind === "enum") {
      const matched = (field.enumValues ?? []).find(
        (item) => formatEnumOptionLabel(item) === raw || formatEnumOptionLabel(item) === trimmed,
      );
      args[field.name] = matched !== undefined ? matched : raw;
      continue;
    }

    // complex json (object / array)
    try {
      args[field.name] = JSON.parse(trimmed);
    } catch {
      args[field.name] = raw;
    }
  }

  return serializeMcpArgsToJson(args);
}

/**
 * 从 JSON 原文模式安全回填表单状态，检测是否存在 schema 未声明的额外键并提示用户。
 */
export function hydrateMcpFormFromJson(
  fields: readonly McpSchemaFieldSpec[],
  rawJson: string,
):
  | { ok: true; values: Record<string, string>; extraKeys: string[] }
  | { ok: false; message: string } {
  const parsed = parseMcpRawArgsJson(rawJson);
  if (!parsed.ok) return parsed;

  const knownNames = new Set(fields.map((f) => f.name));
  const extraKeys = Object.keys(parsed.args).filter((k) => !knownNames.has(k));
  const values: Record<string, string> = {};

  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(parsed.args, field.name)) {
      values[field.name] = "";
      continue;
    }
    const val = parsed.args[field.name];
    if (val === undefined || val === null) {
      values[field.name] = "";
    } else if (field.kind === "json") {
      values[field.name] = JSON.stringify(val, null, 2);
    } else if (field.kind === "boolean") {
      values[field.name] = val === true ? "true" : val === false ? "false" : String(val);
    } else if (field.kind === "enum") {
      values[field.name] = formatEnumOptionLabel(val);
    } else if (typeof val === "object") {
      values[field.name] = JSON.stringify(val);
    } else {
      values[field.name] = String(val);
    }
  }

  return { ok: true, values, extraKeys };
}

export function parseMcpTimeoutSecToMs(
  raw: string,
  defaultSec: number = MCP_TESTER_DEFAULT_TIMEOUT_SEC,
): { ok: true; timeoutMs: number } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, timeoutMs: defaultSec * 1000 };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || !Number.isInteger(num)) {
    return { ok: false, message: "超时秒数必须为 1 到 60 之间的整数。" };
  }
  if (num < MCP_TESTER_MIN_TIMEOUT_SEC || num > MCP_TESTER_MAX_TIMEOUT_SEC) {
    return {
      ok: false,
      message: `超时秒数需在 ${MCP_TESTER_MIN_TIMEOUT_SEC}–${MCP_TESTER_MAX_TIMEOUT_SEC} 秒之间。`,
    };
  }
  return { ok: true, timeoutMs: num * 1000 };
}

export function formatMcpErrorCodeLabel(code?: string): string {
  switch (code) {
    case "SERVER_NOT_FOUND":
      return "MCP 服务未注册";
    case "SERVER_DISABLED":
      return "MCP 服务已停用";
    case "MCP_CREDENTIALS_REQUIRED":
      return "MCP 服务缺少必填凭据";
    case "DISCOVERY_FAILED":
      return "工具列表拉取失败";
    case "CALL_TIMEOUT":
      return "工具调用超时（已中止，未自动重试）";
    case "CALL_FAILED":
      return "上游工具调用失败";
    default:
      return code || "未知错误";
  }
}

export interface McpTesterErrorInfo { // 区分老服务端缺接口降级与运行时异常
  readonly unsupported: boolean;
  readonly tone: SemanticTone;
  readonly message: string;
}

export function classifyMcpTesterError(err: unknown, rpcName: string): McpTesterErrorInfo {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string"
          ? (err as { message: string }).message
          : "";
  const lower = raw.toLowerCase();
  const isMissingRpc =
    lower.includes("method_not_found") ||
    lower.includes("unknown rpc") ||
    lower.includes("unknown method") ||
    lower.includes("unhandled rpc") ||
    lower.includes("no handler") ||
    lower.includes("not registered") ||
    lower.includes("not implemented");
  if (isMissingRpc) {
    return {
      unsupported: true,
      tone: "muted",
      message: `当前服务端版本尚未提供 ${rpcName} 接口，请升级或重启服务端后重试。`,
    };
  }
  return {
    unsupported: false,
    tone: "danger",
    message: raw ? `调用异常：${raw}` : "MCP 工具调试调用失败，请稍后重试。",
  };
}

export interface McpCallResultDisplay { // 供工具试调结果面板渲染的结构化摘要
  readonly statusBadge: StatusBadgeMeta;
  readonly durationText: string;
  readonly errorSummary: string | null;
  readonly truncatedNotice: string | null;
  readonly outputText: string;
  readonly structuredJson: string;
}

export function formatMcpCallResultDisplay(res: McpCallToolOutput): McpCallResultDisplay {
  let statusBadge: StatusBadgeMeta;
  if (res.ok && !res.isError) {
    statusBadge = { label: "调用成功", tone: "success" };
  } else if (res.ok && res.isError) {
    statusBadge = { label: "工具返回业务错误 (isError)", tone: "warning" };
  } else if (res.errorCode === "CALL_TIMEOUT") {
    statusBadge = { label: "调用超时", tone: "warning" };
  } else {
    statusBadge = { label: "调用失败", tone: "danger" };
  }

  const durationText = `耗时 ${Math.max(0, Math.round(res.durationMs))}ms`;

  const errorSummary =
    res.errorCode || res.errorMessage
      ? res.errorCode
        ? `${formatMcpErrorCodeLabel(res.errorCode)} (${res.errorCode})${res.errorMessage ? `：${res.errorMessage}` : ""}`
        : (res.errorMessage ?? null)
      : res.isError
        ? "上游工具返回 isError=true，请检查下方脱敏输出详情。"
        : null;

  const truncatedNotice = res.truncated
    ? "返回内容超过 64KB 安全上限，服务端已自动截断并执行凭据脱敏。"
    : null;

  let structuredJson = "[]";
  try {
    structuredJson = JSON.stringify(res.content ?? [], null, 2);
  } catch {
    structuredJson = String(res.content);
  }

  const outputText =
    res.rawText && res.rawText.trim().length > 0
      ? res.rawText
      : res.content.length > 0
        ? structuredJson
        : res.errorMessage ?? "（空输出）";

  return {
    statusBadge,
    durationText,
    errorSummary,
    truncatedNotice,
    outputText,
    structuredJson,
  };
}
