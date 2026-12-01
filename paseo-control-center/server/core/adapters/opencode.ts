import { isMagpieModelRef, isMagpieUrl, isPccLocalUrl } from "../../../shared/magpie-detect"; // 引入 Magpie 与 PCC 本地端点判定
import type {
  DimensionStatus,
  MagpieReference,
  PreviewTakeoverResult,
  TakeoverDimension,
  TargetInspection,
} from "../../../shared/types"; // 引入目标与预览类型
import type { PathResolver } from "../paths"; // 引入可注入路径解析器
import {
  aggregateTargetStatus,
  buildRedactedDiff,
  clonePlainObject,
  collectAnchors,
  computeEffectiveFingerprint,
  readJsonObjectSafe,
  resolveTokenFromConfigValue,
  writeManagedTargetFile,
  type ClientAdapter,
  type EffectiveProbeDescriptor,
  type TakeoverWriteContext,
} from "./types"; // 引入适配器通用基线（含凭据解析与探测描述符，服务 S04/S12）

// 改动原因：实现 OpenCode (1.19.6) 单文件双维度适配器（~/.config/opencode/opencode.json）；业务背景：按 03 §2.5 写入 provider.pcc.options + 顶层/agents.*.model 与 mcp.pcc，优先使用 {env:PASEO_CC_GATEWAY_TOKEN} 语法（TC-001..002）；影响范围：server/core/adapters/

