import crypto from "node:crypto";
import type {
  WatchConflictRecord,
  WatchConflictSide,
  WatchFileHunk,
  WatchMatterRecord,
  WatchPlannedAction,
  WatchPreviewTargets,
  WatchRiskLevel,
  WatchSessionObservation,
  WatchSettledAction,
  WatchSettledScope,
  WatchSettledSideBaseline,
  WatchSettledWriterBaseline,
} from "../shared/watch-types";

export type ActiveSettledScope = WatchSettledScope;

export interface ConflictAnalysisInput {
  readonly hostId: string;
  readonly matters: readonly WatchMatterRecord[];
  readonly sessionsById: Readonly<Record<string, WatchSessionObservation>>;
  readonly existingConflicts: Readonly<Record<string, WatchConflictRecord>>;
  readonly settledScopes: Readonly<Record<string, ActiveSettledScope>>;
  readonly usedConflictIds?: ReadonlySet<string>;
  readonly changeSeq: number;
  readonly nowIso: string;
}

const READONLY_ROLES = new Set(["reviewer", "qa", "readonly", "ordinary_chat"]);

const RISK_RANK: Record<WatchRiskLevel, number> = {
  parallel_safe: 0,
  unknown: 1,
  potential_overlap: 2,
  substantive_conflict: 3,
  high_risk_duplicate: 4,
};

export function compareRiskLevel(a: WatchRiskLevel, b: WatchRiskLevel): number {
  return RISK_RANK[a] - RISK_RANK[b];
}

function normalizePath(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

/** 规范化仓库根路径（统一斜杠并去除非根尾斜杠），用于跨仓分工与覆盖隔离 */
export function normalizeRepoRoot(p: string | null | undefined): string | null {
  if (!p) return null;
  const trimmed = p.trim();
  if (!trimmed) return null;
  const norm = trimmed.replace(/\\/g, "/").replace(/^\.\//, "");
  const stripped = norm.replace(/\/+$/, "");
  return stripped || (norm.startsWith("/") ? "/" : null);
}

function writerBucketKey(
  sessionId: string,
  worktreePath: string | null | undefined,
): string {
  return `${sessionId}::${normalizeRepoRoot(worktreePath) ?? ""}`;
}

function resolveSettledScopeKind(settled: ActiveSettledScope): "action" | "code" | "plan" {
  if (settled.scopeKind) return settled.scopeKind;
  if (settled.scopeKey.startsWith("action:")) return "action";
  if (settled.scopeKey.startsWith("code:")) return "code";
  return "plan";
}

function resolveSettledRepoRoot(settled: ActiveSettledScope): string | null {
  if (resolveSettledScopeKind(settled) === "action") return null;
  if (settled.repoRoot !== undefined) {
    return normalizeRepoRoot(settled.repoRoot);
  }
  const prefix = settled.scopeKey.startsWith("code:")
    ? "code:"
    : settled.scopeKey.startsWith("plan:")
      ? "plan:"
      : "";
  if (!prefix) return null;
  const rest = settled.scopeKey.slice(prefix.length);
  const lastColon = rest.lastIndexOf(":");
  if (lastColon <= 0) return null;
  return normalizeRepoRoot(rest.slice(0, lastColon));
}

function filterSessionsForRepo(
  sessions: readonly WatchSessionObservation[],
  fallbackRepoRoot: string | null,
  scopeKind: "action" | "code" | "plan",
  targetRepoRoot: string | null,
): WatchSessionObservation[] {
  if (scopeKind === "action" || !targetRepoRoot) return [...sessions];
  return sessions.filter(
    (s) => normalizeRepoRoot(s.repoRoot ?? fallbackRepoRoot) === targetRepoRoot,
  );
}

function hunksOverlap(a: WatchFileHunk, b: WatchFileHunk): boolean {
  if (normalizePath(a.path) !== normalizePath(b.path)) return false;
  return a.lineStart <= b.lineEnd && b.lineStart <= a.lineEnd;
}

function intersectStrings(a: readonly string[], b: readonly string[]): string[] {
  const setB = new Set(b.map((x) => x.trim()).filter(Boolean));
  const out = new Set<string>();
  for (const item of a) {
    const norm = item.trim();
    if (norm && setB.has(norm)) out.add(norm);
  }
  return [...out].sort();
}

function intersectPaths(a: readonly string[], b: readonly string[]): string[] {
  const setB = new Set(b.map(normalizePath).filter(Boolean));
  const out = new Set<string>();
  for (const item of a) {
    const norm = normalizePath(item);
    if (norm && setB.has(norm)) out.add(norm);
  }
  return [...out].sort();
}

/** 聚合一个事项下所有非只读写者会话的意图/真实差异/交付动作 */
interface MatterWriteProfile {
  readonly matter: WatchMatterRecord;
  readonly primarySession: WatchSessionObservation;
  readonly writerSessions: readonly WatchSessionObservation[];
  readonly hasWriter: boolean;
  readonly repoRoot: string | null;
  readonly baseSha: string | null;
  readonly evidenceSufficient: boolean;
  readonly missingEvidenceReasons: readonly string[];
  readonly plannedFiles: readonly string[];
  readonly plannedEntrypoints: readonly string[];
  readonly plannedInterfaces: readonly string[];
  readonly dependencies: readonly string[];
  readonly inheritedFiles: readonly string[];
  readonly ownModifiedHunks: readonly WatchFileHunk[];
  readonly untrackedFiles: readonly string[];
  readonly touchedEntrypoints: readonly string[];
  readonly touchedInterfaces: readonly string[];
  readonly plannedActions: readonly WatchSessionObservation["plannedActions"][number][];
}

function buildMatterWriteProfile(
  matter: WatchMatterRecord,
  sessionsById: Readonly<Record<string, WatchSessionObservation>>,
): MatterWriteProfile | null {
  const memberSessions = matter.sessionIds
    .map((id) => sessionsById[id])
    .filter((s): s is WatchSessionObservation => Boolean(s));
  if (memberSessions.length === 0) return null;

  const primarySession =
    sessionsById[matter.primarySessionId] ?? memberSessions[0]!;
  const writerSessions = memberSessions.filter(
    (s) => !s.isOrdinaryChat && !READONLY_ROLES.has(s.role),
  );

  const uniq = (vals: string[]) => [...new Set(vals.map((v) => v.trim()).filter(Boolean))].sort();
  const uniqPaths = (vals: string[]) => [...new Set(vals.map(normalizePath).filter(Boolean))].sort();

  const missingReasons = uniq(
    memberSessions.flatMap((s) => s.missingEvidenceReasons),
  );
  const evidenceSufficient =
    memberSessions.every((s) => s.evidenceSufficient) && missingReasons.length === 0;

  return {
    matter,
    primarySession,
    writerSessions,
    hasWriter: writerSessions.length > 0,
    repoRoot: normalizeRepoRoot(matter.repoRoot),
    baseSha: matter.baseSha ?? primarySession.baseSha ?? null,
    evidenceSufficient,
    missingEvidenceReasons: missingReasons,
    plannedFiles: uniqPaths(writerSessions.flatMap((s) => s.plannedFiles)),
    plannedEntrypoints: uniq(writerSessions.flatMap((s) => s.plannedEntrypoints)),
    plannedInterfaces: uniq(writerSessions.flatMap((s) => s.plannedInterfaces)),
    dependencies: uniq(writerSessions.flatMap((s) => s.dependencies)),
    inheritedFiles: uniqPaths(writerSessions.flatMap((s) => s.inheritedFiles)),
    ownModifiedHunks: writerSessions.flatMap((s) =>
      s.ownModifiedHunks.map((h) => ({ ...h, path: normalizePath(h.path) })),
    ),
    untrackedFiles: uniqPaths(writerSessions.flatMap((s) => s.untrackedFiles)),
    touchedEntrypoints: uniq(writerSessions.flatMap((s) => s.touchedEntrypoints)),
    touchedInterfaces: uniq(writerSessions.flatMap((s) => s.touchedInterfaces)),
    plannedActions: writerSessions.flatMap((s) => s.plannedActions),
  };
}

function toConflictSide(profile: MatterWriteProfile): WatchConflictSide {
  const s = profile.primarySession;
  return {
    sessionId: s.sessionId,
    matterId: profile.matter.matterId,
    shortTitle: profile.matter.shortTitle,
    originalTitle: profile.matter.originalTitle,
    workspaceId: profile.matter.workspaceId,
    repoRoot: profile.repoRoot,
    worktreePath: s.worktreePath ?? null,
    baseSha: profile.baseSha,
    role: s.role,
  };
}

function buildPairConflictId(hostId: string, matterA: string, matterB: string): string {
  const [left, right] = [matterA, matterB].sort();
  return `conflict::${hostId}::${left}::${right}`;
}

function normalizeActionKey(kind: string, target: string): string {
  return `${kind}:${target.trim().toLowerCase()}`;
}

function actionSignature(act: WatchPlannedAction): string {
  return `${act.kind}:${act.target.trim().toLowerCase()}:${act.summary.trim()}`;
}

function uniqStrings(vals: readonly string[]): string[] {
  return [...new Set(vals.map((v) => v.trim()).filter(Boolean))].sort();
}

function uniqPaths(vals: readonly string[]): string[] {
  return [...new Set(vals.map(normalizePath).filter(Boolean))].sort();
}

function collectOverlappingAndDisjointHunkPaths(
  leftHunks: readonly WatchFileHunk[],
  rightHunks: readonly WatchFileHunk[],
): { overlapping: string[]; disjoint: string[] } {
  const leftFiles = uniqPaths(leftHunks.map((h) => h.path));
  const rightFiles = uniqPaths(rightHunks.map((h) => h.path));
  const shared = intersectPaths(leftFiles, rightFiles);
  const overlapping: string[] = [];
  const disjoint: string[] = [];
  for (const filePath of shared) {
    const hA = leftHunks.filter((h) => normalizePath(h.path) === filePath);
    const hB = rightHunks.filter((h) => normalizePath(h.path) === filePath);
    let hasLineOverlap = false;
    for (const a of hA) {
      for (const b of hB) {
        if (hunksOverlap(a, b)) {
          hasLineOverlap = true;
          break;
        }
      }
      if (hasLineOverlap) break;
    }
    if (hasLineOverlap) {
      overlapping.push(filePath);
    } else {
      disjoint.push(filePath);
    }
  }
  return { overlapping: overlapping.sort(), disjoint: disjoint.sort() };
}

function collectUntrackedCollisions(
  leftUntracked: readonly string[],
  rightUntracked: readonly string[],
  leftOwnFiles: readonly string[],
  rightOwnFiles: readonly string[],
): string[] {
  return uniqPaths([
    ...intersectPaths(leftUntracked, rightUntracked),
    ...intersectPaths(leftUntracked, rightOwnFiles),
    ...intersectPaths(rightUntracked, leftOwnFiles),
  ]);
}

function extractScopedSideBaseline(
  sessions: readonly WatchSessionObservation[],
  reserved: {
    readonly files: ReadonlySet<string>;
    readonly entrypoints: ReadonlySet<string>;
    readonly interfaces: ReadonlySet<string>;
    readonly actionKeys: ReadonlySet<string>;
  },
  scopeKind: "action" | "code" | "plan",
  targetRepoRoot: string | null,
  fallbackRepoRoot: string | null,
): WatchSettledSideBaseline {
  const scopedSessions = filterSessionsForRepo(
    sessions,
    fallbackRepoRoot,
    scopeKind,
    targetRepoRoot,
  );
  // 按写者 (sessionId, 规范化 worktreePath) 分桶保存基线，防止同事项新写者借用队友旧基线
  const buckets = new Map<
    string,
    {
      sessionId: string;
      worktreePath: string | null;
      hunks: WatchFileHunk[];
      untrackedFiles: string[];
      touchedEntrypoints: string[];
      touchedInterfaces: string[];
      plannedActions: WatchPlannedAction[];
    }
  >();

  for (const s of scopedSessions) {
    const normWt = normalizeRepoRoot(s.worktreePath);
    const key = writerBucketKey(s.sessionId, normWt);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        sessionId: s.sessionId,
        worktreePath: normWt,
        hunks: [],
        untrackedFiles: [],
        touchedEntrypoints: [],
        touchedInterfaces: [],
        plannedActions: [],
      };
      buckets.set(key, bucket);
    }
    for (const h of s.ownModifiedHunks) {
      const normPath = normalizePath(h.path);
      if (reserved.files.has(normPath)) {
        bucket.hunks.push({ ...h, path: normPath });
      }
    }
    for (const u of s.untrackedFiles) {
      const normPath = normalizePath(u);
      if (reserved.files.has(normPath)) {
        bucket.untrackedFiles.push(normPath);
      }
    }
    for (const ep of s.touchedEntrypoints) {
      const normEp = ep.trim();
      if (reserved.entrypoints.has(normEp)) {
        bucket.touchedEntrypoints.push(normEp);
      }
    }
    for (const iface of s.touchedInterfaces) {
      const normIface = iface.trim();
      if (reserved.interfaces.has(normIface)) {
        bucket.touchedInterfaces.push(normIface);
      }
    }
    for (const act of s.plannedActions) {
      if (reserved.actionKeys.has(normalizeActionKey(act.kind, act.target))) {
        bucket.plannedActions.push({ ...act });
      }
    }
  }

  const writers: WatchSettledWriterBaseline[] = [...buckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, b]) => ({
      sessionId: b.sessionId,
      worktreePath: b.worktreePath,
      hunks: b.hunks,
      untrackedFiles: uniqPaths(b.untrackedFiles),
      touchedEntrypoints: uniqStrings(b.touchedEntrypoints),
      touchedInterfaces: uniqStrings(b.touchedInterfaces),
      plannedActions: b.plannedActions,
    }));

  const hunks = writers.flatMap((w) => w.hunks);
  const untrackedFiles = uniqPaths(writers.flatMap((w) => w.untrackedFiles));
  const touchedEntrypoints = uniqStrings(writers.flatMap((w) => w.touchedEntrypoints));
  const touchedInterfaces = uniqStrings(writers.flatMap((w) => w.touchedInterfaces));
  const plannedActions = writers.flatMap((w) => w.plannedActions);
  return {
    hunks,
    untrackedFiles,
    touchedEntrypoints,
    touchedInterfaces,
    plannedActions,
    writers,
  };
}

