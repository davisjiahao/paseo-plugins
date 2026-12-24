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
import type { PreloadedFileEntry } from "../atomic-fs";
import type { PathResolver } from "../paths"; // 引入可注入路径解析器
import { patchCodexConfigToml, type TomlScalarPatch } from "./toml-patcher"; // 引入节级保注释 TOML 补丁器与标量增量补丁类型
import {
  extractTakeoverSettings,
  hasAnyDetectedSettings,
  normalizeDetectedEffort,
  normalizeEffortInput,
  normalizeModelInput,
  normalizeProtocolInput,
  stripPccPrefix,
  type NativeEffortLevel,
  type NativeProtocol,
  type NativeTakeoverSettings,
} from "./native-settings"; // 引入 Codex 原生模型/角色/强度规范化辅助函数
import {
  aggregateTargetStatus,
  anchorsFromPreloaded,
  buildPreviewFileDiff, // 改动原因：接入结构化有界预览 Diff 与 TOML 保格式脱敏引擎（03 §5.1/§5.2）；业务背景：T02b-1；影响范围：codex.ts
  collectAnchors,
  computeEffectiveFingerprint,
  createPreviewScopedRedactor, // 改动原因：预览作用域纳入 Codex config.toml 自带未登记凭据（P1-2）；影响范围：codex.ts
  formatSafeTomlParseError, // 改动原因：TOML 解析错误仅输出行列号，绝不回显原始文本片段（P1-2）；影响范围：codex.ts
  preloadManagedFiles,
  resolveTokenFromConfigValue,
  verifyGatewayBearerToken,
  writeManagedTargetFile,
  type ClientAdapter,
  type EffectiveProbeDescriptor,
  type TakeoverWriteContext,
} from "./types"; // 引入适配器统一接口与通用工具（含凭据解析与探测描述符，服务 S04/S12）

// 改动原因：实现 Codex (0.172.0) 客户端适配器；业务背景：节级保注释补丁 ~/.codex/config.toml、切换顶层 model_provider="pcc"、停用旧 3425 MCP 且严禁写 bearer_token，保留 [hooks.state] 并提示用户信任（03 §2.5 / TC-001..002）；影响范围：server/core/adapters/

type TomlReadResult =
  | { kind: "missing"; rawText: null; data: null }
  | { kind: "ok"; rawText: string; data: Record<string, unknown> }
  | { kind: "parse_error"; rawText: string; message: string };

async function readTomlSafe(
  filePath: string,
  preloadedFiles?: ReadonlyMap<string, PreloadedFileEntry>,
): Promise<TomlReadResult> { // 只读解析 TOML 文件（优先复用预加载缓存，零写入）
  const cached = preloadedFiles?.get(filePath);
  let rawText: string; // 原始文本
  if (cached) {
    if (!cached.existed || cached.bytes === null) {
      return { kind: "missing", rawText: null, data: null };
    }
    rawText = cached.bytes.toString("utf8");
  } else {
    try {
      rawText = await fs.readFile(filePath, "utf8"); // 读取 UTF-8
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { kind: "missing", rawText: null, data: null }; // 不存在返回 missing
      }
      const code = (err as NodeJS.ErrnoException).code;
      return { kind: "parse_error", rawText: "", message: code ? `配置文件读取失败 (${code})` : "配置文件读取失败" };
    }
  }
  try {
    const parsed = parseToml(rawText) as Record<string, unknown>; // 全量 TOML 语法解析
    return { kind: "ok", rawText, data: parsed }; // 返回合法表对象
  } catch (err) {
    return { kind: "parse_error", rawText, message: formatSafeTomlParseError(err) }; // 捕获语法错误并输出稳定脱敏摘要（P1-2）
  }
}

const CODEX_ALLOWED_EFFORTS: readonly NativeEffortLevel[] = ["none", "minimal", "low", "medium", "high", "xhigh"]; // Codex CLI 实测原生支持档位（不含 max）
const CODEX_ALLOWED_PROTOCOLS: readonly NativeProtocol[] = ["openai_responses"]; // Codex CLI 0.177.4 仅支持 wire_api="responses"

