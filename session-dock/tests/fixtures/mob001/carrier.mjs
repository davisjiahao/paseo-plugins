/**
 * MOB001-T10 session-dock Web 载体观测夹具（MOCK-MOB001-02 辅助）。
 */

export async function countCarrierArtifacts(page) {
  return await page.evaluate(() => {
    const cards = document.querySelectorAll(".sd-card");
    const hosts = document.querySelectorAll("[data-paseo-subagent-dock]");
    const pills = document.querySelectorAll('[data-paseo-subagent-pill="true"], [aria-label="打开会话监控面板"]');
    return {
      sdCardCount: cards.length,
      dockHostCount: hosts.length,
      pillCount: pills.length,
      bodyTextHasEmptySubagents: (document.body.textContent || "").includes("当前主会话暂无直属子 Agent"),
    };
  });
}
