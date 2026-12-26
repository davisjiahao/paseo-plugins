import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  createDailyRuntime,
  FIXED_READONLY_RESUME_PROMPT,
  type DailyRuntimeController,
} from "./core/daily-runtime.ts";
import { readOwned } from "./core/local.ts";
import { readDailyConfig } from "./core/daily-store.ts";
import type { YuguangSettings } from "../shared/contracts.ts";
import { YUGUANG_PLUGIN_ID, type AssistantScope } from "../shared/identity.ts";
import type { YuguangService } from "./yuguang-service.ts";

export function resolveCoreHome(): string {
  const home = os.homedir();
  const raw = process.env.PASEO_HOME?.trim() || "~/.paseo";
  const paseo = /^~(?:[\\/]|$)/.test(raw) ? path.join(home, raw.slice(2)) : path.resolve(raw);
  return paseo === path.join(home, ".paseo")
    ? path.join(home, ".yuguang")
    : path.join(paseo, "plugin-data", YUGUANG_PLUGIN_ID, "core");
}

// 迁移时显式钉选全部四项。不得用当前登录域或引擎默认值补齐缺项。
const field = (limit: number) => z.string().min(1).max(limit).regex(/^[^\x00-\x1f\x7f]+$/).refine((s) => s === s.trim());
const pinSchema = z.strictObject({
  version: z.literal(1),
  hostId: field(128),
  userScope: field(128),
  assistantId: field(160),
  engineId: field(64),
});
type Pin = z.infer<typeof pinSchema>;
type ScopeStatus = "matched" | "missing" | "unauthorized" | "unavailable";

function readPin(home: string): Pin | "missing" | "unavailable" {
  try {
    const file = path.join(home, "scope.json");
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return "missing";
    if (stat.size > 4096) return "unavailable";
    const raw = readOwned(file);
    if (!raw) return "missing";
    const parsed = pinSchema.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)));
    return parsed.success ? parsed.data : "unavailable";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unavailable";
  }
}

function matches(pin: Pin, scope: Pin | AssistantScope): boolean {
  return pin.hostId === scope.hostId && pin.userScope === scope.userScope &&
    pin.assistantId === scope.assistantId && pin.engineId === scope.engineId;
}

export function readCoreScopeStatus(home: string, scope: AssistantScope): ScopeStatus {
  const pin = readPin(home);
  if (typeof pin === "string") return pin;
  try {
    if (fs.lstatSync(path.join(home, "scope.revoked"), { throwIfNoEntry: false })) return "unauthorized";
    return matches(pin, scope) ? "matched" : "unauthorized";
  } catch {
    return "unavailable";
  }
}

type DailyContext = Parameters<DailyRuntimeController["onTurnAfter"]>[1];

// 不把整套 SDK 交给核心。并发会话只可复核快照，时间线和排队能力仅属于事件原会话。
function dailyContext(
  ctx: PluginHookContext, agentId: string, valid: () => boolean,
  canResume: () => boolean, invalidate: () => void, assistantId: string,
): DailyContext {
  const check = () => {
    if (ctx.signal?.aborted || !valid()) throw new Error("余光本轮授权已终止");
  };
  const agents = ctx.paseo.agents;
  return {
    signal: ctx.signal,
    paseo: {
      agents: {
        list: async (options) => {
          const collected = [];
          const requested = options.page as { readonly limit: number; readonly cursor?: string };
          const seen = new Set<string>(requested.cursor ? [requested.cursor] : []);
          let cursor = requested.cursor;
          let complete = false;
          for (let pageIndex = 0; pageIndex < 50; pageIndex += 1) {
            check();
            const page = await agents.list({ page: { limit: options.page.limit, ...(cursor ? { cursor } : {}) } });
            check();
            collected.push(...(page.entries ?? []));
            const info = (page as { pageInfo?: { hasMore?: boolean; nextCursor?: string | null } }).pageInfo;
            if (!info?.hasMore) {
              complete = true;
              break;
            }
            const next = info.nextCursor;
            if (!next || seen.has(next)) throw new Error("并发会话分页游标异常，拒绝续办");
            seen.add(next);
            cursor = next;
          }
          if (!complete) throw new Error("并发会话目录超过 50 页，拒绝续办");
          return { entries: collected, pageInfo: { hasMore: false, nextCursor: null } };
        },
        ref(id) {
          check();
          const ref = agents.ref(id);
          const refresh = () => {
            check();
            return ref.refresh();
          };
          if (id !== agentId) return { refresh };
          return {
            refresh,
            timeline: { refetch: (options) => {
              check();
              return ref.timeline.refetch(options);
            } },
            send: async (text, options) => {
              check();
              if (!canResume() || text !== FIXED_READONLY_RESUME_PROMPT || options?.activeTurnBehavior !== "queue" ||
                  !options.messageId) throw new Error("仅允许同代已观察回合的固定原会话只读续办");
              // 核心已读取一次完整并发目录；此处只定向复核主会话，避免重复全量读取。
              const live = await ctx.paseo.agents.ref(assistantId).refresh();
              check();
              if (!canResume() || !live?.agent || live.agent.archivedAt || live.agent.status === "closed") {
                invalidate();
                throw new Error("绑定主会话已归档、关闭或失联，授权已终止");
              }
              return ref.send(FIXED_READONLY_RESUME_PROMPT, {
                activeTurnBehavior: "queue", messageId: options.messageId,
              });
            },
          };
        },
      },
    },
  };
}

