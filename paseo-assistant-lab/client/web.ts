import { Platform } from "react-native";

/**
 * 仅在 Web 平台下将通知定位到的时间线卡片平滑滚入视口；
 * 严格隔离 DOM 访问，非 Web 平台直接空操作，绝不抢占输入框焦点。
 */
export function scrollCardIntoViewIfWeb(cardId: string): void {
  if (Platform.OS !== "web") return;
  const doc = (globalThis as { document?: { querySelector?: (s: string) => unknown } }).document;
  if (!doc || typeof doc.querySelector !== "function") return;
  try {
    const escaped = cardId.replace(/["\\]/g, "\\$&");
    const el = doc.querySelector(`[data-testid="yuguang-card-${escaped}"]`) as {
      scrollIntoView?: (options?: { behavior?: string; block?: string }) => void;
    } | null;
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  } catch {
    // 忽略 DOM 查询异常，保持零崩溃
  }
}
