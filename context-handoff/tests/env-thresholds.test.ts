// 引入严格断言库，校验环境变量覆盖优先级、边界校验与引擎端到端行为；业务背景：覆盖 AGENT_CTX_* 接入验收项；影响范围：tests/env-thresholds.test.ts。
import assert from "node:assert/strict";
// 引入异步文件模块，用于创建临时 .env 阈值测试文件并清理；业务背景：单测隔离宿主文件系统；影响范围：env-thresholds 单测。
import fs from "node:fs/promises";
// 引入系统临时目录模块，隔离临时测试目录与 .env 文件；影响范围：env-thresholds 单测。
import os from "node:os";
// 引入路径拼接模块，构造临时 .env 文件路径；影响范围：env-thresholds 单测。
import path from "node:path";
// 引入 Node 原生测试框架生命周期钩子，确保每条用例前后彻底隔离宿主环境变量；影响范围：env-thresholds 单测。
import { afterEach, beforeEach, describe, it } from "node:test";
// 引入 JsonValue 类型以构造最小化 mock agent 状态；影响范围：端到端 mock。
import type { JsonValue } from "@getpaseo/protocol/agent-types";
// 引入默认设置与配置类型，构造插件持久化基线配置；影响范围：阈值合并测试。
import { DEFAULT_SETTINGS, type ContextHandoffSettings } from "../shared/settings";
// 引入被测环境变量阈值解析纯函数、常量与安全摘要函数；影响范围：单元测试对象。
import {
  AGENT_CTX_ENV_FILE_VAR,
  AGENT_CTX_THRESHOLD_MAP,
  formatEnvOverridesSummary,
  parseStrictThresholdToken,
  parseThresholdEnvFileContent,
  resolveEffectiveSettings,
} from "../server/env-thresholds";
// 引入引擎核心处理函数及类型，用于验证环境变量覆盖下主/子 Handoff 与 /compact 端到端触发；影响范围：集成测试。
import {
  handleAgentTurnAfter,
  type AgentCreateOptionsLike,
  type AgentRefLike,
  type AgentSnapshotLike,
  type PaseoServerLike,
  type TurnAfterEvent,
} from "../server/handoff-engine";
// 引入服务端插件入口，用于端到端验证 contribute 入口透传环境变量覆盖且日志不泄漏非 AGENT_CTX_* 变量；影响范围：入口集成测试。
import contributeServer from "../index.server";
// 引入状态存储类，为端到端测试提供隔离临时目录存储；影响范围：集成测试。
import { HandoffStateStore } from "../server/state";
// 引入时间线条目类型以构造 mock 对话记录；影响范围：集成测试。
import type { TimelineEntryLike } from "../server/extractor";

// 声明需在单测期间快照与隔离的全部 AGENT_CTX_* 键名；业务背景：防止宿主 ~/.zshenv 或 ~/.agents/env/context-thresholds.env 干扰断言；影响范围：测试隔离。
const ISOLATED_ENV_KEYS = [
  ...Object.keys(AGENT_CTX_THRESHOLD_MAP),
  AGENT_CTX_ENV_FILE_VAR,
] as const;

// 收集用例创建的临时目录以便 afterEach 统一清理；影响范围：测试清理。
const tempDirs: string[] = [];
// 保存当前用例执行前的宿主环境变量快照以便准确恢复；影响范围：测试隔离。
let savedEnvSnapshot: Record<string, string | undefined> = {};

// 创建隔离的临时目录并登记自动清理；影响范围：临时 .env 与 HandoffStateStore。
async function makeTempDir(): Promise<string> {
  // 在系统临时目录下创建唯一前缀目录；影响范围：测试文件隔离。
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "context-handoff-env-test-"));
  // 记录待清理路径；影响范围：afterEach 清理。
  tempDirs.push(dir);
  // 返回新建临时目录路径；影响范围：调用方文件写入。
  return dir;
}

// 创建基于临时目录的状态存储实例；影响范围：handoff-engine 端到端测试。
async function makeTempStore(): Promise<HandoffStateStore> {
  // 复用临时目录构造独立状态文件存储；影响范围：状态隔离。
  return new HandoffStateStore(await makeTempDir());
}

// 写入临时 .env 文件并返回绝对路径；影响范围：AGENT_CTX_ENV_FILE 兜底与优先级测试。
async function writeTempEnvFile(content: string): Promise<string> {
  // 在独立临时目录中创建 context-thresholds.env；影响范围：文件隔离。
  const dir = await makeTempDir();
  // 拼接临时阈值文件绝对路径；影响范围：.env 路径。
  const filePath = path.join(dir, "context-thresholds.env");
  // 以 UTF-8 写入测试配置内容；影响范围：测试夹具准备。
  await fs.writeFile(filePath, content, "utf8");
  // 返回临时文件路径供环境变量或参数注入；影响范围：测试调用方。
  return filePath;
}

// 定义端到端 mock 会话状态，记录发送消息、时间线写入与归档状态；影响范围：handoff-engine 集成测试。
interface MockAgentState {
  // 会话快照（含 token 用量、角色标签、父会话等）；影响范围：阈值触发输入。
  snapshot: AgentSnapshotLike;
  // 会话时间线条目列表；影响范围：上下文提取输入。
  timeline: TimelineEntryLike[];
  // 会话支持的斜杠命令列表（含 compact）；影响范围：/compact 兜底判定。
  commands: Array<{ name: string; kind: string }>;
  // 记录通过 session.send 发送的消息（用于断言 Handoff 首条 Prompt 与 /compact）；影响范围：行为断言。
  sentMessages: Array<{ text: string; options?: Record<string, unknown> }>;
  // 记录追加到时间线的插件通知条目；影响范围：双向通知断言。
  appendedItems: Array<{ type: "plugin"; id: string; kind: string; version: number; data: JsonValue }>;
  // 标记会话是否已归档；影响范围：归档行为断言。
  archived: boolean;
}

