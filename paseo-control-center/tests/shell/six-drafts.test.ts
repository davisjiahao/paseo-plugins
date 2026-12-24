import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  applyPendingDraft, clearSubmittedDraft, createInitialTakeoverModalState,
  restoredDraftSignal, takeoverModalReducer,
} from "../../client/shell/takeover-preview-state";
import {
  listRestorableSnapshotsForTarget, pickDefaultRestoreSnapshot, selectTakeoverProfile,
} from "../../client/tabs/takeover/takeover-helpers";
import { buildTakeoverSettingsPatch, computeTakeoverDraftChanges } from "../../client/tabs/takeover/takeover-settings";
import { HermesClientAdapter, inspectTargetScopes } from "../../server/core/adapters";
import { FileSnapshotService } from "../../server/core/snapshot-service";
import { TargetInspectionSchema } from "../../shared/types";
import { createTestSandbox } from "../core/helpers/sandbox";

const base = { primaryModel: "old", roles: {}, selectedMcpIds: ["one"] };
const edited = { ...base, primaryModel: "new", selectedMcpIds: ["two"] };
const work = { providers: edited, mcp: edited };
const drafts = { "hermes:default": { providers: base }, "hermes:work": work };

test("S4 · 还原拒绝、回滚、幂等跳过及结果未明保留草稿，成功仅清理快照所属档", () => {
  const snapshot = { targetId: "hermes", profile: "work" } as const;
  for (const status of ["rejected", "rolled_back_to_pre_restore", "idempotent", "rollback_failed",
    "unknown_journal_persist_failed", "in_progress", "query_error"] as const) {
    assert.equal(restoredDraftSignal(status, snapshot, work), null);
  }
  for (const status of ["restored", "committed"] as const) {
    const signal = restoredDraftSignal(status, snapshot, work);
    assert.ok(signal?.draftScopeKey);
    const next = clearSubmittedDraft(drafts, signal.draftScopeKey, signal.reviewedDraft, signal.selectedDimensions);
    assert.deepEqual(next, { "hermes:default": drafts["hermes:default"] });
  }
});

test("S5 · 单独应用 MCP 后可重新勾选模型，按实际提交维度保留草稿并跟随重扫基线", () => {
  const settings = buildTakeoverSettingsPatch("hermes", base, edited, ["providers", "mcp"], "work");
  const opened = takeoverModalReducer(createInitialTakeoverModalState(), {
    type: "OPEN", targetId: "hermes", dimensions: ["mcp"], settings, draftScopeKey: "hermes:work", reviewedDraft: work,
  });
  assert.deepEqual(opened.settings, { profile: "work", selectedMcpIds: ["two"] });
  const both = takeoverModalReducer(opened, { type: "SET_DIMENSIONS", dimensions: ["providers", "mcp"] });
  assert.equal(both.settings?.primaryModel, "new");
  const remaining = clearSubmittedDraft(drafts, opened.draftScopeKey!, opened.reviewedDraft, opened.selectedDimensions);
  const rescanned = { ...base, selectedMcpIds: ["server-normalized"] };
  const pending = applyPendingDraft(rescanned, remaining["hermes:work"]);
  assert.deepEqual(buildTakeoverSettingsPatch("hermes", rescanned, pending, ["providers", "mcp"], "work"),
    { profile: "work", primaryModel: "new" });
  const providersOnly = clearSubmittedDraft(drafts, opened.draftScopeKey!, opened.reviewedDraft, ["providers"]);
  const newModel = { ...base, primaryModel: "confirmed" };
  const changes = computeTakeoverDraftChanges("hermes", newModel, applyPendingDraft(newModel, providersOnly["hermes:work"]));
  assert.deepEqual(changes.map((item) => item.dimension), ["mcp"]);
  assert.equal(clearSubmittedDraft(drafts, both.draftScopeKey!, both.reviewedDraft, both.selectedDimensions)["hermes:work"], undefined);
});

test("S4/S5 · 事务回包晚于新编辑时，只清理原先确认的版本", () => {
  const newer = { ...edited, primaryModel: "newer" };
  const current = { ...drafts, "hermes:work": { ...work, providers: newer } };
  const after = clearSubmittedDraft(current, "hermes:work", work, ["providers", "mcp"]);
  assert.deepEqual(after["hermes:work"], { providers: newer });
  assert.equal(after["hermes:default"], drafts["hermes:default"]);
});

test("B1 · 交错创建两档快照，状态和路径按档隔离，默认还原不触碰另一档字节", async () => {
  const box = await createTestSandbox();
  try {
    const snapshots = new FileSnapshotService({
      paths: box.paths, clock: box.clock, writableRootGuard: box.writableRootGuard,
    });
    const primary = new HermesClientAdapter(box.paths);
    const other = new HermesClientAdapter(box.paths, "work");
    const [primaryFile] = primary.getManagedFiles();
    const [otherFile] = other.getManagedFiles();
    await fs.mkdir(path.dirname(otherFile), { recursive: true });
    const before = "model:\n  default: original\n";
    await fs.writeFile(primaryFile, before);
    await fs.writeFile(otherFile, "model:\n  default: old-work\n");
    const meta = { opId: "initial", profile: "default", kind: "takeover", port: 3460 } as const;
    await snapshots.create("hermes", [primaryFile], meta);
    box.clock.advanceBy(1000);
    await snapshots.create("hermes", [otherFile], { ...meta, opId: "second", profile: "work" });
    await fs.writeFile(primaryFile, "model:\n  default: changed\n");
    const sentinel = Buffer.from("model:\n  provider: magpie\n  default: changed-work\n");
    await fs.writeFile(otherFile, sentinel);
    const { live } = await inspectTargetScopes(box.paths, primary, 3460, 1);
    const target = TargetInspectionSchema.parse(live);
    const current = selectTakeoverProfile(target, "default");
    const alternate = selectTakeoverProfile(target, "work");
    assert.equal(current.status, "Unmanaged");
    assert.equal(alternate.status, "Magpie-Managed");
    assert.deepEqual(current.files.map((f) => f.path), [primaryFile]);
    assert.deepEqual(alternate.files.map((f) => f.path), [otherFile]);
    assert.deepEqual(current.magpieRefs, []);
    assert.equal(alternate.settings?.primaryModel, "changed-work");
    const legacy = selectTakeoverProfile({ ...target, profileInspections: undefined, profiles: { work: {} } }, "work");
    assert.equal(legacy.settings?.profile, "work");
    assert.deepEqual(legacy.files.map((f) => f.path), [otherFile]);
    const list = await snapshots.list("hermes");
    assert.equal(list[0]?.profile, "work");
    assert.deepEqual(listRestorableSnapshotsForTarget(list, "hermes", "work").map((x) => x.profile), ["work"]);
    assert.equal(pickDefaultRestoreSnapshot(list, "hermes", "missing"), null);
    const selected = pickDefaultRestoreSnapshot(list, "hermes");
    assert.equal(selected?.profile, "default");
    await snapshots.restoreFiles(selected!.snapshotId);
    assert.equal(await fs.readFile(primaryFile, "utf8"), before);
    assert.deepEqual(await fs.readFile(otherFile), sentinel);
  } finally {
    await box.cleanup();
  }
});
