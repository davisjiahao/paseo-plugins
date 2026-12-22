import assert from "node:assert/strict";
import { copyFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "@e2e-dev/web";
import { expect } from "e2e";

const dir = process.env.QA_EVIDENCE_DIR;
const collected = [".sd-card", ".sd-header", ".sd-header-title", ".sd-header-dot",
  ".sd-header-label", ".sd-count-badge", ".sd-main-metrics", ".sd-main-elapsed",
  ".sd-main-tokens", ".sd-alert-badge", ".sd-autosteer-badge", ".sd-header-actions",
  ".sd-steer-btn", ".sd-refresh-btn", ".sd-collapse-btn"];

async function open({ app, browser, screen }, name, width = 1280, height = 800) {
  await app.open(`/?case=${name}`);
  await browser.setViewport({ width, height });
  await expect(screen.getByText("会话状态", { exact: true })).toBeVisible();
  await browser.evaluate(async () => { await document.fonts.ready; return null; });
}

function inspect(browser) {
  return browser.evaluate((selectors) => {
    const nodes = Object.fromEntries(selectors.map((selector) => {
      const element = document.querySelector(selector);
      if (!element) return [selector, null];
      const { left, right, top, bottom, width, height } = element.getBoundingClientRect();
      const css = getComputedStyle(element);
      const hit = document.elementFromPoint(left + width / 2, top + height / 2);
      return [selector, {
        left, right, top, bottom, width, height, text: element.textContent,
        // 读取原始属性，区分无 title 与阻断继承的空 title。
        classes: element.className, title: element.getAttribute("title"), scroll: element.scrollWidth,
        // 顶栏内容高使用 clientHeight，边框另计入可见外框。
        client: element.clientWidth, clientHeight: element.clientHeight, color: css.color, background: css.backgroundColor,
        overflow: css.overflowX, ellipsis: css.textOverflow, wrap: css.flexWrap,
        hit: Boolean(hit && element.contains(hit)),
      }];
    }));
    return {
      nodes, titleOrder: [...document.querySelector(".sd-header-title").children].map((el) => el.className),
      listCount: document.querySelectorAll(".sd-list").length, media: matchMedia("(max-width: 430px)").matches,
      viewport: [innerWidth, innerHeight], documentWidth: document.documentElement.scrollWidth,
      errors: window.dockQA.errors,
    };
  }, collected);
}

async function save(app, browser, file, extras = {}) {
  const shot = await app.screenshot(file);
  await copyFile(shot, join(dir, `${file}.png`));
  const state = await inspect(browser);
  await writeFile(join(dir, `${file}.json`), JSON.stringify({ ...state, ...extras }, null, 2) + "\n");
  return state;
}

function noOverflow(node, name, allowance = 0) {
  assert.ok(node && node.scroll <= node.client + allowance, `${name}: scroll=${node?.scroll}, client=${node?.client}`);
}

function fits(inner, outer, name) {
  assert.ok(inner && outer && inner.width > 0 && inner.height > 0 &&
    inner.left >= outer.left - 1 && inner.right <= outer.right + 1 &&
    inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1,
  `${name} clipped or missing: ${JSON.stringify({ inner, outer })}`);
}

function noOverlap(group) {
  for (const [i, [aName, a]] of group.entries()) {
    for (const [bName, b] of group.slice(i + 1)) {
      const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      assert.ok(width <= 0.5 || height <= 0.5, `${aName} overlaps ${bName} by ${width}×${height}px`);
    }
  }
}

function layout(state, { badges = [], alert = false, mobile = false, metrics = true } = {}) {
  const nodes = state.nodes;
  const card = nodes[".sd-card"];
  const header = nodes[".sd-header"];
  const title = nodes[".sd-header-title"];
  const actions = nodes[".sd-header-actions"];
  noOverflow(card, "card", mobile ? 1 : 0);
  noOverflow(header, "header", mobile ? 1 : 0);
  noOverflow(title, "header title", mobile ? 1 : 0);
  noOverflow(actions, "header actions");
  assert.ok(state.documentWidth <= state.viewport[0] + 1, "page has horizontal overflow");
  fits(header, card, "header");
  fits(actions, header, "header actions");
  const labels = [".sd-header-dot", ".sd-header-label", ...badges, ...(metrics ? [".sd-main-metrics"] : [])];
  for (const name of labels) {
    fits(nodes[name], title, name);
    noOverflow(nodes[name], name, mobile ? 1 : 0);
  }
  const buttonNames = [...(alert ? [".sd-steer-btn"] : []), ".sd-refresh-btn", ".sd-collapse-btn"];
  for (const name of buttonNames) {
    fits(nodes[name], actions, name);
    noOverflow(nodes[name], name);
    assert.ok(nodes[name].hit, `${name} failed hit testing`);
  }
  noOverlap([...labels, ...buttonNames].map((name) => [name, nodes[name]]));
  // 宽桌面逐项核对 32px 顶栏和同一行的垂直中心。
  if (state.viewport[0] === 1280) {
    assert.equal(header.clientHeight, 32);
    for (const name of [...labels, ...buttonNames]) {
      assert.ok(Math.abs((nodes[name].top + nodes[name].bottom - header.top - header.bottom) / 2) <= 1, `${name} left the desktop row`);
    }
  }
  assert.deepEqual(state.errors, []);
}

function seconds(text) {
  const match = text.match(/^本轮 (?:(\d+)m)?(?:(\d+)s)? · 总 (?:(\d+)m)?(?:(\d+)s)?$/);
  assert.ok(match, `expected both elapsed labels: ${text}`);
  return [Number(match[1] ?? 0) * 60 + Number(match[2] ?? 0),
    Number(match[3] ?? 0) * 60 + Number(match[4] ?? 0)];
}

const fullTokens = "ctx 89k · 入 88.8k · 出 164 · 缓存 98%";
const baseOrder = ["sd-header-dot", "sd-header-label", "sd-count-badge", "sd-main-metrics"];

test("a · 1280×800 亮色，运行秒跳、流式 Token 合并与按钮", async ({ app, browser, screen }) => {
  await open({ app, browser, screen }, "running");
  const before = await inspect(browser);
  const elapsed = ".sd-main-elapsed";
  const tokens = ".sd-main-tokens";
  assert.deepEqual(before.titleOrder, baseOrder);
  assert.equal(before.nodes[".sd-count-badge"].text, "1 · 1 进行中");
  assert.equal(before.nodes[elapsed].classes, "sd-main-elapsed sd-main-elapsed-running");
  assert.equal(before.nodes[tokens].text, fullTokens.replace("89k", "82k"));
  assert.equal(before.nodes[".sd-refresh-btn"].text, "刷新摘要");
  assert.equal(before.nodes[".sd-collapse-btn"].text, "收起");
  const running = await browser.evaluate((initial) => new Promise((resolve, reject) => {
    const observer = new MutationObserver(check);
    const timeout = setTimeout(() => { observer.disconnect(); reject(Error("Elapsed text did not tick")); }, 6000);
    function check() {
      const current = document.querySelector(".sd-main-elapsed")?.textContent;
      const evidence = window.dockQA.tickEvidence();
      if (evidence.ageMs <= 1200 || current === initial) return;
      observer.disconnect();
      clearTimeout(timeout);
      resolve({ current, ...evidence });
    }
    observer.observe(document.querySelector("#host"), { childList: true, subtree: true });
    check();
  }), before.nodes[elapsed].text);
  const first = seconds(before.nodes[elapsed].text);
  const later = seconds(running.current);
  assert.ok(later.every((value, i) => value > first[i]), JSON.stringify({ first, later, running }));
  await browser.evaluate(() => { window.dockQA.stream(); return null; });
  const usage = await browser.evaluate(() => window.dockQA.usage());
  const after = await save(app, browser, "a-desktop-light-running", { before, running, usage });
  assert.deepEqual(usage.snapshot, { contextWindowUsedTokens: 89000 });
  assert.equal(usage.merged.inputTokens, 1800);
  assert.equal(usage.merged.outputTokens, 164);
  assert.equal(usage.merged.cachedInputTokens, 87000);
  assert.equal(after.nodes[tokens].text, fullTokens);
  assert.deepEqual(after.viewport, [1280, 800]);
  layout(after, { badges: [".sd-count-badge"] });
  for (const name of [elapsed, tokens]) {
    fits(after.nodes[name], after.nodes[".sd-main-metrics"], name);
    noOverflow(after.nodes[name], name);
  }
});

test("b · 1280×800 暗色，运行转空闲并冻结末轮", async ({ app, browser, screen }) => {
  await open({ app, browser, screen }, "idle");
  const elapsed = ".sd-main-elapsed";
  assert.match((await inspect(browser)).nodes[elapsed].classes, /running$/);
  await browser.evaluate(() => { window.dockQA.idle(); return null; });
  const idle = await save(app, browser, "b-desktop-dark-idle");
  // 在冻结后重放旧 running 和旧用量，校验真实顶栏保持完全相同。
  await browser.evaluate(() => { window.dockQA.replayOldRunning(); return null; });
  const replayed = await inspect(browser);
  assert.deepEqual(replayed.nodes[elapsed], idle.nodes[elapsed]);
  assert.deepEqual(replayed.nodes[".sd-main-tokens"], idle.nodes[".sd-main-tokens"]);
  // 先确认普通会话发生 LRU 淘汰，再推送较新的主会话元数据。
  const lru = await browser.evaluate(() => window.dockQA.pressureUsageCache());
  assert.deepEqual(lru, { oldTiming: null, oldUsage: null, newestRetained: true });
  await browser.evaluate(() => { window.dockQA.unrelatedIdleUpdate(); return null; });
  // 保留重放时的两项指标和 LRU 淘汰结果，便于与新元数据刷新后比较。
  const advanced = await save(app, browser, "b-desktop-dark-idle-metadata", {
    previous: idle.nodes[elapsed].text, replayed: [replayed.nodes[elapsed], replayed.nodes[".sd-main-tokens"]], lru,
  });
  assert.equal(idle.nodes[elapsed].classes, "sd-main-elapsed sd-main-elapsed-idle");
  assert.equal(advanced.nodes[elapsed].classes, "sd-main-elapsed sd-main-elapsed-idle");
  assert.equal(idle.nodes[elapsed].text, "本轮 4m15s · 总 18m33s");
  assert.equal(seconds(advanced.nodes[elapsed].text)[0], seconds(idle.nodes[elapsed].text)[0]);
  assert.equal(advanced.nodes[".sd-main-tokens"].text, fullTokens);
  assert.equal(idle.nodes[".sd-main-tokens"].text, fullTokens);
  assert.deepEqual(advanced.viewport, [1280, 800]);
  for (const state of [idle, advanced]) {
    layout(state, { badges: [".sd-count-badge"] });
    const { color, background } = state.nodes[elapsed];
    const luminance = (css) => {
      const channels = css.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
      assert.ok(channels, `expected opaque computed rgb: ${css}`);
      return channels.slice(1).map(Number).reduce((total, value, i) => {
        const t = value / 255;
        return total + [0.2126, 0.7152, 0.0722][i] * (t <= 0.04045 ? t / 12.92 : ((t + 0.055) / 1.055) ** 2.4);
      }, 0);
    };
    const bg = luminance(background);
    assert.ok(bg < 0.1 && (luminance(color) + 0.05) / (bg + 0.05) >= 4.5, `contrast: ${color} on ${background}`);
  }
  // 新消息入场时保留旧 activeTurn，核对 DOM 本轮时钟从新消息起算。
  await browser.evaluate(() => { window.dockQA.restartWithOldTurn(); return null; });
  const restarted = await save(app, browser, "b-desktop-dark-restarted");
  assert.match(restarted.nodes[elapsed].classes, /running$/);
  const [newRoundSeconds] = seconds(restarted.nodes[elapsed].text);
  assert.ok(newRoundSeconds >= 5 && newRoundSeconds <= 6, restarted.nodes[elapsed].text);
  assert.equal(restarted.nodes[".sd-main-tokens"].text, fullTokens);
  layout(restarted, { badges: [".sd-count-badge"] });
});

test("c · 1280×800 零子 Agent，指标紧邻会话状态", async ({ app, browser, screen }) => {
  await open({ app, browser, screen }, "zero");
  const state = await save(app, browser, "c-desktop-zero-children");
  assert.deepEqual(state.viewport, [1280, 800]);
  assert.equal(state.listCount, 0);
  assert.equal(state.nodes[".sd-count-badge"], null);
  assert.deepEqual(state.titleOrder, ["sd-header-dot", "sd-header-label", "sd-main-metrics"]);
  const gap = state.nodes[".sd-main-metrics"].left - state.nodes[".sd-header-label"].right;
  assert.ok(gap >= 0 && gap <= 7, `label/metrics gap=${gap}`);
  layout(state);
});

const crowded = [".sd-count-badge", ".sd-alert-badge", ".sd-autosteer-badge"];

test("d · 560px 窄桌面，告警、自动纠偏、三按钮、指标省略与 tooltip", async ({ app, browser, screen }) => {
  await open({ app, browser, screen }, "narrow", 560);
  const state = await save(app, browser, "d-narrow-alerts");
  assert.deepEqual(state.viewport, [560, 800]);
  assert.equal(state.media, false);
  assert.deepEqual(state.titleOrder, [...baseOrder, "sd-alert-badge", "sd-autosteer-badge"]);
  assert.equal(state.nodes[".sd-alert-badge"].text, "2 告警");
  assert.equal(state.nodes[".sd-autosteer-badge"].text, "已自动纠偏 1/2");
  layout(state, { badges: crowded, alert: true });
  const metrics = state.nodes[".sd-main-metrics"];
  const elapsed = state.nodes[".sd-main-elapsed"];
  const tokens = state.nodes[".sd-main-tokens"];
  // 完整提示来自共同父级，鼠标悬停两处时均找同一个 title。
  assert.equal(metrics.title, `主会话：${elapsed.text} · ${tokens.text}`);
  assert.equal(tokens.text, fullTokens.replace("89k", "82k"));
  assert.match(metrics.title, /本轮 .* · 总 .* · ctx .* · 入 .* · 出 .* · 缓存 /);
  for (const [name, node] of [[".sd-main-elapsed", elapsed], [".sd-main-tokens", tokens]]) {
    fits(node, metrics, name);
    assert.ok(node.hit && node.width > 0, `${name} must retain a visible hit area`);
    assert.equal(node.title, null, `${name} overrides the parent title`);
    await browser.locator(name).hover();
    const hoveredTitle = await browser.evaluate((selector) => {
      const hovered = document.querySelector(`${selector}:hover`);
      const titled = hovered?.closest("[title]");
      return titled?.matches(".sd-main-metrics") ? titled.getAttribute("title") : null;
    }, name);
    assert.equal(hoveredTitle, metrics.title);
  }
  assert.ok(tokens.scroll > tokens.client && tokens.overflow === "hidden" && tokens.ellipsis === "ellipsis",
    `Token truncation styles: ${JSON.stringify(tokens)}`);
});

test("e · 390×844 命中移动媒体查询，自然换行与真实点击", async ({ app, browser, screen }) => {
  await open({ app, browser, screen }, "mobile", 390, 844);
  const state = await save(app, browser, "e-mobile-alerts");
  assert.deepEqual(state.viewport, [390, 844]);
  assert.equal(state.media, true);
  assert.equal(state.nodes[".sd-main-metrics"].wrap, "wrap");
  assert.ok(state.nodes[".sd-main-metrics"].top >= state.nodes[".sd-header-label"].bottom - 0.5, "metrics did not wrap to another row");
  layout(state, { badges: crowded, alert: true, mobile: true });
  for (const name of [".sd-main-metrics", ".sd-main-tokens", ".sd-main-elapsed"]) noOverflow(state.nodes[name], name, 1);
  for (const name of [".sd-steer-btn", ".sd-refresh-btn", ".sd-collapse-btn"]) {
    assert.ok(state.nodes[name].height >= 44 && state.nodes[name].width >= 44, `small touch target: ${name}`);
    await browser.locator(name).tap();
  }
  await expect(screen.getByText("会话状态", { exact: true })).toHaveCount(0);
  const clicks = await browser.evaluate(() => window.dockQA.clicks);
  await writeFile(join(dir, "e-mobile-clicks.json"), JSON.stringify(clicks, null, 2) + "\n");
  assert.deepEqual(clicks, ["steer:looping:same:read", "refresh", "collapse"]);
});

test("f1 · 只有 ctx 时回退显示", async ({ app, browser, screen }) => {
  await open({ app, browser, screen }, "fallback");
  const state = await save(app, browser, "f1-context-only");
  assert.equal(state.nodes[".sd-main-elapsed"], null);
  assert.equal(state.nodes[".sd-main-tokens"].text, "ctx 82.4k");
  assert.equal(state.nodes[".sd-main-metrics"].title, "主会话：ctx 82.4k");
  layout(state);
});

test("f2 · 无合法时间且无用量，隐藏指标且无错误", async ({ app, browser, screen }) => {
  await open({ app, browser, screen }, "empty");
  const state = await save(app, browser, "f2-no-metrics");
  assert.equal(state.nodes[".sd-main-metrics"], null);
  assert.equal(state.nodes[".sd-main-elapsed"], null);
  assert.equal(state.nodes[".sd-main-tokens"], null);
  layout(state, { metrics: false });
});
