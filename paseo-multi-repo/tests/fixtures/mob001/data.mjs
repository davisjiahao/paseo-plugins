/**
 * MOB001-T04 Batch 1 确定性测试数据构造与精确清理模块（DATA-MOB001-01）。
 * 严格遵循 04-test-plan.md §3.1/§3.2 契约：仅在隔离 /tmp 目录下创建合成 Git 仓库与会话，
 * 绝不触碰真实 ~/.paseo 或被测 worktree 源码/未提交变更。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  DETERMINISTIC_GIT_ENV,
  REAL_TMP_DIR,
  createGitRepoWithBareOrigin,
  execSafe,
  safeRmTmp,
} from "../../e2e/mrp2001-harness.mjs";

export const MOB001_DATA_VERSION = "v0.1";
export const MOB001_SEED = 1202;
export const MOB001_CLOCK_MS = 1764652800000;
export const LONG_WORKSPACE_TITLE = "移动验收超长工作区标题".repeat(8);

/**
 * 在隔离 Daemon 会话中构造 DATA-MOB001-01 所需全部样本：
 * 1. 多仓工作区（svc-a, svc-b）：包含 1 个直属聚合会话 + 1 个子仓归位子会话（覆盖 MultiRepoWorkspaceSection、DirectWorkspaceAgentRow、SubAgentBranch）
 * 2. 单仓单主会话工作区（single-svc-one）：覆盖 SingleWorkspaceRow 单根分支（区分「归档当前会话」与「安全归档工作区」）
 * 3. 单仓空工作区（single-svc-empty）：覆盖 SingleWorkspaceRow 空/多会话分支
 */
