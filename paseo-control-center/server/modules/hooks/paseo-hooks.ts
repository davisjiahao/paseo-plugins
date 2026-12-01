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

export class PaseoHooksManager { // 管理 Paseo addHook 同步预注册分发器、内存规则门控与脱敏环状缓冲日志（修复 S13）
  private readonly ruleStates = new Map<string, boolean>(); // 当前进程内各规则启停态
  private readonly preRegisteredHandles = new Map<string, { unsubscribe: () => void; token: { active: boolean } }>(); // contribute 阶段同步预注册的 3 个 addHook 句柄表（修复 S13）
  private readonly executionCounts = new Map<string, number>(); // 每条规则累计执行次数（便于测试与诊断）
  private readonly logs: PaseoHookLogEntry[] = []; // FIFO 脱敏环状日志缓冲区
  private lastHydratedConfigVersion = -1; // 最近一次从 ConfigStore 同步规则时的配置版本号（支持重启后首事件零管理 RPC 即时水合）
  private disposed = false; // 插件关闭标记（防残留旧引用触发）

  constructor(private readonly ctx: ModuleContext) { // 构造期（contribute 同步阶段）初始化默认关闭态、同步预注册全部 3 个 addHook 分发器并绑定清理钩子（0 磁盘写入）
    for (const def of DEFAULT_PASEO_RULES) {
      this.ruleStates.set(def.ruleId, false); // 默认全部关闭（待 config.load() 后由规则表门控放行）
      this.executionCounts.set(def.ruleId, 0); // 初始计数 0
      const token = { active: true }; // 创建随管理器同生命周期的销毁守卫令牌
      const unsubscribe = this.registerSdkHook(def, token); // 在 contribute 阶段同步调用 ctx.server.addHook 预注册（修复 S13）
      this.preRegisteredHandles.set(def.ruleId, { unsubscribe, token }); // 保存注销句柄供 PluginCleanup 彻底释放
    }
    this.ctx.lifecycle.register("paseo-hooks-manager", () => { // PluginCleanup 销毁时 100% 注销全部预注册 addHook
      this.dispose();
    });
  }

  private ensureHydrated(): void { // 在 config.load() 完成或配置版本更新后从内存热缓存同步持久化开关（0 磁盘写、无需先打开管理页）
    if (this.disposed) return; // 已销毁直接跳过
    const currentVersion = this.ctx.config.getConfigVersion(); // 读取 ConfigStore 当前内存版本号
    if (this.lastHydratedConfigVersion === currentVersion) return; // 版本未变时幂等跳过
    this.lastHydratedConfigVersion = currentVersion; // 记录已水合版本
    const section = this.ctx.config.read<Partial<HooksConfigSection>>("hooks"); // 零 I/O 读取 hooks 分区
    const saved = Array.isArray(section?.paseoRules) ? section.paseoRules : []; // 提取已持久化规则列表
    for (const def of DEFAULT_PASEO_RULES) { // 先重置为默认关闭再叠加持久化配置
      this.ruleStates.set(def.ruleId, false);
    }
    for (const item of saved) { // 按持久化规则同步启用状态到内存门控表
      if (!item || typeof item.ruleId !== "string" || typeof item.enabled !== "boolean") continue;
      if (!this.ruleStates.has(item.ruleId)) continue;
      this.ruleStates.set(item.ruleId, item.enabled); // 仅更新内存门控表（addHook 已在 contribute 期同步就绪）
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

  private registerSdkHook(def: RuleDefinition, registrationToken: { active: boolean }): () => void { // 在 contribute 阶段按事件类型同步绑定 ctx.server.addHook 分发器
    const execute = async (payload: unknown): Promise<void> => { // 统一受控执行包装器（先等待启动异步配置水合完成，再复查卸载态与规则门控，修复 S13）
      if (this.disposed || !registrationToken.active) { // 已销毁或句柄已失效时严格 0 执行
        return;
      }
      if (this.ctx.waitForReady) { // 首次触发位于 contribute 返回至配置加载完成窗口内时，必须先等待启动配置水合完成（修复 S13）
        await this.ctx.waitForReady().catch(() => undefined); // 启动异常不抛出未捕获拒绝，交由后续门控裁决
      }
      if (this.disposed || !registrationToken.active) { // await 恢复后复查卸载/注销状态，严禁卸载后继续执行（修复 S13）
        return;
      }
      this.ensureHydrated(); // 冷启动重启后首个事件到达时即从内存 ConfigStore 水合启用态（不依赖管理 RPC，修复 S13）
      if (this.disposed || !registrationToken.active || this.ruleStates.get(def.ruleId) !== true) { // 规则未启用时严格 0 执行、0 日志
        return;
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
  > { // 切换指定规则内存门控态并持久化至 ConfigStore（不改变 contribute 阶段预注册句柄）
    this.ensureHydrated();
    if (this.disposed) {
      return { ok: false, code: "MODULE_DISPOSED", message: "Hooks 模块已停止，无法变更规则" };
    }
    const def = DEFAULT_PASEO_RULES.find((r) => r.ruleId === ruleId);
    if (!def) {
      return { ok: false, code: "RULE_NOT_FOUND", message: `未找到 Paseo 生命周期规则: ${ruleId}` };
    }

    this.ruleStates.set(ruleId, enabled); // 立即更新内存规则门控表（off 时立即阻断后续事件）
    const updateRes = await this.ctx.config.update<HooksConfigSection>("hooks", (prev) => { // 持久化到 ConfigStore "hooks" 分区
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
    this.lastHydratedConfigVersion = updateRes.configVersion; // 同步已水合版本号避免重复覆盖

    this.ctx.emitEvent("hooks_changed", `paseo_rule_toggled:${ruleId}:${enabled ? "on" : "off"}`); // 推送脱敏事件
    return { ok: true, ruleId, enabled }; // 返回最新启停状态
  }

  dispose(): void { // 销毁时彻底注销全部预注册 addHook 并阻断后续调用
    if (this.disposed) return;
    this.disposed = true;
    for (const [ruleId, handle] of [...this.preRegisteredHandles.entries()]) {
      handle.token.active = false; // 阻断任何残留 handler 引用
      this.preRegisteredHandles.delete(ruleId);
      try {
        handle.unsubscribe(); // 注销宿主监听
      } catch {
        // 清理阶段吞并单条异常确保其余句柄释放
      }
      this.ruleStates.set(ruleId, false); // 重置内存开关
    }
  }
}
