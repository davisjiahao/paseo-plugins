import path from "node:path";
import { DailyStore, readDailyConfig, type DailySessionRecord } from "./core/daily-store.ts";
import { readLocalMatters } from "./core/local.ts";
import type { AssistantScope, HostAgentSummary } from "../shared/identity.ts";
import type { SourceDiagnostic } from "../shared/projection.ts";
import { resolveDirectParentAgentId } from "../shared/resolve-parent-agent-id.ts";
import {
  SAFE_TARGET_ID_REGEX,
  SOURCE_CONTRACT_VERSION,
  type SourceMatterObservation,
} from "../shared/source-contract.ts";
import { readCoreScopeStatus } from "./core-adapter.ts";
import type { SourceBatchReadResult } from "./source-registry.ts";

interface CoreContext {
  home: string;
  scope: AssistantScope;
  agents: readonly HostAgentSummary[];
  hostSourceId: string;
  nowMs: number;
  staleTtlMs: number;
}

const LOCAL = "yuguang-local";
const DAILY = "yuguang-daily";

// 只用当前宿主可证实的状态。旧权限计数在审批结束后可能滞留，不能单独触发提醒。
function dailyStatus(rec: DailySessionRecord, agent: HostAgentSummary) {
  if (rec.archived || rec.closed || rec.stage === "archived" || rec.stage === "closed") return null;
  if (agent.pendingPermissions?.length || agent.pendingPermissionsCount ||
      (agent.requiresAttention && agent.attentionReason === "permission")) {
    return { label: "待你确认", working: false };
  }
  // 更新的宿主已完成提示可确认上轮续办已结束，不能再用旧的排队记录唤起。
  if (agent.status === "idle" && agent.attentionReason === "finished" &&
      Date.parse(agent.updatedAt ?? agent.lastActivityAt ?? "") > Date.parse(rec.updatedAt)) return null;
  switch (rec.stage) {
    case "running":
      if (agent.status !== "running" && agent.status !== "initializing") return null;
      // 宿主已进入新回合时，旧回合的 running 记录已失效，不得继续冒充当前办理或拖脏整源。
      if (rec.activeTurnId && agent.activeTurn?.turnId && agent.activeTurn.turnId !== rec.activeTurnId) {
        return null;
      }
      return { label: "办理中", working: true };
    case "resumed":
      return { label: "已排队续办", working: true };
    case "failed":
      return agent.status === "error" ? { label: "执行异常", working: false } : null;
    case "completed":
      return rec.work === true && rec.unfinished === true
        ? { label: rec.blocked ? "办理受阻" : "待继续办理", working: false } : null;
    case "canceled":
    case "awaiting_permission":
      return null;
    default:
      throw Error("未知办理阶段");
  }
}

