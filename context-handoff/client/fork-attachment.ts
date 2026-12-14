import type { PluginAttachmentItem } from "@getpaseo/plugin";
import { FORK_CONTEXT_SOURCE_ID } from "../shared/rpc";
import type { AgentDirectoryUpdateLike, ComposerLike } from "./l2-types";

export const DEFAULT_FORK_ATTACHMENT_TIMEOUT_MS = 6000;
const DEFAULT_FORK_RETRY_DELAYS_MS: readonly number[] = [120, 300, 600, 1200, 2000];

type DraftComposerLike = ComposerLike & {
  setPrompt?(text: string): void;
};

export interface ForkAttachmentClientLike {
  composers?: (selector: { agentId: string }) => readonly DraftComposerLike[];
  composersSource?: {
    subscribe?(selector: { agentId: string }, listener: () => void): () => void;
    resolve?(selector: { agentId: string }): readonly DraftComposerLike[];
  };
  paseo?: {
    agents?: {
      subscribe?: (handler: (update: AgentDirectoryUpdateLike) => void) => () => void;
    };
  };
}

export interface ScheduleForkAttachmentOptions {
  /** 最大等待新会话 composer 就绪及聚焦的超时毫秒数（硬上限 6000ms）。 */
  timeoutMs?: number;
  /** 有界重试间隔序列（供测试注入加速），总等待不超过 timeoutMs。 */
  retryDelaysMs?: readonly number[];
  /** 不支持或超时未挂入安全降级时的提示回调（不抛异常）。 */
  onDegraded?: (message: string) => void;
  /** 附件已挂入但截止前未能聚焦时的提示回调（不抛异常）。 */
  onUnfocused?: (message: string) => void;
  /** 可选待填入的新草稿文字；仅当目标输入框为空时写入，绝不覆盖目标已有文字。 */
  draftText?: string;
  /** 可选聚焦门禁（返回 false 时跳过 composer.focus，避免切换会话后抢焦点）。 */
  shouldFocus?: () => boolean;
  /** 可选取消信号（仅中止当前调用的尚未执行挂载/写入/聚焦与定时器，不影响同控制器其他任务）。 */
  signal?: AbortSignal;
}

export type ForkAttachmentStatus =
  | "attached"
  | "attached_unfocused"
  | "degraded"
  | "cancelled";

export interface ScheduleForkAttachmentResult {
  status: ForkAttachmentStatus;
  reason?: string;
  promptApplied?: boolean;
  promptPreservedExisting?: boolean;
  attachmentAdded?: boolean;
  focused?: boolean;
}

export interface ForkAttachmentController {
  scheduleForkComposerAttachment: (
    targetAgentId: string,
    forkAttachment: PluginAttachmentItem | null,
    options?: ScheduleForkAttachmentOptions,
  ) => Promise<ScheduleForkAttachmentResult>;
  dispose: () => void;
}

const DEGRADED_UNSUPPORTED_MSG =
  "当前宿主不支持自动挂载，未自动挂入，可通过 + -> Fork 上下文快照挂载。";
const DEGRADED_TIMEOUT_MSG =
  "新会话输入框暂未就绪，未自动挂入，可通过 + -> Fork 上下文快照挂载。";
const ATTACHED_UNFOCUSED_MSG =
  "上下文已挂入输入框，请点击前往新会话查看。";

/**
 * 创建插件根级 Fork 附件挂载控制器：
 * 持有独立于单屏生命周期的监听与定时器，避免 navigation.openAgent 卸载 ManualHandoffScreen 后丢失挂接；
 * 快慢路径统一进入可取消且受 6 秒总截止约束的状态机，在插件卸载时通过 dispose() 统一释放。
 */
