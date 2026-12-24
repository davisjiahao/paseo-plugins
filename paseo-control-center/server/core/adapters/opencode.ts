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
  anchorsFromPreloaded,
  buildCatalogMappingIndex,
  buildOpenCodeCatalogModels, // 改动原因：接入同源启用目录索引以按真实映射迁移或保留（T02b-1）；业务背景：OpenCode 适配器增强；影响范围：opencode.ts
  buildPreviewFileDiff, // 改动原因：接入有界结构化预览 Diff 构建器（T02b-1）；业务背景：满足 TC-006.3；影响范围：opencode.ts
  clonePlainObject,
  collectAnchors,
  computeEffectiveFingerprint,
  createPreviewScopedRedactor, // 改动原因：预览作用域纳入目标配置自带未登记凭据，防止 warnings 与 diff 泄露（P1-2）；影响范围：opencode.ts
  isLegacyMagpieMcpEntry,
  preloadManagedFiles,
  readJsonObjectSafe,
  resolveTokenFromConfigValue,
  rewriteMagpieRefWithCatalog, // 改动原因：按启用目录改写或保留 magpie/* 引用并收集告警（T02b-1）；业务背景：OpenCode 适配器增强；影响范围：opencode.ts
  reseatStalePccModelRef, // 目录更新后重绑已下线的 pcc/* 顶层与 Agent 模型引用
  verifyGatewayBearerToken,
  writeManagedTargetFile,
  type ClientAdapter,
  type EffectiveProbeDescriptor,
  type TakeoverWriteContext,
} from "./types"; // 引入适配器通用基线（含凭据解析与探测描述符，服务 S04/S12）

import {
  ensurePccModelRef,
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
} from "./native-settings"; // 引入 OpenCode 原生模型/variants/协议规范化辅助函数

// 改动原因：实现 OpenCode (1.19.6+ / v2.5.1) 单文件双维度适配器（~/.config/opencode/opencode.json）；业务背景：写入 provider.pcc.options/npm/models.variants、顶层 model/small_model/variant 与 mcp.pcc，优先使用 {env:PASEO_CC_GATEWAY_TOKEN}；影响范围：server/core/adapters/

