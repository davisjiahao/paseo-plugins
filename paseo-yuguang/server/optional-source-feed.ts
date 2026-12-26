import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  YUGUANG_PLUGIN_ID,
  buildScopeKey,
  sanitizePublicText,
  type AssistantScope,
} from "../shared/identity.ts";
import {
  declaredOptionalAuthDomainSchema,
  declaredOptionalObservationSchema,
  type DeclaredOptionalAuthDomain,
  type DeclaredOptionalSourceConfig,
  type PublishSourceSnapshotInput,
} from "../shared/contracts.ts";
import {
  SOURCE_CONTRACT_VERSION,
  openTargetSchema,
  sourceAvailabilityStatusSchema,
  sourceDutyStatusSchema,
  type SourceAdapter,
  type SourceReadResult,
} from "../shared/source-contract.ts";
import {
  DEFAULT_MAX_MAILBOX_FILE_BYTES,
  isSafeSingleSegmentId,
  readSafeRegularFile,
} from "./safe-atomic-mailbox.ts";

/** 快照文件与 RPC 推送载荷单次字节上限（512 KiB，防 OOM）。 */
export const MAX_OPTIONAL_SOURCE_SNAPSHOT_BYTES = DEFAULT_MAX_MAILBOX_FILE_BYTES;
/** RPC 推送单批观测条数上限。 */
export const MAX_RPC_PUSH_OBSERVATIONS = 200;

export interface ControlledSourceFeedPaths {
  readonly dirChain: readonly string[];
  readonly anchorDir: string;
  readonly feedDir: string;
}

export interface PushedSourceSnapshotEntry {
  readonly scopeKey: string;
  readonly authGeneration: number;
  readonly snapshot: SourceReadResult;
}

const snapshotFileEnvelopeSchema = z.object({
  sourceId: z.string().trim().min(1).max(64),
  contractVersion: z.number().int().positive(),
  status: sourceAvailabilityStatusSchema.default("ready"),
  observedAt: z.string().trim().min(1),
  ttlMs: z.number().int().nonnegative().optional(),
  reason: z.string().max(300).optional(),
  duty: sourceDutyStatusSchema.optional(),
  defaultOpenTarget: openTargetSchema.optional(),
  authDomain: declaredOptionalAuthDomainSchema.optional(),
  observations: z.array(declaredOptionalObservationSchema).max(500).default([]),
});

/**
 * 解析 `paseo-yuguang` 自有受控快照目录 `<yuguangDataDir>/source-feeds`。
 * 严禁接受用户设置中的任意磁盘路径；仅允许单测通过构造函数选项 `sourceFeedDir` / `dataDir` 注入隔离目录。
 */
export function resolveControlledSourceFeedPaths(options?: {
  readonly sourceFeedDir?: string;
  readonly dataDir?: string;
}): ControlledSourceFeedPaths {
  const explicitFeedDir = options?.sourceFeedDir?.trim();
  if (explicitFeedDir) {
    const feedDir = path.resolve(explicitFeedDir);
    return {
      dirChain: [feedDir],
      anchorDir: feedDir,
      feedDir,
    };
  }

  const explicitDataDir = options?.dataDir?.trim();
  if (explicitDataDir) {
    const dataDir = path.resolve(explicitDataDir);
    const feedDir = path.join(dataDir, "source-feeds");
    return {
      dirChain: [dataDir, feedDir],
      anchorDir: dataDir,
      feedDir,
    };
  }

  // 直接注入的环境变量不会经过 shell 展开，与快照发布端统一解析宿主根目录。
  const rawHome = process.env.PASEO_HOME?.trim() || "~/.paseo";
  const paseoHome = /^~(?:[\\/]|$)/.test(rawHome)
    ? path.join(os.homedir(), rawHome.slice(2))
    : path.resolve(rawHome);
  const pluginDataDir = path.join(paseoHome, "plugin-data");
  const yuguangDir = path.join(pluginDataDir, YUGUANG_PLUGIN_ID);
  const feedDir = path.join(yuguangDir, "source-feeds");
  return {
    dirChain: [pluginDataDir, yuguangDir, feedDir],
    anchorDir: yuguangDir,
    feedDir,
  };
}

