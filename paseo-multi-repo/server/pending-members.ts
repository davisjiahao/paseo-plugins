import crypto from "node:crypto";
import {
  type CreateRepoSpec,
  type DropPendingMemberInput,
  DropPendingMemberInputSchema,
  type DropPendingMemberOutput,
  type MultiRepoMeta,
  MultiRepoMetaSchema,
  type PendingRepoMember,
  type RepoBinding,
  type RetryPendingMemberInput,
  RetryPendingMemberInputSchema,
  type RetryPendingMemberOutput,
  type ServiceAuditEntry,
} from "../shared/schema";
import {
  appendEventToOutbox,
  isV2ManagedAssistantWorkspace,
  syncProjectStateWithRepos,
} from "./assistant-events";
import { resolveSafeWorktreeDir, runGit } from "./git-exec";
import {
  defaultMultiRepoIndex,
  emitWorkspaceTopologyChanged,
  reconcileInterruptedPendingMembers,
} from "./multi-repo-index";
import {
  RESERVED_ROOT_FILENAMES,
  type ProvisionerMutationOptions,
  type ProvisionerPaseoApi,
  type WorktreeAttempt,
  appendServiceAuditLog,
  assertValidGitRepo,
  classifyWorktreeCreationFailure,
  cleanupInterruptedPendingMemberWorktree,
  createSingleWorktree,
  isPendingMemberActiveInProcess,
  isPendingMemberOwnedByAttachedRepos,
  listBranches,
  lstatOrNull,
  persistWorkspaceMetaWithRollback,
  readWorkspaceMultiRepoMeta,
  realpathSafe,
  removeDetachedMemberByRepoRoot,
  resolveGitCommonDirSafe,
  rollbackWorktrees,
  scheduleLockedAssistantEventDelivery,
  verifySingleRepoOwnership,
  verifyWorkspaceOwnership,
  withActivePendingMember,
  withWorkspaceLock,
} from "./provisioner";
import { sanitizeRecord, sanitizeSecrets } from "./secret-sanitizer";

export { reconcileInterruptedPendingMembers };

function buildMetaWithUpdatedPendingMembers(
  meta: MultiRepoMeta,
  nextPending: PendingRepoMember[],
): MultiRepoMeta {
  const { pendingMembers: _prevPending, ...rest } = meta;
  return MultiRepoMetaSchema.parse({
    ...rest,
    ...(nextPending.length > 0 ? { pendingMembers: nextPending } : {}),
  });
}

/**
 * Phase 2：单仓局部重试 `failed` / `interrupted` 状态的 `pendingMember`。
 * - 在 `withWorkspaceLock` 下执行宿主 strictRefresh 与工作区所有权校验；
 * - 校验目录归属与分支占用，复用 `createSingleWorktree` / 同源去重逻辑幂等挂回；
 * - 成功后将成员从 `pendingMembers` 移入 `repos` 并双写 metadata + `.multi-repo.json` + 更新 `MultiRepoIndex`；
 * - 再次失败时回滚本次新建资源（不删既有无关目录），持久化 `attempts + 1` 与最新脱敏 `failure`。
 */