export async function seedMob001Data({ state, manifestPath = null, runId = state.sessionId } = {}) {
  const manifest = {
    dataId: "DATA-MOB001-01",
    fixtureVersion: MOB001_DATA_VERSION,
    caseId: "TC-MOB001-MR-04/05/SH-01",
    runId,
    namespace: `mob001-mr-${runId}-w1`,
    tenantId: null,
    hostId: `qa-host-${state.port}`,
    seed: MOB001_SEED,
    clockMs: MOB001_CLOCK_MS,
    timeZone: "Asia/Shanghai",
    createdIds: [],
    stubIds: [],
    cleanupCheckpoint: "seeded",
  };

  const groupDir = path.join(state.tmpRepos, `mob001-${Date.now()}`);
  const registerRepo = (alias) => {
    const repoDir = path.join(groupDir, alias);
    const bareDir = path.join(groupDir, `${alias}.git`);
    createGitRepoWithBareOrigin(repoDir, bareDir);
    const proj = JSON.parse(
      execSafe("paseo", ["--home", state.tmpHome, "project", "create", repoDir, "--json"], {
        cwd: REAL_TMP_DIR,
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
      operationId: `project.create:${alias}`,
      cleanupState: "active",
    });
    return { alias, projectId: proj.projectId, repoDir, bareDir };
  };

  const svcA = registerRepo("svc-a");
  const svcB = registerRepo("svc-b");
  const singleOne = registerRepo("single-svc");
  const singleEmpty = registerRepo("single-empty");
  const singleMetaOne = registerRepo("meta-svc");

  const multiTitle = `MOB001多仓-${LONG_WORKSPACE_TITLE.slice(0, 32)}`;
  const multiWs = await state.client.invokePluginRpc("paseo-multi-repo", "multi_repo.create_workspace", {
    title: multiTitle,
    slug: `mob001-multi-${Date.now().toString(36)}`,
    repos: [
      {
        projectId: svcA.projectId,
        repoRoot: svcA.repoDir,
        alias: "svc-a",
        baseBranch: "main",
        branch: `feat/mob001-a-${runId.slice(-6)}`,
      },
      {
        projectId: svcB.projectId,
        repoRoot: svcB.repoDir,
        alias: "svc-b",
        baseBranch: "main",
        branch: `feat/mob001-b-${runId.slice(-6)}`,
      },
    ],
  });

  for (const r of multiWs.meta.repos) {
    execSafe("git", ["push", "-u", "origin", r.branch], {
      cwd: r.worktreePath,
      env: DETERMINISTIC_GIT_ENV,
    });
  }
  manifest.createdIds.push({
    service: "paseo-multi-repo",
    resourceType: "multi-workspace",
    id: multiWs.workspaceId,
    hostId: manifest.hostId,
    tenantId: null,
    creationEvidence: multiWs.meta.rootDir,
    operationId: "multi_repo.create_workspace",
    cleanupState: "active",
  });

  // 1) 直属会话（DirectWorkspaceAgentRow）+ 子会话（SubAgentBranch）
  const leadRes = await state.client.createAgent({
    workspaceId: multiWs.workspaceId,
    cwd: multiWs.meta.rootDir,
    provider: "codex",
    title: `直属主会话-${LONG_WORKSPACE_TITLE.slice(0, 24)}`,
  });
  const leadAgentId = leadRes.id ?? leadRes.agentId ?? leadRes.agent?.id;
  manifest.createdIds.push({
    service: "paseo-daemon",
    resourceType: "agent",
    id: leadAgentId,
    hostId: manifest.hostId,
    tenantId: null,
    creationEvidence: multiWs.workspaceId,
    operationId: "createAgent:direct",
    cleanupState: "active",
  });

  const subRes = await state.client.createAgent({
    workspaceId: multiWs.workspaceId,
    cwd: multiWs.meta.rootDir,
    provider: "codex",
    title: `子会话分支-${LONG_WORKSPACE_TITLE.slice(0, 20)}`,
    callerAgentId: leadAgentId,
  });
  const subAgentId = subRes.id ?? subRes.agentId ?? subRes.agent?.id;
  manifest.createdIds.push({
    service: "paseo-daemon",
    resourceType: "agent",
    id: subAgentId,
    hostId: manifest.hostId,
    tenantId: null,
    creationEvidence: leadAgentId,
    operationId: "createAgent:sub",
    cleanupState: "active",
  });

  // 2) 单仓单主会话工作区（SingleWorkspaceRow 单根分支）
  const singleOneWs = await state.client.createWorkspace({
    source: { kind: "directory", path: singleOne.repoDir },
    title: `单仓单主-${LONG_WORKSPACE_TITLE.slice(0, 24)}`,
  });
  const singleOneWsId = singleOneWs.workspaceId ?? singleOneWs.id ?? singleOneWs.workspace?.id;
  const singleOneCwd = singleOneWs.directory ?? singleOneWs.worktreePath ?? singleOneWs.workspace?.directory ?? singleOne.repoDir;
  const singleOneAgentRes = await state.client.createAgent({
    workspaceId: singleOneWsId,
    cwd: singleOneCwd,
    provider: "codex",
    title: `单仓主会话-${LONG_WORKSPACE_TITLE.slice(0, 20)}`,
  });
  const singleOneAgentId = singleOneAgentRes.id ?? singleOneAgentRes.agentId ?? singleOneAgentRes.agent?.id;
  manifest.createdIds.push(
    {
      service: "paseo-daemon",
      resourceType: "workspace",
      id: singleOneWsId,
      hostId: manifest.hostId,
      tenantId: null,
      creationEvidence: singleOneCwd,
      operationId: "createWorkspace:single-one",
      cleanupState: "active",
    },
    {
      service: "paseo-daemon",
      resourceType: "agent",
      id: singleOneAgentId,
      hostId: manifest.hostId,
      tenantId: null,
      creationEvidence: singleOneWsId,
      operationId: "createAgent:single-one",
      cleanupState: "active",
    },
  );

  // 3) 单仓空工作区（SingleWorkspaceRow 空/多会话分支）
  const singleEmptyWs = await state.client.createWorkspace({
    source: { kind: "directory", path: singleEmpty.repoDir },
    title: `单仓空区-${LONG_WORKSPACE_TITLE.slice(0, 24)}`,
  });
  const singleEmptyWsId = singleEmptyWs.workspaceId ?? singleEmptyWs.id ?? singleEmptyWs.workspace?.id;
  manifest.createdIds.push({
    service: "paseo-daemon",
    resourceType: "workspace",
    id: singleEmptyWsId,
    hostId: manifest.hostId,
    tenantId: null,
    creationEvidence: singleEmpty.repoDir,
    operationId: "createWorkspace:single-empty",
    cleanupState: "active",
  });

  // 4) 1-repo metadata 聚合单仓工作区（验证 Spec P1-3 移动菜单含「在工作区新建会话」+ 安全归档）
  const singleMetaTitle = `单仓元数据-${LONG_WORKSPACE_TITLE.slice(0, 20)}`;
  const singleMetaWs = await state.client.invokePluginRpc("paseo-multi-repo", "multi_repo.create_workspace", {
    title: singleMetaTitle,
    slug: `mob001-meta1-${Date.now().toString(36)}`,
    repos: [
      {
        projectId: singleMetaOne.projectId,
        repoRoot: singleMetaOne.repoDir,
        alias: "meta-svc",
        baseBranch: "main",
        branch: `feat/mob001-meta1-${runId.slice(-6)}`,
      },
    ],
  });
  for (const r of singleMetaWs.meta.repos) {
    execSafe("git", ["push", "-u", "origin", r.branch], {
      cwd: r.worktreePath,
      env: DETERMINISTIC_GIT_ENV,
    });
  }
  const singleMetaAgentRes = await state.client.createAgent({
    workspaceId: singleMetaWs.workspaceId,
    cwd: singleMetaWs.meta.rootDir,
    provider: "codex",
    title: `元数据主会话-${LONG_WORKSPACE_TITLE.slice(0, 18)}`,
  });
  const singleMetaAgentId = singleMetaAgentRes.id ?? singleMetaAgentRes.agentId ?? singleMetaAgentRes.agent?.id;
  manifest.createdIds.push(
    {
      service: "paseo-multi-repo",
      resourceType: "multi-workspace",
      id: singleMetaWs.workspaceId,
      hostId: manifest.hostId,
      tenantId: null,
      creationEvidence: singleMetaWs.meta.rootDir,
      operationId: "multi_repo.create_workspace:1-repo",
      cleanupState: "active",
    },
    {
      service: "paseo-daemon",
      resourceType: "agent",
      id: singleMetaAgentId,
      hostId: manifest.hostId,
      tenantId: null,
      creationEvidence: singleMetaWs.workspaceId,
      operationId: "createAgent:single-meta",
      cleanupState: "active",
    },
  );

  if (manifestPath) {
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  }

  return {
    manifest,
    groupDir,
    multiWs: {
      workspaceId: multiWs.workspaceId,
      title: multiTitle,
      rootDir: multiWs.meta.rootDir,
      meta: multiWs.meta,
      leadAgentId,
      leadAgentTitle: `直属主会话-${LONG_WORKSPACE_TITLE.slice(0, 24)}`,
      subAgentId,
      subAgentTitle: `子会话分支-${LONG_WORKSPACE_TITLE.slice(0, 20)}`,
    },
    singleOneWs: {
      workspaceId: singleOneWsId,
      title: `单仓单主-${LONG_WORKSPACE_TITLE.slice(0, 24)}`,
      agentId: singleOneAgentId,
      agentTitle: `单仓主会话-${LONG_WORKSPACE_TITLE.slice(0, 20)}`,
    },
    singleEmptyWs: {
      workspaceId: singleEmptyWsId,
      title: `单仓空区-${LONG_WORKSPACE_TITLE.slice(0, 24)}`,
    },
    singleMetaOneWs: {
      workspaceId: singleMetaWs.workspaceId,
      title: singleMetaTitle,
      rootDir: singleMetaWs.meta.rootDir,
      meta: singleMetaWs.meta,
      agentId: singleMetaAgentId,
      agentTitle: `元数据主会话-${LONG_WORKSPACE_TITLE.slice(0, 18)}`,
    },
  };
}

/** 计算文件 SHA-256 摘要供 EVID 记录。 */
export function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

/** 清理隔离临时目录并更新 manifest 状态。 */
export function cleanupMob001Manifest({ manifestPath, tempPaths = [] }) {
  for (const p of tempPaths) {
    safeRmTmp(p);
  }
  if (manifestPath && fs.existsSync(manifestPath)) {
    const data = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    data.cleanupCheckpoint = "cleaned";
    for (const item of data.createdIds ?? []) {
      item.cleanupState = "cleaned";
    }
    fs.writeFileSync(manifestPath, JSON.stringify(data, null, 2), "utf8");
  }
}
