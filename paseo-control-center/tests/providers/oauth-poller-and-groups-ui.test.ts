import assert from "node:assert/strict"; // 引入严格断言库验证 OAuth 代际轮询器与路由组编排辅助逻辑
import fs from "node:fs/promises"; // 读取源码核对主题 token 纪律与移除重复刷新按钮
import path from "node:path"; // 构造相对源码路径
import { afterEach, describe, it, mock } from "node:test"; // 引入 Node 原生测试框架与同源 mock.timers
import { fileURLToPath } from "node:url"; // 将测试模块 URL 转为物理文件路径
import {
  createOAuthLaunchCoordinator,
  createOAuthLaunchGateState,
  type OAuthStartRpcResponse,
} from "../../client/tabs/providers/oauth-launch-gate"; // 引入 OAuth 双入口共享同步门禁与代际控制器
import {
  createOAuthPoller,
  OAUTH_HARD_DEADLINE_MS,
  OAUTH_POLL_INTERVAL_MS,
  OAUTH_REQUEST_TIMEOUT_MS,
  type OAuthPollerClock,
  type OAuthPollerSnapshot,
  type OAuthStatusResult,
} from "../../client/tabs/providers/oauth-poller"; // 引入待实现的 OAuth 有界轮询器（TDD RED）
import {
  addGroupMember,
  extractDomainLabel,
  filterAccountsBySearch,
  filterRoutingGroupsBySearch,
  findAffectedRoutingGroups,
  findGroupAliasModelCollision,
  moveGroupMember,
  removeGroupMember,
  resolveMemberAccountInfo,
  updateGroupMemberAccount,
  validateAndBuildGroupPayload,
  type RouteGroupDraft,
} from "../../client/tabs/providers/providers-helpers"; // 引入待实现的路由组编排与列表筛选纯辅助函数（TDD RED）
import type { UpstreamAccountViewSchema } from "../../shared/rpc"; // 引入共享账号视图类型

// 改动原因：补全 T04 严格 TDD 红灯用例（TC-PCCUX-pcc-008 假时钟 OAuth 代际轮询 + 路由组可视化编排与删除影响计算）；业务背景：防止挂起请求锁死、旧回包污染及路由组手敲误写（04-test-plan.md）；影响范围：tests/providers/

type AccountView = typeof UpstreamAccountViewSchema["_output"];

function createMockClock(): OAuthPollerClock { // 构造与 node:test mock.timers 完全同源的时钟适配器
  return {
    now: () => Date.now(),
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  };
}

interface DeferredRequest {
  sessionId: string;
  signal: AbortSignal | undefined;
  resolve: (value: OAuthStatusResult) => void;
  reject: (err: unknown) => void;
}

