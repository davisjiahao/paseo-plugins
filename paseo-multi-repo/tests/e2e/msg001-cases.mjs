import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";

const key = "paseo-multi-repo.ui-state.v1";
const repoLabel = "paseo.multi-repo.repo-alias";
const ids = [13, 14, 15, 16, 17, 18];

export async function verifyMsg001({ page, context, report, runId, root, workspaceId, singleWorkspaceId, tempRepos, tempRoot, wsUrl, capture, caseIds = ids }) {
  // 每项先登记前置阻塞，真实断言失败仍然执行后续可独立复核项。
  for (const id of caseIds) report.cases[`TC-MSG001-${id}`] = { status: "BLOCKED", details: "未到达此用例" };
  const evidence = report.msg001 = { workspaceId, root, fixtures: {}, observations: {}, archived: [] };
  const step = async (id, name, check, screenshot) => {
    if (!caseIds.includes(id)) return;
    const item = report.cases[`TC-MSG001-${id}`];
    item.checks ??= [];
    try {
      await check();
      item.checks.push({ name, status: "PASS" });
    } catch (error) {
      item.checks.push({ name, status: error.blocked ? "BLOCKED" : "FAIL", details: String(error.message).slice(0, 1800) });
    } finally {
      if (screenshot) report.artifacts.push(await capture(screenshot));
    }
    item.status = item.checks.some((entry) => entry.status === "FAIL") ? "FAIL"
      : item.checks.some((entry) => entry.status === "BLOCKED") ? "BLOCKED" : "PASS";
    item.details = item.checks.map((entry) => `${entry.status} ${entry.name}`).join(" / ");
  };
  const block = (message) => { throw Object.assign(new Error(message), { blocked: true }); };
  const labelled = (name, scope = page) => scope.locator(`[aria-label=${JSON.stringify(name)}]`);
  const group = (alias) => labelled(`子仓分组 ${alias}`);
  const repoRow = (alias) => group(alias).locator(`[aria-label^="子仓 ${alias} 分支 "]`);
  const arrow = (alias, collapsed = false) => labelled(`${collapsed ? "展开" : "折叠"}子仓 ${alias} 会话`, group(alias));
  const add = (alias) => group(alias).locator(`[aria-label^="新建归属子仓 ${alias} 的会话"]`);
  const row = (title, scope = page) => labelled(`会话 ${title}`, scope).or(labelled(`打开子会话 ${title}`, scope));
  const ws = () => labelled(`多仓工作区 E2E 多仓验收 ${runId}`);
  const read = () => page.evaluate((storageKey) => JSON.parse(localStorage.getItem(storageKey) || "{}"), key);
  const visible = (locator) => locator.waitFor({ state: "visible", timeout: 6500 });
  const hidden = (locator) => locator.waitFor({ state: "hidden", timeout: 6500 });
  const click = async (locator) => { await locator.click({ timeout: 6500 }); };
  const names = Object.fromEntries(["lead", "cross", "child", "grand", "only", "only-a", "only-b", "nested-lead", "nested-cross", "nested-a"].map((name) => [name, `MSG001-${runId}-${name}`]));
  names.b = `[svc-b] MSG001-${runId}-title-only`;
  if (!root || !workspaceId) {
    for (const id of caseIds) report.cases[`TC-MSG001-${id}`].details = "未生成可用的真实工作区/根路径";
    return;
  }

  const client = new DaemonClient({ url: wsUrl, clientId: randomUUID(), clientType: "cli", connectTimeoutMs: 8000, reconnect: { enabled: false } });
  const created = [];
  const controls = [];
  try {
    // 使用真实 SDK 的创建和读取接口，保留最小字段作为归属前置证据。
    await client.connect();
    const providerResult = await client.listAvailableProviders();
    evidence.providers = (providerResult.providers ?? []).map(({ id, provider, enabled, available }) => ({ id, provider, enabled, available }));
    const provider = "codex";
    const seed = async (name, { parent, alias } = {}) => {
      const labels = alias ? { [repoLabel]: alias } : undefined;
      const result = await client.createAgent({ workspaceId, cwd: root, provider, title: names[name], labels, callerAgentId: parent });
      const id = result.id ?? result.agentId ?? result.agent?.id;
      assert.ok(id, "createAgent 未返回 ID");
      created.push(id);
      const fetched = await client.fetchAgent(id);
      const a = fetched?.agent ?? fetched?.snapshot?.agent ?? fetched?.snapshot ?? fetched;
      assert.ok(a, "fetchAgent 未返回快照");
      // Paseo 0.18.1 的 fetchAgent 将父边写入系统标签。
      evidence.fixtures[name] = { id, title: a.title, parentId: a.labels?.["paseo.parent-agent-id"], labels: a.labels, metadata: a.metadata, status: a.status, provider: a.provider, model: a.model, cwd: a.cwd, workspaceId: a.workspaceId };
      return id;
    };

    const lead = await seed("lead");
    const child = await seed("child", { parent: lead, alias: "svc-a" });
    await step(18, "没有可展开的父会话时恢复折叠子仓", async () => {
      await visible(arrow("svc-a"));
      assert.equal(await labelled("展开全部子会话").count(), 0);
      await click(arrow("svc-a"));
      await click(labelled("展开全部子会话"));
      await visible(row(names.child, group("svc-a")));
      assert.deepEqual((await read()).collapsedMultiRepos, {});
    });
    await seed("cross", { parent: lead });
    await seed("grand", { parent: child });
    await visible(row(names.child, group("svc-a")));

    await step(15, "空仓、折叠、Diff 聚焦、刷新和行正文", async () => {
      await visible(arrow("svc-a"));
      assert.equal(await arrow("svc-b").or(arrow("svc-b", true)).count(), 0);
      await click(repoRow("svc-b").getByText("svc-b", { exact: true }));
      await visible(page.getByText("src/index.ts", { exact: true }).or(page.getByText("index.ts", { exact: true })).first());
      const before = await read();
      const url = page.url();
      await click(arrow("svc-a"));
      await hidden(row(names.child, group("svc-a")));
      assert.equal(page.url(), url);
      const folded = await read();
      assert.deepEqual(folded.focusedRepoByWorkspace, before.focusedRepoByWorkspace);
      evidence.observations.folded = { url, before, folded };
      await page.reload({ waitUntil: "domcontentloaded" });
      await visible(arrow("svc-a", true));
      await click(repoRow("svc-a").getByText("svc-a", { exact: true }));
      await visible(arrow("svc-a", true));
      await visible(page.getByText("staged-demo.ts", { exact: false }).first());
      assert.notDeepEqual((await read()).focusedRepoByWorkspace, before.focusedRepoByWorkspace);
    }, "msg001-15-folded-diff.png");

    if (await arrow("svc-a", true).isVisible()) await click(arrow("svc-a", true));
    const b = await seed("b");
    await step(13, "唯一归位、标题兜底及递归徽标", async () => {
      const snapshot = evidence.fixtures.b;
      assert.equal(snapshot.cwd, root);
      assert.equal(snapshot.title, names.b);
      for (const bag of [snapshot.labels, snapshot.metadata]) {
        assert.ok(!Object.entries(bag || {}).some(([name, value]) => /repo[-_ ]?(alias|id)/i.test(name) && value), JSON.stringify(bag));
      }
      assert.equal(evidence.fixtures.grand.parentId, child);
      assert.equal(evidence.fixtures.child.parentId, lead);
      await click(labelled("展开下级会话", row(names.lead)));
      await click(labelled("展开下级会话", row(names.child)));
      await visible(row(names.cross));
      await visible(row(names.grand, group("svc-a")));
      await visible(row(names.b, group("svc-b")));
      for (const title of [names.lead, names.cross, names.child, names.grand, names.b]) assert.equal(await row(title).count(), 1, title);
      for (const title of [names.child, names.grand, names.b]) assert.equal(await row(title).getByText(/^\[svc-[ab]\]$/).count(), 0, title);
      assert.ok((await row(names.lead).boundingBox()).y < (await repoRow("svc-a").boundingBox()).y);
    }, "msg001-13-grouping.png");

    const only = await seed("only");
    await seed("only-a", { parent: only, alias: "svc-a" });
    await seed("only-b", { parent: only, alias: "svc-b" });
    const nestedLead = await seed("nested-lead");
    const nestedCross = await seed("nested-cross", { parent: nestedLead });
    await seed("nested-a", { parent: nestedCross, alias: "svc-a" });
    await step(14, "混合、副文案纯文本与嵌套分支", async () => {
      await visible(row(names.lead).getByText(/子仓：2/));
      await visible(row(names.only).getByText("子仓会话：2", { exact: true }));
      await click(labelled("展开下级会话", row(names["nested-lead"])));
      await visible(row(names["nested-cross"]).getByText("子仓会话：1", { exact: true }));
      for (const title of [names.only, names["nested-cross"]]) {
        assert.equal(await row(title).locator('[aria-label$="下级会话"]').count(), 0);
        assert.equal(await row(title).getByText(/子仓会话：/).locator('xpath=ancestor::*[@role="button"][1]').getAttribute("aria-label"), await row(title).getAttribute("aria-label"));
      }
    });
    await step(14, "真实 running 窗口与运行态配色", async () => {
      // 仅发给本轮隔离会话的短验收请求，先监听 Daemon 事件再提交以避免错过运行窗口。
      const variants = [
        ["grand", names.lead, /子仓运行中：1\/2/, /子仓：2/],
        ["only-a", names.only, "子仓运行中：1 · 子仓会话：2", "子仓会话：2"],
        ["nested-a", names["nested-cross"], "子仓运行中：1 · 子仓会话：1", "子仓会话：1"],
      ];
      const measured = evidence.observations.running = [];
      for (const [fixture, title, running, idle] of variants) {
        const { id } = evidence.fixtures[fixture];
        const idleText = row(title).getByText(idle, { exact: typeof idle === "string" });
        const idleColor = await idleText.evaluate((node) => getComputedStyle(node).color, null, { timeout: 6500 });
        const log = { fixture, id, idleColor, events: [] };
        measured.push(log);
        const unsubscribe = client.on((event) => {
          const payload = event.payload ?? event;
          const agent = payload.agent ?? payload;
          if ((agent.id ?? payload.agentId) === id) log.events.push({ type: event.type, status: agent.status });
        });
        try {
          await client.sendMessage(id, "This is an isolated UI test. Reply only with QA_OK. Do not run tools or modify files.");
          const text = row(title).getByText(running, { exact: typeof running === "string" });
          const shown = await visible(text).then(() => true, () => false);
          const snapshot = (await client.fetchAgent(id))?.agent;
          log.status = snapshot?.status;
          if (!shown && !log.events.some((event) => event.status === "running") && log.status !== "running") {
            block(`Provider 未产生可观测 running 状态，夹具 ${fixture}，最终状态 ${log.status}`);
          }
          assert.ok(shown, `${title} 缺少运行中副文案`);
          log.color = await text.evaluate((node) => getComputedStyle(node).color, null, { timeout: 6500 });
          assert.notEqual(log.color, idleColor);
          if (fixture === "grand") {
            await step(15, "折叠后保留子仓与工作区运行状态点", async () => {
              const hasPoint = (target) => target.evaluate((node, color) => (
                Array.from(node.querySelectorAll("div")).some((item) => {
                  const css = getComputedStyle(item);
                  return css.width === "6px" && css.height === "6px" && css.backgroundColor === color;
                })
              ), log.color);
              await click(arrow("svc-a"));
              try {
                await hidden(row(names.child, group("svc-a")));
                await page.mouse.move(page.viewportSize().width - 12, 160);
                const marks = { repo: await hasPoint(repoRow("svc-a")), workspace: await hasPoint(ws()) };
                evidence.observations.runningPoints = marks;
                assert.deepEqual(marks, { repo: true, workspace: true });
              } finally {
                await click(arrow("svc-a", true));
              }
            });
          }
        } finally {
          unsubscribe();
          await client.cancelAgent(id).catch((error) => { log.cancelError = String(error.message); });
        }
      }
      assert.equal(new Set(measured.map((item) => item.color)).size, 1);
    });

    await step(18, "搜索三层临时展开、无写入与工具栏", async () => {
      if (await labelled("折叠下级会话", row(names.child)).isVisible()) await click(labelled("折叠下级会话", row(names.child)));
      await click(arrow("svc-a"));
      await click(labelled("折叠多仓工作区", ws()));
      await hidden(group("svc-a"));
      await page.evaluate((storageKey) => {
        const original = Storage.prototype.setItem;
        window.msg001Writes = [];
        Storage.prototype.setItem = function (name, value) {
          if (name === storageKey) window.msg001Writes.push(value);
          return original.call(this, name, value);
        };
      }, key);
      const before = await read();
      const search = page.getByPlaceholder("筛选标题 / 分支 / 子仓 alias");
      await search.fill(names.grand);
      await visible(row(names.grand, group("svc-a")));
      await search.fill("");
      await hidden(group("svc-a"));
      await visible(labelled("展开多仓工作区", ws()));
      assert.deepEqual(await read(), before);
      assert.deepEqual(await page.evaluate(() => window.msg001Writes), []);
      await click(labelled("展开多仓工作区", ws()));
      await visible(arrow("svc-a", true));
      const expandAll = labelled("展开全部子会话");
      if (!(await expandAll.isVisible()) && await labelled("展开工具栏").isVisible()) await click(labelled("展开工具栏"));
      if (await labelled("折叠全部子会话").isVisible()) await click(labelled("折叠全部子会话"));
      await visible(arrow("svc-a", true));
      await click(expandAll);
      await visible(row(names.grand, group("svc-a")));
      await click(arrow("svc-a"));
      const state = await read();
      await click(labelled("折叠全部子会话"));
      assert.deepEqual((await read()).collapsedMultiRepos, state.collapsedMultiRepos);
      await search.fill("svc-b");
      await visible(repoRow("svc-b"));
      await search.fill("");
    });
    await step(18, "普通单仓会话入口", async () => {
      const single = tempRepos.find((repo) => repo.alias === "single-svc");
      const singleTitle = `MSG001 single ${runId}`;
      const singleAgent = await client.createAgent({ workspaceId: singleWorkspaceId, cwd: single.dir, provider, title: singleTitle });
      created.push(singleAgent.id);
      // 单根会话行沿用工作区标题作为无障碍名称。
      await visible(labelled(`打开会话 E2E-Single-${runId}`));
    });
    await step(18, "1-repo 聚合工作区保持单仓外观", async () => {
      const single = tempRepos.find((repo) => repo.alias === "single-svc");
      const oneTitle = `MSG001 one repo ${runId}`;
      const one = await client.invokePluginRpc("paseo-multi-repo", "multi_repo.create_workspace", {
        title: oneTitle, slug: `msg001-one-${runId}`,
        repos: [{ projectId: single.projectId, repoRoot: single.dir, alias: "single-svc", baseBranch: "main", branch: `feat/msg001-one-${runId}` }],
      });
      controls.push(one.workspaceId);
      const oneAgent = await client.createAgent({ workspaceId: one.workspaceId, cwd: one.meta.rootDir, provider, title: `${oneTitle} agent` });
      created.push(oneAgent.id);
      await visible(labelled(`打开会话 ${oneTitle}`));
      assert.equal(await group("single-svc").count(), 0);
    });
    await step(18, ".paseo-chat 与 Bots 入口", async () => {
      const chatRoot = path.join(tempRoot, ".paseo-chat");
      await mkdir(chatRoot);
      const chatTitle = `MSG001 chat ${runId}`;
      const chat = await client.createAgent({ cwd: chatRoot, provider, title: chatTitle });
      created.push(chat.id);
      if (chat.workspaceId) controls.push(chat.workspaceId);
      await visible(page.getByText("自由对话", { exact: true }));
      await visible(page.getByText(chatTitle, { exact: true }));
      await visible(labelled("打开 Bots"));
    });

    // 恢复 B 空仓，执行创建操作前后的真实会话 ID 差集。
    for (const id of [b, evidence.fixtures["only-b"].id]) {
      await client.archiveAgent(id);
      evidence.archived.push(id);
    }
    const agentList = async () => {
      const data = await client.fetchAgents();
      return (data.entries ?? data.agents ?? data).map((entry) => entry.agent ?? entry);
    };
    const verifyCreate = async (alias, action) => {
      const before = new Set((await agentList()).map((entry) => entry.id));
      const beforeUi = await read();
      await action();
      // 点击/轻触子仓 `+` 后打开选智能体/Profile 弹窗，等待「创建会话」按钮就绪后确认提交
      const confirmCreate = labelled("创建会话");
      await visible(confirmCreate);
      await page.waitForFunction(
        () => {
          const btn = document.querySelector('[aria-label="创建会话"]');
          return Boolean(btn) && btn.getAttribute("aria-disabled") !== "true" && !btn.hasAttribute("disabled");
        },
        null,
        { timeout: 10000 },
      );
      await click(confirmCreate);
      const compact = page.viewportSize().width <= 390;
      if (compact) {
        await hidden(repoRow(alias));
      } else {
        await visible(arrow(alias));
      }
      const difference = (await agentList()).filter((entry) => !before.has(entry.id));
      assert.equal(difference.length, 1);
      const a = difference[0];
      created.push(a.id);
      assert.equal(a.labels?.[repoLabel], alias);
      if (!compact) await visible(row(a.title ?? a.provider, group(alias)));
      const afterUi = await read();
      const changed = Object.keys(beforeUi.collapsedMultiRepos || {}).filter((repoKey) => !afterUi.collapsedMultiRepos?.[repoKey]);
      assert.ok(changed.length <= 1);
      // 桌面会话切换由 workspace tab 的选中状态表示，URL 仍为工作区。
      const active = page.locator(`[data-testid="workspace-tab-agent_${a.id}"][aria-selected="true"]`);
      if (!compact) await visible(active);
      evidence.observations[`created-${alias}${compact ? "-touch" : ""}`] = { id: a.id, labels: a.labels, url: page.url(), changed, selection: compact ? "compact" : await active.getAttribute("aria-selected") };
    };
    await step(16, "折叠 A、空 B 分别 + 创建并自动展开", async () => {
      if (await arrow("svc-a").isVisible()) await click(arrow("svc-a"));
      await visible(arrow("svc-a", true));
      assert.equal(await arrow("svc-b").or(arrow("svc-b", true)).count(), 0);
      await verifyCreate("svc-a", () => click(add("svc-a")));
      await click(arrow("svc-a"));
      await verifyCreate("svc-b", () => click(add("svc-b")));
      await visible(arrow("svc-a", true));
    }, "msg001-16-created.png");

    await step(17, "390px 触控三目标、热区与事件隔离", async () => {
      const cdp = await context.newCDPSession(page);
      try {
        await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
        await page.setViewportSize({ width: 390, height: 844 });
        const canTapRepo = () => repoRow("svc-a").evaluate((node) => {
          const bounds = node.getBoundingClientRect();
          return node.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
        }, null, { timeout: 1500 }).catch(() => false);
        const openSidebar = async () => {
          if (!(await canTapRepo())) await page.touchscreen.tap(34, 36);
          await visible(repoRow("svc-a"));
        };
        await openSidebar();
        if (await arrow("svc-a").isVisible()) await click(arrow("svc-a"));
        const collapse = arrow("svc-a", true);
        await visible(collapse);
        const measure = async (target, offsets = [[0, 0]]) => target.evaluate((node, positions) => {
          const rect = node.getBoundingClientRect();
          const origin = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
          const points = positions.map(([dx, dy]) => {
            const x = origin.x + dx;
            const y = origin.y + dy;
            const hit = document.elementFromPoint(x, y);
            const label = hit?.closest("[aria-label]")?.getAttribute("aria-label");
            return { dx, dy, x, y, hit: node.contains(hit), target: label?.startsWith("使用情况:") ? "宿主用量栏" : label };
          });
          return { width: rect.width, height: rect.height, points };
        }, offsets);
        await collapse.scrollIntoViewIfNeeded({ timeout: 6500 });
        const arrowSize = await measure(collapse, [[0, 0], [-11, 0], [13, 0], [0, -21], [0, 21]]);
        const touchEvidence = evidence.observations.touch = { arrow: arrowSize, viewport: page.viewportSize(), centerActions: {} };
        const tap = async (target) => {
          const point = (await measure(target)).points[0];
          assert.ok(point.hit, `触控中心已被其他控件遮挡 ${JSON.stringify(point)}`);
          await page.touchscreen.tap(point.x, point.y);
        };
        const before = await read();
        await tap(collapse);
        await visible(arrow("svc-a"));
        assert.deepEqual((await read()).focusedRepoByWorkspace, before.focusedRepoByWorkspace);
        touchEvidence.centerActions.arrow = "PASS";
        await tap(repoRow("svc-a").getByText("svc-a", { exact: true }));
        await hidden(repoRow("svc-a"));
        assert.notDeepEqual((await read()).focusedRepoByWorkspace, before.focusedRepoByWorkspace);
        touchEvidence.centerActions.row = "PASS";
        await openSidebar();
        await visible(arrow("svc-a"));
        await add("svc-b").scrollIntoViewIfNeeded({ timeout: 6500 });
        const addSize = await measure(add("svc-b"), [[0, 0], [-21, 0], [21, 0], [0, -21], [0, 21]]);
        assert.ok(addSize.points[0].hit, "热区测量时 + 中心被其他控件遮挡");
        touchEvidence.plus = addSize;
        report.artifacts.push(await capture("msg001-17-touch-targets.png"));
        await verifyCreate("svc-b", () => tap(add("svc-b")));
        touchEvidence.centerActions.plus = "PASS";
        assert.ok(
          arrowSize.points.every((point) => point.hit) && addSize.points.every((point) => point.hit),
          "折叠箭头的 hitSlop 或 44×44 CSS px 的 + 按钮四向边界落点偏移",
        );
      } finally {
        report.artifacts.push(await capture("msg001-17-touch.png"));
        await page.setViewportSize({ width: 1440, height: 900 });
        await cdp.detach();
      }
    });
  } catch (error) {
    evidence.setupError = String(error.stack ?? error).slice(0, 3000);
    for (const id of caseIds) {
      const item = report.cases[`TC-MSG001-${id}`];
      if (!item.checks) item.details = `前置未成立，见 msg001.setupError：${error.message}`;
    }
    report.artifacts.push(await capture("msg001-fixture-blocked.png"));
  } finally {
    evidence.archiveErrors = [];
    for (const id of created.reverse()) {
      if (!evidence.archived.includes(id)) {
        try {
          await client.archiveAgent(id);
          evidence.archived.push(id);
        } catch (error) {
          evidence.archiveErrors.push({ id, message: String(error.message) });
        }
      }
    }
    for (const id of controls) {
      await client.archiveWorkspace(id).catch((error) => evidence.archiveErrors.push({ id, message: String(error.message) }));
    }
    await client.close();
  }
}