export function createForkAttachmentController(
  client: ForkAttachmentClientLike,
): ForkAttachmentController {
  let disposed = false;
  const activeCancels = new Map<string, (reason: "disposed" | "superseded") => void>();

  const scheduleForkComposerAttachment = async (
    targetAgentId: string,
    forkAttachment: PluginAttachmentItem | null,
    options?: ScheduleForkAttachmentOptions,
  ): Promise<ScheduleForkAttachmentResult> => {
    const cleanAgentId = targetAgentId.trim();
    const draftText = options?.draftText;
    const signal = options?.signal;
    if (disposed || signal?.aborted) {
      return { status: "cancelled", reason: disposed ? "disposed" : "aborted" };
    }
    if (!cleanAgentId || (!forkAttachment && draftText === undefined)) {
      return { status: "degraded", reason: "invalid_args" };
    }

    const supportsComposers =
      typeof client.composers === "function" || typeof client.composersSource?.resolve === "function";
    if (!supportsComposers) {
      try {
        options?.onDegraded?.(DEGRADED_UNSUPPORTED_MSG);
      } catch {
        // 忽略回调异常
      }
      return { status: "degraded", reason: "unsupported" };
    }

    // 取消同一 targetAgentId 尚未完成的旧挂接等待，防止重复竞争。
    activeCancels.get(cleanAgentId)?.("superseded");

    const timeoutMs = Math.min(
      DEFAULT_FORK_ATTACHMENT_TIMEOUT_MS,
      Math.max(20, options?.timeoutMs ?? DEFAULT_FORK_ATTACHMENT_TIMEOUT_MS),
    );
    const retryDelays = options?.retryDelaysMs ?? DEFAULT_FORK_RETRY_DELAYS_MS;

    return new Promise<ScheduleForkAttachmentResult>((resolve) => {
      let settled = false;
      let attaching = false;
      let focusInFlight = false;
      let pendingRetry = false;
      let attachmentAdded = false;
      let promptApplied = false;
      let promptPreservedExisting = false;
      let focused = false;
      const attachedComposers = new WeakSet<DraftComposerLike>();
      const timers = new Set<ReturnType<typeof setTimeout>>();
      const unsubs: Array<() => void> = [];

      const resolveComposer = (): DraftComposerLike | null => {
        try {
          const list =
            typeof client.composers === "function"
              ? client.composers({ agentId: cleanAgentId })
              : client.composersSource?.resolve?.({ agentId: cleanAgentId });
          return Array.isArray(list) ? (list[0] ?? null) : null;
        } catch {
          return null;
        }
      };

      const cleanup = () => {
        for (const timer of timers) {
          clearTimeout(timer);
        }
        timers.clear();
        for (const unsub of unsubs) {
          try {
            unsub();
          } catch {
            // 忽略卸载期取消订阅异常
          }
        }
        unsubs.length = 0;
        if (activeCancels.get(cleanAgentId) === cancelTask) {
          activeCancels.delete(cleanAgentId);
        }
      };

      const finish = (result: ScheduleForkAttachmentResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(
          draftText !== undefined
            ? { ...result, promptApplied, promptPreservedExisting, attachmentAdded, focused }
            : result,
        );
      };

      const cancelTask = (reason: "disposed" | "superseded" | "aborted") => {
        finish({ status: "cancelled", reason });
      };
      activeCancels.set(cleanAgentId, cancelTask);
      if (signal) {
        const onAbort = () => cancelTask("aborted");
        signal.addEventListener("abort", onAbort, { once: true });
        unsubs.push(() => signal.removeEventListener("abort", onAbort));
      }

      const notifyUnfocused = () => {
        const callback = options?.onUnfocused ?? options?.onDegraded;
        if (typeof callback === "function") {
          try {
            callback(ATTACHED_UNFOCUSED_MSG);
          } catch {
            // 忽略回调异常
          }
        }
      };

      const notifyDegraded = (msg: string) => {
        if (typeof options?.onDegraded === "function") {
          try {
            options.onDegraded(msg);
          } catch {
            // 忽略回调异常
          }
        }
      };

      const attemptAttach = async () => {
        if (settled || disposed) return;
        if (signal?.aborted) {
          cancelTask("aborted");
          return;
        }
        if (attaching) {
          // 仅在异步 focus() 等待期间收到新就绪事件时补跑一次复试，避免 addAttachment 同步通知自激。
          if (focusInFlight) {
            pendingRetry = true;
          }
          return;
        }
        const composer = resolveComposer();
        if (!composer || (forkAttachment && typeof composer.addAttachment !== "function")) return;
        attaching = true;
        try {
          if (signal?.aborted) {
            cancelTask("aborted");
            return;
          }
          if (forkAttachment) {
            const alreadyAttached =
              attachedComposers.has(composer) ||
              (Array.isArray(composer.attachments) &&
                composer.attachments.some(
                  (att) => att.sourceId === FORK_CONTEXT_SOURCE_ID && att.item?.id === forkAttachment.id,
                ));
            if (!alreadyAttached) {
              composer.addAttachment({
                sourceId: FORK_CONTEXT_SOURCE_ID,
                item: forkAttachment,
              });
            }
            attachedComposers.add(composer);
            attachmentAdded = true;
          }

          if (settled || disposed || signal?.aborted) {
            if (signal?.aborted) cancelTask("aborted");
            return;
          }

          if (draftText !== undefined && !promptApplied && !promptPreservedExisting) {
            const existing = typeof composer.prompt === "string" ? composer.prompt : "";
            if (existing.trim().length > 0 && existing !== draftText) {
              promptPreservedExisting = true;
            } else if (typeof composer.setPrompt === "function") {
              composer.setPrompt(draftText);
              promptApplied = true;
            }
          }

          if (settled || disposed || signal?.aborted) {
            if (signal?.aborted) cancelTask("aborted");
            return;
          }

          if (options?.shouldFocus && !options.shouldFocus()) {
            finish({ status: "attached_unfocused", reason: "focus_skipped" });
            return;
          }

          if (typeof composer.focus === "function") {
            focusInFlight = true;
            try {
              await composer.focus();
            } finally {
              focusInFlight = false;
            }
            if (settled || disposed || signal?.aborted) {
              if (signal?.aborted) cancelTask("aborted");
              return;
            }
            focused = true;
          }

          finish({ status: "attached" });
        } catch {
          // 保留已挂入的附件，允许后续就绪事件或有界短重试再次聚焦，直到总截止。
        } finally {
          attaching = false;
          if (pendingRetry && !settled && !disposed) {
            pendingRetry = false;
            queueMicrotask(() => {
              if (!settled && !disposed) {
                void attemptAttach();
              }
            });
          }
        }
      };

      if (typeof client.composersSource?.subscribe === "function") {
        try {
          const unsub = client.composersSource.subscribe({ agentId: cleanAgentId }, () => {
            if (!settled && !disposed) {
              void attemptAttach();
            }
          });
          if (typeof unsub === "function") unsubs.push(unsub);
        } catch {
          // 忽略不支持 composersSource.subscribe 的宿主
        }
      }

      if (typeof client.paseo?.agents?.subscribe === "function") {
        try {
          const unsub = client.paseo.agents.subscribe((update) => {
            if (settled || disposed) return;
            if (update.kind === "upsert" && (!update.agent?.id || update.agent.id === cleanAgentId)) {
              void attemptAttach();
            }
          });
          if (typeof unsub === "function") unsubs.push(unsub);
        } catch {
          // 忽略订阅异常，依靠有界短重试与总超时兜底
        }
      }

      // 安排有界短重试（严格在 timeoutMs 窗口内），兼容未广播 composer 就绪事件的宿主。
      let cumulative = 0;
      for (const delay of retryDelays) {
        if (settled || disposed) break;
        cumulative += Math.max(10, delay);
        if (cumulative >= timeoutMs) break;
        const retryTimer = setTimeout(() => {
          timers.delete(retryTimer);
          void attemptAttach();
        }, cumulative);
        timers.add(retryTimer);
      }

      if (!settled && !disposed) {
        const deadlineTimer = setTimeout(() => {
          timers.delete(deadlineTimer);
          if (settled || disposed) return;
          if (signal?.aborted) {
            cancelTask("aborted");
            return;
          }
          if (attachmentAdded || promptApplied || promptPreservedExisting) {
            notifyUnfocused();
            finish({
              status: "attached_unfocused",
              reason: focusInFlight ? "focus_timeout" : "focus_failed",
            });
          } else {
            notifyDegraded(DEGRADED_TIMEOUT_MSG);
            finish({ status: "degraded", reason: "timeout" });
          }
        }, timeoutMs);
        timers.add(deadlineTimer);
      }

      // 快慢路径统一从此处触发首次尝试，确保挂起 focus() 时同样受 cancelTask 与 deadlineTimer 约束。
      void attemptAttach();
    });
  };

  return {
    scheduleForkComposerAttachment,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const cancel of [...activeCancels.values()]) {
        cancel("disposed");
      }
      activeCancels.clear();
    },
  };
}
