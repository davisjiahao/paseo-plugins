import type { Clock } from "../../../core/clock"; // 引入时钟记录样本更新时间

// 改动原因：实现按 accountId:model 维度的 EMA 延迟与成功/失败统计追踪器；业务背景：支撑 lowest_latency 智能选路与冷启动探测防饥饿；影响范围：server/modules/providers/router/

const EMA_ALPHA = 0.3; // 指数移动平均平滑系数
const MAX_TRACKED_KEYS = 2_000; // 内存条目上限防止长时运行无限增长
const FAILURE_PENALTY_MS = 5_000; // 连续失败惩罚权重，使近期故障成员自然退后但保留兜底机会

export interface LatencyEntrySnapshot { // 单个 accountId:model 的延迟与健康快照
  hasSample: boolean;
  emaTtftMs: number | null;
  emaDurationMs: number | null;
  scoreMs: number;
  successCount: number;
  failureCount: number;
  consecutiveFailures: number;
}

interface LatencyBucket {
  emaTtftMs: number | null;
  emaDurationMs: number | null;
  successCount: number;
  failureCount: number;
  consecutiveFailures: number;
  lastUpdatedAt: number;
}

export class LatencyTracker { // 按 accountId:model 追踪 EMA TTFT/总耗时与近况统计
  private readonly clock: Clock;
  private readonly stats = new Map<string, LatencyBucket>();

  constructor(clock: Clock) {
    this.clock = clock;
  }

  private keyOf(accountId: string, model: string): string {
    return `${accountId}:${model}`;
  }

  private getOrCreate(key: string): LatencyBucket {
    let bucket = this.stats.get(key);
    if (!bucket) {
      if (this.stats.size >= MAX_TRACKED_KEYS) { // 淘汰最久未更新项保证有界内存
        let oldestKey: string | undefined;
        let oldestTs = Number.POSITIVE_INFINITY;
        for (const [k, v] of this.stats.entries()) {
          if (v.lastUpdatedAt < oldestTs) {
            oldestTs = v.lastUpdatedAt;
            oldestKey = k;
          }
        }
        if (oldestKey !== undefined) {
          this.stats.delete(oldestKey);
        }
      }
      bucket = {
        emaTtftMs: null,
        emaDurationMs: null,
        successCount: 0,
        failureCount: 0,
        consecutiveFailures: 0,
        lastUpdatedAt: this.clock.now(),
      };
      this.stats.set(key, bucket);
    }
    return bucket;
  }

  recordSuccess(accountId: string, model: string, metrics: { ttftMs?: number; durationMs: number }): void { // 记录成功请求耗时并更新 EMA
    const bucket = this.getOrCreate(this.keyOf(accountId, model));
    const safeDuration = Math.max(0, Number.isFinite(metrics.durationMs) ? metrics.durationMs : 0);
    const effectiveTtft =
      metrics.ttftMs !== undefined && Number.isFinite(metrics.ttftMs) ? Math.max(0, metrics.ttftMs) : safeDuration;

    bucket.emaDurationMs =
      bucket.emaDurationMs === null ? safeDuration : EMA_ALPHA * safeDuration + (1 - EMA_ALPHA) * bucket.emaDurationMs;
    bucket.emaTtftMs =
      bucket.emaTtftMs === null ? effectiveTtft : EMA_ALPHA * effectiveTtft + (1 - EMA_ALPHA) * bucket.emaTtftMs;
    bucket.successCount += 1;
    bucket.consecutiveFailures = 0;
    bucket.lastUpdatedAt = this.clock.now();
  }

  recordFailure(accountId: string, model: string): void { // 记录失败请求并增加失败计数与惩罚
    const bucket = this.getOrCreate(this.keyOf(accountId, model));
    bucket.failureCount += 1;
    bucket.consecutiveFailures += 1;
    bucket.lastUpdatedAt = this.clock.now();
  }

  getSnapshot(accountId: string, model: string): LatencyEntrySnapshot { // 读取当前延迟评分快照
    const bucket = this.stats.get(this.keyOf(accountId, model));
    if (!bucket) {
      return {
        hasSample: false,
        emaTtftMs: null,
        emaDurationMs: null,
        scoreMs: Number.POSITIVE_INFINITY,
        successCount: 0,
        failureCount: 0,
        consecutiveFailures: 0,
      };
    }
    const baseMs = bucket.emaTtftMs ?? bucket.emaDurationMs;
    const hasSample = baseMs !== null;
    const scoreMs = hasSample ? baseMs + bucket.consecutiveFailures * FAILURE_PENALTY_MS : Number.POSITIVE_INFINITY;
    return {
      hasSample,
      emaTtftMs: bucket.emaTtftMs,
      emaDurationMs: bucket.emaDurationMs,
      scoreMs,
      successCount: bucket.successCount,
      failureCount: bucket.failureCount,
      consecutiveFailures: bucket.consecutiveFailures,
    };
  }

  /**
   * 按 lowest_latency 对候选列表稳定排序：
   * - Tier 0: 尚未探测且零失败的冷启动成员优先探测（按声明顺序，避免新成员饥饿）
   * - Tier 1: 已有延迟样本的成员按 EMA 评分升序排列
   * - Tier 2: 仅有失败记录且尚无成功样本的成员排在末尾兜底
   */
  sortCandidates<T extends { account: { accountId: string }; upstreamModel: string }>(candidates: readonly T[]): T[] {
    if (candidates.length <= 1) return [...candidates];
    return candidates
      .map((item, idx) => {
        const snap = this.getSnapshot(item.account.accountId, item.upstreamModel);
        const tier = !snap.hasSample && snap.failureCount === 0 ? 0 : snap.hasSample ? 1 : 2;
        return { item, idx, tier, scoreMs: snap.scoreMs };
      })
      .sort((a, b) => {
        if (a.tier !== b.tier) return a.tier - b.tier;
        if (a.tier === 1 && a.scoreMs !== b.scoreMs) return a.scoreMs - b.scoreMs;
        return a.idx - b.idx;
      })
      .map((entry) => entry.item);
  }

  clear(): void { // 插件卸载时释放内存统计
    this.stats.clear();
  }
}
