import type { PluginHookPayload } from "@getpaseo/plugin/server"; // 引入 Paseo 0.18.1 强类型 Hook 载荷定义
import type { ModuleContext } from "../../core/module-context"; // 引入 T0 模块上下文
import type {
  HooksConfigSection,
  PaseoHookLogEntry,
  PaseoHookRuleView,
  SupportedPaseoHookEvent,
} from "./types"; // 引入 Paseo 生命周期规则与日志类型

// 改动原因：实现 Paseo 生命周期 Hooks 管理层 PaseoHooksManager（ctx.server.addHook 启停规则 + 脱敏环状缓冲日志 + PluginCleanup 彻底 unsubscribe）；业务背景：闭合 IMP-006 / TC-PCC-pcc-023 生命周期探针 off→on→off 0/1/0 与脱敏日志要求；影响范围：server/modules/hooks/

const MAX_RING_LOG_ENTRIES = 100; // 脱敏执行日志环状缓冲区容量上限

interface RuleDefinition { // 内置可启停生命周期规则定义
  ruleId: string; // 唯一规则标识
  event: SupportedPaseoHookEvent; // 对应 Paseo SDK addHook 事件名
  description: string; // 中文描述
}

const DEFAULT_PASEO_RULES: readonly RuleDefinition[] = [ // 内置 3 条可启停 Paseo 生命周期规则（默认全部关闭，零静默副作用）
  {
    ruleId: "pcc.probe.agent_create_after",
    event: "agent.create.after",
    description: "Agent 创建完成后记录脱敏审计日志探针（off→on→off 精确启停）",
  },
  {
    ruleId: "pcc.audit.agent_turn_after",
    event: "agent.turn.after",
    description: "Agent 回合完成后记录回合状态与耗时的脱敏审计日志",
  },
  {
    ruleId: "pcc.audit.workspace_create_after",
    event: "workspace.create.after",
    description: "工作区创建完成后记录工作区元数据的脱敏审计日志",
  },
];

function summarizePayload(event: SupportedPaseoHookEvent, payload: unknown): string { // 从生命周期事件载荷中安全提取非敏感摘要文本
  if (!payload || typeof payload !== "object") return `${event}:empty`; // 兜底空载荷
  const rec = payload as Record<string, unknown>;
  if (event === "agent.create.after") {
    const agent = (rec.agent ?? {}) as Record<string, unknown>;
    return `agent=${String(agent.id ?? "unknown")} provider=${String(agent.provider ?? "unknown")} title=${String(agent.title ?? "")} cwd=${String(agent.cwd ?? "")}`;
  }
  if (event === "agent.turn.after") {
    const agent = (rec.agent ?? {}) as Record<string, unknown>;
    const outcome = (rec.outcome ?? {}) as Record<string, unknown>;
    return `agent=${String(agent.id ?? "unknown")} turn=${String(rec.turnId ?? "null")} outcome=${String(outcome.kind ?? "unknown")}`;
  }
  const ws = (rec.workspace ?? {}) as Record<string, unknown>;
  return `workspace=${String(ws.id ?? "unknown")} name=${String(ws.name ?? "")} cwd=${String(ws.cwd ?? "")}`;
}

export class PaseoHooksManager { // 管理 Paseo addHook 规则注册、注销与脱敏环状缓冲日志
  private readonly ruleStates = new Map<string, boolean>(); // 当前进程内各规则启停态
  private readonly activeUnsubscribers = new Map<string, { unsubscribe: () => void; active: boolean }>(); // 已挂载 addHook 注销句柄表
  private readonly executionCounts = new Map<string, number>(); // 每条规则累计执行次数（便于测试与诊断）
  private readonly logs: PaseoHookLogEntry[] = []; // FIFO 脱敏环状日志缓冲区
  private hydratedFromConfig = false; // 是否已从 ConfigStore 懒同步持久化开关
  private disposed = false; // 插件关闭标记（防残留旧引用触发）