export type ExternalAuthDomainFailureCode =
  | "missing_domain"
  | "domain_mismatch"
  | "generation_mismatch"
  | "invalid_observed_at"
  | "before_binding_epoch";

/**
 * 严格核验外部快照（`snapshot_file` / `rpc_push`）的 `authDomain`：
 * 1. 必须显式携带完整四元组（hostId / userScope / assistantId / engineId）且全部与当前已绑定 scope 严格一致（禁止无域快照跨助理复用）；
 * 2. 若显式携带 `authGeneration`，必须严格等于当前 `scope.authGeneration`；
 * 3. 无论是否携带 `authGeneration`，`observedAt` 必须为合法时间戳且不早于当前绑定纪元 `bindingBoundAtMs`，
 *    确保插件重载重启后同代次（如 authGeneration=1）重绑同助理时仍拒绝撤权前旧文件；同时撤权状态在调度层保证零读盘。
 */
export function verifyStrictExternalAuthDomain(input: {
  readonly authDomain: DeclaredOptionalAuthDomain | undefined;
  readonly scope: AssistantScope;
  readonly observedAt: string;
  readonly bindingBoundAtMs: number | null;
}):
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly code: ExternalAuthDomainFailureCode } {
  const domain = input.authDomain;
  if (
    !domain ||
    !domain.hostId ||
    !domain.userScope ||
    !domain.assistantId ||
    !domain.engineId
  ) {
    return {
      ok: false,
      code: "missing_domain",
      reason: "外部快照缺少完整 authDomain（hostId/userScope/assistantId/engineId），拒绝跨作用域复用。",
    };
  }

  if (
    domain.hostId !== input.scope.hostId ||
    domain.userScope !== input.scope.userScope ||
    domain.assistantId !== input.scope.assistantId ||
    domain.engineId !== input.scope.engineId
  ) {
    return {
      ok: false,
      code: "domain_mismatch",
      reason: "外部快照 authDomain 与当前已绑定作用域不匹配，已拒绝跨助理/跨引擎/跨用户复用。",
    };
  }

  if (
    domain.authGeneration !== undefined &&
    domain.authGeneration !== input.scope.authGeneration
  ) {
    return {
      ok: false,
      code: "generation_mismatch",
      reason: "外部快照 authGeneration 与当前授权代次不一致，已拦截旧代次快照。",
    };
  }

  const observedMs = Date.parse(input.observedAt);
  if (!Number.isFinite(observedMs)) {
    return {
      ok: false,
      code: "invalid_observed_at",
      reason: "外部快照缺少合法 observedAt 时间戳，无法核验绑定纪元新鲜度。",
    };
  }
  if (input.bindingBoundAtMs !== null && observedMs < input.bindingBoundAtMs) {
    return {
      ok: false,
      code: "before_binding_epoch",
      reason: "外部快照生成时间早于当前授权绑定纪元，拒绝复用撤权前旧文件。",
    };
  }
  return { ok: true };
}

function verifyObservationOverrideDomain(
  obsDomain: DeclaredOptionalAuthDomain | undefined,
  scope: AssistantScope,
): boolean {
  if (!obsDomain) return true;
  if (obsDomain.hostId !== undefined && obsDomain.hostId !== scope.hostId) return false;
  if (obsDomain.userScope !== undefined && obsDomain.userScope !== scope.userScope) return false;
  if (obsDomain.assistantId !== undefined && obsDomain.assistantId !== scope.assistantId) return false;
  if (obsDomain.engineId !== undefined && obsDomain.engineId !== scope.engineId) return false;
  if (obsDomain.authGeneration !== undefined && obsDomain.authGeneration !== scope.authGeneration) {
    return false;
  }
  return true;
}

/**
 * 校验并构建内存推送快照（`yuguang.publish-source-snapshot`）。
 */