export async function retryPendingMember(
  paseo: ProvisionerPaseoApi,
  rawInput: RetryPendingMemberInput,
  opts: ProvisionerMutationOptions = {},
): Promise<RetryPendingMemberOutput> {
  const input = RetryPendingMemberInputSchema.parse(rawInput);
  const index = opts.index ?? defaultMultiRepoIndex;

  return withWorkspaceLock(input.workspaceId, async () => {
    const { handle, meta, workspaceDirectory } = await readWorkspaceMultiRepoMeta(
      paseo,
      input.workspaceId,
      { strictRefresh: true },
    );
    const { realRootDir } = await verifyWorkspaceOwnership(
      { directory: workspaceDirectory },
      meta,
      opts.baseDir,
    );

    const target = (meta.pendingMembers ?? []).find((item) => item.memberId === input.memberId);
    if (!target) {
      throw new Error(`[PENDING_MEMBER_NOT_FOUND] 未找到待重试成员 (${input.memberId})`);
    }
    const isStaleInProgress = target.state === "creating" || target.state === "queued";
    if (target.state !== "failed" && target.state !== "interrupted" && !isStaleInProgress) {
      throw new Error(
        `[PENDING_MEMBER_INVALID_STATE] 成员 "${target.alias}" 当前状态为 ${target.state}，仅 failed 或 interrupted 状态允许重试`,
      );
    }
    if (isStaleInProgress && isPendingMemberActiveInProcess(input.workspaceId, target.memberId)) {
      throw new Error(
        `[PENDING_MEMBER_INVALID_STATE] 成员 "${target.alias}" 当前正在执行中 (${target.state})，暂不允许重试`,
      );
    }

    return withActivePendingMember(input.workspaceId, target.memberId, async () => {
      const attempts: WorktreeAttempt[] = [];
      let metadataCommitted = false;
      let committedMeta = meta;

    try {
      const normalizedAlias = target.alias.trim().toLowerCase();
      if (RESERVED_ROOT_FILENAMES.has(normalizedAlias)) {
        throw new Error(`子仓别名与多仓工作区保留文件冲突: ${target.alias}`);
      }

      const repoRoot = await assertValidGitRepo(target.repoRoot);
      const candidateRealRoot = await realpathSafe(repoRoot);
      const candidateCommonDir = await resolveGitCommonDirSafe(repoRoot);

      // 1. 幂等/同源去重检查：若同仓库已合法挂载在同别名下则直接幂等收口；若不同别名重复挂载则拒绝
      for (const existing of committedMeta.repos) {
        const existingRealRoot = await realpathSafe(existing.repoRoot);
        const existingCommonDir = candidateCommonDir
          ? (await resolveGitCommonDirSafe(existing.repoRoot)) ??
            (await resolveGitCommonDirSafe(existing.worktreePath))
          : null;
        const isSameRepo =
          existingRealRoot === candidateRealRoot ||
          (candidateCommonDir !== null && existingCommonDir === candidateCommonDir);

        if (isSameRepo) {
          if (existing.alias.trim().toLowerCase() === normalizedAlias) {
            const ownership = await verifySingleRepoOwnership(realRootDir, committedMeta.rootDir, existing, {
              requireExistingWorktree: true,
            });
            if (ownership.valid) {
              const remainingPending = (committedMeta.pendingMembers ?? []).filter(
                (item) => item.memberId !== target.memberId,
              );
              const nextDetached = await removeDetachedMemberByRepoRoot(
                committedMeta.detachedMembers,
                repoRoot,
                candidateRealRoot,
              );
              const {
                pendingMembers: _prevPending,
                detachedMembers: _prevDetached,
                ...restMeta
              } = committedMeta;
              const nextMeta = MultiRepoMetaSchema.parse({
                ...restMeta,
                ...(remainingPending.length > 0 ? { pendingMembers: remainingPending } : {}),
                ...(nextDetached && nextDetached.length > 0 ? { detachedMembers: nextDetached } : {}),
              });
              await persistWorkspaceMetaWithRollback(
                handle,
                committedMeta,
                nextMeta,
                "retryPendingMember(idempotent)",
              );
              committedMeta = nextMeta;
              metadataCommitted = true;
              index.set(input.workspaceId, nextMeta);
              return {
                result: {
                  workspaceId: input.workspaceId,
                  memberId: target.memberId,
                  added: existing,
                  meta: nextMeta,
                },
                pendingDelivery: null,
              };
            }
          }
          throw new Error(
            `[REPO_ALREADY_ATTACHED] 该 Git 仓库已以别名 "${existing.alias}" 挂载到当前工作区`,
          );
        }
      }

      const duplicateAlias = committedMeta.repos.some(
        (item) => item.alias.trim().toLowerCase() === normalizedAlias,
      );
      if (duplicateAlias) {
        throw new Error(`工作区已存在别名 "${target.alias}"`);
      }

      if (isStaleInProgress) {
        // P1 #5 & #5a：接管前次已退出/中断的 creating/queued 成员；若目标路径/同仓别名已归属正式 repos[] 则严禁清理磁盘 worktree
        const ownedByAttached = await isPendingMemberOwnedByAttachedRepos(
          committedMeta.rootDir,
          committedMeta.repos,
          target,
        );
        if (!ownedByAttached) {
          await cleanupInterruptedPendingMemberWorktree({
            realRootDir,
            metaRootDir: committedMeta.rootDir,
            member: target,
            attachedRepos: committedMeta.repos,
            allowBranchRollback:
              target.role !== "reference" &&
              (target.branchMode === "branch-off" || Boolean(opts.createBranchOnly)),
          });
        }
        const reclaimedPending = (committedMeta.pendingMembers ?? []).map((item) =>
          item.memberId === target.memberId ? { ...item, state: "interrupted" as const } : item,
        );
        const reclaimedMeta = buildMetaWithUpdatedPendingMembers(committedMeta, reclaimedPending);
        await persistWorkspaceMetaWithRollback(
          handle,
          committedMeta,
          reclaimedMeta,
          "retryPendingMember(reclaim)",
        );
        committedMeta = reclaimedMeta;
        index.set(input.workspaceId, reclaimedMeta);
      }

      const worktreePath = resolveSafeWorktreeDir(committedMeta.rootDir, target.alias);
      const existingWtStat = await lstatOrNull(worktreePath);
      let added: RepoBinding;

      if (existingWtStat) {
        const isReference = target.role === "reference";
        // 目标目录已存在（可能上次中断前已建出 worktree 或被外部占用）：严格校验双向所有权与分支占有，绝不误删磁盘目录
        const candidateBinding: RepoBinding = {
          id: crypto.randomUUID(),
          projectId: target.projectId,
          alias: target.alias,
          repoRoot,
          worktreePath,
          baseBranch: target.baseBranch,
          branch: target.branch,
          ...(target.role ? { role: target.role } : {}),
          ...(target.serviceMeta ? { serviceMeta: sanitizeRecord(target.serviceMeta) } : {}),
        };
        const ownership = await verifySingleRepoOwnership(realRootDir, committedMeta.rootDir, candidateBinding, {
          requireExistingWorktree: true,
        });
        if (!ownership.valid) {
          throw new Error(
            `[WORKTREE_OWNERSHIP_INVALID] 目标目录归属校验失败，拒绝挂回: ${ownership.reason ?? worktreePath}`,
          );
        }

        const checkedOutBranch = (
          await runGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
            allowExit: [1],
          })
        ).trim();
        if (isReference) {
          if (checkedOutBranch !== "") {
            throw new Error(
              `[BRANCH_CONFLICT] 只读参考仓已有 worktree 当前分支 (${checkedOutBranch}) 非 detached HEAD，拒绝挂回`,
            );
          }
        } else {
          const realWtPath = await realpathSafe(worktreePath);
          const branchInfo = await listBranches(repoRoot);
          const holder = Object.hasOwn(branchInfo.occupiedByWorktrees, target.branch)
            ? branchInfo.occupiedByWorktrees[target.branch]
            : undefined;
          if (holder && (await realpathSafe(holder)) !== realWtPath) {
            throw new Error(
              `[BRANCH_CONFLICT] 分支 "${target.branch}" 已被现有 worktree 占用 (${holder})`,
            );
          }
          if (checkedOutBranch !== target.branch) {
            throw new Error(
              `[BRANCH_CONFLICT] 已有 worktree 当前分支 (${checkedOutBranch || "DETACHED"}) 与目标分支 "${target.branch}" 不一致`,
            );
          }
        }
        added = candidateBinding;
      } else {
        // P1 #5：创建 worktree 写盘前先持久化 creating 状态，确保中途崩溃后可由重启预热识别为 interrupted
        const creatingPending = (committedMeta.pendingMembers ?? []).map((item) =>
          item.memberId === target.memberId ? { ...item, state: "creating" as const } : item,
        );
        const creatingMeta = buildMetaWithUpdatedPendingMembers(committedMeta, creatingPending);
        await persistWorkspaceMetaWithRollback(
          handle,
          committedMeta,
          creatingMeta,
          "retryPendingMember(creating)",
        );
        committedMeta = creatingMeta;
        index.set(input.workspaceId, creatingMeta);

        const spec: CreateRepoSpec = {
          projectId: target.projectId,
          repoRoot: target.repoRoot,
          alias: target.alias,
          baseBranch: target.baseBranch,
          branch: target.branch,
          ...(target.branchMode ? { branchMode: target.branchMode } : {}),
          ...(target.role ? { role: target.role } : {}),
          ...(target.serviceMeta ? { serviceMeta: sanitizeRecord(target.serviceMeta) } : {}),
        };
        await createSingleWorktree(
          repoRoot,
          worktreePath,
          spec,
          (attempt) => {
            attempts.push(attempt);
          },
          { createBranchOnly: opts.createBranchOnly },
        );
        added = {
          id: crypto.randomUUID(),
          projectId: target.projectId,
          alias: target.alias,
          repoRoot,
          worktreePath,
          baseBranch: target.baseBranch,
          branch:
            target.role === "reference"
              ? (target.baseBranch.trim() || target.branch.trim())
              : target.branch,
          ...(target.role ? { role: target.role } : {}),
          ...(target.serviceMeta ? { serviceMeta: sanitizeRecord(target.serviceMeta) } : {}),
        };
      }

      const auditEntry: ServiceAuditEntry = {
        id: crypto.randomUUID(),
        at: new Date().toISOString(),
        action: "attach",
        actorType: opts.actor?.type ?? "human",
        ...(opts.actor?.agentId ? { actorAgentId: opts.actor.agentId } : {}),
        repoId: added.id,
        alias: added.alias,
        repoRoot: added.repoRoot,
        branch: added.branch,
        reason: "retryPendingMember",
      };

      const remainingPending = (committedMeta.pendingMembers ?? []).filter(
        (item) => item.memberId !== target.memberId,
      );
      const nextDetached = await removeDetachedMemberByRepoRoot(
        committedMeta.detachedMembers,
        repoRoot,
        candidateRealRoot,
      );
      const {
        pendingMembers: _prevPending,
        detachedMembers: _prevDetached,
        ...restMeta
      } = committedMeta;
      const draftNextMeta = MultiRepoMetaSchema.parse({
        ...restMeta,
        ...(remainingPending.length > 0 ? { pendingMembers: remainingPending } : {}),
        ...(nextDetached && nextDetached.length > 0 ? { detachedMembers: nextDetached } : {}),
        repos: [...committedMeta.repos, added],
        serviceAuditLog: appendServiceAuditLog(committedMeta.serviceAuditLog, auditEntry),
      });

      let nextMeta = draftNextMeta;
      let retryAttachedEvent: ReturnType<typeof appendEventToOutbox>["event"] | undefined;
      if (isV2ManagedAssistantWorkspace(draftNextMeta)) {
        const syncedState = await syncProjectStateWithRepos(draftNextMeta, {
          workspaceId: input.workspaceId,
          refreshStandards: true,
        });
        const withState: MultiRepoMeta = {
          ...draftNextMeta,
          ...(syncedState ? { projectState: syncedState } : {}),
        };
        const devAuth = syncedState?.owner.devAuthorization;
        const appended = appendEventToOutbox(
          withState,
          {
            dedupKey: `member_attached:${input.workspaceId}:${added.id}`,
            kind: "member_attached",
            workspaceId: input.workspaceId,
            summary: `重挂成员仓库 ${added.alias} 成功，已刷新项目上下文与逐仓规范${devAuth?.status === "pending" && devAuth.requiredDirective ? `；仓库范围已更新，如需开发请回复：${devAuth.requiredDirective}` : ""}`,
            devAuthorizationRequired: devAuth?.status !== "authorized",
            payload: {
              repoId: added.id,
              alias: added.alias,
              worktreePath: added.worktreePath,
              branch: added.branch,
              ...(devAuth?.scopeDigest ? { scopeDigest: devAuth.scopeDigest } : {}),
              ...(devAuth?.requiredDirective ? { requiredDirective: devAuth.requiredDirective } : {}),
            },
          },
          new Date().toISOString(),
        );
        if (!appended.duplicate) retryAttachedEvent = appended.event;
        nextMeta = { ...withState, assistantEvents: appended.outbox };
      }

      await persistWorkspaceMetaWithRollback(handle, committedMeta, nextMeta, "retryPendingMember");
      committedMeta = nextMeta;
      metadataCommitted = true;

      index.set(input.workspaceId, nextMeta);
      emitWorkspaceTopologyChanged({
        workspaceId: input.workspaceId,
        action: "attached",
        repoCount: nextMeta.repos.length,
        updatedAt: new Date().toISOString(),
      });

      return {
        result: {
          workspaceId: input.workspaceId,
          memberId: target.memberId,
          added,
          meta: nextMeta,
        },
        pendingDelivery:
          retryAttachedEvent && nextMeta.assistantOrigin
            ? { origin: nextMeta.assistantOrigin, event: retryAttachedEvent }
            : null,
      };
    } catch (err) {
      let rollbackCleanupErr: string | null = null;
      if (!metadataCommitted && attempts.length > 0) {
        const rollbackRes = await rollbackWorktrees(attempts, committedMeta.rootDir, false, []).catch(
          (rbErr) => ({
            clean: false,
            errors: [rbErr instanceof Error ? rbErr.message : String(rbErr)],
          }),
        );
        if (!rollbackRes.clean) {
          rollbackCleanupErr = sanitizeSecrets(rollbackRes.errors.slice(0, 2).join("; "));
        }
      }

      const classified = classifyWorktreeCreationFailure(err);
      const failureCode = rollbackCleanupErr ? "ROLLBACK_INCOMPLETE" : classified.code;
      const failureMessage = rollbackCleanupErr
        ? `${classified.message}；回滚清理异常：${rollbackCleanupErr}`.slice(0, 1000)
        : classified.message;
      const nextPending = (committedMeta.pendingMembers ?? []).map((item) =>
        item.memberId === target.memberId
          ? {
              ...item,
              state: "failed" as const,
              attempts: target.attempts + 1,
              failure: {
                code: failureCode,
                message: failureMessage,
                at: new Date().toISOString(),
              },
            }
          : item,
      );
      const failedMeta = buildMetaWithUpdatedPendingMembers(committedMeta, nextPending);

      let persistenceErrMsg: string | null = null;
      if (!metadataCommitted) {
        try {
          await persistWorkspaceMetaWithRollback(
            handle,
            committedMeta,
            failedMeta,
            "retryPendingMember(failure)",
          );
          index.set(input.workspaceId, failedMeta);
        } catch (persistErr) {
          persistenceErrMsg = sanitizeSecrets(
            persistErr instanceof Error ? persistErr.message : String(persistErr),
          );
        }
      }

      const baseErrMsg =
        classified.code === "BRANCH_CONFLICT" &&
        !rollbackCleanupErr &&
        !persistenceErrMsg &&
        !classified.message.startsWith("[BRANCH_CONFLICT]")
          ? `[BRANCH_CONFLICT] ${classified.message}`
          : sanitizeSecrets(err instanceof Error ? err.message : String(err));
      const finalMsg = persistenceErrMsg
        ? `${baseErrMsg.replace(/\[BRANCH_CONFLICT\]/g, "").trim()}；失败状态双写/补偿失败：${persistenceErrMsg}`
        : rollbackCleanupErr
          ? `[ROLLBACK_INCOMPLETE] ${baseErrMsg.replace(/\[BRANCH_CONFLICT\]/g, "").trim()}；回滚清理异常：${rollbackCleanupErr}`
          : baseErrMsg;
      throw new Error(finalMsg);
    }
    });
  }).then(({ result, pendingDelivery }) => {
    if (pendingDelivery) {
      scheduleLockedAssistantEventDelivery({
        paseo,
        workspaceId: input.workspaceId,
        origin: pendingDelivery.origin,
        event: pendingDelivery.event,
        index,
        assistantEventHub: opts.assistantEventHub,
        operationName: "retryPendingMember:deliveryReceipt",
      });
    }
    return result;
  });
}

