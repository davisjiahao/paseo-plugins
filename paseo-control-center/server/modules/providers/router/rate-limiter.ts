import type { Clock } from "../../../core/clock"; // 引入可注入业务时钟以支持 60s 滑动窗确定性测试

// 改动原因：实现成员级 60s 滑动窗 RPM/TPM 限流与幂等并发槽位管理器；业务背景：支撑路由组成员精细限流并在异常/断流后 100% 归还槽位；影响范围：server/modules/providers/router/

const WINDOW_MS = 60_000; // 1 分钟滑动时间窗

export interface MemberRateLimitConfig { // 单成员可选限流阈值
  rpmLimit?: number;
  tpmLimit?: number;
  maxConcurrency?: number;
}

export type RateLimitRejectReason = "rpm_limit" | "tpm_limit" | "max_concurrency"; // 限流拒绝原因枚举

export interface RateLimitLease { // 并发槽位租约（release 必须幂等）
  readonly key: string;
  release(): void;
}

export type RateLimitAcquireResult =
  | { ok: true; lease: RateLimitLease }
  | { ok: false; reason: RateLimitRejectReason; retryAfterSec: number };

interface BucketState { // 单成员内存限流滑动窗与活跃并发计数
  inFlight: number;
  requestTimestamps: number[];
  tokenEvents: Array<{ ts: number; tokens: number }>;
}

const NOOP_LEASE: RateLimitLease = {
  key: "",
  release() {
    // 未配置任何限流项时的零开销空租约
  },
};

export class MemberRateLimiter { // 内存态 60s 滑动窗 RPM/TPM 限流与并发槽位追踪器
  private readonly clock: Clock;
  private readonly buckets = new Map<string, BucketState>();

  constructor(clock: Clock) {
    this.clock = clock;
  }

  private prune(state: BucketState, nowMs: number): void { // 清理超过 60s 窗口的历史记录
    const cutoff = nowMs - WINDOW_MS;
    while (state.requestTimestamps.length > 0 && state.requestTimestamps[0]! <= cutoff) {
      state.requestTimestamps.shift();
    }
    while (state.tokenEvents.length > 0 && state.tokenEvents[0]!.ts <= cutoff) {
      state.tokenEvents.shift();
    }
  }

  tryAcquire(key: string, limits: MemberRateLimitConfig | undefined, estimatedTokens: number): RateLimitAcquireResult { // 原子检查并发/RPM/TPM 并占用并发槽位
    if (!limits) {
      return { ok: true, lease: NOOP_LEASE };
    }
    const rpmLimit = typeof limits.rpmLimit === "number" && limits.rpmLimit > 0 ? limits.rpmLimit : undefined;
    const tpmLimit = typeof limits.tpmLimit === "number" && limits.tpmLimit > 0 ? limits.tpmLimit : undefined;
    const maxConcurrency =
      typeof limits.maxConcurrency === "number" && limits.maxConcurrency > 0 ? limits.maxConcurrency : undefined;

    if (rpmLimit === undefined && tpmLimit === undefined && maxConcurrency === undefined) {
      return { ok: true, lease: NOOP_LEASE };
    }

    const nowMs = this.clock.now();
    let state = this.buckets.get(key);
    if (!state) {
      state = { inFlight: 0, requestTimestamps: [], tokenEvents: [] };
      this.buckets.set(key, state);
    }
    this.prune(state, nowMs);

    if (maxConcurrency !== undefined && state.inFlight >= maxConcurrency) {
      return { ok: false, reason: "max_concurrency", retryAfterSec: 1 };
    }

    if (rpmLimit !== undefined && state.requestTimestamps.length >= rpmLimit) {
      const oldest = state.requestTimestamps[0] ?? nowMs;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + WINDOW_MS - nowMs) / 1000));
      return { ok: false, reason: "rpm_limit", retryAfterSec };
    }

    const normalizedTokens = Math.max(0, Math.trunc(estimatedTokens));
    if (tpmLimit !== undefined) {
      let usedTokens = 0;
      for (const ev of state.tokenEvents) {
        usedTokens += ev.tokens;
      }
      if (usedTokens + normalizedTokens > tpmLimit) {
        const oldest = state.tokenEvents[0]?.ts ?? nowMs;
        const retryAfterSec = Math.max(1, Math.ceil((oldest + WINDOW_MS - nowMs) / 1000));
        return { ok: false, reason: "tpm_limit", retryAfterSec };
      }
    }

    // 全部门禁通过：占用并发槽位并写入本次窗口计数
    state.inFlight += 1;
    if (rpmLimit !== undefined) {
      state.requestTimestamps.push(nowMs);
    }
    if (tpmLimit !== undefined && normalizedTokens > 0) {
      state.tokenEvents.push({ ts: nowMs, tokens: normalizedTokens });
    }

    let released = false; // 幂等释放标记，防止 finally 重复释放导致计数变负
    const lease: RateLimitLease = {
      key,
      release: () => {
        if (released) return;
        released = true;
        state.inFlight = Math.max(0, state.inFlight - 1);
        this.prune(state, this.clock.now());
        if (state.inFlight === 0 && state.requestTimestamps.length === 0 && state.tokenEvents.length === 0) {
          this.buckets.delete(key);
        }
      },
    };
    return { ok: true, lease };
  }

  getInFlight(key: string): number { // 查询当前活跃并发槽位数（供单测验证零泄露）
    return this.buckets.get(key)?.inFlight ?? 0;
  }

  clear(): void { // 插件卸载时释放全部内存计数状态
    this.buckets.clear();
  }
}
