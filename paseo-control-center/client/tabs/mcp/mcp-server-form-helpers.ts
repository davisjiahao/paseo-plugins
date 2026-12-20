import type { FieldValidator } from "../../shell/FormField"; // 引入全站统一表单域失焦校验器类型
import { parsePosixArgs, type ParsedMcpDraftItem } from "../../shell/smart-paste-parsers"; // 引入 POSIX 引号安全分词器与 mcpServers JSON 解析类型

// 改动原因：P2b 抽离新增/编辑 MCP 上游弹窗纯逻辑（get_server 脱敏回填 + Vault 留空不覆盖、JSON 粘贴单条/多条填充与自动标密、POSIX 引号 args 编解码与校验、probe_draft 安全载荷、稳定自增 rowKey 与脏态判定）；影响范围：client/tabs/mcp/

export type McpTransportKind = "http" | "sse" | "stdio"; // MCP 上游传输协议枚举

export interface McpSecretEntryView { // 对齐 pcc.mcp.get_server 返回的脱敏 env/header 条目
  readonly key: string;
  readonly value?: string;
  readonly inVault: boolean;
  readonly maskedHint?: string;
}

export interface McpGetServerView { // 对齐 pcc.mcp.get_server ok:true 返回视图
  readonly serverId: string;
  readonly name: string;
  readonly transport: McpTransportKind;
  readonly enabled: boolean;
  readonly url?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly envEntries: readonly McpSecretEntryView[];
  readonly headerEntries: readonly McpSecretEntryView[];
}

export interface McpKvRow { // 环境变量 / HTTP 请求头编辑器单行模型（稳定自增 rowKey 防输入失焦）
  readonly rowKey: string; // 稳定唯一键（不随 key 文本变化）
  readonly key: string; // 环境变量名或请求头名
  readonly value: string; // 用户本轮输入值（inVault 为真且未改写时恒为空串，绝不回显明文或掩码）
  readonly sensitive: boolean; // 「🔒 入保险库」敏感输入开关
  readonly inVault: boolean; // 编辑态来自后端保险库占位标记（true 时锁定显隐且留空不覆盖）
  readonly maskedHint?: string; // 后端脱敏提示（仅作展示辅助，绝不提交）
}

export interface McpServerFormDraft { // 新增/编辑 MCP 弹窗完整表单草稿
  readonly serverId: string;
  readonly name: string;
  readonly transport: McpTransportKind;
  readonly endpointVal: string; // stdio 对应 command，http/sse 对应 url
  readonly argsText: string; // stdio POSIX 引号安全参数字符串
  readonly cwd: string; // stdio 可选工作目录
  readonly enabled: boolean; // 创建/保存后是否立即启用
  readonly envRows: readonly McpKvRow[]; // stdio 环境变量列表
  readonly headerRows: readonly McpKvRow[]; // http/sse 请求头列表
}

export interface McpServerModalSubmitPayload { // 对齐 pcc.mcp.upsert_server 的结构化提交载荷
  readonly serverId: string;
  readonly name: string;
  readonly transport: McpTransportKind;
  readonly enabled: boolean;
  readonly command?: string;
  readonly args?: string[];
  readonly cwd?: string;
  readonly url?: string;
  readonly env?: Record<string, string>;
  readonly headers?: Record<string, string>;
  readonly preserveVaultEnvKeys?: string[]; // P3：编辑态仍存在且留空未改动的 inVault env 键名
  readonly preserveVaultHeaderKeys?: string[]; // P3：编辑态仍存在且留空未改动的 inVault headers 键名
  readonly vaultEnvKeys?: string[]; // P1-1：非空且勾选「入保险库」的 env 键名（强制落 Vault）
  readonly vaultHeaderKeys?: string[]; // P1-1：非空且勾选「入保险库」的 headers 键名（强制落 Vault）
}

export interface McpProbeDraftPayload extends McpServerModalSubmitPayload { // 对齐 pcc.mcp.probe_draft 零落盘探测载荷
  readonly existingServerId?: string; // 编辑态透传原 serverId，遵循后端同目标 Vault 安全复用
}

