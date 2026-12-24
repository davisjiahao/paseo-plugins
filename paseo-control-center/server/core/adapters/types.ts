import crypto from "node:crypto"; // 引入常量时间 Token 校验所需哈希与 timingSafeEqual
import fs from "node:fs/promises"; // 引入只读文件读取 API
import { isMagpieUrl } from "../../../shared/magpie-detect"; // 引入本机 Magpie 3425 端点判定
import type { ProviderModelMetadata } from "../../../shared/rpc"; // 引入逐模型元数据契约类型，用于目录快照透传上下文/推理能力
import type {
  DimensionStatus,
  FileVersionAnchor,
  MagpieReference,
  ManagedTargetId,
  PreviewFileDiff,
  PreviewSummaryItem,
  PreviewTakeoverResult,
  TakeoverDimension,
  TakeoverSettings,
  TargetInspection,
  TargetStatus,
} from "../../../shared/types"; // 引入 T0/T02 共享目标与结构化预览差异契约类型
import {
  type AtomicFsOptions,
  type PreloadedFileEntry,
  readFileAnchor,
  readPreloadedFile,
  sha256Buffer,
  writeFileAtomic,
} from "../atomic-fs"; // 引入原子写盘、锚点、单次预加载与哈希工具
import { buildUnifiedDiff } from "../diff"; // 改动原因：接入纯 TS 有界 LCS Unified Diff 引擎（03 §5.1）；影响范围：adapters/types.ts
import {
  ENV_REF_POINTER_KEYS,
  isEnvPlaceholderValue,
  isSafeEnvConfigKey,
  isSensitiveConfigKey,
  SAFE_HTTP_HEADER_NAMES,
  type Redactor,
} from "../redactor"; // 引入统一脱敏器与敏感键名判定（修复 S03 / P1-2）
import { redactTomlPair } from "../toml-redactor"; // 改动原因：接入原生 TOML 双侧共享保格式脱敏引擎（03 §5.2）；影响范围：adapters/types.ts

// 改动原因：冻结 ClientAdapter 统一接口与 7 适配器共用纯工具（只读 JSON 加载、六态聚合、有效指纹计算与脱敏差异生成）；业务背景：统一 7 目标语义并消除重复样板（03 §2.5/§4.2.1）；影响范围：server/core/adapters/、takeover-tx.ts、M4

export interface ProvidersCatalogGroupEntry { // 改动原因：定义供适配器与计划指纹共用的启用路由组只读摘要；影响范围：adapters/types.ts
  groupId: string; // 路由组 ID
  name: string; // 路由组名称
  modelAlias: string; // 对外统一模型别名
  members?: Array<{ accountId: string; upstreamModel: string }>; // 组成员用于推导跨账号能力交集；旧快照缺省视为未知而非空组
}

export interface ProvidersCatalogAccountEntry { // 改动原因：定义供适配器与计划指纹共用的启用账号模型只读摘要；影响范围：adapters/types.ts
  accountId: string; // 账号 ID
  label: string; // 账号名称
  protocol: string; // 上游协议
  models: string[]; // 声明支持的模型 ID 列表
  modelMetadata?: ProviderModelMetadata[]; // 可选逐模型元数据（上下文窗口、最大输出、推理/图像能力）
}

export interface ProvidersCatalogSnapshot { // 改动原因：定义接管与预览共享的只读 PCC 启用目录快照；影响范围：adapters/types.ts、takeover-tx.ts
  groups: ProvidersCatalogGroupEntry[]; // 已启用路由组列表
  accounts: ProvidersCatalogAccountEntry[]; // 已启用且具备有效凭据的账号列表
}

export interface TakeoverWriteContext { // 预览与落盘接管共享的上下文参数
  settings?: TakeoverSettings;
  mcpServerIds?: string[];
  mcpCatalogDigest?: string;
  activePort: number; // 当前 PCC 本地数据面活跃监听端口
  gatewayToken: string; // 当前本地网关 Bearer Token（仅用于原生兼容字段落盘）
  gatewayTokenEpoch: number; // 当前本地网关 Token 纪元
  useEnvRef: boolean; // 当前环境是否已配置 PASEO_CC_GATEWAY_TOKEN（决定优先原生 env 引用或局部 Token fallback）
  envVarName: string; // 原生 env 变量名（PASEO_CC_GATEWAY_TOKEN）
  redactor: Redactor; // 脱敏器（用于脱敏预览 Diff 与错误提示）
  opId?: string; // 事务操作 ID（用于故障注入与观测追踪）
  fsOptions: AtomicFsOptions; // 原子写、沙箱守卫与故障注入配置
  getProvidersCatalog?: () => ProvidersCatalogSnapshot; // 改动原因：可选注入冻结后的只读 PCC 启用目录快照（未注入时走受控无目录回退）；影响范围：adapters/types.ts、claude/pi/opencode.ts
  preloadedFiles?: ReadonlyMap<string, PreloadedFileEntry>; // 可选事务级单次预加载文件字节映射，保证 preview/apply/snapshot 同源零二次读分叉
}

export interface CatalogModelEntry { // 改动原因：统一输出至客户端可选列表的 PCC 启用模型条目；影响范围：adapters/types.ts、claude.ts、pi.ts
  id: string; // 模型 ID 或路由组别名
  name: string; // 展示名称
  modelMetadata?: ProviderModelMetadata; // 跨启用账号合并后的模型元数据（字段均取首个非空值）
}

export interface CatalogMappingIndex { // 改动原因：收口目录查询索引，消除 claude/pi/opencode 间重复目录匹配逻辑；影响范围：adapters/types.ts
  hasCatalog: boolean; // 是否已注入真实启用目录（false 仅限未注入的离线测试）
  validTargets: Set<string>; // 允许直接映射为 pcc/<target> 的目标集合
  models: CatalogModelEntry[]; // 供 pcc.models 与 modelPicker 同步的去重启用模型清单
  orphanedMetadataModelIds: string[]; // 元数据未匹配账号声明模型的 ID，供预览告警而非静默串用同名模型能力
}

// 过滤对象中 undefined 字段，避免展开时覆盖先前账号已提供的有效元数据值
function definedFields<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

