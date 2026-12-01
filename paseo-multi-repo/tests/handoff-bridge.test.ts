import assert from "node:assert/strict"; // 改动原因：引入 Node 严格断言库校验 Handoff 契约；业务背景：TC-MRS001-17/19/21 单测基线；影响范围：tests/handoff-bridge.test.ts
import test from "node:test"; // 改动原因：使用仓库统一 node:test 运行器；业务背景：符合 paseo-multi-repo 测试规范；影响范围：tests/handoff-bridge.test.ts
import { createPaseoApi } from "@getpaseo/client"; // 改动原因：引入真实 Paseo SDK 0.18.1 createPaseoApi 验证 agents.create 组合 provider/model 参数解析路径（P0-03）；业务背景：杜绝手写 mock 掩盖真实 SDK 契约；影响范围：tests/handoff-bridge.test.ts
import type { MultiRepoMeta, UpgradedFromHandoff } from "../shared/schema"; // 改动原因：引入多仓元数据与持久化 Handoff 状态类型；业务背景：验证幂等落盘结构；影响范围：tests/handoff-bridge.test.ts
import { // 改动原因：引入待实现的自包含 handoff-bridge 核心导出；业务背景：TDD RED 先写断言驱动实现；影响范围：tests/handoff-bridge.test.ts
  executeUpgradeHandoff, // 跨工作区 Handoff 主编排函数
  isUnsupportedThinkingOptionError, // 精确 thinkingOptionId 降级错误判定函数
  redactSecrets, // 摘要敏感信息脱敏函数
  truncateUtf8Bytes, // 严格 UTF-8 字节截断函数
  type HandoffBridgePaseoApi, // Handoff 最小宿主 API 契约类型
} from "../server/handoff-bridge"; // 指向即将新建的 server/handoff-bridge.ts

/**
 * 改动原因：构造受控 Handoff 测试桩（MOCK-MRS001-06）；
 * 业务背景：支持按游标返回 520 条 timeline、页边界重叠、敏感 token、create 故障注入与 send 幂等账本校验；
 * 影响范围：tests/handoff-bridge.test.ts 全部测试用例。
 */
function createMockHandoffEnv(options?: { // 构造可编程 Handoff 测试环境与调用账本
  sourceSnapshot?: Record<string, unknown> | null; // 源会话 refresh 快照
  timelineEntries?: Array<{ seq: number; item: Record<string, unknown> }>; // 完整有序 timeline 列表
  overlapBoundary?: boolean; // 是否模拟分页边界重复返回 1 条条目以验证去重
  failTimeline?: Error; // 注入 timeline.refetch 失败异常
  createScript?: Array< // 每次 create 调用的脚本行为（成功或抛错）
    | { kind: "ok"; agentId: string } // 正常返回目标 Agent ID
    | { kind: "throw"; error: Error } // 直接抛出指定错误
    | { kind: "consume_then_throw"; agentId: string; error: Error } // 服务端已消费该幂等键但网络丢回包
  >;
  sendScript?: Array< // 每次 send 调用的脚本行为（成功或抛错）
    | { kind: "ok" } // 正常投递
    | { kind: "throw"; error: Error } // 接收前直接拒绝
    | { kind: "consume_then_throw"; error: Error } // 服务端已消费该 messageId 但丢回包
  >;
}) { // 返回 api 桩、调用轨迹与服务端持久化账本
  const ledger = { // 记录调用轨迹与服务端幂等消费账本
    refreshCalls: [] as string[], // 记录所有 refresh 调用的 agentId
    refetchCalls: [] as Array<Record<string, unknown>>, // 记录所有 timeline.refetch 入参
    createCalls: [] as Array<Record<string, unknown>>, // 记录所有 agents.create 入参
    sendCalls: [] as Array<{ agentId: string; text: string; messageId?: string }>, // 记录所有 agents.send 入参
    consumedCreateByKey: new Map<string, string>(), // 模拟服务端按 idempotencyKey 去重后的实际 Agent 创建记录
    consumedMessagesById: new Map<string, { agentId: string; text: string }>(), // 模拟服务端按 messageId 去重后的实际投递摘要
    createdAgentsCount: 0, // 实际在服务端创建的不重复 Agent 总数
    deliveredSummariesCount: 0, // 实际在服务端去重后消费的摘要条数
  }; // 结束账本初始化

  const entries = options?.timelineEntries ?? []; // 读取测试注入的 timeline 条目列表
  let createIdx = 0; // 当前 create 脚本游标
  let sendIdx = 0; // 当前 send 脚本游标

  const api: HandoffBridgePaseoApi = { // 构造满足 HandoffBridgePaseoApi 的受控桩
    workspaces: { // 工作区子接口
      ref(workspaceId: string) { // 按目标工作区 ID 返回句柄
        return { // 目标工作区句柄
          id: workspaceId, // 绑定工作区 ID
          agents: { // 目标工作区下创建 Agent 接口
            async create(createOpts: Record<string, unknown>) { // 模拟 workspaces.ref(id).agents.create
              ledger.createCalls.push({ workspaceId, ...createOpts }); // 记录本次 create 请求详情
              const key = String(createOpts.idempotencyKey ?? ""); // 提取幂等键
              const step = options?.createScript?.[createIdx++]; // 取当前脚本步骤
              if (step?.kind === "throw") { // 模拟接收前抛错或参数不支持
                throw step.error; // 抛出注入异常
              } // 结束 throw 分支
              if (step?.kind === "consume_then_throw") { // 模拟服务端已按幂等键建好会话但响应丢失
                if (!ledger.consumedCreateByKey.has(key)) { // 首次遇到该幂等键才实际落账
                  ledger.consumedCreateByKey.set(key, step.agentId); // 登记幂等键映射
                  ledger.createdAgentsCount += 1; // 递增实际创建计数
                } // 结束幂等去重判断
                throw step.error; // 模拟网络丢回包异常
              } // 结束 consume_then_throw 分支
              if (key && ledger.consumedCreateByKey.has(key)) { // 重试命中既有幂等键时直接返回已建会话
                return { id: ledger.consumedCreateByKey.get(key)! }; // 幂等复用既有目标 Agent ID
              } // 结束幂等复用判断
              const agentId = step?.kind === "ok" ? step.agentId : `lead-new-${ledger.createdAgentsCount + 1}`; // 确定返回的新会话 ID
              if (key) { // 登记幂等键映射
                ledger.consumedCreateByKey.set(key, agentId); // 保存幂等键到 Agent ID 的映射
              } // 结束登记
              ledger.createdAgentsCount += 1; // 递增实际创建的唯一 Agent 数
              return { id: agentId }; // 返回新会话句柄
            }, // 结束 agents.create 模拟
          }, // 结束 agents 子对象
        }; // 结束工作区句柄
      }, // 结束 workspaces.ref
    }, // 结束 workspaces 子接口
    agents: { // 会话子接口
      ref(agentId: string) { // 按会话 ID 返回句柄
        return { // 会话句柄
          async refresh() { // 模拟 agents.ref(id).refresh
            ledger.refreshCalls.push(agentId); // 记录 refresh 调用
            if (options?.sourceSnapshot === undefined) { // 未自定义时默认返回合法源会话快照
              return { // 返回 Paseo SDK 包装格式 { agent }
                agent: { // 合法源会话快照
                  id: agentId, // 会话 ID
                  workspaceId: "ws-source", // 所属源工作区
                  provider: "claude", // 模型提供方
                  model: "claude-sonnet-4", // 模型名称
                  currentModeId: "bypassPermissions", // 当前模式
                  thinkingOptionId: "high", // 思考强度选项
                  options: { fast_mode: true }, // 提供方选项
                  title: "支付重构主会话", // 会话标题
                  archivedAt: null, // 未归档
                  background: false, // 非后台会话
                  internal: false, // 非内部会话
                }, // 结束默认快照
              }; // 结束返回
            } // 结束默认快照分支
            return options.sourceSnapshot ? { agent: options.sourceSnapshot } : null; // 返回自定义快照或 null
          }, // 结束 refresh 模拟
          timeline: { // 时间线子接口
            async refetch(refetchOpts: Record<string, unknown> = {}) { // 模拟分页拉取 timeline
              ledger.refetchCalls.push({ agentId, ...refetchOpts }); // 记录 refetch 调用参数
              if (options?.failTimeline) { // 若注入 timeline 故障则抛错
                throw options.failTimeline; // 抛出注入错误
              } // 结束故障注入
              const direction = String(refetchOpts.direction ?? "tail"); // 读取拉取方向
              const limit = Number(refetchOpts.limit ?? 200); // 读取单页上限
              const cursor = refetchOpts.cursor as { epoch?: string; seq?: number } | undefined; // 读取游标
              const minSeq = entries.length > 0 ? entries[0]!.seq : 0; // 最小序号
              const maxSeq = entries.length > 0 ? entries[entries.length - 1]!.seq : 0; // 最大序号
              let slice: Array<{ seq: number; item: Record<string, unknown> }> = []; // 当前页结果切片
              if (direction === "tail") { // 尾部首页拉取
                slice = entries.slice(-limit); // 取尾部 limit 条
              } else if (direction === "before") { // 向更早历史翻页
                const beforeSeq = cursor?.seq ?? maxSeq + 1; // 提取截止序号
                const older = entries.filter((e) => (options?.overlapBoundary ? e.seq <= beforeSeq : e.seq < beforeSeq)); // 可选包含边界 1 条模拟页边界重叠
                slice = older.slice(-limit); // 取靠近边界的 limit 条
              } else if (direction === "after") { // 从头部向后拉取
                const afterSeq = cursor?.seq ?? 0; // 提取起始序号
                const newer = entries.filter((e) => e.seq > afterSeq); // 筛选大于游标的条目
                slice = newer.slice(0, limit); // 取前 limit 条
              } // 结束方向分支
              const firstSeq = slice.length > 0 ? slice[0]!.seq : minSeq; // 当前页首条序号
              const lastSeq = slice.length > 0 ? slice[slice.length - 1]!.seq : maxSeq; // 当前页末条序号
              return { // 返回完整 FetchAgentTimelinePayload 兼容结构
                epoch: "ep-1", // 固定时间线纪元
                window: { minSeq, maxSeq, nextSeq: maxSeq + 1 }, // 时间线窗口范围
                startCursor: slice.length > 0 ? { epoch: "ep-1", seq: firstSeq } : null, // 向上翻页游标
                endCursor: slice.length > 0 ? { epoch: "ep-1", seq: lastSeq } : null, // 向下翻页游标
                hasOlder: slice.length > 0 && firstSeq > minSeq, // 是否仍有更早条目
                hasNewer: slice.length > 0 && lastSeq < maxSeq, // 是否仍有更新条目
                entries: slice, // 当前页时间线条目
                error: null, // 无错误
              }; // 结束分页响应
            }, // 结束 refetch 模拟
          }, // 结束 timeline 子接口
          async send(text: string, sendOpts?: { messageId?: string }) { // 模拟两步投递摘要消息
            const messageId = sendOpts?.messageId; // 读取幂等消息 ID
            ledger.sendCalls.push({ agentId, text, messageId }); // 记录 send 调用
            const step = options?.sendScript?.[sendIdx++]; // 取当前脚本步骤
            if (step?.kind === "throw") { // 模拟接收前失败
              throw step.error; // 抛出异常且不落账
            } // 结束 throw 分支
            if (step?.kind === "consume_then_throw") { // 模拟服务端已消费该 messageId 但丢回包
              if (messageId && !ledger.consumedMessagesById.has(messageId)) { // 仅首次消费该 messageId 计入账本
                ledger.consumedMessagesById.set(messageId, { agentId, text }); // 落账已消费摘要
                ledger.deliveredSummariesCount += 1; // 递增去重后消费计数
              } // 结束幂等去重
              throw step.error; // 抛出丢回包网络错误
            } // 结束 consume_then_throw 分支
            if (!messageId || !ledger.consumedMessagesById.has(messageId)) { // 正常消费并按 messageId 去重
              if (messageId) { // 记录消息 ID 映射
                ledger.consumedMessagesById.set(messageId, { agentId, text }); // 写入消费账本
              } // 结束记录
              ledger.deliveredSummariesCount += 1; // 递增唯一投递计数
            } // 结束消费去重
          }, // 结束 send 模拟
        }; // 结束会话句柄
      }, // 结束 agents.ref
    }, // 结束 agents 子接口
  }; // 结束 api 桩定义

  return { api, ledger }; // 返回桩对象与对账账本
} // 结束 createMockHandoffEnv

