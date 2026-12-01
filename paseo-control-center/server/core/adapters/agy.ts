import { isMagpieUrl, isPccLocalUrl } from "../../../shared/magpie-detect"; // 引入 Magpie 与 PCC 本地端点检测工具
import type {
  DimensionStatus,
  MagpieReference,
  PreviewTakeoverResult,
  TakeoverDimension,
  TargetInspection,
} from "../../../shared/types"; // 引入目标探测与预览契约类型
import type { PathResolver } from "../paths"; // 引入可注入路径解析器
import {
  aggregateTargetStatus,
  buildRedactedDiff,
  clonePlainObject,
  collectAnchors,
  computeEffectiveFingerprint,
  readJsonObjectSafe,
  writeManagedTargetFile,
  type ClientAdapter,
  type TakeoverWriteContext,
} from "./types"; // 引入适配器统一接口与通用工具

// 改动原因：实现 Antigravity (AGY 1.5.20) 客户端适配器；业务背景：AGY 仅适用 mcp 维度（providers 固定 not_applicable，保留原生 oauth-personal），接管 ~/.gemini/config/mcp_config.json 并移除活动 3425 条目（03 §2.5 / TC-001..002）；影响范围：server/core/adapters/

export class AgyClientAdapter implements ClientAdapter { // Antigravity 客户端适配器
  readonly targetId = "agy" as const; // 目标 ID
  readonly displayName = "Antigravity (AGY)"; // 展示名称
  readonly applicableDimensions: readonly TakeoverDimension[] = ["mcp"] as const; // 仅适用 mcp，providers 严格不适用

  constructor(private readonly paths: PathResolver) {} // 注入路径解析器

  getManagedFiles(_dimensions?: readonly TakeoverDimension[]): string[] { // 返回 AGY 受管配置文件列表
    return [this.paths.agyMcpConfigPath()]; // 仅管理 ~/.gemini/config/mcp_config.json
  }

  private buildNextConfig(existing: Record<string, unknown> | null, ctx: TakeoverWriteContext): Record<string, unknown> { // 构造接管后的 mcp_config.json 对象
    const next = clonePlainObject(existing); // 复制原配置保留无关字段
    const rawServers = next.mcpServers; // 读取既有 mcpServers
    const servers: Record<string, unknown> =
      rawServers && typeof rawServers === "object" && !Array.isArray(rawServers)
        ? { ...(rawServers as Record<string, unknown>) }
        : {}; // 规范化 mcpServers 对象

    // 移除指向 Magpie 3425 的活动条目（如 mcpServers.magpie），原内容已完整保留在快照中
    for (const [name, entry] of Object.entries(servers)) {
      if (name === "pcc") continue; // 保留待更新的 pcc 槽
      const rec = entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as Record<string, unknown>) : null;
      const url = typeof rec?.url === "string" ? rec.url : undefined;
      if (isMagpieUrl(url) || name.toLowerCase() === "magpie") {
        delete servers[name]; // 移除活动 Magpie 项
      }
    }

