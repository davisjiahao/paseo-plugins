import {
  DEFAULT_ENGINE_ID,
  YUGUANG_PLUGIN_ID,
  buildHandlerKey,
  buildScopeKey,
  sanitizePublicText,
  type AssistantBinding,
  type AssistantScope,
  type EngineDescriptor,
  type HostAgentSummary,
  type HostWorkspaceSummary,
  type ResolvedAssistantIdentity,
} from "../shared/identity.ts";
import {
  PROJECTION_CONTRACT_MINOR,
  PROJECTION_CONTRACT_VERSION,
  type SourceDiagnostic,
  type YuguangMatterProjection,
  type YuguangReadOnlySummary,
} from "../shared/projection.ts";
import type {
  DeclaredOptionalAuthDomain,
  DeclaredOptionalSourceConfig,
  OptionalSourceFeedMode,
  PublishSourceSnapshotInput,
  ToolAttachmentStatus,
  YuguangServiceState,
} from "../shared/contracts.ts";
import {
  DEFAULT_SOURCE_STALE_TTL_MS,
  SOURCE_CONTRACT_VERSION,
  type SourceAdapter,
} from "../shared/source-contract.ts";
import {
  buildValidatedPushedSnapshot,
  createRpcPushSourceAdapter,
  createSnapshotFileSourceAdapter,
  resolveControlledSourceFeedPaths,
  type ControlledSourceFeedPaths,
  type PushedSourceSnapshotEntry,
} from "./optional-source-feed.ts";
import {
  EngineRegistry,
  createAcpEngineAdapter,
  type AssistantEngineAdapter,
} from "./engine-registry.ts";
import {
  isEligibleAssistantAgent,
  resolveAssistantIdentity,
} from "./identity-resolver.ts";
import {
  PaseoSessionWatchSource,
  type HostDirectorySnapshot,
  type PaseoHookObservationEvent,
  type PaseoHostReader,
} from "./paseo-session-source.ts";
import {
  deriveReadOnlySummary,
  projectUnifiedMatters,
  type ActionTrackMemoryEntry,
} from "./projection-engine.ts";
import { withCoreObservations } from "./core-projection.ts";
import { SourceAdapterRegistry } from "./source-registry.ts";

export interface YuguangServiceOptions {
  readonly hostId?: string;
  readonly userScope?: string;
  readonly enabled?: boolean;
  readonly defaultEngineId?: string;
  readonly staleTtlMs?: number;
  readonly requireSettingsInit?: boolean;
  /** 可选受控数据根目录（用于隔离测试，严禁由用户设置传入任意路径）。 */
  readonly dataDir?: string;
  /** 由宿主入口指定的独立核心目录，不接受 RPC 或插件设置传入路径。 */
  readonly coreHome?: string;
  /** 可选受控快照目录（优先于 dataDir/source-feeds，用于隔离测试）。 */
  readonly sourceFeedDir?: string;
  readonly engineRegistry?: EngineRegistry;
  readonly sourceRegistry?: SourceAdapterRegistry;
  readonly sessionSource?: PaseoSessionWatchSource;
  readonly now?: () => number;
}

export interface YuguangQueryFilter {
  readonly hostId?: string;
  readonly userScope?: string;
  readonly assistantId?: string;
}

export interface SessionOpenRequestCheck {
  readonly agentId: string;
  readonly workspaceId?: string | null;
  readonly provider?: string;
  readonly cwd?: string;
  readonly background?: boolean;
  readonly purpose?: "interactive" | "history";
  readonly labels?: Readonly<Record<string, string>>;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** R09: 规范化序列化声明式来源配置，用于精准判断快照内容或版本是否实际发生变化。 */
function canonicalizeForFingerprint(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeForFingerprint(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeForFingerprint(v)}`).join(",")}}`;
}

function mergeExplicitAuthDomain(
  feedDomain?: DeclaredOptionalAuthDomain,
  obsDomain?: DeclaredOptionalAuthDomain,
): DeclaredOptionalAuthDomain | undefined {
  if (!feedDomain && !obsDomain) return undefined;
  return {
    ...(feedDomain ?? {}),
    ...(obsDomain ?? {}),
  };
}

function explicitDomainMatchesScope(
  explicit: DeclaredOptionalAuthDomain | undefined,
  scope: AssistantScope,
): boolean {
  if (!explicit) return true;
  if (explicit.hostId !== undefined && explicit.hostId !== scope.hostId) return false;
  if (explicit.userScope !== undefined && explicit.userScope !== scope.userScope) return false;
  if (explicit.assistantId !== undefined && explicit.assistantId !== scope.assistantId) return false;
  if (explicit.engineId !== undefined && explicit.engineId !== scope.engineId) return false;
  if (explicit.authGeneration !== undefined && explicit.authGeneration !== scope.authGeneration) {
    return false;
  }
  return true;
}

function applyExplicitAuthDomain(
  baseScope: AssistantScope,
  explicit?: DeclaredOptionalAuthDomain,
): AssistantScope {
  if (!explicit) return { ...baseScope };
  return {
    hostId: explicit.hostId ?? baseScope.hostId,
    userScope: explicit.userScope ?? baseScope.userScope,
    assistantId: explicit.assistantId ?? baseScope.assistantId,
    engineId: explicit.engineId ?? baseScope.engineId,
    authGeneration: explicit.authGeneration ?? baseScope.authGeneration,
  };
}

interface DeclaredOptionalSourceHandle {
  readonly adapter: SourceAdapter;
  readonly fingerprint: string;
  tryPinScope(scope: AssistantScope): void;
}

/**
 * R09 (S12/F07): 为声明式可选只读来源建立不可变的原始授权归属域。
 * - 支持在 readonlyFeed 或单条 observation 显式声明 authDomain
 * - 即使未显式填写 authDomain，也在快照首次被有效授权作用域摄入/绑定时永久锁定原始归属域
 * - 读取时只透传原始归属域给 SourceRegistry 校验，绝不用当前调用者的 context.scope 覆写
 */
function createDeclaredOptionalSourceAdapter(
  cfg: DeclaredOptionalSourceConfig,
  fingerprint: string,
): DeclaredOptionalSourceHandle {
  let pinnedScope: AssistantScope | null = null;

  const canPinForScope = (scope: AssistantScope): boolean => {
    const feed = cfg.readonlyFeed;
    if (!feed) return false;
    if (!explicitDomainMatchesScope(feed.authDomain, scope)) return false;
    if (feed.observations.length === 0) return true;
    return feed.observations.some((obs) =>
      explicitDomainMatchesScope(mergeExplicitAuthDomain(feed.authDomain, obs.authDomain), scope),
    );
  };

  const tryPinScope = (scope: AssistantScope): void => {
    if (pinnedScope !== null) return;
    if (!canPinForScope(scope)) return;
    pinnedScope = { ...scope };
  };

  const adapter: SourceAdapter = {
    sourceId: cfg.sourceId,
    displayName: cfg.displayName,
    contractVersion: cfg.contractVersion,
    kind: "optional_provider",
    readSnapshot: ({ scope }) => {
      if (!cfg.readonlyFeed) {
        return {
          sourceId: cfg.sourceId,
          contractVersion: cfg.contractVersion,
          status: "not_installed",
          observedAt: new Date().toISOString(),
          reason: "已声明可选来源但尚未接入只读数据源。",
          observations: [],
        };
      }
      const feed = cfg.readonlyFeed;
      tryPinScope(scope);

      // 空快照场景同样受原授权归属域约束，绝不跨助理/跨引擎伪装可信空
      if (feed.observations.length === 0) {
        const ownerBase = pinnedScope ?? scope;
        const effectiveFeedScope = applyExplicitAuthDomain(ownerBase, feed.authDomain);
        if (
          !explicitDomainMatchesScope(feed.authDomain, scope) ||
          buildScopeKey(effectiveFeedScope) !== buildScopeKey(scope)
        ) {
          return {
            sourceId: cfg.sourceId,
            contractVersion: feed.contractVersion,
            status: "unauthorized",
            observedAt: feed.observedAt,
            ...(feed.ttlMs !== undefined ? { ttlMs: feed.ttlMs } : {}),
            reason: "声明式可选来源归属于其他授权域，拒绝跨助理或跨引擎复用。",
            observations: [],
          };
        }
      }

      return {
        sourceId: cfg.sourceId,
        contractVersion: feed.contractVersion,
        status: feed.status,
        observedAt: feed.observedAt,
        ...(feed.ttlMs !== undefined ? { ttlMs: feed.ttlMs } : {}),
        ...(feed.reason !== undefined ? { reason: feed.reason } : {}),
        ...(feed.duty !== undefined ? { duty: feed.duty } : {}),
        ...(feed.defaultOpenTarget !== undefined
          ? { defaultOpenTarget: feed.defaultOpenTarget }
          : {}),
        observations: feed.observations.map((obs) => {
          const explicit = mergeExplicitAuthDomain(feed.authDomain, obs.authDomain);
          // 若已锁定原始归属域则只使用 pinnedScope；未锁定时必存在至少一处显式字段与当前 scope 冲突，透传后由 SourceRegistry 拦截为 unauthorized
          const ownerBase = pinnedScope ?? scope;
          return {
            ...obs,
            sourceId: cfg.sourceId,
            authDomain: applyExplicitAuthDomain(ownerBase, explicit),
          };
        }),
      };
    },
  };

  return { adapter, fingerprint, tryPinScope };
}

/**
 * 余光统一个人助理核心服务（仅本地只读，无主动投递与跨插件写副作用）。
 * 统一托管身份绑定、可信宿主/用户校验、授权代次、可替换引擎、版本化来源适配与单一事项投影入口。
 */
export class YuguangService {
  readonly engineRegistry: EngineRegistry;
  readonly sourceRegistry: SourceAdapterRegistry;
  readonly sessionSource: PaseoSessionWatchSource;

