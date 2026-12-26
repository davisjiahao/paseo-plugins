import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import {
  DEFAULT_MULTI_REPO_SETTINGS,
  type MultiRepoMeta,
  type MultiRepoSettings,
} from "../shared/schema";
import {
  AiSessionPlanningRegistry,
  type AiSessionPlanningPaseoApi,
  approveAndCommitPlan,
  submitPlanningProposal,
} from "../server/ai-session-planning";
import {
  AssistantEventHub,
  computeDerivedProjectStage,
  syncProjectStateWithRepos,
} from "../server/assistant-events";
import {
  AssistantRouteRegistry,
  assistantGetRepoStandards,
  assistantManageProject,
  assistantPlanWorkspace,
  assistantQueryWorkspace,
} from "../server/assistant-route";
import { createAgentOpenBeforeHandler } from "../server/agent-bridge";
import { MultiRepoIndex } from "../server/multi-repo-index";
import { attachRepo } from "../server/provisioner";
import { computeRepoStandardsDigest, loadRepoStandardsForMember } from "../server/repo-standards";
import * as assistantRouteModule from "../server/assistant-route";
import { assistantWatchEventsSubscription } from "../shared/rpc";
import registerPlugin from "../index.server";

async function loadWatchViaDaemonRpc(): Promise<
  (
    paseoHome: string,
    payload: Record<string, unknown>,
    opts?: Record<string, unknown>,
  ) => Promise<Array<{ eventId: string; seq: number; kind?: string }>>
> {
  const scriptUrl = pathToFileURL(path.resolve(import.meta.dirname, "../scripts/assistant-multi-repo-route.mjs")).href;
  const mod = (await import(scriptUrl)) as {
    watchViaDaemonRpc: (
      paseoHome: string,
      payload: Record<string, unknown>,
      opts?: Record<string, unknown>,
    ) => Promise<Array<{ eventId: string; seq: number; kind?: string }>>;
  };
  return mod.watchViaDaemonRpc;
}

const require = createRequire(import.meta.url);
type WsRawData = string | Buffer | ArrayBuffer | Buffer[];
interface LocalWsClient {
  readonly OPEN: number;
  readyState: number;
  send(data: string): void;
  close(): void;
  terminate(): void;
  on(event: "message", listener: (raw: WsRawData) => void): void;
  on(event: "close", listener: () => void): void;
}
interface LocalWsServer {
  address(): { port: number } | string | null;
  once(event: "listening", listener: () => void): void;
  on(event: "connection", listener: (ws: LocalWsClient) => void): void;
  close(cb?: () => void): void;
}
type LocalWsServerConstructor = new (options: { host: string; port: number }) => LocalWsServer;
const { WebSocketServer } = require("ws") as { WebSocketServer: LocalWsServerConstructor };

const CLEANUP_DIRS: string[] = [];

async function mkTmpDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  CLEANUP_DIRS.push(dir);
  return dir;
}

function createTempGitRepo(parentDir: string, name: string, files: Record<string, string>): string {
  const dir = path.join(parentDir, name);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "C-Test"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "c-test@example.invalid"], { cwd: dir, stdio: "pipe" });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "pipe" });
  return dir;
}

function commitFileInRepo(repoDir: string, relPath: string, content: string, msg: string): string {
  const abs = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
  execFileSync("git", ["add", relPath], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", msg], { cwd: repoDir, stdio: "pipe" });
  return execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
}

interface MockAgentRecord {
  id: string;
  workspaceId?: string;
  parentAgentId?: string;
  provider: string;
  model?: string;
  modeId?: string;
  cwd: string;
  title?: string;
  status: string;
  archivedAt?: string | null;
  address?: { serverId: string };
  metadata: Record<string, unknown>;
  labels: Record<string, string>;
  timeline: Array<Record<string, unknown>>;
  createdPrompt?: string;
  createdClientMessageId?: string;
  createdIdempotencyKey?: string;
  sentPrompts: Array<{ text: string; messageId?: string }>;
}

interface MockWorkspaceRecord {
  id: string;
  name?: string;
  title?: string;
  directory: string;
  projectId?: string;
  branch?: string;
  baseBranch?: string;
  status?: string;
  archivedAt?: string | null;
  metadata: Record<string, unknown>;
}

function createRichHost(options?: {
  readonly projects?: Array<{
    readonly projectId: string;
    readonly projectDisplayName: string;
    readonly projectRootPath: string;
    readonly projectKind: "git" | "directory";
  }>;
  readonly hostId?: string;
  readonly sendMode?: "ok" | "timeout_written" | "fail";
}) {
  const hostId = options?.hostId ?? "host-c-local";
  let wsSeq = 1;
  let agentSeq = 1;
  let timelineSeq = 1;
  const workspaces = new Map<string, MockWorkspaceRecord>();
  const agents = new Map<string, MockAgentRecord>();
  const createdWorkspaces: MockWorkspaceRecord[] = [];
  const createdAgents: MockAgentRecord[] = [];
  let sendMode: "ok" | "timeout_written" | "fail" = options?.sendMode ?? "ok";

  // 预置两个真实 Hermes 个人助理主会话（验证回传隔离不串会话）与一个非助理普通会话
  agents.set("hermes-main-1", {
    id: "hermes-main-1",
    workspaceId: "ws-hermes-chat-1",
    provider: "hermes/default",
    cwd: "/tmp/hermes-chat-1",
    status: "idle",
    address: { serverId: hostId },
    metadata: {},
    labels: {},
    timeline: [],
    sentPrompts: [],
  });
  agents.set("hermes-main-2", {
    id: "hermes-main-2",
    workspaceId: "ws-hermes-chat-2",
    provider: "hermes/default",
    cwd: "/tmp/hermes-chat-2",
    status: "idle",
    address: { serverId: hostId },
    metadata: {},
    labels: {},
    timeline: [],
    sentPrompts: [],
  });
  agents.set("plain-user-agent-1", {
    id: "plain-user-agent-1",
    workspaceId: "ws-plain-single-1",
    provider: "antigravity/gemini-pro",
    cwd: "/tmp/plain-single-1",
    status: "idle",
    address: { serverId: hostId },
    metadata: {},
    labels: {},
    timeline: [],
    sentPrompts: [],
  });

  const makeWsHandle = (ws: MockWorkspaceRecord) => ({
    id: ws.id,
    directory: ws.directory,
    get title() {
      return ws.title ?? ws.name;
    },
    get status() {
      return ws.status;
    },
    get archivedAt() {
      return ws.archivedAt;
    },
    get metadata() {
      return ws.metadata;
    },
    async refresh() {
      return {
        id: ws.id,
        title: ws.title ?? ws.name,
        directory: ws.directory,
        status: ws.status,
        archivedAt: ws.archivedAt,
        metadata: ws.metadata,
      };
    },
    async setMetadata(patch: Record<string, unknown>) {
      const next: Record<string, unknown> = { ...ws.metadata };
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) delete next[k];
        else next[k] = v;
      }
      ws.metadata = next;
    },
    async archive() {
      ws.status = "archived";
      ws.archivedAt = new Date().toISOString();
    },
  });

  const paseo = {
    projects: {
      async list() {
        return { requestId: "req-projects", projects: options?.projects ?? [] };
      },
    },
    providers: {
      async listAvailable() {
        return {
          providers: [
            {
              id: "antigravity",
              name: "Antigravity",
              available: true,
              models: [{ id: "gemini-pro", label: "Gemini Pro" }],
              modes: [{ id: "plan", label: "Plan" }],
            },
          ],
        };
      },
      async listModes() {
        return { modes: [{ id: "plan", label: "Plan" }] };
      },
      async listModels() {
        return { models: [{ id: "gemini-pro", label: "Gemini Pro" }] };
      },
    },
    workspaces: {
      async create(opts: {
        source?: {
          kind?: string;
          path?: string;
          projectId?: string;
          baseBranch?: string;
          branchName?: string;
        };
        directory?: string;
        projectId?: string;
        name?: string;
        title?: string;
        baseBranch?: string;
        branch?: string;
        metadata?: Record<string, unknown>;
      }) {
        const id = `ws_c_${wsSeq++}`;
        const effectiveProjectId = opts.source?.projectId ?? opts.projectId;
        const effectiveBranch = opts.source?.branchName ?? opts.branch;
        const effectiveBaseBranch = opts.source?.baseBranch ?? opts.baseBranch;
        const directory =
          opts.source?.path ??
          opts.directory ??
          path.join(
            os.tmpdir(),
            `single-wt-${id}-${(effectiveProjectId ?? "repo").replace(/[^a-zA-Z0-9_-]/g, "_")}`,
          );
        fs.mkdirSync(directory, { recursive: true });
        CLEANUP_DIRS.push(directory);
        const ws: MockWorkspaceRecord = {
          id,
          name: opts.name ?? opts.title,
          title: opts.title ?? opts.name,
          directory,
          projectId: effectiveProjectId,
          branch: effectiveBranch,
          baseBranch: effectiveBaseBranch,
          status: "active",
          archivedAt: null,
          metadata: { ...(opts.metadata ?? {}) },
        };
        workspaces.set(id, ws);
        createdWorkspaces.push(ws);
        return makeWsHandle(ws);
      },
      ref(id: string) {
        const ws = workspaces.get(id);
        if (!ws) {
          return {
            id,
            directory: "",
            metadata: {},
            async refresh() {
              throw new Error(`Workspace not found: ${id}`);
            },
            async setMetadata() {
              throw new Error(`Workspace not found: ${id}`);
            },
          };
        }
        return makeWsHandle(ws);
      },
      async list() {
        // R10：对齐真实 SDK workspaces.list() 描述符字段（提供 workspaceDirectory，无 directory）
        return {
          entries: Array.from(workspaces.values()).map((ws) => ({
            id: ws.id,
            title: ws.title ?? ws.name,
            name: ws.name ?? ws.title ?? ws.id,
            workspaceDirectory: ws.directory,
            projectRootPath: ws.directory,
            status: ws.status ?? "ready",
            archivedAt: ws.archivedAt ?? null,
            metadata: ws.metadata,
          })),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
    },
    agents: {
      async create(opts: {
        workspaceId?: string;
        cwd: string;
        config: { provider: string; modeId?: string; thinkingOptionId?: string };
        title?: string;
        prompt?: string;
        clientMessageId?: string;
        idempotencyKey?: string;
        parent?: string;
        metadata?: Record<string, unknown>;
        labels?: Record<string, string>;
      }) {
        const id = `agt_c_${agentSeq++}`;
        const rec: MockAgentRecord = {
          id,
          workspaceId: opts.workspaceId,
          parentAgentId: typeof opts.parent === "string" ? opts.parent : undefined,
          provider: opts.config.provider,
          modeId: opts.config.modeId,
          cwd: opts.cwd,
          title: opts.title,
          status: opts.prompt ? "running" : "idle",
          address: { serverId: hostId },
          metadata: { ...(opts.metadata ?? {}) },
          labels: { ...(opts.labels ?? {}) },
          timeline: [],
          createdPrompt: opts.prompt,
          createdClientMessageId: opts.clientMessageId,
          createdIdempotencyKey: opts.idempotencyKey,
          sentPrompts: [],
        };
        if (opts.prompt) {
          const seq = timelineSeq++;
          rec.timeline.push({
            provider: rec.provider,
            timestamp: new Date().toISOString(),
            seqStart: seq,
            seqEnd: seq,
            item: {
              type: "user_message",
              text: opts.prompt,
              messageId: opts.clientMessageId ?? `msg_init_${seq}`,
              ...(opts.clientMessageId ? { clientMessageId: opts.clientMessageId } : {}),
            },
          });
        }
        agents.set(id, rec);
        createdAgents.push(rec);
        return {
          id,
          cwd: rec.cwd,
          async send(message: string, sendOpts?: { messageId?: string }) {
            return paseo.agents.ref(id).send(message, sendOpts);
          },
        };
      },
      ref(id: string) {
        return {
          address: agents.get(id)?.address ?? { serverId: hostId },
          async refresh() {
            const rec = agents.get(id);
            if (!rec) throw new Error(`Agent not found: ${id}`);
            return { agent: { ...rec } };
          },
          async send(message: string, sendOpts?: { messageId?: string }) {
            const rec = agents.get(id);
            if (!rec) throw new Error(`Agent not found: ${id}`);
            if (sendMode === "fail") {
              throw new Error("AGENT_SEND_FAILED");
            }
            const seq = timelineSeq++;
            rec.sentPrompts.push({ text: message, messageId: sendOpts?.messageId });
            rec.status = "running";
            rec.timeline.push({
              provider: rec.provider,
              timestamp: new Date().toISOString(),
              seqStart: seq,
              seqEnd: seq,
              item: {
                type: "user_message",
                text: message,
                messageId: sendOpts?.messageId ?? `msg_send_${seq}`,
                ...(sendOpts?.messageId ? { clientMessageId: sendOpts.messageId } : {}),
              },
            });
            if (sendMode === "timeout_written") {
              throw new Error("AGENT_SEND_TIMEOUT");
            }
          },
          async archive() {
            const rec = agents.get(id);
            if (rec) {
              rec.status = "archived";
              rec.archivedAt = new Date().toISOString();
            }
          },
          async setMetadata(patch: Record<string, unknown>) {
            const rec = agents.get(id);
            if (!rec) return;
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete rec.metadata[k];
              else rec.metadata[k] = v;
            }
          },
          timeline: {
            async append(item: {
              type: "plugin";
              id: string;
              kind: string;
              version: number;
              data: Record<string, unknown>;
            }) {
              const rec = agents.get(id);
              if (!rec) throw new Error(`Agent not found: ${id}`);
              const seq = timelineSeq++;
              rec.timeline.push({
                provider: rec.provider,
                timestamp: new Date().toISOString(),
                seqStart: seq,
                seqEnd: seq,
                item: {
                  type: "plugin",
                  pluginId: "paseo-multi-repo",
                  id: item.id,
                  kind: item.kind,
                  version: item.version,
                  data: item.data,
                },
              });
              return { seq, epoch: "ep-1" };
            },
            async refetch() {
              const rec = agents.get(id);
              if (!rec) throw new Error(`Agent not found: ${id}`);
              return { entries: [...rec.timeline] };
            },
          },
        };
      },
      async list() {
        return {
          entries: Array.from(agents.values()).map((a) => ({ agent: { ...a } })),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
    },
    terminals: {
      async create() {
        return { id: "term-1" };
      },
    },
  };

  function appendRealUserMessage(agentId: string, messageId: string, text: string, timestamp?: string) {
    const rec = agents.get(agentId)!;
    const seq = timelineSeq++;
    rec.timeline.push({
      provider: rec.provider,
      timestamp: timestamp ?? new Date(Date.now() + 2000).toISOString(),
      seqStart: seq,
      seqEnd: seq,
      item: {
        type: "user_message",
        messageId,
        clientMessageId: `cli_${messageId}`,
        text,
      },
    });
  }

  return {
    paseo: paseo as unknown as AiSessionPlanningPaseoApi,
    workspaces,
    agents,
    createdWorkspaces,
    createdAgents,
    appendRealUserMessage,
    setSendMode(mode: "ok" | "timeout_written" | "fail") {
      sendMode = mode;
    },
  };
}

async function provisionAssistantMultiRepo(params: {
  readonly host: ReturnType<typeof createRichHost>;
  readonly settings: MultiRepoSettings;
  readonly origin: {
    readonly sourceKind: "hermes-assistant";
    readonly hostId: string;
    readonly assistantSessionId: string;
    readonly assistantWorkspaceId: string;
    readonly taskKey: string;
  };
  readonly repos: Array<{
    readonly alias: string;
    readonly projectId: string;
    readonly repoRoot: string;
    readonly branch: string;
    readonly role?: "write" | "reference" | "downstream-verify";
  }>;
  readonly planningRegistry: AiSessionPlanningRegistry;
  readonly routeRegistry: AssistantRouteRegistry;
  readonly index: MultiRepoIndex;
  readonly hub: AssistantEventHub;
  readonly ledMode?: "assistant_led" | "project_led";
}) {
  const { host, settings, origin, repos, planningRegistry, routeRegistry, index, hub, ledMode } = params;
  const planned = await assistantPlanWorkspace(
    host.paseo,
    settings,
    {
      requirementText: "跨仓实现接口联动与自测",
      title: `Task ${origin.taskKey}`,
      ...(ledMode ? { ledMode } : {}),
      origin,
    },
    { planningRegistry, routeRegistry, index, assistantEventHub: hub },
  );

  const submitted = await submitPlanningProposal(
    host.paseo,
    settings,
    planned.workspaceId,
    {
      planSource: "local_index",
      fallbackReason: "离线单测",
      summary: "提案已就绪",
      repos: repos.map((r) => ({
        alias: r.alias,
        projectId: r.projectId,
        repoRoot: r.repoRoot,
        sourceKind: "registered",
        branchMode: "branch-off",
        baseBranch: "main",
        branch: r.branch,
        reason: "测试选仓",
        ...(r.role ? { role: r.role } : {}),
      })),
    },
    { registry: planningRegistry, index, assistantEventHub: hub },
  );

  await approveAndCommitPlan(
    host.paseo,
    settings,
    {
      workspaceId: planned.workspaceId,
      expectedPlanVersion: submitted.pendingPlan.planVersion,
      repos: submitted.pendingPlan.repos,
    },
    { registry: planningRegistry, index, assistantEventHub: hub },
  );

  // 等待后台建仓完成进入 ready
  const deadline = Date.now() + 8000;
  let readySnap = await assistantQueryWorkspace(
    host.paseo,
    { ...origin, workspaceId: planned.workspaceId },
    { planningRegistry, routeRegistry, index, assistantEventHub: hub },
  );
  while (readySnap.workspace?.planningPhase === "provisioning" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30));
    readySnap = await assistantQueryWorkspace(
      host.paseo,
      { ...origin, workspaceId: planned.workspaceId },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );
  }
  assert.equal(readySnap.workspace?.planningPhase, "ready", "工作区应进入 ready 阶段");

  const directive = readySnap.workspace!.projectState!.owner.devAuthorization.requiredDirective!;
  const scopeDigest = readySnap.workspace!.projectState!.owner.devAuthorization.scopeDigest!;
  host.appendRealUserMessage(origin.assistantSessionId, `auth_${origin.taskKey}`, directive);
  const authorized = await assistantManageProject(
    host.paseo,
    settings,
    {
      ...origin,
      workspaceId: planned.workspaceId,
      action: "authorize_dev",
      userMessageId: `auth_${origin.taskKey}`,
      expectedScopeDigest: scopeDigest,
    },
    { planningRegistry, routeRegistry, index, assistantEventHub: hub },
  );
  assert.equal(authorized.workspace.projectState!.owner.devAuthorization.status, "authorized");
  return { workspaceId: planned.workspaceId, authorized };
}

