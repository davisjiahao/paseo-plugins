import { isMagpieModelRef, isMagpieUrl, isPccLocalUrl } from "../../../shared/magpie-detect"; // 引入 Magpie URL 与 magpie/* 模型引用判定
import type {
  DimensionStatus,
  MagpieReference,
  PreviewFileDiff,
  PreviewTakeoverResult,
  TakeoverDimension,
  TargetInspection,
} from "../../../shared/types"; // 引入目标探测与预览类型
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

// 改动原因：实现 Pi (1.6.0) 三文件适配器（providers 同事务同步 models.json + settings.json 活跃与回退模型，mcp 管 mcp.json）；业务背景：闭合 03 §2.5 / TC-002..004 Pi 双文件 providers 接管与 fallback 退场扫描；影响范围：server/core/adapters/

function rewriteModelRefToPcc(value: unknown): unknown { // 将 magpie/... 模型引用改写为 pcc/...，保持非 magpie 项不变
  if (typeof value === "string") {
    return isMagpieModelRef(value) ? `pcc/${value.slice("magpie/".length)}` : value;
  }
  if (Array.isArray(value)) { // 支持 fallback 数组形态
    return value.map((item) => rewriteModelRefToPcc(item));
  }
  return value; // 其余结构原样保留
}

function collectPiSettingsMagpieRefs(settings: Record<string, unknown>, filePath: string): MagpieReference[] { // 扫描 Pi settings.json 中所有活跃与回退模型对 magpie/* 的引用
  const refs: MagpieReference[] = []; // 收集命中列表
  if (typeof settings.defaultProvider === "string" && settings.defaultProvider.toLowerCase() === "magpie") {
    refs.push({
      dimension: "providers",
      filePath,
      location: "defaultProvider",
      value: settings.defaultProvider,
    });
  }
  if (typeof settings.defaultModel === "string" && isMagpieModelRef(settings.defaultModel)) {
    refs.push({
      dimension: "providers",
      filePath,
      location: "defaultModel",
      value: settings.defaultModel,
    });
  }
  for (const key of ["fallback", "fallbackModels", "models"] as const) { // 全面检查常见回退模型字段（兼容字符串与数组）
    const val = settings[key];
    if (typeof val === "string" && isMagpieModelRef(val)) {
      refs.push({ dimension: "providers", filePath, location: key, value: val });
    } else if (Array.isArray(val)) {
      val.forEach((item, idx) => {
        if (typeof item === "string" && isMagpieModelRef(item)) {
          refs.push({ dimension: "providers", filePath, location: `${key}[${idx}]`, value: item });
        }
      });
    }
  }
  return refs; // 返回全部命中引用
}

export class PiClientAdapter implements ClientAdapter { // Pi 客户端适配器
  readonly targetId = "pi" as const; // 目标 ID
  readonly displayName = "Pi Agent"; // 展示名称
  readonly applicableDimensions: readonly TakeoverDimension[] = ["providers", "mcp"] as const; // 双维度均适用

  constructor(private readonly paths: PathResolver) {} // 注入路径解析器

  getManagedFiles(dimensions?: readonly TakeoverDimension[]): string[] { // 返回选中维度涉及的文件路径（providers 同时包含 models.json 与 settings.json）
    const dims = dimensions && dimensions.length > 0 ? dimensions : this.applicableDimensions;
    const files: string[] = [];
    if (dims.includes("providers")) {
      files.push(this.paths.piModelsPath(), this.paths.piSettingsPath()); // providers 双文件必须同入快照与事务
    }
    if (dims.includes("mcp")) {
      files.push(this.paths.piMcpPath()); // mcp 单文件
    }
    return files;
  }

