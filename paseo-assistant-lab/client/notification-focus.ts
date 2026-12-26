import {
  ASSISTANT_LAB_CARD_KIND,
  ASSISTANT_LAB_CARD_VERSION,
  assistantLabCardDataSchema,
} from "../shared/types";

/** 构造客户端 addTimelineRenderer 注册契约（与服务端 timeline.append 共享同一合法 kind，不含点） */
export function createTimelineRendererSpec<TComponent>(Component: TComponent) {
  return {
    kind: ASSISTANT_LAB_CARD_KIND,
    version: ASSISTANT_LAB_CARD_VERSION,
    schema: assistantLabCardDataSchema,
    Component,
  };
}

export interface FocusedMatterNotification {
  readonly focusId: string;
  readonly clientSeq?: number;
  readonly hostId: string;
  readonly agentId: string;
  readonly matterId: string;
  readonly cardId: string;
  readonly evidenceVersion: number;
  readonly openedAt: number;
  readonly consumed?: boolean;
}

export interface FocusTargetCandidate extends FocusedMatterNotification {
  readonly consumed?: boolean;
}

/**
 * 合并本地最新点击与服务端持久化目标，严格只认最新一次点击（防快速连点双高亮与回执乱序回滚）：
 * 同 focusId 合并 consumed 标记；不同 focusId 按 (openedAt, clientSeq) 取最新，相等时本地点击优先。
 */
export function selectLatestFocusTarget(
  local: FocusedMatterNotification | null | undefined,
  server: (Omit<FocusTargetCandidate, "openedAt"> & { readonly openedAt?: number; readonly focusedAt?: string }) | null | undefined,
): FocusedMatterNotification | null {
  if (!local && !server) return null;
  if (local && !server) return local;
  const normalizedServer: FocusedMatterNotification | null = server
    ? {
        focusId: server.focusId,
        ...(server.clientSeq !== undefined ? { clientSeq: server.clientSeq } : {}),
        hostId: server.hostId,
        agentId: server.agentId,
        matterId: server.matterId,
        cardId: server.cardId,
        evidenceVersion: server.evidenceVersion,
        openedAt:
          server.openedAt ??
          (server.focusedAt ? Date.parse(server.focusedAt) || 0 : 0),
        consumed: Boolean(server.consumed),
      }
    : null;
  if (!local) return normalizedServer;
  if (!normalizedServer) return local;
  if (local.focusId === normalizedServer.focusId) {
    return {
      ...local,
      consumed: Boolean(local.consumed || normalizedServer.consumed),
    };
  }
  if (normalizedServer.openedAt > local.openedAt) {
    return normalizedServer;
  }
  if (
    normalizedServer.openedAt === local.openedAt &&
    normalizedServer.clientSeq !== undefined &&
    local.clientSeq !== undefined &&
    normalizedServer.clientSeq > local.clientSeq
  ) {
    return normalizedServer;
  }
  return local;
}

export interface FocusTargetIdentity {
  readonly hostId: string;
  readonly agentId: string;
  readonly cardId: string;
}

/**
 * 严格按 hostId + agentId + cardId 匹配通知定位目标，
 * 绝不用 matterId 模糊匹配，防止同事项 v1/v2 双卡同时高亮或误滚。
 */
export function matchesFocusTarget(
  card: FocusTargetIdentity | null | undefined,
  target: FocusTargetIdentity | null | undefined,
): boolean {
  if (!card || !target) return false;
  return (
    card.hostId === target.hostId &&
    card.agentId === target.agentId &&
    card.cardId === target.cardId
  );
}

/** 构造单次通知定位消费键：同一 focusId + hostId + agentId + cardId 只允许消费滚动一次 */
export function buildFocusConsumeKey(
  focusId: string,
  card: FocusTargetIdentity,
): string {
  return `${focusId}::${card.hostId}::${card.agentId}::${card.cardId}`;
}

type FocusListener = (target: FocusedMatterNotification | null) => void;

export class NotificationFocusStore {
  private current: FocusedMatterNotification | null = null;
  private readonly listeners = new Set<FocusListener>();
  private readonly consumedScrollKeys = new Set<string>();
  private seq = 0;

  nextFocusId(): string {
    this.seq += 1;
    return `focus-${this.seq}-${Date.now()}`;
  }

  nextClick(): { focusId: string; clientSeq: number; openedAt: number } {
    this.seq += 1;
    const openedAt = Date.now();
    return {
      focusId: `focus-${this.seq}-${openedAt}`,
      clientSeq: this.seq,
      openedAt,
    };
  }

  get(): FocusedMatterNotification | null {
    return this.current;
  }

  set(target: FocusedMatterNotification | null): void {
    this.current = target;
    for (const listener of this.listeners) {
      listener(this.current);
    }
  }

  markConsumed(focusId: string): void {
    if (!this.current || this.current.focusId !== focusId || this.current.consumed) {
      return;
    }
    this.current = { ...this.current, consumed: true };
  }

  /**
   * 一次性滚动消费：同一通知定位事件（无论来自本地 onNotificationOpen 还是服务端状态同步）
   * 仅首次返回 true，后续流式回复或状态推送不再触发重复滚动。
   */
  tryConsumeScroll(focusId: string, card: FocusTargetIdentity): boolean {
    if (!focusId) return false;
    const key = buildFocusConsumeKey(focusId, card);
    if (this.consumedScrollKeys.has(key)) {
      return false;
    }
    this.consumedScrollKeys.add(key);
    // 限制历史消费集合上限，防止长会话内存膨胀
    if (this.consumedScrollKeys.size > 200) {
      const oldest = this.consumedScrollKeys.values().next().value;
      if (oldest) this.consumedScrollKeys.delete(oldest);
    }
    return true;
  }

  resetForTest(): void {
    this.current = null;
    this.consumedScrollKeys.clear();
    this.seq = 0;
  }

  subscribe(listener: FocusListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export const notificationFocusStore = new NotificationFocusStore();