export function buildCatalogMappingIndex(ctx?: Pick<TakeoverWriteContext, "getProvidersCatalog">): CatalogMappingIndex { // 改动原因：从冻结目录快照提取唯一去重映射集与展示模型清单；影响范围：adapters/types.ts
  if (!ctx?.getProvidersCatalog) {
    return { hasCatalog: false, validTargets: new Set<string>(), models: [], orphanedMetadataModelIds: [] }; // 未注入目录时标记为受控无目录回退模式
  }
  const catalog = ctx.getProvidersCatalog(); // 读取当前冻结的只读 PCC 启用目录
  const validTargets = new Set<string>(); // 记录全部合法目标标识（路由组 alias/name + 启用账号声明模型）
  const models: CatalogModelEntry[] = []; // 收集去重后的可选模型条目
  const seenModelIds = new Set<string>(); // 保证输出模型 ID 唯一
  // 预聚合全部启用账号的 modelMetadata：同一模型在多个账号出现时字段级互补（首个非空值优先）
  const metadataByModelId = new Map<string, ProviderModelMetadata>();
  const accountById = new Map(catalog.accounts.map((account) => [account.accountId, account]));
  const orphanedMetadataModelIds: string[] = [];
  for (const account of catalog.accounts) { // 遍历启用账号收集逐模型元数据
    const declaredModels = new Set(account.models);
    for (const meta of account.modelMetadata ?? []) { // 仅处理有明确模型 ID 的元数据项
      if (!meta || typeof meta.id !== "string" || !meta.id) continue; // 跳过非法空 ID
      if (!declaredModels.has(meta.id)) { // 元数据必须与同账号已启用模型匹配，禁止借用其他账号同名模型能力
        orphanedMetadataModelIds.push(meta.id);
        continue;
      }
      const prev = metadataByModelId.get(meta.id);
      const merged: ProviderModelMetadata = { ...definedFields(meta), ...prev, id: meta.id }; // 首个已提供非空字段优先，后续账号仅补缺
      const prevCaps = prev?.capabilities;
      if (prevCaps || meta.capabilities) { // capabilities 子字段也需跨账号互补合并（同样首个非空优先）
        merged.capabilities = { ...definedFields(meta.capabilities ?? {}), ...prevCaps };
      }
      metadataByModelId.set(meta.id, merged); // 写回合并结果
    }
  }
  const pushModel = (id: string, name: string): void => {
    const meta = metadataByModelId.get(id); // 查找合并后的元数据
    models.push(meta ? { id, name, modelMetadata: meta } : { id, name }); // 同步到客户端模型列表
  };

  for (const group of catalog.groups) { // 优先登记启用路由组
    if (group.modelAlias) {
      validTargets.add(group.modelAlias); // 路由组别名可直接路由
      if (!seenModelIds.has(group.modelAlias)) {
        seenModelIds.add(group.modelAlias);
        // 路由组按全部成员求能力交集；任一成员显式不支持推理/图像/工具时不得开放给组
        const memberMetas = group.members?.map((member) => {
          const account = accountById.get(member.accountId);
          return account?.models.includes(member.upstreamModel)
            ? account.modelMetadata?.find((meta) => meta.id === member.upstreamModel)
            : undefined;
        });
        if (!memberMetas || memberMetas.length === 0) { // 旧快照无成员信息时全部能力未知，不能由空数组 every() 推出 true
          pushModel(group.modelAlias, group.name || group.modelAlias);
          continue;
        }
        const groupMeta: ProviderModelMetadata = { id: group.modelAlias };
        const caps: NonNullable<ProviderModelMetadata["capabilities"]> = {};
        const contextValues = memberMetas.map((meta) => meta?.contextWindow ?? meta?.maxInputTokens).filter(isPositiveInt);
        const outputValues = memberMetas.map((meta) => meta?.maxOutputTokens).filter(isPositiveInt);
        if (contextValues.length > 0) groupMeta.contextWindow = Math.min(...contextValues);
        if (outputValues.length > 0) groupMeta.maxOutputTokens = Math.min(...outputValues);
        for (const key of ["imageInput", "reasoning", "toolCalling"] as const) {
          const values = memberMetas.map((meta) => meta?.capabilities?.[key]);
          if (values.some((value) => value === false)) caps[key] = false;
          else if (values.every((value) => value === true)) caps[key] = true;
        }
        const knownEfforts = memberMetas.map((meta) => meta?.capabilities?.reasoningEfforts).filter((value) => value !== undefined);
        // 任一成员缺档时不将其他成员的档位推给整组。显式禁用始终优先。
        if (caps.reasoning === false || knownEfforts.some((levels) => levels.length === 0)) {
          caps.reasoningEfforts = [];
        } else if (knownEfforts.length === memberMetas.length) {
          const efforts = [...new Set(knownEfforts.flat())].filter((effort) => knownEfforts.every((levels) => levels.includes(effort)));
          caps.reasoningEfforts = efforts;
          if (efforts.length === 0) caps.reasoning = false;
        }
        if (Object.keys(caps).length > 0) groupMeta.capabilities = caps;
        models.push(Object.keys(groupMeta).length > 1 || groupMeta.capabilities ? { id: group.modelAlias, name: group.name || group.modelAlias, modelMetadata: groupMeta } : { id: group.modelAlias, name: group.name || group.modelAlias });
      }
    }
    if (group.name) {
      validTargets.add(group.name); // 兼容按路由组名称引用
    }
  }

  for (const account of catalog.accounts) { // 追加启用且具备有效凭据账号的声明模型
    for (const modelId of account.models) {
      if (!modelId) continue;
      validTargets.add(modelId); // 账号声明模型可直接路由
      if (!seenModelIds.has(modelId)) {
        seenModelIds.add(modelId);
        pushModel(modelId, modelId);
      }
    }
  }

  return { hasCatalog: true, validTargets, models, orphanedMetadataModelIds: [...new Set(orphanedMetadataModelIds)] }; // 返回完整只读目录索引
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function indexPrevModelsById(prevModels: unknown): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>(); // 按模型 ID 索引旧配置，仅在缺少新元数据时继承已有数值
  if (!Array.isArray(prevModels)) return map; // 非数组直接返回空索引
  for (const item of prevModels) { // 仅接受含非空字符串 id 的对象项
    if (item && typeof item === "object" && !Array.isArray(item) && typeof (item as Record<string, unknown>).id === "string") {
      map.set((item as Record<string, unknown>).id as string, item as Record<string, unknown>);
    }
  }
  return map;
}

function resolveCatalogReasoning(
  meta: ProviderModelMetadata | undefined,
  prevReasoning: unknown,
): boolean {
  // 推理开关与实际档位分开：未知不能默认开启，OpenCode 缺 variants 时还会自动派生 low/medium/high。
  if (meta?.capabilities?.reasoning === false) return false; // 用户在 PCC 手动关闭推理
  if (meta?.capabilities?.reasoningEfforts && meta.capabilities.reasoningEfforts.length === 0) return false; // 明确无可选档位时不可伪造变体
  if (meta?.capabilities?.reasoning === true) return true; // 用户在 PCC 显式开启推理
  if (meta?.capabilities?.reasoningEfforts && meta.capabilities.reasoningEfforts.length > 0) return true; // 有实际档位即为推理模型
  if (typeof prevReasoning === "boolean") return prevReasoning; // 无显式声明时沿用已有配置中的布尔值
  return false; // 未声明能力时保持关闭，不能凭协议猜测模型支持推理
}

function resolveCatalogInputModalities(
  meta: ProviderModelMetadata | undefined,
  fallback?: unknown,
): string[] | undefined {
  const raw = meta?.capabilities?.inputModalities; // PCC 声明的输入模态列表
  if (Array.isArray(raw)) {
    if (raw.includes("image")) return ["text", "image"];
    if (raw.includes("text")) return ["text"];
    return undefined; // 仅音频/视频/PDF 不可伪造为文本或图像聊天模型
  }
  if (meta?.capabilities?.imageInput === true) return ["text", "image"]; // 显式支持图片输入
  if (meta?.capabilities?.imageInput === false) return ["text"]; // 显式不支持图片输入
  if (Array.isArray(fallback) && fallback.every((m) => m === "text" || m === "image") && fallback.includes("text")) {
    return [...fallback]; // 沿用旧配置合法模态
  }
  return undefined; // 未声明时不伪造模态字段
}

const CATALOG_EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const PI_EFFORT_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function resolveCatalogEfforts(meta: ProviderModelMetadata | undefined, prev: Record<string, unknown> | undefined): string[] {
  if (meta?.capabilities?.reasoning === false) return [];
  if (meta?.capabilities?.reasoningEfforts) {
    return CATALOG_EFFORT_ORDER.filter((level) => meta.capabilities?.reasoningEfforts?.includes(level)); // 统一由弱到强，不能沿用乱序上游数组
  }
  const prevVariants = prev?.variants;
  if (prevVariants && typeof prevVariants === "object" && !Array.isArray(prevVariants)) {
    return CATALOG_EFFORT_ORDER.filter((level) => {
      const variant = (prevVariants as Record<string, unknown>)[level];
      return Boolean(variant) && typeof variant === "object" && !Array.isArray(variant)
        && (variant as Record<string, unknown>).reasoningEffort === level;
    });
  }
  const prevLevels = prev?.thinkingLevelMap;
  if (prevLevels && typeof prevLevels === "object" && !Array.isArray(prevLevels)) {
    return CATALOG_EFFORT_ORDER.filter((level) => {
      const piLevel = level === "none" ? "off" : level;
      return (prevLevels as Record<string, unknown>)[piLevel] === level;
    });
  }
  return [];
}

function capOutputToContext(context: number | undefined, output: number | undefined): number | undefined {
  return context !== undefined && output !== undefined ? Math.min(context, output) : output; // 与 Magpie OutputWithin 一致，非法 output>window 不能原样下发
}