  private buildNextModels(existing: Record<string, unknown> | null, ctx: TakeoverWriteContext): Record<string, unknown> { // 构造接管后的 ~/.pi/agent/models.json
    const next = clonePlainObject(existing); // 复制原对象
    const rawProviders = next.providers;
    const providers: Record<string, unknown> =
      rawProviders && typeof rawProviders === "object" && !Array.isArray(rawProviders)
        ? { ...(rawProviders as Record<string, unknown>) }
        : {};
    const prevPcc =
      providers.pcc && typeof providers.pcc === "object" && !Array.isArray(providers.pcc)
        ? (providers.pcc as Record<string, unknown>)
        : {};
    const prevMagpie =
      providers.magpie && typeof providers.magpie === "object" && !Array.isArray(providers.magpie)
        ? (providers.magpie as Record<string, unknown>)
        : {};

    const inheritedModels = Array.isArray(prevPcc.models)
      ? prevPcc.models
      : Array.isArray(prevMagpie.models)
        ? prevMagpie.models
        : [{ id: "group/normal", name: "PCC Normal" }]; // 继承既有模型列表或写入默认路由别名

    providers.pcc = {
      ...prevPcc,
      baseUrl: `http://127.0.0.1:${ctx.activePort}/v1`,
      api: typeof prevPcc.api === "string" ? prevPcc.api : typeof prevMagpie.api === "string" ? prevMagpie.api : "openai-completions",
      authHeader: true,
      apiKey: ctx.useEnvRef ? `\${${ctx.envVarName}}` : ctx.gatewayToken,
      models: inheritedModels,
    }; // 写入有效 PCC provider 配置
    next.providers = providers; // 写回 providers
    return next;
  }

  private buildNextSettings(existing: Record<string, unknown> | null): Record<string, unknown> { // 构造接管后的 ~/.pi/agent/settings.json（切换活跃与回退模型）
    const next = clonePlainObject(existing); // 复制原设置保留无关配置
    next.defaultProvider = "pcc"; // 将活动默认 provider 指向 pcc
    if (typeof next.defaultModel === "string") {
      if (isMagpieModelRef(next.defaultModel)) {
        next.defaultModel = `pcc/${next.defaultModel.slice("magpie/".length)}`; // 将 magpie/... 切为 pcc/...
      } else if (!next.defaultModel.startsWith("pcc/")) {
        const suffix = next.defaultModel.includes("/") ? next.defaultModel.slice(next.defaultModel.indexOf("/") + 1) : next.defaultModel;
        next.defaultModel = `pcc/${suffix || "group/normal"}`; // 确保默认模型指针实际生效指向 pcc
      }
    } else {
      next.defaultModel = "pcc/group/normal"; // Missing 或未设时写入默认有效模型别名
    }

    for (const key of ["fallback", "fallbackModels", "models"] as const) { // 同步改写全部回退模型列表中的 magpie/...
      if (key in next) {
        next[key] = rewriteModelRefToPcc(next[key]);
      }
    }
    return next;
  }

  private buildNextMcp(existing: Record<string, unknown> | null, ctx: TakeoverWriteContext): Record<string, unknown> { // 构造接管后的 ~/.pi/agent/mcp.json
    const next = clonePlainObject(existing);
    const rawServers = next.mcpServers;
    const servers: Record<string, unknown> =
      rawServers && typeof rawServers === "object" && !Array.isArray(rawServers)
        ? { ...(rawServers as Record<string, unknown>) }
        : {};

    for (const [name, entry] of Object.entries(servers)) { // 移除所有指向 Magpie 3425 的 MCP 条目
      if (name === "pcc") continue;
      const rec = entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as Record<string, unknown>) : null;
      const url = typeof rec?.url === "string" ? rec.url : undefined;
      if (isMagpieUrl(url) || name.toLowerCase() === "magpie") {
        delete servers[name];
      }
    }