  private static readonly SETTINGS_READY_WAIT_MS = 50;

  // R04: 配置开关 settingsEnabled 与实际运行读授权 runtimeAuthorized 严格解耦
  private settingsEnabled: boolean;
  private runtimeAuthorized: boolean;
  // R11: 显式区分可信宿主设置初始化状态，绝不在未就绪或无效时退回构造默认值 "default"
  private settingsStatus: "pending" | "ready" | "invalid";
  private settingsError: string | null = null;
  // RD03-B4: 标记是否已至少成功应用过一次可信合法配置（冷启动或首次失败后的首次有效加载均不自动授读权）
  private hasLoadedTrustedSettings: boolean;
  // RD03-B4: 记录运行期最近一次被拒收的无效设置更新原因（脱敏，下次合法 applySettings 时清空）
  private lastRejectedSettingsError: string | null = null;
  private settingsInitPromise: Promise<void> | null = null;
  private hostId: string;
  private trustedHostId: string | null = null;
  private trustedHostVerified = false;
  // R06: 记录可信宿主身份读取失败原因，与已证实的 host_mismatch 严格区分
  private trustedHostError: string | null = null;
  private pinnedSettingsHostId: string | null = null;
  private userScope: string;
  private activeEngineId: string;
  private configuredDefaultEngineId: string;
  private staleTtlMs: number;
  private authGeneration = 0;
  // R03: 单调操作/撤销屏障，防止较早发起的绑定在撤权或新绑定完成后复活覆盖
  private authBarrierSeq = 0;
  // R01 (S03): 同代宿主快照读取单调请求序号与已提交序号守卫（发起时分配，迟到小序号一律丢弃）
  private hostSnapshotRequestSeq = 0;
  private committedHostSnapshotSeq = 0;
  private explicitBinding: AssistantBinding | null = null;
  private hostReader: PaseoHostReader | null = null;
  private cachedAgents: readonly HostAgentSummary[] = [];
  private cachedWorkspaces: readonly HostWorkspaceSummary[] = [];
  private hostSnapshotStatus: "uninitialized" | "ok" | "error" = "uninitialized";
  private hostSnapshotError: string | null = null;
  private lateDroppedCount = 0;
  private readonly now: () => number;
  private readonly coreHome?: string;
  private readonly summaryListeners = new Set<() => void>();
  private readonly trackMemoryByScope = new Map<string, ReadonlyMap<string, ActionTrackMemoryEntry>>();
  private readonly openedInteractiveSessions = new Map<
    string,
    { readonly toolAttached: boolean; readonly authGeneration: number | null }
  >();
  // R09: 按来源 ID 追踪已注册声明式来源句柄与内容指纹，仅在快照内容/版本实际变更时重设归属域
  private readonly declaredSettingsSources = new Map<string, DeclaredOptionalSourceHandle>();
  // v1.1 SPI: 受控快照目录、白名单 feedMode 与仅存内存的 RPC 推送快照缓存（撤权/换助手/移除源即清空）
  private readonly controlledFeedPaths: ControlledSourceFeedPaths;
  private readonly declaredSourceModes = new Map<string, OptionalSourceFeedMode>();
  private readonly declaredExpectedSettingsSourceIds = new Set<string>();
  private readonly pushedSnapshotsBySource = new Map<string, PushedSourceSnapshotEntry>();
  private bindingEpochStartedAtMs: number | null = null;
  // B2: 追踪最近一次有效自动主助手（protocol_primary）身份域（不含 authGeneration/boundAt）
  private lastAutoResolvedIdentityKey: string | null = null;

  constructor(options: YuguangServiceOptions = {}) {
    this.coreHome = options.coreHome;
    this.engineRegistry = options.engineRegistry ?? new EngineRegistry();
    this.sourceRegistry = options.sourceRegistry ?? new SourceAdapterRegistry();
    this.sessionSource = options.sessionSource ?? new PaseoSessionWatchSource();
    this.sourceRegistry.register(this.sessionSource);
    this.controlledFeedPaths = resolveControlledSourceFeedPaths({
      sourceFeedDir: options.sourceFeedDir,
      dataDir: options.dataDir,
    });

    this.settingsEnabled = options.enabled ?? false;
    this.runtimeAuthorized = options.enabled ?? false;
    this.settingsStatus = options.requireSettingsInit ? "pending" : "ready";
    this.hasLoadedTrustedSettings = !options.requireSettingsInit;
    this.hostId = options.hostId?.trim() || "unverified-host";
    this.userScope =
      options.userScope?.trim() || (options.requireSettingsInit ? "unverified-scope" : "default");
    this.activeEngineId =
      options.defaultEngineId?.trim() ||
      this.engineRegistry.getDefault().descriptor.engineId ||
      DEFAULT_ENGINE_ID;
    this.configuredDefaultEngineId = this.activeEngineId;
    this.staleTtlMs = options.staleTtlMs ?? DEFAULT_SOURCE_STALE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.bindingEpochStartedAtMs = this.runtimeAuthorized ? this.now() : null;
  }

  setHostReader(reader: PaseoHostReader | null): void {
    this.hostReader = reader;
    this.sessionSource.setHostReader(reader);
    if (!reader) {
      this.trustedHostVerified = false;
      this.trustedHostId = null;
      this.trustedHostError = null;
    }
  }

  registerEngine(adapter: AssistantEngineAdapter): void {
    this.engineRegistry.register(adapter);
  }

  /** R05 (S07): 卸载或替换来源时清理该来源在全部作用域下的动作轨序号记忆，防止同 ID 重装后沿用旧实例序号。 */
  private clearTrackMemoryForSource(sourceId: string): void {
    const id = sourceId.trim();
    if (!id || this.trackMemoryByScope.size === 0) return;
    const encodedToken = `::${encodeURIComponent(id)}::`;
    for (const [scopeKey, mem] of this.trackMemoryByScope.entries()) {
      let changed = false;
      const filtered = new Map<string, ActionTrackMemoryEntry>();
      for (const [k, v] of mem.entries()) {
        if (k.includes(encodedToken)) {
          changed = true;
        } else {
          filtered.set(k, v);
        }
      }
      if (changed) {
        if (filtered.size === 0) {
          this.trackMemoryByScope.delete(scopeKey);
        } else {
          this.trackMemoryByScope.set(scopeKey, filtered);
        }
      }
    }
  }

  registerOptionalSource(adapter: SourceAdapter): void {
    this.clearTrackMemoryForSource(adapter.sourceId);
    this.sourceRegistry.register(adapter);
    this.emitSummaryChanged();
  }

  unregisterOptionalSource(sourceId: string): boolean {
    this.clearTrackMemoryForSource(sourceId);
    const removed = this.sourceRegistry.unregister(sourceId);
    if (removed) {
      this.emitSummaryChanged();
    }
    return removed;
  }

  declareExpectedSource(sourceId: string, displayName?: string): void {
    this.sourceRegistry.declareExpectedSource(sourceId, displayName);
  }

  subscribeSummary(listener: () => void): () => void {
    this.summaryListeners.add(listener);
    return () => {
      this.summaryListeners.delete(listener);
    };
  }

  private emitSummaryChanged(): void {
    for (const listener of [...this.summaryListeners]) {
      listener();
    }
  }

  /** R11: 关联宿主初始 settings.read() Promise；在未就绪前不信任默认域。 */
  attachSettingsInitPromise(initPromise: Promise<void>): void {
    this.settingsInitPromise = initPromise;
    if (this.settingsStatus === "ready" && this.userScope === "unverified-scope") {
      this.settingsStatus = "pending";
    }
  }

  /** RD03-B4: 只读查询最近一次运行期被拒收的无效设置原因（脱敏）；下次合法 applySettings 时清空。 */
  getLastRejectedSettingsError(): string | null {
    return this.lastRejectedSettingsError;
  }

  /**
   * RD03-B4: 处理 subscribe 推送的无效设置更新。
   * - 启动阶段或当前非 ready（尚未加载过可信合法配置）：保持 R11 fail-closed（调用 markSettingsInvalid）。
   * - 运行阶段已 ready：拒收该次坏更新、记录脱敏原因，完整保留上次合法绑定、授权代次与缓存，零宿主读取。
   */
  handleInvalidSettingsUpdate(reason: string): "rejected" | "invalidated" {
    if (this.hasLoadedTrustedSettings && this.settingsStatus === "ready") {
      this.lastRejectedSettingsError =
        sanitizePublicText(reason, 180) || "宿主设置更新无效，已保留上次合法配置";
      return "rejected";
    }
    this.markSettingsInvalid(reason);
    return "invalidated";
  }