export function buildPiCatalogModels( // 改动原因：将 PCC 目录元数据映射为 Pi models.json 字段（reasoning/contextWindow/maxTokens/thinkingLevelMap），替代原先只写 id/name 的实现
  models: CatalogModelEntry[],
  prevModels: unknown,
): Array<Record<string, unknown>> {
  const prevById = indexPrevModelsById(prevModels); // 旧模型索引，用于继承已有上下文/输出上限与名称
  return models.map((m) => {
    const meta = m.modelMetadata; // 合并后的模型元数据
    const prev = prevById.get(m.id); // 同名旧模型条目
    const ctx = isPositiveInt(meta?.contextWindow)
      ? meta.contextWindow
      : isPositiveInt(meta?.maxInputTokens)
        ? meta.maxInputTokens
        : isPositiveInt(prev?.contextWindow)
          ? prev.contextWindow
          : undefined;
    const out = isPositiveInt(meta?.maxOutputTokens)
      ? meta.maxOutputTokens
      : isPositiveInt(prev?.maxTokens)
        ? prev.maxTokens
        : undefined;
    const reasoning = resolveCatalogReasoning(meta, prev?.reasoning); // 解析推理能力布尔值
    const input = resolveCatalogInputModalities(meta, prev?.input); // 解析文本/图像输入模态
    const efforts = resolveCatalogEfforts(meta, prev);
    const thinkingLevelMap = reasoning && efforts.length > 0
      ? Object.fromEntries(PI_EFFORT_ORDER.map((level) => {
          const effort = level === "off" ? "none" : level;
          return [level, efforts.includes(effort) ? effort : null]; // 缺档必须显式 null，Pi 对省略档位会默认开放
        }))
      : undefined;
    const prevCompat =
      prev?.compat && typeof prev.compat === "object" && !Array.isArray(prev.compat)
        ? (prev.compat as Record<string, unknown>)
        : undefined;
    return {
      ...prev, // 保留用户在同一 PCC 模型条目上自定义的 api/baseUrl/cost/promptCache/headers 等字段
      ...(ctx !== undefined ? { contextWindow: ctx } : {}), // 仅在有真实/既有值时写出，避免伪造错误窗口
      ...(capOutputToContext(ctx, out) !== undefined ? { maxTokens: capOutputToContext(ctx, out) } : {}),
      id: m.id,
      name: meta?.displayName || (typeof prev?.name === "string" && prev.name ? prev.name : m.name),
      input, // undefined 在 JSON 序列化时移除旧伪造模态；有真实声明时覆盖为最新能力
      reasoning,
      thinkingLevelMap, // 未知或无档位时清理旧映射，不能留下先前同步产生的非法 xhigh
      compat: { ...prevCompat, supportsReasoningEffort: reasoning && efforts.length > 0 },
    };
  });
}

export function reseatStalePccModelRef(
  value: unknown,
  mapping: CatalogMappingIndex,
  warnings: string[],
  redactor: Redactor,
): unknown {
  if (typeof value !== "string" || !value.startsWith("pcc/")) return value;
  const match = /^(pcc\/[^:]+)(?::(?:off|minimal|low|medium|high|xhigh|max))?$/.exec(value);
  if (!match || !mapping.hasCatalog || mapping.validTargets.has(match[1]!.slice(4))) return value;
  const replacement = mapping.validTargets.has("group/normal") ? "group/normal" : mapping.models[0]?.id;
  if (!replacement) {
    warnings.push(`已下线模型 ${redactor.redactString(value)} 暂无可用替代，请重新选择模型`);
    return value; // 空目录不猜测替代目标，显式告警由用户处理
  }
  const suffix = value.slice(match[1]!.length);
  warnings.push(`已将下线模型 ${redactor.redactString(value)} 重绑到 pcc/${replacement}${suffix}`);
  return `pcc/${replacement}${suffix}`;
}

export function buildOpenCodeCatalogModels( // 改动原因：同步 PCC 启用目录到 OpenCode provider.pcc.models，写出 limit/context/output、reasoning 与显式 variants
  models: CatalogModelEntry[],
  prevModels: unknown,
): Record<string, Record<string, unknown>> {
  const prevMap: Record<string, Record<string, unknown>> =
    prevModels && typeof prevModels === "object" && !Array.isArray(prevModels)
      ? (prevModels as Record<string, Record<string, unknown>>)
      : {};
  const next: Record<string, Record<string, unknown>> = {}; // 目标 models map（仅保留当前 PCC 启用模型）
  for (const m of models) {
    const meta = m.modelMetadata; // 合并后的模型元数据
    const prev = prevMap[m.id]; // 同名旧模型配置（兼容继承手写值）
    const prevLimit =
      prev?.limit && typeof prev.limit === "object" && !Array.isArray(prev.limit)
        ? (prev.limit as Record<string, unknown>)
        : {};
    const ctx = isPositiveInt(meta?.contextWindow)
      ? meta.contextWindow
      : isPositiveInt(meta?.maxInputTokens)
        ? meta.maxInputTokens
        : isPositiveInt(prevLimit.context)
          ? prevLimit.context
          : undefined;
    const out = isPositiveInt(meta?.maxOutputTokens)
      ? meta.maxOutputTokens
      : isPositiveInt(prevLimit.output)
        ? prevLimit.output
        : undefined;
    const reasoning = resolveCatalogReasoning(meta, prev?.reasoning); // 解析推理能力
    const prevModalities = prev?.modalities && typeof prev.modalities === "object" && !Array.isArray(prev.modalities)
      ? prev.modalities as Record<string, unknown>
      : undefined;
    const modalitiesInput = resolveCatalogInputModalities(meta, prevModalities?.input);
    const modalitiesOutput = meta?.capabilities?.outputModalities ?? (Array.isArray(prevModalities?.output) ? prevModalities.output : undefined);
    const limit: Record<string, number> = {
      ...(ctx !== undefined ? { context: ctx } : {}),
      ...(capOutputToContext(ctx, out) !== undefined ? { output: capOutputToContext(ctx, out) } : {}),
    };
    const efforts = resolveCatalogEfforts(meta, prev);
    const hasImageInput = modalitiesInput?.includes("image") === true;
    next[m.id] = {
      ...prev, // 保留同一 PCC 模型的用户自定义选项，不被目录同步静默重置
      ...(Object.keys(limit).length > 0 ? { limit } : {}),
      name: meta?.displayName || (typeof prev?.name === "string" && prev.name ? prev.name : m.name),
      reasoning, // 保留 reasoning 布尔兼容字段
      variants: Object.fromEntries(efforts.map((effort) => [effort, { reasoningEffort: effort }])), // 实际档位弱到强；{} 防止 OpenCode 2 自动补档
      tool_call: meta?.capabilities?.toolCalling ?? (typeof prev?.tool_call === "boolean" ? prev.tool_call : true),
      modalities: modalitiesInput || modalitiesOutput
        ? { input: modalitiesInput, output: modalitiesOutput }
        : undefined, // 无可靠声明时移除先前同步伪造的 modalities
      attachment: hasImageInput ? true : undefined,
    };
  }
  return next;
}

export function rewriteMagpieRefWithCatalog( // 改动原因：统一按启用目录改写 magpie/* 引用并在无映射/停用时原样保留并产生告警（含可选脱敏）；影响范围：adapters/types.ts、pi.ts、opencode.ts
  rawRef: string,
  mapping: CatalogMappingIndex,
  warnings: string[],
  redactor?: Redactor,
): { value: string; hasUnmigratedMagpie: boolean } {
  const target = rawRef.slice("magpie/".length); // 剥离 magpie/ 前缀取得目标模型名
  if (!mapping.hasCatalog || mapping.validTargets.has(target)) { // 未注入目录走受控回退，已注入目录必须存在真实有效映射
    return { value: `pcc/${target}`, hasUnmigratedMagpie: false }; // 安全切换为 pcc/<target>
  }
  const safeRef = redactor ? redactor.redactString(rawRef) : rawRef;
  warnings.push(`未在 PCC 启用目录找到映射或目标组已停用，已原样保留引用: ${safeRef}`); // 记录脱敏提示供预览展示
  return { value: rawRef, hasUnmigratedMagpie: true }; // 原样保留避免产生死链并阻断误删旧 provider
}

export interface EffectiveProbeDescriptor { // 目标实际配置解析出的退场/连通性探测描述符（服务 S04 与 S12）
  dimension: TakeoverDimension; // 探测所属维度（providers 或 mcp）
  endpointPath: string; // 目标应访问的本地网关路径（如 /v1/models 或 /mcp/<target>）
  method: "GET" | "POST"; // 探测 HTTP 方法
  body?: string; // 可选 JSON-RPC 请求体（MCP initialize/ping 探测使用）
  token: string; // 按目标真实解析规则提取出的实际 Bearer Token（空串表示缺失）
  source: "env" | "inline" | "none"; // 凭据来源（环境变量引用、静态内联或无）
  envVar?: string; // 若为 env 来源，记录引用的环境变量名
  reason?: string; // 若无法解析出有效端点或凭据，说明阻断原因
}