function parsePrimaryScopeFromScopeKey(
  scopeKey: string,
  repoRoot: string | null,
  fallbackLabel: string,
): string {
  const prefix = scopeKey.startsWith("code:")
    ? "code:"
    : scopeKey.startsWith("plan:")
      ? "plan:"
      : "";
  if (prefix) {
    const rest = scopeKey.slice(prefix.length);
    if (repoRoot) {
      const normRoot = normalizePath(repoRoot);
      if (rest.startsWith(`${normRoot}:`)) {
        return rest.slice(normRoot.length + 1);
      }
    }
    const lastColon = rest.lastIndexOf(":");
    if (lastColon >= 0 && lastColon + 1 < rest.length) {
      return rest.slice(lastColon + 1);
    }
  }
  return fallbackLabel;
}

/**
 * 双方确认分工进入 both_confirmed 时，仅使用本次预览锁定的 previewTargets 截取确认时刻基线，
 * 严禁按双方当前全量交集重算范围而吞掉其他已分工或并存新冲突。
 */
export function buildSettledScopeFromConflict(params: {
  readonly conflict: WatchConflictRecord;
  readonly coordinationKey: string;
  readonly ownerSessionId: string;
  readonly otherSessionId: string;
  readonly ownerMatterId?: string;
  readonly otherMatterId?: string;
  readonly ownerSessions: readonly WatchSessionObservation[];
  readonly otherSessions: readonly WatchSessionObservation[];
  readonly nowIso: string;
}): WatchSettledScope {
  const { conflict, ownerSessions, otherSessions } = params;
  const filterWriters = (list: readonly WatchSessionObservation[]) => {
    const writers = list.filter((s) => !s.isOrdinaryChat && !READONLY_ROLES.has(s.role));
    return writers.length > 0 ? writers : list;
  };
  const ownerWriters = filterWriters(ownerSessions);
  const otherWriters = filterWriters(otherSessions);
  const fallbackRepoRoot = normalizeRepoRoot(
    conflict.sides[0].repoRoot ?? conflict.sides[1].repoRoot,
  );

  let scopeKind: "action" | "code" | "plan" = "plan";
  let settledRepoRoot: string | null = null;
  let reservedFiles: string[] = [];
  let reservedEntrypoints: string[] = [];
  let reservedInterfaces: string[] = [];
  let reservedDependencies: string[] = [];
  let reservedActions: WatchSettledAction[] = [];

  if (conflict.previewTargets) {
    // D1：严格以预览阶段锁定的分类目标为准，绝不再按双方全量交集猜类型或重算
    const pt = conflict.previewTargets;
    scopeKind = pt.scopeKind;
    settledRepoRoot =
      scopeKind === "action" ? null : normalizeRepoRoot(pt.repoRoot ?? fallbackRepoRoot);
    reservedFiles = uniqPaths(pt.files);
    reservedEntrypoints = uniqStrings(pt.entrypoints);
    reservedInterfaces = uniqStrings(pt.interfaces);
    reservedDependencies = uniqStrings(pt.dependencies);
    reservedActions = pt.actions.map((a) => ({
      kind: a.kind,
      target: a.target.trim().toLowerCase(),
    }));
  } else {
    // 兼容历史无 previewTargets 的持久化冲突记录
    const ownerHunks = ownerWriters.flatMap((s) =>
      s.ownModifiedHunks.map((h) => ({ ...h, path: normalizePath(h.path) })),
    );
    const otherHunks = otherWriters.flatMap((s) =>
      s.ownModifiedHunks.map((h) => ({ ...h, path: normalizePath(h.path) })),
    );
    const ownerOwnFiles = uniqPaths(ownerHunks.map((h) => h.path));
    const otherOwnFiles = uniqPaths(otherHunks.map((h) => h.path));
    const ownerUntracked = uniqPaths(ownerWriters.flatMap((s) => s.untrackedFiles));
    const otherUntracked = uniqPaths(otherWriters.flatMap((s) => s.untrackedFiles));
    const ownerTouchedEp = uniqStrings(ownerWriters.flatMap((s) => s.touchedEntrypoints));
    const otherTouchedEp = uniqStrings(otherWriters.flatMap((s) => s.touchedEntrypoints));
    const ownerTouchedIface = uniqStrings(ownerWriters.flatMap((s) => s.touchedInterfaces));
    const otherTouchedIface = uniqStrings(otherWriters.flatMap((s) => s.touchedInterfaces));
    const ownerPlannedFiles = uniqPaths(ownerWriters.flatMap((s) => s.plannedFiles));
    const otherPlannedFiles = uniqPaths(otherWriters.flatMap((s) => s.plannedFiles));
    const ownerPlannedEp = uniqStrings(ownerWriters.flatMap((s) => s.plannedEntrypoints));
    const otherPlannedEp = uniqStrings(otherWriters.flatMap((s) => s.plannedEntrypoints));
    const ownerPlannedIface = uniqStrings(ownerWriters.flatMap((s) => s.plannedInterfaces));
    const otherPlannedIface = uniqStrings(otherWriters.flatMap((s) => s.plannedInterfaces));
    const ownerDeps = uniqStrings(ownerWriters.flatMap((s) => s.dependencies));
    const otherDeps = uniqStrings(otherWriters.flatMap((s) => s.dependencies));

    if (conflict.scopeKey.startsWith("action:")) {
      scopeKind = "action";
      settledRepoRoot = null;
      const rest = conflict.scopeKey.slice("action:".length);
      const sep = rest.indexOf(":");
      const rawKind = sep > 0 ? rest.slice(0, sep) : "publish";
      const rawTarget = sep > 0 ? rest.slice(sep + 1) : rest;
      const validKind: WatchSettledAction["kind"] =
        rawKind === "merge" ||
        rawKind === "publish" ||
        rawKind === "deploy" ||
        rawKind === "external_notify" ||
        rawKind === "ticket"
          ? rawKind
          : "publish";
      reservedActions = [{ kind: validKind, target: rawTarget.trim().toLowerCase() }];
    } else if (conflict.scopeKey.startsWith("code:")) {
      scopeKind = "code";
      settledRepoRoot = fallbackRepoRoot;
      const { overlapping } = collectOverlappingAndDisjointHunkPaths(ownerHunks, otherHunks);
      const untracked = collectUntrackedCollisions(
        ownerUntracked,
        otherUntracked,
        ownerOwnFiles,
        otherOwnFiles,
      );
      reservedFiles = uniqPaths([...overlapping, ...untracked]);
      reservedEntrypoints = intersectStrings(ownerTouchedEp, otherTouchedEp);
      reservedInterfaces = intersectStrings(ownerTouchedIface, otherTouchedIface);
      const primary = parsePrimaryScopeFromScopeKey(
        conflict.scopeKey,
        fallbackRepoRoot,
        conflict.suggestion.scopeLabel,
      );
      const allEp = new Set([...ownerTouchedEp, ...otherTouchedEp, ...ownerPlannedEp, ...otherPlannedEp]);
      const allIface = new Set([
        ...ownerTouchedIface,
        ...otherTouchedIface,
        ...ownerPlannedIface,
        ...otherPlannedIface,
      ]);
      if (
        primary &&
        !reservedFiles.includes(normalizePath(primary)) &&
        !reservedEntrypoints.includes(primary) &&
        !reservedInterfaces.includes(primary)
      ) {
        if (allEp.has(primary)) {
          reservedEntrypoints = uniqStrings([...reservedEntrypoints, primary]);
        } else if (allIface.has(primary)) {
          reservedInterfaces = uniqStrings([...reservedInterfaces, primary]);
        } else {
          reservedFiles = uniqPaths([...reservedFiles, primary]);
        }
      }
    } else {
      scopeKind = "plan";
      settledRepoRoot = fallbackRepoRoot;
      const { disjoint } = collectOverlappingAndDisjointHunkPaths(ownerHunks, otherHunks);
      const sharedPlannedFiles = intersectPaths(ownerPlannedFiles, otherPlannedFiles);
      reservedFiles = uniqPaths([...disjoint, ...sharedPlannedFiles]);
      reservedEntrypoints = intersectStrings(ownerPlannedEp, otherPlannedEp);
      reservedInterfaces = intersectStrings(ownerPlannedIface, otherPlannedIface);
      reservedDependencies = intersectStrings(ownerDeps, otherDeps);
      const primary = parsePrimaryScopeFromScopeKey(
        conflict.scopeKey,
        fallbackRepoRoot,
        conflict.suggestion.scopeLabel,
      );
      const allEp = new Set([...ownerPlannedEp, ...otherPlannedEp, ...ownerTouchedEp, ...otherTouchedEp]);
      const allIface = new Set([
        ...ownerPlannedIface,
        ...otherPlannedIface,
        ...ownerTouchedIface,
        ...otherTouchedIface,
      ]);
      const allDeps = new Set([...ownerDeps, ...otherDeps]);
      if (
        primary &&
        !reservedFiles.includes(normalizePath(primary)) &&
        !reservedEntrypoints.includes(primary) &&
        !reservedInterfaces.includes(primary) &&
        !reservedDependencies.includes(primary)
      ) {
        if (allEp.has(primary)) {
          reservedEntrypoints = uniqStrings([...reservedEntrypoints, primary]);
        } else if (allIface.has(primary)) {
          reservedInterfaces = uniqStrings([...reservedInterfaces, primary]);
        } else if (allDeps.has(primary)) {
          reservedDependencies = uniqStrings([...reservedDependencies, primary]);
        } else {
          reservedFiles = uniqPaths([...reservedFiles, primary]);
        }
      }
    }
  }

  const reservedSets = {
    files: new Set(reservedFiles),
    entrypoints: new Set(reservedEntrypoints),
    interfaces: new Set(reservedInterfaces),
    actionKeys: new Set(reservedActions.map((a) => normalizeActionKey(a.kind, a.target))),
  };

  return {
    conflictId: conflict.conflictId,
    hostId: conflict.hostId,
    scopeKey: conflict.scopeKey,
    scopeKind,
    repoRoot: settledRepoRoot,
    ownerSessionId: params.ownerSessionId,
    otherSessionId: params.otherSessionId,
    ownerMatterId: params.ownerMatterId,
    otherMatterId: params.otherMatterId,
    coordinationKey: params.coordinationKey,
    reservedFiles,
    reservedEntrypoints,
    reservedInterfaces,
    reservedDependencies,
    reservedActions,
    nonOwnerBaseline: extractScopedSideBaseline(
      otherWriters,
      reservedSets,
      scopeKind,
      settledRepoRoot,
      fallbackRepoRoot,
    ),
    ownerBaseline: extractScopedSideBaseline(
      ownerWriters,
      reservedSets,
      scopeKind,
      settledRepoRoot,
      fallbackRepoRoot,
    ),
    settledAtVersion: conflict.evidenceVersion,
    lastConflictVersion: conflict.evidenceVersion,
    settledAt: params.nowIso,
    active: true,
    protectionActive: true,
  };
}