function collectOpenCodeModelMagpieRefs(data: Record<string, unknown>, filePath: string): MagpieReference[] { // 扫描顶层 model 与 agents.*.model（兼容 agent.*）中的 magpie/* 引用
  const refs: MagpieReference[] = [];
  if (typeof data.model === "string" && isMagpieModelRef(data.model)) {
    refs.push({ dimension: "providers", filePath, location: "model", value: data.model });
  }
  for (const containerKey of ["agents", "agent"] as const) { // 同时兼容 agents 与 agent 键名
    const container = data[containerKey];
    if (!container || typeof container !== "object" || Array.isArray(container)) continue;
    for (const [agentName, entry] of Object.entries(container as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const model = (entry as Record<string, unknown>).model;
      if (typeof model === "string" && isMagpieModelRef(model)) {
        refs.push({
          dimension: "providers",
          filePath,
          location: `${containerKey}.${agentName}.model`,
          value: model,
        });
      }
    }
  }
  return refs;
}

export class OpenCodeClientAdapter implements ClientAdapter { // OpenCode CLI 客户端适配器
  readonly targetId = "opencode" as const; // 目标 ID
  readonly displayName = "OpenCode"; // 展示名称
  readonly applicableDimensions: readonly TakeoverDimension[] = ["providers", "mcp"] as const; // 双维度适用

  constructor(private readonly paths: PathResolver) {} // 注入路径解析器

  getManagedFiles(_dimensions?: readonly TakeoverDimension[]): string[] { // 返回受管配置文件列表
    return [this.paths.opencodeConfigPath()]; // 单文件 ~/.config/opencode/opencode.json
  }

  private buildNextConfig(
    existing: Record<string, unknown> | null,
    dims: readonly TakeoverDimension[],
    ctx: TakeoverWriteContext,
  ): Record<string, unknown> { // 仅修改选中维度，确保单维接管不改动另一维度
    const next = clonePlainObject(existing);

    if (dims.includes("providers")) { // 1) 接管 providers：provider.pcc.options + 顶层 model + agents.*.model
      const rawProvider = next.provider;
      const providerMap: Record<string, unknown> =
        rawProvider && typeof rawProvider === "object" && !Array.isArray(rawProvider)
          ? { ...(rawProvider as Record<string, unknown>) }
          : {};
      const prevPcc =
        providerMap.pcc && typeof providerMap.pcc === "object" && !Array.isArray(providerMap.pcc)
          ? { ...(providerMap.pcc as Record<string, unknown>) }
          : {};
      const prevOptions =
        prevPcc.options && typeof prevPcc.options === "object" && !Array.isArray(prevPcc.options)
          ? { ...(prevPcc.options as Record<string, unknown>) }
          : {};

      providerMap.pcc = {
        ...prevPcc,
        options: {
          ...prevOptions,
          baseURL: `http://127.0.0.1:${ctx.activePort}/v1`,
          apiKey: ctx.useEnvRef ? `{env:${ctx.envVarName}}` : ctx.gatewayToken,
        },
      };
      next.provider = providerMap;

      // 切换顶层活动 model 指向 pcc/...（避免只定义 provider 但未切活动指针）
      if (typeof next.model === "string" && isMagpieModelRef(next.model)) {
        next.model = `pcc/${next.model.slice("magpie/".length)}`;
      } else if (typeof next.model === "string" && !next.model.startsWith("pcc/")) {
        const suffix = next.model.includes("/") ? next.model.slice(next.model.indexOf("/") + 1) : next.model;
        next.model = `pcc/${suffix || "group/normal"}`;
      } else if (typeof next.model !== "string") {
        next.model = "pcc/group/normal";
      }

      // 将 agents.*.model 与 agent.*.model 中所有 magpie/... 切换为 pcc/...
      for (const containerKey of ["agents", "agent"] as const) {
        const container = next[containerKey];
        if (!container || typeof container !== "object" || Array.isArray(container)) continue;
        const clonedContainer: Record<string, unknown> = { ...(container as Record<string, unknown>) };
        for (const [agentName, entry] of Object.entries(clonedContainer)) {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
          const rec = { ...(entry as Record<string, unknown>) };
          if (typeof rec.model === "string" && isMagpieModelRef(rec.model)) {
            rec.model = `pcc/${rec.model.slice("magpie/".length)}`;
          }
          clonedContainer[agentName] = rec;
        }
        next[containerKey] = clonedContainer;
      }
    }

    if (dims.includes("mcp")) { // 2) 接管 mcp：写入 mcp.pcc 并移除旧 3425 项
      const rawMcp = next.mcp;
      const mcpMap: Record<string, unknown> =
        rawMcp && typeof rawMcp === "object" && !Array.isArray(rawMcp)
          ? { ...(rawMcp as Record<string, unknown>) }
          : {};

      for (const [name, entry] of Object.entries(mcpMap)) {
        if (name === "pcc") continue;
        const rec = entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as Record<string, unknown>) : null;
        const url = typeof rec?.url === "string" ? rec.url : undefined;
        if (isMagpieUrl(url) || name.toLowerCase() === "magpie") {
          delete mcpMap[name]; // 移除旧活动 Magpie MCP（原样已存快照）
        }
      }

      mcpMap.pcc = {
        type: "remote",
        url: `http://127.0.0.1:${ctx.activePort}/mcp/opencode`,
        headers: {
          Authorization: ctx.useEnvRef ? `Bearer {env:${ctx.envVarName}}` : `Bearer ${ctx.gatewayToken}`,
        },
        enabled: true,
      };
      next.mcp = mcpMap;
    }

    return next;
  }

  async inspect(activePort: number, gatewayTokenEpoch: number): Promise<TargetInspection> { // 只读探测 OpenCode 六态与 Magpie 引用
    const filePath = this.paths.opencodeConfigPath();
    const files = await collectAnchors([filePath]);
    const readRes = await readJsonObjectSafe(filePath);
    const magpieRefs: MagpieReference[] = [];
    const parseErrors: Array<{ filePath: string; message: string }> = [];
    let providersStatus: DimensionStatus = "unmanaged";
    let mcpStatus: DimensionStatus = "unmanaged";

    if (readRes.kind === "missing") {
      providersStatus = "missing";
      mcpStatus = "missing";
    } else if (readRes.kind === "parse_error") {
      providersStatus = "parse_error";
      mcpStatus = "parse_error";
      parseErrors.push({ filePath, message: readRes.message });
    } else {
      const data = readRes.data;
      const modelMagpieRefs = collectOpenCodeModelMagpieRefs(data, filePath);
      magpieRefs.push(...modelMagpieRefs);

      const providerMap =
        data.provider && typeof data.provider === "object" && !Array.isArray(data.provider)
          ? (data.provider as Record<string, unknown>)
          : {};
      const pccDef =
        providerMap.pcc && typeof providerMap.pcc === "object" && !Array.isArray(providerMap.pcc)
          ? (providerMap.pcc as Record<string, unknown>)
          : null;
      const pccOpts =
        pccDef?.options && typeof pccDef.options === "object" && !Array.isArray(pccDef.options)
          ? (pccDef.options as Record<string, unknown>)
          : null;
      const pccBaseUrl = typeof pccOpts?.baseURL === "string" ? pccOpts.baseURL : undefined;
      const pccApiKey = typeof pccOpts?.apiKey === "string" ? pccOpts.apiKey : "";
      const activeModel = typeof data.model === "string" ? data.model : "";

      // 若顶层模型引用的 provider baseURL 指向 3425，记录为 Magpie 引用
      const activeProviderKey = activeModel.includes("/") ? activeModel.slice(0, activeModel.indexOf("/")) : "";
      const activeProviderObj =
        activeProviderKey && providerMap[activeProviderKey] && typeof providerMap[activeProviderKey] === "object"
          ? (providerMap[activeProviderKey] as Record<string, unknown>)
          : null;
      const activeOpts =
        activeProviderObj?.options && typeof activeProviderObj.options === "object"
          ? (activeProviderObj.options as Record<string, unknown>)
          : null;
      const activeBaseUrl = typeof activeOpts?.baseURL === "string" ? activeOpts.baseURL : undefined;
      if (isMagpieUrl(activeBaseUrl) && !modelMagpieRefs.some((r) => r.location === "model")) {
        magpieRefs.push({
          dimension: "providers",
          filePath,
          location: `provider.${activeProviderKey}.options.baseURL`,
          value: activeBaseUrl ?? "",
        });
      }

      const providersValid =
        pccBaseUrl === `http://127.0.0.1:${activePort}/v1` &&
        pccApiKey.length > 0 &&
        activeModel.startsWith("pcc/") &&
        modelMagpieRefs.length === 0;

      if (providersValid) {
        providersStatus = "taken_over";
      } else if (pccDef !== null || activeModel.startsWith("pcc/") || isPccLocalUrl(activeBaseUrl, activePort)) {
        providersStatus = "drifted";
      } else if (magpieRefs.some((r) => r.dimension === "providers")) {
        providersStatus = "magpie_managed";
      } else {
        providersStatus = "unmanaged";
      }

      // 分析 mcp 维度
      const mcpMap =
        data.mcp && typeof data.mcp === "object" && !Array.isArray(data.mcp)
          ? (data.mcp as Record<string, unknown>)
          : {};
      let hasPccMcp = false;
      let pccMcpValid = false;
      let hasActiveMagpieMcp = false;

      for (const [name, entry] of Object.entries(mcpMap)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const rec = entry as Record<string, unknown>;
        const enabled = rec.enabled !== false;
        const url = typeof rec.url === "string" ? rec.url : undefined;
        const headers = rec.headers && typeof rec.headers === "object" ? (rec.headers as Record<string, unknown>) : undefined;
        const auth = typeof headers?.Authorization === "string" ? headers.Authorization : "";
        if (enabled && isMagpieUrl(url)) {
          hasActiveMagpieMcp = true;
          magpieRefs.push({ dimension: "mcp", filePath, location: `mcp.${name}.url`, value: url ?? "" });
        }
        if (name === "pcc") {
          hasPccMcp = true;
          if (enabled && url === `http://127.0.0.1:${activePort}/mcp/opencode` && auth.startsWith("Bearer ")) {
            pccMcpValid = true;
          }
        }
      }

      if (pccMcpValid && !hasActiveMagpieMcp) mcpStatus = "taken_over";
      else if (hasPccMcp) mcpStatus = "drifted";
      else if (hasActiveMagpieMcp) mcpStatus = "magpie_managed";
      else mcpStatus = "unmanaged";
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
      notes: [],
    };
  }

  async previewTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<PreviewTakeoverResult> {
    const filePath = this.paths.opencodeConfigPath();
    const readRes = await readJsonObjectSafe(filePath);
    if (readRes.kind === "parse_error") {
      return { ok: true, allowed: false, code: "PARSE_ERROR", message: `OpenCode 配置语法错误: ${readRes.message}` };
    }
    const expectedFiles = await collectAnchors([filePath]);
    const nextText = `${JSON.stringify(this.buildNextConfig(readRes.data, dims, ctx), null, 2)}\n`;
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

  async applyTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<void> {
    const filePath = this.paths.opencodeConfigPath();
    const readRes = await readJsonObjectSafe(filePath);
    if (readRes.kind === "parse_error") throw new Error(`PARSE_ERROR: ${readRes.message}`);
    const nextText = `${JSON.stringify(this.buildNextConfig(readRes.data, dims, ctx), null, 2)}\n`;
    await writeManagedTargetFile({ targetId: this.targetId, filePath, fileIndex: 0, content: nextText, ctx });
  }

  async verifyEffectiveConfig(
    dims: TakeoverDimension[],
    activePort: number,
    gatewayToken?: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }> { // 读回校验 OpenCode 双维配置及解析后凭据一致性（修复 S04）
    const filePath = this.paths.opencodeConfigPath();
    const readRes = await readJsonObjectSafe(filePath);
    if (readRes.kind !== "ok") return { ok: false, reason: "读回校验失败：OpenCode 配置不存在或语法损坏" };
    const data = readRes.data;
    const envMap = this.paths.getEnv(); // 读取注入环境用于解析 {env:PASEO_CC_GATEWAY_TOKEN}

    if (dims.includes("providers")) {
      const providerMap = data.provider as Record<string, unknown> | undefined;
      const pcc = providerMap?.pcc as Record<string, unknown> | undefined;
      const opts = pcc?.options as Record<string, unknown> | undefined;
      const expectedBase = `http://127.0.0.1:${activePort}/v1`;
      if (!opts || opts.baseURL !== expectedBase || typeof opts.apiKey !== "string" || !opts.apiKey) {
        return { ok: false, reason: `读回校验失败：OpenCode provider.pcc.options 未生效指向 ${expectedBase}` };
      }
      const resolved = resolveTokenFromConfigValue(opts.apiKey, envMap); // 按 OpenCode {env:VAR} 或静态规则解析凭据（修复 S04）
      if (gatewayToken && resolved?.token !== gatewayToken) { // 严禁过期/不匹配 env 引用通过读回
        return { ok: false, reason: "读回校验失败：OpenCode provider.pcc.options.apiKey 解析结果与当前网关 Token 不匹配" };
      }
      if (typeof data.model !== "string" || !data.model.startsWith("pcc/")) {
        return { ok: false, reason: "读回校验失败：OpenCode 顶层 model 未切换至 pcc/..." };
      }
      const leftover = collectOpenCodeModelMagpieRefs(data, filePath);
      if (leftover.length > 0) {
        return { ok: false, reason: `读回校验失败：OpenCode 仍残留 magpie/* 模型引用 (${leftover[0]!.location})` };
      }
    }

    if (dims.includes("mcp")) {
      const mcpMap = data.mcp as Record<string, unknown> | undefined;
      const pcc = mcpMap?.pcc as Record<string, unknown> | undefined;
      const headers = pcc?.headers as Record<string, unknown> | undefined;
      const auth = typeof headers?.Authorization === "string" ? headers.Authorization : "";
      const expectedUrl = `http://127.0.0.1:${activePort}/mcp/opencode`;
      if (!pcc || pcc.enabled !== true || pcc.url !== expectedUrl || !auth.startsWith("Bearer ")) {
        return { ok: false, reason: `读回校验失败：OpenCode mcp.pcc 未启用或未指向 ${expectedUrl}` };
      }
      const resolvedMcp = resolveTokenFromConfigValue(auth, envMap); // 按 OpenCode Bearer {env:VAR} 或静态规则解析 MCP 凭据（修复 S04）
      if (gatewayToken && resolvedMcp?.token !== gatewayToken) { // 严禁不匹配凭据通过读回
        return { ok: false, reason: "读回校验失败：OpenCode mcp.pcc.headers.Authorization 解析结果与当前网关 Token 不匹配" };
      }
      if (mcpMap) {
        for (const [name, entry] of Object.entries(mcpMap)) {
          const rec = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null;
          if (rec?.enabled !== false && isMagpieUrl(typeof rec?.url === "string" ? rec.url : undefined)) {
            return { ok: false, reason: `读回校验失败：OpenCode 残留启用中的 3425 MCP (${name})` };
          }
        }
      }
    }

    return { ok: true };
  }

  async resolveEffectiveProbes(activePort: number): Promise<EffectiveProbeDescriptor[]> { // 按 OpenCode 磁盘配置解析退场探测端点与真实凭据（修复 S12）
    const envMap = this.paths.getEnv(); // 读取注入环境
    const readRes = await readJsonObjectSafe(this.paths.opencodeConfigPath()); // 读取 opencode.json
    const mcpPingBody = JSON.stringify({ jsonrpc: "2.0", id: "retire-probe", method: "ping" }); // MCP ping 载荷
    if (readRes.kind !== "ok") { // 文件缺失或损坏
      return [
        { dimension: "providers", endpointPath: "/v1/models", method: "GET", token: "", source: "none", reason: "OpenCode 配置缺失或语法错误" },
        { dimension: "mcp", endpointPath: "/mcp/opencode", method: "POST", body: mcpPingBody, token: "", source: "none", reason: "OpenCode 配置缺失或语法错误" },
      ];
    }
    const data = readRes.data; // 顶层对象
    const providerMap = data.provider as Record<string, unknown> | undefined;
    const pccProv = providerMap?.pcc as Record<string, unknown> | undefined;
    const opts = pccProv?.options as Record<string, unknown> | undefined;
    const provEndpointOk = opts?.baseURL === `http://127.0.0.1:${activePort}/v1` && typeof data.model === "string" && data.model.startsWith("pcc/"); // 校验端点与活动模型指针
    const resolvedProv = resolveTokenFromConfigValue(typeof opts?.apiKey === "string" ? opts.apiKey : undefined, envMap); // 解析 providers 凭据

    const mcpMap = data.mcp as Record<string, unknown> | undefined;
    const pccMcp = mcpMap?.pcc as Record<string, unknown> | undefined;
    const headers = pccMcp?.headers as Record<string, unknown> | undefined;
    const mcpEndpointOk = pccMcp?.enabled === true && pccMcp?.url === `http://127.0.0.1:${activePort}/mcp/opencode`; // 校验 MCP 端点
    const rawMcpAuth = typeof headers?.Authorization === "string" ? headers.Authorization : undefined;
    const resolvedMcp = rawMcpAuth && /^Bearer\s+/i.test(rawMcpAuth) ? resolveTokenFromConfigValue(rawMcpAuth, envMap) : null; // 解析 MCP 凭据

    return [
      {
        dimension: "providers",
        endpointPath: "/v1/models",
        method: "GET",
        token: provEndpointOk && resolvedProv ? resolvedProv.token : "",
        source: resolvedProv?.source ?? "none",
        envVar: resolvedProv?.envVar,
        reason: !provEndpointOk ? "OpenCode providers 未指向当前活跃端口" : !resolvedProv?.token ? "OpenCode providers 缺少有效 Token" : undefined,
      },
      {
        dimension: "mcp",
        endpointPath: "/mcp/opencode",
        method: "POST",
        body: mcpPingBody,
        token: mcpEndpointOk && resolvedMcp ? resolvedMcp.token : "",
        source: resolvedMcp?.source ?? "none",
        envVar: resolvedMcp?.envVar,
        reason: !mcpEndpointOk ? "OpenCode mcp 未指向当前活跃端口" : !resolvedMcp?.token ? "OpenCode mcp 缺少有效 Token" : undefined,
      },
    ];
  }
}
