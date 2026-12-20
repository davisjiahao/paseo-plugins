import { hasNonBlankSecret } from "../../../core/redactor"; // 与 Vault 管理面统一空白凭据判定
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http"; // 引入原生 HTTP 客户端与连接池
import https from "node:https"; // 引入原生 HTTPS 客户端与连接池
import { DEFAULT_MAX_GATEWAY_BODY_BYTES } from "../../../../shared/constants"; // 引入默认网关请求体上限（16MB）
import { isLoopbackUrl, validateProviderBaseUrl } from "../../../../shared/provider-presets"; // 改动原因：网关数据面补充存量目标 URL 安全校验；影响范围：gateway.ts
import { PayloadTooLargeError, readLimitedRequestBody } from "../../../core/http-server"; // 引入统一有界请求体读取器与 413 异常
import type { ModuleContext } from "../../../core/module-context"; // 引入 T0 模块上下文
import { containsCredentialValue } from "../helpers/model-discovery"; // 改动原因：拦截历史配置地址中内嵌的凭据变体；影响范围：gateway.ts
import {
  accountHasUsableCredential,
  buildAuthHeaders,
  buildUpstreamUrl,
  resolveEffectiveCredentialMode,
  resolveEffectivePathMode,
} from "../helpers/upstream-request"; // 复用 PQS-01 统一路径与鉴权构造逻辑
import { SseIncrementalParser, ThinkingSignatureCache } from "../helpers/edge-sanitizers"; // 引入增量 UTF-8 SSE 解析器与签名缓存
import {
  ClientStreamEncoder,
  decodeInboundRequest,
  decodeUpstreamResponse,
  encodeClientHttpError,
  encodeClientResponse,
  encodeUpstreamRequest,
  UpstreamStreamDecoder,
} from "../ir/codecs"; // 引入 4+4 Canonical IR 编解码器
import { GatewayValidationError, isIrrevocableSemanticEvent } from "../ir/types"; // 引入协议校验 400 异常与不可撤回语义输出边界判定函数
import type { OAuthService, ProvidersStore } from "../oauth/service"; // 引入存储与 OAuth 刷新服务
import {
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_READ_TIMEOUT_MS,
  type ProvidersConfigSection,
  type ProvidersModuleOptions,
  type ProviderProtocol,
  type StoredRoutingGroup,
  type StoredUpstreamAccount,
} from "../types"; // 引入配置与超时常量（含 ProvidersConfigSection 与 StoredRoutingGroup）
import { classifyGatewayError, mergeCooldownUntil } from "./cooldown"; // 引入互斥 5 级错误分类器与冷却合并函数

// 改动原因：实现零全流缓冲四协议 LLM 网关路由器与 Failover 执行引擎，并导出共用候选解析纯函数 resolveRoutingGroupPlan；业务背景：满足 NFR-01 <=40ms 附加延迟、原名优先/单层 pcc/ 剥离、disabled 组过滤与 test_group 同源校验（03 §3.2/§4.1/§4.5 / TC-PCCUX-pcc-001..002）；影响范围：server/modules/providers/

export interface CandidateRoute { // 单个已解析的候选上游账号与目标模型
  account: StoredUpstreamAccount; // 候选账号快照
  upstreamModel: string; // 目标上游模型名
  routeGroupName?: string; // 所属路由组名称（用于日志与错误汇总）
}

export interface SkippedCandidateReason { // 被跳过的候选成员及原因（供网关汇总与 test_group 返回）
  accountId: string; // 账号 ID
  label?: string; // 可选账号展示标签（missing_account 时省略）
  reason: "missing_account" | "cooldown" | "auth_expired" | "disabled" | "invalid_target" | "api_key_required"; // 标准化跳过原因
}

export interface RoutingGroupPlanResult { // 共享路由计划解析结果（gateway 与 test_group 共用）
  foundRoute: boolean; // 是否命中已启用路由组或账号声明模型
  source?: "group" | "account_model"; // 命中的路由来源
  group?: StoredRoutingGroup; // 命中的路由组对象（仅 source === "group" 时存在）
  disabled?: boolean; // 命中路由组是否停用
  statusReason?: "ready" | "group_disabled" | "empty_group" | "no_available_candidates"; // 路由组就绪状态原因
  resolvedModel: string; // 最终匹配的模型/别名标识
  candidates: CandidateRoute[]; // 有序可用候选列表
  skipped: SkippedCandidateReason[]; // 被跳过的成员/账号列表
}

function computeAccountEffectiveStateAt( // 按传入时间戳计算账号实时状态（纯函数，0 副作用）
  acct: StoredUpstreamAccount,
  nowMs: number,
): StoredUpstreamAccount["state"] {
  if (acct.disabled) return "disabled"; // 人工禁用优先
  if (acct.state === "auth_expired") return "auth_expired"; // 认证失效保持失效态
  if (acct.cooldownUntil !== null && nowMs < acct.cooldownUntil) { // 仍在冷却期内
    return "cooldown";
  }
  return "active"; // 否则视为活跃可用
}

