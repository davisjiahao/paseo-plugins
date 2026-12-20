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
  type OutboundRedactionMode,
  type ProvidersConfigSection,
  type ProvidersModuleOptions,
  type ProviderProtocol,
  type RoutingStrategy,
  type StoredRoutingGroup,
  type StoredRoutingGroupMember,
  type StoredUpstreamAccount,
} from "../types"; // 引入配置与超时常量（含 ProvidersConfigSection、StoredRoutingGroup 与策略类型）
import { classifyGatewayError, mergeCooldownUntil } from "./cooldown"; // 引入互斥 5 级错误分类器与冷却合并函数
import { LatencyTracker } from "./latency-tracker"; // 引入 EMA 延迟与健康追踪器（lowest_latency 选路）
import {
  GatewayEventBuffer,
  applyEmbeddingsRedaction,
  applyModelRewriteRules,
  applyOutboundMiddleware,
  estimateCanonicalInputTokens,
  estimateEmbeddingsInputTokens,
  requestHasMultimodalContent,
} from "./middleware"; // 引入出站文本脱敏/参数覆写中间件、模型改写、Token 估算与轻量内存流水环
import { MemberRateLimiter } from "./rate-limiter"; // 引入成员级 60s 滑动窗 RPM/TPM 与并发槽位限流器

// 改动原因：实现零全流缓冲四协议 LLM 网关路由器与 Failover 执行引擎，升级智能策略/限流/能力路由/出站脱敏/轻量流水与 embeddings/count_tokens 扩展端点；业务背景：满足 P2-A 路由治理与零破坏向后兼容（保 TC-012 默认 maxAttempts=2）；影响范围：server/modules/providers/

