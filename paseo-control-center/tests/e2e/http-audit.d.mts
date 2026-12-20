// 改动原因：为 tests/e2e/http-audit.mjs 提供严格 TypeScript 类型声明（关闭 S16）；业务背景：支持 tests/integration/cross-module.test.ts 直接导入该生产辅助模块并通过 npm run typecheck；影响范围：paseo-control-center/tests/e2e/http-audit.d.ts

export const DEFAULT_SSE_MAX_BYTES: number; // SSE 有界流默认字节上限（8KB）
export const DEFAULT_SSE_TIMEOUT_MS: number; // SSE 有界流默认时间上限（1200ms）

export interface HttpAuditFailureMeta { // 脱敏后的单次响应读取失败诊断项
  url: string;
  status: number;
  kind: "text" | "stream";
  reason: string;
}

export interface HttpAuditStats { // HTTP/SSE 收集统计结构
  totalMatched: number;
  textCollected: number;
  streamMatched: number;
  streamBounded: number;
  streamBytesRead: number;
  streamEmptyTimeouts: number;
  readFailed: number;
  failedMeta: HttpAuditFailureMeta[];
}

export interface HttpAuditState { // HTTP/SSE 审计状态容器
  bodies: string[];
  pendingReads: Array<Promise<void>>;
  stats: HttpAuditStats;
}

export interface BoundedStreamReadResult { // 有界流式分片读取结果
  body: string;
  bytesRead: number;
  truncatedByBytes: boolean;
  truncatedByTimeout: boolean;
  completed: boolean;
}

export interface HttpAuditTrackResponseLike { // 兼容 Playwright Response 与 Fetch Response 的最小响应接口
  headers: (() => Record<string, string>) | Headers | Record<string, string | string[] | undefined>;
  status: (() => number) | number;
  url?: (() => string) | string;
  request?: () => { resourceType?: () => string } | null | undefined;
  body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}

export interface HttpAuditEvaluation { // HTTP/SSE 零泄露审计终态裁决
  passed: boolean;
  status: "PASS" | "FAIL";
  leaks: string[];
  reasons: string[];
  bodiesScanned: number;
  stats: HttpAuditStats;
}

export function createHttpAuditState(): HttpAuditState; // 创建审计状态容器

export function readBoundedStreamBody(
  streamOrResponse: ReadableStream<Uint8Array> | { body?: ReadableStream<Uint8Array> | null },
  options?: { maxBytes?: number; timeoutMs?: number; abortController?: AbortController | null },
): Promise<BoundedStreamReadResult>; // 对 ReadableStream 执行真实有界分片读取

export function trackHttpResponseForAudit(
  state: HttpAuditState,
  res: HttpAuditTrackResponseLike,
  options?: {
    redactText?: (text: unknown) => string;
    maxStreamBytes?: number;
    streamTimeoutMs?: number;
    originalStream?: ReadableStream<Uint8Array> | null; // 由浏览器原始请求 ID 采集的响应流
  },
): boolean; // 将单次响应纳入审计收集队列

export function evaluateHttpZeroLeakAudit(
  state: HttpAuditState,
  findLeaks: (body: string) => string[],
): HttpAuditEvaluation; // 产出最终 PASS/FAIL 零泄露审计结果