function evaluateCandidateItems( // 统一校验候选成员/账号的运行态、凭据与目标地址合法性
  items: Array<{ accountId: string; account?: StoredUpstreamAccount; upstreamModel: string; routeGroupName?: string }>,
  nowMs: number,
  vaultChecker: { get(ref: string): string | undefined },
): { candidates: CandidateRoute[]; skipped: SkippedCandidateReason[] } {
  const candidates: CandidateRoute[] = [];
  const skipped: SkippedCandidateReason[] = [];
  for (const item of items) {
    if (!item.account) { // 成员账号已被删除或不存在
      skipped.push({ accountId: item.accountId, reason: "missing_account" });
      continue;
    }
    const effectiveState = computeAccountEffectiveStateAt(item.account, nowMs); // 基于统一时间戳评估状态
    const hasCred = accountHasUsableCredential(item.account, vaultChecker); // 校验 Vault 凭据或环回免密约束
    const validTarget = validateProviderBaseUrl(item.account.baseUrl).ok; // 拒绝历史不合规目标地址
    if (effectiveState === "active" && hasCred && validTarget) {
      candidates.push({
        account: item.account,
        upstreamModel: item.upstreamModel,
        ...(item.routeGroupName !== undefined ? { routeGroupName: item.routeGroupName } : {}),
      });
    } else {
      const reason: SkippedCandidateReason["reason"] =
        effectiveState !== "active" ? effectiveState : !hasCred ? "api_key_required" : "invalid_target"; // 按状态 -> 缺凭据 -> 非法地址归因
      skipped.push({ accountId: item.account.accountId, label: item.account.label, reason });
    }
  }
  return { candidates, skipped };
}

export function resolveRoutingGroupPlan( // 改动原因：抽取共享纯函数供 gateway 推理路由与 pcc.providers.test_group 共用；业务背景：保证原名优先、单层 pcc/ 剥离、disabled 跳过与候选跳过原因 100% 同源；影响范围：gateway.ts, rpc.ts
  section: ProvidersConfigSection,
  requestedModel: string,
  nowMs: number,
  vaultChecker: { get(ref: string): string | undefined },
  options?: { groupId?: string },
): RoutingGroupPlanResult {
  const accountMap = new Map<string, StoredUpstreamAccount>(); // 索引账号表实现 O(1) 查找
  for (const acct of section.accounts) {
    accountMap.set(acct.accountId, acct);
  }

  const evaluateGroup = (group: StoredRoutingGroup, resolvedModel: string): RoutingGroupPlanResult => { // 统一求值单个路由组成员
    if (group.disabled) { // 已停用路由组在网关与试跑中均不产出候选
      return {
        foundRoute: true,
        source: "group",
        group,
        disabled: true,
        statusReason: "group_disabled",
        resolvedModel,
        candidates: [],
        skipped: [],
      };
    }
    const rawItems = group.members.map((member) => ({
      accountId: member.accountId,
      account: accountMap.get(member.accountId),
      upstreamModel: member.upstreamModel,
      routeGroupName: group.name,
    }));
    const { candidates, skipped } = evaluateCandidateItems(rawItems, nowMs, vaultChecker); // 复用统一候选评估
    const statusReason: RoutingGroupPlanResult["statusReason"] =
      group.members.length === 0 ? "empty_group" : candidates.length === 0 ? "no_available_candidates" : "ready";
    return {
      foundRoute: true,
      source: "group",
      group,
      disabled: false,
      statusReason,
      resolvedModel,
      candidates,
      skipped,
    };
  };

  if (options?.groupId !== undefined) { // test_group 入口：按 groupId 精确查询指定路由组（含停用组与空组诊断）
    const targetGroup = section.groups.find((g) => g.groupId === options.groupId);
    if (!targetGroup) {
      return { foundRoute: false, resolvedModel: requestedModel, candidates: [], skipped: [] };
    }
    return evaluateGroup(targetGroup, targetGroup.modelAlias);
  }

  const lookupExact = (model: string): RoutingGroupPlanResult | null => { // 精确匹配已启用路由组或账号声明模型（跳过 disabled 组）
    const enabledGroup = section.groups.find(
      (g) => !g.disabled && (g.modelAlias === model || g.name === model), // disabled 组既不命中也不阻断同名声明模型
    );
    if (enabledGroup) {
      return evaluateGroup(enabledGroup, model);
    }
    const declaredItems = section.accounts
      .filter((acct) => acct.models.includes(model))
      .map((acct) => ({
        accountId: acct.accountId,
        account: acct,
        upstreamModel: model,
      }));
    if (declaredItems.length > 0) {
      const { candidates, skipped } = evaluateCandidateItems(declaredItems, nowMs, vaultChecker);
      return {
        foundRoute: true,
        source: "account_model",
        resolvedModel: model,
        candidates,
        skipped,
      };
    }
    return null;
  };

  const exactHit = lookupExact(requestedModel); // 1. 原名优先精确匹配（含全不可用的声明模型直接返回以便触发 503）
  if (exactHit) {
    return exactHit;
  }

  if (requestedModel.startsWith("pcc/")) { // 2. 原名完全未命中时才剥离单层 pcc/ 前缀重走同一查找
    const stripped = requestedModel.slice(4);
    if (stripped.length > 0) {
      const strippedHit = lookupExact(stripped);
      if (strippedHit) {
        return strippedHit;
      }
    }
  }

  return { foundRoute: false, resolvedModel: requestedModel, candidates: [], skipped: [] }; // 3. 均未命中返回 404 MODEL_NOT_ROUTABLE
}

function collectVisibleModels( // 统一收集对外可见的模型列表（/v1/models 与 /v1beta/models 共用，过滤 disabled 组与无凭据账号）
  section: ProvidersConfigSection,
  secrets: { get(ref: string): string | undefined },
): Array<{ id: string; ownedBy: string; displayName: string }> {
  const seen = new Set<string>();
  const result: Array<{ id: string; ownedBy: string; displayName: string }> = [];
  for (const g of section.groups) {
    if (g.disabled) continue; // 停用路由组不在任何模型目录中暴露
    if (!seen.has(g.modelAlias)) {
      seen.add(g.modelAlias);
      result.push({ id: g.modelAlias, ownedBy: `group:${g.name}`, displayName: g.name });
    }
  }
  for (const a of section.accounts) {
    if (a.disabled || !accountHasUsableCredential(a, secrets)) continue; // 禁用或待补凭据账号不暴露模型目录
    for (const m of a.models) {
      if (!seen.has(m)) {
        seen.add(m);
        result.push({ id: m, ownedBy: a.protocol, displayName: m });
      }
    }
  }
  return result;
}