  /** R11 + RD03-B4: 标记宿主可信设置无效并立即 fail-closed 撤销运行授权（保留 settingsEnabled 原值防 E02B 回弹）。 */
  markSettingsInvalid(reason: string): void {
    this.settingsStatus = "invalid";
    this.settingsError = sanitizePublicText(reason, 180) || "宿主可信设置无效";
    // RD03-B4: 不覆写 settingsEnabled，避免撤权态经无效设置变为 false 后再被合法 enabled=true 误判为显式重开
    this.runtimeAuthorized = false;
    this.explicitBinding = null;
    this.bumpAuthGeneration();
    this.cachedAgents = [];
    this.cachedWorkspaces = [];
    this.hostSnapshotStatus = "uninitialized";
    this.hostSnapshotError = null;
    this.emitSummaryChanged();
  }

  /**
   * R11: 等待宿主可信设置初始化就绪；对挂起的 settings.read() 使用有界等待避免死锁，
   * 超时或失败一律 fail-closed 拒绝。
   */
  private async waitForSettingsReady(): Promise<boolean> {
    if (this.settingsStatus === "ready") return true;
    if (this.settingsStatus === "invalid") return false;
    if (!this.settingsInitPromise) return false;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.settingsInitPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, YuguangService.SETTINGS_READY_WAIT_MS);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    return (this.settingsStatus as "pending" | "ready" | "invalid") === "ready";
  }

  /** R04 + R11: 统一宿主读取门禁——仅当可信设置已就绪且具备运行读授权时允许访问宿主目录。 */
  private canReadHost(): boolean {
    return this.settingsStatus === "ready" && this.runtimeAuthorized;
  }

  private bumpAuthGeneration(): void {
    this.authGeneration += 1;
    this.authBarrierSeq += 1;
    this.hostSnapshotRequestSeq += 1;
    this.committedHostSnapshotSeq = this.hostSnapshotRequestSeq;
    this.bindingEpochStartedAtMs = this.now();
    this.lastAutoResolvedIdentityKey = null;
    this.pushedSnapshotsBySource.clear();
    this.sessionSource.clearScopeCache();
    this.trackMemoryByScope.clear();
  }

  private buildAutoIdentityKey(scope: AssistantScope): string {
    return [
      encodeURIComponent(scope.hostId),
      encodeURIComponent(scope.userScope),
      encodeURIComponent(scope.assistantId),
      encodeURIComponent(scope.engineId),
    ].join("::");
  }

  /** R09: 当存在有效 bound 作用域时，立即将尚未锁定归属域的声明式可选来源锁定到该原始作用域。 */
  private pinDeclaredSourcesToIdentity(identity: ResolvedAssistantIdentity): void {
    if (identity.status !== "bound" || !identity.scope) return;
    for (const handle of this.declaredSettingsSources.values()) {
      handle.tryPinScope(identity.scope);
    }
  }

  /** F01: 记录真实已打开交互式会话的工具挂载状态（绝不擅自 reload 打断用户会话）。 */
  recordInteractiveSessionOpen(
    agentId: string,
    toolAttached: boolean,
    authGeneration: number | null = null,
  ): void {
    const id = agentId.trim();
    if (!id) return;
    this.openedInteractiveSessions.set(id, { toolAttached, authGeneration });
  }

  private computeToolAttachmentStatus(identity: ResolvedAssistantIdentity): ToolAttachmentStatus {
    if (!this.canReadHost() || identity.status !== "bound" || !identity.scope) {
      return "not_opened";
    }
    const rec = this.openedInteractiveSessions.get(identity.scope.assistantId);
    if (!rec) return "not_opened";
    if (rec.toolAttached && rec.authGeneration === this.authGeneration) {
      return "attached";
    }
    return "pending_reopen";
  }

  /** F02 + R06: 通过可信宿主运行时的 hosts.list().self.serverId 验证当前宿主身份；接口缺失或传输离线统一报告 unavailable。 */
  private async ensureTrustedHostIdentity(): Promise<{
    readonly ok: boolean;
    readonly hostId: string | null;
    readonly reason: string | null;
  }> {
    if (!this.hostReader) {
      return { ok: true, hostId: this.hostId, reason: null };
    }
    if (!this.hostReader.resolveTrustedHostId) {
      this.trustedHostVerified = false;
      this.trustedHostId = null;
      this.trustedHostError = "缺少可信宿主身份接口（hosts.list().self.serverId），拒绝自证身份。";
      return {
        ok: false,
        hostId: null,
        reason: this.trustedHostError,
      };
    }
    try {
      const serverId = (await this.hostReader.resolveTrustedHostId()).trim();
      if (!serverId) {
        this.trustedHostVerified = false;
        this.trustedHostId = null;
        this.trustedHostError = "宿主返回空 serverId，拒绝建立可信作用域。";
        return {
          ok: false,
          hostId: null,
          reason: this.trustedHostError,
        };
      }
      this.trustedHostId = serverId;
      this.trustedHostVerified = true;
      this.trustedHostError = null;
      this.hostId = serverId;
      return { ok: true, hostId: serverId, reason: null };
    } catch (err) {
      this.trustedHostVerified = false;
      this.trustedHostId = null;
      const msg = err instanceof Error ? err.message : String(err);
      this.trustedHostError = `无法校验可信宿主身份：${sanitizePublicText(msg, 120)}`;
      return {
        ok: false,
        hostId: null,
        reason: this.trustedHostError,
      };
    }
  }

  private resolveCurrentIdentity(
    snapshot?: HostDirectorySnapshot,
  ): ResolvedAssistantIdentity {
    // S06/R04/R11: 未就绪、停用或撤权状态绝不解析出有效绑定身份
    if (!this.canReadHost()) {
      return {
        status: "unbound",
        bindingSource: "none",
        scope: null,
        binding: null,
        engine: null,
        reason:
          this.settingsStatus !== "ready"
            ? "宿主可信设置尚未就绪或无效，拒绝建立有效身份。"
            : "插件默认停用或已撤权，未建立有效身份。",
        candidateAgentIds: [],
      };
    }

    // R06 (S08): 尚未拿到可信宿主身份（hosts.list 离线/缺失）属读取不可用（unavailable），绝不误报已证实的 host_mismatch
    if (this.hostReader && !this.trustedHostVerified) {
      return {
        status: "unavailable",
        bindingSource: "none",
        scope: null,
        binding: null,
        engine: null,
        reason:
          this.trustedHostError ??
          "尚未验证当前宿主可信身份（hosts.list().self.serverId），宿主身份暂不可用。",
        candidateAgentIds: [],
      };
    }

    if (this.pinnedSettingsHostId && this.pinnedSettingsHostId !== this.hostId) {
      return {
        status: "host_mismatch",
        bindingSource: "none",
        scope: null,
        binding: null,
        engine: null,
        reason: `宿主设置钉选的 hostId（${this.pinnedSettingsHostId}）与当前可信宿主（${this.hostId}）不一致。`,
        candidateAgentIds: [],
      };
    }

    // R06 (S08): 宿主目录读取离线/报错/缺失只读方法时，明确报 unavailable，绝不沿用旧缓存伪造 bound 或误报 invalid_binding
    if (!snapshot && this.hostReader && this.hostSnapshotStatus === "error") {
      return {
        status: "unavailable",
        bindingSource: "none",
        scope: null,
        binding: null,
        engine: null,
        reason: `宿主目录暂不可用（${this.hostSnapshotError ?? "读取失败"}），无法核验个人助理绑定状态。`,
        candidateAgentIds: [],
      };
    }

    return resolveAssistantIdentity({
      currentHostId: this.hostId,
      userScope: this.userScope,
      authGeneration: this.authGeneration,
      activeEngineId: this.activeEngineId,
      explicitBinding: this.explicitBinding,
      allowAutoProtocolPrimary: this.runtimeAuthorized,
      agents: snapshot ? snapshot.agents : this.cachedAgents,
      workspaces: snapshot ? snapshot.workspaces : this.cachedWorkspaces,
      engineRegistry: this.engineRegistry,
      nowIso: new Date(this.now()).toISOString(),
    });
  }

  private isScopeCurrent(scope: AssistantScope, snapshot?: HostDirectorySnapshot): boolean {
    if (!this.canReadHost()) return false;
    if (scope.authGeneration !== this.authGeneration) return false;
    const identity = this.resolveCurrentIdentity(snapshot);
    if (identity.status !== "bound" || !identity.scope) return false;
    return buildScopeKey(identity.scope) === buildScopeKey(scope);
  }

