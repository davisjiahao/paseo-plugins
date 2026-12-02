import type { OAuthProviderSchema } from "../../../shared/rpc"; // 引入冻结 OAuth 厂商枚举类型

// 改动原因：新建纯 TS 代际 OAuth 有界轮询控制器；业务背景：对齐 shared/rpc.ts:206-258，注入同源时钟并通过 AbortController + currentPollToken 保证同代单在途、90s 硬截止与跨代立即释放防锁死（03 §3.2 / TC-PCCUX-pcc-008）；影响范围：client/tabs/providers/

export const OAUTH_POLL_INTERVAL_MS = 2_000; // 自动轮询间隔（2 秒）
export const OAUTH_REQUEST_TIMEOUT_MS = 10_000; // 单次 status 请求超时上限（10 秒）
export const OAUTH_HARD_DEADLINE_MS = 90_000; // 独立绝对轮询硬截止时间（90 秒）

export type OAuthProviderId = typeof OAuthProviderSchema["_output"]; // 支持的 OAuth 厂商标识
export type OAuthCallbackMode = "local" | "paste"; // 本地自动回环或手动粘贴回调模式
export type OAuthTerminalStatus = "completed" | "failed" | "cancelled" | "expired"; // 四类轮询终态
export type OAuthPollerPhase = "idle" | "polling" | OAuthTerminalStatus | "timeout"; // 轮询器展示阶段

export interface OAuthStatusResult { // 对齐 shared/rpc.ts:255-260 的 status 响应视图
  readonly sessionId: string; // 会话 ID
  readonly status: "pending" | OAuthTerminalStatus; // 服务端会话状态
  readonly accountId?: string; // 完成时绑定的账号 ID
  readonly error?: string; // 脱敏错误说明
}

export interface OAuthPollerClock { // 可注入同源时钟接口（生产使用全局时钟，单测注入 mock.timers）
  now(): number; // 获取当前毫秒时间戳
  setTimeout(fn: () => void, ms: number): ReturnType<typeof globalThis.setTimeout>; // 注册延迟回调
  clearTimeout(id: ReturnType<typeof globalThis.setTimeout>): void; // 清理延迟回调
}

export interface OAuthPollerSnapshot { // 对外只读快照状态
  readonly sessionId: string | null; // 当前会话 ID
  readonly callbackMode: OAuthCallbackMode | null; // 当前回调模式
  readonly phase: OAuthPollerPhase; // 当前生命周期阶段
  readonly inFlight: boolean; // 当前代际是否存在在途请求
  readonly remainingSeconds: number; // 距离 90s 硬截止剩余秒数
  readonly pollToken: number; // 当前代际单调令牌
  readonly lastError: string | null; // 最近脱敏错误或超时说明
  readonly accountId?: string; // 完成时关联的账号 ID
  readonly canManualCheck: boolean; // 是否允许用户点击手动检查状态
}

export interface CreateOAuthPollerOptions { // 轮询控制器构造入参
  readonly clock?: OAuthPollerClock; // 同源时钟（默认系统时钟）
  readonly queryStatus: (
    input: { sessionId: string },
    options?: { signal?: AbortSignal },
  ) => Promise<OAuthStatusResult>; // 查询会话状态 RPC 函数（支持 AbortSignal 透传）
  readonly onStateChange?: (snapshot: OAuthPollerSnapshot) => void; // 状态变化回调
  readonly onCompleted?: (result: OAuthStatusResult) => void; // 完成态触发一次账号刷新
  readonly onTerminal?: (result: OAuthStatusResult) => void; // 失败/取消/过期终态提示回调
}

export interface OAuthPoller { // 对外暴露的轮询控制器 API
  startSession(params: { sessionId: string; callbackMode: OAuthCallbackMode }): void; // 启动或切换新 OAuth 会话
  manualCheck(): void; // 手动触发一次检查（立即作废旧挂起请求并释放新代际槽位）
  markTerminal(status: OAuthTerminalStatus, extra?: { accountId?: string; error?: string }): void; // 由外部提交回调或取消直接标记终态
  getState(): OAuthPollerSnapshot; // 读取当前快照
  dispose(): void; // 组件卸载清理全部定时器与在途信号
}

