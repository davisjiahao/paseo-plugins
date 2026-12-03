/**
 * MOB001-T04 宿主接缝与浏览器 DOM 观测夹具（MOCK-MOB001-01）。
 * 提供：
 * 1. 宿主导航锚点 [data-testid="sidebar-nav-scroll"] 缺失模拟与恢复（TC-MOB001-MR-04 场景③）
 * 2. 真实抽屉根定位、建区入口完整 DOM 归属取证与几何/溢出/重叠检查器（TC-MOB001-MR-04/05）
 * 3. 轻量化 dismiss/openScreen 计数器工厂（供单测或独立校验复用）
 */

export function createHostActionRecorder() {
  const calls = [];
  return {
    calls,
    dismiss() {
      calls.push({ type: "dismiss", ts: Date.now() });
    },
    openScreen(payload) {
      calls.push({ type: "openScreen", payload, ts: Date.now() });
    },
    count(type) {
      return calls.filter((c) => c.type === type).length;
    },
    reset() {
      calls.length = 0;
    },
  };
}

/**
 * 在真实浏览器页面中暂时移除/恢复宿主 [data-testid="sidebar-nav-scroll"] 锚点，
 * 用于验证 MR-04 场景③（锚点缺失时 available=false 且不崩溃、窄屏仍仅保留单一主建区入口）。
 */
export async function simulateMissingNavScrollAnchor(page) {
  return await page.evaluate(() => {
    const el = document.querySelector('[data-testid="sidebar-nav-scroll"]');
    if (!el) return { existed: false };
    el.setAttribute("data-testid-backup", "sidebar-nav-scroll");
    el.removeAttribute("data-testid");
    return { existed: true };
  });
}

export async function restoreNavScrollAnchor(page) {
  return await page.evaluate(() => {
    const el = document.querySelector('[data-testid-backup="sidebar-nav-scroll"]');
    if (!el) return { restored: false };
    el.setAttribute("data-testid", "sidebar-nav-scroll");
    el.removeAttribute("data-testid-backup");
    return { restored: true };
  });
}

/**
 * 采集真实浏览器侧栏/抽屉根容器、全部可见建区候选控件完整 DOM 归属、
 * 全部可见行尾按钮、标题重叠与横向溢出。
 * 缺侧栏容器时直接抛错，绝不静默返回 0 溢出。
 */
