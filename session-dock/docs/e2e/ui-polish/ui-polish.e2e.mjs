import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "@e2e-dev/web";
import { chromium } from "playwright-core";

const dir = process.env.QA_EVIDENCE_DIR;

async function record(id, data, rules) {
  const outcomes = Object.fromEntries(Object.entries(rules).map(([name, result]) => [name, Boolean(result)]));
  const failed = Object.keys(outcomes).filter((key) => !outcomes[key]);
  const result = { id, status: failed.length ? "FAIL" : "PASS", outcomes, data };
  await writeFile(join(dir, id + ".json"), JSON.stringify(result, null, 2) + "\n");
  return failed.map((name) => id + " " + name);
}

function assertPassed(failures) {
  assert.equal(failures.length, 0, failures.join("\n"));
}

function domState() {
  const rect = (node) => node?.getBoundingClientRect().toJSON() ?? null;
  const text = (selector, node = document) => node.querySelector(selector)?.textContent ?? "";
  const card = document.querySelector(".sd-card");
  const list = document.querySelector(".sd-list");
  const block = document.querySelector(".sd-hud-blocked-text");
  const visibility = window.dockQA?.snapshot();
  return {
    viewport: [innerWidth, innerHeight], dpr: devicePixelRatio, touchPoints: navigator.maxTouchPoints,
    docClient: document.documentElement.clientWidth, docScroll: document.documentElement.scrollWidth,
    card: rect(card), cardClient: card?.clientWidth, cardScroll: card?.scrollWidth,
    list: list && { ...rect(list), client: list.clientHeight, scroll: list.scrollHeight, topOffset: list.scrollTop,
      clipBottom: list.getBoundingClientRect().top + list.clientTop + list.clientHeight,
      scrollBehavior: getComputedStyle(list).scrollBehavior },
    footer: text(".sd-scroll-footer"), hud: text(".sd-hud-section"),
    hudLine: text(".sd-hud-line"), alert: text(".sd-alert-badge"), tokens: text(".sd-main-tokens"),
    elapsed: text(".sd-main-elapsed"), childHigh: text(".sd-row-alert-badge-high"),
    block: block && { ...rect(block), expanded: block.classList.contains("is-expanded"),
      text: block.textContent, scroll: block.scrollHeight, client: block.clientHeight,
      toggle: text(".sd-hud-blocked-toggle"), clamp: getComputedStyle(block).webkitLineClamp,
      lineHeight: Number.parseFloat(getComputedStyle(block).lineHeight) },
    rows: [...document.querySelectorAll(".sd-row")].map((row) => {
      const model = row.querySelector(".sd-model");
      const status = row.querySelector(".sd-status");
      const top = row.querySelector(".sd-row-top");
      return { ...rect(row), title: text(".sd-title", row), status: status.textContent, statusRect: rect(status),
        topRect: rect(top), titleRect: rect(row.querySelector(".sd-title")), atEnd: top.lastElementChild === status,
        model: model.textContent, fullModel: model.getAttribute("title"),
        inline: text(".sd-meta .sd-summarizing-tag", row), text: row.textContent };
    }),
    visibility,
  };
}

async function open(app, browser, scenario, readySelector = ".sd-card") {
  await app.open("/?case=" + scenario);
  await browser.evaluate(async (selector) => {
    const deadline = performance.now() + 4500;
    while (!document.querySelector(selector) && performance.now() < deadline) {
      await new Promise(requestAnimationFrame);
    }
    if (!document.querySelector(selector)) throw new Error("Fixture ready timeout " + selector);
    await document.fonts.ready;
    await new Promise(requestAnimationFrame);
  }, readySelector);
}