  /**
   * 仅当操作发起时的 authGeneration、单调请求序号与运行读授权仍有效时才读取并提交缓存（R01/S03/S04/S05/S06/S08）。
   */
  private async fetchHostSnapshotGuarded(
    expectedGen: number,
  ): Promise<
    | {
        readonly kind: "ok";
        readonly snapshot: HostDirectorySnapshot;
        readonly requestSeq: number;
        readonly effectiveGen: number;
      }
    | { readonly kind: "stale_gen" }
    | { readonly kind: "stale_seq" }
    | { readonly kind: "error"; readonly reason: string }
  > {
    if (!this.canReadHost() || this.authGeneration !== expectedGen) {
      return { kind: "stale_gen" };
    }
    // R01 (S03): 在发起异步读取之前分配单调请求序号，保证先发起的慢查询无法覆盖后发起已提交的新状态
    const requestSeq = ++this.hostSnapshotRequestSeq;
    if (!this.hostReader) {
      this.committedHostSnapshotSeq = Math.max(this.committedHostSnapshotSeq, requestSeq);
      return {
        kind: "ok",
        snapshot: { agents: this.cachedAgents, workspaces: this.cachedWorkspaces, requestSeq },
        requestSeq,
        effectiveGen: expectedGen,
      };
    }
    try {
      const [agents, workspaces] = await Promise.all([
        this.hostReader.listAgents(),
        this.hostReader.listWorkspaces(),
      ]);
      if (this.authGeneration !== expectedGen || !this.canReadHost()) {
        return { kind: "stale_gen" };
      }
      if (requestSeq < this.committedHostSnapshotSeq) {
        return { kind: "stale_seq" };
      }
      this.committedHostSnapshotSeq = requestSeq;
      this.cachedAgents = agents;
      this.cachedWorkspaces = workspaces;
      this.hostSnapshotStatus = "ok";
      this.hostSnapshotError = null;

      let effectiveGen = expectedGen;
      let effectiveRequestSeq = requestSeq;

      // B2: 自动主助手（protocol_primary）在最新有效宿主目录提交时比对前后身份域（排除 boundAt）；
      // 确认切换或失绑后复用授权代次更新、清缓存、刷新绑定纪元并通知旧订阅结束
      if (!this.explicitBinding) {
        const nextIdentity = this.resolveCurrentIdentity({ agents, workspaces, requestSeq });
        const nextAutoKey =
          nextIdentity.status === "bound" &&
          nextIdentity.bindingSource === "protocol_primary" &&
          nextIdentity.scope
            ? this.buildAutoIdentityKey(nextIdentity.scope)
            : null;
        if (
          this.lastAutoResolvedIdentityKey !== null &&
          this.lastAutoResolvedIdentityKey !== nextAutoKey
        ) {
          this.bumpAuthGeneration();
          effectiveGen = this.authGeneration;
          effectiveRequestSeq = this.committedHostSnapshotSeq;
          this.lastAutoResolvedIdentityKey = nextAutoKey;
          if (nextAutoKey !== null) {
            this.pinDeclaredSourcesToIdentity(
              this.resolveCurrentIdentity({
                agents,
                workspaces,
                requestSeq: effectiveRequestSeq,
              }),
            );
          }
          this.emitSummaryChanged();
        } else if (this.lastAutoResolvedIdentityKey === null && nextAutoKey !== null) {
          this.lastAutoResolvedIdentityKey = nextAutoKey;
          this.pinDeclaredSourcesToIdentity(nextIdentity);
        }
      }

      return {
        kind: "ok",
        snapshot: { agents, workspaces, requestSeq: effectiveRequestSeq },
        requestSeq: effectiveRequestSeq,
        effectiveGen,
      };
    } catch (err) {
      if (this.authGeneration !== expectedGen || !this.canReadHost()) {
        return { kind: "stale_gen" };
      }
      if (requestSeq < this.committedHostSnapshotSeq) {
        return { kind: "stale_seq" };
      }
      const msg = sanitizePublicText(err instanceof Error ? err.message : String(err), 180) || "宿主目录读取失败";
      this.committedHostSnapshotSeq = requestSeq;
      // R06: 目录读取失败时清空旧缓存并显式记录 error，严禁沿用旧缓存伪造成功
      this.cachedAgents = [];
      this.cachedWorkspaces = [];
      this.hostSnapshotStatus = "error";
      this.hostSnapshotError = msg;
      return { kind: "error", reason: msg };
    }
  }

  /**
   * S02/QA-08 + F04: 仅在身份完整通过资格校验为 bound 且请求自身符合交互式非后台准入边界时，
   * 返回应绑定到工具实例的完整 AssistantScope；绝不回退裸比对 explicitBinding.assistantId！
   */
  resolveBoundToolScope(request: SessionOpenRequestCheck): AssistantScope | null {
    if (!this.canReadHost()) return null;
    if (request.background === true) return null;
    if (request.purpose && request.purpose !== "interactive") return null;
    const id = request.agentId.trim();
    if (!id) return null;

    const identity = this.resolveCurrentIdentity();
    if (identity.status !== "bound" || !identity.scope) {
      return null;
    }
    if (identity.scope.assistantId !== id) {
      return null;
    }

    // 复核当前打开请求的实时字段，防止旧快照尚未更新时给已漂移成 Lead/RD/Bot 的会话挂工具
    const ws = request.workspaceId
      ? this.cachedWorkspaces.find((w) => w.id === request.workspaceId && w.hostId === this.hostId)
      : undefined;
    const syntheticAgent: HostAgentSummary = {
      id,
      hostId: this.hostId,
      workspaceId: request.workspaceId ?? null,
      provider: request.provider?.trim() || identity.binding?.provider || "unknown",
      status: "idle",
      cwd: request.cwd,
      background: request.background,
      labels: request.labels ? { ...request.labels } : undefined,
      metadata: request.metadata ? { ...request.metadata } : undefined,
    };
    if (!isEligibleAssistantAgent(syntheticAgent, ws, this.engineRegistry, identity.scope.engineId)) {
      return null;
    }

    return { ...identity.scope };
  }

  /** 兼容保留的布尔查询接口：严格等同于完整校验通过的 bound 状态，绝不绕过资格门禁（S02）。 */
  isBoundAssistantSession(agentId: string): boolean {
    if (!this.canReadHost()) return false;
    const id = agentId.trim();
    if (!id) return false;
    const identity = this.resolveCurrentIdentity();
    return identity.status === "bound" && identity.scope !== null && identity.scope.assistantId === id;
  }

  /** F04: 工具执行前复核挂载时捕获的完整作用域是否仍然有效（防旧工具跨同 ID 重绑越域）。 */
  isToolScopeStillValid(mountedScope: AssistantScope, runtimeAgentId: string): boolean {
    if (!this.canReadHost()) return false;
    if (mountedScope.assistantId !== runtimeAgentId.trim()) return false;
    if (mountedScope.authGeneration !== this.authGeneration) return false;
    if (mountedScope.hostId !== this.hostId) return false;
    if (mountedScope.userScope !== this.userScope) return false;
    if (mountedScope.engineId !== this.activeEngineId) return false;
    return this.isScopeCurrent(mountedScope);
  }

  observeHook(event: PaseoHookObservationEvent): void {
    if (!this.canReadHost()) return;
    if (event.hostId !== this.hostId) return;
    const identity = this.resolveCurrentIdentity();
    if (identity.status !== "bound" || !identity.scope) return;
    this.sessionSource.observeHook(event, buildScopeKey(identity.scope));
    this.emitSummaryChanged();
  }