/**
 * 改动原因：构造最小目标多仓元数据供 handoff-bridge 单元测试复用；
 * 业务背景：验证摘要渲染包含目标多仓标题/子仓信息并校验持久化回调写回结构；
 * 影响范围：tests/handoff-bridge.test.ts。
 */
function makeTargetMeta(): MultiRepoMeta { // 返回合法 MultiRepoMeta 测试夹具
  return { // 最小双仓多仓元数据
    version: 1, // Schema v1
    kind: "multi-repo", // 多仓标识
    slug: "pay-rollout", // 工作区 slug
    rootDir: "/tmp/multi/pay-rollout", // 聚合目录
    repos: [ // 两个成员子仓
      { // 源升级子仓
        id: "repo-1", // 子仓 ID
        projectId: "proj-api", // 项目 ID
        alias: "api", // 别名
        repoRoot: "/tmp/repos/api", // 主仓路径
        worktreePath: "/tmp/multi/pay-rollout/api", // worktree 路径
        baseBranch: "main", // 基准分支
        branch: "feat/pay-multi", // 新建分支
      }, // 结束源仓
      { // 追加子仓
        id: "repo-2", // 子仓 ID
        projectId: "proj-web", // 项目 ID
        alias: "web", // 别名
        repoRoot: "/tmp/repos/web", // 主仓路径
        worktreePath: "/tmp/multi/pay-rollout/web", // worktree 路径
        baseBranch: "main", // 基准分支
        branch: "feat/pay-multi", // 新建分支
      }, // 结束追加仓
    ], // 结束子仓列表
    reviewedHashes: {}, // 空已阅映射
    serviceAuditLog: [], // 空审计数组
    upgradedFrom: { // 初始升级溯源
      sourceWorkspaceId: "ws-source", // 源工作区 ID
      upgradedAt: "2026-12-01T00:00:00.000Z", // 升级时间戳
    }, // 结束溯源对象
  }; // 结束元数据构造
} // 结束 makeTargetMeta

test("MRS-001 T4-A handoff-bridge: TC-MRS001-17 首次来源正向校验拦截非法/跨工作区会话且零写入绑定", async () => { // 验证首次提交严格校验来源归属与资格
  const invalidCases: Array<{ label: string; snapshot: Record<string, unknown> | null }> = [ // 枚举 4 类非法源会话场景
    { label: "跨工作区会话", snapshot: { id: "ag-other", workspaceId: "ws-other", archivedAt: null, background: false, internal: false, provider: "claude" } }, // 异 workspace
    { label: "已归档会话", snapshot: { id: "ag-arch", workspaceId: "ws-source", archivedAt: "2026-11-30T00:00:00.000Z", background: false, internal: false, provider: "claude" } }, // 已归档
    { label: "后台会话", snapshot: { id: "ag-bg", workspaceId: "ws-source", archivedAt: null, background: true, internal: false, provider: "claude" } }, // background=true
    { label: "内部会话", snapshot: { id: "ag-int", workspaceId: "ws-source", archivedAt: null, background: false, internal: true, provider: "claude" } }, // internal=true
  ]; // 结束非法对照表

  for (const item of invalidCases) { // 逐一验证每类非法源会话均触发容错边界且零副作用
    const { api, ledger } = createMockHandoffEnv({ sourceSnapshot: item.snapshot }); // 构造该非法快照的桩
    const persistedStates: UpgradedFromHandoff[] = []; // 记录每次持久化写回的 handoff 状态
    const result = await executeUpgradeHandoff({ // 调用自包含 handoff 主入口
      paseo: api, // 注入受控桩
      targetWorkspaceId: "ws-target", // 目标新多仓 ID
      targetTitle: "支付改造多仓", // 目标多仓标题
      targetMeta: makeTargetMeta(), // 目标多仓元数据
      sourceWorkspaceId: "ws-source", // 源单仓 ID
      sourceAgentId: String(item.snapshot?.id ?? "ag-missing"), // 传入非法源会话 ID
      isRetry: false, // 首次升级路径
      persistHandoffState: async (next) => { // 收集持久化状态
        persistedStates.push(next); // 记录每次状态快照
      }, // 结束持久化回调
    }); // 结束 Handoff 调用

    assert.equal(result.status, "failed", `${item.label} 必须返回 failed`); // 校验返回失败状态
    assert.match(result.error ?? "", /\[UPGRADE_SOURCE_MISMATCH\]/, `${item.label} 必须返回 [UPGRADE_SOURCE_MISMATCH]`); // 校验错误码前缀
    assert.equal(ledger.refreshCalls.length, 1, `${item.label} 必须先调用一次 agents.ref(id).refresh`); // 校验先执行 refresh
    assert.equal(ledger.refetchCalls.length, 0, `${item.label} 严禁调用 timeline.refetch`); // 校验零 timeline 读取
    assert.equal(ledger.createCalls.length, 0, `${item.label} 严禁调用 agents.create`); // 校验零建会话
    assert.equal(ledger.sendCalls.length, 0, `${item.label} 严禁调用 agents.send`); // 校验零发送
    assert.ok(persistedStates.length >= 1, `${item.label} 应落盘失败态以便前端展示`); // 校验落盘失败态
    for (const state of persistedStates) { // 严格校验任意落盘快照均未写入非法 sourceAgentId
      assert.equal(state.sourceAgentId, undefined, `${item.label} 严禁将非法 ID 写入 handoff.sourceAgentId`); // 校验不持久化非法绑定
    } // 结束落盘快照核验
  } // 结束全非法场景循环
}); // 结束 TC-MRS001-17 首次正向校验测试