function waitInBrowser(condition, expected = {}) {
  return async (browser) => browser.evaluate(async ({ condition, expected }) => {
    const predicate = {
      rows: () => document.querySelectorAll(".sd-row").length === expected.count &&
        Boolean(document.querySelector(".sd-hud-tag-goal")),
      bottom: () => {
        const list = document.querySelector(".sd-list");
        return document.querySelector(".sd-scroll-footer")?.textContent.includes("已滑到底部") &&
          Math.abs(list.scrollTop - (list.scrollHeight - list.clientHeight)) <= 0.5;
      },
      mounted: () => window.dockQA.snapshot().mounted === expected.value,
      ticks: () => window.dockQA.snapshot().ticks >= expected.count,
      dark: () => getComputedStyle(document.querySelector(".sd-card")).getPropertyValue("--sd-surface0").trim() === "#191e27",
      high: () => document.querySelector(".sd-alert-badge")?.textContent === "2 告警",
    }[condition];
    const deadline = performance.now() + 5200;
    while (!predicate() && performance.now() < deadline) await new Promise(requestAnimationFrame);
    return Boolean(predicate());
  }, { condition, expected });
}

async function cropCard(app, state, filename) {
  const source = await app.screenshot(filename.replace(".png", ""));
  const { card, dpr } = state;
  const left = Math.floor(card.left * dpr);
  const top = Math.floor(card.top * dpr);
  const right = Math.ceil(card.right * dpr);
  const bottom = Math.ceil(card.bottom * dpr);
  execFileSync("magick", [source, "-crop", `${right - left}x${bottom - top}+${left}+${top}`,
    "+repage", join(dir, filename)]);
}

test("2 · 亮色桌面排序、几何、内联摘要、HUD 清洗", async ({ app, browser }) => {
  await open(app, browser, "light");
  assert.ok(await waitInBrowser("rows", { count: 4 })(browser));
  const state = await browser.evaluate(domState);
  await cropCard(app, state, "desktop-light-top.png");
  const expected = ["告警 · 检查服务依赖", "较新 · 验证 Dock 渲染", "较早 · 复核移动端交互", "已完成 · 汇总回归证据"];
  const dispatch = await browser.evaluate(() => window.dockQA.dispatch);
  const failures = await record("02-desktop-light", { ...state, dispatch }, {
    "1280×800、960px 卡片、DPR 2": state.viewport.join() === "1280,800" && Math.abs(state.card.width - 960) <= 5 && state.dpr === 2,
    "a 排序和状态": state.rows.map((r) => r.title).join() === expected.join() &&
      state.rows.map((r) => r.status.split(" · ")[0]).join() === "需关注,进行中,进行中,已完成",
    "b 相邻行零重叠": state.rows.slice(1).every((row, i) => state.rows[i].bottom <= row.top),
    "c 第三条完整且第四条可滚动": state.rows[2].bottom <= state.list.clipBottom + 0.5 &&
      state.rows[3].bottom > state.list.clipBottom && state.list.scroll > state.list.client && state.footer.includes("向下滑动"),
    "e 状态胶囊右对齐": state.rows.every((r) => r.atEnd && Math.abs(r.statusRect.right - r.topRect.right) <= 0.5 &&
      r.statusRect.left >= r.titleRect.right - 0.5),
    "e 模型简称及完整 title": state.rows.every((r) =>
      r.model === "gemini-4-hydrogen" && r.fullModel === "antigravity/gemini-4-hydrogen"),
    "f 仅 meta 内联摘要": state.rows[1].inline.replace(/^·\s*/, "") === "摘要中" && !state.rows[1].text.includes("摘要生成中"),
    "g heredoc 未进入 HUD": dispatch.includes("npm test") && !/PROMPT=|npm test|✓✓/.test(state.hud),
    "g 子任务假阻塞过滤及主任务真实阻塞": !/未观察到|⛔/.test(state.rows[0].text) &&
      state.block?.text.includes("503") && !state.visibility.errors.length,
  });
  await open(app, browser, "three");
  assert.ok(await waitInBrowser("rows", { count: 3 })(browser));
  const three = await browser.evaluate(domState);
  failures.push(...await record("02d-three", three, {
    "d 三条时移除提示栏": !three.footer && three.list.scroll <= three.list.client && three.rows.length === 3,
  }));
  await open(app, browser, "fake");
  assert.ok(await waitInBrowser("rows", { count: 4 })(browser));
  const fake = await browser.evaluate(domState);
  failures.push(...await record("02g-fake-main", fake, {
    "g 主任务假阻塞过滤": !fake.block && !/未观察到|⛔/.test(fake.hud),
  }));
  assertPassed(failures);
});

