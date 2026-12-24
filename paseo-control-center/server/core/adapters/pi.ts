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
  anchorsFromPreloaded,
  buildCatalogMappingIndex,
  buildPiCatalogModels, // 改动原因：接入同源启用目录索引以构建 pcc.models 与校验保留项（T02b-1）；业务背景：Pi 适配器增强；影响范围：pi.ts
  buildPreviewFileDiff, // 改动原因：接入有界结构化预览 Diff 构建器（T02b-1）；业务背景：满足 TC-006.3；影响范围：pi.ts
  clonePlainObject,
  collectAnchors,
  computeEffectiveFingerprint,
  createPreviewScopedRedactor, // 改动原因：预览作用域纳入 Pi 三文件自带未登记凭据（P1-2）；影响范围：pi.ts
  isLegacyMagpieMcpEntry,
  preloadManagedFiles,
  readJsonObjectSafe,
  resolveTokenFromConfigValue,
  rewriteMagpieRefWithCatalog, // 改动原因：按启用目录改写或保留 magpie/* 引用并收集告警（T02b-1）；业务背景：Pi 适配器增强；影响范围：pi.ts
  reseatStalePccModelRef, // 目录更新后重绑已下线的 pcc/* 默认与回退模型，避免保留死链
  verifyGatewayBearerToken,
  writeManagedTargetFile,
  type ClientAdapter,
  type EffectiveProbeDescriptor,
  type TakeoverWriteContext,
} from "./types"; // 引入适配器通用基线（含凭据解析与探测描述符，服务 S04/S12）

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
} from "./native-settings"; // 引入 Pi 原生模型/思考档位/协议规范化辅助函数

// 改动原因：实现 Pi (1.6.0+) 三文件适配器（providers 同事务同步 models.json + settings.json 活跃与回退模型，mcp 管 mcp.json）；业务背景：支持双文件 providers 接管、fallback 退场扫描与原生协议/主模型/defaultThinkingLevel 落盘和读回；影响范围：server/core/adapters/

const PI_ALLOWED_EFFORTS: readonly NativeEffortLevel[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]; // Pi 原生 ThinkingLevel（none 对应 off）
const PI_ALLOWED_PROTOCOLS: readonly NativeProtocol[] = ["openai_chat", "openai_responses", "anthropic_messages"];

function protocolToPiApi(protocol: NativeProtocol): string { // 标准协议映射至 Pi models.json providers.pcc.api
  if (protocol === "openai_responses") return "openai-responses";
  if (protocol === "anthropic_messages") return "anthropic-messages";
  return "openai-completions";
}

function piApiToProtocol(api: unknown): NativeProtocol | undefined { // Pi models.json api 反向映射至标准协议
  if (api === "openai-responses") return "openai_responses";
  if (api === "anthropic-messages") return "anthropic_messages";
  if (api === "openai-completions") return "openai_chat";
  return undefined;
}

function expectedPiBaseUrl(activePort: number, api: unknown): string { // Anthropic SDK 走 /v1/messages 或 /messages 均命中根路径，OpenAI 协议走 /v1
  return api === "anthropic-messages" ? `http://127.0.0.1:${activePort}` : `http://127.0.0.1:${activePort}/v1`;
}

function toPiThinkingLevel(effort: NativeEffortLevel): string { // Pi settings.json 使用 "off" 对应标准 "none"
  return effort === "none" ? "off" : effort;
}

function fromPiThinkingLevel(raw: unknown): NativeEffortLevel | undefined { // Pi settings.json defaultThinkingLevel 读回归一化
  if (typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "off") return "none";
  return normalizeDetectedEffort(lower);
}

function detectPiSettings(
  modelsData: Record<string, unknown> | null,
  settingsData: Record<string, unknown> | null,
): NativeTakeoverSettings | undefined { // 从 Pi models.json + settings.json 真实读回主模型、思考档位与协议
  const detected: NativeTakeoverSettings = {};
  if (settingsData) {
    if (typeof settingsData.defaultModel === "string" && settingsData.defaultModel.trim().length > 0) {
      detected.primaryModel = stripPccPrefix(settingsData.defaultModel);
    }
    const effort = fromPiThinkingLevel(settingsData.defaultThinkingLevel);
    if (effort) detected.primaryEffort = effort;
  }
  if (modelsData) {
    const providersObj =
      modelsData.providers && typeof modelsData.providers === "object" && !Array.isArray(modelsData.providers)
        ? (modelsData.providers as Record<string, unknown>)
        : {};
    const defaultProv = typeof settingsData?.defaultProvider === "string" ? settingsData.defaultProvider : "";
    const activeObj =
      defaultProv && providersObj[defaultProv] && typeof providersObj[defaultProv] === "object"
        ? (providersObj[defaultProv] as Record<string, unknown>)
        : null;
    const pccObj = providersObj.pcc && typeof providersObj.pcc === "object" ? (providersObj.pcc as Record<string, unknown>) : null;
    const proto = piApiToProtocol(pccObj?.api) ?? piApiToProtocol(activeObj?.api);
    if (proto) detected.protocol = proto;
  }
  return hasAnyDetectedSettings(detected) ? detected : undefined;
}

