import { hasNonBlankSecret, isEnvPlaceholderValue, isSensitiveConfigKey, type Redactor } from "../../core/redactor"; // 普通编辑保留可解析的纯环境引用，get_server/probe_draft/call_tool 复用敏感键与脱敏器
import { GATEWAY_TOKEN_SECRET_REF } from "../../../shared/constants"; // 引入本地网关 Token 固定引用键以防调试输出泄露
import { resolveMcpServerCredentials } from "./credentials"; // 管理面与连接池共用凭据解析
import { redactMcpUrl } from "./inline-credentials"; // 历史 URL 输出前按结构脱敏
import { deleteUnreferencedMcpSecrets, runWithMcpWriteLock, stageMcpSecret } from "./write-lock"; // 对配置与 Vault 使用同一写边界
import { isMagpieUrl } from "../../../shared/magpie-detect"; // 引入 Magpie 3425 URL 检测纯函数
import {
  mcpCallToolRpc, // P4-A：受控 MCP 工具调试调用
  mcpDeleteServerRpc,
  mcpGetServerRpc, // B1a：只读获取单个 MCP 上游脱敏配置
  mcpImportMagpieApplyRpc,
  mcpImportMagpiePreviewRpc,
  mcpListRpc,
  mcpListToolSchemasRpc, // P4-A：读取已启用 MCP 上游完整工具元数据
  mcpProbeDraftRpc, // B1a：零落盘 MCP 草稿探测
  mcpRestartServerRpc,
  mcpSetEndpointModeRpc,
  mcpSetServerEnabledRpc,
  mcpSetToolPolicyRpc,
  mcpUpsertServerRpc,
} from "../../../shared/rpc"; // 引入全部 MCP 管理面 RPC 契约（含仅切换启停的 set_server_enabled，修复 S01）
import type { ModuleContext } from "../../core/module-context"; // 引入 T0 冻结模块上下文
import type { EndpointAuthorizer } from "./authorizer"; // 引入端点授权与预算评估器
import type { McpMetadataCache } from "./cache"; // 引入元数据缓存
import type { McpHttpHub } from "./http-handler"; // 引入本地 MCP HTTP Hub
import { buildMcpSecretRef, isSensitiveKeyValue, type MagpieImporter } from "./magpie-importer"; // 引入 Magpie 只读导入器与敏感项拆分函数
import type { UpstreamPool } from "./pool"; // 引入共享上游连接池
import {
  allocateNextServerRevision,
  DEFAULT_REGISTERED_MCP_AGENTS,
  normalizeMcpStoredConfig,
  type McpStoredServer,
} from "./types"; // 引入内部配置规整、单调代数分配与常量

// 改动原因：注册并实现 8 条 pcc.mcp.* 管理面 RPC；业务背景：串联配置写盘、Vault 凭据隔离、configRevision 淘汰、活跃会话通知与 Magpie 只读导入（CONTRACT-002/004/007 / TC-016..020）；影响范围：server/modules/mcp/

export interface McpRpcDeps { // MCP RPC 处理器所需内部协作组件
  ctx: ModuleContext; // T0 冻结模块上下文
  cache: McpMetadataCache; // 工具元数据缓存
  authorizer: EndpointAuthorizer; // 统一按端点授权器
  pool: UpstreamPool; // 共享上游连接池
  hub: McpHttpHub; // HTTP/SSE MCP Hub
  importer: MagpieImporter; // Magpie 24 MCP 只读导入器
}

function normalizeMcpTargetUrl(rawUrl: string): string { // 规范化 HTTP/SSE 目标地址以便同目标比对
  const parsed = new URL(rawUrl.trim());
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.protocol}//${parsed.host.toLowerCase()}${normalizedPath}${parsed.search}`;
}

function hasMcpTargetChanged( // 判定草稿探测相对已有 MCP 上游是否发生跨目标篡改（防 Vault 凭据偷渡）
  existing: McpStoredServer,
  draft: {
    transport: McpStoredServer["transport"];
    url?: string;
    command?: string;
    args?: string[];
    cwd?: string;
  },
): boolean {
  if (existing.transport !== draft.transport) return true;
  if (draft.transport === "stdio") {
    const prevCmd = (existing.command ?? "").trim();
    const nextCmd = (draft.command ?? "").trim();
    if (prevCmd !== nextCmd) return true;
    const prevCwd = (existing.cwd ?? "").trim();
    const nextCwd = (draft.cwd ?? "").trim();
    if (prevCwd !== nextCwd) return true;
    const prevArgs = existing.args ?? [];
    const nextArgs = draft.args ?? [];
    if (prevArgs.length !== nextArgs.length) return true;
    return prevArgs.some((arg, i) => arg !== nextArgs[i]);
  }
  try {
    return normalizeMcpTargetUrl(existing.url ?? "") !== normalizeMcpTargetUrl(draft.url ?? "");
  } catch {
    return true; // 任一 URL 无法安全解析时保守拒绝复用旧 Vault 凭据
  }
}

const MCP_CALL_TOOL_DEFAULT_TIMEOUT_MS = 30_000; // P4-A MCP 工具调试调用默认超时（30s）
const MCP_CALL_TOOL_MIN_TIMEOUT_MS = 1_000; // P4-A MCP 工具调试调用最小超时（1s）
const MCP_CALL_TOOL_MAX_TIMEOUT_MS = 60_000; // P4-A MCP 工具调试调用最大超时（60s）
const MCP_CALL_TOOL_MAX_OUTPUT_BYTES = 64 * 1024; // P4-A MCP 工具调试输出安全截断上限（64KB）

function safeMcpSliceWithoutBrokenSurrogate(text: string, end: number): string { // 避免在 UTF-16 高代理处拆断导致非法 Unicode
  let len = Math.max(0, Math.min(end, text.length));
  if (len > 0) {
    const code = text.charCodeAt(len - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      len -= 1;
    }
  }
  return text.slice(0, len);
}

