import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { PluginAttachmentSearchPayloadSchema } from "@getpaseo/plugin";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import contributeServer from "../index.server";
import {
  ConstraintLedgerStore,
  extractConstraintsFromText,
  getConstraintLedgerSnapshot,
  renderConstraintLedgerSummary,
  searchConstraintLedgerAttachments,
  updateConstraintLedgerFromTimeline,
} from "../server/constraint-ledger";
import type { TimelineEntryLike, TimelinePageLike } from "../server/extractor";
import { HandoffStateStore } from "../server/state";
import { getConstraintLedgerRpc, searchConstraintAttachmentsRpc } from "../shared/rpc";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "ch-ledger-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeSettingsHandle() {
  return {
    async read() {
      return {
        status: "ready" as const,
        revision: "r1",
        values: {},
      };
    },
    subscribe() {
      return () => {};
    },
  };
}

function createMockServerHarness(options?: {
  baseDir?: string;
  logger?: Pick<Console, "info" | "warn" | "error">;
}) {
  const hooks = new Map<string, Array<(payload: unknown, ctx: unknown) => Promise<unknown>>>();
  const rpcs = new Map<string, { contract: unknown; handler: (input: unknown, ctx: unknown) => Promise<unknown> }>();

  const server = {
    registerSettings() {
      return createFakeSettingsHandle();
    },
    handle(contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) {
      rpcs.set(contract.name, { contract, handler });
    },
    addHook(name: string, handler: (payload: unknown, ctx: unknown) => Promise<unknown>) {
      const list = hooks.get(name) ?? [];
      list.push(handler);
      hooks.set(name, list);
      return () => {
        const cur = hooks.get(name) ?? [];
        hooks.set(
          name,
          cur.filter((fn) => fn !== handler),
        );
      };
    },
    on() {
      return () => {};
    },
  };

  const store = new HandoffStateStore(options?.baseDir);
  const ledgerStore = new ConstraintLedgerStore(options?.baseDir);

  const cleanup = contributeServer(server as never, {
    store,
    ledgerStore,
    thresholdEnvFile: null,
    logger: options?.logger ?? { info() {}, warn() {}, error() {} },
  });

  return {
    cleanup,
    store,
    ledgerStore,
    async emitHook(name: string, payload: unknown, paseo: unknown) {
      for (const fn of hooks.get(name) ?? []) {
        await fn(payload, { paseo, signal: new AbortController().signal });
      }
    },
    async callRpc<I, O>(contract: { name: string }, input: I, paseo?: unknown): Promise<O> {
      const entry = rpcs.get(contract.name);
      assert.ok(entry, `RPC ${contract.name} must be registered`);
      return (await entry.handler(input, { paseo })) as O;
    },
  };
}