export function buildValidatedPushedSnapshot(input: {
  readonly payload: PublishSourceSnapshotInput;
  readonly scope: AssistantScope;
  readonly bindingBoundAtMs: number | null;
}):
  | { readonly ok: true; readonly snapshot: SourceReadResult }
  | { readonly ok: false; readonly reason: string } {
  const { payload, scope, bindingBoundAtMs } = input;

  if (payload.contractVersion !== SOURCE_CONTRACT_VERSION) {
    return {
      ok: false,
      reason: `version_mismatch: expected v${SOURCE_CONTRACT_VERSION}, got v${payload.contractVersion}`,
    };
  }

  if (payload.observations.length > MAX_RPC_PUSH_OBSERVATIONS) {
    return {
      ok: false,
      reason: `observations_limit_exceeded: max ${MAX_RPC_PUSH_OBSERVATIONS}`,
    };
  }

  const serializedBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
  if (serializedBytes > MAX_OPTIONAL_SOURCE_SNAPSHOT_BYTES) {
    return {
      ok: false,
      reason: `payload_too_large: ${serializedBytes} bytes exceeds ${MAX_OPTIONAL_SOURCE_SNAPSHOT_BYTES}`,
    };
  }

  const domainCheck = verifyStrictExternalAuthDomain({
    authDomain: payload.authDomain,
    scope,
    observedAt: payload.observedAt,
    bindingBoundAtMs,
  });
  if (!domainCheck.ok) {
    return { ok: false, reason: domainCheck.reason };
  }

  for (const obs of payload.observations) {
    if (!verifyObservationOverrideDomain(obs.authDomain, scope)) {
      return {
        ok: false,
        reason: "推送快照包含跨授权域观测条目，已整批拒绝。",
      };
    }
  }

  const snapshot: SourceReadResult = {
    sourceId: payload.sourceId,
    contractVersion: payload.contractVersion,
    status: payload.status,
    observedAt: payload.observedAt,
    ...(payload.ttlMs !== undefined ? { ttlMs: payload.ttlMs } : {}),
    ...(payload.reason !== undefined ? { reason: sanitizePublicText(payload.reason, 300) } : {}),
    ...(payload.duty !== undefined ? { duty: payload.duty } : {}),
    ...(payload.defaultOpenTarget !== undefined
      ? { defaultOpenTarget: payload.defaultOpenTarget }
      : {}),
    observations: payload.observations.map((obs) => ({
      ...obs,
      sourceId: payload.sourceId,
      authDomain: { ...scope },
    })),
  };

  return { ok: true, snapshot };
}

/**
 * 构造 `snapshot_file` 模式只读适配器：
 * 仅从 `<yuguangDataDir>/source-feeds/<sourceId>.json` 安全读取并严格校验。
 */