interface ResolvedCodexSettingsPlan { // Codex 设置校验与 TOML 补丁计划
  modelPatch: TomlScalarPatch;
  reasoningEffortPatch: TomlScalarPatch;
  subagentModelPatch: TomlScalarPatch;
  subagentEffortPatch: TomlScalarPatch;
  warnings: string[];
}

function resolveCodexSettingsPlan(settings: NativeTakeoverSettings | undefined): ResolvedCodexSettingsPlan { // 按 Codex 原生消费字段解析增量补丁并拒绝非法值
  const warnings: string[] = [];
  if (!settings) {
    return {
      modelPatch: { action: "keep" },
      reasoningEffortPatch: { action: "keep" },
      subagentModelPatch: { action: "keep" },
      subagentEffortPatch: { action: "keep" },
      warnings,
    };
  }
  normalizeProtocolInput(settings.protocol, CODEX_ALLOWED_PROTOCOLS, "Codex CLI"); // 仅放行 openai_responses，严禁写入失效的 wire_api="chat"
  const rawModelPatch = normalizeModelInput(settings.primaryModel);
  const modelPatch: TomlScalarPatch =
    rawModelPatch.action === "set" ? { action: "set", value: stripPccPrefix(rawModelPatch.value) } : rawModelPatch;
  const reasoningEffortPatch = normalizeEffortInput(settings.primaryEffort, CODEX_ALLOWED_EFFORTS, "Codex 主推理强度");
  const subagentRole = settings.roles?.subagent;
  const rawSubModel = subagentRole ? normalizeModelInput(subagentRole.model) : ({ action: "keep" } as const);
  const subagentModelPatch: TomlScalarPatch =
    rawSubModel.action === "set" ? { action: "set", value: stripPccPrefix(rawSubModel.value) } : rawSubModel;
  const subagentEffortPatch = subagentRole
    ? normalizeEffortInput(subagentRole.effort, CODEX_ALLOWED_EFFORTS, "Codex 子 Agent 推理强度")
    : ({ action: "keep" } as const);

  // 实测 Codex 0.177.4 config.toml 不含独立压缩模型字段（仅 compact_prompt / model_auto_compact_token_limit），严禁虚构无效键
  const compactRole = settings.roles?.compact;
  if (compactRole && (compactRole.model.trim().length > 0 || (compactRole.effort && compactRole.effort.trim().length > 0))) {
    warnings.push("Codex CLI 原生 config.toml 不支持独立压缩模型配置（roles.compact），已跳过未写入无效键");
  }
  return { modelPatch, reasoningEffortPatch, subagentModelPatch, subagentEffortPatch, warnings };
}

function detectCodexSettings(data: Record<string, unknown>): NativeTakeoverSettings | undefined { // 从 Codex config.toml 真实读回当前生效模型、档位与子 Agent 设置
  const detected: NativeTakeoverSettings = {};
  if (typeof data.model === "string" && data.model.trim().length > 0) {
    detected.primaryModel = data.model.trim();
  }
  const effort = normalizeDetectedEffort(data.model_reasoning_effort);
  if (effort) detected.primaryEffort = effort;

  const activeProvider = typeof data.model_provider === "string" ? data.model_provider : "";
  const providers =
    data.model_providers && typeof data.model_providers === "object" && !Array.isArray(data.model_providers)
      ? (data.model_providers as Record<string, unknown>)
      : {};
  const activeDef =
    activeProvider && providers[activeProvider] && typeof providers[activeProvider] === "object"
      ? (providers[activeProvider] as Record<string, unknown>)
      : null;
  const pccDef = providers.pcc && typeof providers.pcc === "object" ? (providers.pcc as Record<string, unknown>) : null;
  const wireApi = typeof activeDef?.wire_api === "string" ? activeDef.wire_api : typeof pccDef?.wire_api === "string" ? pccDef.wire_api : "";
  if (wireApi === "responses") {
    detected.protocol = "openai_responses";
  }

  const agents =
    data.agents && typeof data.agents === "object" && !Array.isArray(data.agents)
      ? (data.agents as Record<string, unknown>)
      : null;
  if (agents) {
    const subModel = typeof agents.default_subagent_model === "string" ? agents.default_subagent_model.trim() : "";
    const subEffort = normalizeDetectedEffort(agents.default_subagent_reasoning_effort);
    if (subModel || subEffort) {
      detected.roles = {
        subagent: {
          model: subModel,
          ...(subEffort ? { effort: subEffort } : {}),
        },
      };
    }
  }
  return hasAnyDetectedSettings(detected) ? detected : undefined;
}