export interface McpProbeDraftResult { // 对齐 pcc.mcp.probe_draft 返回视图
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly toolCount: number;
  readonly toolNames: readonly string[];
  readonly estimatedUtf8Bytes: number;
  readonly errorCode?: string;
  readonly error?: string;
}

const SENSITIVE_KV_KEY_RE = /(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|BEARER)/i; // 新增行或手输键名时的自动标密建议规则
const SERVER_ID_RE = /^[A-Za-z0-9._-]+$/; // 允许字母、数字、点、下划线与短横线，避免路径或空白注入

export function createKvRowKeyGenerator(prefix = "kv"): () => string { // 创建单调递增稳定 rowKey 生成器
  let seq = 0;
  return () => {
    seq += 1;
    return `${prefix}-${seq}`;
  };
}

export function isSuggestedSensitiveKvKey(key: string): boolean { // 判断键名是否疑似敏感凭据
  return SENSITIVE_KV_KEY_RE.test(key.trim());
}

export function createEmptyKvRow(nextRowKey: () => string, sensitive = false): McpKvRow { // 创建空白 KV 编辑行
  return {
    rowKey: nextRowKey(),
    key: "",
    value: "",
    sensitive,
    inVault: false,
  };
}

export function createEmptyMcpServerDraft(): McpServerFormDraft { // 创建空白新增表单初始草稿
  return {
    serverId: "",
    name: "",
    transport: "http",
    endpointVal: "",
    argsText: "",
    cwd: "",
    enabled: true,
    envRows: [],
    headerRows: [],
  };
}

export function cloneMcpServerDraft(draft: McpServerFormDraft): McpServerFormDraft { // 深拷贝表单草稿用于开窗脏态基线比对
  return {
    ...draft,
    envRows: draft.envRows.map((row) => ({ ...row })),
    headerRows: draft.headerRows.map((row) => ({ ...row })),
  };
}

/**
 * 将 stdio args 字符串数组无损编码为 POSIX 命令行文本：
 * - 空串编码为 `""`
 * - 含空白、引号或反斜杠的参数以双引号包裹并转义内部 `\`、`"`、`$`、`` ` ``
 * - 确保经过 `parsePosixArgs(formatPosixArgsToString(args))` 严格往返一致
 */
