import { isMagpieUrl, isPccLocalUrl } from "../../../shared/magpie-detect"; // 引入 Magpie 与 PCC 本地端点判定
import type {
  DimensionStatus,
  MagpieReference,
  PreviewFileDiff,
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
} from "./types"; // 引入适配器基线工具（含凭据解析与探测描述符，服务 S04/S12）

// 改动原因：实现 Claude Code (2.1.332) 双文件适配器（~/.claude/settings.json 管 providers、~/.claude.json 管 mcp）；业务背景：支持双维/单维独立接管与多文件原子回滚（03 §2.5 / TC-001..004）；影响范围：server/core/adapters/

export class ClaudeClientAdapter implements ClientAdapter { // Claude Code 客户端适配器
  readonly targetId = "claude" as const; // 目标 ID
  readonly displayName = "Claude Code"; // 展示名称
  readonly applicableDimensions: readonly TakeoverDimension[] = ["providers", "mcp"] as const; // 双维度均适用

  constructor(private readonly paths: PathResolver) {} // 注入路径解析器

  getManagedFiles(dimensions?: readonly TakeoverDimension[]): string[] { // 按维度精确返回涉及的配置文件列表（确保单维接管不触碰另一文件）
    const dims = dimensions && dimensions.length > 0 ? dimensions : this.applicableDimensions; // 省略时返回全量受管文件
    const files: string[] = []; // 按固定顺序收集路径
    if (dims.includes("providers")) files.push(this.paths.claudeSettingsPath()); // providers -> ~/.claude/settings.json
    if (dims.includes("mcp")) files.push(this.paths.claudeJsonPath()); // mcp -> ~/.claude.json
    return files; // 返回受管路径列表
  }

