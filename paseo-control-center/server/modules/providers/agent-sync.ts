import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { ModuleContext } from "../../core/module-context";

export type RefreshablePaseoProvider = "pi" | "opencode";

export interface PaseoProviderRefreshRequest {
  readonly targetId: RefreshablePaseoProvider;
  readonly paseoHome: string;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly env: NodeJS.ProcessEnv;
}

export type PaseoProviderRefreshRunner = (request: PaseoProviderRefreshRequest) => Promise<void>;

const DEFAULT_PASEO_REFRESH_TIMEOUT_MS = 15_000;
const OPENCODE_WORKSPACE_REFRESH_CONCURRENCY = 4;
const OPENCODE_WORKSPACE_REFRESH_LIMIT = 50;
const MACOS_PASEO_CLI_FALLBACK = "/Applications/Paseo.app/Contents/Resources/bin/paseo";
const PASEO_API_BY_CTX = new WeakMap<ModuleContext, PaseoApi>();

/** 记录 Paseo 宿主传入的已鉴权 PaseoApi，供刷新全部工作区与全局模型快照使用 */
export function rememberPaseoApi(ctx: ModuleContext, paseo: PaseoApi | undefined): void {
  if (typeof paseo?.providers?.refresh === "function") {
    PASEO_API_BY_CTX.set(ctx, paseo);
  }
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile()) return false;
    await fs.access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 仅按 PATH 与固定 macOS 应用包白名单路径解析 paseo 可执行文件，禁 shell 拼接 */
async function resolvePaseoCliBinary(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const pathEnv = env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter).filter((entry) => entry.trim().length > 0)) {
    const candidate = path.join(dir, "paseo");
    if (await isExecutableFile(candidate)) return candidate;
  }
  if (process.platform === "darwin" && (await isExecutableFile(MACOS_PASEO_CLI_FALLBACK))) {
    return MACOS_PASEO_CLI_FALLBACK;
  }
  return undefined;
}

/** 在给定截止时间与中止信号约束下执行单次异步任务，超时或中止静默返回 */
async function runWithBudget(
  work: () => Promise<void>,
  signal: AbortSignal,
  deadlineMs: number,
): Promise<void> {
  if (signal.aborted) return;
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      work().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, remainingMs);
        timer.unref?.();
        onAbort = () => resolve();
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/** 收集活跃工作区去重目录列表，用于显式按 cwd 强刷 OpenCode 工作区目录 */
async function collectActiveWorkspaceCwds(paseo: PaseoApi): Promise<string[]> {
  if (typeof paseo.workspaces?.list !== "function") return [];
  try {
    const res = await paseo.workspaces.list();
    const seen = new Set<string>();
    const cwds: string[] = [];
    for (const entry of res?.entries ?? []) {
      const dir = (entry.workspaceDirectory ?? entry.projectRootPath ?? "").trim();
      if (!dir || seen.has(dir)) continue;
      seen.add(dir);
      cwds.push(dir);
      if (cwds.length >= OPENCODE_WORKSPACE_REFRESH_LIMIT) break;
    }
    return cwds;
  } catch {
    return [];
  }
}

/**
 * 通过官方 PaseoApi 刷新全局与工作区模型目录：
 * - 先不传 cwd 触发全局刷新（命中 refreshAllTargets）
 * - 对 OpenCode 额外按活跃工作区 cwd 逐一显式强刷（命中 refreshSnapshotForCwd，确保 force=true 触发 paseo.bridge.refresh，绕过 Paseo v0.22.4 refreshAllTargets 对工作区走 warmUp 导致 force=false 的缺陷）
 */
async function refreshViaPaseoApi(paseo: PaseoApi, request: PaseoProviderRefreshRequest): Promise<void> {
  const deadlineMs = Date.now() + request.timeoutMs;
  await runWithBudget(
    async () => {
      await paseo.providers.refresh({ providers: [request.targetId] });
      if (request.targetId !== "opencode" || request.signal.aborted || Date.now() >= deadlineMs) return;
      const cwds = await collectActiveWorkspaceCwds(paseo);
      if (cwds.length === 0 || request.signal.aborted) return;
      let cursor = 0;
      const workerCount = Math.min(OPENCODE_WORKSPACE_REFRESH_CONCURRENCY, cwds.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (!request.signal.aborted && Date.now() < deadlineMs) {
            const index = cursor++;
            if (index >= cwds.length) return;
            const cwd = cwds[index];
            await paseo.providers.refresh({ cwd, providers: ["opencode"] }).catch(() => undefined);
          }
        }),
      );
    },
    request.signal,
    deadlineMs,
  );
}

/** 兜底：无宿主 PaseoApi 时通过本机 paseo CLI 触发全局诊断刷新 */
const cliFallbackRefreshRunner: PaseoProviderRefreshRunner = async (request) => {
  const binary = await resolvePaseoCliBinary(request.env);
  if (!binary || request.signal.aborted) return;
  await new Promise<void>((resolve) => {
    execFile(
      binary,
      ["provider", "diagnostic", request.targetId, "--json", "--home", request.paseoHome],
      {
        timeout: request.timeoutMs,
        maxBuffer: 256 * 1024,
        env: request.env,
        signal: request.signal,
        windowsHide: true,
      },
      () => resolve(), // 刷新属尽力而为的异步体验优化，失败/超时绝不阻塞配置同步主链路
    );
  });
};

interface TargetRefreshState {
  running: boolean;
  pending: boolean;
  controller?: AbortController;
}

