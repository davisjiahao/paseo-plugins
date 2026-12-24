import { z } from "zod"; // 引入 Zod 校验 Paseo metadataGeneration.providers 合法结构
import { GATEWAY_TOKEN_ENV_VAR } from "../../../shared/constants"; // 引入本地网关环境变量名
import { isMagpieModelRef, isMagpieUrl, isPccLocalUrl } from "../../../shared/magpie-detect"; // 引入 magpie/* 模型与本地端点判定
import type {
  DimensionStatus,
  MagpieReference,
  PreviewTakeoverResult,
  TakeoverDimension,
  TargetInspection,
} from "../../../shared/types"; // 引入目标与预览类型
import type { PathResolver } from "../paths"; // 引入可注入路径解析器
import { writeFileAtomic } from "../atomic-fs"; // 引入原子写盘工具（用于落盘插件自有网关状态文件）
import {
  aggregateTargetStatus,
  anchorsFromPreloaded,
  buildCatalogMappingIndex,
  buildPreviewFileDiff, // 改动原因：接入结构化有界预览 Diff 引擎（03 §5.1）；业务背景：T02b-1；影响范围：paseo.ts
  clonePlainObject,
  collectAnchors,
  computeEffectiveFingerprint,
  createPreviewScopedRedactor, // 改动原因：预览作用域纳入 Paseo config.json 自带未登记凭据（P1-2）；影响范围：paseo.ts
  preloadManagedFiles,
  readJsonObjectSafe,
  resolveTokenFromConfigValue,
  writeManagedTargetFile,
  type CatalogMappingIndex,
  type ClientAdapter,
  type EffectiveProbeDescriptor,
  type TakeoverWriteContext,
} from "./types"; // 引入适配器通用基线

// 改动原因：实现 Paseo (0.18.2) 宿主配置适配器（仅适用 providers 维度更新 agents.metadataGeneration.providers[]，mcp 严格 not_applicable）；业务背景：闭合 03 §2.5 / TC-002 Paseo Zod 结构保真与退场扫描；影响范围：server/core/adapters/

const PaseoMetadataProviderEntrySchema = z
  .object({ // Paseo agents.metadataGeneration.providers[] 单项结构契约
    provider: z.string().min(1), // 必填宿主 provider 名称（如 pi）
    model: z.string().min(1).optional(), // 可选模型引用（如 pcc/group/normal）
    thinkingOptionId: z.string().optional(), // 可选思考强度选项（必须原样保留）
  })
  .passthrough(); // 保留 Paseo 未来新增扩展字段避免破坏兼容

const PaseoMetadataProvidersArraySchema = z.array(PaseoMetadataProviderEntrySchema).min(1); // 非空列表校验

// 改动原因：Paseo 0.22.4 daemon 对 agents.metadataGeneration 执行 strict schema 校验；写盘前用白名单门禁拦截任何未知键（仅允许 providers / instructions），防配置写坏导致热重载/启动崩溃
const PaseoMetadataGenerationStrictSchema = z
  .object({
    providers: PaseoMetadataProvidersArraySchema,
    instructions: z.string().optional(),
  })
  .strict();

function extractMetadataGeneration(data: Record<string, unknown>): Record<string, unknown> | null { // 安全提取 agents.metadataGeneration 对象
  const agents = data.agents;
  if (!agents || typeof agents !== "object" || Array.isArray(agents)) return null;
  const meta = (agents as Record<string, unknown>).metadataGeneration;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
  return meta as Record<string, unknown>;
}

function extractMetadataProviders(data: Record<string, unknown>): unknown[] { // 安全提取 agents.metadataGeneration.providers 数组
  const meta = extractMetadataGeneration(data);
  if (!meta) return [];
  const providers = meta.providers;
  return Array.isArray(providers) ? providers : [];
}

function resolvePreferredPaseoModel(mapping: CatalogMappingIndex, ctx?: TakeoverWriteContext): string { // 优先从真实启用路由组/目录动态选取默认模型，空目录时优雅兜底
  const enabledGroups = ctx?.getProvidersCatalog?.().groups ?? [];
  if (enabledGroups.length > 0) {
    const preferredGroup = enabledGroups.find((g) => g.modelAlias === "group/normal") ?? enabledGroups[0]!;
    if (preferredGroup.modelAlias) return `pcc/${preferredGroup.modelAlias}`;
  }
  if (mapping.models.length > 0) {
    if (mapping.validTargets.has("group/normal")) return "pcc/group/normal";
    return `pcc/${mapping.models[0]!.id}`;
  }
  return "pcc/group/normal"; // 无路由组/目录时的受控兼容兜底
}