// 构造最小化 Paseo 服务端 mock，用于验证环境变量覆盖下的 Handoff 创建与 /compact 触发；影响范围：端到端集成测试。
function createMockPaseo(agents: Record<string, MockAgentState>): {
  // 暴露给 handleAgentTurnAfter / contributeServer 的 mock 服务实例；影响范围：端到端测试。
  paseo: PaseoServerLike;
  // 记录所有新建接力会话的调用参数，用于断言是否触发 Handoff；影响范围：Handoff 断言。
  createdCalls: Array<{ scope: "workspace" | "global"; options: AgentCreateOptionsLike }>;
} {
  // 收集新建会话调用记录；影响范围：结果断言。
  const createdCalls: Array<{ scope: "workspace" | "global"; options: AgentCreateOptionsLike }> = [];
  // 自增接力会话编号计数器；影响范围：mock 新会话 ID 生成。
  let seq = 0;

  // 为指定 agentId 构造 AgentRefLike 代理；影响范围：paseo.agents.ref。
  const makeRef = (id: string): AgentRefLike => {
    // 查找已注册的 mock 状态；影响范围：ref 访问。
    const state = agents[id];
    // 缺失状态时直接抛错暴露测试夹具问题；影响范围：测试健壮性。
    if (!state) throw new Error(`Unknown mock agent ${id}`);
    return {
      // 返回当前归档时间戳；影响范围：归档状态读取。
      get archivedAt() {
        return state.archived ? state.snapshot.archivedAt ?? "2026-12-01T00:00:00.000Z" : null;
      },
      // 返回当前活跃回合状态；影响范围：activeTurn 门禁检查。
      get activeTurn() {
        return state.snapshot.activeTurn ?? null;
      },
      // 返回最近一次上下文 token 用量；影响范围：用量读取。
      get lastUsage() {
        return state.snapshot.lastUsage ?? null;
      },
      // 返回最新快照；影响范围：快照读取。
      current: () => ({ ...state.snapshot, archivedAt: state.archived ? "2026-12-01T00:00:00.000Z" : null }),
      // 模拟异步刷新快照；影响范围：刷新状态读取。
      refresh: async () => ({
        agent: { ...state.snapshot, archivedAt: state.archived ? "2026-12-01T00:00:00.000Z" : null },
      }),
      // 返回支持的命令列表；影响范围：/compact 命令能力检查。
      commands: async () => ({ commands: state.commands }),
      // 模拟时间线读取与插件通知追加；影响范围：extractor 与双向链接通知。
      timeline: {
        // 按 tail/limit 裁剪返回时间线窗口；影响范围：回合校验与上下文提取。
        refetch: async (opts) => {
          // 读取请求条数限制；影响范围：分页模拟。
          const limit = opts?.limit ?? state.timeline.length;
          // 截取尾部最新条目模拟 tail 查询并返回完整 TimelinePageLike 结构；影响范围：分页模拟与类型对齐。
          const entries = state.timeline.slice(-limit);
          return { epoch: "e1", entries, hasOlder: false };
        },
        // 记录插件追加的时间线通知；影响范围：通知断言。
        append: async (item) => {
          state.appendedItems.push(item);
          return { ok: true };
        },
      },
      // 记录发送的消息正文与选项；影响范围：首条 Prompt 与 /compact 断言。
      send: async (text, options) => {
        state.sentMessages.push({ text, options });
        return { ok: true };
      },
      // 将 mock 会话标记为已归档；影响范围：归档断言。
      archive: async () => {
        state.archived = true;
        state.snapshot.archivedAt = "2026-12-01T00:00:00.000Z";
        return { ok: true };
      },
    };
  };

  // 创建接力新会话并自动注册到 mock 映射中，便于接收首条交接 Prompt；影响范围：agents.create。
  const createAgent = async (scope: "workspace" | "global", options: AgentCreateOptionsLike) => {
    // 分配唯一接力会话 ID；影响范围：新建会话 ID。
    const newId = `handoff-agent-${++seq}`;
    // 记录创建调用详情；影响范围：创建断言。
    createdCalls.push({ scope, options });
    // 注册新建接力会话的默认 mock 状态；影响范围：后续 send/timeline.append。
    agents[newId] = {
      snapshot: {
        id: newId,
        provider: options.config.provider,
        model: null,
        cwd: options.cwd ?? "/repo/app",
        workspaceId: "ws-1",
        title: options.title ?? null,
        currentModeId: options.config.modeId ?? "auto",
        labels: options.labels,
        archivedAt: null,
        activeTurn: null,
      },
      timeline: [],
      commands: [{ name: "compact", kind: "command" }],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };
    return { id: newId };
  };

  // 返回完整 PaseoServerLike mock 实例；影响范围：测试调用方。
  const paseo: PaseoServerLike = {
    agents: {
      ref: makeRef,
      create: async (options) => createAgent("global", options),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (options) => createAgent("workspace", options),
        },
      }),
    },
  };

  return { paseo, createdCalls };
}

// 构造单条模拟对话时间线条目；影响范围：mock timeline。
function makeTurnEntry(turnId: string, text: string): TimelineEntryLike {
  // 返回满足 TimelineEntryLike 契约的 user_message 条目；影响范围：mock 时间线与类型检查。
  return {
    seqStart: 1,
    seqEnd: 1,
    timestamp: "2026-12-01T00:00:00.000Z",
    turnId,
    item: { type: "user_message", text },
  };
}

// 构造 agent.turn.after 钩子事件负载；影响范围：端到端测试触发。
function makeHookEvent(snapshot: AgentSnapshotLike, turnId: string): TurnAfterEvent {
  // 返回已完成回合事件结构；影响范围：handleAgentTurnAfter 输入。
  return {
    agent: {
      id: snapshot.id,
      workspaceId: snapshot.workspaceId ?? null,
      parentAgentId: snapshot.labels?.["paseo.parent-agent-id"] ?? null,
      provider: snapshot.provider,
      cwd: snapshot.cwd,
      title: snapshot.title,
      background: snapshot.background ?? false,
      metadata: snapshot.metadata ?? {},
      labels: snapshot.labels,
    },
    turnId,
    outcome: { kind: "completed" },
  };
}

// 每条用例运行前快照并清理宿主 AGENT_CTX_* 变量，且将 AGENT_CTX_ENV_FILE 指向不存在路径以隔离宿主机文件；业务背景：消除宿主机环境干扰；影响范围：本文件全部用例。
beforeEach(() => {
  // 重置快照字典；影响范围：环境变量恢复准备。
  savedEnvSnapshot = {};
  // 逐个保存原值并删除进程内 AGENT_CTX_* 变量；影响范围：测试前隔离。
  for (const key of ISOLATED_ENV_KEYS) {
    savedEnvSnapshot[key] = process.env[key];
    delete process.env[key];
  }
  // 默认指向一个不存在的路径，防止意外读取宿主机 ~/.agents/env/context-thresholds.env；影响范围：宿主文件隔离。
  process.env[AGENT_CTX_ENV_FILE_VAR] = path.join(os.tmpdir(), "nonexistent-context-thresholds-test.env");
});

