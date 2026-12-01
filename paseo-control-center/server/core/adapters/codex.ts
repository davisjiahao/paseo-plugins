import fs from "node:fs/promises"; // 引入只读读取 config.toml API
import { parse as parseToml } from "smol-toml"; // 引入 smol-toml 解析器
import { isMagpieUrl, isPccLocalUrl } from "../../../shared/magpie-detect"; // 引入 Magpie 与 PCC 本地端点检测
import type {
  DimensionStatus,
  MagpieReference,
  PreviewTakeoverResult,
  TakeoverDimension,
  TargetInspection,
} from "../../../shared/types"; // 引入目标契约类型
import type { PathResolver } from "../paths"; // 引入可注入路径解析器
import { patchCodexConfigToml } from "./toml-patcher"; // 引入节级保注释 TOML 补丁器
import {
  aggregateTargetStatus,
  buildRedactedDiff,
  collectAnchors,
  computeEffectiveFingerprint,
  writeManagedTargetFile,
  type ClientAdapter,
  type TakeoverWriteContext,
} from "./types"; // 引入适配器统一接口与通用工具

// 改动原因：实现 Codex (0.172.0) 客户端适配器；业务背景：节级保注释补丁 ~/.codex/config.toml、切换顶层 model_provider="pcc"、停用旧 3425 MCP 且严禁写 bearer_token，保留 [hooks.state] 并提示用户信任（03 §2.5 / TC-001..002）；影响范围：server/core/adapters/

type TomlReadResult =
  | { kind: "missing"; rawText: null; data: null }
  | { kind: "ok"; rawText: string; data: Record<string, unknown> }
  | { kind: "parse_error"; rawText: string; message: string };

async function readTomlSafe(filePath: string): Promise<TomlReadResult> { // 只读解析 TOML 文件（零写入）
  let rawText: string; // 原始文本
  try {
    rawText = await fs.readFile(filePath, "utf8"); // 读取 UTF-8
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "missing", rawText: null, data: null }; // 不存在返回 missing
    }
    return { kind: "parse_error", rawText: "", message: (err as Error)?.message ?? String(err) };
  }
  try {
    const parsed = parseToml(rawText) as Record<string, unknown>; // 全量 TOML 语法解析
    return { kind: "ok", rawText, data: parsed }; // 返回合法表对象
  } catch (err) {
    return { kind: "parse_error", rawText, message: (err as Error)?.message ?? "TOML 语法错误" }; // 捕获语法错误
  }
}

export class CodexClientAdapter implements ClientAdapter { // Codex CLI 客户端适配器
  readonly targetId = "codex" as const; // 目标 ID
  readonly displayName = "Codex CLI"; // 展示名称
  readonly applicableDimensions: readonly TakeoverDimension[] = ["providers", "mcp"] as const; // 支持双维度接管

  constructor(private readonly paths: PathResolver) {} // 注入路径解析器

  getManagedFiles(_dimensions?: readonly TakeoverDimension[]): string[] { // 返回受管配置文件列表
    return [this.paths.codexConfigPath()]; // 单文件 ~/.codex/config.toml
  }

