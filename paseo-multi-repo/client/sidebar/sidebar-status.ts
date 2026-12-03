/**
 * 改动原因：从 `atrium-primitives.tsx` 抽离零 React Native 依赖的侧边栏状态权重与归一化纯模块（DEC-SSF001-02）。
 * 业务背景：让 Node 单测与纯模型层 `sidebar-model.ts` 直接共享同一套状态分桶与紧急度排序规则，避免循环或 RN 依赖。
 * 影响范围：`sidebar-status.ts`、`atrium-primitives.tsx`、`sidebar-model.ts` 与 `MultiRepoSidebar.tsx`。
 */

/** 侧边栏五档会话/工作区状态枚举（按紧急度从高到低：待审批 → 报错 → 运行中 → 待查看 → 空闲）。 */
export type Bucket = "needs_input" | "failed" | "running" | "attention" | "done"; // 冻结五档状态枚举类型

/** 活跃紧急态有序数组（用于 `mostUrgent` 按优先级从高到低匹配）。 */
export const URGENT: readonly Bucket[] = ["needs_input", "failed", "running", "attention"]; // 活跃状态优先级序列

/** 五档状态排序权重表（数值越小越靠前，未活跃 `done` 固定排在最末）。 */
export const STATUS_BUCKET_RANK: Readonly<Record<Bucket, number>> = { // 冻结状态权重映射
  needs_input: 0, // 最高优先级：等待用户审批/输入
  failed: 1, // 次高优先级：运行异常或报错
  running: 2, // 第三优先级：正在运行或初始化
  attention: 3, // 第四优先级：运行完成待查看提醒
  done: 4, // 最低优先级：空闲/已结束（未活跃折叠目标）
}; // 结束状态权重表

/** 将未知、缺失或原型链键安全归一为 `"done"`，防止原型键污染权重与折叠判定。 */
export function normalizeBucket(bucket: Bucket | string | null | undefined): Bucket { // 导出状态归一化纯函数
  return typeof bucket === "string" && // 仅接受字符串键
    Object.prototype.hasOwnProperty.call(STATUS_BUCKET_RANK, bucket) // 防御 constructor / toString / __proto__ 等原型键命中
    ? (bucket as Bucket) // 命中合法自有枚举键原样返回
    : "done"; // 非法/缺失/原型键安全回退为未活跃 done
} // 结束 normalizeBucket

/** 获取状态的排序权重数值（`0..4`，先归一化后查表）。 */
export function getBucketRank(bucket: Bucket | string | null | undefined): number { // 导出权重查询函数
  return STATUS_BUCKET_RANK[normalizeBucket(bucket)]; // 通过归一化结果安全读取权重数值
} // 结束 getBucketRank

/** 判断状态是否属于未活跃态（与排序末档 `done` 严格同源）。 */
export function isInactiveBucket(bucket: Bucket | string | null | undefined): boolean { // 导出未活跃判定纯函数
  return normalizeBucket(bucket) === "done"; // 仅归一化后为 done 的条目允许默认折叠
} // 结束 isInactiveBucket

/** 从一组候选状态中选取最高紧急度状态（全空或全未命中返回 `"done"`）。 */
export function mostUrgent(...buckets: readonly (Bucket | null | undefined)[]): Bucket { // 导出紧急度聚合函数
  for (const level of URGENT) { // 按待审批 → 报错 → 运行中 → 待查看顺序依次检查
    if (buckets.includes(level)) return level; // 命中任一更高优先级立即返回
  } // 结束紧急度扫描
  return "done"; // 无任何活跃/关注态时回退 done
} // 结束 mostUrgent

/** 将单条 Agent 快照映射为五档展示与排序状态桶（对齐 Atrium 状态语义）。 */
export function agentBucket(agent: { // 导出会话状态归桶纯函数（使用结构化签名避免循环依赖）
  readonly status: "initializing" | "idle" | "running" | "error" | "closed"; // 会话生命周期状态
  readonly requiresAttention?: boolean; // 是否需要用户关注
  readonly attentionReason?: "finished" | "error" | "permission" | null; // 关注原因细分类
}): Bucket { // 返回归一后的五档状态桶
  if (agent.status === "error" || agent.attentionReason === "error") return "failed"; // 报错状态或错误关注归入 failed
  if (agent.requiresAttention && agent.attentionReason === "permission") return "needs_input"; // 审批请求归入最高优先级 needs_input
  if (agent.status === "running" || agent.status === "initializing") return "running"; // 运行中或初始化中归入 running
  if (agent.requiresAttention && agent.attentionReason === "finished") return "attention"; // 完成提醒归入待查看 attention
  return "done"; // 其余空闲/关闭态统一归入 done
} // 结束 agentBucket

/** 归一化工作区指示灯状态为五档状态桶。 */
export function workspaceBucket(indicator: Bucket | string | null | undefined): Bucket { // 导出工作区状态归桶函数
  return normalizeBucket(indicator); // 统一走自有键归一化防异常值穿透
} // 结束 workspaceBucket

/** 递归计算一棵会话森林下所有节点（可选含运行态，含 D1 派生工作区与 D3 跨区子会话）的最高紧急度状态桶。 */
export function computeAgentTreeUrgentBucket< // 导出会话森林紧急度汇总纯函数
  N extends { // 泛型约束兼容 AgentTreeNode 而不引入模型层循环导入
    readonly agent: { // 节点携带的会话快照状态字段
      readonly status: "initializing" | "idle" | "running" | "error" | "closed"; // 会话运行状态
      readonly requiresAttention?: boolean; // 是否需要关注
      readonly attentionReason?: "finished" | "error" | "permission" | null; // 关注原因
    }; // 结束 agent 字段约束
    readonly children: readonly N[]; // 递归子节点列表
    readonly derivedWorkspaces?: readonly {
      readonly entry: {
        readonly workspace: { readonly indicator: Bucket | string | null | undefined };
        readonly agentForest: readonly N[];
      };
    }[];
    readonly crossWorkspaceChildren?: readonly { readonly node: N }[];
  }, // 结束节点泛型约束
>(nodes: readonly N[], includeRunning: boolean): Bucket { // includeRunning 控制是否计入 running 态
  const buckets: Bucket[] = ["done"]; // 初始兜底为空闲 done
  for (const node of nodes) { // 遍历当前层全部兄弟节点
    const bucket = agentBucket(node.agent); // 计算当前节点自身状态桶
    if (includeRunning || bucket !== "running") { // 按开关决定是否把 running 计入汇总结果
      buckets.push(bucket); // 纳入当前节点状态桶
    } // 结束运行态过滤判断
    if (node.children.length > 0) { // 若存在子节点则继续递归向下汇聚
      buckets.push(computeAgentTreeUrgentBucket(node.children, includeRunning)); // 合并后代最高紧急度
    } // 结束子节点递归
    for (const derived of node.derivedWorkspaces ?? []) {
      const wb = workspaceBucket(derived.entry.workspace.indicator);
      if (includeRunning || wb !== "running") {
        buckets.push(wb);
      }
      buckets.push(computeAgentTreeUrgentBucket(derived.entry.agentForest, includeRunning));
    }
    for (const cross of node.crossWorkspaceChildren ?? []) {
      buckets.push(computeAgentTreeUrgentBucket([cross.node], includeRunning));
    }
  } // 结束节点遍历
  return mostUrgent(...buckets); // 返回整棵森林的最高紧急度状态桶
} // 结束 computeAgentTreeUrgentBucket