export class CodexClientAdapter implements ClientAdapter { // Codex CLI 客户端适配器
  readonly targetId = "codex" as const; // 目标 ID
  readonly displayName = "Codex CLI"; // 展示名称
  readonly applicableDimensions: readonly TakeoverDimension[] = ["providers", "mcp"] as const; // 支持双维度接管

  constructor(private readonly paths: PathResolver) {} // 注入路径解析器

  getManagedFiles(_dimensions?: readonly TakeoverDimension[]): string[] { // 返回受管配置文件列表
    return [this.paths.codexConfigPath()]; // 单文件 ~/.codex/config.toml
  }

  async inspect(activePort: number, gatewayTokenEpoch: number, expectedGatewayToken?: string): Promise<TargetInspection> { // 只读探测 Codex 双维度语义状态、Token 一致性与 Magpie 引用
    const filePath = this.paths.codexConfigPath(); // config.toml 路径
    const files = await collectAnchors([filePath]); // 采集锚点
    const readRes = await readTomlSafe(filePath); // 只读解析 TOML
    const envMap = this.paths.getEnv(); // 读取注入环境
    const magpieRefs: MagpieReference[] = []; // 收集活动 Magpie 引用
    const parseErrors: Array<{ filePath: string; message: string }> = []; // 收集语法错误
    const notes: string[] = []; // 附加提示（如 [hooks.state] 与 Token 状态）
    let detectedSettings: NativeTakeoverSettings | undefined; // 真实读回的 Codex 原生模型/角色/强度配置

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
      detectedSettings = detectCodexSettings(data); // 真实读回 model / model_reasoning_effort / [agents] 子 Agent 配置
      const hooks = data.hooks as Record<string, unknown> | undefined;
      if (hooks && typeof hooks === "object" && "state" in hooks) { // 检测 [hooks.state] 保留提示（UNK-PCC-002）
        notes.push("检测到 Codex [hooks.state]，将原样保留；请确认工作区信任状态");
      }

      // 1) 分析 providers 维度：必须检查顶层活动 model_provider 指向、base_url 及 Token 真实等价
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
      const pccEnvKey = typeof pccDef?.env_key === "string" ? pccDef.env_key.trim() : "";
      const pccInlineToken = typeof pccDef?.experimental_bearer_token === "string" ? pccDef.experimental_bearer_token.trim() : "";
      const pccTokenConfig = pccEnvKey ? `\${${pccEnvKey}}` : pccInlineToken;
      const pccTokenCheck = verifyGatewayBearerToken(pccTokenConfig || undefined, expectedGatewayToken, envMap);
      const pccAuthOk = pccTokenCheck.status === "matched" || pccTokenCheck.status === "env_unset";
      if (pccDef && pccTokenCheck.reason && (pccTokenCheck.status === "env_unset" || pccTokenCheck.status === "token_mismatch")) {
        notes.push(`providers: ${pccTokenCheck.reason}`);
      }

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
        pccAuthOk;

      if (providersTakenOver) {
        providersStatus = "taken_over"; // 活动指针、端口与鉴权全满足
      } else if (
        activeProvider === "pcc" ||
        pccDef !== null ||
        isPccLocalUrl(activeBaseUrl, activePort) ||
        (typeof activeBaseUrl === "string" && /^http:\/\/127\.0\.0\.1:\d+\/v1/.test(activeBaseUrl) && !isMagpieUrl(activeBaseUrl))
      ) {
        providersStatus = "drifted"; // 定义了 pcc 但未切活动指针、端口/Token 漂移或缺少合法字段
      } else if (magpieRefs.some((r) => r.dimension === "providers")) {
        providersStatus = "magpie_managed"; // 活动指针指向 Magpie
      } else {
        providersStatus = "unmanaged"; // 原生或第三方 provider
      }

      // 2) 分析 mcp 维度：校验 [mcp_servers.pcc] 且无启用中 3425 MCP，同时禁止 bearer_token 与校验 Token 等价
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
          const bearerEnvVar = typeof rec.bearer_token_env_var === "string" ? rec.bearer_token_env_var.trim() : "";
          const headerAuth = typeof headers?.Authorization === "string" ? headers.Authorization : "";
          const mcpTokenConfig = bearerEnvVar
            ? `\${${bearerEnvVar}}`
            : headerAuth.startsWith("Bearer ")
              ? headerAuth
              : "";
          const mcpTokenCheck = verifyGatewayBearerToken(mcpTokenConfig || undefined, expectedGatewayToken, envMap);
          const hasValidAuth = mcpTokenCheck.status === "matched" || mcpTokenCheck.status === "env_unset";
          if (mcpTokenCheck.reason && (mcpTokenCheck.status === "env_unset" || mcpTokenCheck.status === "token_mismatch")) {
            notes.push(`mcp: ${mcpTokenCheck.reason}`);
          }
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

    const inspection: TargetInspection & { settings?: NativeTakeoverSettings } = {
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
      ...(detectedSettings ? { settings: detectedSettings } : {}),
    };
    return inspection;
  }