describe("TC-PCCUX-pcc-008 · OAuth 有界轮询、代际释放与慢回包竞态（同源假时钟）", () => {
  afterEach(() => {
    mock.timers.reset(); // 每条用例结束后复位假时钟避免泄漏
  });

  it("1a/1c: 永不 resolve 旧请求在 90s 硬截止立即 abort 并释放槽位，手动检查立即发新请求且迟到回包/异常零污染", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_000_000 });
    const pendingRequests: DeferredRequest[] = [];
    const snapshots: OAuthPollerSnapshot[] = [];
    let completedCount = 0;
    let terminalCount = 0;

    const poller = createOAuthPoller({
      clock: createMockClock(),
      queryStatus: ({ sessionId }, opts) =>
        new Promise<OAuthStatusResult>((resolve, reject) => {
          pendingRequests.push({ sessionId, signal: opts?.signal, resolve, reject });
        }),
      onStateChange: (snap) => snapshots.push(snap),
      onCompleted: () => {
        completedCount += 1;
      },
      onTerminal: () => {
        terminalCount += 1;
      },
    });

    poller.startSession({ sessionId: "sess_old", callbackMode: "local" });
    assert.equal(pendingRequests.length, 1, "启动会话后应立即发出首轮 status 请求");
    assert.equal(pendingRequests[0]!.sessionId, "sess_old");
    assert.equal(pendingRequests[0]!.signal?.aborted, false);
    assert.equal(poller.getState().phase, "polling");
    assert.equal(poller.getState().inFlight, true);

    // 首轮请求在 10_000ms 时因单次超时被 abort，后续 2s 周期仍会发起但同样保持永不 resolve
    mock.timers.tick(OAUTH_REQUEST_TIMEOUT_MS);
    assert.equal(pendingRequests[0]!.signal?.aborted, true, "10s 单次请求超时必须中止对应 AbortController");

    // 推进至 90_000ms 硬截止并额外推进 10_000ms
    mock.timers.tick(OAUTH_HARD_DEADLINE_MS - OAUTH_REQUEST_TIMEOUT_MS);
    mock.timers.tick(10_000);

    const atDeadline = poller.getState();
    assert.equal(atDeadline.phase, "timeout", "90s 硬截止到达后必须主动跃迁为 timeout 态");
    assert.equal(atDeadline.canManualCheck, true, "超时后必须允许手动检查状态");
    assert.equal(atDeadline.inFlight, false, "90s 截止后不得继续占用在途槽位");
    assert.ok(
      pendingRequests.every((req) => req.signal?.aborted === true),
      "90s 截止后所有旧代际挂起请求的 AbortSignal 必须全部 aborted === true",
    );

    const countBeforeManual = pendingRequests.length;
    poller.manualCheck();
    assert.equal(pendingRequests.length, countBeforeManual + 1, "点击手动检查状态必须立即发出 1 次新 status() 请求");
    const manualReq = pendingRequests[pendingRequests.length - 1]!;
    assert.equal(manualReq.sessionId, "sess_old");
    assert.equal(manualReq.signal?.aborted, false);
    assert.equal(poller.getState().inFlight, true);

    // 1c: 事后让旧代际挂起 Promise 延迟兑现 completed 与延迟 reject，均不得污染新代际状态与回调
    pendingRequests[0]!.resolve({ sessionId: "sess_old", status: "completed", accountId: "acct_stale_leak" });
    if (pendingRequests.length > 2) {
      pendingRequests[1]!.reject(new Error("stale network failure"));
    }
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(completedCount, 0, "旧代际迟到 completed 绝对不能触发刷新回调");
    assert.equal(terminalCount, 0, "旧代际迟到异常绝对不能触发终态提示");
    assert.equal(poller.getState().phase, "timeout", "迟到回包不得篡改当前阶段");
    assert.equal(poller.getState().inFlight, true, "旧代际 settle 不得提前释放新代际 inFlight 槽位");

    // 手动请求返回 completed，确认新代际正常闭环
    manualReq.resolve({ sessionId: "sess_old", status: "completed", accountId: "acct_fresh" });
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(poller.getState().phase, "completed");
    assert.equal(poller.getState().accountId, "acct_fresh");
    assert.equal(completedCount, 1);

    poller.dispose();
  });

  it("1b/1c: 旧会话仍挂起时切换 paste 新会话立即释放槽位并发起新请求，旧回包/拒绝零污染", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_100_000 });
    const pendingRequests: DeferredRequest[] = [];
    const terminalEvents: OAuthStatusResult[] = [];
    let completedCount = 0;

    const poller = createOAuthPoller({
      clock: createMockClock(),
      queryStatus: ({ sessionId }, opts) =>
        new Promise<OAuthStatusResult>((resolve, reject) => {
          pendingRequests.push({ sessionId, signal: opts?.signal, resolve, reject });
        }),
      onCompleted: () => {
        completedCount += 1;
      },
      onTerminal: (res) => {
        terminalEvents.push(res);
      },
    });

    poller.startSession({ sessionId: "sess_old", callbackMode: "local" });
    assert.equal(pendingRequests.length, 1);
    const oldReq = pendingRequests[0]!;
    assert.equal(oldReq.signal?.aborted, false);

    // 旧 Promise 仍挂起时直接启动新 paste 会话 sess_new
    poller.startSession({ sessionId: "sess_new", callbackMode: "paste" });
    assert.equal(oldReq.signal?.aborted, true, "启动新会话时必须立即中止旧代际 AbortController");
    assert.equal(pendingRequests.length, 2, "新会话必须立即发出 1 次新 status() 请求，不被旧挂起槽位锁死");
    const newReq = pendingRequests[1]!;
    assert.equal(newReq.sessionId, "sess_new");
    assert.equal(newReq.signal?.aborted, false);
    assert.equal(poller.getState().sessionId, "sess_new");
    assert.equal(poller.getState().callbackMode, "paste");
    assert.equal(poller.getState().inFlight, true);

    // 令旧会话延迟返回 completed 与 reject
    oldReq.resolve({ sessionId: "sess_old", status: "completed", accountId: "acct_wrong" });
    await Promise.resolve();
    assert.equal(completedCount, 0, "旧会话迟到回包不得触发 completed 回调");
    assert.equal(poller.getState().sessionId, "sess_new");
    assert.equal(poller.getState().phase, "polling");
    assert.equal(poller.getState().inFlight, true, "旧会话结算绝不能清掉 sess_new 的 inFlight 占用");

    // 验证新会话返回的 failed 终态正常停止轮询
    newReq.resolve({ sessionId: "sess_new", status: "failed", error: "invalid_grant" });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(poller.getState().phase, "failed");
    assert.equal(terminalEvents.length, 1);
    assert.equal(terminalEvents[0]!.status, "failed");

    const callsAtTerminal = pendingRequests.length;
    mock.timers.tick(20_000);
    assert.equal(pendingRequests.length, callsAtTerminal, "终态后推进时钟增量请求必须为 0");

    poller.dispose();
  });

  it("2: 同代内耗时 3_000ms 时第 2 次 2s tick 不叠发，越界晚回包零写状态", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_200_000 });
    const pendingRequests: DeferredRequest[] = [];
    let currentConcurrent = 0;
    let maxConcurrent = 0;
    let completedCount = 0;

    const poller = createOAuthPoller({
      clock: createMockClock(),
      queryStatus: ({ sessionId }, opts) => {
        currentConcurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, currentConcurrent);
        return new Promise<OAuthStatusResult>((resolve, reject) => {
          pendingRequests.push({
            sessionId,
            signal: opts?.signal,
            resolve: (val) => {
              currentConcurrent -= 1;
              resolve(val);
            },
            reject: (err) => {
              currentConcurrent -= 1;
              reject(err);
            },
          });
        });
      },
      onCompleted: () => {
        completedCount += 1;
      },
    });

    poller.startSession({ sessionId: "sess_slow", callbackMode: "local" });
    assert.equal(pendingRequests.length, 1);

    // 推进 2_000ms（第 1 次请求仍 pending，已耗时 2s/3s），同代单在途应阻止第 2 次叠发
    mock.timers.tick(OAUTH_POLL_INTERVAL_MS);
    assert.equal(pendingRequests.length, 1, "同代内前次请求未返回前，2s tick 不得并发叠发");
    assert.equal(maxConcurrent, 1);

    // 推进至 3_000ms 并返回 pending
    mock.timers.tick(1_000);
    pendingRequests[0]!.resolve({ sessionId: "sess_slow", status: "pending" });
    await Promise.resolve();
    assert.equal(poller.getState().inFlight, false);

    // 推进到下一个 2s tick（t=4_000ms），此时允许发起第 2 次请求
    mock.timers.tick(1_000);
    assert.equal(pendingRequests.length, 2);

    // 推进到 90s 硬截止，第 2 次请求尚未返回即越界超时
    mock.timers.tick(OAUTH_HARD_DEADLINE_MS - 4_000);
    assert.equal(poller.getState().phase, "timeout");
    assert.equal(pendingRequests[1]!.signal?.aborted, true);

    // 越界后才释放第 2 次请求的 completed 回包 -> 零写状态、零触发刷新
    pendingRequests[1]!.resolve({ sessionId: "sess_slow", status: "completed", accountId: "acct_late" });
    await Promise.resolve();
    assert.equal(completedCount, 0);
    assert.equal(poller.getState().phase, "timeout");

    poller.dispose();
  });

  it("3/4: 四终态（completed/failed/cancelled/expired）均停止全部定时器，dispose() 后零增量调用", async () => {
    for (const terminalStatus of ["completed", "failed", "cancelled", "expired"] as const) {
      mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_300_000 });
      const calls: DeferredRequest[] = [];
      let completedCount = 0;
      let terminalCalls = 0;

      const poller = createOAuthPoller({
        clock: createMockClock(),
        queryStatus: ({ sessionId }, opts) =>
          new Promise<OAuthStatusResult>((resolve, reject) => {
            calls.push({ sessionId, signal: opts?.signal, resolve, reject });
          }),
        onCompleted: () => {
          completedCount += 1;
        },
        onTerminal: () => {
          terminalCalls += 1;
        },
      });

      poller.startSession({ sessionId: `sess_${terminalStatus}`, callbackMode: "local" });
      assert.equal(calls.length, 1);
      calls[0]!.resolve({
        sessionId: `sess_${terminalStatus}`,
        status: terminalStatus,
        ...(terminalStatus === "completed" ? { accountId: "acct_ok" } : { error: `err_${terminalStatus}` }),
      });
      await Promise.resolve();
      await Promise.resolve();

      assert.equal(poller.getState().phase, terminalStatus);
      assert.equal(completedCount, terminalStatus === "completed" ? 1 : 0);
      assert.equal(terminalCalls, terminalStatus === "completed" ? 0 : 1);

      const countAtEnd = calls.length;
      mock.timers.tick(120_000);
      assert.equal(calls.length, countAtEnd, `${terminalStatus} 终态后应清理 2s 与 90s 全部定时器`);

      poller.dispose();
      mock.timers.reset();
    }

    // 4: dispose 卸载清理（第 2 次请求在途时 unmount）
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_400_000 });
    const unmountCalls: DeferredRequest[] = [];
    let stateChangesAfterDispose = 0;
    let disposed = false;

    const poller = createOAuthPoller({
      clock: createMockClock(),
      queryStatus: ({ sessionId }, opts) =>
        new Promise<OAuthStatusResult>((resolve, reject) => {
          unmountCalls.push({ sessionId, signal: opts?.signal, resolve, reject });
        }),
      onStateChange: () => {
        if (disposed) stateChangesAfterDispose += 1;
      },
    });

    poller.startSession({ sessionId: "sess_unmount", callbackMode: "local" });
    unmountCalls[0]!.resolve({ sessionId: "sess_unmount", status: "pending" });
    await Promise.resolve();

    mock.timers.tick(OAUTH_POLL_INTERVAL_MS);
    assert.equal(unmountCalls.length, 2);

    disposed = true;
    poller.dispose();
    assert.equal(unmountCalls[1]!.signal?.aborted, true, "dispose 必须中止在途请求");

    unmountCalls[1]!.resolve({ sessionId: "sess_unmount", status: "completed", accountId: "acct_ghost" });
    await Promise.resolve();
    mock.timers.tick(120_000);

    assert.equal(unmountCalls.length, 2, "dispose 后增量 RPC 调用必须为 0");
    assert.equal(stateChangesAfterDispose, 0, "dispose 后不得再派发任何状态更新");
  });
});

