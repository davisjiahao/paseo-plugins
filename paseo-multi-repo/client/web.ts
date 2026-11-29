import { Linking, Platform } from "react-native";

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface StorageEventLike {
  key: string | null;
  newValue: string | null;
}

interface WindowLike {
  open(url: string, target: string, features: string): unknown;
  localStorage?: StorageLike;
  addEventListener?(type: "storage", listener: (event: StorageEventLike) => void): void;
  removeEventListener?(type: "storage", listener: (event: StorageEventLike) => void): void;
}

// 本插件 tsconfig 未启用 DOM lib，此处仅声明跨端隔离层所需的最小浏览器 API 形状
declare const window: WindowLike | undefined;

export async function openExternal(url: string): Promise<void> {
  if (Platform.OS === "web") {
    if (typeof window !== "undefined") {
      window.open(url, "_blank", "noopener,noreferrer");
    }
    return;
  }
  await Linking.openURL(url);
}

/**
 * 在 Web 端安全读取并反序列化 localStorage JSON；非 Web 端或解析失败时回退 `fallback`。
 */
export function readLocalJson<T>(key: string, fallback: T): T {
  if (Platform.OS !== "web") {
    return fallback;
  }
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return fallback;
    }
    const raw = window.localStorage.getItem(key);
    if (raw === null || raw === "") {
      return fallback;
    }
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * 在 Web 端安全写入 localStorage JSON；非 Web 端或无痕/配额受限场景静默降级无操作。
 */
export function writeLocalJson(key: string, value: unknown): void {
  if (Platform.OS !== "web") {
    return;
  }
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return;
    }
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 忽略浏览器隐私模式或配额溢出错误，保持内存态可用
  }
}

/**
 * 在 Web 端订阅跨标签页 `storage` 变更事件；非 Web 端返回空清理函数。
 */
export function subscribeLocalStorage(key: string, cb: () => void): () => void {
  if (Platform.OS !== "web") {
    return () => {};
  }
  try {
    if (
      typeof window === "undefined" ||
      typeof window.addEventListener !== "function" ||
      typeof window.removeEventListener !== "function"
    ) {
      return () => {};
    }
    const listener = (event: StorageEventLike) => {
      // `event.key === null` 表示存储被整体清空（storage.clear()）
      if (event.key === null || event.key === key) {
        cb();
      }
    };
    window.addEventListener("storage", listener);
    return () => {
      try {
        window?.removeEventListener?.("storage", listener);
      } catch {
        // 忽略卸载阶段的异常
      }
    };
  } catch {
    return () => {};
  }
}