export interface ClientAdapter { // 6 个受管客户端适配器统一契约（03 §4.2.1）
  readonly targetId: ManagedTargetId; // 受管目标 ID
  readonly displayName: string; // 面向 UI 展示名称
  readonly applicableDimensions: readonly TakeoverDimension[]; // 该目标适用接管维度（paseo:["providers"], 其余双维）
  getManagedFiles(dimensions?: readonly TakeoverDimension[]): string[]; // 返回指定维度（或全部）涉及的目标配置文件绝对路径列表
  inspect(activePort: number, gatewayTokenEpoch: number, expectedGatewayToken?: string): Promise<TargetInspection>; // 只读探测六态、有效配置指纹、Token 一致性与 Magpie 引用（零写盘）
  previewTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<PreviewTakeoverResult>; // 只读生成预期文件锚点与脱敏 Diff（零写盘）
  applyTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<void>; // 按最小有效写入集逐文件原子落盘
  verifyEffectiveConfig(
    dims: TakeoverDimension[],
    activePort: number,
    gatewayToken?: string,
    ctx?: TakeoverWriteContext, // 改动原因：可选传入冻结写入上下文，使读回校验按同一启用目录快照放行合法保留项；影响范围：adapters/types.ts、pi.ts、opencode.ts
  ): Promise<{ ok: true } | { ok: false; reason: string }>; // 写盘后强语义读回校验（语法合法 + 有效生效点指向 activePort + 凭据解析匹配 + 无活动 3425 残留）
  resolveEffectiveProbes?(activePort: number): Promise<EffectiveProbeDescriptor[]>; // 按目标真实磁盘配置与环境变量解析退场探测端点与凭据（修复 S12）
}

const LOOPBACK_MCP_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0"]); // 判定本地历史 Magpie MCP 的回环主机集合

function extractEntryUrl(entry: Record<string, unknown>): string | undefined { // 统一提取 MCP 条目中的 url 或 serverUrl
  if (typeof entry.url === "string" && entry.url.trim().length > 0) return entry.url.trim();
  if (typeof entry.serverUrl === "string" && entry.serverUrl.trim().length > 0) return entry.serverUrl.trim();
  return undefined;
}