interface PaseoGatewayState {
  baseUrl?: string;
  port?: number;
  tokenEpoch?: number;
}

function hasLegacyPaseoGatewayKey(meta: Record<string, unknown> | null): boolean { // 检测 ~/.paseo/config.json 是否残留会触发 Paseo strict schema 报错的 pccGateway 字段
  return Boolean(meta && Object.prototype.hasOwnProperty.call(meta, "pccGateway"));
}

function parsePaseoGatewayMetaObject(raw: unknown): PaseoGatewayState | null { // 解析本地网关端口与纪元元信息对象
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  return {
    baseUrl: typeof rec.baseUrl === "string" ? rec.baseUrl : undefined,
    port: typeof rec.port === "number" && Number.isInteger(rec.port) ? rec.port : undefined,
    tokenEpoch: typeof rec.tokenEpoch === "number" && Number.isInteger(rec.tokenEpoch) ? rec.tokenEpoch : undefined,
  };
}

function extractLegacyPaseoGatewayMeta(meta: Record<string, unknown> | null): PaseoGatewayState | null { // 兼容提取历史残留在 config.json 中的 pccGateway 元信息
  if (!meta) return null;
  return parsePaseoGatewayMetaObject(meta.pccGateway);
}

export class PaseoClientAdapter implements ClientAdapter { // Paseo 宿主配置适配器
  readonly targetId = "paseo" as const; // 目标 ID
  readonly displayName = "Paseo Host"; // 展示名称
  readonly applicableDimensions: readonly TakeoverDimension[] = ["providers"] as const; // 宿主模式仅适用 providers，mcp 严格不适用

  constructor(private readonly paths: PathResolver) {} // 注入路径解析器

  getManagedFiles(_dimensions?: readonly TakeoverDimension[]): string[] { // 返回受管配置文件列表
    return [this.paths.paseoConfigPath()]; // 单文件 ~/.paseo/config.json
  }

  private buildNextConfig(existing: Record<string, unknown> | null, ctx?: TakeoverWriteContext): Record<string, unknown> { // 将 metadataGeneration.providers 中 magpie/* 动态切换为真实可用 pcc/* 并绑定当前网关端口与纪元
    const next = clonePlainObject(existing);
    const rawAgents = next.agents;
    const agents: Record<string, unknown> =
      rawAgents && typeof rawAgents === "object" && !Array.isArray(rawAgents)
        ? { ...(rawAgents as Record<string, unknown>) }
        : {};
    const rawMeta = agents.metadataGeneration;
    const meta: Record<string, unknown> =
      rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta)
        ? { ...(rawMeta as Record<string, unknown>) }
        : {};
    const rawProviders = Array.isArray(meta.providers) ? meta.providers : [];
    const mapping = buildCatalogMappingIndex(ctx); // 读取启用路由组与账号目录快照
    const preferredModel = resolvePreferredPaseoModel(mapping, ctx); // 动态确定默认路由模型

    let hasPccEntry = false; // 记录映射后是否已有 pcc/* 项
    const mapped = rawProviders.map((item) => { // 逐项迁移保留原 provider 与 thinkingOptionId
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      const rec = { ...(item as Record<string, unknown>) };
      if (typeof rec.model === "string" && isMagpieModelRef(rec.model)) {
        const suffix = rec.model.slice("magpie/".length);
        // 目录非空且原 suffix 不在启用目录时，改绑至真实可用路由组/模型避免产生死链
        rec.model =
          mapping.hasCatalog && mapping.models.length > 0 && !mapping.validTargets.has(suffix)
            ? preferredModel
            : `pcc/${suffix}`;
        hasPccEntry = true;
      } else if (typeof rec.model === "string" && rec.model.startsWith("pcc/")) {
        hasPccEntry = true;
      }
      if (typeof rec.baseUrl === "string" && isMagpieUrl(rec.baseUrl) && ctx) {
        rec.baseUrl = `http://127.0.0.1:${ctx.activePort}/v1`;
      }
      return rec;
    });