export function withCoreObservations(batch: SourceBatchReadResult, ctx: CoreContext) {
  const { home, scope, nowMs, hostSourceId } = ctx;
  const host = batch.diagnostics.find(d => d.sourceId === hostSourceId && d.kind === "builtin_host");
  if (!host || (host.status !== "ready" && host.status !== "empty")) return batch;
  const status = readCoreScopeStatus(home, scope);
  if (status === "missing") return batch;
  const diagnostics = [...batch.diagnostics];
  const observations = [...batch.observations];
  const diagnostic = (
    sourceId: string, displayName: string, state: SourceDiagnostic["status"], itemCount = 0,
  ): SourceDiagnostic => ({
    sourceId, displayName, kind: "optional_provider",
    contractVersion: SOURCE_CONTRACT_VERSION, expectedContractVersion: SOURCE_CONTRACT_VERSION,
    status: state, stale: state === "stale", itemCount, observedAt: new Date(nowMs).toISOString(),
    reason: state === "unauthorized" ? "核心授权不匹配或已撤销" :
      state === "unavailable" ? "核心记录不可用" : state === "stale" ? "办理记录已过期" : null,
  });
  const denied = (state: "unauthorized" | "unavailable") => ({
    diagnostics: [...batch.diagnostics, diagnostic("yuguang-core", "余光核心", state)],
    observations: batch.observations,
  });
  if (status !== "matched") return denied(status);
  // 禁止声明式来源与本地核心重用事项轨道。
  if (batch.diagnostics.some(d => d.sourceId === LOCAL || d.sourceId === DAILY)) {
    return denied("unavailable");
  }

  // 从白名单字段重新构造公开观测。标题、原文、文件、回合 ID 和异常详情均不外传。
  const base = {
    authDomain: scope, stale: false, kind: "actionable", countsAsTodo: true,
    summary: "", roundKey: "current",
  } as const;
  try {
    const local = readLocalMatters(home).map<SourceMatterObservation>(item => {
      const done = item.status === "done";
      const due = !done && item.dueAt !== null && Date.parse(item.dueAt) <= nowMs;
      return {
        ...base, evidenceRefs: [], sourceId: LOCAL, matterId: item.id, actionKey: "local",
        // 同毫秒内完成的记录也必须压过旧待办，防止重放旧快照后重新告警。
        observedAt: item.updatedAt, sourceSeq: Date.parse(item.updatedAt) * 2 + Number(done),
        title: "本地事项", statusLabel: done ? "已完成" : due ? "已到期" : "待办",
        state: done ? "done" : due ? "waiting_decision" : "in_progress",
        priority: due ? "high" : "normal",
      };
    });
    observations.push(...local);
    diagnostics.push(diagnostic(LOCAL, "本地事项", local.length ? "ready" : "empty", local.length));
  } catch {
    diagnostics.push(diagnostic(LOCAL, "本地事项", "unavailable"));
  }

  try {
    const options = { dailyDir: path.join(home, "daily") };
    const config = readDailyConfig(options);
    if (!config.valid) throw Error("日常配置不可用");
    if (config.enabled) {
      const store = new DailyStore(options);
      if (store.isCorrupted()) throw Error("日常记录不可用");
      const sessions = store.getSnapshot().sessions;
      const daily: SourceMatterObservation[] = [];
      const hostMatters = batch.observations.filter(o => o.sourceId === hostSourceId);
      let expired = false;
      for (const agent of ctx.agents) {
        const id = agent.id;
        if (agent.hostId !== scope.hostId || agent.background || agent.status === "closed" ||
            agent.archivedAt || agent.metadata?.archived || agent.metadata?.internal ||
            agent.metadata?.["yuguang.ordinaryChat"] || resolveDirectParentAgentId(agent) ||
            agent.metadata?.parentAgentId || agent.metadata?.["paseo.parent-agent-id"] ||
            agent.labels?.parentAgentId || !Object.hasOwn(sessions, id)) continue;
        const matterId = `session:${id}`;
        const rec = sessions[id];
        if (!rec || rec.agentId !== id || !SAFE_TARGET_ID_REGEX.test(id) ||
            typeof rec.archived !== "boolean" || typeof rec.closed !== "boolean") {
          throw Error("日常会话记录无效");
        }
        if (rec.workspaceId && rec.workspaceId !== agent.workspaceId) continue;
        const status = dailyStatus(rec, agent);
        if (!status) continue;
        const ms = Date.parse(rec.updatedAt);
        // 宿主待审批和异常优先。已处理动作只压制旧记录，不能遮住后续新一轮办理。
        if (hostMatters.some(o => o.matterId === matterId &&
          (o.state !== "done" || !(ms > Date.parse(o.observedAt))))) continue;
        // 同回合长运行以宿主实时活跃时间校核鲜度；未证实同回合或宿主自身超时仍严格判过期。
        const hostActiveMs = rec.stage === "running" && rec.activeTurnId &&
          agent.activeTurn?.turnId === rec.activeTurnId
          ? Date.parse(agent.updatedAt ?? agent.lastActivityAt ?? "")
          : Number.NaN;
        const freshnessMs = Number.isFinite(hostActiveMs) && hostActiveMs >= ms && hostActiveMs <= nowMs
          ? hostActiveMs
          : ms;
        if (!Number.isFinite(ms) || ms < 0 || ms > nowMs ||
            (ctx.staleTtlMs >= 0 && nowMs - freshnessMs > ctx.staleTtlMs)) {
          expired = true;
          continue;
        }
        const { label, working } = status;
        daily.push({
          ...base, evidenceRefs: [], sourceId: DAILY, matterId, actionKey: "daily",
          observedAt: new Date(ms).toISOString(), sourceSeq: ms,
          title: "日常办理", statusLabel: label,
          state: working ? "in_progress" : "waiting_decision",
          priority: working ? "normal" : "high",
          openTarget: { kind: "agent_session", agentId: id },
        });
      }
      const state = expired ? "stale" : daily.length ? "ready" : "empty";
      diagnostics.push(diagnostic(DAILY, "日常办理", state, daily.length));
      observations.push(...daily);
    }
  } catch {
    diagnostics.push(diagnostic(DAILY, "日常办理", "unavailable"));
  }
  // CLI/宿主可在读盘期间撤权。只复核授权文件，不再重读业务账本。
  const current = readCoreScopeStatus(home, scope);
  return current === "matched" ? { diagnostics, observations }
    : denied(current === "unavailable" ? "unavailable" : "unauthorized");
}
