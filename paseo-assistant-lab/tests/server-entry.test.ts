import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAssistantLabServer } from "../index.server";
import {
  AssistantLabStore,
  hasExplicitIsolatedStorage,
  isMainPaseoHomePath,
  resolveDefaultStateFilePath,
} from "../server/store";
import { getLabStateRpc } from "../shared/contracts";

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("无法分配端口")));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

function createFakeServerHarness() {
  const appended: Array<{ agentId: string; item: Record<string, unknown> }> = [];
  const rpcHandlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const hooks = new Map<string, Array<(payload: unknown, ctx: unknown) => Promise<void> | void>>();
  const notifications: unknown[] = [];

  const fakeServer = {
    registerSettings() {
      return {
        async read() {
          return {
            status: "ready" as const,
            revision: "1",
            values: {
              enabled: false,
              notificationsEnabled: true,
              hostLabel: "bridge-host",
            },
          };
        },
        subscribe() {
          return () => {};
        },
      };
    },
    addHook(name: string, fn: (payload: unknown, ctx: unknown) => Promise<void> | void) {
      const list = hooks.get(name) ?? [];
      list.push(fn);
      hooks.set(name, list);
      return () => {};
    },
    handle(contract: { name: string }, handler: (input: unknown, ctx: unknown) => unknown) {
      rpcHandlers.set(contract.name, handler);
    },
    notifications: {
      async send(input: unknown) {
        notifications.push(input);
        return { status: "sent" as const, notificationId: "notif-bridge-1" };
      },
    },
  };

  const fakePaseo = {
    agents: {
      ref(agentId: string) {
        return {
          timeline: {
            async append(item: Record<string, unknown>) {
              appended.push({ agentId, item });
              return { seq: appended.length, epoch: "ep-bridge" };
            },
          },
          async send() {
            throw new Error("后台合成事件投递严禁调用 agent.send");
          },
        };
      },
    },
  };

  return { fakeServer, fakePaseo, appended, rpcHandlers, hooks, notifications };
}

