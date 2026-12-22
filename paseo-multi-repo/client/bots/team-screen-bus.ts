export type TeamWorkspaceTabKey = "chat" | "graph" | "members" | "runs";

export interface TeamScreenRouteState {
  readonly teamId: string;
  readonly tab?: TeamWorkspaceTabKey;
}

export interface TeamScreenSubscriptionOptions {
  /** 订阅实例所属宿主 ID，用于严格隔离跨 Host 路由广播。 */
  readonly hostId?: string | null;
  /**
   * 显式活跃/焦点态：
   * - Web 端结合 `location.pathname` 校验，未传时默认 `true`（兼容既有无参订阅）；
   * - 原生端（无 `location.pathname` 或 `platform !== "web"`）必须显式传 `true` 且携带 `hostId` 才允许就地同步，否则保守视为不活跃。
   */
  readonly active?: boolean;
  readonly platform?: "web" | "ios" | "android";
  /** 可选焦点句柄，供 `setTeamScreenFocus(token, active)` 动态更新失焦/聚焦状态。 */
  readonly token?: symbol;
}

export interface TeamScreenRouteQueryOptions {
  readonly hostId?: string | null;
  readonly pathname?: string | null;
  readonly platform?: "web" | "ios" | "android";
}

type TeamRouteListener = (next: TeamScreenRouteState) => void;

interface TeamRouteSubscription {
  readonly listener: TeamRouteListener;
  readonly hostId: string | null;
  readonly token: symbol;
  active: boolean;
  /** 是否由调用方显式标记过 `active === true`（原生端必须为 true 才放行就地同步）。 */
  explicitlyActive: boolean;
}

const routeSubscriptions = new Set<TeamRouteSubscription>();