function makeTimelinePaseo(
  entriesByAgent: Record<string, TimelineEntryLike[]>,
  options?: { failRefetchFor?: Set<string> },
) {
  return {
    agents: {
      ref(id: string) {
        return {
          archivedAt: null,
          activeTurn: null,
          lastUsage: { contextWindowUsedTokens: 10_000 },
          current: () => null,
          async refresh() {
            return {
              agent: {
                id,
                provider: "claude",
                model: "claude-4",
                cwd: "/tmp/repo",
                workspaceId: "ws-1",
                title: "Test",
                currentModeId: "default",
                lastUsage: { contextWindowUsedTokens: 10_000 },
              },
            };
          },
          async commands() {
            return { commands: [] };
          },
          timeline: {
            async refetch(req?: { direction?: string; cursor?: { epoch: string; seq: number }; limit?: number }): Promise<TimelinePageLike> {
              if (options?.failRefetchFor?.has(id)) {
                throw new Error("simulated timeline failure");
              }
              const list = entriesByAgent[id] ?? [];
              if (req?.direction === "after") {
                const startSeq = req.cursor?.seq ?? 0;
                const slice = list.filter((e) => e.seqStart >= startSeq).slice(0, req.limit ?? 50);
                return { epoch: "ep-1", hasOlder: false, entries: slice };
              }
              const limit = req?.limit ?? 50;
              const slice = list.slice(Math.max(0, list.length - limit));
              return {
                epoch: "ep-1",
                hasOlder: list.length > slice.length,
                startCursor: slice[0] ? { epoch: "ep-1", seq: slice[0].seqStart } : null,
                entries: slice,
              };
            },
            async append() {},
          },
          async send() {},
          async archive() {},
        };
      },
      async create() {
        return { id: "unused" };
      },
    },
    workspaces: {
      ref() {
        return {
          agents: {
            async create() {
              return { id: "unused" };
            },
          },
        };
      },
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("L2 constraint ledger extraction, redaction, budget, and fail-open", () => {
  it("extracts originalGoal, Chinese/English constraints, planOrTodo, and touchedFiles with 0700/0600 permissions", async () => {
    const baseDir = await makeTempDir();
    const store = new ConstraintLedgerStore(baseDir);

    const entries: TimelineEntryLike[] = [
      {
        seqStart: 1,
        timestamp: "2026-12-03T10:00:00.000Z",
        item: {
          type: "user_message",
          text: "请实现订单退款幂等校验。\n不要修改公开 REST 路径。\nMust keep backward compatibility.",
        },
      },
      {
        seqStart: 2,
        timestamp: "2026-12-03T10:01:00.000Z",
        item: {
          type: "tool_call",
          callId: "c1",
          name: "read",
          status: "completed",
          error: null,
          detail: { type: "read", filePath: "src/refund/validator.ts" },
        },
      },
      {
        seqStart: 3,
        timestamp: "2026-12-03T10:02:00.000Z",
        item: {
          type: "todo",
          items: [
            { text: "补充幂等键单测", completed: false, status: "in_progress" },
            { text: "跑全量回归", completed: false, status: "pending" },
          ],
        },
      },
      {
        seqStart: 4,
        timestamp: "2026-12-03T10:03:00.000Z",
        item: {
          type: "user_message",
          text: "改用 Redis 分布式锁；Never swallow database timeout errors. TODO: 验证并发重试。",
        },
      },
      {
        seqStart: 5,
        timestamp: "2026-12-03T10:04:00.000Z",
        item: {
          type: "tool_call",
          callId: "c2",
          name: "edit",
          status: "completed",
          error: null,
          detail: { type: "edit", filePath: "src/refund/lock.ts" },
        },
      },
    ];

    const paseo = makeTimelinePaseo({ "agent/alpha:1": entries });
    const updated = await updateConstraintLedgerFromTimeline({
      store,
      agentId: "agent/alpha:1",
      timeline: paseo.agents.ref("agent/alpha:1").timeline,
      now: new Date("2026-12-03T10:05:00.000Z"),
    });

    assert.ok(updated);
    assert.ok(updated.originalGoal?.includes("订单退款幂等校验"));
    assert.ok(updated.constraints.some((c) => c.includes("不要修改公开 REST 路径")));
    assert.ok(updated.constraints.some((c) => c.includes("Must keep backward compatibility")));
    assert.ok(updated.constraints.some((c) => c.includes("改用 Redis 分布式锁")));
    assert.ok(updated.constraints.some((c) => c.includes("Never swallow database timeout errors")));
    assert.ok(updated.constraints.some((c) => c.includes("TODO")));
    assert.ok(updated.planOrTodo?.includes("补充幂等键单测"));
    assert.deepEqual(updated.touchedFiles, ["src/refund/validator.ts", "src/refund/lock.ts"]);

    const ledgerPath = store.resolveLedgerPath("agent/alpha:1");
    assert.equal(path.basename(path.dirname(ledgerPath)), "ledgers");
    const dirStat = await fs.stat(path.dirname(ledgerPath));
    const fileStat = await fs.stat(ledgerPath);
    assert.equal(dirStat.mode & 0o777, 0o700);
    assert.equal(fileStat.mode & 0o777, 0o600);
  });

  it("redacts secrets BEFORE UTF-8 byte truncation and enforces <=3072B cap on both summary and persisted JSON", async () => {
    const baseDir = await makeTempDir();
    const store = new ConstraintLedgerStore(baseDir);

    const longPem = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEAvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv",
      "B".repeat(1200),
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");

    const hugeChineseGoal = `初始目标：${"中文多字节目标🚀".repeat(120)}\n必须不要泄露秘钥 ${longPem}`;
    const manyConstraints = Array.from({ length: 40 }, (_, i) =>
      `第${i + 1}条约束：必须保留最新规则且不得携带 Bearer sk-ant-secretkey1234567890abcdef 🎯 ${"约束补充".repeat(10)}`,
    ).join("\n");

    const entries: TimelineEntryLike[] = [
      {
        seqStart: 1,
        timestamp: "2026-12-03T10:00:00.000Z",
        item: { type: "user_message", text: hugeChineseGoal },
      },
      {
        seqStart: 2,
        timestamp: "2026-12-03T10:01:00.000Z",
        item: { type: "user_message", text: manyConstraints },
      },
      ...Array.from({ length: 20 }, (_, i) => ({
        seqStart: 3 + i,
        timestamp: "2026-12-03T10:02:00.000Z",
        item: {
          type: "tool_call" as const,
          callId: `c-${i}`,
          name: "edit",
          status: "completed" as const,
          error: null,
          detail: { type: "edit" as const, filePath: `src/module-${i}/file.ts` },
        },
      })),
    ];

    const paseo = makeTimelinePaseo({ "agent-budget": entries });
    const record = await updateConstraintLedgerFromTimeline({
      store,
      agentId: "agent-budget",
      timeline: paseo.agents.ref("agent-budget").timeline,
    });

    assert.ok(record);
    assert.ok(Buffer.byteLength(record.originalGoal ?? "", "utf8") <= 1000);

    const summary = renderConstraintLedgerSummary(record);
    const summaryBytes = Buffer.byteLength(summary, "utf8");
    assert.ok(summaryBytes > 0 && summaryBytes <= 3072, `summaryBytes=${summaryBytes} must be <= 3072`);

    const rawFile = await fs.readFile(store.resolveLedgerPath("agent-budget"), "utf8");
    const fileBytes = Buffer.byteLength(rawFile, "utf8");
    assert.ok(fileBytes <= 3072, `persisted json bytes=${fileBytes} must be <= 3072`);

    assert.equal(summary.includes("BEGIN RSA PRIVATE KEY"), false);
    assert.equal(summary.includes("MIIEowIBAAKCAQE"), false);
    assert.equal(summary.includes("sk-ant-secretkey1234567890abcdef"), false);
    assert.equal(rawFile.includes("sk-ant-secretkey1234567890abcdef"), false);
    assert.equal(summary.includes("\uFFFD"), false);
  });

  it("extracts deduplicated constraints keeping latest position", () => {
    const extracted = extractConstraintsFromText(
      "不要改接口。\n必须先跑单测。\n不要改接口。\nOnly touch server files.",
    );
    assert.deepEqual(extracted, ["必须先跑单测。", "不要改接口。", "Only touch server files."]);
  });

  it("wires agent.create.after, agent.turn.after, agent.archive.after and RPCs with fail-open isolation", async () => {
    const baseDir = await makeTempDir();
    const warnings: unknown[][] = [];
    const harness = createMockServerHarness({
      baseDir,
      logger: {
        info() {},
        warn(...args: unknown[]) {
          warnings.push(args);
        },
        error() {},
      },
    });

    try {
      const entries: TimelineEntryLike[] = [
        {
          seqStart: 1,
          timestamp: "2026-12-03T10:00:00.000Z",
          item: { type: "user_message", text: "完成登录页改造，仅改动 client 目录，先跑 typecheck" },
        },
      ];
      const paseo = makeTimelinePaseo(
        { "agent-rpc-1": entries, "agent-broken": [] },
        { failRefetchFor: new Set(["agent-broken"]) },
      );

      await harness.emitHook(
        "agent.create.after",
        {
          agent: {
            id: "agent-rpc-1",
            workspaceId: "ws-1",
            parentAgentId: null,
            provider: "claude",
            cwd: "/tmp/repo",
            title: "Login",
            background: false,
            metadata: {},
          },
        },
        paseo,
      );

      const snapshot = await harness.callRpc<
        { agentId: string },
        { exists: boolean; agentId: string; summary: string; bytes: number; updatedAt: string | null }
      >(getConstraintLedgerRpc, { agentId: "agent-rpc-1" });

      assert.equal(snapshot.exists, true);
      assert.equal(snapshot.agentId, "agent-rpc-1");
      assert.ok(snapshot.summary.includes("完成登录页改造"));
      assert.equal(snapshot.bytes, Buffer.byteLength(snapshot.summary, "utf8"));
      assert.ok(snapshot.updatedAt);

      const searchResult = await harness.callRpc<{ query: string }, unknown>(
        searchConstraintAttachmentsRpc,
        { query: "" },
      );
      const parsedSearch = PluginAttachmentSearchPayloadSchema.safeParse(searchResult);
      assert.equal(parsedSearch.success, true);
      assert.equal(parsedSearch.data!.items.length, 1);
      assert.equal(parsedSearch.data!.items[0]!.id, "early-constraints:agent-rpc-1");
      assert.equal(parsedSearch.data!.items[0]!.text, snapshot.summary);

      // Fail-open on broken timeline during agent.create.after (refetch throws)
      await harness.emitHook(
        "agent.create.after",
        {
          agent: {
            id: "agent-broken",
            workspaceId: "ws-1",
            parentAgentId: null,
            provider: "claude",
            cwd: "/tmp/repo",
            title: "Broken",
            background: false,
            metadata: {},
          },
        },
        paseo,
      );
      assert.ok(warnings.length >= 1);

      // Fail-open on unwritable ledger path during agent.turn.after
      const fileAsBase = path.join(baseDir, "not-a-dir");
      await fs.writeFile(fileAsBase, "occupied", "utf8");
      const brokenWarnings: unknown[][] = [];
      const brokenHarness = createMockServerHarness({
        baseDir: fileAsBase,
        logger: {
          info() {},
          warn(...args: unknown[]) {
            brokenWarnings.push(args);
          },
          error() {},
        },
      });
      try {
        await brokenHarness.emitHook(
          "agent.turn.after",
          {
            agent: {
              id: "agent-rpc-1",
              workspaceId: "ws-1",
              parentAgentId: null,
              provider: "claude",
              cwd: "/tmp/repo",
              title: "Login",
              background: false,
              metadata: {},
            },
            turnId: "t1",
            outcome: { kind: "completed" },
          },
          paseo,
        );
        assert.ok(brokenWarnings.length >= 1);
      } finally {
        brokenHarness.cleanup();
      }

      // Archive cleans up persisted ledger
      await harness.emitHook(
        "agent.archive.after",
        {
          agent: {
            id: "agent-rpc-1",
            workspaceId: "ws-1",
            parentAgentId: null,
            provider: "claude",
            cwd: "/tmp/repo",
            title: "Login",
            background: false,
            metadata: {},
          },
          archivedAt: "2026-12-03T10:10:00.000Z",
        },
        paseo,
      );

      const afterArchive = await harness.callRpc<{ agentId: string }, { exists: boolean }>(
        getConstraintLedgerRpc,
        { agentId: "agent-rpc-1" },
      );
      assert.equal(afterArchive.exists, false);
    } finally {
      harness.cleanup();
    }
  });

  it("returns up to 10 distinct session ledger attachments with disambiguated title/subtitle when agentId is omitted", async () => {
    const baseDir = await makeTempDir();
    const store = new ConstraintLedgerStore(baseDir);

    for (let i = 1; i <= 12; i += 1) {
      const padded = String(i).padStart(2, "0");
      await store.writeLedger({
        version: 1,
        agentId: `session-long-prefix-${padded}-abcdef`,
        updatedAt: `2026-12-03T10:${padded}:00.000Z`,
        originalGoal: `任务目标 ${padded}: ${i % 2 === 0 ? "退款模块重构" : "登录鉴权修复"}`,
        constraints: [`不要修改外部接口 ${padded}`],
        planOrTodo: null,
        touchedFiles: [],
      });
    }

    const allRes = await searchConstraintLedgerAttachments(store, { query: "" });
    const parsedAll = PluginAttachmentSearchPayloadSchema.safeParse(allRes);
    assert.equal(parsedAll.success, true);
    assert.equal(parsedAll.data!.items.length, 10);
    // Ordered newest first (12 down to 03)
    assert.equal(parsedAll.data!.items[0]!.id, "early-constraints:session-long-prefix-12-abcdef");
    assert.equal(parsedAll.data!.items[9]!.id, "early-constraints:session-long-prefix-03-abcdef");
    // Distinct title, subtitle & identifier per session
    const titles = new Set(parsedAll.data!.items.map((item) => item.title));
    const subtitles = new Set(parsedAll.data!.items.map((item) => item.subtitle));
    const identifiers = new Set(parsedAll.data!.items.map((item) => item.identifier));
    assert.equal(titles.size, 10);
    assert.equal(subtitles.size, 10);
    assert.equal(identifiers.size, 10);
    assert.ok(parsedAll.data!.items[0]!.title.includes("任务目标 12"));

    // Filtered query across multiple sessions returns matching items (here 6 even entries)
    const filteredRes = await searchConstraintLedgerAttachments(store, { query: "退款模块重构" });
    const parsedFiltered = PluginAttachmentSearchPayloadSchema.safeParse(filteredRes);
    assert.equal(parsedFiltered.success, true);
    assert.equal(parsedFiltered.data!.items.length, 6);

    // Explicit agentId still narrows to that exact single session
    const exactRes = await searchConstraintLedgerAttachments(store, {
      query: "",
      agentId: "session-long-prefix-01-abcdef",
    });
    assert.equal(exactRes.items.length, 1);
    assert.equal(exactRes.items[0]!.id, "early-constraints:session-long-prefix-01-abcdef");
  });

  it("P1-1 regression: enforces <=3072B on both persisted JSON and get-constraint-ledger summary across 87 messages x 3 constraints", async () => {
    const baseDir = await makeTempDir();
    const harness = createMockServerHarness({ baseDir });
    try {
      const agentId = "agent-87-msgs";
      const entries: TimelineEntryLike[] = Array.from({ length: 87 }, (_, i) => ({
        seqStart: i + 1,
        timestamp: `2026-12-03T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
        item: {
          type: "user_message",
          text: `第${i + 1}条指令：不要修改对外契约${i + 1}。必须保留幂等校验${i + 1}。禁止跳过异常审计${i + 1}。`,
        },
      }));
      const paseo = makeTimelinePaseo({ [agentId]: entries });
      const agentPayload = {
        id: agentId,
        workspaceId: "ws-1",
        parentAgentId: null,
        provider: "claude",
        cwd: "/tmp/repo",
        title: "87 Messages",
        background: false,
        metadata: {},
      };

      await harness.emitHook("agent.create.after", { agent: agentPayload }, paseo);
      await harness.emitHook(
        "agent.turn.after",
        { agent: agentPayload, turnId: "t-87", outcome: { kind: "completed" } },
        paseo,
      );

      const rawFile = await fs.readFile(harness.ledgerStore.resolveLedgerPath(agentId), "utf8");
      const jsonBytes = Buffer.byteLength(rawFile, "utf8");
      assert.ok(jsonBytes > 0 && jsonBytes <= 3072, `persisted jsonBytes=${jsonBytes} must be <= 3072`);

      const snapshot = await harness.callRpc<
        { agentId: string },
        { exists: boolean; agentId: string; summary: string; bytes: number; updatedAt: string | null }
      >(getConstraintLedgerRpc, { agentId });
      assert.equal(snapshot.exists, true);
      const summaryBytes = Buffer.byteLength(snapshot.summary, "utf8");
      assert.ok(summaryBytes > 0 && summaryBytes <= 3072, `summaryBytes=${summaryBytes} must be <= 3072`);
      assert.equal(snapshot.bytes, summaryBytes);
      assert.ok(snapshot.summary.includes("禁止跳过异常审计87"));
    } finally {
      harness.cleanup();
    }
  });

  it("P1-3 regression: prevents late agent.turn.after from resurrecting ledger after agent.archive.after", async () => {
    const baseDir = await makeTempDir();
    const harness = createMockServerHarness({ baseDir });
    try {
      const agentId = "agent-archive-race";
      const entries: TimelineEntryLike[] = [
        {
          seqStart: 1,
          timestamp: "2026-12-03T10:00:00.000Z",
          item: { type: "user_message", text: "不要泄露配置；必须清理归档账本。" },
        },
      ];
      const paseo = makeTimelinePaseo({ [agentId]: entries });
      const agentPayload = {
        id: agentId,
        workspaceId: "ws-1",
        parentAgentId: null,
        provider: "claude",
        cwd: "/tmp/repo",
        title: "Archive Race",
        background: false,
        metadata: {},
      };

      await harness.emitHook(
        "agent.turn.after",
        { agent: agentPayload, turnId: "t-1", outcome: { kind: "completed" } },
        paseo,
      );
      const beforeArchive = await harness.callRpc<{ agentId: string }, { exists: boolean }>(
        getConstraintLedgerRpc,
        { agentId },
      );
      assert.equal(beforeArchive.exists, true);

      await harness.emitHook(
        "agent.archive.after",
        { agent: agentPayload, archivedAt: "2026-12-03T10:05:00.000Z" },
        paseo,
      );
      const afterArchive = await harness.callRpc<{ agentId: string }, { exists: boolean }>(
        getConstraintLedgerRpc,
        { agentId },
      );
      assert.equal(afterArchive.exists, false);

      // Late turn.after arrives after archive while timeline is still readable
      await harness.emitHook(
        "agent.turn.after",
        { agent: agentPayload, turnId: "t-late", outcome: { kind: "completed" } },
        paseo,
      );

      const afterLateTurn = await harness.callRpc<{ agentId: string }, { exists: boolean }>(
        getConstraintLedgerRpc,
        { agentId },
      );
      assert.equal(afterLateTurn.exists, false);
      await assert.rejects(
        () => fs.stat(harness.ledgerStore.resolveLedgerPath(agentId)),
        (err: NodeJS.ErrnoException) => err.code === "ENOENT",
      );
    } finally {
      harness.cleanup();
    }
  });

  it("P1-3 R2 regression: deletes ledger in finally even when state.json write fails during agent.archive.after", async () => {
    const baseDir = await makeTempDir();
    const harness = createMockServerHarness({ baseDir });
    try {
      const agentId = "agent-archive-state-fail";
      const entries: TimelineEntryLike[] = [
        {
          seqStart: 1,
          timestamp: "2026-12-03T10:00:00.000Z",
          item: { type: "user_message", text: "不要保留归档后残留账本；必须清理。" },
        },
      ];
      const paseo = makeTimelinePaseo({ [agentId]: entries });
      const agentPayload = {
        id: agentId,
        workspaceId: "ws-1",
        parentAgentId: null,
        provider: "claude",
        cwd: "/tmp/repo",
        title: "Archive State Failure",
        background: false,
        metadata: {},
      };

      await harness.emitHook(
        "agent.turn.after",
        { agent: agentPayload, turnId: "t-1", outcome: { kind: "completed" } },
        paseo,
      );
      const ledgerPath = harness.ledgerStore.resolveLedgerPath(agentId);
      await fs.stat(ledgerPath);

      // Occupy state.json with a directory so atomic rename in removePendingArchive throws EISDIR
      await fs.mkdir(path.join(baseDir, "state.json"));

      await assert.rejects(
        () =>
          harness.emitHook(
            "agent.archive.after",
            { agent: agentPayload, archivedAt: "2026-12-03T10:15:00.000Z" },
            paseo,
          ),
        (err: NodeJS.ErrnoException) => err.code === "EISDIR",
      );

      await assert.rejects(
        () => fs.stat(ledgerPath),
        (err: NodeJS.ErrnoException) => err.code === "ENOENT",
      );

      const reloadedStore = new ConstraintLedgerStore(baseDir);
      const reloadedSnapshot = await getConstraintLedgerSnapshot(reloadedStore, agentId);
      assert.equal(reloadedSnapshot.exists, false);
    } finally {
      harness.cleanup();
    }
  });
});