    servers.pcc = {
      url: `http://127.0.0.1:${ctx.activePort}/mcp/pi`,
      headers: {
        Authorization: ctx.useEnvRef ? `Bearer \${${ctx.envVarName}}` : `Bearer ${ctx.gatewayToken}`,
      },
    }; // 写入标准 PCC Pi MCP 端点
    next.mcpServers = servers;
    return next;
  }

  async inspect(activePort: number, gatewayTokenEpoch: number): Promise<TargetInspection> { // 只读探测 Pi 三文件六态、活跃/回退模型与 Magpie 引用
    const modelsPath = this.paths.piModelsPath();
    const settingsPath = this.paths.piSettingsPath();
    const mcpPath = this.paths.piMcpPath();
    const files = await collectAnchors([modelsPath, settingsPath, mcpPath]);
    const [modelsRes, settingsRes, mcpRes] = await Promise.all([
      readJsonObjectSafe(modelsPath),
      readJsonObjectSafe(settingsPath),
      readJsonObjectSafe(mcpPath),
    ]);

    const magpieRefs: MagpieReference[] = [];
    const parseErrors: Array<{ filePath: string; message: string }> = [];
    let providersStatus: DimensionStatus = "unmanaged";
    let mcpStatus: DimensionStatus = "unmanaged";

    // 1) 分析 providers（models.json + settings.json 联合语义）
    if (modelsRes.kind === "parse_error") parseErrors.push({ filePath: modelsPath, message: modelsRes.message });
    if (settingsRes.kind === "parse_error") parseErrors.push({ filePath: settingsPath, message: settingsRes.message });

    if (modelsRes.kind === "parse_error" || settingsRes.kind === "parse_error") {
      providersStatus = "parse_error";
    } else if (modelsRes.kind === "missing" && settingsRes.kind === "missing") {
      providersStatus = "missing";
    } else {
      const providersObj =
        modelsRes.kind === "ok" &&
        modelsRes.data.providers &&
        typeof modelsRes.data.providers === "object" &&
        !Array.isArray(modelsRes.data.providers)
          ? (modelsRes.data.providers as Record<string, unknown>)
          : {};
      const pccDef =
        providersObj.pcc && typeof providersObj.pcc === "object" && !Array.isArray(providersObj.pcc)
          ? (providersObj.pcc as Record<string, unknown>)
          : null;
      const pccBaseUrl = typeof pccDef?.baseUrl === "string" ? pccDef.baseUrl : undefined;
      const pccModelValid =
        pccDef !== null &&
        pccBaseUrl === `http://127.0.0.1:${activePort}/v1` &&
        pccDef.authHeader === true &&
        typeof pccDef.apiKey === "string" &&
        pccDef.apiKey.length > 0;

      const settingsData = settingsRes.kind === "ok" ? settingsRes.data : {};
      const settingsMagpieRefs = settingsRes.kind === "ok" ? collectPiSettingsMagpieRefs(settingsData, settingsPath) : [];
      magpieRefs.push(...settingsMagpieRefs);

      // 检查 models.json 中正在被默认 provider 使用的 baseUrl 是否指向 3425
      const defaultProviderName = typeof settingsData.defaultProvider === "string" ? settingsData.defaultProvider : "";
      const activeProviderObj =
        defaultProviderName &&
        providersObj[defaultProviderName] &&
        typeof providersObj[defaultProviderName] === "object"
          ? (providersObj[defaultProviderName] as Record<string, unknown>)
          : null;
      const activeBaseUrl = typeof activeProviderObj?.baseUrl === "string" ? activeProviderObj.baseUrl : undefined;
      if (isMagpieUrl(activeBaseUrl)) {
        magpieRefs.push({
          dimension: "providers",
          filePath: modelsPath,
          location: `providers.${defaultProviderName}.baseUrl`,
          value: activeBaseUrl ?? "",
        });
      }

      const defaultPointsToPcc =
        settingsData.defaultProvider === "pcc" ||
        (typeof settingsData.defaultModel === "string" && settingsData.defaultModel.startsWith("pcc/"));

      if (pccModelValid && defaultPointsToPcc && settingsMagpieRefs.length === 0) {
        providersStatus = "taken_over"; // models.json + settings.json 活跃与回退全生效且无 magpie 残留
      } else if (pccDef !== null || defaultPointsToPcc || isPccLocalUrl(activeBaseUrl, activePort)) {
        providersStatus = "drifted"; // 存在 pcc 但端口偏离、未切活跃指针或仍残余 magpie fallback
      } else if (magpieRefs.some((r) => r.dimension === "providers")) {
        providersStatus = "magpie_managed";
      } else {
        providersStatus = "unmanaged";
      }
    }

    // 2) 分析 mcp（mcp.json）
    if (mcpRes.kind === "missing") {
      mcpStatus = "missing";
    } else if (mcpRes.kind === "parse_error") {
      mcpStatus = "parse_error";
      parseErrors.push({ filePath: mcpPath, message: mcpRes.message });
    } else {
      const servers =
        mcpRes.data.mcpServers && typeof mcpRes.data.mcpServers === "object" && !Array.isArray(mcpRes.data.mcpServers)
          ? (mcpRes.data.mcpServers as Record<string, unknown>)
          : {};
      let hasPcc = false;
      let pccValid = false;
      let hasMagpie = false;

      for (const [name, entry] of Object.entries(servers)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const rec = entry as Record<string, unknown>;
        const url = typeof rec.url === "string" ? rec.url : undefined;
        const headers = rec.headers && typeof rec.headers === "object" ? (rec.headers as Record<string, unknown>) : undefined;
        const auth = typeof headers?.Authorization === "string" ? headers.Authorization : "";
        if (isMagpieUrl(url)) {
          hasMagpie = true;
          magpieRefs.push({ dimension: "mcp", filePath: mcpPath, location: `mcpServers.${name}.url`, value: url ?? "" });
        }
        if (name === "pcc") {
          hasPcc = true;
          if (url === `http://127.0.0.1:${activePort}/mcp/pi` && auth.startsWith("Bearer ") && auth.length > "Bearer ".length) {
            pccValid = true;
          }
        }
      }

      if (pccValid && !hasMagpie) mcpStatus = "taken_over";
      else if (hasPcc) mcpStatus = "drifted";
      else if (hasMagpie) mcpStatus = "magpie_managed";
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

  async previewTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<PreviewTakeoverResult> { // 只读预览 Pi 选中维度变更（providers 同包含双文件）
    const managedFiles = this.getManagedFiles(dims);
    const expectedFiles = await collectAnchors(managedFiles);
    const diffs: PreviewFileDiff[] = [];

    if (dims.includes("providers")) {
      const modelsPath = this.paths.piModelsPath();
      const settingsPath = this.paths.piSettingsPath();
      const [modelsRes, settingsRes] = await Promise.all([readJsonObjectSafe(modelsPath), readJsonObjectSafe(settingsPath)]);
      if (modelsRes.kind === "parse_error") {
        return { ok: true, allowed: false, code: "PARSE_ERROR", message: `Pi models.json 语法错误: ${modelsRes.message}` };
      }
      if (settingsRes.kind === "parse_error") {
        return { ok: true, allowed: false, code: "PARSE_ERROR", message: `Pi settings.json 语法错误: ${settingsRes.message}` };
      }
      const nextModels = `${JSON.stringify(this.buildNextModels(modelsRes.data, ctx), null, 2)}\n`;
      const nextSettings = `${JSON.stringify(this.buildNextSettings(settingsRes.data), null, 2)}\n`;
      diffs.push(
        {
          path: modelsPath,
          existed: modelsRes.kind === "ok",
          willCreate: modelsRes.kind === "missing",
          redactedDiff: buildRedactedDiff(modelsRes.rawText, nextModels, ctx.redactor),
        },
        {
          path: settingsPath,
          existed: settingsRes.kind === "ok",
          willCreate: settingsRes.kind === "missing",
          redactedDiff: buildRedactedDiff(settingsRes.rawText, nextSettings, ctx.redactor),
        },
      );
    }

    if (dims.includes("mcp")) {
      const mcpPath = this.paths.piMcpPath();
      const mcpRes = await readJsonObjectSafe(mcpPath);
      if (mcpRes.kind === "parse_error") {
        return { ok: true, allowed: false, code: "PARSE_ERROR", message: `Pi mcp.json 语法错误: ${mcpRes.message}` };
      }
      const nextMcp = `${JSON.stringify(this.buildNextMcp(mcpRes.data, ctx), null, 2)}\n`;
      diffs.push({
        path: mcpPath,
        existed: mcpRes.kind === "ok",
        willCreate: mcpRes.kind === "missing",
        redactedDiff: buildRedactedDiff(mcpRes.rawText, nextMcp, ctx.redactor),
      });
    }

    return {
      ok: true,
      allowed: true,
      targetId: this.targetId,
      dimensions: [...dims],
      expectedFiles,
      files: diffs,
    };
  }

  async applyTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<void> { // 逐文件原子写入 Pi 配置（序号 0: models.json, 1: settings.json, 2: mcp.json）
    let fileIndex = 0;

    if (dims.includes("providers")) {
      const modelsPath = this.paths.piModelsPath();
      const settingsPath = this.paths.piSettingsPath();
      const [modelsRes, settingsRes] = await Promise.all([readJsonObjectSafe(modelsPath), readJsonObjectSafe(settingsPath)]);
      if (modelsRes.kind === "parse_error") throw new Error(`PARSE_ERROR: ${modelsRes.message}`);
      if (settingsRes.kind === "parse_error") throw new Error(`PARSE_ERROR: ${settingsRes.message}`);

      await writeManagedTargetFile({
        targetId: this.targetId,
        filePath: modelsPath,
        fileIndex: fileIndex++,
        content: `${JSON.stringify(this.buildNextModels(modelsRes.data, ctx), null, 2)}\n`,
        ctx,
      });
      await writeManagedTargetFile({
        targetId: this.targetId,
        filePath: settingsPath,
        fileIndex: fileIndex++,
        content: `${JSON.stringify(this.buildNextSettings(settingsRes.data), null, 2)}\n`,
        ctx,
      });
    }

    if (dims.includes("mcp")) {
      const mcpPath = this.paths.piMcpPath();
      const mcpRes = await readJsonObjectSafe(mcpPath);
      if (mcpRes.kind === "parse_error") throw new Error(`PARSE_ERROR: ${mcpRes.message}`);
      await writeManagedTargetFile({
        targetId: this.targetId,
        filePath: mcpPath,
        fileIndex: fileIndex++,
        content: `${JSON.stringify(this.buildNextMcp(mcpRes.data, ctx), null, 2)}\n`,
        ctx,
      });
    }
  }

  async verifyEffectiveConfig(
    dims: TakeoverDimension[],
    activePort: number,
    gatewayToken?: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }> { // 读回强语义校验 Pi models.json / settings.json / mcp.json 及解析后凭据一致性（修复 S04）
    const envMap = this.paths.getEnv(); // 读取注入环境用于解析 ${PASEO_CC_GATEWAY_TOKEN}
    if (dims.includes("providers")) {
      const [modelsRes, settingsRes] = await Promise.all([
        readJsonObjectSafe(this.paths.piModelsPath()),
        readJsonObjectSafe(this.paths.piSettingsPath()),
      ]);
      if (modelsRes.kind !== "ok" || settingsRes.kind !== "ok") {
        return { ok: false, reason: "读回校验失败：Pi models.json 或 settings.json 不存在或语法损坏" };
      }
      const providers = modelsRes.data.providers as Record<string, unknown> | undefined;
      const pcc = providers?.pcc as Record<string, unknown> | undefined;
      const expectedBase = `http://127.0.0.1:${activePort}/v1`;
      if (!pcc || pcc.baseUrl !== expectedBase || pcc.authHeader !== true || typeof pcc.apiKey !== "string" || !pcc.apiKey) {
        return { ok: false, reason: `读回校验失败：Pi models.json providers.pcc 未生效指向 ${expectedBase}` };
      }
      const resolvedProv = resolveTokenFromConfigValue(pcc.apiKey, envMap); // 解析 Pi providers 实际生效 Token（修复 S04）
      if (gatewayToken && resolvedProv?.token !== gatewayToken) { // 严禁过期或不匹配 env 引用通过读回
        return { ok: false, reason: "读回校验失败：Pi models.json providers.pcc.apiKey 解析结果与当前网关 Token 不匹配" };
      }
      const settingsMagpie = collectPiSettingsMagpieRefs(settingsRes.data, this.paths.piSettingsPath());
      if (settingsMagpie.length > 0) {
        return { ok: false, reason: `读回校验失败：Pi settings.json 仍残留 magpie/* 引用 (${settingsMagpie[0]!.location})` };
      }
      const pointsToPcc =
        settingsRes.data.defaultProvider === "pcc" ||
        (typeof settingsRes.data.defaultModel === "string" && settingsRes.data.defaultModel.startsWith("pcc/"));
      if (!pointsToPcc) {
        return { ok: false, reason: "读回校验失败：Pi settings.json 活跃默认模型未指向 pcc" };
      }
    }

    if (dims.includes("mcp")) {
      const mcpRes = await readJsonObjectSafe(this.paths.piMcpPath());
      if (mcpRes.kind !== "ok") return { ok: false, reason: "读回校验失败：Pi mcp.json 不存在或语法损坏" };
      const servers = mcpRes.data.mcpServers as Record<string, unknown> | undefined;
      const pcc = servers?.pcc as Record<string, unknown> | undefined;
      const expectedUrl = `http://127.0.0.1:${activePort}/mcp/pi`;
      const headers = pcc?.headers as Record<string, unknown> | undefined;
      const auth = typeof headers?.Authorization === "string" ? headers.Authorization : "";
      if (!pcc || pcc.url !== expectedUrl || !auth.startsWith("Bearer ")) {
        return { ok: false, reason: `读回校验失败：Pi mcp.json mcpServers.pcc 未生效指向 ${expectedUrl}` };
      }
      const resolvedMcp = resolveTokenFromConfigValue(auth, envMap); // 解析 Pi MCP 实际生效 Token（修复 S04）
      if (gatewayToken && resolvedMcp?.token !== gatewayToken) { // 严禁不匹配凭据通过读回
        return { ok: false, reason: "读回校验失败：Pi mcp.json mcpServers.pcc.headers.Authorization 解析结果与当前网关 Token 不匹配" };
      }
      if (servers) {
        for (const [name, entry] of Object.entries(servers)) {
          const rec = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null;
          if (isMagpieUrl(typeof rec?.url === "string" ? rec.url : undefined)) {
            return { ok: false, reason: `读回校验失败：Pi mcp.json 残留活动 3425 条目 (${name})` };
          }
        }
      }
    }

    return { ok: true };
  }

  async resolveEffectiveProbes(activePort: number): Promise<EffectiveProbeDescriptor[]> { // 按 Pi 磁盘三文件解析退场探测端点与真实凭据（修复 S12）
    const envMap = this.paths.getEnv(); // 读取注入环境
    const [modelsRes, settingsRes, mcpRes] = await Promise.all([
      readJsonObjectSafe(this.paths.piModelsPath()),
      readJsonObjectSafe(this.paths.piSettingsPath()),
      readJsonObjectSafe(this.paths.piMcpPath()),
    ]); // 并行读取 Pi 配置文件
    const mcpPingBody = JSON.stringify({ jsonrpc: "2.0", id: "retire-probe", method: "ping" }); // MCP ping 载荷

    const providers = modelsRes.kind === "ok" && modelsRes.data.providers && typeof modelsRes.data.providers === "object"
      ? (modelsRes.data.providers as Record<string, unknown>)
      : undefined;
    const pccProv = providers?.pcc && typeof providers.pcc === "object" ? (providers.pcc as Record<string, unknown>) : undefined;
    const pointsToPcc =
      settingsRes.kind === "ok" &&
      (settingsRes.data.defaultProvider === "pcc" ||
        (typeof settingsRes.data.defaultModel === "string" && settingsRes.data.defaultModel.startsWith("pcc/"))); // 核对默认模型指向 pcc
    const provEndpointOk = pccProv?.baseUrl === `http://127.0.0.1:${activePort}/v1` && pccProv?.authHeader === true && pointsToPcc;
    const resolvedProv = resolveTokenFromConfigValue(typeof pccProv?.apiKey === "string" ? pccProv.apiKey : undefined, envMap);

    const servers = mcpRes.kind === "ok" && mcpRes.data.mcpServers && typeof mcpRes.data.mcpServers === "object"
      ? (mcpRes.data.mcpServers as Record<string, unknown>)
      : undefined;
    const pccMcp = servers?.pcc && typeof servers.pcc === "object" ? (servers.pcc as Record<string, unknown>) : undefined;
    const mcpHeaders = pccMcp?.headers && typeof pccMcp.headers === "object" ? (pccMcp.headers as Record<string, unknown>) : undefined;
    const mcpEndpointOk = pccMcp?.url === `http://127.0.0.1:${activePort}/mcp/pi`;
    const rawMcpAuth = typeof mcpHeaders?.Authorization === "string" ? mcpHeaders.Authorization : undefined;
    const resolvedMcp = rawMcpAuth && /^Bearer\s+/i.test(rawMcpAuth) ? resolveTokenFromConfigValue(rawMcpAuth, envMap) : null;

    return [
      {
        dimension: "providers",
        endpointPath: "/v1/models",
        method: "GET",
        token: provEndpointOk && resolvedProv ? resolvedProv.token : "",
        source: resolvedProv?.source ?? "none",
        envVar: resolvedProv?.envVar,
        reason: !provEndpointOk ? "Pi models/settings 未指向当前活跃端口" : !resolvedProv?.token ? "Pi providers 缺少有效 Token" : undefined,
      },
      {
        dimension: "mcp",
        endpointPath: "/mcp/pi",
        method: "POST",
        body: mcpPingBody,
        token: mcpEndpointOk && resolvedMcp ? resolvedMcp.token : "",
        source: resolvedMcp?.source ?? "none",
        envVar: resolvedMcp?.envVar,
        reason: !mcpEndpointOk ? "Pi mcp.json 未指向当前活跃端口" : !resolvedMcp?.token ? "Pi mcp 缺少有效 Token" : undefined,
      },
    ];
  }
}