test("3 · 滚动、1 秒指标刷新、阻塞展开与收起", async ({ app, browser }) => {
  await open(app, browser, "light");
  assert.ok(await waitInBrowser("rows", { count: 4 })(browser));
  const before = await browser.evaluate(domState);
  await browser.evaluate(() => document.querySelector(".sd-list").scrollTo({ top: 10000 }));
  const reachedBottom = await waitInBrowser("bottom")(browser);
  const bottom = await browser.evaluate(domState);
  await browser.evaluate(() => {
    const selectors = [".sd-list", ".sd-collapse-btn", ".sd-refresh-btn", ".sd-hud-blocked-toggle"];
    const baseline = selectors.map((selector) => document.querySelector(selector));
    window.tickSamples = [];
    const list = baseline[0];
    const tokens = document.querySelector(".sd-main-tokens");
    const elapsed = document.querySelector(".sd-main-elapsed");
    new MutationObserver(() => {
      const tick = window.dockQA.snapshot().ticks;
      if (tick > 0 && !window.tickSamples.some((sample) => sample.tick === tick)) window.tickSamples.push({
        tick, ms: performance.now(), scrollTop: list.scrollTop, tokens: tokens.textContent,
        elapsed: elapsed.textContent, same: selectors.map((selector, i) => document.querySelector(selector) === baseline[i]),
      });
    }).observe(document.querySelector(".sd-card").parentElement, { subtree: true, childList: true, characterData: true });
    window.dockQA.startTicks(1000);
  });
  const firstThree = await waitInBrowser("ticks", { count: 3 })(browser);
  await browser.locator(".sd-hud-blocked-toggle").tap();
  const justExpanded = await browser.evaluate(domState);
  const laterTick = await waitInBrowser("ticks", { count: justExpanded.visibility.ticks + 1 })(browser);
  const expanded = await browser.evaluate(domState);
  await cropCard(app, expanded, "desktop-light-scrolled.png");
  await browser.locator(".sd-hud-blocked-toggle").tap();
  const collapsed = await browser.evaluate(domState);
  const samples = await browser.evaluate(() => {
    window.dockQA.stopTicks();
    return window.tickSamples;
  });
  // MutationObserver 在下一帧绘制前取样，验证结构重绘完成后的首次可读位置。
  const structure = await browser.evaluate(async () => {
    const title = "较早 · 复核移动端实测";
    const selectors = [".sd-list", ".sd-collapse-btn", ".sd-refresh-btn", ".sd-hud-blocked-toggle"];
    const original = selectors.map((selector) => document.querySelector(selector));
    const beforeTop = original[0].scrollTop;
    const after = await new Promise((resolve, reject) => {
      const observer = new MutationObserver(() => {
        if (![...document.querySelectorAll(".sd-title")].some((node) => node.textContent === title)) return;
        clearTimeout(deadline);
        observer.disconnect();
        const nodes = selectors.map((selector) => document.querySelector(selector));
        const list = nodes[0];
        resolve({
          title,
          top: list.scrollTop,
          client: list.clientHeight,
          scroll: list.scrollHeight,
          behavior: getComputedStyle(list).scrollBehavior,
          same: nodes.map((node, i) => node === original[i]),
        });
      });
      const deadline = setTimeout(() => {
        observer.disconnect();
        reject(new Error("结构重绘后未出现新标题"));
      }, 4000);
      observer.observe(document.querySelector(".sd-card").parentElement, {
        childList: true, subtree: true, characterData: true,
      });
      window.dockQA.renameOlder(title);
    });
    const frameTops = [];
    for (let frame = 0; frame < 3; frame++) {
      await new Promise(requestAnimationFrame);
      frameTops.push(document.querySelector(".sd-list").scrollTop);
    }
    return { beforeTop, after, frameTops };
  });
  const initial = samples.slice(0, 3);
  assertPassed(await record("03-scroll-refresh", { before, bottom, justExpanded, expanded, collapsed, samples, structure },
    {
      "底部提示变化且第四条完整": reachedBottom && before.footer !== bottom.footer &&
        bottom.rows[3].bottom <= bottom.list.clipBottom + 0.5 && bottom.rows[3].top >= bottom.list.top - 0.5,
      "至少三次 1s 仅指标刷新并更新 Token": firstThree && initial.length === 3 &&
        new Set([before.tokens, ...initial.map((r) => r.tokens)]).size === 4 &&
        initial.slice(1).every((r, i) => r.ms - initial[i].ms >= 850 && r.ms - initial[i].ms <= 1150),
      "刷新保持滚动和各按钮引用": initial.length === 3 &&
        initial.every((r) => r.scrollTop === bottom.list.topOffset && r.same.every(Boolean)),
      "结构重绘后的首个采样及随后三帧保持滚动且不使用 smooth": !structure.after.same[0] &&
        structure.after.behavior === "auto" && structure.beforeTop === bottom.list.topOffset &&
        structure.after.top === structure.beforeTop && structure.frameTops.every((top) => top === structure.beforeTop),
      "展开显示全文并在下一次刷新保持": laterTick && expanded.block?.expanded &&
        expanded.block.height > before.block.height && expanded.block.scroll <= expanded.block.client + 1 &&
        expanded.block.text === before.block.text && expanded.list.topOffset === bottom.list.topOffset,
      "收起恢复高度及行数": !collapsed.block?.expanded &&
        Math.abs(collapsed.block.height - before.block.height) <= 0.5 && collapsed.block.clamp === "2",
    }));
});

