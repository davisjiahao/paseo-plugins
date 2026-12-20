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
  anchorsFromPreloaded,
  buildPreviewFileDiff, // 改动原因：接入结构化有界预览 Diff 引擎（03 §5.1）；业务背景：T02b-1；影响范围：agy.ts
  clonePlainObject,
  collectAnchors,
  computeEffectiveFingerprint,
  createPreviewScopedRedactor, // 改动原因：预览作用域纳入 AGY mcp_config.json 自带未登记凭据（P1-2）；影响范围：agy.ts
  isLegacyMagpieMcpEntry,
  preloadManagedFiles,
  readJsonObjectSafe,
  resolveTokenFromConfigValue,
  verifyGatewayBearerToken,
  writeManagedTargetFile,
  type ClientAdapter,
  type EffectiveProbeDescriptor,
  type TakeoverWriteContext,
} from "./types"; // 引入适配器统一接口与通用工具（含 S12 凭据解析辅助）

// 改动原因：实现 Antigravity (AGY 1.5.20) 客户端适配器并统一兼容 url/serverUrl（修复 S05/S12）；业务背景：AGY 仅适用 mcp 维度（providers 固定 not_applicable，保留原生 oauth-personal），接管 ~/.gemini/config/mcp_config.json 并移除活动 3425 条目（03 §2.5 / TC-001..002）；影响范围：server/core/adapters/