export function formatPosixArgsToString(args?: readonly string[]): string {
  if (!args || args.length === 0) return "";
  return args
    .map((arg) => {
      if (arg.length === 0) return '""';
      if (!/[\s"'\\$`]/.test(arg)) return arg;
      const escaped = arg.replace(/([\\"$`])/g, "\\$1");
      return `"${escaped}"`;
    })
    .join(" ");
}

/**
 * 将 pcc.mcp.get_server 返回的脱敏配置转换为编辑态表单草稿：
 * - 对 inVault=true 的 envEntries / headerEntries 强制将 value 置为空串（绝不回显明文或掩码）并开启 sensitive+inVault
 * - 非敏感项原样回填 key 与 value
 */
export function draftFromGetServerResponse(
  res: McpGetServerView,
  nextRowKey: () => string,
): McpServerFormDraft {
  const mapEntries = (entries: readonly McpSecretEntryView[]): McpKvRow[] =>
    entries.map((entry) =>
      entry.inVault
        ? {
            rowKey: nextRowKey(),
            key: entry.key,
            value: "", // 铁律：保险库托管项绝不回显明文或 "••••" 到输入值
            sensitive: true,
            inVault: true,
            maskedHint: entry.maskedHint,
          }
        : {
            rowKey: nextRowKey(),
            key: entry.key,
            value: entry.value ?? "",
            sensitive: false,
            inVault: false,
          },
    );

  return {
    serverId: res.serverId,
    name: res.name,
    transport: res.transport,
    endpointVal: res.transport === "stdio" ? (res.command ?? "") : (res.url ?? ""),
    argsText: formatPosixArgsToString(res.args),
    cwd: res.cwd ?? "",
    enabled: res.enabled,
    envRows: mapEntries(res.envEntries),
    headerRows: mapEntries(res.headerEntries),
  };
}

/**
 * 将 parseMcpJsonPaste 解析出的单条 MCP 配置填入表单草稿：
 * - 对疑似敏感 env/headers 键自动开启 sensitive（「🔒 入保险库」）开关
 * - 若处于编辑态（提供 lockedServerId），强制锁死原 serverId 不被 JSON 覆盖
 */
export function draftFromParsedMcpItem(
  item: ParsedMcpDraftItem,
  nextRowKey: () => string,
  lockedServerId?: string | null,
): McpServerFormDraft {
  const effectiveServerId =
    lockedServerId && lockedServerId.trim().length > 0 ? lockedServerId.trim() : item.id;
  return {
    serverId: effectiveServerId,
    name: item.name,
    transport: item.transport,
    endpointVal: item.transport === "stdio" ? (item.command ?? "") : (item.url ?? ""),
    argsText: formatPosixArgsToString(item.args),
    cwd: item.cwd ?? "",
    enabled: item.enabled,
    envRows: item.envEntries.map((entry) => ({
      rowKey: nextRowKey(),
      key: entry.key,
      value: entry.value,
      sensitive: entry.suggestVault,
      inVault: false,
    })),
    headerRows: item.headerEntries.map((entry) => ({
      rowKey: nextRowKey(),
      key: entry.key,
      value: entry.value,
      sensitive: entry.suggestVault,
      inVault: false,
    })),
  };
}

function areKvRowsEqual(a: readonly McpKvRow[], b: readonly McpKvRow[]): boolean { // 比对两组 KV 行是否存在语义变更
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.key !== right.key ||
      left.value !== right.value ||
      left.sensitive !== right.sensitive ||
      left.inVault !== right.inVault
    ) {
      return false;
    }
  }
  return true;
}

export function isMcpServerDraftDirty(
  draft: McpServerFormDraft,
  baseline: McpServerFormDraft,
): boolean { // 比较当前表单草稿与开窗/回填基线是否产生未保存修改（驱动 DirtyCloseGuard）
  if (draft.serverId !== baseline.serverId) return true;
  if (draft.name !== baseline.name) return true;
  if (draft.transport !== baseline.transport) return true;
  if (draft.endpointVal !== baseline.endpointVal) return true;
  if (draft.argsText !== baseline.argsText) return true;
  if (draft.cwd !== baseline.cwd) return true;
  if (draft.enabled !== baseline.enabled) return true;
  if (!areKvRowsEqual(draft.envRows, baseline.envRows)) return true;
  if (!areKvRowsEqual(draft.headerRows, baseline.headerRows)) return true;
  return false;
}

export function createMcpServerIdValidator(): FieldValidator<string> { // serverId 失焦/实时校验器
  return (value) => {
    const trimmed = value.trim();
    if (!trimmed) {
      return { status: "error", message: "请填写上游标识 serverId（如 my-mcp）。" };
    }
    if (!SERVER_ID_RE.test(trimmed)) {
      return {
        status: "error",
        message: "serverId 仅支持字母、数字、点、下划线与短横线，不能包含空格或特殊符号。",
      };
    }
    return { status: "valid" };
  };
}

export function createMcpNameValidator(): FieldValidator<string> { // 展示名称失焦校验器（可选，仅过长告警）
  return (value) => {
    const trimmed = value.trim();
    if (!trimmed) return { status: "idle" };
    if (trimmed.length > 80) {
      return { status: "warning", message: "展示名称较长，建议控制在 80 字符以内。" };
    }
    return { status: "valid" };
  };
}

export function validateMcpRemoteUrl(rawUrl: string): { ok: true; url: string } | { ok: false; message: string } { // 校验 HTTP/SSE 端点 URL（拒绝非法协议与内嵌 userinfo）
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, message: "请填写服务端点 URL（以 http:// 或 https:// 开头）。" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: "URL 格式不合法，请输入完整的 http:// 或 https:// 地址。" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, message: "URL 协议必须为 http:// 或 https://。" };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      message: "URL 不允许包含内嵌凭据（username:password@），请改用下方请求头配置鉴权。",
    };
  }
  return { ok: true, url: trimmed };
}