test("MRS-001 T4-A handoff-bridge: TC-MRS001-19 500+15 分页去重、脱敏 <=4KB、thinkingOptionId 精确降级与两步 send 幂等", async () => { // 完整覆盖 TC-MRS001-19 核心要求
  // 1. 构造 520 条有序 timeline（含前 15 条头部标记、敏感 token 与多字节中文字符）
  const timelineEntries: Array<{ seq: number; item: Record<string, unknown> }> = []; // 初始化 520 条时间线夹具
  for (let seq = 1; seq <= 520; seq++) { // 按序号 1..520 顺序生成条目
    const text = // 组装包含头部标记、敏感凭据与中文长文本的条目内容
      seq <= 15 // 前 15 条写入头部标识用于验证截断补头
        ? `HEAD_MARKER_${seq} 初始化架构目标与约束` // 头部需求锚点
        : seq === 518 // 尾部附近注入支持脱敏模式的合成凭据
          ? "排查接口鉴权: Authorization: Bearer QA_FAKE_TOKEN_001 且 api_key=QA_FAKE_TOKEN_001" // 合成敏感凭据文本
          : `第 ${seq} 轮上下文进展：校验多仓拓扑与服务拆分边界`; // 普通多字节中文对话
    timelineEntries.push({ // 追加时间线条目
      seq, // 递增序号
      item: { // 模拟 Paseo 协议消息结构
        type: seq % 2 === 1 ? "user_message" : "assistant_message", // 交替用户与助手消息
        text, // 消息正文
      }, // 结束 item
    }); // 结束条目追加
  } // 结束 520 条构造

  // 2. 验证精确 thinkingOptionId 降级 + 首次 send 已消费丢回包后同 messageId 重试
  const { api, ledger } = createMockHandoffEnv({ // 构造带页边界重叠与精确降级脚本的桩
    timelineEntries, // 注入 520 条时间线
    overlapBoundary: true, // 开启页边界重叠验证去重
    createScript: [ // 首次 create 报不支持 thinkingOptionId，二次降级成功
      { kind: "throw", error: new Error("Provider does not support thinkingOptionId: high") }, // 明确不支持 thinkingOptionId
      { kind: "ok", agentId: "lead-upgraded-1" }, // 剥离 thinkingOptionId 后成功创建
    ], // 结束 create 脚本
    sendScript: [ // 首次 send 服务端已消费但丢回包，二次复用同一 messageId 成功
      { kind: "consume_then_throw", error: new Error("socket hang up after delivery") }, // 模拟接收后丢回包
      { kind: "ok" }, // 同 messageId 重试成功
    ], // 结束 send 脚本
  }); // 结束测试桩构造

  const persistedTimeline: Array<{ step: string; state: UpgradedFromHandoff }> = []; // 记录持久化时序账本
  const result = await executeUpgradeHandoff({ // 执行完整 Handoff 流程
    paseo: api, // 注入受控桩
    targetWorkspaceId: "ws-target", // 目标新多仓 ID
    targetTitle: "支付改造多仓", // 目标多仓标题
    targetMeta: makeTargetMeta(), // 目标多仓元数据
    sourceWorkspaceId: "ws-source", // 源单仓 ID
    sourceAgentId: "ag-main-1", // 合法源主会话 ID
    isRetry: false, // 首次升级
    persistHandoffState: async (next) => { // 追踪每次持久化顺序（create 前、create 后、send 后）
      persistedTimeline.push({ // 记录持久化节点及当前 create/send 次数
        step: `create=${ledger.createCalls.length},send=${ledger.sendCalls.length}`, // 精确记录持久化发生时刻
        state: { ...next }, // 拷贝状态快照
      }); // 结束记录
    }, // 结束持久化回调
  }); // 结束执行

  assert.equal(result.status, "succeeded", "降级建会话并重试投递后应成功"); // 校验最终状态
  assert.equal(result.newAgentId, "lead-upgraded-1", "应返回新建目标 Lead ID"); // 校验新会话 ID
  assert.equal(ledger.createCalls.length, 2, "仅在明确不支持 thinkingOptionId 时触发 1 次降级 create"); // 校验 create 次数
  assert.equal(ledger.createCalls[0]!.idempotencyKey, "upgrade-handoff:ws-target:ag-main-1", "首次 create 必须使用稳定幂等键"); // 校验首次幂等键
  assert.equal(ledger.createCalls[1]!.idempotencyKey, "upgrade-handoff:ws-target:ag-main-1-no-thinking", "降级 create 必须使用 -no-thinking 幂等键"); // 校验降级幂等键
  assert.equal((ledger.createCalls[1]!.config as Record<string, unknown>).thinkingOptionId, undefined, "降级 create 必须剥离 thinkingOptionId"); // 校验剥离思考强度
  const labels = ledger.createCalls[1]!.labels as Record<string, string>; // 读取兼容标签
  assert.equal(labels["context-handoff.from-agent"], "ag-main-1", "必须写入 context-handoff.from-agent 兼容标签"); // 校验来源会话标签
  assert.equal(labels["paseo.session-role"], "main", "必须写入 paseo.session-role=main 标签"); // 校验主控角色标签
  assert.equal(labels["paseo.multi-repo.upgraded-from-workspace"], "ws-source", "必须写入来源工作区标签"); // 校验来源工作区标签

  // 校验持久化顺序：create 前已落盘 idempotencyKey/messageId，create 后 send 前已落盘 targetAgentId
  const beforeCreatePersist = persistedTimeline.find((p) => p.step === "create=0,send=0"); // 查找 create 前落盘记录
  assert.ok(beforeCreatePersist, "首次 create 前必须先持久化 idempotencyKey 与 messageId"); // 校验先落盘幂等字段
  assert.equal(beforeCreatePersist!.state.idempotencyKey, "upgrade-handoff:ws-target:ag-main-1"); // 校验落盘幂等键
  assert.ok(beforeCreatePersist!.state.messageId, "首次 create 前必须持久化 messageId"); // 校验落盘 messageId
  const afterCreateBeforeSend = persistedTimeline.find((p) => p.step === "create=2,send=0"); // 查找 create 成功后 send 前落盘记录
  assert.ok(afterCreateBeforeSend, "create 成功后必须先持久化 targetAgentId 再调用 send"); // 校验先落盘 targetAgentId
  assert.equal(afterCreateBeforeSend!.state.targetAgentId, "lead-upgraded-1"); // 校验落盘目标会话 ID
  const finalPersisted = persistedTimeline[persistedTimeline.length - 1]!.state; // 取最终持久化记录
  assert.equal(finalPersisted.status, "succeeded", "最终必须持久化 status=succeeded"); // 校验终态

  // 校验两步 send 使用同一 messageId 且消费端去重后仅 1 条摘要
  assert.equal(ledger.sendCalls.length, 2, "首次 send 异常后应复用同 messageId 重试 1 次"); // 校验重试次数
  assert.equal(ledger.sendCalls[0]!.messageId, beforeCreatePersist!.state.messageId, "首次 send 必须使用持久化的 messageId"); // 校验首次 messageId
  assert.equal(ledger.sendCalls[1]!.messageId, ledger.sendCalls[0]!.messageId, "重试 send 必须复用同一 messageId"); // 校验重试 messageId 一致
  assert.equal(ledger.deliveredSummariesCount, 1, "服务端按 messageId 去重后消费端仅保留 1 条摘要"); // 校验去重消费计数

  // 校验 500+15 分页、头部标记保留、敏感信息脱敏与 <= 4096 UTF-8 字节
  assert.ok(ledger.refetchCalls.some((c) => c.direction === "tail"), "必须包含 tail 拉取"); // 校验 tail 游标
  assert.ok(ledger.refetchCalls.some((c) => c.direction === "before"), "超单页上限时必须包含 before 翻页"); // 校验 before 游标
  assert.ok(ledger.refetchCalls.some((c) => c.direction === "after"), "超过 500 条截断时必须补拉头部 15 条"); // 校验补头拉取
  const sentSummary = ledger.sendCalls[0]!.text; // 获取实际发送摘要全文
  assert.ok(Buffer.byteLength(sentSummary, "utf8") <= 4096, "摘要 UTF-8 字节数必须 <= 4096"); // 校验严格字节上限
  assert.ok(!sentSummary.includes("QA_FAKE_TOKEN_001"), "敏感 token 必须彻底脱敏消失"); // 校验脱敏彻底
  assert.ok(sentSummary.includes("HEAD_MARKER_1"), "截断补头时必须保留头部关键上下文"); // 校验补头保留

  // 3. 验证一般超时/网络错误绝不触发第二条降级 create
  const networkEnv = createMockHandoffEnv({ // 构造一般连接超时故障桩
    timelineEntries: timelineEntries.slice(-5), // 少量条目即可
    createScript: [ // 注入一般连接超时错误
      { kind: "throw", error: new Error("ETIMEDOUT: daemon request timed out") }, // 一般超时，非 thinkingOptionId 报错
    ], // 结束脚本
  }); // 结束桩构造
  const netResult = await executeUpgradeHandoff({ // 执行 Handoff
    paseo: networkEnv.api, // 注入网络错误桩
    targetWorkspaceId: "ws-target-net", // 目标工作区 ID
    targetTitle: "网络超时对照", // 标题
    targetMeta: makeTargetMeta(), // 元数据
    sourceWorkspaceId: "ws-source", // 源工作区 ID
    sourceAgentId: "ag-main-1", // 源会话 ID
    isRetry: false, // 首次升级
    persistHandoffState: async () => {}, // 空持久化回调
  }); // 结束调用
  assert.equal(netResult.status, "failed", "一般网络超时应返回 failed"); // 校验返回失败
  assert.equal(networkEnv.ledger.createCalls.length, 1, "一般网络超时绝不得触发第二条 -no-thinking 降级 create"); // 校验禁止误降级
  assert.equal(isUnsupportedThinkingOptionError(new Error("ETIMEDOUT")), false, "超时不应被判定为 thinkingOptionId 错误"); // 校验纯函数边界
  assert.equal(isUnsupportedThinkingOptionError(new Error("Invalid thinkingOptionId")), true, "明确 thinkingOptionId 报错应返回 true"); // 校验纯函数正例
  assert.ok(!redactSecrets("Bearer QA_FAKE_TOKEN_001 cookie=sid_123").includes("QA_FAKE_TOKEN_001"), "redactSecrets 必须遮盖 Bearer token"); // 校验脱敏辅助
  assert.ok(Buffer.byteLength(truncateUtf8Bytes("中".repeat(2000), 4096), "utf8") <= 4096, "truncateUtf8Bytes 必须严格守住多字节 UTF-8 上限"); // 校验多字节截断
}); // 结束 TC-MRS001-19 测试

