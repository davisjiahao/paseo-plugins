import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { z } from "zod";
import { MultiRepoMetaSchema, type MultiRepoMeta } from "../shared/schema";

export const MULTI_REPO_META_FILENAME = ".multi-repo.json";

const LEGACY_FLAT_BINDING_KEY_RE =
  /^([a-z][a-z0-9_-]{0,31})\.(issueId|issueIdentifier|projectAlias|devMode)$/;
const LEGACY_NESTED_BINDING_KEY_RE =
  /^([a-z][a-z0-9_-]{0,31})(IssueId|IssueIdentifier|ProjectAlias|DevMode)$/;

const LEGACY_BINDING_FIELDS = [
  {
    flat: "issueId",
    nested: "IssueId",
    target: "externalIssueId",
    schema: MultiRepoMetaSchema.shape.externalIssueId,
    identity: true,
    inReqCtx: true,
  },
  {
    flat: "issueIdentifier",
    nested: "IssueIdentifier",
    target: "externalIssueIdentifier",
    schema: MultiRepoMetaSchema.shape.externalIssueIdentifier,
    identity: true,
    inReqCtx: true,
  },
  {
    flat: "projectAlias",
    nested: "ProjectAlias",
    target: "externalProjectAlias",
    schema: MultiRepoMetaSchema.shape.externalProjectAlias,
    identity: false,
    inReqCtx: true,
  },
  {
    flat: "devMode",
    nested: "DevMode",
    target: "externalDevMode",
    schema: MultiRepoMetaSchema.shape.externalDevMode,
    identity: false,
    inReqCtx: false,
  },
] as const;

type BindingFieldSpec = (typeof LEGACY_BINDING_FIELDS)[number];
type BindingTargetKey = BindingFieldSpec["target"];
type VendorBucket = Partial<Record<BindingTargetKey, string>> & {
  invalid?: boolean;
  hasIdentityRaw?: boolean;
};

const FLAT_FIELD_BY_NAME = new Map<string, BindingFieldSpec>(
  LEGACY_BINDING_FIELDS.map((f) => [f.flat, f]),
);
const NESTED_FIELD_BY_NAME = new Map<string, BindingFieldSpec>(
  LEGACY_BINDING_FIELDS.map((f) => [f.nested, f]),
);

export type LegacyExternalBindingStatus =
  | "none"
  | "recovered"
  | "unverified_nested"
  | "unverified_flat_only";

export type PersistedMultiRepoMetaParseResult =
  | {
      readonly success: true;
      readonly data: MultiRepoMeta;
      readonly legacyBindingStatus: LegacyExternalBindingStatus;
    }
  | {
      readonly success: false;
      readonly error: z.ZodError<MultiRepoMeta>;
      readonly legacyBindingStatus: "none";
    };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyRaw(value: unknown): boolean {
  return value !== undefined && value !== null && !(typeof value === "string" && value.trim().length === 0);
}

function parseFieldValue(spec: BindingFieldSpec, value: unknown): string | undefined {
  if (!isNonEmptyRaw(value)) return undefined;
  const parsed = spec.schema.safeParse(value);
  return parsed.success && typeof parsed.data === "string" ? parsed.data : undefined;
}

function collectVendorBuckets(
  obj: Readonly<Record<string, unknown>>,
  regex: RegExp,
  fieldMap: ReadonlyMap<string, BindingFieldSpec>,
  reqCtxOnly = false,
): Map<string, VendorBucket> {
  const buckets = new Map<string, VendorBucket>();
  for (const [key, value] of Object.entries(obj)) {
    const match = regex.exec(key);
    if (!match || match[1] === "external" || !isNonEmptyRaw(value)) continue;
    const spec = fieldMap.get(match[2]!);
    if (!spec || (reqCtxOnly && !spec.inReqCtx)) continue;
    let bucket = buckets.get(match[1]!);
    if (!bucket) {
      bucket = {};
      buckets.set(match[1]!, bucket);
    }
    if (spec.identity) bucket.hasIdentityRaw = true;
    const parsed = parseFieldValue(spec, value);
    if (parsed) bucket[spec.target] = parsed;
    else bucket.invalid = true;
  }
  return buckets;
}

function hasIdentitySignal(buckets: ReadonlyMap<string, VendorBucket>): boolean {
  for (const bucket of buckets.values()) {
    if (bucket.hasIdentityRaw) return true;
  }
  return false;
}