type TimerHandle = ReturnType<typeof globalThis.setTimeout>; // 跨端兼容定时器句柄类型

const SYSTEM_CLOCK: OAuthPollerClock = { // 默认系统时钟适配器
  now: () => Date.now(), // 读取系统当前时间
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms), // 注册系统定时器
  clearTimeout: (id) => globalThis.clearTimeout(id), // 清理系统定时器
};

function defaultTerminalMessage(status: OAuthTerminalStatus): string { // 为无服务端详细文案的终态提供默认中文说明
  if (status === "failed") return "OAuth 授权失败，请重试或改用粘贴回调模式。"; // 失败默认文案
  if (status === "cancelled") return "OAuth 授权会话已取消。"; // 取消默认文案
  if (status === "expired") return "OAuth 授权会话已过期，请重新发起授权。"; // 过期默认文案
  return ""; // completed 无错误文案
}

export function createOAuthPoller(options: CreateOAuthPollerOptions): OAuthPoller { // 创建带代际防线的 OAuth 有界轮询控制器
  const clock = options.clock ?? SYSTEM_CLOCK; // 优先使用注入的同源时钟
  let disposed = false; // 卸载标记（置 true 后拒绝一切写入与调度）
  let currentPollToken = 0; // 单调递增代际令牌（跨代立即释放槽位核心）
  let inFlightToken: number | null = null; // 当前占用在途槽位的代际令牌
  let activeRequestId = 0; // 单次请求自增 ID（防止同代超时后迟到结算误清后续请求）
  let nextRequestId = 0; // 请求序号分配器
  let activeAbortController: AbortController | null = null; // 当前在途请求的 AbortController

  let pollTimer: TimerHandle | null = null; // 2s 周期轮询定时器
  let requestTimeoutTimer: TimerHandle | null = null; // 10s 单次请求超时定时器
  let deadlineTimer: TimerHandle | null = null; // 90s 独立硬截止定时器
  let countdownTimer: TimerHandle | null = null; // 1s 倒计时展示刷新定时器

  let sessionId: string | null = null; // 当前活跃会话 ID
  let callbackMode: OAuthCallbackMode | null = null; // 当前会话回调模式
  let phase: OAuthPollerPhase = "idle"; // 当前轮询阶段
  let deadlineAt = 0; // 90s 绝对截止时间戳
  let lastError: string | null = null; // 最近一次脱敏错误提示
  let accountId: string | undefined; // 完成态绑定账号 ID

  const clearTimer = (handle: TimerHandle | null): null => { // 统一安全清理单个定时器
    if (handle !== null) {
      clock.clearTimeout(handle); // 经同一注入时钟取消定时
    }
    return null; // 归零句柄避免重复清理
  };

  const clearRequestTimer = () => { // 清理单次 10s 超时定时器
    requestTimeoutTimer = clearTimer(requestTimeoutTimer);
  };

  const clearLoopTimers = () => { // 清理 2s 周期、10s 请求超时与 1s 倒计时定时器
    pollTimer = clearTimer(pollTimer);
    requestTimeoutTimer = clearTimer(requestTimeoutTimer);
    countdownTimer = clearTimer(countdownTimer);
  };

  const clearAllTimers = () => { // 清理全部四类定时器（含 90s 绝对截止）
    clearLoopTimers();
    deadlineTimer = clearTimer(deadlineTimer);
  };

  const computeRemainingSeconds = (): number => { // 基于同源时钟计算距 90s 截止剩余秒数
    if (phase !== "polling" || deadlineAt <= 0) return 0; // 非轮询态剩余秒数归零
    return Math.max(0, Math.ceil((deadlineAt - clock.now()) / 1_000)); // 向上取整至整秒
  };

  const getState = (): OAuthPollerSnapshot => ({ // 构造当前不可变只读快照
    sessionId,
    callbackMode,
    phase,
    inFlight: inFlightToken === currentPollToken && currentPollToken > 0, // 仅当当前代际有在途请求时为 true
    remainingSeconds: computeRemainingSeconds(),
    pollToken: currentPollToken,
    lastError,
    accountId,
    canManualCheck: Boolean(sessionId) && (phase === "polling" || phase === "timeout"), // 轮询期或超时后均允许手动检查
  });

  const emit = () => { // 向订阅方推送最新状态快照（已卸载时严格静默）
    if (disposed) return; // 卸载后零通知
    options.onStateChange?.(getState()); // 同步推送只读快照
  };

  const abortAndBumpGeneration = () => { // 立即中止旧在途信号并递增代际令牌，立刻释放新代际发请求能力
    if (activeAbortController) {
      activeAbortController.abort(); // 中止旧挂起网络请求
      activeAbortController = null; // 释放旧控制器引用
    }
    clearRequestTimer(); // 清掉旧请求的 10s 超时计时
    currentPollToken += 1; // 递增代际令牌，使旧代际迟到 Promise 永远无法写状态或占位
  };

  const scheduleCountdownTick = (token: number) => { // 仅在轮询态每秒刷新剩余秒数显示
    countdownTimer = clearTimer(countdownTimer); // 重置既有倒计时句柄
    if (disposed || token !== currentPollToken || phase !== "polling") return; // 非法代际或非轮询态不调度
    countdownTimer = clock.setTimeout(() => { // 注册 1 秒后刷新
      countdownTimer = null; // 消费句柄
      if (disposed || token !== currentPollToken || phase !== "polling") return; // 二次校验防过期触发
      emit(); // 推送最新倒计时秒数
      scheduleCountdownTick(token); // 续约下一秒
    }, 1_000);
  };

  const handleDeadlineReached = (token: number) => { // 90s 独立硬截止到达处理（即使有永不返回的请求也强制超时释放）
    if (disposed || token !== currentPollToken || phase !== "polling") return; // 仅作用于当前活跃轮询代际
    clearAllTimers(); // 清理全部定时器
    abortAndBumpGeneration(); // 中止旧挂起请求并递增代际，立即释放手动检查槽位
    phase = "timeout"; // 主动跃迁为 timeout 态
    lastError = "自动轮询已超过 90 秒，请点击「手动检查状态」或粘贴回调码。"; // 设置中文超时提示
    emit(); // 刷新界面展示手动检查按钮
  };

  const runPoll = (token: number) => { // 在指定代际内发起至多 1 个在途 status() 请求
    if (disposed || token !== currentPollToken || !sessionId) return; // 会话无效或代际过期直接退出
    if (phase !== "polling" && phase !== "timeout") return; // 终态或空闲态不发请求
    if (inFlightToken === token) return; // 同代单在途硬守卫：阻止同代并发叠发

    const targetSessionId = sessionId; // 捕获本次请求对应的会话 ID
    const controller = new AbortController(); // 为本次请求创建独立中止控制器
    const reqId = ++nextRequestId; // 分配唯一请求序号
    activeAbortController = controller; // 绑定当前活跃控制器
    inFlightToken = token; // 占住当前代际单在途槽位
    activeRequestId = reqId; // 记录当前代际活跃请求 ID
    clearRequestTimer(); // 清理残留单次超时

    requestTimeoutTimer = clock.setTimeout(() => { // 独立 10s 单次请求超时防挂死
      requestTimeoutTimer = null; // 消费句柄
      if (disposed || token !== currentPollToken || activeRequestId !== reqId) return; // 仅作用于未过期的本次请求
      controller.abort(); // 中止超时请求
      if (activeAbortController === controller) {
        activeAbortController = null; // 解除控制器引用
      }
      if (inFlightToken === token && activeRequestId === reqId) {
        inFlightToken = null; // 释放本代际槽位以便下个 2s 周期重试
        activeRequestId = 0; // 清空活跃请求标识
      }
      emit(); // 更新 inFlight 展示状态
    }, OAUTH_REQUEST_TIMEOUT_MS);

    emit(); // 立即通知 UI 进入请求在途态

    void options
      .queryStatus({ sessionId: targetSessionId }, { signal: controller.signal })
      .then((res) => {
        if (activeRequestId === reqId) {
          clearRequestTimer(); // 正常回包时清掉 10s 超时定时器
        }
        if (disposed || token !== currentPollToken || controller.signal.aborted) {
          return; // 跨代迟到回包或已中止请求：零写状态、零弹提示、零重调度、绝不动新代际槽位
        }
        if (activeAbortController === controller) {
          activeAbortController = null; // 释放当前控制器
        }
        if (inFlightToken === token && activeRequestId === reqId) {
          inFlightToken = null; // 释放本代际在途槽位
          activeRequestId = 0; // 重置活跃请求序号
        }

        if (res.status === "completed") {
          clearAllTimers(); // 停表并清理 2s、10s、90s 全部定时器
          currentPollToken += 1; // 锁定终态代际防后续残余回调
          phase = "completed"; // 跃迁为完成态
          accountId = res.accountId; // 记录绑定账号 ID
          lastError = null; // 清空旧错误
          emit(); // 推送完成态快照
          options.onCompleted?.(res); // 仅触发一次账号列表刷新回调
          return;
        }

        if (res.status === "failed" || res.status === "cancelled" || res.status === "expired") {
          clearAllTimers(); // 停表并清理全部定时器
          currentPollToken += 1; // 锁定终态代际
          phase = res.status; // 跃迁对应失败/取消/过期终态
          lastError = res.error ?? defaultTerminalMessage(res.status); // 保留脱敏错误提示
          emit(); // 推送终态快照
          options.onTerminal?.(res); // 触发一次脱敏终态通知
          return;
        }

        emit(); // pending 态回包仅刷新在途标志
      })
      .catch((err: unknown) => {
        if (activeRequestId === reqId) {
          clearRequestTimer(); // 异常回包清理本轮 10s 超时定时器
        }
        if (disposed || token !== currentPollToken || controller.signal.aborted) {
          return; // 旧代际迟到 reject 或主动 abort 异常：严格零写状态、零弹提示、不触碰新代际槽位
        }
        if (activeAbortController === controller) {
          activeAbortController = null; // 释放当前控制器
        }
        if (inFlightToken === token && activeRequestId === reqId) {
          inFlightToken = null; // 释放本代际槽位等待下次 2s 重试或手动检查
          activeRequestId = 0; // 重置活跃请求序号
        }
        lastError = err instanceof Error ? err.message : "查询 OAuth 状态失败"; // 仅当前代际非中止异常写入可读提示
        emit(); // 刷新界面提示
      });
  };

  const scheduleNextPoll = (token: number) => { // 调度下一次 2s 周期轮询
    pollTimer = clearTimer(pollTimer); // 清理旧周期定时器
    if (disposed || token !== currentPollToken || phase !== "polling") return; // 非法代际或非轮询态不调度
    if (clock.now() >= deadlineAt) {
      handleDeadlineReached(token); // 已达 90s 截止直接触发超时收敛
      return;
    }
    pollTimer = clock.setTimeout(() => { // 注册 2s 后周期轮询
      pollTimer = null; // 消费句柄
      if (disposed || token !== currentPollToken || phase !== "polling") return; // 过期代际不执行
      if (clock.now() >= deadlineAt) {
        handleDeadlineReached(token); // 到达硬截止立即收敛
        return;
      }
      runPoll(token); // 若同代仍在途则内部直接跳过不叠发
      if (!disposed && token === currentPollToken && phase === "polling") {
        scheduleNextPoll(token); // 续约下一轮 2s 周期
      }
    }, OAUTH_POLL_INTERVAL_MS);
  };

  const startSession = (params: { sessionId: string; callbackMode: OAuthCallbackMode }) => { // 启动或切换 OAuth 会话并开启 90s 有界自动轮询
    if (disposed) return; // 已卸载实例拒绝启动
    clearAllTimers(); // 清理旧会话全部定时器
    abortAndBumpGeneration(); // 中止旧挂起请求并递增代际，绝不被旧会话永不 resolve 请求锁死

    sessionId = params.sessionId; // 绑定新会话 ID
    callbackMode = params.callbackMode; // 记录回调模式（local 或 paste）
    phase = "polling"; // 进入自动轮询阶段
    accountId = undefined; // 清空旧会话账号 ID
    lastError = null; // 清空旧错误
    deadlineAt = clock.now() + OAUTH_HARD_DEADLINE_MS; // 以注入同源时钟锁定 90s 绝对截止时间戳

    const sessionToken = currentPollToken; // 捕获当前新代际令牌
    deadlineTimer = clock.setTimeout(() => { // 独立注册 90s 硬截止定时器（不依赖 status 是否返回）
      deadlineTimer = null; // 消费句柄
      handleDeadlineReached(sessionToken); // 到时强行中止并跃迁 timeout
    }, OAUTH_HARD_DEADLINE_MS);

    scheduleCountdownTick(sessionToken); // 启动 1s 倒计时展示刷新
    scheduleNextPoll(sessionToken); // 注册 2s 周期轮询
    runPoll(sessionToken); // 立即发起首轮检查（切换会话不被旧挂起槽位阻断）
  };

  const manualCheck = () => { // 手动点击检查状态：立即中止旧请求并释放新代际单在途槽位发 1 次新请求
    if (disposed || !sessionId) return; // 无会话或已卸载忽略
    if (phase !== "polling" && phase !== "timeout") return; // 终态无需再检查

    clearLoopTimers(); // 清理周期与请求计时（若未超时则保留剩余 90s deadlineTimer）
    abortAndBumpGeneration(); // 中止旧挂起信号并递增代际，立即释放新槽位

    const nextToken = currentPollToken; // 捕获新代际令牌
    if (phase === "polling") {
      deadlineTimer = clearTimer(deadlineTimer); // 重建对齐剩余时间的新代际截止回调
      const remainingMs = Math.max(0, deadlineAt - clock.now()); // 计算剩余截止毫秒
      if (remainingMs === 0) {
        handleDeadlineReached(nextToken); // 若已到点直接收敛超时
        return;
      }
      deadlineTimer = clock.setTimeout(() => { // 绑定新代际剩余截止回调
        deadlineTimer = null;
        handleDeadlineReached(nextToken);
      }, remainingMs);
      scheduleCountdownTick(nextToken); // 恢复倒计时
      scheduleNextPoll(nextToken); // 恢复 2s 周期轮询
    }

    runPoll(nextToken); // 立即在新代际内发出 1 次最新 status() 请求
  };

  const markTerminal = (status: OAuthTerminalStatus, extra?: { accountId?: string; error?: string }) => { // 外部提交回调或取消会话后同步收敛轮询器
    if (disposed) return; // 已卸载忽略
    clearAllTimers(); // 停掉全部定时器
    abortAndBumpGeneration(); // 中止在途请求并递增代际防迟到回包覆写
    phase = status; // 更新为对应终态
    if (extra?.accountId !== undefined) accountId = extra.accountId; // 记录关联账号
    lastError = status === "completed" ? null : extra?.error ?? defaultTerminalMessage(status); // 同步错误信息
    emit(); // 推送终态快照
  };

  const dispose = () => { // 组件卸载时清理全部定时器与在途 AbortController
    if (disposed) return; // 幂等保护
    disposed = true; // 先置卸载态阻止 emit 与重调度
    clearAllTimers(); // 清理 2s、10s、90s、1s 全部定时器
    if (activeAbortController) {
      activeAbortController.abort(); // 中止在途网络请求
      activeAbortController = null; // 释放引用
    }
    currentPollToken += 1; // 递增代际确保在途 Promise 结算后绝对静默
  };

  return {
    startSession,
    manualCheck,
    markTerminal,
    getState,
    dispose,
  };
}