function collectMagpieRefsFromContainer( // 改动原因：统一扫描对象容器中的键/字符串/字符串数组/嵌套对象 magpie/* 引用，消除 jevRouter 与 compaction.modelOverrides 漏检（T02b-1）；影响范围：pi.ts
  container: unknown,
  filePath: string,
  prefix: string,
  refs: MagpieReference[],
): void {
  if (!container || typeof container !== "object" || Array.isArray(container)) return; // 非普通对象直接跳过
  for (const [k, v] of Object.entries(container as Record<string, unknown>)) { // 遍历容器内所有键值
    const loc = `${prefix}.${k}`; // 构造精确定位路径
    if (isMagpieModelRef(k)) { // 命中对象键 magpie/* 引用（如 jevRouter.options["magpie/group/simple"] 或 compaction.modelOverrides["magpie/group/compact"]）
      refs.push({ dimension: "providers", filePath, location: loc, value: k }); // 记录引用
    }
    if (typeof v === "string" && isMagpieModelRef(v)) { // 命中单值 magpie/* 引用
      refs.push({ dimension: "providers", filePath, location: loc, value: v }); // 记录引用
    } else if (Array.isArray(v)) { // 命中数组形如 jevRouter.options
      v.forEach((item, idx) => { // 逐项检测数组元素
        if (typeof item === "string" && isMagpieModelRef(item)) { // 命中数组元素 magpie/* 引用
          refs.push({ dimension: "providers", filePath, location: `${loc}[${idx}]`, value: item }); // 记录引用及下标
        }
      });
    } else if (v && typeof v === "object") { // 递归扫描嵌套映射（如 jevRouter.options）
      collectMagpieRefsFromContainer(v, filePath, loc, refs);
    }
  }
}

