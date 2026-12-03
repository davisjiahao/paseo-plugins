/**
 * MOB001-T10 session-dock 宿主 DOM/焦点/几何探测夹具（MOCK-MOB001-03 真实 Web 观测辅助）。
 */

export async function inspectSessionDockDom(page) {
  return await page.evaluate(() => {
    const cards = Array.from(document.querySelectorAll(".sd-card"));
    const dockHosts = Array.from(document.querySelectorAll("[data-paseo-subagent-dock]"));
    const pills = Array.from(
      document.querySelectorAll('[data-paseo-subagent-pill="true"], [aria-label="打开会话监控面板"]'),
    );
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
    const sheetDialog = dialogs.find((el) => el.getAttribute("aria-label") === "会话监控面板") || null;

    const firstCard = cards[0] || null;
    const firstPill = pills[0] || null;
    const active = document.activeElement;

    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      horizontalOverflowPx: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
      sdCardCount: cards.length,
      sdCardVisible: Boolean(firstCard && firstCard.getBoundingClientRect().height > 0),
      sdCardRect: firstCard ? firstCard.getBoundingClientRect().toJSON() : null,
      dockHostCount: dockHosts.length,
      pillCount: pills.length,
      pillVisible: Boolean(firstPill && firstPill.getBoundingClientRect().width > 0 && firstPill.getBoundingClientRect().height > 0),
      pillRect: firstPill ? firstPill.getBoundingClientRect().toJSON() : null,
      dialogCount: dialogs.length,
      sheetOpen: Boolean(sheetDialog),
      sheetAriaModal: sheetDialog ? sheetDialog.getAttribute("aria-modal") : null,
      sheetTextSnippet: sheetDialog ? (sheetDialog.textContent || "").slice(0, 300) : null,
      activeElement: active
        ? {
            tagName: active.tagName,
            role: active.getAttribute("role"),
            ariaLabel: active.getAttribute("aria-label"),
            isConnected: active.isConnected,
          }
        : null,
    };
  });
}

export async function switchThemeMode(page, mode) {
  await page.evaluate((target) => {
    const root = document.documentElement;
    if (target === "dark") {
      root.classList.add("dark");
      root.dataset.theme = "dark";
    } else {
      root.classList.remove("dark");
      root.dataset.theme = "light";
    }
  }, mode);
  await page.waitForTimeout(250);
}