  applySettings(
    settings: {
      readonly enabled: boolean;
      readonly hostId?: string;
      readonly userScope: string;
      readonly defaultEngineId: string;
      readonly staleTtlMs: number;
      readonly engines?: readonly EngineDescriptor[];
      readonly optionalSources?: readonly DeclaredOptionalSourceConfig[];
    },
    options?: { readonly fromStartupRead?: boolean },
  ): void {
    const prevUserScope = this.userScope;
    const prevSettingsEnabled = this.settingsEnabled;
    const prevRuntimeAuthorized = this.runtimeAuthorized;
    const prevPinnedHost = this.pinnedSettingsHostId;
    const prevActiveEngineId = this.activeEngineId;
    const prevHasLoadedTrustedSettings = this.hasLoadedTrustedSettings;

    this.settingsStatus = "ready";
    this.settingsError = null;
    this.lastRejectedSettingsError = null;
    this.hasLoadedTrustedSettings = true;
    this.pinnedSettingsHostId = settings.hostId?.trim() || null;
    if (!this.trustedHostVerified && this.pinnedSettingsHostId) {
      this.hostId = this.pinnedSettingsHostId;
    }
    this.userScope = settings.userScope.trim() || "default";
    this.staleTtlMs = settings.staleTtlMs;

    // F06: 同步宿主可信设置中声明的兼容引擎适配器（纯描述符，禁止脚本执行）
    for (const desc of settings.engines ?? []) {
      try {
        this.engineRegistry.register(createAcpEngineAdapter(desc));
      } catch {
        // 忽略非法条目
      }
    }

    const prevDefaultEngineId = this.configuredDefaultEngineId;
    this.configuredDefaultEngineId = settings.defaultEngineId;
    if (
      this.engineRegistry.get(settings.defaultEngineId) &&
      (!this.explicitBinding || prevDefaultEngineId !== settings.defaultEngineId)
    ) {
      this.activeEngineId = settings.defaultEngineId;
    }
    if (this.explicitBinding && prevActiveEngineId !== this.activeEngineId) {
      this.explicitBinding = {
        ...this.explicitBinding,
        engineId: this.activeEngineId,
        handlerKey: buildHandlerKey({
          engineId: this.activeEngineId,
          provider: this.explicitBinding.provider,
        }),
      };
    }

    this.settingsEnabled = settings.enabled;
    // R04 (S06/F05) + RD03-B4: 仅当关闭设置时撤权，或非首次有效加载且发生真实的 enabled: false -> true 显式重开时恢复运行读授权；
    // 冷启动 enabled=true、启动失败后的首次有效加载、以及保持 enabled=true 仅调整普通参数均绝不恢复读授权
    const isInitialValidLoad = Boolean(options?.fromStartupRead) || !prevHasLoadedTrustedSettings;
    if (!settings.enabled) {
      this.runtimeAuthorized = false;
    } else if (!isInitialValidLoad && !prevSettingsEnabled) {
      this.runtimeAuthorized = true;
    }

    // R12 (F04): 实际引擎变化 (activeEngineId) 必须递增授权代次、清缓存并关闭旧订阅，防止 A->B->A 旧工具复活
    const engineChanged = prevActiveEngineId !== this.activeEngineId;
    const scopeChanged =
      prevRuntimeAuthorized !== this.runtimeAuthorized ||
      engineChanged ||
      ((prevRuntimeAuthorized || this.runtimeAuthorized) &&
        (prevUserScope !== this.userScope || prevPinnedHost !== this.pinnedSettingsHostId));

    if (scopeChanged) {
      this.bumpAuthGeneration();
    }

    // F07 + R09 (S12) + v1.1 SPI: 同步宿主可信设置中声明的版本化只读可选来源（inline / snapshot_file / rpc_push）；
    // 仅在来源快照内容/模式/版本实际变更时才重建适配器并重设归属域，切引擎/改其他参数绝不抹除旧快照的原始归属域
    const nextDeclaredIds = new Set<string>();
    for (const srcCfg of settings.optionalSources ?? []) {
      if (srcCfg.sourceId === this.sessionSource.sourceId) continue;
      nextDeclaredIds.add(srcCfg.sourceId);
      this.declaredExpectedSettingsSourceIds.add(srcCfg.sourceId);
      const feedMode: OptionalSourceFeedMode = srcCfg.feedMode ?? "inline";
      this.sourceRegistry.declareExpectedSource(srcCfg.sourceId, srcCfg.displayName);
      if (!srcCfg.enabled) {
        this.clearTrackMemoryForSource(srcCfg.sourceId);
        this.sourceRegistry.unregister(srcCfg.sourceId);
        this.declaredSettingsSources.delete(srcCfg.sourceId);
        this.declaredSourceModes.delete(srcCfg.sourceId);
        this.pushedSnapshotsBySource.delete(srcCfg.sourceId);
      } else if (feedMode === "snapshot_file" || feedMode === "rpc_push") {
        this.declaredSourceModes.set(srcCfg.sourceId, feedMode);
        const fingerprint = canonicalizeForFingerprint({
          sourceId: srcCfg.sourceId,
          displayName: srcCfg.displayName,
          contractVersion: srcCfg.contractVersion,
          enabled: srcCfg.enabled,
          feedMode,
        });
        const existing = this.declaredSettingsSources.get(srcCfg.sourceId);
        if (!existing || existing.fingerprint !== fingerprint) {
          this.clearTrackMemoryForSource(srcCfg.sourceId);
          const adapter =
            feedMode === "snapshot_file"
              ? createSnapshotFileSourceAdapter({
                  cfg: srcCfg,
                  feedPaths: this.controlledFeedPaths,
                  getBindingBoundAtMs: () => this.bindingEpochStartedAtMs,
                  getPushedSnapshot: (id) => this.pushedSnapshotsBySource.get(id),
                })
              : createRpcPushSourceAdapter({
                  cfg: srcCfg,
                  getPushedSnapshot: (id) => this.pushedSnapshotsBySource.get(id),
                  getBindingBoundAtMs: () => this.bindingEpochStartedAtMs,
                });
          const handle: DeclaredOptionalSourceHandle = {
            adapter,
            fingerprint,
            tryPinScope: () => {},
          };
          this.declaredSettingsSources.set(srcCfg.sourceId, handle);
          this.sourceRegistry.register(handle.adapter);
        }
      } else if (srcCfg.readonlyFeed || srcCfg.contractVersion !== SOURCE_CONTRACT_VERSION) {
        this.declaredSourceModes.set(srcCfg.sourceId, "inline");
        this.pushedSnapshotsBySource.delete(srcCfg.sourceId);
        const fingerprint = canonicalizeForFingerprint(srcCfg);
        const existing = this.declaredSettingsSources.get(srcCfg.sourceId);
        if (!existing || existing.fingerprint !== fingerprint) {
          this.clearTrackMemoryForSource(srcCfg.sourceId);
          const handle = createDeclaredOptionalSourceAdapter(srcCfg, fingerprint);
          this.declaredSettingsSources.set(srcCfg.sourceId, handle);
          this.sourceRegistry.register(handle.adapter);
        }
      } else {
        this.clearTrackMemoryForSource(srcCfg.sourceId);
        this.sourceRegistry.unregister(srcCfg.sourceId);
        this.declaredSettingsSources.delete(srcCfg.sourceId);
        this.declaredSourceModes.delete(srcCfg.sourceId);
        this.pushedSnapshotsBySource.delete(srcCfg.sourceId);
      }
    }
    for (const oldId of new Set([
      ...this.declaredSettingsSources.keys(),
      ...this.declaredExpectedSettingsSourceIds,
    ])) {
      if (!nextDeclaredIds.has(oldId)) {
        this.clearTrackMemoryForSource(oldId);
        this.sourceRegistry.unregister(oldId);
        this.sourceRegistry.undeclareExpectedSource(oldId);
        this.declaredSettingsSources.delete(oldId);
        this.declaredExpectedSettingsSourceIds.delete(oldId);
        this.declaredSourceModes.delete(oldId);
        this.pushedSnapshotsBySource.delete(oldId);
      }
    }
    for (const oldPushedId of [...this.pushedSnapshotsBySource.keys()]) {
      if (!nextDeclaredIds.has(oldPushedId)) {
        this.pushedSnapshotsBySource.delete(oldPushedId);
      }
    }
    this.pinDeclaredSourcesToIdentity(this.resolveCurrentIdentity());

    this.emitSummaryChanged();
  }

  getState(): YuguangServiceState {
    const identity = this.resolveCurrentIdentity();
    return {
      enabled: this.canReadHost(),
      hostId: this.hostId,
      trustedHostVerified: this.trustedHostVerified,
      userScope: this.userScope,
      activeEngineId: this.activeEngineId,
      authGeneration: this.authGeneration,
      identity,
      toolAttachmentStatus: this.computeToolAttachmentStatus(identity),
      registeredEngines: [...this.engineRegistry.list()],
      registeredSourceIds: [...this.sourceRegistry.listRegisteredIds()],
      lateDroppedCount: this.lateDroppedCount,
    };
  }

  async configureBinding(input: {
    readonly enabled: boolean;
    readonly hostId?: string;
    readonly userScope?: string;
    readonly assistantId: string;
    readonly workspaceId?: string | null;
    readonly engineId?: string;
    readonly provider?: string;
  }): Promise<{
    readonly state: YuguangServiceState;
    readonly switchedFromAssistantId: string | null;
    readonly clearedPriorCaches: boolean;
  }> {
    const prevAssistantId = this.explicitBinding?.assistantId ?? null;
    const targetAssistantId = input.assistantId.trim();
    // R03: 在首个 await 之前锁定操作序号与授权代次屏障，防止撤权或新绑定被较早发起的绑定覆盖
    const opSeq = ++this.authBarrierSeq;
    const startGen = this.authGeneration;

    // R11: 绑定前必须等待可信宿主设置就绪，未就绪或无效时 fail-closed 拒绝且零宿主目录读取
    const settingsReady = await this.waitForSettingsReady();
    if (this.authBarrierSeq !== opSeq || this.authGeneration !== startGen) {
      return {
        state: this.getState(),
        switchedFromAssistantId: null,
        clearedPriorCaches: false,
      };
    }
    if (!settingsReady) {
      return {
        state: {
          ...this.getState(),
          identity: {
            status: "invalid_binding",
            bindingSource: "none",
            scope: null,
            binding: null,
            engine: null,
            reason:
              this.settingsStatus === "pending"
                ? "宿主可信设置尚未就绪，拒绝使用默认用户域建立绑定。"
                : `宿主可信设置无效（${this.settingsError ?? "invalid"}），拒绝建立绑定。`,
            candidateAgentIds: [],
          },
        },
        switchedFromAssistantId: null,
        clearedPriorCaches: false,
      };
    }

    // F02: 绑定前强制核验可信宿主身份，绝不让请求自证 hostId / userScope
    const trusted = await this.ensureTrustedHostIdentity();
    // R03: 可信身份返回后先核验期间未发生撤权、停用、设置失效或更新的绑定，绝不复活旧绑定
    if (
      this.authBarrierSeq !== opSeq ||
      this.authGeneration !== startGen ||
      this.settingsStatus !== "ready"
    ) {
      return {
        state: this.getState(),
        switchedFromAssistantId: null,
        clearedPriorCaches: false,
      };
    }

    if (!trusted.ok || !trusted.hostId) {
      // R06 (S08): hosts.list() 离线/异常/缺接口属读取不可用（unavailable），严禁误报 host_mismatch 或沿用旧绑定
      return {
        state: {
          ...this.getState(),
          identity: {
            status: "unavailable",
            bindingSource: "none",
            scope: null,
            binding: null,
            engine: null,
            reason: trusted.reason ?? "宿主可信身份接口暂不可用，拒绝绑定。",
            candidateAgentIds: [],
          },
        },
        switchedFromAssistantId: null,
        clearedPriorCaches: false,
      };
    }

    const requestedHostId = input.hostId?.trim();
    if (requestedHostId && requestedHostId !== trusted.hostId) {
      return {
        state: {
          ...this.getState(),
          identity: {
            status: "host_mismatch",
            bindingSource: "none",
            scope: null,
            binding: null,
            engine: null,
            reason: `请求绑定的 hostId（${requestedHostId}）与当前可信宿主（${trusted.hostId}）不一致，已拒绝自证绑定。`,
            candidateAgentIds: [],
          },
        },
        switchedFromAssistantId: null,
        clearedPriorCaches: false,
      };
    }

    const requestedUserScope = input.userScope?.trim();
    if (requestedUserScope && requestedUserScope !== this.userScope) {
      return {
        state: {
          ...this.getState(),
          identity: {
            status: "invalid_binding",
            bindingSource: "none",
            scope: null,
            binding: null,
            engine: null,
            reason: `请求绑定的 userScope（${requestedUserScope}）与宿主可信配置用户域（${this.userScope}）不一致，已拒绝越域绑定。`,
            candidateAgentIds: [],
          },
        },
        switchedFromAssistantId: null,
        clearedPriorCaches: false,
      };
    }

    const nextEngineId = input.engineId?.trim() || this.activeEngineId || DEFAULT_ENGINE_ID;
    const nextProvider = input.provider?.trim() || "hermes";

    this.bumpAuthGeneration();
    const opGen = this.authGeneration;
    this.runtimeAuthorized = input.enabled;
    this.activeEngineId = nextEngineId;
    this.explicitBinding = {
      hostId: trusted.hostId,
      userScope: this.userScope,
      assistantId: targetAssistantId,
      workspaceId: input.workspaceId ?? null,
      engineId: nextEngineId,
      provider: nextProvider,
      handlerKey: buildHandlerKey({ engineId: nextEngineId, provider: nextProvider }),
      boundAt: new Date(this.now()).toISOString(),
    };

    if (this.canReadHost() && this.hostReader) {
      const snap = await this.fetchHostSnapshotGuarded(opGen);
      // S05 + R01: 若重绑期间发生撤权、再次切换或被同代较新请求取代，立即按当前最新状态安全返回
      if (
        snap.kind === "stale_gen" ||
        snap.kind === "stale_seq" ||
        this.authGeneration !== opGen ||
        !this.canReadHost()
      ) {
        return {
          state: this.getState(),
          switchedFromAssistantId: null,
          clearedPriorCaches: true,
        };
      }
      // R06 (S08): 目录读取失败时 hostSnapshotStatus 已置 error 且清空旧缓存，getState() 直接返回 unavailable
      if (snap.kind === "error") {
        this.emitSummaryChanged();
        return {
          state: this.getState(),
          switchedFromAssistantId:
            prevAssistantId && prevAssistantId !== targetAssistantId ? prevAssistantId : null,
          clearedPriorCaches: true,
        };
      }
    }

    // R09: 绑定收敛为 bound 后立即锁定尚未绑定归属域的声明式可选来源
    this.pinDeclaredSourcesToIdentity(this.resolveCurrentIdentity());
    this.emitSummaryChanged();
    return {
      state: this.getState(),
      switchedFromAssistantId:
        prevAssistantId && prevAssistantId !== targetAssistantId ? prevAssistantId : null,
      clearedPriorCaches: true,
    };
  }

