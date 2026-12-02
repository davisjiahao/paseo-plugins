import crypto from "node:crypto"; // 引入 PKCE S256、state 生成与随机 ID 工具
import http, { type Server as HttpServer } from "node:http"; // 引入本地回调监听与 OAuth HTTP 交换客户端
import https from "node:https"; // 引入 HTTPS 上游 OAuth 交换客户端
import { validateProviderBaseUrl } from "../../../../shared/provider-presets"; // 改动原因：账号只读视图边界校验历史目标 URL 合法性；影响范围：oauth/service.ts
import type { CompanionConfigUpdate } from "../../../core/config-store"; // 复用混合导入的原子文档写入类型
import type { ModuleContext } from "../../../core/module-context"; // 引入 T0 冻结模块上下文
import { hasNonBlankSecret, maskSecret } from "../../../core/redactor"; // 引入统一脱敏掩码函数
import { containsCredentialValue, isolateAccountModelFields, redactCredentialText } from "../helpers/model-discovery"; // 改动原因：账号视图边界同时隔离标签、地址与模型字段凭据；影响范围：oauth/service.ts
import {
  OAUTH_REFRESH_WINDOW_MS,
  OAUTH_SESSION_TTL_MS,
  type OAuthProviderEndpointConfig,
  type OAuthProviderId,
  type ProvidersConfigSection,
  type ProvidersModuleOptions,
  type ProviderProtocol,
  type StoredRoutingGroup,
  type StoredUpstreamAccount,
} from "../types"; // 引入 M1 共享数据结构与常量

// 改动原因：实现 per-account 串行互斥锁、热缓存 ProvidersStore 与三厂商 OAuth（Codex/Claude/Antigravity）单飞 CAS 服务；业务背景：消除热路径磁盘 I/O 并保证 OAuth 刷新成功/失败双分支严格受 credentialEpoch 保护（03 §3.2B / TC-013..015）；影响范围：server/modules/providers/

const DEFAULT_OAUTH_ENDPOINTS: Record<OAuthProviderId, OAuthProviderEndpointConfig> = { // 三厂商默认 OAuth 端点配置（对齐开源踩坑调研）
  codex: {
    authorizeUrl: "https://auth.openai.com/oauth/authorize",
    tokenUrl: "https://auth.openai.com/oauth/token",
    clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
    redirectUri: "http://localhost:1455/auth/callback",
    callbackPort: 1455,
    callbackPath: "/auth/callback",
    defaultBaseUrl: "https://chatgpt.com/backend-api/codex",
  },
  claude: {
    authorizeUrl: "https://claude.ai/oauth/authorize",
    tokenUrl: "https://api.anthropic.com/v1/oauth/token",
    clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
    redirectUri: "https://platform.claude.com/oauth/code/callback",
    defaultBaseUrl: "https://api.anthropic.com",
    bootstrapUrl: "https://api.anthropic.com/api/claude_cli/bootstrap",
  },
  antigravity: {
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    clientId: "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com",
    redirectUri: "http://127.0.0.1:0/auth/callback",
    callbackPath: "/auth/callback",
    defaultBaseUrl: "https://daily-cloudcode-pa.sandbox.googleapis.com",
    codeAssistBaseUrl: "https://daily-cloudcode-pa.sandbox.googleapis.com",
  },
};

const ANTIGRAVITY_SCOPES = [ // 严禁包含 openid（搭配 PKCE 会卡死 Google nativeapp 授权页）
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
].join(" ");

const CODEX_SCOPES = "openid profile email offline_access"; // Codex 仅授权页请求 scope，刷新请求严格省略 scope
const CLAUDE_SCOPES = "org:create_api_key user:profile user:inference"; // Claude OAuth 标准 scope

function defaultProtocolForOAuth(provider: OAuthProviderId): ProviderProtocol { // 按 OAuth 厂商确定默认线协议
  if (provider === "codex") return "openai_responses";
  if (provider === "claude") return "anthropic_messages";
  return "gemini";
}