// 每条用例运行后清理临时文件并恢复宿主原始环境变量；影响范围：测试零残留。
afterEach(async () => {
  // 恢复所有被隔离的环境变量至原始状态；影响范围：宿主进程环境还原。
  for (const key of ISOLATED_ENV_KEYS) {
    const previous = savedEnvSnapshot[key];
    if (previous === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous;
    }
  }
  // 递归删除用例产生的所有临时目录；影响范围：磁盘清理。
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

// 一、纯函数与解析边界单元测试：覆盖优先级、.env 语法、越界/畸形回退与安全摘要；影响范围：server/env-thresholds.ts。
describe("env-thresholds pure resolution", () => {
  it("prioritizes process.env over stored plugin settings for all 4 thresholds", () => {
    // 构造已自定义的插件持久化设置，验证会被 process.env 全面覆盖；影响范围：process.env 优先级验证。
    const stored: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      mainHandoffTokens: 280_000,
      mainCompactTokens: 340_000,
      subHandoffTokens: 220_000,
      subCompactTokens: 270_000,
    };
    // 注入 4 个合法阈值环境变量以及一个无关敏感变量以验证白名单隔离；影响范围：process.env 覆盖与零泄漏。
    const mockEnv: NodeJS.ProcessEnv = {
      AGENT_CTX_MAIN_HANDOFF_TOKENS: "180000",
      AGENT_CTX_MAIN_COMPACT_TOKENS: "210000",
      AGENT_CTX_SUB_HANDOFF_TOKENS: "140000",
      AGENT_CTX_SUB_COMPACT_TOKENS: "170000",
      SUPER_SECRET_TOKEN: "should-never-appear",
    };

    // 显式传 envFile=null 仅测试 process.env > storedSettings；影响范围：resolveEffectiveSettings。
    const { settings, envOverrides } = resolveEffectiveSettings(stored, mockEnv, null);

    // 断言 4 个阈值均按 process.env 生效，其余设置字段保持不变；影响范围：字段合并正确性。
    assert.equal(settings.mainHandoffTokens, 180_000);
    assert.equal(settings.mainCompactTokens, 210_000);
    assert.equal(settings.subHandoffTokens, 140_000);
    assert.equal(settings.subCompactTokens, 170_000);
    assert.equal(settings.enabled, stored.enabled);
    assert.equal(settings.archiveDelayMinutes, stored.archiveDelayMinutes);
    // 断言不修改调用方原始对象；影响范围：纯函数不可变性。
    assert.equal(stored.mainHandoffTokens, 280_000);

    // 断言 envOverrides 精确记录 4 项来源为 process.env；影响范围：覆盖元数据断言。
    assert.deepEqual(envOverrides, {
      mainHandoffTokens: { envVar: "AGENT_CTX_MAIN_HANDOFF_TOKENS", source: "process.env", value: 180_000 },
      mainCompactTokens: { envVar: "AGENT_CTX_MAIN_COMPACT_TOKENS", source: "process.env", value: 210_000 },
      subHandoffTokens: { envVar: "AGENT_CTX_SUB_HANDOFF_TOKENS", source: "process.env", value: 140_000 },
      subCompactTokens: { envVar: "AGENT_CTX_SUB_COMPACT_TOKENS", source: "process.env", value: 170_000 },
    });

    // 断言安全日志摘要包含全部 4 个 AGENT_CTX_* 项且绝不包含无关敏感环境变量；影响范围：日志脱敏与白名单边界。
    const summary = formatEnvOverridesSummary(envOverrides);
    assert.match(summary, /AGENT_CTX_MAIN_HANDOFF_TOKENS=180000\(process\.env\)/);
    assert.match(summary, /AGENT_CTX_SUB_COMPACT_TOKENS=170000\(process\.env\)/);
    assert.doesNotMatch(summary, /SUPER_SECRET_TOKEN|should-never-appear/);
  });

  it("falls back to AGENT_CTX_ENV_FILE when process.env threshold vars are unset", async () => {
    // 构造涵盖共享语法子集（可选 export、双/单引号、行尾注释）与无关密钥的 .env 文件；业务背景：P1-3 移除 shell 默认展开并统一 .env 语法子集；影响范围：.env 解析全面覆盖。
    const envFile = await writeTempEnvFile([
      // 注释行与空行测试；影响范围：.env 注释跳过。
      "# 统一阈值配置注释",
      // 空行测试；影响范围：.env 空行跳过。
      "",
      // 可选 export 与无引号整数加行尾注释；影响范围：.env 语法子集。
      "export AGENT_CTX_MAIN_HANDOFF_TOKENS=190000 # 行尾注释",
      // 双引号包裹整数加行尾注释；影响范围：.env 语法子集。
      'AGENT_CTX_MAIN_COMPACT_TOKENS="230000" # 双引号后注释',
      // 可选 export 与单引号包裹整数；影响范围：.env 语法子集。
      "export AGENT_CTX_SUB_HANDOFF_TOKENS='150000'",
      // 可选 export、双引号与行尾注释组合（替换已废弃的 shell 默认展开语法）；业务背景：P1-3 对齐共享语法子集；影响范围：.env 语法子集。
      'export AGENT_CTX_SUB_COMPACT_TOKENS="175000" # daily',
      // 非白名单密钥应被静默忽略；影响范围：白名单隔离。
      "OTHER_API_KEY=sk-secret-value",
    ].join("\n"));

    // 仅在注入 env 中设置 AGENT_CTX_ENV_FILE，不设 4 个阈值变量；影响范围：.env 文件兜底测试。
    const { settings, envOverrides } = resolveEffectiveSettings(DEFAULT_SETTINGS, {
      [AGENT_CTX_ENV_FILE_VAR]: envFile,
    });

    // 断言 4 个阈值均由 .env 文件兜底覆盖默认设置；影响范围：env-file 覆盖断言。
    assert.equal(settings.mainHandoffTokens, 190_000);
    assert.equal(settings.mainCompactTokens, 230_000);
    assert.equal(settings.subHandoffTokens, 150_000);
    assert.equal(settings.subCompactTokens, 175_000);
    assert.equal(envOverrides.mainHandoffTokens?.source, "env-file");
    assert.equal(envOverrides.mainCompactTokens?.source, "env-file");
    assert.equal(envOverrides.subHandoffTokens?.source, "env-file");
    assert.equal(envOverrides.subCompactTokens?.source, "env-file");
  });

  it("prioritizes process.env over .env file per key and falls back cleanly when process.env value is invalid", async () => {
    // 写入包含全部 4 项合法阈值的 .env 文件；影响范围：双层优先级对照。
    const envFile = await writeTempEnvFile([
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=200000",
      "AGENT_CTX_MAIN_COMPACT_TOKENS=240000",
      "AGENT_CTX_SUB_HANDOFF_TOKENS=160000",
      "AGENT_CTX_SUB_COMPACT_TOKENS=190000",
    ].join("\n"));

    // process.env 仅覆盖 mainHandoff，给 mainCompact 传非法小数以验证逐字段回退至 .env 文件；影响范围：逐键优先级与容错回退。
    const mockEnv: NodeJS.ProcessEnv = {
      [AGENT_CTX_ENV_FILE_VAR]: envFile,
      AGENT_CTX_MAIN_HANDOFF_TOKENS: "150000",
      AGENT_CTX_MAIN_COMPACT_TOKENS: "250000.5",
      AGENT_CTX_SUB_HANDOFF_TOKENS: "",
    };

    // 执行合并解析；影响范围：优先级合并。
    const { settings, envOverrides } = resolveEffectiveSettings(DEFAULT_SETTINGS, mockEnv);

    // mainHandoff 由 process.env 胜出，其余三项回退 .env 文件；影响范围：优先级精确断言。
    assert.equal(settings.mainHandoffTokens, 150_000);
    assert.equal(envOverrides.mainHandoffTokens?.source, "process.env");
    assert.equal(settings.mainCompactTokens, 240_000);
    assert.equal(envOverrides.mainCompactTokens?.source, "env-file");
    assert.equal(settings.subHandoffTokens, 160_000);
    assert.equal(envOverrides.subHandoffTokens?.source, "env-file");
    assert.equal(settings.subCompactTokens, 190_000);
    assert.equal(envOverrides.subCompactTokens?.source, "env-file");
  });

  it("safely ignores malformed, empty, float, and out-of-range values and falls back to stored settings or schema defaults", async () => {
    // 校验严格整数校验边界：10_000 与 10_000_000 合法，其余畸形与越界一律返回 null；影响范围：parseStrictThresholdToken。
    assert.equal(parseStrictThresholdToken("10000"), 10_000);
    assert.equal(parseStrictThresholdToken("10000000"), 10_000_000);
    assert.equal(parseStrictThresholdToken(" 250000 "), 250_000);
    assert.equal(parseStrictThresholdToken("9999"), null);
    assert.equal(parseStrictThresholdToken("10000001"), null);
    assert.equal(parseStrictThresholdToken(""), null);
    assert.equal(parseStrictThresholdToken("   "), null);
    assert.equal(parseStrictThresholdToken("-200000"), null);
    assert.equal(parseStrictThresholdToken("+200000"), null);
    assert.equal(parseStrictThresholdToken("300000.5"), null);
    assert.equal(parseStrictThresholdToken("300_000"), null);
    assert.equal(parseStrictThresholdToken("300,000"), null);
    assert.equal(parseStrictThresholdToken("300k"), null);
    assert.equal(parseStrictThresholdToken("3e5"), null);
    assert.equal(parseStrictThresholdToken("NaN"), null);

    // 写入含非法值与越界值的 .env 文件，验证安全回退到持久化设置；影响范围：.env 畸形值回退。
    const badEnvFile = await writeTempEnvFile([
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=9999",
      "AGENT_CTX_MAIN_COMPACT_TOKENS=10000001",
      "AGENT_CTX_SUB_HANDOFF_TOKENS=250k",
      "AGENT_CTX_SUB_COMPACT_TOKENS=",
    ].join("\n"));

    // 持久化设置含自定义值与缺省字段（由 schema 默认值补全）；影响范围：第三/第四层回退验证。
    const partialStored: Partial<ContextHandoffSettings> = {
      mainHandoffTokens: 260_000,
      subCompactTokens: 290_000,
    };

    // process.env 亦传入非法值，确保穿透两层安全回退至 storedSettings 与 schema 默认值；影响范围：全链路回退。
    const { settings, envOverrides } = resolveEffectiveSettings(
      partialStored,
      {
        [AGENT_CTX_ENV_FILE_VAR]: badEnvFile,
        AGENT_CTX_MAIN_HANDOFF_TOKENS: "not-a-number",
        AGENT_CTX_MAIN_COMPACT_TOKENS: "3.14",
        AGENT_CTX_SUB_HANDOFF_TOKENS: "-100000",
        AGENT_CTX_SUB_COMPACT_TOKENS: "99999999999999999999999",
      },
    );

    // 验证非法 .env 与 process.env 值被忽略后，partialStored 中已配置的主控 Handoff 阈值 260000 得以保留；业务背景：四层优先级回退至持久化层；影响范围：mainHandoffTokens 断言。
    assert.equal(settings.mainHandoffTokens, 260_000);
    // 验证 partialStored 缺失的主控压缩阈值安全回退至 schema 默认值；业务背景：前两层非法且第三层缺省时兜底至第四层默认值；影响范围：mainCompactTokens 断言。
    assert.equal(settings.mainCompactTokens, DEFAULT_SETTINGS.mainCompactTokens);
    // 验证 partialStored 缺失的子 Agent Handoff 阈值安全回退至 schema 默认值；业务背景：非法覆盖不得污染子 Agent 阈值；影响范围：subHandoffTokens 断言。
    assert.equal(settings.subHandoffTokens, DEFAULT_SETTINGS.subHandoffTokens);
    // 验证非法覆盖穿透后，partialStored 中已配置的子 Agent 压缩阈值 290000 得以保留；业务背景：保障合法持久化配置不受非法环境变量破坏；影响范围：subCompactTokens 断言。
    assert.equal(settings.subCompactTokens, 290_000);
    // 验证全部非法环境变量均被拦截丢弃，envOverrides 覆盖审计明细保持为空对象；业务背景：防止无效覆盖误报进入启动或触发摘要日志；影响范围：envOverrides 断言。
    assert.deepEqual(envOverrides, {});

    // 当 .env 文件不存在时应静默跳过且绝不抛错；影响范围：缺失文件容错。
    const missingFileRes = resolveEffectiveSettings(
      DEFAULT_SETTINGS,
      {},
      path.join(os.tmpdir(), "definitely-missing-ctx-thresholds-999999.env"),
    );
    assert.equal(missingFileRes.settings.mainHandoffTokens, DEFAULT_SETTINGS.mainHandoffTokens);
    assert.deepEqual(missingFileRes.envOverrides, {});

    // 校验 .env 内容解析函数仅保留白名单键且重复键按后写生效；影响范围：parseThresholdEnvFileContent。
    const parsedFile = parseThresholdEnvFileContent([
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=110000",
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=120000",
      "UNKNOWN_KEY=999999",
    ].join("\n"));
    assert.deepEqual(parsedFile, { AGENT_CTX_MAIN_HANDOFF_TOKENS: "120000" });
  });

  // 验证 P1-1 成对回退不变量：单键/双键越界分组按 .env 叠加 stored → stored → DEFAULT_SETTINGS 逐级成对回退，且合法单/双键调整正常生效；业务背景：防止 /compact 抢跑在 Handoff 之前；影响范围：resolveEffectiveSettings。
  it("enforces handoff < compact per group via paired rollback while allowing valid single or paired overrides", async () => {
    // 用例 1：仅设 MAIN_HANDOFF=400000（默认 compact=350000）触发主分组成对回退至 300000/350000，并移出冲突覆盖键；业务背景：P1-1 主会话单键越界；影响范围：主会话分组。
    const mainSingleHigh = resolveEffectiveSettings(
      DEFAULT_SETTINGS,
      { AGENT_CTX_MAIN_HANDOFF_TOKENS: "400000" },
      null,
    );
    // 断言主会话阈值成对回退至合法 300k/350k；影响范围：主会话不变量。
    assert.equal(mainSingleHigh.settings.mainHandoffTokens, 300_000);
    // 断言主会话 compact 保持合法 350k；影响范围：主会话不变量。
    assert.equal(mainSingleHigh.settings.mainCompactTokens, 350_000);
    // 断言冲突被回退的键不再出现在 envOverrides 中；影响范围：覆盖溯源同步。
    assert.deepEqual(mainSingleHigh.envOverrides, {});

    // 用例 2：仅设 SUB_HANDOFF=320000（默认 compact=300000）仅回退子分组至 250000/300000，同组外合法的 MAIN_HANDOFF=280000 正常保留；业务背景：P1-1 子会话单键越界与分组隔离；影响范围：子会话分组。
    const subSingleHigh = resolveEffectiveSettings(
      DEFAULT_SETTINGS,
      {
        // 合法的主会话单键调整（280k < 350k）应不受子分组冲突影响；影响范围：分组隔离。
        AGENT_CTX_MAIN_HANDOFF_TOKENS: "280000",
        // 越界的子会话单键（320k >= 300k）应触发子分组成对回退；影响范围：子会话回退。
        AGENT_CTX_SUB_HANDOFF_TOKENS: "320000",
      },
      null,
    );
    // 断言子会话 Handoff 回退至 250k；影响范围：子会话不变量。
    assert.equal(subSingleHigh.settings.subHandoffTokens, 250_000);
    // 断言子会话 compact 保持 300k；影响范围：子会话不变量。
    assert.equal(subSingleHigh.settings.subCompactTokens, 300_000);
    // 断言未冲突的主会话单键调整 280k 正常生效；影响范围：合法单键调整。
    assert.equal(subSingleHigh.settings.mainHandoffTokens, 280_000);
    // 断言主会话 compact 仍为 350k；影响范围：主会话基线。
    assert.equal(subSingleHigh.settings.mainCompactTokens, 350_000);
    // 断言 envOverrides 仅保留实际生效的主会话覆盖键，剔除已回退的子会话冲突键；影响范围：envOverrides 同步裁剪。
    assert.deepEqual(subSingleHigh.envOverrides, {
      mainHandoffTokens: { envVar: "AGENT_CTX_MAIN_HANDOFF_TOKENS", source: "process.env", value: 280_000 },
    });

    // 用例 3：仅设 MAIN_COMPACT=250000（低于默认 mainHandoff=300000）触发主分组成对回退；业务背景：P1-1 compact 下调越界；影响范围：主会话分组。
    const mainCompactTooLow = resolveEffectiveSettings(
      DEFAULT_SETTINGS,
      { AGENT_CTX_MAIN_COMPACT_TOKENS: "250000" },
      null,
    );
    // 断言主会话 Handoff 保持合法 300k；影响范围：主会话回退。
    assert.equal(mainCompactTooLow.settings.mainHandoffTokens, 300_000);
    // 断言主会话 compact 回退至合法 350k；影响范围：主会话回退。
    assert.equal(mainCompactTooLow.settings.mainCompactTokens, 350_000);
    // 断言冲突的 MAIN_COMPACT 键已从 envOverrides 移出；影响范围：覆盖溯源同步。
    assert.deepEqual(mainCompactTooLow.envOverrides, {});

    // 用例 4：双设倒挂 MAIN_HANDOFF=400000 + MAIN_COMPACT=350000 与相等 350000/350000 均成对回退；业务背景：P1-1 严格小于校验；影响范围：主会话分组。
    const mainPairInverted = resolveEffectiveSettings(
      DEFAULT_SETTINGS,
      {
        // 主 Handoff 高于主 compact 构成非法倒挂组合；影响范围：双设越界回退。
        AGENT_CTX_MAIN_HANDOFF_TOKENS: "400000",
        // 主 compact 低于主 Handoff 构成非法倒挂组合；影响范围：双设越界回退。
        AGENT_CTX_MAIN_COMPACT_TOKENS: "350000",
      },
      null,
    );
    // 断言双设倒挂回退至合法 300k/350k 且清空 envOverrides；影响范围：双设越界断言。
    assert.equal(mainPairInverted.settings.mainHandoffTokens, 300_000);
    // 断言 compact 回退至 350k；影响范围：双设越界断言。
    assert.equal(mainPairInverted.settings.mainCompactTokens, 350_000);
    // 断言 envOverrides 清空；影响范围：覆盖溯源同步。
    assert.deepEqual(mainPairInverted.envOverrides, {});

    // 校验相等边界（handoff === compact）同样视为冲突并触发成对回退；业务背景：严格保证 handoff < compact；影响范围：相等边界。
    const mainPairEqual = resolveEffectiveSettings(
      DEFAULT_SETTINGS,
      {
        // 与 compact 相等触发回退；影响范围：相等边界断言。
        AGENT_CTX_MAIN_HANDOFF_TOKENS: "350000",
        // 与 handoff 相等触发回退；影响范围：相等边界断言。
        AGENT_CTX_MAIN_COMPACT_TOKENS: "350000",
      },
      null,
    );
    // 断言相等边界回退至 300k/350k；影响范围：相等边界断言。
    assert.equal(mainPairEqual.settings.mainHandoffTokens, 300_000);
    // 断言相等边界 compact 保持 350k；影响范围：相等边界断言。
    assert.equal(mainPairEqual.settings.mainCompactTokens, 350_000);
    // 断言相等边界不保留失效覆盖键；影响范围：envOverrides 同步裁剪。
    assert.deepEqual(mainPairEqual.envOverrides, {});

    // 用例 5：合法双设 MAIN_HANDOFF=400000 + MAIN_COMPACT=450000 正常生效；业务背景：不能误伤合法抬高阈值的成对配置；影响范围：合法双键调整。
    const mainValidPair = resolveEffectiveSettings(
      DEFAULT_SETTINGS,
      {
        // 合法抬高主会话 Handoff 至 400k；影响范围：合法双设。
        AGENT_CTX_MAIN_HANDOFF_TOKENS: "400000",
        // 同步合法抬高主会话 compact 至 450k（400k < 450k）；影响范围：合法双设。
        AGENT_CTX_MAIN_COMPACT_TOKENS: "450000",
      },
      null,
    );
    // 断言合法双设 Handoff 400k 生效；影响范围：合法双设断言。
    assert.equal(mainValidPair.settings.mainHandoffTokens, 400_000);
    // 断言合法双设 compact 450k 生效；影响范围：合法双设断言。
    assert.equal(mainValidPair.settings.mainCompactTokens, 450_000);
    // 断言合法双设的两个键均写入 envOverrides；影响范围：覆盖溯源断言。
    assert.deepEqual(mainValidPair.envOverrides, {
      mainHandoffTokens: { envVar: "AGENT_CTX_MAIN_HANDOFF_TOKENS", source: "process.env", value: 400_000 },
      mainCompactTokens: { envVar: "AGENT_CTX_MAIN_COMPACT_TOKENS", source: "process.env", value: 450_000 },
    });

    // 用例 6：验证成对回退级联链（process.env 冲突 → 纯 .env 叠加 storedSettings → storedSettings → DEFAULT_SETTINGS）；业务背景：P1-1 完整三级回退链；影响范围：resolveThresholdPair。
    const validEnvFile = await writeTempEnvFile([
      // 合法 .env 基线 210k/260k；影响范围：候选基线 2 验证。
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=210000",
      // 合法 .env compact 260k；影响范围：候选基线 2 验证。
      "AGENT_CTX_MAIN_COMPACT_TOKENS=260000",
    ].join("\n"));
    // process.env 仅注入冲突的 MAIN_HANDOFF=320000（高于 .env 的 260k）时，主分组应整组回退至纯 .env 叠加的 210k/260k；业务背景：候选基线 1→2 降级；影响范围：envOverrides 同步。
    const fallbackToEnvFile = resolveEffectiveSettings(
      DEFAULT_SETTINGS,
      {
        // 指定临时合法 .env 文件；影响范围：.env 基线。
        [AGENT_CTX_ENV_FILE_VAR]: validEnvFile,
        // process.env 冲突值高于 .env compact 260k；影响范围：触发基线 2 回退。
        AGENT_CTX_MAIN_HANDOFF_TOKENS: "320000",
      },
    );
    // 断言回退至 .env 基线 210k/260k；影响范围：候选基线 2 断言。
    assert.equal(fallbackToEnvFile.settings.mainHandoffTokens, 210_000);
    // 断言 compact 保持 .env 基线 260k；影响范围：候选基线 2 断言。
    assert.equal(fallbackToEnvFile.settings.mainCompactTokens, 260_000);
    // 断言 envOverrides 精确反映最终生效的 env-file 来源，移除被回退的 process.env 冲突键；影响范围：envOverrides 同步。
    assert.deepEqual(fallbackToEnvFile.envOverrides, {
      mainHandoffTokens: { envVar: "AGENT_CTX_MAIN_HANDOFF_TOKENS", source: "env-file", value: 210_000 },
      mainCompactTokens: { envVar: "AGENT_CTX_MAIN_COMPACT_TOKENS", source: "env-file", value: 260_000 },
    });

    // 构造自身冲突的 .env 文件（仅设 MAIN_HANDOFF=360000 高于 stored 340000），验证跳过 .env 直接回退 storedSettings 280k/340k；业务背景：候选基线 2→3 降级；影响范围：storedSettings 回退。
    const conflictEnvFile = await writeTempEnvFile("AGENT_CTX_MAIN_HANDOFF_TOKENS=360000\n");
    // 构造合法的自定义 storedSettings（280k/340k）；影响范围：候选基线 3。
    const customStored: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      mainHandoffTokens: 280_000,
      mainCompactTokens: 340_000,
    };
    // 验证 .env 冲突时回退到 customStored 并清空 envOverrides；影响范围：候选基线 3 断言。
    const fallbackToStored = resolveEffectiveSettings(customStored, { [AGENT_CTX_ENV_FILE_VAR]: conflictEnvFile });
    // 断言回退至 storedSettings 280k；影响范围：候选基线 3 断言。
    assert.equal(fallbackToStored.settings.mainHandoffTokens, 280_000);
    // 断言回退至 storedSettings 340k；影响范围：候选基线 3 断言。
    assert.equal(fallbackToStored.settings.mainCompactTokens, 340_000);
    // 断言冲突的 .env 键未写入 envOverrides；影响范围：envOverrides 同步。
    assert.deepEqual(fallbackToStored.envOverrides, {});

    // 构造自身倒挂的 storedSettings（mainHandoff=400k, mainCompact=350k），验证最终兜底回退至 DEFAULT_SETTINGS 300k/350k；业务背景：候选基线 3→4 兜底；影响范围：DEFAULT_SETTINGS 兜底。
    const brokenStored: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      mainHandoffTokens: 400_000,
      mainCompactTokens: 350_000,
    };
    // 无环境变量覆盖时，倒挂 storedSettings 应回退至默认 300k/350k；影响范围：候选基线 4 断言。
    const fallbackToDefault = resolveEffectiveSettings(brokenStored, {}, null);
    // 断言兜底回退至 DEFAULT_SETTINGS.mainHandoffTokens（300k）；影响范围：候选基线 4 断言。
    assert.equal(fallbackToDefault.settings.mainHandoffTokens, DEFAULT_SETTINGS.mainHandoffTokens);
    // 断言兜底回退至 DEFAULT_SETTINGS.mainCompactTokens（350k）；影响范围：候选基线 4 断言。
    assert.equal(fallbackToDefault.settings.mainCompactTokens, DEFAULT_SETTINGS.mainCompactTokens);
    // 断言无环境变量覆盖；影响范围：envOverrides 断言。
    assert.deepEqual(fallbackToDefault.envOverrides, {});
  });

  // 验证 P1-3 统一 .env 共享语法子集、移除 ${KEY:-DEFAULT} 展开、10 位长度上限与重复键末值胜出；业务背景：保证 TS 插件与 Python/Shell 100% 同源同口径；影响范围：parseStrictThresholdToken 与 parseThresholdEnvFileContent。
  it("aligns .env shared syntax subset, rejects shell default expansion and >10-digit numbers, and uses last-value-wins", async () => {
    // 构造 5000 位纯数字串与 11 位超长数字串，验证在数值转换前即被拒绝；业务背景：P1-3 防止 5000 位超大数字串导致 Python ValueError 与跨进程分叉；影响范围：parseStrictThresholdToken。
    const hugeDigits5000 = "9".repeat(5000);
    // 断言 5000 位纯数字被拒绝返回 null；影响范围：位数上限门禁。
    assert.equal(parseStrictThresholdToken(hugeDigits5000), null);
    // 断言 11 位纯数字（含前导零 11 位与普通 11 位）均在转换前被拒绝；影响范围：位数上限门禁。
    assert.equal(parseStrictThresholdToken("00000300000"), null);
    // 断言 11 位超大整数被拒绝；影响范围：位数上限门禁。
    assert.equal(parseStrictThresholdToken("12345678901"), null);
    // 断言 ${KEY:-DEFAULT} 表达式在严格解析中被拒绝；影响范围：移除 shell 展开。
    assert.equal(parseStrictThresholdToken("${AGENT_CTX_MAIN_HANDOFF_TOKENS:-200000}"), null);

    // 写入同时包含共享合法语法、${KEY:-DEFAULT}、5000 位纯数字与重复键的 .env 文件；业务背景：P1-3 正反例综合验证；影响范围：resolveEffectiveSettings。
    const syntaxEnvFile = await writeTempEnvFile([
      // 合法共享语法子集：export + 双引号 + 行尾 # 注释，应正常生效；影响范围：正向语法验证。
      'export AGENT_CTX_MAIN_HANDOFF_TOKENS="200000" # daily',
      // 合法重复键测试：先写 260000 后写 280000，应末值胜出取 280000；影响范围：重复键末值胜出。
      "AGENT_CTX_MAIN_COMPACT_TOKENS=260000",
      // 重复键末值覆盖前值；影响范围：重复键末值胜出。
      "export AGENT_CTX_MAIN_COMPACT_TOKENS='280000' # last wins",
      // 已移除的 shell 默认值展开语法，必须被拒绝并回退至默认 250000；影响范围：移除 ${KEY:-DEFAULT} 负向验证。
      'export AGENT_CTX_SUB_HANDOFF_TOKENS="${AGENT_CTX_SUB_HANDOFF_TOKENS:-200000}"',
      // 5000 位超长纯数字串，必须被拒绝并回退至默认 300000；影响范围：位数上限负向验证。
      `AGENT_CTX_SUB_COMPACT_TOKENS=${hugeDigits5000}`,
    ].join("\n"));

    // 解析该 .env 文件并核对 4 项阈值与 envOverrides；影响范围：.env 全链路验证。
    const { settings, envOverrides } = resolveEffectiveSettings(DEFAULT_SETTINGS, {
      [AGENT_CTX_ENV_FILE_VAR]: syntaxEnvFile,
    });
    // 断言 export + 双引号 + 行尾 # 注释生效为 200000；影响范围：共享语法正向断言。
    assert.equal(settings.mainHandoffTokens, 200_000);
    // 断言重复键末值胜出生效为 280000；影响范围：重复键正向断言。
    assert.equal(settings.mainCompactTokens, 280_000);
    // 断言 ${AGENT_CTX_SUB_HANDOFF_TOKENS:-200000} 被拒绝并回退默认 250000；影响范围：移除 shell 展开断言。
    assert.equal(settings.subHandoffTokens, DEFAULT_SETTINGS.subHandoffTokens);
    // 断言 5000 位纯数字被拒绝并回退默认 300000；影响范围：位数上限断言。
    assert.equal(settings.subCompactTokens, DEFAULT_SETTINGS.subCompactTokens);
    // 断言 envOverrides 仅记录合法生效的两项，被拒绝的两项不进入 envOverrides；影响范围：覆盖溯源断言。
    assert.deepEqual(envOverrides, {
      mainHandoffTokens: { envVar: "AGENT_CTX_MAIN_HANDOFF_TOKENS", source: "env-file", value: 200_000 },
      mainCompactTokens: { envVar: "AGENT_CTX_MAIN_COMPACT_TOKENS", source: "env-file", value: 280_000 },
    });

    // 补充验证无引号 ${AGENT_CTX_MAIN_HANDOFF_TOKENS:-200000} 同样被拒绝并回退默认 300000；业务背景：P1-3 无引号 shell 展开负向验证；影响范围：unwrapEnvValue。
    const unquotedShellDefaultFile = await writeTempEnvFile(
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=${AGENT_CTX_MAIN_HANDOFF_TOKENS:-200000}\n",
    );
    // 执行解析并断言安全回退至默认 300000 且 envOverrides 为空；影响范围：无引号 shell 展开断言。
    const unquotedRes = resolveEffectiveSettings(DEFAULT_SETTINGS, {
      [AGENT_CTX_ENV_FILE_VAR]: unquotedShellDefaultFile,
    });
    // 断言主 Handoff 保持默认 300k；影响范围：负向断言。
    assert.equal(unquotedRes.settings.mainHandoffTokens, DEFAULT_SETTINGS.mainHandoffTokens);
    // 断言 envOverrides 为空；影响范围：负向断言。
    assert.deepEqual(unquotedRes.envOverrides, {});
  });

  // 验证 CR R2 P1-3 反例：同文件中后出现的越界、超长、shell 展开或畸形值必须跳过，绝不覆盖前一条已解析的合法值；业务背景：与 Python/Zsh/Shell 同步脚本四端解析语义严格一致；影响范围：parseThresholdEnvFileContent 与 resolveEffectiveSettings。
  it("preserves prior valid .env value when a subsequent duplicate key is out-of-range or malformed", async () => {
    // 构造 CR R2 反例 .env 内容：先声明合法的 200000，后出现越界值 9999；业务背景：复现并锁定 CR R2 P1-3 问题；影响范围：resolveEffectiveSettings。
    const r2EnvContent = [
      // 前一条合法主会话 Handoff 阈值 200000；影响范围：合法前值保留。
      'export AGENT_CTX_MAIN_HANDOFF_TOKENS="200000" # daily',
      // 后一条越界值 9999（低于 10000 下限），应被跳过而不覆盖 200000；影响范围：非法后值跳过。
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=9999",
    ].join("\n");
    // 写入临时 .env 文件用于端到端 resolveEffectiveSettings 校验；影响范围：.env 文件解析。
    const r2EnvFile = await writeTempEnvFile(r2EnvContent);
    // 解析生效配置并核对前一条合法值未被覆盖；影响范围：resolveEffectiveSettings。
    const { settings, envOverrides } = resolveEffectiveSettings(DEFAULT_SETTINGS, {
      [AGENT_CTX_ENV_FILE_VAR]: r2EnvFile,
    });
    // 断言主会话 Handoff 阈值保留为前一条合法值 200000；影响范围：CR R2 P1-3 验收断言。
    assert.equal(settings.mainHandoffTokens, 200_000);
    // 断言覆盖来源仍精确归属 env-file；影响范围：CR R2 P1-3 来源溯源断言。
    assert.equal(envOverrides.mainHandoffTokens?.source, "env-file");
    // 断言覆盖元数据记录的生效值为 200000；影响范围：CR R2 P1-3 元数据断言。
    assert.equal(envOverrides.mainHandoffTokens?.value, 200_000);

    // 补充直接校验 parseThresholdEnvFileContent：后续越界上/下限、${...}、5000 位串与畸形文本均不覆盖合法前值；业务背景：P1-3 全类型非法后值回归；影响范围：parseThresholdEnvFileContent。
    const parsedWithTrailingInvalid = parseThresholdEnvFileContent([
      // 合法前值 200000；影响范围：合法前值。
      'export AGENT_CTX_MAIN_HANDOFF_TOKENS="200000" # daily',
      // 低于下限 10000 的越界后值；影响范围：非法后值跳过。
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=9999",
      // 超过上限 10000000 的越界后值；影响范围：非法后值跳过。
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=10000001",
      // 已废弃的 shell 默认展开后值；影响范围：非法后值跳过。
      'AGENT_CTX_MAIN_HANDOFF_TOKENS="${AGENT_CTX_MAIN_HANDOFF_TOKENS:-150000}"',
      // 超过 10 位长度上限的 5000 位纯数字串；影响范围：非法后值跳过。
      `AGENT_CTX_MAIN_HANDOFF_TOKENS=${"9".repeat(5000)}`,
      // 非数字畸形文本后值；影响范围：非法后值跳过。
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=not-a-number",
    ].join("\n"));
    // 断言解析映射中仅保留合法前值 "200000"；影响范围：parseThresholdEnvFileContent 契约断言。
    assert.deepEqual(parsedWithTrailingInvalid, { AGENT_CTX_MAIN_HANDOFF_TOKENS: "200000" });
  });
});

