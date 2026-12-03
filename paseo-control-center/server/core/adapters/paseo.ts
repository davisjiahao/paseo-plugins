import { z } from "zod"; // 引入 Zod 校验 Paseo metadataGeneration.providers 合法结构
import { isMagpieModelRef } from "../../../shared/magpie-detect"; // 引入 magpie/* 模型引用判定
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
  buildPreviewFileDiff, // 改动原因：接入结构化有界预览 Diff 引擎（03 §5.1）；业务背景：T02b-1；影响范围：paseo.ts
  clonePlainObject,
  collectAnchors,
  computeEffectiveFingerprint,
  createPreviewScopedRedactor, // 改动原因：预览作用域纳入 Paseo config.json 自带未登记凭据（P1-2）；影响范围：paseo.ts
  preloadManagedFiles,
  readJsonObjectSafe,
  writeManagedTargetFile,
  type ClientAdapter,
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

function extractMetadataProviders(data: Record<string, unknown>): unknown[] { // 安全提取 agents.metadataGeneration.providers 数组
  const agents = data.agents;
  if (!agents || typeof agents !== "object" || Array.isArray(agents)) return [];
  const meta = (agents as Record<string, unknown>).metadataGeneration;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return [];
  const providers = (meta as Record<string, unknown>).providers;
  return Array.isArray(providers) ? providers : [];
}

export class PaseoClientAdapter implements ClientAdapter { // Paseo 宿主配置适配器
  readonly targetId = "paseo" as const; // 目标 ID
  readonly displayName = "Paseo Host"; // 展示名称
  readonly applicableDimensions: readonly TakeoverDimension[] = ["providers"] as const; // 宿主模式仅适用 providers，mcp 严格不适用

  constructor(private readonly paths: PathResolver) {} // 注入路径解析器

  getManagedFiles(_dimensions?: readonly TakeoverDimension[]): string[] { // 返回受管配置文件列表
    return [this.paths.paseoConfigPath()]; // 单文件 ~/.paseo/config.json
  }

  private buildNextConfig(existing: Record<string, unknown> | null): Record<string, unknown> { // 将 metadataGeneration.providers 中 magpie/* 切换为 pcc/* 并保留 thinkingOptionId 等字段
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

    let hasPccEntry = false; // 记录映射后是否已有 pcc/* 项
    const mapped = rawProviders.map((item) => { // 逐项迁移保留原 provider 与 thinkingOptionId
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      const rec = { ...(item as Record<string, unknown>) };
      if (typeof rec.model === "string" && isMagpieModelRef(rec.model)) {
        rec.model = `pcc/${rec.model.slice("magpie/".length)}`; // 切换 magpie/group/normal -> pcc/group/normal
        hasPccEntry = true;
      } else if (typeof rec.model === "string" && rec.model.startsWith("pcc/")) {
        hasPccEntry = true;
      }
      return rec;
    });

    if (mapped.length === 0) { // Missing 新建或原本无配置时创建合法默认项（指向已迁移子 CLI pi）
      mapped.push({ provider: "pi", model: "pcc/group/normal" });
      hasPccEntry = true;
    } else if (!hasPccEntry) { // 存在非 magpie 项时更新首项 model 指向 pcc/group/normal 以使接管生效
      const first = mapped[0];
      if (first && typeof first === "object" && !Array.isArray(first)) {
        mapped[0] = { ...(first as Record<string, unknown>), model: "pcc/group/normal" };
      }
    }

    meta.providers = mapped; // 写回 providers 数组
    agents.metadataGeneration = meta; // 写回 metadataGeneration
    next.agents = agents; // 写回 agents
    return next;
  }

  async inspect(activePort: number, gatewayTokenEpoch: number): Promise<TargetInspection> { // 只读探测 Paseo metadataGeneration 六态
    const filePath = this.paths.paseoConfigPath();
    const files = await collectAnchors([filePath]);
    const readRes = await readJsonObjectSafe(filePath);
    const magpieRefs: MagpieReference[] = [];
    const parseErrors: Array<{ filePath: string; message: string }> = [];
    let providersStatus: DimensionStatus = "unmanaged";

    if (readRes.kind === "missing") {
      providersStatus = "missing";
    } else if (readRes.kind === "parse_error") {
      providersStatus = "parse_error";
      parseErrors.push({ filePath, message: readRes.message });
    } else {
      const providers = extractMetadataProviders(readRes.data); // 读取 metadataGeneration.providers[]
      let hasPccModel = false;

      providers.forEach((item, idx) => { // 逐项检测 magpie/* 与 pcc/* 引用
        if (!item || typeof item !== "object" || Array.isArray(item)) return;
        const model = (item as Record<string, unknown>).model;
        if (typeof model === "string" && isMagpieModelRef(model)) {
          magpieRefs.push({
            dimension: "providers",
            filePath,
            location: `agents.metadataGeneration.providers[${idx}].model`,
            value: model,
          });
        } else if (typeof model === "string" && model.startsWith("pcc/")) {
          hasPccModel = true;
        }
      });

      const schemaValid = providers.length > 0 && PaseoMetadataProvidersArraySchema.safeParse(providers).success;
      if (hasPccModel && magpieRefs.length === 0 && schemaValid) {
        providersStatus = "taken_over"; // 结构合法、指向 pcc/* 且零 magpie/* 残留
      } else if (hasPccModel) {
        providersStatus = "drifted"; // 存在 pcc/* 但仍残留 magpie/* 或结构不完整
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
      notes: ["Paseo 宿主模式仅接管 metadataGeneration providers，mcp 维度不适用（not_applicable）"],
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
    const nextText = `${JSON.stringify(this.buildNextConfig(readRes.data), null, 2)}\n`;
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
    const nextText = `${JSON.stringify(this.buildNextConfig(readRes.data), null, 2)}\n`;
    await writeManagedTargetFile({ targetId: this.targetId, filePath, fileIndex: 0, content: nextText, ctx });
  }

  async verifyEffectiveConfig(dims: TakeoverDimension[]): Promise<{ ok: true } | { ok: false; reason: string }> { // 读回校验 Paseo Zod 结构与零 magpie/* 残留
    if (!dims.includes("providers")) return { ok: true };
    const readRes = await readJsonObjectSafe(this.paths.paseoConfigPath());
    if (readRes.kind !== "ok") return { ok: false, reason: "读回校验失败：Paseo config.json 不存在或语法损坏" };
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
    return { ok: true };
  }
}