  async previewTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<PreviewTakeoverResult> { // 只读生成保注释 TOML 预览与锚点
    const filePath = this.paths.codexConfigPath(); // config.toml 路径
    const preloaded = ctx.preloadedFiles ?? (await preloadManagedFiles([filePath])); // 单次预加载文件字节与锚点
    const readRes = await readTomlSafe(filePath, preloaded); // 只读校验原 TOML
    if (readRes.kind === "parse_error") {
      return {
        ok: true,
        allowed: false,
        code: "PARSE_ERROR",
        message: `Codex config.toml 语法错误，已拒绝接管: ${readRes.message}`,
      };
    }

    const expectedFiles = await anchorsFromPreloaded([filePath], preloaded); // 从预加载派生版本锚点
    const scopedRedactor = createPreviewScopedRedactor(ctx.redactor, [readRes.data]); // 纳入 Codex config.toml 自带未登记凭据（P1-2）
    const settingsPlan = dims.includes("providers")
      ? resolveCodexSettingsPlan(extractTakeoverSettings(ctx))
      : resolveCodexSettingsPlan(undefined); // 仅接管 providers 维度时应用模型/档位增量补丁
    const nextText = patchCodexConfigToml(readRes.rawText, {
      includeProviders: dims.includes("providers"),
      includeMcp: dims.includes("mcp"),
      activePort: ctx.activePort,
      gatewayToken: ctx.gatewayToken,
      useEnvRef: ctx.useEnvRef,
      envVarName: ctx.envVarName,
      modelPatch: settingsPlan.modelPatch,
      reasoningEffortPatch: settingsPlan.reasoningEffortPatch,
      subagentModelPatch: settingsPlan.subagentModelPatch,
      subagentEffortPatch: settingsPlan.subagentEffortPatch,
    }); // 内存计算补丁后 TOML（零写盘）
    const safeWarnings = [...new Set(settingsPlan.warnings.map((w) => scopedRedactor.redactString(w)))];

    return {
      ok: true,
      allowed: true,
      targetId: this.targetId,
      dimensions: [...dims],
      expectedFiles,
      files: [
        buildPreviewFileDiff({ // 改动原因：改用统一有界结构化 Diff 与原生 TOML 保格式脱敏引擎（T02b-1）；业务背景：消除假 TOML 转 JSON 预览并输出完整 PreviewFileDiff DTO；影响范围：codex.ts
          path: filePath, // Codex config.toml 路径
          existed: readRes.kind === "ok", // 变更前是否存在
          willCreate: readRes.kind === "missing", // 本次是否新建
          beforeText: readRes.rawText, // 变更前原文
          afterText: nextText, // 变更后原文
          redactor: scopedRedactor, // 本次预览作用域脱敏器
          dimension: dims.includes("providers") ? "providers" : "mcp", // 标注主要所属维度
        }),
      ],
      ...(safeWarnings.length > 0 ? { warnings: safeWarnings } : {}),
    };
  }