class PaseoProviderRefreshCoordinator {
  private disposed = false;
  private readonly states = new Map<RefreshablePaseoProvider, TargetRefreshState>();

  constructor(private readonly ctx: ModuleContext) {
    ctx.lifecycle.register("providers.paseo-catalog-refresh", () => {
      this.disposed = true;
      for (const state of this.states.values()) {
        state.pending = false;
        state.controller?.abort();
      }
      this.states.clear();
    });
  }

  schedule(targetId: RefreshablePaseoProvider, runner: PaseoProviderRefreshRunner, timeoutMs: number): void {
    if (this.disposed) return;
    let state = this.states.get(targetId);
    if (!state) {
      state = { running: false, pending: false };
      this.states.set(targetId, state);
    }
    if (state.running) {
      // 同目标正在刷新时只合并标记为 pending，完成后补跑 1 次最新配置，杜绝子进程堆叠
      state.pending = true;
      return;
    }
    void this.runLoop(targetId, state, runner, timeoutMs);
  }

  private async runLoop(
    targetId: RefreshablePaseoProvider,
    state: TargetRefreshState,
    runner: PaseoProviderRefreshRunner,
    timeoutMs: number,
  ): Promise<void> {
    state.running = true;
    try {
      do {
        state.pending = false;
        if (this.disposed) break;
        const controller = new AbortController();
        state.controller = controller;
        try {
          await runner({
            targetId,
            paseoHome: this.ctx.paths.paseoHome(),
            signal: controller.signal,
            timeoutMs,
            env: this.ctx.paths.getEnv(),
          });
        } catch {
          // 刷新失败或被卸载中止不影响已落盘配置
        } finally {
          if (state.controller === controller) state.controller = undefined;
        }
      } while (state.pending && !this.disposed);
    } finally {
      state.running = false;
      state.controller = undefined;
    }
  }
}

const COORDINATORS_BY_CTX = new WeakMap<ModuleContext, PaseoProviderRefreshCoordinator>();

function isIsolatedSandboxContext(ctx: ModuleContext): boolean {
  if (ctx.fsOptions?.writableRootGuard !== undefined) return true;
  return path.resolve(ctx.paths.homeDir()) !== path.resolve(os.homedir());
}

/** 写完 Pi/OpenCode 配置后异步通知 Paseo 强制刷新该 provider 模型目录（优先官方 PaseoApi 刷新全工作区，单飞合并、非阻塞、沙箱零外呼） */
export function schedulePaseoProviderRefresh(
  ctx: ModuleContext,
  targetId: RefreshablePaseoProvider,
  options?: { runner?: PaseoProviderRefreshRunner; timeoutMs?: number; paseo?: PaseoApi },
): void {
  if (options?.paseo) rememberPaseoApi(ctx, options.paseo);
  const paseoApi = options?.paseo ?? PASEO_API_BY_CTX.get(ctx);
  if (!options?.runner && !paseoApi && isIsolatedSandboxContext(ctx)) return; // 隔离测试沙箱绝不外呼宿主机 Paseo CLI
  let coordinator = COORDINATORS_BY_CTX.get(ctx);
  if (!coordinator) {
    coordinator = new PaseoProviderRefreshCoordinator(ctx);
    COORDINATORS_BY_CTX.set(ctx, coordinator);
  }
  const runner: PaseoProviderRefreshRunner =
    options?.runner ??
    (async (request) => {
      const api = PASEO_API_BY_CTX.get(ctx);
      if (api) {
        await refreshViaPaseoApi(api, request);
        return;
      }
      if (!isIsolatedSandboxContext(ctx)) {
        await cliFallbackRefreshRunner(request);
      }
    });
  coordinator.schedule(targetId, runner, options?.timeoutMs ?? DEFAULT_PASEO_REFRESH_TIMEOUT_MS);
}

/** 仅刷新已由 PCC 接管的 Pi/OpenCode providers，复用预览锚点、快照、原子写与回滚；未接管工具零写盘 */
export async function syncTakenOverAgents(ctx: ModuleContext): Promise<void> {
  const activePort = ctx.getRuntimeStatus().activePort;
  if (activePort === null) return;
  const token = ctx.secrets.getGatewayToken();
  for (const targetId of ["pi", "opencode"] as const) {
    const adapter = ctx.adapters.get(targetId);
    if (!adapter) continue;
    const inspection = await adapter.inspect(activePort, token.epoch, token.token);
    if (inspection.dimensionStatuses.providers !== "taken_over") continue;
    const preview = await ctx.tx.previewTakeover(targetId, ["providers"]);
    if (!preview.allowed || !preview.planFingerprint) {
      ctx.emitEvent("target_changed", `${targetId}: 模型目录已变更，但自动同步预览失败，请重新接管`);
      continue;
    }
    if (preview.files.every((file) => file.hasChanges === false)) continue; // 仅改账号名称等无关保存不制造空事务与无意义快照
    const result = await ctx.tx.takeover({
      opId: `op-catalog-sync-${targetId}-${crypto.randomUUID()}`,
      targetId,
      dimensions: ["providers"],
      expectedFiles: preview.expectedFiles,
      planFingerprint: preview.planFingerprint,
    });
    if (result.status !== "committed") {
      const reason = result.status === "rejected" ? result.code : result.status;
      ctx.emitEvent("target_changed", `${targetId}: 模型目录已变更，但自动同步未完成（${reason}），请重新接管`);
    } else {
      schedulePaseoProviderRefresh(ctx, targetId); // 同步落盘后异步触发 Paseo 强制刷新该 provider 模型目录
    }
  }
}