  async switchEngine(input: {
    readonly engineId: string;
    readonly assistantId?: string;
    readonly provider?: string;
  }): Promise<{ readonly ok: boolean; readonly reason: string; readonly state: YuguangServiceState }> {
    const settingsReady = await this.waitForSettingsReady();
    if (!settingsReady) {
      return {
        ok: false,
        reason: "宿主可信设置尚未就绪或无效，拒绝切换引擎。",
        state: this.getState(),
      };
    }

    const targetEngineId = input.engineId.trim();
    const adapter = this.engineRegistry.get(targetEngineId);
    if (!adapter) {
      return {
        ok: false,
        reason: `目标引擎（${targetEngineId}）尚未注册。`,
        state: this.getState(),
      };
    }

    // 切换引擎与助手时强制递增授权代次并清空旧缓存，绝不沿用旧原文/权限/缓存
    this.bumpAuthGeneration();
    const opGen = this.authGeneration;
    this.activeEngineId = adapter.descriptor.engineId;

    if (input.assistantId?.trim()) {
      const nextProvider =
        input.provider?.trim() ||
        adapter.descriptor.providerPrefixes[0] ||
        targetEngineId;
      this.explicitBinding = {
        hostId: this.hostId,
        userScope: this.userScope,
        assistantId: input.assistantId.trim(),
        workspaceId: this.explicitBinding?.workspaceId ?? null,
        engineId: adapter.descriptor.engineId,
        provider: nextProvider,
        handlerKey: buildHandlerKey({
          engineId: adapter.descriptor.engineId,
          provider: nextProvider,
        }),
        boundAt: new Date(this.now()).toISOString(),
      };
    } else if (this.explicitBinding) {
      const nextProvider = input.provider?.trim() || this.explicitBinding.provider;
      this.explicitBinding = {
        ...this.explicitBinding,
        engineId: adapter.descriptor.engineId,
        provider: nextProvider,
        handlerKey: buildHandlerKey({
          engineId: adapter.descriptor.engineId,
          provider: nextProvider,
        }),
        boundAt: new Date(this.now()).toISOString(),
      };
    }

    if (this.canReadHost() && this.hostReader) {
      const snap = await this.fetchHostSnapshotGuarded(opGen);
      if (
        snap.kind === "stale_gen" ||
        snap.kind === "stale_seq" ||
        this.authGeneration !== opGen ||
        !this.canReadHost()
      ) {
        return {
          ok: false,
          reason: "切换引擎期间授权已撤销或变更，操作已安全中止。",
          state: this.getState(),
        };
      }
    }

    this.pinDeclaredSourcesToIdentity(this.resolveCurrentIdentity());
    this.emitSummaryChanged();
    return {
      ok: true,
      reason: `已切换至引擎 ${adapter.descriptor.displayName}（${adapter.descriptor.engineId}），旧缓存与授权代次已清空。`,
      state: this.getState(),
    };
  }

  revokeAuthorization(_reason?: string): {
    readonly revoked: true;
    readonly previousGeneration: number;
    readonly currentGeneration: number;
    readonly requiresHostSettingsDisable: true;
    readonly state: YuguangServiceState;
  } {
    const previousGeneration = this.authGeneration;
    // R04: 撤权仅关闭运行读授权，保留 settingsEnabled 反映宿主持久化开关，避免后续仅改 TTL 误触发 false->true
    this.runtimeAuthorized = false;
    this.explicitBinding = null;
    this.bumpAuthGeneration();
    this.cachedAgents = [];
    this.cachedWorkspaces = [];
    this.hostSnapshotStatus = "uninitialized";
    this.hostSnapshotError = null;
    this.emitSummaryChanged();
    return {
      revoked: true,
      previousGeneration,
      currentGeneration: this.authGeneration,
      requiresHostSettingsDisable: true,
      state: this.getState(),
    };
  }

  async syncHostSessions(hostId?: string): Promise<{
    readonly syncedAgentCount: number;
    readonly syncedWorkspaceCount: number;
    readonly projection: YuguangMatterProjection;
  }> {
    const settingsReady = await this.waitForSettingsReady();
    if (!settingsReady) {
      return {
        syncedAgentCount: 0,
        syncedWorkspaceCount: 0,
        projection: this.buildClosedProjection(
          "unavailable",
          this.settingsStatus === "pending"
            ? "trusted_settings_pending"
            : `trusted_settings_invalid(${this.settingsError ?? "invalid"})`,
        ),
      };
    }

    // R04 (S06/F05): 停用、撤权或冷启动未授权状态下绝不调用任何宿主读取接口（hosts/agents/workspaces=0）
    if (!this.canReadHost()) {
      return {
        syncedAgentCount: 0,
        syncedWorkspaceCount: 0,
        projection: this.buildUnauthorizedOrDisabledProjection(new Date(this.now()).toISOString()),
      };
    }

    // R02 (S04): 在首个异步等待前预先固定作用域与授权代次，并复用同一次可信身份校验
    const startGen = this.authGeneration;
    const startUserScope = this.userScope;

    let trustedHostId = this.hostId;
    if (this.hostReader) {
      const trusted = await this.ensureTrustedHostIdentity();
      if (
        this.authGeneration !== startGen ||
        this.userScope !== startUserScope ||
        !this.canReadHost()
      ) {
        this.lateDroppedCount += 1;
        return {
          syncedAgentCount: 0,
          syncedWorkspaceCount: 0,
          projection: this.buildClosedProjection(
            this.runtimeAuthorized ? "unauthorized" : "disabled",
            "authorization_revoked_or_scope_switched_in_flight",
          ),
        };
      }
      if (!trusted.ok || !trusted.hostId) {
        // R06 (S08): hosts.list 离线/异常属 unavailable，与真实 hostId 冲突（host_mismatch）严格分离
        return {
          syncedAgentCount: 0,
          syncedWorkspaceCount: 0,
          projection: this.buildClosedProjection(
            "unavailable",
            trusted.reason ?? "untrusted_host_identity",
          ),
        };
      }
      trustedHostId = trusted.hostId;
    }

    if (hostId?.trim() && hostId.trim() !== trustedHostId) {
      return {
        syncedAgentCount: 0,
        syncedWorkspaceCount: 0,
        projection: projectUnifiedMatters({
          enabled: true,
          identityStatus: "host_mismatch",
          scope: null,
          engineId: this.activeEngineId,
          sourceDiagnostics: [],
          observations: [],
          nowIso: new Date(this.now()).toISOString(),
        }),
      };
    }

    const result = await this.executeQueryMatters(hostId ? { hostId } : undefined, {
      startGen,
      startUserScope,
      trustedHostId,
    });
    if (
      result.staleDropped ||
      this.authGeneration !== result.effectiveGen ||
      this.userScope !== startUserScope ||
      !this.canReadHost()
    ) {
      return {
        syncedAgentCount: 0,
        syncedWorkspaceCount: 0,
        projection: result.projection,
      };
    }

    this.emitSummaryChanged();
    return {
      syncedAgentCount: result.syncedAgentCount,
      syncedWorkspaceCount: result.syncedWorkspaceCount,
      projection: result.projection,
    };
  }