function base64Url(buf: Buffer): string { // URL 安全 Base64 编码（用于 PKCE）
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function createPkcePair(): { verifier: string; challenge: string } { // 生成标准 PKCE S256 校验对
  const verifier = base64Url(crypto.randomBytes(32));
  const challenge = base64Url(crypto.createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

function parseJwtPayload(jwtToken: string | undefined): Record<string, unknown> | null { // 无副作用解码 JWT Payload 以提取脱敏账号元数据
  if (!jwtToken) return null;
  const segments = jwtToken.split(".");
  if (segments.length < 2 || !segments[1]) return null;
  try {
    const padded = segments[1].replace(/-/g, "+").replace(/_/g, "/");
    const jsonText = Buffer.from(padded, "base64").toString("utf8");
    const parsed = JSON.parse(jsonText);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export class AccountCommitMutex { // 按 accountId 隔离的串行互斥锁（03 §3.2B）
  private readonly queues = new Map<string, Promise<void>>(); // 每个账号独立维护串行队列尾

  async run<T>(accountId: string, fn: () => Promise<T>): Promise<T> { // 在指定账号锁内串行执行变更或提交
    const prev = this.queues.get(accountId) ?? Promise.resolve(); // 获取前序锁尾
    let release!: () => void; // 准备释放信号
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next, () => next); // 挂接队列尾
    this.queues.set(accountId, tail); // 更新活跃锁尾
    await prev; // 等待前序操作彻底完成
    try {
      return await fn(); // 执行受保护临界区
    } finally {
      release(); // 释放锁给后续等待者
      if (this.queues.get(accountId) === tail) { // 队尾无后续等待者时回收 Map 项防止内存泄漏
        this.queues.delete(accountId);
      }
    }
  }
}

function normalizeProvidersSection(raw: unknown): ProvidersConfigSection { // 将 ConfigStore 读取结果规范化为强类型分区结构
  const rec = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const accounts = Array.isArray(rec.accounts) ? (rec.accounts as StoredUpstreamAccount[]) : [];
  const groups = Array.isArray(rec.groups) ? (rec.groups as StoredRoutingGroup[]) : [];
  return { accounts, groups };
}

export class ProvidersStore { // 管理 providers 分区热路径内存只读镜像与 ConfigStore/Vault 原子同步
  private readonly ctx: ModuleContext; // T0 冻结上下文
  readonly mutex = new AccountCommitMutex(); // 全局共享的 per-account 串行提交锁
  private cachedVersion = -1; // 最近同步的 ConfigStore 版本号
  private cachedSection: ProvidersConfigSection = { accounts: [], groups: [] }; // 热路径只读内存镜像（0 磁盘 I/O）

  constructor(ctx: ModuleContext) { // 构造 store，不在构造期执行磁盘写
    this.ctx = ctx;
  }

  getHotSection(): ProvidersConfigSection { // 网关热路径读取：仅在 configVersion 变化时刷新一次内存快照，稳态下 0 磁盘 I/O 与 0 克隆开销
    const liveVersion = this.ctx.config.getConfigVersion();
    if (liveVersion !== this.cachedVersion) {
      this.cachedSection = normalizeProvidersSection(this.ctx.config.read("providers"));
      this.cachedVersion = liveVersion;
    }
    return this.cachedSection;
  }

  async mutate( // 经 ConfigStore 原子更新 providers 分区并立即刷新热镜像
    mutator: (section: ProvidersConfigSection) => ProvidersConfigSection,
    companion?: CompanionConfigUpdate, // 可在同轮配置写入中保存配套 MCP 分区
  ): Promise<ProvidersConfigSection> {
    const updated = await this.ctx.config.update<ProvidersConfigSection>("providers", (prev) => {
      const normalized = normalizeProvidersSection(prev);
      return mutator(normalized);
    }, companion); // 使用与管理 RPC 共用的配置写队列
    this.cachedVersion = updated.configVersion;
    this.cachedSection = normalizeProvidersSection(updated.value);
    return this.cachedSection;
  }

  getAccountSnapshot(accountId: string): StoredUpstreamAccount | undefined { // 同步读取单个账号当前快照
    return this.getHotSection().accounts.find((a) => a.accountId === accountId);
  }

  computeEffectiveState(acct: StoredUpstreamAccount): StoredUpstreamAccount["state"] { // 结合当前注入 Clock 实时推导账号四态（含冷却到期自动恢复）
    if (acct.disabled) return "disabled";
    if (acct.state === "auth_expired") return "auth_expired";
    if (acct.cooldownUntil !== null && this.ctx.clock.now() < acct.cooldownUntil) {
      return "cooldown";
    }
    return "active";
  }

  toAccountView(acct: StoredUpstreamAccount) { // 生成严格脱敏的前端/RPC 只读视图（零明文凭据）
    const credentialMode = acct.credentialMode ?? "protocol-default";
    const pathMode = acct.pathMode ?? "legacy";
    const isLoopbackNone = acct.authType === "api_key" && credentialMode === "loopback-none";
    const rawSecret = isLoopbackNone ? undefined : this.ctx.secrets.get(acct.secretRef); // loopback-none 严禁读取 Vault
    const hasCredential = isLoopbackNone ? true : hasNonBlankSecret(rawSecret);
    const effectiveState = this.computeEffectiveState(acct);
    const activeCooldown = effectiveState === "cooldown" ? acct.cooldownUntil : null;
    const refreshSecret = acct.refreshSecretRef ? this.ctx.secrets.get(acct.refreshSecretRef) : undefined;
    // 改动原因：账号只读视图边界隔离已落盘脏配置中模型 ID/显示名、标签与不合规地址中的凭据信息；影响范围：ProvidersStore.toAccountView
    const accountSecrets = [rawSecret, refreshSecret]; // 当前账号关联的 Vault 凭据
    const isolatedModels = isolateAccountModelFields({
      models: acct.models,
      modelMetadata: acct.modelMetadata,
      redactor: this.ctx.redactor,
      secrets: accountSecrets,
    });
    const safeLabel = redactCredentialText(acct.label, this.ctx.redactor, accountSecrets) || "****"; // 脱敏历史标签中可能残留的凭据或编码变体
    let safeBaseUrl = acct.baseUrl; // 合法目标保持原样兼容老账号
    if (!validateProviderBaseUrl(acct.baseUrl).ok || containsCredentialValue(acct.baseUrl, this.ctx.redactor, accountSecrets)) {
      try {
        const parsed = new URL(acct.baseUrl.trim()); // 解析历史不合规地址以剥离 userinfo/query/fragment 并保留主机路径供定位修正
        if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname) {
          parsed.username = ""; // 剥离用户名凭据
          parsed.password = ""; // 剥离密码凭据
          parsed.search = ""; // 剥离可能含 token 的查询串
          parsed.hash = ""; // 剥离可能含凭据的片段
          if (parsed.port === "0") parsed.port = ""; // 移除无效 port=0
          const cleanedPath = parsed.pathname.replace(/\/+$/, ""); // 归一化尾部斜杠
          const rebuilt = `${parsed.protocol}//${parsed.host}${cleanedPath || (parsed.pathname === "/" ? "" : parsed.pathname)}`; // 重建不含凭据的定位地址
          safeBaseUrl = redactCredentialText(rebuilt, this.ctx.redactor, accountSecrets) || "[invalid-target]"; // 二次兜底清洗路径内编码凭据
        } else {
          safeBaseUrl = "[invalid-target]"; // 非 HTTP(S) 历史地址统一占位不回传原文
        }
      } catch {
        safeBaseUrl = "[invalid-target]"; // 不可解析历史地址统一占位不回传原文
      }
    }
    return {
      accountId: acct.accountId,
      label: safeLabel,
      protocol: acct.protocol,
      authType: acct.authType,
      ...(acct.oauthProvider ? { oauthProvider: acct.oauthProvider } : {}),
      baseUrl: safeBaseUrl,
      pathMode,
      credentialMode,
      maskedSecret: isLoopbackNone ? "无凭据 (环回)" : hasCredential && rawSecret ? maskSecret(rawSecret) : "****",
      disabled: acct.disabled,
      needsCredentials: acct.authType === "api_key" && !isLoopbackNone && !hasCredential, // loopback-none 无需补凭据
      state: effectiveState,
      cooldownUntil: activeCooldown,
      credentialEpoch: acct.credentialEpoch,
      models: isolatedModels.models,
      modelMetadata: isolatedModels.modelMetadata, // PQS-02/04B：输出匹配且不含凭据的逐模型元数据
    };
  }
}

interface HttpPostResult { // 内部 OAuth HTTP 请求返回结果
  statusCode: number;
  bodyText: string;
}

async function httpRequestJson( // 使用 Node 原生 http/https 发送表单或 JSON 请求（支持受控超时与本地 Mock）
  urlStr: string,
  options: {
    method?: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  },
): Promise<HttpPostResult> {
  const url = new URL(urlStr);
  const client = url.protocol === "https:" ? https : http;
  const payload = options.body ?? "";
  return new Promise<HttpPostResult>((resolve, reject) => {
    const req = client.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: options.method ?? "POST",
        headers: {
          ...options.headers,
          ...(payload ? { "content-length": String(Buffer.byteLength(payload, "utf8")) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            bodyText: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.setTimeout(options.timeoutMs ?? 15_000, () => {
      req.destroy(new Error("OAUTH_HTTP_TIMEOUT"));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

interface OAuthSessionRecord { // 内存维护的单次 OAuth 授权会话状态
  sessionId: string;
  provider: OAuthProviderId;
  accountLabel: string;
  state: string;
  codeVerifier: string;
  redirectUri: string;
  authorizeUrl: string;
  callbackMode: "local" | "paste";
  expiresAt: number;
  status: "pending" | "exchanging" | "committing" | "completed" | "cancelled" | "expired" | "failed"; // 增加 exchanging 与不可取消提交态 committing，确保取消与落盘原子裁决（修复 S06）
  accountId?: string;
  error?: string;
  localServer?: HttpServer;
  unregisterDisposer?: () => void;
}

export interface RefreshCommitResult { // OAuth 单飞刷新结果（含 CAS 提交判定与新令牌）
  ok: boolean;
  accessToken?: string;
  applied: boolean;
  reason: string;
  unrecoverable?: boolean;
}

export class OAuthService { // 三厂商 OAuth 授权会话、本地回调监听、单飞刷新与 epoch CAS 提交服务
  private readonly ctx: ModuleContext; // T0 上下文
  private readonly store: ProvidersStore; // 共享 ProvidersStore（含 AccountCommitMutex）
  private readonly options: ProvidersModuleOptions; // 可注入端点覆盖与提交观测钩子
  private readonly sessions = new Map<string, OAuthSessionRecord>(); // 活跃与历史 OAuth 会话映射
  private readonly sessionMutex = new AccountCommitMutex(); // 按 sessionId 隔离的会话状态互斥锁，仲裁 cancelSession 与 committing 提交边界（修复 S06）
  private readonly inflightRefresh = new Map<string, Promise<RefreshCommitResult>>(); // Singleflight 表（键：`${accountId}:${startEpoch}`）

  constructor(ctx: ModuleContext, store: ProvidersStore, options: ProvidersModuleOptions = {}) { // 初始化 OAuth 服务
    this.ctx = ctx;
    this.store = store;
    this.options = options;
    this.ctx.lifecycle.register("providers-oauth-sessions", async () => { // 插件卸载时释放所有挂起回调监听
      for (const session of this.sessions.values()) {
        await this.closeSessionServer(session);
      }
      this.sessions.clear();
      this.inflightRefresh.clear();
    });
  }

  resolveEndpoint(provider: OAuthProviderId): OAuthProviderEndpointConfig { // 合并默认端点与测试覆盖配置
    const base = DEFAULT_OAUTH_ENDPOINTS[provider];
    const override = this.options.oauthEndpoints?.[provider];
    return {
      ...base,
      ...(override ?? {}),
    };
  }

  private async closeSessionServer(session: OAuthSessionRecord): Promise<void> { // 幂等关闭会话关联的本地回调监听
    const srv = session.localServer;
    session.localServer = undefined;
    if (session.unregisterDisposer) {
      session.unregisterDisposer();
      session.unregisterDisposer = undefined;
    }
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.closeAllConnections?.();
      srv.close(() => resolve());
    });
  }

  private async tryStartLocalCallbackServer( // 尝试在回环地址启动本地 OAuth 回调监听；端口占用时绝不干扰占位并自动降级为 paste
    provider: OAuthProviderId,
    endpoint: OAuthProviderEndpointConfig,
    sessionId: string,
  ): Promise<{ mode: "local"; redirectUri: string; server: HttpServer } | { mode: "paste"; redirectUri: string }> {
    const callbackPath = endpoint.callbackPath ?? "/auth/callback";
    if (provider === "claude" && endpoint.callbackPort === undefined) { // Claude 默认使用平台回调 URL 粘贴模式（除非测试显式指定端口）
      return { mode: "paste", redirectUri: endpoint.redirectUri };
    }
    const desiredPort = endpoint.callbackPort ?? (provider === "codex" ? 1455 : 0);
    const server = http.createServer((req, res) => { // 收到浏览器回跳后转发给 submitCallback 处理
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${desiredPort || 80}`);
      if (url.pathname !== callbackPath) {
        res.statusCode = 404;
        res.end("Not Found");
        return;
      }
      void this.submitCallback(
        {
          sessionId,
          callbackUrlOrCode: url.toString(),
          state: url.searchParams.get("state") ?? undefined,
        },
        true, // 本地回环回调响应写毕后再关闭回调监听，防止提前 closeAllConnections 导致客户端 ECONNRESET
      ).then((result) => {
        res.statusCode = result.ok ? 200 : 400;
        res.setHeader("content-type", "text/plain; charset=utf-8");
        res.setHeader("connection", "close");
        res.once("finish", () => {
          const sess = this.sessions.get(sessionId);
          if (sess && sess.status !== "pending") {
            void this.closeSessionServer(sess);
          }
        });
        res.end(result.ok ? "OAuth completed. You may close this tab." : `OAuth failed: ${result.code}`);
      });
    });

    return new Promise((resolve) => {
      server.once("error", () => { // 端口被占用（如 1455 已占）立即平滑降级为 paste 模式且不干扰既有进程
        server.close(() => undefined);
        resolve({ mode: "paste", redirectUri: endpoint.redirectUri });
      });
      server.listen(desiredPort, "127.0.0.1", () => {
        const addr = server.address();
        const boundPort = addr && typeof addr === "object" ? addr.port : desiredPort;
        const hostLabel = provider === "codex" ? "localhost" : "127.0.0.1";
        resolve({
          mode: "local",
          redirectUri: `http://${hostLabel}:${boundPort}${callbackPath}`,
          server,
        });
      });
    });
  }

  async startSession(input: { // 发起 OAuth 授权会话，严格遵守三厂商参数避坑规则
    provider: OAuthProviderId;
    accountLabel: string;
  }): Promise<
    | {
        ok: true;
        sessionId: string;
        state: string;
        authorizeUrl: string;
        callbackMode: "local" | "paste";
        expiresAt: number;
      }
    | { ok: false; code: "OAUTH_CONFIG_INVALID"; message: string }
  > {
    const endpoint = this.resolveEndpoint(input.provider);
    if (!endpoint.authorizeUrl || !endpoint.tokenUrl || !endpoint.clientId) {
      return { ok: false, code: "OAUTH_CONFIG_INVALID", message: "OAuth 端点配置不完整" };
    }

    const sessionId = `oauth_${input.provider}_${crypto.randomBytes(6).toString("hex")}`;
    const state = base64Url(crypto.randomBytes(16));
    const { verifier, challenge } = createPkcePair();
    const callback = await this.tryStartLocalCallbackServer(input.provider, endpoint, sessionId);

    const authUrl = new URL(endpoint.authorizeUrl); // 构建标准 PKCE S256 授权 URL
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", endpoint.clientId);
    authUrl.searchParams.set("redirect_uri", callback.redirectUri);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    if (input.provider === "codex") { // Codex 强制带 prompt=login 隔离多账号会话（防 Auth0 session takeover）
      authUrl.searchParams.set("scope", CODEX_SCOPES);
      authUrl.searchParams.set("prompt", "login");
      authUrl.searchParams.set("codex_cli_simplified_flow", "true");
      authUrl.searchParams.set("originator", "codex_cli_rs");
    } else if (input.provider === "claude") { // Claude 授权 scope
      authUrl.searchParams.set("scope", CLAUDE_SCOPES);
    } else { // Antigravity 绝不包含 openid scope
      authUrl.searchParams.set("scope", ANTIGRAVITY_SCOPES);
      authUrl.searchParams.set("access_type", "offline");
      authUrl.searchParams.set("prompt", "consent");
    }

    const expiresAt = this.ctx.clock.now() + OAUTH_SESSION_TTL_MS;
    const record: OAuthSessionRecord = {
      sessionId,
      provider: input.provider,
      accountLabel: input.accountLabel.trim(),
      state,
      codeVerifier: verifier,
      redirectUri: callback.redirectUri,
      authorizeUrl: authUrl.toString(),
      callbackMode: callback.mode,
      expiresAt,
      status: "pending",
      ...(callback.mode === "local" ? { localServer: callback.server } : {}),
    };
    if (callback.mode === "local") {
      record.unregisterDisposer = this.ctx.lifecycle.trackHttpServer(`oauth-cb:${sessionId}`, callback.server);
    }
    this.sessions.set(sessionId, record);

    return {
      ok: true,
      sessionId,
      state,
      authorizeUrl: record.authorizeUrl,
      callbackMode: record.callbackMode,
      expiresAt,
    };
  }

  getStatus(sessionId: string): { // 查询 OAuth 会话实时状态（基于可注入 Clock 判定过期）
    sessionId: string;
    status: "pending" | "completed" | "cancelled" | "expired" | "failed";
    accountId?: string;
    error?: string;
  } {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { sessionId, status: "failed", error: "SESSION_NOT_FOUND" };
    }
    if (session.status === "pending" && this.ctx.clock.now() >= session.expiresAt) {
      session.status = "expired";
      void this.closeSessionServer(session);
    }
    return {
      sessionId: session.sessionId,
      status: session.status === "exchanging" || session.status === "committing" ? "pending" : session.status, // 对外 RPC 契约将 exchanging/committing 映射为 pending，保持既有枚举兼容（修复 S06）
      ...(session.accountId ? { accountId: session.accountId } : {}),
      ...(session.error ? { error: session.error } : {}),
    };
  }

  async cancelSession(sessionId: string): Promise< // 在会话互斥锁内原子裁决取消与 committing 边界，进入提交态后取消必须返回失败（修复 S06）
    { ok: true; status: "cancelled" } | { ok: false; code: "SESSION_NOT_FOUND" | "ALREADY_COMPLETED" }
  > {
    const decision = await this.sessionMutex.run<
      | { ok: true; session: OAuthSessionRecord }
      | { ok: false; code: "SESSION_NOT_FOUND" | "ALREADY_COMPLETED" }
    >(sessionId, async () => { // 共享会话级互斥锁与回调 committing 裁决点
      const session = this.sessions.get(sessionId); // 读取会话记录
      if (!session) { // 会话不存在
        return { ok: false, code: "SESSION_NOT_FOUND" };
      }
      if (session.status === "completed" || session.status === "committing") { // 已进入不可取消提交态或已完成，禁止取消返回成功（修复 S06）
        return { ok: false, code: "ALREADY_COMPLETED" };
      }
      session.status = "cancelled"; // 在进入 committing 前原子置为 cancelled，阻断后续 Vault/账号提交
      return { ok: true, session };
    });
    if (!decision.ok) { // 返回未找到或不可取消错误
      return decision;
    }
    await this.closeSessionServer(decision.session); // 锁外异步关闭本地回调监听防阻塞
    return { ok: true, status: "cancelled" }; // 仅确认原子置 cancelled 后返回取消成功
  }

  private extractCodeAndState( // 从完整回调 URL 或裸授权码解析 code 与 state（绝不打印原文至日志）
    callbackUrlOrCode: string,
    explicitState?: string,
  ): { code: string; state?: string } {
    const trimmed = callbackUrlOrCode.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        const parsed = new URL(trimmed);
        return {
          code: parsed.searchParams.get("code") ?? "",
          state: parsed.searchParams.get("state") ?? explicitState,
        };
      } catch {
        return { code: "", state: explicitState };
      }
    }
    if (trimmed.includes("#")) { // 兼容 Claude `code#state` 粘贴格式
      const [codePart, statePart] = trimmed.split("#", 2);
      return { code: codePart ?? "", state: statePart ?? explicitState };
    }
    return { code: trimmed, state: explicitState };
  }

  async submitCallback(
    input: { // 校验 state/过期/单次消费后换取 Token 并经 AccountCommitMutex 落盘 Vault
      sessionId: string;
      callbackUrlOrCode: string;
      state?: string;
    },
    deferCloseServer = false, // 本地回环回调路径为 true，由 HTTP 响应写完后释放监听
  ): Promise<
    | { ok: true; accountId: string; credentialEpoch: number }
    | {
        ok: false;
        code: "STATE_MISMATCH" | "SESSION_EXPIRED" | "SESSION_ALREADY_CONSUMED" | "EXCHANGE_FAILED";
        message: string;
      }
  > {
    // 在会话互斥锁内原子校验并由 pending 切换为 exchanging，确保并发二次回调零网络请求且与 cancelSession 互斥（修复 S06）
    const claimDecision = await this.sessionMutex.run<
      | { ok: true; session: OAuthSessionRecord; code: string; state: string }
      | {
          ok: false;
          code: "STATE_MISMATCH" | "SESSION_EXPIRED" | "SESSION_ALREADY_CONSUMED" | "EXCHANGE_FAILED";
          message: string;
          closeServerSession?: OAuthSessionRecord;
        }
    >(input.sessionId, async () => {
      const session = this.sessions.get(input.sessionId); // 读取目标会话
      if (!session) {
        return { ok: false, code: "SESSION_EXPIRED", message: "OAuth 会话不存在或已失效" };
      }
      if (
        session.status === "completed" ||
        session.status === "exchanging" ||
        session.status === "committing" ||
        session.status === "failed"
      ) { // 拦截已消费、正在换票/提交或已失败的并发/重复回调（修复 S06）
        return { ok: false, code: "SESSION_ALREADY_CONSUMED", message: "OAuth 回调已消费或正在交换中，禁止重复提交" };
      }
      if (session.status === "cancelled" || session.status === "expired" || this.ctx.clock.now() >= session.expiresAt) {
        session.status = session.status === "cancelled" ? "cancelled" : "expired";
        return {
          ok: false,
          code: "SESSION_EXPIRED",
          message: "OAuth 会话已过期或已取消",
          closeServerSession: session,
        };
      }
      const { code, state } = this.extractCodeAndState(input.callbackUrlOrCode, input.state); // 提取授权码与 state
      if (!state || state !== session.state) {
        return { ok: false, code: "STATE_MISMATCH", message: "OAuth state 校验失败，已拒绝写入" };
      }
      if (!code) {
        return { ok: false, code: "EXCHANGE_FAILED", message: "回调中缺少授权码" };
      }
      session.status = "exchanging"; // 原子认领换票权
      return { ok: true, session, code, state };
    });
    if (!claimDecision.ok) { // 未能认领换票权时清理监听并返回结构化失败
      if (!deferCloseServer && claimDecision.closeServerSession) {
        await this.closeSessionServer(claimDecision.closeServerSession);
      }
      return { ok: false, code: claimDecision.code, message: claimDecision.message };
    }
    const { session, code, state } = claimDecision; // 解构已认领的会话与授权参数
    if (!deferCloseServer) await this.closeSessionServer(session);

    const endpoint = this.resolveEndpoint(session.provider);
    let tokenData: Record<string, unknown>;
    try {
      const tokenHeaders: Record<string, string> = {};
      let bodyText: string;
      if (session.provider === "claude") { // Claude 携带 oauth-2025-04-20 beta 头
        tokenHeaders["content-type"] = "application/json";
        tokenHeaders["anthropic-beta"] = "oauth-2025-04-20";
        bodyText = JSON.stringify({
          grant_type: "authorization_code",
          code,
          state,
          client_id: endpoint.clientId,
          redirect_uri: session.redirectUri,
          code_verifier: session.codeVerifier,
        });
      } else { // Codex 与 Antigravity 采用标准 x-www-form-urlencoded
        tokenHeaders["content-type"] = "application/x-www-form-urlencoded";
        const form = new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: endpoint.clientId,
          redirect_uri: session.redirectUri,
          code_verifier: session.codeVerifier,
        });
        if (endpoint.clientSecret) form.set("client_secret", endpoint.clientSecret);
        bodyText = form.toString();
      }
      const res = await httpRequestJson(endpoint.tokenUrl, { method: "POST", headers: tokenHeaders, body: bodyText });
      if (session.status !== "exchanging") { // 换票在途若已被取消则保持原状直接退出（修复 S06）
        return { ok: false, code: "SESSION_EXPIRED", message: "OAuth 会话在换票期间已取消或过期" };
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        session.status = "failed"; // 仅在仍处于 exchanging 态时落为 failed
        session.error = `HTTP_${res.statusCode}`;
        return {
          ok: false,
          code: "EXCHANGE_FAILED",
          message: this.ctx.redactor.redactString(`OAuth 换取凭据失败 (HTTP ${res.statusCode})`),
        };
      }
      tokenData = JSON.parse(res.bodyText) as Record<string, unknown>;
    } catch (err) {
      if (session.status === "exchanging") { // 仅未取消时标记为 failed，避免覆盖 cancelled（修复 S06）
        session.status = "failed";
        session.error = "EXCHANGE_NETWORK_ERROR";
      }
      return {
        ok: false,
        code: "EXCHANGE_FAILED",
        message: this.ctx.redactor.redactString(`OAuth 换取凭据网络异常: ${(err as Error).message}`),
      };
    }

    const accessToken = typeof tokenData.access_token === "string" ? tokenData.access_token : "";
    const refreshToken = typeof tokenData.refresh_token === "string" ? tokenData.refresh_token : "";
    const expiresInSec = typeof tokenData.expires_in === "number" ? tokenData.expires_in : 3600;
    if (!accessToken) {
      if (session.status === "exchanging") { // 仅未取消时标记失败（修复 S06）
        session.status = "failed";
        session.error = "MISSING_ACCESS_TOKEN";
      }
      return { ok: false, code: "EXCHANGE_FAILED", message: "OAuth 响应缺少 access_token" };
    }

    const metadata: Record<string, string> = {};
    if (session.provider === "codex" && typeof tokenData.id_token === "string") { // 解析 Codex id_token 脱敏元数据
      const claims = parseJwtPayload(tokenData.id_token);
      const authClaim = claims?.["https://api.openai.com/auth"] as Record<string, unknown> | undefined;
      if (typeof authClaim?.chatgpt_account_id === "string") metadata.chatgptAccountId = authClaim.chatgpt_account_id;
      if (typeof authClaim?.chatgpt_plan_type === "string") metadata.planType = authClaim.chatgpt_plan_type;
    } else if (session.provider === "antigravity" && endpoint.codeAssistBaseUrl) { // Antigravity 登录后执行 loadCodeAssist + onboardUser
      const base = endpoint.codeAssistBaseUrl.replace(/\/+$/, "");
      try {
        const loadRes = await httpRequestJson(`${base}/v1internal:loadCodeAssist`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ metadata: { ideType: "IDE_UNSPECIFIED", platform: "PLATFORM_UNSPECIFIED" } }),
        });
        if (loadRes.statusCode >= 200 && loadRes.statusCode < 300) {
          const parsedLoad = JSON.parse(loadRes.bodyText) as Record<string, unknown>;
          if (typeof parsedLoad.cloudaicompanionProject === "string") {
            metadata.projectId = parsedLoad.cloudaicompanionProject;
          }
        }
        const onboardRes = await httpRequestJson(`${base}/v1internal:onboardUser`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ tierId: "standard-tier", metadata: { ideType: "IDE_UNSPECIFIED" } }),
        });
        if (onboardRes.statusCode >= 200 && onboardRes.statusCode < 300) {
          const parsedOnboard = JSON.parse(onboardRes.bodyText) as Record<string, unknown>;
          const project =
            (parsedOnboard.response as Record<string, unknown> | undefined)?.cloudaicompanionProject ??
            parsedOnboard.cloudaicompanionProject;
          if (typeof project === "string") metadata.projectId = project;
        }
      } catch {
        // best-effort 发现项目 ID，失败不阻断已换得的合法 token
      }
    }

    // 检查是否复用同厂商同 label 账号执行重授权（epoch += 1），否则创建独立新账号
    const existing = this.store
      .getHotSection()
      .accounts.find((a) => a.authType === "oauth" && a.oauthProvider === session.provider && a.label === session.accountLabel);
    const accountId = existing?.accountId ?? `oauth_${session.provider}_${crypto.randomBytes(4).toString("hex")}`;
    const secretRef = `provider:${accountId}:oauth_access`;
    const refreshSecretRef = `provider:${accountId}:oauth_refresh`;
    const expiresAt = this.ctx.clock.now() + expiresInSec * 1000;

    // 严格在 AccountCommitMutex[accountId] 与会话级互斥锁共同仲裁下原子进入不可取消态 committing 再写 Vault 与账号（修复 S06）
    const committedEpoch = await this.store.mutex.run<number | null>(accountId, async () => {
      const enteredCommitting = await this.sessionMutex.run<boolean>(session.sessionId, async () => { // 首个 Vault 写前在会话锁内完成取消与提交的原子裁决（修复 S06）
        if (session.status !== "exchanging" || this.ctx.clock.now() >= session.expiresAt) { // 锁内确认已取消或过期则 0 写 Vault、0 改配置
          if (session.status === "exchanging") { // 仅超时场景由 exchanging 转为 expired，绝不覆盖 cancelled
            session.status = "expired";
          }
          return false; // 中止提交
        }
        session.status = "committing"; // 原子进入不可取消提交态，此后并发 cancelSession 必返 ALREADY_COMPLETED
        return true; // 获准执行 Vault 与账号持久化
      });
      if (!enteredCommitting) { // 已被取消或过期：零写入直接中止
        return null;
      }

      try {
        await this.ctx.secrets.set(secretRef, "oauth_access", accessToken);
        if (refreshToken) {
          await this.ctx.secrets.set(refreshSecretRef, "oauth_refresh", refreshToken);
        }
        let finalEpoch = 1;
        await this.store.mutate((section) => {
          const idx = section.accounts.findIndex((a) => a.accountId === accountId);
          if (idx >= 0) {
            const prev = section.accounts[idx]!;
            finalEpoch = prev.credentialEpoch + 1; // 重授权推进 epoch，令所有旧 epoch 在途刷新失效
            section.accounts[idx] = {
              ...prev,
              secretRef,
              refreshSecretRef: refreshToken ? refreshSecretRef : prev.refreshSecretRef,
              tokenExpiresAt: expiresAt,
              oauthMetadata: { ...(prev.oauthMetadata ?? {}), ...metadata },
              disabled: false,
              state: "active",
              cooldownUntil: null,
              consecutiveFailures: 0,
              credentialEpoch: finalEpoch,
            };
          } else {
            finalEpoch = 1;
            section.accounts.push({
              accountId,
              label: session.accountLabel,
              protocol: defaultProtocolForOAuth(session.provider),
              authType: "oauth",
              oauthProvider: session.provider,
              baseUrl: endpoint.defaultBaseUrl,
              secretRef,
              ...(refreshToken ? { refreshSecretRef } : {}),
              tokenExpiresAt: expiresAt,
              ...(Object.keys(metadata).length > 0 ? { oauthMetadata: metadata } : {}),
              disabled: false,
              state: "active",
              cooldownUntil: null,
              consecutiveFailures: 0,
              credentialEpoch: finalEpoch,
              models: [],
            });
          }
          return section;
        });
        await this.sessionMutex.run(session.sessionId, async () => { // 持久化全部成功后原子切为 completed（修复 S06）
          session.status = "completed";
          session.accountId = accountId;
          session.error = undefined;
        });
        return finalEpoch;
      } catch (err) { // 提交异常时退出 committing 态避免悬挂
        await this.sessionMutex.run(session.sessionId, async () => {
          if (session.status === "committing") {
            session.status = "failed";
            session.error = "COMMIT_FAILED";
          }
        });
        throw err;
      }
    });

    if (committedEpoch === null) { // 换票期间已被取消或过期：返回明确拒绝且保证零写入（修复 S06）
      return { ok: false, code: "SESSION_EXPIRED", message: "OAuth 会话已取消或过期，已放弃凭据写入" };
    }

    this.ctx.emitEvent("providers_changed", `oauth_committed:${session.provider}:${accountId}:epoch=${committedEpoch}`);
    return { ok: true, accountId, credentialEpoch: committedEpoch };
  }

  needsProactiveRefresh(acct: StoredUpstreamAccount): boolean { // 判断 OAuth 账号是否进入提前刷新窗口
    if (acct.authType !== "oauth" || !acct.refreshSecretRef) return false;
    if (acct.tokenExpiresAt === undefined || acct.tokenExpiresAt === null) return false;
    return this.ctx.clock.now() + OAUTH_REFRESH_WINDOW_MS >= acct.tokenExpiresAt;
  }

  async refreshAccountTokenSingleflight(accountId: string, startEpoch: number): Promise<RefreshCommitResult> { // 按 `${accountId}:${startEpoch}` 执行单飞刷新与双分支 epoch CAS 提交
    const flightKey = `${accountId}:${startEpoch}`;
    const existingFlight = this.inflightRefresh.get(flightKey);
    if (existingFlight) {
      return existingFlight; // 复用同 epoch 在途刷新，杜绝 Codex refresh_token 并发重用
    }

    const promise = this.executeSingleflightRefresh(accountId, startEpoch).finally(() => {
      if (this.inflightRefresh.get(flightKey) === promise) {
        this.inflightRefresh.delete(flightKey);
      }
    });
    this.inflightRefresh.set(flightKey, promise);
    return promise;
  }

  private async executeSingleflightRefresh(accountId: string, startEpoch: number): Promise<RefreshCommitResult> { // 真实向厂商 tokenUrl 发起刷新并在 AccountCommitMutex 内执行 CAS 校验
    const snap = this.store.getAccountSnapshot(accountId);
    if (!snap || snap.disabled || snap.credentialEpoch !== startEpoch || !snap.oauthProvider || !snap.refreshSecretRef) {
      this.options.onCommitDecision?.({
        accountId,
        startEpoch,
        currentEpoch: snap?.credentialEpoch ?? null,
        outcome: "refresh_failure",
        applied: false,
        reason: "stale_epoch_or_disabled",
      });
      return { ok: false, applied: false, reason: "stale_epoch_or_disabled" };
    }

    const refreshToken = this.ctx.secrets.get(snap.refreshSecretRef);
    if (!refreshToken) {
      return { ok: false, applied: false, reason: "missing_refresh_token", unrecoverable: true };
    }

    const endpoint = this.resolveEndpoint(snap.oauthProvider);
    let refreshedOk = false;
    let nextAccessToken = "";
    let nextRefreshToken = "";
    let nextExpiresInSec = 3600;
    let unrecoverable = false;

    try {
      const headers: Record<string, string> = {};
      let bodyText: string;
      if (snap.oauthProvider === "claude") {
        headers["content-type"] = "application/json";
        headers["anthropic-beta"] = "oauth-2025-04-20";
        bodyText = JSON.stringify({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: endpoint.clientId,
        });
      } else { // Codex 与 Antigravity 刷新请求：Codex 严格省略 scope（防止吊销兄弟 refresh_token 家族）
        headers["content-type"] = "application/x-www-form-urlencoded";
        const form = new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: endpoint.clientId,
        });
        if (endpoint.clientSecret) form.set("client_secret", endpoint.clientSecret);
        bodyText = form.toString();
      }

      const res = await httpRequestJson(endpoint.tokenUrl, { method: "POST", headers, body: bodyText });
      if (res.statusCode >= 200 && res.statusCode < 300) {
        const parsed = JSON.parse(res.bodyText) as Record<string, unknown>;
        nextAccessToken = typeof parsed.access_token === "string" ? parsed.access_token : "";
        nextRefreshToken = typeof parsed.refresh_token === "string" ? parsed.refresh_token : "";
        nextExpiresInSec = typeof parsed.expires_in === "number" ? parsed.expires_in : 3600;
        refreshedOk = nextAccessToken.length > 0;
      } else {
        const lower = res.bodyText.toLowerCase();
        unrecoverable =
          res.statusCode === 400 ||
          res.statusCode === 401 ||
          lower.includes("invalid_grant") ||
          lower.includes("refresh_token_reused");
      }
    } catch {
      refreshedOk = false;
    }

    // 成功与失败双分支均必须进入 AccountCommitMutex[accountId] 核对最新账号状态与 credentialEpoch（03 §3.2B）
    return this.store.mutex.run(accountId, async () => {
      const current = this.store.getAccountSnapshot(accountId);
      if (!current || current.disabled || current.credentialEpoch !== startEpoch) {
        const decisionOutcome = refreshedOk ? "refresh_success" : "refresh_failure";
        this.options.onCommitDecision?.({
          accountId,
          startEpoch,
          currentEpoch: current?.credentialEpoch ?? null,
          outcome: decisionOutcome,
          applied: false,
          reason: "stale_epoch_or_disabled",
        });
        return { ok: false, applied: false, reason: "stale_epoch_or_disabled" };
      }

      if (refreshedOk) { // 同 epoch 且未禁用：原子写入新凭据并刷新过期时间
        await this.ctx.secrets.set(current.secretRef, "oauth_access", nextAccessToken);
        if (nextRefreshToken && current.refreshSecretRef) {
          await this.ctx.secrets.set(current.refreshSecretRef, "oauth_refresh", nextRefreshToken);
        }
        const nextExpiresAt = this.ctx.clock.now() + nextExpiresInSec * 1000;
        await this.store.mutate((section) => {
          const target = section.accounts.find((a) => a.accountId === accountId);
          if (target && !target.disabled && target.credentialEpoch === startEpoch) {
            target.tokenExpiresAt = nextExpiresAt;
            if (target.state === "auth_expired") target.state = "active";
          }
          return section;
        });
        this.options.onCommitDecision?.({
          accountId,
          startEpoch,
          currentEpoch: current.credentialEpoch,
          outcome: "refresh_success",
          applied: true,
          reason: "committed_refresh",
        });
        return { ok: true, accessToken: nextAccessToken, applied: true, reason: "committed_refresh" };
      }

      // 失败分支（如 invalid_grant）：仅在同 epoch 且未禁用时标 AuthExpired
      if (unrecoverable) {
        await this.store.mutate((section) => {
          const target = section.accounts.find((a) => a.accountId === accountId);
          if (target && !target.disabled && target.credentialEpoch === startEpoch) {
            target.state = "auth_expired";
          }
          return section;
        });
      }
      this.options.onCommitDecision?.({
        accountId,
        startEpoch,
        currentEpoch: current.credentialEpoch,
        outcome: "refresh_failure",
        applied: unrecoverable,
        reason: unrecoverable ? "marked_auth_expired" : "transient_refresh_error",
      });
      this.ctx.emitEvent("providers_changed", `oauth_refresh_failed:${accountId}`);
      return {
        ok: false,
        applied: unrecoverable,
        reason: unrecoverable ? "marked_auth_expired" : "transient_refresh_error",
        unrecoverable,
      };
    });
  }
}
