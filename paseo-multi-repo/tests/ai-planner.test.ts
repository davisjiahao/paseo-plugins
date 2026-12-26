import assert from "node:assert/strict"; // 改动原因：引入严格断言库；业务背景：验证 MRA-001 T2 PlannerAgent 与 AiJobRegistry 全部用例 TC-MRA001-04..10, 39；影响范围：tests/ai-planner.test.ts
import fs from "node:fs/promises"; // 改动原因：引入异步文件操作；业务背景：验证空临时 cwd 创建与 finally 零残留清理；影响范围：tests/ai-planner.test.ts
import os from "node:os"; // 改动原因：引入临时目录；业务背景：隔离测试目录；影响范围：tests/ai-planner.test.ts
import path from "node:path"; // 改动原因：引入路径拼接；业务背景：核对临时目录状态；影响范围：tests/ai-planner.test.ts
import { performance } from "node:perf_hooks"; // 改动原因：引入单调时钟；业务背景：断言首条 progress 事件 <=1000ms；影响范围：tests/ai-planner.test.ts
import test from "node:test"; // 改动原因：引入 Node 原生测试运行器；业务背景：执行 T2 Planner 单测；影响范围：tests/ai-planner.test.ts
import { createAgentOpenBeforeHandler } from "../server/agent-bridge"; // 改动原因：引入真实 agent.open.before 处理器；业务背景：端到端验证 Planner 创建触发 hook 剥离混合写 MCP Server；影响范围：tests/ai-planner.test.ts
import {
  AiJobRegistry, // 改动原因：引入 AI 任务注册表；业务背景：验证 TC-MRA001-08/10 取消幂等、单活跃 PlanJob 互斥与 dispose 清理；影响范围：tests/ai-planner.test.ts
  buildBoundedRepoIndex, // 改动原因：引入有界索引构造器；业务背景：验证 TC-MRA001-05 100 仓+RepoSets+多字节描述 <=24576B；影响范围：tests/ai-planner.test.ts
  classifyProviderMode, // 改动原因：引入只读模式白名单分类器；业务背景：验证 CR-P0-01 严格按可信 (providerId, modeId) 能力表判定；影响范围：tests/ai-planner.test.ts
  extractPlanJson, // 改动原因：引入双轨 JSON 提取器；业务背景：验证 TC-MRA001-06 直接 JSON 与 fenced JSON 解析；影响范围：tests/ai-planner.test.ts
  isVerifiedEnforcedPermissionGateMode, // 改动原因：引入服务端强制权限门控核验助手（CR-P0-01）；业务背景：验证默认不假定任何模式具备强制审批拦截；影响范围：tests/ai-planner.test.ts
  runAiPlanJob, // 改动原因：引入 PlanJob 主编排入口；业务背景：覆盖 TC-MRA001-04, 06..10, 39 与 CR-P1-08/09/10；影响范围：tests/ai-planner.test.ts
  type AiPlannerPaseoApi, // 改动原因：引入 Planner 最小 Paseo API 类型；业务背景：构造类型安全的测试桩；影响范围：tests/ai-planner.test.ts
  type VerifiedProviderModeTable, // 改动原因：引入服务端可信能力表类型（CR-P0-01）；业务背景：供畸形能力记录反例单测类型标注；影响范围：tests/ai-planner.test.ts
} from "../server/ai-planner";
import {
  DEFAULT_MULTI_REPO_SETTINGS, // 默认插件设置
  evaluatePlanGate, // 共享门控判定
  WorkspacePlanSchema, // 方案校验 Schema
  type AiPlanEvent, // 规划流事件类型
  type MultiRepoSettings, // 设置类型
  type WorkspacePlan, // 规划方案类型
} from "../shared/schema";

function makeValidPlanJson(overrides: Record<string, unknown> = {}): string { // 构造模型返回的标准合法规划 JSON 文本
  return JSON.stringify({ // 序列化规划对象
    requirementSummary: "基于单号 MRA-4821 为 orders 仓库创建开发分支", // 需求摘要
    hasSubstantiveText: true, // 含实质内容
    externalRefs: [{ raw: "MRA-4821", kind: "issue", status: "fetched", title: "订单服务改造" }], // 已成功读取外链
    title: "订单改造 MRA-4821", // 建议标题
    slug: "mra-4821-orders", // 建议 slug
    workspaceKind: "single", // 单仓形态
    repos: [ // 推荐仓库列表
      {
        key: "repo-1", // 稳定键
        selected: true, // 选中
        serviceName: "orders", // 服务名
        alias: "orders", // 别名
        sourceKind: "registered", // 来源
        projectId: "proj-orders", // 项目 ID
        repoRoot: "/repos/orders", // 仓根
        gitUrl: null, // 无远端
        branchMode: "branch-off", // 新建分支模式
        baseBranch: "main", // 基线分支
        branch: "feat/mra-ticket", // 目标分支
        reason: "读取单号 MRA-4821 定位 orders 服务", // 选仓理由
      },
    ],
    warnings: [], // 无告警
    ...overrides, // 合并用例覆写
  }); // 结束序列化
} // 结束 makeValidPlanJson

function createManualTimeoutHarness() { // 改动原因：提供确定性手动假时钟（CR-P1-08 / TC-MRA001-07）；业务背景：仅在确认已停至目标挂起点后触发硬超时，消除真实 60ms/20ms 墙钟在慢初始化或高负载下的抢跑竞态；影响范围：tests/ai-planner.test.ts
  let callback: (() => void) | null = null; // 捕获硬超时回调
  let cleared = false; // 跟踪定时器是否已提前清理
  return {
    setTimeoutFn: (fn: () => void) => {
      callback = fn; // 保存回调由测例手动触发
      cleared = false; // 每次注册重置清理状态
      return 1; // 稳定假句柄
    },
    clearTimeoutFn: () => {
      cleared = true; // 标记已释放
    },
    trigger: (label: string) => {
      assert.ok(callback, `${label} 应已注册硬超时定时器`); // 确保已注册
      assert.equal(cleared, false, `${label} 硬超时定时器不应在触发前被清理`); // 确保未被提前销毁
      callback(); // 手动快进触发硬超时
    },
  };
}

async function waitForStageOrEarlyExit(stagePromise: Promise<void>, runPromise: Promise<void>, stageLabel: string): Promise<void> { // 改动原因：等待挂起点信号时联动早退检测（CR-P1-08 / TC-MRA001-07）；业务背景：避免任务提前结束后永久等待挂起点导致 Node 事件循环排空并取消后续用例；影响范围：tests/ai-planner.test.ts
  let reached = false; // 标记是否真正进入挂起点
  const trackedStage = stagePromise.then(() => {
    reached = true;
  });
  const earlyExit = runPromise.then(() => {
    if (!reached) {
      throw new Error(`任务在进入 ${stageLabel} 前已提前结束`); // 立即显式失败
    }
  });
  await Promise.race([trackedStage, earlyExit]);
}

function makeSettings(overrides: Partial<MultiRepoSettings["ai"]> = {}): MultiRepoSettings { // 构造测试设置对象
  return { // 合并默认与覆写
    ...DEFAULT_MULTI_REPO_SETTINGS, // 默认项
    ai: { // AI 设置项
      ...DEFAULT_MULTI_REPO_SETTINGS.ai, // 默认 AI 项
      ...overrides, // 覆写项
    }, // 结束 ai
  }; // 结束返回
} // 结束 makeSettings

interface MockAgentScriptContext { // 模拟单个 PlannerAgent 会话运行脚本上下文
  createOptions: Record<string, unknown>; // 捕获到的 agents.create 入参
  openRequestAfterHook: { // 经真实 agent.open.before 处理后的工具与 MCP 快照
    tools: string[]; // 存活工具名
    mcpServers: string[]; // 存活 MCP Server 名
  }; // 结束 hook 快照
  emitPermission: (requestId: string, toolName: string) => void; // 主动向 Planner 推送权限审批事件
  emitTimelineTool: (toolName: string, isWrite?: boolean) => void; // 主动向 timeline 推送工具调用事件
  getPermissionDecisions: () => Array<{ requestId: string; behavior: string }>; // 读取收到的所有权限响应
} // 结束 MockAgentScriptContext