test("4A · 延迟插入 toolbar 自动挂载", async ({ app, browser }) => {
  await open(app, browser, "late", "#qa-pill");
  const before = await browser.evaluate(() => ({ ...window.dockQA.snapshot(),
    toolbar: Boolean(document.querySelector('[data-testid="agent-controls-toolbar"]')) }));
  const insertion = await browser.evaluate(async () => {
    // 先跨过六帧重试，再由 MutationObserver 接收真实 DOM 插入。
    const elapsedFrom = performance.now();
    const frames = 14;
    for (let frame = 0; frame < frames; frame++) await new Promise(requestAnimationFrame);
    const beforeInsert = window.dockQA.snapshot();
    const insertedAt = performance.now();
    window.dockQA.installToolbar();
    return { elapsedFrom, frames, beforeInsert, insertedAt };
  });
  const mounted = await waitInBrowser("mounted", { value: true })(browser);
  const after = await browser.evaluate(domState);
  const observedAt = await browser.evaluate(() => performance.now());
  assertPassed(await record("04a-late", { before, after, insertion, observedAt }, {
    "六帧后仍未挂载、仅插入 toolbar 后在观察窗口内自动挂载": !before.toolbar && !before.mounted &&
      insertion.frames > 6 && !insertion.beforeInsert.mounted && observedAt < 2500 &&
      before.pillTitle === "收起会话状态" && mounted && after.rows.length === 4,
  }));
});

test("4B · 未挂载时点击胶囊保留展开态", async ({ app, browser }) => {
  await open(app, browser, "premount", "#qa-pill");
  const before = await browser.evaluate(() => window.dockQA.snapshot());
  await browser.locator("#qa-pill").tap();
  const clicked = await browser.evaluate(() => window.dockQA.snapshot());
  await browser.evaluate(() => window.dockQA.installToolbar());
  const mounted = await waitInBrowser("mounted", { value: true })(browser);
  const after = await browser.evaluate(domState);
  assertPassed(await record("04b-premount", { before, clicked, after }, {
    "未挂载时没有错误反转": !before.mounted && before.pillTitle === "收起会话状态" &&
      !clicked.mounted && clicked.state.manualState === "expanded" && mounted && after.rows.length === 4,
  }));
});

