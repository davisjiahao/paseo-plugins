import {
  buildScopeKey,
  sanitizePublicText,
  type AssistantScope,
} from "../shared/identity.ts";
import type { SourceDiagnostic } from "../shared/projection.ts";
import {
  SOURCE_CONTRACT_VERSION,
  sanitizeDutyStatus,
  sanitizeOpenTarget,
  sourceReadResultSchema,
  type SourceAdapter,
  type SourceMatterObservation,
} from "../shared/source-contract.ts";

export interface SourceBatchReadResult {
  readonly diagnostics: readonly SourceDiagnostic[];
  readonly observations: readonly SourceMatterObservation[];
  readonly lateDroppedCount: number;
  /** R05 (S07): 本批次各来源注册实例代次映射，用于投影动作轨记忆按来源实例隔离。 */
  readonly sourceGenerations: Readonly<Record<string, number>>;
}

/**
 * 版本化来源适配器注册表与安全读取调度器。
 * 严格区分 not_installed / unavailable / stale / version_mismatch / unauthorized / empty / ready，
 * 并在异步回包后二次校验授权代次，彻底拦截撤权或换助手后的迟到结果。
 */
export class SourceAdapterRegistry {
  private readonly adapters = new Map<string, SourceAdapter>();
  private readonly expectedSources = new Map<string, string>();
  private readonly sourceGenerations = new Map<string, number>();

  /** 声明一个预期可选来源（未注册或卸载后将显式报告 not_installed，而非静默消失）。 */
  declareExpectedSource(sourceId: string, displayName?: string): void {
    const id = sourceId.trim();
    if (!id) return;
    this.expectedSources.set(id, displayName?.trim() || id);
  }

  /** 移除不再在宿主设置中声明的可选来源预期记录（保留运行时卸载的 not_installed 语义）。 */
  undeclareExpectedSource(sourceId: string): boolean {
    const id = sourceId.trim();
    if (!id) return false;
    return this.expectedSources.delete(id);
  }

  register(adapter: SourceAdapter): void {
    const id = adapter.sourceId.trim();
    if (!id) {
      throw new Error("来源适配器 sourceId 不能为空");
    }
    this.adapters.set(id, adapter);
    this.sourceGenerations.set(id, (this.sourceGenerations.get(id) ?? 0) + 1);
    this.expectedSources.set(id, adapter.displayName);
  }

  unregister(sourceId: string): boolean {
    const id = sourceId.trim();
    const removed = this.adapters.delete(id);
    if (removed) {
      this.sourceGenerations.set(id, (this.sourceGenerations.get(id) ?? 0) + 1);
    }
    return removed;
  }

  getSourceGeneration(sourceId: string): number {
    return this.sourceGenerations.get(sourceId.trim()) ?? 0;
  }

  listRegisteredIds(): readonly string[] {
    return [...this.adapters.keys()];
  }

  listDeclaredIds(): readonly string[] {
    return [...new Set([...this.expectedSources.keys(), ...this.adapters.keys()])];
  }

  private isRegistrationCurrent(
    sourceId: string,
    adapter: SourceAdapter,
    expectedGen: number,
  ): boolean {
    return (
      this.adapters.get(sourceId) === adapter &&
      (this.sourceGenerations.get(sourceId) ?? 0) === expectedGen
    );
  }