export function createCoreAdapter(home: string, service: YuguangService) {
  const pin = readPin(home);
  const marker = path.join(home, "scope.revoked");
  const dailyDir = path.join(home, "daily");
  let settings: YuguangSettings | undefined;
  let disposed = false;
  let canRestore = typeof pin === "object";
  let restoring: Promise<void> | undefined;
  let pendingChange = false;
  let revision = 0;
  let authorizedGeneration: number | undefined;
  let active: {
    runtime: DailyRuntimeController;
    valid: () => boolean;
    assistantId: string;
    turns: Set<string>;
  } | undefined;
  const draining = new Set<Promise<void>>();

  const stop = () => {
    if (!active) return;
    const task = active.runtime.dispose();
    active = undefined;
    draining.add(task);
    void task.finally(() => draining.delete(task));
  };

  function settingsMatch(): boolean {
    return typeof pin === "object" && settings?.enabled === true &&
      (!settings.hostId || settings.hostId === pin.hostId) &&
      settings.userScope === pin.userScope && settings.defaultEngineId === pin.engineId;
  }

  // 仅持久化本机迁移授权的撤销，不修改宿主设置、原始绑定或办理账本。
  function revokePin() {
    canRestore = false;
    if (service.getState().enabled) service.revokeAuthorization();
    stop();
    if (typeof pin !== "object") return;
    const current = readPin(home);
    if (typeof current !== "object" || !matches(pin, current)) return;
    if (!fs.lstatSync(marker, { throwIfNoEntry: false })) {
      fs.writeFileSync(marker, "", { mode: 0o600, flag: "wx", flush: true });
    }
  }

  function updateSettings(next?: YuguangSettings) {
    if (typeof pin !== "object") return;
    const previouslyEnabled = settings?.enabled === true;
    settings = next;
    if (previouslyEnabled && next && !settingsMatch()) revokePin();
    if (active && !active.valid()) stop();
  }

  // 首次有宿主上下文时复用绑定流程。单纯 enabled=true 永远不构成恢复凭据。
  async function prepare(initialized: Promise<void>) {
    if (restoring) {
      await restoring;
      if (!canRestore) return;
    }
    if (!canRestore || typeof pin !== "object") return;
    const started = revision;
    // 不让挂起的设置读取卡住宿主，也不允许超时后脱离事件偷偷恢复。
    let timeout: NodeJS.Timeout;
    const limit = new Promise<false>((resolve) => { timeout = setTimeout(() => resolve(false), 500); });
    restoring = Promise.race([initialized.then(() => true), limit]).then(async (ready) => {
      clearTimeout(timeout);
      if (!ready) return;
      if (!canRestore || started !== revision || disposed || !settingsMatch()) return;
      const before = service.getState();
      if (before.enabled || readCoreScopeStatus(home, { ...pin, authGeneration: before.authGeneration }) !== "matched") return;
      const { state } = await service.configureBinding({ ...pin, enabled: true });
      if (state.enabled) authorizedGeneration = state.authGeneration;
      if (disposed || started !== revision || !settingsMatch()) {
        if (state.enabled) revokePin();
        return;
      }
      if (state.enabled && (state.authGeneration !== before.authGeneration + 1 ||
          !state.trustedHostVerified || !state.identity.scope ||
           !matches(pin, state.identity.scope) || readCoreScopeStatus(home, state.identity.scope) !== "matched")) {
        revokePin();
      }
    }).catch(() => {
      // 瞬时宿主故障不升级为永久撤权；后续真实事件可重新核验本机迁移凭据。
    }).finally(() => {
      restoring = undefined;
    });
    return restoring;
  }

  function beginChange() {
    const started = ++revision;
    canRestore = false;
    authorizedGeneration = undefined;
    pendingChange = true;
    stop();
    return (explicitRebind = false) => {
      if (revision !== started || disposed) return;
      pendingChange = false;
      if (typeof pin !== "object") return;
      const state = service.getState();
      const scope = state.identity.scope;
      if (state.enabled) authorizedGeneration = state.authGeneration;
      if (!state.enabled || (scope && !matches(pin, scope))) {
        revokePin();
      } else if (explicitRebind && settingsMatch() && scope && state.trustedHostVerified &&
                 readCoreScopeStatus(home, scope) === "unauthorized") {
        const current = readPin(home);
        const stat = fs.lstatSync(marker, { throwIfNoEntry: false });
        if (typeof current === "object" && matches(current, scope) && stat?.isFile() && stat.size === 0) {
          fs.unlinkSync(marker);
        }
      }
    };
  }

  async function forEvent(
    ctx: PluginHookContext, agentId: string,
    event?: { hookName: "agent.turn.before" | "agent.turn.after"; turnId: string | null },
  ) {
    if (disposed || pendingChange || ctx.signal?.aborted || typeof pin !== "object" || !settingsMatch()) return;
    if (active && !active.valid()) stop();
    if (!active) {
      const state = service.getState();
      const scope = state.identity.scope;
      if (!scope || !matches(pin, scope) || !state.trustedHostVerified ||
          readCoreScopeStatus(home, scope) !== "matched") return;
      const started = revision;
      let invalid = false;
      const valid = () => {
        invalid ||= disposed || started !== revision || !settingsMatch() ||
          !service.getState().trustedHostVerified || !service.isToolScopeStillValid(scope, scope.assistantId) ||
          readCoreScopeStatus(home, scope) !== "matched";
        return !invalid;
      };
      if (!valid() || !readDailyConfig({ dailyDir }).enabled) return;
      active = {
        runtime: createDailyRuntime({ dailyDir, isAuthorized: valid }), valid,
        assistantId: scope.assistantId, turns: new Set(),
      };
    }
    const { runtime, valid, assistantId, turns } = active;
    try {
      const dir = await ctx.paseo.hosts.list();
      if (dir?.self?.serverId !== pin.hostId || ctx.signal?.aborted || !valid()) return;
      const assistant = await ctx.paseo.agents.ref(assistantId).refresh();
      if (ctx.signal?.aborted || !valid()) return;
      // hosts.list 只证明宿主在线；当前代次必须另证实绑定主会话仍存在且未归档。
      if (!assistant?.agent || assistant.agent.id !== pin.assistantId ||
          assistant.agent.archivedAt || assistant.agent.status === "closed") {
        revokePin();
        return;
      }
    } catch {
      return; // 当前事件的宿主或绑定主会话不可核验，拒绝访问时间线与账本。
    }
    const turnId = event?.turnId;
    const key = `${agentId}:${turnId ?? ""}`;
    if (event?.hookName === "agent.turn.before") {
      turns.add(key);
      if (turns.size > 200) turns.delete(turns.values().next().value!);
    } else if (event?.hookName === "agent.turn.after" && !turns.has(key)) return;
    const canResume = () => valid() && event?.hookName === "agent.turn.after" && turns.has(key);
    return {
      runtime,
      context: dailyContext(ctx, agentId, valid, canResume, revokePin, assistantId),
    };
  }

  return {
    updateSettings, prepare, forEvent, beginChange, revokePin,
    async dispose() {
      disposed = true;
      canRestore = false;
      const state = typeof pin === "object" ? service.getState() : undefined;
      if (state && authorizedGeneration !== undefined && (!state.enabled || state.authGeneration !== authorizedGeneration)) {
        revokePin();
      }
      stop();
      await Promise.allSettled(draining);
    },
  };
}