export function createMcpEndpointValidator(transport: McpTransportKind): FieldValidator<string> { // 启动命令 / 服务端点 URL 校验器
  return (value) => {
    const trimmed = value.trim();
    if (transport === "stdio") {
      if (!trimmed) {
        return { status: "error", message: "stdio 上游必须填写启动命令 command（如 npx 或 node）。" };
      }
      return { status: "valid" };
    }
    const checked = validateMcpRemoteUrl(trimmed);
    if (!checked.ok) {
      return { status: "error", message: checked.message };
    }
    return { status: "valid" };
  };
}

export function createMcpArgsValidator(): FieldValidator<string> { // stdio POSIX 引号安全参数校验器（遇未闭合引号即时报错阻断）
  return (value) => {
    if (!value.trim()) return { status: "idle" };
    const parsed = parsePosixArgs(value);
    if (parsed.unclosedQuote) {
      return {
        status: "error",
        message: `命令参数存在未闭合引号（${parsed.unclosedQuote}），请补齐引号后再保存或探测。`,
      };
    }
    return {
      status: "valid",
      message: `已按 POSIX 规则解析为 ${parsed.args.length} 个参数`,
    };
  };
}

/**
 * 将表单 KV 编辑行聚合为提交字典：
 * - 跳过空键名行
 * - 编辑态下若某 Vault 行（inVault=true）留空，则严格省略该键，不以空串或掩码覆盖后端既有 Vault 引用
 */