test("4C · 高频指标刷新期间连点 5 次", async ({ app, browser }) => {
  await open(app, browser, "light");
  assert.ok(await waitInBrowser("rows", { count: 4 })(browser));
  const samples = [];
  await browser.evaluate(() => window.dockQA.startTicks(35));
  await waitInBrowser("ticks", { count: 1 })(browser);
  for (let click = 1; click <= 5; click++) {
    const open = click % 2 === 0;
    await browser.locator(open ? "#qa-pill" : ".sd-collapse-btn").tap();
    const synced = await waitInBrowser("mounted", { value: open })(browser);
    samples.push({ click, open, synced, ...await browser.evaluate(() => window.dockQA.snapshot()) });
  }
  await browser.evaluate(() => window.dockQA.stopTicks());
  assertPassed(await record("04c-rapid", { samples }, {
    "5 次点击状态与实际 DOM 同步": samples.length === 5 && samples.every((sample) =>
      sample.synced && sample.mounted === sample.open && sample.state.manualState === (sample.open ? "expanded" : "collapsed") &&
      sample.pillTitle === (sample.open ? "收起会话状态" : "展开会话状态")),
    "点击区间有持续指标刷新": samples[4].ticks > samples[0].ticks,
  }));
});

test("4D · 主子同时有 high，收起后下个 tick 不回弹", async ({ app, browser }) => {
  await open(app, browser, "high");
  const twoHigh = await waitInBrowser("high")(browser);
  const before = await browser.evaluate(domState);
  await browser.locator(".sd-collapse-btn").tap();
  await waitInBrowser("mounted", { value: false })(browser);
  const clicked = await browser.evaluate(() => window.dockQA.snapshot());
  await browser.evaluate(() => window.dockQA.startTicks(1000));
  const nextTick = await waitInBrowser("ticks", { count: 1 })(browser);
  const after = await browser.evaluate(async () => {
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    window.dockQA.stopTicks();
    return window.dockQA.snapshot();
  });
  assertPassed(await record("04d-high-collapse", { before, clicked, after }, {
    "主子各有一条已验证的 high 告警": twoHigh && before.hudLine.includes("qa-main-config") && Boolean(before.childHigh),
    "下一 tick 仍折叠且两个 key 均已记录": nextTick && !clicked.mounted && !after.mounted &&
      after.state.manualState === "collapsed" && after.state.dismissedIssueKeys.length === 2 && after.pillLabel === "2 告警",
  }));
});

test("5A · 切暗色并采集实拍和计算色值", async ({ app, browser }) => {
  await open(app, browser, "light");
  assert.ok(await waitInBrowser("rows", { count: 4 })(browser));
  await browser.evaluate(() => window.dockQA.setDark());
  const switched = await waitInBrowser("dark")(browser);
  const state = await browser.evaluate(domState);
  await cropCard(app, state, "desktop-dark.png");
  const palette = await browser.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d");
    const sample = (color) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return Array.from(context.getImageData(0, 0, 1, 1).data);
    };
    const luminance = (rgb) => rgb.slice(0, 3).map((x) => x / 255).map((v, i) =>
      (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4) * [0.2126, 0.7152, 0.0722][i]
    ).reduce((sum, value) => sum + value, 0);
    const pairs = [".sd-header-label", ".sd-main-tokens", ".sd-hud-tag-goal", ".sd-hud-tag-progress",
      ".sd-hud-tag-review", ".sd-hud-blocked", ".sd-hud-blocked-toggle", ".sd-status", ".sd-model",
      ".sd-scroll-footer", ".sd-refresh-btn"];
    const elements = [...document.querySelectorAll(".sd-card, .sd-card *")];
    return {
      pairs: pairs.map((selector) => {
        const node = document.querySelector(selector);
        const foreground = sample(getComputedStyle(node).color);
        const layers = [];
        for (let parent = node; parent; parent = parent.parentElement) {
          const color = sample(getComputedStyle(parent).backgroundColor);
          if (color[3]) layers.unshift(color);
        }
        const background = layers.reduce((base, layer) => base.map((channel, i) =>
          Math.round(layer[i] * layer[3] / 255 + channel * (1 - layer[3] / 255))), [255, 255, 255]);
        const levels = [luminance(foreground), luminance(background)];
        return { selector, foreground, background, ratio: (Math.max(...levels) + .05) / (Math.min(...levels) + .05) };
      }),
      lightSurfaces: elements.map((el) => ({ className: el.className, css: getComputedStyle(el).backgroundColor }))
        .filter(({ css }) => { const rgb = sample(css); return rgb[3] > 100 && luminance(rgb) > .6; }),
    };
  });
  assertPassed(await record("05a-dark", { ...state, palette }, {
    "切换暗变量且无亮底残留": switched && !palette.lightSurfaces.length,
    "抽样文字对比度至少 4.5:1": palette.pairs.every((pair) => pair.ratio >= 4.5),
  }));
});