const OPENCODE_ALLOWED_EFFORTS: readonly NativeEffortLevel[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const OPENCODE_ALLOWED_PROTOCOLS: readonly NativeProtocol[] = ["openai_chat", "openai_responses", "anthropic_messages"];

function protocolToOpenCodeNpm(protocol: NativeProtocol): string { // 实测 OpenCode v2.5.1 协议包映射：chat->openai-compatible, responses->openai, messages->anthropic
  if (protocol === "openai_responses") return "@ai-sdk/openai";
  if (protocol === "anthropic_messages") return "@ai-sdk/anthropic";
  return "@ai-sdk/openai-compatible";
}

function openCodeNpmToProtocol(npm: unknown): NativeProtocol | undefined { // 反向映射 OpenCode provider.npm 至标准协议
  if (npm === "@ai-sdk/openai") return "openai_responses";
  if (npm === "@ai-sdk/anthropic") return "anthropic_messages";
  if (npm === "@ai-sdk/openai-compatible") return "openai_chat";
  return undefined;
}

function ensureOpenCodeModelVariant(
  modelsMap: Record<string, Record<string, unknown>>,
  modelId: string,
  effort: NativeEffortLevel,
): void { // 确保 provider.pcc.models[modelId].variants[effort] 存在且不抹除同模型其余已有 variants
  const bareId = stripPccPrefix(modelId);
  if (!bareId) return;
  const existingEntry: Record<string, unknown> =
    modelsMap[bareId] && typeof modelsMap[bareId] === "object" && !Array.isArray(modelsMap[bareId])
      ? { ...modelsMap[bareId] }
      : { name: bareId, reasoning: true };
  const existingVariants =
    existingEntry.variants && typeof existingEntry.variants === "object" && !Array.isArray(existingEntry.variants)
      ? { ...(existingEntry.variants as Record<string, unknown>) }
      : {};
  existingVariants[effort] = { reasoningEffort: effort };
  existingEntry.variants = existingVariants;
  modelsMap[bareId] = existingEntry;
}

function detectOpenCodeSettings(data: Record<string, unknown>): NativeTakeoverSettings | undefined { // 从 opencode.json 真实读回主模型、variant、协议与 small_model
  const detected: NativeTakeoverSettings = {};
  if (typeof data.model === "string" && data.model.trim().length > 0) {
    detected.primaryModel = stripPccPrefix(data.model);
  }
  const effort = normalizeDetectedEffort(data.variant);
  if (effort) detected.primaryEffort = effort;

  const providerMap =
    data.provider && typeof data.provider === "object" && !Array.isArray(data.provider)
      ? (data.provider as Record<string, unknown>)
      : {};
  const pccDef = providerMap.pcc && typeof providerMap.pcc === "object" ? (providerMap.pcc as Record<string, unknown>) : null;
  const activeModel = typeof data.model === "string" ? data.model : "";
  const activeProvKey = activeModel.includes("/") ? activeModel.slice(0, activeModel.indexOf("/")) : "";
  const activeDef =
    activeProvKey && providerMap[activeProvKey] && typeof providerMap[activeProvKey] === "object"
      ? (providerMap[activeProvKey] as Record<string, unknown>)
      : null;
  const proto = openCodeNpmToProtocol(pccDef?.npm) ?? openCodeNpmToProtocol(activeDef?.npm);
  if (proto) detected.protocol = proto;

  if (typeof data.small_model === "string" && data.small_model.trim().length > 0) {
    detected.roles = { small: { model: stripPccPrefix(data.small_model) } };
  }
  return hasAnyDetectedSettings(detected) ? detected : undefined;
}

function collectOpenCodeModelMagpieRefs(data: Record<string, unknown>, filePath: string): MagpieReference[] { // 扫描顶层 model/small_model 与 agents.*.model（兼容 agent.*）中的 magpie/* 引用
  const refs: MagpieReference[] = [];
  for (const key of ["model", "small_model"] as const) {
    const value = data[key];
    if (typeof value === "string" && isMagpieModelRef(value)) {
      refs.push({ dimension: "providers", filePath, location: key, value });
    }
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

function isOpenCodeActiveModelAcceptable(
  data: Record<string, unknown>,
  activeBaseUrl: string | undefined,
  modelMagpieRefs: readonly MagpieReference[],
): boolean { // 统一 inspect / verifyEffectiveConfig / resolveEffectiveProbes 对 OpenCode 顶层 model 的判定口径（支持 pcc/*、非 magpie 自定义模型与空目录缺失默认）
  if (modelMagpieRefs.length > 0 || isMagpieUrl(activeBaseUrl)) return false;
  if (typeof data.model !== "string" || data.model.trim().length === 0) return true; // 空目录接管不伪造默认模型时放行
  return data.model.startsWith("pcc/") || !isMagpieModelRef(data.model);
}

export class OpenCodeClientAdapter implements ClientAdapter { // OpenCode CLI 客户端适配器
  readonly targetId = "opencode" as const; // 目标 ID
  readonly displayName = "OpenCode"; // 展示名称
  readonly applicableDimensions: readonly TakeoverDimension[] = ["providers", "mcp"] as const; // 双维度适用

  constructor(private readonly paths: PathResolver) {} // 注入路径解析器

  getManagedFiles(_dimensions?: readonly TakeoverDimension[]): string[] { // 返回受管配置文件列表
    return [this.paths.opencodeConfigPath()]; // 单文件 ~/.config/opencode/opencode.json
  }

  private buildNextConfig( // 改动原因：按启用目录仅迁移有效 magpie/*（顶层 model/agents.*/agent.*）、停截断保自定义模型并仅在零剩余时删 provider.magpie（T02b-1）；影响范围：opencode.ts
    existing: Record<string, unknown> | null,
    dims: readonly TakeoverDimension[],
    ctx: TakeoverWriteContext,
  ): { nextConfig: Record<string, unknown>; warnings: string[] } { // 仅修改选中维度，确保单维接管不改动另一维度
    const next = clonePlainObject(existing);
    const mapping = buildCatalogMappingIndex(ctx); // 读取与计划指纹同源的 PCC 启用目录索引
    const warnings: string[] = mapping.orphanedMetadataModelIds.map((id) => `已忽略未在所属账号启用模型中的元数据: ${ctx.redactor.redactString(id)}`);
    let hasUnmigratedMagpie = false; // 标记是否仍存在未迁移的 magpie/* 引用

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
      const prevModels = prevPcc.models;
      const prevOptions =
        prevPcc.options && typeof prevPcc.options === "object" && !Array.isArray(prevPcc.options)
          ? { ...(prevPcc.options as Record<string, unknown>) }
          : {};

      const settings = extractTakeoverSettings(ctx);
      const requestedProtocol = normalizeProtocolInput(settings?.protocol, OPENCODE_ALLOWED_PROTOCOLS, "OpenCode");
      const primaryModelPatch = normalizeModelInput(settings?.primaryModel);
      const primaryEffortPatch = normalizeEffortInput(settings?.primaryEffort, OPENCODE_ALLOWED_EFFORTS, "OpenCode 主推理强度");
      const smallRole = settings?.roles?.small;
      const smallModelPatch = smallRole ? normalizeModelInput(smallRole.model) : ({ action: "keep" } as const);
      const smallEffortPatch = smallRole
        ? normalizeEffortInput(smallRole.effort, OPENCODE_ALLOWED_EFFORTS, "OpenCode small_model 推理强度")
        : ({ action: "keep" } as const);

      const baseCatalogModels: Record<string, Record<string, unknown>> | undefined = mapping.hasCatalog
        ? buildOpenCodeCatalogModels(mapping.models, prevModels)
        : prevModels && typeof prevModels === "object" && !Array.isArray(prevModels)
          ? ({ ...(prevModels as Record<string, Record<string, unknown>>) })
          : undefined;

      providerMap.pcc = {
        ...prevPcc,
        ...(requestedProtocol ? { npm: protocolToOpenCodeNpm(requestedProtocol) } : {}),
        options: {
          ...prevOptions,
          baseURL: `http://127.0.0.1:${ctx.activePort}/v1`,
          apiKey: ctx.useEnvRef ? `{env:${ctx.envVarName}}` : ctx.gatewayToken,
        },
        // 同源同步启用目录到 provider.pcc.models（空目录输出 {}，清理由 PCC 下线的旧模型）；未注入目录时保留原 models 表
        ...(baseCatalogModels !== undefined ? { models: baseCatalogModels } : {}),
      };

      // 仅改写 magpie/* 顶层活动 model；非 magpie 用户自定义模型原样保留，空目录不伪造 group/normal
      if (typeof next.model === "string") {
        if (isMagpieModelRef(next.model)) { // 仅处理 magpie/* 前缀
          const rw = rewriteMagpieRefWithCatalog(next.model, mapping, warnings, ctx.redactor); // 按目录决定迁移或保留并记录脱敏告警
          next.model = rw.value; // 写回结果
          if (rw.hasUnmigratedMagpie) hasUnmigratedMagpie = true; // 标记存在未迁移引用
        }
      } else if (!mapping.hasCatalog || mapping.validTargets.has("group/normal")) { // 缺失时仅在目录含 group/normal 或无目录回退时写入默认
        next.model = "pcc/group/normal"; // 写入默认路由别名
      } else if (mapping.models.length > 0) { // 目录非空时绑定首个可用启用模型
        next.model = `pcc/${mapping.models[0]!.id}`; // 绑定首个启用模型
      }
      next.model = reseatStalePccModelRef(next.model, mapping, warnings, ctx.redactor); // 当前默认模型已下线时跟随目录重绑

      // 显式提交 primaryModel 时覆写或清除顶层 model（保留未改动字段的既有逻辑）
      if (primaryModelPatch.action === "set") {
        next.model = ensurePccModelRef(primaryModelPatch.value);
      } else if (primaryModelPatch.action === "clear") {
        delete next.model;
      }

      if (typeof next.small_model === "string") { // OpenCode 小模型是独立生效指针，迁移与下线处理不得遗漏
        next.small_model = isMagpieModelRef(next.small_model)
          ? rewriteMagpieRefWithCatalog(next.small_model, mapping, warnings, ctx.redactor).value
          : reseatStalePccModelRef(next.small_model, mapping, warnings, ctx.redactor);
      }
      if (smallModelPatch.action === "set") {
        next.small_model = ensurePccModelRef(smallModelPatch.value);
      } else if (smallModelPatch.action === "clear") {
        delete next.small_model;
      }
      hasUnmigratedMagpie = (typeof next.small_model === "string" && isMagpieModelRef(next.small_model)) || hasUnmigratedMagpie;

      // 显式提交 primaryEffort 时写入顶层 variant，并确保对应模型在 provider.pcc.models[id].variants 中注册该档位
      if (primaryEffortPatch.action === "set") {
        next.variant = primaryEffortPatch.value;
        const activeModelForVariant = typeof next.model === "string" ? next.model : undefined;
        if (activeModelForVariant && activeModelForVariant.startsWith("pcc/")) {
          const modelsObj =
            (providerMap.pcc as Record<string, unknown>).models &&
            typeof (providerMap.pcc as Record<string, unknown>).models === "object" &&
            !Array.isArray((providerMap.pcc as Record<string, unknown>).models)
              ? ({ ...((providerMap.pcc as Record<string, unknown>).models as Record<string, Record<string, unknown>>) })
              : {};
          ensureOpenCodeModelVariant(modelsObj, activeModelForVariant, primaryEffortPatch.value);
          (providerMap.pcc as Record<string, unknown>).models = modelsObj;
        }
      } else if (primaryEffortPatch.action === "clear") {
        delete next.variant;
      }

      // OpenCode 原生无独立的 small_model_variant 顶层字段；为目标模型登记 variants 定义并显式提示边界
      if (smallEffortPatch.action === "set") {
        const targetSmall = typeof next.small_model === "string" ? next.small_model : undefined;
        if (targetSmall && targetSmall.startsWith("pcc/")) {
          const modelsObj =
            (providerMap.pcc as Record<string, unknown>).models &&
            typeof (providerMap.pcc as Record<string, unknown>).models === "object" &&
            !Array.isArray((providerMap.pcc as Record<string, unknown>).models)
              ? ({ ...((providerMap.pcc as Record<string, unknown>).models as Record<string, Record<string, unknown>>) })
              : {};
          ensureOpenCodeModelVariant(modelsObj, targetSmall, smallEffortPatch.value);
          (providerMap.pcc as Record<string, unknown>).models = modelsObj;
        }
        warnings.push(
          "OpenCode 原生不支持为 small_model 单独指定激活 variant（已在 provider.pcc.models.<id>.variants 登记档位定义），未写入无效顶层键",
        );
      }

      // 将 agents.*.model 与 agent.*.model 中有效 magpie/* 切换为 pcc/*，停用/无映射保留并告警，非 magpie 保留
      for (const containerKey of ["agents", "agent"] as const) {
        const container = next[containerKey];
        if (!container || typeof container !== "object" || Array.isArray(container)) continue;
        const clonedContainer: Record<string, unknown> = { ...(container as Record<string, unknown>) };
        for (const [agentName, entry] of Object.entries(clonedContainer)) {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
          const rec = { ...(entry as Record<string, unknown>) };
          if (typeof rec.model === "string") {
            if (isMagpieModelRef(rec.model)) { // 仅迁移 magpie/* 引用
              const rw = rewriteMagpieRefWithCatalog(rec.model, mapping, warnings, ctx.redactor); // 按启用目录改写或保留（告警脱敏）
              rec.model = rw.value; // 写回结果
              if (rw.hasUnmigratedMagpie) hasUnmigratedMagpie = true; // 标记仍有未迁移 Magpie 引用
            } else {
              rec.model = reseatStalePccModelRef(rec.model, mapping, warnings, ctx.redactor); // 下线 pcc/* 不留死链，其他自定义模型不动
            }
          }
          clonedContainer[agentName] = rec;
        }
        next[containerKey] = clonedContainer;
      }

      if (!hasUnmigratedMagpie) { // 仅当全部 magpie/* 引用零剩余时安全移除 provider.magpie
        delete providerMap.magpie; // 清理旧 Magpie provider 定义
      }
      next.provider = providerMap; // 写回 providerMap
    }

    if (dims.includes("mcp")) { // 2) 接管 mcp：写入 mcp.pcc 并移除旧 3425 项（严格独立于 providers 维度）
      const rawMcp = next.mcp;
      const mcpMap: Record<string, unknown> =
        rawMcp && typeof rawMcp === "object" && !Array.isArray(rawMcp)
          ? { ...(rawMcp as Record<string, unknown>) }
          : {};

      for (const [name, entry] of Object.entries(mcpMap)) {
        if (name === "pcc") continue;
        if (isLegacyMagpieMcpEntry(name, entry)) {
          delete mcpMap[name]; // 仅移除指向本地 Magpie 3425 或历史本地 Magpie 特征的条目，保留远端同名服务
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

    return { nextConfig: next, warnings: [...new Set(warnings)] }; // 返回新配置与去重后的保留项告警
  }

  async inspect(activePort: number, gatewayTokenEpoch: number, expectedGatewayToken?: string): Promise<TargetInspection> { // 只读探测 OpenCode 六态、Token 一致性与 Magpie 引用
    const filePath = this.paths.opencodeConfigPath();
    const files = await collectAnchors([filePath]);
    const readRes = await readJsonObjectSafe(filePath);
    const envMap = this.paths.getEnv();
    const magpieRefs: MagpieReference[] = [];
    const parseErrors: Array<{ filePath: string; message: string }> = [];
    const notes: string[] = [];
    let detectedSettings: NativeTakeoverSettings | undefined;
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
      detectedSettings = detectOpenCodeSettings(data); // 真实读回 OpenCode 主模型、variant、协议与 small_model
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

      const provTokenCheck = verifyGatewayBearerToken(pccApiKey || undefined, expectedGatewayToken, envMap);
      const provTokenOk = provTokenCheck.status === "matched" || provTokenCheck.status === "env_unset";
      if (pccDef && provTokenCheck.reason && (provTokenCheck.status === "env_unset" || provTokenCheck.status === "token_mismatch")) {
        notes.push(`providers: ${provTokenCheck.reason}`);
      }

      const providersValid =
        pccBaseUrl === `http://127.0.0.1:${activePort}/v1` &&
        provTokenOk &&
        isOpenCodeActiveModelAcceptable(data, activeBaseUrl, modelMagpieRefs);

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
            const mcpTokenCheck = verifyGatewayBearerToken(auth, expectedGatewayToken, envMap);
            if (mcpTokenCheck.status === "matched") {
              pccMcpValid = true;
            } else if (mcpTokenCheck.status === "env_unset") {
              pccMcpValid = true;
              if (mcpTokenCheck.reason) notes.push(`mcp: ${mcpTokenCheck.reason}`);
            } else if (mcpTokenCheck.reason) {
              notes.push(`mcp: ${mcpTokenCheck.reason}`);
            }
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

  async previewTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<PreviewTakeoverResult> {
    const filePath = this.paths.opencodeConfigPath();
    const preloaded = ctx.preloadedFiles ?? (await preloadManagedFiles([filePath])); // 单次预加载文件字节与锚点
    const readRes = await readJsonObjectSafe(filePath, preloaded);
    if (readRes.kind === "parse_error") {
      return { ok: true, allowed: false, code: "PARSE_ERROR", message: `OpenCode 配置语法错误: ${readRes.message}` };
    }
    const expectedFiles = await anchorsFromPreloaded([filePath], preloaded);
    const scopedRedactor = createPreviewScopedRedactor(ctx.redactor, [readRes.data]); // 将目标配置中未登记凭据纳入本次预览脱敏作用域（P1-2）
    const scopedCtx: TakeoverWriteContext = { ...ctx, redactor: scopedRedactor };
    const { nextConfig, warnings } = this.buildNextConfig(readRes.data, dims, scopedCtx); // 改动原因：同步计算新配置与保留项告警（T02b-1）；影响范围：opencode.ts
    const safeWarnings = [...new Set(warnings.map((w) => scopedRedactor.redactString(w)))];
    const nextText = `${JSON.stringify(nextConfig, null, 2)}\n`;
    return {
      ok: true,
      allowed: true,
      targetId: this.targetId,
      dimensions: [...dims],
      expectedFiles,
      files: [
        buildPreviewFileDiff({ // 改动原因：改用统一有界结构化 Diff 构造器输出完整 PreviewFileDiff DTO（T02b-1）；业务背景：满足 TC-006.3；影响范围：opencode.ts
          path: filePath, // OpenCode opencode.json 路径
          existed: readRes.kind === "ok", // 变更前是否存在
          willCreate: readRes.kind === "missing", // 本次是否新建
          beforeText: readRes.rawText, // 变更前文本
          afterText: nextText, // 变更后文本
          redactor: scopedRedactor, // 本次预览作用域共享脱敏器（含目标自带未登记凭据）
          dimension: dims.includes("providers") ? "providers" : "mcp", // 标注主要所属维度
        }),
      ],
      ...(safeWarnings.length > 0 ? { warnings: safeWarnings } : {}), // 改动原因：透传脱敏后的未迁移保留引用告警供预览展示（T02b-1）；影响范围：opencode.ts
    };
  }

  async applyTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<void> {
    const filePath = this.paths.opencodeConfigPath();
    const readRes = await readJsonObjectSafe(filePath, ctx.preloadedFiles);
    if (readRes.kind === "parse_error") throw new Error(`PARSE_ERROR: ${readRes.message}`);
    const { nextConfig } = this.buildNextConfig(readRes.data, dims, ctx); // 改动原因：解构新配置对象写入磁盘（T02b-1）；影响范围：opencode.ts
    const nextText = `${JSON.stringify(nextConfig, null, 2)}\n`;
    await writeManagedTargetFile({ targetId: this.targetId, filePath, fileIndex: 0, content: nextText, ctx });
  }

  async verifyEffectiveConfig(
    dims: TakeoverDimension[],
    activePort: number,
    gatewayToken?: string,
    ctx?: TakeoverWriteContext, // 改动原因：接收冻结写入上下文按同源目录放行合法保留项（T02b-1）；影响范围：opencode.ts
  ): Promise<{ ok: true } | { ok: false; reason: string }> { // 读回校验 OpenCode 双维配置及解析后凭据一致性（修复 S04）
    const filePath = this.paths.opencodeConfigPath();
    const readRes = await readJsonObjectSafe(filePath);
    if (readRes.kind !== "ok") return { ok: false, reason: "读回校验失败：OpenCode 配置不存在或语法损坏" };
    const data = readRes.data;
    const envMap = this.paths.getEnv(); // 读取注入环境用于解析 {env:PASEO_CC_GATEWAY_TOKEN}
    const mapping = buildCatalogMappingIndex(ctx); // 改动原因：按同源启用目录校验可放行的保留项（T02b-1）；影响范围：opencode.ts
    const isRetainedMagpieAllowed = (val: string): boolean => // 判定某 magpie/* 是否因无映射或组停用而合法保留
      mapping.hasCatalog && isMagpieModelRef(val) && !mapping.validTargets.has(val.slice("magpie/".length));

    if (dims.includes("providers")) {
      const providerMap = data.provider as Record<string, unknown> | undefined;
      const pcc = providerMap?.pcc as Record<string, unknown> | undefined;
      const opts = pcc?.options as Record<string, unknown> | undefined;
      const expectedBase = `http://127.0.0.1:${activePort}/v1`;
      if (!opts || opts.baseURL !== expectedBase || typeof opts.apiKey !== "string" || !opts.apiKey) {
        return { ok: false, reason: `读回校验失败：OpenCode provider.pcc.options 未生效指向 ${expectedBase}` };
      }
      const tokenCheck = verifyGatewayBearerToken(opts.apiKey, gatewayToken, envMap); // 常量时间校验 OpenCode {env:VAR} 或内联凭据（修复 S04）
      if (gatewayToken && !tokenCheck.ok) { // 严禁过期/不匹配 env 引用通过读回
        return { ok: false, reason: "读回校验失败：OpenCode provider.pcc.options.apiKey 解析结果与当前网关 Token 不匹配" };
      }
      const leftover = collectOpenCodeModelMagpieRefs(data, filePath).filter(
        (ref) => !isRetainedMagpieAllowed(ref.value), // 改动原因：放行已注入目录下无映射或停用的合法保留项，仍拦截未迁移有效项（T02b-1）；影响范围：opencode.ts
      );
      if (leftover.length > 0) {
        return { ok: false, reason: `读回校验失败：OpenCode 仍残留可迁移 magpie/* 模型引用 (${leftover[0]!.location})` };
      }
      const activeModel = typeof data.model === "string" ? data.model : "";
      const activeProviderKey = activeModel.includes("/") ? activeModel.slice(0, activeModel.indexOf("/")) : "";
      const activeProvObj =
        activeProviderKey && providerMap?.[activeProviderKey] && typeof providerMap[activeProviderKey] === "object"
          ? (providerMap[activeProviderKey] as Record<string, unknown>)
          : null;
      const activeProvOpts =
        activeProvObj?.options && typeof activeProvObj.options === "object"
          ? (activeProvObj.options as Record<string, unknown>)
          : null;
      const activeBaseUrl = typeof activeProvOpts?.baseURL === "string" ? activeProvOpts.baseURL : undefined;
      const topModelValid = // 改动原因：对齐 isOpenCodeActiveModelAcceptable 三口径（无 ctx 读回空目录合法省略的顶层 model 不再误判失败）
        isOpenCodeActiveModelAcceptable(data, activeBaseUrl, leftover) ||
        (typeof data.model === "string" && isRetainedMagpieAllowed(data.model));
      if (!topModelValid) {
        return { ok: false, reason: "读回校验失败：OpenCode 顶层 model 未切换至有效目标" };
      }
      const settings = extractTakeoverSettings(ctx);
      if (settings) { // 读回校验本次显式提交的 OpenCode 协议、主模型、variant/variants 与 small_model
        const reqProto = normalizeProtocolInput(settings.protocol, OPENCODE_ALLOWED_PROTOCOLS, "OpenCode");
        if (reqProto && pcc?.npm !== protocolToOpenCodeNpm(reqProto)) {
          return { ok: false, reason: `读回校验失败：OpenCode provider.pcc.npm=${String(pcc?.npm)} 与期望协议 ${reqProto} 不一致` };
        }
        const primaryModelPatch = normalizeModelInput(settings.primaryModel);
        if (primaryModelPatch.action === "set" && data.model !== ensurePccModelRef(primaryModelPatch.value)) {
          return { ok: false, reason: `读回校验失败：OpenCode 顶层 model=${String(data.model)} 与期望值不一致` };
        }
        if (primaryModelPatch.action === "clear" && data.model !== undefined) {
          return { ok: false, reason: "读回校验失败：OpenCode 顶层 model 未按要求清除" };
        }
        const primaryEffortPatch = normalizeEffortInput(settings.primaryEffort, OPENCODE_ALLOWED_EFFORTS, "OpenCode 主推理强度");
        if (primaryEffortPatch.action === "set") {
          if (data.variant !== primaryEffortPatch.value) {
            return { ok: false, reason: `读回校验失败：OpenCode variant=${String(data.variant)} 与期望值 ${primaryEffortPatch.value} 不一致` };
          }
          if (typeof data.model === "string" && data.model.startsWith("pcc/")) {
            const bareId = stripPccPrefix(data.model);
            const modelsMap = pcc?.models as Record<string, Record<string, unknown>> | undefined;
            const variantsMap = modelsMap?.[bareId]?.variants as Record<string, Record<string, unknown>> | undefined;
            if (variantsMap?.[primaryEffortPatch.value]?.reasoningEffort !== primaryEffortPatch.value) {
              return { ok: false, reason: `读回校验失败：OpenCode provider.pcc.models.${bareId}.variants.${primaryEffortPatch.value} 未正确落盘` };
            }
          }
        } else if (primaryEffortPatch.action === "clear" && data.variant !== undefined) {
          return { ok: false, reason: "读回校验失败：OpenCode variant 未按要求清除" };
        }
        const smallRole = settings.roles?.small;
        if (smallRole) {
          const smallModelPatch = normalizeModelInput(smallRole.model);
          if (smallModelPatch.action === "set" && data.small_model !== ensurePccModelRef(smallModelPatch.value)) {
            return { ok: false, reason: `读回校验失败：OpenCode small_model=${String(data.small_model)} 与期望值不一致` };
          }
          if (smallModelPatch.action === "clear" && data.small_model !== undefined) {
            return { ok: false, reason: "读回校验失败：OpenCode small_model 未按要求清除" };
          }
        }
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
      const mcpTokenCheck = verifyGatewayBearerToken(auth, gatewayToken, envMap); // 常量时间校验 OpenCode Bearer {env:VAR} 或内联 MCP 凭据（修复 S04）
      if (gatewayToken && !mcpTokenCheck.ok) { // 严禁不匹配凭据通过读回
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
    const filePath = this.paths.opencodeConfigPath();
    const modelMagpieRefs = collectOpenCodeModelMagpieRefs(data, filePath);
    const providerMap =
      data.provider && typeof data.provider === "object" && !Array.isArray(data.provider)
        ? (data.provider as Record<string, unknown>)
        : {};
    const pccProv = providerMap.pcc as Record<string, unknown> | undefined;
    const opts = pccProv?.options as Record<string, unknown> | undefined;
    const activeModel = typeof data.model === "string" ? data.model : "";
    const activeProviderKey = activeModel.includes("/") ? activeModel.slice(0, activeModel.indexOf("/")) : "";
    const activeProvObj =
      activeProviderKey && providerMap[activeProviderKey] && typeof providerMap[activeProviderKey] === "object"
        ? (providerMap[activeProviderKey] as Record<string, unknown>)
        : null;
    const activeProvOpts =
      activeProvObj?.options && typeof activeProvObj.options === "object"
        ? (activeProvObj.options as Record<string, unknown>)
        : null;
    const activeBaseUrl = typeof activeProvOpts?.baseURL === "string" ? activeProvOpts.baseURL : undefined;
    const provEndpointOk =
      opts?.baseURL === `http://127.0.0.1:${activePort}/v1` &&
      isOpenCodeActiveModelAcceptable(data, activeBaseUrl, modelMagpieRefs); // 与 inspect/verifyEffectiveConfig 统一口径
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