export async function inspectSidebarGeometry(page, { requireDrawerOnNarrow = true } = {}) {
  return await page.evaluate(({ requireDrawer }) => {
    const isVisible = (el) => {
      if (!el) return false;
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      if (rect.right <= 0 || rect.left >= window.innerWidth) return false;
      return true;
    };

    const rectsOverlap = (a, b) => {
      const ix = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
      const iy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
      return ix > 0.5 && iy > 0.5;
    };

    const isNarrow = window.innerWidth < 680;

    // 1. 定位真实侧栏 / 移动抽屉根容器
    const multiRow = document.querySelector('[aria-label^="多仓工作区 "]');
    const navScroll = document.querySelector('[data-testid="sidebar-nav-scroll"]');
    const backupNavScroll = document.querySelector('[data-testid-backup="sidebar-nav-scroll"]');
    const anchorSeed =
      (multiRow && isVisible(multiRow) ? multiRow : null) ||
      (navScroll && isVisible(navScroll) ? navScroll : null) ||
      (backupNavScroll && isVisible(backupNavScroll) ? backupNavScroll : null) ||
      document.querySelector('[role="complementary"], aside');

    let drawerRoot = null;
    let fallbackNarrowContainer = null;
    if (anchorSeed) {
      let cur = anchorSeed;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        const r = cur.getBoundingClientRect();
        const role = cur.getAttribute("role");
        const style = window.getComputedStyle(cur);
        const tallEnough = r.height >= window.innerHeight * 0.6;
        if (r.width > 180 && r.width <= window.innerWidth && tallEnough) {
          if (role === "dialog" || role === "complementary" || cur.tagName.toLowerCase() === "aside" || style.position === "fixed") {
            drawerRoot = cur;
            break;
          }
          if (r.width < window.innerWidth - 4) {
            drawerRoot = cur;
          } else if (style.position === "absolute" || style.overflowY === "auto" || style.overflowY === "scroll") {
            fallbackNarrowContainer = cur;
          }
        }
        cur = cur.parentElement;
      }
      if (!drawerRoot) drawerRoot = fallbackNarrowContainer;
    }

    if (isNarrow && requireDrawer && !drawerRoot) {
      throw new Error("窄屏下未定位到真实打开的移动抽屉根容器（drawerRoot=null）");
    }

    const sidebarContainer =
      drawerRoot ||
      navScroll?.parentElement ||
      backupNavScroll?.parentElement ||
      document.querySelector('[role="complementary"], aside') ||
      null;

    if (!sidebarContainer) {
      throw new Error("侧栏容器缺失（sidebarContainer=null），禁止静默返回 0 溢出");
    }

    const drawerRect = drawerRoot ? drawerRoot.getBoundingClientRect() : null;
    const drawerRootInfo = drawerRoot
      ? {
          found: true,
          tagName: drawerRoot.tagName.toLowerCase(),
          role: drawerRoot.getAttribute("role") || null,
          dataTestId: drawerRoot.getAttribute("data-testid") || null,
          ariaLabel: drawerRoot.getAttribute("aria-label") || null,
          rect: {
            left: Math.round(drawerRect.left * 100) / 100,
            top: Math.round(drawerRect.top * 100) / 100,
            width: Math.round(drawerRect.width * 100) / 100,
            height: Math.round(drawerRect.height * 100) / 100,
          },
        }
      : { found: false };

    // 1b. 定位插件侧栏视图根容器（与宿主 sidebar-nav-scroll 隔离）
    const navScrollEl = navScroll || backupNavScroll;
    const pluginSeed =
      (multiRow && isVisible(multiRow) ? multiRow : null) ||
      document.querySelector('input[placeholder="筛选标题 / 分支 / 子仓 alias"]');
    let pluginSidebarRoot = null;
    if (pluginSeed) {
      let cur = pluginSeed;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        if (navScrollEl && cur.contains(navScrollEl)) break;
        if (drawerRoot && cur === drawerRoot) break;
        pluginSidebarRoot = cur;
        cur = cur.parentElement;
      }
    }

    // 2. 采集页面与抽屉根内全部可见「新建工作区」与「AI 建区」候选控件及完整 DOM 归属证据
    const collectCandidates = (targetLabel) => {
      const seen = new Set();
      const nodes = Array.from(document.querySelectorAll(`[aria-label="${targetLabel}"], button, [role="button"], a[href], [role="link"]`));
      const candidates = [];
      for (const el of nodes) {
        if (seen.has(el)) continue;
        seen.add(el);
        if (!isVisible(el)) continue;
        const ariaLabel = (el.getAttribute("aria-label") || "").trim();
        const textContent = (el.textContent || "").trim();
        const label = ariaLabel || textContent;
        if (label !== targetLabel) continue;
        // 避免把外层容器和内层纯文本同时算作两个按钮：若存在更内层或外层已收集的同语义按钮，仅保留真实交互控件
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const topEl = document.elementFromPoint(cx, cy);
        const disabled =
          el.hasAttribute("disabled") ||
          el.getAttribute("aria-disabled") === "true" ||
          window.getComputedStyle(el).pointerEvents === "none";
        const hitTestClickable = Boolean(!disabled && topEl && (el === topEl || el.contains(topEl) || topEl.contains(el)));
        const hostNavNode = el.closest('[data-testid="sidebar-nav-scroll"], [data-testid-backup="sidebar-nav-scroll"]');
        const inHostNavScroll = Boolean(hostNavNode);
        const inDrawerRoot = Boolean(drawerRoot && (drawerRoot === el || drawerRoot.contains(el)));
        const inPluginSidebarRoot = Boolean(pluginSidebarRoot && (pluginSidebarRoot === el || pluginSidebarRoot.contains(el)));
        const testIdAncestor = el.closest("[data-testid]");
        candidates.push({
          tagName: el.tagName.toLowerCase(),
          role: el.getAttribute("role") || el.tagName.toLowerCase(),
          ariaLabel: ariaLabel || null,
          textContent: textContent || null,
          dataTestId: el.getAttribute("data-testid") || null,
          nearestTestId: testIdAncestor ? testIdAncestor.getAttribute("data-testid") : null,
          inDrawerRoot,
          inPluginSidebarRoot,
          inHostNavScroll,
          hitTestClickable,
          rect: {
            left: Math.round(r.left * 100) / 100,
            top: Math.round(r.top * 100) / 100,
            right: Math.round(r.right * 100) / 100,
            bottom: Math.round(r.bottom * 100) / 100,
            width: Math.round(r.width * 100) / 100,
            height: Math.round(r.height * 100) / 100,
          },
        });
      }
      return candidates;
    };

    const createCandidates = collectCandidates("新建工作区");
    const aiCreateCandidates = collectCandidates("AI 建区");

    // 区分宿主导航容器内条目与插件侧栏视图根自身可命中主建区入口
    const pluginCreateButtons = createCandidates.filter(
      (b) => b.hitTestClickable === true && !b.inHostNavScroll && b.inPluginSidebarRoot && (!drawerRoot || b.inDrawerRoot),
    );
    const hostNavCreateButtons = createCandidates.filter((b) => b.inHostNavScroll);
    const pluginAiCreateButtons = aiCreateCandidates.filter(
      (b) => b.hitTestClickable === true && !b.inHostNavScroll && b.inPluginSidebarRoot && (!drawerRoot || b.inDrawerRoot),
    );
    const hostNavAiCreateButtons = aiCreateCandidates.filter((b) => b.inHostNavScroll);

    // 单独按精确插件 HeaderItem ID 采集宿主导航头部注入项
    const PLUGIN_HEADER_ITEM_IDS = [
      "plugin-sidebar-paseo-multi-repo-new-multi-repo-workspace",
      "plugin-sidebar-paseo-multi-repo-ai-create-multi-repo-workspace",
    ];
    const pluginHeaderItems = [];
    for (const headerId of PLUGIN_HEADER_ITEM_IDS) {
      const matched = Array.from(document.querySelectorAll(`[data-testid="${headerId}"], #${CSS.escape(headerId)}`));
      for (const el of matched) {
        if (!isVisible(el)) continue;
        const r = el.getBoundingClientRect();
        pluginHeaderItems.push({
          id: headerId,
          tagName: el.tagName.toLowerCase(),
          dataTestId: el.getAttribute("data-testid") || null,
          textContent: (el.textContent || "").trim() || null,
          inDrawerRoot: Boolean(drawerRoot && (drawerRoot === el || drawerRoot.contains(el))),
          inHostNavScroll: Boolean(el.closest('[data-testid="sidebar-nav-scroll"], [data-testid-backup="sidebar-nav-scroll"]')),
          rect: {
            left: Math.round(r.left * 100) / 100,
            top: Math.round(r.top * 100) / 100,
            width: Math.round(r.width * 100) / 100,
            height: Math.round(r.height * 100) / 100,
          },
        });
      }
    }

    // 3. 匹配全部可见行尾操作按钮（+、···、项目组 +、子仓 +/移除服务）
    const trailingBtnSelector = [
      '[aria-label*="操作菜单"]',
      '[aria-label^="在 "][aria-label$=" 新建会话"]',
      '[aria-label^="在 "][aria-label$=" 新建工作区"]',
      '[aria-label^="新建归属子仓 "]',
      '[aria-label^="移除服务 "]',
    ].join(", ");

    const trailingButtons = Array.from(document.querySelectorAll(trailingBtnSelector))
      .filter(isVisible)
      .map((el) => {
        const r = el.getBoundingClientRect();
        return {
          label: el.getAttribute("aria-label") || "",
          role: el.getAttribute("role") || el.tagName.toLowerCase(),
          rect: {
            left: Math.round(r.left * 100) / 100,
            top: Math.round(r.top * 100) / 100,
            right: Math.round(r.right * 100) / 100,
            bottom: Math.round(r.bottom * 100) / 100,
            width: Math.round(r.width * 100) / 100,
            height: Math.round(r.height * 100) / 100,
          },
          meetsMinTouch: r.width >= 36 && r.height >= 36,
        };
      });

    // 检查所有可见行尾按钮两两之间是否存在面积重叠
    const buttonOverlaps = [];
    for (let i = 0; i < trailingButtons.length; i++) {
      for (let j = i + 1; j < trailingButtons.length; j++) {
        if (rectsOverlap(trailingButtons[i].rect, trailingButtons[j].rect)) {
          buttonOverlaps.push({
            a: trailingButtons[i].label,
            b: trailingButtons[j].label,
            rectA: trailingButtons[i].rect,
            rectB: trailingButtons[j].rect,
          });
        }
      }
    }

    // 检查标题文本是否与同行尾按钮重叠
    const titleOverlaps = [];
    for (const btn of trailingButtons) {
      const row = btn.label ? document.querySelector(`[aria-label="${CSS.escape(btn.label)}"]`)?.parentElement?.parentElement : null;
      if (!row) continue;
      const textEls = Array.from(row.querySelectorAll("div, span")).filter((node) => {
        if (!isVisible(node)) return false;
        if (node.closest(trailingBtnSelector)) return false;
        const txt = (node.textContent || "").trim();
        return txt.length > 0 && node.childElementCount === 0;
      });
      for (const t of textEls) {
        const tr = t.getBoundingClientRect();
        if (rectsOverlap(btn.rect, tr)) {
          titleOverlaps.push({
            button: btn.label,
            text: (t.textContent || "").trim().slice(0, 40),
            btnRect: btn.rect,
            textRect: { left: tr.left, top: tr.top, right: tr.right, bottom: tr.bottom, width: tr.width, height: tr.height },
          });
        }
      }
    }

    const docOverflow = Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth);
    const sidebarOverflow = Math.max(0, sidebarContainer.scrollWidth - sidebarContainer.clientWidth);

    return {
      viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio },
      drawerRootInfo,
      hostNavCollapsedAttr: document.documentElement.getAttribute("data-paseo-multi-repo-host-nav-collapsed"),
      hasNavScrollAnchor: Boolean(navScroll),
      createCandidates,
      aiCreateCandidates,
      pluginHeaderItems,
      createButtonCount: createCandidates.length,
      pluginCreateButtonCount: pluginCreateButtons.length,
      hostNavCreateButtonCount: hostNavCreateButtons.length,
      aiCreateButtonCount: aiCreateCandidates.length,
      pluginAiCreateButtonCount: pluginAiCreateButtons.length,
      hostNavAiCreateButtonCount: hostNavAiCreateButtons.length,
      trailingButtons,
      undersizedButtons: trailingButtons.filter((b) => !b.meetsMinTouch),
      buttonOverlaps,
      titleOverlaps,
      docOverflow,
      sidebarOverflow,
    };
  }, { requireDrawer: requireDrawerOnNarrow });
}