  async inspect(activePort: number, gatewayTokenEpoch: number): Promise<TargetInspection> { // 只读探测 Codex 双维度语义状态与 Magpie 引用
    const filePath = this.paths.codexConfigPath(); // config.toml 路径
    const files = await collectAnchors([filePath]); // 采集锚点
    const readRes = await readTomlSafe(filePath); // 只读解析 TOML
    const magpieRefs: MagpieReference[] = []; // 收集活动 Magpie 引用
    const parseErrors: Array<{ filePath: string; message: string }> = []; // 收集语法错误
    const notes: string[] = []; // 附加提示（如 [hooks.state]）

    let providersStatus: DimensionStatus = "unmanaged"; // providers 维度状态
    let mcpStatus: DimensionStatus = "unmanaged"; // mcp 维度状态

    if (readRes.kind === "missing") { // 文件不存在
      providersStatus = "missing";
      mcpStatus = "missing";
    } else if (readRes.kind === "parse_error") { // TOML 语法损坏
      providersStatus = "parse_error";
      mcpStatus = "parse_error";
      parseErrors.push({ filePath, message: readRes.message });
    } else {
      const data = readRes.data; // 顶层表对象
      const hooks = data.hooks as Record<string, unknown> | undefined;
      if (hooks && typeof hooks === "object" && "state" in hooks) { // 检测 [hooks.state] 保留提示（UNK-PCC-002）
        notes.push("检测到 Codex [hooks.state]，将原样保留；请确认工作区信任状态");
      }

      // 1) 分析 providers 维度：必须检查顶层活动 model_provider 指向及 model_providers.<active>.base_url
      const activeProvider = typeof data.model_provider === "string" ? data.model_provider : ""; // 顶层活动 provider 指针
      const modelProviders =
        data.model_providers && typeof data.model_providers === "object" && !Array.isArray(data.model_providers)
          ? (data.model_providers as Record<string, unknown>)
          : {};
      const activeDef =
        activeProvider && modelProviders[activeProvider] && typeof modelProviders[activeProvider] === "object"
          ? (modelProviders[activeProvider] as Record<string, unknown>)
          : null;
      const activeBaseUrl = typeof activeDef?.base_url === "string" ? activeDef.base_url : undefined;
      const pccDef =
        modelProviders.pcc && typeof modelProviders.pcc === "object"
          ? (modelProviders.pcc as Record<string, unknown>)
          : null;
      const pccBaseUrl = typeof pccDef?.base_url === "string" ? pccDef.base_url : undefined;
      const pccHasAuth =
        (typeof pccDef?.env_key === "string" && pccDef.env_key.length > 0) ||
        (typeof pccDef?.experimental_bearer_token === "string" && pccDef.experimental_bearer_token.length > 0);

      if (activeProvider.toLowerCase() === "magpie" || isMagpieUrl(activeBaseUrl)) { // 活动 provider 仍指向 Magpie 3425
        magpieRefs.push({
          dimension: "providers",
          filePath,
          location: "model_provider",
          value: activeBaseUrl ?? activeProvider,
        });
      }

      const providersTakenOver =
        activeProvider === "pcc" &&
        pccBaseUrl === `http://127.0.0.1:${activePort}/v1` &&
        pccDef?.wire_api === "responses" &&
        pccHasAuth;

      if (providersTakenOver) {
        providersStatus = "taken_over"; // 活动指针、端口与鉴权全满足
      } else if (
        activeProvider === "pcc" ||
        pccDef !== null ||
        isPccLocalUrl(activeBaseUrl, activePort) ||
        (typeof activeBaseUrl === "string" && /^http:\/\/127\.0\.0\.1:\d+\/v1/.test(activeBaseUrl) && !isMagpieUrl(activeBaseUrl))
      ) {
        providersStatus = "drifted"; // 定义了 pcc 但未切活动指针、端口漂移或缺少合法字段
      } else if (magpieRefs.some((r) => r.dimension === "providers")) {
        providersStatus = "magpie_managed"; // 活动指针指向 Magpie
      } else {
        providersStatus = "unmanaged"; // 原生或第三方 provider
      }

      // 2) 分析 mcp 维度：校验 [mcp_servers.pcc] 且无启用中 3425 MCP，同时禁止 bearer_token
      const mcpServers =
        data.mcp_servers && typeof data.mcp_servers === "object" && !Array.isArray(data.mcp_servers)
          ? (data.mcp_servers as Record<string, unknown>)
          : {};
      let hasPccMcp = false;
      let pccMcpValid = false;
      let hasActiveMagpieMcp = false;

      for (const [name, entry] of Object.entries(mcpServers)) { // 遍历所有 MCP 服务
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const rec = entry as Record<string, unknown>;
        const enabled = rec.enabled !== false; // Codex 缺省 enabled 视为启用
        const url = typeof rec.url === "string" ? rec.url : undefined;
        if (enabled && isMagpieUrl(url)) { // 启用中 Magpie 3425 MCP 触发阻断
          hasActiveMagpieMcp = true;
          magpieRefs.push({
            dimension: "mcp",
            filePath,
            location: `mcp_servers.${name}.url`,
            value: url ?? "",
          });
        }
        if (name === "pcc") { // 检查 pcc 节
          hasPccMcp = true;
          const headers =
            rec.http_headers && typeof rec.http_headers === "object"
              ? (rec.http_headers as Record<string, unknown>)
              : undefined;
          const hasValidAuth =
            (typeof rec.bearer_token_env_var === "string" && rec.bearer_token_env_var.length > 0) ||
            (typeof headers?.Authorization === "string" && headers.Authorization.startsWith("Bearer "));
          const hasForbiddenBearerToken = "bearer_token" in rec; // 严禁出现 bearer_token
          if (enabled && url === `http://127.0.0.1:${activePort}/mcp/codex` && hasValidAuth && !hasForbiddenBearerToken) {
            pccMcpValid = true;
          }
        }
      }

      if (pccMcpValid && !hasActiveMagpieMcp) {
        mcpStatus = "taken_over"; // PCC MCP 生效且无活动 3425
      } else if (hasPccMcp) {
        mcpStatus = "drifted"; // 端口漂移、含禁用字段或仍残留启用中 3425
      } else if (hasActiveMagpieMcp) {
        mcpStatus = "magpie_managed"; // 活动 3425 MCP
      } else {
        mcpStatus = "unmanaged"; // 无 PCC 与 Magpie MCP
      }
    }

    const dimensionStatuses: Record<TakeoverDimension, DimensionStatus> = {
      providers: providersStatus,
      mcp: mcpStatus,
    };
    const status = aggregateTargetStatus({
      applicableDimensions: this.applicableDimensions,
      dimensionStatuses,
      files,
      parseErrorCount: parseErrors.length,
      magpieRefs,
    });
    const effectiveConfigFingerprint = computeEffectiveFingerprint({
      targetId: this.targetId,
      activePort,
      gatewayTokenEpoch,
      files,
      dimensionStatuses,
    });

    return {
      targetId: this.targetId,
      displayName: this.displayName,
      status,
      applicableDimensions: [...this.applicableDimensions],
      dimensionStatuses,
      files,
      effectiveConfigFingerprint,
      activePort,
      gatewayTokenEpoch,
      magpieRefs,
      parseErrors,
      notes,
    };
  }

