/**
 * MOB001-T10 session-dock Web localStorage 与设备设置隔离观测夹具（MOCK-MOB001-04 辅助）。
 */

export async function readSessionDockWebStorage(page) {
  return await page.evaluate(() => {
    const dockKeys = {};
    const deviceKeys = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (!k) continue;
      if (k.startsWith("session-dock:")) {
        dockKeys[k] = window.localStorage.getItem(k);
      }
      if (k.includes("session-dock-device-ui")) {
        deviceKeys.push(k);
      }
    }
    return { dockKeys, deviceKeys };
  });
}

export async function seedSessionDockIgnoredIssue(page, agentId, issueKey = "old:issue") {
  await page.evaluate(
    ({ id, key }) => {
      const storageKey = `session-dock:ui:v1:${id}`;
      window.localStorage.setItem(storageKey, JSON.stringify({ dismissedIssueKeys: [key] }));
    },
    { id: agentId, key: issueKey },
  );
}