test("MRS-001 T4-A handoff-bridge: TC-MRS001-21 部分成功后的续传（已有 targetAgentId 跳 create、已成功幂等直返）", async () => { // 验证 TC-MRS001-21 续传与已完成幂等
  const timelineEntries = [{ seq: 1, item: { type: "user_message", text: "保持接口向后兼容" } }]; // 最小时间线

  // 场景 A：create 成功但 send 两次失败后，重试检测到已有 targetAgentId 跳过 create 并复用原 messageId
  const { api, ledger } = createMockHandoffEnv({ // 构造续传桩
    timelineEntries, // 注入时间线
    sendScript: [ // 首次执行两次 send 全失败，第三次（重试）成功
      { kind: "throw", error: new Error("send failed 1") }, // 首次尝试 1 失败
      { kind: "throw", error: new Error("send failed 2") }, // 首次尝试 2 失败
      { kind: "ok" }, // 后续重试投递成功
    ], // 结束 send 脚本
  }); // 结束桩构造

  let persisted: UpgradedFromHandoff | undefined; // 模拟持久化存储
  const firstRun = await executeUpgradeHandoff({ // 第一次执行：create 成功但 send 两次全败
    paseo: api, // 注入桩
    targetWorkspaceId: "ws-target-resume", // 目标 ID
    targetTitle: "续传测试", // 标题
    targetMeta: makeTargetMeta(), // 元数据
    sourceWorkspaceId: "ws-source", // 源 ID
    sourceAgentId: "ag-main-1", // 源会话 ID
    isRetry: false, // 首次
    persistHandoffState: async (next) => { // 写入模拟存储
      persisted = { ...next }; // 更新状态
    }, // 结束回调
  }); // 结束首次执行

  assert.equal(firstRun.status, "failed", "send 两次失败后应返回 failed"); // 校验部分失败
  assert.equal(persisted?.status, "failed", "应持久化 failed 状态"); // 校验落盘状态
  assert.ok(persisted?.targetAgentId, "create 成功后必须已持久化 targetAgentId"); // 校验落盘目标会话 ID
  assert.ok(persisted?.messageId, "必须已持久化 messageId"); // 校验落盘消息 ID
  assert.equal(ledger.createCalls.length, 1, "首次执行调用 1 次 create"); // 校验 create 次数

  const retryRun = await executeUpgradeHandoff({ // 第二次重试执行：基于持久化状态续传
    paseo: api, // 复用同一桩
    targetWorkspaceId: "ws-target-resume", // 目标 ID
    targetTitle: "续传测试", // 标题
    targetMeta: makeTargetMeta(), // 元数据
    sourceWorkspaceId: "ws-source", // 源 ID
    sourceAgentId: "ag-main-1", // 源会话 ID
    isRetry: true, // 重试模式
    existingHandoff: persisted, // 传入已持久化状态
    persistHandoffState: async (next) => { // 写入模拟存储
      persisted = { ...next }; // 更新状态
    }, // 结束回调
  }); // 结束重试执行

  assert.equal(retryRun.status, "succeeded", "重试应成功完成投递"); // 校验重试成功
  assert.equal(retryRun.newAgentId, persisted?.targetAgentId, "应复用原目标 Lead ID"); // 校验目标 ID 一致
  assert.equal(ledger.createCalls.length, 1, "已有 targetAgentId 重试必须跳过 create"); // 校验零新增 create
  assert.equal(ledger.sendCalls[2]!.messageId, ledger.sendCalls[0]!.messageId, "重试必须复用持久化的 messageId"); // 校验 messageId 一致
  assert.equal(ledger.deliveredSummariesCount, 1, "全链路仅消费 1 条摘要"); // 校验仅 1 条摘要

  // 场景 B：已 succeeded 再次重试直接幂等返回，零 refetch / 零 create / 零 send
  const thirdRun = await executeUpgradeHandoff({ // 已成功后再次调用
    paseo: api, // 复用同一桩
    targetWorkspaceId: "ws-target-resume", // 目标 ID
    targetTitle: "续传测试", // 标题
    targetMeta: makeTargetMeta(), // 元数据
    sourceWorkspaceId: "ws-source", // 源 ID
    sourceAgentId: "ag-main-1", // 源会话 ID
    isRetry: true, // 重试模式
    existingHandoff: persisted, // 传入已成功状态
    persistHandoffState: async () => { // 已成功不应再写盘
      throw new Error("已成功幂等返回不应重写持久化状态"); // 守卫零写盘
    }, // 结束回调
  }); // 结束第三次调用
  assert.equal(thirdRun.status, "succeeded", "已成功重复调用应幂等返回 succeeded"); // 校验状态
  assert.equal(thirdRun.newAgentId, retryRun.newAgentId, "应返回原 targetAgentId"); // 校验 ID 一致
  assert.equal(ledger.createCalls.length, 1, "已成功重试零新增 create"); // 校验零 create
  assert.equal(ledger.sendCalls.length, 3, "已成功重试零新增 send"); // 校验零 send
}); // 结束 TC-MRS001-21 测试

