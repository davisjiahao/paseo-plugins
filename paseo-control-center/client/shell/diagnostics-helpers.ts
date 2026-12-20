import type { GatewayEventView } from "../../shared/rpc"; // 引入轻量内存态网关流水条目类型
import type { SnapshotSummary, TargetInspection } from "../../shared/types"; // 引入快照摘要与受管目标探测类型
import type { SemanticTone, StatusBadgeMeta } from "./tokens"; // 引入语义色调与徽标元数据类型

// 改动原因：T04 + P2-B 抽离诊断抽屉快照筛选分页与轻量网关流水中文格式化/降级纯函数，严格守住零账本统计边界；影响范围：client/shell/DiagnosticsDrawerModal.tsx

export const DIAGNOSTICS_SNAPSHOT_DEFAULT_LIMIT = 12; // 历史快照默认折叠展示条数上限
export const DIAGNOSTICS_GATEWAY_EVENTS_DEFAULT_LIMIT = 20; // 网关近况流水默认折叠展示条数上限
export const DIAGNOSTICS_GATEWAY_EVENTS_FETCH_LIMIT = 100; // 单次拉取最近轻量网关流水上限（对齐服务端 100 条环缓冲）

export interface SnapshotTargetFilterOption { // 按目标筛选胶囊选项结构
  readonly value: string; // "all" 或具体 targetId
  readonly label: string; // 展示名称（优先使用目标展示名）
  readonly count: number; // 匹配快照数量
}

export interface SnapshotPaginationResult { // 快照筛选与分页输出结构
  readonly totalMatched: number; // 当前筛选条件下总快照数
  readonly visibleSnapshots: readonly SnapshotSummary[]; // 当前实际渲染的快照子集
  readonly hiddenCount: number; // 被折叠隐藏的快照数量
  readonly canToggleExpand: boolean; // 是否超过默认上限从而需要展示展开/收起按钮
}

/**
 * 从快照列表与受管目标元数据提取「全部 + 各有快照的目标 CLI」筛选选项。
 */
export function extractSnapshotTargetOptions(
  snapshots: readonly SnapshotSummary[],
  targets: readonly Pick<TargetInspection, "targetId" | "displayName">[],
): SnapshotTargetFilterOption[] {
  const displayNameById = new Map<string, string>(
    targets.map((target) => [target.targetId, target.displayName]),
  );
  const countByTarget = new Map<string, number>();
  const orderedIds: string[] = [];

  for (const snap of snapshots) {
    const prev = countByTarget.get(snap.targetId);
    if (prev === undefined) {
      orderedIds.push(snap.targetId);
      countByTarget.set(snap.targetId, 1);
    } else {
      countByTarget.set(snap.targetId, prev + 1);
    }
  }

  const options: SnapshotTargetFilterOption[] = [
    { value: "all", label: "全部", count: snapshots.length },
  ];
  for (const targetId of orderedIds) {
    options.push({
      value: targetId,
      label: displayNameById.get(targetId) ?? targetId,
      count: countByTarget.get(targetId) ?? 0,
    });
  }
  return options;
}

/**
 * 按目标筛选并计算快照分页结果：默认展示最近 12 条，展开后展示全部匹配记录（不再静默截断）。
 */
export function filterAndPaginateSnapshots(
  snapshots: readonly SnapshotSummary[],
  options: {
    readonly targetId: string;
    readonly expanded: boolean;
    readonly defaultLimit?: number;
  },
): SnapshotPaginationResult {
  const limit = Math.max(1, Math.floor(options.defaultLimit ?? DIAGNOSTICS_SNAPSHOT_DEFAULT_LIMIT));
  const matched =
    options.targetId === "all"
      ? snapshots
      : snapshots.filter((snap) => snap.targetId === options.targetId);

  const canToggleExpand = matched.length > limit;
  const visibleSnapshots = options.expanded || !canToggleExpand ? matched : matched.slice(0, limit);
  const hiddenCount = Math.max(0, matched.length - visibleSnapshots.length);

  return {
    totalMatched: matched.length,
    visibleSnapshots,
    hiddenCount,
    canToggleExpand,
  };
}

export interface GatewayEventsPaginationResult { // 网关近况流水分页结果
  readonly totalCount: number;
  readonly visibleEvents: readonly GatewayEventView[];
  readonly hiddenCount: number;
  readonly canToggleExpand: boolean;
}

export function paginateGatewayEvents( // 对轻量网关事件列表做默认折叠分页
  events: readonly GatewayEventView[],
  expanded: boolean,
  defaultLimit: number = DIAGNOSTICS_GATEWAY_EVENTS_DEFAULT_LIMIT,
): GatewayEventsPaginationResult {
  const limit = Math.max(1, Math.floor(defaultLimit));
  const canToggleExpand = events.length > limit;
  const visibleEvents = expanded || !canToggleExpand ? events : events.slice(0, limit);
  const hiddenCount = Math.max(0, events.length - visibleEvents.length);
  return {
    totalCount: events.length,
    visibleEvents,
    hiddenCount,
    canToggleExpand,
  };
}

export function formatGatewayProtocolLabel( // 协议标签简洁中文映射
  protocol: GatewayEventView["inboundProtocol"] | GatewayEventView["outboundProtocol"] | undefined,
): string {
  switch (protocol) {
    case "openai_chat":
      return "OpenAI Chat";
    case "openai_responses":
      return "OpenAI Responses";
    case "anthropic_messages":
      return "Anthropic";
    case "gemini":
      return "Gemini";
    case "openai_embeddings":
      return "Embeddings";
    case "anthropic_count_tokens":
      return "Token 计数";
    case "local_fallback":
      return "本地估算回退";
    default:
      return "未命中上游";
  }
}

