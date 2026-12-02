import type { OAuthCallbackMode, OAuthProviderId } from "./oauth-poller"; // 引入 OAuth 厂商与回调模式类型

// 改动原因：抽出 OAuth 双入口（「OAuth 授权分段按钮」与「账号预设 ProviderPresetPicker」）共享同步门禁与单调代际控制器；业务背景：消除 P1-9 绕过忙态与晚返回旧响应改写活跃会话/误清空草稿/误解锁漏洞，并补齐 P2-3 写入权与释放时机中文注释；影响范围：client/tabs/providers/

export type OAuthLaunchSource = "panel" | "preset"; // 发起入口标识：面板分段按钮或预设弹窗

export interface OAuthStartRpcResponseOk { // 对应 pcc.oauth.start 成功响应结构
  readonly ok: true;
  readonly sessionId: string;
  readonly authorizeUrl: string;
  readonly callbackMode: OAuthCallbackMode;
  readonly state: string;
  readonly expiresAt: number;
}

export interface OAuthStartRpcResponseErr { // 对应 pcc.oauth.start 拒绝响应结构
  readonly ok: false;
  readonly code: string;
  readonly message: string;
}

export type OAuthStartRpcResponse = OAuthStartRpcResponseOk | OAuthStartRpcResponseErr;

export interface OAuthLaunchTicket { // 单次 OAuth 启动票据：仅持票据且 opId === currentOpId 者享有活跃会话写入权
  readonly opId: number;
  readonly source: OAuthLaunchSource;
}

export interface OAuthLaunchGateState { // 同步门禁内部状态（可与 React ref 同步持有，避免异步批处理窗口重入）
  starting: boolean; // 同步忙态标记（任一入口在途即置 true，阻塞另一入口重复发起）
  currentOpId: number; // 单调递增代际序号（取消/重置/卸载/切会话时递增，使旧请求立即失权）
  activeOwnerOpId: number | null; // 当前持有门禁写入权的 opId（仅它允许释放 starting）
}

export function createOAuthLaunchGateState(): OAuthLaunchGateState { // 初始化 OAuth 双入口共享同步门禁状态
  return {
    starting: false,
    currentOpId: 0,
    activeOwnerOpId: null,
  };
}

export function tryAcquireOAuthLaunchTicket( // 同步抢占 OAuth 启动写入权：双入口共享同一互斥门禁，已有在途启动时一律拒绝重入
  gate: OAuthLaunchGateState,
  source: OAuthLaunchSource,
): OAuthLaunchTicket | null {
  if (gate.starting) {
    // 当前已有面板或预设入口持锁发起中，拒绝第二个入口并发闯入
    return null;
  }
  const opId = gate.currentOpId + 1;
  gate.starting = true;
  gate.currentOpId = opId; // 推进单调代际，作废此前所有历史操作
  gate.activeOwnerOpId = opId; // 由当前 opId 独占启动写入权与后续解锁权
  return { opId, source };
}

export function isCurrentOAuthLaunchTicket( // 校验异步回包是否仍持有有效写入权（opId !== currentOpId 时必须静默丢弃）
  gate: Readonly<OAuthLaunchGateState>,
  ticket: OAuthLaunchTicket,
): boolean {
  return ticket.opId === gate.currentOpId && gate.activeOwnerOpId === ticket.opId;
}

export function invalidateOAuthLaunchGate(gate: OAuthLaunchGateState): number { // 在取消会话、完成回调、新会话抢占或组件卸载时作废旧在途启动，立即释放门禁
  gate.currentOpId += 1; // 递增代际，保证任何晚到的旧 startOAuth 回包失去写入权
  gate.activeOwnerOpId = null;
  gate.starting = false;
  return gate.currentOpId;
}

export function releaseOAuthLaunchTicket( // 仅当票据仍为当前活跃所有者时允许释放 starting 门禁，禁止旧请求 finally 错乱解锁
  gate: OAuthLaunchGateState,
  ticket: OAuthLaunchTicket,
): boolean {
  if (gate.activeOwnerOpId !== ticket.opId) {
    return false; // 已被取消或更高代际接管，旧请求绝不能释放新请求占用的忙态锁
  }
  gate.activeOwnerOpId = null;
  gate.starting = false;
  return true;
}

export interface CreateOAuthLaunchCoordinatorOptions { // 双入口统一 OAuth 启动协调器依赖注入契约
  readonly gate?: OAuthLaunchGateState; // 允许宿主通过 ref 传入同步门禁状态
  readonly startOAuth: (input: { provider: OAuthProviderId; accountLabel: string }) => Promise<OAuthStartRpcResponse>;
  readonly resolveLabel: (provider: OAuthProviderId) => string;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onSessionStarted: (params: {
    readonly provider: OAuthProviderId;
    readonly accountLabel: string;
    readonly response: OAuthStartRpcResponseOk;
    readonly source: OAuthLaunchSource;
  }) => void;
  readonly onError: (message: string | null) => void;
}

export interface OAuthLaunchCoordinator { // 面板与预设入口共用的 OAuth 启动协调器
  launch(params: { readonly provider: OAuthProviderId; readonly source: OAuthLaunchSource }): Promise<boolean>;
  invalidate(): number;
  getState(): Readonly<OAuthLaunchGateState>;
}

export function createOAuthLaunchCoordinator(options: CreateOAuthLaunchCoordinatorOptions): OAuthLaunchCoordinator { // 创建覆盖面板与预设双入口的代际防重入 OAuth 启动协调器
  const gate = options.gate ?? createOAuthLaunchGateState();

  return {
    async launch({ provider, source }) {
      // 第 1 步：同步抢占唯一启动写入权；任一入口发起期间，另一入口直接被门禁拦截
      const ticket = tryAcquireOAuthLaunchTicket(gate, source);
      if (!ticket) {
        return false;
      }
      const label = options.resolveLabel(provider);
      options.onBusyChange(true);
      options.onError(null);

      try {
        const res = await options.startOAuth({ provider, accountLabel: label });
        // 第 2 步：回包到达后先核验代际归属；若期间已取消/切换或被新代际抢占，静默丢弃（绝不覆盖会话、绝不清空草稿、绝不启动旧轮询）
        if (!isCurrentOAuthLaunchTicket(gate, ticket)) {
          return false;
        }
        if (!res.ok) {
          options.onError(`[${res.code}] ${res.message}`);
          return false;
        }
        options.onSessionStarted({
          provider,
          accountLabel: label,
          response: res,
          source,
        });
        return true;
      } catch (err) {
        if (!isCurrentOAuthLaunchTicket(gate, ticket)) {
          return false; // 过期请求的异常同样静默丢弃，绝不弹错污染当前会话
        }
        options.onError(err instanceof Error ? err.message : "发起 OAuth 授权失败");
        return false;
      } finally {
        // 第 3 步：仅当前持有写入权的票据才允许在结束时释放门禁，防止旧请求 finally 错乱解锁
        if (releaseOAuthLaunchTicket(gate, ticket)) {
          options.onBusyChange(false);
        }
      }
    },
    invalidate() {
      const nextOpId = invalidateOAuthLaunchGate(gate);
      options.onBusyChange(false);
      return nextOpId;
    },
    getState() {
      return gate;
    },
  };
}