// 改动原因：补齐 MRS-001 F1 真实 SDK 0.18.1 契约单测（P0-03、P1-01、P1-04、P1-05）；业务背景：通过真实 @getpaseo/client createPaseoApi、真实协议 seqStart/seqEnd/sourceSeqRanges 时间线条目、精确定因与 JSON 引号凭据脱敏验证服务端修复闭环；影响范围：tests/handoff-bridge.test.ts
test("MRS-001 F1 P0-03: 通过真实 @getpaseo/client createPaseoApi 验证组合 provider/model 传参及缺失 model 显式拒绝", async () => { // 验证真实 SDK 参数解析路径
  const capturedDaemonCreates: Array<Record<string, unknown>> = []; // 记录送达 DaemonClient.createAgent 的真实协议请求
  const capturedDaemonSends: Array<{ agentId: string; text: string; options?: Record<string, unknown> }> = []; // 记录送达 DaemonClient.sendMessage 的投递记录
  const fakeDaemonClient = { // 构造最小 DaemonClient 桩供真实 createPaseoApi 驱动
    getLastServerInfoMessage: () => ({ serverId: "srv-test-1" }), // 返回宿主 serverId
    async createAgent(opts: Record<string, unknown>) { // 捕获经过真实 toDaemonAgentCreateOptions + parseProviderModel 转换后的请求
      capturedDaemonCreates.push(opts); // 记录真实请求对象
      return { // 返回真实 AgentSnapshotPayload 形状供 createAgentHandle 包装
        id: "lead-sdk-real-1", // 新建 Lead 会话 ID
        workspaceId: "ws-target", // 目标工作区 ID
        cwd: "/tmp/multi/pay-rollout", // 工作目录
        provider: (opts.config as Record<string, unknown>)?.provider ?? "claude", // 解析后的裸 provider
        model: (opts.config as Record<string, unknown>)?.model ?? "claude-sonnet-4", // 解析后的 model
        status: "idle", // 状态
        title: (opts.config as Record<string, unknown>)?.title ?? null, // 标题
        createdAt: "2026-12-01T00:00:00.000Z", // 创建时间
        updatedAt: "2026-12-01T00:00:00.000Z", // 更新时间
        lastUserMessageAt: null, // 最后消息时间
        capabilities: { supportsStreaming: true, supportsSessionPersistence: true, supportsDynamicModes: true, supportsMcpServers: true, supportsReasoningStream: true, supportsToolInvocations: true }, // 能力集
        currentModeId: "bypassPermissions", // 当前模式
        availableModes: [], // 可用模式
        pendingPermissions: [], // 待审批权限
        persistence: null, // 持久化句柄
        labels: {}, // 标签
      }; // 结束快照返回
    }, // 结束 createAgent
    async fetchAgent(req: { agentId: string } | string) { // 模拟 agents.ref(id).refresh 底层调用（真实 SDK 传 { agentId, requestId }）
      const agentId = typeof req === "string" ? req : req.agentId; // 解包真实 SDK 的 { agentId } 入参
      if (agentId === "ag-missing-model") { // 缺失 model 的异常源会话
        return { // 返回缺失 model 的协议响应
          requestId: "req-missing-model", // 请求 ID
          agent: { // 缺失 model 字段的源会话快照
            id: agentId, // 会话 ID
            workspaceId: "ws-source", // 源工作区 ID
            provider: "codex", // 仅有裸 provider
            model: null, // 缺失 model
            archivedAt: null, // 未归档
            background: false, // 非后台
            internal: false, // 非内部
          }, // 结束快照
          project: null, // 项目信息
          error: null, // 无错误
        }; // 结束返回
      } // 结束缺失 model 分支
      return { // 正常合法源会话快照
        requestId: "req-valid-model", // 请求 ID
        agent: { // 合法源会话快照（provider 与 model 分离）
          id: agentId, // 会话 ID
          workspaceId: "ws-source", // 源工作区 ID
          provider: "claude", // 裸提供方标识
          model: "claude-sonnet-4", // 独立模型标识
          currentModeId: "bypassPermissions", // 权限模式
          thinkingOptionId: "high", // 思考强度
          options: { fast_mode: true }, // 提供方选项
          title: "真实 SDK 源会话", // 标题
          archivedAt: null, // 未归档
          background: false, // 非后台
          internal: false, // 非内部
        }, // 结束快照
        project: null, // 项目信息
        error: null, // 无错误
      }; // 结束正常返回
    }, // 结束 fetchAgent
    async fetchAgentTimeline(_agentId: string) { // 模拟 timeline.refetch 底层调用（真实 seqStart/seqEnd 形状）
      return { // 返回真实 FetchAgentTimelinePayload 形状
        requestId: "req-tl-1", // 请求 ID
        agentId: "ag-sdk-valid", // 会话 ID
        agent: null, // 无附带快照
        direction: "tail", // 尾部方向
        projection: "projected", // 投影模式
        epoch: "ep-sdk-1", // 纪元
        reset: false, // 非重置
        staleCursor: false, // 游标有效
        gap: false, // 无缺口
        window: { minSeq: 1, maxSeq: 1, nextSeq: 2 }, // 窗口范围
        startCursor: { epoch: "ep-sdk-1", seq: 1 }, // 起始游标
        endCursor: { epoch: "ep-sdk-1", seq: 1 }, // 结束游标
        hasOlder: false, // 无更早页
        hasNewer: false, // 无更新页
        entries: [ // 真实协议条目（无 seq 字段，仅 seqStart/seqEnd/sourceSeqRanges）
          { // 单条用户消息
            provider: "claude", // 提供方
            item: { type: "user_message", text: "通过真实 SDK 验证创建参数" }, // 消息内容
            timestamp: "2026-12-01T00:00:00.000Z", // 时间戳
            seqStart: 1, // 起始序号
            seqEnd: 1, // 结束序号
            sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }], // 原始序列范围
            collapsed: [], // 折叠标记
          }, // 结束条目
        ], // 结束 entries
        error: null, // 无错误
      }; // 结束时间线返回
    }, // 结束 fetchAgentTimeline
    async sendAgentMessage(agentId: string, text: string, opts?: Record<string, unknown>) { // 模拟 agents.ref(id).send 底层真实 DaemonClient.sendAgentMessage 调用
      capturedDaemonSends.push({ agentId, text, options: opts }); // 记录投递
    }, // 结束 sendAgentMessage
    findWorkspace(workspaceId: string) { // 供真实 createWorkspaceHandleFactory 解析 workspace placement.cwd
      return { id: workspaceId, workspaceDirectory: "/tmp/multi/pay-rollout", metadata: {} }; // 返回目标工作区快照
    }, // 结束 findWorkspace
    async fetchWorkspace(workspaceId: string) { // 供 workspace handle 刷新使用
      return { id: workspaceId, workspaceDirectory: "/tmp/multi/pay-rollout", metadata: {} }; // 返回最小工作区快照
    }, // 结束 fetchWorkspace
    subscribeAgentTimeline: () => ({ release: async () => {} }), // 空订阅释放
    observeAgentBackgroundWork: () => ({ release: async () => {}, subscribe: () => () => {} }), // 空后台监听释放
  } as unknown as Parameters<typeof createPaseoApi>[0]; // 转为 createPaseoApi 首参类型交给真实 SDK 驱动

  const realPaseoApi = createPaseoApi(fakeDaemonClient); // 使用真实 @getpaseo/client SDK 构造 API
  try { // 确保测试结束释放真实 API 句柄
    const okRes = await executeUpgradeHandoff({ // 通过真实 SDK 执行 Handoff
      paseo: realPaseoApi as unknown as HandoffBridgePaseoApi, // 传入真实 SDK API
      targetWorkspaceId: "ws-target", // 目标多仓 ID
      targetTitle: "真实 SDK 升级验证", // 标题
      targetMeta: makeTargetMeta(), // 目标元数据
      sourceWorkspaceId: "ws-source", // 源工作区 ID
      sourceAgentId: "ag-sdk-valid", // 合法源会话 ID
      isRetry: false, // 首次升级
      persistHandoffState: async () => {}, // 空持久化回调
    }); // 结束执行

    assert.equal(okRes.status, "succeeded", `真实 SDK create 必须成功，实际报错: ${okRes.error ?? ""}`); // 断言通过真实 parseProviderModel 校验并成功
    assert.equal(okRes.newAgentId, "lead-sdk-real-1", "应返回新建 Lead ID"); // 校验新 ID
    assert.equal(capturedDaemonCreates.length, 1, "应向 daemon 发起 1 次 createAgent"); // 校验调用次数
    const daemonCfg = capturedDaemonCreates[0]!.config as Record<string, unknown>; // 读取 SDK 拆包后发给 daemon 的配置
    assert.equal(daemonCfg.provider, "claude", "SDK 解析后发往 daemon 的 provider 必须为 claude"); // 校验拆分后 provider
    assert.equal(daemonCfg.model, "claude-sonnet-4", "SDK 解析后发往 daemon 的 model 必须为 claude-sonnet-4"); // 校验拆分后 model
    assert.equal(daemonCfg.modeId, "bypassPermissions", "应保留 modeId"); // 校验模式透传
    assert.equal(daemonCfg.thinkingOptionId, "high", "应保留 thinkingOptionId"); // 校验思考强度透传
    assert.deepEqual(daemonCfg.providerOptions, { fast_mode: true }, "SDK 应将 options 转为 providerOptions"); // 校验 options 透传
    assert.equal(capturedDaemonSends.length, 1, "应成功投递 1 次摘要消息"); // 校验发送成功

    // 验证源会话缺失 model 时显式报错，绝不向 SDK 传入裸 provider
    const missingModelRes = await executeUpgradeHandoff({ // 缺失 model 的源会话
      paseo: realPaseoApi as unknown as HandoffBridgePaseoApi, // 真实 SDK API
      targetWorkspaceId: "ws-target-missing", // 目标工作区
      targetTitle: "缺失模型校验", // 标题
      targetMeta: makeTargetMeta(), // 目标元数据
      sourceWorkspaceId: "ws-source", // 源工作区
      sourceAgentId: "ag-missing-model", // 缺 model 源会话
      isRetry: false, // 首次升级
      persistHandoffState: async () => {}, // 空持久化
    }); // 结束调用
    assert.equal(missingModelRes.status, "failed", "源会话缺少 model 时应受控失败"); // 校验失败态
    assert.equal(capturedDaemonCreates.length, 1, "缺失 model 时严禁发起非法 daemon createAgent"); // 校验零非法调用
  } finally { // 释放真实 API 资源
    await realPaseoApi.dispose(); // 清理句柄
  } // 结束 finally
}); // 结束 P0-03 测试