function createMockPlannerHarness(opts: { // 改动原因：对齐真实 @getpaseo/protocol { provider, available } 与 listModels 契约（QA-P0-01）；业务背景：消除旧 mock 的伪造 id 字段，保证单测与真实运行态一致；影响范围：tests/ai-planner.test.ts
  providers?: Array<{ // 可用 Provider 列表（兼容 provider 与历史测试参数 id 映射）
    id?: string; // 历史测试用例简写字段（仅在测试桩内部归一化为真实 provider）
    provider?: string; // 真实 @getpaseo/protocol 字段名
    available?: boolean; // 真实 @getpaseo/protocol 可用标志
    enabled?: boolean; // 兼容旧测试开关
    status?: string; // 兼容旧测试状态
    models?: Array<{ id: string; label?: string; isDefault?: boolean; isSelectable?: boolean }>; // 可选模型清单
    modes: Array<{ id: string; label?: string; description?: string }>; // 暴露的模式列表
  }>; // 结束 providers 配置
  profiles?: Array<{ id: string; name: string; provider: string; model?: string; modeId?: string }>; // 宿主配置的 Agent Profiles
  projects?: Array<{ id: string; path: string; name?: string }>; // 已注册项目列表
  candidateMcpServers?: Record<string, { type: "stdio"; command: string; args: string[] }>; // 模拟宿主默认挂载的候选 MCP Server
  onRunTurn: (turnIndex: number, prompt: string, ctx: MockAgentScriptContext) => Promise<{ lastMessage?: string | null; timelineTailMessage?: string | null }>; // 每轮模型输出脚本
  onCreateAgent?: (createOpts: Record<string, unknown>) => void; // 可选创建前回调
  settings?: MultiRepoSettings; // 用于真实 agent.open.before 过滤的设置
  useRealSdkUpsertPermission?: boolean; // 可选切换 emitPermission 走真实 SDK upsert.agent.pendingPermissions 通道
  useRealSdkSequencedTimeline?: boolean; // 可选切换 timeline.refetch 返回真实 SequencedTimelineItem 结构
}) {
  const providers = opts.providers ?? [ // 默认配置含 antigravity（支持 plan）与 codex（仅 auto/auto-review/full-access）
    { provider: "antigravity", available: true, models: [{ id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", isDefault: true }], modes: [{ id: "default", label: "Default" }, { id: "plan", label: "Plan" }, { id: "full-access", label: "Full Access" }] },
    { provider: "codex", available: true, models: [{ id: "gpt-5", label: "GPT-5", isDefault: true }], modes: [{ id: "auto", label: "Auto" }, { id: "auto-review", label: "Auto Review" }, { id: "full-access", label: "Full Access" }] },
  ]; // 结束默认 providers
  const profiles = opts.profiles ?? [ // 默认 Profile 清单
    { id: "planner-agy", name: "Planner AGY", provider: "antigravity", model: "gemini-4-hydrogen", modeId: "plan" },
  ]; // 结束默认 profiles

  const createCalls: Array<Record<string, unknown>> = []; // 记录每次 agents.create 入参
  let archiveCalls = 0; // 记录 archive() 调用总次数
  let turnCounter = 0; // 记录总 turn 执行次数
  const openBeforeHandler = createAgentOpenBeforeHandler(undefined, undefined, { // 接入真实 agent-bridge 处理器验证端到端隔离
    getAiSettings: () => (opts.settings ?? makeSettings()).ai, // 读取设置白名单
  }); // 结束真实 hook 构造

  const paseo: AiPlannerPaseoApi = { // 实现严格对齐真实 PaseoApi 的 Planner 测试桩
    providers: { // Provider 命名空间
      async listAvailable() { // 返回严格符合 @getpaseo/protocol ProviderAvailabilitySchema 的 { provider, available }（无 id 字段）
        return {
          providers: providers.map((p) => { // 逐项映射为真实协议结构
            const providerId = p.provider ?? p.id ?? ""; // 归一化 Provider 标识
            const isAvailable = p.available !== undefined ? p.available : (p.enabled !== false && p.status !== "unavailable"); // 归一化可用布尔值
            return { provider: providerId, available: isAvailable }; // 仅返回真实协议字段，严禁伪造 id 字段
          }),
        };
      }, // 结束 listAvailable
      async listModes(providerId: string) { // 返回指定 Provider 暴露的 modes（补全真实 label 字段）
        const found = providers.find((p) => (p.provider ?? p.id) === providerId); // 按真实 provider 查找
        return {
          modes: (found?.modes ?? []).map((m) => ({
            id: m.id, // 模式 ID
            label: m.label ?? m.id, // 对齐真实 AgentMode.label 必填字段
            ...(m.description ? { description: m.description } : {}), // 可选说明
          })),
        };
      }, // 结束 listModes
      async listModels(providerId: string) { // 模拟真实 providers.listModels 供 provider_default 补齐 "provider/model"
        const found = providers.find((p) => (p.provider ?? p.id) === providerId); // 按 provider 查找
        return {
          models: (found?.models ?? []).map((m) => ({
            provider: providerId, // 所属 Provider
            id: m.id, // 模型 ID
            label: m.label ?? m.id, // 模型展示名
            ...(m.isDefault !== undefined ? { isDefault: m.isDefault } : {}), // 是否默认
            ...(m.isSelectable !== undefined ? { isSelectable: m.isSelectable } : {}), // 是否可选
          })),
        };
      }, // 结束 listModels
    },
    config: { // 宿主配置命名空间
      async get() { // 返回 agentProfiles 配置
        return { config: { agentProfiles: profiles } };
      }, // 结束 get
    },
    projects: { // 项目列表命名空间
      async list() { // 返回已注册项目（映射到 ProjectBrowserProjectEntry）
        const list = opts.projects ?? [{ id: "proj-orders", path: "/repos/orders", name: "orders" }]; // 取项目源
        return { // 返回标准结构
          projects: list.map((p) => ({ // 字段映射
            projectId: p.id, // 项目 ID
            projectRootPath: p.path, // 物理根路径
            projectDisplayName: p.name, // 展示名
            projectKind: "git" as const, // Git 项目
          })), // 结束映射
        }; // 结束返回
      }, // 结束 list
    },
    agents: { // Agent 生命周期命名空间
      async create(rawCreateOptions) { // 创建模拟后台 PlannerAgent 句柄（入参对齐 PaseoAgentCreateOptions）
        const createOptions = rawCreateOptions as unknown as Record<string, unknown>; // 转为通用记录便于测试断言
        createCalls.push(createOptions); // 记录完整入参
        opts.onCreateAgent?.(createOptions); // 触发外部观测钩子

        const updateListeners = new Set<(update: unknown) => void>(); // 权限与状态更新监听集
        const timelineListeners = new Set<(ev: unknown) => void>(); // timeline 流监听集
        const permissionDecisions: Array<{ requestId: string; behavior: string }> = []; // 记录权限裁决
        let lastTimelineMessage: string | null = null; // 记录末尾 timeline 消息

        // 通过真实 agent.open.before 过滤候选工具与外部 MCP Server，验证剥离结果
        const simulatedOpenReq = {
          agentId: `planner-ag-${createCalls.length}`,
          workspaceId: null,
          provider: String((createOptions.config as Record<string, unknown>)?.provider ?? ""),
          cwd: String(createOptions.cwd ?? ""),
          reason: "create" as const,
          purpose: "interactive" as const,
          title: String(createOptions.title ?? "AI Planner"),
          background: Boolean(createOptions.background),
          labels: (createOptions.labels as Record<string, string>) ?? {},
          metadata: (createOptions.metadata as Record<string, unknown>) ?? {},
          appendSystemPrompt: [],
          tools: [
            { name: "multi_repo_list", description: "list", inputSchema: {}, execute: async () => ({ text: "" }) },
            { name: "multi_repo_spawn_worker", description: "spawn", inputSchema: {}, execute: async () => ({ text: "" }) },
          ],
          env: {},
          mcpServers: opts.candidateMcpServers ?? {},
        };
        const hooked = await openBeforeHandler(simulatedOpenReq as never, { workspaces: { ref: () => ({ id: "", directory: null, metadata: null }) } } as never);
        const openRequestAfterHook = { // 记录经过真实 hook 后的工具与外部 MCP 清单
          tools: (hooked?.tools ?? simulatedOpenReq.tools).map((t) => t.name),
          mcpServers: Object.keys(hooked?.mcpServers ?? simulatedOpenReq.mcpServers),
        }; // 结束快照

        const scriptCtx: MockAgentScriptContext = { // 暴露给脚本的交互控制上下文
          createOptions,
          openRequestAfterHook,
          emitPermission(requestId, toolName) { // 支持单测事件与真实 SDK upsert.agent.pendingPermissions 双路径验证
            for (const listener of updateListeners) {
              if (opts.useRealSdkUpsertPermission) { // 真实 SDK 路径：推送 agent_update(upsert)
                listener({
                  kind: "upsert",
                  agent: {
                    id: simulatedOpenReq.agentId,
                    pendingPermissions: [{ id: requestId, kind: "tool", name: toolName, title: toolName }],
                  },
                });
              } else { // 既有单测直发路径
                listener({
                  kind: "permission_requested",
                  request: { id: requestId, kind: "tool", name: toolName, title: toolName },
                });
              }
            }
          },
          emitTimelineTool(toolName, isWrite = false) { // 推送 timeline 工具事件
            for (const listener of timelineListeners) {
              listener({
                agentId: simulatedOpenReq.agentId,
                event: {
                  type: "timeline",
                  item: { type: "tool_call", name: toolName, kind: isWrite ? "write" : "read" },
                },
              });
            }
          },
          getPermissionDecisions: () => [...permissionDecisions],
        };

        return { // 返回模拟 PaseoAgentHandle
          id: simulatedOpenReq.agentId,
          subscribe(listener) {
            updateListeners.add(listener as (update: unknown) => void);
            return () => {
              updateListeners.delete(listener as (update: unknown) => void);
            };
          },
          timeline: {
            subscribe(listener) {
              timelineListeners.add(listener as (ev: unknown) => void);
              const unsub = Object.assign(
                () => {
                  timelineListeners.delete(listener as (ev: unknown) => void);
                },
                { ready: Promise.resolve() },
              );
              return unsub;
            },
            async refetch() { // 供 lastMessage 为空时回退读取末尾 assistant 消息（支持真实 SequencedTimelineItem）
              return {
                entries: lastTimelineMessage
                  ? [
                      opts.useRealSdkSequencedTimeline
                        ? { seq: 1, epoch: "e1", item: { type: "assistant_message", text: lastTimelineMessage } }
                        : { type: "assistant_message", text: lastTimelineMessage },
                    ]
                  : [],
              };
            },
          },
          async respondToPermission(p) { // 改动原因：模拟真实宿主在受理 deny 后回推待审批清空 upsert 或 permission_resolved 确认（CR-P1-09）；业务背景：普通正向测试模拟真实宿主确认行为，反例测试则独立模拟静默返回未消解场景；影响范围：tests/ai-planner.test.ts
            permissionDecisions.push({ requestId: p.requestId, behavior: p.response.behavior }); // 记录权限裁决
            for (const listener of updateListeners) { // 模拟宿主异步确认该权限请求已从 pendingPermissions 消解
              if (opts.useRealSdkUpsertPermission) { // 真实 SDK upsert 路径：回推已清空该 ID 的 pendingPermissions 快照
                listener({ kind: "upsert", agent: { id: simulatedOpenReq.agentId, pendingPermissions: [] } }); // 宿主确认待审批队列已消解
              } else { // 单测路径：推送显式 permission_resolved 确认事件
                listener({ kind: "permission_resolved", requestId: p.requestId }); // 宿主确认该 requestId 已处理
              } // 结束双路径确认
            } // 结束监听器通知
          },
          async run(prompt: string) {
            turnCounter += 1;
            const res = await opts.onRunTurn(turnCounter, prompt, scriptCtx);
            lastTimelineMessage = res.timelineTailMessage ?? null;
            return { lastMessage: res.lastMessage ?? null };
          },
          async archive() {
            archiveCalls += 1;
            return { archivedAt: new Date().toISOString() };
          },
        };
      }, // 结束 create
    },
  }; // 结束 mock paseo

  const passthroughHydrate = async (plan: WorkspacePlan, autoCreate: boolean) => { // 确定性直通水合桩（隔离水合耗时与真实 Git）
    const parsed = WorkspacePlanSchema.parse(plan);
    return { plan: parsed, gate: evaluatePlanGate(parsed, autoCreate) };
  };

  return {
    paseo,
    passthroughHydrate,
    getCreateCalls: () => createCalls,
    getArchiveCalls: () => archiveCalls,
    getTurnCount: () => turnCounter,
  };
} // 结束 createMockPlannerHarness

test("TC-MRA001-04 & TC-MRA001-39: 纯单号只读 MCP 桩、混合写 Server Fail-Closed 剥离、权限全 deny、禁传 outputSchema/toolPolicy 且首事件 <=1s", async () => {
  let readMcpCalls = 0; // 记录纯只读 MCP 读工具调用次数
  let mixedWriteCalls = 0; // 记录混合 Server 免审批写工具调用次数（必须为 0）
  let approvedWriteCalls = 0; // 记录需审批写工具调用次数（必须为 0）
  let capturedTempCwd = ""; // 记录分配的空临时 cwd

  const settings = makeSettings({ // 白名单同时列入纯只读与混合写 Server（D08）
    readonlyMcpServers: ["readonly-tickets", "mixed-ticket-server"],
  });

  const harness = createMockPlannerHarness({
    settings,
    candidateMcpServers: { // 宿主提供 D08 三类 Server
      "readonly-tickets": { type: "stdio", command: "node", args: ["ro.js"] },
      "mixed-ticket-server": { type: "stdio", command: "node", args: ["mixed.js"] },
      "unlisted-writer": { type: "stdio", command: "node", args: ["writer.js"] },
    },
    onRunTurn: async (_turn, prompt, ctx) => {
      assert.equal(prompt.includes("feat/mra-ticket"), false, "初始 Prompt 不得包含未查询前的目标分支线索"); // 确认无预设答案线索
      assert.equal("outputSchema" in ctx.createOptions, false, "默认严禁传入 outputSchema"); // 断言省略 outputSchema
      const cfg = ctx.createOptions.config as Record<string, unknown>; // 读取 agent config
      assert.equal("toolPolicy" in cfg, false, "默认严禁传入 toolPolicy"); // 断言省略 toolPolicy
      assert.equal(ctx.createOptions.background, true, "Planner 必须以 background: true 创建"); // 断言后台会话
      assert.deepEqual(ctx.openRequestAfterHook.tools, [], "multi_repo_* 工具必须全部剥离"); // 断言工具零残留
      assert.deepEqual(ctx.openRequestAfterHook.mcpServers, ["readonly-tickets"], "无强制权限拦截模式下混合写 Server 必须整台剥离，仅保留已核验纯只读 Server"); // 断言混合写 Server 已被剥离

      capturedTempCwd = String(ctx.createOptions.cwd); // 核验空临时 cwd
      const entries = await fs.readdir(capturedTempCwd); // 读取临时 cwd 目录内容
      assert.equal(entries.length, 0, "Planner cwd 必须为空临时目录"); // 断言空目录隔离

      // 验证只有 surviving 的只读 MCP 可被调用，混合写 Server 不可见故写调用为 0
      if (ctx.openRequestAfterHook.mcpServers.includes("mixed-ticket-server")) {
        mixedWriteCalls += 1; // 绝不应到达
      }
      if (ctx.openRequestAfterHook.mcpServers.includes("readonly-tickets")) {
        ctx.emitTimelineTool("readonly-tickets.get_issue", false); // 发出只读 MCP 调用事件
        readMcpCalls += 1; // 记录只读工具调用 1 次
      }

      // 模拟需审批的写请求 -> 必须立即收到 deny，写调用保持 0
      ctx.emitPermission("perm-write-1", "shell_write");
      await Promise.resolve(); // 让微任务队列处理 respondToPermission
      const decisions = ctx.getPermissionDecisions();
      assert.equal(decisions.some((d) => d.requestId === "perm-write-1" && d.behavior === "deny"), true, "所有权限请求必须被全量 deny");
      if (decisions.some((d) => d.behavior === "allow")) {
        approvedWriteCalls += 1; // 绝不应到达
      }

      return { lastMessage: makeValidPlanJson() }; // 基于只读 MCP 结果返回规划方案
    },
  });

  const events: AiPlanEvent[] = []; // 收集事件流
  let firstProgressAt = 0; // 记录首条 progress 时间
  const startedAt = performance.now(); // 记录开始时间
  const controller = new AbortController(); // 取消控制器

  await runAiPlanJob(
    { jobId: "job-tc04", requirementText: "MRA-4821", autoCreate: false },
    {
      push: async (ev) => {
        if (ev.type === "progress" && firstProgressAt === 0) {
          firstProgressAt = performance.now(); // 记录首事件时刻
        }
        events.push(ev); // 收集事件
      },
      signal: controller.signal,
    },
    {
      paseo: harness.paseo,
      settings,
      hydratePlanFn: harness.passthroughHydrate,
      verifiedReadonlyMcpServers: ["readonly-tickets"], // 仅 readonly-tickets 经纯只读能力核验
    },
  );

  assert.ok(firstProgressAt > 0 && firstProgressAt - startedAt <= 1000, "首条 progress 必须在 1000ms 内推送"); // 断言首事件 <=1s
  assert.equal(readMcpCalls, 1); // 断言合法读工具调用 1 次
  assert.equal(mixedWriteCalls, 0); // 断言混合写调用=0
  assert.equal(approvedWriteCalls, 0); // 断言需审批写调用=0
  assert.equal(harness.getArchiveCalls(), 1); // 断言 finally 精确归档 1 次
  await assert.rejects(() => fs.stat(capturedTempCwd), "finally 必须回收空临时 cwd"); // 断言临时目录已清理

  const terminalEvents = events.filter((e) => e.type === "plan_ready" || e.type === "failed" || e.type === "cancelled");
  assert.equal(terminalEvents.length, 1); // 断言有且仅有 1 条终态事件
  assert.equal(terminalEvents[0]!.type, "plan_ready"); // 断言规划成功
  if (terminalEvents[0]!.type === "plan_ready") {
    assert.equal(terminalEvents[0]!.usedModeId, "plan"); // 断言记录生效的已验证只读 modeId
    assert.equal(terminalEvents[0]!.plan.repos[0]!.branch, "feat/mra-ticket"); // 断言来自只读 MCP 的分支结果
  }
  assert.equal(events.some((e) => e.type === "warning" && e.code === "permission_denied"), true); // 断言发出权限拒绝告警
  assert.equal(events.some((e) => e.type === "progress" && e.stage === "mcp_reading"), true); // 断言发出 mcp_reading 进度
});

test("TC-MRA001-05: 100 模拟项目含多组 RepoSets 与多字节描述，索引块严格 <= 24576B 且不含源码", () => {
  const projects = Array.from({ length: 100 }, (_, i) => ({ // 构造 100 个模拟项目（对齐 ProjectBrowserProjectEntry）
    projectId: `proj-${i + 1}`,
    projectDisplayName: `支付核心微服务模块-${i + 1}`,
    projectRootPath: `/Users/dev/workspace/org-group-${i % 5}/payment-service-module-${i + 1}`,
    projectKind: "git" as const,
  }));
  const repoSets = Array.from({ length: 12 }, (_, i) => ({ // 构造 12 组 RepoSets（含必需 repoRoot）
    id: `set-${i + 1}`,
    name: `核心交易链路仓库组-${i + 1}`,
    repos: [
      { projectId: `proj-${i + 1}`, repoRoot: `/Users/dev/workspace/payment-service-module-${i + 1}`, alias: `svc-${i + 1}`, defaultBaseBranch: "main" },
      { projectId: `proj-${i + 2}`, repoRoot: `/Users/dev/workspace/payment-service-module-${i + 2}`, alias: `svc-${i + 2}`, defaultBaseBranch: "develop" },
    ],
  }));
  const serviceCatalog = Array.from({ length: 60 }, (_, i) => ({ // 构造 60 条含中文多字节描述的服务目录
    alias: `catalog-svc-${i + 1}`,
    name: `订单履约中心服务-${i + 1}`,
    description: "包含复杂中文业务描述与多字节标点：负责订单创建、风控校验、清结算对账与消息通知。".repeat(3),
    gitUrl: `https://git.example.invalid/org/catalog-svc-${i + 1}.git`,
    defaultBaseBranch: "main",
  }));

  const res = buildBoundedRepoIndex({ // 执行有界索引构造
    projects,
    repoSets,
    localScanDirs: ["/Users/dev/code", "/Users/dev/work"],
    serviceCatalog,
    plannerInstructions: "优先复用已注册服务并遵守分支规范",
  });

  const byteLen = Buffer.byteLength(res.text, "utf8"); // 计算真实 UTF-8 字节数
  assert.ok(byteLen <= 24_576, `索引块字节数 ${byteLen} 超出 24576B 硬上限`); // 断言 <=24KB
  assert.equal(res.truncated, true, "100 项多字节样本应触发截断标记"); // 断言触发截断
  assert.match(res.text, /100/); // 断言保留总数摘要
  assert.match(res.text, /截断|按需/); // 断言含按需只读提示
  assert.equal(res.text.includes("export function"), false, "索引绝不能包含源码片段"); // 断言无源码哨兵
});

test("TC-MRA001-06: 双轨 JSON 提取（直接 JSON / fenced JSON / timeline fallback / 1 次修复成功）", async () => {
  // 纯函数双轨提取直测
  const direct = extractPlanJson(makeValidPlanJson());
  assert.equal(direct.ok, true);
  const fenced = extractPlanJson(`以下是我分析后的规划结果：\n\`\`\`json\n${makeValidPlanJson()}\n\`\`\`\n请审阅。`);
  assert.equal(fenced.ok, true);

  // 4 组端到端运行对照：direct、fenced、timeline fallback、repair-once
  const variants: Array<{ name: string; expectedRepairEvents: number; onTurn: (n: number) => { lastMessage?: string | null; timelineTailMessage?: string | null } }> = [
    { name: "direct", expectedRepairEvents: 0, onTurn: () => ({ lastMessage: makeValidPlanJson() }) },
    { name: "fenced", expectedRepairEvents: 0, onTurn: () => ({ lastMessage: `分析完成：\n\`\`\`json\n${makeValidPlanJson()}\n\`\`\`` }) },
    { name: "timeline_fallback", expectedRepairEvents: 0, onTurn: () => ({ lastMessage: null, timelineTailMessage: makeValidPlanJson() }) },
    {
      name: "repair_once",
      expectedRepairEvents: 1,
      onTurn: (n) => (n === 1 ? { lastMessage: "这不是合法 JSON" } : { lastMessage: makeValidPlanJson() }),
    },
  ];

  for (const variant of variants) {
    const harness = createMockPlannerHarness({
      onRunTurn: async (turnIndex) => variant.onTurn(turnIndex),
    });
    const events: AiPlanEvent[] = [];
    await runAiPlanJob(
      { jobId: `job-06-${variant.name}`, requirementText: "实现订单导出", autoCreate: false },
      { push: async (ev) => { events.push(ev); }, signal: new AbortController().signal },
      { paseo: harness.paseo, settings: makeSettings(), hydratePlanFn: harness.passthroughHydrate },
    );
    const repairCount = events.filter((e) => e.type === "progress" && e.stage === "repairing").length;
    assert.equal(repairCount, variant.expectedRepairEvents, `${variant.name} 修复次数不符`);
    assert.equal(events.filter((e) => e.type === "plan_ready").length, 1, `${variant.name} 应产出唯一 plan_ready`);
    assert.equal(harness.getArchiveCalls(), 1, `${variant.name} 必须归档 1 次`);
  }
});

test("TC-MRA001-07: 两次非法输出 failed(invalid_plan_output) 与假时钟硬超时 failed(timeout) 绝不标 cancelled", async () => {
  // 1) 两次非法输出 -> 严格 1 次修复后失败
  const invalidHarness = createMockPlannerHarness({
    onRunTurn: async () => ({ lastMessage: "依然不是 JSON" }),
  });
  const invalidEvents: AiPlanEvent[] = [];
  await runAiPlanJob(
    { jobId: "job-07-invalid", requirementText: "需求 A", autoCreate: false },
    { push: async (ev) => { invalidEvents.push(ev); }, signal: new AbortController().signal },
    { paseo: invalidHarness.paseo, settings: makeSettings(), hydratePlanFn: invalidHarness.passthroughHydrate },
  );
  assert.equal(invalidHarness.getTurnCount(), 2, "严格首轮 + 最多 1 次修复共 2 轮");
  assert.equal(invalidEvents.filter((e) => e.type === "progress" && e.stage === "repairing").length, 1);
  const invalidTerminal = invalidEvents.find((e) => e.type === "failed");
  assert.ok(invalidTerminal && invalidTerminal.type === "failed");
  assert.equal(invalidTerminal.code, "invalid_plan_output");
  assert.equal(invalidHarness.getArchiveCalls(), 1);

  // 2) 假时钟驱动硬超时 -> 终态 failed(timeout)，无 cancelled 事件，必归档
  let enteredTurnResolve!: () => void; // 确定性等待进入 turn 挂起点
  const enteredTurn = new Promise<void>((r) => { enteredTurnResolve = r; });
  const manualTimeout = createManualTimeoutHarness();
  const timeoutHarness = createMockPlannerHarness({
    onRunTurn: async () => {
      enteredTurnResolve(); // 确认已完成创建并真正停在规划 turn
      return new Promise(() => { /* 模拟挂起 turn 永不自行返回 */ });
    },
  });
  const timeoutEvents: AiPlanEvent[] = [];
  const runPromise = runAiPlanJob(
    { jobId: "job-07-timeout", requirementText: "需求 B", autoCreate: false, timeoutMs: 15_000 },
    { push: async (ev) => { timeoutEvents.push(ev); }, signal: new AbortController().signal },
    {
      paseo: timeoutHarness.paseo,
      settings: makeSettings(),
      hydratePlanFn: timeoutHarness.passthroughHydrate,
      setTimeoutFn: manualTimeout.setTimeoutFn,
      clearTimeoutFn: manualTimeout.clearTimeoutFn,
    },
  );

  // 确认已进入 planning turn 挂起点再触发假时钟（避免 20ms 固定睡眠抢跑在 agents.create 之前）
  await waitForStageOrEarlyExit(enteredTurn, runPromise, "TC-MRA001-07 onRunTurn");
  manualTimeout.trigger("TC-MRA001-07"); // 假时钟快进触发硬超时
  await runPromise;

  assert.equal(timeoutEvents.some((e) => e.type === "cancelled"), false, "硬超时绝不能发出 cancelled 事件");
  const timeoutTerminal = timeoutEvents.find((e) => e.type === "failed");
  assert.ok(timeoutTerminal && timeoutTerminal.type === "failed");
  assert.equal(timeoutTerminal.code, "timeout");
  assert.equal(timeoutHarness.getArchiveCalls(), 1);
});

test("TC-MRA001-08 & TC-MRA001-10: 主动取消幂等、终态后取消返回 not_found_or_finished、断连清理与单活跃 PlanJob 互斥", async () => {
  const registry = new AiJobRegistry(); // 测试真实任务注册表
  let enteredPlanningResolve!: () => void;
  const enteredPlanning = new Promise<void>((r) => { enteredPlanningResolve = r; });

  const harness = createMockPlannerHarness({
    onRunTurn: async () => {
      enteredPlanningResolve();
      return new Promise(() => { /* 等待取消中断 */ });
    },
  });

  const events: AiPlanEvent[] = [];
  const subController = new AbortController();
  const jobPromise = runAiPlanJob(
    { jobId: "job-08-cancel", requirementText: "可取消需求", autoCreate: false },
    { push: async (ev) => { events.push(ev); }, signal: subController.signal },
    { paseo: harness.paseo, settings: makeSettings(), hydratePlanFn: harness.passthroughHydrate, registry },
  );

  await enteredPlanning; // 等进入 planning 屏障

  // 重复取消同一 jobId 应幂等，不新增归档或任务
  const firstCancel = registry.cancel("job-08-cancel");
  const secondCancel = registry.cancel("job-08-cancel");
  assert.equal(firstCancel.accepted, true);
  assert.equal(firstCancel.state, "cancelling");
  assert.equal(secondCancel.accepted, true);
  assert.equal(secondCancel.state, "cancelling");

  await jobPromise; // 等待任务收尾

  assert.equal(events.filter((e) => e.type === "cancelled").length, 1); // 唯一 cancelled 事件
  assert.equal(harness.getArchiveCalls(), 1); // 仅归档 1 次

  // 终态后再取消返回 not_found_or_finished
  const afterFinishCancel = registry.cancel("job-08-cancel");
  assert.equal(afterFinishCancel.accepted, false);
  assert.equal(afterFinishCancel.state, "not_found_or_finished");

  // TC-MRA001-10：并发提交同一 jobId 只创建一个 Planner，新 jobId 会先取消旧任务
  let gateRelease!: () => void;
  const gatePromise = new Promise<void>((r) => { gateRelease = r; });
  let slowPlanningReady!: () => void;
  const slowPlanning = new Promise<void>((r) => { slowPlanningReady = r; });

  const concurrentHarness = createMockPlannerHarness({
    onRunTurn: async () => {
      slowPlanningReady();
      await gatePromise;
      return { lastMessage: makeValidPlanJson() };
    },
  });

  const eventsA: AiPlanEvent[] = [];
  const eventsDup: AiPlanEvent[] = [];
  const jobA = runAiPlanJob(
    { jobId: "job-10-a", requirementText: "需求 A", autoCreate: false },
    { push: async (ev) => { eventsA.push(ev); }, signal: new AbortController().signal },
    { paseo: concurrentHarness.paseo, settings: makeSettings(), hydratePlanFn: concurrentHarness.passthroughHydrate, registry },
  );
  await slowPlanning; // 等 A 已启动

  // 重复双击同一 jobId 不得新建第二个 Planner
  await runAiPlanJob(
    { jobId: "job-10-a", requirementText: "需求 A", autoCreate: false },
    { push: async (ev) => { eventsDup.push(ev); }, signal: new AbortController().signal },
    { paseo: concurrentHarness.paseo, settings: makeSettings(), hydratePlanFn: concurrentHarness.passthroughHydrate, registry },
  );
  assert.equal(concurrentHarness.getCreateCalls().length, 1, "同 jobId 重复提交不得创建第二个 Planner");

  // 发新 jobId 时旧任务被取消，新任务接管
  const eventsB: AiPlanEvent[] = [];
  const jobB = runAiPlanJob(
    { jobId: "job-10-b", requirementText: "需求 B", autoCreate: false },
    { push: async (ev) => { eventsB.push(ev); }, signal: new AbortController().signal },
    { paseo: concurrentHarness.paseo, settings: makeSettings(), hydratePlanFn: concurrentHarness.passthroughHydrate, registry },
  );
  gateRelease();
  await Promise.all([jobA, jobB]);

  assert.equal(eventsA.some((e) => e.type === "cancelled"), true, "旧任务应被取消");
  assert.equal(eventsB.some((e) => e.type === "plan_ready"), true, "新任务应正常完成");
});

test("TC-MRA001-09: R-06 Profile 回退、只读模式回退、严拒 auto-review/全权模式、0 Provider 与 readonly_isolation_unavailable", async () => {
  // 0) 分类器单元测试（CR-P0-01）：严格按可信 (providerId, modeId) 能力表判定，拒绝未知 Provider、ask/strict-approval、auto-review/全权模式，且默认组合均不假定强制权限门控
  assert.equal(classifyProviderMode("codex", { id: "auto-review" }).verified, false); // 拒绝 codex auto-review
  assert.equal(classifyProviderMode("codex", { id: "auto" }).verified, false); // 拒绝 codex auto
  assert.equal(classifyProviderMode("antigravity", { id: "full-access" }).verified, false); // 拒绝 antigravity full-access
  assert.equal(classifyProviderMode("antigravity", { id: "bypassPermissions" }).verified, false); // 拒绝 bypassPermissions
  assert.equal(classifyProviderMode("antigravity", { id: "unknown-mode" }).verified, false); // 拒绝未知模式
  assert.equal(classifyProviderMode("any", { id: "read-only" }).verified, false); // CR-P0-01：未知 Provider 即使模式名叫 read-only 也必须 Fail-Closed 拒跑
  assert.equal(classifyProviderMode("any", { id: "plan" }).verified, false); // CR-P0-01：未知 Provider 即使模式名叫 plan 也必须 Fail-Closed 拒跑
  assert.equal(classifyProviderMode("antigravity", { id: "ask" }).verified, false); // CR-P0-01：未单独核验的 ask 模式不得自动判为强制审批
  assert.equal(classifyProviderMode("codex", { id: "strict-approval" }).verified, false); // CR-P0-01：未单独核验的 strict-approval 不得放行
  assert.equal(classifyProviderMode("antigravity", { id: "plan" }).verified, true); // 已知 antigravity(plan) 放行
  assert.equal(classifyProviderMode("antigravity", { id: "plan" }).enforcesPermissionGate, false); // CR-P0-01：默认不假定 plan 具备强制权限门控
  assert.equal(classifyProviderMode("better-paseo-antigravity", { id: "plan" }).verified, true); // better-paseo-antigravity(plan) 复用 agy acp CLI 放行
  assert.equal(classifyProviderMode("better-paseo-antigravity", { id: "plan" }).enforcesPermissionGate, false); // 默认不假定 plan 具备强制权限门控
  assert.equal(classifyProviderMode("better-paseo-antigravity/gemini-4-neon", { id: "read-only" }).verified, true); // 带 /model 后缀的 read-only 放行
  assert.equal(classifyProviderMode("better-paseo-antigravity", { id: "full-access" }).verified, false); // 危险模式 full-access 维持 Fail-Closed 拒绝
  assert.equal(classifyProviderMode("better-paseo-antigravity", { id: "auto" }).verified, false); // 危险模式 auto 维持 Fail-Closed 拒绝
  assert.equal(classifyProviderMode("better-paseo-antigravity", { id: "accept-edits" }).verified, false); // 可写模式 accept-edits 维持拒绝
  assert.equal(classifyProviderMode("better-paseo-antigravity", { id: "default" }).verified, false); // default 模式维持拒绝
  assert.equal(isVerifiedEnforcedPermissionGateMode("better-paseo-antigravity", "plan"), false); // 服务端强制门控助手默认返回 false
  assert.equal(classifyProviderMode("codex", { id: "read-only" }).verified, true); // 已知 codex(read-only) 放行
  assert.equal(classifyProviderMode("codex", { id: "read-only" }).enforcesPermissionGate, false); // CR-P0-01：默认不假定 read-only 具备强制权限门控
  assert.equal(isVerifiedEnforcedPermissionGateMode("antigravity", "plan"), false); // 服务端核验助手默认返回 false
  const explicitGateTable = { claude: { "strict-approval": { verified: true, kind: "enforced_approval" as const, enforcesPermissionGate: true, priority: 10 } } }; // 改动原因：补齐 verified=true 满足 CR-P0-01 严格能力条目校验；业务背景：仅服务端显式注入经核验能力表才放行；影响范围：tests/ai-planner.test.ts
  assert.equal(classifyProviderMode("claude/sonnet", { id: "strict-approval" }, explicitGateTable).enforcesPermissionGate, true); // 显式核验后才置 true
  assert.equal(isVerifiedEnforcedPermissionGateMode("claude/sonnet", "strict-approval", explicitGateTable), true); // 服务端核验助手同步生效
  // CR-P0-01 反例：原型链继承属性（toString/constructor/valueOf/__proto__）与畸形能力记录一律 Fail-Closed 拒绝
  assert.equal(classifyProviderMode("toString", { id: "constructor" }).verified, false, "原型链属性 providerId=toString/modeId=constructor 必须被拒绝");
  assert.equal(classifyProviderMode("antigravity", { id: "constructor" }).verified, false, "第二级原型链属性 modeId=constructor 必须被拒绝");
  assert.equal(classifyProviderMode("antigravity", { id: "valueOf" }).verified, false, "第二级原型链属性 modeId=valueOf 必须被拒绝");
  assert.equal(classifyProviderMode("__proto__", { id: "toString" }).verified, false, "原型链属性 __proto__/toString 必须被拒绝");
  const malformedTable = { // 构造多类畸形能力记录验证逐字段类型校验与 Fail-Closed
    antigravity: {
      plan: { verified: false, kind: "plan", enforcesPermissionGate: false, priority: 20 }, // 显式 verified=false 覆写必须拒绝且不回退默认表
      "bad-verified": { verified: "true", kind: "plan", enforcesPermissionGate: false, priority: 20 }, // 非布尔 verified
      "bad-kind": { verified: true, kind: "write", enforcesPermissionGate: false, priority: 20 }, // 非法 kind
      "bad-priority": { verified: true, kind: "plan", enforcesPermissionGate: false, priority: Number.NaN }, // NaN priority
      "bad-gate": { verified: true, kind: "plan", enforcesPermissionGate: 1, priority: 20 }, // 非布尔 enforcesPermissionGate
      "bad-enforced": { verified: true, kind: "enforced_approval", enforcesPermissionGate: false, priority: 20 }, // enforced_approval 但 gate=false
    },
  } as unknown as VerifiedProviderModeTable; // 故意注入畸形对象测试运行时防御
  for (const badModeId of ["plan", "bad-verified", "bad-kind", "bad-priority", "bad-gate", "bad-enforced"]) { // 逐项断言全部拒绝
    assert.equal(classifyProviderMode("antigravity", { id: badModeId }, malformedTable).verified, false, `畸形或 verified=false 能力条目 (${badModeId}) 必须被 Fail-Closed 拒绝`);
  } // 结束 CR-P0-01 反例校验

  // 1) 0 可用 Provider -> failed(no_available_provider)，0 次 Agent 创建
  const zeroHarness = createMockPlannerHarness({
    providers: [],
    onRunTurn: async () => ({ lastMessage: makeValidPlanJson() }),
  });
  const zeroEvents: AiPlanEvent[] = [];
  await runAiPlanJob(
    { jobId: "job-09-zero", requirementText: "需求", autoCreate: false },
    { push: async (ev) => { zeroEvents.push(ev); }, signal: new AbortController().signal },
    { paseo: zeroHarness.paseo, settings: makeSettings(), hydratePlanFn: zeroHarness.passthroughHydrate },
  );
  assert.equal(zeroHarness.getCreateCalls().length, 0);
  assert.equal(zeroEvents.some((e) => e.type === "failed" && e.code === "no_available_provider"), true);

  // 2) 首选 Profile 已删除 -> profile_fallback；首选 Provider 仅含未验证 auto-review（codex）-> readonly_profile_fallback 切至 antigravity(plan)
  const fallbackHarness = createMockPlannerHarness({
    providers: [
      { id: "codex", enabled: true, status: "available", modes: [{ id: "auto" }, { id: "auto-review" }, { id: "full-access" }] },
      { id: "antigravity", enabled: true, status: "available", modes: [{ id: "default" }, { id: "plan" }, { id: "full-access" }] },
    ],
    profiles: [
      { id: "codex-rev", name: "Codex Reviewer", provider: "codex", model: "gpt-6.2-astra", modeId: "auto-review" },
      { id: "agy-plan", name: "AGY Planner", provider: "antigravity", model: "gemini-4-hydrogen", modeId: "plan" },
    ],
    onRunTurn: async () => ({ lastMessage: makeValidPlanJson() }),
  });

  // 2a) 已删除 Profile 触发 profile_fallback
  const deletedProfEvents: AiPlanEvent[] = [];
  await runAiPlanJob(
    { jobId: "job-09-del", requirementText: "需求", autoCreate: false, plannerProfileIdOverride: "deleted-profile-id" },
    { push: async (ev) => { deletedProfEvents.push(ev); }, signal: new AbortController().signal },
    { paseo: fallbackHarness.paseo, settings: makeSettings(), hydratePlanFn: fallbackHarness.passthroughHydrate },
  );
  assert.equal(deletedProfEvents.some((e) => e.type === "warning" && e.code === "profile_fallback"), true);
  assert.equal(deletedProfEvents.some((e) => e.type === "plan_ready" && e.usedModeId === "plan"), true);

  // 2b) 首选 codex-rev（仅 auto-review）无已验证只读模式 -> readonly_profile_fallback 切至 antigravity(plan)
  const roFallbackEvents: AiPlanEvent[] = [];
  await runAiPlanJob(
    { jobId: "job-09-ro-fb", requirementText: "需求", autoCreate: false, plannerProfileIdOverride: "codex-rev" },
    { push: async (ev) => { roFallbackEvents.push(ev); }, signal: new AbortController().signal },
    { paseo: fallbackHarness.paseo, settings: makeSettings(), hydratePlanFn: fallbackHarness.passthroughHydrate },
  );
  assert.equal(roFallbackEvents.some((e) => e.type === "warning" && e.code === "readonly_profile_fallback"), true);
  const readyEv = roFallbackEvents.find((e) => e.type === "plan_ready");
  assert.ok(readyEv && readyEv.type === "plan_ready");
  assert.equal(readyEv.usedProvider.startsWith("antigravity"), true);
  assert.equal(readyEv.usedModeId, "plan");

  // 3) 全部 Provider 均无已验证只读模式（如仅 codex auto-review + pi 无 modes）-> failed(readonly_isolation_unavailable)，Agent 创建与首 turn 均为 0
  const noRoHarness = createMockPlannerHarness({
    providers: [
      { id: "codex", enabled: true, status: "available", modes: [{ id: "auto" }, { id: "auto-review" }, { id: "full-access" }] },
      { id: "pi", enabled: true, status: "available", modes: [] },
    ],
    profiles: [
      { id: "codex-rev", name: "Codex Reviewer", provider: "codex", model: "gpt-6.2-astra", modeId: "auto-review" },
    ],
    onRunTurn: async () => ({ lastMessage: makeValidPlanJson() }),
  });
  const noRoEvents: AiPlanEvent[] = [];
  await runAiPlanJob(
    { jobId: "job-09-fail-closed", requirementText: "需求", autoCreate: false, plannerProfileIdOverride: "codex-rev" },
    { push: async (ev) => { noRoEvents.push(ev); }, signal: new AbortController().signal },
    { paseo: noRoHarness.paseo, settings: makeSettings(), hydratePlanFn: noRoHarness.passthroughHydrate },
  );
  assert.equal(noRoHarness.getCreateCalls().length, 0, "无安全模式时严禁创建 PlannerAgent");
  assert.equal(noRoHarness.getTurnCount(), 0, "无安全模式时首 turn 必为 0");
  assert.equal(noRoEvents.some((e) => e.type === "failed" && e.code === "readonly_isolation_unavailable"), true);
});

test("QA-P0-01 回归: 真实 @getpaseo/protocol { provider, available }（无 id 字段）正确选中 antigravity(plan) 并进入只读 turn", async () => { // 改动原因：新增 QA-P0-01 真实 SDK 契约回归用例；业务背景：验证无 id 字段、无预设 Profile、自动补齐 provider/model、过滤 available=false、真实 upsert 权限拦截与 SequencedTimelineItem 回退；影响范围：tests/ai-planner.test.ts
  let permissionDecisions: Array<{ requestId: string; behavior: string }> = []; // 捕获真实 upsert 通道权限裁决
  const harness = createMockPlannerHarness({ // 构造与真实 @getpaseo/protocol 一致的可用性返回（无 id 字段，且无预设 Profile）
    providers: [
      { provider: "disabled-readonly", available: false, models: [{ id: "m-disabled", isDefault: true }], modes: [{ id: "read-only", label: "Read Only" }] }, // available=false 必须被忽略
      { provider: "codex", available: true, models: [{ id: "gpt-5", isDefault: true }], modes: [{ id: "auto", label: "Auto" }, { id: "auto-review", label: "Auto Review" }, { id: "full-access", label: "Full Access" }] }, // 无经验证只读模式
      { provider: "antigravity", available: true, models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true }], modes: [{ id: "default", label: "Default" }, { id: "plan", label: "Plan" }] }, // 真实可用且含 plan 模式
    ],
    profiles: [], // 无预设 Profile，强制走 provider_default 路径复现 QA-P0-01 现场
    useRealSdkUpsertPermission: true, // 走真实 SDK agent_update(upsert).agent.pendingPermissions 路径
    useRealSdkSequencedTimeline: true, // 走真实 SDK SequencedTimelineItem({ item }) 回退路径
    onRunTurn: async (_turn, _prompt, ctx) => { // 模拟只读规划 turn
      ctx.emitPermission("perm-real-upsert-1", "write_file"); // 通过真实 upsert 快照推送权限请求
      ctx.emitPermission("perm-real-upsert-1", "write_file"); // 重复推送同 requestId 验证去重
      permissionDecisions = ctx.getPermissionDecisions(); // 读取已执行裁决
      return { lastMessage: null, timelineTailMessage: makeValidPlanJson() }; // 强制走 timeline.refetch 回退解析
    },
  });

  const events: AiPlanEvent[] = []; // 收集规划流事件
  await runAiPlanJob(
    { jobId: "job-qa-p0-01", requirementText: "MRA-4821", autoCreate: false }, // 复现 QA-P0-01 提交纯单号现场
    { push: async (ev) => { events.push(ev); }, signal: new AbortController().signal },
    { paseo: harness.paseo, settings: makeSettings(), hydratePlanFn: harness.passthroughHydrate },
  );

  assert.equal(harness.getCreateCalls().length, 1, "应成功创建 1 个后台只读 PlannerAgent 而非报 readonly_isolation_unavailable");
  assert.equal(harness.getTurnCount(), 1, "应真实进入只读规划 turn");
  const createdConfig = (harness.getCreateCalls()[0] as { config: { provider: string; modeId: string } }).config; // 检查创建载荷
  assert.equal(createdConfig.provider, "antigravity/gemini-4-neon", "provider_default 路径应自动补齐真实 SDK 要求的 provider/model 格式");
  assert.equal(createdConfig.modeId, "plan", "应选中经白名单核验的 plan 模式");
  assert.deepEqual(permissionDecisions, [{ requestId: "perm-real-upsert-1", behavior: "deny" }], "真实 SDK upsert 权限请求应去重并全量 deny");
  const readyEv = events.find((e) => e.type === "plan_ready"); // 查找成功终态
  assert.ok(readyEv && readyEv.type === "plan_ready", "应稳定产出 plan_ready 终态");
  assert.equal(readyEv.usedProvider, "antigravity/gemini-4-neon"); // 回显实际 provider/model
  assert.equal(readyEv.usedModeId, "plan"); // 回显实际只读 modeId
});

test("CR-P1-08: Planner 启动阶段 ready 永不 resolve 与 create 迟到返回均受取消与超时边界约束，且等待唯一归档完成后再清理临时 cwd", async () => { // 改动原因：补齐 CR-P1-08 启动阶段可取消与超时回归测试；业务背景：覆盖 timeline.ready 挂起、agents.create 迟到以及 archive() 完成后才删除 tempCwd 的时序保障；影响范围：server/ai-planner.ts
  // 场景 1：timeline.ready 永不 resolve + 主动取消 -> 立即返回 cancelled，且 tempCwd 在 archive() 完成后才清理
  let capturedCwdReadyCancel = ""; // 记录本次临时 cwd 路径
  let archiveFinishedReadyCancel = false; // 记录 archive() 是否完成
  let cwdExistedWhenArchiveStarted = false; // 校验 archive() 启动时 tempCwd 尚未被提前删除
  let readySubEntered!: () => void; // 改动原因：用确定性信号替代脆弱 sleep 等待进入 timelineSub.ready（CR-P1-08）；业务背景：消除并发重负载下取消早于 create 的时序竞态；影响范围：tests/ai-planner.test.ts
  const readySubEnteredPromise = new Promise<void>((r) => { readySubEntered = r; }); // 同步信号
  const readyCancelPaseo: AiPlannerPaseoApi = { // 构造 ready 永久挂起的测试桩
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "antigravity", available: true }] }), // 提供可用 Provider
      listModes: async () => ({ modes: [{ id: "plan", label: "Plan" }] }), // 提供 plan 模式
      listModels: async () => ({ models: [{ provider: "antigravity", id: "gemini-4-hydrogen", label: "H", isDefault: true }] }), // 提供默认模型
    },
    config: { get: async () => ({ config: { agentProfiles: [] } }) }, // 空预设 Profile
    projects: { list: async () => ({ projects: [] }) }, // 空项目列表
    agents: {
      create: async (opts) => { // 创建会话后返回永不 resolve 的 timeline.ready
        capturedCwdReadyCancel = opts.cwd; // 记录临时 cwd
        return {
          id: "ag-ready-hang-cancel", // 模拟句柄 ID
          subscribe: () => () => {}, // 空更新监听
          timeline: {
            subscribe: () => { // 进入 timeline.subscribe 时通知主测例发起取消
              readySubEntered(); // 触发同步信号
              return Object.assign(() => {}, { ready: new Promise<void>(() => {}) }); // 模拟 timelineSub.ready 永久挂起
            }, // 结束 subscribe
            refetch: async () => ({ entries: [] }), // 空回退
          },
          run: async () => ({ lastMessage: null }), // 改动原因：补齐真实 AgentHandle.run 方法签名；业务背景：不会到达（此前被 timelineSub.ready 挂起拦截）；影响范围：tests/ai-planner.test.ts
          respondToPermission: async () => {}, // 空响应
          archive: async () => { // 校验归档开始时 tempCwd 仍在，异步完成后置位并返回符合 SDK 契约的 archivedAt
            cwdExistedWhenArchiveStarted = await fs.stat(capturedCwdReadyCancel).then(() => true).catch(() => false); // 验证未早于归档删目录
            await new Promise((r) => setTimeout(r, 20)); // 模拟异步归档耗时
            archiveFinishedReadyCancel = true; // 标记归档已完成
            return { archivedAt: new Date().toISOString() }; // 改动原因：返回真实 SDK archive 契约 { archivedAt }；业务背景：消除 TS2322 类型不匹配；影响范围：tests/ai-planner.test.ts
          }, // 结束 archive
        }; // 结束句柄
      }, // 结束 create
    },
  }; // 结束 readyCancelPaseo

  const regReadyCancel = new AiJobRegistry(); // 任务注册表
  const evReadyCancel: AiPlanEvent[] = []; // 收集事件
  const runReadyCancel = runAiPlanJob(
    { jobId: "job-p108-ready-cancel", requirementText: "测试 ready 挂起取消", autoCreate: false },
    { push: async (ev) => { evReadyCancel.push(ev); }, signal: new AbortController().signal },
    { paseo: readyCancelPaseo, settings: makeSettings(), registry: regReadyCancel },
  );
  await waitForStageOrEarlyExit(readySubEnteredPromise, runReadyCancel, "ready-cancel timeline.subscribe"); // 确定性等待进入 timelineSub.ready 挂起点（兼防早退挂死）
  const cancelRes = regReadyCancel.cancel("job-p108-ready-cancel"); // 主动取消
  assert.equal(cancelRes.accepted, true); // 确认取消已受理
  await runReadyCancel; // 等待主流程完全收尾
  assert.equal(evReadyCancel.some((e) => e.type === "cancelled"), true, "ready 挂起取消必须发出 cancelled 终态");
  assert.equal(cwdExistedWhenArchiveStarted, true, "archive() 开始前不得提前清理 tempCwd");
  assert.equal(archiveFinishedReadyCancel, true, "主流程返回前必须等待唯一 archive() 完成");
  const cwdAfterReadyCancel = await fs.stat(capturedCwdReadyCancel).then(() => true).catch(() => false); // 复核临时目录已清理
  assert.equal(cwdAfterReadyCancel, false, "archive() 完成后 tempCwd 必须已彻底清理");

  // 场景 2：timeline.ready 永不 resolve + 硬超时 -> 返回 failed(timeout) 且归档清理
  let capturedCwdReadyTimeout = ""; // 记录超时场景临时 cwd
  let readyTimeoutArchived = false; // 记录超时归档
  let readyTimeoutSubEntered!: () => void; // 确认真正停到 timeline.ready 后再触发假时钟
  const readyTimeoutSubEnteredPromise = new Promise<void>((r) => { readyTimeoutSubEntered = r; });
  const readyManualTimeout = createManualTimeoutHarness();
  const readyTimeoutPaseo: AiPlannerPaseoApi = { // 复用桩仅覆写 archive 标记与进入信号
    ...readyCancelPaseo,
    agents: {
      create: async (opts) => {
        capturedCwdReadyTimeout = opts.cwd; // 记录临时 cwd
        return {
          id: "ag-ready-hang-timeout", // 句柄 ID
          subscribe: () => () => {},
          timeline: {
            subscribe: () => {
              readyTimeoutSubEntered(); // 通知主测例已停在 timelineSub.ready
              return Object.assign(() => {}, { ready: new Promise<void>(() => {}) }); // 对齐真实 SDK timelineSub.ready 永久挂起
            },
            refetch: async () => ({ entries: [] }),
          },
          run: async () => ({ lastMessage: null }), // 补齐真实 AgentHandle.run 签名
          respondToPermission: async () => {},
          archive: async () => { readyTimeoutArchived = true; return { archivedAt: new Date().toISOString() }; }, // 改动原因：记录归档调用并返回真实 SDK { archivedAt }；业务背景：满足 AiPlannerAgentHandleLike 契约；影响范围：tests/ai-planner.test.ts
        };
      },
    },
  }; // 结束 readyTimeoutPaseo
  const evReadyTimeout: AiPlanEvent[] = []; // 收集事件
  const runReadyTimeout = runAiPlanJob(
    { jobId: "job-p108-ready-timeout", requirementText: "测试 ready 挂起超时", autoCreate: false },
    { push: async (ev) => { evReadyTimeout.push(ev); }, signal: new AbortController().signal },
    { paseo: readyTimeoutPaseo, settings: makeSettings(), setTimeoutFn: readyManualTimeout.setTimeoutFn, clearTimeoutFn: readyManualTimeout.clearTimeoutFn }, // 改动原因：改用手动假时钟并在确认进入 ready 后触发（CR-P1-08）；业务背景：消除 60ms 真实墙钟早于 create/ready 抢跑；影响范围：tests/ai-planner.test.ts
  );
  await waitForStageOrEarlyExit(readyTimeoutSubEnteredPromise, runReadyTimeout, "ready-timeout timeline.subscribe");
  readyManualTimeout.trigger("ready-timeout"); // 确认停在 timeline.ready 后触发硬超时
  await runReadyTimeout;
  assert.equal(evReadyTimeout.some((e) => e.type === "cancelled"), false, "ready 挂起超时绝不能发出 cancelled 终态");
  assert.equal(evReadyTimeout.some((e) => e.type === "failed" && e.code === "timeout"), true, "ready 挂起超时必须发出 failed(timeout)");
  assert.equal(readyTimeoutArchived, true, "ready 超时后必须归档后台会话");
  assert.equal(await fs.stat(capturedCwdReadyTimeout).then(() => true).catch(() => false), false, "ready 超时归档完成后 tempCwd 必须已清理");

  // 场景 3：agents.create 在取消与超时之后才迟到返回 -> 立即发出终态，迟到句柄到达后依然触发唯一归档并随后清理 tempCwd
  for (const mode of ["cancel", "timeout"] as const) { // 分别覆盖取消与超时两种迟到 create 场景
    let lateCreateResolve!: (handle: Awaited<ReturnType<AiPlannerPaseoApi["agents"]["create"]>>) => void; // 控时器
    let lateCreateEntered!: () => void; // 改动原因：用确定性信号等待 agents.create 真正启动后再触发取消/假时钟（CR-P1-08）；业务背景：消除固定睡眠与 60ms 墙钟早于 create 的竞态；影响范围：tests/ai-planner.test.ts
    const lateCreateEnteredPromise = new Promise<void>((r) => { lateCreateEntered = r; }); // 同步信号
    let lateCwd = ""; // 记录迟到场景的临时目录
    let lateArchiveCount = 0; // 记录迟到句柄归档次数
    let lateArchiveFinished = false; // 记录 archive() 是否已完整返回
    let cwdExistedWhenLateArchiveStarted = false; // 记录迟到归档开始时临时 cwd 仍在
    let lateArchiveDone!: () => void; // 归档完成信号
    const lateArchiveDonePromise = new Promise<void>((r) => { lateArchiveDone = r; }); // 等待归档完成
    let lateRmCalls = 0; // 记录 rmFn 调用次数
    let archiveFinishedBeforeLateRm = false; // 校验清理严格晚于归档完成
    let lateRmError: unknown = null; // 记录 rmFn 异常
    let lateCleanupDone!: () => void; // rmFn 真正完成清理的信号（替代 30ms 猜时睡眠）
    const lateCleanupDonePromise = new Promise<void>((r) => { lateCleanupDone = r; });
    const lateManualTimeout = mode === "timeout" ? createManualTimeoutHarness() : null;
    const latePaseo: AiPlannerPaseoApi = {
      ...readyCancelPaseo,
      agents: {
        create: (opts) => {
          lateCwd = opts.cwd; // 记录临时 cwd
          return new Promise((resolve) => { // 阻塞至主动放行
            lateCreateResolve = resolve; // 保存放行函数
            lateCreateEntered(); // 通知主测例 create 已挂起
          }); // 结束 Promise
        },
      },
    };
    const regLate = new AiJobRegistry(); // 任务注册表
    const evLate: AiPlanEvent[] = []; // 收集事件
    const runLate = runAiPlanJob(
      { jobId: `job-p108-late-${mode}`, requirementText: `测试 create 迟到 ${mode}`, autoCreate: false },
      { push: async (ev) => { evLate.push(ev); }, signal: new AbortController().signal },
      {
        paseo: latePaseo,
        settings: makeSettings(),
        registry: regLate,
        rmFn: (async (target: Parameters<typeof fs.rm>[0], rmOpts?: Parameters<typeof fs.rm>[1]) => {
          lateRmCalls += 1;
          archiveFinishedBeforeLateRm = lateArchiveFinished; // 校验归档完成先于清理
          try {
            return await fs.rm(target, rmOpts); // 保持真实目录删除语义
          } catch (err) {
            lateRmError = err;
            throw err;
          } finally {
            lateCleanupDone(); // 确定性通知清理结束
          }
        }) as typeof fs.rm,
        ...(lateManualTimeout ? { setTimeoutFn: lateManualTimeout.setTimeoutFn, clearTimeoutFn: lateManualTimeout.clearTimeoutFn } : {}), // 超时分支注入手动假时钟（CR-P1-08）
      },
    );
    await waitForStageOrEarlyExit(lateCreateEnteredPromise, runLate, `create-late-${mode} agents.create`); // 确定性等待进入 agents.create 挂起点
    if (mode === "cancel") { // 取消分支在进入 create 后主动取消
      const cancelResLate = regLate.cancel(`job-p108-late-${mode}`); // 取消挂起中的 create
      assert.equal(cancelResLate.accepted, true, "create 挂起期间主动取消必须被受理");
    } else { // 超时分支确认进入 create 后触发假时钟
      lateManualTimeout!.trigger(`create-late-${mode}`);
    } // 结束取消/超时触发
    await runLate; // 不应被挂起的 create 永久阻塞
    if (mode === "cancel") { // 校验取消终态
      assert.equal(evLate.some((e) => e.type === "cancelled"), true, "create 挂起取消应立即返回 cancelled");
    } else { // 校验超时终态
      assert.equal(evLate.some((e) => e.type === "cancelled"), false, "create 挂起超时绝不能发出 cancelled 终态");
      assert.equal(evLate.some((e) => e.type === "failed" && e.code === "timeout"), true, "create 挂起超时应立即返回 failed(timeout)");
    } // 结束终态校验
    assert.equal(lateRmCalls, 0, `create 尚未返回前 (${mode}) 不得提前调用 rmFn`);
    assert.equal(await fs.stat(lateCwd).then(() => true).catch(() => false), true, "create 尚未返回前应暂留 tempCwd 等待迟到句柄归档");
    lateCreateResolve({ // 此时模拟底层 create 迟到返回句柄
      id: `ag-late-${mode}`,
      subscribe: () => () => {},
      timeline: { subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }), refetch: async () => ({ entries: [] }) }, // 改动原因：对齐真实 SDK timeline.subscribe 返回形态；业务背景：迟到 create 返回句柄结构一致；影响范围：tests/ai-planner.test.ts
      run: async () => ({ lastMessage: null }), // 补齐真实 AgentHandle.run 签名
      respondToPermission: async () => {},
      archive: async () => { // 迟到句柄必须被归档并返回真实 SDK { archivedAt }
        lateArchiveCount += 1; // 计数
        cwdExistedWhenLateArchiveStarted = await fs.stat(lateCwd).then(() => true).catch(() => false); // 校验归档开始前未提前删目录
        await new Promise((r) => setImmediate(r)); // 保持真实异步归档边界（无墙钟睡眠）
        lateArchiveFinished = true; // 标记归档完成
        lateArchiveDone(); // 发出完成信号
        return { archivedAt: new Date().toISOString() }; // 改动原因：补齐 archivedAt 返回字段满足类型契约；业务背景：消除 TS2322；影响范围：tests/ai-planner.test.ts
      },
    });
    await lateArchiveDonePromise; // 等待迟到归档完成
    await lateCleanupDonePromise; // 确定性等待迟到归档后的 rmFn 真正完成清理
    assert.equal(lateArchiveCount, 1, `create 迟到 (${mode}) 返回的句柄必须恰归档 1 次`);
    assert.equal(cwdExistedWhenLateArchiveStarted, true, `create 迟到 (${mode}) archive() 开始前 tempCwd 不得被提前清理`);
    assert.equal(lateRmCalls, 1, `create 迟到 (${mode}) 归档完成后应恰清理 tempCwd 1 次`);
    assert.equal(archiveFinishedBeforeLateRm, true, `create 迟到 (${mode}) 必须等待 archive() 完成后再调用 rmFn`);
    assert.equal(lateRmError, null, `create 迟到 (${mode}) rmFn 清理不应抛错`);
    assert.equal(await fs.stat(lateCwd).then(() => true).catch(() => false), false, `迟到归档完成后 (${mode}) tempCwd 必须已清理`);
  } // 结束双场景循环

  // 场景 4（CR-P1-08 反例）：listModels 永不 resolve 时，主动取消与硬超时均在有界时间内发出终态且零临时目录残留
  for (const mode of ["cancel", "timeout"] as const) { // 分别覆盖 listModels 挂起时的取消与硬超时
    let listModelsEntered!: () => void; // 确定性同步信号
    const listModelsEnteredPromise = new Promise<void>((r) => { listModelsEntered = r; }); // 等待进入 listModels
    const createdTempDirs: string[] = []; // 记录 mkdtemp 实际创建的全部临时目录
    const listModelsManualTimeout = mode === "timeout" ? createManualTimeoutHarness() : null;
    const hangingModelsPaseo: AiPlannerPaseoApi = { // 构造 listModels 永不 resolve 的测试桩
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "antigravity", available: true }] }), // 可用 Provider
        listModes: async () => ({ modes: [{ id: "plan", label: "Plan" }] }), // 可用只读模式
        listModels: () => { // 模拟宿主 listModels RPC 永久挂起
          listModelsEntered(); // 通知主测例已进入挂起点
          return new Promise(() => {}); // 永不 resolve
        }, // 结束 listModels
      },
      config: { get: async () => ({ config: { agentProfiles: [] } }) }, // 空预设
      projects: { list: async () => ({ projects: [] }) }, // 空项目
      agents: { create: async () => { throw new Error("listModels 挂起时不应到达 agents.create"); } }, // 不应调用 create
    }; // 结束 hangingModelsPaseo
    const regHang = new AiJobRegistry(); // 任务注册表
    const evHang: AiPlanEvent[] = []; // 收集事件
    const runHang = runAiPlanJob(
      { jobId: `job-p108-listmodels-${mode}`, requirementText: `测试 listModels 挂起 ${mode}`, autoCreate: false },
      { push: async (ev) => { evHang.push(ev); }, signal: new AbortController().signal },
      {
        paseo: hangingModelsPaseo, // 注入挂起桩
        settings: makeSettings(), // 默认设置
        registry: regHang, // 注册表
        mkdtempFn: (async (prefix: string) => { // 监听是否创建了临时目录（对齐 fs.mkdtemp 重载签名）
          const dir = await fs.mkdtemp(prefix); // 若创建则登记
          createdTempDirs.push(dir); // 记录路径
          return dir; // 返回目录
        }) as typeof fs.mkdtemp, // 结束监听
        ...(listModelsManualTimeout ? { setTimeoutFn: listModelsManualTimeout.setTimeoutFn, clearTimeoutFn: listModelsManualTimeout.clearTimeoutFn } : {}), // 超时分支注入手动假时钟（CR-P1-08）
      },
    ); // 启动任务
    await waitForStageOrEarlyExit(listModelsEnteredPromise, runHang, `listModels-${mode} providers.listModels`); // 等待确实进入 listModels 挂起点
    if (mode === "cancel") { // 取消分支主动取消任务
      const cancelResHang = regHang.cancel(`job-p108-listmodels-${mode}`); // 触发取消
      assert.equal(cancelResHang.accepted, true, "listModels 挂起期间主动取消必须被受理"); // 受理断言
    } else { // 超时分支确认停在 listModels 后触发假时钟
      listModelsManualTimeout!.trigger(`listModels-${mode}`);
    } // 结束取消/超时分支
    await runHang; // 必须在有界时间内结束而不被 listModels 永久阻塞
    if (mode === "cancel") { // 校验取消终态
      assert.equal(evHang.some((e) => e.type === "cancelled"), true, "listModels 挂起取消必须发出 cancelled 终态");
    } else { // 校验硬超时终态
      assert.equal(evHang.some((e) => e.type === "cancelled"), false, "listModels 挂起硬超时绝不能发出 cancelled 终态");
      assert.equal(evHang.some((e) => e.type === "failed" && e.code === "timeout"), true, "listModels 挂起硬超时必须发出 failed(timeout) 终态");
    } // 结束终态校验
    assert.equal(createdTempDirs.length, 0, `listModels 挂起 (${mode}) 退出后应零临时目录创建`); // 零创建断言
    for (const dir of createdTempDirs) { // 双重兜底核对无残留目录
      assert.equal(await fs.stat(dir).then(() => true).catch(() => false), false, `临时目录 ${dir} 不得残留`);
    } // 结束残留检查
  } // 结束场景 4
});

