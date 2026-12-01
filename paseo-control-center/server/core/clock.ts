import { performance } from "node:perf_hooks"; // 引入单调高精度时钟用于超时与延迟计时

// 改动原因：提供可注入业务时钟与单调时钟接缝；业务背景：支持 04 §2.1 冻结 UTC 时钟 2026-12-01T00:00:00Z 与 OAuth/冷却确定性测试；影响范围：SnapshotService、TakeoverTransaction、M1 OAuth/Cooldown、tests/

export interface Clock { // 统一时钟接口
  now(): number; // 业务壁钟毫秒时间戳（可冻结推进）
  isoNow(): string; // ISO-8601 UTC 字符串
  monotonicNow(): number; // 单调递增毫秒时间戳（用于超时与性能采样）
}

export class SystemClock implements Clock { // 生产默认系统时钟实现
  now(): number { // 读取系统当前时间戳
    return Date.now();
  }

  isoNow(): string { // 返回标准 UTC ISO 字符串
    return new Date(this.now()).toISOString();
  }

  monotonicNow(): number { // 返回高精度单调计时毫秒
    return performance.now();
  }
}

export class FrozenClock implements Clock { // 测试专用可步进冻结时钟（默认 2026-12-01T00:00:00Z）
  private currentMs: number; // 当前冻结业务时间戳

  constructor(initialIsoOrMs: string | number = "2026-12-01T00:00:00.000Z") { // 默认对齐 04 §2.1 冻结时钟
    this.currentMs = typeof initialIsoOrMs === "number" ? initialIsoOrMs : Date.parse(initialIsoOrMs); // 解析初始时间戳
  }

  now(): number { // 返回冻结业务时间戳
    return this.currentMs;
  }

  isoNow(): string { // 返回冻结业务 UTC 字符串
    return new Date(this.currentMs).toISOString();
  }

  monotonicNow(): number { // 性能与 socket 超时仍使用真实单调时钟（遵循 04 §2.1）
    return performance.now();
  }

  advanceBy(deltaMs: number): void { // 向前推进冻结时钟用于 OAuth 过期与冷却窗口测试
    this.currentMs += deltaMs; // 按毫秒步进
  }

  set(isoOrMs: string | number): void { // 直接重置冻结时钟到目标点位
    this.currentMs = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs); // 更新内部时间戳
  }
}