test("MRS-001 F1 P1-01: 真实协议 seqStart/seqEnd/sourceSeqRanges 去重排序与 tool_call/todo 抽取", async () => { // 验证真实协议时间线形状不丢消息且无 [#undefined]
  // 构造 510 条真实 AgentTimelineEntryPayload 形状条目（不含 seq，仅含 seqStart/seqEnd/sourceSeqRanges）
  const protocolEntries: Array<Record<string, unknown>> = []; // 真实协议条目列表
  for (let n = 1; n <= 510; n++) { // 生成 510 条触发 500 尾 + 补头 15
    const seqStart = n * 2 - 1; // 模拟折叠后非连续起点
    const seqEnd = n === 508 ? seqStart + 1 : seqStart; // 模拟合并跨度条目
    let item: Record<string, unknown>; // 按序号分布覆盖 4 类真实协议 item
    if (n === 1) { // 头部锚点消息
      item = { type: "user_message", text: "PROTO_HEAD_ANCHOR_1 初始化需求" }; // 用户消息
    } else if (n === 508) { // 真实 tool_call 协议形状（name + detail）
      item = { // 真实 ToolCallTimelineItem
        type: "tool_call", // 工具调用类型
        callId: "call-508", // 调用 ID
        name: "run_shell", // 工具名
        status: "completed", // 完成态
        error: null, // 无错
        detail: { type: "shell", command: "npm run typecheck --token=PROTO_SECRET_TOOL_01", exitCode: 0 }, // 真实 shell detail（含待脱敏凭据）
      }; // 结束 tool_call
    } else if (n === 509) { // 真实 todo 协议形状（items 数组）
      item = { // 真实 todo item
        type: "todo", // 待办类型
        items: [ // AgentTaskItem 列表
          { text: "PROTO_TODO_DONE 完成鉴权改造", completed: true, status: "completed" }, // 已完成项
          { text: "PROTO_TODO_OPEN 补齐并发单测", completed: false, status: "in_progress" }, // 进行中项
        ], // 结束 items
      }; // 结束 todo
    } else if (n === 510) { // 最新助手进展消息
      item = { type: "assistant_message", text: "PROTO_LATEST_TAIL_510 最新关键进展" }; // 最新助手消息
    } else { // 常规对话条目
      item = { type: n % 2 === 1 ? "user_message" : "assistant_message", text: `第 ${n} 条真实协议对话` }; // 常规消息
    } // 结束 item 分支
    protocolEntries.push({ // 追加真实协议形状条目（严禁附加 seq 字段）
      provider: "claude", // 提供方
      item, // 载荷
      timestamp: "2026-12-01T00:00:00.000Z", // 时间戳
      seqStart, // 起始序列号
      seqEnd, // 结束序列号
      sourceSeqRanges: [{ startSeq: seqStart, endSeq: seqEnd }], // 原始序列范围
      collapsed: seqEnd > seqStart ? ["tool_lifecycle"] : [], // 折叠记录
    }); // 结束条目追加
  } // 结束 510 条构造

  const sentTexts: string[] = []; // 收集投递摘要文本
  const protocolApi: HandoffBridgePaseoApi = { // 构造严格按真实协议分页的 API 桩
    workspaces: { // 工作区子接口
      ref: () => ({ agents: { create: async () => ({ id: "lead-proto-1" }) } }), // 返回新建 Lead ID
    }, // 结束 workspaces
    agents: { // 会话子接口
      ref: (agentId: string) => ({ // 会话句柄
        refresh: async () => ({ // 返回合法源会话快照
          agent: { id: agentId, workspaceId: "ws-source", provider: "claude", model: "claude-sonnet-4", archivedAt: null, background: false, internal: false }, // 完整 provider + model
        }), // 结束 refresh
        timeline: { // 真实协议分页时间线
          async refetch(opts: Record<string, unknown> = {}) { // 按 seqStart/seqEnd 返回多页并制造页边界重叠
            const dir = String(opts.direction ?? "tail"); // 拉取方向
            const limit = Number(opts.limit ?? 200); // 页大小
            const cursor = opts.cursor as { epoch?: string; seq?: number } | undefined; // 游标
            const minSeq = Number(protocolEntries[0]!.seqStart); // 全局最小 seq
            const maxSeq = Number(protocolEntries[protocolEntries.length - 1]!.seqEnd); // 全局最大 seq
            let slice: Array<Record<string, unknown>> = []; // 当前页切片
            if (dir === "tail") { // 尾部首页
              slice = protocolEntries.slice(-limit); // 取尾部
            } else if (dir === "before") { // 向历史翻页并人为重叠边界 2 条
              const beforeSeq = cursor?.seq ?? maxSeq + 1; // 游标起点
              slice = protocolEntries.filter((e) => Number(e.seqStart) <= beforeSeq).slice(-limit); // 包含边界制造重复
            } else if (dir === "after") { // 补头拉取
              const afterSeq = cursor?.seq ?? 0; // 起始游标
              slice = protocolEntries.filter((e) => Number(e.seqStart) > afterSeq).slice(0, limit); // 取头部条目
            } // 结束方向分流
            const firstSeq = slice.length > 0 ? Number(slice[0]!.seqStart) : minSeq; // 当前页首条 seqStart
            const lastSeq = slice.length > 0 ? Number(slice[slice.length - 1]!.seqEnd) : maxSeq; // 当前页末条 seqEnd
            return { // 返回真实协议页结构
              epoch: "ep-proto", // 纪元
              window: { minSeq, maxSeq, nextSeq: maxSeq + 1 }, // 窗口
              startCursor: slice.length > 0 ? { epoch: "ep-proto", seq: firstSeq } : null, // 起始游标
              endCursor: slice.length > 0 ? { epoch: "ep-proto", seq: lastSeq } : null, // 结束游标
              hasOlder: slice.length > 0 && firstSeq > minSeq, // 是否有更早页
              hasNewer: slice.length > 0 && lastSeq < maxSeq, // 是否有更新页
              entries: slice as unknown as NonNullable<import("../server/handoff-bridge").HandoffBridgeTimelinePage["entries"]>, // 真实协议条目
              error: null, // 无错误
            }; // 结束分页响应
          }, // 结束 refetch
        }, // 结束 timeline
        send: async (text: string) => { // 捕获投递摘要
          sentTexts.push(text); // 记录摘要
        }, // 结束 send
      }), // 结束 ref
    }, // 结束 agents
  }; // 结束 protocolApi

  const res = await executeUpgradeHandoff({ // 执行 Handoff
    paseo: protocolApi, // 注入真实协议桩
    targetWorkspaceId: "ws-target", // 目标工作区
    targetTitle: "真实协议时间线验证", // 标题
    targetMeta: makeTargetMeta(), // 元数据
    sourceWorkspaceId: "ws-source", // 源工作区
    sourceAgentId: "ag-proto-1", // 源会话 ID
    isRetry: false, // 首次
    persistHandoffState: async () => {}, // 空持久化
  }); // 结束执行

  assert.equal(res.status, "succeeded", "真实协议时间线应成功完成 Handoff"); // 校验成功
  assert.equal(sentTexts.length, 1, "应投递 1 条摘要"); // 校验投递
  const summary = sentTexts[0]!; // 取摘要正文
  assert.ok(!summary.includes("[#undefined"), `摘要严禁出现 [#undefined]，实际内容片段: ${summary.slice(0, 300)}`); // 校验无 undefined 序号
  assert.ok(summary.includes("PROTO_HEAD_ANCHOR_1"), "超 500 条截断补头必须保留头部锚点"); // 校验补头保留
  assert.ok(summary.includes("PROTO_LATEST_TAIL_510"), "真实协议去重后必须保留最新进展消息，不能吞消息"); // 校验最新进展未被吞
  assert.ok(summary.includes("run_shell") && summary.includes("npm run typecheck"), "必须抽取 tool_call.name 与 detail 摘要"); // 校验 tool_call 抽取
  assert.ok(!summary.includes("PROTO_SECRET_TOOL_01"), "tool_call 抽取内容必须经过脱敏"); // 校验 tool_call 脱敏
  assert.ok(summary.includes("PROTO_TODO_OPEN"), "必须抽取 todo.items 待办内容"); // 校验 todo 抽取
  assert.ok(Buffer.byteLength(summary, "utf8") <= 4096, "最终摘要必须严格 <= 4096 UTF-8 字节"); // 校验字节上限
}); // 结束 P1-01 测试