function normalizeHostId(hostId?: string | null): string | null {
  if (typeof hostId !== "string") return null;
  const trimmed = hostId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readCurrentWebPathname(): string | null {
  const maybeLoc = (globalThis as { location?: { readonly pathname?: string } }).location;
  return maybeLoc && typeof maybeLoc.pathname === "string" ? maybeLoc.pathname : null;
}

function parseActiveQuery(
  pathnameOrHostOrOptions?: string | null | TeamScreenRouteQueryOptions,
  options?: { readonly hostId?: string | null; readonly platform?: "web" | "ios" | "android" },
): {
  readonly pathname: string | null;
  readonly hostId: string | null;
  readonly platform: "web" | "ios" | "android" | undefined;
} {
  if (pathnameOrHostOrOptions && typeof pathnameOrHostOrOptions === "object") {
    const resolvedPath =
      pathnameOrHostOrOptions.pathname !== undefined
        ? pathnameOrHostOrOptions.pathname
        : readCurrentWebPathname();
    return {
      pathname: resolvedPath,
      hostId: normalizeHostId(pathnameOrHostOrOptions.hostId),
      platform: pathnameOrHostOrOptions.platform,
    };
  }
  if (typeof pathnameOrHostOrOptions === "string") {
    // 兼容既有签名：传入 "/" 开头或包含 "/surface/" 视为 pathname，否则视为 hostId 查询
    const looksLikePath =
      pathnameOrHostOrOptions.startsWith("/") || pathnameOrHostOrOptions.includes("/surface/");
    if (looksLikePath) {
      return {
        pathname: pathnameOrHostOrOptions,
        hostId: normalizeHostId(options?.hostId),
        platform: options?.platform,
      };
    }
    return {
      pathname: readCurrentWebPathname(),
      hostId: normalizeHostId(pathnameOrHostOrOptions),
      platform: options?.platform,
    };
  }
  return {
    pathname: pathnameOrHostOrOptions === null ? null : readCurrentWebPathname(),
    hostId: normalizeHostId(options?.hostId),
    platform: options?.platform,
  };
}

function isSubscriptionActiveForTarget(
  sub: TeamRouteSubscription,
  targetHostId: string | null,
  resolvedPath: string | null,
  resolvedPlatform?: "web" | "ios" | "android",
): boolean {
  if (!sub.active) return false;
  // 严格宿主隔离：任一方带 hostId 则双方必须精确匹配，杜绝跨 Host 串台拦截
  if (targetHostId !== null || sub.hostId !== null) {
    if (targetHostId === null || sub.hostId !== targetHostId) {
      return false;
    }
  }
  const isNative = resolvedPlatform !== undefined ? resolvedPlatform !== "web" : resolvedPath === null;
  if (isNative) {
    // 原生端无法靠 URL 证明当前页在栈顶：仅允许具备明确 hostId 且显式聚焦标记的实例就地同步
    return sub.hostId !== null && sub.explicitlyActive === true;
  }
  return resolvedPath !== null && resolvedPath.toLowerCase().includes("/surface/team-workspace");
}

/**
 * 订阅已挂载的 `TeamWorkspaceScreen` 就地路由同步事件，卸载时自动清理。
 */
export function subscribeTeamScreenRoute(
  listener: TeamRouteListener,
  options?: TeamScreenSubscriptionOptions,
): () => void {
  const explicitlyActive = options?.active === true;
  // 原生端判定由 isSubscriptionActiveForTarget 中的 explicitlyActive + hostId 守卫兜底；
  // 仅当调用方显式声明非 Web 平台或 active: false 时在订阅期直接置为不活跃，兼容无 window.location 的 Web 单测
  const initialActive =
    options?.active !== undefined
      ? options.active
      : options?.platform === undefined || options.platform === "web";
  const sub: TeamRouteSubscription = {
    listener,
    hostId: normalizeHostId(options?.hostId),
    token: options?.token ?? Symbol("team-screen-sub"),
    active: initialActive,
    explicitlyActive,
  };
  routeSubscriptions.add(sub);
  return () => {
    routeSubscriptions.delete(sub);
  };
}

/**
 * 动态更新指定订阅实例的活跃/焦点状态（供具备原生 focus/blur 生命周期的宿主精确同步）。
 */
export function setTeamScreenFocus(token: symbol, active: boolean): void {
  for (const sub of routeSubscriptions) {
    if (sub.token === token) {
      sub.active = active;
      sub.explicitlyActive = active;
    }
  }
}

/**
 * 判断当前是否已停留在小队工作台屏幕且存在匹配的活跃挂载实例：
 * - Web 端校验 `location.pathname` 命中 `/surface/team-workspace`、`hostId` 匹配且未失焦；
 * - 原生端（无 `location.pathname` 或 `platform !== "web"`）默认保守返回 `false`，绝不凭 listener 存在误判隐藏页。
 */
export function hasMountedTeamScreen(
  pathnameOrHostOrOptions?: string | null | TeamScreenRouteQueryOptions,
  options?: { readonly hostId?: string | null; readonly platform?: "web" | "ios" | "android" },
): boolean {
  if (routeSubscriptions.size === 0) return false;
  const { pathname, hostId, platform } = parseActiveQuery(pathnameOrHostOrOptions, options);
  for (const sub of routeSubscriptions) {
    if (isSubscriptionActiveForTarget(sub, hostId, pathname, platform)) {
      return true;
    }
  }
  return false;
}

/** 别名导出，供调用方按 `hasActiveTeamScreen` 语义检测活跃小队屏幕。 */
export const hasActiveTeamScreen = hasMountedTeamScreen;

/**
 * 若当前已停留在目标 `hostId` 对应的活跃 `TeamWorkspaceScreen`，则仅向匹配实例就地广播更新 `{ teamId, tab }` 并返回 `true`；
 * 否则返回 `false`，交由调用方仅执行 1 次 `client.openScreen()`。
 */
export function dispatchTeamScreenRoute(
  next: TeamScreenRouteState,
  options?: TeamScreenRouteQueryOptions,
): boolean {
  if (routeSubscriptions.size === 0) return false;
  const resolvedPath =
    options?.pathname !== undefined ? options.pathname : readCurrentWebPathname();
  const targetHostId = normalizeHostId(options?.hostId);
  const matching: TeamRouteSubscription[] = [];
  for (const sub of routeSubscriptions) {
    if (isSubscriptionActiveForTarget(sub, targetHostId, resolvedPath, options?.platform)) {
      matching.push(sub);
    }
  }
  if (matching.length === 0) return false;
  for (const sub of matching) {
    sub.listener(next);
  }
  return true;
}