test("5B · 390×844 Chromium 触控视口", async () => {
  const browser = await chromium.connectOverCDP(process.env.QA_CDP_URL);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const page = await context.newPage();
    await page.goto(process.env.QA_HTTP_URL + "/?case=light");
    await page.locator(".sd-summarizing-tag").waitFor();
    await page.evaluate(() => document.fonts.ready.then(() => null));
    const state = await page.evaluate(domState);
    await page.screenshot({ path: join(dir, "mobile-390.png"), scale: "device" });
    const target = page.locator(".sd-refresh-btn");
    const touchGeometry = await target.boundingBox();
    await page.evaluate(() => {
      window.touchEvents = [];
      document.addEventListener("pointerdown", (e) => window.touchEvents.push(e.pointerType), { capture: true });
    });
    await target.tap();
    await page.waitForFunction(() => window.dockQA.snapshot().refreshes === 1);
    await page.locator(".sd-hud-blocked-toggle").tap();
    await page.locator(".sd-hud-blocked-text.is-expanded").waitFor();
    const expandedBlock = (await page.evaluate(domState)).block;
    await page.locator(".sd-hud-blocked-toggle").tap();
    await page.locator(".sd-hud-blocked-text.is-expanded").waitFor({ state: "detached" });
    const collapsedBlock = (await page.evaluate(domState)).block;
    await page.locator(".sd-collapse-btn").tap();
    await page.locator(".sd-card").waitFor({ state: "detached" });
    await page.locator("#qa-pill").tap();
    await page.locator(".sd-card").waitFor();
    const after = await page.evaluate(domState);
    const touchEvents = await page.evaluate(() => window.touchEvents);
    assertPassed(await record("05b-mobile", { state, after, expandedBlock, collapsedBlock, touchGeometry, touchEvents }, {
      "初始态实为两行且正文被截断": !state.block.expanded && state.block.clamp === "2" &&
        Math.abs(state.block.height - 2 * state.block.lineHeight) <= 0.5 && state.block.scroll > state.block.client &&
        state.block.toggle === "展开",
      "展开解除截断并至少增加一行": expandedBlock.expanded && expandedBlock.clamp === "none" &&
        expandedBlock.height >= state.block.height + state.block.lineHeight - 0.5 &&
        expandedBlock.scroll <= expandedBlock.client + 1 && expandedBlock.text === state.block.text &&
        expandedBlock.toggle === "收起",
      "收起精准回到初始两行高度": !collapsedBlock.expanded && collapsedBlock.clamp === "2" &&
        collapsedBlock.height === state.block.height && collapsedBlock.scroll > collapsedBlock.client &&
        collapsedBlock.toggle === "展开",
      "CSS 视口 390×844 / DPR 2": state.viewport.join() === "390,844" && state.dpr === 2 && state.touchPoints > 0,
      "文档与卡片无横向溢出": state.docScroll === state.docClient && state.cardScroll === state.cardClient &&
        after.docScroll === after.docClient && after.cardScroll === after.cardClient,
      "五次真实触控完成刷新、展开、收起和重开": touchEvents.length === 5 && touchEvents.every((type) => type === "touch") &&
        after.visibility.refreshes === 1 && after.visibility.mounted && !after.visibility.errors.length,
    }));
  } finally {
    await context.close();
    await browser.close();
  }
});