test("CR #5 & #9：冷启动未就绪返回 paseoReady=false 与 503；握手后转为就绪并成功投递；回环桥已移除 /ask", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-assistant-lab-bridge-"));
  const port = await getFreePort();
  const { fakeServer, fakePaseo, appended, rpcHandlers, notifications } =
    createFakeServerHarness();

  const dispose = createAssistantLabServer(fakeServer as never, {
    store: new AssistantLabStore(path.join(dir, "state.json")),
    hostId: "bridge-host",
    eventBridgePort: port,
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    // 1) 冷启动未握手前：/health 明确报告 paseoReady=false，默认 enabled=false
    const coldHealth = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(coldHealth.status, 200);
    const coldJson = (await coldHealth.json()) as {
      ok: boolean;
      paseoReady: boolean;
      state: { enabled: boolean };
    };
    assert.equal(coldJson.ok, true);
    assert.equal(coldJson.paseoReady, false);
    assert.equal(coldJson.state.enabled, false);

    // 2) 开启并绑定后、尚未完成宿主握手时发事件 -> 返回 503 且 paseoReady=false，零副作用
    const enableRes = await fetch(`http://127.0.0.1:${port}/enable`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true, notificationsEnabled: true }),
    });
    assert.equal(enableRes.status, 200);

    const bindRes = await fetch(`http://127.0.0.1:${port}/bind`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentId: "agent-idle-hermes",
        workspaceId: "ws-isolated",
        provider: "hermes",
      }),
    });
    assert.equal(bindRes.status, 200);

    const coldEventRes = await fetch(`http://127.0.0.1:${port}/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ eventType: "initial_feedback_mismatch" }),
    });
    const coldEventJson = (await coldEventRes.json()) as {
      ok: boolean;
      paseoReady: boolean;
      error: string;
    };
    assert.equal(coldEventRes.status, 503);
    assert.equal(coldEventJson.ok, false);
    assert.equal(coldEventJson.paseoReady, false);
    assert.equal(appended.length, 0);

    // 3) CR #5：回环桥已彻底移除 /ask，绝不能代用户授权追问
    const askRes = await fetch(`http://127.0.0.1:${port}/ask`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentId: "agent-idle-hermes",
        matterId: "paperboat-export-blank-42",
        evidenceVersion: 1,
        confirmed: true,
      }),
    });
    assert.equal(askRes.status, 404, "回环桥必须移除 /ask");

    // 4) 模拟真实客户端首次握手（RPC 注入 paseo 句柄），/health 转为 paseoReady=true
    const getStateHandler = rpcHandlers.get(getLabStateRpc.name);
    assert.ok(getStateHandler);
    await getStateHandler({}, { paseo: fakePaseo });

    const warmHealth = await fetch(`http://127.0.0.1:${port}/health`);
    const warmJson = (await warmHealth.json()) as { paseoReady: boolean };
    assert.equal(warmJson.paseoReady, true);

    // 5) 就绪后投递合成事件 -> 200 并成功通过 timeline.append 投递
    const eventRes = await fetch(`http://127.0.0.1:${port}/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ eventType: "initial_feedback_mismatch" }),
    });
    const eventJson = (await eventRes.json()) as {
      ok: boolean;
      paseoReady: boolean;
      status: string;
      timelineSeq: number;
      notificationStatus: string;
    };
    assert.equal(eventRes.status, 200);
    assert.equal(eventJson.ok, true);
    assert.equal(eventJson.paseoReady, true);
    assert.equal(eventJson.status, "delivered");
    assert.equal(eventJson.timelineSeq, 1);
    assert.equal(eventJson.notificationStatus, "sent");
    assert.equal(appended.length, 1);
    assert.equal(appended[0]!.agentId, "agent-idle-hermes");
    assert.equal(notifications.length, 1);
  } finally {
    await dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CR #9：隔离路径守卫拒绝主环境 ~/.paseo，未配置隔离目录时拒绝启动环境变量事件桥", async () => {
  const fakeHome = "/tmp/fake-user-home";
  const mainPaseo = path.join(fakeHome, ".paseo");
  const mainSubdir = path.join(mainPaseo, "plugin-data", "paseo-assistant-lab");
  const isolatedDir = "/tmp/yuguang-isolated-lab/data";

  assert.equal(isMainPaseoHomePath(mainPaseo, fakeHome), true);
  assert.equal(isMainPaseoHomePath(mainSubdir, fakeHome), true);
  assert.equal(isMainPaseoHomePath(isolatedDir, fakeHome), false);

  assert.equal(hasExplicitIsolatedStorage({}, fakeHome), false);
  assert.equal(
    hasExplicitIsolatedStorage({ PASEO_HOME: mainPaseo }, fakeHome),
    false,
  );
  assert.equal(
    hasExplicitIsolatedStorage(
      { PASEO_ASSISTANT_LAB_DATA_DIR: mainSubdir },
      fakeHome,
    ),
    false,
  );
  assert.equal(
    hasExplicitIsolatedStorage(
      { PASEO_ASSISTANT_LAB_DATA_DIR: isolatedDir },
      fakeHome,
    ),
    true,
  );

  // 显式指向主 ~/.paseo 的 PASEO_ASSISTANT_LAB_DATA_DIR 必须拒绝
  assert.throws(() =>
    resolveDefaultStateFilePath(
      { PASEO_ASSISTANT_LAB_DATA_DIR: mainSubdir },
      fakeHome,
    ),
  );
  // 未隔离 PASEO_HOME 绝不回落至 ~/.paseo
  const resolved = resolveDefaultStateFilePath({ PASEO_HOME: mainPaseo }, fakeHome);
  assert.equal(isMainPaseoHomePath(resolved, fakeHome), false);

  // 未配置隔离存储时，即使设置了 PASEO_ASSISTANT_LAB_EVENT_PORT 也拒绝绑定事件桥
  const port = await getFreePort();
  const prevPort = process.env.PASEO_ASSISTANT_LAB_EVENT_PORT;
  const prevData = process.env.PASEO_ASSISTANT_LAB_DATA_DIR;
  const prevHome = process.env.PASEO_HOME;
  const warnings: string[] = [];
  const { fakeServer } = createFakeServerHarness();

  process.env.PASEO_ASSISTANT_LAB_EVENT_PORT = String(port);
  delete process.env.PASEO_ASSISTANT_LAB_DATA_DIR;
  process.env.PASEO_HOME = path.join(os.homedir(), ".paseo");

  const dispose = createAssistantLabServer(fakeServer as never, {
    logger: {
      info() {},
      warn(...args: unknown[]) {
        warnings.push(args.map(String).join(" "));
      },
      error() {},
    },
  });

  try {
    assert.ok(
      warnings.some((w) => w.includes("拒绝在未配置独立隔离目录")),
      "应记录明确拒绝日志",
    );
    await assert.rejects(() => fetch(`http://127.0.0.1:${port}/health`));
  } finally {
    await dispose();
    if (prevPort === undefined) delete process.env.PASEO_ASSISTANT_LAB_EVENT_PORT;
    else process.env.PASEO_ASSISTANT_LAB_EVENT_PORT = prevPort;
    if (prevData === undefined) delete process.env.PASEO_ASSISTANT_LAB_DATA_DIR;
    else process.env.PASEO_ASSISTANT_LAB_DATA_DIR = prevData;
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
  }
});

