import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import type { PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import registerPlugin from "../index.server";
import { createAgentOpenBeforeHandler } from "../server/agent-bridge";
import {
  AiSessionPlanningRegistry,
  type AiSessionPlanningPaseoApi,
  retryPlanningSession,
} from "../server/ai-session-planning";
import {
  AssistantEventHub,
  buildDevAuthorizationDirective,
  computeDevAuthorizationScopeDigest,
  syncProjectStateWithRepos,
} from "../server/assistant-events";
import {
  AssistantRouteRegistry,
  assistantGetRepoStandards,
  assistantManageProject,
  assistantQueryWorkspace,
  assistantRouteTask,
} from "../server/assistant-route";
import { MultiRepoIndex } from "../server/multi-repo-index";
import { attachRepo, withWorkspaceLock } from "../server/provisioner";
import {
  MultiRepoMetaSchema,
  MultiRepoSettingsSchema,
  type MultiRepoMeta,
  type MultiRepoSettings,
} from "../shared/schema";

const createdTmpDirs: string[] = [];

after(async () => {
  for (const dir of createdTmpDirs) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function mkTmpDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  createdTmpDirs.push(dir);
  return dir;
}

function createTempGitRepo(root: string, name: string, files: Record<string, string>): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@local.invalid"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface FakeAgentRec {
  id: string;
  provider: string;
  modeId?: string;
  workspaceId: string;
  cwd: string;
  title: string;
  status: string;
  archivedAt?: string;
  metadata: Record<string, unknown>;
  labels: Record<string, string>;
  createdPrompt?: string;
  createdClientMessageId?: string;
  createdIdempotencyKey?: string;
  sentPrompts: Array<{ text: string; messageId?: string }>;
  timeline: Array<{ timestamp: string; item: Record<string, unknown> }>;
}

function createCrossHost(tmp: string) {
  const hostId = "srv_abc_cross";
  const assistantWsId = "ws_hermes_chat";
  const assistantId = "ag_hermes_main";
  const workspaces = new Map<string, { id: string; directory: string; name?: string; metadata: Record<string, unknown> }>();
  const agents = new Map<string, FakeAgentRec>();
  const archivedIds: string[] = [];
  const createdTerminals: Array<{ workspaceId: string; cwd: string; name?: string; command?: string }> = [];
  let seq = 0;

  let onAgentCreate:
    | ((opts: Record<string, unknown>, def: () => Promise<FakeAgentRec>) => Promise<FakeAgentRec>)
    | undefined;
  let onAgentRefresh:
    | ((agentId: string, def: () => Promise<FakeAgentRec>) => Promise<FakeAgentRec>)
    | undefined;
  let onTimelineAppend:
    | ((agentId: string, payload: Record<string, unknown>, def: () => Promise<{ seq: number; epoch: string }>) => Promise<{ seq: number; epoch: string }>)
    | undefined;
  let onTimelineRefetch:
    | ((
        agentId: string,
        opts: Record<string, unknown> | undefined,
        def: () => Promise<Record<string, unknown>>,
      ) => Promise<Record<string, unknown>>)
    | undefined;
  let listModesImpl:
    | ((provider: string) => Promise<{ modes: Array<{ id: string; label?: string }> }>)
    | null = async (provider: string) => {
    if (provider === "antigravity") {
      return { modes: [{ id: "read-only", label: "Read Only" }, { id: "plan", label: "Plan" }, { id: "default" }] };
    }
    return { modes: [{ id: "full-access" }, { id: "auto-review" }] };
  };
  let sendMode: "ok" | "timeout_written" | "timeout_not_written" | "hard_error" = "ok";

  agents.set(assistantId, {
    id: assistantId,
    provider: "hermes",
    workspaceId: assistantWsId,
    cwd: tmp,
    title: "Hermes 主助理",
    status: "idle",
    metadata: { "paseo.assistantKind": "hermes" },
    labels: { "paseo.assistant.kind": "hermes" },
    sentPrompts: [],
    timeline: [],
  });

  const paseo: AiSessionPlanningPaseoApi = {
    projects: {
      list: async () => [],
    },
    config: {
      get: async () => ({
        config: {
          agentProfiles: [
            { id: "lead-prof", provider: "antigravity", model: "gemini-pro" },
          ],
        },
      }),
    },
    providers: {
      listAvailable: async () => ({
        providers: [
          { provider: "antigravity", available: true },
          { provider: "codex", available: true },
        ],
      }),
      listModels: async () => ({ models: [{ id: "gemini-pro", isDefault: true, isSelectable: true }] }),
      get listModes() {
        return listModesImpl ?? undefined;
      },
    } as unknown as AiSessionPlanningPaseoApi["providers"],
    terminals: {
      create: async (opts: { workspaceId: string; cwd: string; name?: string; command?: string }) => {
        createdTerminals.push(opts);
        return { id: `term_${createdTerminals.length}` };
      },
    } as unknown as AiSessionPlanningPaseoApi["terminals"],
    workspaces: {
      list: async () => ({
        entries: [...workspaces.values()].map((w) => ({
          id: w.id,
          directory: w.directory,
          title: w.name,
          metadata: w.metadata,
        })),
        pageInfo: { hasMore: false },
      }),
      create: async (opts: Record<string, unknown>) => {
        seq += 1;
        const id = `ws_created_${seq}`;
        const dir = path.join(tmp, id);
        fs.mkdirSync(dir, { recursive: true });
        const rec = {
          id,
          directory: dir,
          name: typeof opts.name === "string" ? opts.name : undefined,
          metadata: { ...((opts.metadata as Record<string, unknown>) ?? {}) },
        };
        workspaces.set(id, rec);
        return { id, directory: dir, metadata: rec.metadata };
      },
      ref: (wsId: string) => ({
        id: wsId,
        refresh: async () => {
          const w = workspaces.get(wsId);
          if (!w) throw new Error(`workspace ${wsId} not found`);
          return { id: w.id, directory: w.directory, metadata: structuredClone(w.metadata) };
        },
        setMetadata: async (patch: Record<string, unknown>) => {
          const w = workspaces.get(wsId);
          if (!w) throw new Error(`workspace ${wsId} not found`);
          w.metadata = { ...w.metadata, ...structuredClone(patch) };
        },
      }),
    } as unknown as AiSessionPlanningPaseoApi["workspaces"],
    agents: {
      create: async (opts: Record<string, unknown>) => {
        const def = async () => {
          seq += 1;
          const id = `ag_exec_${seq}`;
          const rec: FakeAgentRec = {
            id,
            provider: String((opts.config as { provider?: string } | undefined)?.provider ?? "antigravity/gemini-pro"),
            modeId: typeof (opts.config as { modeId?: unknown } | undefined)?.modeId === "string"
              ? String((opts.config as { modeId?: string }).modeId)
              : undefined,
            workspaceId: String(opts.workspaceId ?? ""),
            cwd: String(opts.cwd ?? tmp),
            title: String(opts.title ?? id),
            status: "running",
            metadata: { ...((opts.metadata as Record<string, unknown>) ?? {}) },
            labels: { ...((opts.labels as Record<string, string>) ?? {}) },
            createdPrompt: typeof opts.prompt === "string" ? opts.prompt : undefined,
            createdClientMessageId: typeof opts.clientMessageId === "string" ? opts.clientMessageId : undefined,
            createdIdempotencyKey: typeof opts.idempotencyKey === "string" ? opts.idempotencyKey : undefined,
            sentPrompts: [],
            timeline: [],
          };
          if (rec.createdPrompt) {
            rec.timeline.push({
              timestamp: new Date().toISOString(),
              item: {
                type: "user_message",
                text: rec.createdPrompt,
                clientMessageId: rec.createdClientMessageId,
                messageId: rec.createdClientMessageId,
              },
            });
          }
          agents.set(id, rec);
          return rec;
        };
        const created = onAgentCreate ? await onAgentCreate(opts, def) : await def();
        return {
          id: created.id,
          workspaceId: created.workspaceId,
          cwd: created.cwd,
          metadata: created.metadata,
          labels: created.labels,
        };
      },
      list: async () => ({
        entries: [...agents.values()].map((a) => ({
          address: { hostId },
          agent: {
            id: a.id,
            provider: a.provider,
            workspaceId: a.workspaceId,
            cwd: a.cwd,
            title: a.title,
            status: a.status,
            archivedAt: a.archivedAt,
            metadata: a.metadata,
            labels: a.labels,
          },
        })),
        pageInfo: { hasMore: false },
      }),
      ref: (agentId: string) => ({
        id: agentId,
        address: { hostId },
        refresh: async () => {
          const def = async () => {
            const a = agents.get(agentId);
            if (!a) throw new Error(`agent ${agentId} not found`);
            return a;
          };
          const a = onAgentRefresh ? await onAgentRefresh(agentId, def) : await def();
          return {
            id: a.id,
            provider: a.provider,
            workspaceId: a.workspaceId,
            cwd: a.cwd,
            title: a.title,
            status: a.status,
            archivedAt: a.archivedAt,
            metadata: structuredClone(a.metadata),
            labels: { ...a.labels },
          };
        },
        archive: async () => {
          const archivedAt = new Date().toISOString();
          const a = agents.get(agentId);
          if (a) {
            a.status = "archived";
            a.archivedAt = archivedAt;
          }
          archivedIds.push(agentId);
          return { archivedAt };
        },
        send: async (text: string, opts?: { messageId?: string }) => {
          const a = agents.get(agentId);
          if (!a) throw new Error(`agent ${agentId} not found`);
          a.sentPrompts.push({ text, messageId: opts?.messageId });
          if (sendMode === "timeout_written") {
            a.timeline.push({
              timestamp: new Date().toISOString(),
              item: {
                type: "user_message",
                text,
                clientMessageId: opts?.messageId,
                messageId: opts?.messageId,
              },
            });
            throw new Error("request timeout waiting for send receipt");
          }
          if (sendMode === "timeout_not_written") {
            throw new Error("request timeout before write");
          }
          if (sendMode === "hard_error") {
            throw new Error("permission denied by policy");
          }
          a.timeline.push({
            timestamp: new Date().toISOString(),
            item: {
              type: "user_message",
              text,
              clientMessageId: opts?.messageId,
              messageId: opts?.messageId,
            },
          });
        },
        timeline: {
          append: async (payload: Record<string, unknown>) => {
            const a = agents.get(agentId);
            if (!a) throw new Error(`agent ${agentId} not found`);
            const def = async () => {
              seq += 1;
              a.timeline.push({ timestamp: new Date().toISOString(), item: payload });
              return { seq, epoch: "ep-1" };
            };
            return onTimelineAppend ? await onTimelineAppend(agentId, payload, def) : await def();
          },
          refetch: async (opts?: Record<string, unknown>) => {
            const def = async () => {
              const a = agents.get(agentId);
              const entries = a ? [...a.timeline] : [];
              return {
                entries,
                hasOlder: false,
                hasNewer: false,
                gap: false,
                staleCursor: false,
                reset: false,
                error: null,
                startCursor: entries.length > 0 ? { epoch: "ep-1", seq: 1 } : null,
                endCursor: entries.length > 0 ? { epoch: "ep-1", seq: entries.length } : null,
              };
            };
            return onTimelineRefetch ? await onTimelineRefetch(agentId, opts, def) : await def();
          },
        },
      }),
    } as unknown as AiSessionPlanningPaseoApi["agents"],
  };

  function pushUserAuth(meta: MultiRepoMeta, workspaceId: string, messageId: string, offsetMs = 1_000): void {
    const scopeDigest = computeDevAuthorizationScopeDigest(workspaceId, meta);
    const directive = buildDevAuthorizationDirective({
      taskKey: meta.assistantOrigin!.taskKey,
      workspaceId,
      scopeDigest,
    });
    const baseMs = Date.parse(meta.projectState?.owner.devAuthorization.challengeIssuedAt ?? new Date().toISOString());
    agents.get(assistantId)!.timeline.push({
      timestamp: new Date(baseMs + offsetMs).toISOString(),
      item: { type: "user_message", text: directive, messageId, clientMessageId: messageId },
    });
  }

  return {
    paseo,
    hostId,
    assistantWsId,
    assistantId,
    workspaces,
    agents,
    archivedIds,
    createdTerminals,
    pushUserAuth,
    setOnAgentCreate: (fn: typeof onAgentCreate) => {
      onAgentCreate = fn;
    },
    setOnAgentRefresh: (fn: typeof onAgentRefresh) => {
      onAgentRefresh = fn;
    },
    setOnTimelineAppend: (fn: typeof onTimelineAppend) => {
      onTimelineAppend = fn;
    },
    setOnTimelineRefetch: (fn: typeof onTimelineRefetch) => {
      onTimelineRefetch = fn;
    },
    setListModesImpl: (fn: typeof listModesImpl) => {
      listModesImpl = fn;
    },
    setSendMode: (m: typeof sendMode) => {
      sendMode = m;
    },
  };
}

async function seedReadyWorkspace(params: {
  tmp: string;
  host: ReturnType<typeof createCrossHost>;
  taskKey: string;
  ledMode?: "assistant_led" | "project_led";
  repos: Array<{ alias: string; projectId: string; repoRoot: string; branch: string; role?: "write" | "reference" | "downstream-verify" }>;
}) {
  const { tmp, host, taskKey, repos, ledMode = "assistant_led" } = params;
  const workspaceId = `ws_mr_${taskKey.replace(/[^a-z0-9]/gi, "_")}`;
  const wsBaseDir = path.join(tmp, "ws-base");
  const rootDir = path.join(wsBaseDir, workspaceId);
  fs.mkdirSync(rootDir, { recursive: true });
  const nowIso = new Date().toISOString();

  const bindings = repos.map((r, i) => {
    const wt = path.join(rootDir, r.alias);
    execFileSync("git", ["worktree", "add", "-b", r.branch, wt, "main"], { cwd: r.repoRoot, stdio: "ignore" });
    return {
      id: `repo_${i + 1}`,
      projectId: r.projectId,
      alias: r.alias,
      repoRoot: r.repoRoot,
      worktreePath: wt,
      baseBranch: "main",
      branch: r.branch,
      role: r.role ?? "write",
      addedAt: nowIso,
    };
  });

  const origin = {
    sourceKind: "hermes-assistant" as const,
    hostId: host.hostId,
    assistantSessionId: host.assistantId,
    assistantWorkspaceId: host.assistantWsId,
    taskKey,
    createdVia: "daemon-rpc" as const,
    ledMode,
  };

  let meta: MultiRepoMeta = MultiRepoMetaSchema.parse({
    version: 1,
    kind: "multi-repo",
    slug: taskKey.replace(/[^a-z0-9-]/gi, "-").toLowerCase(),
    rootDir,
    planningPhase: "ready",
    planningOrigin: "ai-session",
    assistantOrigin: origin,
    repos: bindings,
  });

  const synced = await syncProjectStateWithRepos(meta, { workspaceId, refreshStandards: true });
  assert.ok(synced);
  meta = MultiRepoMetaSchema.parse({ ...meta, projectState: synced });

  const metaJson = path.join(rootDir, ".paseo-multi-repo.json");
  await fsp.writeFile(metaJson, JSON.stringify(meta, null, 2), "utf8");
  host.workspaces.set(workspaceId, { id: workspaceId, directory: rootDir, name: taskKey, metadata: { multiRepo: meta } });

  const settings: MultiRepoSettings = MultiRepoSettingsSchema.parse({
    workspaceBaseDir: wsBaseDir,
  });
  const planningRegistry = new AiSessionPlanningRegistry();
  const routeRegistry = new AssistantRouteRegistry();
  const index = new MultiRepoIndex();
  index.set(workspaceId, meta);
  const hub = new AssistantEventHub();

  return {
    workspaceId,
    meta,
    origin: {
      sourceKind: "hermes-assistant" as const,
      hostId: host.hostId,
      assistantSessionId: host.assistantId,
      assistantWorkspaceId: host.assistantWsId,
    },
    settings,
    planningRegistry,
    routeRegistry,
    index,
    hub,
  };
}

describe("ABC-INTEGRATE 交叉整合回归（并发派工/扩仓阻断/只读门禁/回执不恢复过期验收/Hook三态）", () => {
  it("CROSS-1: 并发重复 bind_executor(spawn + taskPrompt + dispatchId) 仅创建 1 次且 0 次重复投递", async () => {
    const tmp = await mkTmpDir("abc-cross-1-");
    const repoA = createTempGitRepo(tmp, "svc-a", { "AGENTS.md": "# A\n" });
    const host = createCrossHost(tmp);
    const ctx = await seedReadyWorkspace({
      tmp,
      host,
      taskKey: "task:cross-1",
      repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/c1-a" }],
    });

    host.pushUserAuth(ctx.meta, ctx.workspaceId, "auth-c1");
    await assistantManageProject(
      host.paseo,
      ctx.settings,
      { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "auth-c1" },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    const stds = await assistantGetRepoStandards(host.paseo, { ...ctx.origin, workspaceId: ctx.workspaceId }, { index: ctx.index });
    const digA = stds.repos[0]!.standards.digest;

    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    let createCount = 0;
    host.setOnAgentCreate(async (_opts, def) => {
      createCount += 1;
      if (createCount === 1) {
        entered.resolve();
        await release.promise;
      }
      return await def();
    });

    const p1 = assistantManageProject(
      host.paseo,
      ctx.settings,
      {
        ...ctx.origin,
        workspaceId: ctx.workspaceId,
        action: "bind_executor",
        repoAlias: "svc-a",
        expectedStandardsDigest: digA,
        taskPrompt: "实现跨仓并发校验",
        taskDispatchId: "disp-cross-1",
        spawn: { provider: "antigravity/gemini-pro" },
      },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );

    await entered.promise;
    const p2 = assistantManageProject(
      host.paseo,
      ctx.settings,
      {
        ...ctx.origin,
        workspaceId: ctx.workspaceId,
        action: "bind_executor",
        repoAlias: "svc-a",
        expectedStandardsDigest: digA,
        taskPrompt: "实现跨仓并发校验",
        taskDispatchId: "disp-cross-1",
        spawn: { provider: "antigravity/gemini-pro" },
      },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    release.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.equal(createCount, 1, "并发重复派工实际 agents.create 次数必须严格为 1");
    assert.equal(r1.boundExecutor!.agentId, r2.boundExecutor!.agentId);
    assert.equal(r1.taskDispatched, true);
    assert.equal(r2.taskDispatched, false, "并发收敛方不得声称二次派发");
    assert.equal(r2.alreadyDispatched, true);
    const createdAgent = host.agents.get(r1.boundExecutor!.agentId)!;
    assert.equal(createdAgent.sentPrompts.length, 0, "create_prompt 通道并发重复派工实际 send 次数必须为 0");
    assert.equal(createdAgent.timeline.length, 1, "执行者时间线仅收到 1 次任务消息");
  });

  it("CROSS-2: bind_executor(executorAgentId + taskPrompt) 锁外核验期间遭遇扩仓失权 -> Lock 2 拦在 send 之前（0 次误发）", async () => {
    const tmp = await mkTmpDir("abc-cross-2-");
    const repoA = createTempGitRepo(tmp, "svc-a", { "AGENTS.md": "# A\n" });
    const repoB = createTempGitRepo(tmp, "svc-b", { "AGENTS.md": "# B\n" });
    const host = createCrossHost(tmp);
    const ctx = await seedReadyWorkspace({
      tmp,
      host,
      taskKey: "task:cross-2",
      repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/c2-a" }],
    });

    host.pushUserAuth(ctx.meta, ctx.workspaceId, "auth-c2");
    await assistantManageProject(
      host.paseo,
      ctx.settings,
      { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "auth-c2" },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    const stds = await assistantGetRepoStandards(host.paseo, { ...ctx.origin, workspaceId: ctx.workspaceId }, { index: ctx.index });
    const digA = stds.repos[0]!.standards.digest;

    const preWorker = await host.paseo.agents!.create!({
      workspaceId: ctx.workspaceId,
      cwd: ctx.meta.repos[0]!.worktreePath,
      config: { provider: "antigravity/gemini-pro" },
      metadata: { multiRepoRole: "service-worker", multiRepoRepoAlias: "svc-a" },
    });

    const refreshEntered = createDeferred<void>();
    const releaseRefresh = createDeferred<void>();
    host.setOnAgentRefresh(async (agentId, def) => {
      if (agentId === preWorker.id) {
        refreshEntered.resolve();
        await releaseRefresh.promise;
      }
      return await def();
    });

    const bindPromise = assistantManageProject(
      host.paseo,
      ctx.settings,
      {
        ...ctx.origin,
        workspaceId: ctx.workspaceId,
        action: "bind_executor",
        repoAlias: "svc-a",
        expectedStandardsDigest: digA,
        executorAgentId: preWorker.id,
        taskPrompt: "绝不能在授权失效后误发此任务",
        taskDispatchId: "disp-cross-2",
      },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );

    await refreshEntered.promise;
    await attachRepo(
      host.paseo,
      {
        workspaceId: ctx.workspaceId,
        repo: { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/c2-b" },
        reason: "发任务前并发扩仓使授权失效",
      },
      { baseDir: ctx.settings.workspaceBaseDir, index: ctx.index },
    );
    releaseRefresh.resolve();

    await assert.rejects(() => bindPromise, /DEV_AUTHORIZATION_REQUIRED/);
    const workerRec = host.agents.get(preWorker.id)!;
    assert.equal(workerRec.sentPrompts.length, 0, "授权因扩仓失效时必须在 send 前阻断，实际发送次数必须严格为 0");
    assert.equal(workerRec.timeline.length, 0, "执行者时间线不得收到任何未授权任务");
  });

  it("CROSS-3: B 复用分支覆盖 C 的 delivery_unknown 并发重试与 timeline.refetch 对账（仅 1 次实际发送）", async () => {
    const tmp = await mkTmpDir("abc-cross-3-");
    const repoA = createTempGitRepo(tmp, "svc-a", { "AGENTS.md": "# A\n" });
    const host = createCrossHost(tmp);
    const ctx = await seedReadyWorkspace({
      tmp,
      host,
      taskKey: "task:cross-3",
      repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/c3-a" }],
    });

    host.pushUserAuth(ctx.meta, ctx.workspaceId, "auth-c3");
    await assistantManageProject(
      host.paseo,
      ctx.settings,
      { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "auth-c3" },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    const stds = await assistantGetRepoStandards(host.paseo, { ...ctx.origin, workspaceId: ctx.workspaceId }, { index: ctx.index });
    const digA = stds.repos[0]!.standards.digest;

    const preWorker = await host.paseo.agents!.create!({
      workspaceId: ctx.workspaceId,
      cwd: ctx.meta.repos[0]!.worktreePath,
      config: { provider: "antigravity/gemini-pro" },
      metadata: { multiRepoRole: "service-worker", multiRepoRepoAlias: "svc-a" },
    });

    host.setSendMode("timeout_written");
    const first = await assistantManageProject(
      host.paseo,
      ctx.settings,
      {
        ...ctx.origin,
        workspaceId: ctx.workspaceId,
        action: "bind_executor",
        repoAlias: "svc-a",
        expectedStandardsDigest: digA,
        executorAgentId: preWorker.id,
        taskPrompt: "验证超时回执未知对账",
        taskDispatchId: "disp-cross-3",
      },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    assert.equal(first.boundExecutor!.taskDelivery?.status, "delivery_unknown");

    // 恢复正常后并发发起两次重试（走 B 的已有执行者复用分支）-> 均经 timeline.refetch 证实已落盘，0 次二次 send
    host.setSendMode("ok");
    const [r1, r2] = await Promise.all([
      assistantManageProject(
        host.paseo,
        ctx.settings,
        {
          ...ctx.origin,
          workspaceId: ctx.workspaceId,
          action: "bind_executor",
          repoAlias: "svc-a",
          expectedStandardsDigest: digA,
          executorAgentId: preWorker.id,
          taskPrompt: "验证超时回执未知对账",
          taskDispatchId: "disp-cross-3",
        },
        { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
      ),
      assistantManageProject(
        host.paseo,
        ctx.settings,
        {
          ...ctx.origin,
          workspaceId: ctx.workspaceId,
          action: "bind_executor",
          repoAlias: "svc-a",
          expectedStandardsDigest: digA,
          executorAgentId: preWorker.id,
          taskPrompt: "验证超时回执未知对账",
          taskDispatchId: "disp-cross-3",
        },
        { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
      ),
    ]);

    assert.equal(host.agents.get(preWorker.id)!.sentPrompts.length, 1, "并发对账重试严禁二次 send");
    assert.equal(r1.boundExecutor!.taskDelivery?.status, "dispatched");
    assert.equal(r2.boundExecutor!.taskDelivery?.status, "dispatched");
    assert.equal(r1.alreadyDispatched, true);
    assert.equal(r2.alreadyDispatched, true);
  });

  it("CROSS-4: 未确认/无规范/只读参考仓绝不产生写执行；显式 allowReferenceReadonly 锁死 reference-readonly 边界", async () => {
    const tmp = await mkTmpDir("abc-cross-4-");
    const repoRef = createTempGitRepo(tmp, "svc-ref", { "AGENTS.md": "# Ref rules\n" });
    const repoBare = createTempGitRepo(tmp, "svc-bare", { "README.md": "# No standards\n" });
    const host = createCrossHost(tmp);
    const ctx = await seedReadyWorkspace({
      tmp,
      host,
      taskKey: "task:cross-4",
      repos: [
        { alias: "svc-ref", projectId: "p-ref", repoRoot: repoRef, branch: "feat/c4-ref", role: "reference" },
        { alias: "svc-bare", projectId: "p-bare", repoRoot: repoBare, branch: "feat/c4-bare", role: "write" },
      ],
    });

    const agentsBefore = host.agents.size;
    const stds = await assistantGetRepoStandards(host.paseo, { ...ctx.origin, workspaceId: ctx.workspaceId }, { index: ctx.index });
    const digRef = stds.repos.find((r) => r.alias === "svc-ref")!.standards.digest;
    const digBare = stds.repos.find((r) => r.alias === "svc-bare")!.standards.digest;

    // 未授权时拒派（0 创建）
    await assert.rejects(
      () =>
        assistantManageProject(
          host.paseo,
          ctx.settings,
          {
            ...ctx.origin,
            workspaceId: ctx.workspaceId,
            action: "bind_executor",
            repoAlias: "svc-ref",
            expectedStandardsDigest: digRef,
            allowReferenceReadonly: true,
            taskPrompt: "未授权调研",
            spawn: { provider: "antigravity/gemini-pro" },
          },
          { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
        ),
      /DEV_AUTHORIZATION_REQUIRED/,
    );
    assert.equal(host.agents.size, agentsBefore, "未授权不得创建任何执行者");

    // 授权后：无真实规范仓拒派 + 参考仓默认拒派（均 0 创建）
    host.pushUserAuth(ctx.meta, ctx.workspaceId, "auth-c4");
    await assistantManageProject(
      host.paseo,
      ctx.settings,
      { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "auth-c4" },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );

    await assert.rejects(
      () =>
        assistantManageProject(
          host.paseo,
          ctx.settings,
          {
            ...ctx.origin,
            workspaceId: ctx.workspaceId,
            action: "bind_executor",
            repoAlias: "svc-bare",
            expectedStandardsDigest: digBare,
            taskPrompt: "无规范写任务",
            spawn: { provider: "antigravity/gemini-pro" },
          },
          { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
        ),
      /STANDARDS_UNVERIFIABLE/,
    );
    await assert.rejects(
      () =>
        assistantManageProject(
          host.paseo,
          ctx.settings,
          {
            ...ctx.origin,
            workspaceId: ctx.workspaceId,
            action: "bind_executor",
            repoAlias: "svc-ref",
            expectedStandardsDigest: digRef,
            taskPrompt: "默认写参考仓",
            spawn: { provider: "antigravity/gemini-pro" },
          },
          { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
        ),
      /REFERENCE_REPO_READONLY/,
    );
    // R12 收紧：即使 allowReferenceReadonly=true，透传可写模式（full-access）或无真实只读模式的 Provider 也必须拒绝且 0 创建
    await assert.rejects(
      () =>
        assistantManageProject(
          host.paseo,
          ctx.settings,
          {
            ...ctx.origin,
            workspaceId: ctx.workspaceId,
            action: "bind_executor",
            repoAlias: "svc-ref",
            expectedStandardsDigest: digRef,
            allowReferenceReadonly: true,
            taskPrompt: "试图以 full-access 越权",
            spawn: { provider: "codex/model", modeId: "full-access" },
          },
          { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
        ),
      /REFERENCE_REPO_READONLY_MODE_FORBIDDEN/,
    );
    await assert.rejects(
      () =>
        assistantManageProject(
          host.paseo,
          ctx.settings,
          {
            ...ctx.origin,
            workspaceId: ctx.workspaceId,
            action: "bind_executor",
            repoAlias: "svc-ref",
            expectedStandardsDigest: digRef,
            allowReferenceReadonly: true,
            taskPrompt: "无真实只读模式 Provider 拒建",
            spawn: { provider: "codex/model" },
          },
          { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
        ),
      /REFERENCE_REPO_READONLY_UNENFORCEABLE/,
    );
    assert.equal(host.agents.size, agentsBefore, "无规范、默认参考仓、写模式及不可保证只读的 Provider 均不得创建任何执行者");

    // 显式 allowReferenceReadonly 且宿主可核验真实只读模式 -> 严格锁定 read-only modeId 与 reference-readonly，且 agent.open.before 剥离 TARGET_CWD 并注入只读指令
    const roRes = await assistantManageProject(
      host.paseo,
      ctx.settings,
      {
        ...ctx.origin,
        workspaceId: ctx.workspaceId,
        action: "bind_executor",
        repoAlias: "svc-ref",
        expectedStandardsDigest: digRef,
        allowReferenceReadonly: true,
        taskPrompt: "仅只读查阅接口定义",
        spawn: { provider: "antigravity/gemini-pro" },
      },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    assert.equal(roRes.boundExecutor!.role, "reference-readonly");
    assert.equal(roRes.boundExecutor!.readonly, true);
    const spawnedRefAgent = host.agents.get(roRes.boundExecutor!.agentId)!;
    assert.equal(spawnedRefAgent.modeId, "read-only", "R12 收紧断言：参考仓只读会话必须真实锁定宿主经核验的只读 modeId，绝不允许留空或透传写模式");
    assert.equal(spawnedRefAgent.metadata.multiRepoReadonlyModeId, "read-only");

    const openBefore = createAgentOpenBeforeHandler(ctx.index);
    const opened = await openBefore(
      {
        agentId: roRes.boundExecutor!.agentId,
        workspaceId: ctx.workspaceId,
        cwd: ctx.meta.repos[0]!.worktreePath,
        provider: "antigravity",
        tools: [],
        env: { PASEO_MULTI_REPO_TARGET_CWD: "/should/be/stripped" },
        metadata: { multiRepoRole: "reference-readonly", multiRepoReadonly: true, multiRepoRepoAlias: "svc-ref" },
        labels: { "paseo.multi-repo.role": "reference-readonly", "paseo.multi-repo.repo-alias": "svc-ref" },
      } as unknown as PluginSessionOpenRequest,
      host.paseo as unknown as Parameters<typeof openBefore>[1],
    );
    assert.ok(opened);
    assert.equal(opened.env?.PASEO_MULTI_REPO_ROLE, "reference-readonly");
    assert.equal(opened.env?.PASEO_MULTI_REPO_READONLY, "1");
    assert.equal(opened.env?.PASEO_MULTI_REPO_TARGET_CWD, undefined);
    assert.ok((opened.appendSystemPrompt ?? []).join("\n").includes("严格只读约束"));
  });

  it("CROSS-5: 延迟回执穿插 verified -> 扩仓失效，绝不恢复过期验收且单调保留回执；重授权逐仓复验后可再通过", async () => {
    const tmp = await mkTmpDir("abc-cross-5-");
    const repoA = createTempGitRepo(tmp, "svc-a", { "AGENTS.md": "# A\n" });
    const repoB = createTempGitRepo(tmp, "svc-b", { "AGENTS.md": "# B\n" });
    const host = createCrossHost(tmp);
    const ctx = await seedReadyWorkspace({
      tmp,
      host,
      taskKey: "task:cross-5",
      repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/c5-a" }],
    });

    host.pushUserAuth(ctx.meta, ctx.workspaceId, "auth-c5-1");
    await assistantManageProject(
      host.paseo,
      ctx.settings,
      { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "auth-c5-1" },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );

    // 延迟记录验收通过事件的 timeline.append 回执
    const appendEntered = createDeferred<void>();
    const releaseAppend = createDeferred<void>();
    let interceptOnce = true;
    host.setOnTimelineAppend(async (_agentId, payload, def) => {
      const data = payload.data as Record<string, unknown> | undefined;
      if (interceptOnce && data?.kind === "verification_reported") {
        interceptOnce = false;
        appendEntered.resolve();
        await releaseAppend.promise;
      }
      return await def();
    });

    const verifyPromise = assistantManageProject(
      host.paseo,
      ctx.settings,
      {
        ...ctx.origin,
        workspaceId: ctx.workspaceId,
        action: "update_progress",
        recordVerification: { repoAlias: "svc-a", kind: "test", status: "passed", summary: "svc-a 单测全过" },
        acceptanceStatus: "verified",
      },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );

    await appendEntered.promise;
    // 在延迟回执尚未回写前，扩仓 svc-b -> 使旧 verified 与授权失效
    const expanded = await attachRepo(
      host.paseo,
      {
        workspaceId: ctx.workspaceId,
        repo: { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/c5-b" },
        reason: "延迟回执期间扩仓",
      },
      { baseDir: ctx.settings.workspaceBaseDir, index: ctx.index },
    );
    assert.equal(expanded.meta.projectState?.acceptanceStatus, "unverified", "扩仓必须立即失效旧 verified");

    // 放行延迟回执并等待落盘完成
    releaseAppend.resolve();
    await verifyPromise;

    const afterDelayedMeta = MultiRepoMetaSchema.parse(host.workspaces.get(ctx.workspaceId)!.metadata.multiRepo);
    assert.equal(
      afterDelayedMeta.projectState?.acceptanceStatus,
      "unverified",
      "延迟回执绝不得恢复已过期的 verified 验收状态",
    );
    assert.notEqual(afterDelayedMeta.projectState?.stage, "verified");
    assert.equal(afterDelayedMeta.repos.length, 2, "延迟回执绝不得抹掉扩仓结果");
    const verEvt = afterDelayedMeta.assistantEvents?.events.find((e) => e.kind === "verification_reported");
    assert.equal(verEvt?.delivery.status, "timeline_appended", "回执仍须单调持久化落账");

    // 重新授权并仅给 svc-b 补交证据（svc-a 证据属旧 scopeDigest 已过期）-> 必须拒绝 verified
    host.pushUserAuth(afterDelayedMeta, ctx.workspaceId, "auth-c5-2", 3_000);
    await assistantManageProject(
      host.paseo,
      ctx.settings,
      { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "auth-c5-2" },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    await assert.rejects(
      () =>
        assistantManageProject(
          host.paseo,
          ctx.settings,
          {
            ...ctx.origin,
            workspaceId: ctx.workspaceId,
            action: "update_progress",
            recordVerification: { repoAlias: "svc-b", kind: "test", status: "passed", summary: "svc-b 通过" },
            acceptanceStatus: "verified",
          },
          { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
        ),
      /ACCEPTANCE_EVIDENCE_REQUIRED/,
    );

    // 先单独为 svc-b 提交新范围验收证据（不含 verified），再补交 svc-a 新范围证据并申请 verified -> 全部写仓同范围通过，允许 verified
    await assistantManageProject(
      host.paseo,
      ctx.settings,
      {
        ...ctx.origin,
        workspaceId: ctx.workspaceId,
        action: "update_progress",
        recordVerification: { repoAlias: "svc-b", kind: "test", status: "passed", summary: "svc-b 新范围通过" },
      },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );

    const reVerified = await assistantManageProject(
      host.paseo,
      ctx.settings,
      {
        ...ctx.origin,
        workspaceId: ctx.workspaceId,
        action: "update_progress",
        recordVerification: { repoAlias: "svc-a", kind: "test", status: "passed", summary: "svc-a 新范围复验通过" },
        acceptanceStatus: "verified",
      },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    assert.equal(reVerified.workspace.projectState?.acceptanceStatus, "verified");
    assert.equal(reVerified.workspace.projectState?.stage, "verified");
  });

  it("CROSS-6: agent.turn.after 真实 failed outcome 在 verified 后触发必须失效验收，且普通咨询路由仍 0 建区", async () => {
    const tmp = await mkTmpDir("abc-cross-6-");
    const repoA = createTempGitRepo(tmp, "svc-a", { "AGENTS.md": "# A\n" });
    const host = createCrossHost(tmp);
    const ctx = await seedReadyWorkspace({
      tmp,
      host,
      taskKey: "task:cross-6",
      repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/c6-a" }],
    });

    // 普通咨询严格不建区、不创执行者
    const consult = await assistantRouteTask(
      host.paseo,
      ctx.settings,
      {
        routeIntent: "consultation",
        requirementText: "帮我解释一下多仓路由机制，不要建区",
        origin: { ...ctx.origin, taskKey: "task:cross-6-consult" },
      },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    assert.equal(consult.routeKind, "consultation");
    assert.equal(consult.workspaceCreated, false);

    host.pushUserAuth(ctx.meta, ctx.workspaceId, "auth-c6");
    await assistantManageProject(
      host.paseo,
      ctx.settings,
      { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "auth-c6" },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    const stds = await assistantGetRepoStandards(host.paseo, { ...ctx.origin, workspaceId: ctx.workspaceId }, { index: ctx.index });
    const bound = await assistantManageProject(
      host.paseo,
      ctx.settings,
      {
        ...ctx.origin,
        workspaceId: ctx.workspaceId,
        action: "bind_executor",
        repoAlias: "svc-a",
        expectedStandardsDigest: stds.repos[0]!.standards.digest,
        taskPrompt: "完成改动并自测",
        spawn: { provider: "antigravity/gemini-pro" },
      },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    // 完工并验收通过
    await assistantManageProject(
      host.paseo,
      ctx.settings,
      {
        ...ctx.origin,
        workspaceId: ctx.workspaceId,
        action: "update_progress",
        repoAlias: "svc-a",
        executorStatus: "completed",
        recordVerification: { repoAlias: "svc-a", kind: "test", status: "passed", summary: "全过" },
        acceptanceStatus: "verified",
      },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );

    // 通过真实 registerPlugin 的 agent.turn.after 注入 failed outcome
    const hooks = new Map<string, Array<(payload: unknown, c: { paseo: unknown }) => Promise<unknown>>>();
    const fakeServer = {
      registerSettings: () => ({ read: async () => ({ status: "ready", values: ctx.settings }), subscribe: () => () => {} }),
      handle: () => {},
      notifications: { notify: async () => ({ delivered: false }) },
      addHook: (name: string, fn: (payload: unknown, c: { paseo: unknown }) => Promise<unknown>) => {
        const arr = hooks.get(name) ?? [];
        arr.push(fn);
        hooks.set(name, arr);
        return () => {};
      },
    };
    const bridgeDir = path.join(tmp, "bridge-c6");
    await fsp.mkdir(bridgeDir, { recursive: true });
    const prevEnv = process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR;
    process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR = bridgeDir;
    const dispose = registerPlugin(fakeServer as unknown as PluginServerContext);
    try {
      const turnAfterFns = hooks.get("agent.turn.after") ?? [];
      assert.ok(turnAfterFns.length > 0);
      for (const fn of turnAfterFns) {
        await fn(
          {
            agent: { id: bound.boundExecutor!.agentId, workspaceId: ctx.workspaceId },
            turnId: "turn-fail-1",
            outcome: { kind: "failed", error: { code: "E_TEST", message: "后续回归失败" } },
          },
          { paseo: host.paseo },
        );
      }
    } finally {
      dispose?.();
      if (prevEnv === undefined) delete process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR;
      else process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR = prevEnv;
    }

    const finalMeta = MultiRepoMetaSchema.parse(host.workspaces.get(ctx.workspaceId)!.metadata.multiRepo);
    assert.equal(finalMeta.projectState?.members[0]?.executor?.status, "failed");
    assert.equal(finalMeta.projectState?.acceptanceStatus, "unverified", "verified 后执行者 failed 必须自动失效验收");
    assert.equal(finalMeta.projectState?.stage, "blocked", "执行者 failed 后派生态应收敛为 blocked，绝不保留 verified");
  });

  // ============================================================================
  // R03 / R04 / R12 专项回归
  // ============================================================================

  it("R03: project_led 首发消息超时保留主控 ID，同确认重试与 retryPlanningSession 均不建第二主控且支持对账收敛", async () => {
    const tmp = await mkTmpDir("abc-r03-lead-");
    const repoA = createTempGitRepo(tmp, "svc-a", { "AGENTS.md": "# A rules\n" });
    const host = createCrossHost(tmp);
    const ctx = await seedReadyWorkspace({
      tmp,
      host,
      taskKey: "task:r03-timeout-not-written",
      ledMode: "project_led",
      repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/r03-a" }],
    });

    host.pushUserAuth(ctx.meta, ctx.workspaceId, "auth-r03-1");
    host.setSendMode("timeout_not_written");

    // 1) 首次 authorize_dev：建出 lead-1 后先落盘 ID 再首发；首发超时必须保留 agentId，不丢失也不归档
    let persistedBeforeSend = "";
    const origCreate = host.paseo.agents!.create!;
    let leadCreateCount = 0;
    host.setOnAgentCreate(async (opts, def) => {
      const rec = await def();
      if ((opts.metadata as Record<string, unknown> | undefined)?.multiRepoRole === "lead") {
        leadCreateCount += 1;
      }
      return rec;
    });
    void origCreate;

    const firstRes = await assistantManageProject(
      host.paseo,
      ctx.settings,
      { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "auth-r03-1" },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    const lead1Id = firstRes.workspace.devLeadSession?.agentId;
    assert.ok(lead1Id, "首发超时后必须保留已创建的主控 agentId");
    persistedBeforeSend = lead1Id;
    assert.equal(firstRes.workspace.devLeadSession?.status, "failed");
    assert.equal(firstRes.workspace.devLeadSession?.initialPromptStatus, "delivery_unknown");
    assert.equal(leadCreateCount, 1);
    assert.equal(host.archivedIds.length, 0);

    // 2) 时间线暂不可核对时，重复 authorize_dev 与 retryPlanningSession("dev_lead") 均禁止建第二主控、禁止盲重发
    host.setOnTimelineRefetch(async (agentId, _opts, def) => {
      if (agentId === lead1Id) throw new Error("timeline unavailable");
      return await def();
    });
    const sendCountBeforeUnknown = host.agents.get(lead1Id)!.sentPrompts.length;
    const unknownRetryAuth = await assistantManageProject(
      host.paseo,
      ctx.settings,
      { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "auth-r03-1" },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    assert.equal(unknownRetryAuth.workspace.devLeadSession?.agentId, persistedBeforeSend);
    assert.equal(unknownRetryAuth.workspace.devLeadSession?.status, "failed");
    assert.equal(leadCreateCount, 1, "时间线不可核对时同确认重试绝不得建第二主控");
    assert.equal(host.agents.get(lead1Id)!.sentPrompts.length, sendCountBeforeUnknown, "时间线未知时不得盲重发");

    const unknownRetryPlan = await retryPlanningSession(
      host.paseo,
      ctx.settings,
      { workspaceId: ctx.workspaceId, target: "dev_lead" },
      { registry: ctx.planningRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    assert.equal(unknownRetryPlan.meta.devLeadSession?.agentId, persistedBeforeSend);
    assert.equal(unknownRetryPlan.meta.devLeadSession?.status, "failed");
    assert.equal(leadCreateCount, 1, "时间线不可核对时 retryPlanningSession 绝不得建第二主控");

    // 3) 恢复时间线可见（确认原消息未落盘）并恢复 send 成功：普通确认重试向原主控补发首消息并收敛 active，仍仅 1 个主控
    host.setOnTimelineRefetch(undefined);
    host.setSendMode("ok");
    const recoveredRes = await assistantManageProject(
      host.paseo,
      ctx.settings,
      { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "auth-r03-1" },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    assert.equal(recoveredRes.workspace.devLeadSession?.agentId, persistedBeforeSend);
    assert.equal(recoveredRes.workspace.devLeadSession?.status, "active");
    assert.equal(recoveredRes.workspace.devLeadSession?.initialPromptStatus, "sent");
    assert.equal(leadCreateCount, 1, "成功收敛路径全程仅允许创建 1 个主控");
    assert.equal(host.archivedIds.length, 0);

    // 4) 另一独立工作区：首消息已实际落盘但回执超时 -> retryPlanningSession 直接对账升级 active，不新建也不重复发消息
    const ctx2 = await seedReadyWorkspace({
      tmp,
      host,
      taskKey: "task:r03-timeout-written",
      ledMode: "project_led",
      repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/r03-b" }],
    });
    host.pushUserAuth(ctx2.meta, ctx2.workspaceId, "auth-r03-2");
    host.setSendMode("timeout_written");
    const writtenTimeoutRes = await assistantManageProject(
      host.paseo,
      ctx2.settings,
      { ...ctx2.origin, workspaceId: ctx2.workspaceId, action: "authorize_dev", userMessageId: "auth-r03-2" },
      { planningRegistry: ctx2.planningRegistry, routeRegistry: ctx2.routeRegistry, index: ctx2.index, assistantEventHub: ctx2.hub },
    );
    const lead2Id = writtenTimeoutRes.workspace.devLeadSession?.agentId!;
    assert.ok(lead2Id);
    assert.equal(writtenTimeoutRes.workspace.devLeadSession?.status, "failed");
    assert.equal(host.agents.get(lead2Id)!.sentPrompts.length, 1);

    host.setSendMode("ok");
    const reconciledRetry = await retryPlanningSession(
      host.paseo,
      ctx2.settings,
      { workspaceId: ctx2.workspaceId, target: "dev_lead" },
      { registry: ctx2.planningRegistry, index: ctx2.index, assistantEventHub: ctx2.hub },
    );
    assert.equal(reconciledRetry.meta.devLeadSession?.agentId, lead2Id);
    assert.equal(reconciledRetry.meta.devLeadSession?.status, "active");
    assert.equal(reconciledRetry.meta.devLeadSession?.initialPromptStatus, "sent");
    assert.equal(host.agents.get(lead2Id)!.sentPrompts.length, 1, "时间线已命中原首消息时直接对账激活，不重复 send");
    assert.equal(leadCreateCount, 2, "两个工作区各自仅创建 1 位主控");
  });

  it("R04: project_led 旧派工工具复用规范/授权/唯一绑定（并发无规范仓零创建、正常派单可追踪、普通非助理旧链不变）", async () => {
    const tmp = await mkTmpDir("abc-r04-lead-spawn-");
    const repoGood = createTempGitRepo(tmp, "svc-good", { "AGENTS.md": "# Good rules\n" });
    const repoBare = createTempGitRepo(tmp, "svc-bare", { "README.md": "# No standards\n" });
    const host = createCrossHost(tmp);
    const ctx = await seedReadyWorkspace({
      tmp,
      host,
      taskKey: "task:r04-lead-spawn",
      ledMode: "project_led",
      repos: [
        { alias: "svc-good", projectId: "p-good", repoRoot: repoGood, branch: "feat/r04-good" },
        { alias: "svc-bare", projectId: "p-bare", repoRoot: repoBare, branch: "feat/r04-bare" },
      ],
    });

    host.pushUserAuth(ctx.meta, ctx.workspaceId, "auth-r04-1");
    const authRes = await assistantManageProject(
      host.paseo,
      ctx.settings,
      { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "auth-r04-1" },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    const leadId = authRes.workspace.devLeadSession!.agentId!;
    assert.equal(authRes.workspace.devLeadSession?.status, "active");

    const openHandler = createAgentOpenBeforeHandler(ctx.index, undefined, {
      projectsMemoryRootDir: path.join(tmp, "no-memory"),
      planningDeps: { assistantEventHub: ctx.hub },
    });
    const leadOpen = await openHandler(
      {
        agentId: leadId,
        workspaceId: ctx.workspaceId,
        cwd: ctx.meta.rootDir,
        provider: "antigravity/gemini-pro",
        tools: [],
        env: {},
        metadata: { multiRepoRole: "lead", multiRepoWorkspaceId: ctx.workspaceId },
        labels: { "paseo.multi-repo.role": "lead" },
        background: false,
        reason: "resume",
        purpose: "interactive",
      } as unknown as PluginSessionOpenRequest,
      host.paseo as unknown as Parameters<typeof openHandler>[1],
    );
    const spawnTool = leadOpen?.tools.find((t) => t.name === "multi_repo_spawn_service_agent");
    assert.ok(spawnTool, "已激活 project_led 唯一主控应获得 multi_repo_spawn_service_agent");

    const leadToolCtx = {
      agent: {
        id: leadId,
        parentAgentId: null,
        workspaceId: ctx.workspaceId,
        cwd: ctx.meta.rootDir,
        provider: "antigravity/gemini-pro",
        title: "Unique Lead",
        background: false,
        metadata: { multiRepoRole: "lead", multiRepoWorkspaceId: ctx.workspaceId },
      },
      paseo: host.paseo as never,
      signal: new AbortController().signal,
    };

    // 1) 并发两次派工至无规范仓 svc-bare：全部拒绝 STANDARDS_UNVERIFIABLE，0 创建，0 绑定
    const agentsBeforeBare = host.agents.size;
    const bareResults = await Promise.all([
      spawnTool.execute({ repoAlias: "svc-bare", title: "无规范1", prompt: "do bare 1" }, leadToolCtx),
      spawnTool.execute({ repoAlias: "svc-bare", title: "无规范2", prompt: "do bare 2" }, leadToolCtx),
    ]);
    assert.equal(bareResults[0]!.isError, true);
    assert.equal(bareResults[1]!.isError, true);
    assert.match(bareResults[0]!.text ?? "", /STANDARDS_UNVERIFIABLE/);
    assert.match(bareResults[1]!.text ?? "", /STANDARDS_UNVERIFIABLE/);
    assert.equal(host.agents.size, agentsBeforeBare, "并发派工无规范仓必须零创建");
    const metaAfterBare = MultiRepoMetaSchema.parse(host.workspaces.get(ctx.workspaceId)!.metadata.multiRepo);
    assert.equal(
      metaAfterBare.projectState?.members.find((m) => m.alias === "svc-bare")?.executor,
      undefined,
      "无规范仓不得写入执行者绑定",
    );

    // 2) 并发两次派工至有规范仓 svc-good：仅创建 1 个 Worker 并原子落盘绑定，第二次拒收 EXECUTOR_ALREADY_BOUND
    const workerCreateEntered = createDeferred<void>();
    const releaseWorkerCreate = createDeferred<void>();
    let goodWorkerCreates = 0;
    host.setOnAgentCreate(async (opts, def) => {
      if ((opts.metadata as Record<string, unknown> | undefined)?.multiRepoRole === "service-worker") {
        goodWorkerCreates += 1;
        if (goodWorkerCreates === 1) {
          workerCreateEntered.resolve();
          await releaseWorkerCreate.promise;
        }
      }
      return await def();
    });

    const pGood1 = spawnTool.execute({ repoAlias: "svc-good", title: "有规范1", prompt: "implement A" }, leadToolCtx);
    await workerCreateEntered.promise;
    const pGood2 = spawnTool.execute({ repoAlias: "svc-good", title: "有规范2", prompt: "implement B" }, leadToolCtx);
    const resGood2 = await pGood2;
    releaseWorkerCreate.resolve();
    const resGood1 = await pGood1;
    host.setOnAgentCreate(undefined);

    assert.equal(resGood1.isError, undefined, "首笔合法派工应成功");
    assert.equal(resGood2.isError, true, "同仓并发第二笔派工必须被单飞门禁拒绝");
    assert.match(resGood2.text ?? "", /EXECUTOR_ALREADY_BOUND/);
    assert.equal(goodWorkerCreates, 1, "同仓并发仅允许创建 1 名执行者");

    const spawnedWorkerId = (resGood1.structuredContent as { agentId?: string }).agentId!;
    assert.ok(spawnedWorkerId);
    const metaAfterGood = MultiRepoMetaSchema.parse(host.workspaces.get(ctx.workspaceId)!.metadata.multiRepo);
    const boundGood = metaAfterGood.projectState?.members.find((m) => m.alias === "svc-good")?.executor;
    assert.equal(boundGood?.agentId, spawnedWorkerId, "project_led 派工必须落盘唯一 executor 绑定");
    assert.equal(boundGood?.standardsVerified, true);
    assert.equal(boundGood?.status, "running");

    // 3) 通过真实 registerPlugin 的 agent.turn.after 验证该派工执行者可被追踪认领并推进状态
    const hooks = new Map<string, Array<(payload: unknown, c: { paseo: unknown }) => Promise<unknown>>>();
    const fakeServer = {
      registerSettings: () => ({ read: async () => ({ status: "ready", values: ctx.settings }), subscribe: () => () => {} }),
      handle: () => {},
      notifications: { notify: async () => ({ delivered: false }) },
      addHook: (name: string, fn: (payload: unknown, c: { paseo: unknown }) => Promise<unknown>) => {
        const arr = hooks.get(name) ?? [];
        arr.push(fn);
        hooks.set(name, arr);
        return () => {};
      },
    };
    const bridgeDir = path.join(tmp, "bridge-r04");
    await fsp.mkdir(bridgeDir, { recursive: true });
    const prevEnv = process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR;
    process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR = bridgeDir;
    const dispose = registerPlugin(fakeServer as unknown as PluginServerContext);
    try {
      for (const fn of hooks.get("agent.turn.after") ?? []) {
        await fn(
          {
            agent: { id: spawnedWorkerId, workspaceId: ctx.workspaceId },
            turnId: "turn-r04-ok",
            outcome: { kind: "completed" },
          },
          { paseo: host.paseo },
        );
      }
    } finally {
      dispose?.();
      if (prevEnv === undefined) delete process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR;
      else process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR = prevEnv;
    }
    const metaAfterTurn = MultiRepoMetaSchema.parse(host.workspaces.get(ctx.workspaceId)!.metadata.multiRepo);
    assert.equal(
      metaAfterTurn.projectState?.members.find((m) => m.alias === "svc-good")?.executor?.status,
      "completed",
      "index.server.ts agent.turn.after 必须能认领并更新 project_led 旧派工工具创建的执行者回合状态",
    );

    // 4) 普通非助理多仓旧链保持不变：无 assistantOrigin 的无规范仓仍可直接派工
    const legacyWsId = "ws_legacy_r04";
    const legacyRoot = path.join(tmp, "legacy-r04-root");
    const legacyWt = path.join(legacyRoot, "svc-bare");
    await fsp.mkdir(legacyRoot, { recursive: true });
    execFileSync("git", ["worktree", "add", "-b", "feat/legacy-r04", legacyWt, "main"], { cwd: repoBare, stdio: "ignore" });
    const legacyMeta = MultiRepoMetaSchema.parse({
      version: 1,
      kind: "multi-repo",
      slug: "legacy-r04",
      rootDir: legacyRoot,
      repos: [
        {
          id: "repo-legacy-1",
          projectId: "p-bare",
          alias: "svc-bare",
          repoRoot: repoBare,
          worktreePath: legacyWt,
          baseBranch: "main",
          branch: "feat/legacy-r04",
        },
      ],
    });
    host.workspaces.set(legacyWsId, { id: legacyWsId, directory: legacyRoot, name: "legacy", metadata: { multiRepo: legacyMeta } });
    ctx.index.set(legacyWsId, legacyMeta);
    const legacyOpen = await openHandler(
      {
        agentId: "legacy-lead-1",
        workspaceId: legacyWsId,
        cwd: legacyRoot,
        provider: "antigravity/gemini-pro",
        tools: [],
        env: {},
        metadata: { multiRepoRole: "lead" },
        labels: {},
        background: false,
        reason: "resume",
        purpose: "interactive",
      } as unknown as PluginSessionOpenRequest,
      host.paseo as unknown as Parameters<typeof openHandler>[1],
    );
    const legacySpawn = legacyOpen?.tools.find((t) => t.name === "multi_repo_spawn_service_agent")!;
    const legacyRes = await legacySpawn.execute(
      { repoAlias: "svc-bare", title: "普通多仓派工", prompt: "legacy work" },
      {
        agent: {
          id: "legacy-lead-1",
          parentAgentId: null,
          workspaceId: legacyWsId,
          cwd: legacyRoot,
          provider: "antigravity/gemini-pro",
          title: "Legacy Lead",
          background: false,
          metadata: { multiRepoRole: "lead" },
        },
        paseo: host.paseo as never,
        signal: new AbortController().signal,
      },
    );
    assert.equal(legacyRes.isError, undefined, "普通非助理多仓旧派工链必须保持兼容不变");
  });

  it("R12: 助理参考仓严禁写模式、不可保证只读时仅查询不建会话，且 multi_repo_open_terminal 拒开终端/命令", async () => {
    const tmp = await mkTmpDir("abc-r12-ref-");
    const repoRef = createTempGitRepo(tmp, "svc-ref", { "AGENTS.md": "# Ref rules\n" });
    const host = createCrossHost(tmp);

    // 1) assistant_led: 宿主 listModes 缺失时禁止仅换标签创建参考仓会话，但只读查询/规范查询仍可正常使用
    const ctxAssist = await seedReadyWorkspace({
      tmp,
      host,
      taskKey: "task:r12-assist",
      ledMode: "assistant_led",
      repos: [{ alias: "svc-ref", projectId: "p-ref", repoRoot: repoRef, branch: "feat/r12-a", role: "reference" }],
    });
    host.pushUserAuth(ctxAssist.meta, ctxAssist.workspaceId, "auth-r12-a");
    await assistantManageProject(
      host.paseo,
      ctxAssist.settings,
      { ...ctxAssist.origin, workspaceId: ctxAssist.workspaceId, action: "authorize_dev", userMessageId: "auth-r12-a" },
      { planningRegistry: ctxAssist.planningRegistry, routeRegistry: ctxAssist.routeRegistry, index: ctxAssist.index, assistantEventHub: ctxAssist.hub },
    );
    const stds = await assistantGetRepoStandards(
      host.paseo,
      { ...ctxAssist.origin, workspaceId: ctxAssist.workspaceId },
      { index: ctxAssist.index },
    );
    const refDigest = stds.repos[0]!.standards.digest;

    const agentsBefore = host.agents.size;
    host.setListModesImpl(null);
    await assert.rejects(
      () =>
        assistantManageProject(
          host.paseo,
          ctxAssist.settings,
          {
            ...ctxAssist.origin,
            workspaceId: ctxAssist.workspaceId,
            action: "bind_executor",
            repoAlias: "svc-ref",
            expectedStandardsDigest: refDigest,
            allowReferenceReadonly: true,
            taskPrompt: "无 listModes 能力不得建会话",
            spawn: { provider: "antigravity/gemini-pro", modeId: "read-only" },
          },
          { planningRegistry: ctxAssist.planningRegistry, routeRegistry: ctxAssist.routeRegistry, index: ctxAssist.index, assistantEventHub: ctxAssist.hub },
        ),
      /REFERENCE_REPO_READONLY_UNENFORCEABLE/,
    );
    assert.equal(host.agents.size, agentsBefore, "宿主无法保证只读模式时不得创建任何参考仓会话");

    // 无法保证只读时仍可使用只读查询接口
    const queryRes = await assistantQueryWorkspace(
      host.paseo,
      { ...ctxAssist.origin, workspaceId: ctxAssist.workspaceId },
      { index: ctxAssist.index },
    );
    assert.equal(queryRes.found, true);

    // 绑定已有非只读会话到参考仓也必须被拒
    host.setListModesImpl(async () => ({ modes: [{ id: "read-only" }, { id: "plan" }] }));
    host.agents.set("ag_existing_writable", {
      id: "ag_existing_writable",
      provider: "antigravity/gemini-pro",
      workspaceId: ctxAssist.workspaceId,
      cwd: ctxAssist.meta.repos[0]!.worktreePath,
      title: "Writable Agent",
      status: "idle",
      metadata: {},
      labels: {},
      sentPrompts: [],
      timeline: [],
    });
    await assert.rejects(
      () =>
        assistantManageProject(
          host.paseo,
          ctxAssist.settings,
          {
            ...ctxAssist.origin,
            workspaceId: ctxAssist.workspaceId,
            action: "bind_executor",
            repoAlias: "svc-ref",
            expectedStandardsDigest: refDigest,
            allowReferenceReadonly: true,
            executorAgentId: "ag_existing_writable",
          },
          { planningRegistry: ctxAssist.planningRegistry, routeRegistry: ctxAssist.routeRegistry, index: ctxAssist.index, assistantEventHub: ctxAssist.hub },
        ),
      /REFERENCE_REPO_READONLY_UNENFORCEABLE/,
    );

    // 2) project_led: 唯一项目主控在参考仓调用 multi_repo_open_terminal（带命令与不带命令）均严格拒收，0 终端创建
    const ctxProj = await seedReadyWorkspace({
      tmp,
      host,
      taskKey: "task:r12-proj",
      ledMode: "project_led",
      repos: [{ alias: "svc-ref", projectId: "p-ref", repoRoot: repoRef, branch: "feat/r12-p", role: "reference" }],
    });
    host.pushUserAuth(ctxProj.meta, ctxProj.workspaceId, "auth-r12-p");
    const projAuth = await assistantManageProject(
      host.paseo,
      ctxProj.settings,
      { ...ctxProj.origin, workspaceId: ctxProj.workspaceId, action: "authorize_dev", userMessageId: "auth-r12-p" },
      { planningRegistry: ctxProj.planningRegistry, routeRegistry: ctxProj.routeRegistry, index: ctxProj.index, assistantEventHub: ctxProj.hub },
    );
    const projLeadId = projAuth.workspace.devLeadSession!.agentId!;
    const openHandler = createAgentOpenBeforeHandler(ctxProj.index);
    const opened = await openHandler(
      {
        agentId: projLeadId,
        workspaceId: ctxProj.workspaceId,
        cwd: ctxProj.meta.rootDir,
        provider: "antigravity/gemini-pro",
        tools: [],
        env: {},
        metadata: { multiRepoRole: "lead", multiRepoWorkspaceId: ctxProj.workspaceId },
        labels: { "paseo.multi-repo.role": "lead" },
        background: false,
        reason: "resume",
        purpose: "interactive",
      } as unknown as PluginSessionOpenRequest,
      host.paseo as unknown as Parameters<typeof openHandler>[1],
    );
    const termTool = opened?.tools.find((t) => t.name === "multi_repo_open_terminal");
    assert.ok(termTool);

    const termCtx = {
      agent: {
        id: projLeadId,
        parentAgentId: null,
        workspaceId: ctxProj.workspaceId,
        cwd: ctxProj.meta.rootDir,
        provider: "antigravity/gemini-pro",
        title: "Proj Lead",
        background: false,
        metadata: { multiRepoRole: "lead", multiRepoWorkspaceId: ctxProj.workspaceId },
      },
      paseo: host.paseo as never,
      signal: new AbortController().signal,
    };
    const termCmdRes = await termTool.execute({ repoAlias: "svc-ref", command: "fixture-placeholder" }, termCtx);
    assert.equal(termCmdRes.isError, true, "参考仓禁止经终端执行命令");
    assert.match(termCmdRes.text ?? "", /REFERENCE_REPO_READONLY/);

    const termShellRes = await termTool.execute({ repoAlias: "svc-ref" }, termCtx);
    assert.equal(termShellRes.isError, true, "参考仓禁止打开交互终端");
    assert.match(termShellRes.text ?? "", /REFERENCE_REPO_READONLY/);
    assert.equal(host.createdTerminals.length, 0, "参考仓绝不得调用宿主 terminals.create");
  });

  it("R03 回归: 落盘失败补偿与未确认禁建 + SDK startCursor 逐页与缺口拒补 + 补发前锁内复核与并发防重", async () => {
    const tmp = await mkTmpDir("abc-r03-gaps-");
    const repoA = createTempGitRepo(tmp, "svc-a", { "AGENTS.md": "# A\n" });
    const repoB = createTempGitRepo(tmp, "svc-b", { "AGENTS.md": "# B\n" });
    const host = createCrossHost(tmp);

    // 1) retryPlanningSession 落盘新主控 ID 失败：确认回收后清理并允许下次新建；未确认回收时保留编号并阻止两个入口再建
    const ctx1 = await seedReadyWorkspace({
      tmp,
      host,
      taskKey: "task:r03-early-persist-retry",
      ledMode: "project_led",
      repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/r03-ep-1" }],
    });
    host.pushUserAuth(ctx1.meta, ctx1.workspaceId, "auth-ep-1");
    await assistantManageProject(
      host.paseo,
      ctx1.settings,
      { ...ctx1.origin, workspaceId: ctx1.workspaceId, action: "authorize_dev", userMessageId: "auth-ep-1", launchProjectLeadIfProjectLed: false },
      { planningRegistry: ctx1.planningRegistry, routeRegistry: ctx1.routeRegistry, index: ctx1.index, assistantEventHub: ctx1.hub },
    );
    const origWsRef = host.paseo.workspaces!.ref!.bind(host.paseo.workspaces);
    let failOnCreatedLeadWsId: string | null = ctx1.workspaceId;
    host.paseo.workspaces!.ref = ((wsId: string) => {
      const handle = origWsRef(wsId);
      return {
        ...handle,
        setMetadata: async (patch: Record<string, unknown>) => {
          const nextMr = patch.multiRepo as MultiRepoMeta | undefined;
          if (
            failOnCreatedLeadWsId === wsId &&
            nextMr?.devLeadSession?.status === "creating" &&
            Boolean(nextMr.devLeadSession.agentId)
          ) {
            failOnCreatedLeadWsId = null;
            throw new Error("simulated persist failure");
          }
          return await handle.setMetadata!(patch);
        },
      };
    }) as NonNullable<typeof host.paseo.workspaces>["ref"];
    try {
      const createdLeads1: string[] = [];
      host.setOnAgentCreate(async (opts, def) => {
        const rec = await def();
        if ((opts.metadata as Record<string, unknown> | undefined)?.multiRepoRole === "lead") createdLeads1.push(rec.id);
        return rec;
      });
      await assert.rejects(
        () => retryPlanningSession(host.paseo, ctx1.settings, { workspaceId: ctx1.workspaceId, target: "dev_lead" }, { registry: ctx1.planningRegistry, index: ctx1.index, assistantEventHub: ctx1.hub }),
        /simulated persist failure/,
      );
      assert.equal(createdLeads1.length, 1);
      assert.deepEqual(host.archivedIds, [createdLeads1[0]], "retry 落盘失败必须确认回收原会话");
      assert.equal(host.agents.get(createdLeads1[0]!)!.sentPrompts.length, 0, "落盘失败会话不得发送首消息");

      const retryOk = await retryPlanningSession(
        host.paseo,
        ctx1.settings,
        { workspaceId: ctx1.workspaceId, target: "dev_lead" },
        { registry: ctx1.planningRegistry, index: ctx1.index, assistantEventHub: ctx1.hub },
      );
      assert.equal(createdLeads1.length, 2);
      assert.equal(retryOk.meta.devLeadSession?.agentId, createdLeads1[1]);
      assert.equal(retryOk.meta.devLeadSession?.status, "active");

      // 2) authorize_dev 入口落盘失败且回收未确认 -> 保留待核对编号并阻止 authorize_dev / retryPlanningSession 再建
      const ctx2 = await seedReadyWorkspace({
        tmp,
        host,
        taskKey: "task:r03-early-persist-unconfirmed",
        ledMode: "project_led",
        repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/r03-ep-2" }],
      });
      host.pushUserAuth(ctx2.meta, ctx2.workspaceId, "auth-ep-2");
      let unconfirmedId = "";
      host.setOnAgentCreate(async (opts, def) => {
        const rec = await def();
        if ((opts.metadata as Record<string, unknown> | undefined)?.multiRepoRole === "lead") unconfirmedId = rec.id;
        return rec;
      });
      const origRef = host.paseo.agents!.ref!.bind(host.paseo.agents);
      let blockArchive = true;
      host.paseo.agents!.ref = ((id: string) => {
        const handle = origRef(id);
        return {
          ...handle,
          archive: async () => {
            if (blockArchive && id === unconfirmedId) throw new Error("archive offline");
            return await handle.archive!();
          },
        };
      }) as NonNullable<typeof host.paseo.agents>["ref"];
      failOnCreatedLeadWsId = ctx2.workspaceId;
      await assert.rejects(
        () =>
          assistantManageProject(
            host.paseo,
            ctx2.settings,
            { ...ctx2.origin, workspaceId: ctx2.workspaceId, action: "authorize_dev", userMessageId: "auth-ep-2" },
            { planningRegistry: ctx2.planningRegistry, routeRegistry: ctx2.routeRegistry, index: ctx2.index, assistantEventHub: ctx2.hub },
          ),
        /PROJECT_LEAD_CLEANUP_UNCONFIRMED/,
      );
      assert.ok(unconfirmedId);
      assert.equal(host.agents.get(unconfirmedId)!.sentPrompts.length, 0);
      assert.equal(ctx2.planningRegistry.unconfirmedDevLeadAgents.get(ctx2.workspaceId)?.agentId, unconfirmedId);
      const countBeforeBlock = host.agents.size;
      await assert.rejects(
        () => retryPlanningSession(host.paseo, ctx2.settings, { workspaceId: ctx2.workspaceId, target: "dev_lead" }, { registry: ctx2.planningRegistry, index: ctx2.index, assistantEventHub: ctx2.hub }),
        /PROJECT_LEAD_CLEANUP_UNCONFIRMED/,
      );
      await assert.rejects(
        () =>
          assistantManageProject(
            host.paseo,
            ctx2.settings,
            { ...ctx2.origin, workspaceId: ctx2.workspaceId, action: "authorize_dev", userMessageId: "auth-ep-2" },
            { planningRegistry: ctx2.planningRegistry, routeRegistry: ctx2.routeRegistry, index: ctx2.index, assistantEventHub: ctx2.hub },
          ),
        /PROJECT_LEAD_CLEANUP_UNCONFIRMED/,
      );
      assert.equal(host.agents.size, countBeforeBlock, "未确认回收前两个入口都必须阻止新建");
      blockArchive = false;
      host.paseo.agents!.ref = origRef;

      // 3) SDK 对象游标 startCursor 分页命中 + gap/staleCursor/缺 hasOlder 不补发
      const ctx3 = await seedReadyWorkspace({
        tmp,
        host,
        taskKey: "task:r03-cursor-gap",
        ledMode: "project_led",
        repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/r03-cur" }],
      });
      host.pushUserAuth(ctx3.meta, ctx3.workspaceId, "auth-cur");
      host.setOnAgentCreate(undefined);
      host.setSendMode("timeout_written");
      const first3 = await assistantManageProject(
        host.paseo,
        ctx3.settings,
        { ...ctx3.origin, workspaceId: ctx3.workspaceId, action: "authorize_dev", userMessageId: "auth-cur" },
        { planningRegistry: ctx3.planningRegistry, routeRegistry: ctx3.routeRegistry, index: ctx3.index, assistantEventHub: ctx3.hub },
      );
      const lead3Id = first3.workspace.devLeadSession!.agentId!;
      const savedPrompt = host.agents.get(lead3Id)!.timeline[0]!;
      const seenCursors: unknown[] = [];
      host.setOnTimelineRefetch(async (agentId, opts, def) => {
        if (agentId !== lead3Id) return await def();
        if (opts?.direction === "before") {
          seenCursors.push(opts.cursor);
          const cur = opts.cursor as { epoch?: string; seq?: number } | undefined;
          assert.equal(cur?.epoch, "ep-cur");
          assert.equal(cur?.seq, 2);
          return { entries: [savedPrompt], hasOlder: false, gap: false, staleCursor: false, reset: false, error: null, startCursor: { epoch: "ep-cur", seq: 1 } };
        }
        return {
          entries: Array.from({ length: 100 }, (_, i) => ({ timestamp: new Date().toISOString(), seqStart: i + 2, seqEnd: i + 2, item: { type: "assistant_message", text: "noise" } })),
          hasOlder: true,
          gap: false,
          staleCursor: false,
          reset: false,
          error: null,
          startCursor: { epoch: "ep-cur", seq: 2 },
        };
      });
      const recCursor = await retryPlanningSession(
        host.paseo,
        ctx3.settings,
        { workspaceId: ctx3.workspaceId, target: "dev_lead" },
        { registry: ctx3.planningRegistry, index: ctx3.index, assistantEventHub: ctx3.hub },
      );
      assert.deepEqual(seenCursors, [{ epoch: "ep-cur", seq: 2 }]);
      assert.equal(recCursor.meta.devLeadSession?.status, "active");
      assert.equal(host.agents.get(lead3Id)!.sentPrompts.length, 1, "跨页命中必须零重发");

      // gap=true & hasOlder=false / staleCursor / 缺 hasOlder 均保持 failed 不补发
      const ctx3b = await seedReadyWorkspace({
        tmp,
        host,
        taskKey: "task:r03-incomplete-pages",
        ledMode: "project_led",
        repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/r03-gap" }],
      });
      host.pushUserAuth(ctx3b.meta, ctx3b.workspaceId, "auth-gap");
      host.setSendMode("timeout_not_written");
      const first3b = await assistantManageProject(
        host.paseo,
        ctx3b.settings,
        { ...ctx3b.origin, workspaceId: ctx3b.workspaceId, action: "authorize_dev", userMessageId: "auth-gap" },
        { planningRegistry: ctx3b.planningRegistry, routeRegistry: ctx3b.routeRegistry, index: ctx3b.index, assistantEventHub: ctx3b.hub },
      );
      const lead3bId = first3b.workspace.devLeadSession!.agentId!;
      host.setSendMode("ok");
      for (const badPage of [
        { entries: [], hasOlder: false, gap: true, staleCursor: false, reset: false, error: null },
        { entries: [], hasOlder: false, gap: false, staleCursor: true, reset: false, error: null },
        { entries: [], gap: false, staleCursor: false, reset: false, error: null },
      ]) {
        host.setOnTimelineRefetch(async (agentId, _opts, def) => (agentId === lead3bId ? badPage : await def()));
        const r = await retryPlanningSession(
          host.paseo,
          ctx3b.settings,
          { workspaceId: ctx3b.workspaceId, target: "dev_lead" },
          { registry: ctx3b.planningRegistry, index: ctx3b.index, assistantEventHub: ctx3b.hub },
        );
        assert.equal(r.meta.devLeadSession?.status, "failed");
        assert.equal(r.meta.devLeadSession?.initialPromptStatus, "delivery_unknown");
      }
      assert.equal(host.agents.get(lead3bId)!.sentPrompts.length, 1, "不完整页/gap/staleCursor 一律不得补发");

      // 4) 对账 refetch 期间扩仓漂移：锁内复核拦截补发（不死锁、不发旧指令、确认归档后清理绑定）；同确认并发补发仅 1 次
      const ctx4 = await seedReadyWorkspace({
        tmp,
        host,
        taskKey: "task:r03-drift-before-resend",
        ledMode: "project_led",
        repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/r03-dr-a" }],
      });
      host.pushUserAuth(ctx4.meta, ctx4.workspaceId, "auth-dr");
      host.setSendMode("timeout_not_written");
      const first4 = await assistantManageProject(
        host.paseo,
        ctx4.settings,
        { ...ctx4.origin, workspaceId: ctx4.workspaceId, action: "authorize_dev", userMessageId: "auth-dr" },
        { planningRegistry: ctx4.planningRegistry, routeRegistry: ctx4.routeRegistry, index: ctx4.index, assistantEventHub: ctx4.hub },
      );
      const lead4Id = first4.workspace.devLeadSession!.agentId!;
      let expandedOnce = false;
      host.setSendMode("ok");
      host.setOnTimelineRefetch(async (agentId, _opts, def) => {
        if (agentId === lead4Id && !expandedOnce) {
          expandedOnce = true;
          await attachRepo(
            host.paseo,
            { workspaceId: ctx4.workspaceId, repo: { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/r03-dr-b" }, reason: "扩仓竞态" },
            { baseDir: ctx4.settings.workspaceBaseDir, index: ctx4.index },
          );
          return { entries: [], hasOlder: false, gap: false, staleCursor: false, reset: false, error: null };
        }
        return await def();
      });
      await assert.rejects(
        () =>
          assistantManageProject(
            host.paseo,
            ctx4.settings,
            { ...ctx4.origin, workspaceId: ctx4.workspaceId, action: "authorize_dev", userMessageId: "auth-dr" },
            { planningRegistry: ctx4.planningRegistry, routeRegistry: ctx4.routeRegistry, index: ctx4.index, assistantEventHub: ctx4.hub },
          ),
        /USER_AUTHORIZATION_SCOPE_CHANGED/,
      );
      assert.equal(host.agents.get(lead4Id)!.sentPrompts.length, 1, "扩仓漂移后绝不得发出旧指令");
      assert.ok(host.archivedIds.includes(lead4Id), "扩仓漂移后必须确认归档旧主控");
      const metaAfterDrift = MultiRepoMetaSchema.parse(host.workspaces.get(ctx4.workspaceId)!.metadata.multiRepo);
      assert.equal(metaAfterDrift.devLeadSession, undefined, "确认归档后必须清除旧主控绑定");

      // 并发同确认补发去重
      const ctx5 = await seedReadyWorkspace({
        tmp,
        host,
        taskKey: "task:r03-concurrent-resend",
        ledMode: "project_led",
        repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/r03-conc" }],
      });
      host.pushUserAuth(ctx5.meta, ctx5.workspaceId, "auth-conc");
      host.setSendMode("timeout_not_written");
      const first5 = await assistantManageProject(
        host.paseo,
        ctx5.settings,
        { ...ctx5.origin, workspaceId: ctx5.workspaceId, action: "authorize_dev", userMessageId: "auth-conc" },
        { planningRegistry: ctx5.planningRegistry, routeRegistry: ctx5.routeRegistry, index: ctx5.index, assistantEventHub: ctx5.hub },
      );
      const lead5Id = first5.workspace.devLeadSession!.agentId!;
      const refetchEntered = createDeferred<void>();
      const releaseRefetch = createDeferred<void>();
      host.setSendMode("ok");
      host.setOnTimelineRefetch(async (agentId, _opts, def) => {
        if (agentId === lead5Id) {
          refetchEntered.resolve();
          await releaseRefetch.promise;
          return { entries: [], hasOlder: false, gap: false, staleCursor: false, reset: false, error: null };
        }
        return await def();
      });
      const pAuthA = assistantManageProject(
        host.paseo,
        ctx5.settings,
        { ...ctx5.origin, workspaceId: ctx5.workspaceId, action: "authorize_dev", userMessageId: "auth-conc" },
        { planningRegistry: ctx5.planningRegistry, routeRegistry: ctx5.routeRegistry, index: ctx5.index, assistantEventHub: ctx5.hub },
      );
      await refetchEntered.promise;
      const pAuthB = assistantManageProject(
        host.paseo,
        ctx5.settings,
        { ...ctx5.origin, workspaceId: ctx5.workspaceId, action: "authorize_dev", userMessageId: "auth-conc" },
        { planningRegistry: ctx5.planningRegistry, routeRegistry: ctx5.routeRegistry, index: ctx5.index, assistantEventHub: ctx5.hub },
      );
      const pRetryDuringResend = retryPlanningSession(
        host.paseo,
        ctx5.settings,
        { workspaceId: ctx5.workspaceId, target: "dev_lead" },
        { registry: ctx5.planningRegistry, index: ctx5.index, assistantEventHub: ctx5.hub },
      );
      await assert.rejects(() => pRetryDuringResend, /PROJECT_LEAD_CREATING/);
      releaseRefetch.resolve();
      const [resA, resB] = await Promise.all([pAuthA, pAuthB]);
      assert.equal(resA.workspace.devLeadSession?.status, "active");
      assert.equal(resB.workspace.devLeadSession?.status, "active");
      assert.equal(host.agents.get(lead5Id)!.sentPrompts.length, 2, "同确认并发补发只允许额外发送 1 次");
    } finally {
      host.paseo.workspaces!.ref = origWsRef;
      host.setOnAgentCreate(undefined);
      host.setOnTimelineRefetch(undefined);
    }
  });

  it("R04 回归: 无 prompt 创建并先落盘绑定/索引再发送，首回合早于 send 返回结束不丢失败且不死锁", async () => {
    const tmp = await mkTmpDir("abc-r04-empty-first-");
    const repoGood = createTempGitRepo(tmp, "svc-good", { "AGENTS.md": "# Good rules\n" });
    const host = createCrossHost(tmp);
    const ctx = await seedReadyWorkspace({
      tmp,
      host,
      taskKey: "task:r04-early-turn-after",
      ledMode: "project_led",
      repos: [{ alias: "svc-good", projectId: "p-good", repoRoot: repoGood, branch: "feat/r04-ef" }],
    });
    host.pushUserAuth(ctx.meta, ctx.workspaceId, "auth-r04-ef");
    const authRes = await assistantManageProject(
      host.paseo,
      ctx.settings,
      { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "auth-r04-ef" },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    const leadId = authRes.workspace.devLeadSession!.agentId!;
    const hooks = new Map<string, Array<(payload: unknown, c: { paseo: unknown }) => Promise<unknown>>>();
    const fakeServer = {
      registerSettings: () => ({ read: async () => ({ status: "ready", values: ctx.settings }), subscribe: () => () => {} }),
      handle: () => {},
      notifications: { notify: async () => ({ delivered: false }) },
      addHook: (name: string, fn: (payload: unknown, c: { paseo: unknown }) => Promise<unknown>) => {
        const arr = hooks.get(name) ?? [];
        arr.push(fn);
        hooks.set(name, arr);
        return () => {};
      },
    };
    const bridgeDir = path.join(tmp, "bridge-r04-ef");
    await fsp.mkdir(bridgeDir, { recursive: true });
    const prevEnv = process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR;
    process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR = bridgeDir;
    const dispose = registerPlugin(fakeServer as unknown as PluginServerContext);
    try {
      const openReq = {
        agentId: leadId,
        workspaceId: ctx.workspaceId,
        cwd: ctx.meta.rootDir,
        provider: "antigravity/gemini-pro",
        tools: [],
        env: {},
        metadata: { multiRepoRole: "lead", multiRepoWorkspaceId: ctx.workspaceId },
        labels: { "paseo.multi-repo.role": "lead" },
        background: false,
        reason: "resume",
        purpose: "interactive",
      } as unknown as PluginSessionOpenRequest;
      let openedTools: Array<{ name: string; execute: (i: unknown, c: unknown) => Promise<{ isError?: boolean; text?: string; structuredContent?: Record<string, unknown> }> }> = [];
      for (const fn of hooks.get("agent.open.before") ?? []) {
        const out = (await fn({ request: openReq }, { paseo: host.paseo })) as { tools?: typeof openedTools } | undefined;
        if (out?.tools) openedTools = out.tools;
      }
      const spawnTool = openedTools.find((t) => t.name === "multi_repo_spawn_service_agent")!;
      assert.ok(spawnTool);

      let createHadPrompt: boolean | null = null;
      host.setOnAgentCreate(async (opts, def) => {
        if ((opts.metadata as Record<string, unknown> | undefined)?.multiRepoRole === "service-worker") {
          createHadPrompt = "prompt" in opts && opts.prompt !== undefined;
        }
        return await def();
      });
      const origRef = host.paseo.agents!.ref!.bind(host.paseo.agents);
      let lockFreeDuringSend = false;
      host.paseo.agents!.ref = ((id: string) => {
        const handle = origRef(id);
        return {
          ...handle,
          send: async (text: string, opts?: { messageId?: string }) => {
            await handle.send!(text, opts);
            // 验证绑定已落盘且工作区锁未持有，在 send 返回前触发 agent.turn.after(failed)
            await withWorkspaceLock(ctx.workspaceId, async () => {
              lockFreeDuringSend = true;
            });
            for (const fn of hooks.get("agent.turn.after") ?? []) {
              await fn(
                {
                  agent: { id, workspaceId: ctx.workspaceId },
                  turnId: "turn-early-fail",
                  outcome: { kind: "failed", error: { code: "EARLY_FAIL", message: "failed before send ack" } },
                },
                { paseo: host.paseo },
              );
            }
          },
        };
      }) as NonNullable<typeof host.paseo.agents>["ref"];

      const spawnRes = await spawnTool.execute(
        { repoAlias: "svc-good", title: "早失败测试", prompt: "do work" },
        {
          agent: {
            id: leadId,
            parentAgentId: null,
            workspaceId: ctx.workspaceId,
            cwd: ctx.meta.rootDir,
            provider: "antigravity/gemini-pro",
            title: "Unique Lead",
            background: false,
            metadata: { multiRepoRole: "lead", multiRepoWorkspaceId: ctx.workspaceId },
          },
          paseo: host.paseo as never,
          signal: new AbortController().signal,
        },
      );
      host.paseo.agents!.ref = origRef;
      host.setOnAgentCreate(undefined);

      assert.equal(createHadPrompt, false, "project_led 创建执行者必须先建空会话不带 prompt");
      assert.equal(lockFreeDuringSend, true, "send 期间不得持有工作区锁");
      assert.equal(spawnRes.isError, undefined);
      const finalMeta = MultiRepoMetaSchema.parse(host.workspaces.get(ctx.workspaceId)!.metadata.multiRepo);
      const exec = finalMeta.projectState?.members.find((m) => m.alias === "svc-good")?.executor;
      assert.equal(exec?.status, "failed", "早于 send 返回的失败终态不得被覆盖回 running");
      assert.equal(exec?.taskDelivery?.status, "dispatched");
      assert.equal((spawnRes.structuredContent?.boundExecutor as { status?: string } | undefined)?.status, "failed");
      const statusEvents = (finalMeta.assistantEvents?.events ?? [])
        .filter((e) => e.kind === "executor_updated")
        .map((e) => (e.payload as { status?: string }).status)
        .filter(Boolean);
      assert.deepEqual(statusEvents, ["failed"], "执行者事件流应仅保留 failed，不得追加滞后 running");
    } finally {
      dispose?.();
      if (prevEnv === undefined) delete process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR;
      else process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR = prevEnv;
    }
  });

  it("R03 深度回归: 两入口创建后首次刷新超时统一补偿、未确认禁建与持久化失败恢复、禁回收已绑定会话且保无关修改", async () => {
    const tmp = await mkTmpDir("abc-r03-post-create-");
    const repoA = createTempGitRepo(tmp, "svc-a", { "AGENTS.md": "# A\n" });
    const host = createCrossHost(tmp);

    const origWsRef = host.paseo.workspaces!.ref!.bind(host.paseo.workspaces);
    const origAgentRef = host.paseo.agents!.ref!.bind(host.paseo.agents);
    let failRefreshCount = 0;
    let failRefreshWsId: string | null = null;
    let failSetMetaPredicate: ((wsId: string, patch: Record<string, unknown>) => boolean) | null = null;
    let failArchiveAgentId: string | null = null;

    host.paseo.workspaces!.ref = ((wsId: string) => {
      const handle = origWsRef(wsId);
      return {
        ...handle,
        refresh: async () => {
          if (failRefreshWsId === wsId && failRefreshCount > 0) {
            failRefreshCount -= 1;
            const err = new Error("No response to fetch_workspaces_request after 1ms") as Error & { code?: string };
            err.code = "DAEMON_REQUEST_TIMEOUT";
            throw err;
          }
          return await handle.refresh!();
        },
        setMetadata: async (patch: Record<string, unknown>) => {
          if (failSetMetaPredicate?.(wsId, patch)) {
            throw new Error("simulated workspace metadata write denied");
          }
          return await handle.setMetadata!(patch);
        },
      };
    }) as NonNullable<typeof host.paseo.workspaces>["ref"];

    host.paseo.agents!.ref = ((agentId: string) => {
      const handle = origAgentRef(agentId);
      return {
        ...handle,
        archive: async () => {
          if (failArchiveAgentId === agentId) {
            throw new Error("simulated archive offline");
          }
          return await handle.archive!();
        },
      };
    }) as NonNullable<typeof host.paseo.agents>["ref"];

    try {
      // 1) authorize_dev: createAgent 成功后首次严格刷新超时 -> 放锁确认回收并清 creating 占位，且保留并发无关修改，重试正常启动
      const ctxAuth = await seedReadyWorkspace({
        tmp,
        host,
        taskKey: "task:r03-auth-refresh-timeout",
        ledMode: "project_led",
        repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/r03-auth-to" }],
      });
      host.pushUserAuth(ctxAuth.meta, ctxAuth.workspaceId, "auth-to-1");
      const authLeads: string[] = [];
      host.setOnAgentCreate(async (opts, def) => {
        const rec = await def();
        if ((opts.metadata as Record<string, unknown> | undefined)?.multiRepoRole === "lead") {
          authLeads.push(rec.id);
          if (authLeads.length === 1) {
            // 穿插无关阻塞更新，验证补偿清理占位不得覆盖无关修改
            const ws = host.workspaces.get(ctxAuth.workspaceId)!;
            const curMeta = MultiRepoMetaSchema.parse(ws.metadata.multiRepo);
            curMeta.projectState!.blockers.push({
              id: "blk-concurrent-1",
              summary: "并发无关阻塞",
              severity: "medium",
              status: "open",
              createdAt: new Date().toISOString(),
            });
            ws.metadata.multiRepo = curMeta;
            failRefreshWsId = ctxAuth.workspaceId;
            failRefreshCount = 1;
          }
        }
        return rec;
      });
      await assert.rejects(
        () =>
          assistantManageProject(
            host.paseo,
            ctxAuth.settings,
            { ...ctxAuth.origin, workspaceId: ctxAuth.workspaceId, action: "authorize_dev", userMessageId: "auth-to-1" },
            { planningRegistry: ctxAuth.planningRegistry, routeRegistry: ctxAuth.routeRegistry, index: ctxAuth.index, assistantEventHub: ctxAuth.hub },
          ),
        /fetch_workspaces_request/,
      );
      assert.equal(authLeads.length, 1);
      assert.ok(host.archivedIds.includes(authLeads[0]!), "authorize_dev 首次刷新超时必须确认回收已创建主控");
      assert.equal(host.agents.get(authLeads[0]!)!.sentPrompts.length, 0, "未完成绑定的主控不得发送首消息");
      const metaAfterAuthFail = MultiRepoMetaSchema.parse(host.workspaces.get(ctxAuth.workspaceId)!.metadata.multiRepo);
      assert.equal(metaAfterAuthFail.devLeadSession, undefined, "确认回收后必须清除 creating 占位，不得卡死");
      assert.ok(
        metaAfterAuthFail.projectState?.blockers.some((b) => b.id === "blk-concurrent-1"),
        "补偿清理占位不得覆盖无关并发阻塞记录",
      );
      const authRetryOk = await assistantManageProject(
        host.paseo,
        ctxAuth.settings,
        { ...ctxAuth.origin, workspaceId: ctxAuth.workspaceId, action: "authorize_dev", userMessageId: "auth-to-1" },
        { planningRegistry: ctxAuth.planningRegistry, routeRegistry: ctxAuth.routeRegistry, index: ctxAuth.index, assistantEventHub: ctxAuth.hub },
      );
      assert.equal(authLeads.length, 2);
      assert.equal(authRetryOk.workspace.devLeadSession?.status, "active");
      assert.equal(authRetryOk.workspace.devLeadSession?.agentId, authLeads[1]);
      assert.equal(host.agents.get(authLeads[1]!)!.sentPrompts.length, 1);

      // 2) retryPlanningSession("dev_lead"): createAgent 成功后首次严格刷新超时 -> 确认回收后重试成功，绝不泄露孤儿
      const ctxRetry = await seedReadyWorkspace({
        tmp,
        host,
        taskKey: "task:r03-retry-refresh-timeout",
        ledMode: "project_led",
        repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/r03-retry-to" }],
      });
      host.pushUserAuth(ctxRetry.meta, ctxRetry.workspaceId, "auth-to-2");
      await assistantManageProject(
        host.paseo,
        ctxRetry.settings,
        { ...ctxRetry.origin, workspaceId: ctxRetry.workspaceId, action: "authorize_dev", userMessageId: "auth-to-2", launchProjectLeadIfProjectLed: false },
        { planningRegistry: ctxRetry.planningRegistry, routeRegistry: ctxRetry.routeRegistry, index: ctxRetry.index, assistantEventHub: ctxRetry.hub },
      );
      const retryLeads: string[] = [];
      host.setOnAgentCreate(async (opts, def) => {
        const rec = await def();
        if ((opts.metadata as Record<string, unknown> | undefined)?.multiRepoRole === "lead") {
          retryLeads.push(rec.id);
          if (retryLeads.length === 1) {
            failRefreshWsId = ctxRetry.workspaceId;
            failRefreshCount = 1;
          }
        }
        return rec;
      });
      await assert.rejects(
        () =>
          retryPlanningSession(
            host.paseo,
            ctxRetry.settings,
            { workspaceId: ctxRetry.workspaceId, target: "dev_lead" },
            { registry: ctxRetry.planningRegistry, index: ctxRetry.index, assistantEventHub: ctxRetry.hub },
          ),
        /fetch_workspaces_request/,
      );
      assert.equal(retryLeads.length, 1);
      assert.ok(host.archivedIds.includes(retryLeads[0]!), "retry 首次刷新超时必须确认回收孤儿主控");
      assert.equal(host.agents.get(retryLeads[0]!)!.sentPrompts.length, 0);
      const retryOk2 = await retryPlanningSession(
        host.paseo,
        ctxRetry.settings,
        { workspaceId: ctxRetry.workspaceId, target: "dev_lead" },
        { registry: ctxRetry.planningRegistry, index: ctxRetry.index, assistantEventHub: ctxRetry.hub },
      );
      assert.equal(retryLeads.length, 2);
      assert.equal(retryOk2.meta.devLeadSession?.status, "active");
      assert.equal(retryOk2.meta.devLeadSession?.agentId, retryLeads[1]);
      assert.equal(host.agents.get(retryLeads[1]!)!.sentPrompts.length, 1);

      // 3) 首次刷新超时 + 回收未确认 + 补偿落盘也失败 -> 两入口均按 ID 禁建；待宿主确认归档后 retry 与 authorize 均可恢复启动
      const ctxUnconf = await seedReadyWorkspace({
        tmp,
        host,
        taskKey: "task:r03-unconfirmed-persist-fail-recover",
        ledMode: "project_led",
        repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/r03-unconf-rec" }],
      });
      host.pushUserAuth(ctxUnconf.meta, ctxUnconf.workspaceId, "auth-to-3");
      const unconfLeads: string[] = [];
      host.setOnAgentCreate(async (opts, def) => {
        const rec = await def();
        if ((opts.metadata as Record<string, unknown> | undefined)?.multiRepoRole === "lead") {
          unconfLeads.push(rec.id);
          if (unconfLeads.length === 1) {
            failRefreshWsId = ctxUnconf.workspaceId;
            // 触发 onCreated 刷新超时 + 补偿阶段刷新也失败（验证落盘失败时内存台账仍能阻断双入口）
            failRefreshCount = 2;
            failArchiveAgentId = rec.id;
          }
        }
        return rec;
      });
      await assert.rejects(
        () =>
          assistantManageProject(
            host.paseo,
            ctxUnconf.settings,
            { ...ctxUnconf.origin, workspaceId: ctxUnconf.workspaceId, action: "authorize_dev", userMessageId: "auth-to-3" },
            { planningRegistry: ctxUnconf.planningRegistry, routeRegistry: ctxUnconf.routeRegistry, index: ctxUnconf.index, assistantEventHub: ctxUnconf.hub },
          ),
        /PROJECT_LEAD_CLEANUP_UNCONFIRMED/,
      );
      assert.equal(unconfLeads.length, 1);
      assert.equal(ctxUnconf.planningRegistry.unconfirmedDevLeadAgents.get(ctxUnconf.workspaceId)?.agentId, unconfLeads[0]);
      // 此时 meta.devLeadSession 仍是无 agentId 的 creating，且未归档：两入口都必须报未确认回收并零新建
      await assert.rejects(
        () =>
          retryPlanningSession(
            host.paseo,
            ctxUnconf.settings,
            { workspaceId: ctxUnconf.workspaceId, target: "dev_lead" },
            { registry: ctxUnconf.planningRegistry, index: ctxUnconf.index, assistantEventHub: ctxUnconf.hub },
          ),
        /PROJECT_LEAD_CLEANUP_UNCONFIRMED/,
      );
      await assert.rejects(
        () =>
          assistantManageProject(
            host.paseo,
            ctxUnconf.settings,
            { ...ctxUnconf.origin, workspaceId: ctxUnconf.workspaceId, action: "authorize_dev", userMessageId: "auth-to-3" },
            { planningRegistry: ctxUnconf.planningRegistry, routeRegistry: ctxUnconf.routeRegistry, index: ctxUnconf.index, assistantEventHub: ctxUnconf.hub },
          ),
        /PROJECT_LEAD_CLEANUP_UNCONFIRMED/,
      );
      assert.equal(unconfLeads.length, 1, "回收确认前两入口均不得二次创建");
      // 模拟宿主完成该会话归档，随后 retry 应正常确认回收并启动新主控
      failArchiveAgentId = null;
      await host.paseo.agents!.ref!(unconfLeads[0]!).archive!();
      const recovered = await retryPlanningSession(
        host.paseo,
        ctxUnconf.settings,
        { workspaceId: ctxUnconf.workspaceId, target: "dev_lead" },
        { registry: ctxUnconf.planningRegistry, index: ctxUnconf.index, assistantEventHub: ctxUnconf.hub },
      );
      assert.equal(unconfLeads.length, 2);
      assert.equal(recovered.meta.devLeadSession?.status, "active");
      assert.equal(recovered.meta.devLeadSession?.agentId, unconfLeads[1]);

      // 4) 确认回收成功但清 creating 占位落盘失败 -> 不卡死，重试可正常启动
      const ctxClearFail = await seedReadyWorkspace({
        tmp,
        host,
        taskKey: "task:r03-confirmed-clear-persist-fail",
        ledMode: "project_led",
        repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/r03-clear-fail" }],
      });
      host.pushUserAuth(ctxClearFail.meta, ctxClearFail.workspaceId, "auth-to-4");
      const clearFailLeads: string[] = [];
      let blockClearOnce = false;
      host.setOnAgentCreate(async (opts, def) => {
        const rec = await def();
        if ((opts.metadata as Record<string, unknown> | undefined)?.multiRepoRole === "lead") {
          clearFailLeads.push(rec.id);
          if (clearFailLeads.length === 1) {
            failRefreshWsId = ctxClearFail.workspaceId;
            failRefreshCount = 1;
            blockClearOnce = true;
          }
        }
        return rec;
      });
      failSetMetaPredicate = (wsId, patch) => {
        const nextMr = patch.multiRepo as MultiRepoMeta | undefined;
        if (wsId === ctxClearFail.workspaceId && blockClearOnce && !nextMr?.devLeadSession) {
          blockClearOnce = false;
          return true;
        }
        return false;
      };
      await assert.rejects(
        () =>
          assistantManageProject(
            host.paseo,
            ctxClearFail.settings,
            { ...ctxClearFail.origin, workspaceId: ctxClearFail.workspaceId, action: "authorize_dev", userMessageId: "auth-to-4" },
            { planningRegistry: ctxClearFail.planningRegistry, routeRegistry: ctxClearFail.routeRegistry, index: ctxClearFail.index, assistantEventHub: ctxClearFail.hub },
          ),
        /fetch_workspaces_request/,
      );
      assert.ok(host.archivedIds.includes(clearFailLeads[0]!), "原孤儿主控已确认归档");
      const stuckCheckMeta = MultiRepoMetaSchema.parse(host.workspaces.get(ctxClearFail.workspaceId)!.metadata.multiRepo);
      assert.equal(stuckCheckMeta.devLeadSession?.status, "creating", "清理占位落盘失败时持久态仍留有 creating");
      const recoverAfterClearFail = await assistantManageProject(
        host.paseo,
        ctxClearFail.settings,
        { ...ctxClearFail.origin, workspaceId: ctxClearFail.workspaceId, action: "authorize_dev", userMessageId: "auth-to-4" },
        { planningRegistry: ctxClearFail.planningRegistry, routeRegistry: ctxClearFail.routeRegistry, index: ctxClearFail.index, assistantEventHub: ctxClearFail.hub },
      );
      assert.equal(clearFailLeads.length, 2);
      assert.equal(recoverAfterClearFail.workspace.devLeadSession?.status, "active");
      assert.equal(recoverAfterClearFail.workspace.devLeadSession?.agentId, clearFailLeads[1]);

      // 5) 已确认写入 agentId 后终态落盘（Lock 2）失败 -> 严禁回收已绑定会话，后续重试通过时间线对账恢复且零重发
      const ctxBound = await seedReadyWorkspace({
        tmp,
        host,
        taskKey: "task:r03-no-archive-bound-on-lock2-fail",
        ledMode: "project_led",
        repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/r03-bound-l2" }],
      });
      host.pushUserAuth(ctxBound.meta, ctxBound.workspaceId, "auth-to-5");
      const boundLeads: string[] = [];
      let failLock2Once = true;
      host.setOnAgentCreate(async (opts, def) => {
        const rec = await def();
        if ((opts.metadata as Record<string, unknown> | undefined)?.multiRepoRole === "lead") {
          boundLeads.push(rec.id);
        }
        return rec;
      });
      failSetMetaPredicate = (wsId, patch) => {
        const nextMr = patch.multiRepo as MultiRepoMeta | undefined;
        if (wsId === ctxBound.workspaceId && failLock2Once && nextMr?.devLeadSession?.status === "active") {
          failLock2Once = false;
          return true;
        }
        return false;
      };
      await assert.rejects(
        () =>
          assistantManageProject(
            host.paseo,
            ctxBound.settings,
            { ...ctxBound.origin, workspaceId: ctxBound.workspaceId, action: "authorize_dev", userMessageId: "auth-to-5" },
            { planningRegistry: ctxBound.planningRegistry, routeRegistry: ctxBound.routeRegistry, index: ctxBound.index, assistantEventHub: ctxBound.hub },
          ),
        /simulated workspace metadata write denied/,
      );
      assert.equal(boundLeads.length, 1);
      assert.ok(!host.archivedIds.includes(boundLeads[0]!), "已确认落盘绑定的主控在 Lock 2 写失败时绝不得被回收");
      assert.equal(host.agents.get(boundLeads[0]!)!.sentPrompts.length, 1);
      const metaAfterLock2Fail = MultiRepoMetaSchema.parse(host.workspaces.get(ctxBound.workspaceId)!.metadata.multiRepo);
      assert.equal(metaAfterLock2Fail.devLeadSession?.agentId, boundLeads[0]);
      const reconciledAfterLock2 = await assistantManageProject(
        host.paseo,
        ctxBound.settings,
        { ...ctxBound.origin, workspaceId: ctxBound.workspaceId, action: "authorize_dev", userMessageId: "auth-to-5" },
        { planningRegistry: ctxBound.planningRegistry, routeRegistry: ctxBound.routeRegistry, index: ctxBound.index, assistantEventHub: ctxBound.hub },
      );
      assert.equal(boundLeads.length, 1, "对账恢复不得新建第二主控");
      assert.equal(reconciledAfterLock2.workspace.devLeadSession?.status, "active");
      assert.equal(reconciledAfterLock2.workspace.devLeadSession?.agentId, boundLeads[0]);
      assert.equal(host.agents.get(boundLeads[0]!)!.sentPrompts.length, 1, "首消息已送达的对账恢复不得重复发送");

      // 6) 写前冲突（创建期间槽位已被其他已绑定主控占用）-> 仅回收本次新建孤儿，绝不回收或覆盖已有已绑定主控
      const ctxConflict = await seedReadyWorkspace({
        tmp,
        host,
        taskKey: "task:r03-prewrite-bound-conflict",
        ledMode: "project_led",
        repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/r03-conflict" }],
      });
      host.pushUserAuth(ctxConflict.meta, ctxConflict.workspaceId, "auth-to-6");
      await assistantManageProject(
        host.paseo,
        ctxConflict.settings,
        { ...ctxConflict.origin, workspaceId: ctxConflict.workspaceId, action: "authorize_dev", userMessageId: "auth-to-6", launchProjectLeadIfProjectLed: false },
        { planningRegistry: ctxConflict.planningRegistry, routeRegistry: ctxConflict.routeRegistry, index: ctxConflict.index, assistantEventHub: ctxConflict.hub },
      );
      let orphanConflictId = "";
      failSetMetaPredicate = null;
      host.setOnAgentCreate(async (opts, def) => {
        const rec = await def();
        if ((opts.metadata as Record<string, unknown> | undefined)?.multiRepoRole === "lead") {
          orphanConflictId = rec.id;
          // 模拟创建期间槽位已被另一个已绑定主控占用
          const ws = host.workspaces.get(ctxConflict.workspaceId)!;
          const curMeta = MultiRepoMetaSchema.parse(ws.metadata.multiRepo);
          curMeta.devLeadSession = {
            agentId: "ag_existing_bound_lead",
            status: "active",
            createdAt: new Date().toISOString(),
            initialPromptStatus: "sent",
          };
          ws.metadata.multiRepo = curMeta;
        }
        return rec;
      });
      await assert.rejects(
        () =>
          retryPlanningSession(
            host.paseo,
            ctxConflict.settings,
            { workspaceId: ctxConflict.workspaceId, target: "dev_lead" },
            { registry: ctxConflict.planningRegistry, index: ctxConflict.index, assistantEventHub: ctxConflict.hub },
          ),
        /PROJECT_LEAD_STATE_CHANGED/,
      );
      assert.ok(orphanConflictId);
      assert.ok(host.archivedIds.includes(orphanConflictId), "写前冲突必须确认回收本次新建孤儿");
      assert.ok(!host.archivedIds.includes("ag_existing_bound_lead"), "写前冲突绝不得回收已有已绑定主控");
      assert.equal(host.agents.get(orphanConflictId)!.sentPrompts.length, 0);
      const metaAfterConflict = MultiRepoMetaSchema.parse(host.workspaces.get(ctxConflict.workspaceId)!.metadata.multiRepo);
      assert.equal(metaAfterConflict.devLeadSession?.agentId, "ag_existing_bound_lead", "已有已绑定主控记录必须完好保留");

      // 7) 已确认写入 agentId 后首消息发送失败且 Lock 2 落盘失败 -> 保留已绑定主控供对账补发，不误回收且不建第二主控
      const ctxSendFail = await seedReadyWorkspace({
        tmp,
        host,
        taskKey: "task:r03-send-fail-lock2-fail",
        ledMode: "project_led",
        repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/r03-send-l2" }],
      });
      host.pushUserAuth(ctxSendFail.meta, ctxSendFail.workspaceId, "auth-to-7");
      const sendFailLeads: string[] = [];
      let failLock2FailedWriteOnce = true;
      host.setOnAgentCreate(async (opts, def) => {
        const rec = await def();
        if ((opts.metadata as Record<string, unknown> | undefined)?.multiRepoRole === "lead") {
          sendFailLeads.push(rec.id);
        }
        return rec;
      });
      host.setSendMode("timeout_not_written");
      failSetMetaPredicate = (wsId, patch) => {
        const nextMr = patch.multiRepo as MultiRepoMeta | undefined;
        if (wsId === ctxSendFail.workspaceId && failLock2FailedWriteOnce && nextMr?.devLeadSession?.status === "failed") {
          failLock2FailedWriteOnce = false;
          return true;
        }
        return false;
      };
      await assert.rejects(
        () =>
          assistantManageProject(
            host.paseo,
            ctxSendFail.settings,
            { ...ctxSendFail.origin, workspaceId: ctxSendFail.workspaceId, action: "authorize_dev", userMessageId: "auth-to-7" },
            { planningRegistry: ctxSendFail.planningRegistry, routeRegistry: ctxSendFail.routeRegistry, index: ctxSendFail.index, assistantEventHub: ctxSendFail.hub },
          ),
        /simulated workspace metadata write denied/,
      );
      assert.equal(sendFailLeads.length, 1);
      assert.ok(!host.archivedIds.includes(sendFailLeads[0]!), "首发失败且 Lock 2 失败时绝不得回收已落盘绑定的主控");
      host.setSendMode("ok");
      const reconciledAfterSendFail = await retryPlanningSession(
        host.paseo,
        ctxSendFail.settings,
        { workspaceId: ctxSendFail.workspaceId, target: "dev_lead" },
        { registry: ctxSendFail.planningRegistry, index: ctxSendFail.index, assistantEventHub: ctxSendFail.hub },
      );
      assert.equal(sendFailLeads.length, 1, "对账补发不得新建第二主控");
      assert.equal(reconciledAfterSendFail.meta.devLeadSession?.status, "active");
      assert.equal(reconciledAfterSendFail.meta.devLeadSession?.agentId, sendFailLeads[0]);
      assert.equal(host.agents.get(sendFailLeads[0]!)!.sentPrompts.length, 2, "确认未落盘后向原主控补发 1 次首消息");

      // 8) R03 替换旧主控期间断连：回收未确认前禁止再建；确认后 retry 与 authorize_dev 两入口合计仅启动 1 个有效主控；第三方绑定与未失效旧编号绝不覆盖
      for (const order of ["retry-then-auth", "auth-then-retry"] as const) {
        const ctxReplace = await seedReadyWorkspace({
          tmp,
          host,
          taskKey: `task:r03-replace-disconnect-${order}`,
          ledMode: "project_led",
          repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: `feat/r03-rep-${order}` }],
        });
        host.pushUserAuth(ctxReplace.meta, ctxReplace.workspaceId, `auth-rep-${order}`);
        const createdLeads: string[] = [];
        host.setOnAgentCreate(async (opts, def) => {
          const rec = await def();
          if ((opts.metadata as Record<string, unknown> | undefined)?.multiRepoRole === "lead") {
            createdLeads.push(rec.id);
            if (createdLeads.length === 2) {
              // 替换旧主控创建第 2 个主控后立即模拟同一次断连：首次刷新、归档、补偿刷新均失败
              failRefreshWsId = ctxReplace.workspaceId;
              failRefreshCount = 3;
              failArchiveAgentId = rec.id;
            }
          }
          return rec;
        });

        host.setSendMode("hard_error");
        await assistantManageProject(
          host.paseo,
          ctxReplace.settings,
          { ...ctxReplace.origin, workspaceId: ctxReplace.workspaceId, action: "authorize_dev", userMessageId: `auth-rep-${order}` },
          { planningRegistry: ctxReplace.planningRegistry, routeRegistry: ctxReplace.routeRegistry, index: ctxReplace.index, assistantEventHub: ctxReplace.hub },
        );
        assert.equal(createdLeads.length, 1);
        await host.paseo.agents!.ref!(createdLeads[0]!).archive!();

        host.setSendMode("ok");
        await assert.rejects(
          () =>
            retryPlanningSession(
              host.paseo,
              ctxReplace.settings,
              { workspaceId: ctxReplace.workspaceId, target: "dev_lead" },
              { registry: ctxReplace.planningRegistry, index: ctxReplace.index, assistantEventHub: ctxReplace.hub },
            ),
          /PROJECT_LEAD_CLEANUP_UNCONFIRMED/,
        );
        assert.equal(createdLeads.length, 2);

        // 恢复连接但第 2 个孤儿主控尚未归档 -> 禁止再建
        failRefreshWsId = null;
        failRefreshCount = 0;
        failArchiveAgentId = null;
        await assert.rejects(
          () =>
            assistantManageProject(
              host.paseo,
              ctxReplace.settings,
              { ...ctxReplace.origin, workspaceId: ctxReplace.workspaceId, action: "authorize_dev", userMessageId: `auth-rep-${order}` },
              { planningRegistry: ctxReplace.planningRegistry, routeRegistry: ctxReplace.routeRegistry, index: ctxReplace.index, assistantEventHub: ctxReplace.hub },
            ),
          /PROJECT_LEAD_CLEANUP_UNCONFIRMED/,
        );
        assert.equal(createdLeads.length, 2, "孤儿未确认归档前禁止再建");

        // 宿主确认孤儿已归档后，两入口合计仅启动 1 个有效主控
        await host.paseo.agents!.ref!(createdLeads[1]!).archive!();
        if (order === "retry-then-auth") {
          const r1 = await retryPlanningSession(
            host.paseo,
            ctxReplace.settings,
            { workspaceId: ctxReplace.workspaceId, target: "dev_lead" },
            { registry: ctxReplace.planningRegistry, index: ctxReplace.index, assistantEventHub: ctxReplace.hub },
          );
          assert.equal(r1.meta.devLeadSession?.status, "active");
          const r2 = await assistantManageProject(
            host.paseo,
            ctxReplace.settings,
            { ...ctxReplace.origin, workspaceId: ctxReplace.workspaceId, action: "authorize_dev", userMessageId: `auth-rep-${order}` },
            { planningRegistry: ctxReplace.planningRegistry, routeRegistry: ctxReplace.routeRegistry, index: ctxReplace.index, assistantEventHub: ctxReplace.hub },
          );
          assert.equal(r2.workspace.devLeadSession?.status, "active");
        } else {
          const r1 = await assistantManageProject(
            host.paseo,
            ctxReplace.settings,
            { ...ctxReplace.origin, workspaceId: ctxReplace.workspaceId, action: "authorize_dev", userMessageId: `auth-rep-${order}` },
            { planningRegistry: ctxReplace.planningRegistry, routeRegistry: ctxReplace.routeRegistry, index: ctxReplace.index, assistantEventHub: ctxReplace.hub },
          );
          assert.equal(r1.workspace.devLeadSession?.status, "active");
          await assert.rejects(
            () =>
              retryPlanningSession(
                host.paseo,
                ctxReplace.settings,
                { workspaceId: ctxReplace.workspaceId, target: "dev_lead" },
                { registry: ctxReplace.planningRegistry, index: ctxReplace.index, assistantEventHub: ctxReplace.hub },
              ),
            /PROJECT_LEAD_ALREADY_ACTIVE/,
          );
        }
        assert.equal(createdLeads.length, 3, `order=${order} 两入口合计仅允许启动 1 个新主控`);
        const finalMeta = MultiRepoMetaSchema.parse(host.workspaces.get(ctxReplace.workspaceId)!.metadata.multiRepo);
        assert.equal(finalMeta.devLeadSession?.agentId, createdLeads[2]);
        assert.equal(finalMeta.devLeadSession?.status, "active");
      }

      // 9) 替换恢复负例：第三方绑定绝不可覆盖，旧编号未确认失效亦不可覆盖
      const ctxThirdParty = await seedReadyWorkspace({
        tmp,
        host,
        taskKey: "task:r03-replace-third-party",
        ledMode: "project_led",
        repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/r03-rep-3p" }],
      });
      host.pushUserAuth(ctxThirdParty.meta, ctxThirdParty.workspaceId, "auth-rep-3p");
      const thirdPartyLeads: string[] = [];
      host.setOnAgentCreate(async (opts, def) => {
        const rec = await def();
        if ((opts.metadata as Record<string, unknown> | undefined)?.multiRepoRole === "lead") {
          thirdPartyLeads.push(rec.id);
          if (thirdPartyLeads.length === 2) {
            failRefreshWsId = ctxThirdParty.workspaceId;
            failRefreshCount = 3;
            failArchiveAgentId = rec.id;
          }
        }
        return rec;
      });
      host.setSendMode("hard_error");
      await assistantManageProject(
        host.paseo,
        ctxThirdParty.settings,
        { ...ctxThirdParty.origin, workspaceId: ctxThirdParty.workspaceId, action: "authorize_dev", userMessageId: "auth-rep-3p" },
        { planningRegistry: ctxThirdParty.planningRegistry, routeRegistry: ctxThirdParty.routeRegistry, index: ctxThirdParty.index, assistantEventHub: ctxThirdParty.hub },
      );
      await host.paseo.agents!.ref!(thirdPartyLeads[0]!).archive!();
      host.setSendMode("ok");
      await assert.rejects(
        () =>
          retryPlanningSession(
            host.paseo,
            ctxThirdParty.settings,
            { workspaceId: ctxThirdParty.workspaceId, target: "dev_lead" },
            { registry: ctxThirdParty.planningRegistry, index: ctxThirdParty.index, assistantEventHub: ctxThirdParty.hub },
          ),
        /PROJECT_LEAD_CLEANUP_UNCONFIRMED/,
      );
      failRefreshWsId = null;
      failRefreshCount = 0;
      failArchiveAgentId = null;
      await host.paseo.agents!.ref!(thirdPartyLeads[1]!).archive!();
      const ws3p = host.workspaces.get(ctxThirdParty.workspaceId)!;
      const meta3p = MultiRepoMetaSchema.parse(ws3p.metadata.multiRepo);
      meta3p.devLeadSession = { agentId: "ag_third_party_lead", status: "failed", createdAt: new Date().toISOString() };
      ws3p.metadata.multiRepo = meta3p;
      await assert.rejects(
        () =>
          retryPlanningSession(
            host.paseo,
            ctxThirdParty.settings,
            { workspaceId: ctxThirdParty.workspaceId, target: "dev_lead" },
            { registry: ctxThirdParty.planningRegistry, index: ctxThirdParty.index, assistantEventHub: ctxThirdParty.hub },
          ),
        /PROJECT_LEAD_STATE_CHANGED/,
      );
      await assert.rejects(
        () =>
          assistantManageProject(
            host.paseo,
            ctxThirdParty.settings,
            { ...ctxThirdParty.origin, workspaceId: ctxThirdParty.workspaceId, action: "authorize_dev", userMessageId: "auth-rep-3p" },
            { planningRegistry: ctxThirdParty.planningRegistry, routeRegistry: ctxThirdParty.routeRegistry, index: ctxThirdParty.index, assistantEventHub: ctxThirdParty.hub },
          ),
        /PROJECT_LEAD_STATE_CHANGED/,
      );
      assert.equal(thirdPartyLeads.length, 2, "第三方绑定绝不可覆盖或再建");
    } finally {
      host.setSendMode("ok");
      failRefreshCount = 0;
      failRefreshWsId = null;
      failSetMetaPredicate = null;
      failArchiveAgentId = null;
      host.paseo.workspaces!.ref = origWsRef;
      host.paseo.agents!.ref = origAgentRef;
      host.setOnAgentCreate(undefined);
    }
  });
});