after(async () => {
  for (const dir of CLEANUP_DIRS) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("C-F1-F3：逐仓验收证据失效 / 规范可读与参考仓只读 / 真实任务交付、四路路由与离线事件消费", () => {
  it("F1：两写仓仅一仓通过必须拒绝 verified；执行完成≠验收；两写仓均提交同范围证据后才准 verified；扩仓/重新阻塞/HEAD 变更后必须自动失效", async () => {
    const tmp = await mkTmpDir("c-f1-");
    const repoA = createTempGitRepo(tmp, "svc-a", { "AGENTS.md": "# A\n- npm test\n" });
    const repoB = createTempGitRepo(tmp, "svc-b", { "AGENTS.md": "# B\n- npm test\n" });
    const repoC = createTempGitRepo(tmp, "svc-c", { "AGENTS.md": "# C\n- npm test\n" });
    const repoRef = createTempGitRepo(tmp, "svc-ref", { "AGENTS.md": "# Ref\n" });
    const settings: MultiRepoSettings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: path.join(tmp, "ws") };
    const host = createRichHost({
      projects: [
        { projectId: "p-a", projectDisplayName: "svc-a", projectRootPath: repoA, projectKind: "git" },
        { projectId: "p-b", projectDisplayName: "svc-b", projectRootPath: repoB, projectKind: "git" },
        { projectId: "p-c", projectDisplayName: "svc-c", projectRootPath: repoC, projectKind: "git" },
        { projectId: "p-ref", projectDisplayName: "svc-ref", projectRootPath: repoRef, projectKind: "git" },
      ],
    });
    const planningRegistry = new AiSessionPlanningRegistry();
    const routeRegistry = new AssistantRouteRegistry();
    const index = new MultiRepoIndex();
    const hub = new AssistantEventHub();
    const origin = {
      sourceKind: "hermes-assistant" as const,
      hostId: "host-c-local",
      assistantSessionId: "hermes-main-1",
      assistantWorkspaceId: "ws-hermes-chat-1",
      taskKey: "task:c-f1-per-repo-01",
    };

    const { workspaceId } = await provisionAssistantMultiRepo({
      host,
      settings,
      origin,
      repos: [
        { alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/f1-a", role: "write" },
        { alias: "svc-b", projectId: "p-b", repoRoot: repoB, branch: "feat/f1-b", role: "write" },
        { alias: "svc-ref", projectId: "p-ref", repoRoot: repoRef, branch: "feat/f1-ref", role: "reference" },
      ],
      planningRegistry,
      routeRegistry,
      index,
      hub,
    });

    // 1. 绑定两写仓执行者并标记执行完成，但未提交验收证据 -> 拒绝 verified
    const stds = await assistantGetRepoStandards(
      host.paseo,
      { ...origin, workspaceId },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );
    const digA = stds.repos.find((r) => r.alias === "svc-a")!.standards.digest;
    const digB = stds.repos.find((r) => r.alias === "svc-b")!.standards.digest;

    for (const [alias, digest] of [
      ["svc-a", digA],
      ["svc-b", digB],
    ] as const) {
      await assistantManageProject(
        host.paseo,
        settings,
        {
          ...origin,
          workspaceId,
          action: "bind_executor",
          repoAlias: alias,
          expectedStandardsDigest: digest,
          spawn: { provider: "antigravity/gemini-pro" },
        },
        { planningRegistry, routeRegistry, index, assistantEventHub: hub },
      );
      await assistantManageProject(
        host.paseo,
        settings,
        { ...origin, workspaceId, action: "update_progress", repoAlias: alias, executorStatus: "completed" },
        { planningRegistry, routeRegistry, index, assistantEventHub: hub },
      );
    }

    await assert.rejects(
      () =>
        assistantManageProject(
          host.paseo,
          settings,
          { ...origin, workspaceId, action: "update_progress", acceptanceStatus: "verified" },
          { planningRegistry, routeRegistry, index, assistantEventHub: hub },
        ),
      /ACCEPTANCE_EVIDENCE_REQUIRED/,
      "执行完成不得直接冒充验收通过",
    );

    // 2. 仅 svc-a 提交通过证据、svc-b 未提交 -> 必须拒绝 verified（参考仓 svc-ref 无需写仓验收）
    await assistantManageProject(
      host.paseo,
      settings,
      {
        ...origin,
        workspaceId,
        action: "update_progress",
        recordVerification: {
          repoAlias: "svc-a",
          kind: "test",
          status: "passed",
          command: "npm test",
          summary: "svc-a 单测通过",
        },
      },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );
    await assert.rejects(
      () =>
        assistantManageProject(
          host.paseo,
          settings,
          { ...origin, workspaceId, action: "update_progress", acceptanceStatus: "verified" },
          { planningRegistry, routeRegistry, index, assistantEventHub: hub },
        ),
      /ACCEPTANCE_EVIDENCE_REQUIRED/,
      "两写仓仅一仓通过必须拒绝 verified",
    );

    // 3. svc-b 也提交同范围通过证据 -> 两写仓均通过，准许 verified
    const verifiedRes = await assistantManageProject(
      host.paseo,
      settings,
      {
        ...origin,
        workspaceId,
        action: "update_progress",
        recordVerification: {
          repoAlias: "svc-b",
          kind: "test",
          status: "passed",
          command: "npm test",
          summary: "svc-b 单测通过",
        },
        acceptanceStatus: "verified",
      },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );
    assert.equal(verifiedRes.workspace.projectState!.acceptanceStatus, "verified");
    assert.equal(verifiedRes.workspace.projectState!.stage, "verified");

    // 4. 已 verified 后重新出现阻塞 -> 派生阶段与落盘验收状态均必须失效（不得继续显示 verified）
    const metaBeforeBlocker = host.workspaces.get(workspaceId)!.metadata.multiRepo as MultiRepoMeta;
    const derivedWithOpenBlocker = computeDerivedProjectStage(metaBeforeBlocker, {
      ...metaBeforeBlocker.projectState!,
      blockers: [
        {
          id: "blk_new",
          repoAlias: "svc-a",
          summary: "回归发现缺陷",
          severity: "high",
          status: "open",
          createdAt: new Date().toISOString(),
        },
      ],
    });
    assert.equal(derivedWithOpenBlocker, "blocked", "重新出现阻塞后派生阶段不得沿用 verified");

    const blockedRes = await assistantManageProject(
      host.paseo,
      settings,
      {
        ...origin,
        workspaceId,
        action: "update_progress",
        addBlocker: { id: "blk_reopen", repoAlias: "svc-a", summary: "线上回归阻塞", severity: "high" },
      },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );
    assert.equal(blockedRes.workspace.projectState!.stage, "blocked");
    assert.equal(blockedRes.workspace.projectState!.acceptanceStatus, "unverified", "重新阻塞后 acceptanceStatus 必须失效");

    // 解除阻塞并重新验收通过
    await assistantManageProject(
      host.paseo,
      settings,
      {
        ...origin,
        workspaceId,
        action: "update_progress",
        resolveBlockerId: "blk_reopen",
        acceptanceStatus: "verified",
      },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );

    // 5. 证据过期（svc-a 产生新提交，HEAD 变化）-> syncProjectStateWithRepos 必须自动失效 verified 且禁止凭旧证据重新 verified
    const wsMetaForHead = host.workspaces.get(workspaceId)!.metadata.multiRepo as MultiRepoMeta;
    const worktreeA = wsMetaForHead.repos.find((r) => r.alias === "svc-a")!.worktreePath;
    commitFileInRepo(worktreeA, "after-verify.txt", "new change after verify\n", "commit after verify");
    const syncedAfterCommit = await syncProjectStateWithRepos(wsMetaForHead, { workspaceId });
    assert.equal(syncedAfterCommit!.acceptanceStatus, "unverified", "HEAD 变更导致旧证据过期后必须自动失效 verified");
    assert.notEqual(syncedAfterCommit!.stage, "verified");

    // 落盘最新 HEAD 后尝试直接置 verified（未为新 HEAD 补交 svc-a 证据）-> 必须拒绝
    host.workspaces.get(workspaceId)!.metadata.multiRepo = {
      ...wsMetaForHead,
      projectState: syncedAfterCommit,
    };
    await assert.rejects(
      () =>
        assistantManageProject(
          host.paseo,
          settings,
          { ...origin, workspaceId, action: "update_progress", acceptanceStatus: "verified" },
          { planningRegistry, routeRegistry, index, assistantEventHub: hub },
        ),
      /ACCEPTANCE_EVIDENCE_REQUIRED/,
      "旧 HEAD 证据已过期，未重新提交证据不得 verified",
    );

    // 补交 svc-a 新 HEAD 证据后再次 verified
    const reverified = await assistantManageProject(
      host.paseo,
      settings,
      {
        ...origin,
        workspaceId,
        action: "update_progress",
        recordVerification: {
          repoAlias: "svc-a",
          kind: "test",
          status: "passed",
          command: "npm test",
          summary: "新 HEAD 下 svc-a 单测通过",
        },
        acceptanceStatus: "verified",
      },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );
    assert.equal(reverified.workspace.projectState!.stage, "verified");

    // 6. 扩仓（attachRepo 挂载 svc-c）-> 验收状态与开发授权必须同步失效，不得继续显示 verified
    await attachRepo(
      host.paseo as unknown as Parameters<typeof attachRepo>[0],
      {
        workspaceId,
        repo: {
          projectId: "p-c",
          repoRoot: repoC,
          alias: "svc-c",
          baseBranch: "main",
          branch: "feat/f1-c",
        },
        reason: "扩仓验证失效",
      },
      { index },
    );
    const afterExpand = await assistantQueryWorkspace(
      host.paseo,
      { ...origin, workspaceId },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );
    assert.equal(afterExpand.workspace!.projectState!.acceptanceStatus, "unverified", "扩仓后 acceptanceStatus 必须自动失效");
    assert.equal(afterExpand.workspace!.projectState!.stage, "repos_ready_awaiting_dev_auth", "扩仓后阶段须退回待授权，绝不可保持 verified");
  });

  it("F2：不可访问/无真实可读规范仓不可凭空摘要放行；参考仓严禁创建可写执行者或注入写指令", async () => {
    const tmp = await mkTmpDir("c-f2-");
    const repoWrite = createTempGitRepo(tmp, "svc-write", { "AGENTS.md": "# Write Rules\n- npm test\n" });
    const repoRef = createTempGitRepo(tmp, "svc-ref", { "AGENTS.md": "# Ref Rules\n- readonly only\n" });
    const repoBare = createTempGitRepo(tmp, "svc-bare", { "src.txt": "no standard docs\n" });
    const settings: MultiRepoSettings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: path.join(tmp, "ws") };
    const host = createRichHost({
      projects: [
        { projectId: "p-w", projectDisplayName: "svc-write", projectRootPath: repoWrite, projectKind: "git" },
        { projectId: "p-r", projectDisplayName: "svc-ref", projectRootPath: repoRef, projectKind: "git" },
        { projectId: "p-bare", projectDisplayName: "svc-bare", projectRootPath: repoBare, projectKind: "git" },
      ],
    });
    const planningRegistry = new AiSessionPlanningRegistry();
    const routeRegistry = new AssistantRouteRegistry();
    const index = new MultiRepoIndex();
    const hub = new AssistantEventHub();
    const origin = {
      sourceKind: "hermes-assistant" as const,
      hostId: "host-c-local",
      assistantSessionId: "hermes-main-1",
      assistantWorkspaceId: "ws-hermes-chat-1",
      taskKey: "task:c-f2-standards-readonly-01",
    };

    const { workspaceId } = await provisionAssistantMultiRepo({
      host,
      settings,
      origin,
      repos: [
        { alias: "svc-write", projectId: "p-w", repoRoot: repoWrite, branch: "feat/f2-w", role: "write" },
        { alias: "svc-ref", projectId: "p-r", repoRoot: repoRef, branch: "feat/f2-r", role: "reference" },
        { alias: "svc-bare", projectId: "p-bare", repoRoot: repoBare, branch: "feat/f2-b", role: "write" },
      ],
      planningRegistry,
      routeRegistry,
      index,
      hub,
    });

    const emptyDigest = computeRepoStandardsDigest([]);

    // 1. 无任何可读规范文档的仓（svc-bare）：不得标 verified=true，且 bind_executor 不得凭空摘要放行
    const bareStds = await assistantGetRepoStandards(
      host.paseo,
      { ...origin, workspaceId, repoAlias: "svc-bare", expectedDigest: emptyDigest },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );
    assert.equal(bareStds.verified, false, "无真实规范依据时不得返回 verified=true");
    await assert.rejects(
      () =>
        assistantManageProject(
          host.paseo,
          settings,
          {
            ...origin,
            workspaceId,
            action: "bind_executor",
            repoAlias: "svc-bare",
            expectedStandardsDigest: emptyDigest,
            spawn: { provider: "antigravity/gemini-pro" },
          },
          { planningRegistry, routeRegistry, index, assistantEventHub: hub },
        ),
      /STANDARDS_UNVERIFIABLE/,
      "缺少可核规范依据时 bind_executor 必须拒绝以空摘要放行",
    );

    // 2. 规范目录不可访问（移除 svc-write worktree 目录）-> loadRepoStandardsForMember 返回 error，
    // assistantGetRepoStandards 必须 verified=false 且 digestMatched=false，bind_executor 必须拒绝空摘要放行
    const metaNow = host.workspaces.get(workspaceId)!.metadata.multiRepo as MultiRepoMeta;
    const writeRepo = metaNow.repos.find((r) => r.alias === "svc-write")!;
    const backupWriteDir = `${writeRepo.worktreePath}.moved-away`;
    await fsp.rename(writeRepo.worktreePath, backupWriteDir);
    try {
      const brokenLoaded = await loadRepoStandardsForMember(writeRepo);
      assert.equal(brokenLoaded.snapshot.status, "error");
      const brokenStds = await assistantGetRepoStandards(
        host.paseo,
        { ...origin, workspaceId, repoAlias: "svc-write", expectedDigest: emptyDigest },
        { planningRegistry, routeRegistry, index, assistantEventHub: hub },
      );
      assert.equal(brokenStds.verified, false, "不可访问目录绝不可返回 verified=true");
      assert.equal(brokenStds.repos[0]!.digestMatched, false, "不可访问目录绝不可因空摘要匹配返回 digestMatched=true");

      await assert.rejects(
        () =>
          assistantManageProject(
            host.paseo,
            settings,
            {
              ...origin,
              workspaceId,
              action: "bind_executor",
              repoAlias: "svc-write",
              expectedStandardsDigest: emptyDigest,
              spawn: { provider: "antigravity/gemini-pro" },
            },
            { planningRegistry, routeRegistry, index, assistantEventHub: hub },
          ),
        /STANDARDS_UNVERIFIABLE/,
        "规范目录不可访问时禁止凭空摘要放行派发",
      );
    } finally {
      await fsp.rename(backupWriteDir, writeRepo.worktreePath);
    }

    // 3. 参考仓 svc-ref：默认拒绝 bind_executor；显式 allowReferenceReadonly=true 也绝不可创建可写 service-worker
    const refStds = await assistantGetRepoStandards(
      host.paseo,
      { ...origin, workspaceId, repoAlias: "svc-ref" },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );
    assert.equal(refStds.verified, true);
    const refDigest = refStds.repos[0]!.standards.digest;

    await assert.rejects(
      () =>
        assistantManageProject(
          host.paseo,
          settings,
          {
            ...origin,
            workspaceId,
            action: "bind_executor",
            repoAlias: "svc-ref",
            expectedStandardsDigest: refDigest,
            spawn: { provider: "antigravity/gemini-pro" },
          },
          { planningRegistry, routeRegistry, index, assistantEventHub: hub },
        ),
      /REFERENCE_REPO_READONLY/,
    );

    // R12 收紧：显式 allowReferenceReadonly=true 传写模式（full-access）必须直接拒绝，不创建任何会话
    await assert.rejects(
      () =>
        assistantManageProject(
          host.paseo,
          settings,
          {
            ...origin,
            workspaceId,
            action: "bind_executor",
            repoAlias: "svc-ref",
            expectedStandardsDigest: refDigest,
            allowReferenceReadonly: true,
            spawn: { provider: "antigravity/gemini-pro", modeId: "full-access" },
          },
          { planningRegistry, routeRegistry, index, assistantEventHub: hub },
        ),
      /REFERENCE_REPO_READONLY_MODE_FORBIDDEN/,
    );

    const refBound = await assistantManageProject(
      host.paseo,
      settings,
      {
        ...origin,
        workspaceId,
        action: "bind_executor",
        repoAlias: "svc-ref",
        expectedStandardsDigest: refDigest,
        allowReferenceReadonly: true,
        spawn: { provider: "antigravity/gemini-pro", title: "只读调研参考仓" },
      },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );
    assert.equal(refBound.boundExecutor!.role, "reference-readonly", "参考仓只读绑定不得创建普通可写 service-worker");
    const spawnedRefAgent = host.agents.get(refBound.boundExecutor!.agentId)!;
    assert.equal(spawnedRefAgent.modeId, "plan", "R12 收紧断言：参考仓只读绑定必须锁定宿主声明的经核验只读模式（plan），不得留空或透传写模式");
    assert.equal(spawnedRefAgent.metadata.multiRepoRole, "reference-readonly");
    assert.equal(spawnedRefAgent.metadata.multiRepoReadonly, true);
    assert.equal(spawnedRefAgent.metadata.multiRepoReadonlyModeId, "plan");
    assert.equal(spawnedRefAgent.labels["paseo.multi-repo.role"], "reference-readonly");

    // 4. agent-bridge agent.open.before：参考仓会话（无论是 reference-readonly 还是误标 service-worker / cwd 落参考仓）绝不注入写指令或 TARGET_CWD
    const openBefore = createAgentOpenBeforeHandler(index);
    const refRepoBinding = metaNow.repos.find((r) => r.alias === "svc-ref")!;
    const reqForRef: PluginSessionOpenRequest = {
      agentId: spawnedRefAgent.id,
      workspaceId,
      cwd: refRepoBinding.worktreePath,
      provider: "antigravity/gemini-pro",
      metadata: { ...spawnedRefAgent.metadata },
      labels: { ...spawnedRefAgent.labels },
      env: { PASEO_MULTI_REPO_TARGET_CWD: refRepoBinding.worktreePath },
      tools: [],
      mcpServers: {},
    } as unknown as PluginSessionOpenRequest;
    const openedRef = await openBefore(reqForRef, host.paseo as unknown as Parameters<typeof openBefore>[1]);
    assert.ok(openedRef, "参考仓 open.before 应返回受控只读配置");
    const injectedText = (openedRef.appendSystemPrompt ?? []).join("\n");
    assert.doesNotMatch(injectedText, /允许写入范围/, "参考仓严禁注入允许写入指令");
    assert.match(injectedText, /只读参考仓|严禁修改/, "参考仓必须注入明确只读禁写约束");
    assert.equal(openedRef.env?.PASEO_MULTI_REPO_TARGET_CWD, undefined, "参考仓必须剥离 PASEO_MULTI_REPO_TARGET_CWD");
    assert.equal(openedRef.env?.PASEO_MULTI_REPO_ROLE, "reference-readonly");
    assert.equal(openedRef.env?.PASEO_MULTI_REPO_READONLY, "1");

    // 即使有人强行把 cwd 落在参考仓且伪造 service-worker 标记，也必须锁定只读禁写
    const forgedRefReq: PluginSessionOpenRequest = {
      agentId: "agt-forged-ref",
      workspaceId,
      cwd: refRepoBinding.worktreePath,
      provider: "antigravity/gemini-pro",
      metadata: { multiRepoRole: "service-worker", multiRepoRepoAlias: "svc-ref" },
      labels: { "paseo.multi-repo.role": "service-worker", "paseo.multi-repo.repo-alias": "svc-ref" },
      env: { PASEO_MULTI_REPO_TARGET_CWD: refRepoBinding.worktreePath },
      tools: [],
      mcpServers: {},
    } as unknown as PluginSessionOpenRequest;
    const openedForgedRef = await openBefore(forgedRefReq, host.paseo as unknown as Parameters<typeof openBefore>[1]);
    assert.ok(openedForgedRef);
    assert.doesNotMatch((openedForgedRef.appendSystemPrompt ?? []).join("\n"), /允许写入范围/);
    assert.equal(openedForgedRef.env?.PASEO_MULTI_REPO_TARGET_CWD, undefined);
    assert.equal(openedForgedRef.env?.PASEO_MULTI_REPO_ROLE, "reference-readonly");
  });

  it("F3-①：四路路由（普通咨询不建区 / 明确单仓独立工作树 / 跨仓或不确定建空多仓先确认 / 续办按来源+taskKey复用不按标题且不扩权）+ 禁关键词直写 + 非助理/原链不受影响", async () => {
    const tmp = await mkTmpDir("c-f3-routes-");
    const repoSingle = createTempGitRepo(tmp, "svc-single", { "AGENTS.md": "# Single\n" });
    const repoMulti = createTempGitRepo(tmp, "svc-multi", { "AGENTS.md": "# Multi\n" });
    const settings: MultiRepoSettings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: path.join(tmp, "ws") };
    const host = createRichHost({
      projects: [
        { projectId: "p-single", projectDisplayName: "svc-single", projectRootPath: repoSingle, projectKind: "git" },
        { projectId: "p-multi", projectDisplayName: "svc-multi", projectRootPath: repoMulti, projectKind: "git" },
      ],
    });
    const planningRegistry = new AiSessionPlanningRegistry();
    const routeRegistry = new AssistantRouteRegistry();
    const index = new MultiRepoIndex();
    const hub = new AssistantEventHub();
    const routeFn = (assistantRouteModule as Record<string, unknown>).assistantRouteTask as
      | ((paseo: unknown, settings: MultiRepoSettings, input: unknown, deps: unknown) => Promise<Record<string, unknown>>)
      | undefined;

    assert.equal(typeof routeFn, "function", "插件服务端必须导出结构化四路路由入口 assistantRouteTask");

    // 路 1：普通咨询（即使包含大量写仓/开工关键词，绝不建区、绝不建 worktree、绝不派工）
    const consultRes = await routeFn!(
      host.paseo,
      settings,
      {
        routeIntent: "consultation",
        requirementText: "立刻帮我修改 svc-single 代码、创建分支并直接上线部署",
        origin: {
          sourceKind: "hermes-assistant",
          hostId: "host-c-local",
          assistantSessionId: "hermes-main-1",
          assistantWorkspaceId: "ws-hermes-chat-1",
          taskKey: "task:consult-01",
        },
      },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );
    assert.equal(consultRes.routeKind, "consultation");
    assert.equal(consultRes.workspaceCreated, false);
    assert.equal(host.createdWorkspaces.length, 0, "普通咨询严禁创建任何工作区");
    assert.equal(host.createdAgents.length, 0, "普通咨询严禁启动任何执行者或规划会话");

    // 路 2：明确单仓（显式结构化 single_repo + 已注册 projectId -> 独立单仓工作树，不挪动助理聊天区，不自动开工）
    const singleRes = await routeFn!(
      host.paseo,
      settings,
      {
        routeIntent: "single_repo",
        singleRepoProjectId: "p-single",
        branch: "feat/single-fix",
        baseBranch: "main",
        title: "修复单仓超时重试",
        requirementText: "只改 svc-single 的超时配置",
        origin: {
          sourceKind: "hermes-assistant",
          hostId: "host-c-local",
          assistantSessionId: "hermes-main-1",
          assistantWorkspaceId: "ws-hermes-chat-1",
          taskKey: "task:single-01",
        },
      },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );
    assert.equal(singleRes.routeKind, "single_repo");
    assert.equal(singleRes.workspaceCreated, true);
    assert.notEqual(singleRes.workspaceId, "ws-hermes-chat-1", "单仓工作树必须独立于助理聊天工作区");
    assert.equal(host.createdWorkspaces.length, 1);
    assert.equal(host.createdWorkspaces[0]!.projectId, "p-single");
    assert.equal(host.createdWorkspaces[0]!.metadata["paseo.assistantRoute.routeKind"], "single_repo");
    assert.equal(host.createdAgents.length, 0, "单仓建工作树不等于授权开工，未授权不得直接派发写执行者");

    // 路 4a：单仓续办（同来源 + 同 taskKey 复用，绝不重复建区；同标题不同 taskKey 不合并）
    const singleContinue = await routeFn!(
      host.paseo,
      settings,
      {
        routeIntent: "continuation",
        title: "改了新标题也必须按 taskKey 复用",
        requirementText: "继续推进刚才的单仓任务",
        origin: {
          sourceKind: "hermes-assistant",
          hostId: "host-c-local",
          assistantSessionId: "hermes-main-1",
          assistantWorkspaceId: "ws-hermes-chat-1",
          taskKey: "task:single-01",
        },
      },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );
    assert.equal(singleContinue.status, "reused");
    assert.equal(singleContinue.workspaceId, singleRes.workspaceId);
    assert.equal(host.createdWorkspaces.length, 1, "同 taskKey 续办不得重复建区");

    // 路 3：跨仓或不确定（建独立空多仓、按需动态匹配，先出候选确认才挂载，默认 assistant_led 轻主控）
    const multiRes = await routeFn!(
      host.paseo,
      settings,
      {
        routeIntent: "uncertain",
        title: "同名需求测试",
        requirementText: "不确定涉及几个仓，需要分析订单与支付联动",
        origin: {
          sourceKind: "hermes-assistant",
          hostId: "host-c-local",
          assistantSessionId: "hermes-main-1",
          assistantWorkspaceId: "ws-hermes-chat-1",
          taskKey: "task:multi-01",
        },
      },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );
    assert.equal(multiRes.routeKind, "multi_repo");
    assert.equal(multiRes.workspaceCreated, true);
    const multiWs = multiRes.workspace as { planningPhase: string; repoCount: number; ledMode?: string; requiresUserConfirmation: boolean };
    assert.equal(multiWs.planningPhase, "planning");
    assert.equal(multiWs.repoCount, 0, "未确认前必须为空多仓，不得提前挂载");
    assert.equal(multiWs.ledMode, "assistant_led", "默认保持原 Hermes 轻主控");
    assert.equal(multiWs.requiresUserConfirmation, true);

    // 路 4b：同标题但不同 taskKey 不得误合并；同来源 + 同 taskKey 才复用
    const diffTaskSameTitle = await routeFn!(
      host.paseo,
      settings,
      {
        routeIntent: "multi_repo",
        title: "同名需求测试",
        requirementText: "另一个同名但独立的新需求",
        ledMode: "project_led",
        origin: {
          sourceKind: "hermes-assistant",
          hostId: "host-c-local",
          assistantSessionId: "hermes-main-1",
          assistantWorkspaceId: "ws-hermes-chat-1",
          taskKey: "task:multi-02",
        },
      },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );
    assert.notEqual(diffTaskSameTitle.workspaceId, multiRes.workspaceId, "严禁按标题合并不同 taskKey 的任务");
    assert.equal((diffTaskSameTitle.workspace as { ledMode?: string }).ledMode, "project_led", "独立 LED 仅显式要求时开启");

    const multiContinue = await routeFn!(
      host.paseo,
      settings,
      {
        routeIntent: "continuation",
        title: "完全不同的续办标题",
        requirementText: "继续跟进原 multi-01 任务",
        origin: {
          sourceKind: "hermes-assistant",
          hostId: "host-c-local",
          assistantSessionId: "hermes-main-1",
          assistantWorkspaceId: "ws-hermes-chat-1",
          taskKey: "task:multi-01",
        },
      },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );
    assert.equal(multiContinue.status, "reused");
    assert.equal(multiContinue.workspaceId, multiRes.workspaceId, "续办按稳定来源+taskKey复用");

    // 非助理普通工作区完全不受影响（open.before 返回 undefined）
    const openBefore = createAgentOpenBeforeHandler(index);
    const nonAssistantOpen = await openBefore(
      {
        agentId: "plain-user-agent-1",
        workspaceId: "ws-plain-single-1",
        cwd: "/tmp/plain-single-1",
        provider: "antigravity/gemini-pro",
        metadata: {},
        labels: {},
        env: {},
        tools: [],
        mcpServers: {},
      } as unknown as PluginSessionOpenRequest,
      host.paseo as unknown as Parameters<typeof openBefore>[1],
    );
    assert.equal(nonAssistantOpen, undefined, "非助理普通单仓工作区不受多仓插件干扰");
  });

  it("F3-②：执行者真实任务投递与开工（spawn 传 prompt / 复用调 send）+ 异常与重连幂等防重发 + 真实 SDK observePluginRpc & lifecycle hook 回传仅达原会话并被消费确认", async () => {
    const tmp = await mkTmpDir("c-f3-delivery-");
    const repoA = createTempGitRepo(tmp, "svc-exec-a", { "AGENTS.md": "# Exec A\n- npm test\n" });
    const repoB = createTempGitRepo(tmp, "svc-exec-b", { "AGENTS.md": "# Exec B\n- npm test\n" });
    const settings: MultiRepoSettings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: path.join(tmp, "ws") };
    const host = createRichHost({
      projects: [
        { projectId: "p-ea", projectDisplayName: "svc-exec-a", projectRootPath: repoA, projectKind: "git" },
        { projectId: "p-eb", projectDisplayName: "svc-exec-b", projectRootPath: repoB, projectKind: "git" },
      ],
    });
    const planningRegistry = new AiSessionPlanningRegistry();
    const routeRegistry = new AssistantRouteRegistry();
    const index = new MultiRepoIndex();
    const hub = new AssistantEventHub();
    const origin = {
      sourceKind: "hermes-assistant" as const,
      hostId: "host-c-local",
      assistantSessionId: "hermes-main-1",
      assistantWorkspaceId: "ws-hermes-chat-1",
      taskKey: "task:c-f3-exec-01",
    };

    const { workspaceId } = await provisionAssistantMultiRepo({
      host,
      settings,
      origin,
      repos: [
        { alias: "svc-exec-a", projectId: "p-ea", repoRoot: repoA, branch: "feat/exec-a", role: "write" },
        { alias: "svc-exec-b", projectId: "p-eb", repoRoot: repoB, branch: "feat/exec-b", role: "write" },
      ],
      planningRegistry,
      routeRegistry,
      index,
      hub,
    });

    const stds = await assistantGetRepoStandards(
      host.paseo,
      { ...origin, workspaceId },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );
    const digA = stds.repos.find((r) => r.alias === "svc-exec-a")!.standards.digest;
    const digB = stds.repos.find((r) => r.alias === "svc-exec-b")!.standards.digest;

    // 1. spawn + taskPrompt：必须把真实任务指令与 clientMessageId/idempotencyKey 传入 agents.create 并推进到 running
    const secretMarker = "SECRET_TASK_BODY_DO_NOT_ECHO_991";
    const dispatchA = await assistantManageProject(
      host.paseo,
      settings,
      {
        ...origin,
        workspaceId,
        action: "bind_executor",
        repoAlias: "svc-exec-a",
        expectedStandardsDigest: digA,
        taskPrompt: `实现订单超时逻辑并运行单测 (${secretMarker})`,
        taskDispatchId: "disp-a-001",
        spawn: { provider: "antigravity/gemini-pro", title: "执行者 svc-exec-a" },
      },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );
    assert.equal(dispatchA.boundExecutor!.status, "running", "传入 taskPrompt 后执行者应真实开工进入 running");
    assert.equal(dispatchA.boundExecutor!.taskDelivery?.status, "dispatched");
    assert.equal(dispatchA.boundExecutor!.taskDelivery?.dispatchId, "disp-a-001");
    assert.equal(dispatchA.boundExecutor!.taskDelivery?.deliveryChannel, "create_prompt");
    const agentA = host.agents.get(dispatchA.boundExecutor!.agentId)!;
    assert.ok(agentA.createdPrompt?.includes(secretMarker), "真实 SDK agents.create 必须收到任务 prompt");
    assert.equal(agentA.createdClientMessageId, "disp-a-001");
    assert.equal(agentA.createdIdempotencyKey, "disp-a-001");
    // 安全校验：对外快照/事件严禁回显任务明文
    assert.ok(!JSON.stringify(dispatchA).includes(secretMarker), "返回与事件不得回显 taskPrompt 明文");

    // 2. 异常/重连重复派发同一 taskDispatchId -> 必须幂等短路，0 重复创建、0 重复发送
    const agentCountBeforeRetry = host.createdAgents.length;
    const retryA = await assistantManageProject(
      host.paseo,
      settings,
      {
        ...origin,
        workspaceId,
        action: "bind_executor",
        repoAlias: "svc-exec-a",
        expectedStandardsDigest: digA,
        taskPrompt: `实现订单超时逻辑并运行单测 (${secretMarker})`,
        taskDispatchId: "disp-a-001",
        spawn: { provider: "antigravity/gemini-pro", title: "执行者 svc-exec-a" },
      },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );
    assert.equal(host.createdAgents.length, agentCountBeforeRetry, "重连/重复派发严禁重复创建执行者");
    assert.equal(retryA.boundExecutor!.agentId, agentA.id);
    assert.equal(agentA.sentPrompts.length, 0, "已通过 create 派发的任务重复调用不得重复 send");

    // 3. 绑定既有执行者 + send 超时（实际已写入时间线）-> 记 delivery_unknown，重连再调先对账 timeline.refetch 绝不重复 send
    const worktreeB = (host.workspaces.get(workspaceId)!.metadata.multiRepo as MultiRepoMeta).repos.find(
      (r) => r.alias === "svc-exec-b",
    )!.worktreePath;
    const preCreatedB = await host.paseo.agents!.create!({
      workspaceId,
      cwd: worktreeB,
      config: { provider: "antigravity/gemini-pro" },
      title: "既有执行者 B",
      metadata: { multiRepoRole: "service-worker", multiRepoRepoAlias: "svc-exec-b" },
      labels: { "paseo.multi-repo.role": "service-worker", "paseo.multi-repo.repo-alias": "svc-exec-b" },
    });
    host.setSendMode("timeout_written");
    const firstSendB = await assistantManageProject(
      host.paseo,
      settings,
      {
        ...origin,
        workspaceId,
        action: "bind_executor",
        repoAlias: "svc-exec-b",
        expectedStandardsDigest: digB,
        executorAgentId: preCreatedB.id,
        taskPrompt: "实现支付回调并跑单测",
        taskDispatchId: "disp-b-001",
      },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );
    const agentB = host.agents.get(preCreatedB.id)!;
    assert.equal(agentB.sentPrompts.length, 1, "首次 send 触发一次真实发送");
    assert.equal(firstSendB.boundExecutor!.taskDelivery?.status, "delivery_unknown", "发送超时回执未知应落账 delivery_unknown");

    // 恢复正常后重连重发同一 taskDispatchId -> 先查 timeline.refetch 证实 clientMessageId 已落入，转 dispatched 且绝不二次 send！
    host.setSendMode("ok");
    const reconciledB = await assistantManageProject(
      host.paseo,
      settings,
      {
        ...origin,
        workspaceId,
        action: "bind_executor",
        repoAlias: "svc-exec-b",
        expectedStandardsDigest: digB,
        executorAgentId: preCreatedB.id,
        taskPrompt: "实现支付回调并跑单测",
        taskDispatchId: "disp-b-001",
      },
      { planningRegistry, routeRegistry, index, assistantEventHub: hub },
    );
    assert.equal(agentB.sentPrompts.length, 1, "异常恢复重连对账证实已落入时间线后，严禁重复开工/二次 send");
    assert.equal(reconciledB.boundExecutor!.taskDelivery?.status, "dispatched");
    assert.equal(reconciledB.boundExecutor!.status, "running");

    // 4. 真实插件 register() 的 agent.turn.after 生命周期钩子 + 真实 loopback WS + 真实 paseo-rpc-client@0.22.4 observePluginRpc：
    // 验证执行者完工事件仅回传给原会话 hermes-main-1（不泄漏到 hermes-main-2），且离线事件源断线重连不重放重复事件并完成 ack 消费！
    const registeredHandlers = new Map<string, (input: unknown, ctx: Record<string, unknown>) => Promise<unknown> | unknown>();
    const registeredHooks = new Map<string, Array<(payload: unknown, ctx: { paseo: unknown }) => Promise<unknown>>>();
    const fakeServer = {
      registerSettings: () => ({
        read: async () => ({ status: "ready", values: settings }),
        subscribe: () => () => {},
      }),
      handle: (contract: { name: string }, handler: (input: unknown, ctx: Record<string, unknown>) => Promise<unknown> | unknown) => {
        registeredHandlers.set(contract.name, handler);
      },
      notifications: {
        notify: async () => ({ delivered: false }),
      },
      addHook: (name: string, fn: (payload: unknown, ctx: { paseo: unknown }) => Promise<unknown>) => {
        const list = registeredHooks.get(name) ?? [];
        list.push(fn);
        registeredHooks.set(name, list);
        return () => {
          registeredHooks.delete(name);
        };
      },
    };
    const bridgeDir = path.join(tmp, "c-f3-bridge");
    const paseoHome = path.join(tmp, "paseo-home");
    await fsp.mkdir(bridgeDir, { recursive: true });
    await fsp.mkdir(paseoHome, { recursive: true });
    const prevBridgeEnv = process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR;
    process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR = bridgeDir;
    const disposePlugin = registerPlugin(fakeServer as unknown as PluginServerContext);
    const watchHandler = registeredHandlers.get(assistantWatchEventsSubscription.name);
    assert.ok(watchHandler, "插件必须注册 multi_repo.assistant_watch_events 订阅处理器");

    // 起一个私有回环 WS 服务端，严格对齐 paseo-rpc-client@0.22.4 帧协议，直接驱动插件真实注册的 watchHandler（无外网）
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const addr = wss.address();
    assert.ok(addr && typeof addr === "object");
    await fsp.writeFile(
      path.join(paseoHome, "config.json"),
      JSON.stringify({ daemon: { listen: `127.0.0.1:${addr.port}` } }),
      "utf8",
    );

    const activeSubs = new Map<string, AbortController>();
    const activeClients = new Set<LocalWsClient>();
    let subscribeCalls = 0;
    const seenSinceSeqs: number[] = [];
    const releasedSubIds: string[] = [];
    let firstDisconnectTriggered = false;
    let lastPushedOnFirstSub: unknown = null;
    let triggerHookOnSecondSub: (() => void) | null = null;
    const secondSubReady = new Promise<void>((resolve) => {
      triggerHookOnSecondSub = resolve;
    });

    wss.on("connection", (ws: LocalWsClient) => {
      activeClients.add(ws);
      ws.on("close", () => activeClients.delete(ws));
      const sendSession = (message: Record<string, unknown>) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: "session", message }));
        }
      };
      ws.on("message", (raw: WsRawData) => {
        const text = typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(text) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.type === "hello") {
          sendSession({
            type: "status",
            payload: {
              status: "server_info",
              protocolVersion: 1,
              serverId: "host-c-local",
              features: { ownedSubscriptions: true, pluginSubscriptions: true },
            },
          });
          return;
        }
        if (msg.type !== "session" || !msg.message || typeof msg.message !== "object") return;
        const inner = msg.message as Record<string, unknown>;
        if (inner.type === "plugin.rpc.subscribe.request") {
          subscribeCalls += 1;
          const mySubCall = subscribeCalls;
          const subId = `sub-c-f3-${mySubCall}`;
          const inputObj = (inner.input ?? {}) as Record<string, unknown>;
          seenSinceSeqs.push(typeof inputObj.sinceSeq === "number" ? inputObj.sinceSeq : 0);
          sendSession({
            type: "plugin.rpc.subscribe.response",
            payload: { requestId: inner.requestId, subscriptionId: subId },
          });
          const ac = new AbortController();
          activeSubs.set(subId, ac);
          ws.on("close", () => {
            ac.abort();
            activeSubs.delete(subId);
          });
          // 故意在重连时重复回放一条旧事件再接真实 handler，验证客户端按 eventId/(workspaceId,seq) 严格去重
          if (mySubCall === 2 && lastPushedOnFirstSub) {
            sendSession({ type: "plugin.rpc.event", payload: { subscriptionId: subId, event: lastPushedOnFirstSub } });
          }
          void Promise.resolve(
            watchHandler(inputObj, {
              paseo: host.paseo,
              signal: ac.signal,
              async push(event: unknown) {
                if (mySubCall === 1) {
                  lastPushedOnFirstSub = event;
                }
                sendSession({ type: "plugin.rpc.event", payload: { subscriptionId: subId, event } });
                if (mySubCall === 1 && !firstDisconnectTriggered) {
                  firstDisconnectTriggered = true;
                  setTimeout(() => {
                    if (ws.readyState === ws.OPEN) ws.terminate();
                  }, 60);
                }
              },
            }),
          ).catch((err) => {
            sendSession({
              type: "plugin.rpc.closed",
              payload: { subscriptionId: subId, error: err instanceof Error ? err.message : String(err) },
            });
          });
          if (mySubCall === 2) {
            setTimeout(() => triggerHookOnSecondSub?.(), 40);
          }
          return;
        }
        if (inner.type === "subscription.release.request") {
          const subId = String(inner.subscriptionId ?? "");
          releasedSubIds.push(subId);
          activeSubs.get(subId)?.abort();
          activeSubs.delete(subId);
          sendSession({
            type: "subscription.release.response",
            payload: { requestId: inner.requestId, subscriptionId: subId },
          });
        }
      });
    });

    try {
      const watchViaDaemonRpc = await loadWatchViaDaemonRpc();
      const watchAbort = new AbortController();
      const watchPromise = watchViaDaemonRpc(
        paseoHome,
        {
          ...origin,
          workspaceId,
          sinceSeq: 0,
        },
        {
          timeoutMs: 4000,
          reconnectBaseDelayMs: 40,
          reconnectMaxDelayMs: 120,
          signal: watchAbort.signal,
          onEvent(evt: { kind?: string; payload?: Record<string, unknown> }) {
            if (evt?.kind === "executor_updated" && evt?.payload?.turnId === "turn-c-001") {
              setTimeout(() => watchAbort.abort(), 30);
            }
          },
        },
      );

      // 等待首次连接回放完断开并完成真实重连续订后，触发插件注册的 agent.turn.after 钩子
      await Promise.race([
        secondSubReady,
        new Promise<void>((resolve) => setTimeout(resolve, 2000)),
      ]);
      const turnAfterHooks = registeredHooks.get("agent.turn.after") ?? [];
      assert.ok(turnAfterHooks.length >= 1, "插件必须注册 agent.turn.after 钩子");
      for (const hookFn of turnAfterHooks) {
        await hookFn(
          {
            agent: { id: agentA.id, workspaceId },
            turnId: "turn-c-001",
            outcome: { kind: "completed" },
          },
          { paseo: host.paseo },
        );
      }

      const watchedEvents = await watchPromise;
      assert.ok(subscribeCalls >= 2, "必须发生真实断线重连续订");
      assert.ok(seenSinceSeqs[1]! > 0, "重连续订必须自动推进 sinceSeq");
      assert.ok(watchedEvents.length >= 2, "真实 SDK observePluginRpc 必须收到初始回放与断线后实时增量事件");
      assert.ok(
        watchedEvents.some((e) => e.kind === "executor_updated"),
        "agent.turn.after 触发的 executor_updated 必须经真实 SDK observePluginRpc 实时送达原会话订阅者",
      );
      // 去重断言：断线重连后事件 ID 无重复
      const ids = watchedEvents.map((e) => e.eventId);
      assert.equal(new Set(ids).size, ids.length, "断线重连增量回放不得出现重复事件");
      assert.ok(releasedSubIds.length >= 1, "订阅退出时必须通过真实协议释放订阅句柄");

      // 状态只回原会话 hermes-main-1，绝不污染 hermes-main-2 或非助理会话
      const originTimeline = host.agents.get("hermes-main-1")!.timeline;
      const otherAssistantTimeline = host.agents.get("hermes-main-2")!.timeline;
      const plainTimeline = host.agents.get("plain-user-agent-1")!.timeline;
      assert.ok(
        originTimeline.some(
          (entry) =>
            (entry.item as Record<string, unknown>)?.type === "plugin" &&
            ((entry.item as Record<string, unknown>)?.data as Record<string, unknown>)?.kind === "executor_updated",
        ),
        "执行者状态变更事件必须回传至原会话 hermes-main-1 时间线",
      );
      assert.equal(otherAssistantTimeline.length, 0, "状态事件严禁串流到其他助理会话 hermes-main-2");
      assert.equal(plainTimeline.length, 0, "非助理会话严禁收到助理项目事件");

      // 显式通过 sync_events 消费并 ACK，验证 assistantConsumed 状态推进
      const synced = await assistantManageProject(
        host.paseo,
        settings,
        {
          ...origin,
          workspaceId,
          action: "sync_events",
          sinceSeq: 0,
          reconcileDelivery: true,
        },
        { planningRegistry, routeRegistry, index, assistantEventHub: hub },
      );
      const maxSeq = synced.workspace.eventSummary!.lastSeq;
      assert.ok(maxSeq >= 1);
      const acked = await assistantManageProject(
        host.paseo,
        settings,
        {
          ...origin,
          workspaceId,
          action: "sync_events",
          sinceSeq: maxSeq,
          ackSeq: maxSeq,
          reconcileDelivery: false,
        },
        { planningRegistry, routeRegistry, index, assistantEventHub: hub },
      );
      assert.equal(acked.workspace.eventSummary!.ackSeq, maxSeq);
      assert.equal(acked.workspace.eventSummary!.unackedCount, 0);
      assert.equal(acked.workspace.eventSummary!.assistantConsumedCount, acked.workspace.eventSummary!.lastSeq);
    } finally {
      for (const ac of activeSubs.values()) ac.abort();
      activeSubs.clear();
      for (const c of activeClients) {
        try {
          c.terminate();
        } catch {}
      }
      disposePlugin();
      if (prevBridgeEnv === undefined) delete process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR;
      else process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR = prevBridgeEnv;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 500);
        t.unref?.();
        wss.close(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  });

  it("R09/R10/Q01：双屏障并发单仓防双建、SDK workspaceDirectory/directory 区分、跨单多仓冲突拒绝且回落不自等", async () => {
    const tmp = await mkTmpDir("c-r09-r10-q01-");
    const repoA = createTempGitRepo(tmp, "svc-r09-a", { "AGENTS.md": "# R09 A\n" });
    const settings: MultiRepoSettings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: path.join(tmp, "ws") };
    const host = createRichHost({
      projects: [{ projectId: "p-r09-a", projectDisplayName: "svc-r09-a", projectRootPath: repoA, projectKind: "git" }],
    });
    const planningRegistry = new AiSessionPlanningRegistry();
    const routeRegistry = new AssistantRouteRegistry();
    const index = new MultiRepoIndex();
    const hub = new AssistantEventHub();
    const baseOrigin = {
      sourceKind: "hermes-assistant" as const,
      hostId: "host-c-local",
      assistantSessionId: "hermes-main-1",
      assistantWorkspaceId: "ws-hermes-chat-1",
    };
    const deps = { planningRegistry, routeRegistry, index, assistantEventHub: hub };

    // 1. R09 + R10：双屏障并发单仓同 taskKey，只查建一次，列表无 directory 仍能重试与续办
    let listCalls = 0;
    let createCalls = 0;
    let releaseFirstCreate!: () => void;
    const firstCreateEntered = new Promise<void>((r) => {
      releaseFirstCreate = r;
    });
    let allowFirstCreateFinish!: () => void;
    const firstCreateGate = new Promise<void>((r) => {
      allowFirstCreateFinish = r;
    });
    const rawList = host.paseo.workspaces.list!.bind(host.paseo.workspaces);
    const rawCreate = host.paseo.workspaces.create!.bind(host.paseo.workspaces);
    const racePaseo = {
      ...host.paseo,
      workspaces: {
        ...host.paseo.workspaces,
        async list() {
          listCalls += 1;
          return rawList();
        },
        async create(opts: Parameters<NonNullable<AiSessionPlanningPaseoApi["workspaces"]["create"]>>[0]) {
          createCalls += 1;
          if (createCalls === 1) {
            releaseFirstCreate();
            await firstCreateGate;
          }
          return rawCreate(opts);
        },
      },
    } as unknown as AiSessionPlanningPaseoApi;

    const raceInput = {
      routeIntent: "single_repo" as const,
      singleRepoProjectId: "p-r09-a",
      branch: "feat/r09-race",
      baseBranch: "main",
      title: "并发单仓测试",
      requirementText: "同 taskKey 并发建单仓",
      origin: { ...baseOrigin, taskKey: "task:r09-race" },
    };
    const p1 = assistantRouteModule.assistantRouteTask(racePaseo, settings, raceInput, deps);
    await firstCreateEntered;
    const p2 = assistantRouteModule.assistantRouteTask(racePaseo, settings, raceInput, deps);
    // 让第二个请求完成来源核验并进入 inFlightSingleRepo 排队
    await new Promise((r) => setTimeout(r, 20));
    allowFirstCreateFinish();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(createCalls, 1, "同 taskKey 并发单仓必须仅创建 1 个工作区");
    assert.equal(r1.workspaceId, r2.workspaceId, "双并发请求必须返回同一工作区 ID");
    assert.equal(r1.status, "created");
    assert.equal(r2.status, "reused");
    assert.equal(r2.workspaceCreated, false);
    assert.ok(listCalls >= 1);
    assert.ok(r1.singleRepo?.directory && r1.singleRepo.directory.length > 0);
    assert.equal(r2.singleRepo?.directory, r1.singleRepo.directory);

    // 单仓重试与续办均走真实 SDK workspaceDirectory 列表描述符，目录不得为空
    const retrySingle = await assistantRouteModule.assistantRouteTask(host.paseo, settings, raceInput, deps);
    assert.equal(retrySingle.status, "reused");
    assert.equal(retrySingle.singleRepo?.directory, r1.singleRepo!.directory);
    const contSingle = await assistantRouteModule.assistantRouteTask(
      host.paseo,
      settings,
      {
        routeIntent: "continuation" as const,
        title: "续办单仓改标题",
        requirementText: "续办单仓",
        origin: { ...baseOrigin, taskKey: "task:r09-race" },
      },
      deps,
    );
    assert.equal(contSingle.status, "reused");
    assert.equal(contSingle.singleRepo?.directory, r1.singleRepo!.directory);

    // 2. R10 负例：list 缺少 workspaceDirectory（即使误带 directory）或 create 句柄缺少 directory（即使误带 workspaceDirectory）均显式拒绝
    const badListPaseo = {
      ...host.paseo,
      workspaces: {
        ...host.paseo.workspaces,
        async list() {
          return {
            entries: Array.from(host.workspaces.values()).map((ws) => ({
              id: ws.id,
              directory: ws.directory,
              status: ws.status ?? "ready",
              metadata: ws.metadata,
            })),
            pageInfo: { hasMore: false, nextCursor: null },
          };
        },
      },
    } as unknown as AiSessionPlanningPaseoApi;
    await assert.rejects(
      () =>
        assistantRouteModule.assistantRouteTask(
          badListPaseo,
          settings,
          {
            routeIntent: "continuation" as const,
            requirementText: "测试缺 workspaceDirectory",
            origin: { ...baseOrigin, taskKey: "task:r09-race" },
          },
          deps,
        ),
      /ASSISTANT_ROUTE_DIRECTORY_MISSING/,
    );

    const badCreatePaseo = {
      ...host.paseo,
      workspaces: {
        ...host.paseo.workspaces,
        async create() {
          return { id: "ws-bad-create", workspaceDirectory: "/tmp/wrong-field", metadata: {} };
        },
      },
    } as unknown as AiSessionPlanningPaseoApi;
    await assert.rejects(
      () =>
        assistantRouteModule.assistantRouteTask(
          badCreatePaseo,
          settings,
          {
            routeIntent: "single_repo" as const,
            singleRepoProjectId: "p-r09-a",
            requirementText: "测试缺 create directory",
            origin: { ...baseOrigin, taskKey: "task:r10-bad-create" },
          },
          deps,
        ),
      /ASSISTANT_ROUTE_DIRECTORY_MISSING/,
    );

    // 3. Q01：已存在 single_repo -> multi_repo 冲突拒绝；已存在 multi_repo -> single_repo 冲突拒绝
    const wsCountBeforeSingleToMulti = host.createdWorkspaces.length;
    await assert.rejects(
      () =>
        assistantRouteModule.assistantRouteTask(
          host.paseo,
          settings,
          {
            routeIntent: "multi_repo" as const,
            requirementText: "尝试用已有单仓 taskKey 建多仓",
            origin: { ...baseOrigin, taskKey: "task:r09-race" },
          },
          deps,
        ),
      /ASSISTANT_ROUTE_CONFLICT/,
    );
    assert.equal(host.createdWorkspaces.length, wsCountBeforeSingleToMulti);

    const multiCreated = await assistantRouteModule.assistantRouteTask(
      host.paseo,
      settings,
      {
        routeIntent: "multi_repo" as const,
        requirementText: "建立多仓任务用于跨路由冲突检查",
        origin: { ...baseOrigin, taskKey: "task:q01-multi" },
      },
      deps,
    );
    const wsCountBeforeMultiToSingle = host.createdWorkspaces.length;
    await assert.rejects(
      () =>
        assistantRouteModule.assistantRouteTask(
          host.paseo,
          settings,
          {
            routeIntent: "single_repo" as const,
            singleRepoProjectId: "p-r09-a",
            requirementText: "尝试用已有 multi_repo taskKey 建单仓",
            origin: { ...baseOrigin, taskKey: "task:q01-multi" },
          },
          deps,
        ),
      /ASSISTANT_ROUTE_CONFLICT/,
    );
    assert.equal(multiCreated.routeKind, "multi_repo");
    assert.equal(host.createdWorkspaces.length, wsCountBeforeMultiToSingle);

    // 4. Q01/R09e：未注册项目回落 multi_repo 进入 inFlightPlans 阻塞期间，同来源同输入合流返回 reused（不误报冲突、不自等），
    //    但跨项目、跨分支、跨 ledMode 或外部 multi_repo 冲突仍必须拒绝且只建 1 次
    const wsCountBeforeFallback = host.createdWorkspaces.length;
    let fallbackCreates = 0;
    let releaseFallback!: () => void;
    let fallbackEnteredResolve!: () => void;
    const fallbackEntered = new Promise<void>((r) => {
      fallbackEnteredResolve = r;
    });
    const fallbackGate = new Promise<void>((r) => {
      releaseFallback = r;
    });
    const fallbackRacePaseo = {
      ...host.paseo,
      workspaces: {
        ...host.paseo.workspaces,
        async create(opts: Parameters<NonNullable<AiSessionPlanningPaseoApi["workspaces"]["create"]>>[0]) {
          fallbackCreates += 1;
          fallbackEnteredResolve();
          await fallbackGate;
          return rawCreate(opts);
        },
      },
    } as unknown as AiSessionPlanningPaseoApi;
    const fallbackInput = {
      routeIntent: "single_repo" as const,
      singleRepoProjectId: "p-unregistered",
      branch: "feat/fb-a",
      requirementText: "未注册单仓回落多仓规划",
      origin: { ...baseOrigin, taskKey: "task:q01-fallback" },
    };
    const fb1Promise = assistantRouteModule.assistantRouteTask(fallbackRacePaseo, settings, fallbackInput, deps);
    await fallbackEntered;
    assert.equal(routeRegistry.inFlightPlans.has(assistantRouteModule.buildAssistantRouteDedupKey(fallbackInput.origin)), true);
    const fb2Promise = assistantRouteModule.assistantRouteTask(host.paseo, settings, fallbackInput, deps);
    await assert.rejects(
      () =>
        assistantRouteModule.assistantRouteTask(
          host.paseo,
          settings,
          { ...fallbackInput, branch: "feat/fb-b" },
          deps,
        ),
      /ASSISTANT_ROUTE_CONFLICT/,
    );
    await assert.rejects(
      () =>
        assistantRouteModule.assistantRouteTask(
          host.paseo,
          settings,
          { ...fallbackInput, singleRepoProjectId: "p-r09-a" },
          deps,
        ),
      /ASSISTANT_ROUTE_CONFLICT/,
    );
    await assert.rejects(
      () =>
        assistantRouteModule.assistantRouteTask(
          host.paseo,
          settings,
          { ...fallbackInput, ledMode: "project_led" as const },
          deps,
        ),
      /ASSISTANT_ROUTE_CONFLICT/,
    );
    await assert.rejects(
      () =>
        assistantRouteModule.assistantRouteTask(
          host.paseo,
          settings,
          {
            routeIntent: "multi_repo" as const,
            requirementText: "外部 multi_repo 撞在途单仓回落",
            origin: { ...baseOrigin, taskKey: "task:q01-fallback" },
          },
          deps,
        ),
      /ASSISTANT_ROUTE_CONFLICT/,
    );
    releaseFallback();
    const [fb1, fb2] = await Promise.all([fb1Promise, fb2Promise]);
    assert.equal(fb1.routeKind, "multi_repo");
    assert.equal(fb1.status, "created");
    assert.equal(fb1.workspaceCreated, true);
    assert.equal(fb2.routeKind, "multi_repo");
    assert.equal(fb2.status, "reused");
    assert.equal(fb2.workspaceCreated, false);
    assert.equal(fb1.workspaceId, fb2.workspaceId);
    assert.equal(fallbackCreates, 1, "单仓回落多仓并发同输入必须只建 1 次");
    assert.equal(host.createdWorkspaces.length, wsCountBeforeFallback + 1, "单仓回落多仓不得重复建区或自等死锁");

    // 5. Q01：在途多仓创建期间并发调用 single_repo 冲突拒绝；在途单仓创建期间并发调用 multi_repo 冲突拒绝
    let multiRaceCreates = 0;
    let releaseMulti!: () => void;
    let multiEnteredResolve!: () => void;
    const multiEntered = new Promise<void>((r) => {
      multiEnteredResolve = r;
    });
    const multiGate = new Promise<void>((r) => {
      releaseMulti = r;
    });
    const multiRacePaseo = {
      ...host.paseo,
      workspaces: {
        ...host.paseo.workspaces,
        async create(opts: Parameters<NonNullable<AiSessionPlanningPaseoApi["workspaces"]["create"]>>[0]) {
          multiRaceCreates += 1;
          multiEnteredResolve();
          await multiGate;
          return rawCreate(opts);
        },
      },
    } as unknown as AiSessionPlanningPaseoApi;
    const multiInFlightPromise = assistantRouteModule.assistantRouteTask(
      multiRacePaseo,
      settings,
      {
        routeIntent: "multi_repo" as const,
        requirementText: "并发多仓先行",
        origin: { ...baseOrigin, taskKey: "task:q01-inflight-ms" },
      },
      deps,
    );
    await multiEntered;
    await assert.rejects(
      () =>
        assistantRouteModule.assistantRouteTask(
          host.paseo,
          settings,
          {
            routeIntent: "single_repo" as const,
            singleRepoProjectId: "p-r09-a",
            requirementText: "并发单仓撞在途多仓",
            origin: { ...baseOrigin, taskKey: "task:q01-inflight-ms" },
          },
          deps,
        ),
      /ASSISTANT_ROUTE_CONFLICT/,
    );
    releaseMulti();
    await multiInFlightPromise;
    assert.equal(multiRaceCreates, 1);

    let singleRaceCreates = 0;
    let releaseSingle!: () => void;
    let singleEnteredResolve!: () => void;
    const singleEntered = new Promise<void>((r) => {
      singleEnteredResolve = r;
    });
    const singleGate = new Promise<void>((r) => {
      releaseSingle = r;
    });
    const singleRacePaseo = {
      ...host.paseo,
      workspaces: {
        ...host.paseo.workspaces,
        async create(opts: Parameters<NonNullable<AiSessionPlanningPaseoApi["workspaces"]["create"]>>[0]) {
          singleRaceCreates += 1;
          singleEnteredResolve();
          await singleGate;
          return rawCreate(opts);
        },
      },
    } as unknown as AiSessionPlanningPaseoApi;
    const singleInFlightPromise = assistantRouteModule.assistantRouteTask(
      singleRacePaseo,
      settings,
      {
        routeIntent: "single_repo" as const,
        singleRepoProjectId: "p-r09-a",
        requirementText: "并发单仓先行",
        origin: { ...baseOrigin, taskKey: "task:q01-inflight-sm" },
      },
      deps,
    );
    await singleEntered;
    await assert.rejects(
      () =>
        assistantRouteModule.assistantRouteTask(
          host.paseo,
          settings,
          {
            routeIntent: "multi_repo" as const,
            requirementText: "并发多仓撞在途单仓",
            origin: { ...baseOrigin, taskKey: "task:q01-inflight-sm" },
          },
          deps,
        ),
      /ASSISTANT_ROUTE_CONFLICT/,
    );
    releaseSingle();
    await singleInFlightPromise;
    assert.equal(singleRaceCreates, 1);
  });

  it("R11：真实 HEAD 变化、无法核验或重验拒绝后读取不得沿用旧 verified，且同版本正常验收不退化", async () => {
    const tmp = await mkTmpDir("c-r11-");
    const repoA = createTempGitRepo(tmp, "svc-r11", { "AGENTS.md": "# R11\n- npm test\n" });
    const settings: MultiRepoSettings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: path.join(tmp, "ws") };
    const host = createRichHost({
      projects: [{ projectId: "p-r11", projectDisplayName: "svc-r11", projectRootPath: repoA, projectKind: "git" }],
    });
    const planningRegistry = new AiSessionPlanningRegistry();
    const routeRegistry = new AssistantRouteRegistry();
    const index = new MultiRepoIndex();
    const hub = new AssistantEventHub();
    const origin = {
      sourceKind: "hermes-assistant" as const,
      hostId: "host-c-local",
      assistantSessionId: "hermes-main-1",
      assistantWorkspaceId: "ws-hermes-chat-1",
      taskKey: "task:r11-head-verify",
    };
    const deps = { planningRegistry, routeRegistry, index, assistantEventHub: hub };

    const { workspaceId } = await provisionAssistantMultiRepo({
      host,
      settings,
      origin,
      repos: [{ alias: "svc-r11", projectId: "p-r11", repoRoot: repoA, branch: "feat/r11", role: "write" }],
      planningRegistry,
      routeRegistry,
      index,
      hub,
    });

    const verified = await assistantManageProject(
      host.paseo,
      settings,
      {
        ...origin,
        workspaceId,
        action: "update_progress",
        recordVerification: { repoAlias: "svc-r11", kind: "test", status: "passed", summary: "初版通过" },
        acceptanceStatus: "verified",
      },
      deps,
    );
    const verifiedHead = verified.workspace.repos[0]!.headSha;
    const verifiedRevision = verified.workspace.projectState!.revision;
    const originalPersistedAuth = structuredClone(
      (host.workspaces.get(workspaceId)!.metadata.multiRepo as MultiRepoMeta).projectState!.owner.devAuthorization,
    );
    assert.ok(verifiedHead);
    assert.equal(verified.workspace.projectState!.stage, "verified");

    // 1. 同版本正常读取与 sync_events 不退化且不无谓递增 revision，也不重写授权
    const sameVersionQuery = await assistantQueryWorkspace(host.paseo, { ...origin, workspaceId }, deps);
    assert.equal(sameVersionQuery.workspace!.projectState!.acceptanceStatus, "verified");
    assert.equal(sameVersionQuery.workspace!.projectState!.stage, "verified");
    assert.equal(sameVersionQuery.workspace!.repos[0]!.headSha, verifiedHead);
    assert.equal(sameVersionQuery.workspace!.projectState!.revision, verifiedRevision);
    const sameVersionSync = await assistantManageProject(
      host.paseo,
      settings,
      { ...origin, workspaceId, action: "sync_events", sinceSeq: 0, reconcileDelivery: false },
      deps,
    );
    assert.equal(sameVersionSync.workspace.projectState!.acceptanceStatus, "verified");
    assert.equal(sameVersionSync.workspace.projectState!.stage, "verified");
    assert.equal(sameVersionSync.workspace.repos[0]!.headSha, verifiedHead);
    assert.equal(sameVersionSync.workspace.projectState!.revision, verifiedRevision);
    assert.deepEqual(
      (host.workspaces.get(workspaceId)!.metadata.multiRepo as MultiRepoMeta).projectState!.owner.devAuthorization,
      originalPersistedAuth,
    );

    // 2. 产生真实新提交后，不经写操作直接读取与 sync_events 都必须暴露新 HEAD 并降级为 unverified，且不改写落盘授权/状态
    const worktreePath = (host.workspaces.get(workspaceId)!.metadata.multiRepo as MultiRepoMeta).repos[0]!.worktreePath;
    const newHead = commitFileInRepo(worktreePath, "r11-change.txt", "changed\n", "r11 head move");
    assert.notEqual(newHead, verifiedHead);
    const afterCommitQuery = await assistantQueryWorkspace(host.paseo, { ...origin, workspaceId }, deps);
    assert.equal(afterCommitQuery.workspace!.repos[0]!.headSha, newHead);
    assert.equal(afterCommitQuery.workspace!.projectState!.acceptanceStatus, "unverified");
    assert.notEqual(afterCommitQuery.workspace!.projectState!.stage, "verified");
    const afterCommitSync = await assistantManageProject(
      host.paseo,
      settings,
      { ...origin, workspaceId, action: "sync_events", sinceSeq: 0, reconcileDelivery: false },
      deps,
    );
    assert.equal(afterCommitSync.workspace.repos[0]!.headSha, newHead);
    assert.equal(afterCommitSync.workspace.projectState!.acceptanceStatus, "unverified");
    assert.notEqual(afterCommitSync.workspace.projectState!.stage, "verified");
    const persistedBeforeReject = host.workspaces.get(workspaceId)!.metadata.multiRepo as MultiRepoMeta;
    assert.equal(persistedBeforeReject.projectState!.acceptanceStatus, "verified");
    assert.deepEqual(persistedBeforeReject.projectState!.owner.devAuthorization, originalPersistedAuth);

    // 3. 重验被拒后，落盘状态必须从旧 verified 降级为 unverified，后续读取与 sync_events 不得沿用旧 verified
    await assert.rejects(
      () =>
        assistantManageProject(
          host.paseo,
          settings,
          { ...origin, workspaceId, action: "update_progress", acceptanceStatus: "verified" },
          deps,
        ),
      /ACCEPTANCE_EVIDENCE_REQUIRED/,
    );
    const persistedAfterReject = host.workspaces.get(workspaceId)!.metadata.multiRepo as MultiRepoMeta;
    assert.equal(persistedAfterReject.projectState!.acceptanceStatus, "unverified");
    assert.deepEqual(persistedAfterReject.projectState!.owner.devAuthorization, originalPersistedAuth);
    const afterRejectQuery = await assistantQueryWorkspace(host.paseo, { ...origin, workspaceId }, deps);
    assert.equal(afterRejectQuery.workspace!.projectState!.acceptanceStatus, "unverified");
    const afterRejectSync = await assistantManageProject(
      host.paseo,
      settings,
      { ...origin, workspaceId, action: "sync_events", sinceSeq: 0, reconcileDelivery: false },
      deps,
    );
    assert.equal(afterRejectSync.workspace.projectState!.acceptanceStatus, "unverified");

    // 4. 在新 HEAD 补交通过证据恢复 verified 后，让 worktree 暂不可访问（HEAD 无法核验），读取、sync_events 与重验均不得保留旧 verified/headSha，且不重写落盘授权
    const reverified = await assistantManageProject(
      host.paseo,
      settings,
      {
        ...origin,
        workspaceId,
        action: "update_progress",
        recordVerification: { repoAlias: "svc-r11", kind: "test", status: "passed", summary: "新版本复验通过" },
        acceptanceStatus: "verified",
      },
      deps,
    );
    assert.equal(reverified.workspace.projectState!.stage, "verified");
    const authBeforeMove = structuredClone(
      (host.workspaces.get(workspaceId)!.metadata.multiRepo as MultiRepoMeta).projectState!.owner.devAuthorization,
    );
    const movedWorktree = `${worktreePath}.missing-for-r11`;
    await fsp.rename(worktreePath, movedWorktree);
    try {
      const unverifiableQuery = await assistantQueryWorkspace(host.paseo, { ...origin, workspaceId }, deps);
      assert.equal(unverifiableQuery.workspace!.repos[0]!.headSha, undefined);
      assert.equal(unverifiableQuery.workspace!.projectState!.acceptanceStatus, "unverified");
      assert.notEqual(unverifiableQuery.workspace!.projectState!.stage, "verified");
      const unverifiableSync = await assistantManageProject(
        host.paseo,
        settings,
        { ...origin, workspaceId, action: "sync_events", sinceSeq: 0, reconcileDelivery: false },
        deps,
      );
      assert.equal(unverifiableSync.workspace.repos[0]!.headSha, undefined);
      assert.equal(unverifiableSync.workspace.projectState!.acceptanceStatus, "unverified");
      assert.notEqual(unverifiableSync.workspace.projectState!.stage, "verified");
      assert.deepEqual(
        (host.workspaces.get(workspaceId)!.metadata.multiRepo as MultiRepoMeta).projectState!.owner.devAuthorization,
        authBeforeMove,
      );
      await assert.rejects(
        () =>
          assistantManageProject(
            host.paseo,
            settings,
            {
              ...origin,
              workspaceId,
              action: "update_progress",
              recordVerification: { repoAlias: "svc-r11", kind: "test", status: "passed", summary: "无法核验 HEAD" },
              acceptanceStatus: "verified",
            },
            deps,
          ),
        /ACCEPTANCE_EVIDENCE_REQUIRED/,
      );
    } finally {
      await fsp.rename(movedWorktree, worktreePath);
    }
  });
});