  async applyTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<void> { // 应用节级保注释 TOML 补丁并原子写盘
    const filePath = this.paths.codexConfigPath(); // config.toml 路径
    const readRes = await readTomlSafe(filePath, ctx.preloadedFiles); // 复用事务预加载现状
    if (readRes.kind === "parse_error") {
      throw new Error(`PARSE_ERROR: ${readRes.message}`);
    }
    const settingsPlan = dims.includes("providers")
      ? resolveCodexSettingsPlan(extractTakeoverSettings(ctx))
      : resolveCodexSettingsPlan(undefined);
    const nextText = patchCodexConfigToml(readRes.rawText, {
      includeProviders: dims.includes("providers"),
      includeMcp: dims.includes("mcp"),
      activePort: ctx.activePort,
      gatewayToken: ctx.gatewayToken,
      useEnvRef: ctx.useEnvRef,
      envVarName: ctx.envVarName,
      modelPatch: settingsPlan.modelPatch,
      reasoningEffortPatch: settingsPlan.reasoningEffortPatch,
      subagentModelPatch: settingsPlan.subagentModelPatch,
      subagentEffortPatch: settingsPlan.subagentEffortPatch,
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
    gatewayToken?: string,
    ctx?: TakeoverWriteContext,
  ): Promise<{ ok: true } | { ok: false; reason: string }> { // 强语义读回校验（smol-toml 全量解析 + 活动指针 + 凭据解析匹配 + 原生模型/档位读回一致 + 禁 bearer_token + 零活动 3425）
    const filePath = this.paths.codexConfigPath(); // 读回磁盘 config.toml
    const readRes = await readTomlSafe(filePath);
    if (readRes.kind !== "ok") {
      return { ok: false, reason: "读回校验失败：Codex config.toml 不存在或 TOML 语法损坏" };
    }
    const data = readRes.data; // 顶层表对象
    const env = this.paths.getEnv(); // 读取目标实际进程环境用于解析 env_key / bearer_token_env_var（修复 S04）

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
      const envKey = typeof pcc.env_key === "string" ? pcc.env_key.trim() : ""; // 读取 env_key 引用名
      const inlineToken = typeof pcc.experimental_bearer_token === "string" ? pcc.experimental_bearer_token.trim() : ""; // 读取内联实验性 Bearer 令牌
      if (!envKey && !inlineToken) {
        return { ok: false, reason: "读回校验失败：[model_providers.pcc] 缺少 env_key 或 experimental_bearer_token" };
      }
      const tokenCheck = verifyGatewayBearerToken(envKey ? `\${${envKey}}` : inlineToken, gatewayToken, env);
      if (gatewayToken && !tokenCheck.ok) { // 常量时间校验严禁过期或不匹配 Token 通过读回（修复 S04）
        return { ok: false, reason: "读回校验失败：[model_providers.pcc] 解析出的有效 Token 与当前本地网关 Token 不匹配" };
      }
      const settings = extractTakeoverSettings(ctx);
      if (settings) { // 校验本次显式提交的 Codex 原生模型、推理强度与 [agents] 子 Agent 配置已真实落盘
        const plan = resolveCodexSettingsPlan(settings);
        if (plan.modelPatch.action === "set" && data.model !== plan.modelPatch.value) {
          return { ok: false, reason: `读回校验失败：Codex 顶层 model=${String(data.model)} 与期望值 ${plan.modelPatch.value} 不一致` };
        }
        if (plan.modelPatch.action === "clear" && data.model !== undefined) {
          return { ok: false, reason: "读回校验失败：Codex 顶层 model 未按要求清除" };
        }
        if (plan.reasoningEffortPatch.action === "set" && data.model_reasoning_effort !== plan.reasoningEffortPatch.value) {
          return {
            ok: false,
            reason: `读回校验失败：Codex model_reasoning_effort=${String(data.model_reasoning_effort)} 与期望值 ${plan.reasoningEffortPatch.value} 不一致`,
          };
        }
        if (plan.reasoningEffortPatch.action === "clear" && data.model_reasoning_effort !== undefined) {
          return { ok: false, reason: "读回校验失败：Codex model_reasoning_effort 未按要求清除" };
        }
        const agents =
          data.agents && typeof data.agents === "object" && !Array.isArray(data.agents)
            ? (data.agents as Record<string, unknown>)
            : undefined;
        if (plan.subagentModelPatch.action === "set" && agents?.default_subagent_model !== plan.subagentModelPatch.value) {
          return {
            ok: false,
            reason: `读回校验失败：Codex [agents].default_subagent_model=${String(agents?.default_subagent_model)} 与期望值 ${plan.subagentModelPatch.value} 不一致`,
          };
        }
        if (plan.subagentModelPatch.action === "clear" && agents?.default_subagent_model !== undefined) {
          return { ok: false, reason: "读回校验失败：Codex [agents].default_subagent_model 未按要求清除" };
        }
        if (plan.subagentEffortPatch.action === "set" && agents?.default_subagent_reasoning_effort !== plan.subagentEffortPatch.value) {
          return {
            ok: false,
            reason: `读回校验失败：Codex [agents].default_subagent_reasoning_effort=${String(agents?.default_subagent_reasoning_effort)} 与期望值 ${plan.subagentEffortPatch.value} 不一致`,
          };
        }
        if (plan.subagentEffortPatch.action === "clear" && agents?.default_subagent_reasoning_effort !== undefined) {
          return { ok: false, reason: "读回校验失败：Codex [agents].default_subagent_reasoning_effort 未按要求清除" };
        }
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
      const bearerEnvVar = typeof pcc.bearer_token_env_var === "string" ? pcc.bearer_token_env_var.trim() : ""; // 读取 bearer_token_env_var 引用名
      const headerAuth = typeof headers?.Authorization === "string" ? headers.Authorization : ""; // 读取 http_headers.Authorization
      const mcpTokenConfig = bearerEnvVar
        ? `\${${bearerEnvVar}}`
        : headerAuth.startsWith("Bearer ")
          ? headerAuth
          : "";
      if (!mcpTokenConfig) {
        return { ok: false, reason: "读回校验失败：[mcp_servers.pcc] 缺少 bearer_token_env_var 或 http_headers.Authorization" };
      }
      const mcpTokenCheck = verifyGatewayBearerToken(mcpTokenConfig, gatewayToken, env);
      if (gatewayToken && !mcpTokenCheck.ok) { // 常量时间严格校验 MCP 凭据与当前网关 Token 相等（修复 S04）
        return { ok: false, reason: "读回校验失败：[mcp_servers.pcc] 解析出的有效 Token 与当前本地网关 Token 不匹配" };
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

  async resolveEffectiveProbes(activePort: number): Promise<EffectiveProbeDescriptor[]> { // 按 Codex config.toml 真实配置与环境变量解析退场探测凭据（修复 S12）
    const readRes = await readTomlSafe(this.paths.codexConfigPath()); // 只读读取 Codex 配置
    const env = this.paths.getEnv(); // 读取注入环境
    const mcpPingBody = JSON.stringify({ jsonrpc: "2.0", id: "retire-probe", method: "ping" }); // MCP 最小连通性探测载荷
    if (readRes.kind !== "ok") { // 配置缺失或损坏直接返回失败探测描述符
      return [
        { dimension: "providers", endpointPath: "/v1/models", method: "GET", token: "", source: "none", reason: "Codex config.toml 缺失或语法错误" },
        { dimension: "mcp", endpointPath: "/mcp/codex", method: "POST", body: mcpPingBody, token: "", source: "none", reason: "Codex config.toml 缺失或语法错误" },
      ];
    }
    const data = readRes.data; // 顶层表
    const providers = data.model_providers as Record<string, unknown> | undefined; // 读取模型提供方表
    const pccProvider = providers?.pcc as Record<string, unknown> | undefined; // 读取 pcc 提供方节
    const envKey = typeof pccProvider?.env_key === "string" ? pccProvider.env_key.trim() : ""; // 提取 env_key
    const inlineProviderToken = typeof pccProvider?.experimental_bearer_token === "string" ? pccProvider.experimental_bearer_token.trim() : ""; // 提取内联 Token
    const providerToken = envKey ? (env[envKey]?.trim() ?? "") : inlineProviderToken; // 按实际配置解析 providers 凭据
    const providerEndpointOk = data.model_provider === "pcc" && pccProvider?.base_url === `http://127.0.0.1:${activePort}/v1`; // 核对端点指向当前端口

    const mcpServers = data.mcp_servers as Record<string, unknown> | undefined; // 读取 MCP 表
    const pccMcp = mcpServers?.pcc as Record<string, unknown> | undefined; // 读取 pcc MCP 节
    const headers = pccMcp?.http_headers as Record<string, unknown> | undefined; // 读取 http_headers
    const bearerEnvVar = typeof pccMcp?.bearer_token_env_var === "string" ? pccMcp.bearer_token_env_var.trim() : ""; // 提取 bearer_token_env_var
    const headerAuth = typeof headers?.Authorization === "string" ? headers.Authorization : ""; // 提取内联 Authorization
    const resolvedHeader = headerAuth.startsWith("Bearer ") ? resolveTokenFromConfigValue(headerAuth, env) : null; // 解析内联头
    const mcpToken = bearerEnvVar ? (env[bearerEnvVar]?.trim() ?? "") : (resolvedHeader?.token ?? ""); // 按实际配置解析 MCP 凭据
    const mcpEndpointOk = pccMcp?.enabled !== false && pccMcp?.url === `http://127.0.0.1:${activePort}/mcp/codex`; // 核对 MCP 端点指向当前端口

    return [
      {
        dimension: "providers",
        endpointPath: "/v1/models",
        method: "GET",
        token: providerEndpointOk ? providerToken : "", // 端点偏离时置空以触发拒绝
        source: envKey ? "env" : inlineProviderToken ? "inline" : "none",
        envVar: envKey || undefined,
        reason: !providerEndpointOk ? "Codex providers 未指向当前活跃端口" : !providerToken ? "Codex providers 缺少有效 Token" : undefined,
      },
      {
        dimension: "mcp",
        endpointPath: "/mcp/codex",
        method: "POST",
        body: mcpPingBody,
        token: mcpEndpointOk ? mcpToken : "", // 端点偏离时置空以触发拒绝
        source: bearerEnvVar ? "env" : resolvedHeader ? resolvedHeader.source : "none",
        envVar: bearerEnvVar || resolvedHeader?.envVar,
        reason: !mcpEndpointOk ? "Codex mcp 未指向当前活跃端口" : !mcpToken ? "Codex mcp 缺少有效 Token" : undefined,
      },
    ];
  }
}