test("CR-P1-09: deny 发送后须经宿主 upsert 消解或 resolved 确认才记 confirmed；静默返回且仍挂起须有界重投，3 次仍未确认即中止归档", async () => { // 改动原因：重构并补齐 CR-P1-09 宿主确认语义与静默吞错重投/熔断回归测试；业务背景：respondToPermission 仅发包不代表宿主已消解，必须按宿主 pendingPermissions 消失或 resolved 确认，未确认时触发有界重投并在 3 次耗尽后中止归档；影响范围：server/ai-planner.ts
  // 场景 1：第一次 deny 抛错 -> 不发 permission_denied；下帧 upsert 重投成功后由宿主下发清空 pendingPermissions 确认 -> 发出 1 次告警且后续重复跳过
  let denyAttempts = 0; // 记录 deny 调用次数
  const updateListeners1 = new Set<(u: unknown) => void>(); // 持有订阅器
  const retryPaseo: AiPlannerPaseoApi = {
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "antigravity", available: true }] }),
      listModes: async () => ({ modes: [{ id: "plan", label: "Plan" }] }),
      listModels: async () => ({ models: [{ provider: "antigravity", id: "gemini-4-hydrogen", label: "H", isDefault: true }] }),
    },
    config: { get: async () => ({ config: { agentProfiles: [] } }) },
    projects: { list: async () => ({ projects: [{ projectId: "proj-orders", projectRootPath: "/repos/orders", projectDisplayName: "orders", projectKind: "git" }] }) },
    agents: {
      create: async () => ({
        id: "ag-deny-retry",
        subscribe: (cb) => { updateListeners1.add(cb as (u: unknown) => void); return () => updateListeners1.delete(cb as (u: unknown) => void); },
        timeline: { subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }), refetch: async () => ({ entries: [] }) }, // 对齐真实 SDK timeline.subscribe 返回形态
        run: async () => { // 驱动首次抛错、二次发送后宿主消解确认、三次重复跳过完整链路
          const emitPendingUpsert = () => { // 推送含 pendingPermissions 的真实 SDK upsert
            for (const cb of updateListeners1) { // 通知订阅者
              cb({ kind: "upsert", agent: { id: "ag-deny-retry", pendingPermissions: [{ id: "perm-flaky-1", name: "edit_file" }] } }); // 挂起权限快照
            } // 结束遍历
          }; // 结束 emitPendingUpsert
          const emitClearedUpsert = () => { // 推送已消解该权限 ID 的真实 SDK upsert
            for (const cb of updateListeners1) { // 通知订阅者
              cb({ kind: "upsert", agent: { id: "ag-deny-retry", pendingPermissions: [] } }); // 宿主真实消解确认
            } // 结束遍历
          }; // 结束 emitClearedUpsert
          emitPendingUpsert(); // 第 1 次触发 -> 模拟 RPC 抛错
          await new Promise((r) => setTimeout(r, 20)); // 等待首次失败回落
          emitPendingUpsert(); // 第 2 次触发 -> 发送成功进入 awaitingHostConfirmIds
          await new Promise((r) => setTimeout(r, 20)); // 等待发送完成
          emitClearedUpsert(); // 宿主回推空 pendingPermissions 确认已消解 -> 移入 confirmedDeniedIds
          await new Promise((r) => setTimeout(r, 10)); // 等待确认处理
          emitPendingUpsert(); // 第 3 次触发 -> 已确认拒绝，必须跳过不再重复 deny
          await new Promise((r) => setTimeout(r, 10)); // 等待稳定
          return { lastMessage: makeValidPlanJson() }; // 正常结束
        }, // 结束 run
        respondToPermission: async () => { // 首次抛错，第二次起成功发包
          denyAttempts += 1; // 递增计数
          if (denyAttempts === 1) throw new Error("transient rpc timeout"); // 模拟首次投递失败
        },
        archive: async () => ({ archivedAt: new Date().toISOString() }), // 返回真实 SDK { archivedAt }
      }),
    },
  }; // 结束 retryPaseo

  const evRetry: AiPlanEvent[] = []; // 收集事件
  await runAiPlanJob(
    { jobId: "job-p109-retry", requirementText: "修改 orders 仓库接口逻辑", autoCreate: false },
    { push: async (ev) => { evRetry.push(ev); }, signal: new AbortController().signal },
    { paseo: retryPaseo, settings: makeSettings(), permissionDenyConfirmTimeoutMs: 200, hydratePlanFn: async (plan, auto) => ({ plan, gate: evaluatePlanGate(plan, auto) }) },
  );
  assert.equal(denyAttempts, 2, "首次 deny 失败后同 requestId 必须重试，宿主确认消解后第 3 帧不再重复调用");
  const denyWarnings = evRetry.filter((e) => e.type === "warning" && e.code === "permission_denied"); // 提取拒绝告警
  assert.equal(denyWarnings.length, 1, "仅在宿主真实确认消解后发出 1 次 permission_denied 告警");
  assert.equal(evRetry.some((e) => e.type === "plan_ready"), true, "宿主确认后应正常完成规划");

  // 场景 2（CR-P1-09 核心反例）：respondToPermission 静默 resolve 但宿主 pendingPermissions 仍残留该 ID -> 不误记 confirmed、自动触发重投；随后宿主从 pendingPermissions 移除 -> 确认成功
  let silentRecoverAttempts = 0; // 记录静默场景重投次数
  const updateListenersSilentOk = new Set<(u: unknown) => void>(); // 订阅集
  let secondAttemptSeen!: () => void; // 同步等待第 2 次重投发生
  const secondAttemptPromise = new Promise<void>((r) => { secondAttemptSeen = r; }); // 同步信号
  const silentRecoverPaseo: AiPlannerPaseoApi = {
    ...retryPaseo,
    agents: {
      create: async () => ({
        id: "ag-deny-silent-recover",
        subscribe: (cb) => { updateListenersSilentOk.add(cb as (u: unknown) => void); return () => updateListenersSilentOk.delete(cb as (u: unknown) => void); },
        timeline: { subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }), refetch: async () => ({ entries: [] }) },
        run: async () => { // 推送权限后先保持残留，待第 2 次重投后再模拟宿主清空 pendingPermissions 确认
          for (const cb of updateListenersSilentOk) { // 推送待审批权限
            cb({ kind: "upsert", agent: { id: "ag-deny-silent-recover", pendingPermissions: [{ id: "perm-silent-ok", name: "edit_file" }] } });
          } // 结束推送
          await new Promise((r) => setTimeout(r, 20)); // 等待首次 respondToPermission 静默 resolve
          // 推送一帧仍包含 perm-silent-ok 的 upsert：绝不能误标 confirmed
          for (const cb of updateListenersSilentOk) {
            cb({ kind: "upsert", agent: { id: "ag-deny-silent-recover", pendingPermissions: [{ id: "perm-silent-ok", name: "edit_file" }] } });
          }
          await secondAttemptPromise; // 等待确认窗口到期自动触发第 2 次重投
          await new Promise((r) => setTimeout(r, 10)); // 等待第 2 次发包完成
          for (const cb of updateListenersSilentOk) { // 宿主此时真实消解该权限并从 pendingPermissions 移除
            cb({ kind: "upsert", agent: { id: "ag-deny-silent-recover", pendingPermissions: [] } });
          } // 结束消解通知
          await new Promise((r) => setTimeout(r, 20)); // 等待状态收敛
          return { lastMessage: makeValidPlanJson() }; // 规划完成
        },
        respondToPermission: async () => { // 静默返回（模拟 suppressSendErrors）
          silentRecoverAttempts += 1; // 递增计数
          if (silentRecoverAttempts === 2) secondAttemptSeen(); // 通知主流程已触发第 2 次重投
        },
        archive: async () => ({ archivedAt: new Date().toISOString() }),
      }),
    },
  }; // 结束 silentRecoverPaseo

  const evSilentRecover: AiPlanEvent[] = []; // 收集事件
  await runAiPlanJob(
    { jobId: "job-p109-silent-recover", requirementText: "修改 orders 仓库接口逻辑", autoCreate: false },
    { push: async (ev) => { evSilentRecover.push(ev); }, signal: new AbortController().signal },
    { paseo: silentRecoverPaseo, settings: makeSettings(), permissionDenyConfirmTimeoutMs: 40, hydratePlanFn: async (plan, auto) => ({ plan, gate: evaluatePlanGate(plan, auto) }) },
  );
  assert.equal(silentRecoverAttempts, 2, "静默返回但宿主未消解时必须触发有界重投，宿主移除后停止重投");
  assert.equal(evSilentRecover.filter((e) => e.type === "warning" && e.code === "permission_denied").length, 1, "宿主真实移除该 ID 后应精确发出 1 次 permission_denied");
  assert.equal(evSilentRecover.some((e) => e.type === "plan_ready"), true, "宿主确认消解后应正常输出 plan_ready");

  // 场景 3（CR-P1-09 核心反例）：respondToPermission 每次都静默返回但宿主 pendingPermissions 始终残留 -> 自动重投达 3 次上限后立即中止并归档，绝不误报 confirmed
  let silentStuckAttempts = 0; // 记录静默未消解重投次数
  let silentStuckArchived = false; // 记录归档调用
  const updateListenersStuck = new Set<(u: unknown) => void>(); // 订阅集
  const silentStuckPaseo: AiPlannerPaseoApi = {
    ...retryPaseo,
    agents: {
      create: async () => ({
        id: "ag-deny-silent-stuck",
        subscribe: (cb) => { updateListenersStuck.add(cb as (u: unknown) => void); return () => updateListenersStuck.delete(cb as (u: unknown) => void); },
        timeline: { subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }), refetch: async () => ({ entries: [] }) },
        run: async () => { // 推送挂起权限后永不消解，等待 3 次确认窗口耗尽自动熔断
          for (const cb of updateListenersStuck) {
            cb({ kind: "upsert", agent: { id: "ag-deny-silent-stuck", pendingPermissions: [{ id: "perm-silent-stuck", name: "shell_exec" }] } });
          }
          return new Promise(() => {}); // 阻塞等待 3 次未确认熔断接管
        },
        respondToPermission: async () => { // 每次均静默 resolve（绝不抛错）但宿主从未消解
          silentStuckAttempts += 1; // 计数
        },
        archive: async () => { silentStuckArchived = true; return { archivedAt: new Date().toISOString() }; },
      }),
    },
  }; // 结束 silentStuckPaseo

  const evSilentStuck: AiPlanEvent[] = []; // 收集事件
  await runAiPlanJob(
    { jobId: "job-p109-silent-stuck", requirementText: "修改 orders 仓库接口逻辑", autoCreate: false },
    { push: async (ev) => { evSilentStuck.push(ev); }, signal: new AbortController().signal },
    { paseo: silentStuckPaseo, settings: makeSettings(), permissionDenyConfirmTimeoutMs: 30, hydratePlanFn: async (plan, auto) => ({ plan, gate: evaluatePlanGate(plan, auto) }) },
  );
  assert.equal(silentStuckAttempts, 3, "静默返回且宿主持续残留时必须重投至上限 3 次后熔断");
  assert.equal(silentStuckArchived, true, "3 次仍未获宿主确认必须立即归档 PlannerAgent");
  assert.equal(evSilentStuck.filter((e) => e.type === "warning" && e.code === "permission_denied").length, 0, "未获宿主消解确认前严禁误记 confirmed 或发出 permission_denied");
  assert.equal(evSilentStuck.some((e) => e.type === "failed"), true, "3 次未获宿主确认必须输出 failed 终态");

  // 场景 4：同一 requestId 连续 3 次 deny 均抛错 -> 达重试上限立即 Fail-Closed 中止、归档并报 failed
  let failAlwaysAttempts = 0; // 记录失败次数
  let failAlwaysArchived = false; // 记录归档
  const updateListeners2 = new Set<(u: unknown) => void>(); // 订阅集合
  const abortPaseo: AiPlannerPaseoApi = {
    ...retryPaseo,
    agents: {
      create: async () => ({
        id: "ag-deny-abort",
        subscribe: (cb) => { updateListeners2.add(cb as (u: unknown) => void); return () => updateListeners2.delete(cb as (u: unknown) => void); },
        timeline: { subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }), refetch: async () => ({ entries: [] }) }, // 对齐真实 SDK timeline.subscribe 返回形态
        run: async () => { // 持续触发 3 次 deny 失败后阻塞等待熔断胜出
          for (let i = 0; i < 3; i += 1) { // 推送 3 帧触发 3 次失败
            for (const cb of updateListeners2) { // 通知所有订阅者
              cb({ kind: "upsert", agent: { id: "ag-deny-abort", pendingPermissions: [{ id: "perm-hard-fail", name: "shell_exec" }] } }); // 模拟持续挂起权限
            } // 结束遍历
            await new Promise((r) => setTimeout(r, 15)); // 等待当次失败落地
          } // 结束循环
          return new Promise(() => {}); // 阻塞验证 deny 熔断立即接管并中止
        }, // 结束 run
        respondToPermission: async () => { // 每次都抛错
          failAlwaysAttempts += 1; // 计数
          throw new Error("permission rpc unavailable"); // 模拟持续故障
        },
        archive: async () => { failAlwaysArchived = true; return { archivedAt: new Date().toISOString() }; }, // 标记归档并返回真实 SDK { archivedAt }
      }),
    },
  }; // 结束 abortPaseo

  const evAbort: AiPlanEvent[] = []; // 收集事件
  await runAiPlanJob(
    { jobId: "job-p109-abort", requirementText: "修改 orders 仓库接口逻辑", autoCreate: false },
    { push: async (ev) => { evAbort.push(ev); }, signal: new AbortController().signal },
    { paseo: abortPaseo, settings: makeSettings(), hydratePlanFn: async (plan, auto) => ({ plan, gate: evaluatePlanGate(plan, auto) }) },
  );
  assert.equal(failAlwaysAttempts, 3, "应严格在达到 MAX_PERMISSION_DENY_ATTEMPTS=3 次失败后熔断");
  assert.equal(failAlwaysArchived, true, "deny 连续失败超限必须归档 PlannerAgent");
  assert.equal(evAbort.filter((e) => e.type === "warning" && e.code === "permission_denied").length, 0, "未确认成功前绝不得谎报 permission_denied");
  assert.equal(evAbort.some((e) => e.type === "failed"), true, "超限后必须输出 failed 终态");

  // 场景 5（CR-P1-09 显微反例 ①）：单帧权限请求首次 RPC 失败且无后续重复帧 -> 主动短延时重投成功（5a）或连败 3 次自动归档（5b）
  let singleFrameRecoverAttempts = 0; // 记录单帧恢复重投次数
  const updateListenersSingleOk = new Set<(u: unknown) => void>(); // 订阅集
  let singleRecoverSecondSent!: () => void; // 通知第 2 次自动重投已触发
  const singleRecoverSecondPromise = new Promise<void>((r) => { singleRecoverSecondSent = r; }); // 同步信号
  const singleFrameRecoverPaseo: AiPlannerPaseoApi = {
    ...retryPaseo,
    agents: {
      create: async () => ({
        id: "ag-deny-single-recover",
        subscribe: (cb) => { updateListenersSingleOk.add(cb as (u: unknown) => void); return () => updateListenersSingleOk.delete(cb as (u: unknown) => void); },
        timeline: { subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }), refetch: async () => ({ entries: [] }) },
        run: async () => { // 严格仅推送 1 帧 pendingPermissions，绝不再推送第二帧重复 upsert
          for (const cb of updateListenersSingleOk) {
            cb({ kind: "upsert", agent: { id: "ag-deny-single-recover", pendingPermissions: [{ id: "perm-single-ok", name: "edit_file" }] } }); // 唯一权限帧
          }
          await singleRecoverSecondPromise; // 等待内部短延时重投定时器自动发起第 2 次尝试（无后续重复帧）
          await new Promise((r) => setTimeout(r, 10)); // 等待第 2 次发包完成进入 awaitingHostConfirmIds
          for (const cb of updateListenersSingleOk) { // 宿主消解该权限并回推空列表确认
            cb({ kind: "upsert", agent: { id: "ag-deny-single-recover", pendingPermissions: [] } });
          }
          return { lastMessage: makeValidPlanJson() }; // 正常产出合法规划
        },
        respondToPermission: async () => { // 第 1 次抛错，第 2 次自动重投成功
          singleFrameRecoverAttempts += 1; // 递增计数
          if (singleFrameRecoverAttempts === 1) throw new Error("single-frame transient rpc failure"); // 模拟首次 RPC 失败
          singleRecoverSecondSent(); // 标记第 2 次主动重投已触发
        },
        archive: async () => ({ archivedAt: new Date().toISOString() }),
      }),
    },
  }; // 结束 singleFrameRecoverPaseo

  const evSingleOk: AiPlanEvent[] = []; // 收集事件
  await runAiPlanJob(
    { jobId: "job-p109-single-recover", requirementText: "修改 orders 仓库接口逻辑", autoCreate: false },
    { push: async (ev) => { evSingleOk.push(ev); }, signal: new AbortController().signal },
    { paseo: singleFrameRecoverPaseo, settings: makeSettings(), permissionDenyConfirmTimeoutMs: 60, hydratePlanFn: async (plan, auto) => ({ plan, gate: evaluatePlanGate(plan, auto) }) },
  );
  assert.equal(singleFrameRecoverAttempts, 2, "单帧权限请求首次失败且无后续重复帧时必须通过短延时定时器自动重投成功");
  assert.equal(evSingleOk.filter((e) => e.type === "warning" && e.code === "permission_denied").length, 1, "单帧自动重投并获宿主确认后应精确发出 1 次 permission_denied");
  assert.equal(evSingleOk.some((e) => e.type === "plan_ready"), true, "单帧自动重投获确认后应正常产出 plan_ready");

  let singleFrameExhaustAttempts = 0; // 记录单帧持续失败重投次数
  let singleFrameExhaustArchived = false; // 记录归档调用
  const updateListenersSingleFail = new Set<(u: unknown) => void>(); // 订阅集
  const singleFrameExhaustPaseo: AiPlannerPaseoApi = {
    ...retryPaseo,
    agents: {
      create: async () => ({
        id: "ag-deny-single-exhaust",
        subscribe: (cb) => { updateListenersSingleFail.add(cb as (u: unknown) => void); return () => updateListenersSingleFail.delete(cb as (u: unknown) => void); },
        timeline: { subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }), refetch: async () => ({ entries: [] }) },
        run: async () => { // 严格仅推送 1 帧权限请求后挂起，验证自动重投 3 次超限熔断归档
          for (const cb of updateListenersSingleFail) {
            cb({ kind: "upsert", agent: { id: "ag-deny-single-exhaust", pendingPermissions: [{ id: "perm-single-fail", name: "shell_exec" }] } }); // 唯一权限帧
          }
          return new Promise(() => {}); // 阻塞等待主动短延时重投达 3 次上限自动熔断
        },
        respondToPermission: async () => { // 连续 3 次均抛错
          singleFrameExhaustAttempts += 1; // 计数
          throw new Error("single-frame persistent rpc error"); // 持续失败
        },
        archive: async () => { singleFrameExhaustArchived = true; return { archivedAt: new Date().toISOString() }; },
      }),
    },
  }; // 结束 singleFrameExhaustPaseo

  const evSingleFail: AiPlanEvent[] = []; // 收集事件
  await runAiPlanJob(
    { jobId: "job-p109-single-exhaust", requirementText: "修改 orders 仓库接口逻辑", autoCreate: false },
    { push: async (ev) => { evSingleFail.push(ev); }, signal: new AbortController().signal },
    { paseo: singleFrameExhaustPaseo, settings: makeSettings(), permissionDenyConfirmTimeoutMs: 40, hydratePlanFn: async (plan, auto) => ({ plan, gate: evaluatePlanGate(plan, auto) }) },
  );
  assert.equal(singleFrameExhaustAttempts, 3, "单帧权限请求连续抛错且无后续帧时必须自动重投至 3 次上限");
  assert.equal(singleFrameExhaustArchived, true, "单帧自动重投达 3 次上限必须立即归档 PlannerAgent");
  assert.equal(evSingleFail.filter((e) => e.type === "warning" && e.code === "permission_denied").length, 0, "未获确认前严禁误发 permission_denied");
  assert.equal(evSingleFail.some((e) => e.type === "failed"), true, "单帧重投耗尽必须输出 failed 终态");

  // 场景 6（CR-P1-09 显微反例 ②）：turn 提前完成产出合法 JSON 但权限拒绝尚未获宿主确认 -> 严禁抢发 plan_ready，等待确认后放行（6a）或超时未确认中止归档（6b）
  const updateListenersEarlyOk = new Set<(u: unknown) => void>(); // 订阅集
  let earlyOkConfirmed = false; // 记录宿主确认是否已发生
  let planReadySawUnconfirmed = false; // 哨兵：若在确认前就发出 plan_ready 则置 true
  const earlyTurnConfirmPaseo: AiPlannerPaseoApi = {
    ...retryPaseo,
    agents: {
      create: async () => ({
        id: "ag-deny-early-turn-ok",
        subscribe: (cb) => { updateListenersEarlyOk.add(cb as (u: unknown) => void); return () => updateListenersEarlyOk.delete(cb as (u: unknown) => void); },
        timeline: { subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }), refetch: async () => ({ entries: [] }) },
        run: async () => { // 推送权限请求后立即同步返回合法 JSON（此时 deny 尚在途/待宿主确认）
          for (const cb of updateListenersEarlyOk) {
            cb({ kind: "upsert", agent: { id: "ag-deny-early-turn-ok", pendingPermissions: [{ id: "perm-early-ok", name: "edit_file" }] } });
          }
          setTimeout(() => { // 延迟 45ms 后宿主才回推消解确认（远晚于 turn 返回时刻）
            earlyOkConfirmed = true; // 标记宿主已确认
            for (const cb of updateListenersEarlyOk) {
              cb({ kind: "upsert", agent: { id: "ag-deny-early-turn-ok", pendingPermissions: [] } });
            }
          }, 45);
          return { lastMessage: makeValidPlanJson() }; // turn 立即提前返回合法 JSON
        },
        respondToPermission: async () => { // 模拟发包耗时 15ms 后进入 awaitingHostConfirmIds
          await new Promise((r) => setTimeout(r, 15));
        },
        archive: async () => ({ archivedAt: new Date().toISOString() }),
      }),
    },
  }; // 结束 earlyTurnConfirmPaseo

  const evEarlyOk: AiPlanEvent[] = []; // 收集事件
  await runAiPlanJob(
    { jobId: "job-p109-early-turn-ok", requirementText: "修改 orders 仓库接口逻辑", autoCreate: false },
    {
      push: async (ev) => {
        if (ev.type === "plan_ready" && !earlyOkConfirmed) planReadySawUnconfirmed = true; // 断言发布 plan_ready 时刻宿主必须已完成确认
        evEarlyOk.push(ev);
      },
      signal: new AbortController().signal,
    },
    { paseo: earlyTurnConfirmPaseo, settings: makeSettings(), permissionDenyConfirmTimeoutMs: 120, hydratePlanFn: async (plan, auto) => ({ plan, gate: evaluatePlanGate(plan, auto) }) },
  );
  assert.equal(planReadySawUnconfirmed, false, "turn 提前产出合法 JSON 时严禁在宿主确认权限拒绝之前抢先发布 plan_ready");
  assert.equal(earlyOkConfirmed, true, "必须等到宿主确认权限消解后才放行成功终态");
  assert.equal(evEarlyOk.filter((e) => e.type === "warning" && e.code === "permission_denied").length, 1, "宿主确认后应先记录 1 次 permission_denied");
  assert.equal(evEarlyOk.some((e) => e.type === "plan_ready"), true, "宿主确认后应正常发布 plan_ready");

  let earlyFailAttempts = 0; // 记录 turn 提前返回但永不确认场景的重投次数
  let earlyFailArchived = false; // 记录归档调用
  const updateListenersEarlyFail = new Set<(u: unknown) => void>(); // 订阅集
  const earlyTurnAbortPaseo: AiPlannerPaseoApi = {
    ...retryPaseo,
    agents: {
      create: async () => ({
        id: "ag-deny-early-turn-abort",
        subscribe: (cb) => { updateListenersEarlyFail.add(cb as (u: unknown) => void); return () => updateListenersEarlyFail.delete(cb as (u: unknown) => void); },
        timeline: { subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }), refetch: async () => ({ entries: [] }) },
        run: async () => { // 推送权限请求后立即返回合法 JSON，且宿主永不确认消解
          for (const cb of updateListenersEarlyFail) {
            cb({ kind: "upsert", agent: { id: "ag-deny-early-turn-abort", pendingPermissions: [{ id: "perm-early-stuck", name: "shell_exec" }] } });
          }
          return { lastMessage: makeValidPlanJson() }; // turn 立即提前返回合法 JSON
        },
        respondToPermission: async () => { // 每次静默返回但宿主从不消解
          earlyFailAttempts += 1; // 计数
        },
        archive: async () => { earlyFailArchived = true; return { archivedAt: new Date().toISOString() }; },
      }),
    },
  }; // 结束 earlyTurnAbortPaseo

  const evEarlyFail: AiPlanEvent[] = []; // 收集事件
  await runAiPlanJob(
    { jobId: "job-p109-early-turn-abort", requirementText: "修改 orders 仓库接口逻辑", autoCreate: false },
    { push: async (ev) => { evEarlyFail.push(ev); }, signal: new AbortController().signal },
    { paseo: earlyTurnAbortPaseo, settings: makeSettings(), permissionDenyConfirmTimeoutMs: 30, hydratePlanFn: async (plan, auto) => ({ plan, gate: evaluatePlanGate(plan, auto) }) },
  );
  assert.equal(earlyFailAttempts, 3, "turn 提前完成且宿主始终不确认时不得清掉计时器，必须重投至 3 次上限");
  assert.equal(earlyFailArchived, true, "turn 提前完成但权限拒绝未获确认超限时必须归档 PlannerAgent");
  assert.equal(evEarlyFail.some((e) => e.type === "plan_ready"), false, "权限拒绝未获宿主确认时严禁抢发 plan_ready");
  assert.equal(evEarlyFail.filter((e) => e.type === "warning" && e.code === "permission_denied").length, 0, "未获宿主确认绝不得发出 permission_denied");
  assert.equal(evEarlyFail.some((e) => e.type === "failed"), true, "未获宿主确认超限必须中止并输出 failed 终态");
});