  private buildNextSettings(existing: Record<string, unknown> | null, ctx: TakeoverWriteContext): Record<string, unknown> { // 构造接管后的 ~/.claude/settings.json
    const next = clonePlainObject(existing); // 复制原对象保留 hooks/permissions 等字段
    const rawEnv = next.env; // 读取原 env 映射
    const env: Record<string, unknown> =
      rawEnv && typeof rawEnv === "object" && !Array.isArray(rawEnv)
        ? { ...(rawEnv as Record<string, unknown>) }
        : {}; // 规范化 env 对象

    env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${ctx.activePort}`; // 切换 Anthropic 网关基址
    env.ANTHROPIC_AUTH_TOKEN = ctx.useEnvRef ? `\${${ctx.envVarName}}` : ctx.gatewayToken; // 优先环境变量占位符，否则局部 Token
    next.env = env; // 写回 env
    return next; // 返回新配置对象
  }

  private buildNextClaudeJson(existing: Record<string, unknown> | null, ctx: TakeoverWriteContext): Record<string, unknown> { // 构造接管后的 ~/.claude.json
    const next = clonePlainObject(existing); // 复制原对象保留项目与 UI 状态
    const rawServers = next.mcpServers; // 读取既有 mcpServers
    const servers: Record<string, unknown> =
      rawServers && typeof rawServers === "object" && !Array.isArray(rawServers)
        ? { ...(rawServers as Record<string, unknown>) }
        : {}; // 规范化 mcpServers 对象

    for (const [name, entry] of Object.entries(servers)) { // 移除所有指向 Magpie 3425 的旧 MCP 项（原值已存快照）
      if (name === "pcc") continue;
      const rec = entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as Record<string, unknown>) : null;
      const url = typeof rec?.url === "string" ? rec.url : undefined;
      if (isMagpieUrl(url) || name.toLowerCase() === "magpie") {
        delete servers[name]; // 移除活动 Magpie 项
      }
    }

    const authHeader = ctx.useEnvRef ? `Bearer \${${ctx.envVarName}}` : `Bearer ${ctx.gatewayToken}`; // 优先 ${PASEO_CC_GATEWAY_TOKEN}
    servers.pcc = {
      type: "http",
      url: `http://127.0.0.1:${ctx.activePort}/mcp/claude`,
      headers: {
        Authorization: authHeader,
      },
    }; // 写入标准 PCC HTTP MCP 配置
    next.mcpServers = servers; // 写回 mcpServers
    return next; // 返回新对象
  }

  async inspect(activePort: number, gatewayTokenEpoch: number): Promise<TargetInspection> { // 只读探测 Claude 双文件六态与 Magpie 引用
    const settingsPath = this.paths.claudeSettingsPath(); // ~/.claude/settings.json
    const claudeJsonPath = this.paths.claudeJsonPath(); // ~/.claude.json
    const files = await collectAnchors([settingsPath, claudeJsonPath]); // 采集双文件锚点
    const [settingsRes, claudeJsonRes] = await Promise.all([
      readJsonObjectSafe(settingsPath),
      readJsonObjectSafe(claudeJsonPath),
    ]); // 并行只读解析双文件

    const magpieRefs: MagpieReference[] = []; // 收集 Magpie 引用
    const parseErrors: Array<{ filePath: string; message: string }> = []; // 收集语法错误
    let providersStatus: DimensionStatus = "unmanaged"; // providers 状态
    let mcpStatus: DimensionStatus = "unmanaged"; // mcp 状态

    // 1) 分析 providers 维度（settings.json）
    if (settingsRes.kind === "missing") {
      providersStatus = "missing";
    } else if (settingsRes.kind === "parse_error") {
      providersStatus = "parse_error";
      parseErrors.push({ filePath: settingsPath, message: settingsRes.message });
    } else {
      const env =
        settingsRes.data.env && typeof settingsRes.data.env === "object" && !Array.isArray(settingsRes.data.env)
          ? (settingsRes.data.env as Record<string, unknown>)
          : {};
      const baseUrl = typeof env.ANTHROPIC_BASE_URL === "string" ? env.ANTHROPIC_BASE_URL : undefined;
      const authToken = typeof env.ANTHROPIC_AUTH_TOKEN === "string" ? env.ANTHROPIC_AUTH_TOKEN : "";

      if (isMagpieUrl(baseUrl)) { // 检测 Magpie 3425 基址
        magpieRefs.push({
          dimension: "providers",
          filePath: settingsPath,
          location: "env.ANTHROPIC_BASE_URL",
          value: baseUrl ?? "",
        });
      }

      if (baseUrl === `http://127.0.0.1:${activePort}` && authToken.length > 0) {
        providersStatus = "taken_over"; // 有效指向当前活跃端口
      } else if (isPccLocalUrl(baseUrl, activePort) || (typeof baseUrl === "string" && /^http:\/\/127\.0\.0\.1:\d+/.test(baseUrl) && !isMagpieUrl(baseUrl))) {
        providersStatus = "drifted"; // 指向旧端口或缺少鉴权令牌
      } else if (isMagpieUrl(baseUrl)) {
        providersStatus = "magpie_managed"; // 指向 Magpie 3425
      } else {
        providersStatus = "unmanaged"; // 原生或第三方配置
      }
    }

    // 2) 分析 mcp 维度（.claude.json）
    if (claudeJsonRes.kind === "missing") {
      mcpStatus = "missing";
    } else if (claudeJsonRes.kind === "parse_error") {
      mcpStatus = "parse_error";
      parseErrors.push({ filePath: claudeJsonPath, message: claudeJsonRes.message });
    } else {
      const servers =
        claudeJsonRes.data.mcpServers &&
        typeof claudeJsonRes.data.mcpServers === "object" &&
        !Array.isArray(claudeJsonRes.data.mcpServers)
          ? (claudeJsonRes.data.mcpServers as Record<string, unknown>)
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
          magpieRefs.push({
            dimension: "mcp",
            filePath: claudeJsonPath,
            location: `mcpServers.${name}.url`,
            value: url ?? "",
          });
        }
        if (name === "pcc") {
          hasPcc = true;
          if (
            rec.type === "http" &&
            url === `http://127.0.0.1:${activePort}/mcp/claude` &&
            auth.startsWith("Bearer ") &&
            auth.length > "Bearer ".length
          ) {
            pccValid = true;
          }
        }
      }

      if (pccValid && !hasMagpie) {
        mcpStatus = "taken_over";
      } else if (hasPcc) {
        mcpStatus = "drifted";
      } else if (hasMagpie) {
        mcpStatus = "magpie_managed";
      } else {
        mcpStatus = "unmanaged";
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

  async previewTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<PreviewTakeoverResult> { // 只读预览选中维度的目标文件变更
    const managedFiles = this.getManagedFiles(dims); // 仅处理选中维度对应文件
    const expectedFiles = await collectAnchors(managedFiles); // 采集精确版本锚点
    const diffs: PreviewFileDiff[] = []; // 收集脱敏 Diff

    if (dims.includes("providers")) {
      const filePath = this.paths.claudeSettingsPath();
      const readRes = await readJsonObjectSafe(filePath);
      if (readRes.kind === "parse_error") {
        return { ok: true, allowed: false, code: "PARSE_ERROR", message: `Claude settings.json 语法错误: ${readRes.message}` };
      }
      const nextText = `${JSON.stringify(this.buildNextSettings(readRes.data, ctx), null, 2)}\n`;
      diffs.push({
        path: filePath,
        existed: readRes.kind === "ok",
        willCreate: readRes.kind === "missing",
        redactedDiff: buildRedactedDiff(readRes.rawText, nextText, ctx.redactor),
      });
    }

    if (dims.includes("mcp")) {
      const filePath = this.paths.claudeJsonPath();
      const readRes = await readJsonObjectSafe(filePath);
      if (readRes.kind === "parse_error") {
        return { ok: true, allowed: false, code: "PARSE_ERROR", message: `Claude .claude.json 语法错误: ${readRes.message}` };
      }
      const nextText = `${JSON.stringify(this.buildNextClaudeJson(readRes.data, ctx), null, 2)}\n`;
      diffs.push({
        path: filePath,
        existed: readRes.kind === "ok",
        willCreate: readRes.kind === "missing",
        redactedDiff: buildRedactedDiff(readRes.rawText, nextText, ctx.redactor),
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

  async applyTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<void> { // 逐文件原子落盘选中维度配置（按序号触发 file_write 故障点）
    let fileIndex = 0; // 多文件事务序号计数器

    if (dims.includes("providers")) {
      const filePath = this.paths.claudeSettingsPath();
      const readRes = await readJsonObjectSafe(filePath);
      if (readRes.kind === "parse_error") throw new Error(`PARSE_ERROR: ${readRes.message}`);
      const nextText = `${JSON.stringify(this.buildNextSettings(readRes.data, ctx), null, 2)}\n`;
      await writeManagedTargetFile({ targetId: this.targetId, filePath, fileIndex, content: nextText, ctx });
      fileIndex += 1; // 递增文件序号
    }

    if (dims.includes("mcp")) {
      const filePath = this.paths.claudeJsonPath();
      const readRes = await readJsonObjectSafe(filePath);
      if (readRes.kind === "parse_error") throw new Error(`PARSE_ERROR: ${readRes.message}`);
      const nextText = `${JSON.stringify(this.buildNextClaudeJson(readRes.data, ctx), null, 2)}\n`;
      await writeManagedTargetFile({ targetId: this.targetId, filePath, fileIndex, content: nextText, ctx });
    }
  }

  async verifyEffectiveConfig(
    dims: TakeoverDimension[],
    activePort: number,
    gatewayToken?: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }> { // 读回校验 Claude 对应维度有效语义与解析后凭据一致性（修复 S04）
    const envMap = this.paths.getEnv(); // 读取注入环境用于解析 ${PASEO_CC_GATEWAY_TOKEN}
    if (dims.includes("providers")) {
      const readRes = await readJsonObjectSafe(this.paths.claudeSettingsPath());
      if (readRes.kind !== "ok") return { ok: false, reason: "读回校验失败：Claude settings.json 不存在或语法损坏" };
      const env = readRes.data.env as Record<string, unknown> | undefined;
      const expectedBase = `http://127.0.0.1:${activePort}`;
      if (!env || env.ANTHROPIC_BASE_URL !== expectedBase || typeof env.ANTHROPIC_AUTH_TOKEN !== "string" || env.ANTHROPIC_AUTH_TOKEN.length === 0) {
        return { ok: false, reason: `读回校验失败：Claude settings.json 未生效指向 ${expectedBase}` };
      }
      const resolved = resolveTokenFromConfigValue(env.ANTHROPIC_AUTH_TOKEN, envMap); // 按 Claude ${VAR} 或静态规则解析生效令牌（修复 S04）
      if (gatewayToken && resolved?.token !== gatewayToken) { // 禁止过期或不匹配的 env 引用通过读回
        return { ok: false, reason: "读回校验失败：Claude settings.json ANTHROPIC_AUTH_TOKEN 解析结果与当前网关 Token 不匹配" };
      }
    }

    if (dims.includes("mcp")) {
      const readRes = await readJsonObjectSafe(this.paths.claudeJsonPath());
      if (readRes.kind !== "ok") return { ok: false, reason: "读回校验失败：Claude .claude.json 不存在或语法损坏" };
      const servers = readRes.data.mcpServers as Record<string, unknown> | undefined;
      const pcc = servers?.pcc as Record<string, unknown> | undefined;
      const expectedUrl = `http://127.0.0.1:${activePort}/mcp/claude`;
      const headers = pcc?.headers as Record<string, unknown> | undefined;
      const auth = typeof headers?.Authorization === "string" ? headers.Authorization : "";
      if (!pcc || pcc.type !== "http" || pcc.url !== expectedUrl || !auth.startsWith("Bearer ")) {
        return { ok: false, reason: `读回校验失败：Claude .claude.json mcpServers.pcc 未生效指向 ${expectedUrl}` };
      }
      const resolved = resolveTokenFromConfigValue(auth, envMap); // 按 Claude Bearer ${VAR} 或静态规则解析生效令牌（修复 S04）
      if (gatewayToken && resolved?.token !== gatewayToken) { // 禁止过期或不匹配的 MCP Token 通过读回
        return { ok: false, reason: "读回校验失败：Claude .claude.json Authorization 解析结果与当前网关 Token 不匹配" };
      }
      if (servers) {
        for (const [name, entry] of Object.entries(servers)) {
          const rec = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null;
          if (isMagpieUrl(typeof rec?.url === "string" ? rec.url : undefined)) {
            return { ok: false, reason: `读回校验失败：Claude .claude.json 残留活动 3425 条目 (${name})` };
          }
        }
      }
    }

    return { ok: true }; // 双维读回语义通过
  }

  async resolveEffectiveProbes(activePort: number): Promise<EffectiveProbeDescriptor[]> { // 按 Claude 磁盘双文件解析退场探测端点与真实凭据（修复 S12）
    const envMap = this.paths.getEnv(); // 读取注入环境
    const [settingsRes, mcpRes] = await Promise.all([
      readJsonObjectSafe(this.paths.claudeSettingsPath()),
      readJsonObjectSafe(this.paths.claudeJsonPath()),
    ]); // 并行读取 Claude 双配置文件
    const mcpPingBody = JSON.stringify({ jsonrpc: "2.0", id: "retire-probe", method: "ping" }); // MCP ping 载荷

    const settingsEnv = settingsRes.kind === "ok" && settingsRes.data.env && typeof settingsRes.data.env === "object"
      ? (settingsRes.data.env as Record<string, unknown>)
      : undefined; // 提取 settings.env
    const providerEndpointOk = settingsEnv?.ANTHROPIC_BASE_URL === `http://127.0.0.1:${activePort}`; // 校验端点端口一致
    const resolvedProvider = resolveTokenFromConfigValue(
      typeof settingsEnv?.ANTHROPIC_AUTH_TOKEN === "string" ? settingsEnv.ANTHROPIC_AUTH_TOKEN : undefined,
      envMap,
    ); // 解析真实生效 Token

    const servers = mcpRes.kind === "ok" && mcpRes.data.mcpServers && typeof mcpRes.data.mcpServers === "object"
      ? (mcpRes.data.mcpServers as Record<string, unknown>)
      : undefined; // 提取 mcpServers
    const pccMcp = servers?.pcc && typeof servers.pcc === "object" ? (servers.pcc as Record<string, unknown>) : undefined; // 提取 pcc 条目
    const mcpHeaders = pccMcp?.headers && typeof pccMcp.headers === "object" ? (pccMcp.headers as Record<string, unknown>) : undefined; // 提取请求头
    const mcpEndpointOk = pccMcp?.type === "http" && pccMcp?.url === `http://127.0.0.1:${activePort}/mcp/claude`; // 校验 MCP 端点
    const rawMcpAuth = typeof mcpHeaders?.Authorization === "string" ? mcpHeaders.Authorization : undefined; // 提取授权头
    const resolvedMcp = rawMcpAuth && /^Bearer\s+/i.test(rawMcpAuth) ? resolveTokenFromConfigValue(rawMcpAuth, envMap) : null; // 解析 MCP Token

    return [
      {
        dimension: "providers",
        endpointPath: "/v1/models",
        method: "GET",
        token: providerEndpointOk && resolvedProvider ? resolvedProvider.token : "",
        source: resolvedProvider?.source ?? "none",
        envVar: resolvedProvider?.envVar,
        reason: !providerEndpointOk ? "Claude settings.json 未指向当前活跃端口" : !resolvedProvider?.token ? "Claude providers 缺少有效 Token" : undefined,
      },
      {
        dimension: "mcp",
        endpointPath: "/mcp/claude",
        method: "POST",
        body: mcpPingBody,
        token: mcpEndpointOk && resolvedMcp ? resolvedMcp.token : "",
        source: resolvedMcp?.source ?? "none",
        envVar: resolvedMcp?.envVar,
        reason: !mcpEndpointOk ? "Claude .claude.json 未指向当前活跃端口" : !resolvedMcp?.token ? "Claude mcp 缺少有效 Token" : undefined,
      },
    ];
  }
}