export function collectActiveKvMap(
  rows: readonly McpKvRow[],
  options: { readonly isEdit: boolean },
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  let count = 0;
  for (const row of rows) {
    const key = row.key.trim();
    if (!key || key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (options.isEdit && row.inVault && row.value.trim().length === 0) {
      continue; // Vault 托管项留空保持不变，绝不覆盖为空串
    }
    out[key] = row.value;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

/**
 * 收集编辑态下仍存在于表单中且留空未改动的 inVault 键名（供后端同目标安全保留 Vault 引用）：
 * - 用户主动删除的行不在 rows 中，不会列入（后端将释放其旧 Vault 项）
 * - 用户填入新值的行走 env/headers 覆盖更新，不会列入
 */
export function collectPreservedVaultKeys(
  rows: readonly McpKvRow[],
  options: { readonly isEdit: boolean },
): string[] | undefined {
  if (!options.isEdit) return undefined;
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const row of rows) {
    const key = row.key.trim();
    if (!key || key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (row.inVault && row.value.trim().length === 0 && !seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys.length > 0 ? keys : undefined;
}

/**
 * 收集非空值且勾选「🔒 入保险库」（row.sensitive === true）的键名：
 * - 自动排除留空 inVault 行（该类行由 collectPreservedVaultKeys 归入 preserveVault*）
 * - 含 JSON 自动标密键与用户手动点锁的自定义键，确保后端强制写入 SecretsVault
 */
export function collectExplicitVaultKeys(rows: readonly McpKvRow[]): string[] | undefined {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const row of rows) {
    const key = row.key.trim();
    if (!key || key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (row.sensitive === true && row.value.trim().length > 0 && !seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys.length > 0 ? keys : undefined;
}

/**
 * 校验草稿并构建 pcc.mcp.upsert_server 结构化提交载荷（含 POSIX args 分词、cwd、env/headers、preserveVault*、vault*Keys 与 enabled）。
 */
export function buildMcpSubmitPayload(
  draft: McpServerFormDraft,
  options: { readonly isEdit: boolean },
): { readonly ok: true; readonly payload: McpServerModalSubmitPayload } | { readonly ok: false; readonly message: string } {
  const sid = draft.serverId.trim();
  const idCheck = createMcpServerIdValidator()(sid);
  if (idCheck?.status === "error") {
    return { ok: false, message: idCheck.message ?? "serverId 格式不合法" };
  }

  const endpointCheck = createMcpEndpointValidator(draft.transport)(draft.endpointVal);
  if (endpointCheck?.status === "error") {
    return { ok: false, message: endpointCheck.message ?? "端点或命令不合法" };
  }

  const name = draft.name.trim() || sid;
  if (draft.transport === "stdio") {
    const parsedArgs = parsePosixArgs(draft.argsText);
    if (parsedArgs.unclosedQuote) {
      return {
        ok: false,
        message: `命令参数存在未闭合引号（${parsedArgs.unclosedQuote}），请修正后再提交。`,
      };
    }
    const cwd = draft.cwd.trim();
    const env = collectActiveKvMap(draft.envRows, options);
    const preserveVaultEnvKeys = collectPreservedVaultKeys(draft.envRows, options);
    const vaultEnvKeys = collectExplicitVaultKeys(draft.envRows);
    return {
      ok: true,
      payload: {
        serverId: sid,
        name,
        transport: "stdio",
        enabled: draft.enabled,
        command: draft.endpointVal.trim(),
        ...(parsedArgs.args.length > 0 ? { args: parsedArgs.args } : {}),
        ...(cwd ? { cwd } : {}),
        ...(env ? { env } : {}),
        ...(preserveVaultEnvKeys ? { preserveVaultEnvKeys } : {}),
        ...(vaultEnvKeys ? { vaultEnvKeys } : {}),
      },
    };
  }

  const headers = collectActiveKvMap(draft.headerRows, options);
  const preserveVaultHeaderKeys = collectPreservedVaultKeys(draft.headerRows, options);
  const vaultHeaderKeys = collectExplicitVaultKeys(draft.headerRows);
  return {
    ok: true,
    payload: {
      serverId: sid,
      name,
      transport: draft.transport,
      enabled: draft.enabled,
      url: draft.endpointVal.trim(),
      ...(headers ? { headers } : {}),
      ...(preserveVaultHeaderKeys ? { preserveVaultHeaderKeys } : {}),
      ...(vaultHeaderKeys ? { vaultHeaderKeys } : {}),
    },
  };
}

/**
 * 校验草稿并构建 pcc.mcp.probe_draft 零落盘实探载荷：
 * - 编辑态透传 existingServerId，遵循后端同目标安全复用既有 Vault 引用（跨目标后端硬拒）
 * - 新增态若尚未填写 serverId，回退临时探测标识 `draft-mcp` 不阻断先测连后命名
 */
export function buildMcpProbeDraftPayload(
  draft: McpServerFormDraft,
  options: { readonly editingServerId: string | null },
): { readonly ok: true; readonly payload: McpProbeDraftPayload } | { readonly ok: false; readonly message: string } {
  const isEdit = Boolean(options.editingServerId);
  const probeDraft: McpServerFormDraft =
    !isEdit && !draft.serverId.trim()
      ? { ...draft, serverId: "draft-mcp", name: draft.name.trim() || "draft-mcp" }
      : draft;

  const built = buildMcpSubmitPayload(probeDraft, { isEdit });
  if (!built.ok) {
    return built;
  }

  const hasPreservedVault =
    (built.payload.preserveVaultEnvKeys?.length ?? 0) > 0 ||
    (built.payload.preserveVaultHeaderKeys?.length ?? 0) > 0;
  return {
    ok: true,
    payload: {
      ...built.payload,
      ...(options.editingServerId && hasPreservedVault
        ? { existingServerId: options.editingServerId }
        : {}),
    },
  };
}

export function summarizeMcpKvChanges(rows: readonly McpKvRow[]): {
  readonly total: number;
  readonly vaultLockedCount: number;
  readonly sensitiveCount: number;
} { // 汇总当前 KV 列表条数与敏感/保险库数量，用于界面辅助提示
  let vaultLockedCount = 0;
  let sensitiveCount = 0;
  for (const row of rows) {
    if (row.inVault && row.value.trim().length === 0) {
      vaultLockedCount += 1;
    }
    if (row.sensitive || row.inVault) {
      sensitiveCount += 1;
    }
  }
  return { total: rows.length, vaultLockedCount, sensitiveCount };
}