function mergeLineRanges(
  hunks: readonly WatchFileHunk[],
): Array<{ lineStart: number; lineEnd: number }> {
  const sorted = [...hunks].sort(
    (a, b) => a.lineStart - b.lineStart || a.lineEnd - b.lineEnd,
  );
  const merged: Array<{ lineStart: number; lineEnd: number }> = [];
  for (const b of sorted) {
    const last = merged[merged.length - 1];
    if (!last || b.lineStart > last.lineEnd + 1) {
      merged.push({ lineStart: b.lineStart, lineEnd: b.lineEnd });
    } else {
      last.lineEnd = Math.max(last.lineEnd, b.lineEnd);
    }
  }
  return merged;
}

/**
 * 校验单条当前行段是否完全被确认时刻基线覆盖：
 * - D3：当当前 hunk 与基线均带明确 symbol 时，只合并匹配相同 symbol 的基线行段检查覆盖
 *   （避免 foo 1-5 + bar 6-10 合并为 1-10 后掩盖 foo 1-10 扩段）；
 * - 无 symbol 或基线无 symbol 时沿用相邻区间合并逻辑（保持现行放行边界）。
 */
function isHunkCoveredByBaseline(
  hunk: WatchFileHunk,
  baselineHunksForPath: readonly WatchFileHunk[],
): boolean {
  if (baselineHunksForPath.length === 0) return false;
  const baselineHasAnySymbol = baselineHunksForPath.some((b) => Boolean(b.symbol));
  if (hunk.symbol && baselineHasAnySymbol) {
    const sameSymbolBaseline = baselineHunksForPath.filter(
      (b) => b.symbol === hunk.symbol,
    );
    if (sameSymbolBaseline.length === 0) return false;
    const mergedSameSymbol = mergeLineRanges(sameSymbolBaseline);
    return mergedSameSymbol.some(
      (m) => m.lineStart <= hunk.lineStart && hunk.lineEnd <= m.lineEnd,
    );
  }
  const merged = mergeLineRanges(baselineHunksForPath);
  return merged.some(
    (m) => m.lineStart <= hunk.lineStart && hunk.lineEnd <= m.lineEnd,
  );
}

/** 单写者在受保护范围内的违约检测 */
function detectWriterViolations(
  writer: WatchSessionObservation,
  baseline: {
    readonly hunks: readonly WatchFileHunk[];
    readonly untrackedFiles: readonly string[];
    readonly touchedEntrypoints: readonly string[];
    readonly touchedInterfaces: readonly string[];
    readonly plannedActions: readonly WatchPlannedAction[];
  },
  reserved: {
    readonly files: ReadonlySet<string>;
    readonly entrypoints: ReadonlySet<string>;
    readonly interfaces: ReadonlySet<string>;
    readonly actionKeys: ReadonlySet<string>;
  },
): {
  readonly violatedFiles: string[];
  readonly violatedEntrypoints: string[];
  readonly violatedInterfaces: string[];
  readonly violatedActions: string[];
} {
  const baselineHunksByPath = new Map<string, WatchFileHunk[]>();
  for (const h of baseline.hunks) {
    const norm = normalizePath(h.path);
    const list = baselineHunksByPath.get(norm) ?? [];
    list.push({ ...h, path: norm });
    baselineHunksByPath.set(norm, list);
  }
  const baselineUntracked = new Set(baseline.untrackedFiles.map(normalizePath));
  const baselineEntrypoints = new Set(baseline.touchedEntrypoints.map((x) => x.trim()));
  const baselineInterfaces = new Set(baseline.touchedInterfaces.map((x) => x.trim()));
  const baselineActionSigs = new Set(baseline.plannedActions.map(actionSignature));

  const violatedFilesSet = new Set<string>();
  for (const h of writer.ownModifiedHunks) {
    const norm = normalizePath(h.path);
    if (!reserved.files.has(norm)) continue;
    if (!isHunkCoveredByBaseline({ ...h, path: norm }, baselineHunksByPath.get(norm) ?? [])) {
      violatedFilesSet.add(norm);
    }
  }
  for (const u of writer.untrackedFiles) {
    const norm = normalizePath(u);
    if (!reserved.files.has(norm)) continue;
    if (!baselineUntracked.has(norm)) {
      violatedFilesSet.add(norm);
    }
  }

  const violatedEntrypoints = uniqStrings(
    writer.touchedEntrypoints.filter(
      (ep) => reserved.entrypoints.has(ep.trim()) && !baselineEntrypoints.has(ep.trim()),
    ),
  );
  const violatedInterfaces = uniqStrings(
    writer.touchedInterfaces.filter(
      (iface) =>
        reserved.interfaces.has(iface.trim()) && !baselineInterfaces.has(iface.trim()),
    ),
  );
  const violatedActions = uniqStrings(
    writer.plannedActions
      .filter(
        (act) =>
          reserved.actionKeys.has(normalizeActionKey(act.kind, act.target)) &&
          !baselineActionSigs.has(actionSignature(act)),
      )
      .map((act) => `${act.kind}:${act.target}`),
  );

  return {
    violatedFiles: [...violatedFilesSet].sort(),
    violatedEntrypoints,
    violatedInterfaces,
    violatedActions,
  };
}