function isLoopbackUrl(url: string): boolean { // 判断 URL 是否指向本机回环地址
  try {
    const parsed = new URL(url.trim());
    return LOOPBACK_MCP_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return /(?:^|\/\/)(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:[/?#]|$)/i.test(url.trim());
  }
}

/**
 * 判断 MCP 条目是否为可安全清理的历史本地 Magpie 托管条目：
 * 1) 任意名称只要 URL 指向本机 Magpie 3425 即判定为 legacy Magpie；
 * 2) 仅当名称为 magpie 且端点/命令确属本地历史 Magpie 特征时才清理，绝不误删用户指向远端非 Magpie 服务的同名条目。
 */
export function isLegacyMagpieMcpEntry(name: string, entry: unknown): boolean {
  const rec = entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as Record<string, unknown>) : null;
  const url = rec ? extractEntryUrl(rec) : undefined;
  if (isMagpieUrl(url)) return true; // 任意条目名指向本机 3425 均属于活动 Magpie 残留
  if (name.trim().toLowerCase() !== "magpie") return false; // 非同名且未指向 3425 不清理
  if (!rec) return false; // 未知结构不做盲删

  if (url) { // 同名且带 URL：仅本地回环端点才视为历史 Magpie，远端服务必须保留
    return isLoopbackUrl(url);
  }

  // 同名无 URL 的本地/stdio 条目（如 OpenCode type:"local" 或 stdio command）：视为历史本地 Magpie 可安全清理
  if (rec.type === "local") return true;
  if (typeof rec.command === "string" && rec.command.trim().length > 0) return true;
  if (Array.isArray(rec.command) && rec.command.some((part) => typeof part === "string" && part.trim().length > 0)) {
    return true;
  }
  return false;
}

export function constantTimeTokenEqual(a: string, b: string): boolean { // 使用 SHA-256 归一化后执行常量时间比对，避免长度与字节时序泄露
  const digestA = crypto.createHash("sha256").update(a, "utf8").digest();
  const digestB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

export type GatewayTokenVerifyStatus = "matched" | "env_unset" | "token_mismatch" | "missing";

export interface GatewayTokenVerifyResult { // 网关 Token 校验结果（绝不含任何明文 Token）
  readonly ok: boolean;
  readonly status: GatewayTokenVerifyStatus;
  readonly source: "env" | "inline" | "none";
  readonly envVar?: string;
  readonly reason?: string;
}

export function resolveTokenFromConfigValue( // 按各客户端真实语法（${VAR} / $VAR / {env:VAR} / Bearer / 静态明文）解析实际生效 Token（修复 S04 与 S12）
  rawValue: string | undefined,
  env: NodeJS.ProcessEnv,
): { token: string; source: "env" | "inline"; envVar?: string } | null {
  if (typeof rawValue !== "string") return null; // 非字符串值视为无凭据
  const trimmed = rawValue.trim(); // 去除首尾空白
  if (!trimmed) return null; // 空串视为无凭据
  const withoutBearer = /^Bearer\s+/i.test(trimmed) ? trimmed.replace(/^Bearer\s+/i, "").trim() : trimmed; // 剥离可选 Bearer 前缀
  if (!withoutBearer) return null; // 仅有 Bearer 前缀无令牌体视为无效
  const dollarBraceMatch = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(withoutBearer); // 匹配 Claude/Pi 风格 ${VAR} 占位符
  if (dollarBraceMatch?.[1]) { // 按真实环境解析 ${VAR}
    const envVar = dollarBraceMatch[1]; // 提取环境变量名
    return { token: env[envVar]?.trim() ?? "", source: "env", envVar }; // 返回当前环境解析值（缺失为空串）
  }
  const bareDollarMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(withoutBearer); // 匹配 $VAR 占位符
  if (bareDollarMatch?.[1]) {
    const envVar = bareDollarMatch[1];
    return { token: env[envVar]?.trim() ?? "", source: "env", envVar };
  }
  const braceEnvMatch = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(withoutBearer); // 匹配 OpenCode 风格 {env:VAR} 占位符
  if (braceEnvMatch?.[1]) { // 按真实环境解析 {env:VAR}
    const envVar = braceEnvMatch[1]; // 提取环境变量名
    return { token: env[envVar]?.trim() ?? "", source: "env", envVar }; // 返回当前环境解析值（缺失为空串）
  }
  return { token: withoutBearer, source: "inline" }; // 非占位符视为静态内联 Token
}

/**
 * 统一常量时间校验客户端配置中的网关 Token（支持 ${VAR} / $VAR / {env:VAR} 与内联 Bearer/明文），
 * 绝不在返回值或原因中回显任何明文 Token。
 */
export function verifyGatewayBearerToken(
  configuredHeaderOrToken: string | undefined,
  expectedGatewayToken: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): GatewayTokenVerifyResult {
  const resolved = resolveTokenFromConfigValue(configuredHeaderOrToken, env);
  if (!resolved) {
    return {
      ok: false,
      status: "missing",
      source: "none",
      reason: "未配置有效网关 Token",
    };
  }
  if (resolved.source === "env") {
    if (!resolved.token) {
      return {
        ok: false,
        status: "env_unset",
        source: "env",
        envVar: resolved.envVar,
        reason: `环境变量 ${resolved.envVar} 未设置或为空（待生效）`,
      };
    }
    if (expectedGatewayToken && !constantTimeTokenEqual(resolved.token, expectedGatewayToken)) {
      return {
        ok: false,
        status: "token_mismatch",
        source: "env",
        envVar: resolved.envVar,
        reason: `环境变量 ${resolved.envVar} 中的网关 Token 与当前本地网关不一致（token_mismatch）`,
      };
    }
    return {
      ok: true,
      status: "matched",
      source: "env",
      envVar: resolved.envVar,
    };
  }
  if (expectedGatewayToken && !constantTimeTokenEqual(resolved.token, expectedGatewayToken)) {
    return {
      ok: false,
      status: "token_mismatch",
      source: "inline",
      reason: "内联网关 Token 与当前本地网关不一致（token_mismatch）",
    };
  }
  return {
    ok: true,
    status: "matched",
    source: "inline",
  };
}

function registerSecretValue(redactor: Redactor, rawValue: unknown): void { // 注册敏感字符串及其去 Bearer 裸凭据体到本次预览作用域脱敏器
  if (typeof rawValue !== "string") return;
  const trimmed = rawValue.trim();
  if (!trimmed || isEnvPlaceholderValue(trimmed)) return;
  redactor.registerSecret(trimmed);
  if (/^Bearer\s+/i.test(trimmed)) {
    const bare = trimmed.replace(/^Bearer\s+/i, "").trim();
    if (bare) redactor.registerSecret(bare);
  }
}

function collectUrlEmbeddedSecrets(redactor: Redactor, value: string): void { // 提取 URL userinfo 密码或敏感查询参数值（防未登记 URL 凭据泄露）
  const userInfoMatch = /:\/\/[^/\s:@]+:([^/\s@]+)@/.exec(value);
  if (userInfoMatch?.[1]) redactor.registerSecret(userInfoMatch[1]);
  const queryPattern = /[?&](?:api[_-]?key|token|password|passwd|secret|auth)=([^&\s"'#]+)/gi;
  for (const match of value.matchAll(queryPattern)) {
    if (match[1]) redactor.registerSecret(match[1]);
  }
}

function collectCommandArgSecrets(redactor: Redactor, args: readonly unknown[]): void { // 从命令行参数数组提取未登记凭据值
  let expectNextSecret = false;
  for (const item of args) {
    if (expectNextSecret) {
      expectNextSecret = false;
      if (typeof item === "string") {
        registerSecretValue(redactor, item);
      } else if (item && typeof item === "object") {
        collectSecretsFromStructuredConfig(item, redactor);
      }
      continue;
    }
    if (typeof item !== "string") {
      if (item && typeof item === "object") collectSecretsFromStructuredConfig(item, redactor);
      continue;
    }
    const flagEq = /^--?([A-Za-z0-9_.-]+)=(.*)$/.exec(item);
    if (flagEq?.[1]) {
      const lower = flagEq[1].toLowerCase();
      if (lower === "header" || flagEq[1] === "H") {
        const colonIdx = (flagEq[2] ?? "").indexOf(":");
        if (colonIdx > 0) {
          const headerName = (flagEq[2] ?? "").slice(0, colonIdx).trim().toLowerCase();
          const headerVal = (flagEq[2] ?? "").slice(colonIdx + 1).trim();
          if (!SAFE_HTTP_HEADER_NAMES.has(headerName)) registerSecretValue(redactor, headerVal);
        }
      } else if (lower === "env" || flagEq[1] === "e") {
        const eqIdx = (flagEq[2] ?? "").indexOf("=");
        if (eqIdx > 0) {
          const envKey = (flagEq[2] ?? "").slice(0, eqIdx).trim();
          const envVal = (flagEq[2] ?? "").slice(eqIdx + 1);
          if (!isSafeEnvConfigKey(envKey) || isSensitiveConfigKey(envKey)) registerSecretValue(redactor, envVal);
        }
      } else if (isSensitiveConfigKey(flagEq[1])) {
        registerSecretValue(redactor, flagEq[2]);
      } else {
        collectUrlEmbeddedSecrets(redactor, item);
      }
      continue;
    }
    const standaloneFlag = /^--?([A-Za-z0-9_.-]+)$/.exec(item);
    if (standaloneFlag?.[1]) {
      const lower = standaloneFlag[1].toLowerCase();
      if (lower === "header" || item === "-H" || lower === "env" || item === "-e" || isSensitiveConfigKey(standaloneFlag[1])) {
        expectNextSecret = true;
      }
      continue;
    }
    const kvMatch = /^([A-Za-z_][A-Za-z0-9_.-]*)=(.*)$/.exec(item);
    if (kvMatch?.[1] && isSensitiveConfigKey(kvMatch[1])) {
      registerSecretValue(redactor, kvMatch[2]);
      continue;
    }
    collectUrlEmbeddedSecrets(redactor, item);
  }
}

export function collectSecretsFromStructuredConfig( // 从目标配置结构中提取未登记明文凭据，加入本次预览作用域 Redactor（P1-2）
  value: unknown,
  redactor: Redactor,
  parentContainer?: "headers" | "env",
): void {
  if (typeof value === "string") {
    collectUrlEmbeddedSecrets(redactor, value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectSecretsFromStructuredConfig(item, redactor);
    }
    return;
  }
  if (!value || typeof value !== "object") return;

  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    const lowerKey = key.toLowerCase();
    const isEnvPointerName =
      typeof val === "string" &&
      ENV_REF_POINTER_KEYS.has(lowerKey) &&
      /^[A-Z][A-Z0-9_]{1,63}$/.test(val.trim());
    const isPlaceholder = typeof val === "string" && isEnvPlaceholderValue(val);
    const isSensitive =
      !isEnvPointerName &&
      !isPlaceholder &&
      (isSensitiveConfigKey(key) ||
        (parentContainer === "headers" && !SAFE_HTTP_HEADER_NAMES.has(lowerKey)) ||
        (parentContainer === "env" && !isSafeEnvConfigKey(key)));

    if (isSensitive) {
      if (typeof val === "string") {
        registerSecretValue(redactor, val);
      } else if (val && typeof val === "object") {
        collectSecretsFromStructuredConfig(val, redactor, parentContainer);
      }
      continue;
    }

    if (
      Array.isArray(val) &&
      (lowerKey === "command" || lowerKey === "args" || lowerKey === "argv" || lowerKey === "commandargs" || lowerKey === "cmd_args")
    ) {
      collectCommandArgSecrets(redactor, val);
      continue;
    }

    if (typeof val === "string") {
      collectUrlEmbeddedSecrets(redactor, val);
    } else if (val && typeof val === "object") {
      const childContainer: "headers" | "env" | undefined =
        lowerKey === "headers" || lowerKey === "http_headers" || lowerKey === "httpheaders"
          ? "headers"
          : lowerKey === "env"
            ? "env"
            : undefined;
      collectSecretsFromStructuredConfig(val, redactor, childContainer);
    }
  }
}

export function createPreviewScopedRedactor( // 为单次接管预览创建隔离脱敏器：继承全局已登记凭据并纳入目标配置自带未登记明文凭据（P1-2）
  baseRedactor: Redactor,
  parsedConfigs: readonly (Record<string, unknown> | null | undefined)[],
): Redactor {
  const scoped = baseRedactor.clone();
  for (const cfg of parsedConfigs) {
    if (cfg) {
      collectSecretsFromStructuredConfig(cfg, scoped);
    }
  }
  return scoped;
}

export function formatSafeJsonParseError(err: unknown): string { // 仅提取行列/位置号，绝不在 PARSE_ERROR 中回显原始 JSON 片段（P1-2）
  const msg = err instanceof Error ? err.message : "";
  const lineCol = /\bline\s+(\d+)\s+column\s+(\d+)\b/i.exec(msg);
  if (lineCol?.[1] && lineCol[2]) {
    return `JSON 语法错误（第 ${lineCol[1]} 行第 ${lineCol[2]} 列）`;
  }
  const pos = /\bposition\s+(\d+)\b/i.exec(msg);
  if (pos?.[1]) {
    return `JSON 语法错误（偏移位置 ${pos[1]}）`;
  }
  return "JSON 语法错误";
}

export function formatSafeTomlParseError(err: unknown): string { // 仅提取行列号，绝不在 PARSE_ERROR 中回显原始 TOML 片段（P1-2）
  const e = err as { line?: unknown; column?: unknown; message?: unknown };
  if (typeof e?.line === "number" && typeof e?.column === "number") {
    return `TOML 语法错误（第 ${e.line} 行第 ${e.column} 列）`;
  }
  const msg = typeof e?.message === "string" ? e.message : "";
  const lineCol = /\bline\s+(\d+)[,\s]+column\s+(\d+)\b/i.exec(msg);
  if (lineCol?.[1] && lineCol[2]) {
    return `TOML 语法错误（第 ${lineCol[1]} 行第 ${lineCol[2]} 列）`;
  }
  return "TOML 语法错误";
}

export type JsonReadResult =
  | { kind: "missing"; rawText: null; data: null } // 文件不存在
  | { kind: "ok"; rawText: string; data: Record<string, unknown> } // 合法 JSON 对象
  | { kind: "parse_error"; rawText: string; message: string }; // 语法损坏或非顶层对象

export async function readJsonObjectSafe(
  filePath: string,
  preloadedFiles?: ReadonlyMap<string, PreloadedFileEntry>,
): Promise<JsonReadResult> { // 只读解析 JSON 对象文件（优先复用预加载缓存，零写盘）
  const cached = preloadedFiles?.get(filePath);
  let rawText: string; // 原始文件文本
  if (cached) {
    if (!cached.existed || cached.bytes === null) {
      return { kind: "missing", rawText: null, data: null };
    }
    rawText = cached.bytes.toString("utf8");
  } else {
    try {
      rawText = await fs.readFile(filePath, "utf8"); // 读取 UTF-8 文本
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") { // 缺失返回 missing
        return { kind: "missing", rawText: null, data: null };
      }
      const code = (err as NodeJS.ErrnoException).code;
      return { kind: "parse_error", rawText: "", message: code ? `配置文件读取失败 (${code})` : "配置文件读取失败" }; // 绝不透传可能含源文本的底层错误原文
    }
  }
  try {
    const parsed = JSON.parse(rawText) as unknown; // 解析 JSON
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { // 顶层必须为对象
      return { kind: "parse_error", rawText, message: "配置文件顶层必须为 JSON 对象" };
    }
    return { kind: "ok", rawText, data: parsed as Record<string, unknown> }; // 返回解析成功对象
  } catch (err) {
    return { kind: "parse_error", rawText, message: formatSafeJsonParseError(err) }; // 捕获语法损坏并仅输出稳定脱敏摘要（P1-2）
  }
}

export function clonePlainObject(input: Record<string, unknown> | null): Record<string, unknown> { // 深拷贝普通 JSON 对象防止原对象污染
  if (!input) return {}; // 缺失时返回空对象用于 Missing 显式新建
  return structuredClone(input); // 返回完整深拷贝
}

export function aggregateTargetStatus(params: {
  applicableDimensions: readonly TakeoverDimension[]; // 当前目标适用维度
  dimensionStatuses: Record<TakeoverDimension, DimensionStatus>; // 逐维度状态
  files: readonly FileVersionAnchor[]; // 受管文件存在性清单
  parseErrorCount: number; // 语法错误数
  magpieRefs: readonly MagpieReference[]; // 活动 Magpie 引用数
}): TargetStatus { // 按统一规则聚合六态状态（Unmanaged / Magpie-Managed / TakenOver / Drifted / ParseError / Missing）
  if (params.parseErrorCount > 0) return "ParseError"; // 任意文件解析失败即 ParseError
  if (params.files.every((f) => !f.existed)) return "Missing"; // 全部文件不存在即 Missing

  const applicable = params.applicableDimensions.map((dim) => params.dimensionStatuses[dim]); // 取出适用维度状态列表
  if (applicable.length > 0 && applicable.every((s) => s === "taken_over")) {
    return "TakenOver"; // 全部适用维度有效生效指向当前端口即 TakenOver
  }
  if (applicable.includes("drifted")) {
    return "Drifted"; // 任一适用维度偏离（如指向旧端口、半接管或仅追加定义未切指针）即 Drifted
  }
  if (applicable.includes("taken_over")) {
    return "Drifted"; // 多维目标中仅部分维度已接管而另一适用维度未接管亦视为 Drifted
  }
  if (applicable.includes("magpie_managed") || params.magpieRefs.length > 0) {
    return "Magpie-Managed"; // 存在活动 Magpie 3425 或 magpie/* 引用即 Magpie-Managed
  }
  return "Unmanaged"; // 其余合法配置为 Unmanaged
}

export function computeEffectiveFingerprint(params: {
  targetId: ManagedTargetId; // 目标 ID
  activePort: number; // 当前活跃端口
  gatewayTokenEpoch: number; // 当前 Token 纪元
  files: readonly FileVersionAnchor[]; // 当前文件锚点列表
  dimensionStatuses: Record<TakeoverDimension, DimensionStatus>; // 当前维度语义态
}): string { // 计算绑定文件字节、端口、Token 纪元与有效语义的 SHA-256 指纹（支撑 M4 退场自检失效）
  const canonical = JSON.stringify({
    targetId: params.targetId,
    activePort: params.activePort,
    gatewayTokenEpoch: params.gatewayTokenEpoch,
    files: params.files.map((f) => ({ path: f.path, existed: f.existed, sha256: f.sha256 })),
    dimensionStatuses: params.dimensionStatuses,
  }); // 序列化规范视图
  return sha256Buffer(canonical); // 返回稳定 SHA-256 指纹
}

interface SanitizedPreviewSide { // 单侧结构化脱敏结果（用于 JSON / KV 分支）
  kind: "empty" | "json" | "kv" | "unknown"; // 识别出的配置格式类型
  text: string; // 已完成结构化脱敏的规范文本（unknown 时为空串）
  byteLength: number; // 原文本字节数（用于未知格式保守摘要）
  redactedCount: number; // 改动原因：统计 JSON/KV 单侧脱敏替换次数，补齐 PreviewFileDiff.redactedCount 契约（T02b-1）；影响范围：adapters/types.ts
  structuredData?: unknown; // 已脱敏结构化对象（用于生成 summaryItems）
}

function countRedactedDifferences(rawVal: unknown, redactedVal: unknown): number { // 改动原因：递归统计 JSON 结构化脱敏前后被替换的字段或字符串数量（T02b-1）；影响范围：adapters/types.ts
  if (Object.is(rawVal, redactedVal)) return 0; // 未变化不计数
  if (Array.isArray(rawVal) && Array.isArray(redactedVal)) { // 数组逐项累计
    let total = 0; // 累计次数
    const len = Math.min(rawVal.length, redactedVal.length); // 取对齐长度
    for (let i = 0; i < len; i += 1) {
      total += countRedactedDifferences(rawVal[i], redactedVal[i]); // 递归累计子项差异
    }
    return total; // 返回数组累计脱敏次数
  }
  if (rawVal && redactedVal && typeof rawVal === "object" && typeof redactedVal === "object" && !Array.isArray(rawVal) && !Array.isArray(redactedVal)) { // 对象逐键累计
    let total = 0; // 累计次数
    const rawObj = rawVal as Record<string, unknown>;
    const redObj = redactedVal as Record<string, unknown>;
    for (const key of Object.keys(rawObj)) {
      total += countRedactedDifferences(rawObj[key], redObj[key]); // 递归累计字段差异
    }
    return total; // 返回对象累计脱敏次数
  }
  return 1; // 原始值已被脱敏替身覆盖，计 1 次
}

const MAX_SUMMARY_ITEMS = 64; // 结构化预览摘要条数上限，避免超大文件膨胀 RPC 响应

function formatSummaryPreviewValue(value: unknown, redactor: Redactor): string { // 格式化脱敏后的单值摘要文本（有界截断）
  if (typeof value === "string") {
    const safe = redactor.redactString(value);
    return safe.length > 80 ? `${safe.slice(0, 77)}...` : safe;
  }
  const serialized = redactor.redactString(JSON.stringify(value) ?? "null");
  return serialized.length > 80 ? `${serialized.slice(0, 77)}...` : serialized;
}

function collectStructuredSummaryItems(
  beforeVal: unknown,
  afterVal: unknown,
  redactor: Redactor,
  prefix = "",
  out: PreviewSummaryItem[] = [],
): PreviewSummaryItem[] { // 基于两侧已脱敏对象递归生成精确变更路径摘要
  if (out.length >= MAX_SUMMARY_ITEMS) return out;
  if (Object.is(beforeVal, afterVal)) return out;

  const isPlainObj = (v: unknown): v is Record<string, unknown> =>
    Boolean(v) && typeof v === "object" && !Array.isArray(v);

  if (isPlainObj(beforeVal) && isPlainObj(afterVal)) {
    const keys = new Set([...Object.keys(beforeVal), ...Object.keys(afterVal)]);
    for (const key of keys) {
      if (out.length >= MAX_SUMMARY_ITEMS) break;
      const nextPath = prefix ? `${prefix}.${key}` : key;
      const hasBefore = Object.prototype.hasOwnProperty.call(beforeVal, key);
      const hasAfter = Object.prototype.hasOwnProperty.call(afterVal, key);
      if (!hasBefore && hasAfter) {
        out.push({
          kind: "add",
          path: redactor.redactString(nextPath),
          afterPreview: formatSummaryPreviewValue(afterVal[key], redactor),
        });
      } else if (hasBefore && !hasAfter) {
        out.push({
          kind: "remove",
          path: redactor.redactString(nextPath),
          beforePreview: formatSummaryPreviewValue(beforeVal[key], redactor),
        });
      } else {
        collectStructuredSummaryItems(beforeVal[key], afterVal[key], redactor, nextPath, out);
      }
    }
    return out;
  }

  if (beforeVal === null || beforeVal === undefined) {
    out.push({
      kind: "add",
      path: redactor.redactString(prefix || "$"),
      afterPreview: formatSummaryPreviewValue(afterVal, redactor),
    });
    return out;
  }
  if (afterVal === null || afterVal === undefined) {
    out.push({
      kind: "remove",
      path: redactor.redactString(prefix || "$"),
      beforePreview: formatSummaryPreviewValue(beforeVal, redactor),
    });
    return out;
  }

  const beforeStr = formatSummaryPreviewValue(beforeVal, redactor);
  const afterStr = formatSummaryPreviewValue(afterVal, redactor);
  if (beforeStr !== afterStr || JSON.stringify(beforeVal) !== JSON.stringify(afterVal)) {
    out.push({
      kind: "update",
      path: redactor.redactString(prefix || "$"),
      beforePreview: beforeStr,
      afterPreview: afterStr,
    });
  }
  return out;
}

function sanitizeKvConfigForPreview(
  rawText: string,
  redactor: Redactor,
): { text: string; kvMap: Record<string, string>; redactedCount: number } | null { // 尝试按严格 KEY=VALUE 格式解析并脱敏敏感键（修复 S03）
  const lines = rawText.split(/\r?\n/); // 按行切分文本
  let kvCount = 0; // 统计有效 KV 行数量
  let redactedCount = 0; // 改动原因：统计 KV 行脱敏次数（T02b-1）；影响范围：adapters/types.ts
  const out: string[] = []; // 收集脱敏后的 KV 行
  const kvMap: Record<string, string> = {}; // 同步构建脱敏 KV 字典用于生成 summaryItems
  for (const line of lines) { // 逐行校验与脱敏
    const trimmed = line.trim(); // 去除首尾空白
    if (trimmed.length === 0 || trimmed.startsWith("#")) { // 保留空行与注释行（注释亦经 redactString 兜底）
      const safeComment = redactor.redactString(line); // 脱敏注释内可能残留的已知凭据
      if (safeComment !== line) redactedCount += 1; // 累计注释行脱敏次数
      out.push(safeComment); // 写入安全注释行
      continue;
    }
    const m = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_.-]*)(\s*=\s*)(.*)$/.exec(line); // 严格匹配 KEY=VALUE 语法
    if (!m) return null; // 任一非注释行不符 KV 语法则拒绝作为 KV 解析
    kvCount += 1; // 累加合法 KV 行
    const prefix = m[1] ?? ""; // 保留前导缩进或 export 前缀
    const key = m[2]!; // 提取键名
    const eq = m[3]!; // 保留等号格式
    const rawVal = m[4] ?? ""; // 提取原始值
    const maskedVal = isSensitiveConfigKey(key) ? "****" : redactor.redactString(rawVal); // 敏感键直接全掩码
    if (maskedVal !== rawVal) redactedCount += 1; // 累计 KV 值脱敏次数
    kvMap[key] = maskedVal; // 记录脱敏后的 KV 键值
    out.push(`${prefix}${key}${eq}${maskedVal}`); // 组装安全 KV 行
  }
  return kvCount > 0 ? { text: out.join("\n"), kvMap, redactedCount } : null; // 至少存在一条有效 KV 才判定为 KV 格式
}