export function formatGatewayProtocolPair( // 入→出协议组合展示
  inbound: GatewayEventView["inboundProtocol"],
  outbound?: GatewayEventView["outboundProtocol"],
): string {
  const inLabel = formatGatewayProtocolLabel(inbound);
  if (!outbound) return inLabel;
  return `${inLabel} → ${formatGatewayProtocolLabel(outbound)}`;
}

export function formatGatewayStrategyLabel( // 路由策略中文名称
  strategy: GatewayEventView["strategy"],
): string | null {
  switch (strategy) {
    case "priority":
      return "顺序优先";
    case "weighted":
      return "加权分流";
    case "round_robin":
      return "轮询";
    case "lowest_latency":
      return "最低延迟";
    default:
      return null;
  }
}

export function getGatewayHttpStatusMeta(statusCode: number): StatusBadgeMeta { // HTTP 状态码徽标语义色映射
  if (statusCode >= 200 && statusCode < 300) {
    return { label: `HTTP ${statusCode}`, tone: "success" };
  }
  if (statusCode >= 400 && statusCode < 500) {
    return { label: `HTTP ${statusCode}`, tone: "warning" };
  }
  if (statusCode >= 500) {
    return { label: `HTTP ${statusCode}`, tone: "danger" };
  }
  return { label: statusCode > 0 ? `HTTP ${statusCode}` : "连接异常", tone: "danger" };
}

export function formatGatewayRedactionBadge( // 出站脱敏动作与命中数中文徽标（off/无命中省略）
  action: GatewayEventView["redactionAction"],
  hits?: number,
): StatusBadgeMeta | null {
  if (!action || action === "off") return null;
  if (!hits || hits <= 0) return null; // 防御门禁：零命中洁净请求绝不误显红/黄标
  const hitSuffix = ` ${hits} 处`;
  if (action === "block") {
    return { label: `脱敏拦截${hitSuffix}`, tone: "danger" };
  }
  return { label: `已脱敏${hitSuffix}`, tone: "warning" };
}

export function formatGatewayErrorCodeLabel(errorCode: string | undefined): string | null { // 网关排障错误码中文说明映射
  if (!errorCode) return null;
  switch (errorCode) {
    case "OUTBOUND_REDACTION_BLOCKED":
      return "出站脱敏拦截 (OUTBOUND_REDACTION_BLOCKED)";
    case "RATE_LIMITED":
      return "触发本地限流 (RATE_LIMITED)";
    case "MODEL_NOT_ROUTABLE":
      return "模型未命中路由 (MODEL_NOT_ROUTABLE)";
    case "ALL_CANDIDATES_UNAVAILABLE":
      return "无可用候选成员 (ALL_CANDIDATES_UNAVAILABLE)";
    case "ALL_UPSTREAMS_UNAVAILABLE":
      return "全部上游不可用 (ALL_UPSTREAMS_UNAVAILABLE)";
    case "EMBEDDINGS_UNSUPPORTED":
      return "上游不支持向量接口 (EMBEDDINGS_UNSUPPORTED)";
    case "INVALID_UPSTREAM_JSON":
      return "上游响应非合法 JSON (INVALID_UPSTREAM_JSON)";
    case "CAPABILITY_UNSUPPORTED":
      return "成员能力不匹配 (CAPABILITY_UNSUPPORTED)";
    case "CLIENT_ABORTED":
      return "客户端主动取消 (CLIENT_ABORTED)";
    default:
      return errorCode;
  }
}

export function formatGatewayEventTime(timestamp: string): string { // 将 ISO 时间戳格式化为紧凑可读时间（非法值原样安全回退）
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed)) return timestamp;
  const dt = new Date(parsed);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
}

export function formatGatewayLatencySummary(durationMs: number, ttftMs?: number): string { // 格式化 TTFT 与总耗时摘要
  const safeDuration = Math.max(0, Math.round(durationMs));
  if (typeof ttftMs === "number" && Number.isFinite(ttftMs)) {
    return `TTFT ${Math.max(0, Math.round(ttftMs))}ms · 总耗时 ${safeDuration}ms`;
  }
  return `总耗时 ${safeDuration}ms`;
}

export interface GatewayEventsLoadErrorInfo { // 网关事件拉取错误分类（区分老服务端缺接口降级与瞬态失败）
  readonly unsupported: boolean;
  readonly tone: SemanticTone;
  readonly message: string;
}

export function classifyGatewayEventsError(err: unknown): GatewayEventsLoadErrorInfo { // 识别老服务端未注册 pcc.providers.gateway_events 时的优雅降级提示
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string"
          ? (err as { message: string }).message
          : "";
  const lower = raw.toLowerCase();
  const isMissingRpc =
    lower.includes("method_not_found") ||
    lower.includes("not found") ||
    lower.includes("unknown rpc") ||
    lower.includes("unknown method") ||
    lower.includes("unhandled rpc") ||
    lower.includes("no handler") ||
    lower.includes("not registered") ||
    lower.includes("not implemented");
  if (isMissingRpc) {
    return {
      unsupported: true,
      tone: "muted",
      message: "当前服务端版本尚未提供网关近况流水接口（pcc.providers.gateway_events），已自动降级跳过。",
    };
  }
  return {
    unsupported: false,
    tone: "warning",
    message: raw ? `加载网关近况失败：${raw}` : "加载网关近况失败，请点击刷新重试。",
  };
}