  private buildClosedProjection(
    availability:
      | "unauthorized"
      | "disabled"
      | "unavailable"
      | "host_mismatch"
      | "unbound"
      | "invalid_binding"
      | "ambiguous"
      | "stale",
    reason: string,
    diagnostics: readonly SourceDiagnostic[] = [],
  ): YuguangMatterProjection {
    return {
      contractVersion: PROJECTION_CONTRACT_VERSION,
      contractMinor: PROJECTION_CONTRACT_MINOR,
      pluginId: YUGUANG_PLUGIN_ID,
      readOnlyMode: true,
      availability,
      trustworthyZero: false,
      degradedReasons: [reason],
      scope: null,
      engineId: this.activeEngineId,
      updatedAt: new Date(this.now()).toISOString(),
      duty: {
        state: "unknown",
        listening: false,
        verified: false,
        lastReceiveAt: null,
        lastApprovalAt: null,
        scopeLabel: null,
      },
      counts: {
        waitingDecision: 0,
        inProgress: 0,
        todoTotal: 0,
        discoveryCount: 0,
        doneCount: 0,
      },
      waitingDecision: [],
      inProgress: [],
      discoveries: [],
      sources: [...diagnostics],
      ignoredOrdinaryChatCount: 0,
      deduplicatedEventCount: 0,
      outOfOrderDroppedCount: 0,
      replacesNativeTaskCounts: false,
      replacesApprovalCounts: false,
    };
  }

  /**
   * v1.1 可选内存推送通道（`yuguang.publish-source-snapshot`）：
   * - 仅允许已授权、已绑定状态且 `sourceId` 在 `optionalSources` 白名单（`rpc_push` 或 `snapshot_file`）中；
   * - 仅写入内存缓存、绝不写盘；撤权/换助手/换引擎/移除来源时立即清空并广播摘要流更新。
   */
  async publishSourceSnapshot(
    input: PublishSourceSnapshotInput,
  ): Promise<{ readonly accepted: boolean; readonly sourceId: string; readonly reason: string }> {
    const sourceId = input.sourceId.trim();
    const settingsReady = await this.waitForSettingsReady();
    if (!settingsReady || !this.canReadHost()) {
      return {
        accepted: false,
        sourceId,
        reason: "unauthorized_or_disabled",
      };
    }

    const feedMode = this.declaredSourceModes.get(sourceId);
    if (feedMode !== "rpc_push" && feedMode !== "snapshot_file") {
      return {
        accepted: false,
        sourceId,
        reason: "source_not_whitelisted_for_push",
      };
    }

    const identity = this.resolveCurrentIdentity();
    if (identity.status !== "bound" || !identity.scope) {
      return {
        accepted: false,
        sourceId,
        reason: `identity_${identity.status}`,
      };
    }

    const validated = buildValidatedPushedSnapshot({
      payload: input,
      scope: identity.scope,
      bindingBoundAtMs: this.bindingEpochStartedAtMs,
    });
    if (!validated.ok) {
      return {
        accepted: false,
        sourceId,
        reason: sanitizePublicText(validated.reason, 200),
      };
    }

    const scopeKey = buildScopeKey(identity.scope);
    const existingPushed = this.pushedSnapshotsBySource.get(sourceId);
    if (
      existingPushed &&
      existingPushed.scopeKey === scopeKey &&
      existingPushed.authGeneration === identity.scope.authGeneration
    ) {
      const existingMs = Date.parse(existingPushed.snapshot.observedAt);
      const incomingMs = Date.parse(validated.snapshot.observedAt);
      if (Number.isFinite(existingMs) && Number.isFinite(incomingMs) && incomingMs < existingMs) {
        return {
          accepted: false,
          sourceId,
          reason: "stale_pushed_snapshot_older_than_cached",
        };
      }
    }

    this.pushedSnapshotsBySource.set(sourceId, {
      scopeKey,
      authGeneration: identity.scope.authGeneration,
      snapshot: validated.snapshot,
    });
    this.emitSummaryChanged();
    return {
      accepted: true,
      sourceId,
      reason: "accepted",
    };
  }

  private buildUnauthorizedOrDisabledProjection(nowIso: string): YuguangMatterProjection {
    if (!this.settingsEnabled) {
      return projectUnifiedMatters({
        enabled: false,
        identityStatus: "unbound",
        scope: null,
        engineId: this.activeEngineId,
        sourceDiagnostics: [],
        observations: [],
        nowIso,
      });
    }
    return {
      ...this.buildClosedProjection("unbound", "runtime_read_authorization_required"),
      updatedAt: nowIso,
    };
  }

  /**
   * 统一只读投影核心入口：当前会话查询、Agent 只读工具与只读摘要/流式订阅全部经此方法，
   * 复用同一份宿主快照与投影决策逻辑，绝不再造第二份待办存储。
   */
  async queryMatters(filter?: YuguangQueryFilter): Promise<YuguangMatterProjection> {
    const result = await this.executeQueryMatters(filter);
    return result.projection;
  }