  async readAll(input: {
    readonly scope: AssistantScope;
    readonly nowMs: number;
    readonly getNowMs?: () => number;
    readonly staleTtlMs: number;
    readonly isScopeCurrent: (scope: AssistantScope) => boolean;
    readonly signal?: AbortSignal;
  }): Promise<SourceBatchReadResult> {
    const getNowMs = input.getNowMs ?? (() => input.nowMs);
    const expectedScopeKey = buildScopeKey(input.scope);
    const staged: Array<{
      readonly sourceId: string;
      readonly adapter: SourceAdapter | null;
      readonly regGen: number;
      readonly effectiveTtlMs?: number;
      readonly diagnostic: SourceDiagnostic;
      readonly observations: readonly SourceMatterObservation[];
    }> = [];
    let lateDroppedCount = 0;

    const allSourceIds = this.listDeclaredIds();

    for (const sourceId of allSourceIds) {
      const adapter = this.adapters.get(sourceId);
      const regGen = this.sourceGenerations.get(sourceId) ?? 0;
      if (!adapter) {
        staged.push({
          sourceId,
          adapter: null,
          regGen,
          diagnostic: {
            sourceId,
            displayName: this.expectedSources.get(sourceId) ?? sourceId,
            kind: "optional_provider",
            contractVersion: 0,
            expectedContractVersion: SOURCE_CONTRACT_VERSION,
            status: "not_installed",
            stale: false,
            itemCount: 0,
            observedAt: null,
            reason: "来源适配器未安装或已卸载。",
          },
          observations: [],
        });
        continue;
      }

      // 启动前授权代次守卫
      if (!input.isScopeCurrent(input.scope)) {
        staged.push({
          sourceId,
          adapter,
          regGen,
          diagnostic: {
            sourceId: adapter.sourceId,
            displayName: adapter.displayName,
            kind: adapter.kind,
            contractVersion: adapter.contractVersion,
            expectedContractVersion: SOURCE_CONTRACT_VERSION,
            status: "unauthorized",
            stale: false,
            itemCount: 0,
            observedAt: null,
            reason: "读取前授权已撤销或作用域已切换。",
          },
          observations: [],
        });
        continue;
      }

      // 契约版本预检：不兼容版本严禁调用或视作可信零值
      if (adapter.contractVersion !== SOURCE_CONTRACT_VERSION) {
        staged.push({
          sourceId,
          adapter,
          regGen,
          diagnostic: {
            sourceId: adapter.sourceId,
            displayName: adapter.displayName,
            kind: adapter.kind,
            contractVersion: adapter.contractVersion,
            expectedContractVersion: SOURCE_CONTRACT_VERSION,
            status: "version_mismatch",
            stale: false,
            itemCount: 0,
            observedAt: null,
            reason: `来源契约版本 v${adapter.contractVersion} 与受支持版本 v${SOURCE_CONTRACT_VERSION} 不兼容。`,
          },
          observations: [],
        });
        continue;
      }

      let rawResult: unknown;
      try {
        rawResult = await adapter.readSnapshot({
          scope: input.scope,
          nowMs: input.nowMs,
          staleTtlMs: input.staleTtlMs,
          signal: input.signal,
        });
      } catch (err) {
        if (!input.isScopeCurrent(input.scope)) {
          lateDroppedCount += 1;
          staged.push({
            sourceId,
            adapter,
            regGen,
            diagnostic: {
              sourceId: adapter.sourceId,
              displayName: adapter.displayName,
              kind: adapter.kind,
              contractVersion: adapter.contractVersion,
              expectedContractVersion: SOURCE_CONTRACT_VERSION,
              status: "unauthorized",
              stale: false,
              itemCount: 0,
              observedAt: null,
              reason: "异步读取期间发生撤权或切换，已丢弃迟到异常。",
            },
            observations: [],
          });
          continue;
        }
        if (!this.isRegistrationCurrent(sourceId, adapter, regGen)) {
          lateDroppedCount += 1;
          const stillRegistered = this.adapters.has(sourceId);
          staged.push({
            sourceId,
            adapter: null,
            regGen,
            diagnostic: {
              sourceId: adapter.sourceId,
              displayName: this.expectedSources.get(sourceId) ?? adapter.displayName,
              kind: adapter.kind,
              contractVersion: stillRegistered ? this.adapters.get(sourceId)!.contractVersion : 0,
              expectedContractVersion: SOURCE_CONTRACT_VERSION,
              status: stillRegistered ? "unavailable" : "not_installed",
              stale: false,
              itemCount: 0,
              observedAt: null,
              reason: stillRegistered
                ? "读取期间来源已重装替换，已丢弃旧实例异常。"
                : "读取期间来源已卸载，已丢弃旧实例异常。",
            },
            observations: [],
          });
          continue;
        }
        const msg = err instanceof Error ? err.message : String(err);
        staged.push({
          sourceId,
          adapter,
          regGen,
          diagnostic: {
            sourceId: adapter.sourceId,
            displayName: adapter.displayName,
            kind: adapter.kind,
            contractVersion: adapter.contractVersion,
            expectedContractVersion: SOURCE_CONTRACT_VERSION,
            status: "unavailable",
            stale: false,
            itemCount: 0,
            observedAt: null,
            reason: sanitizePublicText(msg, 200) || "来源读取失败",
          },
          observations: [],
        });
        continue;
      }

      // 异步返回后二次代次守卫：防止撤权/换助手后的迟到回包污染新状态
      if (!input.isScopeCurrent(input.scope)) {
        lateDroppedCount += 1;
        staged.push({
          sourceId,
          adapter,
          regGen,
          diagnostic: {
            sourceId: adapter.sourceId,
            displayName: adapter.displayName,
            kind: adapter.kind,
            contractVersion: adapter.contractVersion,
            expectedContractVersion: SOURCE_CONTRACT_VERSION,
            status: "unauthorized",
            stale: false,
            itemCount: 0,
            observedAt: null,
            reason: "异步回包晚于撤权或切换助手，已丢弃迟到结果。",
          },
          observations: [],
        });
        continue;
      }

      // S07: 来源卸载或同 ID 重装替换守卫
      if (!this.isRegistrationCurrent(sourceId, adapter, regGen)) {
        lateDroppedCount += 1;
        const stillRegistered = this.adapters.has(sourceId);
        staged.push({
          sourceId,
          adapter: null,
          regGen,
          diagnostic: {
            sourceId: adapter.sourceId,
            displayName: this.expectedSources.get(sourceId) ?? adapter.displayName,
            kind: adapter.kind,
            contractVersion: stillRegistered ? this.adapters.get(sourceId)!.contractVersion : 0,
            expectedContractVersion: SOURCE_CONTRACT_VERSION,
            status: stillRegistered ? "unavailable" : "not_installed",
            stale: false,
            itemCount: 0,
            observedAt: null,
            reason: stillRegistered
              ? "读取期间来源已重装替换，已丢弃旧实例数据。"
              : "读取期间来源已卸载，已丢弃旧实例数据。",
          },
          observations: [],
        });
        continue;
      }

      // A01: 先核验最小版本信封，再执行完整 v1 Schema 解析，避免 v2 结构变化被误归为 unavailable
      if (
        rawResult &&
        typeof rawResult === "object" &&
        "contractVersion" in rawResult &&
        typeof (rawResult as Record<string, unknown>).contractVersion === "number" &&
        (rawResult as Record<string, unknown>).contractVersion !== SOURCE_CONTRACT_VERSION
      ) {
        const rawObj = rawResult as Record<string, unknown>;
        const reportedVer = rawObj.contractVersion as number;
        const reportedAt =
          typeof rawObj.observedAt === "string"
            ? rawObj.observedAt
            : null;
        staged.push({
          sourceId,
          adapter,
          regGen,
          diagnostic: {
            sourceId: adapter.sourceId,
            displayName: adapter.displayName,
            kind: adapter.kind,
            contractVersion: reportedVer,
            expectedContractVersion: SOURCE_CONTRACT_VERSION,
            status: "version_mismatch",
            stale: false,
            itemCount: 0,
            observedAt: reportedAt,
            reason: `来源载荷版本 v${reportedVer} 与受支持版本 v${SOURCE_CONTRACT_VERSION} 不兼容。`,
          },
          observations: [],
        });
        continue;
      }

      const parsed = sourceReadResultSchema.safeParse(rawResult);
      if (!parsed.success) {
        staged.push({
          sourceId,
          adapter,
          regGen,
          diagnostic: {
            sourceId: adapter.sourceId,
            displayName: adapter.displayName,
            kind: adapter.kind,
            contractVersion: adapter.contractVersion,
            expectedContractVersion: SOURCE_CONTRACT_VERSION,
            status: "unavailable",
            stale: false,
            itemCount: 0,
            observedAt: null,
            reason: "来源返回结果未通过版本化 Schema 校验。",
          },
          observations: [],
        });
        continue;
      }

      const data = parsed.data;
      // QA-23A: 拒绝来源载荷或条目伪造/篡改 sourceId
      if (data.sourceId !== adapter.sourceId) {
        staged.push({
          sourceId,
          adapter,
          regGen,
          diagnostic: {
            sourceId: adapter.sourceId,
            displayName: adapter.displayName,
            kind: adapter.kind,
            contractVersion: data.contractVersion,
            expectedContractVersion: SOURCE_CONTRACT_VERSION,
            status: "unavailable",
            stale: false,
            itemCount: 0,
            observedAt: data.observedAt,
            reason: `来源载荷声明的 sourceId（${sanitizePublicText(data.sourceId, 64)}）与注册来源不匹配，已拒绝。`,
          },
          observations: [],
        });
        continue;
      }

      if (data.status !== "ready" && data.status !== "empty") {
        const cleanDefaultTarget = sanitizeOpenTarget(data.defaultOpenTarget);
        const rawDuty = sanitizeDutyStatus(data.duty);
        const degradedDuty = rawDuty
          ? {
              ...rawDuty,
              state: data.status === "stale" ? ("stale" as const) : ("unknown" as const),
              listening: false,
              verified: false,
            }
          : undefined;
        staged.push({
          sourceId,
          adapter,
          regGen,
          diagnostic: {
            sourceId: adapter.sourceId,
            displayName: adapter.displayName,
            kind: adapter.kind,
            contractVersion: data.contractVersion,
            expectedContractVersion: SOURCE_CONTRACT_VERSION,
            status: data.status,
            stale: data.status === "stale",
            itemCount: 0,
            observedAt: data.observedAt,
            reason: data.reason ? sanitizePublicText(data.reason, 200) : null,
            ...(degradedDuty ? { duty: degradedDuty } : {}),
            ...(cleanDefaultTarget ? { defaultOpenTarget: cleanDefaultTarget } : {}),
          },
          observations: [],
        });
        continue;
      }

      // A02: 以交付时刻复核 TTL 新鲜度，避免慢读取交付时已过期仍当成新鲜/可信零值
      const deliveryNowMs = getNowMs();
      const observedMs = Date.parse(data.observedAt);
      const effectiveTtlMs = data.ttlMs ?? input.staleTtlMs;
      const isStale =
        !Number.isFinite(observedMs) ||
        (effectiveTtlMs >= 0 && deliveryNowMs - observedMs > effectiveTtlMs);

      if (isStale) {
        const rawDuty = sanitizeDutyStatus(data.duty);
        const staleDuty = rawDuty
          ? { ...rawDuty, state: "stale" as const, listening: false, verified: false }
          : undefined;
        staged.push({
          sourceId,
          adapter,
          regGen,
          diagnostic: {
            sourceId: adapter.sourceId,
            displayName: adapter.displayName,
            kind: adapter.kind,
            contractVersion: data.contractVersion,
            expectedContractVersion: SOURCE_CONTRACT_VERSION,
            status: "stale",
            stale: true,
            itemCount: 0,
            observedAt: data.observedAt,
            reason: "来源快照超过新鲜度 TTL，拒绝将其视为当前最新状态或可信零值。",
            ...(staleDuty ? { duty: staleDuty } : {}),
          },
          observations: [],
        });
        continue;
      }

      // S12 + QA-23: 进入健康诊断前逐条复核 sourceId、authDomain 与条目级 stale，滤完绝不伪装健康空
      let spoofedEntry = false;
      let domainMismatchCount = 0;
      let staleEntryCount = 0;
      const acceptedObs: SourceMatterObservation[] = [];

      for (const obs of data.observations) {
        if (obs.sourceId !== adapter.sourceId) {
          spoofedEntry = true;
          break;
        }
        if (buildScopeKey(obs.authDomain) !== expectedScopeKey) {
          domainMismatchCount += 1;
          continue;
        }
        if (obs.stale) {
          staleEntryCount += 1;
          continue;
        }
        acceptedObs.push(obs);
      }

      if (spoofedEntry) {
        staged.push({
          sourceId,
          adapter,
          regGen,
          diagnostic: {
            sourceId: adapter.sourceId,
            displayName: adapter.displayName,
            kind: adapter.kind,
            contractVersion: data.contractVersion,
            expectedContractVersion: SOURCE_CONTRACT_VERSION,
            status: "unavailable",
            stale: false,
            itemCount: 0,
            observedAt: data.observedAt,
            reason: "来源条目伪造了其他来源的 sourceId，已整批拒绝。",
          },
          observations: [],
        });
        continue;
      }

      if (domainMismatchCount > 0 && acceptedObs.length === 0) {
        staged.push({
          sourceId,
          adapter,
          regGen,
          diagnostic: {
            sourceId: adapter.sourceId,
            displayName: adapter.displayName,
            kind: adapter.kind,
            contractVersion: data.contractVersion,
            expectedContractVersion: SOURCE_CONTRACT_VERSION,
            status: "unauthorized",
            stale: false,
            itemCount: 0,
            observedAt: data.observedAt,
            reason: "来源仅返回跨授权域或旧代次观测，已拦截且拒绝视为可信空状态。",
          },
          observations: [],
        });
        continue;
      }

      if (staleEntryCount > 0) {
        staged.push({
          sourceId,
          adapter,
          regGen,
          diagnostic: {
            sourceId: adapter.sourceId,
            displayName: adapter.displayName,
            kind: adapter.kind,
            contractVersion: data.contractVersion,
            expectedContractVersion: SOURCE_CONTRACT_VERSION,
            status: "stale",
            stale: true,
            itemCount: acceptedObs.length,
            observedAt: data.observedAt,
            reason: "来源包含已标记过期的条目，拒绝视为完全新鲜或可信零值。",
          },
          observations: acceptedObs,
        });
        continue;
      }

      const effectiveStatus = acceptedObs.length > 0 ? "ready" : "empty";
      const cleanDuty =
        domainMismatchCount > 0
          ? undefined
          : sanitizeDutyStatus(data.duty);
      const cleanDefaultTarget =
        domainMismatchCount > 0
          ? undefined
          : sanitizeOpenTarget(data.defaultOpenTarget);
      staged.push({
        sourceId,
        adapter,
        regGen,
        effectiveTtlMs,
        diagnostic: {
          sourceId: adapter.sourceId,
          displayName: adapter.displayName,
          kind: adapter.kind,
          contractVersion: data.contractVersion,
          expectedContractVersion: SOURCE_CONTRACT_VERSION,
          status: domainMismatchCount > 0 ? "unauthorized" : effectiveStatus,
          stale: false,
          itemCount: acceptedObs.length,
          observedAt: data.observedAt,
          reason:
            domainMismatchCount > 0
              ? "来源包含跨授权域观测，已过滤并标记授权降级。"
              : data.reason
                ? sanitizePublicText(data.reason, 200)
                : null,
          ...(cleanDuty ? { duty: cleanDuty } : {}),
          ...(cleanDefaultTarget ? { defaultOpenTarget: cleanDefaultTarget } : {}),
        },
        observations: acceptedObs,
      });
    }

    // S07 + A02 交付前批次终审：多来源并行/串行完成后再次核对每一来源注册代次与 TTL
    const finalNowMs = getNowMs();
    const diagnostics: SourceDiagnostic[] = [];
    const observations: SourceMatterObservation[] = [];
    const sourceGenerations: Record<string, number> = {};

    for (const item of staged) {
      if (item.adapter && !this.isRegistrationCurrent(item.sourceId, item.adapter, item.regGen)) {
        lateDroppedCount += 1;
        const stillRegistered = this.adapters.has(item.sourceId);
        diagnostics.push({
          ...item.diagnostic,
          contractVersion: stillRegistered ? this.adapters.get(item.sourceId)!.contractVersion : 0,
          status: stillRegistered ? "unavailable" : "not_installed",
          itemCount: 0,
          reason: stillRegistered
            ? "交付前检测到来源已重装替换，已丢弃旧实例数据。"
            : "交付前检测到来源已卸载，已丢弃旧实例数据。",
        });
        continue;
      }

      if (
        (item.diagnostic.status === "ready" || item.diagnostic.status === "empty") &&
        item.diagnostic.observedAt
      ) {
        const obsMs = Date.parse(item.diagnostic.observedAt);
        const ttlMs = item.effectiveTtlMs ?? input.staleTtlMs;
        if (!Number.isFinite(obsMs) || (ttlMs >= 0 && finalNowMs - obsMs > ttlMs)) {
          diagnostics.push({
            ...item.diagnostic,
            status: "stale",
            stale: true,
            itemCount: 0,
            reason: "交付前复核发现来源快照已超过新鲜度 TTL。",
            ...(item.diagnostic.duty
              ? {
                  duty: {
                    ...item.diagnostic.duty,
                    state: "stale",
                    listening: false,
                    verified: false,
                  },
                }
              : {}),
          });
          continue;
        }
      }

      sourceGenerations[item.sourceId] = item.regGen;
      diagnostics.push(item.diagnostic);
      for (const obs of item.observations) {
        observations.push(obs);
      }
    }

    return {
      diagnostics,
      observations,
      lateDroppedCount,
      sourceGenerations,
    };
  }
}
