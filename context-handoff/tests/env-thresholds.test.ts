// 引入严格断言库，校验环境变量覆盖优先级、边界校验与引擎端到端行为；业务背景：覆盖 AGENT_CTX_* 接入验收项；影响范围：tests/env-thresholds.test.ts。
import assert from "node:assert/strict";
// 引入同步文件系统模块，用于权限、软链、文件描述符与 stat/lstat 精确断言；业务背景：覆盖 TC-CHTS-09..12 原子写盘验收项；影响范围：原子写盘单测。
import fsSync from "node:fs";
// 引入异步文件模块，用于创建临时 .env 阈值测试文件并清理；业务背景：单测隔离宿主文件系统；影响范围：env-thresholds 单测。
import fs from "node:fs/promises";
// 引入加密哈希模块，用于验证零副作用与故障回滚前后文件 SHA-256 字节完全一致；业务背景：覆盖 TC-CHTS-05/12；影响范围：零副作用断言。
import crypto from "node:crypto";
// 引入子进程模块，仅用于创建隔离临时 FIFO 夹具及安全数组传参调用隔离同步脚本；业务背景：覆盖 TC-CHTS-10 与 P1-S3；影响范围：子进程夹具与真实脚本回归。
import { execFile, execFileSync } from "node:child_process";
// 引入系统临时目录模块，隔离临时测试目录与 .env 文件；影响范围：env-thresholds 单测。
import os from "node:os";
// 引入路径拼接模块，构造临时 .env 文件路径；影响范围：env-thresholds 单测。
import path from "node:path";
// 引入 Node 原生测试框架生命周期钩子，确保每条用例前后彻底隔离宿主环境变量；影响范围：env-thresholds 单测。
import { afterEach, beforeEach, describe, it } from "node:test";
// 引入 JsonValue 类型以构造最小化 mock agent 状态；影响范围：端到端 mock。
import type { JsonValue } from "@getpaseo/protocol/agent-types";
// 引入 RPC 契约定义，验证 Zod 传输层校验与 server.handle 注册；业务背景：覆盖 CONTRACT-CHTS-01；影响范围：RPC 单测。
import {
  getThresholdSnapshotRpc,
  saveThresholdGroupRpc,
} from "../shared/rpc";
// 引入默认设置与配置类型，构造插件持久化基线配置；影响范围：阈值合并测试。
import { DEFAULT_SETTINGS, type ContextHandoffSettings } from "../shared/settings";
// 引入被测环境变量阈值解析、快照构建、原子回写与 launchctl 同步函数及类型；影响范围：单元测试与集成测试对象。
import {
  AGENT_CTX_ENV_FILE_VAR,
  AGENT_CTX_THRESHOLD_MAP,
  buildThresholdSnapshot,
  formatEnvOverridesSummary,
  parseStrictThresholdToken,
  parseThresholdEnvFileContent,
  resolveEffectiveSettings,
  syncLaunchctlKeys,
  updateThresholdEnvFileContent,
  writeThresholdEnvFileAtomic,
  type RunSyncCommandOptions,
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

  it("prioritizes .env file over process.env per key and falls back cleanly when .env value is missing or invalid", async () => {
    // 写入包含部分非法值与缺失键的 .env 文件；影响范围：双层优先级对照（.env 胜出，缺失/非法逐键回退至 process.env）。
    const envFile = await writeTempEnvFile([
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=200000",
      "AGENT_CTX_MAIN_COMPACT_TOKENS=240000.5",
      "AGENT_CTX_SUB_HANDOFF_TOKENS=",
    ].join("\n"));

    // .env 覆盖 mainHandoff，mainCompact 畸形与 subHandoff 留空回退至 process.env，subCompact 两者都有时由 .env 胜出（先单独测）；影响范围：逐键优先级与容错回退。
    const mockEnv: NodeJS.ProcessEnv = {
      [AGENT_CTX_ENV_FILE_VAR]: envFile,
      AGENT_CTX_MAIN_HANDOFF_TOKENS: "150000",
      AGENT_CTX_MAIN_COMPACT_TOKENS: "250000",
      AGENT_CTX_SUB_HANDOFF_TOKENS: "160000",
      AGENT_CTX_SUB_COMPACT_TOKENS: "190000",
    };

    // 执行合并解析；影响范围：优先级合并。
    const { settings, envOverrides } = resolveEffectiveSettings(DEFAULT_SETTINGS, mockEnv);

    // mainHandoff 由 .env 胜出（不被冻结的 process.env 150k 遮蔽），其余三项由 process.env 接管兜底；影响范围：优先级精确断言。
    assert.equal(settings.mainHandoffTokens, 200_000);
    assert.equal(envOverrides.mainHandoffTokens?.source, "env-file");
    assert.equal(settings.mainCompactTokens, 250_000);
    assert.equal(envOverrides.mainCompactTokens?.source, "process.env");
    assert.equal(settings.subHandoffTokens, 160_000);
    assert.equal(envOverrides.subHandoffTokens?.source, "process.env");
    assert.equal(settings.subCompactTokens, 190_000);
    assert.equal(envOverrides.subCompactTokens?.source, "process.env");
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
    // 用例 1：仅设 MAIN_HANDOFF=350000（默认 compact=300000）触发主分组成对回退至 250000/300000，并移出冲突覆盖键；业务背景：P1-1 主会话单键越界且对齐新默认 250K/300K；影响范围：主会话分组。
    const mainSingleHigh = resolveEffectiveSettings(
      DEFAULT_SETTINGS,
      { AGENT_CTX_MAIN_HANDOFF_TOKENS: "350000" },
      null,
    );
    // 断言主会话阈值成对回退至合法 250k/300k；影响范围：主会话不变量。
    assert.equal(mainSingleHigh.settings.mainHandoffTokens, 250_000);
    // 断言主会话 compact 保持合法 300k；影响范围：主会话不变量。
    assert.equal(mainSingleHigh.settings.mainCompactTokens, 300_000);
    // 断言冲突被回退的键不再出现在 envOverrides 中；影响范围：覆盖溯源同步。
    assert.deepEqual(mainSingleHigh.envOverrides, {});

    // 用例 2：仅设 SUB_HANDOFF=320000（默认 compact=250000）仅回退子分组至 200000/250000，同组外合法的 MAIN_HANDOFF=280000 正常保留；业务背景：P1-1 子会话单键越界与分组隔离；影响范围：子会话分组。
    const subSingleHigh = resolveEffectiveSettings(
      DEFAULT_SETTINGS,
      {
        // 合法的主会话单键调整（280k < 300k）应不受子分组冲突影响；影响范围：分组隔离。
        AGENT_CTX_MAIN_HANDOFF_TOKENS: "280000",
        // 越界的子会话单键（320k >= 250k）应触发子分组成对回退；影响范围：子会话回退。
        AGENT_CTX_SUB_HANDOFF_TOKENS: "320000",
      },
      null,
    );
    // 断言子会话 Handoff 回退至 200k；影响范围：子会话不变量。
    assert.equal(subSingleHigh.settings.subHandoffTokens, 200_000);
    // 断言子会话 compact 保持 250k；影响范围：子会话不变量。
    assert.equal(subSingleHigh.settings.subCompactTokens, 250_000);
    // 断言未冲突的主会话单键调整 280k 正常生效；影响范围：合法单键调整。
    assert.equal(subSingleHigh.settings.mainHandoffTokens, 280_000);
    // 断言主会话 compact 仍为 300k；影响范围：主会话基线。
    assert.equal(subSingleHigh.settings.mainCompactTokens, 300_000);
    // 断言 envOverrides 仅保留实际生效的主会话覆盖键，剔除已回退的子会话冲突键；影响范围：envOverrides 同步裁剪。
    assert.deepEqual(subSingleHigh.envOverrides, {
      mainHandoffTokens: { envVar: "AGENT_CTX_MAIN_HANDOFF_TOKENS", source: "process.env", value: 280_000 },
    });

    // 用例 3：仅设 MAIN_COMPACT=220000（低于默认 mainHandoff=250000）触发主分组成对回退；业务背景：P1-1 compact 下调越界；影响范围：主会话分组。
    const mainCompactTooLow = resolveEffectiveSettings(
      DEFAULT_SETTINGS,
      { AGENT_CTX_MAIN_COMPACT_TOKENS: "220000" },
      null,
    );
    // 断言主会话 Handoff 保持合法 250k；影响范围：主会话回退。
    assert.equal(mainCompactTooLow.settings.mainHandoffTokens, 250_000);
    // 断言主会话 compact 回退至合法 300k；影响范围：主会话回退。
    assert.equal(mainCompactTooLow.settings.mainCompactTokens, 300_000);
    // 断言冲突的 MAIN_COMPACT 键已从 envOverrides 移出；影响范围：覆盖溯源同步。
    assert.deepEqual(mainCompactTooLow.envOverrides, {});

    // 用例 4：双设倒挂 MAIN_HANDOFF=400000 + MAIN_COMPACT=350000 与相等 350000/350000 均成对回退至 250k/300k；业务背景：P1-1 严格小于校验；影响范围：主会话分组。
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
    // 断言双设倒挂回退至合法 250k/300k 且清空 envOverrides；影响范围：双设越界断言。
    assert.equal(mainPairInverted.settings.mainHandoffTokens, 250_000);
    // 断言 compact 回退至 300k；影响范围：双设越界断言。
    assert.equal(mainPairInverted.settings.mainCompactTokens, 300_000);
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
    // 断言相等边界回退至 250k/300k；影响范围：相等边界断言。
    assert.equal(mainPairEqual.settings.mainHandoffTokens, 250_000);
    // 断言相等边界 compact 保持 300k；影响范围：相等边界断言。
    assert.equal(mainPairEqual.settings.mainCompactTokens, 300_000);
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

    // 用例 6：验证 5 层成对回退级联链（陈旧 process.env 半边冲突时先剥离 process.env 保护 .env → .env 自身冲突再剥离 .env 回退 process.env → storedSettings → DEFAULT_SETTINGS）；业务背景：方案 A + P1-1 完整级联回退；影响范围：resolveThresholdPair。
    const validEnvFile = await writeTempEnvFile([
      // 合法 .env 基线 210k/260k；影响范围：候选基线 2 验证。
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=210000",
      // 合法 .env compact 260k；影响范围：候选基线 2 验证。
      "AGENT_CTX_MAIN_COMPACT_TOKENS=260000",
    ].join("\n"));
    // .env 仅设 MAIN_HANDOFF=310000，stored 为 300k/350k，陈旧 process.env 设 MAIN_COMPACT=280000（低于 .env 的 310k）时，主分组应剥离陈旧 process.env 并保留 .env(310k) + stored(350k)；影响范围：候选基线 1→2 降级。
    const halfEnvFile = await writeTempEnvFile("AGENT_CTX_MAIN_HANDOFF_TOKENS=310000\n");
    const stripStaleProc = resolveEffectiveSettings(
      { ...DEFAULT_SETTINGS, mainHandoffTokens: 300_000, mainCompactTokens: 350_000 },
      {
        [AGENT_CTX_ENV_FILE_VAR]: halfEnvFile,
        AGENT_CTX_MAIN_COMPACT_TOKENS: "280000",
      },
    );
    assert.equal(stripStaleProc.settings.mainHandoffTokens, 310_000);
    assert.equal(stripStaleProc.settings.mainCompactTokens, 350_000);
    assert.deepEqual(stripStaleProc.envOverrides, {
      mainHandoffTokens: { envVar: "AGENT_CTX_MAIN_HANDOFF_TOKENS", source: "env-file", value: 310_000 },
    });

    // .env 已有完整合法双键 210k/260k 时，直接胜过陈旧 process.env 的冲突值 320k；影响范围：.env > process.env。
    const envWinsOverStaleProc = resolveEffectiveSettings(
      DEFAULT_SETTINGS,
      {
        [AGENT_CTX_ENV_FILE_VAR]: validEnvFile,
        AGENT_CTX_MAIN_HANDOFF_TOKENS: "320000",
      },
    );
    // 断言采纳 .env 基线 210k/260k；影响范围：候选基线 1 断言。
    assert.equal(envWinsOverStaleProc.settings.mainHandoffTokens, 210_000);
    // 断言 compact 保持 .env 基线 260k；影响范围：候选基线 1 断言。
    assert.equal(envWinsOverStaleProc.settings.mainCompactTokens, 260_000);
    // 断言 envOverrides 精确反映最终生效的 env-file 来源；影响范围：envOverrides 同步。
    assert.deepEqual(envWinsOverStaleProc.envOverrides, {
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
      silentMainHandoff: false,
      mainHandoffStrategy: "new-session",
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
        provider: "legacy", // 非配对 Provider 仍保留压缩兜底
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

  it("triggers subagent handoff and /compact via AGENT_CTX_ENV_FILE overriding stale process.env and falls back when .env is absent", async () => {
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
        provider: "legacy", // 非配对 Provider 仍保留压缩兜底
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

    // 即使 process.env 中仍冻结旧值 SUB_HANDOFF=100k（>=95k），.env 的 90k 仍优先胜出，95k 立即触发子会话 Handoff 并通知父会话；业务背景：方案 A 消除冻结 process.env 遮蔽；影响范围：端到端优先级校验。
    process.env.AGENT_CTX_SUB_HANDOFF_TOKENS = "100000";
    await handleAgentTurnAfter(
      { store, getSettings: () => storedSettings },
      makeHookEvent(subState.snapshot, "t-s1"),
      paseo,
    );
    assert.equal(createdCalls.length, 1);
    assert.equal(createdCalls[0]?.options.parent, "parent-1");
    assert.equal(parentState.sentMessages.length, 1);
    assert.equal(subState.sentMessages.length, 0);

    // 让 AGENT_CTX_ENV_FILE 指向不存在文件，并保留 process.env 的 100k/110k 验证 .env 缺失时干净回退至 process.env；影响范围：.env 缺失回退校验。
    process.env[AGENT_CTX_ENV_FILE_VAR] = path.join(os.tmpdir(), "nonexistent-sub-fallback.env");
    process.env.AGENT_CTX_SUB_HANDOFF_TOKENS = "100000";
    process.env.AGENT_CTX_SUB_COMPACT_TOKENS = "110000";

    // 第 2 轮（115k >= process.env 回退 110k，但 < stored 300k）：因旧子未归档，触发子会话 /compact 兜底；影响范围：子会话 /compact 校验。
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

  it("hot-reloads external .env changes immediately on next turn without restarting daemon even when process.env holds stale boot values", async () => {
    const store = await makeTempStore();
    const envFile = await writeTempEnvFile([
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=250000",
      "AGENT_CTX_MAIN_COMPACT_TOKENS=300000",
    ].join("\n"));
    const frozenBootEnv: NodeJS.ProcessEnv = {
      AGENT_CTX_MAIN_HANDOFF_TOKENS: "250000",
      AGENT_CTX_MAIN_COMPACT_TOKENS: "300000",
    };
    const mainState: MockAgentState = {
      snapshot: {
        id: "main-hot-reload",
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        cwd: "/repo/app",
        workspaceId: "ws-1",
        title: "免重启热加载主会话",
        currentModeId: "auto",
        labels: { "paseo.session-role": "main" },
        lastUsage: { contextWindowUsedTokens: 275_000, contextWindowMaxTokens: 1_000_000 },
        archivedAt: null,
        activeTurn: null,
      },
      timeline: [makeTurnEntry("t-hr-1", "热加载验证首轮")],
      commands: [{ name: "compact", kind: "command" }],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };
    const { paseo, createdCalls } = createMockPaseo({ "main-hot-reload": mainState });
    const mockServer = createRpcTestServer({ ...DEFAULT_SETTINGS, silentMainHandoff: false, mainHandoffStrategy: "new-session", archiveOldMainOnHandoff: false });
    const cleanup = (contributeServer as unknown as (s: unknown, o: unknown) => () => void)(
      mockServer.server,
      {
        store,
        logger: mockServer.logger,
        env: frozenBootEnv,
        thresholdEnvFile: envFile,
      },
    );

    try {
      // 1) 外部将 .env 上调至 300K/350K，不改 frozenBootEnv 且不重启插件：快照立刻变为 300K/350K(env-file, hasDrift=true)，275K 回合不触发 Handoff。
      await fs.writeFile(
        envFile,
        "AGENT_CTX_MAIN_HANDOFF_TOKENS=300000\nAGENT_CTX_MAIN_COMPACT_TOKENS=350000\n",
        "utf8",
      );
      const snapRaised = await mockServer.invokeRpc<{
        main: { handoffTokens: number; compactTokens: number; handoffSource: string; hasDrift: boolean };
      }>(getThresholdSnapshotRpc.name, {});
      assert.equal(snapRaised.main.handoffTokens, 300_000);
      assert.equal(snapRaised.main.compactTokens, 350_000);
      assert.equal(snapRaised.main.handoffSource, "env-file");
      assert.equal(snapRaised.main.hasDrift, true);

      const turnAfter = mockServer.hookMap.get("agent.turn.after");
      assert.ok(turnAfter);
      await turnAfter(makeHookEvent(mainState.snapshot, "t-hr-1"), { paseo });
      assert.equal(createdCalls.length, 0);

      // 2) 外部再次将 .env 下调至 120K/150K，frozenBootEnv 仍停留在 250K/300K：下一回合立刻按 120K 触发 Handoff。
      await fs.writeFile(
        envFile,
        "AGENT_CTX_MAIN_HANDOFF_TOKENS=120000\nAGENT_CTX_MAIN_COMPACT_TOKENS=150000\n",
        "utf8",
      );
      mainState.timeline.push(makeTurnEntry("t-hr-2", "热加载验证次轮"));
      await turnAfter(makeHookEvent(mainState.snapshot, "t-hr-2"), { paseo });
      assert.equal(createdCalls.length, 1);
    } finally {
      cleanup();
    }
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
          read: async () => ({ status: "ready", revision: "1", values: { ...DEFAULT_SETTINGS, silentMainHandoff: false, mainHandoffStrategy: "new-session" } }),
          subscribe: () => () => undefined,
        }),
        // 补齐 server.handle 桩方法以兼容双向同步 RPC 注册；业务背景：T01 入口替身升级；影响范围：既有入口集成用例。
        handle: () => undefined,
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
      silentMainHandoff: false,
      mainHandoffStrategy: "new-session",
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

// 计算文件字节 SHA-256 摘要用于零副作用与故障不损坏原文件断言；业务背景：覆盖 TC-CHTS-05/12/19；影响范围：双向同步单测辅助函数。
function sha256File(filePath: string): string {
  // 读取文件原始字节并生成十六进制摘要；业务背景：精确对比字节级不变性；影响范围：sha256File。
  return crypto.createHash("sha256").update(fsSync.readFileSync(filePath)).digest("hex");
}

// 构造包含 4 个核心阈值与 8 个其他共享键的 DATA-03 文本；业务背景：复用测试方案 DATA-03 基底；影响范围：原子回写与同步单测。
function makeData03Content(linesOverride?: { mainHandoffLine?: string; includeMainCompact?: boolean; includeMainHandoff?: boolean; trailingNewline?: boolean }): string {
  // 解构可选定制项；业务背景：支持注释、重复键、缺失键与无末尾 LF 变体；影响范围：makeData03Content。
  const includeMH = linesOverride?.includeMainHandoff ?? true;
  // 控制是否包含 MC 赋值行；业务背景：测试缺失键追加；影响范围：includeMC。
  const includeMC = linesOverride?.includeMainCompact ?? true;
  // 控制文件末尾是否保留换行符；业务背景：测试有无末尾 LF 追加；影响范围：trailingNewline。
  const trailingNewline = linesOverride?.trailingNewline ?? true;
  // 拼装含注释、空行、4 核心键与 8 共享键的文本行数组；业务背景：对齐 DATA-03；影响范围：lines。
  const lines: string[] = [
    "# 顶部说明注释：保持原样",
    "",
  ];
  // 按需插入主 Handoff 赋值行；业务背景：支持自定义畸形/重复行；影响范围：MH。
  if (includeMH) {
    lines.push(linesOverride?.mainHandoffLine ?? "AGENT_CTX_MAIN_HANDOFF_TOKENS=310000");
  }
  // 按需插入主 Compact 赋值行；业务背景：支持缺失键场景；影响范围：MC。
  if (includeMC) {
    lines.push("AGENT_CTX_MAIN_COMPACT_TOKENS=360000");
  }
  // 追加子组 2 键、空行与 8 个其他共享键；业务背景：完整复刻 DATA-03；影响范围：其余 10 键。
  lines.push(
    "AGENT_CTX_SUB_HANDOFF_TOKENS=260000",
    "AGENT_CTX_SUB_COMPACT_TOKENS=310000",
    "",
    "# 其他 8 个共享阈值键",
    "AGENT_CTX_SUB_MID_WARN_TOKENS=130000",
    "AGENT_CTX_IMAGE_LIMIT_TOKENS=150000",
    "AGENT_CTX_STEP_TOKENS=50000",
    "AGENT_CTX_STEP_CALLS=10",
    "AGENT_CTX_COLD_THRESHOLD_TOKENS=0",
    "AGENT_CTX_COLD_GAP_SECONDS=300",
    "AGENT_CTX_MAIN_PRE_WARN_TOKENS=80000",
    "AGENT_CTX_SUB_PRE_WARN_TOKENS=60000",
  );
  // 按需决定末尾是否附带 LF；业务背景：覆盖 TC-CHTS-08；影响范围：返回值。
  return lines.join("\n") + (trailingNewline ? "\n" : "");
}

// 构造支持 server.handle() 的隔离插件服务端测试替身（MOCK-01）；业务背景：直接调用 contribute() 注册的真实 RPC handler 与生命周期钩子；影响范围：RPC 集成单测。
function createRpcTestServer(initialSettings: ContextHandoffSettings = DEFAULT_SETTINGS) {
  // 保存当前模拟的持久化设置；业务背景：模拟宿主插件存储；影响范围：currentSettings。
  let currentSettings = { ...initialSettings };
  // 保存通过 server.handle(contract, handler) 注册的 RPC 处理器及原始契约对象；业务背景：验证传完整契约对象而非字符串名；影响范围：rpcHandlers。
  const rpcHandlers = new Map<
    string,
    {
      contract: { name: string; input: { parse: (val: unknown) => unknown }; output: { parse: (val: unknown) => unknown } };
      handler: (input: unknown, ctx: { paseo: unknown }) => Promise<unknown> | unknown;
    }
  >();
  // 保存通过 server.addHook 注册的事件钩子；业务背景：复用同一 contribute 实例验证 handoff-engine 热生效；影响范围：hookMap。
  const hookMap = new Map<string, (payload: TurnAfterEvent, ctx: { paseo: PaseoServerLike }) => Promise<void>>();
  // 收集测试日志；业务背景：断言日志脱敏；影响范围：logs。
  const logs: string[] = [];
  // 构造最小 logger；业务背景：捕获服务端输出；影响范围：logger。
  const logger = {
    info: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
    warn: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
    error: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
  };
  // 构造最小化 PluginServerContext 替身；业务背景：供 contributeServer 注册 settings、hooks 与 RPC；影响范围：server。
  const server = {
    registerSettings: () => ({
      read: async () => ({ status: "ready" as const, revision: "r1", values: currentSettings }),
      subscribe: () => () => undefined,
    }),
    handle: (
      contract: {
        name: string;
        input: { parse: (val: unknown) => unknown };
        output?: { parse: (val: unknown) => unknown };
        event?: { parse: (val: unknown) => unknown };
      },
      handler: (input: unknown, ctx: { paseo: unknown }) => Promise<unknown> | unknown,
    ) => {
      // 校验必须传入完整 PluginRpcContract（含 output）或 PluginSubscriptionContract（含 event），绝非裸字符串；业务背景：DEC-01 SDK 签名核验；影响范围：server.handle。
      assert.equal(typeof contract, "object");
      assert.equal(typeof contract.name, "string");
      assert.equal(typeof contract.input?.parse, "function");
      assert.ok(
        typeof contract.output?.parse === "function" || typeof contract.event?.parse === "function",
        `contract ${contract.name} 必须提供 output.parse 或 event.parse`,
      );
      if (contract.output) {
        // 按契约名称登记 RPC 处理器；业务背景：供 invokeRpc 模拟真实 RPC 通道；影响范围：rpcHandlers。
        rpcHandlers.set(contract.name, {
          contract: contract as { name: string; input: { parse: (val: unknown) => unknown }; output: { parse: (val: unknown) => unknown } },
          handler,
        });
      }
    },
    addHook: (name: string, handler: (payload: TurnAfterEvent, ctx: { paseo: PaseoServerLike }) => Promise<void>) => {
      // 登记生命周期钩子；业务背景：支持在同实例上触发 agent.turn.after；影响范围：hookMap。
      hookMap.set(name, handler);
      return () => undefined;
    },
  };
  // 模拟宿主完整 RPC 调用路径：先过 contract.input.parse，再执行 handler，再过 contract.output.parse；业务背景：确保输入输出均严格满足 Zod 契约；影响范围：invokeRpc。
  const invokeRpc = async <TOut = unknown>(name: string, rawInput: unknown): Promise<TOut> => {
    // 查找已注册的 RPC 条目；业务背景：验证注册存在性；影响范围：entry。
    const entry = rpcHandlers.get(name);
    assert.ok(entry, `RPC ${name} 未注册`);
    // 传输层输入校验（错类型/缺字段将直接抛出 ZodError）；业务背景：复现真实 SDK 传输层校验；影响范围：parsedInput。
    const parsedInput = entry.contract.input.parse(rawInput);
    // 调用真实服务端 handler；业务背景：执行核心业务逻辑；影响范围：rawOutput。
    const rawOutput = await entry.handler(parsedInput, { paseo: {} });
    // 传输层输出校验确保返回值 100% 符合 contract.output schema；业务背景：防止输出契约漂移；影响范围：返回值。
    return entry.contract.output.parse(rawOutput) as TOut;
  };
  // 暴露替身与操作句柄；业务背景：供各 RPC 测试用例复用；影响范围：返回值。
  return {
    server,
    rpcHandlers,
    hookMap,
    logs,
    logger,
    invokeRpc,
    setStoredSettings: (next: ContextHandoffSettings) => {
      // 允许用例在运行中切换模拟存储配置；业务背景：覆盖回退场景；影响范围：currentSettings。
      currentSettings = { ...next };
    },
  };
}

// 三、双向同步：快照、漂移、原子回写、launchctl 子进程隔离与服务端 RPC/互斥队列单测；业务背景：覆盖 TC-CHTS-01,02,05..15,19,20,27；影响范围：shared/rpc.ts、server/env-thresholds.ts、index.server.ts。
describe("bidirectional threshold snapshot, atomic write, and RPC sync", () => {
  // 覆盖 TC-CHTS-01：DATA-01 标准快照、逐字段来源、envFilePath 与 hasDrift 真值表；业务背景：AC-1 生效快照与漂移契约；影响范围：buildThresholdSnapshot。
  it("TC-CHTS-01: builds accurate snapshot, per-field sources, envFilePath, and hasDrift matrix", async () => {
    // 构造 DATA-01 存储设置；业务背景：作为第三层基线；影响范围：stored。
    const stored: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      mainHandoffTokens: 300_000,
      mainCompactTokens: 350_000,
      subHandoffTokens: 250_000,
      subCompactTokens: 300_000,
    };
    // 写入 DATA-01 .env 夹具；业务背景：作为第二层数据源；影响范围：envFile。
    const envFile = await writeTempEnvFile([
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=310000",
      "AGENT_CTX_MAIN_COMPACT_TOKENS=360000",
      "AGENT_CTX_SUB_HANDOFF_TOKENS=260000",
      "AGENT_CTX_SUB_COMPACT_TOKENS=310000",
    ].join("\n"));

    // 1) 标准 DATA-01：.env 设 310k/360k & 260k/310k，proc 设 MH=320000、SC=310000；方案 A 下 .env 优先于冻结的 process.env，同时保留 main drift=true / sub drift=false；影响范围：标准快照。
    const snap1 = buildThresholdSnapshot(
      stored,
      { AGENT_CTX_MAIN_HANDOFF_TOKENS: "320000", AGENT_CTX_SUB_COMPACT_TOKENS: "310000" },
      envFile,
    );
    assert.equal(snap1.envFilePath, envFile);
    assert.deepEqual(snap1.main, {
      handoffTokens: 310_000,
      compactTokens: 360_000,
      handoffSource: "env-file",
      compactSource: "env-file",
      hasDrift: true,
    });
    assert.deepEqual(snap1.sub, {
      handoffTokens: 260_000,
      compactTokens: 310_000,
      handoffSource: "env-file",
      compactSource: "env-file",
      hasDrift: false,
    });

    // 2) MH 与文件相等 -> main.hasDrift 为 false；影响范围：漂移等值分支。
    const snapEqual = buildThresholdSnapshot(
      stored,
      { AGENT_CTX_MAIN_HANDOFF_TOKENS: "310000" },
      envFile,
    );
    assert.equal(snapEqual.main.hasDrift, false);

    // 3) proc 合法而 .env 键缺失或畸形 -> fileVal === null，hasDrift 必须为 true；影响范围：漂移缺失/畸形分支。
    const malformedFile = await writeTempEnvFile([
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=not-a-number",
      "AGENT_CTX_MAIN_COMPACT_TOKENS=360000",
    ].join("\n"));
    const snapFileBad = buildThresholdSnapshot(
      stored,
      { AGENT_CTX_MAIN_HANDOFF_TOKENS: "320000", AGENT_CTX_SUB_HANDOFF_TOKENS: "260000" },
      malformedFile,
    );
    assert.equal(snapFileBad.main.hasDrift, true);
    assert.equal(snapFileBad.sub.hasDrift, true);

    // 4) proc 畸形/越界或缺失 -> procVal === null，hasDrift 必须为 false；影响范围：proc 非法回退分支。
    const snapProcBad = buildThresholdSnapshot(
      stored,
      { AGENT_CTX_MAIN_HANDOFF_TOKENS: "9999", AGENT_CTX_MAIN_COMPACT_TOKENS: "oops" },
      envFile,
    );
    assert.equal(snapProcBad.main.hasDrift, false);
    assert.equal(snapProcBad.main.handoffTokens, 310_000);
    assert.equal(snapProcBad.main.handoffSource, "env-file");

    // 5) 进程与文件均缺失 -> 回退至 storedSettings 与 schema 默认值，来源均为 "plugin-settings" 且 hasDrift=false；影响范围：各级回退验证。
    const missingFile = path.join(await makeTempDir(), "absent.env");
    const snapStored = buildThresholdSnapshot(stored, {}, missingFile);
    assert.equal(snapStored.main.handoffTokens, 300_000);
    assert.equal(snapStored.main.handoffSource, "plugin-settings");
    assert.equal(snapStored.main.compactSource, "plugin-settings");
    assert.equal(snapStored.main.hasDrift, false);
    const snapDefault = buildThresholdSnapshot({}, {}, null);
    assert.equal(snapDefault.envFilePath, null);
    assert.equal(snapDefault.main.handoffTokens, DEFAULT_SETTINGS.mainHandoffTokens);
    assert.equal(snapDefault.main.handoffSource, "plugin-settings");
    assert.equal(snapDefault.sub.compactTokens, DEFAULT_SETTINGS.subCompactTokens);
    assert.equal(snapDefault.sub.compactSource, "plugin-settings");
  });

  // 覆盖 TC-CHTS-02：process.env 与 .env 倒挂时快照四值与 resolveEffectiveSettings 完全一致且漂移按合法输入计算；业务背景：AC-1 一致性；影响范围：buildThresholdSnapshot。
  it("TC-CHTS-02: matches resolveEffectiveSettings on paired rollback and computes drift from valid inputs", async () => {
    // 准备 DATA-01 存储与文件；业务背景：构造进程层倒挂；影响范围：envFile。
    const stored: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      mainHandoffTokens: 300_000,
      mainCompactTokens: 350_000,
      subHandoffTokens: 250_000,
      subCompactTokens: 300_000,
    };
    const envFile = await writeTempEnvFile([
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=310000",
      "AGENT_CTX_MAIN_COMPACT_TOKENS=360000",
      "AGENT_CTX_SUB_HANDOFF_TOKENS=260000",
      "AGENT_CTX_SUB_COMPACT_TOKENS=310000",
    ].join("\n"));

    // 场景 1：proc MH=400000 倒挂 file MC=360000 -> 主组回退至 env-file(310000/360000)，且 proc(400000)!=file(310000) 致 hasDrift=true；影响范围：进程倒挂回退。
    const procInvertEnv = { AGENT_CTX_MAIN_HANDOFF_TOKENS: "400000" };
    const effective1 = resolveEffectiveSettings(stored, procInvertEnv, envFile);
    const snap1 = buildThresholdSnapshot(stored, procInvertEnv, envFile);
    assert.equal(snap1.main.handoffTokens, effective1.settings.mainHandoffTokens);
    assert.equal(snap1.main.compactTokens, effective1.settings.mainCompactTokens);
    assert.equal(snap1.sub.handoffTokens, effective1.settings.subHandoffTokens);
    assert.equal(snap1.sub.compactTokens, effective1.settings.subCompactTokens);
    assert.ok(snap1.main.handoffTokens < snap1.main.compactTokens);
    assert.equal(snap1.main.handoffSource, "env-file");
    assert.equal(snap1.main.compactSource, "env-file");
    assert.equal(snap1.main.hasDrift, true);

    // 场景 2：文件层倒挂（file MH=400000, MC=360000）-> 主组回退至 plugin-settings(300000/350000) 且无 proc 时 hasDrift=false；影响范围：文件倒挂回退。
    const invertedFile = await writeTempEnvFile([
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=400000",
      "AGENT_CTX_MAIN_COMPACT_TOKENS=360000",
    ].join("\n"));
    const effective2 = resolveEffectiveSettings(stored, {}, invertedFile);
    const snap2 = buildThresholdSnapshot(stored, {}, invertedFile);
    assert.equal(snap2.main.handoffTokens, effective2.settings.mainHandoffTokens);
    assert.equal(snap2.main.compactTokens, effective2.settings.mainCompactTokens);
    assert.equal(snap2.main.handoffSource, "plugin-settings");
    assert.equal(snap2.main.compactSource, "plugin-settings");
    assert.equal(snap2.main.hasDrift, false);
  });

  // 覆盖 TC-CHTS-05 & TC-CHTS-06：Zod 传输层 vs handler 业务校验分层、零副作用以及边界端点 10000/10000000；业务背景：AC-2；影响范围：shared/rpc.ts、index.server.ts。
  it("TC-CHTS-05 & TC-CHTS-06: separates Zod structural errors from validation stage with zero side effects and accepts boundary endpoints", async () => {
    // 准备隔离 .env、存储与同步桩；业务背景：验证拒绝时零写盘零同步；影响范围：夹具准备。
    const store = await makeTempStore();
    const envFile = await writeTempEnvFile(makeData03Content());
    const initialHash = sha256File(envFile);
    const isolatedEnv: NodeJS.ProcessEnv = { AGENT_CTX_MAIN_HANDOFF_TOKENS: "320000" };
    const syncCalls: RunSyncCommandOptions[] = [];
    const mockServer = createRpcTestServer(DEFAULT_SETTINGS);
    const cleanup = (contributeServer as unknown as (s: unknown, o: unknown) => () => void)(
      mockServer.server,
      {
        store,
        logger: mockServer.logger,
        env: isolatedEnv,
        thresholdEnvFile: envFile,
        runSyncCommand: async (opts: RunSyncCommandOptions) => {
          syncCalls.push(opts);
        },
      },
    );

    try {
      // 1) Zod 传输层拒绝：缺字段、非数字字符串、非法分组；影响范围：saveThresholdGroupRpc.input。
      for (const badPayload of [
        { group: "main", handoffTokens: 300_000 },
        { group: "main", handoffTokens: "300000", compactTokens: 350_000 },
        { group: "invalid", handoffTokens: 300_000, compactTokens: 350_000 },
      ]) {
        await assert.rejects(() => mockServer.invokeRpc(saveThresholdGroupRpc.name, badPayload));
      }

      // 2) Handler 业务校验拒绝 DATA-02 全量非法数值：返回 { ok: false, stage: "validation", error } 且零副作用；影响范围：handler 校验。
      const invalidCases: Array<{ group: "main" | "sub"; handoffTokens: number; compactTokens: number }> = [
        { group: "main", handoffTokens: 9_999, compactTokens: 300_000 },
        { group: "main", handoffTokens: 10_000_001, compactTokens: 300_000 },
        { group: "main", handoffTokens: 20_000.5, compactTokens: 300_000 },
        { group: "main", handoffTokens: -1, compactTokens: 300_000 },
        { group: "main", handoffTokens: 12_345_678_901, compactTokens: 300_000 },
        { group: "sub", handoffTokens: 20_000, compactTokens: 9_999 },
        { group: "sub", handoffTokens: 20_000, compactTokens: 10_000_001 },
        { group: "sub", handoffTokens: 20_000, compactTokens: 20_000.5 },
        { group: "sub", handoffTokens: 350_000, compactTokens: 350_000 },
        { group: "main", handoffTokens: 350_001, compactTokens: 350_000 },
      ];
      for (const tc of invalidCases) {
        const res = await mockServer.invokeRpc<{ ok: boolean; stage?: string; error?: string }>(
          saveThresholdGroupRpc.name,
          tc,
        );
        assert.equal(res.ok, false);
        assert.equal(res.stage, "validation");
        assert.ok(typeof res.error === "string" && res.error.length > 0);
      }

      // 断言全部拒绝后文件哈希、isolatedEnv、同步调用次数均严格不变；业务背景：P0 零副作用门禁；影响范围：副作用断言。
      assert.equal(sha256File(envFile), initialHash);
      assert.deepEqual(isolatedEnv, { AGENT_CTX_MAIN_HANDOFF_TOKENS: "320000" });
      assert.equal(syncCalls.length, 0);

      // 3) TC-CHTS-06：合法端点 (10000, 10000000) 按组独立保存与精确回读；影响范围：边界端点验证。
      const mainBoundary = await mockServer.invokeRpc<{
        ok: true;
        launchctlSynced: boolean;
        snapshot: { main: { handoffTokens: number; compactTokens: number }; sub: { handoffTokens: number; compactTokens: number } };
      }>(saveThresholdGroupRpc.name, { group: "main", handoffTokens: 10_000, compactTokens: 10_000_000 });
      assert.equal(mainBoundary.ok, true);
      assert.equal(mainBoundary.launchctlSynced, true);
      assert.equal(mainBoundary.snapshot.main.handoffTokens, 10_000);
      assert.equal(mainBoundary.snapshot.main.compactTokens, 10_000_000);
      assert.equal(mainBoundary.snapshot.sub.handoffTokens, 260_000);
      assert.equal((isolatedEnv as NodeJS.ProcessEnv).AGENT_CTX_SUB_HANDOFF_TOKENS, undefined);
      assert.deepEqual(syncCalls[0]?.args, [
        "--force-keys",
        "AGENT_CTX_MAIN_HANDOFF_TOKENS,AGENT_CTX_MAIN_COMPACT_TOKENS",
      ]);

      const subBoundary = await mockServer.invokeRpc<{
        ok: true;
        launchctlSynced: boolean;
        snapshot: { main: { handoffTokens: number; compactTokens: number }; sub: { handoffTokens: number; compactTokens: number } };
      }>(saveThresholdGroupRpc.name, { group: "sub", handoffTokens: 10_000, compactTokens: 10_000_000 });
      assert.equal(subBoundary.ok, true);
      assert.equal(subBoundary.snapshot.sub.handoffTokens, 10_000);
      assert.equal(subBoundary.snapshot.sub.compactTokens, 10_000_000);
      assert.deepEqual(syncCalls[1]?.args, [
        "--force-keys",
        "AGENT_CTX_SUB_HANDOFF_TOKENS,AGENT_CTX_SUB_COMPACT_TOKENS",
      ]);
    } finally {
      cleanup();
    }
  });

  // 覆盖 TC-CHTS-07 & TC-CHTS-08：末条非注释原位替换（含畸形/越界/引号/畸形引号尾缀、前导空白、export、行尾注释）与缺失键追加（有/无末尾 LF）；业务背景：AC-3；影响范围：updateThresholdEnvFileContent。
  it("TC-CHTS-07 & TC-CHTS-08: updates only last non-comment line byte-accurately and appends missing keys cleanly", () => {
    // 1) TC-CHTS-07：依次测试合法值、畸形值、越界值、带引号值与引号后畸形尾缀原地替换并保留前导空白/export/行尾注释/前序赋值/注释同名行/其余 10 键；影响范围：原位更新。
    const commentCases: Array<{ rawVal: string; expectedCommentSuffix: string }> = [
      // 合法纯整数带行尾注释，替换后完整保留前置空格与注释；影响范围：标准合法值。
      { rawVal: "310000", expectedCommentSuffix: " # keep" },
      // 无引号畸形值带行尾注释，替换后完整保留注释；影响范围：无引号畸形值。
      { rawVal: "oops", expectedCommentSuffix: " # keep" },
      // 越界纯整数带行尾注释，替换后完整保留注释；影响范围：越界整数值。
      { rawVal: "10000001", expectedCommentSuffix: " # keep" },
      // 双引号合法值带行尾注释，替换后去引号并保留注释；影响范围：双引号合法值。
      { rawVal: '"310000"', expectedCommentSuffix: " # keep" },
      // 单引号合法值带行尾注释，替换后去引号并保留注释；影响范围：单引号合法值。
      { rawVal: "'310000'", expectedCommentSuffix: " # keep" },
      // 双引号闭合后含畸形尾缀再跟空白前置注释（CR R1 P1-S1），必须保留行尾注释；影响范围：双引号畸形尾缀注释保留。
      { rawVal: '"oops"junk', expectedCommentSuffix: " # keep" },
      // 单引号闭合后含畸形尾缀再跟空白前置注释（CR R1 P1-S1），必须保留行尾注释；影响范围：单引号畸形尾缀注释保留。
      { rawVal: "'oops'junk", expectedCommentSuffix: " # keep" },
    ];
    for (const { rawVal, expectedCommentSuffix } of commentCases) {
      // 构造含顶部注释、空行、前序同名旧赋值、末条待替换赋值、注释同名行与其余 11 键的测试文本；影响范围：original。
      const original = [
        "# 顶部说明",
        "",
        "AGENT_CTX_MAIN_HANDOFF_TOKENS=300000",
        `  export AGENT_CTX_MAIN_HANDOFF_TOKENS=${rawVal}${expectedCommentSuffix}`,
        "# AGENT_CTX_MAIN_HANDOFF_TOKENS=999999",
        "AGENT_CTX_MAIN_COMPACT_TOKENS=360000",
        "AGENT_CTX_SUB_HANDOFF_TOKENS=260000",
        "AGENT_CTX_SUB_COMPACT_TOKENS=310000",
        "AGENT_CTX_SUB_MID_WARN_TOKENS=130000",
        "AGENT_CTX_IMAGE_LIMIT_TOKENS=150000",
        "AGENT_CTX_STEP_TOKENS=50000",
        "AGENT_CTX_STEP_CALLS=10",
        "AGENT_CTX_COLD_THRESHOLD_TOKENS=0",
        "AGENT_CTX_COLD_GAP_SECONDS=300",
        "AGENT_CTX_MAIN_PRE_WARN_TOKENS=80000",
        "AGENT_CTX_SUB_PRE_WARN_TOKENS=60000",
        "",
      ].join("\n");
      // 执行原位更新主分组两键；影响范围：updated。
      const updated = updateThresholdEnvFileContent(original, {
        AGENT_CTX_MAIN_HANDOFF_TOKENS: 330_000,
        AGENT_CTX_MAIN_COMPACT_TOKENS: 380_000,
      });
      // 构造逐字节预期文本，确认前序同名旧赋值、空行、注释行与未更新键原样不变；影响范围：expected。
      const expected = [
        "# 顶部说明",
        "",
        "AGENT_CTX_MAIN_HANDOFF_TOKENS=300000",
        `  export AGENT_CTX_MAIN_HANDOFF_TOKENS=330000${expectedCommentSuffix}`,
        "# AGENT_CTX_MAIN_HANDOFF_TOKENS=999999",
        "AGENT_CTX_MAIN_COMPACT_TOKENS=380000",
        "AGENT_CTX_SUB_HANDOFF_TOKENS=260000",
        "AGENT_CTX_SUB_COMPACT_TOKENS=310000",
        "AGENT_CTX_SUB_MID_WARN_TOKENS=130000",
        "AGENT_CTX_IMAGE_LIMIT_TOKENS=150000",
        "AGENT_CTX_STEP_TOKENS=50000",
        "AGENT_CTX_STEP_CALLS=10",
        "AGENT_CTX_COLD_THRESHOLD_TOKENS=0",
        "AGENT_CTX_COLD_GAP_SECONDS=300",
        "AGENT_CTX_MAIN_PRE_WARN_TOKENS=80000",
        "AGENT_CTX_SUB_PRE_WARN_TOKENS=60000",
        "",
      ].join("\n");
      // 断言逐字节一致且重新解析得到两新值；影响范围：字节 diff 断言。
      assert.equal(updated, expected);
      // 重新解析更新后文本确认键值可被标准解析器精确读出；影响范围：reparsed。
      const reparsed = parseThresholdEnvFileContent(updated);
      assert.equal(reparsed.AGENT_CTX_MAIN_HANDOFF_TOKENS, "330000");
      assert.equal(reparsed.AGENT_CTX_MAIN_COMPACT_TOKENS, "380000");
    }

    // 1b) 引号行尾注释边界矩阵：覆盖紧贴 #、未闭合引号（# 在未闭合引号内不当作注释）及无空白拼接 #（不当作注释）；业务背景：CR R1 P1-S1 边界收口；影响范围：extractTrailingCommentSuffix。
    const quoteEdgeCases: Array<{ mhLine: string; expectedMhLine: string }> = [
      // 双引号闭合紧贴 #：补 1 个空格防止变成 330000#keep；影响范围：双引号紧贴注释。
      {
        mhLine: 'AGENT_CTX_MAIN_HANDOFF_TOKENS="310000"#keep',
        expectedMhLine: "AGENT_CTX_MAIN_HANDOFF_TOKENS=330000 #keep",
      },
      // 单引号闭合紧贴 #：补 1 个空格防止变成 330000#keep；影响范围：单引号紧贴注释。
      {
        mhLine: "AGENT_CTX_MAIN_HANDOFF_TOKENS='310000'#keep",
        expectedMhLine: "AGENT_CTX_MAIN_HANDOFF_TOKENS=330000 #keep",
      },
      // 双引号畸形尾缀带前导多空白注释：精确保留原制表符与注释；影响范围：双引号制表符注释。
      {
        mhLine: 'AGENT_CTX_MAIN_HANDOFF_TOKENS="oops"junk\t# kept text',
        expectedMhLine: "AGENT_CTX_MAIN_HANDOFF_TOKENS=330000\t# kept text",
      },
      // 单引号畸形尾缀带紧贴非注释 # 与后续空白前置注释：跳过 junk#bad 并保留 # kept text；影响范围：单引号混合尾缀。
      {
        mhLine: "AGENT_CTX_MAIN_HANDOFF_TOKENS='oops'junk#bad # kept text",
        expectedMhLine: "AGENT_CTX_MAIN_HANDOFF_TOKENS=330000 # kept text",
      },
      // 双引号畸形尾缀无空白前置 #（仅 junk#notcomment）：不误提取伪注释；影响范围：双引号无注释拒收。
      {
        mhLine: 'AGENT_CTX_MAIN_HANDOFF_TOKENS="oops"junk#notcomment',
        expectedMhLine: "AGENT_CTX_MAIN_HANDOFF_TOKENS=330000",
      },
      // 未闭合双引号内的 # 不得视为行尾注释；影响范围：未闭合双引号保护。
      {
        mhLine: 'AGENT_CTX_MAIN_HANDOFF_TOKENS="oops # not a comment',
        expectedMhLine: "AGENT_CTX_MAIN_HANDOFF_TOKENS=330000",
      },
      // 未闭合单引号内的 # 不得视为行尾注释；影响范围：未闭合单引号保护。
      {
        mhLine: "AGENT_CTX_MAIN_HANDOFF_TOKENS='oops # not a comment",
        expectedMhLine: "AGENT_CTX_MAIN_HANDOFF_TOKENS=330000",
      },
    ];
    for (const { mhLine, expectedMhLine } of quoteEdgeCases) {
      // 构造含前序旧赋值、空行与未更新键的夹具；影响范围：edgeInput。
      const edgeInput = [
        "# 边界注释矩阵",
        "",
        "AGENT_CTX_MAIN_HANDOFF_TOKENS=300000",
        mhLine,
        "AGENT_CTX_MAIN_COMPACT_TOKENS=360000",
        "AGENT_CTX_SUB_HANDOFF_TOKENS=260000",
        "",
      ].join("\n");
      // 仅更新 MH，验证 MC/SH、前序旧赋值与空行逐字节不变；影响范围：edgeUpdated。
      const edgeUpdated = updateThresholdEnvFileContent(edgeInput, {
        AGENT_CTX_MAIN_HANDOFF_TOKENS: 330_000,
      });
      // 构造预期文本并做字节级比对；影响范围：edgeExpected。
      const edgeExpected = [
        "# 边界注释矩阵",
        "",
        "AGENT_CTX_MAIN_HANDOFF_TOKENS=300000",
        expectedMhLine,
        "AGENT_CTX_MAIN_COMPACT_TOKENS=360000",
        "AGENT_CTX_SUB_HANDOFF_TOKENS=260000",
        "",
      ].join("\n");
      assert.equal(edgeUpdated, edgeExpected);
    }

    // 2) TC-CHTS-08：分别删去 MC 与删去 MH+MC，并交叉验证原文件有/无末尾 LF；影响范围：缺失键追加。
    for (const trailingNewline of [true, false]) {
      const missingMc = makeData03Content({ includeMainCompact: false, trailingNewline });
      const resMc = updateThresholdEnvFileContent(missingMc, {
        AGENT_CTX_MAIN_HANDOFF_TOKENS: 330_000,
        AGENT_CTX_MAIN_COMPACT_TOKENS: 380_000,
      });
      assert.ok(resMc.endsWith("AGENT_CTX_MAIN_COMPACT_TOKENS=380000\n"));
      assert.equal(resMc.match(/^AGENT_CTX_MAIN_COMPACT_TOKENS=/gm)?.length, 1);
      assert.equal(parseThresholdEnvFileContent(resMc).AGENT_CTX_MAIN_HANDOFF_TOKENS, "330000");
      assert.equal(parseThresholdEnvFileContent(resMc).AGENT_CTX_MAIN_COMPACT_TOKENS, "380000");

      const missingBoth = makeData03Content({ includeMainHandoff: false, includeMainCompact: false, trailingNewline });
      const resBoth = updateThresholdEnvFileContent(missingBoth, {
        AGENT_CTX_MAIN_HANDOFF_TOKENS: 330_000,
        AGENT_CTX_MAIN_COMPACT_TOKENS: 380_000,
      });
      assert.ok(resBoth.endsWith("AGENT_CTX_MAIN_HANDOFF_TOKENS=330000\nAGENT_CTX_MAIN_COMPACT_TOKENS=380000\n"));
      assert.equal(resBoth.match(/^AGENT_CTX_MAIN_HANDOFF_TOKENS=/gm)?.length, 1);
      assert.equal(resBoth.match(/^AGENT_CTX_MAIN_COMPACT_TOKENS=/gm)?.length, 1);
    }
  });

  // 覆盖 TC-CHTS-09：受限 umask(0o077) 下新建缺文件/缺父目录后父目录 0o755、文件 0o644，替换已有 0o640 保留 0o640；业务背景：AC-3 权限契约；影响范围：writeThresholdEnvFileAtomic。
  it("TC-CHTS-09: enforces 0o755 dirs and 0o644 new files under umask 0o077 and preserves existing 0o640 mode", async () => {
    // 准备独立临时根；影响范围：测试隔离。
    const root = await makeTempDir();
    // 临时收紧进程 umask 为 0o077，并在 finally 恢复；业务背景：验证 chmodSync 彻底抵消 umask；影响范围：umask。
    const prevUmask = process.umask(0o077);
    try {
      // 1) 单独缺文件；影响范围：新建文件权限。
      const newFileOnly = path.join(root, "new-only.env");
      writeThresholdEnvFileAtomic(newFileOnly, {
        AGENT_CTX_MAIN_HANDOFF_TOKENS: 330_000,
        AGENT_CTX_MAIN_COMPACT_TOKENS: 380_000,
      });
      assert.equal(fsSync.statSync(newFileOnly).mode & 0o777, 0o644);
      assert.equal(parseThresholdEnvFileContent(fsSync.readFileSync(newFileOnly, "utf8")).AGENT_CTX_MAIN_HANDOFF_TOKENS, "330000");

      // 2) 同时缺多层父目录；影响范围：父目录 0o755 与新文件 0o644。
      const nestedDir = path.join(root, "a", "b");
      const nestedFile = path.join(nestedDir, "thresholds.env");
      writeThresholdEnvFileAtomic(nestedFile, {
        AGENT_CTX_SUB_HANDOFF_TOKENS: 270_000,
        AGENT_CTX_SUB_COMPACT_TOKENS: 320_000,
      });
      assert.equal(fsSync.statSync(path.join(root, "a")).mode & 0o777, 0o755);
      assert.equal(fsSync.statSync(nestedDir).mode & 0o777, 0o755);
      assert.equal(fsSync.statSync(nestedFile).mode & 0o777, 0o644);

      // 3) 已有 0o640 文件原子替换后保留 0o640；影响范围：权限保留。
      const existing640 = path.join(root, "existing-640.env");
      fsSync.writeFileSync(existing640, makeData03Content(), { mode: 0o640 });
      fsSync.chmodSync(existing640, 0o640);
      writeThresholdEnvFileAtomic(existing640, {
        AGENT_CTX_MAIN_HANDOFF_TOKENS: 330_000,
        AGENT_CTX_MAIN_COMPACT_TOKENS: 380_000,
      });
      assert.equal(fsSync.statSync(existing640).mode & 0o777, 0o640);
    } finally {
      // 恢复原始 umask 防止影响后续用例；影响范围：进程状态还原。
      process.umask(prevUmask);
    }
  });

  // 覆盖 TC-CHTS-10 & TC-CHTS-11：拒绝目录/软链指目录/FIFO 命名管道与悬空软链，合法软链解析真实目标同目录原子替换；业务背景：AC-3 安全文件边界；影响范围：writeThresholdEnvFileAtomic 与 RPC。
  it("TC-CHTS-10 & TC-CHTS-11: rejects directories, FIFO pipes, and dangling symlinks while atomically replacing valid symlink targets", async () => {
    // 准备独立临时根；影响范围：夹具隔离。
    const root = await makeTempDir();
    const store = await makeTempStore();

    // 1) 目录、指向目录的软链、FIFO 命名管道均通过 RPC 返回 { ok: false, stage: "env-file" } 且绝不阻塞；影响范围：TC-CHTS-10。
    const dirTarget = path.join(root, "dir-target");
    fsSync.mkdirSync(dirTarget);
    const linkToDir = path.join(root, "link-to-dir.env");
    fsSync.symlinkSync(dirTarget, linkToDir);
    const fifoTarget = path.join(root, "fifo-target.env");
    execFileSync("mkfifo", [fifoTarget]);

    for (const badTarget of [dirTarget, linkToDir, fifoTarget]) {
      const envObj: NodeJS.ProcessEnv = {};
      let syncCount = 0;
      const mockServer = createRpcTestServer(DEFAULT_SETTINGS);
      const cleanup = (contributeServer as unknown as (s: unknown, o: unknown) => () => void)(
        mockServer.server,
        {
          store,
          logger: mockServer.logger,
          env: envObj,
          thresholdEnvFile: badTarget,
          runSyncCommand: async () => {
            syncCount += 1;
          },
        },
      );
      try {
        const res = await mockServer.invokeRpc<{ ok: boolean; stage?: string; error?: string }>(
          saveThresholdGroupRpc.name,
          { group: "main", handoffTokens: 330_000, compactTokens: 380_000 },
        );
        assert.equal(res.ok, false);
        assert.equal(res.stage, "env-file");
        assert.ok(res.error && !res.error.includes("\n"));
        assert.deepEqual(envObj, {});
        assert.equal(syncCount, 0);
      } finally {
        cleanup();
      }
    }
    // 确认指向目录的软链本身仍存在且目标未变；影响范围：软链不损坏断言。
    assert.equal(fsSync.readlinkSync(linkToDir), dirTarget);

    // 2) TC-CHTS-11：合法软链 link.env -> targets/real.env 原位替换真实目标并保留软链 inode 与 readlink；影响范围：软链原子替换。
    const targetsDir = path.join(root, "targets");
    fsSync.mkdirSync(targetsDir);
    const realFile = path.join(targetsDir, "real.env");
    fsSync.writeFileSync(realFile, makeData03Content(), "utf8");
    const linkFile = path.join(root, "link.env");
    fsSync.symlinkSync(realFile, linkFile);
    const linkInodeBefore = fsSync.lstatSync(linkFile).ino;
    const linkReadBefore = fsSync.readlinkSync(linkFile);

    writeThresholdEnvFileAtomic(linkFile, {
      AGENT_CTX_MAIN_HANDOFF_TOKENS: 330_000,
      AGENT_CTX_MAIN_COMPACT_TOKENS: 380_000,
    });
    assert.equal(fsSync.lstatSync(linkFile).isSymbolicLink(), true);
    assert.equal(fsSync.lstatSync(linkFile).ino, linkInodeBefore);
    assert.equal(fsSync.readlinkSync(linkFile), linkReadBefore);
    assert.equal(parseThresholdEnvFileContent(fsSync.readFileSync(linkFile, "utf8")).AGENT_CTX_MAIN_HANDOFF_TOKENS, "330000");
    assert.equal(parseThresholdEnvFileContent(fsSync.readFileSync(realFile, "utf8")).AGENT_CTX_MAIN_COMPACT_TOKENS, "380000");

    // 3) TC-CHTS-11：悬空软链安全拒绝（ENOENT），保留悬空链且目标仍不存在且无临时文件残留；影响范围：悬空软链保护。
    const missingReal = path.join(targetsDir, "missing-real.env");
    const danglingLink = path.join(root, "dangling.env");
    fsSync.symlinkSync(missingReal, danglingLink);
    assert.throws(
      () => writeThresholdEnvFileAtomic(danglingLink, { AGENT_CTX_MAIN_HANDOFF_TOKENS: 330_000 }),
      /ENOENT/,
    );
    assert.equal(fsSync.lstatSync(danglingLink).isSymbolicLink(), true);
    assert.equal(fsSync.existsSync(missingReal), false);
    assert.equal(fsSync.readdirSync(root).filter((f) => f.includes(".tmp-")).length, 0);

    // 4) CR R1 P1-S2：精确模拟软链目标在 realpathSync 返回后、statSync 执行前瞬间消失的竞态窗口；影响范围：RPC stage="env-file" 与软链完整性。
    const raceRealFile = path.join(targetsDir, "race-real.env");
    // 写入合法目标文件；影响范围：raceRealFile。
    fsSync.writeFileSync(raceRealFile, makeData03Content(), "utf8");
    // 创建指向目标文件的软链；影响范围：raceLink。
    const raceLink = path.join(root, "race-link.env");
    fsSync.symlinkSync(raceRealFile, raceLink);
    // 记录竞态前软链 inode 与 readlink 目标，验证故障后原封不动；影响范围：软链不变量。
    const raceLinkInodeBefore = fsSync.lstatSync(raceLink).ino;
    const raceLinkTargetBefore = fsSync.readlinkSync(raceLink);
    // 构造隔离 RPC 服务端状态（进程 env 与同步计数不得被修改）；影响范围：raceEnvObj、raceSyncCount。
    const raceEnvObj: NodeJS.ProcessEnv = { AGENT_CTX_MAIN_HANDOFF_TOKENS: "310000" };
    let raceSyncCount = 0;
    const raceServer = createRpcTestServer(DEFAULT_SETTINGS);
    const cleanupRace = (contributeServer as unknown as (s: unknown, o: unknown) => () => void)(
      raceServer.server,
      {
        store,
        logger: raceServer.logger,
        env: raceEnvObj,
        thresholdEnvFile: raceLink,
        runSyncCommand: async () => {
          // 若误走新建分支则会增加同步调用次数，必须保持 0；影响范围：raceSyncCount。
          raceSyncCount += 1;
        },
      },
    );
    // 在 try/finally 中窄范围拦截 realpathSync：仅对 raceLink 在解析后立即删除 raceRealFile，触发 statSync(targetPath) 抛 ENOENT；影响范围：竞态注入。
    const origRealpathSync = fsSync.realpathSync;
    let raceTriggered = false;
    (fsSync as unknown as { realpathSync: typeof fsSync.realpathSync }).realpathSync = ((
      p: fsSync.PathLike,
      opts?: unknown,
    ) => {
      // 调用真实 realpathSync 解析软链目标；影响范围：resolved。
      const resolved = origRealpathSync(p, opts as never);
      // 仅对本次测试软链且首次命中时移除真实目标，精确复现 realpathSync→statSync 竞态窗口；影响范围：raceRealFile。
      if (!raceTriggered && String(p) === raceLink) {
        raceTriggered = true;
        fsSync.unlinkSync(raceRealFile);
      }
      return resolved;
    }) as typeof fsSync.realpathSync;
    try {
      // 发起 RPC 保存请求，断言返回 { ok: false, stage: "env-file" } 而绝不覆写软链；影响范围：raceRes。
      const raceRes = await raceServer.invokeRpc<{ ok: boolean; stage?: string; error?: string }>(
        saveThresholdGroupRpc.name,
        { group: "main", handoffTokens: 330_000, compactTokens: 380_000 },
      );
      // 断言竞态钩子确已触发；影响范围：raceTriggered。
      assert.equal(raceTriggered, true);
      // 断言 RPC 明确失败在 env-file 阶段并携带脱敏 ENOENT 错误消息；影响范围：raceRes。
      assert.equal(raceRes.ok, false);
      assert.equal(raceRes.stage, "env-file");
      assert.match(raceRes.error ?? "", /ENOENT/);
      // 断言原软链节点仍为符号链接、inode 与 readlink 目标均未改变（未被新建普通文件替换）；影响范围：软链保留。
      assert.equal(fsSync.lstatSync(raceLink).isSymbolicLink(), true);
      assert.equal(fsSync.lstatSync(raceLink).ino, raceLinkInodeBefore);
      assert.equal(fsSync.readlinkSync(raceLink), raceLinkTargetBefore);
      // 断言原目标仍不存在且未在任一目录留下 .tmp- 临时文件；影响范围：零文件残留。
      assert.equal(fsSync.existsSync(raceRealFile), false);
      assert.equal(fsSync.readdirSync(root).filter((f) => f.includes(".tmp-")).length, 0);
      // 断言进程 env 与同步调用次数严格未变；影响范围：零副作用。
      assert.deepEqual(raceEnvObj, { AGENT_CTX_MAIN_HANDOFF_TOKENS: "310000" });
      assert.equal(raceSyncCount, 0);
    } finally {
      // 无论成败立即恢复真实 fsSync.realpathSync 并释放 RPC 服务；影响范围：测试隔离。
      (fsSync as unknown as { realpathSync: typeof fsSync.realpathSync }).realpathSync = origRealpathSync;
      cleanupRace();
    }

    // 4b) 再验证 statSync 通过后、readFileSync 前目标消失的竞态窗口，同样直接抛出 ENOENT 且保留软链；影响范围：readFileSync 竞态保护。
    const raceReadTarget = path.join(targetsDir, "race-read-real.env");
    fsSync.writeFileSync(raceReadTarget, makeData03Content(), "utf8");
    const raceReadLink = path.join(root, "race-read-link.env");
    fsSync.symlinkSync(raceReadTarget, raceReadLink);
    const raceReadInode = fsSync.lstatSync(raceReadLink).ino;
    assert.throws(
      () =>
        writeThresholdEnvFileAtomic(
          raceReadLink,
          { AGENT_CTX_MAIN_HANDOFF_TOKENS: 330_000 },
          {
            fsOps: {
              readFileSync: ((p: fsSync.PathOrFileDescriptor, enc?: unknown) => {
                // 在 readFileSync 读取前删除真实目标模拟更晚窗口的 ENOENT；影响范围：raceReadTarget。
                if (String(p) === fsSync.realpathSync(raceReadLink)) {
                  fsSync.unlinkSync(raceReadTarget);
                }
                return fsSync.readFileSync(p, enc as never);
              }) as typeof fsSync.readFileSync,
            },
          },
        ),
      /ENOENT/,
    );
    // 断言软链节点与 inode 未受任何破坏；影响范围：raceReadLink。
    assert.equal(fsSync.lstatSync(raceReadLink).isSymbolicLink(), true);
    assert.equal(fsSync.lstatSync(raceReadLink).ino, raceReadInode);
    assert.equal(fsSync.readlinkSync(raceReadLink), raceReadTarget);
  });

  // 覆盖 TC-CHTS-12 & TC-CHTS-19：0o444 只读文件（W_OK）、只读父目录、临时写 EIO、rename EIO、仅删本次临时文件与正常单次 rename + 旧 fd 一致性；业务背景：AC-3/AC-5 原子与故障清理；影响范围：writeThresholdEnvFileAtomic 与 RPC。
  it("TC-CHTS-12 & TC-CHTS-19: rejects 0o444/readonly-dir/EIO, cleans only own temp file, preserves old fd on atomic rename, and retries cleanly", async () => {
    // 准备独立临时根；影响范围：夹具隔离。
    const root = await makeTempDir();

    // 1) 父目录可写但文件 0o444 只读 -> W_OK 显式拒绝（EACCES）且文件字节/hash/mode 不变；影响范围：W_OK 校验。
    const roFile = path.join(root, "ro-444.env");
    fsSync.writeFileSync(roFile, makeData03Content(), "utf8");
    fsSync.chmodSync(roFile, 0o444);
    const roHash = sha256File(roFile);
    try {
      assert.throws(
        () => writeThresholdEnvFileAtomic(roFile, { AGENT_CTX_MAIN_HANDOFF_TOKENS: 330_000 }),
        /EACCES/,
      );
      assert.equal(sha256File(roFile), roHash);
      assert.equal(fsSync.statSync(roFile).mode & 0o777, 0o444);
    } finally {
      fsSync.chmodSync(roFile, 0o644);
    }

    // 2) 只读父目录 -> RPC 返回 { ok: false, stage: "env-file" }、零 env/sync 变更，恢复权限后重试成功（覆盖 TC-CHTS-19）；影响范围：父目录不可写与重试。
    const roDir = path.join(root, "ro-dir");
    fsSync.mkdirSync(roDir);
    const fileInRoDir = path.join(roDir, "thresholds.env");
    fsSync.writeFileSync(fileInRoDir, makeData03Content(), "utf8");
    const roDirHash = sha256File(fileInRoDir);
    fsSync.chmodSync(roDir, 0o555);
    const store = await makeTempStore();
    const envObj: NodeJS.ProcessEnv = { AGENT_CTX_MAIN_HANDOFF_TOKENS: "310000" };
    let syncCount = 0;
    const mockServer = createRpcTestServer(DEFAULT_SETTINGS);
    const cleanup = (contributeServer as unknown as (s: unknown, o: unknown) => () => void)(
      mockServer.server,
      {
        store,
        logger: mockServer.logger,
        env: envObj,
        thresholdEnvFile: fileInRoDir,
        runSyncCommand: async () => {
          syncCount += 1;
        },
      },
    );
    try {
      const failRes = await mockServer.invokeRpc<{ ok: boolean; stage?: string; error?: string }>(
        saveThresholdGroupRpc.name,
        { group: "main", handoffTokens: 330_000, compactTokens: 380_000 },
      );
      assert.equal(failRes.ok, false);
      assert.equal(failRes.stage, "env-file");
      assert.equal(sha256File(fileInRoDir), roDirHash);
      assert.equal(envObj.AGENT_CTX_MAIN_HANDOFF_TOKENS, "310000");
      assert.equal(syncCount, 0);

      // 撤销只读故障后显式重试成功；影响范围：故障恢复重试。
      fsSync.chmodSync(roDir, 0o755);
      const retryRes = await mockServer.invokeRpc<{ ok: boolean; launchctlSynced?: boolean }>(
        saveThresholdGroupRpc.name,
        { group: "main", handoffTokens: 330_000, compactTokens: 380_000 },
      );
      assert.equal(retryRes.ok, true);
      assert.equal(retryRes.launchctlSynced, true);
      assert.equal(envObj.AGENT_CTX_MAIN_HANDOFF_TOKENS, "330000");
      assert.equal(syncCount, 1);
    } finally {
      fsSync.chmodSync(roDir, 0o755);
      cleanup();
    }

    // 3) 临时写 EIO 与 rename EIO（同目录预置无关文件不被误删），并验证正常路径单次同目录 rename 与旧 fd 读取完整旧内容；影响范围：EIO 注入与原子性。
    const eioDir = path.join(root, "eio-dir");
    fsSync.mkdirSync(eioDir);
    const eioFile = path.join(eioDir, "thresholds.env");
    const originalContent = makeData03Content();
    fsSync.writeFileSync(eioFile, originalContent, "utf8");
    const unrelatedFile = path.join(eioDir, ".unrelated.tmp-keep");
    fsSync.writeFileSync(unrelatedFile, "do-not-delete", "utf8");
    const eioHash = sha256File(eioFile);

    // 注入 writeFileSync EIO；影响范围：临时写 EIO 清理验证。
    assert.throws(
      () =>
        writeThresholdEnvFileAtomic(
          eioFile,
          { AGENT_CTX_MAIN_HANDOFF_TOKENS: 330_000 },
          {
            fsOps: {
              writeFileSync: () => {
                const err = Object.assign(new Error("simulated disk write EIO"), { code: "EIO" });
                throw err;
              },
            },
          },
        ),
      /EIO/,
    );
    assert.equal(sha256File(eioFile), eioHash);
    assert.equal(fsSync.existsSync(unrelatedFile), true);
    assert.deepEqual(fsSync.readdirSync(eioDir).sort(), [".unrelated.tmp-keep", "thresholds.env"]);

    // 注入 renameSync EIO；影响范围：rename EIO 清理验证。
    assert.throws(
      () =>
        writeThresholdEnvFileAtomic(
          eioFile,
          { AGENT_CTX_MAIN_HANDOFF_TOKENS: 330_000 },
          {
            fsOps: {
              renameSync: () => {
                const err = Object.assign(new Error("simulated rename EIO"), { code: "EIO" });
                throw err;
              },
            },
          },
        ),
      /EIO/,
    );
    assert.equal(sha256File(eioFile), eioHash);
    assert.equal(fsSync.existsSync(unrelatedFile), true);
    assert.deepEqual(fsSync.readdirSync(eioDir).sort(), [".unrelated.tmp-keep", "thresholds.env"]);

    // 正常分支：捕获同目录单次 renameSync，同时持有旧 fd 读完整旧内容、重开读完整新内容；影响范围：原子替换可观测性。
    const oldFd = fsSync.openSync(eioFile, "r");
    const capturedRenames: Array<{ from: string; to: string }> = [];
    try {
      writeThresholdEnvFileAtomic(
        eioFile,
        { AGENT_CTX_MAIN_HANDOFF_TOKENS: 330_000, AGENT_CTX_MAIN_COMPACT_TOKENS: 380_000 },
        {
          fsOps: {
            renameSync: (oldPath, newPath) => {
              capturedRenames.push({ from: String(oldPath), to: String(newPath) });
              fsSync.renameSync(oldPath, newPath);
            },
          },
        },
      );
      assert.equal(capturedRenames.length, 1);
      assert.equal(path.dirname(capturedRenames[0]!.from), eioDir);
      assert.equal(capturedRenames[0]!.to, eioFile);
      const oldRead = fsSync.readFileSync(oldFd, "utf8");
      assert.equal(oldRead, originalContent);
      const newRead = parseThresholdEnvFileContent(fsSync.readFileSync(eioFile, "utf8"));
      assert.equal(newRead.AGENT_CTX_MAIN_HANDOFF_TOKENS, "330000");
      assert.equal(newRead.AGENT_CTX_MAIN_COMPACT_TOKENS, "380000");
    } finally {
      fsSync.closeSync(oldFd);
    }
  });

  // 覆盖 TC-CHTS-13：thresholdEnvFile === null 时显式拒绝保存且绝不碰 env.AGENT_CTX_ENV_FILE 指向的探针文件；业务背景：AC-3 禁用态保护；影响范围：index.server.ts。
  it("TC-CHTS-13: refuses save when thresholdEnvFile is null without touching probe file in AGENT_CTX_ENV_FILE", async () => {
    const store = await makeTempStore();
    const probeFile = await writeTempEnvFile(makeData03Content());
    const probeHash = sha256File(probeFile);
    const envObj: NodeJS.ProcessEnv = { [AGENT_CTX_ENV_FILE_VAR]: probeFile };
    let syncCount = 0;
    const mockServer = createRpcTestServer(DEFAULT_SETTINGS);
    const cleanup = (contributeServer as unknown as (s: unknown, o: unknown) => () => void)(
      mockServer.server,
      {
        store,
        logger: mockServer.logger,
        env: envObj,
        thresholdEnvFile: null,
        runSyncCommand: async () => {
          syncCount += 1;
        },
      },
    );
    try {
      const snap = await mockServer.invokeRpc<{ envFilePath: string | null }>(getThresholdSnapshotRpc.name, {});
      assert.equal(snap.envFilePath, null);
      const res = await mockServer.invokeRpc<{ ok: boolean; stage?: string; error?: string }>(
        saveThresholdGroupRpc.name,
        { group: "main", handoffTokens: 330_000, compactTokens: 380_000 },
      );
      assert.equal(res.ok, false);
      assert.equal(res.stage, "env-file");
      assert.equal(res.error, "环境变量文件路径已禁用");
      assert.equal(sha256File(probeFile), probeHash);
      assert.equal(envObj.AGENT_CTX_MAIN_HANDOFF_TOKENS, undefined);
      assert.equal(syncCount, 0);
    } finally {
      cleanup();
    }
  });

  // 覆盖 TC-CHTS-14：保存后原位更新与 engine 共享的同一 env 对象引用，主/子 handoff-engine 在下一回合立即按新阈值触发 Handoff 与 /compact；业务背景：AC-4 当前 Daemon 立即生效；影响范围：index.server.ts 与 handoff-engine.ts。
  it("TC-CHTS-14: updates shared env object in-place so same handoff-engine immediately enforces new main and sub thresholds", async () => {
    const store = await makeTempStore();
    const envFile = await writeTempEnvFile(makeData03Content());
    const sharedEnv: NodeJS.ProcessEnv = {
      AGENT_CTX_MAIN_HANDOFF_TOKENS: "310000",
      AGENT_CTX_MAIN_COMPACT_TOKENS: "360000",
      AGENT_CTX_SUB_HANDOFF_TOKENS: "260000",
      AGENT_CTX_SUB_COMPACT_TOKENS: "310000",
    };
    const stored: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      silentMainHandoff: false,
      mainHandoffStrategy: "new-session",
      archiveOldMainOnHandoff: false,
      archiveOldSubagentOnHandoff: false,
    };
    let releaseBarrier!: () => void;
    let enteredBarrier!: () => void;
    const barrierEntered = new Promise<void>((resolve) => {
      enteredBarrier = resolve;
    });
    const barrierGate = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    let syncCallIdx = 0;
    const mockServer = createRpcTestServer(stored);
    const cleanup = (contributeServer as unknown as (s: unknown, o: unknown) => () => void)(
      mockServer.server,
      {
        store,
        logger: mockServer.logger,
        env: sharedEnv,
        thresholdEnvFile: envFile,
        runSyncCommand: async () => {
          syncCallIdx += 1;
          if (syncCallIdx === 1) {
            enteredBarrier();
            await barrierGate;
          }
        },
      },
    );

    try {
      // 发起主组保存并在脚本屏障处核对 sharedEnv 已原位更新 2 键且其余键不变；影响范围：原位更新时机。
      const saveMainPromise = mockServer.invokeRpc<{ ok: boolean }>(saveThresholdGroupRpc.name, {
        group: "main",
        handoffTokens: 330_000,
        compactTokens: 380_000,
      });
      await barrierEntered;
      assert.equal(sharedEnv.AGENT_CTX_MAIN_HANDOFF_TOKENS, "330000");
      assert.equal(sharedEnv.AGENT_CTX_MAIN_COMPACT_TOKENS, "380000");
      assert.equal(sharedEnv.AGENT_CTX_SUB_HANDOFF_TOKENS, "260000");
      releaseBarrier();
      assert.equal((await saveMainPromise).ok, true);

      // 取出同一 contribute 实例注册的 agent.turn.after 钩子；影响范围：同实例热生效。
      const turnAfter = mockServer.hookMap.get("agent.turn.after");
      assert.ok(turnAfter);

      const mainState: MockAgentState = {
        snapshot: {
          id: "main-hot-1",
          provider: "legacy", // 非配对 Provider 仍保留压缩兜底
          model: "gemini-4-neon",
          cwd: "/repo/app",
          workspaceId: "ws-1",
          title: "主热生效验证",
          currentModeId: "auto",
          labels: { "paseo.session-role": "main" },
          lastUsage: { contextWindowUsedTokens: 320_000, contextWindowMaxTokens: 1_000_000 },
          archivedAt: null,
          activeTurn: null,
        },
        timeline: [makeTurnEntry("tm-1", "第 1 轮 320k")],
        commands: [{ name: "compact", kind: "command" }],
        sentMessages: [],
        appendedItems: [],
        archived: false,
      };
      const parentState: MockAgentState = {
        snapshot: {
          id: "parent-hot-1",
          provider: "antigravity",
          model: "gemini-4-neon",
          cwd: "/repo/app",
          workspaceId: "ws-1",
          title: "父会话",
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
          id: "sub-hot-1",
          provider: "legacy", // 非配对 Provider 仍保留压缩兜底
          model: "gemini-4-neon",
          cwd: "/repo/app",
          workspaceId: "ws-1",
          title: "[rd] 子热生效验证",
          currentModeId: "auto",
          labels: { "paseo.session-role": "subagent", "paseo.parent-agent-id": "parent-hot-1" },
          lastUsage: { contextWindowUsedTokens: 269_999, contextWindowMaxTokens: 1_000_000 },
          archivedAt: null,
          activeTurn: null,
        },
        timeline: [makeTurnEntry("ts-1", "子第 1 轮 269999")],
        commands: [{ name: "compact", kind: "command" }],
        sentMessages: [],
        appendedItems: [],
        archived: false,
      };
      const { paseo, createdCalls } = createMockPaseo({
        "main-hot-1": mainState,
        "parent-hot-1": parentState,
        "sub-hot-1": subState,
      });

      // 主 320000 < 新 MH 330000 -> 不触发；330000 -> 触发一次 Handoff；379999 -> 不触发 /compact；380000 -> 触发 /compact；影响范围：主阈值热生效。
      await turnAfter(makeHookEvent(mainState.snapshot, "tm-1"), { paseo });
      assert.equal(createdCalls.length, 0);
      mainState.snapshot.lastUsage = { contextWindowUsedTokens: 330_000, contextWindowMaxTokens: 1_000_000 };
      mainState.timeline.push(makeTurnEntry("tm-2", "第 2 轮 330k"));
      await turnAfter(makeHookEvent(mainState.snapshot, "tm-2"), { paseo });
      assert.equal(createdCalls.length, 1);
      mainState.snapshot.lastUsage = { contextWindowUsedTokens: 379_999, contextWindowMaxTokens: 1_000_000 };
      mainState.timeline.push(makeTurnEntry("tm-3", "第 3 轮 379999"));
      await turnAfter(makeHookEvent(mainState.snapshot, "tm-3"), { paseo });
      assert.equal(mainState.sentMessages.length, 0);
      mainState.snapshot.lastUsage = { contextWindowUsedTokens: 380_000, contextWindowMaxTokens: 1_000_000 };
      mainState.timeline.push(makeTurnEntry("tm-4", "第 4 轮 380000"));
      await turnAfter(makeHookEvent(mainState.snapshot, "tm-4"), { paseo });
      assert.equal(mainState.sentMessages.length, 1);
      assert.equal(mainState.sentMessages[0]?.text, "/compact");

      // 再保存子组 270000/320000，验证子会话 269999 不触发、270000 触发一次 Handoff、320000 触发 /compact；影响范围：子阈值热生效。
      const saveSubRes = await mockServer.invokeRpc<{ ok: boolean }>(saveThresholdGroupRpc.name, {
        group: "sub",
        handoffTokens: 270_000,
        compactTokens: 320_000,
      });
      assert.equal(saveSubRes.ok, true);
      await turnAfter(makeHookEvent(subState.snapshot, "ts-1"), { paseo });
      assert.equal(createdCalls.length, 1);
      subState.snapshot.lastUsage = { contextWindowUsedTokens: 270_000, contextWindowMaxTokens: 1_000_000 };
      subState.timeline.push(makeTurnEntry("ts-2", "子第 2 轮 270k"));
      await turnAfter(makeHookEvent(subState.snapshot, "ts-2"), { paseo });
      assert.equal(createdCalls.length, 2);
      subState.snapshot.lastUsage = { contextWindowUsedTokens: 320_000, contextWindowMaxTokens: 1_000_000 };
      subState.timeline.push(makeTurnEntry("ts-3", "子第 3 轮 320k"));
      await turnAfter(makeHookEvent(subState.snapshot, "ts-3"), { paseo });
      assert.equal(subState.sentMessages.length, 1);
      assert.equal(subState.sentMessages[0]?.text, "/compact");
    } finally {
      cleanup();
    }
  });

  // 覆盖 TC-CHTS-15：隔离 HOME 下真实 ~/ 路径展开、含空格路径、A/B 路径冲突、白名单环境键核验与脱敏 launchctlWarning（同时覆盖注入 runner 与默认 execFile）；业务背景：AC-4 安全子进程契约与 CR R1 P2-2；影响范围：syncLaunchctlKeys 与 index.server.ts。
  it("TC-CHTS-15: passes resolved path A (no ~/ or B), strips non-whitelist sentinel env, handles space paths via default execFile, and sanitizes warnings", async () => {
    // 准备独立临时根目录及隔离 HOME，防止展开 ~/ 时触碰真实宿主主目录；影响范围：测试隔离。
    const root = await makeTempDir();
    // 构造隔离假 HOME 并在 finally 还原 process.env.HOME；影响范围：os.homedir() 隔离。
    const isolatedHome = path.join(root, "isolated-home");
    // 构造位于隔离 HOME 下带空格的目录；影响范围：spacedDir。
    const spacedDir = path.join(isolatedHome, "dir with spaces");
    // 递归创建隔离测试目录；影响范围：spacedDir。
    fsSync.mkdirSync(spacedDir, { recursive: true });
    // 构造真实写入目标 A 与冲突路径 B（均置于隔离 HOME 下）；影响范围：fileA、fileB。
    const fileA = path.join(spacedDir, "target A.env");
    const fileB = path.join(spacedDir, "conflict B.env");
    // 初始化 A/B 夹具内容并记录 B 的初始 SHA-256；影响范围：fileA、fileB。
    fsSync.writeFileSync(fileA, makeData03Content(), "utf8");
    fsSync.writeFileSync(fileB, makeData03Content(), "utf8");
    const hashB = sha256File(fileB);
    // 记录原始 HOME 供 finally 还原；影响范围：prevHome。
    const prevHome = process.env.HOME;
    // 临时切换当前进程 HOME 为隔离目录，使 ~/ 真实展开到 isolatedHome；影响范围：process.env.HOME。
    process.env.HOME = isolatedHome;

    try {
      // 1) 通过注入 runner 传入真实 ~/ 路径并校验展开后等于 A、argv、timeoutMs=5000、A 覆盖 B 与白名单环境隔离；影响范围：注入 runner 校验。
      const capturedOpts: RunSyncCommandOptions[] = [];
      // 创建临时插件存储；影响范围：store。
      const store = await makeTempStore();
      // 构造含冲突 AGENT_CTX_ENV_FILE=B 与非白名单哨兵变量的宿主 env；影响范围：envWithSentinel。
      const envWithSentinel: NodeJS.ProcessEnv = {
        PATH: "/usr/bin:/bin",
        HOME: isolatedHome,
        USER: process.env.USER ?? "tester",
        TMPDIR: root,
        [AGENT_CTX_ENV_FILE_VAR]: fileB,
        PASEO_TEST_SECRET_SENTINEL: "leak-check",
      };
      // 启动隔离 RPC 测试服务，显式传入真实 ~/ 前缀的 A 路径与脚本路径；影响范围：mockServer1。
      const mockServer1 = createRpcTestServer(DEFAULT_SETTINGS);
      const cleanup1 = (contributeServer as unknown as (s: unknown, o: unknown) => () => void)(
        mockServer1.server,
        {
          store,
          logger: mockServer1.logger,
          env: envWithSentinel,
          thresholdEnvFile: "~/dir with spaces/target A.env",
          applyScriptPath: "~/dir with spaces/mock apply script.sh",
          runSyncCommand: async (opts: RunSyncCommandOptions) => {
            // 捕获实际下发给子进程执行器的参数与环境；影响范围：capturedOpts。
            capturedOpts.push(opts);
          },
        },
      );
      try {
        // 调用保存主组 RPC，触发 ~/ 展开、写 A 与同步校验；影响范围：res。
        const res = await mockServer1.invokeRpc<{ ok: boolean; launchctlSynced?: boolean }>(
          saveThresholdGroupRpc.name,
          { group: "main", handoffTokens: 330_000, compactTokens: 380_000 },
        );
        // 断言保存主组 RPC 返回成功；影响范围：res.ok。
        assert.equal(res.ok, true);
        // 断言 launchctl 同步成功标志为 true；影响范围：res.launchctlSynced。
        assert.equal(res.launchctlSynced, true);
        // 断言注入同步执行器仅被精确调用 1 次；影响范围：capturedOpts。
        assert.equal(capturedOpts.length, 1);
        // 断言传给执行器的脚本路径已准确展开为不含 ~/ 且保留空格的真实路径；影响范围：scriptPath。
        assert.equal(capturedOpts[0]!.scriptPath, path.join(spacedDir, "mock apply script.sh"));
        // 断言 scriptPath 不以未展开的 ~/ 前缀开头；影响范围：波浪线展开核验。
        assert.ok(!capturedOpts[0]!.scriptPath.startsWith("~/"));
        // 断言子进程环境 AGENT_CTX_ENV_FILE 精确指向目标文件 A；影响范围：env.AGENT_CTX_ENV_FILE。
        assert.equal(capturedOpts[0]!.env.AGENT_CTX_ENV_FILE, fileA);
        // 断言 AGENT_CTX_ENV_FILE 不含未展开的 ~/ 前缀；影响范围：波浪线展开核验。
        assert.ok(!String(capturedOpts[0]!.env.AGENT_CTX_ENV_FILE).startsWith("~/"));
        // 断言传给执行器的命令行实参精确为 --force-keys 与主分组两个阈值键；影响范围：args。
        assert.deepEqual(capturedOpts[0]!.args, [
          // 断言首个命令行参数为强制同步旗标 --force-keys；影响范围：args[0]。
          "--force-keys",
          // 断言第二个命令行参数为逗号拼接的主分组两个阈值键名；影响范围：args[1]。
          "AGENT_CTX_MAIN_HANDOFF_TOKENS,AGENT_CTX_MAIN_COMPACT_TOKENS",
        ]);
        // 断言子进程同步执行超时上限精确为 5000ms；影响范围：timeoutMs。
        assert.equal(capturedOpts[0]!.timeoutMs, 5_000);
        // 断言传给子进程的环境变量键集合严格限定在最小白名单内；影响范围：子进程 env 白名单。
        assert.deepEqual(Object.keys(capturedOpts[0]!.env).sort(), [
          // 断言白名单键包含解析后的事实源路径变量 AGENT_CTX_ENV_FILE；影响范围：env 白名单。
          "AGENT_CTX_ENV_FILE",
          // 断言白名单键包含系统基础变量 HOME；影响范围：env 白名单。
          "HOME",
          // 断言白名单键包含系统基础变量 PATH；影响范围：env 白名单。
          "PATH",
          // 断言白名单键包含系统基础变量 TMPDIR；影响范围：env 白名单。
          "TMPDIR",
          // 断言白名单键包含系统基础变量 USER；影响范围：env 白名单。
          "USER",
        ]);
        // 断言无关哨兵环境变量 PASEO_TEST_SECRET_SENTINEL 已被彻底剔除、未泄露给子进程；影响范围：零泄露门禁。
        assert.equal(capturedOpts[0]!.env.PASEO_TEST_SECRET_SENTINEL, undefined);
        // 解析已写入的目标 .env 文件 A 内容用于逐键核验；影响范围：parsedA。
        const parsedA = parseThresholdEnvFileContent(fsSync.readFileSync(fileA, "utf8"));
        // 断言文件 A 中主 Handoff 阈值已更新为 330000；影响范围：fileA 主 Handoff。
        assert.equal(parsedA.AGENT_CTX_MAIN_HANDOFF_TOKENS, "330000");
        // 断言文件 A 中主 /compact 阈值已更新为 380000；影响范围：fileA 主 /compact。
        assert.equal(parsedA.AGENT_CTX_MAIN_COMPACT_TOKENS, "380000");
        // 断言冲突路径文件 B 的 SHA-256 摘要与写入前完全一致（零交叉污染）；影响范围：fileB 哈希。
        assert.equal(sha256File(fileB), hashB);
        // 断言冲突路径文件 B 中主 Handoff 阈值仍保持原值 310000 未被改写；影响范围：fileB 内容。
        assert.equal(parseThresholdEnvFileContent(fsSync.readFileSync(fileB, "utf8")).AGENT_CTX_MAIN_HANDOFF_TOKENS, "310000");
      } finally {
        cleanup1();
      }

      // 2) 通过默认 execFile 运行含空格与 ~/ 展开的临时探针脚本（脚本内通过 $HOME 写报告，零硬编码路径插值），核验子进程实际可见全部环境变量键集合严格受控；影响范围：默认 execFile。
      const probeReport = path.join(isolatedHome, "probe-report.txt");
      const probeEnvKeysFile = path.join(isolatedHome, "probe-env-keys.txt");
      const probeScript = path.join(spacedDir, "probe script.sh");
      fsSync.writeFileSync(
        probeScript,
        [
          "#!/bin/sh",
          'printf \'ARG1=%s\\nARG2=%s\\nENV_FILE=%s\\nSENTINEL=%s\\n\' "$1" "$2" "$AGENT_CTX_ENV_FILE" "$PASEO_TEST_SECRET_SENTINEL" > "$HOME/probe-report.txt"',
          'env | sed \'s/=.*//\' | sort > "$HOME/probe-env-keys.txt"',
          'printf "RAW_STDOUT_SECRET_DO_NOT_LEAK\\n"',
          'printf "RAW_STDERR_SECRET_DO_NOT_LEAK\\n" >&2',
          "exit 0",
        ].join("\n") + "\n",
        "utf8",
      );
      fsSync.chmodSync(probeScript, 0o755);

      // 传入真实 ~/ 脚本路径与 ~/ 目标路径，验证默认 execFile 链路正常展开并执行；影响范围：execOk。
      const execOk = await syncLaunchctlKeys(
        ["AGENT_CTX_MAIN_HANDOFF_TOKENS", "AGENT_CTX_MAIN_COMPACT_TOKENS"],
        {
          resolvedEnvFilePath: "~/dir with spaces/target A.env",
          applyScriptPath: "~/dir with spaces/probe script.sh",
          baseEnv: envWithSentinel,
        },
      );
      // 断言同步返回成功且报告准确记录 argv、A 路径与空哨兵；影响范围：execOk、probeText。
      assert.deepEqual(execOk, { synced: true });
      const probeText = fsSync.readFileSync(probeReport, "utf8");
      assert.match(probeText, /ARG1=--force-keys/);
      assert.match(probeText, /ARG2=AGENT_CTX_MAIN_HANDOFF_TOKENS,AGENT_CTX_MAIN_COMPACT_TOKENS/);
      assert.ok(probeText.includes(`ENV_FILE=${fileA}`));
      assert.ok(!probeText.includes("leak-check"));
      assert.ok(probeText.includes("SENTINEL=\n"));
      // 断言子进程实测可见的全部环境变量键集合严格受限于允许白名单（允许 macOS/sh 附加无害只读 SHLVL/_ /PWD 外无任何多余父变量）；影响范围：visibleKeys。
      const visibleKeys = fsSync
        .readFileSync(probeEnvKeysFile, "utf8")
        .split("\n")
        .map((k) => k.trim())
        .filter((k) => Boolean(k) && k !== "PWD" && k !== "SHLVL" && k !== "_");
      const allowedChildKeys = new Set([
        "PATH",
        "HOME",
        "USER",
        "TMPDIR",
        "AGENT_CTX_ENV_FILE",
        "AGENT_CTX_SYNC_STATE_FILE",
        "AGENT_CTX_LAUNCHCTL_BIN",
      ]);
      // 逐键断言子进程未见到任何白名单外变量（如 PASEO_TEST_SECRET_SENTINEL 或宿主凭据）；影响范围：白名单严格校验。
      for (const k of visibleKeys) {
        assert.ok(allowedChildKeys.has(k), `子进程出现非白名单环境变量: ${k}`);
      }
      assert.ok(visibleKeys.includes("AGENT_CTX_ENV_FILE"));
      assert.ok(!visibleKeys.includes("PASEO_TEST_SECRET_SENTINEL"));

      // 3) 非零退出（exit 7）时 warning 仅含分阶段安全中文消息与 exit 7，绝不含原始 stdout/stderr/堆栈；影响范围：脱敏告警。
      const failScript = path.join(spacedDir, "fail script.sh");
      fsSync.writeFileSync(
        failScript,
        [
          "#!/bin/sh",
          'printf "SECRET_OUT_SHOULD_NOT_LEAK\\n"',
          'printf "SECRET_ERR_SHOULD_NOT_LEAK\\n" >&2',
          "exit 7",
        ].join("\n") + "\n",
        "utf8",
      );
      fsSync.chmodSync(failScript, 0o755);
      const execFail = await syncLaunchctlKeys(["AGENT_CTX_MAIN_HANDOFF_TOKENS"], {
        resolvedEnvFilePath: "~/dir with spaces/target A.env",
        applyScriptPath: "~/dir with spaces/fail script.sh",
        baseEnv: envWithSentinel,
      });
      // 断言同步失败且 warning 仅暴露 exit 7 不泄露原始输出；影响范围：execFail。
      assert.equal(execFail.synced, false);
      if (!execFail.synced) {
        assert.match(execFail.warning, /exit 7/);
        assert.doesNotMatch(execFail.warning, /SECRET_OUT_SHOULD_NOT_LEAK|SECRET_ERR_SHOULD_NOT_LEAK|Error:|at /);
      }
    } finally {
      // 恢复测试前 process.env.HOME（未定义时删除，避免污染同进程其他用例）；影响范围：process.env.HOME。
      if (prevHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = prevHome;
      }
    }
  });

  // 覆盖 TC-CHTS-20：独立隔离单键 setenv 失败与 STATE_FILE 目录故障（各自分开断言），以及真实默认 execFile 超时强杀（ETIMEDOUT）与 RPC 超时降级；业务背景：AC-5 失败分层与 CR R1 P2-1；影响范围：syncLaunchctlKeys 与 index.server.ts。
  it("TC-CHTS-20: isolates setenv failure vs state-dir failure cleanly and degrades on real execFile ETIMEDOUT and RPC timeout", async () => {
    // 准备独立临时夹具根目录与公共插件存储；影响范围：root、store。
    const root = await makeTempDir();
    const store = await makeTempStore();

    // 类别 1a：仅单键 setenv 失败（STATE_FILE 正常可写，mock launchctl 仅拒绝 MH setenv 而放行 MC setenv）；影响范围：单键 setenv 故障隔离。
    const envFile1a = path.join(root, "thresholds-1a.env");
    fsSync.writeFileSync(envFile1a, makeData03Content(), "utf8");
    const stateFile1a = path.join(root, "state-ok-1a.env");
    // 预置历史同步记录，便于确认失败键 MH 保留旧值而成功键 MC 更新为新值；影响范围：stateFile1a。
    fsSync.writeFileSync(
      stateFile1a,
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=300000\nAGENT_CTX_MAIN_COMPACT_TOKENS=350000\n",
      "utf8",
    );
    const mockStore1a = path.join(root, "mock-store-1a.env");
    const mockLaunchctl1a = path.join(root, "mock-launchctl-1a");
    // 构造隔离 mock launchctl：仅令 MH 的 setenv 返回 exit 1，MC 写入隔离 store 并返回 0；业务背景：独立验证单键 setenv 失败分支；影响范围：mockLaunchctl1a。
    fsSync.writeFileSync(
      mockLaunchctl1a,
      [
        "#!/bin/sh",
        'if [ "$1" = "getenv" ]; then exit 0; fi',
        'if [ "$1" = "setenv" ] && [ "$2" = "AGENT_CTX_MAIN_HANDOFF_TOKENS" ]; then',
        '  printf "SENSITIVE_LAUNCHCTL_STDERR\\n" >&2',
        "  exit 1",
        "fi",
        'if [ "$1" = "setenv" ]; then',
        `  printf '%s=%s\\n' "$2" "$3" >> "${mockStore1a}"`,
        "  exit 0",
        "fi",
        "exit 2",
      ].join("\n") + "\n",
      "utf8",
    );
    fsSync.chmodSync(mockLaunchctl1a, 0o755);

    const envObj1a: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", HOME: root };
    const mockServer1a = createRpcTestServer(DEFAULT_SETTINGS);
    const cleanup1a = (contributeServer as unknown as (s: unknown, o: unknown) => () => void)(
      mockServer1a.server,
      {
        store,
        logger: mockServer1a.logger,
        env: envObj1a,
        thresholdEnvFile: envFile1a,
        applyScriptPath: "/Users/didi/.agents/scripts/apply-context-thresholds-env.sh",
        syncStateFilePath: stateFile1a,
        launchctlBin: mockLaunchctl1a,
      },
    );
    try {
      // 通过真实脚本执行部分 setenv 失败同步并核验 RPC 降级响应；影响范围：resSetenvFail。
      const resSetenvFail = await mockServer1a.invokeRpc<{
        ok: true;
        launchctlSynced: boolean;
        launchctlWarning?: string;
        snapshot: { main: { handoffTokens: number; compactTokens: number } };
      }>(saveThresholdGroupRpc.name, { group: "main", handoffTokens: 330_000, compactTokens: 380_000 });
      // 断言 RPC 主体返回成功但明确标记 launchctlSynced=false；影响范围：resSetenvFail。
      assert.equal(resSetenvFail.ok, true);
      assert.equal(resSetenvFail.launchctlSynced, false);
      // 断言 warning 包含脱敏退出码且绝不含敏感 stderr 内容；影响范围：launchctlWarning。
      assert.ok(resSetenvFail.launchctlWarning && /exit 1/.test(resSetenvFail.launchctlWarning));
      assert.doesNotMatch(resSetenvFail.launchctlWarning ?? "", /SENSITIVE_LAUNCHCTL_STDERR/);
      // 断言返回快照、当前进程 env 与 .env 文件均已更新为 330000；影响范围：本地生效。
      assert.equal(resSetenvFail.snapshot.main.handoffTokens, 330_000);
      assert.equal(envObj1a.AGENT_CTX_MAIN_HANDOFF_TOKENS, "330000");
      assert.equal(parseThresholdEnvFileContent(fsSync.readFileSync(envFile1a, "utf8")).AGENT_CTX_MAIN_HANDOFF_TOKENS, "330000");
      // 断言独立隔离后的结果：MC 成功写入 mock store 与状态文件，而失败键 MH 保留状态文件旧值 300000；影响范围：故障精准归因。
      const store1aText = fsSync.readFileSync(mockStore1a, "utf8");
      assert.ok(store1aText.includes("AGENT_CTX_MAIN_COMPACT_TOKENS=380000"));
      assert.ok(!store1aText.includes("AGENT_CTX_MAIN_HANDOFF_TOKENS=330000"));
      const state1aText = fsSync.readFileSync(stateFile1a, "utf8");
      assert.ok(state1aText.includes("AGENT_CTX_MAIN_COMPACT_TOKENS=380000"));
      assert.ok(state1aText.includes("AGENT_CTX_MAIN_HANDOFF_TOKENS=300000"));
    } finally {
      cleanup1a();
    }

    // 类别 1b：仅 STATE_FILE 为目录故障（mock launchctl 所有 setenv 均返回 0 成功）；影响范围：状态目录故障隔离。
    const envFile1b = path.join(root, "thresholds-1b.env");
    fsSync.writeFileSync(envFile1b, makeData03Content(), "utf8");
    const stateDirAsFile = path.join(root, "state-as-dir-1b");
    fsSync.mkdirSync(stateDirAsFile);
    const mockStore1b = path.join(root, "mock-store-1b.env");
    const mockLaunchctl1b = path.join(root, "mock-launchctl-1b");
    // 构造全成功的隔离 mock launchctl，使 STATE_FILE 目录故障成为唯一故障源；影响范围：mockLaunchctl1b。
    fsSync.writeFileSync(
      mockLaunchctl1b,
      [
        "#!/bin/sh",
        'if [ "$1" = "getenv" ]; then exit 0; fi',
        'if [ "$1" = "setenv" ]; then',
        `  printf '%s=%s\\n' "$2" "$3" >> "${mockStore1b}"`,
        "  exit 0",
        "fi",
        "exit 2",
      ].join("\n") + "\n",
      "utf8",
    );
    fsSync.chmodSync(mockLaunchctl1b, 0o755);

    const envObj1b: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", HOME: root };
    const mockServer1b = createRpcTestServer(DEFAULT_SETTINGS);
    const cleanup1b = (contributeServer as unknown as (s: unknown, o: unknown) => () => void)(
      mockServer1b.server,
      {
        store,
        logger: mockServer1b.logger,
        env: envObj1b,
        thresholdEnvFile: envFile1b,
        applyScriptPath: "/Users/didi/.agents/scripts/apply-context-thresholds-env.sh",
        syncStateFilePath: stateDirAsFile,
        launchctlBin: mockLaunchctl1b,
      },
    );
    try {
      // 触发主分组阈值保存 RPC，模拟 STATE_FILE 为目录导致同步脚本 exit 1 降级；影响范围：resStateDirFail。
      const resStateDirFail = await mockServer1b.invokeRpc<{
        ok: true;
        launchctlSynced: boolean;
        launchctlWarning?: string;
      }>(saveThresholdGroupRpc.name, { group: "main", handoffTokens: 330_000, compactTokens: 380_000 });
      // 断言 .env 回写与 Daemon 进程更新主流程仍然成功；影响范围：resStateDirFail.ok。
      assert.equal(resStateDirFail.ok, true);
      // 断言因状态文件落盘失败导致 launchctlSynced 降级为 false；影响范围：launchctlSynced。
      assert.equal(resStateDirFail.launchctlSynced, false);
      // 断言返回包含 exit 1 的脱敏降级告警文案；影响范围：launchctlWarning。
      assert.ok(resStateDirFail.launchctlWarning && /exit 1/.test(resStateDirFail.launchctlWarning));
      // 断言目录保持为空（未被 mv -f 静默移入临时文件）；影响范围：目录防护。
      assert.deepEqual(fsSync.readdirSync(stateDirAsFile), []);
      // 断言父目录下无残留 .tmp.* 临时状态文件；影响范围：失败零残留。
      assert.equal(fsSync.readdirSync(root).filter((f) => f.startsWith("state-as-dir-1b.tmp.")).length, 0);
      // 读取 mock launchd 存储文本以核对同步结果；影响范围：store1bText。
      const store1bText = fsSync.readFileSync(mockStore1b, "utf8");
      // 断言 mock launchd 中主 Handoff 键已同步写入 330000；影响范围：MH 同步。
      assert.ok(store1bText.includes("AGENT_CTX_MAIN_HANDOFF_TOKENS=330000"));
      // 断言 mock launchd 中主 /compact 键已同步写入 380000；影响范围：MC 同步。
      assert.ok(store1bText.includes("AGENT_CTX_MAIN_COMPACT_TOKENS=380000"));
    } finally {
      // 执行测试夹具清理回调释放临时目录与挂载资源；影响范围：测试隔离。
      cleanup1b();
    }

    // 类别 2a：真实默认 execFile 超时强杀回归（使用阻塞 sleep 脚本触发真实 5000ms ETIMEDOUT）；影响范围：真实超时强杀。
    const hangScript = path.join(root, "hang-timeout.sh");
    // 使用 exec 直接替换进程为 sleep，确保父进程超时发 SIGTERM 时零孤儿进程残留；影响范围：hangScript。
    fsSync.writeFileSync(hangScript, "#!/bin/sh\nexec /bin/sleep 30\n", "utf8");
    fsSync.chmodSync(hangScript, 0o755);
    const realTimeoutRes = await syncLaunchctlKeys(
      ["AGENT_CTX_MAIN_HANDOFF_TOKENS", "AGENT_CTX_MAIN_COMPACT_TOKENS"],
      {
        resolvedEnvFilePath: envFile1a,
        applyScriptPath: hangScript,
        baseEnv: { PATH: "/usr/bin:/bin", HOME: root },
      },
    );
    // 断言真实超时触发降级分支且告警精确收敛为 ETIMEDOUT；影响范围：realTimeoutRes。
    assert.equal(realTimeoutRes.synced, false);
    if (!realTimeoutRes.synced) {
      assert.match(realTimeoutRes.warning, /ETIMEDOUT/);
    }

    // 类别 2b：RPC 层超时强杀降级校验（killed=true, signal=SIGTERM）-> 返回 ok=true, launchctlSynced=false 并脱敏 SECRET_TIMEOUT_DETAIL；影响范围：RPC 超时降级。
    const envObj2: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", HOME: root };
    const mockServer2 = createRpcTestServer(DEFAULT_SETTINGS);
    const cleanup2 = (contributeServer as unknown as (s: unknown, o: unknown) => () => void)(
      mockServer2.server,
      {
        store,
        logger: mockServer2.logger,
        env: envObj2,
        thresholdEnvFile: envFile1a,
        runSyncCommand: async () => {
          // 模拟 execFile 超时被 SIGTERM 强杀时抛出的含敏感详情 Error；影响范围：timeoutErr。
          const timeoutErr = Object.assign(new Error("Command timed out: SECRET_TIMEOUT_DETAIL"), {
            killed: true,
            signal: "SIGTERM",
            code: null,
          });
          throw timeoutErr;
        },
      },
    );
    try {
      const resTimeout = await mockServer2.invokeRpc<{
        ok: true;
        launchctlSynced: boolean;
        launchctlWarning?: string;
        snapshot: { sub: { handoffTokens: number; compactTokens: number } };
      }>(saveThresholdGroupRpc.name, { group: "sub", handoffTokens: 270_000, compactTokens: 320_000 });
      // 断言 RPC 降级成功且告警含 ETIMEDOUT、绝不含敏感错误消息；影响范围：resTimeout。
      assert.equal(resTimeout.ok, true);
      assert.equal(resTimeout.launchctlSynced, false);
      assert.ok(resTimeout.launchctlWarning && /ETIMEDOUT/.test(resTimeout.launchctlWarning));
      assert.doesNotMatch(resTimeout.launchctlWarning ?? "", /SECRET_TIMEOUT_DETAIL/);
      assert.equal(resTimeout.snapshot.sub.handoffTokens, 270_000);
      assert.equal(envObj2.AGENT_CTX_SUB_HANDOFF_TOKENS, "270000");
    } finally {
      cleanup2();
    }
  });

  // 覆盖 CR R1 P1-S3：强制键在 .env 中缺失、非法或文件缺失时，真实脚本必须 exit 1 且 RPC 返回 launchctlSynced=false 与 warning，有效键照常同步且缺失键保留旧状态；影响范围：apply-context-thresholds-env.sh 与 syncLaunchctlKeys。
  it("CR R1 P1-S3: reports launchctlSynced=false when forced key is missing or invalid in .env while keeping valid sync and old state", async () => {
    // 准备独立临时根目录、mock launchctl 与状态文件；影响范围：测试隔离。
    const root = await makeTempDir();
    const store = await makeTempStore();
    const envFile = path.join(root, "partial.env");
    const stateFile = path.join(root, "last-synced.env");
    const mockStore = path.join(root, "mock-launchd-store.env");
    const mockLaunchctl = path.join(root, "mock-launchctl");
    // 构造全成功隔离 mock launchctl（内置隔离存储路径以避免被白名单剥离环境变量），绝不触碰真实 /bin/launchctl；影响范围：mockLaunchctl。
    fsSync.writeFileSync(
      mockLaunchctl,
      [
        "#!/bin/sh",
        `MOCK_STORE="${mockStore}"`,
        'if [ "$1" = "getenv" ]; then',
        '  if [ -f "$MOCK_STORE" ]; then',
        '    val=""',
        '    while IFS= read -r line || [ -n "$line" ]; do',
        '      case "$line" in "$2="*) val="${line#*=}" ;; esac',
        '    done < "$MOCK_STORE"',
        '    if [ -n "$val" ]; then printf "%s\\n" "$val"; fi',
        "  fi",
        "  exit 0",
        "fi",
        'if [ "$1" = "setenv" ]; then',
        '  tmp="${MOCK_STORE}.tmp.$$"',
        '  : > "$tmp"',
        '  if [ -f "$MOCK_STORE" ]; then',
        '    while IFS= read -r line || [ -n "$line" ]; do',
        '      case "$line" in ""|"$2="*) continue ;; *) printf "%s\\n" "$line" >> "$tmp" ;; esac',
        '    done < "$MOCK_STORE"',
        "  fi",
        '  printf "%s=%s\\n" "$2" "$3" >> "$tmp"',
        '  /bin/mv -f "$tmp" "$MOCK_STORE"',
        "  exit 0",
        "fi",
        "exit 2",
      ].join("\n") + "\n",
      "utf8",
    );
    fsSync.chmodSync(mockLaunchctl, 0o755);

    // 1) .env 仅含 MC=380000（缺失 MH），直接通过 syncLaunchctlKeys 调用真实脚本传两强制键；影响范围：部分缺失直测。
    fsSync.writeFileSync(envFile, "AGENT_CTX_MAIN_COMPACT_TOKENS=380000\n", "utf8");
    fsSync.writeFileSync(
      stateFile,
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=300000\nAGENT_CTX_MAIN_COMPACT_TOKENS=350000\n",
      "utf8",
    );
    fsSync.writeFileSync(
      mockStore,
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=420000\nAGENT_CTX_MAIN_COMPACT_TOKENS=440000\n",
      "utf8",
    );
    const partialRes = await syncLaunchctlKeys(
      ["AGENT_CTX_MAIN_HANDOFF_TOKENS", "AGENT_CTX_MAIN_COMPACT_TOKENS"],
      {
        resolvedEnvFilePath: envFile,
        applyScriptPath: "/Users/didi/.agents/scripts/apply-context-thresholds-env.sh",
        syncStateFilePath: stateFile,
        launchctlBin: mockLaunchctl,
        baseEnv: { PATH: "/usr/bin:/bin", HOME: root },
      },
    );
    // 断言强制键 MH 缺失时脚本退出 1 且 syncLaunchctlKeys 准确回报 synced=false 与 exit 1 告警；影响范围：partialRes。
    assert.equal(partialRes.synced, false);
    if (!partialRes.synced) {
      assert.match(partialRes.warning, /exit 1/);
    }
    // 断言有效强制键 MC 照常写入 mock launchd 与 stateFile（绝不短路），缺失键 MH 在两者中均保留旧值；影响范围：mockStore、stateFile。
    const partialStoreText = fsSync.readFileSync(mockStore, "utf8");
    assert.ok(partialStoreText.includes("AGENT_CTX_MAIN_COMPACT_TOKENS=380000"));
    assert.ok(partialStoreText.includes("AGENT_CTX_MAIN_HANDOFF_TOKENS=420000"));
    const partialStateText = fsSync.readFileSync(stateFile, "utf8");
    assert.ok(partialStateText.includes("AGENT_CTX_MAIN_COMPACT_TOKENS=380000"));
    assert.ok(partialStateText.includes("AGENT_CTX_MAIN_HANDOFF_TOKENS=300000"));

    // 2) 通过 saveThresholdGroupRpc 模拟写盘后到子脚本读盘前 .env 被外部删掉 MH 或改写为非法值的窗口，验证 RPC 返回 ok=true, launchctlSynced=false 与 warning；影响范围：RPC 级 P1-S3 核验。
    const rpcEnvFile = path.join(root, "rpc-partial.env");
    fsSync.writeFileSync(rpcEnvFile, makeData03Content(), "utf8");
    fsSync.writeFileSync(
      stateFile,
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=300000\nAGENT_CTX_MAIN_COMPACT_TOKENS=350000\n",
      "utf8",
    );
    fsSync.writeFileSync(
      mockStore,
      "AGENT_CTX_MAIN_HANDOFF_TOKENS=420000\nAGENT_CTX_MAIN_COMPACT_TOKENS=440000\n",
      "utf8",
    );
    const rpcEnvObj: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", HOME: root };
    const rpcServer = createRpcTestServer(DEFAULT_SETTINGS);
    const cleanupRpc = (contributeServer as unknown as (s: unknown, o: unknown) => () => void)(
      rpcServer.server,
      {
        store,
        logger: rpcServer.logger,
        env: rpcEnvObj,
        thresholdEnvFile: rpcEnvFile,
        applyScriptPath: "/Users/didi/.agents/scripts/apply-context-thresholds-env.sh",
        syncStateFilePath: stateFile,
        launchctlBin: mockLaunchctl,
        runSyncCommand: async (opts: RunSyncCommandOptions) => {
          // 模拟写盘后、脚本读盘前外部进程将 MH 篡改为非法值并保留合法 MC=380000；影响范围：rpcEnvFile。
          fsSync.writeFileSync(
            rpcEnvFile,
            'AGENT_CTX_MAIN_HANDOFF_TOKENS="oops"\nAGENT_CTX_MAIN_COMPACT_TOKENS=380000\n',
            "utf8",
          );
          // 交由真实 /bin/sh 执行真实同步脚本（数组传参、绝不触碰 /bin/launchctl）；影响范围：真实脚本退出码。
          await new Promise<void>((resolve, reject) => {
            execFile(opts.scriptPath, opts.args, { env: opts.env, timeout: opts.timeoutMs }, (err) => {
              if (err) {
                reject(err);
                return;
              }
              resolve();
            });
          });
        },
      },
    );
    try {
      const rpcRes = await rpcServer.invokeRpc<{
        ok: true;
        launchctlSynced: boolean;
        launchctlWarning?: string;
      }>(saveThresholdGroupRpc.name, { group: "main", handoffTokens: 330_000, compactTokens: 380_000 });
      // 断言 RPC 主体成功且准确透传脚本 exit 1 降级告警；影响范围：rpcRes。
      assert.equal(rpcRes.ok, true);
      assert.equal(rpcRes.launchctlSynced, false);
      assert.ok(rpcRes.launchctlWarning && /exit 1/.test(rpcRes.launchctlWarning));
      // 断言 MC 成功同步到 mock launchd 与 stateFile，而非法键 MH 保留 stateFile 旧记录 300000；影响范围：部分同步状态。
      assert.ok(fsSync.readFileSync(mockStore, "utf8").includes("AGENT_CTX_MAIN_COMPACT_TOKENS=380000"));
      assert.ok(fsSync.readFileSync(stateFile, "utf8").includes("AGENT_CTX_MAIN_COMPACT_TOKENS=380000"));
      assert.ok(fsSync.readFileSync(stateFile, "utf8").includes("AGENT_CTX_MAIN_HANDOFF_TOKENS=300000"));
    } finally {
      cleanupRpc();
    }

    // 3) .env 文件缺失对照：强制模式通过 syncLaunchctlKeys 返回 synced=false(exit 1)，无参模式直接执行脚本仍保持 fail-open exit 0；影响范围：缺失文件双模式。
    const absentEnv = path.join(root, "does-not-exist.env");
    const missingForceRes = await syncLaunchctlKeys(["AGENT_CTX_MAIN_HANDOFF_TOKENS"], {
      resolvedEnvFilePath: absentEnv,
      applyScriptPath: "/Users/didi/.agents/scripts/apply-context-thresholds-env.sh",
      syncStateFilePath: stateFile,
      launchctlBin: mockLaunchctl,
      baseEnv: { PATH: "/usr/bin:/bin", HOME: root },
    });
    assert.equal(missingForceRes.synced, false);
    if (!missingForceRes.synced) {
      assert.match(missingForceRes.warning, /exit 1/);
    }
    // 确认无参模式面对缺失文件依然 exit 0（LaunchAgent fail-open）；影响范围：无参兼容。
    execFileSync("/bin/sh", ["/Users/didi/.agents/scripts/apply-context-thresholds-env.sh"], {
      env: {
        PATH: "/usr/bin:/bin",
        HOME: root,
        AGENT_CTX_ENV_FILE: absentEnv,
        AGENT_CTX_SYNC_STATE_FILE: stateFile,
        AGENT_CTX_LAUNCHCTL_BIN: mockLaunchctl,
      },
    });
  });

  // 覆盖 TC-CHTS-27：进程内串行互斥队列 A→B→C 严格保序，且 A 抛错/写失败/warning 后队尾自动恢复不阻塞后续 B、C；业务背景：AC-7 服务端串行化；影响范围：index.server.ts envSyncQueue。
  it("TC-CHTS-27: serializes concurrent saves A->B->C via envSyncQueue and recovers queue tail after errors or warnings", async () => {
    const store = await makeTempStore();
    const envFile = await writeTempEnvFile(makeData03Content());
    const envObj: NodeJS.ProcessEnv = {};
    const events: string[] = [];

    let releaseA!: () => void;
    let enteredA!: () => void;
    const aEntered = new Promise<void>((resolve) => {
      enteredA = resolve;
    });
    const aGate = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let syncStep = 0;

    const mockServer = createRpcTestServer(DEFAULT_SETTINGS);
    const cleanup = (contributeServer as unknown as (s: unknown, o: unknown) => () => void)(
      mockServer.server,
      {
        store,
        logger: mockServer.logger,
        env: envObj,
        thresholdEnvFile: envFile,
        runSyncCommand: async (opts: RunSyncCommandOptions) => {
          syncStep += 1;
          const label = syncStep === 1 ? "A" : syncStep === 2 ? "B" : "C";
          events.push(`start:${label}:${opts.args[1]}`);
          if (syncStep === 1) {
            enteredA();
            await aGate;
          }
          events.push(`end:${label}`);
        },
      },
    );

    try {
      // 1) 并发派发 A(main 330/380)、B(main 340/390)、C(sub 270/320)，阻塞 A 时 B/C 零执行；影响范围：串行保序。
      const pA = mockServer.invokeRpc<{ ok: true; snapshot: { main: { handoffTokens: number } } }>(
        saveThresholdGroupRpc.name,
        { group: "main", handoffTokens: 330_000, compactTokens: 380_000 },
      );
      await aEntered;
      const pB = mockServer.invokeRpc<{ ok: true; snapshot: { main: { handoffTokens: number } } }>(
        saveThresholdGroupRpc.name,
        { group: "main", handoffTokens: 340_000, compactTokens: 390_000 },
      );
      const pC = mockServer.invokeRpc<{ ok: true; snapshot: { main: { handoffTokens: number }; sub: { handoffTokens: number } } }>(
        saveThresholdGroupRpc.name,
        { group: "sub", handoffTokens: 270_000, compactTokens: 320_000 },
      );
      // 等待微任务让 B/C 排队，确认两者在 A 释放前均未进入执行；影响范围：互斥屏障断言。
      await new Promise((resolve) => setTimeout(resolve, 15));
      assert.deepEqual(events, ["start:A:AGENT_CTX_MAIN_HANDOFF_TOKENS,AGENT_CTX_MAIN_COMPACT_TOKENS"]);
      assert.equal(envObj.AGENT_CTX_MAIN_HANDOFF_TOKENS, "330000");
      assert.equal(envObj.AGENT_CTX_SUB_HANDOFF_TOKENS, undefined);

      releaseA();
      const [resA, resB, resC] = await Promise.all([pA, pB, pC]);
      assert.equal(resA.snapshot.main.handoffTokens, 330_000);
      assert.equal(resB.snapshot.main.handoffTokens, 340_000);
      assert.equal(resC.snapshot.main.handoffTokens, 340_000);
      assert.equal(resC.snapshot.sub.handoffTokens, 270_000);
      assert.deepEqual(events, [
        "start:A:AGENT_CTX_MAIN_HANDOFF_TOKENS,AGENT_CTX_MAIN_COMPACT_TOKENS",
        "end:A",
        "start:B:AGENT_CTX_MAIN_HANDOFF_TOKENS,AGENT_CTX_MAIN_COMPACT_TOKENS",
        "end:B",
        "start:C:AGENT_CTX_SUB_HANDOFF_TOKENS,AGENT_CTX_SUB_COMPACT_TOKENS",
        "end:C",
      ]);
      const finalFile = parseThresholdEnvFileContent(fsSync.readFileSync(envFile, "utf8"));
      assert.equal(finalFile.AGENT_CTX_MAIN_HANDOFF_TOKENS, "340000");
      assert.equal(finalFile.AGENT_CTX_MAIN_COMPACT_TOKENS, "390000");
      assert.equal(finalFile.AGENT_CTX_SUB_HANDOFF_TOKENS, "270000");
      assert.equal(finalFile.AGENT_CTX_SUB_COMPACT_TOKENS, "320000");
    } finally {
      cleanup();
    }

    // 2) 队列异常恢复验证：首次 A 触发同步 warning（exit 1）以及另起一次 A 触发未捕获异常，后续 B/C 均正常串行完成；影响范围：envSyncQueue 异常自愈。
    let failFirstSync = true;
    const recoveryEnv: NodeJS.ProcessEnv = {};
    const recoveryServer = createRpcTestServer(DEFAULT_SETTINGS);
    let readCall = 0;
    const origRegisterSettings = recoveryServer.server.registerSettings;
    recoveryServer.server.registerSettings = () => {
      const base = origRegisterSettings();
      return {
        ...base,
        read: async () => {
          readCall += 1;
          return base.read();
        },
      };
    };
    const cleanup2 = (contributeServer as unknown as (s: unknown, o: unknown) => () => void)(
      recoveryServer.server,
      {
        store,
        logger: recoveryServer.logger,
        env: recoveryEnv,
        thresholdEnvFile: envFile,
        runSyncCommand: async () => {
          if (failFirstSync) {
            failFirstSync = false;
            throw Object.assign(new Error("first warning"), { code: 1 });
          }
        },
      },
    );
    try {
      const r1 = await recoveryServer.invokeRpc<{ ok: true; launchctlSynced: boolean }>(
        saveThresholdGroupRpc.name,
        { group: "main", handoffTokens: 335_000, compactTokens: 385_000 },
      );
      assert.equal(r1.ok, true);
      assert.equal(r1.launchctlSynced, false);

      // 触发一次非法校验（env-file 或 validation）后再并发 B、C，确认队列畅通无死锁；影响范围：队列恢复验证。
      const rBad = await recoveryServer.invokeRpc<{ ok: false; stage: string }>(
        saveThresholdGroupRpc.name,
        { group: "main", handoffTokens: 400_000, compactTokens: 350_000 },
      );
      assert.equal(rBad.ok, false);
      assert.equal(rBad.stage, "validation");

      const [rB, rC] = await Promise.all([
        recoveryServer.invokeRpc<{ ok: true; launchctlSynced: boolean; snapshot: { main: { handoffTokens: number } } }>(
          saveThresholdGroupRpc.name,
          { group: "main", handoffTokens: 345_000, compactTokens: 395_000 },
        ),
        recoveryServer.invokeRpc<{ ok: true; launchctlSynced: boolean; snapshot: { sub: { handoffTokens: number } } }>(
          saveThresholdGroupRpc.name,
          { group: "sub", handoffTokens: 275_000, compactTokens: 325_000 },
        ),
      ]);
      assert.equal(rB.ok, true);
      assert.equal(rB.launchctlSynced, true);
      assert.equal(rB.snapshot.main.handoffTokens, 345_000);
      assert.equal(rC.ok, true);
      assert.equal(rC.launchctlSynced, true);
      assert.equal(rC.snapshot.sub.handoffTokens, 275_000);
      assert.ok(readCall >= 1);
    } finally {
      cleanup2();
    }

    // 3) 队列未捕获异常自愈验证：通过代理 env 在首次写入时抛错令任务 A 真正 reject，断言 envSyncQueue 队尾自动恢复且后续 B、C 正常完成；业务背景：显式锁定 run.then(() => undefined, () => undefined) 语义；影响范围：envSyncQueue。
    let shouldThrowOnEnvSet = true;
    const backingEnv: NodeJS.ProcessEnv = {};
    const throwingEnv = new Proxy(backingEnv, {
      set(target, prop, value) {
        if (shouldThrowOnEnvSet && prop === "AGENT_CTX_MAIN_HANDOFF_TOKENS") {
          shouldThrowOnEnvSet = false;
          throw new Error("simulated unexpected queue crash");
        }
        target[prop as string] = value;
        return true;
      },
    });
    const crashServer = createRpcTestServer(DEFAULT_SETTINGS);
    const cleanup3 = (contributeServer as unknown as (s: unknown, o: unknown) => () => void)(
      crashServer.server,
      {
        store,
        logger: crashServer.logger,
        env: throwingEnv,
        thresholdEnvFile: envFile,
        runSyncCommand: async () => undefined,
      },
    );
    try {
      const pCrashA = crashServer.invokeRpc(saveThresholdGroupRpc.name, {
        group: "main",
        handoffTokens: 331_000,
        compactTokens: 381_000,
      });
      const pRecoverB = crashServer.invokeRpc<{ ok: true; snapshot: { main: { handoffTokens: number } } }>(
        saveThresholdGroupRpc.name,
        { group: "main", handoffTokens: 342_000, compactTokens: 392_000 },
      );
      const pRecoverC = crashServer.invokeRpc<{ ok: true; snapshot: { sub: { handoffTokens: number } } }>(
        saveThresholdGroupRpc.name,
        { group: "sub", handoffTokens: 272_000, compactTokens: 322_000 },
      );
      await assert.rejects(() => pCrashA, /simulated unexpected queue crash/);
      const [recB, recC] = await Promise.all([pRecoverB, pRecoverC]);
      assert.equal(recB.ok, true);
      assert.equal(recB.snapshot.main.handoffTokens, 342_000);
      assert.equal(recC.ok, true);
      assert.equal(recC.snapshot.sub.handoffTokens, 272_000);
    } finally {
      cleanup3();
    }
  });
});