  private async executeQueryMatters(
    filter?: YuguangQueryFilter,
    prelocked?: {
      readonly startGen: number;
      readonly startUserScope: string;
      readonly trustedHostId: string;
    },
  ): Promise<{
    readonly projection: YuguangMatterProjection;
    readonly syncedAgentCount: number;
    readonly syncedWorkspaceCount: number;
    readonly staleDropped: boolean;
    readonly effectiveGen: number;
  }> {
    if (!prelocked) {
      const settingsReady = await this.waitForSettingsReady();
      if (!settingsReady) {
        return {
          projection: this.buildClosedProjection(
            "unavailable",
            this.settingsStatus === "pending"
              ? "trusted_settings_pending"
              : `trusted_settings_invalid(${this.settingsError ?? "invalid"})`,
          ),
          syncedAgentCount: 0,
          syncedWorkspaceCount: 0,
          staleDropped: false,
          effectiveGen: this.authGeneration,
        };
      }
    }

    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    // S04/R02: 在首个异步边界之前锁定请求所属的授权代次与用户域
    let activeGen = prelocked ? prelocked.startGen : this.authGeneration;
    const startUserScope = prelocked ? prelocked.startUserScope : this.userScope;

    if (!this.canReadHost()) {
      return {
        projection: this.buildUnauthorizedOrDisabledProjection(nowIso),
        syncedAgentCount: 0,
        syncedWorkspaceCount: 0,
        staleDropped: false,
        effectiveGen: activeGen,
      };
    }

    let trustedHostId = prelocked ? prelocked.trustedHostId : this.hostId;
    if (!prelocked && this.hostReader) {
      const trusted = await this.ensureTrustedHostIdentity();
      if (
        this.authGeneration !== activeGen ||
        this.userScope !== startUserScope ||
        !this.canReadHost()
      ) {
        this.lateDroppedCount += 1;
        return {
          projection: this.buildClosedProjection(
            this.runtimeAuthorized ? "unauthorized" : "disabled",
            "authorization_revoked_or_scope_switched_in_flight",
          ),
          syncedAgentCount: 0,
          syncedWorkspaceCount: 0,
          staleDropped: true,
          effectiveGen: activeGen,
        };
      }
      if (!trusted.ok || !trusted.hostId) {
        // R06 (S08): hosts.list 离线/异常属 unavailable，不误报 host_mismatch
        return {
          projection: this.buildClosedProjection(
            "unavailable",
            trusted.reason ?? "untrusted_host_identity",
          ),
          syncedAgentCount: 0,
          syncedWorkspaceCount: 0,
          staleDropped: false,
          effectiveGen: activeGen,
        };
      }
      trustedHostId = trusted.hostId;
    }

    if (filter?.hostId?.trim() && filter.hostId.trim() !== trustedHostId) {
      return {
        projection: projectUnifiedMatters({
          enabled: true,
          identityStatus: "host_mismatch",
          scope: null,
          engineId: this.activeEngineId,
          sourceDiagnostics: [],
          observations: [],
          nowIso,
        }),
        syncedAgentCount: 0,
        syncedWorkspaceCount: 0,
        staleDropped: false,
        effectiveGen: activeGen,
      };
    }

    if (filter?.userScope?.trim() && filter.userScope.trim() !== startUserScope) {
      return {
        projection: projectUnifiedMatters({
          enabled: true,
          identityStatus: "invalid_binding",
          scope: null,
          engineId: this.activeEngineId,
          sourceDiagnostics: [],
          observations: [],
          nowIso,
        }),
        syncedAgentCount: 0,
        syncedWorkspaceCount: 0,
        staleDropped: false,
        effectiveGen: activeGen,
      };
    }

    // R01 + S03 + S04 + S08: 每次查询拉取最新宿主快照，并按发起序号守卫防止同代慢快照覆盖较新提交
    let freshSnapshot: HostDirectorySnapshot | undefined;
    let snapshotRequestSeq: number | null = null;
    if (this.hostReader) {
      const fetched = await this.fetchHostSnapshotGuarded(activeGen);
      if (
        fetched.kind === "stale_gen" ||
        this.userScope !== startUserScope ||
        !this.canReadHost()
      ) {
        this.lateDroppedCount += 1;
        return {
          projection: this.buildClosedProjection(
            this.runtimeAuthorized ? "unauthorized" : "disabled",
            "authorization_revoked_or_scope_switched_in_flight",
          ),
          syncedAgentCount: 0,
          syncedWorkspaceCount: 0,
          staleDropped: true,
          effectiveGen: activeGen,
        };
      }
      if (fetched.kind === "stale_seq") {
        // R01 (S03): 同代迟到请求已被较新请求取代（含资格失效），丢弃旧快照且绝不覆盖已提交状态
        this.lateDroppedCount += 1;
        const latestIdentity = this.resolveCurrentIdentity();
        const closedAvailability =
          latestIdentity.status !== "bound" ? latestIdentity.status : "stale";
        return {
          projection: this.buildClosedProjection(
            closedAvailability,
            "stale_host_snapshot_superseded_by_newer_request",
          ),
          syncedAgentCount: 0,
          syncedWorkspaceCount: 0,
          staleDropped: true,
          effectiveGen: activeGen,
        };
      }
      if (fetched.kind === "error") {
        // S08/QA-15/S11: 宿主离线、缺 workspaces.list 或分页不完整一律报 unavailable，绝不误报 invalid_binding 或可信零值
        const hostDiag: SourceDiagnostic = {
          sourceId: this.sessionSource.sourceId,
          displayName: this.sessionSource.displayName,
          kind: "builtin_host",
          contractVersion: SOURCE_CONTRACT_VERSION,
          expectedContractVersion: SOURCE_CONTRACT_VERSION,
          status: "unavailable",
          stale: false,
          itemCount: 0,
          observedAt: null,
          reason: fetched.reason,
        };
        return {
          projection: this.buildClosedProjection(
            "unavailable",
            `${this.sessionSource.sourceId}:unavailable(${fetched.reason})`,
            [hostDiag],
          ),
          syncedAgentCount: 0,
          syncedWorkspaceCount: 0,
          staleDropped: false,
          effectiveGen: activeGen,
        };
      }
      freshSnapshot = fetched.snapshot;
      snapshotRequestSeq = fetched.requestSeq;
      activeGen = fetched.effectiveGen;
    }

    const syncedAgentCount = freshSnapshot
      ? freshSnapshot.agents.length
      : this.hostSnapshotStatus === "ok"
        ? this.cachedAgents.length
        : 0;
    const syncedWorkspaceCount = freshSnapshot
      ? freshSnapshot.workspaces.length
      : this.hostSnapshotStatus === "ok"
        ? this.cachedWorkspaces.length
        : 0;

    const identity = this.resolveCurrentIdentity(freshSnapshot);
    if (identity.status !== "bound" || !identity.scope) {
      return {
        projection: projectUnifiedMatters({
          enabled: true,
          identityStatus: identity.status,
          scope: null,
          engineId: this.activeEngineId,
          sourceDiagnostics: [],
          observations: [],
          nowIso,
        }),
        syncedAgentCount,
        syncedWorkspaceCount,
        staleDropped: false,
        effectiveGen: activeGen,
      };
    }

    if (filter?.assistantId?.trim() && filter.assistantId.trim() !== identity.scope.assistantId) {
      return {
        projection: projectUnifiedMatters({
          enabled: true,
          identityStatus: "invalid_binding",
          scope: null,
          engineId: this.activeEngineId,
          sourceDiagnostics: [],
          observations: [],
          nowIso,
        }),
        syncedAgentCount,
        syncedWorkspaceCount,
        staleDropped: false,
        effectiveGen: activeGen,
      };
    }

    const scope = identity.scope;
    const scopeKey = buildScopeKey(scope);
    const isSnapshotOrderCurrent = () =>
      snapshotRequestSeq === null || snapshotRequestSeq >= this.committedHostSnapshotSeq;
    const readSources = () =>
      this.sourceRegistry.readAll({
        scope,
        nowMs,
        getNowMs: () => this.now(),
        staleTtlMs: this.staleTtlMs,
        isScopeCurrent: (candidate) =>
          this.authGeneration === activeGen &&
          this.userScope === startUserScope &&
          isSnapshotOrderCurrent() &&
          this.isScopeCurrent(candidate, freshSnapshot),
      });

    const batch = freshSnapshot
      ? await this.sessionSource.withPrefetchedSnapshot(freshSnapshot, readSources)
      : await readSources();

    this.lateDroppedCount += batch.lateDroppedCount;

    // 异步读取后优先校验授权与代次：撤权或切换助手后绝不透出旧原文或迟到结果（S04/S05）
    if (
      this.authGeneration !== activeGen ||
      this.userScope !== startUserScope ||
      !this.canReadHost()
    ) {
      return {
        projection: this.buildClosedProjection(
          this.runtimeAuthorized ? "unauthorized" : "disabled",
          "authorization_revoked_or_scope_switched_in_flight",
          batch.diagnostics,
        ),
        syncedAgentCount: 0,
        syncedWorkspaceCount: 0,
        staleDropped: true,
        effectiveGen: activeGen,
      };
    }

    // R01 (S03): 同代内若读取可选来源期间较新请求已提交更新状态，同样拦截并丢弃迟到结果
    if (!isSnapshotOrderCurrent()) {
      if (batch.lateDroppedCount === 0) {
        this.lateDroppedCount += 1;
      }
      const latestIdentity = this.resolveCurrentIdentity();
      const closedAvailability =
        latestIdentity.status !== "bound" ? latestIdentity.status : "stale";
      return {
        projection: this.buildClosedProjection(
          closedAvailability,
          "stale_host_snapshot_superseded_by_newer_request",
          batch.diagnostics,
        ),
        syncedAgentCount: 0,
        syncedWorkspaceCount: 0,
        staleDropped: true,
        effectiveGen: activeGen,
      };
    }

    if (!this.isScopeCurrent(scope, freshSnapshot)) {
      return {
        projection: this.buildClosedProjection(
          this.runtimeAuthorized ? "unauthorized" : "disabled",
          "authorization_revoked_or_scope_switched_in_flight",
          batch.diagnostics,
        ),
        syncedAgentCount: 0,
        syncedWorkspaceCount: 0,
        staleDropped: true,
        effectiveGen: activeGen,
      };
    }

    // 所有异步来源返回且身份、代次、快照顺序复核通过后，同步合并只读账本。
    const deliveryMs = this.now();
    const sources = this.coreHome && freshSnapshot && this.trustedHostVerified &&
      this.trustedHostId === scope.hostId && this.settingsEnabled &&
      !this.lastRejectedSettingsError && this.configuredDefaultEngineId === scope.engineId
      ? withCoreObservations(batch, {
          home: this.coreHome,
          scope,
          agents: freshSnapshot.agents,
          hostSourceId: this.sessionSource.sourceId,
          nowMs: deliveryMs,
          staleTtlMs: this.staleTtlMs,
        })
      : batch;
    return {
      projection: projectUnifiedMatters({
        enabled: true,
        identityStatus: "bound",
        scope,
        engineId: scope.engineId,
        sourceDiagnostics: sources.diagnostics,
        observations: sources.observations,
        nowIso: new Date(deliveryMs).toISOString(),
        priorTrackMemory: this.trackMemoryByScope.get(scopeKey),
        sourceGenerations: batch.sourceGenerations,
        onTrackMemoryUpdated: (nextMemory) => {
          if (
            this.authGeneration === activeGen &&
            this.canReadHost() &&
            isSnapshotOrderCurrent()
          ) {
            this.trackMemoryByScope.set(scopeKey, nextMemory);
          }
        },
      }),
      syncedAgentCount,
      syncedWorkspaceCount,
      staleDropped: false,
      effectiveGen: activeGen,
    };
  }

  async getReadOnlySummary(filter?: YuguangQueryFilter): Promise<YuguangReadOnlySummary> {
    const projection = await this.queryMatters(filter);
    return deriveReadOnlySummary(projection);
  }

  async listSources(): Promise<readonly SourceDiagnostic[]> {
    const projection = await this.queryMatters();
    if (projection.sources.length > 0) {
      return projection.sources;
    }
    return this.sourceRegistry.listDeclaredIds().map((sourceId) => ({
      sourceId,
      displayName: sourceId,
      kind: sourceId === this.sessionSource.sourceId ? "builtin_host" : "optional_provider",
      contractVersion: this.sourceRegistry.listRegisteredIds().includes(sourceId)
        ? SOURCE_CONTRACT_VERSION
        : 0,
      expectedContractVersion: SOURCE_CONTRACT_VERSION,
      status: this.sourceRegistry.listRegisteredIds().includes(sourceId)
        ? "unauthorized"
        : "not_installed",
      stale: false,
      itemCount: 0,
      observedAt: null,
      reason: this.canReadHost() ? "当前未绑定有效个人助理作用域。" : "插件默认停用或已撤权。",
    }));
  }

  getCachedHostSnapshot(): {
    readonly agents: readonly HostAgentSummary[];
    readonly workspaces: readonly HostWorkspaceSummary[];
  } {
    return {
      agents: this.cachedAgents,
      workspaces: this.cachedWorkspaces,
    };
  }
}