    if (mapped.length === 0) { // Missing 新建或原本无配置时创建合法默认项（动态使用目录模型而非硬编码）
      mapped.push({ provider: "pi", model: preferredModel });
      hasPccEntry = true;
    } else if (!hasPccEntry) { // 存在非 magpie 项时更新首项 model 指向真实可用 PCC 模型以使接管生效
      const first = mapped[0];
      if (first && typeof first === "object" && !Array.isArray(first)) {
        mapped[0] = { ...(first as Record<string, unknown>), model: preferredModel };
      }
    }

    meta.providers = mapped; // 写回 providers 数组
    // 改动原因：Paseo 0.22.4+ daemon 对 agents.metadataGeneration 启用 Zod .strict() 校验，未知键 pccGateway 会导致配置保存失败与 daemon 无法启动；影响范围：buildNextConfig 剥离历史残留，网关状态改存 ~/.paseo/control-center/paseo-gateway-state.json
    delete meta.pccGateway;
    // 写盘前 strict schema 白名单预校验（仅放行 providers / instructions），拦截任何未知键防止污染 ~/.paseo/config.json
    const strictCheck = PaseoMetadataGenerationStrictSchema.safeParse(meta);
    if (!strictCheck.success) {
      const issueSummary = strictCheck.error.issues
        .map((issue) => (issue.code === "unrecognized_keys" ? `unrecognized_keys: ${issue.keys.join(", ")}` : `${issue.path.join(".") || "metadataGeneration"}: ${issue.message}`))
        .join("; ");
      throw new Error(`STRICT_SCHEMA_ERROR: agents.metadataGeneration 未通过 strict schema 预校验（${issueSummary}），已阻断写入 ~/.paseo/config.json`);
    }
    agents.metadataGeneration = meta; // 写回 metadataGeneration
    next.agents = agents; // 写回 agents
    return next;
  }

  private async readPaseoGatewayState(): Promise<PaseoGatewayState | null> { // 只读加载插件自有目录中的 Paseo 网关状态，绝不静默创建目录
    const readRes = await readJsonObjectSafe(this.paths.paseoGatewayStatePath());
    if (readRes.kind !== "ok") return null;
    return parsePaseoGatewayMetaObject(readRes.data);
  }

  private async resolveChildProviderTokenAndPort(
    providerName: string,
    activePort: number,
  ): Promise<{ endpointOk: boolean | null; token: string; source: "env" | "inline" | "none"; envVar?: string }> { // 辅助检查委托子 CLI 的 PCC 网关端口与凭据
    const envMap = this.paths.getEnv();
    const normalized = providerName.trim().toLowerCase();
    if (normalized === "pi") {
      const piModels = await readJsonObjectSafe(this.paths.piModelsPath());
      if (piModels.kind === "ok") {
        const providers = piModels.data.providers as Record<string, unknown> | undefined;
        const pcc = providers?.pcc as Record<string, unknown> | undefined;
        if (pcc && typeof pcc === "object") {
          const baseUrl = typeof pcc.baseUrl === "string" ? pcc.baseUrl : undefined;
          const resolved = resolveTokenFromConfigValue(typeof pcc.apiKey === "string" ? pcc.apiKey : undefined, envMap);
          return {
            endpointOk: baseUrl === `http://127.0.0.1:${activePort}/v1`,
            token: resolved?.token ?? "",
            source: resolved?.source ?? "none",
            envVar: resolved?.envVar,
          };
        }
      }
    } else if (normalized === "opencode") {
      const oc = await readJsonObjectSafe(this.paths.opencodeConfigPath());
      if (oc.kind === "ok") {
        const providerMap = oc.data.provider as Record<string, unknown> | undefined;
        const pcc = providerMap?.pcc as Record<string, unknown> | undefined;
        const opts = pcc?.options as Record<string, unknown> | undefined;
        if (opts && typeof opts === "object") {
          const baseUrl = typeof opts.baseURL === "string" ? opts.baseURL : undefined;
          const resolved = resolveTokenFromConfigValue(typeof opts.apiKey === "string" ? opts.apiKey : undefined, envMap);
          return {
            endpointOk: baseUrl === `http://127.0.0.1:${activePort}/v1`,
            token: resolved?.token ?? "",
            source: resolved?.source ?? "none",
            envVar: resolved?.envVar,
          };
        }
      }
    } else if (normalized === "claude") {
      const claude = await readJsonObjectSafe(this.paths.claudeSettingsPath());
      if (claude.kind === "ok") {
        const envObj = claude.data.env as Record<string, unknown> | undefined;
        const baseUrl = typeof envObj?.ANTHROPIC_BASE_URL === "string" ? envObj.ANTHROPIC_BASE_URL : undefined;
        if (baseUrl && /^http:\/\/127\.0\.0\.1:\d+/.test(baseUrl) && !isMagpieUrl(baseUrl)) {
          const resolved = resolveTokenFromConfigValue(
            typeof envObj?.ANTHROPIC_AUTH_TOKEN === "string" ? envObj.ANTHROPIC_AUTH_TOKEN : undefined,
            envMap,
          );
          return {
            endpointOk: baseUrl === `http://127.0.0.1:${activePort}`,
            token: resolved?.token ?? "",
            source: resolved?.source ?? "none",
            envVar: resolved?.envVar,
          };
        }
      }
    }
    const envToken = envMap[GATEWAY_TOKEN_ENV_VAR]?.trim() ?? "";
    return {
      endpointOk: null,
      token: envToken,
      source: envToken ? "env" : "none",
      envVar: envToken ? GATEWAY_TOKEN_ENV_VAR : undefined,
    };
  }

  async inspect(activePort: number, gatewayTokenEpoch: number, _expectedGatewayToken?: string): Promise<TargetInspection> { // 只读探测 Paseo metadataGeneration 六态与本地网关端口/纪元一致性
    const filePath = this.paths.paseoConfigPath();
    const files = await collectAnchors([filePath]);
    const readRes = await readJsonObjectSafe(filePath);
    const magpieRefs: MagpieReference[] = [];
    const parseErrors: Array<{ filePath: string; message: string }> = [];
    const notes: string[] = ["Paseo 宿主模式仅接管 metadataGeneration providers，mcp 维度不适用（not_applicable）"];
    let providersStatus: DimensionStatus = "unmanaged";

    if (readRes.kind === "missing") {
      providersStatus = "missing";
    } else if (readRes.kind === "parse_error") {
      providersStatus = "parse_error";
      parseErrors.push({ filePath, message: readRes.message });
    } else {
      const meta = extractMetadataGeneration(readRes.data);
      const providers = extractMetadataProviders(readRes.data); // 读取 metadataGeneration.providers[]
      let hasPccModel = false;
      let gatewayDrifted = false;
      let primaryPccProviderName = "";

      providers.forEach((item, idx) => { // 逐项检测 magpie/*、pcc/* 引用与可选端点 URL
        if (!item || typeof item !== "object" || Array.isArray(item)) return;
        const rec = item as Record<string, unknown>;
        const model = rec.model;
        if (typeof model === "string" && isMagpieModelRef(model)) {
          magpieRefs.push({
            dimension: "providers",
            filePath,
            location: `agents.metadataGeneration.providers[${idx}].model`,
            value: model,
          });
        } else if (typeof model === "string" && model.startsWith("pcc/")) {
          hasPccModel = true;
          if (!primaryPccProviderName && typeof rec.provider === "string") {
            primaryPccProviderName = rec.provider;
          }
        }
        const entryUrl = typeof rec.baseUrl === "string" ? rec.baseUrl : typeof rec.url === "string" ? rec.url : undefined;
        if (isMagpieUrl(entryUrl)) {
          magpieRefs.push({
            dimension: "providers",
            filePath,
            location: `agents.metadataGeneration.providers[${idx}].baseUrl`,
            value: entryUrl ?? "",
          });
        } else if (entryUrl && !isPccLocalUrl(entryUrl, activePort, "/v1")) {
          if (/^http:\/\/(?:127\.0\.0\.1|localhost):\d+/.test(entryUrl)) {
            gatewayDrifted = true;
            notes.push(`Paseo metadataGeneration 项本地端点未指向当前端口 ${activePort}`);
          }
        }
      });

      // 1) 检出历史残留在 config.json 中的未知键 pccGateway（会触发 Paseo strict schema 启动失败）
      const hasLegacyGwKey = hasLegacyPaseoGatewayKey(meta);
      const legacyGwMeta = extractLegacyPaseoGatewayMeta(meta);
      const expectedBaseUrl = `http://127.0.0.1:${activePort}/v1`;
      if (hasLegacyGwKey) {
        gatewayDrifted = true;
        notes.push("Paseo config.json 残留无效字段 agents.metadataGeneration.pccGateway（会触发 strict schema 校验失败），需重新接管清理");
        if (legacyGwMeta?.baseUrl && isMagpieUrl(legacyGwMeta.baseUrl)) {
          magpieRefs.push({
            dimension: "providers",
            filePath,
            location: "agents.metadataGeneration.pccGateway.baseUrl",
            value: legacyGwMeta.baseUrl,
          });
        }
      }

      // 2) 仅在 config.json 实际指向 pcc/* 时，从插件自有状态文件校验端口、URL 与 Token 纪元一致性（避免还原 config.json 后误报 drifted）
      const stateGwMeta = await this.readPaseoGatewayState();
      if (hasPccModel && stateGwMeta) {
        const portMismatch =
          (stateGwMeta.port !== undefined && stateGwMeta.port !== activePort) ||
          (stateGwMeta.baseUrl !== undefined && stateGwMeta.baseUrl !== expectedBaseUrl);
        const epochMismatch =
          stateGwMeta.tokenEpoch !== undefined && gatewayTokenEpoch > 0 && stateGwMeta.tokenEpoch !== gatewayTokenEpoch;
        if (portMismatch) {
          gatewayDrifted = true;
          notes.push(`Paseo 接管记录的网关端点与当前活跃端口 ${activePort} 不一致，需重新接管`);
        } else if (epochMismatch) {
          gatewayDrifted = true;
          notes.push(`Paseo 接管记录的网关 Token 纪元已过期（当前 #${gatewayTokenEpoch}），需重新接管`);
        }
      } else if (hasPccModel && primaryPccProviderName) {
        // 兼容尚无插件状态文件的旧配置：若其委托子 CLI 明确指向旧 PCC 端口则检出漂移
        const childCheck = await this.resolveChildProviderTokenAndPort(primaryPccProviderName, activePort);
        if (childCheck.endpointOk === false) {
          gatewayDrifted = true;
          notes.push(`Paseo 委托子提供方 ${primaryPccProviderName} 未指向当前活跃端口 ${activePort}`);
        }
      }

      const schemaValid = providers.length > 0 && PaseoMetadataProvidersArraySchema.safeParse(providers).success;
      if (hasPccModel && magpieRefs.length === 0 && schemaValid && !gatewayDrifted) {
        providersStatus = "taken_over"; // 结构合法、指向 pcc/*、端口/纪元一致且零 magpie/* 与 pccGateway 残留
      } else if (hasPccModel || hasLegacyGwKey) {
        providersStatus = "drifted"; // 存在 pcc/* 但端口/纪元漂移、残留未知键 pccGateway 或结构不完整
      } else if (magpieRefs.length > 0) {
        providersStatus = "magpie_managed";
      } else {
        providersStatus = "unmanaged";
      }
    }

    const dimensionStatuses: Record<TakeoverDimension, DimensionStatus> = {
      providers: providersStatus,
      mcp: "not_applicable", // Paseo 宿主模式不适用 MCP 接管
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

  async previewTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<PreviewTakeoverResult> {
    if (dims.includes("mcp")) { // 申请 mcp 维度立即拒绝 DIMENSION_NOT_APPLICABLE
      return {
        ok: true,
        allowed: false,
        code: "DIMENSION_NOT_APPLICABLE",
        message: "Paseo 宿主模式不适用 mcp 维度接管",
      };
    }

    const filePath = this.paths.paseoConfigPath();
    const preloaded = ctx.preloadedFiles ?? (await preloadManagedFiles([filePath])); // 单次预加载文件字节与锚点
    const readRes = await readJsonObjectSafe(filePath, preloaded);
    if (readRes.kind === "parse_error") {
      return { ok: true, allowed: false, code: "PARSE_ERROR", message: `Paseo config.json 语法错误: ${readRes.message}` };
    }

    const expectedFiles = await anchorsFromPreloaded([filePath], preloaded);
    const scopedRedactor = createPreviewScopedRedactor(ctx.redactor, [readRes.data]); // 纳入 Paseo config.json 自带未登记凭据（P1-2）
    const nextText = `${JSON.stringify(this.buildNextConfig(readRes.data, ctx), null, 2)}\n`;
    return {
      ok: true,
      allowed: true,
      targetId: this.targetId,
      dimensions: [...dims],
      expectedFiles,
      files: [
        buildPreviewFileDiff({ // 改动原因：改用统一有界结构化 Diff 构造器输出完整 PreviewFileDiff DTO（T02b-1）；业务背景：满足 TC-006.3 与三视图预览契约；影响范围：paseo.ts
          path: filePath, // Paseo config.json 路径
          existed: readRes.kind === "ok", // 变更前是否存在
          willCreate: readRes.kind === "missing", // 本次是否新建
          beforeText: readRes.rawText, // 变更前文本
          afterText: nextText, // 变更后文本
          redactor: scopedRedactor, // 本次预览作用域脱敏器
          dimension: "providers", // Paseo 固定归属 providers 维度
        }),
      ],
    };
  }

  async applyTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<void> {
    if (dims.includes("mcp")) throw new Error("DIMENSION_NOT_APPLICABLE: Paseo 不适用 mcp 维度");
    const filePath = this.paths.paseoConfigPath();
    const readRes = await readJsonObjectSafe(filePath, ctx.preloadedFiles);
    if (readRes.kind === "parse_error") throw new Error(`PARSE_ERROR: ${readRes.message}`);
    const nextText = `${JSON.stringify(this.buildNextConfig(readRes.data, ctx), null, 2)}\n`;
    await writeManagedTargetFile({ targetId: this.targetId, filePath, fileIndex: 0, content: nextText, ctx });
    // 将本地网关端口与纪元写入插件自有状态文件，严禁污染 ~/.paseo/config.json strict schema
    const statePayload = `${JSON.stringify(
      {
        baseUrl: `http://127.0.0.1:${ctx.activePort}/v1`,
        port: ctx.activePort,
        tokenEpoch: ctx.gatewayTokenEpoch,
      },
      null,
      2,
    )}\n`;
    await writeFileAtomic(this.paths.paseoGatewayStatePath(), statePayload, {
      ...ctx.fsOptions,
      fileMode: 0o600,
      opId: ctx.opId,
    });
  }

  async verifyEffectiveConfig(
    dims: TakeoverDimension[],
    activePort: number,
    _gatewayToken?: string,
    ctx?: TakeoverWriteContext,
  ): Promise<{ ok: true } | { ok: false; reason: string }> { // 读回校验 Paseo Zod 结构、当前网关端口/纪元与零 magpie/* 残留
    if (!dims.includes("providers")) return { ok: true };
    const readRes = await readJsonObjectSafe(this.paths.paseoConfigPath());
    if (readRes.kind !== "ok") return { ok: false, reason: "读回校验失败：Paseo config.json 不存在或语法损坏" };
    const meta = extractMetadataGeneration(readRes.data);
    const providers = extractMetadataProviders(readRes.data);
    const parsed = PaseoMetadataProvidersArraySchema.safeParse(providers); // 执行宿主 Zod 结构校验
    if (!parsed.success) {
      return { ok: false, reason: "读回校验失败：Paseo agents.metadataGeneration.providers 未通过结构校验" };
    }
    const hasPcc = parsed.data.some((item) => typeof item.model === "string" && item.model.startsWith("pcc/"));
    if (!hasPcc) {
      return { ok: false, reason: "读回校验失败：Paseo metadataGeneration 未包含 pcc/* 模型别名" };
    }
    const hasMagpie = parsed.data.some((item) => typeof item.model === "string" && isMagpieModelRef(item.model));
    if (hasMagpie) {
      return { ok: false, reason: "读回校验失败：Paseo metadataGeneration 仍残留 magpie/* 模型引用" };
    }
    const expectedBaseUrl = `http://127.0.0.1:${activePort}/v1`;
    if (hasLegacyPaseoGatewayKey(meta)) {
      return { ok: false, reason: "读回校验失败：Paseo config.json 不得包含未知字段 agents.metadataGeneration.pccGateway" };
    }
    const gwMeta = await this.readPaseoGatewayState();
    if (gwMeta) {
      if ((gwMeta.port !== undefined && gwMeta.port !== activePort) || (gwMeta.baseUrl && gwMeta.baseUrl !== expectedBaseUrl)) {
        return { ok: false, reason: `读回校验失败：Paseo 接管网关状态未指向当前活跃端口 ${activePort}` };
      }
      if (ctx?.gatewayTokenEpoch && gwMeta.tokenEpoch !== undefined && gwMeta.tokenEpoch !== ctx.gatewayTokenEpoch) {
        return { ok: false, reason: `读回校验失败：Paseo 接管网关 Token 纪元不匹配（期望 #${ctx.gatewayTokenEpoch}）` };
      }
    }
    for (const item of parsed.data) {
      const rec = item as Record<string, unknown>;
      const entryUrl = typeof rec.baseUrl === "string" ? rec.baseUrl : typeof rec.url === "string" ? rec.url : undefined;
      if (isMagpieUrl(entryUrl)) {
        return { ok: false, reason: "读回校验失败：Paseo metadataGeneration 项仍指向 Magpie 3425" };
      }
      if (entryUrl && /^http:\/\/(?:127\.0\.0\.1|localhost):\d+/.test(entryUrl) && !isPccLocalUrl(entryUrl, activePort, "/v1")) {
        return { ok: false, reason: `读回校验失败：Paseo metadataGeneration 项本地端点未指向 ${expectedBaseUrl}` };
      }
    }
    return { ok: true };
  }

  async resolveEffectiveProbes(activePort: number): Promise<EffectiveProbeDescriptor[]> { // 按 Paseo 磁盘配置解析退场探测端点与有效凭据
    const readRes = await readJsonObjectSafe(this.paths.paseoConfigPath());
    if (readRes.kind !== "ok") {
      return [
        {
          dimension: "providers",
          endpointPath: "/v1/models",
          method: "GET",
          token: "",
          source: "none",
          reason: "Paseo config.json 缺失或解析失败",
        },
      ];
    }
    const meta = extractMetadataGeneration(readRes.data);
    const providers = extractMetadataProviders(readRes.data);
    const parsed = PaseoMetadataProvidersArraySchema.safeParse(providers);
    const pccEntry = parsed.success
      ? parsed.data.find((item) => typeof item.model === "string" && item.model.startsWith("pcc/"))
      : undefined;
    const hasMagpie = parsed.success
      ? parsed.data.some((item) => typeof item.model === "string" && isMagpieModelRef(item.model))
      : false;
    const hasLegacyGwKey = hasLegacyPaseoGatewayKey(meta);
    const gwMeta = await this.readPaseoGatewayState();
    const expectedBaseUrl = `http://127.0.0.1:${activePort}/v1`;
    const gwPortOk =
      !hasLegacyGwKey &&
      (!gwMeta || ((gwMeta.port === undefined || gwMeta.port === activePort) && (!gwMeta.baseUrl || gwMeta.baseUrl === expectedBaseUrl)));

    const childInfo = pccEntry
      ? await this.resolveChildProviderTokenAndPort(pccEntry.provider, activePort)
      : { endpointOk: null, token: "", source: "none" as const, envVar: undefined };
    const envToken = this.paths.getEnv()[GATEWAY_TOKEN_ENV_VAR]?.trim() ?? "";
    const effectiveToken = childInfo.token || envToken;
    const effectiveSource = childInfo.token ? childInfo.source : envToken ? "env" : "none";
    const effectiveEnvVar = childInfo.token ? childInfo.envVar : envToken ? GATEWAY_TOKEN_ENV_VAR : undefined;

    const endpointOk = Boolean(pccEntry) && !hasMagpie && gwPortOk && childInfo.endpointOk !== false;
    return [
      {
        dimension: "providers",
        endpointPath: "/v1/models",
        method: "GET",
        token: endpointOk ? effectiveToken : "",
        source: effectiveSource,
        envVar: effectiveEnvVar,
        reason: !pccEntry
          ? "Paseo metadataGeneration 未指向 pcc/* 模型"
          : hasMagpie
            ? "Paseo metadataGeneration 仍残留 magpie/* 引用"
            : !gwPortOk || childInfo.endpointOk === false
              ? `Paseo 本地网关端点未指向当前活跃端口 ${activePort}`
              : !effectiveToken
                ? "Paseo providers 缺少有效网关 Token"
                : undefined,
      },
    ];
  }
}