  async previewTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<PreviewTakeoverResult> { // 只读生成保注释 TOML 预览与锚点
    const filePath = this.paths.codexConfigPath(); // config.toml 路径
    const readRes = await readTomlSafe(filePath); // 只读校验原 TOML
    if (readRes.kind === "parse_error") {
      return {
        ok: true,
        allowed: false,
        code: "PARSE_ERROR",
        message: `Codex config.toml 语法错误，已拒绝接管: ${readRes.message}`,
      };
    }

    const expectedFiles = await collectAnchors([filePath]); // 采集版本锚点
    const nextText = patchCodexConfigToml(readRes.rawText, {
      includeProviders: dims.includes("providers"),
      includeMcp: dims.includes("mcp"),
      activePort: ctx.activePort,
      gatewayToken: ctx.gatewayToken,
      useEnvRef: ctx.useEnvRef,
      envVarName: ctx.envVarName,
    }); // 内存计算补丁后 TOML（零写盘）

    return {
      ok: true,
      allowed: true,
      targetId: this.targetId,
      dimensions: [...dims],
      expectedFiles,
      files: [
        {
          path: filePath,
          existed: readRes.kind === "ok",
          willCreate: readRes.kind === "missing",
          redactedDiff: buildRedactedDiff(readRes.rawText, nextText, ctx.redactor),
        },
      ],
    };
  }

