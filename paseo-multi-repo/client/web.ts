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
 * 在 Web 端安全写入 localStorage JSON；向后兼容返回 boolean 标识是否成功持久化（CONTRACT-MRP2001-06）：
 * 非 Web 端返回 `true`（无 Web 配额限制）；Web 端写入成功返回 `true`，缺失存储或捕获配额/隐私模式异常时返回 `false`。
 */
export function writeLocalJson(key: string, value: unknown): boolean { // 改动原因：向后兼容返回持久化结果布尔值；业务背景：TC-MRP2001-22 配额溢出降级透出；影响范围：client/web.ts 与 ui-store.ts
  if (Platform.OS !== "web") { // 非 Web 端无浏览器 localStorage
    return true; // 按 03 §4.8 语义返回 true，防止非 Web 端误触发配额降级横幅
  } // 结束非 Web 平台判断
  try { // 尝试序列化并写入浏览器 localStorage
    if (typeof window === "undefined" || !window.localStorage) { // Web 端缺少可用 localStorage 实例
      return false; // 无法落盘时返回 false，由上层置位 storageDegraded
    } // 结束可用性检查
    window.localStorage.setItem(key, JSON.stringify(value)); // 写入序列化后的 JSON 快照
    return true; // 写入成功返回 true，供 ui-store 自动清零 storageDegraded
  } catch { // 捕获 QuotaExceededError 或浏览器隐私模式禁用存储异常
    // 忽略浏览器隐私模式或配额溢出错误，保持内存态可用并返回 false 通知上层降级
    return false; // 绝不向外抛出未捕获异常
  } // 结束异常捕获
} // 结束 writeLocalJson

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