export function createSnapshotFileSourceAdapter(options: {
  readonly cfg: DeclaredOptionalSourceConfig;
  readonly feedPaths: ControlledSourceFeedPaths;
  readonly getBindingBoundAtMs: () => number | null;
  readonly getPushedSnapshot: (sourceId: string) => PushedSourceSnapshotEntry | undefined;
}): SourceAdapter {
  const { cfg, feedPaths, getBindingBoundAtMs, getPushedSnapshot } = options;

  return {
    sourceId: cfg.sourceId,
    displayName: cfg.displayName,
    contractVersion: cfg.contractVersion,
    kind: "optional_provider",
    async readSnapshot({ scope, nowMs, staleTtlMs }) {
      const nowIso = new Date(nowMs).toISOString();
      const expectedScopeKey = buildScopeKey(scope);
      const bindingBoundAtMs = getBindingBoundAtMs();

      // 独立校验内存推送快照：必须匹配当前授权域、代次且发布时间有效并不早于当前绑定纪元
      const pushed = getPushedSnapshot(cfg.sourceId);
      let epochValidPushed: SourceReadResult | null = null;
      let freshValidPushed: SourceReadResult | null = null;
      if (
        pushed &&
        pushed.scopeKey === expectedScopeKey &&
        pushed.authGeneration === scope.authGeneration
      ) {
        const pushedMs = Date.parse(pushed.snapshot.observedAt);
        const epochOk =
          Number.isFinite(pushedMs) &&
          (bindingBoundAtMs === null || pushedMs >= bindingBoundAtMs);
        if (epochOk) {
          epochValidPushed = pushed.snapshot;
          const effectivePushedTtl = pushed.snapshot.ttlMs ?? staleTtlMs;
          const isFresh =
            effectivePushedTtl < 0 || nowMs - pushedMs <= effectivePushedTtl;
          if (isFresh) {
            freshValidPushed = pushed.snapshot;
          }
        }
      }

      if (!isSafeSingleSegmentId(cfg.sourceId)) {
        return {
          sourceId: cfg.sourceId,
          contractVersion: cfg.contractVersion,
          status: "unavailable",
          observedAt: nowIso,
          reason: "非法来源标识符，拒绝执行磁盘读取。",
          observations: [],
        };
      }

      const filePath = path.join(feedPaths.feedDir, `${cfg.sourceId}.json`);
      const readRes = await readSafeRegularFile({
        dirChain: feedPaths.dirChain,
        filePath,
        anchorDir: feedPaths.anchorDir,
        maxBytes: MAX_OPTIONAL_SOURCE_SNAPSHOT_BYTES,
      });

      if (!readRes.ok) {
        if (readRes.reason === "not_found") {
          if (epochValidPushed) {
            return epochValidPushed;
          }
          return {
            sourceId: cfg.sourceId,
            contractVersion: cfg.contractVersion,
            status: "not_installed",
            observedAt: nowIso,
            reason: "受控目录尚未生成该来源的快照文件。",
            observations: [],
          };
        }
        return {
          sourceId: cfg.sourceId,
          contractVersion: cfg.contractVersion,
          status: "unavailable",
          observedAt: nowIso,
          reason: sanitizePublicText(`受控快照文件安全读取被拒绝（${readRes.reason}）`, 200),
          observations: [],
        };
      }

      let rawJson: unknown;
      try {
        rawJson = JSON.parse(readRes.text);
      } catch {
        return {
          sourceId: cfg.sourceId,
          contractVersion: cfg.contractVersion,
          status: "unavailable",
          observedAt: nowIso,
          reason: "受控快照文件 JSON 解析失败。",
          observations: [],
        };
      }

      // A01: 先核验版本信封，v2 结构变更显式报 version_mismatch
      if (
        rawJson &&
        typeof rawJson === "object" &&
        "contractVersion" in rawJson &&
        typeof (rawJson as Record<string, unknown>).contractVersion === "number" &&
        (rawJson as Record<string, unknown>).contractVersion !== SOURCE_CONTRACT_VERSION
      ) {
        const rawObj = rawJson as Record<string, unknown>;
        return {
          sourceId: cfg.sourceId,
          contractVersion: rawObj.contractVersion as number,
          status: "version_mismatch",
          observedAt:
            typeof rawObj.observedAt === "string" && rawObj.observedAt.trim()
              ? rawObj.observedAt
              : nowIso,
          reason: `受控快照文件版本 v${String(rawObj.contractVersion)} 不受支持。`,
          observations: [],
        };
      }

      const parsed = snapshotFileEnvelopeSchema.safeParse(rawJson);
      if (!parsed.success) {
        return {
          sourceId: cfg.sourceId,
          contractVersion: cfg.contractVersion,
          status: "unavailable",
          observedAt: nowIso,
          reason: "受控快照文件未通过版本化 Schema 校验。",
          observations: [],
        };
      }

      const data = parsed.data;
      if (data.sourceId !== cfg.sourceId) {
        return {
          sourceId: cfg.sourceId,
          contractVersion: data.contractVersion,
          status: "unavailable",
          observedAt: data.observedAt,
          reason: "受控快照文件 sourceId 与声明白名单不一致，已拒绝。",
          observations: [],
        };
      }

      const domainCheck = verifyStrictExternalAuthDomain({
        authDomain: data.authDomain,
        scope,
        observedAt: data.observedAt,
        bindingBoundAtMs,
      });
      if (!domainCheck.ok) {
        // A2: 已确定早于当前绑定纪元或旧代次的旧盘文件排除出候选，允许独立通过校验的新授权推送参与选择；
        // 无有效推送时仍保留旧文件拒读与 unauthorized 降级
        const fileObservedMs = Date.parse(data.observedAt);
        const isObsoletePriorBindingFile =
          domainCheck.code === "before_binding_epoch" ||
          domainCheck.code === "generation_mismatch" ||
          (domainCheck.code === "domain_mismatch" &&
            Number.isFinite(fileObservedMs) &&
            bindingBoundAtMs !== null &&
            fileObservedMs < bindingBoundAtMs);
        if (isObsoletePriorBindingFile && freshValidPushed) {
          return freshValidPushed;
        }
        return {
          sourceId: cfg.sourceId,
          contractVersion: data.contractVersion,
          status: "unauthorized",
          observedAt: data.observedAt,
          ...(data.ttlMs !== undefined ? { ttlMs: data.ttlMs } : {}),
          reason: domainCheck.reason,
          observations: [],
        };
      }

      for (const obs of data.observations) {
        if (!verifyObservationOverrideDomain(obs.authDomain, scope)) {
          return {
            sourceId: cfg.sourceId,
            contractVersion: data.contractVersion,
            status: "unauthorized",
            observedAt: data.observedAt,
            ...(data.ttlMs !== undefined ? { ttlMs: data.ttlMs } : {}),
            reason: "受控快照文件包含跨授权域条目，已拒绝。",
            observations: [],
          };
        }
      }

      const fileSnapshot: SourceReadResult = {
        sourceId: cfg.sourceId,
        contractVersion: data.contractVersion,
        status: data.status,
        observedAt: data.observedAt,
        ...(data.ttlMs !== undefined ? { ttlMs: data.ttlMs } : {}),
        ...(data.reason !== undefined ? { reason: data.reason } : {}),
        ...(data.duty !== undefined ? { duty: data.duty } : {}),
        ...(data.defaultOpenTarget !== undefined
          ? { defaultOpenTarget: data.defaultOpenTarget }
          : {}),
        observations: data.observations.map((obs) => ({
          ...obs,
          sourceId: cfg.sourceId,
          authDomain: { ...scope },
        })),
      };

      if (freshValidPushed) {
        const pushedMs = Date.parse(freshValidPushed.observedAt);
        const fileMs = Date.parse(fileSnapshot.observedAt);
        if (Number.isFinite(pushedMs) && (!Number.isFinite(fileMs) || pushedMs > fileMs)) {
          return freshValidPushed;
        }
      }

      return fileSnapshot;
    },
  };
}