function resolveProvenVendor(
  vendor: string,
  flat: VendorBucket | undefined,
  nested: VendorBucket,
  reqCtx: VendorBucket | undefined,
): { vendor: string; values: Partial<Record<BindingTargetKey, string>> } | null {
  if (!flat || flat.invalid || nested.invalid || reqCtx?.invalid) return null;
  if (Boolean(flat.externalIssueId) !== Boolean(nested.externalIssueId)) return null;

  let hasSharedCore = false;
  for (const spec of LEGACY_BINDING_FIELDS) {
    const fVal = flat[spec.target];
    const nVal = nested[spec.target];
    if (fVal && nVal && fVal !== nVal) return null;
    if (spec.inReqCtx && fVal && nVal && fVal === nVal) hasSharedCore = true;
  }
  if (!hasSharedCore) return null;

  const issueIdOk = Boolean(flat.externalIssueId && nested.externalIssueId);
  const identifierOk = Boolean(flat.externalIssueIdentifier && nested.externalIssueIdentifier);
  const projectOk = Boolean(flat.externalProjectAlias && nested.externalProjectAlias);
  const values: Partial<Record<BindingTargetKey, string>> = {};
  if (issueIdOk) values.externalIssueId = nested.externalIssueId;
  if (identifierOk || (issueIdOk && nested.externalIssueIdentifier)) {
    values.externalIssueIdentifier = nested.externalIssueIdentifier;
  }
  if (projectOk || ((issueIdOk || identifierOk) && nested.externalProjectAlias)) {
    values.externalProjectAlias = nested.externalProjectAlias;
  }
  // 历史落盘形态允许 devMode 仅存在于顶层扁平键，同源主绑定获证后直接继承
  const devMode = nested.externalDevMode ?? flat.externalDevMode;
  if (devMode) values.externalDevMode = devMode;

  if (reqCtx) {
    for (const spec of LEGACY_BINDING_FIELDS) {
      if (!spec.inReqCtx) continue;
      const rVal = reqCtx[spec.target];
      if (rVal && rVal !== values[spec.target]) return null;
    }
  }
  return { vendor, values };
}

/**
 * 仅用于服务端读取已落盘的 `workspace.metadata.multiRepo`：
 * 已有标准 `external*` 始终优先（绝不被额外旧字段污染）；缺标准字段时按扁平 `<vendor>.*` 与
 * `multiRepo.<vendor>*`（及已有 `requirementContext.<vendor>*`）单来源一致性恢复，歧义/无法证明时保持合法记录并透出状态供路由拒合并。
 */
export function safeParsePersistedMultiRepoMeta(
  rawWorkspaceMetadata: Readonly<Record<string, unknown>> | null | undefined,
): PersistedMultiRepoMetaParseResult {
  const rawMultiRepo = isPlainRecord(rawWorkspaceMetadata) ? rawWorkspaceMetadata.multiRepo : undefined;
  if (!isPlainRecord(rawMultiRepo)) {
    const parsed = MultiRepoMetaSchema.safeParse(rawMultiRepo);
    return parsed.success
      ? { success: true, data: parsed.data, legacyBindingStatus: "none" }
      : { success: false, error: parsed.error, legacyBindingStatus: "none" };
  }

  const flatByVendor = collectVendorBuckets(rawWorkspaceMetadata!, LEGACY_FLAT_BINDING_KEY_RE, FLAT_FIELD_BY_NAME);
  const nestedByVendor = collectVendorBuckets(rawMultiRepo, LEGACY_NESTED_BINDING_KEY_RE, NESTED_FIELD_BY_NAME);
  const rawReqCtx = isPlainRecord(rawMultiRepo.requirementContext) ? rawMultiRepo.requirementContext : undefined;
  const reqCtxByVendor = rawReqCtx
    ? collectVendorBuckets(rawReqCtx, LEGACY_NESTED_BINDING_KEY_RE, NESTED_FIELD_BY_NAME, true)
    : new Map<string, VendorBucket>();

  let hasCanonicalAny = false;
  let hasCanonicalIdentity = false;
  for (const spec of LEGACY_BINDING_FIELDS) {
    if (parseFieldValue(spec, rawMultiRepo[spec.target])) {
      hasCanonicalAny = true;
      if (spec.identity) hasCanonicalIdentity = true;
    }
  }

  let candidate: Record<string, unknown> = rawMultiRepo;
  let legacyBindingStatus: LegacyExternalBindingStatus = "none";

  if (!hasCanonicalAny && (flatByVendor.size > 0 || nestedByVendor.size > 0 || reqCtxByVendor.size > 0)) {
    const proven: Array<{ vendor: string; values: Partial<Record<BindingTargetKey, string>> }> = [];
    for (const [vendor, nested] of nestedByVendor) {
      const matched = resolveProvenVendor(vendor, flatByVendor.get(vendor), nested, reqCtxByVendor.get(vendor));
      if (matched) proven.push(matched);
    }

    const singleProven =
      proven.length === 1 &&
      nestedByVendor.size === 1 &&
      Array.from(reqCtxByVendor.keys()).every((v) => v === proven[0]!.vendor)
        ? proven[0]!
        : null;

    if (singleProven) {
      const nextMultiRepo: Record<string, unknown> = { ...rawMultiRepo, ...singleProven.values };
      const reqCtxVendor = reqCtxByVendor.get(singleProven.vendor);
      if (rawReqCtx && reqCtxVendor) {
        const nextReqCtx: Record<string, unknown> = { ...rawReqCtx };
        let reqChanged = false;
        for (const spec of LEGACY_BINDING_FIELDS) {
          if (!spec.inReqCtx) continue;
          if (!parseFieldValue(spec, rawReqCtx[spec.target]) && reqCtxVendor[spec.target]) {
            nextReqCtx[spec.target] = reqCtxVendor[spec.target];
            reqChanged = true;
          }
        }
        if (reqChanged) nextMultiRepo.requirementContext = nextReqCtx;
      }
      candidate = nextMultiRepo;
      legacyBindingStatus = "recovered";
    } else if (hasIdentitySignal(nestedByVendor) || hasIdentitySignal(reqCtxByVendor)) {
      legacyBindingStatus = "unverified_nested";
    } else if (hasIdentitySignal(flatByVendor)) {
      legacyBindingStatus = "unverified_flat_only";
    }
  } else if (!hasCanonicalIdentity && (hasIdentitySignal(nestedByVendor) || hasIdentitySignal(reqCtxByVendor))) {
    legacyBindingStatus = "unverified_nested";
  }

  const parsed = MultiRepoMetaSchema.safeParse(candidate);
  return parsed.success
    ? { success: true, data: parsed.data, legacyBindingStatus }
    : { success: false, error: parsed.error, legacyBindingStatus: "none" };
}