/**
 * Phase 2：仅移除 `failed` / `interrupted` 状态的 `pendingMember` 占位记录。
 * 红线：绝不删除任何磁盘目录或 Git worktree。
 */
export async function dropPendingMember(
  paseo: ProvisionerPaseoApi,
  rawInput: DropPendingMemberInput,
  opts: ProvisionerMutationOptions = {},
): Promise<DropPendingMemberOutput> {
  const input = DropPendingMemberInputSchema.parse(rawInput);
  const index = opts.index ?? defaultMultiRepoIndex;

  return withWorkspaceLock(input.workspaceId, async () => {
    const { handle, meta, workspaceDirectory } = await readWorkspaceMultiRepoMeta(
      paseo,
      input.workspaceId,
      { strictRefresh: true },
    );
    const { realRootDir } = await verifyWorkspaceOwnership(
      { directory: workspaceDirectory },
      meta,
      opts.baseDir,
    );

    const target = (meta.pendingMembers ?? []).find((item) => item.memberId === input.memberId);
    if (!target) {
      throw new Error(`[PENDING_MEMBER_NOT_FOUND] 未找到待移除占位成员 (${input.memberId})`);
    }
    const isStaleInProgress = target.state === "creating" || target.state === "queued";
    if (target.state !== "failed" && target.state !== "interrupted" && !isStaleInProgress) {
      throw new Error(
        `[PENDING_MEMBER_INVALID_STATE] 成员 "${target.alias}" 当前状态为 ${target.state}，仅 failed 或 interrupted 状态允许移除占位`,
      );
    }
    if (isStaleInProgress && isPendingMemberActiveInProcess(input.workspaceId, target.memberId)) {
      throw new Error(
        `[PENDING_MEMBER_INVALID_STATE] 成员 "${target.alias}" 当前正在执行中 (${target.state})，暂不允许移除占位`,
      );
    }

    if (isStaleInProgress) {
      // P1 #5 & #5a：仅对非本进程活跃、且未被当前 meta.repos 正式挂载占有的残留 creating/queued 清理受管 worktree
      const ownedByAttached = await isPendingMemberOwnedByAttachedRepos(
        meta.rootDir,
        meta.repos,
        target,
      );
      if (!ownedByAttached) {
        await cleanupInterruptedPendingMemberWorktree({
          realRootDir,
          metaRootDir: meta.rootDir,
          member: target,
          attachedRepos: meta.repos,
          allowBranchRollback: target.branchMode === "branch-off",
        });
      }
    }

    const remainingPending = (meta.pendingMembers ?? []).filter(
      (item) => item.memberId !== target.memberId,
    );
    const nextMeta = buildMetaWithUpdatedPendingMembers(meta, remainingPending);

    await persistWorkspaceMetaWithRollback(handle, meta, nextMeta, "dropPendingMember");
    index.set(input.workspaceId, nextMeta);

    return {
      workspaceId: input.workspaceId,
      memberId: target.memberId,
      meta: nextMeta,
    };
  });
}