/**
 * 构造 `rpc_push` 模式只读适配器（仅读内存缓存，零磁盘访问）。
 */
export function createRpcPushSourceAdapter(options: {
  readonly cfg: DeclaredOptionalSourceConfig;
  readonly getPushedSnapshot: (sourceId: string) => PushedSourceSnapshotEntry | undefined;
  readonly getBindingBoundAtMs?: () => number | null;
}): SourceAdapter {
  const { cfg, getPushedSnapshot, getBindingBoundAtMs } = options;

  return {
    sourceId: cfg.sourceId,
    displayName: cfg.displayName,
    contractVersion: cfg.contractVersion,
    kind: "optional_provider",
    readSnapshot({ scope, nowMs }) {
      const nowIso = new Date(nowMs).toISOString();
      const expectedScopeKey = buildScopeKey(scope);
      const entry = getPushedSnapshot(cfg.sourceId);
      const bindingBoundAtMs = getBindingBoundAtMs ? getBindingBoundAtMs() : null;
      const entryObservedMs = entry ? Date.parse(entry.snapshot.observedAt) : NaN;
      if (
        !entry ||
        entry.scopeKey !== expectedScopeKey ||
        entry.authGeneration !== scope.authGeneration ||
        !Number.isFinite(entryObservedMs) ||
        (bindingBoundAtMs !== null && entryObservedMs < bindingBoundAtMs)
      ) {
        return {
          sourceId: cfg.sourceId,
          contractVersion: cfg.contractVersion,
          status: "not_installed",
          observedAt: nowIso,
          reason: "尚未收到当前授权作用域的内存推送快照。",
          observations: [],
        };
      }
      return entry.snapshot;
    },
  };
}