/** 提取单侧在锁定仓库根与受保护目标内的规范化实际写入与动作证据（排除普通进展与无关文件噪声） */
function collectScopedRelevantEvidence(
  scopedWriters: readonly WatchSessionObservation[],
  reserved: {
    readonly files: ReadonlySet<string>;
    readonly entrypoints: ReadonlySet<string>;
    readonly interfaces: ReadonlySet<string>;
    readonly actionKeys: ReadonlySet<string>;
  },
) {
  return [...scopedWriters]
    .sort((a, b) =>
      writerBucketKey(a.sessionId, a.worktreePath).localeCompare(
        writerBucketKey(b.sessionId, b.worktreePath),
      ),
    )
    .map((w) => {
      const hunks = w.ownModifiedHunks
        .map((h) => ({
          path: normalizePath(h.path),
          lineStart: h.lineStart,
          lineEnd: h.lineEnd,
          symbol: h.symbol ?? null,
        }))
        .filter((h) => reserved.files.has(h.path))
        .sort(
          (a, b) =>
            a.path.localeCompare(b.path) ||
            a.lineStart - b.lineStart ||
            a.lineEnd - b.lineEnd ||
            (a.symbol ?? "").localeCompare(b.symbol ?? ""),
        );
      const untrackedFiles = uniqPaths(w.untrackedFiles).filter((p) =>
        reserved.files.has(p),
      );
      const touchedEntrypoints = uniqStrings(w.touchedEntrypoints).filter((ep) =>
        reserved.entrypoints.has(ep),
      );
      const touchedInterfaces = uniqStrings(w.touchedInterfaces).filter((iface) =>
        reserved.interfaces.has(iface),
      );
      const plannedActions = w.plannedActions
        .filter((a) => reserved.actionKeys.has(normalizeActionKey(a.kind, a.target)))
        .map(actionSignature)
        .sort();
      return {
        writerKey: writerBucketKey(w.sessionId, w.worktreePath),
        hunks,
        untrackedFiles,
        touchedEntrypoints,
        touchedInterfaces,
        plannedActions,
      };
    })
    .filter(
      (entry) =>
        entry.hunks.length > 0 ||
        entry.untrackedFiles.length > 0 ||
        entry.touchedEntrypoints.length > 0 ||
        entry.touchedInterfaces.length > 0 ||
        entry.plannedActions.length > 0,
    );
}

/**
 * 仅检测非负责方相对确认时刻基线的“确认后实质新增修改”：
 * - D4：code/plan 仅检查与分工同规范化仓库根下的写者会话；
 * - D2：按写者 (sessionId, worktreePath) 分桶独立比对，新写者从空基线起算，绝不借用队友基线；
 * - S2/R2-1：仅在已发生违约时，同步纳入非负责方与负责方在锁定仓库根与受保护目标内的规范化实际写入/动作，
 *   继续排除普通进展与无关文件噪声。
 */
function detectPostSettlementViolations(
  nonOwner: MatterWriteProfile,
  owner: MatterWriteProfile,
  settled: ActiveSettledScope,
): {
  readonly violatedFiles: string[];
  readonly violatedEntrypoints: string[];
  readonly violatedInterfaces: string[];
  readonly violatedActions: string[];
  readonly hasViolation: boolean;
  readonly relevantEvidenceSnapshot: unknown;
} {
  const scopeKind = resolveSettledScopeKind(settled);
  const settledRepoRoot = resolveSettledRepoRoot(settled);
  const scopedWriters = filterSessionsForRepo(
    nonOwner.writerSessions,
    nonOwner.repoRoot,
    scopeKind,
    settledRepoRoot,
  );

  const baseline = settled.nonOwnerBaseline ?? {
    hunks: [],
    untrackedFiles: [],
    touchedEntrypoints: [],
    touchedInterfaces: [],
    plannedActions: [],
  };
  const reserved = {
    files: new Set(settled.reservedFiles.map(normalizePath)),
    entrypoints: new Set(settled.reservedEntrypoints.map((x) => x.trim())),
    interfaces: new Set(settled.reservedInterfaces.map((x) => x.trim())),
    actionKeys: new Set(
      (settled.reservedActions ?? []).map((a) => normalizeActionKey(a.kind, a.target)),
    ),
  };

  const emptyBaseline = {
    hunks: [] as WatchFileHunk[],
    untrackedFiles: [] as string[],
    touchedEntrypoints: [] as string[],
    touchedInterfaces: [] as string[],
    plannedActions: [] as WatchPlannedAction[],
  };

  const violatedFilesSet = new Set<string>();
  const violatedEntrypointsSet = new Set<string>();
  const violatedInterfacesSet = new Set<string>();
  const violatedActionsSet = new Set<string>();

  if (baseline.writers !== undefined) {
    // D2：按写者 (sessionId, worktreePath) 分桶独立比对，再按事项合并违约
    const writerBaselineMap = new Map<string, WatchSettledWriterBaseline>();
    for (const wb of baseline.writers) {
      writerBaselineMap.set(writerBucketKey(wb.sessionId, wb.worktreePath), wb);
    }
    for (const w of scopedWriters) {
      const wb = writerBaselineMap.get(writerBucketKey(w.sessionId, w.worktreePath)) ?? emptyBaseline;
      const res = detectWriterViolations(w, wb, reserved);
      for (const f of res.violatedFiles) violatedFilesSet.add(f);
      for (const ep of res.violatedEntrypoints) violatedEntrypointsSet.add(ep);
      for (const iface of res.violatedInterfaces) violatedInterfacesSet.add(iface);
      for (const act of res.violatedActions) violatedActionsSet.add(act);
    }
  } else {
    // 兼容历史无 writers 分桶的持久化基线
    for (const w of scopedWriters) {
      const res = detectWriterViolations(w, baseline, reserved);
      for (const f of res.violatedFiles) violatedFilesSet.add(f);
      for (const ep of res.violatedEntrypoints) violatedEntrypointsSet.add(ep);
      for (const iface of res.violatedInterfaces) violatedInterfacesSet.add(iface);
      for (const act of res.violatedActions) violatedActionsSet.add(act);
    }
  }

  const violatedFiles = [...violatedFilesSet].sort();
  const violatedEntrypoints = [...violatedEntrypointsSet].sort();
  const violatedInterfaces = [...violatedInterfacesSet].sort();
  const violatedActions = [...violatedActionsSet].sort();
  const hasViolation =
    violatedFiles.length > 0 ||
    violatedEntrypoints.length > 0 ||
    violatedInterfaces.length > 0 ||
    violatedActions.length > 0;

  // R2-1：仅在持续再冲突态下同时纳入双方在锁定仓库与受保护目标内的规范化实际写入/动作
  const relevantEvidenceSnapshot = hasViolation
    ? {
        nonOwner: collectScopedRelevantEvidence(scopedWriters, reserved),
        owner: collectScopedRelevantEvidence(
          filterSessionsForRepo(
            owner.writerSessions,
            owner.repoRoot,
            scopeKind,
            settledRepoRoot,
          ),
          reserved,
        ),
      }
    : null;

  return {
    violatedFiles,
    violatedEntrypoints,
    violatedInterfaces,
    violatedActions,
    hasViolation,
    relevantEvidenceSnapshot,
  };
}

/** 判断非负责方在受保护范围内是否仍保留确认前基线或规划证据（区分撤回至基线 vs 彻底清空差异） */
function hasAnyActivityInSettledScope(
  nonOwner: MatterWriteProfile,
  settled: ActiveSettledScope,
): boolean {
  const scopeKind = resolveSettledScopeKind(settled);
  const settledRepoRoot = resolveSettledRepoRoot(settled);
  const scopedWriters = filterSessionsForRepo(
    nonOwner.writerSessions,
    nonOwner.repoRoot,
    scopeKind,
    settledRepoRoot,
  );
  const reservedFiles = new Set(settled.reservedFiles.map(normalizePath));
  const reservedEntrypoints = new Set(settled.reservedEntrypoints.map((x) => x.trim()));
  const reservedInterfaces = new Set(settled.reservedInterfaces.map((x) => x.trim()));
  const reservedDeps = new Set((settled.reservedDependencies ?? []).map((x) => x.trim()));
  const reservedActionKeys = new Set(
    (settled.reservedActions ?? []).map((a) => normalizeActionKey(a.kind, a.target)),
  );

  for (const w of scopedWriters) {
    if (w.ownModifiedHunks.some((h) => reservedFiles.has(normalizePath(h.path)))) return true;
    if (w.untrackedFiles.some((u) => reservedFiles.has(normalizePath(u)))) return true;
    if (w.plannedFiles.some((p) => reservedFiles.has(normalizePath(p)))) return true;
    if (w.touchedEntrypoints.some((ep) => reservedEntrypoints.has(ep.trim()))) return true;
    if (w.plannedEntrypoints.some((ep) => reservedEntrypoints.has(ep.trim()))) return true;
    if (w.touchedInterfaces.some((i) => reservedInterfaces.has(i.trim()))) return true;
    if (w.plannedInterfaces.some((i) => reservedInterfaces.has(i.trim()))) return true;
    if (w.dependencies.some((d) => reservedDeps.has(d.trim()))) return true;
    if (w.plannedActions.some((a) => reservedActionKeys.has(normalizeActionKey(a.kind, a.target)))) {
      return true;
    }
  }
  return false;
}

function settledToPreviewTargets(
  settled: ActiveSettledScope,
  fallbackRepoRoot: string | null,
): WatchPreviewTargets {
  const scopeKind = resolveSettledScopeKind(settled);
  return {
    scopeKind,
    repoRoot: scopeKind === "action" ? null : resolveSettledRepoRoot(settled) ?? fallbackRepoRoot,
    files: uniqPaths(settled.reservedFiles),
    entrypoints: uniqStrings(settled.reservedEntrypoints),
    interfaces: uniqStrings(settled.reservedInterfaces),
    dependencies: uniqStrings(settled.reservedDependencies ?? []),
    actions: (settled.reservedActions ?? []).map((a) => ({
      kind: a.kind,
      target: a.target.trim().toLowerCase(),
    })),
  };
}