function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * T2: 按 `workspaceId` 维护进程内异步互斥锁，串行化对同一工作区的 metadata、镜像与 Git worktree 修改，
 * 防止并发读写发生后写覆盖或状态背离。
 */
const workspaceLocks = new Map<string, Promise<void>>();

export async function withWorkspaceLock<T>(
  workspaceId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = workspaceLocks.get(workspaceId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(
    () => gate,
    () => gate,
  );
  workspaceLocks.set(workspaceId, tail);

  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (workspaceLocks.get(workspaceId) === tail) {
      workspaceLocks.delete(workspaceId);
    }
  }
}

/**
 * 聚合根目录通用原子写文件函数，供 `.multi-repo.json` 与受管 `AGENTS.md` 共用。
 */
export async function writeRootFileAtomic(
  rootDir: string,
  filename: string,
  payload: string,
): Promise<string> {
  const rootStat = await fs.lstat(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`拒绝写入受管根文件 (${filename})：聚合工作区根目录不是合法物理目录 (${rootDir})`);
  }

  const targetPath = path.join(rootDir, filename);
  const tmpPrefix = filename.startsWith(".") ? filename : `.${filename}`;
  const tmpPath = path.join(rootDir, `${tmpPrefix}.tmp.${process.pid}.${crypto.randomUUID()}`);

  try {
    const fh = await fs.open(tmpPath, "wx", 0o644);
    try {
      await fh.writeFile(payload, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmpPath, targetPath);
    return targetPath;
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * 将 `.multi-repo.json` 镜像文件原子替换到聚合工作区根目录。
 */
export async function writeMetaMirrorFile(rootDir: string, meta: MultiRepoMeta): Promise<void> {
  const payload = `${JSON.stringify(meta, null, 2)}\n`;
  await writeRootFileAtomic(rootDir, MULTI_REPO_META_FILENAME, payload);
}

/**
 * 双写远端 metadata 与磁盘 `.multi-repo.json` 镜像；镜像写失败时补偿回滚远端 metadata，双失败抛出明确中文告警。
 */
export async function persistWorkspaceMetaWithRollback(
  handle: { setMetadata(patch: Record<string, unknown>): Promise<void> },
  prevMeta: MultiRepoMeta,
  nextMeta: MultiRepoMeta,
  actionLabel: string,
  beforeMirrorWrite?: () => void | Promise<void>,
  extraPatch?: Record<string, unknown>,
  rollbackExtraPatch?: Record<string, unknown>,
): Promise<void> {
  await handle.setMetadata({ multiRepo: nextMeta, ...(extraPatch ?? {}) });
  try {
    await beforeMirrorWrite?.();
    await writeMetaMirrorFile(prevMeta.rootDir, nextMeta);
  } catch (err) {
    try {
      await handle.setMetadata({ multiRepo: prevMeta, ...(rollbackExtraPatch ?? {}) });
    } catch (rollbackErr) {
      throw new Error(
        `${actionLabel} 写入镜像失败 (${formatErrorMessage(err)})，且补偿回滚远端 metadata 失败 (${formatErrorMessage(rollbackErr)})；工作区元数据可能不一致`,
      );
    }
    throw err;
  }
}