describe("T04 · 路由组可视化编排、删除受影响计算与 Token 合规守卫", () => {
  const sampleAccounts: AccountView[] = [
    {
      accountId: "acct_kimi",
      label: "Kimi Code",
      protocol: "anthropic_messages",
      authType: "api_key",
      baseUrl: "https://api.moonshot.cn/anthropic",
      pathMode: "base-relative",
      credentialMode: "protocol-default",
      maskedSecret: "sk-****kimi",
      disabled: false,
      state: "active",
      cooldownUntil: null,
      credentialEpoch: 1,
      models: ["k3.1-pro", "kimi-k2"],
      modelMetadata: [],
    },
    {
      accountId: "acct_zcode",
      label: "ZCode GLM",
      protocol: "anthropic_messages",
      authType: "api_key",
      baseUrl: "https://open.bigmodel.cn/api/anthropic/v1",
      pathMode: "base-relative",
      credentialMode: "protocol-default",
      maskedSecret: "zc-****glm",
      disabled: false,
      state: "cooldown",
      cooldownUntil: 1_700_000_050_000,
      credentialEpoch: 1,
      models: ["GLM-5.4", "GLM-5.3-Flash"],
      modelMetadata: [],
    },
  ];

  const sampleGroups = [
    {
      groupId: "grp_normal",
      name: "normal",
      modelAlias: "group/normal",
      disabled: false,
      members: [
        { accountId: "acct_kimi", upstreamModel: "k3.1-pro" },
        { accountId: "acct_zcode", upstreamModel: "GLM-5.4" },
      ],
    },
    {
      groupId: "grp_simple",
      name: "simple",
      modelAlias: "group/simple",
      disabled: true,
      members: [{ accountId: "acct_zcode", upstreamModel: "GLM-5.3-Flash" }],
    },
  ];

  it("删除账号前正确计算受影响路由组列表，且能按账号与路由组关键字过滤", () => {
    const affectedZcode = findAffectedRoutingGroups("acct_zcode", sampleGroups);
    assert.deepEqual(affectedZcode, ["normal (group/normal)", "simple (group/simple)"]);

    const affectedKimi = findAffectedRoutingGroups("acct_kimi", sampleGroups);
    assert.deepEqual(affectedKimi, ["normal (group/normal)"]);

    assert.deepEqual(findAffectedRoutingGroups("acct_unused", sampleGroups), []);

    assert.equal(extractDomainLabel("https://open.bigmodel.cn/api/anthropic/v1"), "open.bigmodel.cn");
    assert.equal(filterAccountsBySearch(sampleAccounts, "bigmodel.cn").length, 1);
    assert.equal(filterAccountsBySearch(sampleAccounts, "k3.1-pro").length, 1);

    const accountsById = new Map(sampleAccounts.map((a) => [a.accountId, a]));
    assert.equal(filterRoutingGroupsBySearch(sampleGroups, accountsById, "Kimi").length, 1);
    assert.equal(filterRoutingGroupsBySearch(sampleGroups, accountsById, "group/simple").length, 1);
  });

  it("成员编排器支持新增、切账号自动联动默认模型、上移/下移重排、删除与空成员拦截", () => {
    const byId = new Map(sampleAccounts.map((a) => [a.accountId, a]));

    let members = addGroupMember([], sampleAccounts);
    assert.deepEqual(members, [{ accountId: "acct_kimi", upstreamModel: "k3.1-pro" }]);

    members = addGroupMember(members, sampleAccounts);
    members = updateGroupMemberAccount(members, 1, "acct_zcode", byId);
    assert.deepEqual(members[1], { accountId: "acct_zcode", upstreamModel: "GLM-5.4" });

    // 上移第 2 项至第 1 位
    members = moveGroupMember(members, 1, "up");
    assert.equal(members[0]!.accountId, "acct_zcode");
    assert.equal(members[1]!.accountId, "acct_kimi");

    // 越界上移/下移保持幂等不变
    assert.deepEqual(moveGroupMember(members, 0, "up"), members);
    assert.deepEqual(moveGroupMember(members, 1, "down"), members);

    // 删除最后一位
    const reduced = removeGroupMember(members, 1);
    assert.equal(reduced.length, 1);

    // 校验空成员必须拦截，合法编辑保留 groupId 与 disabled
    const emptyErr = validateAndBuildGroupPayload({
      groupId: "grp_normal",
      name: "normal",
      modelAlias: "group/normal",
      disabled: true,
      members: [],
    });
    assert.equal(emptyErr.ok, false);

    const validEdit = validateAndBuildGroupPayload({
      groupId: "grp_normal",
      name: " normal ",
      modelAlias: " group/normal ",
      disabled: true,
      members: reduced,
    });
    assert.equal(validEdit.ok, true);
    if (validEdit.ok) {
      assert.equal(validEdit.payload.groupId, "grp_normal");
      assert.equal(validEdit.payload.name, "normal");
      assert.equal(validEdit.payload.modelAlias, "group/normal");
      assert.equal(validEdit.payload.disabled, true);
    }

    // 成员可读解析与非阻塞别名重名碰撞检测
    const memberInfo = resolveMemberAccountInfo(
      { accountId: "acct_zcode", upstreamModel: "GLM-5.4" },
      byId,
      1_700_000_025_000,
    );
    assert.equal(memberInfo.label, "ZCode GLM");
    assert.equal(memberInfo.missing, false);
    assert.equal(memberInfo.cooldownRemainingSec, 25);

    const missingInfo = resolveMemberAccountInfo({ accountId: "acct_deleted", upstreamModel: "x" }, byId, 0);
    assert.equal(missingInfo.missing, true);

    const collisions = findGroupAliasModelCollision(
      { groupId: "g1", name: "g", modelAlias: "k3.1-pro", disabled: false, members: [] },
      sampleAccounts,
    );
    assert.deepEqual(collisions, ["Kimi Code"]);
  });

  it("ProvidersTab 与子弹窗零静态 hex 硬编码，且已移除内部重复刷新按钮并保留统一编辑入口", async () => {
    const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../client/tabs/providers");
    const filesToAudit = ["ProvidersTab.tsx", "AccountFormModal.tsx", "RouteGroupModal.tsx"];
    const hexColorRe = /#[0-9a-fA-F]{3,8}\b/;

    for (const file of filesToAudit) {
      const content = await fs.readFile(path.join(dir, file), "utf8");
      assert.equal(hexColorRe.test(content), false, `${file} 严禁出现硬编码静态 hex 颜色`);
    }

    const mainSource = await fs.readFile(path.join(dir, "ProvidersTab.tsx"), "utf8");
    assert.equal(
      mainSource.includes("pcc-providers-refresh-btn"),
      false,
      "ProvidersTab 必须移除内部重复的独立刷新按钮，统一由壳层 registerRefresh 驱动",
    );
    assert.equal(mainSource.includes("ConfirmModal"), true, "ProvidersTab 必须接入 ConfirmModal 二次确认");
    assert.equal(mainSource.includes("getAccountStateMeta"), true, "ProvidersTab 必须复用 tokens.ts 全中文状态映射");
  });

  it("T06/P1-9 · OAuth 面板与预设入口共享同步门禁及代际标记，乱序并发晚返回旧请求零污染", async () => {
    const gate = createOAuthLaunchGateState();
    const pendingStarts: Array<{
      provider: string;
      accountLabel: string;
      resolve: (res: OAuthStartRpcResponse) => void;
      reject: (err: unknown) => void;
    }> = [];

    let busy = false;
    let callbackDraft = "user-typed-callback-code";
    let activeSessionId: string | null = null;
    let activeProvider: string | null = null;
    let pollerStartedIds: string[] = [];
    let errors: string[] = [];

    const coordinator = createOAuthLaunchCoordinator({
      gate,
      startOAuth: ({ provider, accountLabel }) =>
        new Promise<OAuthStartRpcResponse>((resolve, reject) => {
          pendingStarts.push({ provider, accountLabel, resolve, reject });
        }),
      resolveLabel: (provider) => `${provider}-acct`,
      onBusyChange: (next) => {
        busy = next;
      },
      onSessionStarted: ({ provider, response }) => {
        activeSessionId = response.sessionId;
        activeProvider = provider;
        callbackDraft = "";
        pollerStartedIds.push(response.sessionId);
      },
      onError: (msg) => {
        if (msg) errors.push(msg);
      },
    });

    // 1. 从「OAuth 面板」发起 A（codex）
    const launchAPromise = coordinator.launch({ provider: "codex", source: "panel" });
    assert.equal(busy, true, "面板发起 OAuth 后必须立即同步置忙");
    assert.equal(pendingStarts.length, 1);

    // 2. A 尚在途时从「账号预设」同步并发发起 B（claude）-> 必须被共享门禁拦截且零新请求
    const blockedB = await coordinator.launch({ provider: "claude", source: "preset" });
    assert.equal(blockedB, false, "A 启动期间，预设入口必须受共享同步门禁拦截");
    assert.equal(pendingStarts.length, 1, "被门禁拦截的并发入口不得额外发 RPC");

    // 3. 模拟用户先作废/取消 A 并从「账号预设」启动新请求 B（opId 推进），随后 B 先成功、A 晚返回（乱序）
    coordinator.invalidate();
    assert.equal(busy, false);

    const launchBPromise = coordinator.launch({ provider: "claude", source: "preset" });
    assert.equal(busy, true);
    assert.equal(pendingStarts.length, 2);

    // B 先返回成功 -> 激活 B 会话并启动 B 轮询
    pendingStarts[1]!.resolve({
      ok: true,
      sessionId: "sess_B_preset",
      authorizeUrl: "https://example.com/b",
      callbackMode: "paste",
      state: "state-b",
      expiresAt: 1764763200000,
    });
    assert.equal(await launchBPromise, true);
    assert.equal(busy, false);
    assert.equal(activeSessionId, "sess_B_preset");
    assert.equal(activeProvider, "claude");
    assert.deepEqual(pollerStartedIds, ["sess_B_preset"]);

    // 用户在 B 会话下正在输入回调草稿，此时再让预设发起 C 占位中，同时 A 迟到返回成功（与错误）
    callbackDraft = "fresh-b-callback-draft";
    const launchCPromise = coordinator.launch({ provider: "codex", source: "panel" });
    assert.equal(busy, true);

    // 晚返回的旧请求 A 成功回包（opId !== currentOpId）-> 必须静默丢弃：不改会话、不清草稿、不启旧轮询、不错乱解锁 busy
    pendingStarts[0]!.resolve({
      ok: true,
      sessionId: "sess_A_stale",
      authorizeUrl: "https://example.com/a",
      callbackMode: "local",
      state: "state-a",
      expiresAt: 1764763200000,
    });
    assert.equal(await launchAPromise, false);
    assert.equal(activeSessionId, "sess_B_preset", "晚返回旧请求 A 绝不能覆盖当前活跃会话 B");
    assert.equal(callbackDraft, "fresh-b-callback-draft", "晚返回旧请求 A 绝不能清空粘贴草稿");
    assert.deepEqual(pollerStartedIds, ["sess_B_preset"], "晚返回旧请求 A 绝不能启动旧轮询");
    assert.equal(busy, true, "晚返回旧请求 A 的 finally 绝不能错乱解锁进行中的请求 C");
    assert.equal(errors.length, 0, "晚返回旧请求 A 绝不能弹出错误提示");

    // 释放 C 收尾
    pendingStarts[2]!.resolve({
      ok: false,
      code: "OAUTH_CANCELLED",
      message: "cancelled",
    });
    await launchCPromise;
    assert.equal(busy, false);
  });
});