    // 写入标准 PCC MCP 端点与本机网关 Bearer 鉴权头（按 03 §2.5 / TC-002 要求）
    servers.pcc = {
      url: `http://127.0.0.1:${ctx.activePort}/mcp/agy`,
      headers: {
        Authorization: `Bearer ${ctx.gatewayToken}`,
      },
    };
    next.mcpServers = servers; // 写回 mcpServers
    return next; // 返回新配置对象
  }

  async inspect(activePort: number, gatewayTokenEpoch: number): Promise<TargetInspection> { // 只读探测 AGY 配置六态与 Magpie 引用
    const filePath = this.paths.agyMcpConfigPath(); // 目标文件路径
    const files = await collectAnchors([filePath]); // 采集文件锚点
    const readRes = await readJsonObjectSafe(filePath); // 只读解析 JSON
    const magpieRefs: MagpieReference[] = []; // 收集 Magpie 引用
    const parseErrors: Array<{ filePath: string; message: string }> = []; // 收集语法错误
    let mcpStatus: DimensionStatus = "unmanaged"; // 默认 mcp 维度态

    if (readRes.kind === "missing") { // 文件不存在
      mcpStatus = "missing";
    } else if (readRes.kind === "parse_error") { // JSON 损坏
      mcpStatus = "parse_error";
      parseErrors.push({ filePath, message: readRes.message });
    } else {
      const rawServers = readRes.data.mcpServers; // 读取 mcpServers
      const servers =
        rawServers && typeof rawServers === "object" && !Array.isArray(rawServers)
          ? (rawServers as Record<string, unknown>)
          : {}; // 提取服务表

      let hasPccEntry = false; // 是否存在 pcc 条目
      let pccMatchesCurrent = false; // pcc 条目是否指向当前端口并带合法 Bearer 头

      for (const [name, val] of Object.entries(servers)) { // 逐项检测 PCC 与 Magpie 3425 引用
        if (!val || typeof val !== "object" || Array.isArray(val)) continue;
        const rec = val as Record<string, unknown>;
        const url = typeof rec.url === "string" ? rec.url : undefined;
        const headers = rec.headers && typeof rec.headers === "object" ? (rec.headers as Record<string, unknown>) : undefined;
        const auth = typeof headers?.Authorization === "string" ? headers.Authorization : "";

        if (isMagpieUrl(url)) { // 命中活动 Magpie 3425 引用
          magpieRefs.push({
            dimension: "mcp",
            filePath,
            location: `mcpServers.${name}.url`,
            value: url ?? "",
          });
        }

        if (name === "pcc" || isPccLocalUrl(url, activePort)) { // 检测 pcc 条目语义
          hasPccEntry = true;
          if (
            name === "pcc" &&
            url === `http://127.0.0.1:${activePort}/mcp/agy` &&
            auth.startsWith("Bearer ") &&
            auth.length > "Bearer ".length
          ) {
            pccMatchesCurrent = true; // 精确指向当前活跃端口且含 Bearer 授权头
          }
        } else if (typeof url === "string" && /^http:\/\/127\.0\.0\.1:\d+\/mcp\/agy/.test(url)) {
          hasPccEntry = true; // 指向旧 PCC 端口触发 Drifted
        }
      }

      if (pccMatchesCurrent && magpieRefs.length === 0) {
        mcpStatus = "taken_over"; // 有效指向当前端口且无 3425 残留
      } else if (hasPccEntry) {
        mcpStatus = "drifted"; // 存在 pcc 配置但端口偏离、缺鉴权头或仍残余 3425
      } else if (magpieRefs.length > 0) {
        mcpStatus = "magpie_managed"; // 指向 Magpie 3425
      } else {
        mcpStatus = "unmanaged"; // 普通第三方/本地 MCP 配置
      }
    }

    const dimensionStatuses: Record<TakeoverDimension, DimensionStatus> = {
      providers: "not_applicable", // AGY 原生 oauth-personal 不接管 LLM providers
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
      notes: ["AGY 保留原生 oauth-personal 鉴权，providers 维度不适用（not_applicable）"],
    };
  }

  async previewTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<PreviewTakeoverResult> { // 只读生成预览锚点与脱敏 Diff
    if (dims.includes("providers")) { // 申请 providers 维度立即返回 DIMENSION_NOT_APPLICABLE
      return {
        ok: true,
        allowed: false,
        code: "DIMENSION_NOT_APPLICABLE",
        message: "AGY 保留原生 oauth-personal，不适用 providers 维度接管",
      };
    }

    const filePath = this.paths.agyMcpConfigPath(); // 目标配置路径
    const readRes = await readJsonObjectSafe(filePath); // 只读解析
    if (readRes.kind === "parse_error") { // 语法损坏拒绝接管
      return {
        ok: true,
        allowed: false,
        code: "PARSE_ERROR",
        message: `AGY 配置文件语法错误，已拒绝接管: ${readRes.message}`,
      };
    }

    const expectedFiles = await collectAnchors([filePath]); // 采集版本锚点
    const nextConfig = this.buildNextConfig(readRes.data, ctx); // 构造新配置
    const nextText = `${JSON.stringify(nextConfig, null, 2)}\n`; // 序列化新 JSON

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

  async applyTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<void> { // 原子写入 AGY mcp_config.json
    if (dims.includes("providers")) { // 防御性校验
      throw new Error("DIMENSION_NOT_APPLICABLE: AGY 不适用 providers 维度");
    }
    const filePath = this.paths.agyMcpConfigPath(); // 目标路径
    const readRes = await readJsonObjectSafe(filePath); // 读取现状
    if (readRes.kind === "parse_error") {
      throw new Error(`PARSE_ERROR: ${readRes.message}`);
    }
    const nextText = `${JSON.stringify(this.buildNextConfig(readRes.data, ctx), null, 2)}\n`; // 生成目标文本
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
  ): Promise<{ ok: true } | { ok: false; reason: string }> { // 语法+有效语义读回校验
    if (!dims.includes("mcp")) return { ok: true }; // 无需检验
    const filePath = this.paths.agyMcpConfigPath(); // 读回磁盘文件
    const readRes = await readJsonObjectSafe(filePath); // 解析 JSON
    if (readRes.kind !== "ok") {
      return { ok: false, reason: "读回校验失败：AGY mcp_config.json 不存在或 JSON 语法错误" };
    }
    const servers = readRes.data.mcpServers as Record<string, unknown> | undefined; // 读取服务表
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
      return { ok: false, reason: "读回校验失败：缺少 mcpServers 对象" };
    }
    const pcc = servers.pcc as Record<string, unknown> | undefined; // 核对 pcc 条目
    const expectedUrl = `http://127.0.0.1:${activePort}/mcp/agy`; // 预期本地端点
    if (!pcc || pcc.url !== expectedUrl) {
      return { ok: false, reason: `读回校验失败：mcpServers.pcc.url 未指向 ${expectedUrl}` };
    }
    const headers = pcc.headers as Record<string, unknown> | undefined;
    const auth = typeof headers?.Authorization === "string" ? headers.Authorization : "";
    if (!auth.startsWith("Bearer ") || (gatewayToken && auth !== `Bearer ${gatewayToken}`)) {
      return { ok: false, reason: "读回校验失败：mcpServers.pcc.headers.Authorization 未匹配当前本地网关 Token" };
    }
    for (const [name, entry] of Object.entries(servers)) { // 核对零活动 3425 残留
      const rec = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null;
      if (isMagpieUrl(typeof rec?.url === "string" ? rec.url : undefined)) {
        return { ok: false, reason: `读回校验失败：残留活动 Magpie 3425 MCP 条目 (${name})` };
      }
    }
    return { ok: true }; // 语义与语法双重校验通过
  }
}