  constructor(private readonly ctx: ModuleContext) { // 初始化默认关闭态并向 lifecycle 注册释放钩子（构造期零写盘）
    for (const def of DEFAULT_PASEO_RULES) {
      this.ruleStates.set(def.ruleId, false); // 默认全部关闭
      this.executionCounts.set(def.ruleId, 0); // 初始计数 0
    }
    this.ctx.lifecycle.register("paseo-hooks-manager", () => { // PluginCleanup 销毁时 100% 注销所有 addHook
      this.dispose();
    });
  }

  private ensureHydrated(): void { // 在 config.load() 完成后按需同步持久化开关（不触发磁盘写）
    if (this.hydratedFromConfig || this.disposed) return;
    this.hydratedFromConfig = true;
    const section = this.ctx.config.read<Partial<HooksConfigSection>>("hooks");
    const saved = Array.isArray(section?.paseoRules) ? section.paseoRules : [];
    for (const item of saved) {
      if (!item || typeof item.ruleId !== "string" || typeof item.enabled !== "boolean") continue;
      if (!this.ruleStates.has(item.ruleId)) continue;
      this.applyRuntimeSubscription(item.ruleId, item.enabled); // 同步恢复真实 addHook 挂载状态
    }
  }

  private appendLog(entry: PaseoHookLogEntry): void { // 写入脱敏环状缓冲日志（超出上限淘汰最旧条目）
    const safeEntry: PaseoHookLogEntry = {
      ts: entry.ts,
      ruleId: entry.ruleId,
      event: entry.event,
      durationMs: Math.max(0, Math.round(entry.durationMs * 100) / 100),
      status: entry.status,
      ...(entry.detail !== undefined ? { detail: this.ctx.redactor.redactString(entry.detail) } : {}),
    };
    this.logs.push(safeEntry); // 追加最新脱敏日志
    if (this.logs.length > MAX_RING_LOG_ENTRIES) { // 维持固定环状缓冲上限
      this.logs.splice(0, this.logs.length - MAX_RING_LOG_ENTRIES);
    }
  }

  private registerSdkHook(def: RuleDefinition, registrationToken: { active: boolean }): () => void { // 按事件类型安全绑定 ctx.server.addHook
    const execute = async (payload: unknown): Promise<void> => { // 统一受控执行包装器（含双层停用/销毁守卫与耗时采集）
      if (this.disposed || !registrationToken.active || this.ruleStates.get(def.ruleId) !== true) {
        return; // 已关闭或已销毁时严格 0 执行
      }
      const startMs = this.ctx.clock.monotonicNow(); // 单调时钟记录起始时间
      try {
        const rawSummary = summarizePayload(def.event, payload); // 提取事件摘要
        const safeDetail = this.ctx.redactor.redactString(rawSummary); // 强制经 Redactor 脱敏
        this.executionCounts.set(def.ruleId, (this.executionCounts.get(def.ruleId) ?? 0) + 1); // 精确递增单次执行计数
        const durationMs = this.ctx.clock.monotonicNow() - startMs; // 计算耗时
        this.appendLog({
          ts: this.ctx.clock.isoNow(),
          ruleId: def.ruleId,
          event: def.event,
          durationMs,
          status: "ok",
          detail: safeDetail,
        });
      } catch (err) {
        const durationMs = this.ctx.clock.monotonicNow() - startMs;
        this.appendLog({
          ts: this.ctx.clock.isoNow(),
          ruleId: def.ruleId,
          event: def.event,
          durationMs,
          status: "error",
          detail: this.ctx.redactor.redactString((err as Error)?.message ?? String(err)),
        });
      }
    };

    if (def.event === "agent.create.after") { // 按精确字面量事件名调用 addHook 满足严格 TypeScript 泛型约束
      return this.ctx.server.addHook("agent.create.after", async (payload: PluginHookPayload<"agent.create.after">) => {
        await execute(payload);
      });
    }
    if (def.event === "agent.turn.after") {
      return this.ctx.server.addHook("agent.turn.after", async (payload: PluginHookPayload<"agent.turn.after">) => {
        await execute(payload);
      });
    }
    return this.ctx.server.addHook("workspace.create.after", async (payload: PluginHookPayload<"workspace.create.after">) => {
      await execute(payload);
    });
  }