function writeJsonResponse(res: ServerResponse, statusCode: number, payload: unknown): void { // 向客户端输出 JSON 响应
  if (res.headersSent || res.writableEnded) return;
  const serialized = JSON.stringify(payload);
  res.statusCode = statusCode;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("content-length", Buffer.byteLength(serialized, "utf8"));
  res.end(serialized);
}

async function readRequestBodyJson(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> { // 有界读取入站 HTTP JSON 请求体（超限立即抛 PayloadTooLargeError）
  const rawBuf = await readLimitedRequestBody(req, maxBytes);
  const text = rawBuf.toString("utf8").trim();
  if (!text) return {};
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("INVALID_JSON_OBJECT");
  }
  return parsed as Record<string, unknown>;
}

function parseGeminiPath(pathname: string): { model: string; stream: boolean } | null { // 解析 /v1beta/models/<model>:generateContent 或 :streamGenerateContent（单次 URL 解码）
  const match = /^\/v1beta\/models\/([^/:]+):(generateContent|streamGenerateContent)$/.exec(pathname);
  if (!match || !match[1]) return null;
  try {
    return {
      model: decodeURIComponent(match[1]), // 单次解码以支持 pcc%2Fgroup%2Fnormal 路由
      stream: match[2] === "streamGenerateContent",
    };
  } catch {
    return null; // 畸形百分号编码安全返回 null -> 404
  }
}

export class ProvidersGateway { // 四协议 Canonical IR 网关与多账号 Failover 调度器
  private readonly ctx: ModuleContext; // T0 冻结上下文
  private readonly store: ProvidersStore; // 热缓存账号与路由组存储
  private readonly oauth: OAuthService; // OAuth 单飞刷新服务
  private readonly options: ProvidersModuleOptions; // 测试接缝与超时覆盖
  readonly signatureCache: ThinkingSignatureCache; // 有界内存 Thinking 签名 LRU（上限 1000、TTL 30m）
  private readonly httpAgent: http.Agent; // 复用上游 HTTP keep-alive 连接池降低 P95 延迟
  private readonly httpsAgent: https.Agent; // 复用上游 HTTPS keep-alive 连接池
  private maxGatewayBodyBytes: number; // 当前生效的网关请求体上限（默认 16MB，优先读 Settings）