// 二、引擎与服务端入口端到端测试：验证环境变量覆盖实时驱动主/子 Handoff 与 /compact 兜底；影响范围：handoff-engine.ts 与 index.server.ts。
describe("handoff-engine env threshold integration", () => {
  it("triggers main agent handoff and /compact at process.env overridden thresholds", async () => {
    // 准备独立临时存储；影响范围：端到端隔离。
    const store = await makeTempStore();
    // 持久化设置仍为默认 300k/350k 且关闭旧主归档，以便第二轮触发 /compact 兜底；影响范围：主会话覆盖验证。
    const storedSettings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      mainHandoffTokens: 300_000,
      mainCompactTokens: 350_000,
      archiveOldMainOnHandoff: false,
    };
    // 通过 process.env 将主会话 Handoff 与 /compact 阈值分别下调至 120k 与 150k；影响范围：process.env 覆盖生效。
    process.env.AGENT_CTX_MAIN_HANDOFF_TOKENS = "120000";
    process.env.AGENT_CTX_MAIN_COMPACT_TOKENS = "150000";

    // 构造主会话（首轮 125k 低于 300k 但达到 env 覆盖的 120k）；影响范围：主 Handoff 触发边界。
    const mainState: MockAgentState = {
      snapshot: {
        id: "main-env-1",
        provider: "antigravity",
        model: "gemini-4-neon",
        cwd: "/repo/app",
        workspaceId: "ws-1",
        title: "主控 env 覆盖验证",
        currentModeId: "auto",
        labels: { "paseo.session-role": "main" },
        lastUsage: { contextWindowUsedTokens: 125_000, contextWindowMaxTokens: 1_000_000 },
        archivedAt: null,
        activeTurn: null,
      },
      timeline: [makeTurnEntry("t-m1", "第一轮主控消息")],
      commands: [{ name: "compact", kind: "command" }],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };
    // 构造 mock Paseo 服务；影响范围：端到端模拟。
    const { paseo, createdCalls } = createMockPaseo({ "main-env-1": mainState });
    // 收集 info 日志用于确认覆盖摘要仅输出 AGENT_CTX_*；影响范围：日志验证。
    const infoLogs: string[] = [];
    const logger = {
      info: (...args: unknown[]) => infoLogs.push(args.map(String).join(" ")),
      warn: () => undefined,
      error: () => undefined,
    };

    // 第 1 轮（125k >= env 120k，但 < stored 300k）：应触发主会话 Handoff 且不触发 /compact；影响范围：主 Handoff 断言。
    await handleAgentTurnAfter(
      { store, getSettings: () => storedSettings, logger },
      makeHookEvent(mainState.snapshot, "t-m1"),
      paseo,
    );
    assert.equal(createdCalls.length, 1);
    assert.equal(mainState.sentMessages.length, 0);
    assert.ok(infoLogs.some((line) => line.includes("AGENT_CTX_MAIN_HANDOFF_TOKENS=120000(process.env)")));

    // 第 2 轮（155k >= env 150k，但 < stored 350k）：因旧主未归档且已完成 Handoff，应触发 /compact 兜底；影响范围：主 /compact 断言。
    mainState.snapshot.lastUsage = { contextWindowUsedTokens: 155_000, contextWindowMaxTokens: 1_000_000 };
    mainState.timeline.push(makeTurnEntry("t-m2", "第二轮主控消息"));
    await handleAgentTurnAfter(
      { store, getSettings: () => storedSettings, logger },
      makeHookEvent(mainState.snapshot, "t-m2"),
      paseo,
    );
    assert.equal(createdCalls.length, 1);
    assert.equal(mainState.sentMessages.length, 1);
    assert.equal(mainState.sentMessages[0]?.text, "/compact");
  });

  it("triggers subagent handoff and /compact via AGENT_CTX_ENV_FILE fallback and respects process.env precedence", async () => {
    // 准备独立临时存储；影响范围：子会话端到端隔离。
    const store = await makeTempStore();
    // 写入临时 .env 文件将子会话 Handoff/Compact 阈值下调为 90k/110k；影响范围：.env 兜底触发验证。
    const envFile = await writeTempEnvFile([
      "export AGENT_CTX_SUB_HANDOFF_TOKENS=90000",
      "export AGENT_CTX_SUB_COMPACT_TOKENS=110000",
    ].join("\n"));
    // 仅设置 AGENT_CTX_ENV_FILE，验证无 process.env 阈值时由 .env 接管；影响范围：.env 文件注入。
    process.env[AGENT_CTX_ENV_FILE_VAR] = envFile;

    // 持久化设置保持默认 250k/300k，并关闭旧子归档以验证后续回合的 /compact 兜底；影响范围：子会话测试设置。
    const storedSettings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      subHandoffTokens: 250_000,
      subCompactTokens: 300_000,
      archiveOldSubagentOnHandoff: false,
    };

    // 构造父会话与子会话（子会话 95k 低于 250k 但达到 .env 设定的 90k）；影响范围：子会话 Handoff 验证。
    const parentState: MockAgentState = {
      snapshot: {
        id: "parent-1",
        provider: "antigravity",
        model: "gemini-4-neon",
        cwd: "/repo/app",
        workspaceId: "ws-1",
        title: "父主控",
        currentModeId: "auto",
        labels: { "paseo.session-role": "main" },
        archivedAt: null,
        activeTurn: null,
      },
      timeline: [],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };
    const subState: MockAgentState = {
      snapshot: {
        id: "sub-env-1",
        provider: "antigravity",
        model: "gemini-4-neon",
        cwd: "/repo/app",
        workspaceId: "ws-1",
        title: "[rd] 子任务 env 文件覆盖",
        currentModeId: "auto",
        labels: {
          "paseo.session-role": "subagent",
          "paseo.parent-agent-id": "parent-1",
        },
        lastUsage: { contextWindowUsedTokens: 95_000, contextWindowMaxTokens: 1_000_000 },
        archivedAt: null,
        activeTurn: null,
      },
      timeline: [makeTurnEntry("t-s1", "第一轮子任务消息")],
      commands: [{ name: "compact", kind: "command" }],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };

    // 构造 mock 服务；影响范围：子会话模拟。
    const { paseo, createdCalls } = createMockPaseo({
      "parent-1": parentState,
      "sub-env-1": subState,
    });

    // 先验证合法单键 process.env 优先于 .env：设 SUB_HANDOFF=100k（满足 100k < .env compact 110k），95k 不应触发子会话 Handoff；业务背景：P1-1 生效后仅合法组合（handoff < compact）覆盖 .env；影响范围：端到端优先级校验。
    process.env.AGENT_CTX_SUB_HANDOFF_TOKENS = "100000";
    // 执行回合回调校验 95k 未达到 process.env 的 100k 阈值；影响范围：process.env 优先级断言。
    await handleAgentTurnAfter(
      { store, getSettings: () => storedSettings },
      makeHookEvent(subState.snapshot, "t-s1"),
      paseo,
    );
    // 断言尚未创建接力会话；影响范围：process.env 优先级断言。
    assert.equal(createdCalls.length, 0);

    // 移除 process.env 覆盖后，.env 的 90k 生效，95k 立即触发子会话 Handoff 并通知父会话；影响范围：.env 兜底触发校验。
    delete process.env.AGENT_CTX_SUB_HANDOFF_TOKENS;
    await handleAgentTurnAfter(
      { store, getSettings: () => storedSettings },
      makeHookEvent(subState.snapshot, "t-s1"),
      paseo,
    );
    assert.equal(createdCalls.length, 1);
    assert.equal(createdCalls[0]?.options.parent, "parent-1");
    assert.equal(parentState.sentMessages.length, 1);
    assert.equal(subState.sentMessages.length, 0);

    // 第 2 轮（115k >= .env 110k，但 < stored 300k）：触发子会话 /compact 兜底；影响范围：子会话 /compact 校验。
    subState.snapshot.lastUsage = { contextWindowUsedTokens: 115_000, contextWindowMaxTokens: 1_000_000 };
    subState.timeline.push(makeTurnEntry("t-s2", "第二轮子任务消息"));
    await handleAgentTurnAfter(
      { store, getSettings: () => storedSettings },
      makeHookEvent(subState.snapshot, "t-s2"),
      paseo,
    );
    assert.equal(subState.sentMessages.length, 1);
    assert.equal(subState.sentMessages[0]?.text, "/compact");
  });

  it("applies env overrides through index.server contribute entry without leaking unrelated env vars", async () => {
    // 准备独立存储与 mock 主会话；影响范围：index.server 集成验证。
    const store = await makeTempStore();
    const mainState: MockAgentState = {
      snapshot: {
        id: "main-entry-1",
        provider: "antigravity",
        model: "gemini-4-neon",
        cwd: "/repo/app",
        workspaceId: "ws-1",
        title: "入口集成主会话",
        currentModeId: "auto",
        labels: { "paseo.session-role": "main" },
        lastUsage: { contextWindowUsedTokens: 135_000, contextWindowMaxTokens: 1_000_000 },
        archivedAt: null,
        activeTurn: null,
      },
      timeline: [makeTurnEntry("t-entry-1", "入口主会话首轮消息")],
      commands: [{ name: "compact", kind: "command" }],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };
    // 构造 mock 服务并捕获注册的 agent.turn.after 钩子回调；影响范围：插件入口测试。
    const { paseo, createdCalls } = createMockPaseo({ "main-entry-1": mainState });
    // 用 Map 保存已注册的钩子，避免 TS 控制流将回调赋值的局部变量收窄为 never；影响范围：入口集成测试类型安全。
    const hookMap = new Map<string, (payload: TurnAfterEvent, ctx: { paseo: PaseoServerLike }) => Promise<void>>();
    // 收集入口与引擎所有日志以验证零敏感泄漏；影响范围：安全日志断言。
    const logs: string[] = [];
    const logger = {
      info: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
      warn: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
      error: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
    };

    // 调用插件服务端入口，注入含 AGENT_CTX_* 与敏感假变量的隔离 env；影响范围：contributeServer 集成测试。
    const cleanup = (
      contributeServer as unknown as (
        server: Record<string, unknown>,
        overrides?: Record<string, unknown>,
      ) => () => void
    )(
      {
        registerSettings: () => ({
          read: async () => ({ status: "ready", revision: "1", values: DEFAULT_SETTINGS }),
          subscribe: () => () => undefined,
        }),
        addHook: (name: string, handler: (payload: TurnAfterEvent, ctx: { paseo: PaseoServerLike }) => Promise<void>) => {
          // 登记钩子以便测试按事件名直接触发；影响范围：入口钩子模拟。
          hookMap.set(name, handler);
          return () => undefined;
        },
      },
      {
        store,
        logger,
        env: {
          AGENT_CTX_MAIN_HANDOFF_TOKENS: "130000",
          SECRET_API_KEY: "top-secret-never-log",
        },
        thresholdEnvFile: null,
      },
    );

    try {
      // 等待启动预读微任务完成；影响范围：确保启动覆盖日志已落入 logs。
      await new Promise((resolve) => setTimeout(resolve, 10));
      // 取出已注册的 agent.turn.after 回调并校验非空；影响范围：钩子注册断言。
      const turnAfterHandler = hookMap.get("agent.turn.after");
      assert.ok(turnAfterHandler);
      // 触发 agent.turn.after（135k >= 注入的 130k，远低于持久化默认 300k）；影响范围：入口阈值覆盖生效验证。
      await turnAfterHandler(makeHookEvent(mainState.snapshot, "t-entry-1"), { paseo });
      // 断言已按注入环境变量触发 Handoff，且全部日志不含敏感环境变量；影响范围：端到端与安全断言。
      assert.equal(createdCalls.length, 1);
      assert.ok(logs.some((line) => line.includes("AGENT_CTX_MAIN_HANDOFF_TOKENS=130000(process.env)")));
      assert.ok(logs.every((line) => !line.includes("SECRET_API_KEY") && !line.includes("top-secret-never-log")));
    } finally {
      // 卸载插件清理定时器与钩子；影响范围：资源回收。
      cleanup();
    }
  });

  // 集成验证 P1-1：仅设 AGENT_CTX_MAIN_HANDOFF_TOKENS=400000（高于默认 compact 350000）时成对回退至 300000/350000，空闲主会话在 360000 优先执行 Handoff 且绝不越过 Handoff 抢跑 /compact；业务背景：复现并锁定 CR R1 P1-1 根因；影响范围：handleAgentTurnAfter 与 resolveEffectiveSettings。
  it("rolls back conflicting single-key MAIN_HANDOFF=400000 so idle main session at 360000 triggers handoff instead of jumping ahead with /compact", async () => {
    // 创建隔离临时状态存储；影响范围：端到端测试隔离。
    const store = await makeTempStore();
    // 构造默认 300k/350k 持久化配置且支持 /compact（不归档旧主，完全还原 CR R1 复现条件）；影响范围：集成夹具。
    const storedSettings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      mainHandoffTokens: 300_000,
      mainCompactTokens: 350_000,
      archiveOldMainOnHandoff: false,
    };
    // 仅在进程环境中设置越界的 MAIN_HANDOFF=400000（高于 compact 350000）；影响范围：P1-1 故障场景复现。
    process.env.AGENT_CTX_MAIN_HANDOFF_TOKENS = "400000";

    // 构造支持 compact 命令且当前用量为 360000 的空闲主会话；影响范围：P1-1 集成复现对象。
    const mainState: MockAgentState = {
      snapshot: {
        // 主会话 ID；影响范围：mock 会话标识。
        id: "main-p1-1-guard",
        // 主会话 provider；影响范围：接力继承配置。
        provider: "antigravity",
        // 主会话 model；影响范围：接力继承配置。
        model: "gemini-4-neon",
        // 工作目录；影响范围：接力创建参数。
        cwd: "/repo/app",
        // 工作区 ID；影响范围：接力创建作用域。
        workspaceId: "ws-1",
        // 会话标题；影响范围：接力标题生成。
        title: "P1-1 防止压缩抢跑集成验证",
        // 权限模式；影响范围：接力继承配置。
        currentModeId: "auto",
        // 显式声明为主会话角色；影响范围：角色判定。
        labels: { "paseo.session-role": "main" },
        // 上下文用量 360000（高于默认 300k/350k 且低于冲突的 400k）；影响范围：P1-1 精准触发点。
        lastUsage: { contextWindowUsedTokens: 360_000, contextWindowMaxTokens: 1_000_000 },
        // 空闲未归档状态；影响范围：门控条件。
        archivedAt: null,
        // 无活跃回合；影响范围：空闲会话门控。
        activeTurn: null,
      },
      // 首轮时间线条目；影响范围：上下文提取与回合核对。
      timeline: [makeTurnEntry("t-p1-1", "空闲主会话 360k 触发核验")],
      // 声明支持 /compact 命令，验证若未回退原本会抢跑触发 /compact；影响范围：/compact 能力模拟。
      commands: [{ name: "compact", kind: "command" }],
      // 初始无已发消息；影响范围：/compact 未抢跑断言。
      sentMessages: [],
      // 初始无时间线插件通知；影响范围：状态初始化。
      appendedItems: [],
      // 初始未归档；影响范围：状态初始化。
      archived: false,
    };
    // 构造 mock Paseo 服务端实例；影响范围：集成执行环境。
    const { paseo, createdCalls } = createMockPaseo({ "main-p1-1-guard": mainState });

    // 执行回合结束钩子，验证主分组已成对回退至 300k/350k 并先触发 Handoff 而跳过本轮 /compact；影响范围：P1-1 端到端行为。
    await handleAgentTurnAfter(
      { store, getSettings: () => storedSettings },
      makeHookEvent(mainState.snapshot, "t-p1-1"),
      paseo,
    );

    // 断言已触发主会话 Handoff 并创建 1 个接力新会话；影响范围：Handoff 优先触发断言。
    assert.equal(createdCalls.length, 1);
    // 断言旧主会话未收到任何 /compact 指令，绝未越过 Handoff 抢跑压缩；影响范围：防压缩抢跑断言。
    assert.equal(mainState.sentMessages.length, 0);
  });
});