  private applyRuntimeSubscription(ruleId: string, enabled: boolean): void { // 动态挂载或注销单条规则对应的 addHook 句柄（幂等防重复注册）
    const def = DEFAULT_PASEO_RULES.find((r) => r.ruleId === ruleId);
    if (!def) return;
    this.ruleStates.set(ruleId, enabled); // 同步内存开关状态

    const existing = this.activeUnsubscribers.get(ruleId);
    if (enabled) {
      if (existing && existing.active) return; // 已挂载时幂等跳过，避免单事件重复触发两次
      const token = { active: true }; // 创建本次挂载令牌
      const unsubscribe = this.registerSdkHook(def, token); // 真实调用 ctx.server.addHook
      this.activeUnsubscribers.set(ruleId, {
        unsubscribe,
        get active() {
          return token.active;
        },
        set active(v: boolean) {
          token.active = v;
        },
      });
    } else if (existing) {
      existing.active = false; // 立即阻断任何残留 handler 引用
      this.activeUnsubscribers.delete(ruleId); // 移出活跃表
      try {
        existing.unsubscribe(); // 真实调用宿主返回的 unsubscribe 注销函数
      } catch {
        // 忽略宿主侧重复注销异常
      }
    }
  }

  listRules(): PaseoHookRuleView[] { // 只读列出全部 Paseo 生命周期规则（零写盘）
    this.ensureHydrated();
    return DEFAULT_PASEO_RULES.map((def) => ({
      ruleId: def.ruleId,
      event: def.event,
      enabled: this.ruleStates.get(def.ruleId) === true,
      description: def.description,
    }));
  }

  getRecentLogs(): PaseoHookLogEntry[] { // 只读返回环状缓冲脱敏日志副本
    this.ensureHydrated();
    return this.logs.map((item) => ({ ...item }));
  }

  getExecutionCount(ruleId: string): number { // 查询单条规则累计执行次数
    return this.executionCounts.get(ruleId) ?? 0;
  }

  async toggleRule(ruleId: string, enabled: boolean): Promise<
    | { ok: true; ruleId: string; enabled: boolean }
    | { ok: false; code: string; message: string }
  > { // 切换指定规则启停态并持久化至 ConfigStore
    this.ensureHydrated();
    if (this.disposed) {
      return { ok: false, code: "MODULE_DISPOSED", message: "Hooks 模块已停止，无法变更规则" };
    }
    const def = DEFAULT_PASEO_RULES.find((r) => r.ruleId === ruleId);
    if (!def) {
      return { ok: false, code: "RULE_NOT_FOUND", message: `未找到 Paseo 生命周期规则: ${ruleId}` };
    }

    this.applyRuntimeSubscription(ruleId, enabled); // 先同步真实 addHook 挂载/注销
    await this.ctx.config.update<HooksConfigSection>("hooks", (prev) => { // 持久化到 ConfigStore "hooks" 分区
      const currentRules = Array.isArray(prev?.paseoRules) ? [...prev.paseoRules] : [];
      const idx = currentRules.findIndex((r) => r.ruleId === ruleId);
      if (idx >= 0) {
        currentRules[idx] = { ruleId, enabled };
      } else {
        currentRules.push({ ruleId, enabled });
      }
      return {
        paseoRules: currentRules,
        selfChecks: prev?.selfChecks ?? {},
      };
    });

    this.ctx.emitEvent("hooks_changed", `paseo_rule_toggled:${ruleId}:${enabled ? "on" : "off"}`); // 推送脱敏事件
    return { ok: true, ruleId, enabled }; // 返回最新启停状态
  }

  dispose(): void { // 销毁时彻底注销所有 addHook 并阻断后续调用
    if (this.disposed) return;
    this.disposed = true;
    for (const [ruleId, handle] of [...this.activeUnsubscribers.entries()]) {
      handle.active = false; // 阻断旧引用
      this.activeUnsubscribers.delete(ruleId);
      try {
        handle.unsubscribe(); // 注销宿主监听
      } catch {
        // 清理阶段吞并单条异常确保其余句柄释放
      }
      this.ruleStates.set(ruleId, false); // 重置内存开关
    }
  }
}
