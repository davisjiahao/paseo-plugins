import { describe, expect, it, vi } from "vitest";
import { preferences, statusInput } from "../shared/contracts";
import { DAY, HOUR, emptyState, type Agent, type Inventory, type SavedState } from "../shared/model";
import type { JanitorHost } from "./host";
import { JanitorService } from "./service";
import { metadata } from "./host";
import type { PaseoAgent } from "@getpaseo/client";

const start = Date.parse("2026-10-20T00:00:00Z");
function agent(id: string, extra: Partial<Agent> = {}): Agent {
  return { id, title: id, provider: "codex", workspaceId: "w", parentId: null, status: "idle", updatedAt: new Date(start - DAY).toISOString(), lastUserMessageAt: null, attentionReason: "finished", attentionTimestamp: new Date(start - DAY).toISOString(), archivedAt: null, activeTurn: null, pendingPermissions: 0, openTab: false, internal: false, ...extra };
}
function fixture(agents = [agent("parent"), agent("child", { parentId: "parent" })], saved?: SavedState) {
  let now = start;
  let persisted = structuredClone(saved ?? emptyState("test"));
  const inventory: Inventory = { agents: structuredClone(agents), workspaces: [{ id: "w", pinned: false, archiving: false }] };
  const host: JanitorHost = {
    store: { load: vi.fn(async () => structuredClone(persisted)), save: vi.fn(async (s) => { persisted = structuredClone(s); }) },
    otherCleaner: false,
    list: vi.fn(async () => structuredClone(inventory)),
    fetch: vi.fn(async (id) => structuredClone(inventory.agents.find((a) => a.id === id) ?? null)),
    children: vi.fn(async (id) => structuredClone(inventory.agents.filter((a) => a.parentId === id))),
    workspaces: vi.fn(async () => structuredClone(inventory.workspaces)),
    archive: vi.fn(async (id) => { const a = inventory.agents.find((a) => a.id === id)!; a.archivedAt = new Date(now).toISOString(); a.status = "closed"; a.updatedAt = a.archivedAt; }),
    delete: vi.fn(async (id) => { inventory.agents = inventory.agents.filter((a) => a.id !== id); }),
    close: vi.fn(async () => {}),
  };
  const connect = vi.fn(async () => host);
  const service = new JanitorService(connect, () => now, false);
  const settings = preferences.schema.parse({ enabled: true, archiveAfterHours: 0.25 });
  return { service, host, connect, settings, inventory, advance: (n: number) => { now += n; }, saved: () => structuredClone(persisted), status: () => service.status(statusInput.parse({ scope: "all" })) };
}
describe("automatic cleanup", () => {
  it("acknowledges refresh requests immediately and coalesces them while a scan is running", async () => {
    const f = fixture(); await f.service.configure({ ...f.settings, enabled: false });
    let release!: (value: Inventory) => void;
    let began!: () => void;
    const running = new Promise<void>((resolve) => { began = resolve; });
    vi.mocked(f.host.list).mockImplementationOnce(async () => { began(); return new Promise((resolve) => { release = resolve; }); });
    expect(f.service.requestScan()).toEqual({ ok: true });
    await running;
    expect(f.status().scanning).toBe(true);
    expect(f.service.requestScan()).toEqual({ ok: true });
    release(structuredClone(f.inventory));
    await f.service.stop();
    expect(f.host.list).toHaveBeenCalledTimes(2);
  });
  it("starts in preview and never mutates old sessions", async () => {
    const f = fixture([agent("main", { archivedAt: new Date(start - 100 * DAY).toISOString() })]);
    await f.service.configure(preferences.schema.parse({}));
    f.advance(100 * DAY); await f.service.scanNow();
    expect(f.status().state).toBe("preview");
    expect(f.host.delete).not.toHaveBeenCalled();
    expect(f.host.archive).not.toHaveBeenCalled();
    await f.service.stop();
  });
  it("archives a settled finished child, then verifies the result", async () => {
    const f = fixture(); await f.service.configure(f.settings);
    expect(f.host.archive).not.toHaveBeenCalled();
    f.advance(HOUR); await f.service.scanNow();
    expect(f.host.archive).toHaveBeenCalledExactlyOnceWith("child");
    expect(f.saved().history.at(-1)?.result).toBe("done");
    expect(f.saved().receipts).toEqual({});
    await f.service.stop();
  });
  it.each([2, 6])("prioritizes %i due archives before filling the five slots with older deletions", async (count) => {
    const old = Array.from({ length: 6 }, (_, i) => agent(`old-${i}`, { archivedAt: new Date(start - DAY).toISOString() }));
    const finished = Array.from({ length: count }, (_, i) => agent(`child-${i}`, { parentId: "parent" }));
    const f = fixture([...old, agent("parent"), ...finished]);
    await f.service.configure(f.settings);
    f.advance(4 * DAY);
    await f.service.scanNow();
    expect(f.saved().history.map(({ action, id }) => [action, id])).toEqual([
      ...finished.map(({ id }) => ["archive", id]),
      ...old.map(({ id }) => ["delete", id]),
    ].slice(0, 5));
    await f.service.stop();
  });
  it("archives dormant finished children after observing an idle stored parent", async () => {
    const snapshots = [agent("parent"), agent("child", { parentId: "parent" })].map((a) => metadata({ ...a, labels: a.parentId ? { "paseo.parent-agent-id": a.parentId } : {},
      pendingPermissions: [], activeTurn: undefined } as unknown as PaseoAgent));
    const f = fixture(snapshots); await f.service.configure(f.settings); f.advance(HOUR); await f.service.scanNow();
    expect(f.host.archive).toHaveBeenCalledExactlyOnceWith("child"); expect(f.saved().history.at(-1)?.result).toBe("done");
    await f.service.stop();
  });
  it("restarts retention when automation is first enabled", async () => {
    const f = fixture([agent("main", { archivedAt: new Date(start - DAY).toISOString() })]);
    await f.service.configure({ ...f.settings, enabled: false });
    f.advance(30 * DAY); await f.service.configure(f.settings);
    await f.service.scanNow();
    expect(f.host.delete).not.toHaveBeenCalled();
    f.advance(3 * DAY + HOUR); await f.service.scanNow();
    expect(f.host.delete).toHaveBeenCalledExactlyOnceWith("main");
    await f.service.stop();
  });
  it("retains archived children of unarchived parents", async () => {
    const f = fixture([agent("parent"), agent("child", { parentId: "parent", archivedAt: new Date(start - DAY).toISOString() })]);
    await f.service.configure(f.settings); f.advance(4 * DAY); await f.service.scanNow();
    expect(f.host.delete).not.toHaveBeenCalled();
    await f.service.stop();
  });
  it("archives a finished child even if live parent activity updates during the scan", async () => {
    const f = fixture(); await f.service.configure(f.settings); f.advance(HOUR);
    vi.mocked(f.host.fetch).mockImplementation(async (id) => ({
      ...structuredClone(f.inventory.agents.find((a) => a.id === id)!),
      ...(id === "parent" ? { activeTurn: "new-turn", status: "running", updatedAt: new Date(start + HOUR).toISOString(), lastUserMessageAt: new Date(start + HOUR).toISOString(), pendingPermissions: 1, openTab: true, title: "Updated parent" } : {}),
    }));
    await f.service.scanNow();
    expect(f.host.archive).toHaveBeenCalledExactlyOnceWith("child");
    await f.service.stop();
  });
  it.each(["internal", "recoveryHold", "reparent-protected"] as const)("blocks independent cleanup when live parent becomes %s", async (kind) => {
    const base = kind === "reparent-protected"
      ? [agent("protected-root"), agent("parent", { archivedAt: null }), agent("child", { parentId: "parent", archivedAt: new Date(start - DAY).toISOString() })]
      : [agent("parent"), agent("child", { parentId: "parent" })];
    const f = fixture(base);
    await f.service.configure(kind === "reparent-protected" ? { ...f.settings, waitForParentArchive: false } : f.settings);
    if (kind === "reparent-protected") await f.service.protect("protected-root", true);
    f.advance(kind === "reparent-protected" ? 4 * DAY : HOUR);
    vi.mocked(f.host.fetch).mockImplementation(async (id) => {
      const a = f.inventory.agents.find((item) => item.id === id);
      if (!a) return null;
      if (id !== "parent") return structuredClone(a);
      return {
        ...structuredClone(a),
        ...(kind === "internal" ? { internal: true } : {}),
        ...(kind === "recoveryHold" ? { recoveryHold: true } : {}),
        ...(kind === "reparent-protected" ? { parentId: "protected-root" } : {}),
      };
    });
    await expect(f.service.scanNow()).rejects.toThrow(/relationship|internal|recovery|Protected/i);
    expect(f.host.archive).not.toHaveBeenCalled();
    expect(f.host.delete).not.toHaveBeenCalled();
    expect(f.saved().receipts).toEqual({});
    await f.service.stop();
  });
  it("blocks cleanup when a cross-workspace parent workspace becomes pinned or archiving after snapshot", async () => {
    for (const mode of ["archive", "delete", "manual"] as const) {
      const childExtra = mode === "delete" ? { archivedAt: new Date(start - DAY).toISOString() } : {};
      const f = fixture([agent("parent", { workspaceId: "assistant-ws" }), agent("child", { parentId: "parent", workspaceId: "work-ws", ...childExtra })]);
      f.inventory.workspaces.push({ id: "assistant-ws", pinned: false, archiving: false }, { id: "work-ws", pinned: false, archiving: false });
      await f.service.configure({ ...f.settings, enabled: mode !== "manual", waitForParentArchive: false, archiveAfterHours: 2 });
      f.advance(mode === "delete" ? 4 * DAY : 3 * HOUR);
      if (mode === "manual") {
        const preview = await f.service.prepareDelete("child");
        let calls = 0;
        vi.mocked(f.host.workspaces).mockImplementation(async (ids) => {
          calls++;
          return ids.map((id) => ({ id, pinned: false, archiving: id === "assistant-ws" && calls >= 2 }));
        });
        await expect(f.service.confirmDelete(preview.token, "DELETE")).rejects.toThrow(/being archived/i);
      } else {
        vi.mocked(f.host.workspaces).mockImplementation(async (ids) => ids.map((id) => ({
          id, pinned: mode === "archive" && id === "assistant-ws", archiving: mode === "delete" && id === "assistant-ws",
        })));
        await expect(f.service.scanNow()).rejects.toThrow(/Pinned|being archived/i);
      }
      expect(f.host.archive).not.toHaveBeenCalled();
      expect(f.host.delete).not.toHaveBeenCalled();
      expect(f.saved().receipts).toEqual({});
      await f.service.stop();
    }
  });
  it("blocks archiving a closed main session when an archived child has an unarchived grandchild", async () => {
    const f = fixture([
      agent("closed-main", { status: "closed", attentionReason: null, attentionTimestamp: null, updatedAt: new Date(start - DAY).toISOString() }),
      agent("archived-child", { parentId: "closed-main", archivedAt: new Date(start - DAY).toISOString() }),
    ]);
    await f.service.configure({ ...f.settings, archiveClosedMain: true, archiveClosedMainAfterHours: 24 });
    f.advance(DAY + HOUR);
    vi.mocked(f.host.children).mockImplementation(async (id) => {
      if (id === "closed-main") return [agent("archived-child", { parentId: "closed-main", archivedAt: new Date(start - DAY).toISOString() })];
      if (id === "archived-child") return [agent("running-grandchild", { parentId: "archived-child", status: "running", activeTurn: "t" })];
      return [];
    });
    await expect(f.service.scanNow()).rejects.toThrow(/child sessions/);
    expect(f.host.archive).not.toHaveBeenCalled();
    expect(f.saved().receipts).toEqual({});
    await f.service.stop();
  });
  it("cancels and clears unsent receipts if a closed main reopens during children check", async () => {
    const f = fixture([
      agent("closed-main", { status: "closed", attentionReason: null, attentionTimestamp: null, updatedAt: new Date(start - DAY).toISOString() }),
    ]);
    await f.service.configure({ ...f.settings, archiveClosedMain: true, archiveClosedMainAfterHours: 24 });
    f.advance(DAY + HOUR);
    vi.mocked(f.host.children).mockImplementationOnce(async () => {
      const main = f.inventory.agents.find((a) => a.id === "closed-main")!;
      main.status = "idle";
      main.openTab = true;
      return [];
    });
    await expect(f.service.scanNow()).rejects.toThrow(/changed/);
    expect(f.host.archive).not.toHaveBeenCalled();
    expect(f.saved().receipts).toEqual({});
    expect(f.saved().history).toEqual([]);
    await f.service.stop();
  });
  it.each(["save-failed", "target-changed"] as const)("restores an existing unverified receipt when manual delete aborts on %s", async (kind) => {
    const f = fixture([agent("main", { archivedAt: new Date(start - DAY).toISOString() })]);
    vi.mocked(f.host.delete).mockResolvedValueOnce();
    await f.service.configure(f.settings); f.advance(4 * DAY);
    await expect(f.service.scanNow()).rejects.toThrow(/not be retried/);
    const originalReceipt = f.saved().receipts.main;
    expect(originalReceipt?.action).toBe("delete");
    const preview = await f.service.prepareDelete("main");
    if (kind === "save-failed") {
      vi.mocked(f.host.store.save).mockRejectedValueOnce(new Error("Disk full"));
      await expect(f.service.confirmDelete(preview.token, "DELETE")).rejects.toThrow(/Disk full/);
    } else {
      let childrenChecked = false;
      vi.mocked(f.host.children).mockImplementationOnce(async () => { childrenChecked = true; return []; });
      vi.mocked(f.host.fetch).mockImplementation(async (id) => {
        const a = f.inventory.agents.find((item) => item.id === id);
        return a ? { ...structuredClone(a), ...(childrenChecked && id === "main" ? { title: "Renamed" } : {}) } : null;
      });
      await expect(f.service.confirmDelete(preview.token, "DELETE")).rejects.toThrow(/changed/);
    }
    expect(f.saved().receipts.main).toEqual(originalReceipt);
    expect(f.saved().history.at(-1)?.result).toBe("unverified");
    vi.mocked(f.host.fetch).mockImplementation(async (id) => structuredClone(f.inventory.agents.find((a) => a.id === id) ?? null));
    await f.service.scanNow(); f.advance(DAY); await f.service.scanNow();
    expect(f.host.delete).toHaveBeenCalledTimes(1);
    expect(f.saved().receipts.main).toEqual(originalReceipt);
    await f.service.stop();
  });
  it("reports rollback write failures explicitly and keeps the pending receipt instead of retrying", async () => {
    const f = fixture([
      agent("closed-main", { status: "closed", attentionReason: null, attentionTimestamp: null, updatedAt: new Date(start - DAY).toISOString() }),
    ]);
    await f.service.configure({ ...f.settings, archiveClosedMain: true, archiveClosedMainAfterHours: 24 });
    f.advance(DAY + HOUR);
    let saveCalls = 0;
    const baseSave = vi.mocked(f.host.store.save).getMockImplementation()!;
    vi.mocked(f.host.store.save).mockImplementation(async (state) => {
      saveCalls++;
      // Call 1: scan snapshot save; Call 2: started receipt save; Call 3: rollback save.
      if (saveCalls === 3) throw new Error("Read-only filesystem");
      return baseSave(state);
    });
    vi.mocked(f.host.children).mockImplementationOnce(async () => {
      const main = f.inventory.agents.find((a) => a.id === "closed-main")!;
      main.status = "idle";
      main.openTab = true;
      return [];
    });
    await expect(f.service.scanNow()).rejects.toThrow(/roll back.*Read-only filesystem.*manually/i);
    expect(f.host.archive).not.toHaveBeenCalled();
    expect(f.saved().receipts["closed-main"]?.action).toBe("archive");
    expect(f.saved().history.at(-1)?.result).toBe("started");
    await f.service.scanNow();
    expect(f.host.archive).not.toHaveBeenCalled();
    await f.service.stop();
  });
  it("persists a newly discovered pinned parent workspace across reconnects and workspace removal", async () => {
    const f = fixture([
      agent("parent", { workspaceId: "assistant-ws" }),
      agent("child", { parentId: "parent", workspaceId: "work-ws", archivedAt: new Date(start - DAY).toISOString() }),
    ]);
    f.inventory.workspaces.push({ id: "assistant-ws", pinned: false, archiving: false }, { id: "work-ws", pinned: false, archiving: false });
    await f.service.configure({ ...f.settings, waitForParentArchive: false });
    f.advance(4 * DAY);
    vi.mocked(f.host.workspaces).mockImplementationOnce(async (ids) => ids.map((id) => ({ id, pinned: id === "assistant-ws", archiving: false })));
    await expect(f.service.scanNow()).rejects.toThrow(/Pinned workspace/);
    expect(f.saved().pinnedWorkspaces).toContain("assistant-ws");
    expect(f.host.delete).not.toHaveBeenCalled();

    // Parent workspace leaves the active directory; after reconnect it must stay protected.
    f.inventory.workspaces = f.inventory.workspaces.filter((w) => w.id !== "assistant-ws");
    await f.service.scanNow();
    f.advance(DAY);
    await f.service.scanNow();
    expect(f.host.delete).not.toHaveBeenCalled();
    expect(f.saved().pinnedWorkspaces).toContain("assistant-ws");
    await f.service.stop();
  });
  it("pauses without mutating when persisting a newly discovered pin fails", async () => {
    const f = fixture([
      agent("parent", { workspaceId: "assistant-ws" }),
      agent("child", { parentId: "parent", workspaceId: "work-ws", archivedAt: new Date(start - DAY).toISOString() }),
    ]);
    f.inventory.workspaces.push({ id: "assistant-ws", pinned: false, archiving: false }, { id: "work-ws", pinned: false, archiving: false });
    await f.service.configure({ ...f.settings, waitForParentArchive: false });
    f.advance(4 * DAY);
    vi.mocked(f.host.workspaces).mockImplementationOnce(async (ids) => ids.map((id) => ({ id, pinned: id === "assistant-ws", archiving: false })));
    let saveCalls = 0;
    const baseSave = vi.mocked(f.host.store.save).getMockImplementation()!;
    vi.mocked(f.host.store.save).mockImplementation(async (state) => {
      saveCalls++;
      if (saveCalls === 2) throw new Error("Pin store unavailable");
      return baseSave(state);
    });
    await expect(f.service.scanNow()).rejects.toThrow(/Pin store unavailable/);
    expect(f.host.delete).not.toHaveBeenCalled();
    await f.service.stop();
  });
  it("archives a cross-workspace child and still blocks when the parent has recoveryHold, protection, snooze, or pinned workspace", async () => {
    const f = fixture([agent("parent", { workspaceId: "assistant-ws", activeTurn: "live" }), agent("child", { parentId: "parent", workspaceId: "work-ws" })]);
    f.inventory.workspaces.push({ id: "assistant-ws", pinned: false, archiving: false }, { id: "work-ws", pinned: false, archiving: false });
    await f.service.configure({ ...f.settings, archiveAfterHours: 2 });
    f.advance(3 * HOUR);
    await f.service.scanNow();
    expect(f.host.archive).toHaveBeenCalledExactlyOnceWith("child");
    await f.service.stop();

    for (const kind of ["recoveryHold", "protected", "snoozed", "pinned"] as const) {
      const blocked = fixture([agent("parent", { workspaceId: "assistant-ws", ...(kind === "recoveryHold" ? { recoveryHold: true } : {}) }), agent("child", { parentId: "parent", workspaceId: "work-ws" })]);
      blocked.inventory.workspaces.push({ id: "assistant-ws", pinned: kind === "pinned", archiving: false }, { id: "work-ws", pinned: false, archiving: false });
      await blocked.service.configure({ ...blocked.settings, archiveAfterHours: 2 });
      if (kind === "protected") await blocked.service.protect("parent", true);
      if (kind === "snoozed") await blocked.service.snooze("parent", true);
      blocked.advance(3 * HOUR);
      await blocked.service.scanNow();
      expect(blocked.host.archive).not.toHaveBeenCalled();
      await blocked.service.stop();
    }
  });
  it("stops archiving if the target child itself changes just before mutation", async () => {
    const f = fixture(); await f.service.configure(f.settings); f.advance(HOUR);
    vi.mocked(f.host.fetch).mockImplementation(async (id) => ({ ...structuredClone(f.inventory.agents.find((a) => a.id === id)!), ...(id === "child" ? { activeTurn: "new-turn" } : {}) }));
    await expect(f.service.scanNow()).rejects.toThrow(/changed/);
    expect(f.host.archive).not.toHaveBeenCalled();
    expect(f.saved().receipts).toEqual({});
    expect(f.saved().history).toEqual([]);
    await f.service.stop();
  });
  it("deletes an archived child under an active parent when waitForParentArchive is false", async () => {
    const f = fixture([agent("parent", { status: "running", activeTurn: "live" }), agent("child", { parentId: "parent", archivedAt: new Date(start - DAY).toISOString(), openTab: true })]);
    await f.service.configure({ ...f.settings, waitForParentArchive: false });
    f.advance(4 * DAY);
    vi.mocked(f.host.fetch).mockImplementation(async (id) => {
      const a = f.inventory.agents.find((item) => item.id === id);
      return a ? { ...structuredClone(a), ...(id === "parent" ? { updatedAt: new Date(start + 4 * DAY).toISOString(), lastUserMessageAt: new Date(start + 4 * DAY).toISOString() } : {}) } : null;
    });
    await f.service.scanNow();
    expect(f.host.delete).toHaveBeenCalledExactlyOnceWith("child");
    await f.service.stop();
  });
  it("archives closed non-assistant main sessions after 24h while keeping protected assistant sessions", async () => {
    const f = fixture([
      agent("patrol", { title: "[AUTO-daily] sweep", status: "closed", attentionReason: null, attentionTimestamp: null, updatedAt: new Date(start - DAY).toISOString() }),
      agent("assistant", { status: "closed", assistantProtected: true, attentionReason: null, attentionTimestamp: null, updatedAt: new Date(start - DAY).toISOString() }),
    ]);
    await f.service.configure({ ...f.settings, archiveClosedMain: true, archiveClosedMainAfterHours: 24 });
    f.advance(DAY + HOUR);
    await f.service.scanNow();
    expect(f.host.archive).toHaveBeenCalledExactlyOnceWith("patrol");
    await f.service.stop();
  });
  it("deletes an archived relay main session under an active unarchived parent while exposing it in main scope", async () => {
    const f = fixture([
      agent("assistant", { assistantProtected: true, workspaceId: "assistant-ws", status: "running", activeTurn: "live" }),
      agent("relay-main", { parentId: "assistant", sessionRoleMain: true, workspaceId: "work-ws", archivedAt: new Date(start - DAY).toISOString() }),
      agent("regular-sub", { parentId: "assistant", workspaceId: "work-ws", archivedAt: new Date(start - DAY).toISOString() }),
    ]);
    f.inventory.workspaces.push({ id: "assistant-ws", pinned: false, archiving: false }, { id: "work-ws", pinned: false, archiving: false });
    await f.service.configure({ ...f.settings, waitForParentArchive: true, deleteMain: true, mainRetentionDays: 3, deleteChildren: false });
    expect(f.service.status(statusInput.parse({ scope: "main" })).rows.map((r) => r.id)).toContain("relay-main");
    f.advance(4 * DAY);
    vi.mocked(f.host.fetch).mockImplementation(async (id) => {
      const a = f.inventory.agents.find((item) => item.id === id);
      return a ? { ...structuredClone(a), ...(id === "assistant" ? { updatedAt: new Date(start + 4 * DAY).toISOString(), lastUserMessageAt: new Date(start + 4 * DAY).toISOString(), title: "Active assistant" } : {}) } : null;
    });
    await f.service.scanNow();
    expect(f.host.delete).toHaveBeenCalledExactlyOnceWith("relay-main");
    await f.service.stop();
  });
  it.each(["pinned", "archiving", "recoveryHold", "internal", "protected"] as const)("blocks deleting an archived relay main session when parent is %s", async (kind) => {
    const f = fixture([
      agent("assistant", { assistantProtected: true, workspaceId: "assistant-ws" }),
      agent("relay-main", { parentId: "assistant", sessionRoleMain: true, workspaceId: "work-ws", archivedAt: new Date(start - DAY).toISOString() }),
    ]);
    f.inventory.workspaces.push({ id: "assistant-ws", pinned: false, archiving: false }, { id: "work-ws", pinned: false, archiving: false });
    await f.service.configure({ ...f.settings, waitForParentArchive: true, deleteMain: true, mainRetentionDays: 3 });
    if (kind === "protected") await f.service.protect("assistant", true);
    f.advance(4 * DAY);
    if (kind === "pinned" || kind === "archiving") {
      vi.mocked(f.host.workspaces).mockImplementation(async (ids) => ids.map((id) => ({
        id, pinned: kind === "pinned" && id === "assistant-ws", archiving: kind === "archiving" && id === "assistant-ws",
      })));
      await expect(f.service.scanNow()).rejects.toThrow(/Pinned|being archived/i);
    } else if (kind === "recoveryHold" || kind === "internal") {
      vi.mocked(f.host.fetch).mockImplementation(async (id) => {
        const a = f.inventory.agents.find((item) => item.id === id);
        if (!a) return null;
        return id === "assistant" ? { ...structuredClone(a), ...(kind === "recoveryHold" ? { recoveryHold: true } : { internal: true }) } : structuredClone(a);
      });
      await expect(f.service.scanNow()).rejects.toThrow(/recovery|relationship/i);
    } else {
      await f.service.scanNow();
    }
    expect(f.host.delete).not.toHaveBeenCalled();
    expect(f.saved().receipts).toEqual({});
    await f.service.stop();
  });
  it("stops if a new child appears after the full snapshot", async () => {
    const f = fixture(); await f.service.configure(f.settings); f.advance(HOUR);
    vi.mocked(f.host.children).mockResolvedValue([agent("new", { parentId: "child" })]);
    await expect(f.service.scanNow()).rejects.toThrow(/child sessions/);
    expect(f.host.archive).not.toHaveBeenCalled();
    await f.service.stop();
  });
  it("honors pause requests while a guard read is in flight", async () => {
    const f = fixture(); await f.service.configure(f.settings); f.advance(HOUR);
    let finish!: (a: Agent) => void;
    let started!: () => void;
    const reading = new Promise<void>((r) => { started = r; });
    vi.mocked(f.host.fetch).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; started(); }));
    const scan = f.service.scanNow();
    await reading;
    const pause = f.service.configure({ ...f.settings, enabled: false });
    finish(f.inventory.agents[0]!);
    await scan; await pause;
    expect(f.host.archive).not.toHaveBeenCalled();
    expect(f.saved().receipts).toEqual({});
    expect(f.status().state).toBe("preview");
    await f.service.stop();
  });
  it("does not retry a delete with an unverified result, even after history rollover", async () => {
    const f = fixture([agent("main", { archivedAt: new Date(start - DAY).toISOString() })]);
    vi.mocked(f.host.delete).mockResolvedValue();
    await f.service.configure(f.settings); f.advance(4 * DAY);
    await expect(f.service.scanNow()).rejects.toThrow(/not be retried/);
    expect(f.saved().receipts.main?.action).toBe("delete");
    await f.service.scanNow(); f.advance(DAY); await f.service.scanNow();
    expect(f.host.delete).toHaveBeenCalledTimes(1);
    expect(f.status().rows[0]?.reason).toMatch(/not be verified/);
    await f.service.stop();
  });
  it("reconciles a completed mutation whose response was lost", async () => {
    const f = fixture([agent("main", { archivedAt: new Date(start - DAY).toISOString() })]);
    vi.mocked(f.host.delete).mockImplementation(async () => { f.inventory.agents = []; throw new Error("Connection lost"); });
    await f.service.configure(f.settings); f.advance(4 * DAY);
    await expect(f.service.scanNow()).rejects.toThrow(/Connection lost/);
    expect(f.saved().receipts.main).toBeDefined();
    await f.service.scanNow();
    expect(f.saved().receipts).toEqual({});
    expect(f.saved().history.at(-1)?.result).toBe("done");
    expect(f.host.delete).toHaveBeenCalledTimes(1);
    await f.service.stop();
  });
  it("does not mutate when durable receipt storage fails", async () => {
    const f = fixture(); await f.service.configure(f.settings); f.advance(HOUR);
    vi.mocked(f.host.store.save).mockRejectedValue(new Error("Disk unavailable"));
    await expect(f.service.scanNow()).rejects.toThrow(/Disk unavailable/);
    expect(f.host.archive).not.toHaveBeenCalled();
    await f.service.stop();
  });
  it("refuses to start with unreadable state", async () => {
    const f = fixture(); vi.mocked(f.host.store.load).mockRejectedValue(new Error("Invalid state"));
    await f.service.configure(f.settings); f.advance(4 * DAY);
    expect(f.status().state).toBe("error");
    expect(f.host.archive).not.toHaveBeenCalled();
    await f.service.stop();
  });
});
describe("manual delete and protection", () => {
  it("prepares and confirms deletion without reloading the whole host directory", async () => {
    const f = fixture(); await f.service.configure({ ...f.settings, enabled: false });
    vi.mocked(f.host.list).mockRejectedValue(new Error("A full scan is too slow"));
    const preview = await f.service.prepareDelete("parent");
    await expect(f.service.confirmDelete(preview.token, "DELETE")).resolves.toEqual({ deleted: 2 });
    expect(f.host.list).toHaveBeenCalledTimes(1);
    await f.service.stop();
  });
  it("accepts confirmed deletion as a background job and reports its progress", async () => {
    const f = fixture(); await f.service.configure({ ...f.settings, enabled: false });
    const preview = await f.service.prepareDelete("parent");
    let complete!: () => void;
    let began!: () => void;
    const running = new Promise<void>((resolve) => { began = resolve; });
    vi.mocked(f.host.delete).mockImplementationOnce(async (id) => {
      began(); await new Promise<void>((resolve) => { complete = resolve; });
      f.inventory.agents = f.inventory.agents.filter((a) => a.id !== id);
    });
    expect(f.service.requestDelete(preview.token, "DELETE")).toEqual({ accepted: true });
    await running;
    expect(f.status().deletion).toMatchObject({ state: "running", total: 2, deleted: 0 });
    complete();
    await f.service.scanNow();
    expect(f.status().deletion).toMatchObject({ state: "done", total: 2, deleted: 2 });
    await f.service.stop();
  });
  it("requires a one-use, unexpired confirmation and deletes leaves first", async () => {
    const f = fixture(); await f.service.configure({ ...f.settings, enabled: false });
    const preview = await f.service.prepareDelete("parent");
    expect(preview.count).toBe(2);
    expect(f.host.delete).not.toHaveBeenCalled();
    await expect(f.service.confirmDelete(preview.token, "DELETE")).resolves.toEqual({ deleted: 2 });
    expect(vi.mocked(f.host.delete).mock.calls.map(([id]) => id)).toEqual(["child", "parent"]);
    await expect(f.service.confirmDelete(preview.token, "DELETE")).rejects.toThrow(/expired/);
    await f.service.stop();
  });
  it.each(["changed", "expired", "new-child", "bad-confirmation"])("rejects a %s preview", async (kind) => {
    const f = fixture(); await f.service.configure({ ...f.settings, enabled: false });
    const preview = await f.service.prepareDelete("parent");
    if (kind === "changed") f.inventory.agents[0]!.updatedAt = new Date(start).toISOString();
    if (kind === "expired") f.advance(HOUR);
    if (kind === "new-child") f.inventory.agents.push(agent("new", { parentId: "parent" }));
    await expect(f.service.confirmDelete(preview.token, kind === "bad-confirmation" ? "yes" : "DELETE")).rejects.toThrow();
    expect(f.host.delete).not.toHaveBeenCalled();
    await f.service.stop();
  });
  it("invalidates a deletion preview when protection changes", async () => {
    const f = fixture(); await f.service.configure({ ...f.settings, enabled: false });
    const preview = await f.service.prepareDelete("parent");
    await f.service.protect("child", true);
    await expect(f.service.confirmDelete(preview.token, "DELETE")).rejects.toThrow(/expired/);
    expect(f.host.delete).not.toHaveBeenCalled();
    expect(f.saved().protectedIds).toEqual(["child"]);
    await f.service.stop();
  });
  it("inherits a 24-hour postponement", async () => {
    const f = fixture(); await f.service.configure(f.settings);
    await f.service.snooze("parent", true); f.advance(HOUR); await f.service.scanNow();
    expect(f.host.archive).not.toHaveBeenCalled();
    await f.service.snooze("parent", false); await f.service.scanNow();
    expect(f.host.archive).toHaveBeenCalledExactlyOnceWith("child");
    await f.service.stop();
  });
});