function sanitizeJsonOrKvSide(
  rawText: string | null,
  redactor: Redactor,
  options: { allowKv: boolean; allowJson: boolean },
): SanitizedPreviewSide { // 按显式格式约束对 JSON 或 KV 单侧执行结构化脱敏（绝不对 .toml 回落 KV）
  if (rawText === null) { // 文件原本不存在视为空文本
    return { kind: "empty", text: "", byteLength: 0, redactedCount: 0, structuredData: null }; // 返回空态
  }
  const byteLength = Buffer.byteLength(rawText, "utf8"); // 统计原文字节长度
  if (rawText.trim().length === 0) { // 空文件安全返回空串
    return { kind: "empty", text: "", byteLength, redactedCount: 0, structuredData: null }; // 返回空态
  }
  if (options.allowJson) {
    try {
      const parsedJson = JSON.parse(rawText) as unknown; // 优先按 JSON 结构解析
      if (parsedJson && typeof parsedJson === "object") { // JSON 对象或数组走结构化全量脱敏
        const redactedObj = redactor.redactStructuredConfig(parsedJson); // 按键名、headers、env 容器脱敏所有敏感值
        return {
          kind: "json",
          text: JSON.stringify(redactedObj, null, 2),
          byteLength,
          redactedCount: countRedactedDifferences(parsedJson, redactedObj), // 统计 JSON 脱敏次数
          structuredData: redactedObj,
        };
      }
    } catch {
      // 非 JSON 按扩展名边界决定是否允许尝试 KV
    }
  }
  if (options.allowKv) {
    const sanitizedKv = sanitizeKvConfigForPreview(rawText, redactor); // 尝试按 KEY=VALUE 脱敏
    if (sanitizedKv !== null) { // 命中 KV 格式返回脱敏文本
      return {
        kind: "kv",
        text: sanitizedKv.text,
        byteLength,
        redactedCount: sanitizedKv.redactedCount, // 透传 KV 脱敏次数
        structuredData: sanitizedKv.kvMap,
      };
    }
  }
  return { kind: "unknown", text: "", byteLength, redactedCount: 0 }; // 无法解析的未知格式严禁回显原文本
}