test("CR-P1-10: 纯外链/纯单号/纯 Markdown 链接（含嵌套方括号显示名）输入即使模型撒谎 hasSubstantiveText=true 仍强制判定为 false 并阻断确认", async () => { // 改动原因：补齐 CR-P1-10 嵌套成对方括号 Markdown 链接显示名整体剥除反例测试；业务背景：无论输入为纯单号、简单 Markdown 链接、嵌套方括号 Markdown 链接（如 [[MRA-100] 订单重构](https://...) 或 [外[内]标](https://...)）还是尖括号裸链，外链查询失败且模型撒谎 hasSubstantiveText=true 并预选有效仓时仍强制 PreviewBlocked；影响范围：server/ai-planner.ts、shared/schema.ts
  const externalOnlyInputs = [ // 覆盖纯单号、简单/嵌套方括号 Markdown 链接与尖括号裸链
    { label: "ticket-id", text: "MRA-4821", rawRef: "MRA-4821" }, // 纯单号
    { label: "markdown-link", text: "[订单中心重构需求](https://cooper.example.com/doc/123)", rawRef: "https://cooper.example.com/doc/123" }, // 带业务显示名的纯 Markdown 链接
    { label: "nested-bracket-md-ticket", text: "[[MRA-100] 订单重构](https://cooper.example.com/doc/1)", rawRef: "https://cooper.example.com/doc/1" }, // 嵌套方括号单号前缀 Markdown 链接（CR-P1-10 R3 反例）
    { label: "nested-bracket-md-inner", text: "[外[内]标](https://cooper.example.com/doc/2)", rawRef: "https://cooper.example.com/doc/2" }, // 内嵌成对方括号显示名 Markdown 链接（CR-P1-10 R3 反例）
    { label: "angle-link", text: "<https://cooper.example.com/doc/123>", rawRef: "https://cooper.example.com/doc/123" }, // 裸尖括号外链
  ]; // 结束输入矩阵
  for (const sample of externalOnlyInputs) { // 遍历三类纯外链输入
    for (const modelClaim of [true, false]) { // 分别测试模型谎报 true 与如实报 false 两种情况
      const harness = createMockPlannerHarness({ // 构造模型返回失败外链 + 有效预选仓的桩
        onRunTurn: async () => ({
          lastMessage: makeValidPlanJson({
            hasSubstantiveText: modelClaim, // 关键对比：模型自报 true 或 false
            externalRefs: [{ raw: sample.rawRef, kind: "doc", status: "failed", error: "mcp_unavailable" }], // 外链读取失败
          }),
        }),
      });
      const events: AiPlanEvent[] = []; // 收集规划事件
      await runAiPlanJob(
        { jobId: `job-p110-${sample.label}-${String(modelClaim)}`, requirementText: sample.text, autoCreate: true }, // 纯外链输入 + 开启免确认直建
        { push: async (ev) => { events.push(ev); }, signal: new AbortController().signal },
        { paseo: harness.paseo, settings: makeSettings(), hydratePlanFn: async (plan, auto) => ({ plan, gate: evaluatePlanGate(plan, auto) }) },
      );
      const readyEv = events.find((e) => e.type === "plan_ready"); // 读取最终规划事件
      assert.ok(readyEv && readyEv.type === "plan_ready"); // 断言规划完成
      assert.equal(readyEv.plan.hasSubstantiveText, false, `${sample.label} 即使模型返回 ${String(modelClaim)} 也必须确定性覆盖为 false`);
      assert.equal(readyEv.gate.targetState, "PreviewBlocked", `${sample.label} 外链失败在模型返回 ${String(modelClaim)} 时必须强制 PreviewBlocked`);
      assert.equal(readyEv.gate.canConfirm, false, `${sample.label} 未人工解锁或补充正文前严禁确认创建`);
      assert.equal(readyEv.gate.downgradedFromAutoCreate, true, `${sample.label} 免确认直建必须被强制降级停留在预览页`);
      assert.ok(readyEv.gate.totalBlockingCount >= 1, `${sample.label} 阻断总数必须至少为 1`);
      assert.match(readyEv.gate.downgradeReason ?? "", /外部需求引用读取失败且缺少实质需求正文/, `${sample.label} 降级文案必须明确指出纯外链失败无实质正文`);
      const tamperedGate = evaluatePlanGate({ ...readyEv.plan, hasSubstantiveText: true }, true); // 纵深防御：绕过归一化篡改 hasSubstantiveText=true 仍必须阻断
      assert.equal(tamperedGate.targetState, "PreviewBlocked", `${sample.label} evaluatePlanGate 自身必须拒绝伪造 hasSubstantiveText=true 绕过`);
      assert.equal(tamperedGate.canConfirm, false, `${sample.label} evaluatePlanGate 篡改测试下必须禁确认`);
      const unlockedGate = evaluatePlanGate({ ...readyEv.plan, externalOnlyFailedResolvedByUser: true }, true); // 仅用户手动解锁才放行（仍降级停留预览）
      assert.equal(unlockedGate.targetState, "PreviewReady", `${sample.label} 手动解锁后应放行至 PreviewReady`);
      assert.equal(unlockedGate.canConfirm, true, `${sample.label} 手动解锁后允许确认`);
    } // 结束模型真假对照
  } // 结束输入矩阵遍历
});