type ConflictSlotCategory = "action" | "code_or_plan" | "unknown";

function getConflictSlotCategory(scopeKey: string): ConflictSlotCategory {
  if (scopeKey.startsWith("action:")) return "action";
  if (scopeKey.startsWith("unknown:")) return "unknown";
  return "code_or_plan";
}

function extractRepoRootFromConflict(conflict: WatchConflictRecord): string | null {
  if (conflict.previewTargets) {
    return conflict.previewTargets.scopeKind === "action"
      ? null
      : normalizeRepoRoot(conflict.previewTargets.repoRoot);
  }
  const prefix = conflict.scopeKey.startsWith("code:")
    ? "code:"
    : conflict.scopeKey.startsWith("plan:")
      ? "plan:"
      : "";
  if (!prefix) return null;
  const rest = conflict.scopeKey.slice(prefix.length);
  const lastColon = rest.lastIndexOf(":");
  if (lastColon <= 0) return null;
  return normalizeRepoRoot(rest.slice(0, lastColon));
}

function groupWritersByRepoRoot(
  writers: readonly WatchSessionObservation[],
  fallbackRepoRoot: string | null,
): Map<string | null, WatchSessionObservation[]> {
  const grouped = new Map<string | null, WatchSessionObservation[]>();
  for (const w of writers) {
    const repo = normalizeRepoRoot(w.repoRoot ?? fallbackRepoRoot);
    const list = grouped.get(repo) ?? [];
    list.push(w);
    grouped.set(repo, list);
  }
  return grouped;
}

function normalizeScopeKeyForMatch(scopeKey: string): string {
  if (scopeKey.startsWith("action:")) {
    const rest = scopeKey.slice("action:".length);
    const sep = rest.indexOf(":");
    if (sep > 0) {
      return `action:${rest.slice(0, sep)}:${rest.slice(sep + 1).trim().toLowerCase()}`;
    }
  }
  return scopeKey;
}

function settledMatchesPair(
  settled: ActiveSettledScope,
  hostId: string,
  left: MatterWriteProfile,
  right: MatterWriteProfile,
): boolean {
  if (settled.hostId && settled.hostId !== hostId) return false;
  if (settled.ownerMatterId && settled.otherMatterId) {
    return (
      (settled.ownerMatterId === left.matter.matterId &&
        settled.otherMatterId === right.matter.matterId) ||
      (settled.ownerMatterId === right.matter.matterId &&
        settled.otherMatterId === left.matter.matterId)
    );
  }
  const leftSessions = new Set(left.matter.sessionIds);
  const rightSessions = new Set(right.matter.sessionIds);
  return (
    (leftSessions.has(settled.ownerSessionId) && rightSessions.has(settled.otherSessionId)) ||
    (rightSessions.has(settled.ownerSessionId) && leftSessions.has(settled.otherSessionId))
  );
}

function conflictMatchesPair(
  conflict: WatchConflictRecord,
  hostId: string,
  leftMatterId: string,
  rightMatterId: string,
): boolean {
  if (conflict.hostId !== hostId) return false;
  const a = conflict.sides[0].matterId;
  const b = conflict.sides[1].matterId;
  return (a === leftMatterId && b === rightMatterId) || (a === rightMatterId && b === leftMatterId);
}

function resolveNonOwnerForSettled(
  settled: ActiveSettledScope,
  left: MatterWriteProfile,
  right: MatterWriteProfile,
): MatterWriteProfile | null {
  if (settled.otherMatterId === left.matter.matterId) return left;
  if (settled.otherMatterId === right.matter.matterId) return right;
  if (left.matter.sessionIds.includes(settled.otherSessionId)) return left;
  if (right.matter.sessionIds.includes(settled.otherSessionId)) return right;
  return null;
}

function addSettledToCovered(
  settled: ActiveSettledScope,
  covered: {
    files: Set<string>;
    entrypoints: Set<string>;
    interfaces: Set<string>;
    dependencies: Set<string>;
    actionKeys: Set<string>;
  },
): void {
  for (const f of settled.reservedFiles) covered.files.add(normalizePath(f));
  for (const ep of settled.reservedEntrypoints) covered.entrypoints.add(ep.trim());
  for (const iface of settled.reservedInterfaces) covered.interfaces.add(iface.trim());
  for (const dep of settled.reservedDependencies ?? []) covered.dependencies.add(dep.trim());
  for (const act of settled.reservedActions ?? []) {
    covered.actionKeys.add(normalizeActionKey(act.kind, act.target));
  }
}

function computeEvidenceFingerprint(payload: unknown): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(payload))
    .digest("hex")
    .slice(0, 16);
}

/**
 * 判断两个事项间是否存在可并行 / 潜在重叠 / 实质冲突 / 高危重复 / 未知风险。
 * 严格遵循四维判定（意图与依赖、同基线继承与真实差异、接口与入口、动作与目标），
 * 禁止仅凭标题或文件名机械判冲突；只读评审/QA 不计入写者。
 */