function fitMcpTextBySerializedJsonBytes<T>( // 对最终 JSON.stringify 产物做二分截断定界，严格计入转义膨胀与包装字节
  text: string,
  maxBytes: number,
  buildCandidate: (slice: string) => T,
): { value: T; slice: string; truncated: boolean } {
  const fullCandidate = buildCandidate(text);
  if (Buffer.byteLength(JSON.stringify(fullCandidate) ?? "", "utf8") <= maxBytes) {
    return { value: fullCandidate, slice: text, truncated: false };
  }
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    const candidateSlice = safeMcpSliceWithoutBrokenSurrogate(text, mid);
    const candidate = buildCandidate(candidateSlice);
    if (Buffer.byteLength(JSON.stringify(candidate) ?? "", "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  const finalSlice = safeMcpSliceWithoutBrokenSurrogate(text, low);
  return {
    value: buildCandidate(finalSlice),
    slice: finalSlice,
    truncated: true,
  };
}

function buildMcpDebugRedactor(ctx: ModuleContext, server: McpStoredServer): Redactor { // 派生独立脱敏器并登记该上游全部已解析凭据与本地网关 Token
  const localRedactor = ctx.redactor.clone();
  const gatewayToken = ctx.secrets.get(GATEWAY_TOKEN_SECRET_REF);
  if (gatewayToken) localRedactor.registerSecret(gatewayToken);
  const resolved = resolveMcpServerCredentials(server, ctx.secrets, ctx.paths.getEnv());
  const registerWithBearer = (val: string | undefined) => {
    if (!hasNonBlankSecret(val)) return;
    localRedactor.registerSecret(val);
    const authMatch = /^(?:Bearer|Basic)\s+(.+)$/i.exec(val.trim());
    if (authMatch?.[1]) {
      localRedactor.registerSecret(authMatch[1]);
    }
  };
  for (const [k, v] of Object.entries(resolved.env)) {
    if (Object.hasOwn(server.envSecretRefs ?? {}, k) || isSensitiveKeyValue(k, v) || isSensitiveConfigKey(k)) {
      registerWithBearer(v);
    }
  }
  for (const v of Object.values(resolved.headers)) {
    registerWithBearer(v);
  }
  return localRedactor;
}

function sanitizeMcpCallOutput( // 脱敏并按 64KB UTF-8 截断 MCP 工具返回内容与纯文本摘要
  rawContent: readonly unknown[],
  structuredContent: unknown,
  redactor: Redactor,
): { content: unknown[]; rawText: string; truncated: boolean } {
  let truncated = false;
  const redactedItems = rawContent.map((item) => redactor.redactUnknown(item));
  const textFragments: string[] = [];
  for (const item of redactedItems) {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      if (rec.type === "text" && typeof rec.text === "string") {
        textFragments.push(rec.text);
        continue;
      }
    }
    if (typeof item === "string") {
      textFragments.push(item);
    } else {
      try {
        textFragments.push(JSON.stringify(item));
      } catch {
        textFragments.push(String(item));
      }
    }
  }
  if (textFragments.length === 0 && structuredContent !== undefined) {
    const safeStructured = redactor.redactUnknown(structuredContent);
    try {
      textFragments.push(JSON.stringify(safeStructured));
    } catch {
      textFragments.push(redactor.redactString(String(safeStructured)));
    }
  }

  const rawTextRes = fitMcpTextBySerializedJsonBytes(
    textFragments.join("\n"),
    MCP_CALL_TOOL_MAX_OUTPUT_BYTES,
    (slice) => slice,
  );
  if (rawTextRes.truncated) truncated = true;

  const minTruncatedItemBytes = Buffer.byteLength(
    JSON.stringify({ type: "text", text: "", truncated: true }),
    "utf8",
  );
  const safeContent: unknown[] = [];
  let usedContentBytes = 2; // 初始空数组 "[]" 的 UTF-8 字节数
  for (const item of redactedItems) {
    const itemSerialized = JSON.stringify(item) ?? "null";
    const itemBytes = Buffer.byteLength(itemSerialized, "utf8");
    const separatorBytes = safeContent.length === 0 ? 0 : 1; // 非首项需计入数组分隔逗号 ","
    const remaining = MCP_CALL_TOOL_MAX_OUTPUT_BYTES - usedContentBytes - separatorBytes;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    if (itemBytes <= remaining) {
      safeContent.push(item);
      usedContentBytes += separatorBytes + itemBytes;
      continue;
    }
    // 剩余字节连最小包装壳都放不下，或已有前置项且余量不足以放有意义片段时直接终止，绝不超限
    if (remaining < minTruncatedItemBytes || (safeContent.length > 0 && remaining < minTruncatedItemBytes + 16)) {
      truncated = true;
      break;
    }
    // 不展开 item 上未知的超大附加字段，仅截取文本正文并按最终 JSON.stringify 字节严格定界
    const sourceText =
      item &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      (item as { type?: unknown }).type === "text" &&
      typeof (item as { text?: unknown }).text === "string"
        ? (item as { text: string }).text
        : itemSerialized;
    const fitted = fitMcpTextBySerializedJsonBytes(sourceText, remaining, (slice) => ({
      type: "text" as const,
      text: slice,
      truncated: true as const,
    }));
    safeContent.push(fitted.value);
    truncated = true;
    break;
  }

  return { content: safeContent, rawText: rawTextRes.value, truncated };
}

export function registerMcpRpcHandlers(deps: McpRpcDeps): void { // 向 Paseo Plugin Server 注册全部 pcc.mcp.* RPC
  const { ctx, cache, authorizer, pool, hub, importer } = deps;

  const missingCredentials = (server: McpStoredServer) => resolveMcpServerCredentials(server, ctx.secrets, ctx.paths.getEnv()).missing; // 只读取缺失字段，不回传解析结果
  const missingError = { ok: false as const, code: "MCP_CREDENTIALS_REQUIRED", message: "请先补齐该上游缺失的凭据" }; // 统一失败契约

  // 1. pcc.mcp.list：只读返回全部脱敏上游视图与各端点预算策略（0 写盘）
  ctx.server.handle(mcpListRpc, async () => {
    const cfg = normalizeMcpStoredConfig(ctx.config.read<unknown>("mcp")); // 纯内存热读取
    const servers = cfg.servers.map((server) => {
      const runtime = pool.getRuntimeState(server.serverId, server.enabled); // 读取连接池实时状态
      const tools = cache.getTools(server.serverId, server.configRevision); // 读取当前修订号工具数
      const cachedEntry = cache.get(server.serverId); // 改动原因：读取缓存条目以区分缓存缺失/修订变化与已缓存空列表；影响范围：server/modules/mcp/rpc.ts
      const hasMatchingCache = cachedEntry !== undefined && cachedEntry.configRevision === server.configRevision; // 仅当缓存存在且修订号一致时才暴露 toolNames
      const missing = missingCredentials(server); // 动态覆盖持久标记，宿主环境补齐后立即可启用
      const needsCredentials = missing.length > 0;
      const lastError = runtime.lastError ? ctx.redactor.redactString(runtime.lastError) : null;
      const isColdStandby = server.enabled && !needsCredentials && runtime.lazyStandby === true && !lastError;
      return {
        serverId: server.serverId,
        name: server.name,
        transport: server.transport,
        enabled: server.enabled,
        ...(server.url !== undefined ? { url: ctx.redactor.redactString(redactMcpUrl(server.url)) } : {}), // 历史查询、userinfo 与登记密钥均不回传
        needsCredentials, // 与当前真实启用条件一致
        missingCredentials: missing, // 只发送需要填写的位置与键名
        ...(server.command !== undefined ? { command: server.command } : {}),
        status: runtime.status,
        ...(isColdStandby ? { lazyStandby: true } : {}),
        configRevision: server.configRevision,
        toolCount: tools.length,
        ...(hasMatchingCache ? { toolNames: tools.map((tool) => tool.name) } : {}), // 改动原因：只映射当前修订号缓存的工具名（零联网扫描、缺失/过期省略）；影响范围：server/modules/mcp/rpc.ts
        dependsOnMagpie: server.dependsOnMagpie || isMagpieUrl(server.url),
        lastError,
      };
    });

    const endpoints = Object.values(cfg.endpoints).map((ep) => {
      const budget = authorizer.evaluateEndpointBudget(ep.agentId); // 计算精确 UTF-8 字节预算（与协议层同源）
      const serverPolicies = cfg.servers.map((server) => {
        const pol = ep.servers[server.serverId]; // 列出该端点对每个上游的显式分配策略
        return {
          serverId: server.serverId,
          enabled: pol?.enabled === true,
          disabledTools: pol ? [...pol.disabledTools] : [],
        };
      });
      return {
        agentId: ep.agentId,
        mode: ep.mode,
        toolCount: budget.toolCount,
        utf8Bytes: budget.utf8Bytes,
        overBudget: budget.overBudget,
        serverPolicies,
      };
    });

    return { ok: true as const, servers, endpoints };
  });

  // 1b. pcc.mcp.get_server：只读返回单个 MCP 上游完整脱敏配置（安全铁律：Vault 托管或敏感键严禁返回明文 value）
  ctx.server.handle(mcpGetServerRpc, async (input) => {
    const cfg = normalizeMcpStoredConfig(ctx.config.read<unknown>("mcp"));
    const server = cfg.servers.find((s) => s.serverId === input.serverId);
    if (!server) {
      return {
        ok: false as const,
        code: "SERVER_NOT_FOUND" as const,
        message: `未找到 MCP 上游 '${input.serverId}'`,
      };
    }

    const buildEntries = (
      plainMap: Record<string, string> | undefined,
      refMap: Record<string, string> | undefined,
    ): Array<{ key: string; value?: string; inVault: boolean; maskedHint?: string }> => {
      const entries: Array<{ key: string; value?: string; inVault: boolean; maskedHint?: string }> = [];
      const keys = new Set([...Object.keys(plainMap ?? {}), ...Object.keys(refMap ?? {})]);
      for (const key of keys) {
        const hasVaultRef = Object.hasOwn(refMap ?? {}, key);
        const rawValue = Object.hasOwn(plainMap ?? {}, key) ? (plainMap?.[key] ?? "") : "";
        const isSensitivePlain =
          !hasVaultRef &&
          (isSensitiveKeyValue(key, rawValue) ||
            isSensitiveConfigKey(key) ||
            ctx.redactor.redactString(rawValue) !== rawValue);
        if (hasVaultRef || isSensitivePlain) {
          // 凡 Vault 托管或命中敏感键/敏感值特征，绝不返回明文 value，仅返回脱敏占位提示
          entries.push({ key, inVault: true, maskedHint: "••••" });
        } else {
          entries.push({ key, value: ctx.redactor.redactString(rawValue), inVault: false });
        }
      }
      return entries;
    };

    const safeArgs = server.args
      ? ctx.redactor.redactCommandArgsList(server.args).map((item) => String(item))
      : undefined;

    return {
      ok: true as const,
      serverId: server.serverId,
      name: server.name,
      transport: server.transport,
      enabled: server.enabled,
      ...(server.url !== undefined ? { url: ctx.redactor.redactString(redactMcpUrl(server.url)) } : {}),
      ...(server.command !== undefined ? { command: ctx.redactor.redactString(server.command) } : {}),
      ...(safeArgs !== undefined ? { args: safeArgs } : {}),
      ...(server.cwd !== undefined ? { cwd: ctx.redactor.redactString(server.cwd) } : {}),
      envEntries: buildEntries(server.env, server.envSecretRefs),
      headerEntries: buildEntries(server.headers, server.headerSecretRefs),
    };
  });

  // 1c. pcc.mcp.probe_draft：零落盘建立临时 MCP 客户端握手与 tools/list 探测，估算 UTF-8 字节并强制回收连接/子进程
  ctx.server.handle(mcpProbeDraftRpc, async (input) => {
    const startMs = ctx.clock.monotonicNow();
    const fail = (errorCode: string, error: string, extraSecrets: readonly string[] = []) => {
      const localRedactor = ctx.redactor.clone();
      for (const secret of extraSecrets) {
        localRedactor.registerSecret(secret);
        const authMatch = /^(?:Bearer|Basic)\s+(.+)$/i.exec(secret.trim());
        if (authMatch?.[1]) {
          localRedactor.registerSecret(authMatch[1]);
        }
      }
      return {
        ok: false,
        latencyMs: Math.max(0, Math.round(ctx.clock.monotonicNow() - startMs)),
        toolCount: 0,
        toolNames: [] as string[],
        estimatedUtf8Bytes: 0,
        errorCode,
        error: localRedactor.redactString(error),
      };
    };

    const explicitVaultEnvKeys = new Set((input.vaultEnvKeys ?? []).map((k) => k.trim()).filter(Boolean));
    const draftExtraSecrets: string[] = [];
    for (const [k, v] of Object.entries(input.env ?? {})) {
      if (hasNonBlankSecret(v) && (isSensitiveKeyValue(k, v) || isSensitiveConfigKey(k) || explicitVaultEnvKeys.has(k))) {
        draftExtraSecrets.push(v);
      }
    }
    for (const v of Object.values(input.headers ?? {})) {
      if (hasNonBlankSecret(v)) {
        draftExtraSecrets.push(v);
      }
    }

    if (input.transport === "stdio" && !input.command?.trim()) {
      return fail("INVALID_SERVER_CONFIG", "stdio 上游必须提供 command", draftExtraSecrets);
    }
    if (input.transport !== "stdio") {
      if (!input.url?.trim()) {
        return fail("INVALID_SERVER_CONFIG", `${input.transport} 上游必须提供有效 url`, draftExtraSecrets);
      }
      try {
        const parsed = new URL(input.url.trim());
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          return fail("INVALID_SERVER_CONFIG", "URL 协议必须为 http 或 https", draftExtraSecrets);
        }
        if (parsed.username || parsed.password) {
          if (parsed.username) draftExtraSecrets.push(parsed.username);
          if (parsed.password) draftExtraSecrets.push(parsed.password);
          return fail(
            "INVALID_SERVER_CONFIG",
            "URL 不允许包含内嵌凭据（username:password@），请改用自定义请求头配置鉴权",
            draftExtraSecrets,
          );
        }
      } catch {
        return fail("INVALID_SERVER_CONFIG", "URL 格式不合法", draftExtraSecrets);
      }
    }

    const draftEnv: Record<string, string> = Object.create(null);
    for (const [k, v] of Object.entries(input.env ?? {})) {
      draftEnv[k] = v;
    }
    const draftHeaders: Record<string, string> = Object.create(null);
    for (const [k, v] of Object.entries(input.headers ?? {})) {
      draftHeaders[k] = v;
    }
    const inheritedEnvRefs: Record<string, string> = Object.create(null);
    const inheritedHeaderRefs: Record<string, string> = Object.create(null);

    if (input.existingServerId) {
      const cfg = normalizeMcpStoredConfig(ctx.config.read<unknown>("mcp"));
      const existing = cfg.servers.find((s) => s.serverId === input.existingServerId);
      if (!existing) {
        return fail("SERVER_NOT_FOUND", `未找到已有 MCP 上游 '${input.existingServerId}'`, draftExtraSecrets);
      }

      const targetChanged = hasMcpTargetChanged(existing, input);
      const hasExplicitPreserveWhitelist =
        input.preserveVaultEnvKeys !== undefined || input.preserveVaultHeaderKeys !== undefined;
      const preserveEnvSet = new Set((input.preserveVaultEnvKeys ?? []).map((k) => k.trim()).filter(Boolean));
      const preserveHeaderSet = new Set((input.preserveVaultHeaderKeys ?? []).map((k) => k.trim()).filter(Boolean));
      const isSensitivePlainValue = (key: string, val: string): boolean =>
        isSensitiveKeyValue(key, val) || isSensitiveConfigKey(key) || ctx.redactor.redactString(val) !== val;

      const mergeExistingCredentials = (
        plain: Record<string, string> | undefined,
        refs: Record<string, string> | undefined,
        draftDict: Record<string, string>,
        targetRefs: Record<string, string>,
        preserveSet: ReadonlySet<string>,
      ): boolean => {
        // 向后兼容：未传 preserveVault* 时沿用旧全量合并行为（涵盖 Vault 引用与敏感/占位 plain 项）；显式传入时仅复用白名单键
        const candidateKeys = hasExplicitPreserveWhitelist
          ? preserveSet
          : new Set([
              ...Object.keys(refs ?? {}),
              ...Object.entries(plain ?? {})
                .filter(([k, v]) => isEnvPlaceholderValue(v) || isSensitivePlainValue(k, v))
                .map(([k]) => k),
            ]);
        for (const key of candidateKeys) {
          const supplied = Object.hasOwn(draftDict, key) ? draftDict[key] : undefined;
          if (hasNonBlankSecret(supplied)) {
            continue; // 用户显式填写了新非空值，不复用既有凭据
          }
          if (refs && Object.hasOwn(refs, key)) {
            // 编辑态留空敏感字段时试图复用既有 Vault 引用：跨目标必须硬拒防凭据偷渡
            if (targetChanged) {
              return false;
            }
            const ref = refs[key]!;
            delete draftDict[key];
            targetRefs[key] = ref;
            const secretVal = ctx.secrets.get(ref);
            if (hasNonBlankSecret(secretVal)) {
              draftExtraSecrets.push(secretVal);
            }
          } else if (plain && Object.hasOwn(plain, key)) {
            const prevValue = plain[key]!;
            if (isEnvPlaceholderValue(prevValue) || isSensitivePlainValue(key, prevValue)) {
              if (targetChanged) {
                return false;
              }
              draftDict[key] = prevValue;
              if (!isEnvPlaceholderValue(prevValue) && hasNonBlankSecret(prevValue)) {
                draftExtraSecrets.push(prevValue);
              }
            }
          }
        }
        return true;
      };

      const envOk = mergeExistingCredentials(existing.env, existing.envSecretRefs, draftEnv, inheritedEnvRefs, preserveEnvSet);
      const headerOk = mergeExistingCredentials(existing.headers, existing.headerSecretRefs, draftHeaders, inheritedHeaderRefs, preserveHeaderSet);
      if (!envOk || !headerOk) {
        return fail(
          "CROSS_TARGET_SECRET_REUSE",
          "修改传输协议、目标 URL 或启动命令后禁止复用既有 Vault 凭据，请重新填写敏感配置",
          draftExtraSecrets,
        );
      }
    }

    try {
      const probed = await pool.probeDraft(
        {
          serverId: input.serverId,
          name: input.name,
          transport: input.transport,
          ...(input.command !== undefined ? { command: input.command } : {}),
          ...(input.args !== undefined ? { args: input.args } : {}),
          ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
          ...(input.url !== undefined ? { url: input.url } : {}),
          ...(Object.keys(draftEnv).length > 0 ? { env: draftEnv } : {}),
          ...(Object.keys(inheritedEnvRefs).length > 0 ? { envSecretRefs: inheritedEnvRefs } : {}),
          ...(Object.keys(draftHeaders).length > 0 ? { headers: draftHeaders } : {}),
          ...(Object.keys(inheritedHeaderRefs).length > 0 ? { headerSecretRefs: inheritedHeaderRefs } : {}),
        },
        { extraSecretsToRedact: draftExtraSecrets },
      );

      return {
        ok: true,
        latencyMs: Math.max(0, Math.round(ctx.clock.monotonicNow() - startMs)),
        toolCount: probed.tools.length,
        toolNames: probed.tools.map((t) => t.name),
        estimatedUtf8Bytes: probed.estimatedUtf8Bytes,
      };
    } catch (err) {
      const rawMessage = (err as Error)?.message ?? String(err);
      const errorCode = rawMessage.startsWith("PROBE_TIMEOUT:")
        ? "PROBE_TIMEOUT"
        : rawMessage.startsWith("MCP_CREDENTIALS_REQUIRED:")
          ? "MCP_CREDENTIALS_REQUIRED"
          : rawMessage.startsWith("INVALID_SERVER_CONFIG:")
            ? "INVALID_SERVER_CONFIG"
            : "PROBE_FAILED";
      return fail(errorCode, rawMessage, draftExtraSecrets);
    }
  });

  // 2. pcc.mcp.upsert_server：新增或替换上游（递增 configRevision、隔离敏感 env/header 入 Vault、淘汰旧连接与缓存并推送 list_changed）
  ctx.server.handle(mcpUpsertServerRpc, (input) => runWithMcpWriteLock(ctx.config, async () => { // 判重、凭据更新与原子保存和两种导入共锁
    const current = normalizeMcpStoredConfig(ctx.config.read("mcp")); // 在共享写锁内读取最新配置
    const prev = current.servers.find((server) => server.serverId === input.serverId); // 局部编辑始终基于真实存储记录
    const staged: string[] = []; // 仅在写入失败时回收本次创建的引用
    const priorRefs = [...Object.values(prev?.envSecretRefs ?? {}), ...Object.values(prev?.headerSecretRefs ?? {})]; // 成功后才回收原凭据
    let savedServer: McpStoredServer; // 持久化完成后用于刷新连接
    try {
      if ("credentials" in input) { // 局部补配沿用原保存入口
        if (!prev) return { ok: false as const, code: "SERVER_NOT_FOUND", message: "未找到待补凭据的 MCP 上游" }; // 不创建空上游
        const missing = missingCredentials(prev); // 不接受过时界面的字段覆盖
        const supplied = [ ["env", input.credentials.env], ["header", input.credentials.headers] ] as const; // 同时支持两类凭据
        const changes = supplied.flatMap(([scope, fields]) => Object.entries(fields ?? {}).map(([key, value]) => ({ scope, key, value }))); // 将编辑限定在提交的字段
        if (!changes.length || changes.some(({ scope, key }) => !missing.some((item) => item.scope === scope && item.key === key))) return missingError; // 只允许填充仍缺失的凭据
        savedServer = { ...prev, env: { ...prev.env }, headers: { ...prev.headers }, envSecretRefs: { ...prev.envSecretRefs }, headerSecretRefs: { ...prev.headerSecretRefs } }; // 保留其余配置与秘密引用
        for (const { scope, key, value } of changes) { // 每个输入只写入 Vault
          const fields = scope === "env" ? savedServer.env! : savedServer.headers!; // 定位占位符与待更新字段
          const refs = scope === "env" ? savedServer.envSecretRefs! : savedServer.headerSecretRefs!; // 保留同类型其他引用
          const oldRef = refs[key]; // 旧版可能将占位符本身保存在 Vault
          const previous = fields[key] ?? (oldRef ? ctx.secrets.get(oldRef) : undefined); // 取旧认证形态但不向客户端暴露
          const bearer = scope === "header" && /^Bearer\s+/i.test(previous ?? ""); // 延续原始认证方案
          const secret = bearer && !/^\s*Bearer\s+/i.test(value) ? `Bearer ${value}` : value; // 兼容只输令牌，检测完整头时不裁掉输入字节
          refs[key] = await stageMcpSecret(ctx.config, ctx.secrets, buildMcpSecretRef(input.serverId, scope, key), secret, staged); // 保存本次安全替换的凭据
          delete fields[key]; // 真实凭据接管后移除该占位符
        }
      } else { // 保留原有全量保存行为
        const invalid = (message: string) => ({ ok: false as const, code: "INVALID_SERVER_CONFIG", message }); // 保持现有失败契约
        if (input.transport === "stdio" && !input.command?.trim()) return invalid("stdio 上游必须提供 command"); // 检查命令
        if (input.transport !== "stdio" && !input.url?.trim()) return invalid(`${input.transport} 上游必须提供有效 url`); // 检查远程地址
        if (input.url) { // 手动入口继续支持既有合法地址，并与 probe_draft / 前端一致拒绝内嵌 userinfo
          try {
            const url = new URL(input.url); // 提前拒绝格式非法的 URL
            if (url.protocol !== "http:" && url.protocol !== "https:") return invalid("URL 协议必须为 http 或 https"); // 只允许原有传输协议
            if (url.username || url.password) {
              return invalid("URL 不允许包含内嵌凭据（username:password@），请改用自定义请求头配置鉴权");
            }
          } catch {
            return invalid("URL 格式不合法"); // 禁止回传原输入
          }
        }
        const preserveEnvKeys = [...new Set((input.preserveVaultEnvKeys ?? []).map((k) => k.trim()).filter(Boolean))]; // P3：编辑态声明保留既有 env Vault 引用键
        const preserveHeaderKeys = [...new Set((input.preserveVaultHeaderKeys ?? []).map((k) => k.trim()).filter(Boolean))]; // P3：编辑态声明保留既有 header Vault 引用键
        if (preserveEnvKeys.length > 0 || preserveHeaderKeys.length > 0) {
          if (!prev) {
            return { ok: false as const, code: "SERVER_NOT_FOUND", message: "未找到待保留凭据的既有 MCP 上游" };
          }
          if (hasMcpTargetChanged(prev, input)) {
            // 跨目标篡改（改协议/URL/command/args/cwd）严禁保留既有 Vault 凭据，防凭据偷渡
            return {
              ok: false as const,
              code: "CROSS_TARGET_SECRET_REUSE",
              message: "修改传输协议、目标 URL 或启动命令后禁止保留既有 Vault 凭据，请重新填写敏感配置",
            };
          }
        }
        const explicitVaultEnvKeys = new Set((input.vaultEnvKeys ?? []).map((k) => k.trim()).filter(Boolean)); // P1-1：显式标密 env 键集合
        const explicitVaultHeaderKeys = new Set((input.vaultHeaderKeys ?? []).map((k) => k.trim()).filter(Boolean)); // P1-1：显式标密 headers 键集合
        const split = async (
          fields: Record<string, string> | undefined,
          scope: "env" | "header",
          preserveKeys: readonly string[],
          prevRefs: Record<string, string> | undefined,
          prevPlain: Record<string, string> | undefined,
          explicitVaultKeySet: ReadonlySet<string>,
        ) => { // 拆分手动配置的两个字典，强制将显式标密非占位项入 Vault 并安全并入同目标保留的 Vault 引用/占位符
          const plain: Record<string, string> = Object.create(null); // 普通项与占位符可进入配置
          const refs: Record<string, string> = Object.create(null); // 敏感项只在配置中保留引用
          for (const [key, value] of Object.entries(fields ?? {})) { // 按提交字典逐项处理
            if ((isSensitiveKeyValue(key, value) || explicitVaultKeySet.has(key)) && !isEnvPlaceholderValue(value)) refs[key] = await stageMcpSecret(ctx.config, ctx.secrets, buildMcpSecretRef(input.serverId, scope, key), value, staged); // Vault 先于 ConfigStore 安全落盘
            else plain[key] = value; // 保持原普通配置与纯环境引用
          }
          for (const key of preserveKeys) { // 仅当本次未提供新值且已通过同目标守卫时保留原 Vault 引用、占位符或迁移历史敏感 plain 项
            if (Object.hasOwn(plain, key) || Object.hasOwn(refs, key)) continue;
            if (prevRefs && Object.hasOwn(prevRefs, key)) {
              refs[key] = prevRefs[key]!;
            } else if (prevPlain && Object.hasOwn(prevPlain, key)) {
              const prevValue = prevPlain[key]!;
              if (isEnvPlaceholderValue(prevValue)) {
                plain[key] = prevValue;
              } else if (
                isSensitiveKeyValue(key, prevValue) ||
                isSensitiveConfigKey(key) ||
                ctx.redactor.redactString(prevValue) !== prevValue
              ) {
                refs[key] = await stageMcpSecret(ctx.config, ctx.secrets, buildMcpSecretRef(input.serverId, scope, key), prevValue, staged);
              }
            }
          }
          return { plain: Object.keys(plain).length ? plain : undefined, refs: Object.keys(refs).length ? refs : undefined }; // 与旧记录兼容空字典
        }; // 结束字典拆分
        const env = await split(input.env, "env", preserveEnvKeys, prev?.envSecretRefs, prev?.env, explicitVaultEnvKeys); // 存储/保留环境凭据
        const headers = await split(input.headers, "header", preserveHeaderKeys, prev?.headerSecretRefs, prev?.headers, explicitVaultHeaderKeys); // 存储/保留请求头凭据
        const {
          preserveVaultEnvKeys: _dropEnv,
          preserveVaultHeaderKeys: _dropHeader,
          vaultEnvKeys: _dropVaultEnv,
          vaultHeaderKeys: _dropVaultHeader,
          ...baseInput
        } = input;
        savedServer = { ...baseInput, env: env.plain, envSecretRefs: env.refs, headers: headers.plain, headerSecretRefs: headers.refs, configRevision: 1, dependsOnMagpie: isMagpieUrl(input.url), source: prev?.source ?? "manual" }; // 写入非敏感配置与引用
      }
      savedServer.needsCredentials = missingCredentials(savedServer).length > 0; // 确保保存和启用使用同一判断
      if (savedServer.enabled && savedServer.needsCredentials) { // 不让待补上游进入启用态
        await deleteUnreferencedMcpSecrets(ctx.config, ctx.secrets, staged); // 保留提交前的有效值
        return missingError; // 明确提示凭据缺失
      }
      await ctx.config.update<unknown>("mcp", (raw) => { // 原子写入上游与默认端点绑定
        const next = normalizeMcpStoredConfig(raw); // 保留其他上游和端点策略
        const index = next.servers.findIndex((server) => server.serverId === input.serverId); // 以锁内最新状态为准
        savedServer.configRevision = allocateNextServerRevision(next, input.serverId); // 修订号跨删除单调递增
        if (index >= 0) next.servers[index] = savedServer; // 替换目标上游
        else { // 手动新增时仍分配原有五个端点
          next.servers.push(savedServer); // 写入全新配置
          for (const agentId of DEFAULT_REGISTERED_MCP_AGENTS) { // 保留管理员已配置的策略
            const endpoint = next.endpoints[agentId]; // 定位受管端点
            if (endpoint && !endpoint.servers[input.serverId]) endpoint.servers[input.serverId] = { enabled: true, disabledTools: [] }; // 为新增项添加默认策略
          }
        }
        return next; // 保存完整分区
      }); // 写入完成后再刷新运行态
    } catch (err) {
      await deleteUnreferencedMcpSecrets(ctx.config, ctx.secrets, staged); // 异常路径只回收未提交引用
      throw err; // 延续原有写入故障传播行为
    }
    await deleteUnreferencedMcpSecrets(ctx.config, ctx.secrets, priorRefs); // 删除已由新修订替换的凭据
    const nextRevision = savedServer.configRevision; // 保留原 RPC 返回与事件字段
    // 严格按 03 §4.3 立刻淘汰旧连接与旧缓存并通知活跃会话
    await pool.invalidateServer(input.serverId, { clearCache: true, resetReconnectCount: true });
    if (savedServer.enabled) { // 若启用则异步/即时尝试刷新工具列表（单上游失败不阻断管理面保存）
      await pool.ensureConnectedAndSynced(savedServer, { forceRefreshTools: true }).catch(() => undefined);
    }
    await hub.notifyToolsListChanged(); // 向活跃客户端下发 notifications/tools/list_changed
    ctx.emitEvent("mcp_changed", `upsert_server:${input.serverId}:rev=${nextRevision}`);

    return { ok: true as const, serverId: input.serverId, configRevision: nextRevision };
  })); // 释放共享 MCP 写队列

  // 2b. pcc.mcp.set_server_enabled：仅修改单个上游全局 enabled 状态，完整保留 args/cwd/env/headers/Vault 引用并单调递增 configRevision（修复 S01/S09）
  ctx.server.handle(mcpSetServerEnabledRpc, (input) => runWithMcpWriteLock(ctx.config, async () => { // 启停检查与凭据写入串行
    const current = normalizeMcpStoredConfig(ctx.config.read("mcp")).servers.find((server) => server.serverId === input.serverId); // 在提交前读取最新凭据引用
    if (!current) return { ok: false as const, code: "SERVER_NOT_FOUND", message: `未找到 MCP 上游 '${input.serverId}'` }; // 无目标时无需写盘
    const missing = missingCredentials(current); // 启动时使用实际环境与 Vault
    if (input.enabled && missing.length) return missingError; // 尚未补齐时不修改配置或连接池
    let nextRevision = 0; // 更新后的单调修订号
    let updatedServer: McpStoredServer | null = null; // 保留原字段后的最新配置对象
    await ctx.config.update<unknown>("mcp", (prevRaw) => {
      const next = normalizeMcpStoredConfig(prevRaw);
      const idx = next.servers.findIndex((s) => s.serverId === input.serverId);
      if (idx < 0) return next; // 未找到时不修改配置
      nextRevision = allocateNextServerRevision(next, input.serverId); // 严格单调递增代数
      updatedServer = {
        ...next.servers[idx]!, // 100% 保留原有 args/cwd/env/envSecretRefs/headers/headerSecretRefs/source 等全部字段
        enabled: input.enabled,
        needsCredentials: missing.length > 0, // 写回当前待补凭据状态
        configRevision: nextRevision,
      };
      next.servers[idx] = updatedServer;
      return next;
    });

    if (!updatedServer) { // 未找到目标上游返回结构化错误
      return { ok: false as const, code: "SERVER_NOT_FOUND", message: `未找到 MCP 上游 '${input.serverId}'` };
    }

    await pool.invalidateServer(input.serverId, { clearCache: true, resetReconnectCount: true }); // 停用或重新启用均先淘汰旧连接、旧进程树与旧缓存
    if ((updatedServer as McpStoredServer).enabled) { // 重新启用后立即有界拉取新版本工具列表
      await pool.ensureConnectedAndSynced(updatedServer as McpStoredServer, { forceRefreshTools: true }).catch(() => undefined);
    }
    await hub.notifyToolsListChanged(); // 通知活跃下游客户端同步最新工具列表
    ctx.emitEvent("mcp_changed", `set_server_enabled:${input.serverId}:${input.enabled ? "on" : "off"}:rev=${nextRevision}`);

    return {
      ok: true as const,
      serverId: input.serverId,
      enabled: input.enabled,
      configRevision: nextRevision,
    };
  })); // 启停流程结束后释放写锁

  // 3. pcc.mcp.delete_server：删除上游（跨删除持久化递增代数、立刻关闭旧连接、清缓存、清理对应 Vault 凭据并推送 list_changed，修复 S09）
  ctx.server.handle(mcpDeleteServerRpc, (input) => runWithMcpWriteLock(ctx.config, async () => { // 删除与凭据更新使用同一提交边界
    const current = normalizeMcpStoredConfig(ctx.config.read<unknown>("mcp"));
    const target = current.servers.find((s) => s.serverId === input.serverId);
    if (!target) {
      return { ok: false as const, code: "SERVER_NOT_FOUND", message: `未找到 MCP 上游 '${input.serverId}'` };
    }
    let deletedRevision = target.configRevision + 1; // 递增修订号并持久化跨删除高水位

    await ctx.config.update<unknown>("mcp", (prevRaw) => {
      const next = normalizeMcpStoredConfig(prevRaw);
      deletedRevision = allocateNextServerRevision(next, input.serverId); // 持久化跨删除代数高水位，确保后续同名重建 revision 严格更高（修复 S09）
      next.servers = next.servers.filter((s) => s.serverId !== input.serverId);
      for (const ep of Object.values(next.endpoints)) {
        delete ep.servers[input.serverId]; // 同步移除各端点下残留策略
      }
      return next;
    });

    // 清理该上游绑定的全部 Vault 凭据键
    const secretRefs = [
      ...Object.values(target.envSecretRefs ?? {}),
      ...Object.values(target.headerSecretRefs ?? {}),
    ];
    await deleteUnreferencedMcpSecrets(ctx.config, ctx.secrets, secretRefs); // 保留其他历史记录仍引用的凭据

    await pool.invalidateServer(input.serverId, { clearCache: true, resetReconnectCount: true }); // 立刻关闭旧连接/终止子进程并清缓存
    await hub.notifyToolsListChanged(); // 通知活跃会话工具已移除
    ctx.emitEvent("mcp_changed", `delete_server:${input.serverId}:rev=${deletedRevision}`);

    return { ok: true as const, serverId: input.serverId, configRevision: deletedRevision };
  })); // 释放删除流程的写锁

  // 4. pcc.mcp.restart_server：递增 configRevision、立刻关闭旧连接与缓存、重新建连并推送 list_changed
  ctx.server.handle(mcpRestartServerRpc, async (input) => {
    const current = normalizeMcpStoredConfig(ctx.config.read<unknown>("mcp"));
    const existing = current.servers.find((s) => s.serverId === input.serverId);
    if (!existing) {
      return { ok: false as const, code: "SERVER_NOT_FOUND", message: `未找到 MCP 上游 '${input.serverId}'` };
    }

    let nextRevision = existing.configRevision + 1;
    let updatedServer: McpStoredServer | null = null;
    await ctx.config.update<unknown>("mcp", (prevRaw) => {
      const next = normalizeMcpStoredConfig(prevRaw);
      const idx = next.servers.findIndex((s) => s.serverId === input.serverId);
      if (idx >= 0) {
        nextRevision = allocateNextServerRevision(next, input.serverId); // 同步推进跨删除单调高水位（修复 S09）
        next.servers[idx] = { ...next.servers[idx], configRevision: nextRevision };
        updatedServer = next.servers[idx];
      }
      return next;
    });

    if (!updatedServer) {
      return { ok: false as const, code: "SERVER_NOT_FOUND", message: `未找到 MCP 上游 '${input.serverId}'` };
    }

    try {
      await pool.restartServer(updatedServer); // 淘汰旧连接/缓存并按新修订重建连接
    } catch (err) {
      await hub.notifyToolsListChanged();
      ctx.emitEvent("mcp_changed", `restart_server_failed:${input.serverId}:rev=${nextRevision}`);
      return {
        ok: false as const,
        code: "RESTART_FAILED",
        message: ctx.redactor.redactString((err as Error)?.message ?? "重启上游失败"),
      };
    }

    await hub.notifyToolsListChanged(); // 通知活跃会话刷新工具集
    ctx.emitEvent("mcp_changed", `restart_server:${input.serverId}:rev=${nextRevision}`);
    return { ok: true as const, serverId: input.serverId, configRevision: nextRevision };
  });

  // 5. pcc.mcp.set_endpoint_mode：切换单端点 transparent <-> meta-tool，立刻重算预算并推送 list_changed
  ctx.server.handle(mcpSetEndpointModeRpc, async (input) => {
    if (!authorizer.isRegisteredAgent(input.agentId)) {
      return { ok: false as const, code: "ENDPOINT_NOT_FOUND", message: `未注册的 MCP 端点 '${input.agentId}'` };
    }

    await ctx.config.update<unknown>("mcp", (prevRaw) => {
      const next = normalizeMcpStoredConfig(prevRaw);
      const ep = next.endpoints[input.agentId];
      if (ep) ep.mode = input.mode;
      return next;
    });

    const budget = authorizer.evaluateEndpointBudget(input.agentId); // 实时按新模式计算 UTF-8 字节预算
    await hub.notifyToolsListChanged([input.agentId]); // 向该端点活跃会话下发 list_changed
    ctx.emitEvent("mcp_changed", `endpoint_mode:${input.agentId}:${input.mode}`);

    return {
      ok: true as const,
      agentId: input.agentId,
      toolCount: budget.toolCount,
      utf8Bytes: budget.utf8Bytes,
      overBudget: budget.overBudget,
    };
  });

  // 6. pcc.mcp.set_tool_policy：更新单端点对某上游的启停与细粒度 disabledTools，并向该端点活跃会话推送 list_changed
  ctx.server.handle(mcpSetToolPolicyRpc, async (input) => {
    if (!authorizer.isRegisteredAgent(input.agentId)) {
      return { ok: false as const, code: "ENDPOINT_NOT_FOUND", message: `未注册的 MCP 端点 '${input.agentId}'` };
    }
    const cfg = normalizeMcpStoredConfig(ctx.config.read<unknown>("mcp"));
    if (!cfg.servers.some((s) => s.serverId === input.serverId)) {
      return { ok: false as const, code: "SERVER_NOT_FOUND", message: `未找到 MCP 上游 '${input.serverId}'` };
    }

    await ctx.config.update<unknown>("mcp", (prevRaw) => {
      const next = normalizeMcpStoredConfig(prevRaw);
      const ep = next.endpoints[input.agentId];
      if (ep) {
        ep.servers[input.serverId] = {
          enabled: input.enabled,
          disabledTools: [...new Set(input.disabledTools)], // 去重保存细粒度禁用工具名
        };
      }
      return next;
    });

    const budget = authorizer.evaluateEndpointBudget(input.agentId); // 重算端点预算
    await hub.notifyToolsListChanged([input.agentId]); // 同一已初始化会话即时感知变化
    ctx.emitEvent("mcp_changed", `tool_policy:${input.agentId}:${input.serverId}`);

    return {
      ok: true as const,
      agentId: input.agentId,
      toolCount: budget.toolCount,
      utf8Bytes: budget.utf8Bytes,
      overBudget: budget.overBudget,
    };
  });

  // 7. pcc.mcp.import_magpie_preview：严格只读预览 ~/.config/magpie/library.json（0 磁盘写入）
  ctx.server.handle(mcpImportMagpiePreviewRpc, async (input) => {
    try {
      const preview = await importer.preview(input.sourceDir);
      return {
        ok: true as const,
        totalCount: preview.totalCount,
        items: preview.items.map((item) => ({
          serverId: item.serverId,
          name: item.name,
          ...(item.transport ? { transport: item.transport } : {}),
          valid: item.valid,
          conflict: item.conflict,
          dependsOnMagpie: item.dependsOnMagpie,
          ...(item.warning ? { warning: item.warning } : {}),
        })),
        unmanagedClients: preview.unmanagedClients,
      };
    } catch (err) {
      return {
        ok: false as const,
        code: "MAGPIE_PREVIEW_FAILED",
        message: ctx.redactor.redactString((err as Error)?.message ?? "Magpie 预览失败"),
      };
    }
  });

  // 8. pcc.mcp.import_magpie_apply：应用导入、隔离敏感项入 Vault、淘汰被覆盖服务的旧连接与缓存并通知活跃会话
  ctx.server.handle(mcpImportMagpieApplyRpc, async (input) => {
    try {
      const result = await importer.apply({
        sourceDir: input.sourceDir,
        conflictStrategy: input.conflictStrategy,
        selectedServerIds: input.selectedServerIds,
      });

      // 对显式覆盖复用原 ID 的服务立刻淘汰旧连接与缓存（TC-019/TC-020）
      for (const overwrittenId of result.overwrittenServerIds) {
        await pool.invalidateServer(overwrittenId, { clearCache: true, resetReconnectCount: true });
      }
      if (result.imported.length > 0) { // 导入或覆盖落盘后保持旧缓存清零，由首次 tools/list 或 find_tools 按当前 revision 有界按需加载（兼顾 TC-019 与 S08）
        await hub.notifyToolsListChanged(); // 通知活跃客户端发起发现，触发按需有界同步（修复 S08）
        ctx.emitEvent("mcp_changed", `import_magpie:imported=${result.imported.length}:skipped=${result.skipped.length}`); // 广播管理面配置变更事件
      }

      return {
        ok: true as const,
        imported: result.imported,
        skipped: result.skipped,
        invalid: result.invalid,
      };
    } catch (err) {
      return {
        ok: false as const,
        code: "MAGPIE_IMPORT_FAILED",
        message: ctx.redactor.redactString((err as Error)?.message ?? "Magpie 导入失败"),
      };
    }
  });

  // 9. pcc.mcp.list_tool_schemas：读取已注册且已启用 MCP 上游的完整工具元数据（含 inputSchema），严禁绕过 disabled
  ctx.server.handle(mcpListToolSchemasRpc, async (input) => {
    const cfg = normalizeMcpStoredConfig(ctx.config.read<unknown>("mcp"));
    const server = cfg.servers.find((s) => s.serverId === input.serverId);
    if (!server) {
      return {
        ok: false as const,
        code: "SERVER_NOT_FOUND" as const,
        message: `未找到 MCP 上游 '${input.serverId}'`,
      };
    }
    if (!server.enabled) {
      return {
        ok: false as const,
        code: "SERVER_DISABLED" as const,
        message: `MCP 上游 '${input.serverId}' 已停用，请先启用后再拉取工具元数据`,
      };
    }
    if (missingCredentials(server).length > 0) {
      return {
        ok: false as const,
        code: "MCP_CREDENTIALS_REQUIRED" as const,
        message: "请先补齐该上游缺失的凭据",
      };
    }

    const localRedactor = buildMcpDebugRedactor(ctx, server);
    const cached = cache.get(server.serverId);
    if (!cached || cached.configRevision !== server.configRevision) {
      try {
        await pool.ensureConnectedAndSynced(server, { forceRefreshTools: false });
      } catch (err) {
        return {
          ok: false as const,
          code: "DISCOVERY_FAILED" as const,
          message: localRedactor.redactString((err as Error)?.message ?? "拉取 MCP 工具元数据失败"),
        };
      }
    }

    const runtime = pool.getRuntimeState(server.serverId, server.enabled);
    const rawTools = cache.getTools(server.serverId, server.configRevision);
    const tools = rawTools.map((tool) => ({
      name: localRedactor.redactString(tool.name),
      ...(tool.description !== undefined ? { description: localRedactor.redactString(tool.description) } : {}),
      ...(tool.inputSchema !== undefined
        ? { inputSchema: localRedactor.redactUnknown(tool.inputSchema) as Record<string, unknown> }
        : {}),
    }));

    return {
      ok: true as const,
      serverId: server.serverId,
      enabled: server.enabled,
      status: runtime.status,
      configRevision: server.configRevision,
      tools,
    };
  });

  // 10. pcc.mcp.call_tool：受控试调已注册且已启用的 MCP 工具（严格校验配置/启停、钳制超时、全输出脱敏与 64KB 截断）
  ctx.server.handle(mcpCallToolRpc, async (input) => {
    const startMs = ctx.clock.monotonicNow();
    const elapsedMs = () => Math.max(0, Math.round(ctx.clock.monotonicNow() - startMs));
    const cfg = normalizeMcpStoredConfig(ctx.config.read<unknown>("mcp"));
    const server = cfg.servers.find((s) => s.serverId === input.serverId);
    if (!server) {
      return {
        ok: false,
        durationMs: elapsedMs(),
        isError: true,
        content: [],
        rawText: "",
        truncated: false,
        errorCode: "SERVER_NOT_FOUND",
        errorMessage: `未找到 MCP 上游 '${input.serverId}'`,
      };
    }
    if (!server.enabled) {
      return {
        ok: false,
        durationMs: elapsedMs(),
        isError: true,
        content: [],
        rawText: "",
        truncated: false,
        errorCode: "SERVER_DISABLED",
        errorMessage: `MCP 上游 '${input.serverId}' 已停用，禁止调用`,
      };
    }
    if (missingCredentials(server).length > 0) {
      return {
        ok: false,
        durationMs: elapsedMs(),
        isError: true,
        content: [],
        rawText: "",
        truncated: false,
        errorCode: "MCP_CREDENTIALS_REQUIRED",
        errorMessage: "请先补齐该上游缺失的凭据",
      };
    }

    const localRedactor = buildMcpDebugRedactor(ctx, server);
    const rawTimeout = input.timeoutMs ?? MCP_CALL_TOOL_DEFAULT_TIMEOUT_MS;
    const clampedTimeoutMs = Math.min(
      MCP_CALL_TOOL_MAX_TIMEOUT_MS,
      Math.max(MCP_CALL_TOOL_MIN_TIMEOUT_MS, Math.trunc(rawTimeout)),
    );

    try {
      const result = await pool.callTool(server, input.toolName, input.args ?? {}, { timeoutMs: clampedTimeoutMs });
      const sanitized = sanitizeMcpCallOutput(
        Array.isArray(result.content) ? result.content : [],
        (result as { structuredContent?: unknown }).structuredContent,
        localRedactor,
      );
      return {
        ok: true,
        durationMs: elapsedMs(),
        isError: result.isError === true,
        content: sanitized.content,
        rawText: sanitized.rawText,
        truncated: sanitized.truncated,
      };
    } catch (err) {
      const rawErrMsg = (err as Error)?.message ?? "MCP 工具调用失败";
      const safeErrMsg = fitMcpTextBySerializedJsonBytes(
        localRedactor.redactString(rawErrMsg),
        MCP_CALL_TOOL_MAX_OUTPUT_BYTES,
        (slice) => slice,
      );
      const isTimeout = /timed out|timeout/i.test(rawErrMsg);
      return {
        ok: false,
        durationMs: elapsedMs(),
        isError: true,
        content: [],
        rawText: "",
        truncated: safeErrMsg.truncated,
        errorCode: isTimeout ? "CALL_TIMEOUT" : "CALL_FAILED",
        errorMessage: safeErrMsg.value,
      };
    }
  });
}