test("A组 #5（红绿回归）：bindSessionRpc 与 askFollowUpRpc 必须向宿主核实处理者身份，拒绝盲信前端 provider/显示名并拦截静默换 Provider", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-assistant-lab-hostid-"));
  const { fakeServer, rpcHandlers } = createFakeServerHarness();
  let liveProvider = "provider-a";
  let liveTitle = "同一个显示名";
  let liveAgentExists = true;
  const sent: Array<{ agentId: string; text: string; options?: Record<string, unknown> }> = [];

  const hostAwarePaseo = {
    agents: {
      ref(agentId: string) {
        return {
          timeline: {
            async append() {
              return { seq: 1, epoch: "ep-host" };
            },
          },
          async send(text: string, options?: Record<string, unknown>) {
            sent.push({ agentId, text, options });
          },
          async refresh() {
            if (!liveAgentExists) return null;
            return {
              agent: {
                id: agentId,
                provider: liveProvider,
                workspaceId: "ws-host-auth",
                title: liveTitle,
              },
              project: null,
            };
          },
        };
      },
    },
  };

  const dispose = createAssistantLabServer(fakeServer as never, {
    store: new AssistantLabStore(path.join(dir, "state.json")),
    hostId: "host-auth-1",
    eventBridgePort: null,
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    const setEnabled = rpcHandlers.get("assistant-lab.set-enabled")!;
    const bindSession = rpcHandlers.get("assistant-lab.bind-session")!;
    const ingestEvent = rpcHandlers.get("assistant-lab.ingest-synthetic-event")!;
    const askFollowUp = rpcHandlers.get("assistant-lab.ask-follow-up")!;

    await setEnabled({ enabled: true }, { paseo: hostAwarePaseo });

    // 1) 前端伪造 provider="spoofed-ui"，宿主实际为 provider-a -> 必须采用宿主权威值
    const b1 = (await bindSession(
      {
        agentId: "agent-shared-id",
        workspaceId: "ws-spoofed",
        agentTitle: "伪造显示名",
        provider: "spoofed-ui",
      },
      { paseo: hostAwarePaseo },
    )) as { state: { binding: { provider: string; workspaceId: string }; bindingGeneration: number } };
    assert.equal(b1.state.binding.provider, "provider-a", "不得盲信前端传入的 provider");
    assert.equal(b1.state.binding.workspaceId, "ws-host-auth", "应采用宿主权威 workspaceId");

    // 2) 仅改显示名（provider 未变）：视为同一处理者，不递增代次
    liveTitle = "改名后的显示名";
    const bSame = (await bindSession(
      {
        agentId: "agent-shared-id",
        workspaceId: "ws-host-auth",
        agentTitle: "改名后的显示名",
        provider: "provider-a",
      },
      { paseo: hostAwarePaseo },
    )) as { state: { bindingGeneration: number } };
    assert.equal(bSame.state.bindingGeneration, b1.state.bindingGeneration, "仅显示名变化不应分裂身份代次");

    await ingestEvent({ eventType: "initial_feedback_mismatch" }, { paseo: hostAwarePaseo });

    // 3) 宿主静默切换同 agentId 的 provider 为 provider-b，未重绑直接追问 -> 必须拦截并撤权，零 agent.send
    liveProvider = "provider-b";
    const blockedAsk = (await askFollowUp(
      {
        agentId: "agent-shared-id",
        matterId: "paperboat-export-blank-42",
        evidenceVersion: 1,
        confirmed: true,
        userQuestion: "宿主已换人时的偷渡追问",
      },
      { paseo: hostAwarePaseo },
    )) as { status: string };
    assert.equal(blockedAsk.status, "blocked_unbound", "宿主处理者变化后未重绑必须阻断发送");
    assert.equal(sent.length, 0, "宿主处理者变化后绝不能调用 agent.send");

    // 4) 宿主查不到 agent（refresh 返回 null）-> bindSessionRpc 必须拒绝，不盲信前端
    liveAgentExists = false;
    await assert.rejects(() =>
      Promise.resolve(
        bindSession(
          {
            agentId: "agent-ghost",
            workspaceId: "ws-host-auth",
            provider: "provider-a",
          },
          { paseo: hostAwarePaseo },
        ),
      ),
    );
  } finally {
    await dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