test("MRS-001 F1 P1-04: isUnsupportedThinkingOptionError 精确归因且无关错误绝不触发二次 -no-thinking create", async () => { // 验证精确归因与反例不误降级
  // 反例：错误虽包含 thinkingOptionId 字段名及 invalid/bad request，但根因明确指向 model、超时或其他字段
  const unrelatedErrors: unknown[] = [ // 反例错误集合
    new Error("model is invalid (request payload included thinkingOptionId)"), // CR 报告明确指出的反例
    new Error("Bad Request: unknown model; request included thinkingOptionId=high"), // 另一无关字段反例
    new Error("thinkingOptionId is valid but model is invalid"), // F3 P1-04 反例：字段在句首但跨子句/换主语指向 model 无效
    new Error("thinkingOptionId=high and provider is unknown"), // F3 P1-04 反例：字段赋值后换主语指向 provider 未知
    { field: "model", message: "invalid value (thinkingOptionId was high)" }, // 结构化明确指向 model 而非 thinkingOptionId
    { message: "request failed", issues: [{ path: ["thinkingOptionId"], message: "temporary timeout" }] }, // F3 P1-04 反例：issues 命中路径但原因仅为临时超时
    { message: "thinkingOptionId is not supported", issues: [{ path: ["thinkingOptionId"], message: "unsupported" }, { path: ["model"], message: "invalid" }] }, // F3 P1-04 反例：存在非 thinkingOptionId 的其他字段错误时禁止仅降级 thinkingOptionId
    { code: "UNSUPPORTED_THINKING_OPTION", message: "unsupported", issues: [{ path: ["thinkingOptionId"], message: "unsupported" }, { path: ["model"], message: "invalid" }] }, // 改动原因：补充 R2 P1-04 混合错误+顶层 code 反例；业务背景：防止顶层 code 抢跑触发误降级；影响范围：tests/handoff-bridge.test.ts
    { field: "thinkingOptionId", message: "unsupported", issues: [{ path: ["thinkingOptionId"], message: "unsupported" }, { path: ["model"], message: "invalid" }] }, // 改动原因：补充 R2 P1-04 混合错误+顶层 field 反例；业务背景：防止顶层 field 抢跑触发误降级；影响范围：tests/handoff-bridge.test.ts
    { code: "UNSUPPORTED_THINKING_OPTION", message: "request failed", issues: [{ path: ["thinkingOptionId"], message: "temporary timeout" }] }, // 改动原因：补充 R2 P1-04 临时超时 issues+顶层 code 反例；业务背景：防止超时借顶层 code 绕过结构化核验；影响范围：tests/handoff-bridge.test.ts
  ]; // 结束反例列表
  for (const err of unrelatedErrors) { // 逐一断言返回 false
    assert.equal(isUnsupportedThinkingOptionError(err), false, `无关错误不应被归因为 thinkingOptionId 不支持: ${JSON.stringify(err)}`); // 断言 false
  } // 结束反例遍历

  // 正例：文本或结构化明确将不支持/无效归因于 thinkingOptionId
  const matchingErrors: unknown[] = [ // 正例错误集合
    new Error("Provider does not support thinkingOptionId: xhigh"), // 文本谓词直接修饰
    new Error("thinkingOptionId 'xhigh' is not supported by this model"), // 文本目标后紧跟不支持
    new Error("thinkingOptionId is not supported"), // F3 P1-04 正例：直接系动词修饰
    new Error("thinkingOptionId: invalid value"), // F3 P1-04 正例：冒号紧跟无效语义
    new Error("Unsupported thinkingOptionId"), // F3 P1-04 正例：谓词在前
    new Error("Unknown parameter thinkingOptionId"), // F3 P1-04 正例：未知参数在前
    { code: "UNSUPPORTED_THINKING_OPTION", message: "Bad request" }, // 结构化错误码匹配
    { field: "thinkingOptionId", message: "unsupported value" }, // 结构化 field 匹配
    { message: "validation failed", issues: [{ path: ["thinkingOptionId"], message: "Invalid option" }] }, // F3 P1-04 正例：issues 路径与单项原因同时匹配
    { message: "validation failed", details: [{ field: "thinkingOptionId", code: "UNSUPPORTED_THINKING_OPTION" }] }, // F3 P1-04 正例：details 路径与单项错误码同时匹配
  ]; // 结束正例列表
  for (const err of matchingErrors) { // 逐一断言返回 true
    assert.equal(isUnsupportedThinkingOptionError(err), true, `明确归因于 thinkingOptionId 的错误应返回 true: ${JSON.stringify(err)}`); // 断言 true
  } // 结束正例遍历

  // 端到端验证：遇到各类反例错误时严格仅执行 1 次 create，绝不发起第二次 -no-thinking create
  const e2eNegativeErrors: unknown[] = [ // 逐一端到端注入 CR 独立探针复现的反例
    new Error("model is invalid (request payload included thinkingOptionId)"), // 反例 1：外层模型错误附带字段名
    new Error("thinkingOptionId is valid but model is invalid"), // 反例 2（F3 P1-04）：跨子句换主语
    { message: "request failed", issues: [{ path: ["thinkingOptionId"], message: "temporary timeout" }] }, // 反例 3（F3 P1-04）：issues 仅路径命中但原因为临时超时
    { code: "UNSUPPORTED_THINKING_OPTION", message: "unsupported", issues: [{ path: ["thinkingOptionId"], message: "unsupported" }, { path: ["model"], message: "invalid" }] }, // 改动原因：端到端验证 R2 P1-04 混合 issues+顶层 code 反例仅调用 1 次 create；业务背景：封堵 T5-B3 实测误降级路径；影响范围：tests/handoff-bridge.test.ts
    { field: "thinkingOptionId", message: "unsupported", issues: [{ path: ["thinkingOptionId"], message: "unsupported" }, { path: ["model"], message: "invalid" }] }, // 改动原因：端到端验证 R2 P1-04 混合 issues+顶层 field 反例仅调用 1 次 create；业务背景：封堵 T5-B3 实测误降级路径；影响范围：tests/handoff-bridge.test.ts
  ]; // 结束端到端反例数组
  for (const negErr of e2eNegativeErrors) { // 逐一跑 executeUpgradeHandoff 端到端验证
    const { api, ledger } = createMockHandoffEnv({ // 构造注入反例错误的测试桩
      timelineEntries: [{ seq: 1, item: { type: "user_message", text: "校验不误降级" } }], // 最小时间线
      createScript: [ // 首次抛反例错误，若误触发二次 create 会消费第 2 项成功结果
        { kind: "throw", error: negErr as Error }, // 仅应触发 1 次 create
        { kind: "ok", agentId: "ag-should-never-be-created" }, // 防守哨兵：一旦被调用即说明发生了误降级
      ], // 结束脚本
    }); // 结束桩构造
    const res = await executeUpgradeHandoff({ // 执行 Handoff
      paseo: api, // 注入桩
      targetWorkspaceId: "ws-target-p104", // 目标工作区
      targetTitle: "精确归因验证", // 标题
      targetMeta: makeTargetMeta(), // 元数据
      sourceWorkspaceId: "ws-source", // 源工作区
      sourceAgentId: "ag-main-1", // 源会话
      isRetry: false, // 首次
      persistHandoffState: async () => {}, // 空持久化
    }); // 结束执行
    assert.equal(res.status, "failed", `反例错误应直接失败: ${JSON.stringify(negErr)}`); // 校验失败态
    assert.equal(ledger.createCalls.length, 1, `反例错误绝不得触发第二次 -no-thinking create: ${JSON.stringify(negErr)}`); // 校验仅 1 次 create
  } // 结束端到端反例循环

  // 端到端正例：明确不支持 thinkingOptionId 时（文本/顶层 code/顶层 field/纯 thinking issues）均允许触发唯一一次 -no-thinking 降级并成功
  const e2ePositiveErrors: unknown[] = [ // 改动原因：扩展 R2 P1-04 端到端正例覆盖顶层 code/field 与纯 thinking issues（P1-04）；业务背景：确保 issues 提前后原有合法降级通道全部完好；影响范围：tests/handoff-bridge.test.ts
    new Error("thinkingOptionId: invalid value"), // 合法文本正例错误
    { code: "UNSUPPORTED_THINKING_OPTION", message: "Bad request" }, // 改动原因：验证无 issues 顶层 code 仍正常降级；业务背景：保留结构化错误码降级通道；影响范围：tests/handoff-bridge.test.ts
    { field: "thinkingOptionId", message: "unsupported value" }, // 改动原因：验证无 issues 顶层 field 仍正常降级；业务背景：保留结构化字段降级通道；影响范围：tests/handoff-bridge.test.ts
    { message: "validation failed", issues: [{ path: ["thinkingOptionId"], message: "Invalid option" }] }, // 改动原因：验证纯 thinkingOptionId issues 仍正常降级；业务背景：保留校验列表降级通道；影响范围：tests/handoff-bridge.test.ts
  ]; // 结束端到端正例集合
  for (const posErr of e2ePositiveErrors) { // 改动原因：逐一端到端校验正例触发唯一一次 -no-thinking create；业务背景：回归保障；影响范围：tests/handoff-bridge.test.ts
    const positiveEnv = createMockHandoffEnv({ // 构造合法不支持降级正例桩
      timelineEntries: [{ seq: 1, item: { type: "user_message", text: "校验合法降级正例" } }], // 最小时间线
      createScript: [ // 首次报 thinkingOptionId 不支持，二次剥离 thinkingOptionId 成功
        { kind: "throw", error: posErr as Error }, // 合法正例错误
        { kind: "ok", agentId: "ag-fallback-ok" }, // 降级创建成功
      ], // 结束脚本
    }); // 结束桩构造
    const posRes = await executeUpgradeHandoff({ // 执行正例 Handoff
      paseo: positiveEnv.api, // 注入桩
      targetWorkspaceId: "ws-target-p104-ok", // 目标工作区
      targetTitle: "正例降级验证", // 标题
      targetMeta: makeTargetMeta(), // 元数据
      sourceWorkspaceId: "ws-source", // 源工作区
      sourceAgentId: "ag-main-1", // 源会话
      isRetry: false, // 首次
      persistHandoffState: async () => {}, // 空持久化
    }); // 结束执行
    assert.equal(posRes.status, "succeeded", `合法不支持错误应通过 -no-thinking 降级成功: ${JSON.stringify(posErr)}`); // 断言成功
    assert.equal(positiveEnv.ledger.createCalls.length, 2, `合法降级应恰好调用 2 次 create: ${JSON.stringify(posErr)}`); // 断言 2 次调用
    assert.ok(String(positiveEnv.ledger.createCalls[1]!.idempotencyKey ?? "").endsWith("-no-thinking"), "第 2 次 create 必须使用 -no-thinking 幂等键"); // 断言幂等键后缀
  } // 结束端到端正例循环
}); // 结束 P1-04 测试

