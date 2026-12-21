import type { PluginClientContext, PluginPanelLocation } from "@getpaseo/plugin/client";

export interface WorkspaceLayoutPanelClientHost {
  readonly workspaceLayout?: unknown;
  readonly openPanel?: PluginClientContext["openPanel"];
}

export interface WorkspaceLayoutCommandHost {
  readonly workspaceLayout?: {
    readonly open?: (
      target: { readonly panelId: string },
      options?: { readonly placement?: { readonly type: "explorer" } },
    ) => unknown;
  };
  readonly openPanel?: (
    id: string,
    options?: { readonly location?: PluginPanelLocation },
  ) => void;
}

interface WorkspaceLayoutHandle {
  readonly open?: (
    target: { readonly panelId: string },
    options?: { readonly placement?: { readonly type: "explorer" } },
  ) => unknown;
}

/** 判断宿主是否提供 0.19+ `client.workspaceLayout(workspaceId).open(...)` 能力。 */
export function hasWorkspaceLayoutApi(host: WorkspaceLayoutPanelClientHost): boolean {
  return typeof host.workspaceLayout === "function";
}

/**
 * 优先使用 Paseo 0.19+ `client.workspaceLayout(workspaceId).open({ panelId })` 打开面板；
 * 若运行在 0.18.x 旧宿主或仅注入 `openPanel` 的测试桩上，则安全回退至旧版 `openPanel`。
 */
export function openWorkspacePluginPanel(
  host: WorkspaceLayoutPanelClientHost,
  panelId: string,
  options: { readonly workspaceId: string; readonly location?: PluginPanelLocation },
): void {
  if (typeof host.workspaceLayout === "function") {
    const layout = (host.workspaceLayout as (workspaceId: string) => WorkspaceLayoutHandle | null | undefined)(
      options.workspaceId,
    );
    if (typeof layout?.open === "function") {
      if (options.location === "explorer") {
        layout.open({ panelId }, { placement: { type: "explorer" } });
      } else {
        layout.open({ panelId });
      }
      return;
    }
  }
  host.openPanel?.(panelId, options);
}

/**
 * 在 Command Center 工作区上下文中优先使用 `ctx.workspaceLayout.open({ panelId })`
 * 或传入的 `client.workspaceLayout(workspaceId).open({ panelId })`（Paseo 0.19+），
 * 并在缺失新 API 时回退至旧版 `ctx.openPanel` / `client.openPanel`。
 */
export function openCommandWorkspacePanel(
  host: WorkspaceLayoutCommandHost,
  panelId: string,
  options?: {
    readonly location?: PluginPanelLocation;
    readonly client?: WorkspaceLayoutPanelClientHost;
    readonly workspaceId?: string;
  },
): void {
  if (typeof host.workspaceLayout?.open === "function") {
    if (options?.location === "explorer") {
      host.workspaceLayout.open({ panelId }, { placement: { type: "explorer" } });
    } else {
      host.workspaceLayout.open({ panelId });
    }
    return;
  }
  if (options?.client && options.workspaceId && hasWorkspaceLayoutApi(options.client)) {
    openWorkspacePluginPanel(options.client, panelId, {
      workspaceId: options.workspaceId,
      location: options.location,
    });
    return;
  }
  if (typeof host.openPanel === "function") {
    host.openPanel(panelId, options?.location !== undefined ? { location: options.location } : undefined);
    return;
  }
  if (options?.client && options.workspaceId) {
    openWorkspacePluginPanel(options.client, panelId, {
      workspaceId: options.workspaceId,
      location: options.location,
    });
  }
}
