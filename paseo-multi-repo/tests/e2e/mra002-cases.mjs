import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";

export const MRA002_CASES = [
  "TC-MRA002-01", // 场景 1：秒建空多仓 + 规划中徽标
  "TC-MRA002-02", // 场景 2：切走/刷新不丢状态
  "TC-MRA002-03", // 场景 3：提案确认 -> 后台拉仓实时进度 -> 完成 ready
  "TC-MRA002-04", // 场景 4：取消后台拉仓 & 放弃空多仓
];

const git = (cwd, args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function createExtraTempRepo(rootDir, name) {
  const repoDir = path.join(rootDir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.name", "Paseo E2E"]);
  git(repoDir, ["config", "user.email", "e2e@paseo.local"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), `# ${name}\n`, "utf8");
  git(repoDir, ["add", "README.md"]);
  git(repoDir, ["commit", "-m", `chore: init ${name}`]);
  return { name, dir: repoDir };
}

async function waitUntil(fn, { timeoutMs = 20_000, intervalMs = 250, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timeout waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

async function openAiCreatePanel(page, timeout = 15_000) {
  const entry = page
    .getByTestId("sidebar-ai-create-btn")
    .or(page.getByTestId("sidebar-compact-ai-create-btn"))
    .or(page.getByRole("button", { name: "AI 建区", exact: true }))
    .filter({ visible: true })
    .first();
  await entry.waitFor({ state: "visible", timeout });
  await entry.click({ timeout });
  const reqInput = page.getByTestId("ai-requirement-input").filter({ visible: true }).first();
  await reqInput.waitFor({ state: "visible", timeout });
  return reqInput;
}

async function listMultiWorkspaces(client) {
  const res = await client.fetchWorkspaces({ includeBackground: false });
  const list = Array.isArray(res) ? res : res?.entries ?? res?.workspaces ?? [];
  return list.filter((w) => w?.metadata?.multiRepo && w?.status !== "archived");
}

async function createEmptyPlanningWorkspaceViaUi(page, client, requirementText, timeout = 15_000) {
  const beforeIds = new Set((await listMultiWorkspaces(client)).map((w) => w.id));
  const reqInput = await openAiCreatePanel(page, timeout);
  await reqInput.fill(requirementText);
  const submitBtn = page.getByTestId("ai-plan-submit-btn").filter({ visible: true }).first();
  await submitBtn.waitFor({ state: "visible", timeout });
  await submitBtn.click({ timeout });

  const created = await waitUntil(
    async () => {
      const current = await listMultiWorkspaces(client);
      return current.find((w) => !beforeIds.has(w.id) && w.metadata?.multiRepo?.planningOrigin === "ai-session");
    },
    { timeoutMs: timeout, label: "new empty planning workspace" },
  );

  // 先等待路由切换到新建的目标工作区并在回弹保护窗口（800ms）后稳定停留
  await page.waitForURL(new RegExp(created.id), { timeout });
  await page.waitForTimeout(800);
  assert.ok(
    page.url().includes(created.id),
    `导航至新建规划工作区后 URL 应稳定停留在 ${created.id}，实际: ${page.url()}`,
  );

  // 等待右侧规划面板自动渲染（严格断言 autoOpened，禁止靠手动点击兜底后仍报 PASS，CR P2）
  const badge = page.getByTestId("planning-phase-badge").filter({ visible: true }).first();
  const autoOpened = await badge.waitFor({ state: "visible", timeout }).then(() => true).catch(() => false);
  assert.equal(autoOpened, true, `提交需求后规划面板应自动打开并渲染阶段徽标 (ws=${created.id})`);
  assert.ok(
    page.url().includes(created.id),
    `规划面板渲染时 URL 仍应属于 ${created.id}，实际: ${page.url()}`,
  );
  const badgeText = (await badge.innerText()).trim();
  assert.ok(badgeText.includes("规划中"), `新建空多仓规划面板阶段徽标应为「规划中」，实际: ${badgeText}`);
  const bodyText = await page.locator("body").innerText();
  assert.ok(
    bodyText.includes(created.metadata.multiRepo.slug),
    `规划面板应渲染目标工作区 ${created.metadata.multiRepo.slug}，当前 URL: ${page.url()}`,
  );
  return { created, autoOpened };
}

function buildPendingPlan(meta, repos, summary = "QA 注入多仓规划提案") {
  const nowIso = new Date().toISOString();
  const nextVersion = (meta.pendingPlan?.planVersion ?? 0) + 1;
  return {
    planVersion: nextVersion,
    summary,
    repos: repos.map((repo, idx) => {
      const resolvedAlias = String(repo.alias ?? repo.name ?? "").trim();
      assert.ok(resolvedAlias.length > 0, `buildPendingPlan 缺少仓库 alias (index=${idx})`);
      return {
        key: `${resolvedAlias}-${idx + 1}`,
        selected: true,
        serviceName: resolvedAlias,
        alias: resolvedAlias,
        sourceKind: repo.projectId ? "registered" : "local_unregistered",
        projectId: repo.projectId ?? null,
        repoRoot: repo.dir,
        gitUrl: null,
        branchMode: "branch-off",
        baseBranch: "main",
        branch: `feat/${meta.slug}`,
        reason: `QA 注入仓库 ${resolvedAlias}`,
        availableLocalBranches: ["main"],
        availableRemoteBranches: [],
        occupiedByWorktrees: {},
        blockingIssues: [],
      };
    }),
    warnings: [],
    externalLinkBlocked: false,
    updatedAt: nowIso,
  };
}

export async function runMra002Cases({
  page,
  report,
  runId,
  tempRepos,
  port,
  closeSettingsToMain,
  capture,
}) {
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${port}/ws`,
    clientId: randomUUID(),
    clientType: "cli",
    connectTimeoutMs: 8000,
    reconnect: { enabled: false },
  });
  await client.connect();
  if (closeSettingsToMain) {
    await closeSettingsToMain(page);
  }

  const timeout = 15_000;
  const svcA = tempRepos.find((r) => r.alias === "svc-a" || r.role === "svc-a" || r.name === "svc-a") ?? tempRepos[0];
  const svcB = tempRepos.find((r) => r.alias === "svc-b" || r.role === "svc-b" || r.name === "svc-b") ?? tempRepos[1];
  const tempRootDir = path.dirname(svcA.dir);
  let primaryWsId = null;

  try {
    // =========================================================================
    // 场景 1：秒建空多仓 + 规划中徽标
    // =========================================================================
    try {
      const req1 = `MRA-002 QA 场景1：联调订单与支付服务需求 (${runId})`;
      const { created, autoOpened } = await createEmptyPlanningWorkspaceViaUi(page, client, req1, timeout);
      assert.equal(autoOpened, true, "TC-MRA002-01 必须自动打开规划面板（禁止手动点击兜底）");
      primaryWsId = created.id;
      const meta1 = created.metadata.multiRepo;
      assert.equal(meta1.repos.length, 0, "新建空多仓 repos 应为空数组");
      assert.equal(meta1.planningOrigin, "ai-session", "planningOrigin 应为 ai-session");
      assert.equal(meta1.planningPhase, "planning", "planningPhase 应为 planning");

      const sidebarBadge = page.getByTestId(`planning-badge-${primaryWsId}`).filter({ visible: true }).first();
      await sidebarBadge.waitFor({ state: "visible", timeout });
      const sidebarBadgeText = (await sidebarBadge.innerText()).trim();
      assert.ok(sidebarBadgeText.includes("规划中"), `侧栏徽标应包含「规划中」，实际: ${sidebarBadgeText}`);

      const panelBadge = page.getByTestId("planning-phase-badge").filter({ visible: true }).first();
      assert.ok((await panelBadge.innerText()).includes("规划中"), "规划面板阶段徽标应为「规划中」");
      await page.getByTestId("planning-phase-card").filter({ visible: true }).first().waitFor({ state: "visible", timeout });

      const shot1 = await capture("01-empty-planning-ready.png");
      report.artifacts.push(shot1);
      report.cases["TC-MRA002-01"] = {
        status: "PASS",
        details: `秒建空多仓成功 (ws=${primaryWsId}, repos=0, badge=${sidebarBadgeText}, autoOpened=${autoOpened})`,
        screenshot: shot1,
      };
    } catch (err) {
      report.cases["TC-MRA002-01"] = { status: "FAIL", details: err instanceof Error ? err.message : String(err) };
      throw err;
    }

    // =========================================================================
    // 场景 2：切走 / 刷新不丢状态
    // =========================================================================
    try {
      const singleWsRow = page.getByText(`E2E-Single-${runId}`, { exact: false }).filter({ visible: true }).first();
      if (await singleWsRow.isVisible().catch(() => false)) {
        await singleWsRow.click({ timeout });
        await page.waitForTimeout(500);
      }

      // 刷新整页验证跨刷新恢复
      await page.reload({ waitUntil: "domcontentloaded", timeout: 25_000 });
      const wsBadgeAfterReload = page.getByTestId(`planning-badge-${primaryWsId}`).filter({ visible: true }).first();
      await wsBadgeAfterReload.waitFor({ state: "visible", timeout: 20_000 });

      // 点回规划工作区
      await wsBadgeAfterReload.click({ timeout });
      await page.getByTestId("planning-phase-card").filter({ visible: true }).first().waitFor({ state: "visible", timeout });
      const bodyText = await page.locator("body").innerText();
      assert.ok(bodyText.includes(`MRA-002 QA 场景1：联调订单与支付服务需求 (${runId})`), "刷新并切回后应恢复原始需求文本");

      const shot2 = await capture("02-reload-state-restored.png");
      report.artifacts.push(shot2);
      report.cases["TC-MRA002-02"] = {
        status: "PASS",
        details: "切走并刷新页面后，侧栏徽标与规划面板状态/需求完整恢复",
        screenshot: shot2,
      };
    } catch (err) {
      report.cases["TC-MRA002-02"] = { status: "FAIL", details: err instanceof Error ? err.message : String(err) };
      throw err;
    }

    // =========================================================================
    // 场景 3：提案确认 -> 后台拉仓实时进度 -> 完成 ready
    // =========================================================================
    try {
      const latestList = await listMultiWorkspaces(client);
      const currentWs = latestList.find((w) => w.id === primaryWsId);
      assert.ok(currentWs, "找不到目标规划工作区");
      const prevMeta = currentWs.metadata.multiRepo;
      const pendingPlan = buildPendingPlan(prevMeta, [
        { alias: svcA.alias ?? svcA.name ?? "svc-a", projectId: svcA.projectId ?? null, dir: svcA.dir },
        { alias: svcB.alias ?? svcB.name ?? "svc-b", projectId: svcB.projectId ?? null, dir: svcB.dir },
      ]);
      await client.setWorkspaceMetadata(primaryWsId, {
        multiRepo: {
          ...prevMeta,
          planningPhase: "proposal_ready",
          pendingPlan,
        },
      });

      // 点击「刷新规划状态」拉取最新 proposal_ready
      const refreshBtn = page.locator('[aria-label="刷新规划状态"]').filter({ visible: true }).first();
      await refreshBtn.click({ timeout });
      await page.getByTestId("proposal-ready-card").filter({ visible: true }).first().waitFor({ state: "visible", timeout });

      const sidebarBadgeWaitConfirm = page.getByTestId(`planning-badge-${primaryWsId}`).filter({ visible: true }).first();
      await waitUntil(
        async () => (await sidebarBadgeWaitConfirm.innerText().catch(() => "")).includes("待确认"),
        { timeoutMs: 10_000, label: "sidebar 待确认 badge" },
      );

      const shot3a = await capture("03a-proposal-ready.png");
      report.artifacts.push(shot3a);

      // 点击「确认并后台拉仓」
      const approveBtn = page.getByTestId("planning-approve-commit-btn").filter({ visible: true }).first();
      await approveBtn.click({ timeout });

      // 观察进入准备中或直接推进至 ready（本地仓可能极快完成，同时核验后端状态与事件）
      const sawProvisioningUi = await page
        .getByTestId("provisioning-phase-card")
        .filter({ visible: true })
        .first()
        .waitFor({ state: "visible", timeout: 4000 })
        .then(() => true)
        .catch(() => false);

      // 等待全部仓库完成、planningPhase === "ready" 且侧栏徽标消失
      const readyWs = await waitUntil(
        async () => {
          const all = await listMultiWorkspaces(client);
          const hit = all.find((w) => w.id === primaryWsId);
          if (hit?.metadata?.multiRepo?.planningPhase === "ready" && (hit?.metadata?.multiRepo?.repos?.length ?? 0) === 2) {
            return hit;
          }
          return null;
        },
        { timeoutMs: 25_000, label: "workspace planningPhase ready with 2 repos" },
      );

      await waitUntil(
        async () => !(await page.getByTestId(`planning-badge-${primaryWsId}`).isVisible().catch(() => false)),
        { timeoutMs: 10_000, label: "planning badge disappears when ready" },
      );

      const shot3b = await capture("03b-provisioning-and-ready.png");
      report.artifacts.push(shot3b);
      report.cases["TC-MRA002-03"] = {
        status: "PASS",
        details: `提案确认后后台建仓完成并切回 ready (repos=${readyWs.metadata.multiRepo.repos.length}, sawProvisioningUi=${sawProvisioningUi})`,
        screenshots: [shot3a, shot3b],
      };
    } catch (err) {
      report.cases["TC-MRA002-03"] = { status: "FAIL", details: err instanceof Error ? err.message : String(err) };
      throw err;
    }

    // =========================================================================
    // 场景 4：取消后台拉仓 & 放弃空多仓
    // =========================================================================
    try {
      // 4A：新建第二个空多仓并注入 5 仓提案，确保点击「确认并后台拉仓」后有足够时间点击「取消建仓」
      const extraRepos = [
        createExtraTempRepo(tempRootDir, `svc-c-${runId}`),
        createExtraTempRepo(tempRootDir, `svc-d-${runId}`),
        createExtraTempRepo(tempRootDir, `svc-e-${runId}`),
      ];
      const { created: cancelWs } = await createEmptyPlanningWorkspaceViaUi(
        page,
        client,
        `MRA-002 QA 场景4A：测试取消后台拉仓 (${runId})`,
        timeout,
      );
      const cancelWsId = cancelWs.id;
      const cancelMeta = cancelWs.metadata.multiRepo;
      const cancelPlan = buildPendingPlan(cancelMeta, [
        { alias: svcA.alias ?? svcA.name ?? "svc-a", projectId: svcA.projectId ?? null, dir: svcA.dir },
        { alias: svcB.alias ?? svcB.name ?? "svc-b", projectId: svcB.projectId ?? null, dir: svcB.dir },
        { alias: extraRepos[0].name, projectId: null, dir: extraRepos[0].dir },
        { alias: extraRepos[1].name, projectId: null, dir: extraRepos[1].dir },
        { alias: extraRepos[2].name, projectId: null, dir: extraRepos[2].dir },
      ]);
      await client.setWorkspaceMetadata(cancelWsId, {
        multiRepo: {
          ...cancelMeta,
          planningPhase: "proposal_ready",
          pendingPlan: cancelPlan,
        },
      });
      await page.locator('[aria-label="刷新规划状态"]').filter({ visible: true }).first().click({ timeout });
      await page.getByTestId("proposal-ready-card").filter({ visible: true }).first().waitFor({ state: "visible", timeout });

      await page.getByTestId("planning-approve-commit-btn").filter({ visible: true }).first().click({ timeout });
      const cancelBatchBtn = page.getByTestId("planning-cancel-batch-btn").filter({ visible: true }).first();
      await cancelBatchBtn.waitFor({ state: "visible", timeout: 8000 });
      await cancelBatchBtn.click({ timeout });

      await page.getByTestId("proposal-ready-card").filter({ visible: true }).first().waitFor({ state: "visible", timeout });
      const afterCancelWs = await waitUntil(
        async () => {
          const all = await listMultiWorkspaces(client);
          const hit = all.find((w) => w.id === cancelWsId);
          return hit?.metadata?.multiRepo?.planningPhase === "proposal_ready" ? hit : null;
        },
        { timeoutMs: 10_000, label: "reverted to proposal_ready after cancel" },
      );
      assert.equal(afterCancelWs.metadata.multiRepo.repos.length, 0, "取消后台建仓后 repos 应保持为空");

      // 核对工作区根目录下无残留子仓 worktree 目录
      const cancelRootDir = afterCancelWs.metadata.multiRepo.rootDir;
      const remainingEntries = fs
        .readdirSync(cancelRootDir)
        .filter((name) => name !== ".multi-repo.json" && name !== "AGENTS.md");
      assert.equal(remainingEntries.length, 0, `取消建仓后工作区目录应已清理新建 worktree，残留: ${remainingEntries.join(", ")}`);

      const shot4a = await capture("04a-cancel-batch-reverted.png");
      report.artifacts.push(shot4a);

      // 4B：另新建一个空多仓工作区点击「放弃空多仓」完成归档与目录清理
      const { created: abandonWs } = await createEmptyPlanningWorkspaceViaUi(
        page,
        client,
        `MRA-002 QA 场景4B：测试放弃空多仓 (${runId})`,
        timeout,
      );
      const abandonWsId = abandonWs.id;
      const abandonRootDir = abandonWs.metadata.multiRepo.rootDir;
      assert.ok(fs.existsSync(abandonRootDir), "放弃前空多仓目录应存在");

      await page.getByTestId("planning-abandon-btn").filter({ visible: true }).first().click({ timeout });

      // 验证防误删二次确认弹窗弹出，且按 Enter 键不会误触发放弃删除
      const abandonAlert = page.getByTestId("abandon-empty-modal-alert").filter({ visible: true }).first();
      await abandonAlert.waitFor({ state: "visible", timeout });
      await page.keyboard.press("Enter");
      await page.waitForTimeout(300);
      assert.ok(await abandonAlert.isVisible(), "在放弃空多仓弹窗中按 Enter 不应误关闭或触发删除");

      const riskAckBox = page.getByTestId("abandon-risk-ack-checkbox").filter({ visible: true }).first();
      await riskAckBox.waitFor({ state: "visible", timeout });
      const abandonConfirmBtn = page.getByTestId("abandon-confirm-btn").filter({ visible: true }).first();
      await abandonConfirmBtn.waitFor({ state: "visible", timeout });
      const disabledBeforeAck =
        (await abandonConfirmBtn.isDisabled().catch(() => false)) ||
        (await abandonConfirmBtn.getAttribute("aria-disabled")) === "true";
      assert.equal(disabledBeforeAck, true, "勾选风险确认前放弃确认按钮必须处于禁用态");
      await riskAckBox.click({ timeout });
      await waitUntil(
        async () => {
          const disabled = await abandonConfirmBtn.isDisabled().catch(() => false);
          const ariaDisabled = await abandonConfirmBtn.getAttribute("aria-disabled");
          return !disabled && ariaDisabled !== "true";
        },
        { timeoutMs: timeout, label: "abandon confirm button enabled after risk ack" },
      );
      await abandonConfirmBtn.click({ timeout });

      await waitUntil(
        async () => {
          const all = await listMultiWorkspaces(client);
          return !all.some((w) => w.id === abandonWsId);
        },
        { timeoutMs: 12_000, label: "abandoned workspace removed from active workspaces" },
      );
      await waitUntil(async () => !fs.existsSync(abandonRootDir), {
        timeoutMs: 10_000,
        label: "abandoned workspace directory removed",
      });

      const shot4b = await capture("04b-abandon-empty-workspace.png");
      report.artifacts.push(shot4b);

      report.cases["TC-MRA002-04"] = {
        status: "PASS",
        details: `取消后台拉仓回退 proposal_ready 且 worktree 清理=0；放弃空多仓归档并清理目录 (${abandonRootDir})`,
        screenshots: [shot4a, shot4b],
      };
    } catch (err) {
      report.cases["TC-MRA002-04"] = { status: "FAIL", details: err instanceof Error ? err.message : String(err) };
      throw err;
    }
  } finally {
    await client.close().catch(() => {});
  }
}