export function analyzeParallelConflicts(
  input: ConflictAnalysisInput,
): {
  readonly conflicts: Record<string, WatchConflictRecord>;
  readonly violatedSettledConflictIds: string[];
} {
  const profiles = input.matters
    .map((m) => buildMatterWriteProfile(m, input.sessionsById))
    .filter((p): p is MatterWriteProfile => Boolean(p))
    .sort((a, b) => a.matter.matterId.localeCompare(b.matter.matterId));

  const nextConflicts: Record<string, WatchConflictRecord> = {};
  const violatedSettledConflictIds: string[] = [];

  for (let i = 0; i < profiles.length; i += 1) {
    for (let j = i + 1; j < profiles.length; j += 1) {
      const left = profiles[i]!;
      const right = profiles[j]!;

      // 只读评审 / QA / 普通聊天不作为写者参与代码写入冲突
      if (!left.hasWriter || !right.hasWriter) {
        continue;
      }

      const baseConflictId = buildPairConflictId(
        input.hostId,
        left.matter.matterId,
        right.matter.matterId,
      );

      // 0) 逐条核对本事项对的所有已确认分工范围（支持同一事项对先后确认多个不同范围）
      //    重要：未违约的已分工范围仅覆盖自身精确受保护目标，绝不 continue 遮蔽范围外新增冲突！
      const pairSettledScopes = Object.values(input.settledScopes)
        .filter((s) => settledMatchesPair(s, input.hostId, left, right))
        .sort((a, b) => a.settledAt.localeCompare(b.settledAt) || a.conflictId.localeCompare(b.conflictId));

      const coveredActionKeys = new Set<string>();
      const makeCoveredRepo = () => ({
        files: new Set<string>(),
        entrypoints: new Set<string>(),
        interfaces: new Set<string>(),
        dependencies: new Set<string>(),
        actionKeys: coveredActionKeys,
      });
      const coveredByRepo = new Map<string, ReturnType<typeof makeCoveredRepo>>();
      const coveredNullRepo = makeCoveredRepo();
      const occupiedIds = new Set<string>();

      for (const settled of pairSettledScopes) {
        // D4：历史分工槽始终占位，避免跨仓/新槽产生 ID 冲突
        occupiedIds.add(settled.conflictId);
        const existingSettledConflict = input.existingConflicts[settled.conflictId];
        const nonOwner = resolveNonOwnerForSettled(settled, left, right);
        if (!nonOwner) continue;
        const settledOwner = nonOwner === left ? right : left;

        const settledKind = resolveSettledScopeKind(settled);
        const settledRepoRoot = resolveSettledRepoRoot(settled);

        // S3：将“保护范围与确认基线继续生效”与“旧协调键是否仍活跃”解耦
        const protectionEnabled = settled.active || settled.protectionActive !== false;
        if (!protectionEnabled) continue;

        const violation = detectPostSettlementViolations(nonOwner, settledOwner, settled);
        if (settledKind === "action") {
          for (const act of settled.reservedActions ?? []) {
            coveredActionKeys.add(normalizeActionKey(act.kind, act.target));
          }
        } else if (settledRepoRoot !== null) {
          let repoCovered = coveredByRepo.get(settledRepoRoot);
          if (!repoCovered) {
            repoCovered = makeCoveredRepo();
            coveredByRepo.set(settledRepoRoot, repoCovered);
          }
          addSettledToCovered(settled, repoCovered);
        } else {
          addSettledToCovered(settled, coveredNullRepo);
        }

        if (violation.hasViolation) {
          // 首次违约或违约撤回后再次重开：通知外层置 active=false 并标记旧协调键 reconflicted
          if (settled.active || !existingSettledConflict?.reconflictAfterSettlement) {
            violatedSettledConflictIds.push(settled.conflictId);
          }
          const violationItems = [
            ...violation.violatedFiles,
            ...violation.violatedEntrypoints,
            ...violation.violatedInterfaces,
            ...violation.violatedActions,
          ];
          const targetDesc = violationItems[0] ?? settled.scopeKey;
          const facts = [
            `先前已确认分工（v${settled.settledAtVersion}）约定由 ${settled.ownerSessionId} 负责 ${settled.scopeKey}`,
            `确认后最新差异显示非负责方 ${nonOwner.matter.shortTitle} 对受保留范围产生新增修改：${violationItems.join("、")}`,
          ];
          // D1：重开违约槽严格沿用该槽原有受保护目标，绝不吞并并存的新冲突
          const previewTargets = settledToPreviewTargets(settled, settledRepoRoot ?? left.repoRoot);
          // S2/R2-1/R2-2：持续再冲突语义指纹基于仓库根、锁定范围、双方规范化实际写入/违约证据，
          // 并由 finalizeConflictRecord 绑定本轮实际选定的有序双方身份（排除普通进展噪声）
          const reconflictEvidencePayload = {
            kind: "reconflict_v3",
            conflictId: settled.conflictId,
            scopeKey: settled.scopeKey,
            repoRoot: settledRepoRoot,
            settledOwnerSessionId: settled.ownerSessionId,
            settledOtherSessionId: settled.otherSessionId,
            leftMatterId: left.matter.matterId,
            rightMatterId: right.matter.matterId,
            previewTargets,
            violatedFiles: violation.violatedFiles,
            violatedEntrypoints: violation.violatedEntrypoints,
            violatedInterfaces: violation.violatedInterfaces,
            violatedActions: violation.violatedActions,
            relevantEvidence: violation.relevantEvidenceSnapshot,
          };
          nextConflicts[settled.conflictId] = finalizeConflictRecord({
            conflictId: settled.conflictId,
            hostId: input.hostId,
            scopeKey: settled.scopeKey,
            scopeLabel: targetDesc,
            riskLevel: "substantive_conflict",
            headline: `再次冲突 · ${nonOwner.matter.shortTitle} 再次改写已分工范围（${targetDesc}）`,
            impact: "已确认单写边界被打破，继续推进会产生真实代码覆盖或合入冲突，须重新确认分工。",
            facts,
            inference: "基于已持久化分工边界与确认基线比对，非负责方产生确认后实质新增修改，属于再次实质冲突。",
            missingEvidence: [],
            left,
            right,
            existing: existingSettledConflict,
            reconflictAfterSettlement: true,
            previewTargets,
            reconflictEvidencePayload,
            minBaseVersion: settled.lastConflictVersion ?? settled.settledAtVersion,
            changeSeq: input.changeSeq,
            nowIso: input.nowIso,
          });
        } else if (settled.active) {
          if (existingSettledConflict) {
            // 已确认分工且相对确认基线无新增违约：保留已解决记录，继续分析其他范围
            nextConflicts[settled.conflictId] = {
              ...existingSettledConflict,
              riskLevel: "parallel_safe",
              reconflictAfterSettlement: false,
            };
          }
        } else if (existingSettledConflict && hasAnyActivityInSettledScope(nonOwner, settled)) {
          // S3：非负责方将违约改动撤回至确认基线时，在原槽收起已消退违约并继续覆盖旧差异，
          // 绝不漂移生成 ::s2；若双方彻底清空差异则不留幽灵冲突，但仍保留保护范围待再次单写重开。
          nextConflicts[settled.conflictId] = {
            ...existingSettledConflict,
            riskLevel: "parallel_safe",
            reconflictAfterSettlement: false,
            coordinationPhase: "reconflicted",
            activeCoordinationKey: null,
            lastChangeSeq: existingSettledConflict.reconflictAfterSettlement
              ? input.changeSeq
              : existingSettledConflict.lastChangeSeq,
            updatedAt: existingSettledConflict.reconflictAfterSettlement
              ? input.nowIso
              : existingSettledConflict.updatedAt,
          };
        }
      }

      // D5：按目标类别匹配/分配独立未结算槽位，且同轮分配后立即占位绝不重复分配同一槽位；
      // 单个未结算代码/计划范围升级（如 E2：plan -> code）仍复用原未结算槽。
      const resolveUnsettledSlot = (
        category: ConflictSlotCategory,
        targetScopeKey: string,
        targetRepoRoot: string | null = null,
      ): {
        conflictId: string;
        existing: WatchConflictRecord | undefined;
      } => {
        const normTarget = normalizeScopeKeyForMatch(targetScopeKey);
        const pairExistingUnsettled = Object.values(input.existingConflicts)
          .filter(
            (c) =>
              !occupiedIds.has(c.conflictId) &&
              conflictMatchesPair(c, input.hostId, left.matter.matterId, right.matter.matterId),
          )
          .sort((a, b) => a.conflictId.localeCompare(b.conflictId));

        // 1) 精确匹配同 scopeKey 的既有未结算槽
        const exactMatch = pairExistingUnsettled.find(
          (c) => normalizeScopeKeyForMatch(c.scopeKey) === normTarget,
        );
        if (exactMatch) {
          occupiedIds.add(exactMatch.conflictId);
          return { conflictId: exactMatch.conflictId, existing: exactMatch };
        }

        // 2) code_or_plan / unknown 允许复用同仓同类别或可互转的既有未结算槽（保留 E2 升级兼容，防止跨仓串槽）
        if (category === "code_or_plan") {
          const sameCatMatch =
            pairExistingUnsettled.find((c) => {
              if (getConflictSlotCategory(c.scopeKey) !== "code_or_plan") return false;
              const cRepo = extractRepoRootFromConflict(c);
              return !targetRepoRoot || !cRepo || cRepo === targetRepoRoot;
            }) ??
            pairExistingUnsettled.find((c) => getConflictSlotCategory(c.scopeKey) === "unknown");
          if (sameCatMatch) {
            occupiedIds.add(sameCatMatch.conflictId);
            return { conflictId: sameCatMatch.conflictId, existing: sameCatMatch };
          }
        } else if (category === "unknown") {
          const sameCatMatch =
            pairExistingUnsettled.find((c) => getConflictSlotCategory(c.scopeKey) === "unknown") ??
            pairExistingUnsettled.find((c) => getConflictSlotCategory(c.scopeKey) === "code_or_plan");
          if (sameCatMatch) {
            occupiedIds.add(sameCatMatch.conflictId);
            return { conflictId: sameCatMatch.conflictId, existing: sameCatMatch };
          }
        }

        // 3) 分配新槽：优先 baseConflictId（避免 action 抢占已有其他类别未结算的 baseConflictId）
        const existingBase = input.existingConflicts[baseConflictId];
        const baseReservedForOtherCategory =
          Boolean(existingBase) &&
          getConflictSlotCategory(existingBase!.scopeKey) !== category &&
          !(
            (category === "code_or_plan" || category === "unknown") &&
            (getConflictSlotCategory(existingBase!.scopeKey) === "code_or_plan" ||
              getConflictSlotCategory(existingBase!.scopeKey) === "unknown")
          );
        if (
          !occupiedIds.has(baseConflictId) &&
          !input.usedConflictIds?.has(baseConflictId) &&
          !nextConflicts[baseConflictId] &&
          !baseReservedForOtherCategory
        ) {
          occupiedIds.add(baseConflictId);
          return { conflictId: baseConflictId, existing: existingBase };
        }

        const pairDigest = crypto
          .createHash("sha256")
          .update(
            `${input.hostId}::${[left.matter.matterId, right.matter.matterId].sort().join("::")}`,
          )
          .digest("hex")
          .slice(0, 12);
        let slot = 2;
        while (
          occupiedIds.has(`conflict::${pairDigest}::s${slot}`) ||
          Boolean(input.usedConflictIds?.has(`conflict::${pairDigest}::s${slot}`)) ||
          Boolean(nextConflicts[`conflict::${pairDigest}::s${slot}`]) ||
          Boolean(input.existingConflicts[`conflict::${pairDigest}::s${slot}`])
        ) {
          slot += 1;
        }
        const newId = `conflict::${pairDigest}::s${slot}`;
        occupiedIds.add(newId);
        return { conflictId: newId, existing: undefined };
      };

      // 1) 交付前动作与目标比对（跨仓同发布/合入/外发目标依然属高危重复，仅排除已分工的同一动作目标）
      //    D5：命中重复动作后绝不 continue，继续分析同批范围外代码/计划/证据不足风险，分槽并存输出
      const duplicateActionsMap = new Map<
        string,
        { kind: WatchSettledAction["kind"]; target: string; leftSummary: string; rightSummary: string }
      >();
      for (const actA of left.plannedActions) {
        for (const actB of right.plannedActions) {
          if (
            actA.kind === actB.kind &&
            actA.target.trim().toLowerCase() === actB.target.trim().toLowerCase()
          ) {
            const actionKey = normalizeActionKey(actA.kind, actA.target);
            if (!coveredActionKeys.has(actionKey) && !duplicateActionsMap.has(actionKey)) {
              duplicateActionsMap.set(actionKey, {
                kind: actA.kind,
                target: actA.target,
                leftSummary: actA.summary,
                rightSummary: actB.summary,
              });
            }
          }
        }
      }

      for (const [, dup] of [...duplicateActionsMap.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        const scopeKey = `action:${dup.kind}:${dup.target}`;
        const slot = resolveUnsettledSlot("action", scopeKey);
        const facts = [
          `${left.matter.shortTitle} 计划执行 ${dup.kind}（目标：${dup.target}，摘要：${dup.leftSummary}）`,
          `${right.matter.shortTitle} 同时计划执行 ${dup.kind}（目标：${dup.target}，摘要：${dup.rightSummary}）`,
        ];
        const previewTargets: WatchPreviewTargets = {
          scopeKind: "action",
          repoRoot: null,
          files: [],
          entrypoints: [],
          interfaces: [],
          dependencies: [],
          actions: [{ kind: dup.kind, target: dup.target.trim().toLowerCase() }],
        };
        nextConflicts[slot.conflictId] = finalizeConflictRecord({
          conflictId: slot.conflictId,
          hostId: input.hostId,
          scopeKey,
          scopeLabel: `交付目标 ${dup.target}`,
          riskLevel: "high_risk_duplicate",
          headline: `高危重复 · ${left.matter.shortTitle} 与 ${right.matter.shortTitle} 指向同一交付目标`,
          impact: `两侧准备对同一目标（${dup.target}）重复执行 ${dup.kind}，可能导致覆盖发布、重复通知或状态错乱。`,
          facts,
          inference: "基于双方交付前动作与目标声明直接比对，属于高危重复操作，建议先确认唯一执行方。",
          missingEvidence: [],
          left,
          right,
          existing: slot.existing,
          reconflictAfterSettlement: false,
          previewTargets,
          changeSeq: input.changeSeq,
          nowIso: input.nowIso,
        });
      }

      // 2) 按写者自身规范化仓库根分组（无仓根回退事项仓根），先判定异仓与缺证，再逐共同仓独立比对 code/plan
      const leftWritersByRepo = groupWritersByRepoRoot(left.writerSessions, left.repoRoot);
      const rightWritersByRepo = groupWritersByRepoRoot(right.writerSessions, right.repoRoot);
      const leftMissingRepo = leftWritersByRepo.has(null);
      const rightMissingRepo = rightWritersByRepo.has(null);
      const sharedRepos = [...leftWritersByRepo.keys()]
        .filter((r): r is string => r !== null && rightWritersByRepo.has(r))
        .sort();

      if (!leftMissingRepo && !rightMissingRepo && sharedRepos.length === 0) {
        // 双方所有写者均位于明确区分的不同仓库，且无相同交付目标 -> 可并行，不产生代码告警（保留已产出的跨仓动作告警）
        continue;
      }

      if (
        !left.evidenceSufficient ||
        !right.evidenceSufficient ||
        leftMissingRepo ||
        rightMissingRepo
      ) {
        // R2-5：任一侧明确声明 evidenceSufficient=false 但未填原因时自动补齐兜底说明，无条件产出 unknown
        const missingEvidence = [
          ...(leftMissingRepo ? [`${left.matter.shortTitle} 缺少仓库根路径（repoRoot）`] : []),
          ...(rightMissingRepo ? [`${right.matter.shortTitle} 缺少仓库根路径（repoRoot）`] : []),
          ...left.missingEvidenceReasons.map((r) => `${left.matter.shortTitle}：${r}`),
          ...right.missingEvidenceReasons.map((r) => `${right.matter.shortTitle}：${r}`),
          ...(!left.evidenceSufficient && left.missingEvidenceReasons.length === 0
            ? [`${left.matter.shortTitle} 声明证据不足（未提供具体缺失原因）`]
            : []),
          ...(!right.evidenceSufficient && right.missingEvidenceReasons.length === 0
            ? [`${right.matter.shortTitle} 声明证据不足（未提供具体缺失原因）`]
            : []),
        ];
        const effectiveMissingEvidence =
          missingEvidence.length > 0
            ? missingEvidence
            : [`${left.matter.shortTitle} 与 ${right.matter.shortTitle} 缺少完整对比依据`];
        const scopeKey = `unknown:${left.matter.matterId}:${right.matter.matterId}`;
        const slot = resolveUnsettledSlot("unknown", scopeKey, null);
        nextConflicts[slot.conflictId] = finalizeConflictRecord({
          conflictId: slot.conflictId,
          hostId: input.hostId,
          scopeKey,
          scopeLabel: "待核对范围（证据不足）",
          riskLevel: "unknown",
          headline: `风险未知 · ${left.matter.shortTitle} 与 ${right.matter.shortTitle} 缺少对比依据`,
          impact: "当前无法确认双方是否触及同一仓库或基线差异，不能当作安全并行。",
          facts: [
            `${left.matter.shortTitle}（${left.repoRoot ?? "未知仓库"}）与 ${right.matter.shortTitle}（${right.repoRoot ?? "未知仓库"}）处于并行状态`,
          ],
          inference: `因缺失关键依据（${effectiveMissingEvidence.join("；")}），先标记为未知，等待补充真实差异或仓库元数据后再判定。`,
          missingEvidence: effectiveMissingEvidence,
          left,
          right,
          existing: slot.existing,
          reconflictAfterSettlement: false,
          changeSeq: input.changeSeq,
          nowIso: input.nowIso,
        });
        continue;
      }

      // 3) R2-4：仅对双方均存在写者的每个共同规范化仓库根逐仓独立聚合、按该仓已分工集合过滤并独立分槽
      for (const repoRoot of sharedRepos) {
        const leftRepoWriters = leftWritersByRepo.get(repoRoot)!;
        const rightRepoWriters = rightWritersByRepo.get(repoRoot)!;
        const repoCovered = coveredByRepo.get(repoRoot);
        const isCoveredFile = (p: string) =>
          Boolean(repoCovered?.files.has(p)) || coveredNullRepo.files.has(p);
        const isCoveredEntrypoint = (ep: string) =>
          Boolean(repoCovered?.entrypoints.has(ep)) || coveredNullRepo.entrypoints.has(ep);
        const isCoveredInterface = (iface: string) =>
          Boolean(repoCovered?.interfaces.has(iface)) || coveredNullRepo.interfaces.has(iface);
        const isCoveredDependency = (dep: string) =>
          Boolean(repoCovered?.dependencies.has(dep)) || coveredNullRepo.dependencies.has(dep);

        const leftOwnHunks = leftRepoWriters.flatMap((s) =>
          s.ownModifiedHunks.map((h) => ({ ...h, path: normalizePath(h.path) })),
        );
        const rightOwnHunks = rightRepoWriters.flatMap((s) =>
          s.ownModifiedHunks.map((h) => ({ ...h, path: normalizePath(h.path) })),
        );
        const leftOwnFiles = uniqPaths(leftOwnHunks.map((h) => h.path));
        const rightOwnFiles = uniqPaths(rightOwnHunks.map((h) => h.path));
        const leftUntracked = uniqPaths(leftRepoWriters.flatMap((s) => s.untrackedFiles));
        const rightUntracked = uniqPaths(rightRepoWriters.flatMap((s) => s.untrackedFiles));
        const leftTouchedInterfaces = uniqStrings(
          leftRepoWriters.flatMap((s) => s.touchedInterfaces),
        );
        const rightTouchedInterfaces = uniqStrings(
          rightRepoWriters.flatMap((s) => s.touchedInterfaces),
        );
        const leftTouchedEntrypoints = uniqStrings(
          leftRepoWriters.flatMap((s) => s.touchedEntrypoints),
        );
        const rightTouchedEntrypoints = uniqStrings(
          rightRepoWriters.flatMap((s) => s.touchedEntrypoints),
        );
        const leftPlannedFiles = uniqPaths(leftRepoWriters.flatMap((s) => s.plannedFiles));
        const rightPlannedFiles = uniqPaths(rightRepoWriters.flatMap((s) => s.plannedFiles));
        const leftPlannedEntrypoints = uniqStrings(
          leftRepoWriters.flatMap((s) => s.plannedEntrypoints),
        );
        const rightPlannedEntrypoints = uniqStrings(
          rightRepoWriters.flatMap((s) => s.plannedEntrypoints),
        );
        const leftPlannedInterfaces = uniqStrings(
          leftRepoWriters.flatMap((s) => s.plannedInterfaces),
        );
        const rightPlannedInterfaces = uniqStrings(
          rightRepoWriters.flatMap((s) => s.plannedInterfaces),
        );
        const leftDependencies = uniqStrings(leftRepoWriters.flatMap((s) => s.dependencies));
        const rightDependencies = uniqStrings(rightRepoWriters.flatMap((s) => s.dependencies));

        // 3a) 同文件同段双写 / 同文件不同行检查
        const { overlapping: rawOverlapping, disjoint: rawDisjoint } =
          collectOverlappingAndDisjointHunkPaths(leftOwnHunks, rightOwnHunks);
        const overlappingList = rawOverlapping.filter((p) => !isCoveredFile(p));
        const disjointList = rawDisjoint.filter((p) => !isCoveredFile(p));

        // 3b) 未跟踪文件同路径冲突（或一方未跟踪文件撞上另一方已改文件）
        const untrackedCollisions = collectUntrackedCollisions(
          leftUntracked,
          rightUntracked,
          leftOwnFiles,
          rightOwnFiles,
        ).filter((p) => !isCoveredFile(p));

        // 3c) 不同文件但触及同一接口/契约或同一入口的真实修改
        const sharedTouchedInterfaces = intersectStrings(
          leftTouchedInterfaces,
          rightTouchedInterfaces,
        ).filter((x) => !isCoveredInterface(x));
        const sharedTouchedEntrypoints = intersectStrings(
          leftTouchedEntrypoints,
          rightTouchedEntrypoints,
        ).filter((x) => !isCoveredEntrypoint(x));

        // 3d) 开工前计划意图与跨树入口/接口/依赖重叠
        const sharedPlannedFiles = intersectPaths(leftPlannedFiles, rightPlannedFiles).filter(
          (p) => !isCoveredFile(p),
        );
        const sharedPlannedEntrypoints = intersectStrings(
          leftPlannedEntrypoints,
          rightPlannedEntrypoints,
        ).filter((x) => !isCoveredEntrypoint(x));
        const sharedPlannedInterfaces = intersectStrings(
          leftPlannedInterfaces,
          rightPlannedInterfaces,
        ).filter((x) => !isCoveredInterface(x));
        const sharedDependencies = intersectStrings(leftDependencies, rightDependencies).filter(
          (x) => !isCoveredDependency(x),
        );

        const leftRepoBaseSha =
          leftRepoWriters.find((w) => w.baseSha)?.baseSha ?? left.baseSha ?? "unknown";
        const rightRepoBaseSha =
          rightRepoWriters.find((w) => w.baseSha)?.baseSha ?? right.baseSha ?? "unknown";

        // 4) 实质冲突判定（同段双写 / 未跟踪同路径碰撞 / 异文件同接口真实双改 / 同入口真实双改）
        if (
          overlappingList.length > 0 ||
          untrackedCollisions.length > 0 ||
          sharedTouchedInterfaces.length > 0 ||
          sharedTouchedEntrypoints.length > 0
        ) {
          const reasons: string[] = [];
          if (overlappingList.length > 0) {
            reasons.push(`同文件同代码段双写：${overlappingList.join("、")}`);
          }
          if (untrackedCollisions.length > 0) {
            reasons.push(`未跟踪文件路径碰撞：${untrackedCollisions.join("、")}`);
          }
          if (sharedTouchedInterfaces.length > 0) {
            reasons.push(`不同文件同时改动同一接口/契约：${sharedTouchedInterfaces.join("、")}`);
          }
          if (sharedTouchedEntrypoints.length > 0) {
            reasons.push(`跨工作树同时改写同一入口：${sharedTouchedEntrypoints.join("、")}`);
          }

          const primaryScope =
            sharedTouchedEntrypoints[0] ??
            sharedTouchedInterfaces[0] ??
            overlappingList[0] ??
            untrackedCollisions[0]!;
          const scopeKey = `code:${repoRoot}:${primaryScope}`;
          const slot = resolveUnsettledSlot("code_or_plan", scopeKey, repoRoot);
          const previewTargets: WatchPreviewTargets = {
            scopeKind: "code",
            repoRoot,
            files: uniqPaths([...overlappingList, ...untrackedCollisions]),
            entrypoints: uniqStrings(sharedTouchedEntrypoints),
            interfaces: uniqStrings(sharedTouchedInterfaces),
            dependencies: [],
            actions: [],
          };
          const facts = [
            `双方位于同一仓库（${repoRoot}，基线 ${leftRepoBaseSha} / ${rightRepoBaseSha}）`,
            ...reasons,
          ];
          nextConflicts[slot.conflictId] = finalizeConflictRecord({
            conflictId: slot.conflictId,
            hostId: input.hostId,
            scopeKey,
            scopeLabel: primaryScope,
            riskLevel: "substantive_conflict",
            headline: `实质冲突 · ${left.matter.shortTitle} 与 ${right.matter.shortTitle} 存在真实改动冲突`,
            impact: "双方已对同一代码段、接口契约或未跟踪路径产生实质写入，后合入改动将直接冲突或覆盖前一个。",
            facts,
            inference: "基于双方自身差异（已排除同基线继承文件）直接比对，确认属于实质冲突，建议立刻定单写分工。",
            missingEvidence: [],
            left,
            right,
            existing: slot.existing,
            reconflictAfterSettlement: false,
            previewTargets,
            changeSeq: input.changeSeq,
            nowIso: input.nowIso,
          });
          continue;
        }

        // 5) 潜在重叠判定（同文件不同行 / 跨树计划改同一入口或文件 / 共享计划接口或依赖）
        if (
          disjointList.length > 0 ||
          sharedPlannedEntrypoints.length > 0 ||
          sharedPlannedInterfaces.length > 0 ||
          sharedPlannedFiles.length > 0 ||
          sharedDependencies.length > 0
        ) {
          const reasons: string[] = [];
          if (disjointList.length > 0) {
            reasons.push(`同文件不同代码段改动：${disjointList.join("、")}`);
          }
          if (sharedPlannedEntrypoints.length > 0) {
            reasons.push(`双方计划接管同一入口：${sharedPlannedEntrypoints.join("、")}`);
          }
          if (sharedPlannedInterfaces.length > 0) {
            reasons.push(`双方计划改动同一接口：${sharedPlannedInterfaces.join("、")}`);
          }
          if (sharedPlannedFiles.length > 0) {
            reasons.push(`双方计划写入同一文件：${sharedPlannedFiles.join("、")}`);
          }
          if (sharedDependencies.length > 0) {
            reasons.push(`存在上下游依赖交集：${sharedDependencies.join("、")}`);
          }
          const primaryScope =
            sharedPlannedEntrypoints[0] ??
            sharedPlannedInterfaces[0] ??
            disjointList[0] ??
            sharedPlannedFiles[0] ??
            sharedDependencies[0]!;
          const scopeKey = `plan:${repoRoot}:${primaryScope}`;
          const slot = resolveUnsettledSlot("code_or_plan", scopeKey, repoRoot);
          const previewTargets: WatchPreviewTargets = {
            scopeKind: "plan",
            repoRoot,
            files: uniqPaths([...disjointList, ...sharedPlannedFiles]),
            entrypoints: uniqStrings(sharedPlannedEntrypoints),
            interfaces: uniqStrings(sharedPlannedInterfaces),
            dependencies: uniqStrings(sharedDependencies),
            actions: [],
          };
          const facts = [
            `双方位于同一仓库（${repoRoot}），工作区不同但最终将合回同一分支/入口`,
            ...reasons,
          ];
          nextConflicts[slot.conflictId] = finalizeConflictRecord({
            conflictId: slot.conflictId,
            hostId: input.hostId,
            scopeKey,
            scopeLabel: primaryScope,
            riskLevel: "potential_overlap",
            headline: `等你定分工 · ${left.matter.shortTitle} 与 ${right.matter.shortTitle} 存在潜在重叠`,
            impact: "目前属于计划重叠或同文件不同段修改，尚未形成同段覆盖，但后合入仍可能互相影响。",
            facts,
            inference: "基于计划写入范围与非重叠行段推断存在合入重叠风险，建议先约定入口归属，其余开发照常。",
            missingEvidence: [],
            left,
            right,
            existing: slot.existing,
            reconflictAfterSettlement: false,
            previewTargets,
            changeSeq: input.changeSeq,
            nowIso: input.nowIso,
          });
          continue;
        }
      }

      // 6) 仅共享同基线继承差异（inheritedFiles）或完全不同模块 -> 可并行，不生成阻塞告警
    }
  }

  return { conflicts: nextConflicts, violatedSettledConflictIds };
}

function finalizeConflictRecord(params: {
  readonly conflictId: string;
  readonly hostId: string;
  readonly scopeKey: string;
  readonly scopeLabel: string;
  readonly riskLevel: WatchRiskLevel;
  readonly headline: string;
  readonly impact: string;
  readonly facts: string[];
  readonly inference: string;
  readonly missingEvidence: string[];
  readonly left: MatterWriteProfile;
  readonly right: MatterWriteProfile;
  readonly existing: WatchConflictRecord | undefined;
  readonly reconflictAfterSettlement: boolean;
  readonly previewTargets?: WatchPreviewTargets;
  readonly reconflictEvidencePayload?: unknown;
  readonly minBaseVersion?: number;
  readonly changeSeq: number;
  readonly nowIso: string;
}): WatchConflictRecord {
  const { left, right, existing } = params;
  // 稳定选择负责方：优先保留名称含“路由/入口”或字典序较早的会话，确保可预期、可复现
  const owner =
    /路由|入口|router/i.test(left.matter.shortTitle) &&
    !/路由|入口|router/i.test(right.matter.shortTitle)
      ? left
      : /路由|入口|router/i.test(right.matter.shortTitle) &&
          !/路由|入口|router/i.test(left.matter.shortTitle)
        ? right
        : left;
  const other = owner === left ? right : left;

  // R2-2：将本轮实际选定的有序双方身份（sessionId + matterId）直接绑定进证据指纹
  const selectedOrderedSides = {
    selectedOwnerSessionId: owner.primarySession.sessionId,
    selectedOtherSessionId: other.primarySession.sessionId,
    selectedOwnerMatterId: owner.matter.matterId,
    selectedOtherMatterId: other.matter.matterId,
  };

  const fingerprint =
    params.reconflictAfterSettlement && params.reconflictEvidencePayload !== undefined
      ? computeEvidenceFingerprint({
          ...(params.reconflictEvidencePayload as Record<string, unknown>),
          ...selectedOrderedSides,
        })
      : computeEvidenceFingerprint({
          scopeKey: params.scopeKey,
          riskLevel: params.riskLevel,
          reconflictAfterSettlement: params.reconflictAfterSettlement,
          ...selectedOrderedSides,
          previewTargets: params.previewTargets ?? null,
          facts: params.facts,
          missingEvidence: params.missingEvidence,
          leftEv: left.matter.evidenceVersion,
          rightEv: right.matter.evidenceVersion,
        });

  const reconflictTransition =
    params.reconflictAfterSettlement && !existing?.reconflictAfterSettlement;
  const changed =
    !existing ||
    existing.evidenceFingerprint !== fingerprint ||
    existing.riskLevel !== params.riskLevel ||
    existing.scopeKey !== params.scopeKey ||
    reconflictTransition;

  const baseVersion = Math.max(existing?.evidenceVersion ?? 0, params.minBaseVersion ?? 0);
  const evidenceVersion = existing
    ? changed
      ? baseVersion + 1
      : existing.evidenceVersion
    : baseVersion > 0
      ? baseVersion + 1
      : 1;

  // 若先前稍后看，但风险级别上升或发生再冲突，清除 snoozed 标记以重新提醒
  const escalated =
    Boolean(existing?.snoozedRiskLevel) &&
    (compareRiskLevel(params.riskLevel, existing!.snoozedRiskLevel!) > 0 ||
      params.reconflictAfterSettlement);

  const snoozedAtVersion = escalated
    ? null
    : (existing?.snoozedAtVersion ?? null);
  const snoozedRiskLevel = escalated
    ? null
    : (existing?.snoozedRiskLevel ?? null);

  const coordinationPhase =
    params.reconflictAfterSettlement && changed
      ? "reconflicted"
      : changed
        ? "suggested"
        : (existing?.coordinationPhase ??
          (params.reconflictAfterSettlement ? "reconflicted" : "suggested"));

  return {
    conflictId: params.conflictId,
    hostId: params.hostId,
    scopeKey: params.scopeKey,
    riskLevel: params.riskLevel,
    headline: params.headline,
    impact: params.impact,
    facts: params.facts,
    inference: params.inference,
    missingEvidence: params.missingEvidence,
    sides: [toConflictSide(owner), toConflictSide(other)],
    suggestion: {
      scopeKey: params.scopeKey,
      scopeLabel: params.scopeLabel,
      ownerSessionId: owner.primarySession.sessionId,
      ownerShortTitle: owner.matter.shortTitle,
      ownerDuty: `负责 ${params.scopeLabel} 的统一改动与入口接入。`,
      otherSessionId: other.primarySession.sessionId,
      otherShortTitle: other.matter.shortTitle,
      otherKeepDuty: `保留现有非重叠改动，暂不修改 ${params.scopeLabel}，继续推进其余模块与测试。`,
      stopCondition: "若任一方已有新改动或再次触及保留范围，立即停下核对并重新提醒。",
      nonGoals: "仅限本次。若已有新改动，先停下核对；双方确认前不算解决。不合并、不发布。",
    },
    ...(params.previewTargets ? { previewTargets: params.previewTargets } : {}),
    evidenceVersion,
    evidenceFingerprint: fingerprint,
    reconflictAfterSettlement: params.reconflictAfterSettlement,
    snoozedAtVersion,
    snoozedRiskLevel,
    coordinationPhase,
    activeCoordinationKey:
      changed || reconflictTransition
        ? null
        : (existing?.activeCoordinationKey ?? null),
    lastChangeSeq: changed ? params.changeSeq : (existing?.lastChangeSeq ?? params.changeSeq),
    updatedAt: changed ? params.nowIso : (existing?.updatedAt ?? params.nowIso),
  };
}