function collectPiSettingsMagpieRefs(settings: Record<string, unknown>, filePath: string): MagpieReference[] { // 扫描 Pi settings.json 中所有活跃、路由、压缩与回退模型对 magpie/* 的引用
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
  for (const key of ["fallback", "fallbackModels", "models", "enabledModels"] as const) { // 全面检查回退与新会话范围模型字段（兼容字符串与数组）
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
  collectMagpieRefsFromContainer(settings.jevRouter, filePath, "jevRouter", refs); // 改动原因：补充扫描 jevRouter.options/fallback 中的 magpie/* 引用（T02b-1）；影响范围：pi.ts
  const compaction =
    settings.compaction && typeof settings.compaction === "object" && !Array.isArray(settings.compaction)
      ? (settings.compaction as Record<string, unknown>)
      : null; // 改动原因：安全提取 compaction 配置节（T02b-1）；影响范围：pi.ts
  if (compaction) { // 改动原因：补充扫描 compaction.modelOverrides 中的 magpie/* 引用（T02b-1）；影响范围：pi.ts
    collectMagpieRefsFromContainer(compaction.modelOverrides, filePath, "compaction.modelOverrides", refs); // 收集压缩模型覆盖项中的 magpie/*
  }
  return refs; // 返回全部命中引用
}

function isPiDefaultSelectionAcceptable(settingsData: Record<string, unknown>): boolean { // 统一 inspect / verifyEffectiveConfig / resolveEffectiveProbes 对 Pi 默认 provider/model 的判定口径
  const defaultProvider = typeof settingsData.defaultProvider === "string" ? settingsData.defaultProvider : "";
  const defaultModel = typeof settingsData.defaultModel === "string" ? settingsData.defaultModel : "";
  if (defaultProvider === "pcc" || defaultModel.startsWith("pcc/")) return true;
  if (defaultProvider.length > 0 && defaultProvider.toLowerCase() !== "magpie" && !isMagpieModelRef(defaultModel)) {
    return true; // 非 magpie 用户自定义默认（如 openai/gpt-6.2-sol）
  }
  return !defaultProvider && !defaultModel; // 空目录接管不伪造默认指针时保持一致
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

  private buildNextModels( // 改动原因：同源启用目录生成 pcc.models（空目录严谨输出 []），且仅在零剩余 magpie/* 引用时移除 providers.magpie（T02b-1）；业务背景：03 v1.3 P1-04 契约；影响范围：pi.ts
    existing: Record<string, unknown> | null,
    ctx: TakeoverWriteContext,
    hasUnmigratedMagpie: boolean,
  ): Record<string, unknown> { // 构造接管后的 ~/.pi/agent/models.json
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

    const mapping = buildCatalogMappingIndex(ctx); // 读取与计划指纹同源的启用目录快照
    const modelsList = mapping.hasCatalog // 已注入目录时严格按目录生成（空目录 []，禁止伪造 group/normal）
      ? buildPiCatalogModels(mapping.models, prevPcc.models) // 映射启用模型并写入上下文窗口、最大输出与思考档位元数据
      : Array.isArray(prevPcc.models)
        ? prevPcc.models
        : Array.isArray(prevMagpie.models)
          ? prevMagpie.models
          : [{ id: "group/normal", name: "PCC Normal" }]; // 仅未注入目录时走受控兼容回退

    const settings = extractTakeoverSettings(ctx);
    const requestedProtocol = normalizeProtocolInput(settings?.protocol, PI_ALLOWED_PROTOCOLS, "Pi Agent");
    const effectiveApi = requestedProtocol
      ? protocolToPiApi(requestedProtocol)
      : typeof prevPcc.api === "string"
        ? prevPcc.api
        : typeof prevMagpie.api === "string"
          ? prevMagpie.api
          : "openai-completions";

    providers.pcc = {
      ...prevPcc,
      baseUrl: expectedPiBaseUrl(ctx.activePort, effectiveApi),
      api: effectiveApi,
      authHeader: true,
      apiKey: ctx.useEnvRef ? `\${${ctx.envVarName}}` : ctx.gatewayToken,
      models: modelsList, // 写入同源启用模型清单
    }; // 写入有效 PCC provider 配置
    if (!hasUnmigratedMagpie) { // 仅当 settings.json 中所有 magpie/* 与 defaultProvider="magpie" 均已零剩余时安全移除 providers.magpie
      delete providers.magpie; // 清理已完整迁移的旧 Magpie provider 定义
    }
    next.providers = providers; // 写回 providers
    return next;
  }

  private buildNextSettings( // 改动原因：按启用目录改写有效 magpie/*（覆盖 jevRouter 与 compaction.modelOverrides）、停截断保非 magpie 自定义模型与 defaultProvider 并返回告警（T02b-1）；影响范围：pi.ts
    existing: Record<string, unknown> | null,
    ctx: TakeoverWriteContext,
  ): { nextSettings: Record<string, unknown>; warnings: string[]; hasUnmigratedMagpie: boolean } { // 构造接管后的 ~/.pi/agent/settings.json（切换活跃与回退模型）
    const next = clonePlainObject(existing); // 复制原设置保留无关配置
    const mapping = buildCatalogMappingIndex(ctx); // 构建当前启用目录映射索引
    const warnings: string[] = mapping.orphanedMetadataModelIds.map((id) => `已忽略未在所属账号启用模型中的元数据: ${ctx.redactor.redactString(id)}`);
    let hasUnmigratedMagpie = false; // 标记是否仍有原样保留的 magpie/* 或 magpie 默认项

    const rewriteValue = (val: unknown): unknown => { // 递归改写字符串或数组中的 magpie/* 引用，绝不截断非 magpie 自定义模型
      if (typeof val === "string") { // 字符串引用处理
        if (isMagpieModelRef(val)) { // 仅对 magpie/* 前缀执行目录校验与改写
          const rw = rewriteMagpieRefWithCatalog(val, mapping, warnings, ctx.redactor); // 按目录决定切换或原样保留并记录脱敏告警
          if (rw.hasUnmigratedMagpie) hasUnmigratedMagpie = true; // 标记仍有未迁移引用
          return rw.value; // 返回改写或保留值
        }
        return reseatStalePccModelRef(val, mapping, warnings, ctx.redactor); // 仅重绑明确下线的 pcc/*，其他用户自定义模型原样保留
      }
      if (Array.isArray(val)) { // 数组逐项改写
        return val.map((item) => rewriteValue(item)); // 递归处理每个成员
      }
      return val; // 其他类型原样保留
    };

    if (typeof next.defaultModel === "string") { // 存在 defaultModel 时仅改写 magpie/* 或已下线 pcc/*，保留其他用户自定义模型
      if (isMagpieModelRef(next.defaultModel)) { // 仅改写 magpie/* 前缀
        const rewritten = String(rewriteValue(next.defaultModel)); // 按目录切换或原样保留
        const match = /^pcc\/([^:]+)(?::(?:off|minimal|low|medium|high|xhigh|max))?$/.exec(rewritten);
        next.defaultModel = match ? `${match[1]}${rewritten.slice(4 + match[1]!.length)}` : rewritten; // defaultModel 始终是裸 ID
      } else if (next.defaultModel.startsWith("pcc/")) {
        const reseated = String(reseatStalePccModelRef(next.defaultModel, mapping, warnings, ctx.redactor));
        const match = /^pcc\/([^:]+)(?::(?:off|minimal|low|medium|high|xhigh|max))?$/.exec(reseated);
        if (match) next.defaultModel = `${match[1]}${reseated.slice(4 + match[1]!.length)}`; // Pi defaultModel 是不含 provider 的裸 ID
      }
    } else if (!mapping.hasCatalog || mapping.validTargets.has("group/normal")) { // Missing 或未设时仅在目录存在有效映射或无目录回退时设默认
      next.defaultModel = "group/normal"; // Pi defaultModel 为裸 ID，provider 由 defaultProvider 给出
    } else if (mapping.models.length > 0) { // 目录非空但无 group/normal 时取首个启用模型
      next.defaultModel = mapping.models[0]!.id; // 绑定首个可用 PCC 模型
    }

    if (typeof next.defaultProvider === "string") { // 保留用户自定义 defaultProvider（如 openai），仅迁移 magpie
      if (next.defaultProvider.toLowerCase() === "magpie") { // 原默认指向 magpie 时决定是否迁移为 pcc
        if (typeof next.defaultModel === "string" && isMagpieModelRef(next.defaultModel)) { // 若 defaultModel 因停用/缺映射未能迁移则保留 defaultProvider
          hasUnmigratedMagpie = true; // 保持 magpie 标志防止误删 providers.magpie
        } else {
          next.defaultProvider = "pcc"; // 切换活动默认 provider 指向 pcc
        }
      } else if (
        typeof next.defaultModel === "string" && next.defaultModel.startsWith("pcc/") &&
        ["magpie", "pcc"].includes(next.defaultProvider.toLowerCase())
      ) { // 历史 PCC 误写的带前缀 defaultModel：先按真实目录迁移，再统一为裸 ID
        const reseated = String(reseatStalePccModelRef(next.defaultModel, mapping, warnings, ctx.redactor));
        const match = /^pcc\/([^:]+)(?::(?:off|minimal|low|medium|high|xhigh|max))?$/.exec(reseated);
        if (match) {
          next.defaultModel = `${match[1]}${reseated.slice(4 + match[1]!.length)}`;
          next.defaultProvider = "pcc";
        }
      }
    } else if (
      (typeof next.defaultModel === "string" && mapping.models.some((model) => next.defaultModel === model.id || (next.defaultModel as string).startsWith(`${model.id}:`))) ||
      !mapping.hasCatalog ||
      mapping.models.length > 0
    ) { // 原配置缺失 defaultProvider 且非空目录兜底场景才写入 pcc
      next.defaultProvider = "pcc"; // 补齐默认 provider 指针
    }

    for (const key of ["fallback", "fallbackModels", "models"] as const) { // 同步改写全部回退模型列表中的 magpie/...
      if (key in next) {
        next[key] = rewriteValue(next[key]); // 按目录切换或保留回退项
      }
    }

    if (Array.isArray(next.enabledModels)) { // Pi 的 Ctrl+P/新会话范围独立于 defaultModel，必须同步迁移且保留用户其他条目
      next.enabledModels = next.enabledModels.flatMap((raw) => {
        if (typeof raw !== "string") return [raw];
        const match = /^pcc\/([^:]+)(?::(?:off|minimal|low|medium|high|xhigh|max))?$/.exec(raw);
        if (!match) return [rewriteValue(raw)];
        const reseated = String(reseatStalePccModelRef(raw, mapping, warnings, ctx.redactor));
        const valid = /^pcc\/([^:]+)(?::(?:off|minimal|low|medium|high|xhigh|max))?$/.exec(reseated);
        return valid ? [reseated] : [raw]; // enabledModels 使用 pcc/model 完整引用，不能套用 defaultModel 的裸 ID 格式
      });
    }

    const rewriteContainer = (obj: Record<string, unknown>): Record<string, unknown> => { // 递归改写对象键与嵌套值中的有效 magpie/* 引用（如 jevRouter.options / compaction.modelOverrides）
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        const nextKey = isMagpieModelRef(k) ? String(rewriteValue(k)) : k;
        if (v && typeof v === "object" && !Array.isArray(v)) {
          out[nextKey] = rewriteContainer(v as Record<string, unknown>);
        } else {
          out[nextKey] = rewriteValue(v);
        }
      }
      return out;
    };

    if (next.jevRouter && typeof next.jevRouter === "object" && !Array.isArray(next.jevRouter)) { // 改动原因：支持迁移 jevRouter.options/fallback 中的有效 magpie/* 引用（T02b-1）；影响范围：pi.ts
      next.jevRouter = rewriteContainer(next.jevRouter as Record<string, unknown>); // 递归改写键与值
    }

    if (next.compaction && typeof next.compaction === "object" && !Array.isArray(next.compaction)) { // 改动原因：支持迁移 compaction.modelOverrides 中的有效 magpie/* 引用（T02b-1）；影响范围：pi.ts
      const nextCompaction: Record<string, unknown> = { ...(next.compaction as Record<string, unknown>) }; // 浅拷贝 compaction
      if (
        nextCompaction.modelOverrides &&
        typeof nextCompaction.modelOverrides === "object" &&
        !Array.isArray(nextCompaction.modelOverrides)
      ) {
        nextCompaction.modelOverrides = rewriteContainer(nextCompaction.modelOverrides as Record<string, unknown>); // 改写键与值并保留停用组与自定义模型
      }
      next.compaction = nextCompaction; // 写回 compaction
    }

    const settings = extractTakeoverSettings(ctx);
    if (settings) { // 仅按显式传入的原生设置执行增量覆盖或空串清除，未传入字段严格保留原配置
      normalizeProtocolInput(settings.protocol, PI_ALLOWED_PROTOCOLS, "Pi Agent");

      const modelPatch = normalizeModelInput(settings.primaryModel);
      if (modelPatch.action === "set") {
        next.defaultProvider = "pcc";
        next.defaultModel = stripPccPrefix(modelPatch.value); // Pi settings.json defaultModel 始终为不含 provider 前缀的裸 ID
      } else if (modelPatch.action === "clear") {
        delete next.defaultModel;
      }

      const effortPatch = normalizeEffortInput(settings.primaryEffort, PI_ALLOWED_EFFORTS, "Pi 主推理强度");
      if (effortPatch.action === "set") {
        next.defaultThinkingLevel = toPiThinkingLevel(effortPatch.value); // 标准 none -> Pi 原生 off
      } else if (effortPatch.action === "clear") {
        delete next.defaultThinkingLevel;
      }

      // 实测 Pi 1.11.0 settings-schema.d.ts 无独立 submodel / subagent 原生配置键，严禁虚构无效字段
      const submodelRole = settings.roles?.submodel;
      if (submodelRole && (submodelRole.model.trim().length > 0 || (submodelRole.effort && submodelRole.effort.trim().length > 0))) {
        warnings.push("Pi Agent 原生 settings.json 不支持独立子模型配置（roles.submodel），已跳过未写入无效键");
      }
    }

    return {
      nextSettings: next, // 返回新 settings.json 对象
      warnings: [...new Set(warnings)], // 去重返回保留项告警列表
      hasUnmigratedMagpie, // 返回是否仍有未迁移 Magpie 引用
    };
  }

  private buildNextMcp(existing: Record<string, unknown> | null, ctx: TakeoverWriteContext): Record<string, unknown> { // 构造接管后的 ~/.pi/agent/mcp.json
    const next = clonePlainObject(existing);
    const rawServers = next.mcpServers;
    const servers: Record<string, unknown> =
      rawServers && typeof rawServers === "object" && !Array.isArray(rawServers)
        ? { ...(rawServers as Record<string, unknown>) }
        : {};

    for (const [name, entry] of Object.entries(servers)) { // 仅移除指向本地 Magpie 3425 或历史本地 Magpie 特征的条目，保留远端同名服务
      if (name === "pcc") continue;
      if (isLegacyMagpieMcpEntry(name, entry)) {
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

  async inspect(activePort: number, gatewayTokenEpoch: number, expectedGatewayToken?: string): Promise<TargetInspection> { // 只读探测 Pi 三文件六态、活跃/回退模型、Token 一致性与 Magpie 引用
    const modelsPath = this.paths.piModelsPath();
    const settingsPath = this.paths.piSettingsPath();
    const mcpPath = this.paths.piMcpPath();
    const files = await collectAnchors([modelsPath, settingsPath, mcpPath]);
    const [modelsRes, settingsRes, mcpRes] = await Promise.all([
      readJsonObjectSafe(modelsPath),
      readJsonObjectSafe(settingsPath),
      readJsonObjectSafe(mcpPath),
    ]);
    const envMap = this.paths.getEnv();

    const magpieRefs: MagpieReference[] = [];
    const parseErrors: Array<{ filePath: string; message: string }> = [];
    const notes: string[] = [];
    let detectedSettings: NativeTakeoverSettings | undefined;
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
      const pccApiKey = typeof pccDef?.apiKey === "string" ? pccDef.apiKey : "";
      const provTokenCheck = verifyGatewayBearerToken(pccApiKey || undefined, expectedGatewayToken, envMap);
      const provTokenOk = provTokenCheck.status === "matched" || provTokenCheck.status === "env_unset";
      if (pccDef && provTokenCheck.reason && (provTokenCheck.status === "env_unset" || provTokenCheck.status === "token_mismatch")) {
        notes.push(`providers: ${provTokenCheck.reason}`);
      }
      const pccModelValid =
        pccDef !== null &&
        pccBaseUrl === expectedPiBaseUrl(activePort, pccDef.api) &&
        pccDef.authHeader === true &&
        provTokenOk;

      const settingsData = settingsRes.kind === "ok" ? settingsRes.data : {};
      detectedSettings = detectPiSettings(
        modelsRes.kind === "ok" ? modelsRes.data : null,
        settingsRes.kind === "ok" ? settingsRes.data : null,
      ); // 真实读回 Pi 主模型/defaultThinkingLevel/协议设置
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
      const defaultSelectionAcceptable =
        settingsRes.kind === "ok" && isPiDefaultSelectionAcceptable(settingsData) && !isMagpieUrl(activeBaseUrl);

      if (pccModelValid && defaultSelectionAcceptable && settingsMagpieRefs.length === 0) {
        providersStatus = "taken_over"; // models.json + settings.json 活跃、jevRouter/compaction 与回退全生效且无 magpie 残留
      } else if (pccDef !== null || defaultPointsToPcc || isPccLocalUrl(activeBaseUrl, activePort)) {
        providersStatus = "drifted"; // 存在 pcc 但端口/Token 偏离、未切活跃指针或仍残余 magpie fallback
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
          if (url === `http://127.0.0.1:${activePort}/mcp/pi` && auth.startsWith("Bearer ")) {
            const mcpTokenCheck = verifyGatewayBearerToken(auth, expectedGatewayToken, envMap);
            if (mcpTokenCheck.status === "matched") {
              pccValid = true;
            } else if (mcpTokenCheck.status === "env_unset") {
              pccValid = true;
              if (mcpTokenCheck.reason) notes.push(`mcp: ${mcpTokenCheck.reason}`);
            } else if (mcpTokenCheck.reason) {
              notes.push(`mcp: ${mcpTokenCheck.reason}`);
            }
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

  async previewTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<PreviewTakeoverResult> { // 只读预览 Pi 选中维度变更（providers 同包含双文件）
    const managedFiles = this.getManagedFiles(dims);
    const preloaded = ctx.preloadedFiles ?? (await preloadManagedFiles(managedFiles)); // 单次预加载文件字节与锚点
    const expectedFiles = await anchorsFromPreloaded(managedFiles, preloaded);
    const diffs: PreviewFileDiff[] = [];
    const warnings: string[] = []; // 改动原因：收集 providers 保留项告警并在允许预览返回时透传（T02b-1）；影响范围：pi.ts

    const modelsPath = this.paths.piModelsPath();
    const settingsPath = this.paths.piSettingsPath();
    const mcpPath = this.paths.piMcpPath();
    const [modelsRes, settingsRes] = dims.includes("providers")
      ? await Promise.all([readJsonObjectSafe(modelsPath, preloaded), readJsonObjectSafe(settingsPath, preloaded)])
      : [null, null];
    if (modelsRes?.kind === "parse_error") {
      return { ok: true, allowed: false, code: "PARSE_ERROR", message: `Pi models.json 语法错误: ${modelsRes.message}` };
    }
    if (settingsRes?.kind === "parse_error") {
      return { ok: true, allowed: false, code: "PARSE_ERROR", message: `Pi settings.json 语法错误: ${settingsRes.message}` };
    }
    const mcpRes = dims.includes("mcp") ? await readJsonObjectSafe(mcpPath, preloaded) : null;
    if (mcpRes?.kind === "parse_error") {
      return { ok: true, allowed: false, code: "PARSE_ERROR", message: `Pi mcp.json 语法错误: ${mcpRes.message}` };
    }

    const scopedRedactor = createPreviewScopedRedactor(ctx.redactor, [modelsRes?.data, settingsRes?.data, mcpRes?.data]); // 将 Pi 配置文件中自带未登记凭据纳入本次预览作用域脱敏器（P1-2）
    const scopedCtx: TakeoverWriteContext = { ...ctx, redactor: scopedRedactor };

    if (dims.includes("providers") && modelsRes && settingsRes) {
      const settingsPlan = this.buildNextSettings(settingsRes.data, scopedCtx); // 先算 settings 迁移结果以确定是否仍有未迁移 magpie/*
      warnings.push(...settingsPlan.warnings); // 收集保留项告警
      const nextModels = `${JSON.stringify(this.buildNextModels(modelsRes.data, scopedCtx, settingsPlan.hasUnmigratedMagpie), null, 2)}\n`;
      const nextSettings = `${JSON.stringify(settingsPlan.nextSettings, null, 2)}\n`;
      diffs.push(
        buildPreviewFileDiff({ // 改动原因：改用统一有界结构化 Diff 构造器输出 models.json 完整 DTO（T02b-1）；影响范围：pi.ts
          path: modelsPath, // Pi models.json 路径
          existed: modelsRes.kind === "ok", // 变更前是否存在
          willCreate: modelsRes.kind === "missing", // 本次是否新建
          beforeText: modelsRes.rawText, // 变更前文本
          afterText: nextModels, // 变更后文本
          redactor: scopedRedactor, // 共享预览作用域脱敏器
          dimension: "providers", // 标注所属 providers 维度
        }),
        buildPreviewFileDiff({ // 改动原因：改用统一有界结构化 Diff 构造器输出 settings.json 完整 DTO（T02b-1）；影响范围：pi.ts
          path: settingsPath, // Pi settings.json 路径
          existed: settingsRes.kind === "ok", // 变更前是否存在
          willCreate: settingsRes.kind === "missing", // 本次是否新建
          beforeText: settingsRes.rawText, // 变更前文本
          afterText: nextSettings, // 变更后文本
          redactor: scopedRedactor, // 共享预览作用域脱敏器
          dimension: "providers", // 标注所属 providers 维度
        }),
      );
    }

    if (dims.includes("mcp") && mcpRes) {
      const nextMcp = `${JSON.stringify(this.buildNextMcp(mcpRes.data, scopedCtx), null, 2)}\n`;
      diffs.push(
        buildPreviewFileDiff({ // 改动原因：改用统一有界结构化 Diff 构造器输出 mcp.json 完整 DTO（T02b-1）；影响范围：pi.ts
          path: mcpPath, // Pi mcp.json 路径
          existed: mcpRes.kind === "ok", // 变更前是否存在
          willCreate: mcpRes.kind === "missing", // 本次是否新建
          beforeText: mcpRes.rawText, // 变更前文本
          afterText: nextMcp, // 变更后文本
          redactor: scopedRedactor, // 共享预览作用域脱敏器
          dimension: "mcp", // 标注所属 mcp 维度
        }),
      );
    }

    const uniqueWarnings = [...new Set(warnings.map((w) => scopedRedactor.redactString(w)))]; // 去重并脱敏保留项告警
    return {
      ok: true,
      allowed: true,
      targetId: this.targetId,
      dimensions: [...dims],
      expectedFiles,
      files: diffs,
      ...(uniqueWarnings.length > 0 ? { warnings: uniqueWarnings } : {}), // 改动原因：透传未迁移保留引用告警供预览展示（T02b-1）；影响范围：pi.ts
    };
  }

  async applyTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<void> { // 逐文件原子写入 Pi 配置（序号 0: models.json, 1: settings.json, 2: mcp.json）
    let fileIndex = 0;

    if (dims.includes("providers")) {
      const modelsPath = this.paths.piModelsPath();
      const settingsPath = this.paths.piSettingsPath();
      const [modelsRes, settingsRes] = await Promise.all([
        readJsonObjectSafe(modelsPath, ctx.preloadedFiles),
        readJsonObjectSafe(settingsPath, ctx.preloadedFiles),
      ]);
      if (modelsRes.kind === "parse_error") throw new Error(`PARSE_ERROR: ${modelsRes.message}`);
      if (settingsRes.kind === "parse_error") throw new Error(`PARSE_ERROR: ${settingsRes.message}`);

      const settingsPlan = this.buildNextSettings(settingsRes.data, ctx); // 改动原因：先计算 settings 迁移结果以决定是否保留 providers.magpie（T02b-1）；影响范围：pi.ts
      await writeManagedTargetFile({
        targetId: this.targetId,
        filePath: modelsPath,
        fileIndex: fileIndex++,
        content: `${JSON.stringify(this.buildNextModels(modelsRes.data, ctx, settingsPlan.hasUnmigratedMagpie), null, 2)}\n`,
        ctx,
      });
      await writeManagedTargetFile({
        targetId: this.targetId,
        filePath: settingsPath,
        fileIndex: fileIndex++,
        content: `${JSON.stringify(settingsPlan.nextSettings, null, 2)}\n`,
        ctx,
      });
    }

    if (dims.includes("mcp")) {
      const mcpPath = this.paths.piMcpPath();
      const mcpRes = await readJsonObjectSafe(mcpPath, ctx.preloadedFiles);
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
    ctx?: TakeoverWriteContext, // 改动原因：接收冻结写入上下文按同源启用目录放行合法保留项（T02b-1）；影响范围：pi.ts
  ): Promise<{ ok: true } | { ok: false; reason: string }> { // 读回强语义校验 Pi models.json / settings.json / mcp.json 及解析后凭据一致性（修复 S04）
    const envMap = this.paths.getEnv(); // 读取注入环境用于解析 ${PASEO_CC_GATEWAY_TOKEN}
    const mapping = buildCatalogMappingIndex(ctx); // 改动原因：按同源目录校验合法保留项（T02b-1）；影响范围：pi.ts
    const isRetainedMagpieAllowed = (val: string): boolean => // 判定 magpie/* 是否属于无映射/停用合法保留
      mapping.hasCatalog && isMagpieModelRef(val) && !mapping.validTargets.has(val.slice("magpie/".length));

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
      const expectedBase = expectedPiBaseUrl(activePort, pcc?.api);
      if (!pcc || pcc.baseUrl !== expectedBase || pcc.authHeader !== true || typeof pcc.apiKey !== "string" || !pcc.apiKey) {
        return { ok: false, reason: `读回校验失败：Pi models.json providers.pcc 未生效指向 ${expectedBase}` };
      }
      const provTokenCheck = verifyGatewayBearerToken(pcc.apiKey, gatewayToken, envMap); // 常量时间校验 Pi providers 实际生效 Token（修复 S04）
      if (gatewayToken && !provTokenCheck.ok) { // 严禁过期或不匹配 env 引用通过读回
        return { ok: false, reason: "读回校验失败：Pi models.json providers.pcc.apiKey 解析结果与当前网关 Token 不匹配" };
      }
      const settingsMagpie = collectPiSettingsMagpieRefs(settingsRes.data, this.paths.piSettingsPath()).filter((ref) => { // 改动原因：放行同源目录下合法保留的停用/无映射项，仍拦截应迁移未迁移项（T02b-1）；影响范围：pi.ts
        if (ref.location === "defaultProvider") { // 若 defaultModel 为合法保留的 magpie/* 则放行 defaultProvider="magpie"
          return !(typeof settingsRes.data.defaultModel === "string" && isRetainedMagpieAllowed(settingsRes.data.defaultModel));
        }
        return !isRetainedMagpieAllowed(ref.value); // 非保留项一律报错
      });
      if (settingsMagpie.length > 0) {
        return { ok: false, reason: `读回校验失败：Pi settings.json 仍残留可迁移 magpie/* 引用 (${settingsMagpie[0]!.location})` };
      }
      const defaultModel = typeof settingsRes.data.defaultModel === "string" ? settingsRes.data.defaultModel : ""; // 提取默认模型
      const defaultValid = // 与 inspect / resolveEffectiveProbes 保持完全一致（支持 pcc/*、自定义默认、合法保留与空目录）
        isPiDefaultSelectionAcceptable(settingsRes.data) || isRetainedMagpieAllowed(defaultModel);
      if (!defaultValid) {
        return { ok: false, reason: "读回校验失败：Pi settings.json 活跃默认模型未指向有效目标" };
      }
      const settings = extractTakeoverSettings(ctx);
      if (settings) { // 读回校验本次显式提交的 Pi 原生协议、主模型与思考档位
        const reqProto = normalizeProtocolInput(settings.protocol, PI_ALLOWED_PROTOCOLS, "Pi Agent");
        if (reqProto && pcc.api !== protocolToPiApi(reqProto)) {
          return { ok: false, reason: `读回校验失败：Pi providers.pcc.api=${String(pcc.api)} 与期望协议 ${reqProto} 不一致` };
        }
        const modelPatch = normalizeModelInput(settings.primaryModel);
        if (modelPatch.action === "set") {
          const expectedBare = stripPccPrefix(modelPatch.value);
          if (settingsRes.data.defaultProvider !== "pcc" || settingsRes.data.defaultModel !== expectedBare) {
            return { ok: false, reason: `读回校验失败：Pi settings.json 默认模型未落盘为 pcc / ${expectedBare}` };
          }
        } else if (modelPatch.action === "clear" && settingsRes.data.defaultModel !== undefined) {
          return { ok: false, reason: "读回校验失败：Pi settings.json defaultModel 未按要求清除" };
        }
        const effortPatch = normalizeEffortInput(settings.primaryEffort, PI_ALLOWED_EFFORTS, "Pi 主推理强度");
        if (effortPatch.action === "set") {
          const expectedPiEffort = toPiThinkingLevel(effortPatch.value);
          if (settingsRes.data.defaultThinkingLevel !== expectedPiEffort) {
            return { ok: false, reason: `读回校验失败：Pi defaultThinkingLevel=${String(settingsRes.data.defaultThinkingLevel)} 与期望值 ${expectedPiEffort} 不一致` };
          }
        } else if (effortPatch.action === "clear" && settingsRes.data.defaultThinkingLevel !== undefined) {
          return { ok: false, reason: "读回校验失败：Pi defaultThinkingLevel 未按要求清除" };
        }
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
      const mcpTokenCheck = verifyGatewayBearerToken(auth, gatewayToken, envMap); // 常量时间校验 Pi MCP 实际生效 Token（修复 S04）
      if (gatewayToken && !mcpTokenCheck.ok) { // 严禁不匹配凭据通过读回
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
    const settingsMagpieRefs =
      settingsRes.kind === "ok" ? collectPiSettingsMagpieRefs(settingsRes.data, this.paths.piSettingsPath()) : [];
    const defaultProviderName =
      settingsRes.kind === "ok" && typeof settingsRes.data.defaultProvider === "string" ? settingsRes.data.defaultProvider : "";
    const activeProvObj =
      defaultProviderName && providers?.[defaultProviderName] && typeof providers[defaultProviderName] === "object"
        ? (providers[defaultProviderName] as Record<string, unknown>)
        : null;
    const activeBaseUrl = typeof activeProvObj?.baseUrl === "string" ? activeProvObj.baseUrl : undefined;
    const selectionAcceptable =
      settingsRes.kind === "ok" &&
      isPiDefaultSelectionAcceptable(settingsRes.data) &&
      settingsMagpieRefs.length === 0 &&
      !isMagpieUrl(activeBaseUrl); // 与 inspect / verifyEffectiveConfig 统一口径（含自定义 defaultProvider 与 jevRouter/compaction）
    const provEndpointOk =
      pccProv?.baseUrl === expectedPiBaseUrl(activePort, pccProv?.api) && pccProv?.authHeader === true && selectionAcceptable;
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