  async applyTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<void> { // 应用节级保注释 TOML 补丁并原子写盘
    const filePath = this.paths.codexConfigPath(); // config.toml 路径
    const readRes = await readTomlSafe(filePath); // 读取现状
    if (readRes.kind === "parse_error") {
      throw new Error(`PARSE_ERROR: ${readRes.message}`);
    }
    const nextText = patchCodexConfigToml(readRes.rawText, {
      includeProviders: dims.includes("providers"),
      includeMcp: dims.includes("mcp"),
      activePort: ctx.activePort,
      gatewayToken: ctx.gatewayToken,
      useEnvRef: ctx.useEnvRef,
      envVarName: ctx.envVarName,
    }); // 生成经 smol-toml 校验的 TOML
    await writeManagedTargetFile({
      targetId: this.targetId,
      filePath,
      fileIndex: 0,
      content: nextText,
      ctx,
    }); // 触发故障点并原子落盘
  }

  async verifyEffectiveConfig(
    dims: TakeoverDimension[],
    activePort: number,
  ): Promise<{ ok: true } | { ok: false; reason: string }> { // 强语义读回校验（smol-toml 全量解析 + 活动指针 + 禁 bearer_token + 零活动 3425）
    const filePath = this.paths.codexConfigPath(); // 读回磁盘 config.toml
    const readRes = await readTomlSafe(filePath);
    if (readRes.kind !== "ok") {
      return { ok: false, reason: "读回校验失败：Codex config.toml 不存在或 TOML 语法损坏" };
    }
    const data = readRes.data; // 顶层表对象

    if (dims.includes("providers")) { // 校验 providers 维度实际生效
      if (data.model_provider !== "pcc") {
        return { ok: false, reason: `读回校验失败：顶层活动 model_provider=${String(data.model_provider)} 未切换为 "pcc"` };
      }
      const providers = data.model_providers as Record<string, unknown> | undefined;
      const pcc = providers?.pcc as Record<string, unknown> | undefined;
      const expectedBaseUrl = `http://127.0.0.1:${activePort}/v1`;
      if (!pcc || pcc.base_url !== expectedBaseUrl || pcc.wire_api !== "responses") {
        return { ok: false, reason: `读回校验失败：[model_providers.pcc] 未指向 ${expectedBaseUrl} (responses)` };
      }
      const hasAuth =
        (typeof pcc.env_key === "string" && pcc.env_key.length > 0) ||
        (typeof pcc.experimental_bearer_token === "string" && pcc.experimental_bearer_token.length > 0);
      if (!hasAuth) {
        return { ok: false, reason: "读回校验失败：[model_providers.pcc] 缺少 env_key 或 experimental_bearer_token" };
      }
    }

    if (dims.includes("mcp")) { // 校验 mcp 维度实际生效且无 bearer_token / 无活动 3425
      const mcpServers = data.mcp_servers as Record<string, unknown> | undefined;
      const pcc = mcpServers?.pcc as Record<string, unknown> | undefined;
      const expectedUrl = `http://127.0.0.1:${activePort}/mcp/codex`;
      if (!pcc || pcc.enabled === false || pcc.url !== expectedUrl) {
        return { ok: false, reason: `读回校验失败：[mcp_servers.pcc] 未启用或未指向 ${expectedUrl}` };
      }
      if ("bearer_token" in pcc) { // 严禁出现旧/不支持字段 bearer_token
        return { ok: false, reason: "读回校验失败：[mcp_servers.pcc] 包含禁止字段 bearer_token" };
      }
      const headers = pcc.http_headers as Record<string, unknown> | undefined;
      const hasAuth =
        (typeof pcc.bearer_token_env_var === "string" && pcc.bearer_token_env_var.length > 0) ||
        (typeof headers?.Authorization === "string" && headers.Authorization.startsWith("Bearer "));
      if (!hasAuth) {
        return { ok: false, reason: "读回校验失败：[mcp_servers.pcc] 缺少 bearer_token_env_var 或 http_headers.Authorization" };
      }
      if (mcpServers) {
        for (const [name, entry] of Object.entries(mcpServers)) {
          if (!entry || typeof entry !== "object") continue;
          const rec = entry as Record<string, unknown>;
          if (rec.enabled !== false && isMagpieUrl(typeof rec.url === "string" ? rec.url : undefined)) {
            return { ok: false, reason: `读回校验失败：存在仍在启用中的 Magpie 3425 MCP (${name})` };
          }
        }
      }
    }

    return { ok: true }; // 双维有效配置语义校验通过
  }
}
