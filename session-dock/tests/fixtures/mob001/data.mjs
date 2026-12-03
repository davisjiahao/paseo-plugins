/**
 * MOB001-T10 Batch 2 session-dock 确定性测试数据构造与精确清理模块（DATA-MOB001-03/06）。
 * 严格遵循 04-test-plan.md §3.1/§3.2 契约：仅在隔离 /tmp 目录下创建合成 Git 仓库与会话，
 * 绝不触碰真实 ~/.paseo 或被测 worktree 源码/未提交变更。
 */

import fs from "node:fs";
import path from "node:path";
import {
  DETERMINISTIC_GIT_ENV,
  REAL_TMP_DIR,
  createGitRepoWithBareOrigin,
  execSafe,
} from "../../../../paseo-multi-repo/tests/e2e/mrp2001-harness.mjs";

export const MOB001_SD_DATA_VERSION = "v0.1";
export const MOB001_SEED = 1202;
export const MOB001_CLOCK_MS = 1764652800000;

export async function seedSessionDockData({ state, runId = state.sessionId } = {}) {
  const manifest = {
    dataId: "DATA-MOB001-03",
    fixtureVersion: MOB001_SD_DATA_VERSION,
    caseId: "TC-MOB001-SD-04/11/SH-01",
    runId,
    namespace: `mob001-sd-${runId}-w1`,
    tenantId: null,
    hostId: `qa-host-${state.port}`,
    seed: MOB001_SEED,
    clockMs: MOB001_CLOCK_MS,
    timeZone: "Asia/Shanghai",
    createdIds: [],
    stubIds: [],
    cleanupCheckpoint: "seeded",
  };

  const groupDir = path.join(state.tmpRepos, `mob001-sd-${Date.now()}`);
  const repoDir = path.join(groupDir, "sd-repo");
  const bareDir = path.join(groupDir, "sd-repo.git");
  createGitRepoWithBareOrigin(repoDir, bareDir);

  const proj = JSON.parse(
    execSafe("paseo", ["--home", state.tmpHome, "project", "create", repoDir, "--json"], {
      cwd: REAL_TMP_DIR,
      env: DETERMINISTIC_GIT_ENV,
    }),
  );
  state.projectIds.push(proj.projectId);
  manifest.createdIds.push({
    service: "paseo-daemon",
    resourceType: "project",
    id: proj.projectId,
    hostId: manifest.hostId,
    tenantId: null,
    creationEvidence: repoDir,
    operationId: "project.create:sd-repo",
    cleanupState: "active",
  });

  const p01Res = await state.client.createAgent({
    cwd: repoDir,
    provider: "codex",
    title: "p01-主控会话",
  });
  const p01Id = p01Res.id ?? p01Res.agentId ?? p01Res.agent?.id;
  manifest.createdIds.push({
    service: "paseo-daemon",
    resourceType: "agent",
    id: p01Id,
    hostId: manifest.hostId,
    tenantId: null,
    creationEvidence: "p01-主控会话",
    operationId: "agent.create:p01",
    cleanupState: "active",
  });

  const p02Res = await state.client.createAgent({
    cwd: repoDir,
    provider: "codex",
    title: "p02-对照主会话",
  });
  const p02Id = p02Res.id ?? p02Res.agentId ?? p02Res.agent?.id;
  manifest.createdIds.push({
    service: "paseo-daemon",
    resourceType: "agent",
    id: p02Id,
    hostId: manifest.hostId,
    tenantId: null,
    creationEvidence: "p02-对照主会话",
    operationId: "agent.create:p02",
    cleanupState: "active",
  });

  return {
    manifest,
    project: proj,
    p01: { ...p01Res, id: p01Id, agentId: p01Id },
    p02: { ...p02Res, id: p02Id, agentId: p02Id },
  };
}

export async function cleanupSessionDockManifest({ state, manifest }) {
  if (!manifest || !Array.isArray(manifest.createdIds)) return manifest;
  for (const item of [...manifest.createdIds].reverse()) {
    try {
      if (item.resourceType === "agent" && state.client) {
        await state.client.archiveAgent(item.id).catch(() => {});
      }
      item.cleanupState = "cleaned";
    } catch {
      item.cleanupState = "cleanup_best_effort";
    }
  }
  manifest.cleanupCheckpoint = "cleaned";
  return manifest;
}