function buildSafeSummaryFallback(params: {
  path: string;
  existed: boolean;
  willCreate: boolean;
  beforeText: string | null;
  afterText: string;
  dimension?: TakeoverDimension;
  truncated?: boolean;
  addedLines?: number;
  removedLines?: number;
  customSummary?: string;
}): PreviewFileDiff { // 统一构造安全摘要降级 DTO（省略 beforeRedacted/afterRedacted/hunks/summaryItems）
  const beforeBytes = params.beforeText === null ? 0 : Buffer.byteLength(params.beforeText, "utf8");
  const afterBytes = Buffer.byteLength(params.afterText, "utf8");
  const action = params.beforeText === null ? "create" : "update";
  return {
    path: params.path,
    existed: params.existed,
    willCreate: params.willCreate,
    redactedDiff:
      params.customSummary ??
      `[已脱敏预览摘要] 未知配置格式（操作=${action}，变更前=${beforeBytes}B，变更后=${afterBytes}B；已省略原文防止未登记凭据泄露）`,
    dimension: params.dimension,
    format: "unknown",
    diffMode: "safe_summary",
    hasChanges: params.beforeText !== params.afterText,
    addedLines: params.addedLines,
    removedLines: params.removedLines,
    truncated: params.truncated ?? false,
  };
}

export interface BuildPreviewFileDiffParams { // 结构化预览差异构建入参
  path: string; // 目标文件绝对路径
  existed: boolean; // 当前文件是否存在
  willCreate: boolean; // 本次接管是否新建
  beforeText: string | null; // 变更前原文
  afterText: string; // 变更后原文
  redactor: Redactor; // 共享脱敏器
  dimension?: TakeoverDimension; // 所属接管维度
  contextLines?: number; // Diff 上下文行数（默认 3）
}

/**
 * 统一预览差异构建入口（03 §5.1 / §5.2 / CONTRACT-005）：
 * 串联 TOML 保格式脱敏 / JSON / KV 脱敏、有界 LCS Unified Diff 与结构化变更摘要生成。
 */