export interface CandidateRoute { // 单个已解析的候选上游账号与目标模型
  account: StoredUpstreamAccount; // 候选账号快照
  upstreamModel: string; // 目标上游模型名
  routeGroupId?: string; // 所属路由组 ID（供限流/轮转指针/流水关联）
  routeGroupName?: string; // 所属路由组名称（用于日志与错误汇总）
  member?: StoredRoutingGroupMember; // 对应路由组成员配置（含 weight/限流/capabilities）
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
  items: Array<{
    accountId: string;
    account?: StoredUpstreamAccount;
    upstreamModel: string;
    routeGroupId?: string;
    routeGroupName?: string;
    member?: StoredRoutingGroupMember;
  }>,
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
        ...(item.routeGroupId !== undefined ? { routeGroupId: item.routeGroupId } : {}),
        ...(item.routeGroupName !== undefined ? { routeGroupName: item.routeGroupName } : {}),
        ...(item.member !== undefined ? { member: item.member } : {}),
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
      routeGroupId: group.groupId,
      routeGroupName: group.name,
      member,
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
  readonly rateLimiter: MemberRateLimiter; // 成员级 60s 滑动窗 RPM/TPM 与并发槽位限流器
  readonly latencyTracker: LatencyTracker; // 按 accountId:model 维度的 EMA 延迟与健康追踪器
  readonly eventBuffer: GatewayEventBuffer; // 极轻量内存态最近 100 条网关路由流水缓冲
  private readonly roundRobinCursors = new Map<string, number>(); // 按 groupId 维护 round_robin 单调轮转指针
  private readonly weightedCurrentWeights = new Map<string, Map<string, number>>(); // 按 groupId 维护平滑加权轮转当前权重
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
    this.rateLimiter = new MemberRateLimiter(ctx.clock);
    this.latencyTracker = new LatencyTracker(ctx.clock);
    this.eventBuffer = new GatewayEventBuffer(ctx.redactor, 100);
    this.httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });
    this.httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64 });
    this.bindGatewayBodyLimitFromSettings();
    this.ctx.lifecycle.register("providers-gateway-agents", () => { // 插件卸载时彻底释放连接池套接字与内存状态
      this.httpAgent.destroy();
      this.httpsAgent.destroy();
      this.signatureCache.clear();
      this.rateLimiter.clear();
      this.latencyTracker.clear();
      this.eventBuffer.clear();
      this.roundRobinCursors.clear();
      this.weightedCurrentWeights.clear();
    });
  }

  getRecentEvents(options?: { limit?: number; groupId?: string }) { // 供管理面 pcc.providers.gateway_events 只读读取最近网关流水
    return this.eventBuffer.list(options);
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

  registerRoutes(): void { // 向 T0 LocalHttpRouter 注册四线协议、扩展端点与模型目录数据面端点（最长前缀自动优先匹配）
    const r = this.ctx.httpRouter;
    r.registerPrefix("/v1/messages/count_tokens", (req, res, meta) => this.handleCountTokens(req, res, meta.pathname));
    r.registerPrefix("/messages/count_tokens", (req, res, meta) => this.handleCountTokens(req, res, meta.pathname));
    r.registerPrefix("/v1/embeddings", (req, res, meta) => this.handleEmbeddings(req, res, meta.pathname));
    r.registerPrefix("/embeddings", (req, res, meta) => this.handleEmbeddings(req, res, meta.pathname));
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

  private orderCandidatesByStrategy( // 按路由组策略生成保底全列表候选序列（不丢备选）
    candidates: readonly CandidateRoute[],
    group: StoredRoutingGroup | undefined,
  ): { ordered: CandidateRoute[]; strategy: RoutingStrategy } {
    const strategy: RoutingStrategy = group?.strategy ?? "priority";
    if (candidates.length <= 1 || strategy === "priority") {
      return { ordered: [...candidates], strategy };
    }
    const groupKey = group?.groupId ?? "__default__";
    if (strategy === "round_robin") {
      const cursor = this.roundRobinCursors.get(groupKey) ?? 0;
      const offset = cursor % candidates.length;
      this.roundRobinCursors.set(groupKey, (cursor + 1) >>> 0);
      return {
        ordered: [...candidates.slice(offset), ...candidates.slice(0, offset)],
        strategy,
      };
    }
    if (strategy === "weighted") {
      // 平滑加权轮转（SWRR）：确定性严格按权重分配首选，且其余成员按权重降序保底保留为备选
      let state = this.weightedCurrentWeights.get(groupKey);
      if (!state) {
        state = new Map<string, number>();
        this.weightedCurrentWeights.set(groupKey, state);
      }
      const activeKeys = new Set<string>();
      const entries = candidates.map((candidate, idx) => {
        const memberKey = `${candidate.account.accountId}:${candidate.upstreamModel}:${idx}`;
        const rawWeight = candidate.member?.weight;
        const weight = typeof rawWeight === "number" && Number.isFinite(rawWeight) ? Math.max(1, Math.min(100, Math.trunc(rawWeight))) : 1;
        activeKeys.add(memberKey);
        return { candidate, idx, memberKey, weight };
      });
      for (const existingKey of [...state.keys()]) {
        if (!activeKeys.has(existingKey)) state.delete(existingKey);
      }
      let totalWeight = 0;
      let winner = entries[0]!;
      let bestCurrent = Number.NEGATIVE_INFINITY;
      for (const entry of entries) {
        const nextWeight = (state.get(entry.memberKey) ?? 0) + entry.weight;
        state.set(entry.memberKey, nextWeight);
        totalWeight += entry.weight;
        if (nextWeight > bestCurrent) {
          bestCurrent = nextWeight;
          winner = entry;
        }
      }
      state.set(winner.memberKey, bestCurrent - totalWeight);
      const rest = entries
        .filter((e) => e !== winner)
        .sort((a, b) => (b.weight !== a.weight ? b.weight - a.weight : a.idx - b.idx))
        .map((e) => e.candidate);
      return { ordered: [winner.candidate, ...rest], strategy };
    }
    // lowest_latency：冷启动无样本成员优先探测防饥饿，已采样成员按 EMA 升序排列
    return {
      ordered: this.latencyTracker.sortCandidates(candidates),
      strategy,
    };
  }

  private filterCandidatesByCapabilities( // 按多模态视觉支持与上下文估算长度过滤不兼容成员
    candidates: readonly CandidateRoute[],
    req: ReturnType<typeof decodeInboundRequest>,
    estimatedInputTokens: number,
  ): { eligible: CandidateRoute[]; rejectedReasons: string[] } {
    const requiresVision = requestHasMultimodalContent(req);
    const eligible: CandidateRoute[] = [];
    const rejectedReasons: string[] = [];
    for (const candidate of candidates) {
      const caps = candidate.member?.capabilities;
      if (requiresVision && caps?.vision === false) {
        rejectedReasons.push(`${candidate.account.accountId}:vision_unsupported`);
        continue;
      }
      if (typeof caps?.maxContextTokens === "number" && estimatedInputTokens > caps.maxContextTokens) {
        rejectedReasons.push(`${candidate.account.accountId}:context_exceeded(${estimatedInputTokens}>${caps.maxContextTokens})`);
        continue;
      }
      eligible.push(candidate);
    }
    return { eligible, rejectedReasons };
  }

  private async prepareActiveCandidateAuth( // 每次上游尝试前同步重读账号快照、处理 OAuth 单飞刷新与目标/凭据校验
    candidateAccountId: string,
  ): Promise<
    | { ok: true; activeAccount: StoredUpstreamAccount; startEpoch: number; token: string }
    | { ok: false; code: string; status: number }
  > {
    let activeAccount = this.store.getAccountSnapshot(candidateAccountId);
    if (!activeAccount || activeAccount.disabled) {
      return { ok: false, code: "ACCOUNT_DISABLED", status: 503 };
    }
    let startEpoch = activeAccount.credentialEpoch;

    let isLoopbackNone =
      activeAccount.authType === "api_key" && resolveEffectiveCredentialMode(activeAccount) === "loopback-none";
    let token = isLoopbackNone ? "" : this.ctx.secrets.get(activeAccount.secretRef);
    if (activeAccount.authType === "oauth" && this.oauth.needsProactiveRefresh(activeAccount)) {
      const refreshed = await this.oauth.refreshAccountTokenSingleflight(activeAccount.accountId, startEpoch);
      if (refreshed.ok && refreshed.accessToken) {
        const postRefresh = this.store.getAccountSnapshot(activeAccount.accountId);
        if (!postRefresh || postRefresh.disabled) {
          return { ok: false, code: "ACCOUNT_DISABLED", status: 503 };
        }
        activeAccount = postRefresh;
        startEpoch = postRefresh.credentialEpoch;
        token = refreshed.accessToken;
      } else if (refreshed.unrecoverable) {
        return { ok: false, code: "AUTH_EXPIRED", status: 401 };
      } else {
        const latest = this.store.getAccountSnapshot(activeAccount.accountId);
        if (!latest || latest.disabled) {
          return { ok: false, code: "ACCOUNT_DISABLED", status: 503 };
        }
        activeAccount = latest;
        startEpoch = latest.credentialEpoch;
        isLoopbackNone =
          activeAccount.authType === "api_key" && resolveEffectiveCredentialMode(activeAccount) === "loopback-none";
        token = isLoopbackNone ? "" : this.ctx.secrets.get(activeAccount.secretRef);
      }
    }

    if (isLoopbackNone) {
      if (!isLoopbackUrl(activeAccount.baseUrl)) {
        return { ok: false, code: "INVALID_LOOPBACK_TARGET", status: 503 };
      }
    } else if (!hasNonBlankSecret(token)) {
      try {
        await this.markAccountAuthExpired(activeAccount.accountId, startEpoch);
      } catch {
        // 写盘故障不影响本次故障转移与有界收口
      }
      return { ok: false, code: "MISSING_CREDENTIAL", status: 401 };
    }

    if (!validateProviderBaseUrl(activeAccount.baseUrl).ok || containsCredentialValue(activeAccount.baseUrl, this.ctx.redactor, [token])) {
      return { ok: false, code: "INVALID_TARGET", status: 503 };
    }

    return { ok: true, activeAccount, startEpoch, token: token ?? "" };
  }

  private sendUpstreamJsonRequest( // 共享轻量 JSON POST 发送器（供 /v1/embeddings 与 /v1/messages/count_tokens 复用连接池与超时控制）
    upstreamUrl: URL,
    headers: Record<string, string>,
    bodyObj: unknown,
    signal: AbortSignal,
  ): Promise<
    | { ok: true; status: number; headers: IncomingHttpHeaders; bodyText: string; durationMs: number }
    | { ok: false; aborted?: boolean; connectFailedBeforeSend?: boolean; readTimedOut?: boolean; message: string; durationMs: number }
  > {
    const startMs = this.ctx.clock.monotonicNow();
    if (signal.aborted) { // 入口先判已中止信号：不发上游请求、直接返回中止态，防已中止 AbortSignal 跳过 listener 导致挂死或槽位泄露
      return Promise.resolve({
        ok: false,
        aborted: true,
        message: "Client aborted",
        durationMs: 0,
      });
    }
    const bodyBuffer = Buffer.from(JSON.stringify(bodyObj), "utf8");
    const reqHeaders: Record<string, string> = {
      ...headers,
      "content-type": "application/json",
      "content-length": String(bodyBuffer.byteLength),
    };
    const connectTimeoutMs = this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const readTimeoutMs = this.options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;

    return new Promise((resolve) => {
      let settled = false;
      let connected = false;
      let requestSent = false;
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

      const finish = (
        result:
          | { ok: true; status: number; headers: IncomingHttpHeaders; bodyText: string; durationMs: number }
          | { ok: false; aborted?: boolean; connectFailedBeforeSend?: boolean; readTimedOut?: boolean; message: string; durationMs: number },
      ) => {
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
        headers: reqHeaders,
        agent: upstreamUrl.protocol === "https:" ? this.httpsAgent : this.httpAgent,
      });

      const onAbort = () => {
        upstreamReq.destroy();
        finish({ ok: false, aborted: true, message: "Client aborted", durationMs: Math.max(0, this.ctx.clock.monotonicNow() - startMs) });
      };
      signal.addEventListener("abort", onAbort, { once: true });

      const armReadTimer = () => {
        if (readTimer) clearTimeout(readTimer);
        readTimer = setTimeout(() => {
          upstreamReq.destroy();
          finish({
            ok: false,
            readTimedOut: true,
            message: "上游读取响应超时",
            durationMs: Math.max(0, this.ctx.clock.monotonicNow() - startMs),
          });
        }, readTimeoutMs);
        readTimer.unref?.();
      };

      upstreamReq.on("socket", (socket) => {
        if (!socket.connecting) {
          connected = true;
          return;
        }
        connectTimer = setTimeout(() => {
          if (!connected && !requestSent) {
            upstreamReq.destroy();
            finish({
              ok: false,
              connectFailedBeforeSend: true,
              message: "上游建连超时",
              durationMs: Math.max(0, this.ctx.clock.monotonicNow() - startMs),
            });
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

      upstreamReq.on("finish", () => {
        requestSent = true;
        armReadTimer();
      });

      upstreamReq.on("error", (err: NodeJS.ErrnoException) => {
        if (settled) return;
        if (signal.aborted) { // 若命中已中止信号必须显式 finish 收口，避免 Promise 永不 settle 导致并发槽位永久泄露
          finish({
            ok: false,
            aborted: true,
            message: "Client aborted",
            durationMs: Math.max(0, this.ctx.clock.monotonicNow() - startMs),
          });
          return;
        }
        const isConnectErr =
          !connected ||
          !requestSent ||
          err.code === "ECONNREFUSED" ||
          err.code === "ENOTFOUND" ||
          err.code === "EHOSTUNREACH" ||
          err.code === "EAI_AGAIN";
        finish({
          ok: false,
          connectFailedBeforeSend: isConnectErr,
          readTimedOut: !isConnectErr,
          message: err.message,
          durationMs: Math.max(0, this.ctx.clock.monotonicNow() - startMs),
        });
      });

      upstreamReq.on("response", (upstreamRes) => {
        if (settled) {
          upstreamRes.resume();
          return;
        }
        if (signal.aborted) { // 客户端已中止时显式排空并 finish 收口，防止卡满 readTimeoutMs
          upstreamRes.resume();
          finish({
            ok: false,
            aborted: true,
            message: "Client aborted",
            durationMs: Math.max(0, this.ctx.clock.monotonicNow() - startMs),
          });
          return;
        }
        requestSent = true;
        armReadTimer();
        const chunks: Buffer[] = [];
        upstreamRes.on("data", (c: Buffer) => {
          chunks.push(c);
          armReadTimer();
        });
        upstreamRes.on("end", () => {
          finish({
            ok: true,
            status: upstreamRes.statusCode ?? 502,
            headers: upstreamRes.headers,
            bodyText: Buffer.concat(chunks).toString("utf8"),
            durationMs: Math.max(0, this.ctx.clock.monotonicNow() - startMs),
          });
        });
        upstreamRes.on("error", (err) => {
          finish({
            ok: false,
            readTimedOut: true,
            message: err.message,
            durationMs: Math.max(0, this.ctx.clock.monotonicNow() - startMs),
          });
        });
      });

      upstreamReq.write(bodyBuffer);
      upstreamReq.end();
    });
  }

  private async handleEmbeddings(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> { // 处理 POST /v1/embeddings（过 maxBytes 门禁、按路由组选路/限流/冷却并透传 OpenAI Embeddings）
    const requestStartMs = this.ctx.clock.monotonicNow();
    if (req.method !== "POST") {
      writeJsonResponse(res, 405, encodeClientHttpError("openai_chat", 405, "METHOD_NOT_ALLOWED", "Only POST is supported"));
      return;
    }

    let rawBody: Record<string, unknown>;
    try {
      rawBody = await readRequestBodyJson(req, this.maxGatewayBodyBytes);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        writeJsonResponse(res, 413, encodeClientHttpError("openai_chat", 413, err.code, err.message));
        return;
      }
      writeJsonResponse(res, 400, encodeClientHttpError("openai_chat", 400, "INVALID_JSON", "请求体不是合法 JSON 对象"));
      return;
    }

    const requestedModel = typeof rawBody.model === "string" ? rawBody.model.trim() : "";
    if (!requestedModel) {
      writeJsonResponse(res, 400, encodeClientHttpError("openai_chat", 400, "MISSING_MODEL", "请求缺少 model 字段"));
      return;
    }
    if (rawBody.input === undefined || rawBody.input === null) {
      writeJsonResponse(res, 400, encodeClientHttpError("openai_chat", 400, "MISSING_INPUT", "Embeddings 请求缺少 input 字段"));
      return;
    }

    const resolved = this.resolveCandidates(requestedModel);
    const recordEmbEvent = (fields: {
      outboundProtocol?: "openai_embeddings";
      accountId?: string;
      strategy?: RoutingStrategy;
      attempts: number;
      failoverCount: number;
      statusCode: number;
      redactionAction?: OutboundRedactionMode;
      redactionHits?: number;
      errorCode?: string;
    }) => {
      this.eventBuffer.record({
        timestamp: this.ctx.clock.isoNow(),
        path: pathname,
        inboundProtocol: "openai_embeddings",
        ...(fields.outboundProtocol ? { outboundProtocol: fields.outboundProtocol } : {}),
        ...(resolved.group?.groupId ? { groupId: resolved.group.groupId } : {}),
        model: requestedModel,
        ...(fields.accountId ? { accountId: fields.accountId } : {}),
        ...(fields.strategy ? { strategy: fields.strategy } : {}),
        attempts: fields.attempts,
        failoverCount: fields.failoverCount,
        statusCode: fields.statusCode,
        durationMs: Math.max(0, this.ctx.clock.monotonicNow() - requestStartMs),
        ...(fields.redactionAction ? { redactionAction: fields.redactionAction } : {}),
        ...(fields.redactionHits !== undefined ? { redactionHits: fields.redactionHits } : {}),
        ...(fields.errorCode ? { errorCode: fields.errorCode } : {}),
      });
    };

    if (!resolved.foundRoute) {
      writeJsonResponse(res, 404, encodeClientHttpError("openai_chat", 404, "MODEL_NOT_ROUTABLE", `未找到模型或路由组: ${requestedModel}`));
      recordEmbEvent({ attempts: 0, failoverCount: 0, statusCode: 404, errorCode: "MODEL_NOT_ROUTABLE" });
      return;
    }
    if (resolved.candidates.length === 0) {
      const summary = resolved.skipped.map((s) => `${s.accountId}:${s.reason}`).join(", ");
      writeJsonResponse(
        res,
        503,
        encodeClientHttpError("openai_chat", 503, "ALL_CANDIDATES_UNAVAILABLE", summary ? `路由组内无可用账号 (${summary})` : "路由组内无成员账号"),
      );
      recordEmbEvent({ attempts: 0, failoverCount: 0, statusCode: 503, errorCode: "ALL_CANDIDATES_UNAVAILABLE" });
      return;
    }

    const redaction = applyEmbeddingsRedaction(rawBody.input, resolved.group?.outboundPolicy, this.ctx.redactor);
    if (!redaction.ok) {
      writeJsonResponse(res, redaction.statusCode, encodeClientHttpError("openai_chat", redaction.statusCode, redaction.code, redaction.message));
      recordEmbEvent({
        attempts: 0,
        failoverCount: 0,
        statusCode: redaction.statusCode,
        redactionAction: redaction.redactionAction,
        redactionHits: redaction.redactionHits,
        errorCode: redaction.code,
      });
      return;
    }

    const compatible = resolved.candidates.filter(
      (c) => c.account.protocol === "openai_chat" || c.account.protocol === "openai_responses",
    );
    if (compatible.length === 0) {
      writeJsonResponse(
        res,
        400,
        encodeClientHttpError("openai_chat", 400, "EMBEDDINGS_UNSUPPORTED", "目标路由组中不存在支持 OpenAI Embeddings 协议的上游账号"),
      );
      recordEmbEvent({
        attempts: 0,
        failoverCount: 0,
        statusCode: 400,
        redactionAction: redaction.redactionAction,
        redactionHits: redaction.redactionHits,
        errorCode: "EMBEDDINGS_UNSUPPORTED",
      });
      return;
    }

    const { ordered, strategy } = this.orderCandidatesByStrategy(compatible, resolved.group);
    const maxUpstreamAttempts = Math.max(1, Math.min(10, Math.trunc(resolved.group?.maxAttempts ?? 2)));
    const estimatedTokens = estimateEmbeddingsInputTokens(redaction.input);

    const clientAbort = new AbortController();
    const onClientClose = () => {
      if (!res.writableEnded) clientAbort.abort();
    };
    res.on("close", onClientClose);

    const failureSummary: Array<{ accountId: string; code: string; status: number }> = [];
    const rateLimitSkips: Array<{ accountId: string; reason: string; retryAfterSec: number }> = [];
    let upstreamAttempts = 0;

    try {
      for (const candidate of ordered) {
        if (upstreamAttempts >= maxUpstreamAttempts) break;
        if (clientAbort.signal.aborted) return;

        const rateKey = `${resolved.group?.groupId ?? "__direct__"}:${candidate.account.accountId}:${candidate.upstreamModel}`;
        const acquired = this.rateLimiter.tryAcquire(rateKey, candidate.member, estimatedTokens);
        if (!acquired.ok) {
          rateLimitSkips.push({ accountId: candidate.account.accountId, reason: acquired.reason, retryAfterSec: acquired.retryAfterSec });
          continue;
        }

        try {
          const auth = await this.prepareActiveCandidateAuth(candidate.account.accountId);
          if (clientAbort.signal.aborted) return; // 客户端在鉴权/OAuth 刷新期间断开，立即退出由 finally 归还并发槽位
          if (!auth.ok) {
            failureSummary.push({ accountId: candidate.account.accountId, code: auth.code, status: auth.status });
            continue;
          }
          const { activeAccount, startEpoch, token } = auth;
          const targetModel = applyModelRewriteRules(
            candidate.upstreamModel,
            requestedModel,
            resolved.resolvedModel,
            resolved.group?.modelRewriteRules,
          );
          const upstreamUrl = buildUpstreamUrl(activeAccount.baseUrl, "/v1/embeddings", resolveEffectivePathMode(activeAccount));
          const upstreamPayload = { ...rawBody, model: targetModel, input: redaction.input };
          upstreamAttempts += 1;

          const result = await this.sendUpstreamJsonRequest(
            upstreamUrl,
            buildAuthHeaders(activeAccount, token),
            upstreamPayload,
            clientAbort.signal,
          );

          if (!result.ok) {
            if (result.aborted) return;
            this.latencyTracker.recordFailure(activeAccount.accountId, candidate.upstreamModel);
            const decision = classifyGatewayError({
              emittedSemantic: false,
              requestSent: !result.connectFailedBeforeSend,
              connectFailedBeforeSend: Boolean(result.connectFailedBeforeSend),
              readTimedOut: Boolean(result.readTimedOut),
              consecutiveFailures: activeAccount.consecutiveFailures,
              nowMs: this.ctx.clock.now(),
              errorMessage: this.ctx.redactor.redactString(result.message),
            });
            if (decision.accountMutation === "cooldown") {
              await this.markAccountCooldown(activeAccount.accountId, startEpoch, decision.cooldownMs).catch(() => undefined);
              failureSummary.push({ accountId: activeAccount.accountId, code: decision.code, status: decision.httpStatus });
              continue;
            }
            writeJsonResponse(
              res,
              decision.httpStatus,
              encodeClientHttpError("openai_chat", decision.httpStatus, decision.code, this.ctx.redactor.redactString(decision.message)),
            );
            recordEmbEvent({
              outboundProtocol: "openai_embeddings",
              accountId: activeAccount.accountId,
              strategy,
              attempts: upstreamAttempts,
              failoverCount: Math.max(0, upstreamAttempts - 1),
              statusCode: decision.httpStatus,
              redactionAction: redaction.redactionAction,
              redactionHits: redaction.redactionHits,
              errorCode: decision.code,
            });
            return;
          }

          if (result.status >= 200 && result.status < 300) {
            this.latencyTracker.recordSuccess(activeAccount.accountId, candidate.upstreamModel, { durationMs: result.durationMs });
            try {
              const parsed = JSON.parse(result.bodyText) as Record<string, unknown>;
              writeJsonResponse(res, 200, parsed);
            } catch {
              writeJsonResponse(res, 502, encodeClientHttpError("openai_chat", 502, "INVALID_UPSTREAM_JSON", "上游 Embeddings 返回非法 JSON"));
              recordEmbEvent({
                outboundProtocol: "openai_embeddings",
                accountId: activeAccount.accountId,
                strategy,
                attempts: upstreamAttempts,
                failoverCount: Math.max(0, upstreamAttempts - 1),
                statusCode: 502,
                redactionAction: redaction.redactionAction,
                redactionHits: redaction.redactionHits,
                errorCode: "INVALID_UPSTREAM_JSON",
              });
              return;
            }
            recordEmbEvent({
              outboundProtocol: "openai_embeddings",
              accountId: activeAccount.accountId,
              strategy,
              attempts: upstreamAttempts,
              failoverCount: Math.max(0, upstreamAttempts - 1),
              statusCode: 200,
              redactionAction: redaction.redactionAction,
              redactionHits: redaction.redactionHits,
            });
            return;
          }

          this.latencyTracker.recordFailure(activeAccount.accountId, candidate.upstreamModel);
          const decision = classifyGatewayError({
            emittedSemantic: false,
            requestSent: true,
            connectFailedBeforeSend: false,
            readTimedOut: false,
            httpStatus: result.status,
            headers: result.headers,
            bodyText: result.bodyText,
            oauthProvider: activeAccount.oauthProvider,
            consecutiveFailures: activeAccount.consecutiveFailures,
            nowMs: this.ctx.clock.now(),
            errorMessage: this.ctx.redactor.redactString(result.bodyText || `Upstream HTTP ${result.status}`),
          });
          if (decision.accountMutation === "auth_expired") {
            await this.markAccountAuthExpired(activeAccount.accountId, startEpoch).catch(() => undefined);
            failureSummary.push({ accountId: activeAccount.accountId, code: decision.code, status: decision.httpStatus });
            continue;
          }
          if (decision.accountMutation === "cooldown") {
            await this.markAccountCooldown(activeAccount.accountId, startEpoch, decision.cooldownMs).catch(() => undefined);
            failureSummary.push({ accountId: activeAccount.accountId, code: decision.code, status: decision.httpStatus });
            continue;
          }
          writeJsonResponse(
            res,
            decision.httpStatus,
            encodeClientHttpError("openai_chat", decision.httpStatus, decision.code, this.ctx.redactor.redactString(decision.message)),
          );
          recordEmbEvent({
            outboundProtocol: "openai_embeddings",
            accountId: activeAccount.accountId,
            strategy,
            attempts: upstreamAttempts,
            failoverCount: Math.max(0, upstreamAttempts - 1),
            statusCode: decision.httpStatus,
            redactionAction: redaction.redactionAction,
            redactionHits: redaction.redactionHits,
            errorCode: decision.code,
          });
          return;
        } finally {
          acquired.lease.release(); // 任何正常/失败/异常路径 100% 归还并发槽位
        }
      }

      if (upstreamAttempts === 0 && rateLimitSkips.length > 0 && failureSummary.length === 0) {
        const retryAfterSec = Math.min(...rateLimitSkips.map((s) => s.retryAfterSec));
        const skipText = rateLimitSkips.map((s) => `${s.accountId}:${s.reason}`).join(", ");
        if (!res.headersSent) res.setHeader("retry-after", String(retryAfterSec));
        writeJsonResponse(res, 429, encodeClientHttpError("openai_chat", 429, "RATE_LIMITED", `所有可用成员均触发本地限流 (${skipText})`));
        recordEmbEvent({
          strategy,
          attempts: 0,
          failoverCount: 0,
          statusCode: 429,
          redactionAction: redaction.redactionAction,
          redactionHits: redaction.redactionHits,
          errorCode: "RATE_LIMITED",
        });
        return;
      }

      const last = failureSummary[failureSummary.length - 1];
      const finalStatus = last?.status === 401 ? 401 : 503;
      const summaryText = failureSummary.map((f) => `${f.accountId}:${f.code}(${f.status})`).join("; ");
      writeJsonResponse(
        res,
        finalStatus,
        encodeClientHttpError("openai_chat", finalStatus, "ALL_UPSTREAMS_UNAVAILABLE", this.ctx.redactor.redactString(`所有候选账号不可用: ${summaryText}`)),
      );
      recordEmbEvent({
        outboundProtocol: "openai_embeddings",
        strategy,
        attempts: upstreamAttempts,
        failoverCount: Math.max(0, upstreamAttempts - 1),
        statusCode: finalStatus,
        redactionAction: redaction.redactionAction,
        redactionHits: redaction.redactionHits,
        errorCode: "ALL_UPSTREAMS_UNAVAILABLE",
      });
    } finally {
      res.removeListener("close", onClientClose);
    }
  }

  private async handleCountTokens(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> { // 处理 POST /v1/messages/count_tokens（Anthropic 上游透传，非 Anthropic 或 404/501 回退本地确定性估算）
    const requestStartMs = this.ctx.clock.monotonicNow();
    if (req.method !== "POST") {
      writeJsonResponse(res, 405, encodeClientHttpError("anthropic_messages", 405, "METHOD_NOT_ALLOWED", "Only POST is supported"));
      return;
    }

    let rawBody: Record<string, unknown>;
    try {
      rawBody = await readRequestBodyJson(req, this.maxGatewayBodyBytes);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        writeJsonResponse(res, 413, encodeClientHttpError("anthropic_messages", 413, err.code, err.message));
        return;
      }
      writeJsonResponse(res, 400, encodeClientHttpError("anthropic_messages", 400, "INVALID_JSON", "请求体不是合法 JSON 对象"));
      return;
    }

    let canonicalReq: ReturnType<typeof decodeInboundRequest>;
    try {
      canonicalReq = decodeInboundRequest("anthropic_messages", rawBody);
    } catch (err) {
      if (err instanceof GatewayValidationError) {
        writeJsonResponse(res, err.statusCode, encodeClientHttpError("anthropic_messages", err.statusCode, err.code, err.message));
        return;
      }
      writeJsonResponse(
        res,
        400,
        encodeClientHttpError("anthropic_messages", 400, "INVALID_REQUEST", this.ctx.redactor.redactString((err as Error)?.message ?? "请求参数不合法")),
      );
      return;
    }
    if (!canonicalReq.model) {
      writeJsonResponse(res, 400, encodeClientHttpError("anthropic_messages", 400, "MISSING_MODEL", "请求缺少 model 字段"));
      return;
    }

    const resolved = this.resolveCandidates(canonicalReq.model);
    const recordCountEvent = (fields: {
      outboundProtocol?: "anthropic_messages" | "local_fallback";
      accountId?: string;
      strategy?: RoutingStrategy;
      attempts: number;
      failoverCount: number;
      statusCode: number;
      redactionAction?: OutboundRedactionMode;
      redactionHits?: number;
      errorCode?: string;
    }) => {
      this.eventBuffer.record({
        timestamp: this.ctx.clock.isoNow(),
        path: pathname,
        inboundProtocol: "anthropic_count_tokens",
        ...(fields.outboundProtocol ? { outboundProtocol: fields.outboundProtocol } : {}),
        ...(resolved.group?.groupId ? { groupId: resolved.group.groupId } : {}),
        model: canonicalReq.model,
        ...(fields.accountId ? { accountId: fields.accountId } : {}),
        ...(fields.strategy ? { strategy: fields.strategy } : {}),
        attempts: fields.attempts,
        failoverCount: fields.failoverCount,
        statusCode: fields.statusCode,
        durationMs: Math.max(0, this.ctx.clock.monotonicNow() - requestStartMs),
        ...(fields.redactionAction ? { redactionAction: fields.redactionAction } : {}),
        ...(fields.redactionHits !== undefined ? { redactionHits: fields.redactionHits } : {}),
        ...(fields.errorCode ? { errorCode: fields.errorCode } : {}),
      });
    };

    if (!resolved.foundRoute) {
      writeJsonResponse(res, 404, encodeClientHttpError("anthropic_messages", 404, "MODEL_NOT_ROUTABLE", `未找到模型或路由组: ${canonicalReq.model}`));
      recordCountEvent({ attempts: 0, failoverCount: 0, statusCode: 404, errorCode: "MODEL_NOT_ROUTABLE" });
      return;
    }
    if (resolved.candidates.length === 0) {
      const summary = resolved.skipped.map((s) => `${s.accountId}:${s.reason}`).join(", ");
      writeJsonResponse(
        res,
        503,
        encodeClientHttpError("anthropic_messages", 503, "ALL_CANDIDATES_UNAVAILABLE", summary ? `路由组内无可用账号 (${summary})` : "路由组内无成员账号"),
      );
      recordCountEvent({ attempts: 0, failoverCount: 0, statusCode: 503, errorCode: "ALL_CANDIDATES_UNAVAILABLE" });
      return;
    }

    const mw = applyOutboundMiddleware(canonicalReq, resolved.group?.outboundPolicy, this.ctx.redactor);
    if (!mw.ok) {
      writeJsonResponse(res, mw.statusCode, encodeClientHttpError("anthropic_messages", mw.statusCode, mw.code, mw.message));
      recordCountEvent({
        attempts: 0,
        failoverCount: 0,
        statusCode: mw.statusCode,
        redactionAction: mw.redactionAction,
        redactionHits: mw.redactionHits,
        errorCode: mw.code,
      });
      return;
    }

    const effectiveReq = mw.request;
    const localEstimatedTokens = estimateCanonicalInputTokens(effectiveReq);
    const { ordered, strategy } = this.orderCandidatesByStrategy(resolved.candidates, resolved.group);
    const primary = ordered[0]!;

    const respondLocalFallback = (attempts: number, accountId?: string) => { // 统一本地确定性 Token 估算回退响应
      writeJsonResponse(res, 200, { input_tokens: localEstimatedTokens, estimated: true });
      recordCountEvent({
        outboundProtocol: "local_fallback",
        ...(accountId ? { accountId } : {}),
        strategy,
        attempts,
        failoverCount: Math.max(0, attempts - 1),
        statusCode: 200,
        redactionAction: mw.redactionAction,
        redactionHits: mw.redactionHits,
      });
    };

    // 非 Anthropic 上游：零上游请求直接回退本地确定性估算
    if (primary.account.protocol !== "anthropic_messages") {
      respondLocalFallback(0, primary.account.accountId);
      return;
    }

    const clientAbort = new AbortController();
    const onClientClose = () => {
      if (!res.writableEnded) clientAbort.abort();
    };
    res.on("close", onClientClose);

    const maxUpstreamAttempts = Math.max(1, Math.min(10, Math.trunc(resolved.group?.maxAttempts ?? 2)));
    let upstreamAttempts = 0;

    try {
      for (const candidate of ordered) {
        if (upstreamAttempts >= maxUpstreamAttempts) break;
        if (clientAbort.signal.aborted) return;

        if (candidate.account.protocol !== "anthropic_messages") {
          respondLocalFallback(upstreamAttempts, candidate.account.accountId);
          return;
        }

        const rateKey = `${resolved.group?.groupId ?? "__direct__"}:${candidate.account.accountId}:${candidate.upstreamModel}`;
        const acquired = this.rateLimiter.tryAcquire(rateKey, candidate.member, localEstimatedTokens);
        if (!acquired.ok) {
          continue;
        }

        try {
          const auth = await this.prepareActiveCandidateAuth(candidate.account.accountId);
          if (clientAbort.signal.aborted) return; // 客户端在鉴权/OAuth 刷新期间断开，立即退出由 finally 归还并发槽位
          if (!auth.ok) continue;

          const { activeAccount, startEpoch, token } = auth;
          const targetModel = applyModelRewriteRules(
            candidate.upstreamModel,
            effectiveReq.model,
            resolved.resolvedModel,
            resolved.group?.modelRewriteRules,
          );
          let encoded: ReturnType<typeof encodeUpstreamRequest>;
          try {
            encoded = encodeUpstreamRequest("anthropic_messages", effectiveReq, targetModel, this.signatureCache);
          } catch (err) {
            if (err instanceof GatewayValidationError) { // 无法承载的多模态或参数组合：返回 400，零上游请求、零账号冷却
              writeJsonResponse(
                res,
                err.statusCode,
                encodeClientHttpError("anthropic_messages", err.statusCode, err.code, err.message),
              );
              recordCountEvent({
                outboundProtocol: "anthropic_messages",
                accountId: activeAccount.accountId,
                strategy,
                attempts: upstreamAttempts,
                failoverCount: Math.max(0, upstreamAttempts - 1),
                statusCode: err.statusCode,
                redactionAction: mw.redactionAction,
                redactionHits: mw.redactionHits,
                errorCode: err.code,
              });
              return;
            }
            throw err;
          }
          // 严格按 Anthropic /v1/messages/count_tokens 官方白名单构造载荷，杜绝泄露 temperature/top_p/max_tokens/stream/output_config 等非法键
          const countBody: Record<string, unknown> = {
            model: encoded.body.model,
            messages: encoded.body.messages,
            ...(encoded.body.system !== undefined ? { system: encoded.body.system } : {}),
            ...(encoded.body.tools !== undefined ? { tools: encoded.body.tools } : {}),
            ...(encoded.body.tool_choice !== undefined ? { tool_choice: encoded.body.tool_choice } : {}),
            ...(encoded.body.thinking !== undefined ? { thinking: encoded.body.thinking } : {}),
          };
          const upstreamUrl = buildUpstreamUrl(activeAccount.baseUrl, "/v1/messages/count_tokens", resolveEffectivePathMode(activeAccount));
          upstreamAttempts += 1;

          const result = await this.sendUpstreamJsonRequest(
            upstreamUrl,
            {
              "anthropic-version": "2023-06-01",
              ...buildAuthHeaders(activeAccount, token),
            },
            countBody,
            clientAbort.signal,
          );

          if (!result.ok) {
            if (result.aborted) return;
            const decision = classifyGatewayError({
              emittedSemantic: false,
              requestSent: !result.connectFailedBeforeSend,
              connectFailedBeforeSend: Boolean(result.connectFailedBeforeSend),
              readTimedOut: Boolean(result.readTimedOut),
              consecutiveFailures: activeAccount.consecutiveFailures,
              nowMs: this.ctx.clock.now(),
              errorMessage: this.ctx.redactor.redactString(result.message),
            });
            if (decision.accountMutation === "cooldown") {
              await this.markAccountCooldown(activeAccount.accountId, startEpoch, decision.cooldownMs).catch(() => undefined);
            }
            continue;
          }

          if (result.status >= 200 && result.status < 300) {
            try {
              const parsed = JSON.parse(result.bodyText) as Record<string, unknown>;
              if (typeof parsed.input_tokens === "number" && Number.isFinite(parsed.input_tokens) && parsed.input_tokens >= 0) {
                this.latencyTracker.recordSuccess(activeAccount.accountId, candidate.upstreamModel, { durationMs: result.durationMs });
                writeJsonResponse(res, 200, { ...parsed, input_tokens: Math.trunc(parsed.input_tokens) });
                recordCountEvent({
                  outboundProtocol: "anthropic_messages",
                  accountId: activeAccount.accountId,
                  strategy,
                  attempts: upstreamAttempts,
                  failoverCount: Math.max(0, upstreamAttempts - 1),
                  statusCode: 200,
                  redactionAction: mw.redactionAction,
                  redactionHits: mw.redactionHits,
                });
                return;
              }
            } catch {
              // 响应体无法解析时回退本地估算
            }
            respondLocalFallback(upstreamAttempts, activeAccount.accountId);
            return;
          }

          // 上游不支持 /v1/messages/count_tokens（404/501）：不冷却账号，平滑回退本地确定性估算
          if (result.status === 404 || result.status === 501) {
            respondLocalFallback(upstreamAttempts, activeAccount.accountId);
            return;
          }

          const decision = classifyGatewayError({
            emittedSemantic: false,
            requestSent: true,
            connectFailedBeforeSend: false,
            readTimedOut: false,
            httpStatus: result.status,
            headers: result.headers,
            bodyText: result.bodyText,
            oauthProvider: activeAccount.oauthProvider,
            consecutiveFailures: activeAccount.consecutiveFailures,
            nowMs: this.ctx.clock.now(),
            errorMessage: this.ctx.redactor.redactString(result.bodyText || `Upstream HTTP ${result.status}`),
          });
          if (decision.accountMutation === "auth_expired") {
            await this.markAccountAuthExpired(activeAccount.accountId, startEpoch).catch(() => undefined);
            continue;
          }
          if (decision.accountMutation === "cooldown") {
            await this.markAccountCooldown(activeAccount.accountId, startEpoch, decision.cooldownMs).catch(() => undefined);
            continue;
          }
          writeJsonResponse(
            res,
            decision.httpStatus,
            encodeClientHttpError("anthropic_messages", decision.httpStatus, decision.code, this.ctx.redactor.redactString(decision.message)),
          );
          recordCountEvent({
            outboundProtocol: "anthropic_messages",
            accountId: activeAccount.accountId,
            strategy,
            attempts: upstreamAttempts,
            failoverCount: Math.max(0, upstreamAttempts - 1),
            statusCode: decision.httpStatus,
            redactionAction: mw.redactionAction,
            redactionHits: mw.redactionHits,
            errorCode: decision.code,
          });
          return;
        } finally {
          acquired.lease.release();
        }
      }

      // 全部 Anthropic 上游瞬态不可用或受限时，兜底返回本地确定性估算保障计数可用
      respondLocalFallback(upstreamAttempts);
    } finally {
      res.removeListener("close", onClientClose);
    }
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
    const requestStartMs = this.ctx.clock.monotonicNow();
    this.options.onGatewayRequestStart?.({ pathname, monotonicStartMs: requestStartMs }); // 采集入口单调时间戳（供 TC-011 基准测试）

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
    const recordInfEvent = (fields: {
      outboundProtocol?: ProviderProtocol;
      accountId?: string;
      strategy?: RoutingStrategy;
      attempts: number;
      failoverCount: number;
      statusCode: number;
      ttftMs?: number;
      redactionAction?: OutboundRedactionMode;
      redactionHits?: number;
      errorCode?: string;
    }) => {
      this.eventBuffer.record({
        timestamp: this.ctx.clock.isoNow(),
        path: pathname,
        inboundProtocol: clientProtocol,
        ...(fields.outboundProtocol ? { outboundProtocol: fields.outboundProtocol } : {}),
        ...(resolved.group?.groupId ? { groupId: resolved.group.groupId } : {}),
        model: canonicalReq.model,
        ...(fields.accountId ? { accountId: fields.accountId } : {}),
        ...(fields.strategy ? { strategy: fields.strategy } : {}),
        attempts: fields.attempts,
        failoverCount: fields.failoverCount,
        statusCode: fields.statusCode,
        ...(fields.ttftMs !== undefined ? { ttftMs: fields.ttftMs } : {}),
        durationMs: Math.max(0, this.ctx.clock.monotonicNow() - requestStartMs),
        ...(fields.redactionAction ? { redactionAction: fields.redactionAction } : {}),
        ...(fields.redactionHits !== undefined ? { redactionHits: fields.redactionHits } : {}),
        ...(fields.errorCode ? { errorCode: fields.errorCode } : {}),
      });
    };

    if (!resolved.foundRoute) {
      writeJsonResponse(
        res,
        404,
        encodeClientHttpError(clientProtocol, 404, "MODEL_NOT_ROUTABLE", `未找到模型或路由组: ${canonicalReq.model}`),
      );
      recordInfEvent({ attempts: 0, failoverCount: 0, statusCode: 404, errorCode: "MODEL_NOT_ROUTABLE" });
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
      recordInfEvent({ attempts: 0, failoverCount: 0, statusCode: 503, errorCode: "ALL_CANDIDATES_UNAVAILABLE" });
      return;
    }

    // 1. 执行出站中间件（仅遍历 Canonical IR 文本块，严禁调用 redactStructuredConfig；"block" 命中返回 400 零上游请求零冷却）
    const mwResult = applyOutboundMiddleware(canonicalReq, resolved.group?.outboundPolicy, this.ctx.redactor);
    if (!mwResult.ok) {
      writeJsonResponse(
        res,
        mwResult.statusCode,
        encodeClientHttpError(clientProtocol, mwResult.statusCode, mwResult.code, mwResult.message),
      );
      recordInfEvent({
        attempts: 0,
        failoverCount: 0,
        statusCode: mwResult.statusCode,
        redactionAction: mwResult.redactionAction,
        redactionHits: mwResult.redactionHits,
        errorCode: mwResult.code,
      });
      return;
    }
    const effectiveReq = mwResult.request;
    const estimatedInputTokens = estimateCanonicalInputTokens(effectiveReq);

    // 2. 能力路由过滤（vision / maxContextTokens）：全不满足返回 400 零上游请求零冷却
    const capCheck = this.filterCandidatesByCapabilities(resolved.candidates, effectiveReq, estimatedInputTokens);
    if (capCheck.eligible.length === 0) {
      writeJsonResponse(
        res,
        400,
        encodeClientHttpError(
          clientProtocol,
          400,
          "CAPABILITY_UNSUPPORTED",
          `当前路由组无满足请求能力要求的成员 (${capCheck.rejectedReasons.join(", ")})`,
        ),
      );
      recordInfEvent({
        attempts: 0,
        failoverCount: 0,
        statusCode: 400,
        redactionAction: mwResult.redactionAction,
        redactionHits: mwResult.redactionHits,
        errorCode: "CAPABILITY_UNSUPPORTED",
      });
      return;
    }

    // 3. 按路由组策略（priority / weighted / round_robin / lowest_latency）排序候选全列表
    const { ordered, strategy } = this.orderCandidatesByStrategy(capCheck.eligible, resolved.group);

    const clientAbort = new AbortController(); // 追踪下游客户端主动断开，立即取消上游请求
    const onClientClose = () => {
      if (!res.writableEnded) {
        clientAbort.abort();
      }
    };
    res.on("close", onClientClose);

    const failureSummary: Array<{ accountId: string; code: string; status: number }> = [];
    const rateLimitSkips: Array<{ accountId: string; reason: string; retryAfterSec: number }> = [];
    let upstreamAttempts = 0;

    try {
      // 保持 TC-012 既有不变量：未显式配置 maxAttempts 时默认严格为 2，显式设置时支持 1..10
      const maxUpstreamAttempts = Math.max(1, Math.min(10, Math.trunc(resolved.group?.maxAttempts ?? 2)));
      for (const candidate of ordered) {
        if (upstreamAttempts >= maxUpstreamAttempts) break;
        if (clientAbort.signal.aborted) return;

        // 成员级 60s 滑动窗 RPM/TPM 与并发槽位检查（超限跳过候选，不冷却不标 auth_expired）
        const rateKey = `${resolved.group?.groupId ?? "__direct__"}:${candidate.account.accountId}:${candidate.upstreamModel}`;
        const acquired = this.rateLimiter.tryAcquire(rateKey, candidate.member, estimatedInputTokens);
        if (!acquired.ok) {
          rateLimitSkips.push({
            accountId: candidate.account.accountId,
            reason: acquired.reason,
            retryAfterSec: acquired.retryAfterSec,
          });
          continue;
        }

        try {
          const auth = await this.prepareActiveCandidateAuth(candidate.account.accountId);
          if (clientAbort.signal.aborted) return; // 客户端在鉴权/OAuth 刷新期间断开，立即退出由 finally 归还并发槽位
          if (!auth.ok) {
            failureSummary.push({ accountId: candidate.account.accountId, code: auth.code, status: auth.status });
            continue;
          }
          const { activeAccount, startEpoch, token } = auth;
          const targetUpstreamModel = applyModelRewriteRules(
            candidate.upstreamModel,
            effectiveReq.model,
            resolved.resolvedModel,
            resolved.group?.modelRewriteRules,
          );
          const attemptStartMs = this.ctx.clock.monotonicNow();
          upstreamAttempts += 1;

          // 编码为上游协议并发起流式/非流式调用（严格使用同一快照的 activeAccount 与 token）
          const outcome = await this.executeSingleUpstreamAttempt({
            clientProtocol,
            canonicalReq: effectiveReq,
            candidate: { ...candidate, account: activeAccount, upstreamModel: targetUpstreamModel },
            startEpoch,
            token,
            res,
            signal: clientAbort.signal,
          });

          const attemptDurationMs = Math.max(0, this.ctx.clock.monotonicNow() - attemptStartMs);
          if (outcome.completed) {
            if (outcome.statusCode >= 200 && outcome.statusCode < 300) {
              this.latencyTracker.recordSuccess(activeAccount.accountId, candidate.upstreamModel, {
                ttftMs: outcome.ttftMs,
                durationMs: attemptDurationMs,
              });
            } else if (outcome.statusCode >= 500 || outcome.statusCode === 429 || outcome.statusCode === 401) {
              this.latencyTracker.recordFailure(activeAccount.accountId, candidate.upstreamModel);
            }
            recordInfEvent({
              outboundProtocol: activeAccount.protocol,
              accountId: activeAccount.accountId,
              strategy,
              attempts: upstreamAttempts,
              failoverCount: Math.max(0, upstreamAttempts - 1),
              statusCode: outcome.statusCode,
              ttftMs: outcome.ttftMs,
              redactionAction: mwResult.redactionAction,
              redactionHits: mwResult.redactionHits,
              errorCode: outcome.errorCode,
            });
            return;
          }

          this.latencyTracker.recordFailure(activeAccount.accountId, candidate.upstreamModel);
          // 仅第 4 级（401）或第 5 级（建连前失败/真实 429/500/502/503）才会走到这里尝试切备号
          failureSummary.push({
            accountId: candidate.account.accountId,
            code: outcome.code,
            status: outcome.httpStatus,
          });
        } finally {
          acquired.lease.release(); // 任何正常返回、上游报错、断流或异常均确保 100% 归还并发槽位
        }
      }

      // 全部候选均因本地限流被跳过（0 上游尝试）：返回规范 429 且不误标 auth_expired 或永久冷却
      if (upstreamAttempts === 0 && rateLimitSkips.length > 0 && failureSummary.length === 0) {
        const retryAfterSec = Math.min(...rateLimitSkips.map((s) => s.retryAfterSec));
        const skipText = rateLimitSkips.map((s) => `${s.accountId}:${s.reason}`).join(", ");
        if (!res.headersSent) res.setHeader("retry-after", String(retryAfterSec));
        writeJsonResponse(
          res,
          429,
          encodeClientHttpError(clientProtocol, 429, "RATE_LIMITED", `所有可用成员均触发本地限流 (${skipText})`),
        );
        recordInfEvent({
          strategy,
          attempts: 0,
          failoverCount: 0,
          statusCode: 429,
          redactionAction: mwResult.redactionAction,
          redactionHits: mwResult.redactionHits,
          errorCode: "RATE_LIMITED",
        });
        return;
      }

      // 所有候选账号均不可用：返回结构化分类汇总且不再追加任何上游请求
      const last = failureSummary[failureSummary.length - 1];
      const finalStatus = last?.status === 401 ? 401 : 503;
      const summaryParts = [
        ...failureSummary.map((f) => `${f.accountId}:${f.code}(${f.status})`),
        ...rateLimitSkips.map((s) => `${s.accountId}:${s.reason}(429)`),
      ];
      writeJsonResponse(
        res,
        finalStatus,
        encodeClientHttpError(
          clientProtocol,
          finalStatus,
          "ALL_UPSTREAMS_UNAVAILABLE",
          this.ctx.redactor.redactString(`所有候选账号不可用: ${summaryParts.join("; ")}`),
        ),
      );
      recordInfEvent({
        strategy,
        attempts: upstreamAttempts,
        failoverCount: Math.max(0, upstreamAttempts - 1),
        statusCode: finalStatus,
        redactionAction: mwResult.redactionAction,
        redactionHits: mwResult.redactionHits,
        errorCode: "ALL_UPSTREAMS_UNAVAILABLE",
      });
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
  }): Promise<
    | { completed: true; statusCode: number; ttftMs?: number; errorCode?: string }
    | { completed: false; code: string; httpStatus: number }
  > {
    const { clientProtocol, canonicalReq, candidate, startEpoch, token, res, signal } = params;
    if (signal.aborted) { // 入口先判已中止信号：不发上游请求，立即返回中止态释放外层并发槽位
      return { completed: true, statusCode: 499, errorCode: "CLIENT_ABORTED" };
    }
    const { account, upstreamModel } = candidate;
    const attemptStartMs = this.ctx.clock.monotonicNow();
    if (!validateProviderBaseUrl(account.baseUrl).ok) {
      return { completed: false, code: "INVALID_TARGET", httpStatus: 503 }; // 改动原因：执行单次尝试前兜底拒绝不合规目标，确保零请求发出；影响范围：gateway.ts
    }
    let encoded: ReturnType<typeof encodeUpstreamRequest>;
    try {
      encoded = encodeUpstreamRequest(account.protocol, canonicalReq, upstreamModel, this.signatureCache);
    } catch (err) {
      if (err instanceof GatewayValidationError) { // 目标上游协议无法承载的多模态或参数组合：直接回 400，零上游请求、零账号冷却、零备号切换
        writeJsonResponse(res, err.statusCode, encodeClientHttpError(clientProtocol, err.statusCode, err.code, err.message));
        return { completed: true, statusCode: err.statusCode, errorCode: err.code };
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
      let ttftMs: number | undefined; // 采集首有效语义片段或非流式响应耗时（毫秒）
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

      const finish = (
        result:
          | { completed: true; statusCode: number; ttftMs?: number; errorCode?: string }
          | { completed: false; code: string; httpStatus: number },
      ) => {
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
        finish({ completed: true, statusCode: 499, ttftMs, errorCode: "CLIENT_ABORTED" });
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
          finish({ completed: true, statusCode: 499, ttftMs, errorCode: "CLIENT_ABORTED" });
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
          finish({ completed: true, statusCode: decision.httpStatus, ttftMs, errorCode: decision.code });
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
        finish({ completed: true, statusCode: decision.httpStatus, ttftMs, errorCode: decision.code });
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
          finish({ completed: true, statusCode: 500, ttftMs, errorCode: "GATEWAY_INTERNAL_ERROR" }); // 强制 resolve 外层 Promise 杜绝永久挂起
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
        if (settled) return;
        if (signal.aborted) { // 命中已中止信号必须显式 finish，防止 Promise 永不 settle 导致槽位永久泄露
          finish({ completed: true, statusCode: 499, ttftMs, errorCode: "CLIENT_ABORTED" });
          return;
        }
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
        if (settled) {
          upstreamRes.resume();
          return;
        }
        if (signal.aborted) { // 客户端已中止时显式排空并 finish 收口，防止卡满 readTimeoutMs
          upstreamRes.resume();
          finish({ completed: true, statusCode: 499, ttftMs, errorCode: "CLIENT_ABORTED" });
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
            if (settled) return;
            if (signal.aborted) {
              finish({ completed: true, statusCode: 499, ttftMs, errorCode: "CLIENT_ABORTED" });
              return;
            }
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
              const canonicalResp = decodeUpstreamResponse(account.protocol, parsed, upstreamModel, this.signatureCache);
              const clientBody = encodeClientResponse(clientProtocol, canonicalResp, canonicalReq.model);
              writeJsonResponse(res, 200, clientBody);
              finish({ completed: true, statusCode: 200, ttftMs: Math.max(0, this.ctx.clock.monotonicNow() - attemptStartMs) });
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
            if (!emittedSemantic) {
              ttftMs = Math.max(0, this.ctx.clock.monotonicNow() - attemptStartMs);
            }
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
          if (settled) return;
          if (signal.aborted) {
            finish({ completed: true, statusCode: 499, ttftMs, errorCode: "CLIENT_ABORTED" });
            return;
          }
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
          finish({ completed: true, statusCode: 200, ttftMs });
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