export function resolveAgyServerUrl(entry: unknown): { url: string; field: "url" | "serverUrl" } | null { // 共享解析 AGY MCP 条目的有效 URL（统一兼容 url 与 serverUrl，修复 S05）
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null; // 非普通对象条目无有效 URL
  const rec = entry as Record<string, unknown>; // 窄化为对象记录
  if (typeof rec.url === "string" && rec.url.trim().length > 0) { // 优先读取标准 url 字段
    return { url: rec.url, field: "url" }; // 返回 url 字段及其位置名
  }
  if (typeof rec.serverUrl === "string" && rec.serverUrl.trim().length > 0) { // 兼容 AGY serverUrl 写法（02 §1.2）
    return { url: rec.serverUrl, field: "serverUrl" }; // 返回 serverUrl 字段及其位置名
  }
  return null; // 未配置任何 URL 字段
}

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

    // 仅移除指向本地 Magpie 3425 或历史本地 Magpie 特征的条目，保留用户指向远端服务的同名条目
    for (const [name, entry] of Object.entries(servers)) {
      if (name === "pcc") continue; // 保留待更新的 pcc 槽
      if (isLegacyMagpieMcpEntry(name, entry)) {
        delete servers[name]; // 移除活动 Magpie 项
      }
    }

    // inline-only：Antigravity mcp_config.json 原生协议不支持 HTTP headers 环境变量占位符展开，
    // 因此即使 ctx.useEnvRef=true 也必须写入内联 Bearer Token，并依赖 inspect 的 Token 漂移检测支撑一键轮换。
    servers.pcc = {
      url: `http://127.0.0.1:${ctx.activePort}/mcp/agy`,
      headers: {
        Authorization: `Bearer ${ctx.gatewayToken}`,
      },
    };
    next.mcpServers = servers; // 写回 mcpServers
    return next; // 返回新配置对象
  }

  async inspect(activePort: number, gatewayTokenEpoch: number, expectedGatewayToken?: string): Promise<TargetInspection> { // 只读探测 AGY 配置六态、Token 漂移与 Magpie 引用
    const filePath = this.paths.agyMcpConfigPath(); // 目标文件路径
    const files = await collectAnchors([filePath]); // 采集文件锚点
    const readRes = await readJsonObjectSafe(filePath); // 只读解析 JSON
    const magpieRefs: MagpieReference[] = []; // 收集 Magpie 引用
    const parseErrors: Array<{ filePath: string; message: string }> = []; // 收集语法错误
    const notes: string[] = [
      "AGY 保留原生 oauth-personal 鉴权，providers 维度不适用（not_applicable）",
      "AGY mcp_config.json 为 inline-only 格式（不支持 env 占位符），轮换网关 Token 后需重新接管",
    ];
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
      let pccMatchesCurrent = false; // pcc 条目是否指向当前端口并带有效且匹配的 Bearer 头

      for (const [name, val] of Object.entries(servers)) { // 逐项检测 PCC 与 Magpie 3425 引用（兼容 url 与 serverUrl，修复 S05）
        if (!val || typeof val !== "object" || Array.isArray(val)) continue;
        const rec = val as Record<string, unknown>;
        const resolvedUrl = resolveAgyServerUrl(rec); // 通过共享 helper 解析有效 URL 字段
        const url = resolvedUrl?.url; // 提取有效 URL 字符串
        const urlField = resolvedUrl?.field ?? "url"; // 记录命中的字段名用于定位
        const headers = rec.headers && typeof rec.headers === "object" ? (rec.headers as Record<string, unknown>) : undefined;
        const auth = typeof headers?.Authorization === "string" ? headers.Authorization : "";

        if (isMagpieUrl(url)) { // 命中活动 Magpie 3425 引用（含 serverUrl 与非 magpie 名称，修复 S05）
          magpieRefs.push({
            dimension: "mcp",
            filePath,
            location: `mcpServers.${name}.${urlField}`, // 精确报告命中的 url 或 serverUrl 字段
            value: url ?? "",
          });
        }

        if (name === "pcc" || isPccLocalUrl(url, activePort)) { // 检测 pcc 条目语义
          hasPccEntry = true;
          if (name === "pcc" && url === `http://127.0.0.1:${activePort}/mcp/agy` && auth.startsWith("Bearer ")) {
            const tokenCheck = verifyGatewayBearerToken(auth, expectedGatewayToken, this.paths.getEnv());
            if (tokenCheck.status === "matched") {
              pccMatchesCurrent = true;
            } else if (tokenCheck.status === "env_unset") {
              pccMatchesCurrent = true;
              if (tokenCheck.reason) notes.push(`mcp: ${tokenCheck.reason}`);
            } else if (tokenCheck.reason) {
              notes.push(`mcp: ${tokenCheck.reason}`);
            }
          }
        } else if (typeof url === "string" && !isMagpieUrl(url) && /^http:\/\/127\.0\.0\.1:\d+\/mcp\/agy/.test(url)) {
          hasPccEntry = true; // 仅非 3425 的旧 PCC 本地端口才触发 Drifted，避免误把 Magpie 3425 判为 Drifted（修复 S05）
        }
      }

      if (pccMatchesCurrent && magpieRefs.length === 0) {
        mcpStatus = "taken_over"; // 有效指向当前端口、Token 匹配且无 3425 残留
      } else if (hasPccEntry) {
        mcpStatus = "drifted"; // 存在 pcc 配置但端口/Token 偏离、缺鉴权头或仍残余 3425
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
      notes,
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
    const preloaded = ctx.preloadedFiles ?? (await preloadManagedFiles([filePath])); // 单次预加载文件字节与锚点
    const readRes = await readJsonObjectSafe(filePath, preloaded); // 只读解析
    if (readRes.kind === "parse_error") { // 语法损坏拒绝接管
      return {
        ok: true,
        allowed: false,
        code: "PARSE_ERROR",
        message: `AGY 配置文件语法错误，已拒绝接管: ${readRes.message}`,
      };
    }

    const expectedFiles = await anchorsFromPreloaded([filePath], preloaded); // 从预加载派生版本锚点
    const scopedRedactor = createPreviewScopedRedactor(ctx.redactor, [readRes.data]); // 纳入 AGY mcp_config.json 自带未登记凭据（P1-2）
    const nextConfig = this.buildNextConfig(readRes.data, ctx); // 构造新配置
    const nextText = `${JSON.stringify(nextConfig, null, 2)}\n`; // 序列化新 JSON

    const warnings = ctx.useEnvRef
      ? ["AGY mcp_config.json 为 inline-only 格式（不支持 env 占位符），已写入内联网关令牌；轮换 Token 后请重新接管"]
      : [];

    return {
      ok: true,
      allowed: true,
      targetId: this.targetId,
      dimensions: [...dims],
      expectedFiles,
      files: [
        buildPreviewFileDiff({ // 改动原因：改用统一有界结构化 Diff 构造器输出完整 PreviewFileDiff DTO（T02b-1）；业务背景：满足 TC-006.3 与三视图预览契约；影响范围：agy.ts
          path: filePath, // AGY 配置文件路径
          existed: readRes.kind === "ok", // 变更前是否存在
          willCreate: readRes.kind === "missing", // 本次是否新建
          beforeText: readRes.rawText, // 变更前文本
          afterText: nextText, // 变更后文本
          redactor: scopedRedactor, // 本次预览作用域脱敏器
          dimension: "mcp", // AGY 固定归属 mcp 维度
        }),
      ],
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async applyTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<void> { // 原子写入 AGY mcp_config.json
    if (dims.includes("providers")) { // 防御性校验
      throw new Error("DIMENSION_NOT_APPLICABLE: AGY 不适用 providers 维度");
    }
    const filePath = this.paths.agyMcpConfigPath(); // 目标路径
    const readRes = await readJsonObjectSafe(filePath, ctx.preloadedFiles); // 复用事务预加载现状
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
    const pccUrl = resolveAgyServerUrl(pcc)?.url; // 统一解析 pcc 的 url 或 serverUrl（修复 S05）
    if (!pcc || pccUrl !== expectedUrl) {
      return { ok: false, reason: `读回校验失败：mcpServers.pcc 有效端点未指向 ${expectedUrl}` };
    }
    const headers = pcc.headers as Record<string, unknown> | undefined;
    const auth = typeof headers?.Authorization === "string" ? headers.Authorization : "";
    const tokenCheck = verifyGatewayBearerToken(auth, gatewayToken, this.paths.getEnv()); // 常量时间校验 AGY 实际生效 Bearer 凭据
    if (!auth.startsWith("Bearer ") || !tokenCheck.ok) {
      return { ok: false, reason: "读回校验失败：mcpServers.pcc.headers.Authorization 未匹配当前本地网关 Token" };
    }
    for (const [name, entry] of Object.entries(servers)) { // 核对零活动 3425 残留（兼容 url 与 serverUrl，修复 S05）
      const resolvedUrl = resolveAgyServerUrl(entry); // 统一解析条目有效 URL
      if (isMagpieUrl(resolvedUrl?.url)) {
        return { ok: false, reason: `读回校验失败：残留活动 Magpie 3425 MCP 条目 (${name}.${resolvedUrl?.field ?? "url"})` };
      }
    }
    return { ok: true }; // 语义与语法双重校验通过
  }

  async resolveEffectiveProbes(activePort: number): Promise<EffectiveProbeDescriptor[]> { // 解析 AGY 实际磁盘配置中的 MCP 端点与静态/环境凭据（修复 S12）
    const readRes = await readJsonObjectSafe(this.paths.agyMcpConfigPath()); // 只读读取 AGY MCP 配置
    const expectedUrl = `http://127.0.0.1:${activePort}/mcp/agy`; // 期望指向当前活跃端口
    if (readRes.kind !== "ok") { // 文件缺失或损坏直接返回不可探测描述
      return [
        {
          dimension: "mcp",
          endpointPath: "/mcp/agy",
          method: "POST",
          body: JSON.stringify({ jsonrpc: "2.0", id: "retire-probe", method: "ping" }),
          token: "",
          source: "none",
          reason: "AGY mcp_config.json 缺失或解析失败",
        },
      ];
    }
    const servers =
      readRes.data.mcpServers && typeof readRes.data.mcpServers === "object" && !Array.isArray(readRes.data.mcpServers)
        ? (readRes.data.mcpServers as Record<string, unknown>)
        : {}; // 提取 mcpServers 对象
    const pcc = servers.pcc && typeof servers.pcc === "object" && !Array.isArray(servers.pcc)
      ? (servers.pcc as Record<string, unknown>)
      : null; // 提取 pcc 条目
    const pccUrl = resolveAgyServerUrl(pcc)?.url; // 统一解析 url/serverUrl（对齐 S05）
    const headers = pcc?.headers && typeof pcc.headers === "object" ? (pcc.headers as Record<string, unknown>) : undefined; // 提取请求头
    const auth = typeof headers?.Authorization === "string" ? headers.Authorization : undefined; // 读取静态或占位 Authorization 头
    const resolved = auth && /^Bearer\s+/i.test(auth) ? resolveTokenFromConfigValue(auth, this.paths.getEnv()) : null; // 提取真实生效 Bearer Token
    return [
      {
        dimension: "mcp",
        endpointPath: "/mcp/agy",
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: "retire-probe", method: "ping" }),
        token: pccUrl === expectedUrl && resolved ? resolved.token : "", // 端点或凭据缺失时置空以触发真实 401/阻断
        source: resolved?.source ?? "none",
        envVar: resolved?.envVar,
        reason: pccUrl !== expectedUrl ? `AGY mcpServers.pcc 未指向 ${expectedUrl}` : !resolved?.token ? "AGY 缺少有效 Bearer Token" : undefined,
      },
    ];
  }
}