  constructor(
    ctx: ModuleContext,
    store: ProvidersStore,
    oauth: OAuthService,
    options: ProvidersModuleOptions = {},
  ) {
    this.ctx = ctx;
    this.store = store;
    this.oauth = oauth;
    this.options = options;
    this.maxGatewayBodyBytes =
      typeof options.maxGatewayBodyBytes === "number" && Number.isFinite(options.maxGatewayBodyBytes) && options.maxGatewayBodyBytes > 0
        ? Math.trunc(options.maxGatewayBodyBytes)
        : DEFAULT_MAX_GATEWAY_BODY_BYTES;
    this.signatureCache = new ThinkingSignatureCache(ctx.clock, 1000, 30 * 60 * 1000);
    this.httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });
    this.httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64 });
    this.bindGatewayBodyLimitFromSettings();
    this.ctx.lifecycle.register("providers-gateway-agents", () => { // 插件卸载时彻底释放连接池套接字
      this.httpAgent.destroy();
      this.httpsAgent.destroy();
      this.signatureCache.clear();
    });
  }

  private bindGatewayBodyLimitFromSettings(): void { // 未通过测试接缝锁定时，经 ModuleContext 单句柄读取并订阅 maxGatewayBodyBytes（缺省保留 16MB 兜底）
    if (typeof this.options.maxGatewayBodyBytes === "number") return;
    const applyLimit = (limit: unknown) => {
      if (typeof limit === "number" && Number.isFinite(limit) && limit > 0) {
        this.maxGatewayBodyBytes = Math.trunc(limit);
      }
    };
    applyLimit(this.ctx.getSettings?.().maxGatewayBodyBytes);
    const unsub = this.ctx.onSettingsChange?.((settings) => {
      applyLimit(settings.maxGatewayBodyBytes);
    });
    if (unsub) {
      this.ctx.lifecycle.register("providers-gateway-settings-sub", unsub);
    }
  }

  registerRoutes(): void { // 向 T0 LocalHttpRouter 注册四线协议与模型目录数据面端点
    const r = this.ctx.httpRouter;
    r.registerPrefix("/v1/chat/completions", (req, res, meta) => this.handleInference("openai_chat", req, res, meta.pathname));
    r.registerPrefix("/chat/completions", (req, res, meta) => this.handleInference("openai_chat", req, res, meta.pathname));
    r.registerPrefix("/v1/responses", (req, res, meta) => this.handleInference("openai_responses", req, res, meta.pathname));
    r.registerPrefix("/responses", (req, res, meta) => this.handleInference("openai_responses", req, res, meta.pathname));
    r.registerPrefix("/v1/messages", (req, res, meta) => this.handleInference("anthropic_messages", req, res, meta.pathname));
    r.registerPrefix("/messages", (req, res, meta) => this.handleInference("anthropic_messages", req, res, meta.pathname));
    r.registerPrefix("/v1beta/models", (req, res, meta) => this.handleGeminiRoute(req, res, meta.pathname));
    r.registerPrefix("/v1/models", (req, res) => this.handleModelsList(req, res));
  }

  private async handleModelsList(req: IncomingMessage, res: ServerResponse): Promise<void> { // 处理 GET /v1/models 返回启用路由组别名与可用账号模型
    if (req.method !== "GET") {
      writeJsonResponse(res, 405, { error: { code: "METHOD_NOT_ALLOWED", message: "Only GET is supported" } });
      return;
    }
    const section = this.store.getHotSection(); // 0 磁盘 I/O
    const data = collectVisibleModels(section, this.ctx.secrets).map((entry) => ({ // 复用统一可见模型收集器（过滤 disabled 组）
      id: entry.id,
      object: "model" as const,
      owned_by: entry.ownedBy,
    }));
    writeJsonResponse(res, 200, { object: "list", data });
  }

  private async handleGeminiRoute(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> { // 分发 Gemini GET /v1beta/models 与 POST :generateContent/:streamGenerateContent
    if (req.method === "GET" && pathname === "/v1beta/models") {
      const section = this.store.getHotSection(); // 0 磁盘 I/O
      const models = collectVisibleModels(section, this.ctx.secrets).map((entry) => ({ // 同步过滤 disabled 组并暴露可用声明模型
        name: `models/${entry.id}`,
        displayName: entry.displayName,
      }));
      writeJsonResponse(res, 200, { models });
      return;
    }
    const parsed = parseGeminiPath(pathname);
    if (!parsed) {
      writeJsonResponse(res, 404, encodeClientHttpError("gemini", 404, "NOT_FOUND", "Unknown Gemini model endpoint"));
      return;
    }
    await this.handleInference("gemini", req, res, pathname, parsed.model, parsed.stream);
  }

  private resolveCandidates(requestedModel: string): RoutingGroupPlanResult { // 委托共享纯函数 resolveRoutingGroupPlan 解析路由计划（0 磁盘 I/O）
    return resolveRoutingGroupPlan(this.store.getHotSection(), requestedModel, this.ctx.clock.now(), this.ctx.secrets);
  }

  private async markAccountAuthExpired(accountId: string, expectedEpoch: number): Promise<void> { // 经 AccountCommitMutex+Epoch 安全迁移账号为 AuthExpired（不复活禁用账号）
    await this.store.mutex.run(accountId, async () => {
      await this.store.mutate((section) => {
        const target = section.accounts.find((a) => a.accountId === accountId);
        if (!target || target.disabled || target.credentialEpoch !== expectedEpoch) {
          return section; // 已禁用或已重授权推进 epoch：严禁误标过期或复活
        }
        target.state = "auth_expired";
        return section;
      });
    });
    this.ctx.emitEvent("providers_changed", `account_auth_expired:${accountId}`);
  }

  private async markAccountCooldown(accountId: string, expectedEpoch: number, cooldownMs: number): Promise<void> { // 经 AccountCommitMutex+Epoch 采用 max 合并截止时间写入冷却态
    const nextUntil = this.ctx.clock.now() + cooldownMs;
    await this.store.mutex.run(accountId, async () => {
      await this.store.mutate((section) => {
        const target = section.accounts.find((a) => a.accountId === accountId);
        if (!target || target.disabled || target.credentialEpoch !== expectedEpoch) {
          return section; // 禁用或新凭据纪元账号不受旧在途响应影响
        }
        target.cooldownUntil = mergeCooldownUntil(target.cooldownUntil, nextUntil);
        target.consecutiveFailures += 1;
        target.state = "cooldown";
        return section;
      });
    });
    this.ctx.emitEvent("providers_changed", `account_cooldown:${accountId}`);
  }

  private async handleInference( // 四线协议统一推理分发主流程
    clientProtocol: ProviderProtocol,
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    routeModelFromPath?: string,
    streamFromPath?: boolean,
  ): Promise<void> {
    this.options.onGatewayRequestStart?.({ pathname, monotonicStartMs: this.ctx.clock.monotonicNow() }); // 采集入口单调时间戳（供 TC-011 基准测试）

    if (req.method !== "POST") {
      writeJsonResponse(res, 405, encodeClientHttpError(clientProtocol, 405, "METHOD_NOT_ALLOWED", "Only POST is supported"));
      return;
    }

    let rawBody: Record<string, unknown>;
    try {
      rawBody = await readRequestBodyJson(req, this.maxGatewayBodyBytes);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        writeJsonResponse(res, 413, encodeClientHttpError(clientProtocol, 413, err.code, err.message));
        return;
      }
      writeJsonResponse(res, 400, encodeClientHttpError(clientProtocol, 400, "INVALID_JSON", "请求体不是合法 JSON 对象"));
      return;
    }

    let canonicalReq: ReturnType<typeof decodeInboundRequest>;
    try {
      canonicalReq = decodeInboundRequest(clientProtocol, rawBody, routeModelFromPath, streamFromPath);
    } catch (err) {
      if (err instanceof GatewayValidationError) {
        writeJsonResponse(res, err.statusCode, encodeClientHttpError(clientProtocol, err.statusCode, err.code, err.message));
        return;
      }
      writeJsonResponse(
        res,
        400,
        encodeClientHttpError(clientProtocol, 400, "INVALID_REQUEST", this.ctx.redactor.redactString((err as Error)?.message ?? "请求参数不合法")),
      );
      return;
    }
    if (!canonicalReq.model) {
      writeJsonResponse(res, 400, encodeClientHttpError(clientProtocol, 400, "MISSING_MODEL", "请求缺少 model 字段"));
      return;
    }

    const resolved = this.resolveCandidates(canonicalReq.model);
    if (!resolved.foundRoute) {
      writeJsonResponse(
        res,
        404,
        encodeClientHttpError(clientProtocol, 404, "MODEL_NOT_ROUTABLE", `未找到模型或路由组: ${canonicalReq.model}`),
      );
      return;
    }
    if (resolved.candidates.length === 0) { // 空组、全禁用或全冷却/失效：统一返回 ALL_CANDIDATES_UNAVAILABLE 且 0 上游请求
      const summary = resolved.skipped.map((s) => `${s.accountId}:${s.reason}`).join(", ");
      writeJsonResponse(
        res,
        503,
        encodeClientHttpError(
          clientProtocol,
          503,
          "ALL_CANDIDATES_UNAVAILABLE", // 改动原因：按 03/04 v1.3 契约统一 503 不可用错误码；影响范围：gateway.ts
          summary ? `路由组内无可用账号 (${summary})` : "路由组内无成员账号",
        ),
      );
      return;
    }

    const clientAbort = new AbortController(); // 追踪下游客户端主动断开，立即取消上游请求
    const onClientClose = () => {
      if (!res.writableEnded) {
        clientAbort.abort();
      }
    };
    res.on("close", onClientClose);

    const failureSummary: Array<{ accountId: string; code: string; status: number }> = [];

    try {
      // 单次推理请求最多尝试主号 + 1 个备号（TC-012 断言最多一备号尝试，防止连锁雪崩）
      const maxAttempts = Math.min(resolved.candidates.length, 2);
      for (let i = 0; i < maxAttempts; i += 1) {
        if (clientAbort.signal.aborted) return;
        const candidate = resolved.candidates[i]!;

        // 改动原因：每次尝试前同步读取同一快照中的账号配置与对应 secretRef 凭据，防止故障切换或 OAuth 刷新让渡后出现新旧目标与 Key 错配；影响范围：server/modules/providers/router/gateway.ts
        let activeAccount = this.store.getAccountSnapshot(candidate.account.accountId);
        if (!activeAccount || activeAccount.disabled) {
          failureSummary.push({ accountId: candidate.account.accountId, code: "ACCOUNT_DISABLED", status: 503 });
          continue;
        }
        let startEpoch = activeAccount.credentialEpoch;

        // 1. 若 OAuth 账号进入刷新窗口，先经 Singleflight(`${accountId}:${startEpoch}`) 刷新凭据；loopback-none 免读 Vault
        let isLoopbackNone =
          activeAccount.authType === "api_key" &&
          resolveEffectiveCredentialMode(activeAccount) === "loopback-none";
        let token = isLoopbackNone ? "" : this.ctx.secrets.get(activeAccount.secretRef); // 与 activeAccount 同同步快照配对读取（0 磁盘 I/O）
        if (activeAccount.authType === "oauth" && this.oauth.needsProactiveRefresh(activeAccount)) {
          const refreshed = await this.oauth.refreshAccountTokenSingleflight(activeAccount.accountId, startEpoch);
          if (refreshed.ok && refreshed.accessToken) {
            const postRefresh = this.store.getAccountSnapshot(activeAccount.accountId);
            if (!postRefresh || postRefresh.disabled) {
              failureSummary.push({ accountId: activeAccount.accountId, code: "ACCOUNT_DISABLED", status: 503 });
              continue;
            }
            activeAccount = postRefresh;
            startEpoch = postRefresh.credentialEpoch;
            token = refreshed.accessToken;
          } else if (refreshed.unrecoverable) { // 刷新不可恢复失败 -> 命中第 4 级 AuthExpired，切下一备号
            failureSummary.push({ accountId: activeAccount.accountId, code: "AUTH_EXPIRED", status: 401 });
            continue;
          } else {
            // 若旧 epoch 被重授权或禁用，重新读取最新快照同步配对目标与凭据
            const latest = this.store.getAccountSnapshot(activeAccount.accountId);
            if (!latest || latest.disabled) {
              failureSummary.push({ accountId: activeAccount.accountId, code: "ACCOUNT_DISABLED", status: 503 });
              continue;
            }
            activeAccount = latest;
            startEpoch = latest.credentialEpoch;
            isLoopbackNone =
              activeAccount.authType === "api_key" &&
              resolveEffectiveCredentialMode(activeAccount) === "loopback-none";
            token = isLoopbackNone ? "" : this.ctx.secrets.get(activeAccount.secretRef);
          }
        }

        if (isLoopbackNone) {
          if (!isLoopbackUrl(activeAccount.baseUrl)) {
            failureSummary.push({ accountId: activeAccount.accountId, code: "INVALID_LOOPBACK_TARGET", status: 503 });
            continue;
          }
        } else if (!hasNonBlankSecret(token)) { // 取值后再验证，防止并发换成空白值时仍转发
          try { // 持久化 AuthExpired 失败时吞错保活，确保不泄漏 unhandledRejection（修复 S07）
            await this.markAccountAuthExpired(activeAccount.accountId, startEpoch);
          } catch {
            // 写盘故障不影响本次故障转移与有界收口
          }
          failureSummary.push({ accountId: activeAccount.accountId, code: "MISSING_CREDENTIAL", status: 401 });
          continue;
        }

        if (!validateProviderBaseUrl(activeAccount.baseUrl).ok || containsCredentialValue(activeAccount.baseUrl, this.ctx.redactor, [token])) {
          failureSummary.push({ accountId: activeAccount.accountId, code: "INVALID_TARGET", status: 503 });
          continue; // 改动原因：重读快照后在发请求前二次拦截存量不合规目标或地址夹带凭据；影响范围：gateway.ts
        }

        // 2. 编码为上游协议并发起流式/非流式调用（严格使用同一快照的 activeAccount 与 token）
        const outcome = await this.executeSingleUpstreamAttempt({
          clientProtocol,
          canonicalReq,
          candidate: { ...candidate, account: activeAccount },
          startEpoch,
          token: token ?? "",
          res,
          signal: clientAbort.signal,
        });

        if (outcome.completed) { // 成功返回或已向客户端写出确定性不可重试结果（含 504/4xx/吐出后协议内错误帧）
          return;
        }

        // 仅第 4 级（401）或第 5 级（建连前失败/真实 429/500/502/503）才会走到这里尝试切备号
        failureSummary.push({
          accountId: candidate.account.accountId,
          code: outcome.code,
          status: outcome.httpStatus,
        });
      }

      // 所有候选账号均不可用：返回结构化分类汇总且不再追加任何上游请求
      const last = failureSummary[failureSummary.length - 1];
      const summaryText = failureSummary.map((f) => `${f.accountId}:${f.code}(${f.status})`).join("; ");
      writeJsonResponse(
        res,
        last?.status === 401 ? 401 : 503,
        encodeClientHttpError(
          clientProtocol,
          last?.status === 401 ? 401 : 503,
          "ALL_UPSTREAMS_UNAVAILABLE",
          this.ctx.redactor.redactString(`所有候选账号不可用: ${summaryText}`),
        ),
      );
    } finally {
      res.removeListener("close", onClientClose);
    }
  }

  private async executeSingleUpstreamAttempt(params: { // 执行单账号上游调用并按 03 §3.2A 严格分类处置
    clientProtocol: ProviderProtocol;
    canonicalReq: ReturnType<typeof decodeInboundRequest>;
    candidate: CandidateRoute;
    startEpoch: number;
    token: string;
    res: ServerResponse;
    signal: AbortSignal;
  }): Promise<{ completed: true } | { completed: false; code: string; httpStatus: number }> {
    const { clientProtocol, canonicalReq, candidate, startEpoch, token, res, signal } = params;
    const { account, upstreamModel } = candidate;
    if (!validateProviderBaseUrl(account.baseUrl).ok) {
      return { completed: false, code: "INVALID_TARGET", httpStatus: 503 }; // 改动原因：执行单次尝试前兜底拒绝不合规目标，确保零请求发出；影响范围：gateway.ts
    }
    let encoded: ReturnType<typeof encodeUpstreamRequest>;
    try {
      encoded = encodeUpstreamRequest(account.protocol, canonicalReq, upstreamModel, this.signatureCache);
    } catch (err) {
      if (err instanceof GatewayValidationError) { // 目标上游协议无法承载的多模态或参数组合：直接回 400，零上游请求、零账号冷却、零备号切换
        writeJsonResponse(res, err.statusCode, encodeClientHttpError(clientProtocol, err.statusCode, err.code, err.message));
        return { completed: true };
      }
      throw err;
    }
    const upstreamUrl = buildUpstreamUrl(account.baseUrl, encoded.path, resolveEffectivePathMode(account), encoded.query); // 传入分离后的协议 query（如 Gemini 流式 alt=sse）
    const bodyBuffer = Buffer.from(JSON.stringify(encoded.body), "utf8");
    const headers: Record<string, string> = {
      ...encoded.headers,
      ...buildAuthHeaders(account, token),
      "content-length": String(bodyBuffer.byteLength),
    };

    const connectTimeoutMs = this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const readTimeoutMs = this.options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;

    return new Promise((resolve) => {
      let settled = false;
      let failureClaimed = false; // 保证单次上游尝试仅进入一次异步失败收口路径，防重入竞态（修复 S07）
      let requestSent = false; // 标记请求字节是否已发出/送达上游
      let connected = false; // 标记 TCP 连接是否已建立
      let emittedSemantic = false; // 标记是否已向客户端发出不可撤回语义输出（首非空文本或首 tool 片段）
      let streamHeadersSentToClient = false; // 标记是否已向客户端写 HTTP 200 SSE 响应头
      let connectTimer: ReturnType<typeof setTimeout> | null = null;
      let readTimer: ReturnType<typeof setTimeout> | null = null;

      const clearTimers = () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        if (readTimer) {
          clearTimeout(readTimer);
          readTimer = null;
        }
      };

      const finish = (result: { completed: true } | { completed: false; code: string; httpStatus: number }) => {
        if (settled) return;
        settled = true;
        clearTimers();
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      };

      const client = upstreamUrl.protocol === "https:" ? https : http;
      const upstreamReq = client.request({
        protocol: upstreamUrl.protocol,
        hostname: upstreamUrl.hostname,
        port: upstreamUrl.port || (upstreamUrl.protocol === "https:" ? 443 : 80),
        path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
        method: "POST",
        headers,
        agent: upstreamUrl.protocol === "https:" ? this.httpsAgent : this.httpAgent,
      });

      const onAbort = () => { // 下游客户端主动取消时立即销毁上游 socket 避免重复执行
        upstreamReq.destroy();
        finish({ completed: true });
      };
      signal.addEventListener("abort", onAbort, { once: true });

      const armReadTimer = () => { // 刷新上游读超时定时器（已发包后超时归类为第 2 级 UPSTREAM_RESULT_UNKNOWN）
        if (readTimer) clearTimeout(readTimer);
        readTimer = setTimeout(() => {
          upstreamReq.destroy();
          triggerFailure({ readTimedOut: true, errorMessage: "上游读取响应超时" }); // 经有界异常收口包装派发（修复 S07）
        }, readTimeoutMs);
        readTimer.unref?.();
      };

      const handleFailure = async (fault: { // 按互斥 5 级决策树执行唯一裁决与状态变更（全程 try/catch 保底收口，修复 S07）
        connectFailedBeforeSend?: boolean;
        readTimedOut?: boolean;
        httpStatus?: number;
        respHeaders?: IncomingHttpHeaders;
        bodyText?: string;
        errorMessage?: string;
      }) => {
        clearTimers();
        if (signal.aborted) {
          finish({ completed: true });
          return;
        }

        const decision = classifyGatewayError({
          emittedSemantic,
          requestSent,
          connectFailedBeforeSend: Boolean(fault.connectFailedBeforeSend),
          readTimedOut: Boolean(fault.readTimedOut),
          httpStatus: fault.httpStatus,
          headers: fault.respHeaders,
          bodyText: fault.bodyText,
          oauthProvider: account.oauthProvider,
          consecutiveFailures: account.consecutiveFailures,
          nowMs: this.ctx.clock.now(),
          errorMessage: fault.errorMessage ? this.ctx.redactor.redactString(fault.errorMessage) : undefined,
        });

        if (decision.kind === "stream_aborted_after_output") { // ① 吐出语义后断流：发协议内错误帧并立刻结束，备号 = 0
          const encoder = streamEncoder ?? new ClientStreamEncoder(clientProtocol, canonicalReq.model);
          for (const frame of encoder.encodeProtocolError(decision.code, this.ctx.redactor.redactString(decision.message))) {
            if (!res.writableEnded) res.write(frame);
          }
          if (!res.writableEnded) res.end();
          finish({ completed: true });
          return;
        }

        if (decision.accountMutation === "auth_expired") { // ④ 401 -> 经互斥锁+epoch 标 AuthExpired 后切备号，持久化异常绝不挂起连接（修复 S07）
          try {
            await this.markAccountAuthExpired(account.accountId, startEpoch);
          } catch (persistErr) {
            this.ctx.emitEvent(
              "providers_changed",
              `persist_auth_expired_failed:${account.accountId}:${this.ctx.redactor.redactString((persistErr as Error)?.message ?? String(persistErr))}`,
            ); // 仅记录脱敏事件不抛出 unhandledRejection
          }
          finish({ completed: false, code: decision.code, httpStatus: decision.httpStatus });
          return;
        }

        if (decision.accountMutation === "cooldown") { // ⑤ 前置失败/真实 429/500/502/503 -> 冷却合并后切备号，持久化异常绝不挂起连接（修复 S07）
          try {
            await this.markAccountCooldown(account.accountId, startEpoch, decision.cooldownMs);
          } catch (persistErr) {
            this.ctx.emitEvent(
              "providers_changed",
              `persist_cooldown_failed:${account.accountId}:${this.ctx.redactor.redactString((persistErr as Error)?.message ?? String(persistErr))}`,
            ); // 仅记录脱敏事件不抛出 unhandledRejection
          }
          finish({ completed: false, code: decision.code, httpStatus: decision.httpStatus });
          return;
        }

        // ② UPSTREAM_RESULT_UNKNOWN (504)、③ 400/403/404/422/AGY假429、⑥ 未知非重试错误：直接回客户端且备号 = 0
        writeJsonResponse(
          res,
          decision.httpStatus,
          encodeClientHttpError(
            clientProtocol,
            decision.httpStatus,
            decision.code,
            this.ctx.redactor.redactString(decision.message),
          ),
        );
        finish({ completed: true });
      };

      const triggerFailure = (fault: Parameters<typeof handleFailure>[0]): void => { // 共享单次失败收口包装，杜绝裸 void 异步调用泄漏 unhandledRejection 或挂起 Promise（修复 S07）
        if (settled || failureClaimed) return; // 单次尝试仅执行一次失败收口
        failureClaimed = true; // 同步抢占失败收口权
        void handleFailure(fault).catch((unexpectedErr) => { // 兜底捕获任何意外异常，确保写回错误响应并 resolve 外层 Promise
          const safeMsg = this.ctx.redactor.redactString((unexpectedErr as Error)?.message ?? "网关失败处理异常");
          if (!res.headersSent && !res.writableEnded) { // 未发响应头时写回 500 JSON 错误
            writeJsonResponse(res, 500, encodeClientHttpError(clientProtocol, 500, "GATEWAY_INTERNAL_ERROR", safeMsg));
          } else if (!res.writableEnded) { // 已开流时安全关闭连接防客户端挂起
            res.end();
          }
          finish({ completed: true }); // 强制 resolve 外层 Promise 杜绝永久挂起
        });
      };

      let streamEncoder: ClientStreamEncoder | null = null;

      upstreamReq.on("socket", (socket) => {
        if (!socket.connecting) {
          connected = true;
          return;
        }
        connectTimer = setTimeout(() => { // 建连阶段超时属于发包前失败，允许切备号
          if (!connected && !requestSent) {
            upstreamReq.destroy();
            triggerFailure({ connectFailedBeforeSend: true, errorMessage: "上游建连超时" }); // 经统一收口包装派发（修复 S07）
          }
        }, connectTimeoutMs);
        connectTimer.unref?.();
        socket.once("connect", () => {
          connected = true;
          if (connectTimer) {
            clearTimeout(connectTimer);
            connectTimer = null;
          }
        });
      });

      upstreamReq.on("finish", () => { // 请求体全部写入底层 socket 后置位 requestSent 并启动读超时预算
        requestSent = true;
        armReadTimer();
      });

      upstreamReq.on("error", (err: NodeJS.ErrnoException) => {
        if (settled || signal.aborted) return;
        const isConnectErr =
          !connected ||
          !requestSent ||
          err.code === "ECONNREFUSED" ||
          err.code === "ENOTFOUND" ||
          err.code === "EHOSTUNREACH" ||
          err.code === "EAI_AGAIN";
        if (isConnectErr && !emittedSemantic) {
          triggerFailure({ connectFailedBeforeSend: true, errorMessage: err.message }); // 经统一收口包装派发（修复 S07）
        } else if (emittedSemantic) {
          triggerFailure({ errorMessage: err.message }); // 经统一收口包装派发（修复 S07）
        } else {
          triggerFailure({ readTimedOut: true, errorMessage: err.message }); // 经统一收口包装派发（修复 S07）
        }
      });

      upstreamReq.on("response", (upstreamRes) => {
        if (settled || signal.aborted) {
          upstreamRes.resume();
          return;
        }
        requestSent = true; // 收到响应必然已发送请求
        const status = upstreamRes.statusCode ?? 502;
        armReadTimer(); // 保持读超时覆盖流与正文读取

        if (status < 200 || status >= 300) { // 上游返回非 2xx：读取错误正文后进入互斥分类
          const errChunks: Buffer[] = [];
          upstreamRes.on("data", (c: Buffer) => {
            errChunks.push(c);
            armReadTimer();
          });
          upstreamRes.on("end", () => {
            const bodyText = Buffer.concat(errChunks).toString("utf8");
            triggerFailure({ // 经统一收口包装派发（修复 S07）
              httpStatus: status,
              respHeaders: upstreamRes.headers,
              bodyText,
              errorMessage: bodyText || `Upstream HTTP ${status}`,
            });
          });
          upstreamRes.on("error", (err) => {
            triggerFailure({ httpStatus: status, errorMessage: err.message }); // 经统一收口包装派发（修复 S07）
          });
          return;
        }

        // ==================== 非流式 200 响应处理 ====================
        if (!canonicalReq.stream) {
          const chunks: Buffer[] = [];
          upstreamRes.on("data", (c: Buffer) => {
            chunks.push(c);
            armReadTimer();
          });
          upstreamRes.on("end", () => {
            clearTimers();
            if (settled || signal.aborted) return;
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
              const canonicalResp = decodeUpstreamResponse(account.protocol, parsed, upstreamModel, this.signatureCache);
              const clientBody = encodeClientResponse(clientProtocol, canonicalResp, canonicalReq.model);
              writeJsonResponse(res, 200, clientBody);
              finish({ completed: true });
            } catch (err) {
              triggerFailure({ errorMessage: `解析上游响应失败: ${(err as Error).message}` }); // 经统一收口包装派发（修复 S07）
            }
          });
          upstreamRes.on("error", (err) => {
            triggerFailure({ readTimedOut: true, errorMessage: err.message }); // 经统一收口包装派发（修复 S07）
          });
          return;
        }

        // ==================== 流式 200 SSE 零全流缓冲逐 chunk 转换 ====================
        const sseParser = new SseIncrementalParser();
        const decoder = new UpstreamStreamDecoder(account.protocol, this.signatureCache);
        streamEncoder = new ClientStreamEncoder(clientProtocol, canonicalReq.model);
        const preSemanticFrames: string[] = []; // 在首个不可撤回语义事件到达前暂存纯 role/start 帧，防止首字节前挂起读超时无法回 504

        const ensureClientStreamHeaders = () => {
          if (streamHeadersSentToClient || res.headersSent) return;
          streamHeadersSentToClient = true;
          res.statusCode = 200;
          res.setHeader("content-type", "text/event-stream; charset=utf-8");
          res.setHeader("cache-control", "no-cache");
          res.setHeader("connection", "keep-alive");
          res.flushHeaders?.();
          for (const buffered of preSemanticFrames) {
            res.write(buffered);
          }
          preSemanticFrames.length = 0;
        };

        const dispatchCanonicalEvent = (event: ReturnType<UpstreamStreamDecoder["decodeSseMessage"]>[number]) => {
          if (settled || signal.aborted) return;
          if (isIrrevocableSemanticEvent(event)) { // 命中首个非空文本或首个 tool 片段：立即锁定不可撤回边界并实时 flush
            emittedSemantic = true;
            ensureClientStreamHeaders();
          }
          if (event.kind === "error" || event.kind === "stop") { // 终结或协议内错误事件到来时确保打开流并发送
            ensureClientStreamHeaders();
          }
          const encodedFrames = streamEncoder!.encodeEvent(event);
          if (encodedFrames.length === 0) return;
          if (streamHeadersSentToClient) {
            for (const frame of encodedFrames) {
              if (!res.writableEnded) res.write(frame); // 逐事件即时写入零缓冲
            }
          } else {
            preSemanticFrames.push(...encodedFrames); // 首语义前仅暂存 role/ping 帧，支持读超时仍可返 504
          }
        };

        upstreamRes.on("data", (chunk: Buffer) => {
          if (settled || signal.aborted) return;
          armReadTimer();
          sseParser.push(chunk, (sseMsg) => {
            const events = decoder.decodeSseMessage(sseMsg);
            for (const ev of events) {
              dispatchCanonicalEvent(ev);
            }
          });
        });

        upstreamRes.on("end", () => {
          if (settled || signal.aborted) return;
          clearTimers();
          sseParser.flush((sseMsg) => {
            const events = decoder.decodeSseMessage(sseMsg);
            for (const ev of events) {
              dispatchCanonicalEvent(ev);
            }
          });
          for (const ev of decoder.flush()) { // 兜底上游已发 finish_reason 但省略 [DONE] 的 EOF 场景，保证延迟 stop 不丢且不重复
            dispatchCanonicalEvent(ev);
          }

          if (!decoder.isTerminated()) { // 上游提前 EOF 未发终结事件
            if (emittedSemantic) { // 已发首语义后 EOF：按第 1 级发协议内错误帧中止，严禁伪造正常结束，备号 = 0
              triggerFailure({ errorMessage: "上游流在输出语义片段后提前断开 (EOF)" }); // 经统一收口包装派发（修复 S07）
              return;
            }
            // 未发语义即 EOF：结果未知，返回 504 UPSTREAM_RESULT_UNKNOWN，备号 = 0
            triggerFailure({ readTimedOut: true, errorMessage: "上游流未输出任何有效内容即提前断开" }); // 经统一收口包装派发（修复 S07）
            return;
          }

          if (!res.writableEnded) res.end();
          finish({ completed: true });
        });

        upstreamRes.on("error", (err) => {
          triggerFailure({ readTimedOut: !emittedSemantic, errorMessage: err.message }); // 经统一收口包装派发（修复 S07）
        });
      });

      upstreamReq.write(bodyBuffer); // 发送已编码上游请求体
      upstreamReq.end();
    });
  }
}
