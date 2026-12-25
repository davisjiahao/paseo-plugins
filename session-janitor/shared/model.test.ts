import { describe, expect, it } from "vitest";
import { preferences } from "./contracts";
import { DAY, HOUR, deletionTree, emptyState, isMainSession, plan, updateObservations, type Agent, type Inventory } from "./model";

const start = Date.parse("2026-10-20T00:00:00Z");
const iso = (n: number) => new Date(n).toISOString();
export function agent(id: string, extra: Partial<Agent> = {}): Agent {
  return { id, title: id, provider: "codex", workspaceId: "workspace", parentId: null, status: "idle", updatedAt: iso(start - DAY), lastUserMessageAt: iso(start - DAY), attentionReason: "finished", attentionTimestamp: iso(start - DAY), archivedAt: null, activeTurn: null, pendingPermissions: 0, openTab: false, internal: false, ...extra };
}
function setup(agents: Agent[] = [agent("parent"), agent("child", { parentId: "parent" })]) {
  const inventory: Inventory = { agents, workspaces: [{ id: "workspace", pinned: false, archiving: false }] };
  const state = emptyState("test");
  updateObservations(inventory, state, start);
  const stable = new Map(agents.map((a) => [a.id, start]));
  const settings = preferences.schema.parse({});
  return { inventory, state, stable, settings, rows: (now = start + 7 * HOUR) => plan(inventory, state, settings, now, stable) };
}
describe("archive policy", () => {
  it("keeps a recovery candidate and descendants of a protected parent", () => {
    const s = setup([agent("parent", { recoveryHold: true }), agent("child", { parentId: "parent" })]);
    expect(s.rows()[1]).toMatchObject({ action: "keep", protected: true });
    expect(s.rows()[1]?.reason).toMatch(/pending recovery/);
    expect(() => deletionTree("parent", s.inventory, s.state, start)).toThrow(/pending recovery/);
  });
  it("only schedules finished children, after a full observation period", () => {
    const s = setup();
    expect(s.rows().find((r) => r.id === "parent")?.action).toBe("keep");
    expect(s.rows(start).find((r) => r.id === "child")).toMatchObject({ action: "archive", dueAt: iso(start + 6 * HOUR) });
  });
  it.each(["error", "closed"])("supports a %s child", (status) => {
    const s = setup([agent("parent"), agent("child", { parentId: "parent", status, attentionReason: null, attentionTimestamp: null })]);
    expect(s.rows()[1]?.action).toBe("archive");
  });
  it("does not equate idle with task completion", () => {
    const s = setup([agent("parent"), agent("child", { parentId: "parent", attentionReason: null, attentionTimestamp: null })]);
    expect(s.rows()[1]?.action).toBe("keep");
  });
  it.each([
    { status: "running" }, { status: "initializing" }, { activeTurn: "turn" }, { pendingPermissions: 1 }, { pendingPermissions: -1 }, { openTab: true }, { activeTurn: undefined },
  ])("keeps a child with unsafe state: %j", (extra) => {
    const s = setup([agent("parent"), agent("child", { parentId: "parent", ...extra })]);
    expect(s.rows()[1]?.action).toBe("keep");
  });
  it.each([{ activeTurn: "turn" }, { pendingPermissions: 1 }, { status: "running" }, { activeTurn: undefined }])("archives finished children even while a parent is active or unknown: %j", (extra) => {
    const s = setup([agent("parent", extra), agent("child", { parentId: "parent" })]);
    s.settings.archiveAfterHours = 2;
    expect(s.rows(start + 3 * HOUR)[1]).toMatchObject({ action: "archive", dueAt: iso(start + 2 * HOUR) });
  });
  it("does not reset a finished child's quiet period after parent activity", () => {
    const s = setup();
    s.settings.archiveAfterHours = 2;
    s.inventory.agents[0]!.updatedAt = iso(start + 4 * HOUR);
    s.inventory.agents[0]!.lastUserMessageAt = iso(start + 4 * HOUR);
    s.stable.set("parent", start + 4 * HOUR);
    updateObservations(s.inventory, s.state, start + 4 * HOUR);
    expect(s.rows(start + 4 * HOUR)[1]?.dueAt).toBe(iso(start + 2 * HOUR));
  });
  it("blocks archiving when an archived child still has an unarchived grandchild", () => {
    const s = setup([
      agent("closed-main", { status: "closed", attentionReason: null, attentionTimestamp: null, updatedAt: iso(start - DAY) }),
      agent("archived-child", { parentId: "closed-main", archivedAt: iso(start - DAY) }),
      agent("running-grandchild", { parentId: "archived-child", status: "running", activeTurn: "t" }),
    ]);
    expect(s.rows(start + DAY).find((r) => r.id === "closed-main")).toMatchObject({ action: "keep", reason: "Waiting for child sessions to be archived" });

    const sub = setup([
      agent("parent"),
      agent("sub", { parentId: "parent" }),
      agent("archived-child", { parentId: "sub", archivedAt: iso(start - DAY) }),
      agent("open-grandchild", { parentId: "archived-child", status: "idle" }),
    ]);
    expect(sub.rows(start + DAY).find((r) => r.id === "sub")).toMatchObject({ action: "keep", reason: "Waiting for child sessions to be archived" });
  });
  it.each(["missing", "cycle", "internal"])("rejects an unverified %s parent", (kind) => {
    const parent = agent("parent", kind === "cycle" ? { parentId: "child" } : kind === "internal" ? { internal: true } : {});
    const s = setup([...(kind === "missing" ? [] : [parent]), agent("child", { parentId: "parent" })]);
    expect(s.rows().at(-1)?.reason).toMatch(/relationship/);
  });
  it("plans archiving for a cross-workspace child while honoring parent workspace pinning", () => {
    const s = setup([agent("parent", { workspaceId: "assistant-ws", activeTurn: "live" }), agent("child", { parentId: "parent", workspaceId: "work-ws" })]);
    s.inventory.workspaces.push({ id: "assistant-ws", pinned: false, archiving: false }, { id: "work-ws", pinned: false, archiving: false });
    s.settings.archiveAfterHours = 2;
    expect(s.rows(start + 3 * HOUR)[1]).toMatchObject({ action: "archive", dueAt: iso(start + 2 * HOUR) });
    s.inventory.workspaces[1]!.pinned = true;
    updateObservations(s.inventory, s.state, start + 3 * HOUR);
    expect(s.rows(start + 3 * HOUR)[1]).toMatchObject({ action: "keep", protected: true, reason: "Pinned workspace" });
  });
  it("archives closed regular and patrol main sessions after 24h while sparing idle, protected, open, or parent main sessions", () => {
    const s = setup([
      agent("closed-main", { status: "closed", attentionReason: null, attentionTimestamp: null, updatedAt: iso(start - DAY) }),
      agent("patrol", { title: "[AUTO-巡检] daily check", status: "closed", attentionReason: null, attentionTimestamp: null, updatedAt: iso(start - DAY) }),
      agent("idle-main", { status: "idle" }),
      agent("assistant-main", { status: "closed", assistantProtected: true, attentionReason: null, attentionTimestamp: null }),
      agent("open-main", { status: "closed", openTab: true, attentionReason: null, attentionTimestamp: null }),
      agent("parent-main", { status: "closed", attentionReason: null, attentionTimestamp: null }),
      agent("live-child", { parentId: "parent-main", status: "running", activeTurn: "t" }),
      agent("no-ts-main", { status: "closed", attentionReason: null, attentionTimestamp: null, updatedAt: "" }),
      agent("closed-with-archived-child", { status: "closed", attentionReason: null, attentionTimestamp: null }),
      agent("archived-child", { parentId: "closed-with-archived-child", archivedAt: iso(start - DAY) }),
    ]);
    const byId = new Map(s.rows(start + DAY).map((r) => [r.id, r]));
    expect(byId.get("closed-main")).toMatchObject({ action: "archive", dueAt: iso(start + DAY) });
    expect(byId.get("patrol")).toMatchObject({ action: "archive", dueAt: iso(start + DAY) });
    expect(byId.get("idle-main")).toMatchObject({ action: "keep", reason: "Only closed main sessions are archived automatically" });
    expect(byId.get("assistant-main")).toMatchObject({ action: "keep", reason: "Primary personal assistant session is exempt from auto-archiving" });
    expect(byId.get("open-main")).toMatchObject({ action: "keep", reason: "Session is open in a client" });
    expect(byId.get("parent-main")).toMatchObject({ action: "keep", reason: "Waiting for child sessions to be archived" });
    expect(byId.get("no-ts-main")).toMatchObject({ action: "keep", reason: "Completion timestamp is unavailable" });
    expect(byId.get("closed-with-archived-child")).toMatchObject({ action: "archive", dueAt: iso(start + DAY) });
    s.settings.archiveClosedMain = false;
    expect(s.rows(start + DAY).find((r) => r.id === "closed-main")).toMatchObject({ action: "keep", reason: "Main sessions are only archived by you" });
  });
  it("inherits protection and postponement through ancestors", () => {
    const s = setup();
    s.state.protectedIds.push("parent");
    expect(s.rows()[1]).toMatchObject({ protected: true, action: "keep", ownProtection: false });
    s.state.protectedIds = [];
    s.state.snoozed.parent = start + DAY;
    expect(s.rows()[1]?.action).toBe("keep");
  });
  it("remembers pinned workspaces after they disappear from the active directory", () => {
    const s = setup();
    s.inventory.workspaces[0]!.pinned = true;
    updateObservations(s.inventory, s.state, start);
    s.inventory.workspaces = [];
    updateObservations(s.inventory, s.state, start + HOUR);
    expect(s.rows()[1]?.reason).toBe("Pinned workspace");
  });
  it("defers all mutations during workspace archival", () => {
    const s = setup(); s.inventory.workspaces[0]!.archiving = true;
    expect(s.rows().every((r) => r.action === "keep")).toBe(true);
  });
});
describe("retention", () => {
  it("gives pre-existing archives a full retention period", () => {
    const s = setup([agent("main", { archivedAt: iso(start - 90 * DAY), activeTurn: undefined })]);
    expect(s.rows()[0]).toMatchObject({ action: "delete", dueAt: iso(start + 3 * DAY) });
  });
  it("waits for every parent to be archived before permanent child deletion", () => {
    const s = setup([agent("parent"), agent("child", { parentId: "parent", archivedAt: iso(start - DAY) })]);
    expect(s.rows(start + 5 * DAY)[1]?.reason).toMatch(/every parent/);
    s.inventory.agents[0]!.archivedAt = iso(start);
    expect(s.rows(start + 5 * DAY)[1]?.action).toBe("delete");
  });
  it("deletes archived children after retention even with an active parent when waitForParentArchive is false", () => {
    const s = setup([agent("parent", { status: "running", activeTurn: "live" }), agent("child", { parentId: "parent", archivedAt: iso(start - DAY) })]);
    s.settings.waitForParentArchive = false;
    s.inventory.agents[0]!.updatedAt = iso(start + 3 * DAY);
    s.stable.set("parent", start + 3 * DAY);
    updateObservations(s.inventory, s.state, start + 3 * DAY);
    expect(s.rows(start + 3 * DAY)[1]).toMatchObject({ action: "delete", dueAt: iso(start + 3 * DAY) });
  });
  it("deletes archived sessions with stale openTab after retention while keeping unarchived open tabs", () => {
    const s = setup([
      agent("archived-main", { archivedAt: iso(start - DAY), openTab: true }),
      agent("archived-parent", { archivedAt: iso(start - DAY) }),
      agent("open-child", { parentId: "archived-parent", openTab: true }),
      agent("archived-child", { parentId: "archived-parent", archivedAt: iso(start - DAY), openTab: true }),
    ]);
    const rows = s.rows(start + 3 * DAY);
    expect(rows.find((r) => r.id === "archived-main")).toMatchObject({ action: "delete", dueAt: iso(start + 3 * DAY) });
    expect(rows.find((r) => r.id === "open-child")).toMatchObject({ action: "keep", reason: "Session is open in a client" });
    expect(rows.find((r) => r.id === "archived-child")).toMatchObject({ action: "delete", dueAt: iso(start + 3 * DAY) });
  });
  it("deletes leaves before their archived parents", () => {
    const s = setup([agent("parent", { archivedAt: iso(start - DAY) }), agent("child", { parentId: "parent", archivedAt: iso(start - DAY) })]);
    expect(s.rows()[0]?.action).toBe("keep");
    expect(s.rows()[1]?.action).toBe("delete");
  });
  it("resets retention when a session is restored and archived again", () => {
    const s = setup([agent("main", { archivedAt: iso(start - DAY) })]);
    s.inventory.agents[0]!.archivedAt = null;
    updateObservations(s.inventory, s.state, start + DAY);
    s.inventory.agents[0]!.archivedAt = iso(start + 2 * DAY);
    updateObservations(s.inventory, s.state, start + 2 * DAY);
    expect(s.rows(start + 2 * DAY)[0]?.dueAt).toBe(iso(start + 5 * DAY));
  });
  it("requires another live observation after restart", () => {
    const s = setup([agent("main", { archivedAt: iso(start - DAY) })]);
    s.stable.clear();
    expect(Date.parse(s.rows(start + 4 * DAY)[0]!.dueAt!)).toBe(start + 4 * DAY + 60_000);
  });
  it("rejects duplicate directory IDs", () => {
    const s = setup([agent("same"), agent("same")]);
    expect(() => s.rows()).toThrow(/duplicate/);
  });
});
describe("manual deletion", () => {
  it("lists children first, allows the selected root's own tab, and ignores stale openTab on archived children", () => {
    const s = setup([agent("parent", { openTab: true }), agent("child", { parentId: "parent" })]);
    expect(deletionTree("parent", s.inventory, s.state, start).map((a) => a.id)).toEqual(["child", "parent"]);
    const archived = setup([agent("parent"), agent("child", { parentId: "parent", archivedAt: iso(start - DAY), openTab: true })]);
    expect(deletionTree("parent", archived.inventory, archived.state, start).map((a) => a.id)).toEqual(["child", "parent"]);
  });
  it.each([{ status: "running" }, { pendingPermissions: 1 }, { activeTurn: undefined }, { openTab: true }])("blocks an unsafe child: %j", (extra) => {
    const s = setup([agent("parent"), agent("child", { parentId: "parent", ...extra })]);
    expect(() => deletionTree("parent", s.inventory, s.state, start)).toThrow();
  });
  it("blocks a protected descendant", () => {
    const s = setup(); s.state.protectedIds.push("child");
    expect(() => deletionTree("parent", s.inventory, s.state, start)).toThrow(/protection/);
  });
});
describe("manual relay main sessions", () => {
  it("classifies root sessions and sessionRoleMain sessions as main", () => {
    expect(isMainSession(agent("root"))).toBe(true);
    expect(isMainSession(agent("relay", { parentId: "root", sessionRoleMain: true }))).toBe(true);
    expect(isMainSession(agent("sub", { parentId: "root" }))).toBe(false);
    expect(isMainSession(agent("sub-false", { parentId: "root", sessionRoleMain: false }))).toBe(false);
  });
  it("keeps idle relay main sessions as main beyond archiveAfterHours and archives closed ones after 24h", () => {
    const s = setup([
      agent("assistant", { assistantProtected: true }),
      agent("relay-idle", { parentId: "assistant", sessionRoleMain: true, status: "idle" }),
      agent("relay-closed", { parentId: "assistant", sessionRoleMain: true, status: "closed", attentionReason: null, attentionTimestamp: null, updatedAt: iso(start - DAY) }),
      agent("sub-finished", { parentId: "assistant", status: "idle" }),
    ]);
    s.settings.archiveAfterHours = 2;
    const rows = s.rows(start + 3 * HOUR);
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get("relay-idle")).toMatchObject({ kind: "main", action: "keep", reason: "Only closed main sessions are archived automatically" });
    expect(byId.get("sub-finished")).toMatchObject({ kind: "subagent", action: "archive", dueAt: iso(start + 2 * HOUR) });
    expect(byId.get("relay-closed")).toMatchObject({ kind: "main", action: "archive", dueAt: iso(start + DAY), reason: "Closed main session quiet period" });
  });
  it("preserves ancestor protections, unarchived descendant blocking, and deletionTree order", () => {
    const recovery = setup([
      agent("assistant", { recoveryHold: true }),
      agent("relay", { parentId: "assistant", sessionRoleMain: true, status: "closed", attentionReason: null, attentionTimestamp: null }),
    ]);
    expect(recovery.rows(start + DAY).find((r) => r.id === "relay")).toMatchObject({ kind: "main", action: "keep", protected: true });
    expect(recovery.rows(start + DAY).find((r) => r.id === "relay")?.reason).toMatch(/pending recovery/);
    expect(() => deletionTree("assistant", recovery.inventory, recovery.state, start)).toThrow(/pending recovery/);

    const s = setup([
      agent("parent-main", { status: "closed", attentionReason: null, attentionTimestamp: null }),
      agent("relay", { parentId: "parent-main", sessionRoleMain: true, status: "idle" }),
    ]);
    expect(s.rows(start + DAY).find((r) => r.id === "parent-main")).toMatchObject({ action: "keep", reason: "Waiting for child sessions to be archived" });
    expect(deletionTree("parent-main", s.inventory, s.state, start).map((a) => a.id)).toEqual(["relay", "parent-main"]);
    s.state.protectedIds.push("parent-main");
    expect(s.rows(start + DAY).find((r) => r.id === "relay")).toMatchObject({ kind: "main", action: "keep", protected: true, ownProtection: false });
  });
  it("deletes archived relay main sessions on main retention without waiting for unarchived parents", () => {
    const busy = setup([
      agent("assistant", { assistantProtected: true, status: "running", activeTurn: "live" }),
      agent("relay-archived", { parentId: "assistant", sessionRoleMain: true, archivedAt: iso(start - DAY) }),
      agent("sub-archived", { parentId: "assistant", archivedAt: iso(start - DAY) }),
    ]);
    busy.settings.waitForParentArchive = true;
    busy.settings.deleteChildren = false;
    busy.settings.childRetentionDays = 10;
    busy.settings.deleteMain = true;
    busy.settings.mainRetentionDays = 2;
    const busyById = new Map(busy.rows(start + 2 * DAY).map((r) => [r.id, r]));
    expect(busyById.get("relay-archived")).toMatchObject({ kind: "main", action: "delete", dueAt: iso(start + 2 * DAY), reason: "Archive retention period" });
    expect(busyById.get("sub-archived")).toMatchObject({ kind: "subagent", action: "keep", reason: "A parent is active or its state is unavailable" });

    const s = setup([
      agent("assistant", { assistantProtected: true, status: "idle" }),
      agent("relay-archived", { parentId: "assistant", sessionRoleMain: true, archivedAt: iso(start - DAY) }),
      agent("sub-archived", { parentId: "assistant", archivedAt: iso(start - DAY) }),
    ]);
    s.settings.waitForParentArchive = true;
    s.settings.deleteChildren = false;
    s.settings.childRetentionDays = 10;
    s.settings.deleteMain = true;
    s.settings.mainRetentionDays = 2;
    const byId = new Map(s.rows(start + 2 * DAY).map((r) => [r.id, r]));
    expect(byId.get("relay-archived")).toMatchObject({ kind: "main", action: "delete", dueAt: iso(start + 2 * DAY), reason: "Archive retention period" });
    expect(byId.get("sub-archived")).toMatchObject({ kind: "subagent", action: "keep", reason: "Automatic deletion is off" });

    s.settings.deleteChildren = true;
    expect(s.rows(start + 2 * DAY).find((r) => r.id === "sub-archived")).toMatchObject({ action: "keep", reason: "Waiting for every parent to be archived" });

    s.settings.deleteMain = false;
    expect(s.rows(start + 2 * DAY).find((r) => r.id === "relay-archived")).toMatchObject({ kind: "main", action: "keep", reason: "Automatic deletion is off" });

    s.settings.deleteMain = true;
    s.inventory.agents[0]!.archivedAt = iso(start - DAY);
    const archivedById = new Map(s.rows(start + 2 * DAY).map((r) => [r.id, r]));
    expect(archivedById.get("relay-archived")).toMatchObject({ kind: "main", action: "delete", dueAt: iso(start + 2 * DAY) });
    expect(archivedById.get("sub-archived")).toMatchObject({ kind: "subagent", action: "delete", dueAt: iso(start + 10 * DAY) });
  });
});