export function buildPreviewFileDiff(params: BuildPreviewFileDiffParams): PreviewFileDiff { // 构建完整 PreviewFileDiff DTO
  const lowerPath = params.path.toLowerCase();
  const isExplicitToml = lowerPath.endsWith(".toml");
  const isExplicitJson = lowerPath.endsWith(".json") || lowerPath.endsWith(".jsonc");

  // 1) 双方均为空文件（含 null -> ""）直接返回 empty 分支并省略双方全文
  if ((params.beforeText === null || params.beforeText.trim().length === 0) && params.afterText.trim().length === 0) {
    return {
      path: params.path,
      existed: params.existed,
      willCreate: params.willCreate,
      redactedDiff: "(无文本变化)",
      dimension: params.dimension,
      format: isExplicitToml ? "toml" : isExplicitJson ? "json" : "unknown",
      diffMode: "empty",
      hasChanges: false,
      addedLines: 0,
      removedLines: 0,
      redactedCount: 0,
      truncated: false,
      hunks: [],
      summaryItems: [],
    };
  }

  // 2) 显式 TOML 路径严格只走原生 TOML 双侧共享脱敏（绝不回落 KV）
  if (isExplicitToml) {
    const tomlRes = redactTomlPair(params.beforeText, params.afterText, params.redactor);
    if (!tomlRes.safe) {
      return buildSafeSummaryFallback(params);
    }
    const diffRes = buildUnifiedDiff(tomlRes.beforeRedacted, tomlRes.afterRedacted, {
      contextLines: params.contextLines,
    });
    if (diffRes.diffMode === "empty") {
      return {
        path: params.path,
        existed: params.existed,
        willCreate: params.willCreate,
        redactedDiff: diffRes.redactedDiff,
        dimension: params.dimension,
        format: "toml",
        diffMode: "empty",
        hasChanges: false,
        addedLines: 0,
        removedLines: 0,
        redactedCount: tomlRes.redactedCount,
        truncated: false,
        hunks: [],
        summaryItems: [],
      };
    }
    if (diffRes.diffMode === "safe_summary") {
      return {
        path: params.path,
        existed: params.existed,
        willCreate: params.willCreate,
        redactedDiff: tomlRes.sharedRedactor.redactString(diffRes.redactedDiff),
        dimension: params.dimension,
        format: "toml",
        diffMode: "safe_summary",
        hasChanges: true,
        addedLines: diffRes.addedLines,
        removedLines: diffRes.removedLines,
        redactedCount: tomlRes.redactedCount,
        truncated: diffRes.truncated,
      };
    }

    const safeBeforeObj = tomlRes.beforeData ? tomlRes.sharedRedactor.redactStructuredConfig(tomlRes.beforeData) : null;
    const safeAfterObj = tomlRes.afterData ? tomlRes.sharedRedactor.redactStructuredConfig(tomlRes.afterData) : null;
    const summaryItems = collectStructuredSummaryItems(safeBeforeObj, safeAfterObj, tomlRes.sharedRedactor);
    return {
      path: params.path,
      existed: params.existed,
      willCreate: params.willCreate,
      redactedDiff: tomlRes.sharedRedactor.redactString(diffRes.redactedDiff),
      dimension: params.dimension,
      format: "toml",
      diffMode: "unified",
      hasChanges: true,
      addedLines: diffRes.addedLines,
      removedLines: diffRes.removedLines,
      redactedCount: tomlRes.redactedCount,
      truncated: false,
      hunks: diffRes.hunks,
      beforeRedacted: tomlRes.beforeRedacted,
      afterRedacted: tomlRes.afterRedacted,
      summaryItems,
    };
  }

  // 3) 显式 JSON 或无扩展名时先按 JSON/KV 规则解析；若无扩展名且均失败，再谨慎尝试原生 TOML
  const beforeSide = sanitizeJsonOrKvSide(params.beforeText, params.redactor, {
    allowJson: true,
    allowKv: !isExplicitJson,
  });
  const afterSide = sanitizeJsonOrKvSide(params.afterText, params.redactor, {
    allowJson: true,
    allowKv: !isExplicitJson,
  });

  if ((beforeSide.kind === "unknown" || afterSide.kind === "unknown") && !isExplicitJson) {
    // 兼容无路径调用 buildRedactedDiff 传入合法 TOML 文本的场景
    const tryToml = redactTomlPair(params.beforeText, params.afterText, params.redactor);
    if (tryToml.safe && tryToml.format === "toml") {
      return buildPreviewFileDiff({ ...params, path: `${params.path}.toml` });
    }
  }

  if (beforeSide.kind === "unknown" || afterSide.kind === "unknown") {
    return buildSafeSummaryFallback(params); // 任一侧为未知不可解析格式时降级安全摘要
  }

  const format: "json" | "kv" | "unknown" =
    beforeSide.kind === "json" || afterSide.kind === "json"
      ? "json"
      : beforeSide.kind === "kv" || afterSide.kind === "kv"
        ? "kv"
        : "unknown";

  const diffRes = buildUnifiedDiff(beforeSide.text, afterSide.text, {
    contextLines: params.contextLines,
  });

  const totalRedactedCount = beforeSide.redactedCount + afterSide.redactedCount; // 改动原因：汇总双侧 JSON/KV 脱敏替换次数（T02b-1）；影响范围：adapters/types.ts

  if (diffRes.diffMode === "empty") {
    return {
      path: params.path,
      existed: params.existed,
      willCreate: params.willCreate,
      redactedDiff: diffRes.redactedDiff,
      dimension: params.dimension,
      format,
      diffMode: "empty",
      hasChanges: false,
      addedLines: 0,
      removedLines: 0,
      redactedCount: totalRedactedCount, // 补充空变化分支脱敏计数
      truncated: false,
      hunks: [],
      summaryItems: [],
    };
  }

  if (diffRes.diffMode === "safe_summary") {
    return {
      path: params.path,
      existed: params.existed,
      willCreate: params.willCreate,
      redactedDiff: params.redactor.redactString(diffRes.redactedDiff),
      dimension: params.dimension,
      format,
      diffMode: "safe_summary",
      hasChanges: true,
      addedLines: diffRes.addedLines,
      removedLines: diffRes.removedLines,
      redactedCount: totalRedactedCount, // 补充安全摘要分支脱敏计数
      truncated: diffRes.truncated,
    };
  }

  const summaryItems = collectStructuredSummaryItems(
    beforeSide.structuredData ?? null,
    afterSide.structuredData ?? null,
    params.redactor,
  );
  return {
    path: params.path,
    existed: params.existed,
    willCreate: params.willCreate,
    redactedDiff: params.redactor.redactString(diffRes.redactedDiff),
    dimension: params.dimension,
    format,
    diffMode: "unified",
    hasChanges: true,
    addedLines: diffRes.addedLines,
    removedLines: diffRes.removedLines,
    redactedCount: totalRedactedCount, // 补充 unified 分支脱敏计数（满足 PreviewFileDiff 完整契约）
    truncated: false,
    hunks: diffRes.hunks,
    beforeRedacted: params.redactor.redactString(beforeSide.text),
    afterRedacted: params.redactor.redactString(afterSide.text),
    summaryItems,
  };
}

export function buildRedactedDiff(
  beforeText: string | null,
  afterText: string,
  redactor: Redactor,
  options?: { filePath?: string; dimension?: TakeoverDimension; contextLines?: number },
): string { // 保持既有字符串签名向后兼容，内部委托 buildPreviewFileDiff 复用统一脱敏与有界 LCS 引擎
  return buildPreviewFileDiff({
    path: options?.filePath ?? "__inline_preview__",
    existed: beforeText !== null,
    willCreate: beforeText === null,
    beforeText,
    afterText,
    redactor,
    dimension: options?.dimension,
    contextLines: options?.contextLines,
  }).redactedDiff;
}

export async function preloadManagedFiles(paths: readonly string[]): Promise<Map<string, PreloadedFileEntry>> { // 单次并发预加载受管文件字节、权限与 SHA-256 锚点
  const unique = Array.from(new Set(paths));
  const entries = await Promise.all(unique.map((filePath) => readPreloadedFile(filePath)));
  return new Map(entries.map((entry) => [entry.path, entry]));
}

export async function anchorsFromPreloaded(
  paths: readonly string[],
  preloaded: ReadonlyMap<string, PreloadedFileEntry>,
): Promise<FileVersionAnchor[]> { // 从预加载缓存零 I/O 派生文件版本锚点，缺项回退单文件只读
  return Promise.all(
    paths.map(async (filePath) => {
      const cached = preloaded.get(filePath);
      if (cached) {
        return { path: cached.path, existed: cached.existed, sha256: cached.sha256 };
      }
      return readFileAnchor(filePath);
    }),
  );
}

export async function collectAnchors(paths: readonly string[]): Promise<FileVersionAnchor[]> { // 批量只读采集目标文件版本锚点
  return Promise.all(paths.map((filePath) => readFileAnchor(filePath))); // 并行读取 SHA-256 与存在性
}

export async function writeManagedTargetFile(params: {
  targetId: ManagedTargetId; // 目标 ID
  filePath: string; // 目标文件绝对路径
  fileIndex: number; // 多文件事务中的 0-based 序号
  content: string; // 待写入完整 UTF-8 内容
  ctx: TakeoverWriteContext; // 写入上下文（含故障注入与沙箱守卫）
}): Promise<void> { // 统一触发 file_write 故障点并原子落盘目标配置文件
  await params.ctx.fsOptions.faults?.check({
    stage: "file_write",
    opId: params.ctx.opId,
    targetId: params.targetId,
    filePath: params.filePath,
    fileIndex: params.fileIndex,
  }); // 触发多文件第 K 个写入故障注入点（TC-003）
  await writeFileAtomic(params.filePath, params.content, {
    ...params.ctx.fsOptions,
    fileMode: 0o600,
    opId: params.ctx.opId,
  }); // 原子写盘并受沙箱根守卫保护
}