test("MRS-001 F1 P1-05: 结构化 JSON 引号凭据脱敏与首次 refresh 异常响应/落盘统一清洗", async () => { // 验证 JSON 字段脱敏与全失败路径脱敏
  const jsonPayload = JSON.stringify({ // 构造包含多类 JSON 引号包裹凭据的合成哨兵载荷
    token: "JSON_TOKEN_SENTINEL_9981", // JSON token 哨兵
    api_key: "JSON_KEY_SENTINEL_7742", // JSON api_key 哨兵
    password: "JSON_PWD_SENTINEL_5519", // JSON password 哨兵
    authorization: "JSON_AUTH_SENTINEL_3308", // JSON authorization 哨兵
  }); // 结束 JSON 载荷构造
  const redactedJson = redactSecrets(jsonPayload); // 执行脱敏
  for (const sentinel of ["JSON_TOKEN_SENTINEL_9981", "JSON_KEY_SENTINEL_7742", "JSON_PWD_SENTINEL_5519", "JSON_AUTH_SENTINEL_3308"]) { // 逐一校验哨兵完全消失
    assert.ok(!redactedJson.includes(sentinel), `redactSecrets 必须脱敏 JSON 字段哨兵 ${sentinel}，实际输出: ${redactedJson}`); // 断言不含原值
  } // 结束哨兵校验

  // 验证首次 refresh() 抛错时，RPC 返回的 error 与持久化 lastError 均经过 redactSecrets 清洗
  const persistedStates: UpgradedFromHandoff[] = []; // 收集落盘状态
  const failingRefreshApi: HandoffBridgePaseoApi = { // 构造 refresh 抛含凭据异常的桩
    workspaces: { ref: () => ({ agents: { create: async () => ({ id: "unused" }) } }) }, // 不会调用
    agents: { // 会话子接口
      ref: () => ({ // 源会话句柄
        refresh: async () => { // 抛出包含 JSON 引号凭据与 Bearer 令牌的原始错误
          throw new Error(`upstream 500 {"token": "REFRESH_ERR_SECRET_6612", "authorization": "Bearer REFRESH_BEARER_8821"}`); // 注入敏感异常
        }, // 结束 refresh
      }), // 结束句柄
    }, // 结束 agents
  }; // 结束桩构造

  const refreshFailRes = await executeUpgradeHandoff({ // 执行首次 Handoff
    paseo: failingRefreshApi, // 注入故障桩
    targetWorkspaceId: "ws-target-p105", // 目标工作区
    targetTitle: "脱敏校验", // 标题
    targetMeta: makeTargetMeta(), // 元数据
    sourceWorkspaceId: "ws-source", // 源工作区
    sourceAgentId: "ag-refresh-err", // 源会话 ID
    isRetry: false, // 首次
    persistHandoffState: async (next) => { // 记录落盘状态
      persistedStates.push(next); // 收集快照
    }, // 结束回调
  }); // 结束调用

  assert.equal(refreshFailRes.status, "failed", "refresh 异常应返回 failed"); // 校验失败态
  assert.ok(!String(refreshFailRes.error ?? "").includes("REFRESH_ERR_SECRET_6612"), "RPC 返回的 error 严禁泄露 JSON 凭据哨兵"); // 校验 RPC 响应脱敏
  assert.ok(!String(refreshFailRes.error ?? "").includes("REFRESH_BEARER_8821"), "RPC 返回的 error 严禁泄露 Bearer 哨兵"); // 校验 Bearer 脱敏
  assert.equal(persistedStates.length, 1, "应落盘 1 条失败态"); // 校验落盘次数
  assert.ok(!String(persistedStates[0]!.lastError ?? "").includes("REFRESH_ERR_SECRET_6612"), "落盘 lastError 严禁泄露 JSON 凭据哨兵"); // 校验落盘脱敏
  assert.ok(!String(persistedStates[0]!.lastError ?? "").includes("REFRESH_BEARER_8821"), "落盘 lastError 严禁泄露 Bearer 哨兵"); // 校验落盘脱敏

  // F3 P1-05：验证 isRetry=true 路径 refresh() 抛出含多类凭据哨兵异常时，Promise 必须拒绝且脱敏，零 create/send
  let retryCreateCount = 0; // 记录重试失败路径的 create 次数（必须为 0）
  let retrySendCount = 0; // 记录重试失败路径的 send 次数（必须为 0）
  const retryFailApi: HandoffBridgePaseoApi = { // 构造重试 refresh 抛含 token/Bearer/api_key 异常的桩
    workspaces: { // 工作区子接口
      ref: () => ({ // 目标工作区句柄
        agents: { // 会话子接口
          create: async () => { // 严禁被调用
            retryCreateCount += 1; // 递增计数
            return { id: "ag-retry-should-not-create" }; // 占位返回
          }, // 结束 create
        }, // 结束 agents
      }), // 结束句柄
    }, // 结束 workspaces
    agents: { // 会话子接口
      ref: () => ({ // 源/目标会话句柄
        refresh: async () => { // 抛出携带三类虚构哨兵凭据的异常
          throw new Error( // 注入虚构哨兵：裸 token、Bearer 与 JSON api_key
            'retry upstream 502 token=RETRY_RAW_TOKEN_4419 Authorization: Bearer RETRY_BEARER_7731 {"api_key": "RETRY_JSON_APIKEY_9920"}', // 三类哨兵合并注入
          ); // 结束错误构造
        }, // 结束 refresh
        send: async () => { // 严禁被调用
          retrySendCount += 1; // 递增计数
        }, // 结束 send
      }), // 结束句柄
    }, // 结束 agents
  }; // 结束重试故障桩

  let capturedRetryErr: unknown = null; // 接收重试拒绝异常
  try { // 执行 isRetry=true 路径并期望 rejected
    await executeUpgradeHandoff({ // 调用主编排函数
      paseo: retryFailApi, // 注入故障桩
      targetWorkspaceId: "ws-target-p105-retry", // 目标工作区
      targetTitle: "重试脱敏校验", // 标题
      targetMeta: makeTargetMeta(), // 元数据
      sourceWorkspaceId: "ws-source", // 源工作区
      sourceAgentId: "ag-retry-err", // 源会话 ID
      isRetry: true, // 关键：重试路径
      existingHandoff: { // 传入既有失败持久化态
        status: "failed", // 失败态
        sourceAgentId: "ag-retry-err", // 已绑定源会话
        idempotencyKey: "upgrade-handoff:ws-target-p105-retry:ag-retry-err", // 稳定幂等键
        messageId: "msg-retry-p105", // 稳定消息 ID
        updatedAt: "2026-12-01T00:00:00.000Z", // 时间戳
      }, // 结束既有状态
      persistHandoffState: async () => {}, // 空持久化
    }); // 结束调用
  } catch (err) { // 捕获拒绝异常
    capturedRetryErr = err; // 保存供断言
  } // 结束捕获
  assert.ok(capturedRetryErr instanceof Error, "isRetry=true 下 refresh 异常必须拒绝 Promise 并抛出 Error"); // 校验 rejected
  const retryErrMsg = (capturedRetryErr as Error).message; // 提取脱敏后的错误文本
  assert.ok(retryErrMsg.includes("[UPGRADE_SOURCE_MISMATCH]"), `重试异常必须保留业务错误码前缀，实际输出: ${retryErrMsg}`); // 校验错误码前缀
  assert.ok(retryErrMsg.includes("[REDACTED]"), `重试异常必须包含 [REDACTED] 脱敏标记，实际输出: ${retryErrMsg}`); // 校验脱敏标记
  for (const sentinel of ["RETRY_RAW_TOKEN_4419", "RETRY_BEARER_7731", "RETRY_JSON_APIKEY_9920"]) { // 逐一校验哨兵完全不可见
    assert.ok(!retryErrMsg.includes(sentinel), `isRetry=true 异常文本严禁泄露哨兵 ${sentinel}，实际输出: ${retryErrMsg}`); // 断言零泄露
  } // 结束哨兵遍历
  assert.equal(retryCreateCount, 0, "isRetry=true refresh 失败时严禁调用 agents.create"); // 断言零 create
  assert.equal(retrySendCount, 0, "isRetry=true refresh 失败时严禁调用 send"); // 断言零 send
}); // 结束 P1-05 测试
