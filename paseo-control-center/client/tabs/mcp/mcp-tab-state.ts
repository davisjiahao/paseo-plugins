// 改动原因：抽离 McpTab 纯 TypeScript 刷新与策略草稿状态控制器（修复 E01）；业务背景：无 React Native 依赖便于 Node 直接单测，解决首屏/事件订阅/操作后并发刷新逆序覆盖、后台刷新冲掉编辑中 disabledTools 草稿与并发保存乱序问题；影响范围：client/tabs/mcp/

export interface McpServerItemView { // 服务端 pcc.mcp.list 返回的单条脱敏上游视图
  readonly serverId: string; // 上游唯一 ID
  readonly name: string; // 展示名称
  readonly transport: "stdio" | "http" | "sse"; // 传输类型
  readonly enabled: boolean; // 全局启停态
  readonly needsCredentials?: boolean; // 当前凭据门禁状态
  readonly missingCredentials?: readonly { scope: "env" | "header"; key: string }[]; // 编辑入口只使用缺失凭据键名
  readonly url?: string; // HTTP/SSE URL
  readonly command?: string; // stdio 命令
  readonly status: "ready" | "connecting" | "degraded" | "offline" | "disabled"; // 运行态状态
  readonly lazyStandby?: boolean; // 冷启动尚未尝试建连且无缓存/故障时的向后兼容待连接标记
  readonly configRevision: number; // 当前配置修订号
  readonly toolCount: number; // 缓存工具数
  readonly toolNames?: readonly string[]; // 缓存命中时服务端透出的只读工具名清单（供可视化勾选矩阵渲染）
  readonly dependsOnMagpie: boolean; // 是否依赖 Magpie 3425
  readonly lastError: string | null; // 脱敏后的最近故障摘要
}

export interface McpEndpointPolicyView { // 端点对单上游的细粒度授权策略视图
  readonly serverId: string; // 上游 ID
  readonly enabled: boolean; // 在当前端点是否启用
  readonly disabledTools: readonly string[]; // 当前端点细粒度禁用工具名清单
}

export interface McpEndpointItemView { // 服务端返回的按端点隔离视图
  readonly agentId: string; // 端点名称
  readonly mode: "transparent" | "meta-tool"; // 当前暴露模式
  readonly toolCount: number; // 暴露工具数量
  readonly utf8Bytes: number; // 精确 UTF-8 字节开销
  readonly overBudget: boolean; // 是否超当前模式预算阈值
  readonly serverPolicies: readonly McpEndpointPolicyView[]; // 该端点对所有上游的策略列表
}

export interface McpListSnapshot { // pcc.mcp.list 返回快照结构
  readonly servers: readonly McpServerItemView[]; // 上游服务清单
  readonly endpoints: readonly McpEndpointItemView[]; // 端点预算与策略清单
}

export type McpSetToolPolicyRpcResult = // pcc.mcp.set_tool_policy 返回联合类型
  | {
      readonly ok: true; // 更新成功标记
      readonly agentId: string; // 目标端点 ID
      readonly toolCount: number; // 最新工具数
      readonly utf8Bytes: number; // 最新 UTF-8 字节开销
      readonly overBudget: boolean; // 是否超预算
    }
  | {
      readonly ok: false; // 更新失败标记
      readonly code: string; // 错误码
      readonly message: string; // 错误说明
    };

export interface McpTabState { // McpTab 视图消费的不可变状态快照
  readonly servers: readonly McpServerItemView[]; // 当前上游列表
  readonly endpoints: readonly McpEndpointItemView[]; // 当前端点列表
  readonly selectedAgentId: string; // 当前选中的受管端点 ID
  readonly loading: boolean; // 最新刷新是否仍在进行中
  readonly savingPolicy: boolean; // 是否存在串行保存中的工具策略
  readonly disabledInputs: Readonly<Record<string, string>>; // 各端点上游的禁用工具草稿文本
  readonly dirtyDraftKeys: readonly string[]; // 正在被用户编辑且尚未保存的草稿键列表
}

export interface McpTabStateDeps { // 状态控制器外部依赖注入契约
  fetchList: () => Promise<McpListSnapshot>; // 拉取 pcc.mcp.list 快照
  setToolPolicy: (input: {
    agentId: string;
    serverId: string;
    enabled: boolean;
    disabledTools: string[];
  }) => Promise<McpSetToolPolicyRpcResult>; // 提交 pcc.mcp.set_tool_policy
  onRefreshError?: (err: unknown) => void; // 最新刷新失败回调（过期刷新异常静默忽略）
}

export interface McpTabStateController { // McpTab 纯刷新与草稿状态控制器接口
  getState(): McpTabState; // 读取当前状态快照
  subscribe(listener: (state: McpTabState) => void): () => void; // 订阅状态变化并返回退订函数
  refresh(): Promise<boolean>; // 发起带递增 operationId 守卫的列表刷新（过期或卸载后丢弃）
  setSelectedAgentId(agentId: string): void; // 切换当前查看端点（保留未保存草稿）
  editDisabledToolsDraft(agentId: string, serverId: string, rawText: string): void; // 记录用户编辑中的禁用工具草稿并置脏
  saveToolPolicy(params: {
    agentId: string;
    serverId: string;
    enabled: boolean;
    disabledRawText?: string;
  }): Promise<McpSetToolPolicyRpcResult | null>; // 串行排队保存策略并在成功后淘汰旧刷新回包
  dispose(): void; // 卸载或销毁时使所有在途异步操作失活，杜绝卸载后写状态
}

export function makeMcpPolicyDraftKey(agentId: string, serverId: string): string { // 统一构造端点+上游草稿键
  return `${agentId}:${serverId}`; // 使用冒号分隔避免与 serverId 冲突
}

export function parseDisabledToolsText(rawText: string): string[] { // 解析逗号分隔禁用工具名并去重保序
  const seen = new Set<string>(); // 去重集合
  const parsed: string[] = []; // 结果数组
  for (const part of rawText.split(",")) { // 按逗号拆分工具名
    const trimmed = part.trim(); // 去除首尾空白
    if (!trimmed || seen.has(trimmed)) continue; // 忽略空项与重复项
    seen.add(trimmed); // 记录已出现工具名
    parsed.push(trimmed); // 保序收集
  }
  return parsed; // 返回规整后的工具名数组
}

export interface McpTabControllerSlot { // 持有当前活跃控制器的可变槽位（对齐 React ref，修复 R2-01）
  current: McpTabStateController | null; // 指向本次 effect setup 创建的控制器实例
}

export interface McpTabControllerMount { // 单次 effect 生命周期挂载句柄（供组件与单测共享，修复 R2-01）
  readonly controller: McpTabStateController; // 本次 setup 新建的控制器实例
  readonly initialRefresh: Promise<boolean>; // 本次 setup 触发的首屏刷新 Promise
  cleanup(): void; // 仅退订并销毁本次 setup 创建的控制器实例
}

export function createInitialMcpTabState(): McpTabState { // 创建空白初始视图状态，避免渲染期创建单例控制器（修复 R2-01）
  return {
    servers: [], // 初始空上游列表
    endpoints: [], // 初始空端点列表
    selectedAgentId: "agy", // 默认选中 agy 端点
    loading: false, // 初始未加载
    savingPolicy: false, // 初始未保存
    disabledInputs: {}, // 初始空草稿映射
    dirtyDraftKeys: [], // 初始无脏草稿
  };
}

export function mountMcpTabController( // 在每次 effect setup 内新建并发布控制器，cleanup 仅销毁本次实例（修复 R2-01）
  slot: McpTabControllerSlot,
  deps: McpTabStateDeps,
  onState: (next: McpTabState) => void,
): McpTabControllerMount {
  let active = true; // 本次 effect 实例存活守卫，cleanup 后绝不再推送状态
  const controller = createMcpTabStateController(deps); // 每次 setup 新建独立控制器，避免 StrictMode 复用到已 dispose 实例
  slot.current = controller; // 发布本次控制器到共享 ref 槽位
  const unsubscribe = controller.subscribe((next) => { // 订阅本次控制器状态变更
    if (active) { // 仅当本次 effect 仍存活时回写视图状态
      onState(next);
    }
  });
  const initialRefresh = controller.refresh(); // 启动本次 setup 的首屏只读刷新
  return {
    controller,
    initialRefresh,
    cleanup() { // 仅清理本次 setup 创建的实例，不误伤重连后新建的控制器
      active = false; // 立即屏蔽本次订阅推送
      unsubscribe(); // 退订本次状态监听
      controller.dispose(); // 仅销毁本次控制器使在途请求失活
      if (slot.current === controller) { // 仅当槽位仍指向本次实例时清空引用
        slot.current = null;
      }
    },
  };
}

export function createMcpTabStateController(deps: McpTabStateDeps): McpTabStateController { // 创建带 operationId 守卫、草稿保护与保存互斥队列的状态控制器（修复 E01）
  let disposed = false; // 卸载失活标志
  let refreshOpId = 0; // 递增刷新操作序号（每次 refresh 或策略提交成功均单调推进）
  let pendingSaveCount = 0; // 当前串行队列中待完成保存计数
  let saveQueue: Promise<unknown> = Promise.resolve(); // 策略保存串行互斥链（防并发保存乱序覆盖）
  const dirtyDraftKeys = new Set<string>(); // 标记用户正在编辑的草稿键（后台刷新绝不覆盖）
  const draftVersions = new Map<string, number>(); // 每个草稿键的编辑版本号（判断保存期间是否有新键入）
  const listeners = new Set<(state: McpTabState) => void>(); // 状态监听者集合

  let state: McpTabState = { // 初始化默认视图状态
    servers: [], // 初始空上游列表
    endpoints: [], // 初始空端点列表
    selectedAgentId: "agy", // 默认选中 agy 端点
    loading: false, // 初始未加载
    savingPolicy: false, // 初始未保存
    disabledInputs: {}, // 初始空草稿映射
    dirtyDraftKeys: [], // 初始无脏草稿
  };

  const emit = (next: McpTabState): void => { // 更新状态快照并通知全部监听者
    state = next; // 替换不可变快照
    for (const listener of [...listeners]) { // 遍历快照副本防回调内退订干扰
      listener(state); // 推送最新状态
    }
  };

  const findPolicyDisabledText = (agentId: string, serverId: string): string => { // 读取内存中最新服务端策略对应的逗号串
    const ep = state.endpoints.find((item) => item.agentId === agentId); // 查找目标端点
    const pol = ep?.serverPolicies.find((item) => item.serverId === serverId); // 查找目标上游策略
    return pol ? pol.disabledTools.join(", ") : ""; // 拼接为文本回退值
  };

  const refresh = async (): Promise<boolean> => { // 执行带 operationId 校验的只读列表刷新
    if (disposed) return false; // 已卸载直接拒绝执行
    refreshOpId += 1; // 分配严格递增的本次刷新序号
    const opId = refreshOpId; // 捕获本次刷新所属序号
    emit({ ...state, loading: true }); // 标记最新刷新进行中

    try {
      const res = await deps.fetchList(); // 等待 pcc.mcp.list 返回
      if (disposed || opId !== refreshOpId) { // 每个 await 恢复后校验未卸载且仍为最新操作序号，拦截迟到旧回包（修复 E01）
        return false; // 丢弃过期响应，绝不回写界面与草稿
      }

      const nextSelectedAgentId = res.endpoints.some((ep) => ep.agentId === state.selectedAgentId)
        ? state.selectedAgentId // 保持当前选中端点
        : (res.endpoints[0]?.agentId ?? "agy"); // 当前端点不存在时回退首个端点或 agy

      const validKeys = new Set<string>(); // 记录本次快照仍存在的策略键
      const nextDisabledInputs: Record<string, string> = {}; // 构造合并后的草稿表
      for (const ep of res.endpoints) { // 遍历全部端点策略
        for (const pol of ep.serverPolicies) { // 遍历单个上游策略
          const key = makeMcpPolicyDraftKey(ep.agentId, pol.serverId); // 生成草稿键
          validKeys.add(key); // 登记有效键
          if (dirtyDraftKeys.has(key) && Object.prototype.hasOwnProperty.call(state.disabledInputs, key)) { // 用户正在编辑该草稿时保留本地输入，禁止后台刷新覆盖（修复 E01）
            nextDisabledInputs[key] = state.disabledInputs[key]!; // 保留未保存草稿
          } else {
            nextDisabledInputs[key] = pol.disabledTools.join(", "); // 未编辑项同步为最新服务端值
          }
        }
      }
      for (const key of [...dirtyDraftKeys]) { // 清理已被删除上游对应的残留脏键
        if (!validKeys.has(key)) {
          dirtyDraftKeys.delete(key); // 摘除无效脏标记
        }
      }

      emit({ // 一次性提交最新视图状态并结束 loading
        ...state,
        servers: [...res.servers],
        endpoints: [...res.endpoints],
        selectedAgentId: nextSelectedAgentId,
        loading: false,
        disabledInputs: nextDisabledInputs,
        dirtyDraftKeys: [...dirtyDraftKeys],
      });
      return true; // 返回本次刷新已被采纳
    } catch (err) {
      if (disposed || opId !== refreshOpId) { // 过期刷新或卸载后的异常静默吞掉，不覆盖新刷新状态
        return false;
      }
      emit({ ...state, loading: false }); // 仅当自身为最新请求时复位 loading
      deps.onRefreshError?.(err); // 通知上层展示错误提示
      return false; // 返回未采纳
    }
  };

  const setSelectedAgentId = (agentId: string): void => { // 切换当前查看端点，同时完整保留所有脏草稿
    if (disposed || state.selectedAgentId === agentId) return; // 未变化或已卸载跳过
    emit({ ...state, selectedAgentId: agentId }); // 更新选中端点
  };

  const editDisabledToolsDraft = (agentId: string, serverId: string, rawText: string): void => { // 响应用户输入更新草稿并标脏
    if (disposed) return; // 已卸载跳过
    const key = makeMcpPolicyDraftKey(agentId, serverId); // 构造草稿键
    draftVersions.set(key, (draftVersions.get(key) ?? 0) + 1); // 推进编辑版本，用于判定保存期间是否继续键入
    dirtyDraftKeys.add(key); // 标记该策略草稿处于编辑态
    emit({ // 写入新草稿值并通知 UI
      ...state,
      disabledInputs: {
        ...state.disabledInputs,
        [key]: rawText,
      },
      dirtyDraftKeys: [...dirtyDraftKeys],
    });
  };

  const saveToolPolicy = (params: {
    agentId: string;
    serverId: string;
    enabled: boolean;
    disabledRawText?: string;
  }): Promise<McpSetToolPolicyRpcResult | null> => { // 将策略保存放入串行互斥队列，杜绝并发保存乱序写回（修复 E01）
    if (disposed) return Promise.resolve(null); // 已卸载直接返回
    pendingSaveCount += 1; // 增加队列内待完成保存计数
    emit({ ...state, savingPolicy: true }); // 标记正在保存

    const run = async (): Promise<McpSetToolPolicyRpcResult | null> => { // 单次串行保存逻辑
      try {
        if (disposed) return null; // 排队期间卸载则放弃执行
        const key = makeMcpPolicyDraftKey(params.agentId, params.serverId); // 构造草稿键
        const draftVersionBeforeSave = draftVersions.get(key) ?? 0; // 记录发起保存时的草稿版本
        const rawText =
          params.disabledRawText !== undefined
            ? params.disabledRawText // 优先采用显式传入文本
            : (state.disabledInputs[key] ?? findPolicyDisabledText(params.agentId, params.serverId)); // 否则读取当前最新草稿或服务端策略
        const disabledTools = parseDisabledToolsText(rawText); // 解析待提交禁用工具列表

        const res = await deps.setToolPolicy({ // 提交 pcc.mcp.set_tool_policy
          agentId: params.agentId,
          serverId: params.serverId,
          enabled: params.enabled,
          disabledTools,
        });
        if (disposed) return res; // 保存返回时若已卸载则不写状态

        if (res.ok) { // 保存成功后立刻推进 refreshOpId 淘汰一切保存前发起的旧刷新回包，并即时合入新策略
          refreshOpId += 1; // 立即使保存前在途的旧 list 响应失活（修复 E01）
          const nextEndpoints = state.endpoints.map((ep) => { // 局部同步已落库的端点策略与预算
            if (ep.agentId !== params.agentId) return ep;
            return {
              ...ep,
              toolCount: res.toolCount,
              utf8Bytes: res.utf8Bytes,
              overBudget: res.overBudget,
              serverPolicies: ep.serverPolicies.map((pol) =>
                pol.serverId === params.serverId
                  ? { ...pol, enabled: params.enabled, disabledTools }
                  : pol,
              ),
            };
          });
          const nextDisabledInputs = { ...state.disabledInputs }; // 复制草稿表
          if ((draftVersions.get(key) ?? 0) === draftVersionBeforeSave) { // 保存期间用户未再修改该草稿时，清除脏标记并规整回显文本
            dirtyDraftKeys.delete(key); // 释放脏标记
            nextDisabledInputs[key] = disabledTools.join(", "); // 写回服务端已确认的规整串
          }
          emit({ // 提交本地已确认的新策略状态
            ...state,
            endpoints: nextEndpoints,
            disabledInputs: nextDisabledInputs,
            dirtyDraftKeys: [...dirtyDraftKeys],
          });
          await refresh(); // 随后拉取最新完整视图（期间仍保护任何更新的脏草稿）
        }
        return res; // 返回 RPC 原始结果供 UI 弹 toast
      } finally {
        pendingSaveCount = Math.max(0, pendingSaveCount - 1); // 扣减待完成保存计数
        if (!disposed) { // 仅未卸载时同步 savingPolicy 状态
          emit({ ...state, savingPolicy: pendingSaveCount > 0 });
        }
      }
    };

    const nextTask = saveQueue.then(run, run); // 无论前一任务成功或失败都严格按序串行推进
    saveQueue = nextTask.catch(() => undefined); // 吸收链尾异常防止后续队列断裂
    return nextTask; // 返回本次保存的独立 Promise
  };

  const dispose = (): void => { // 卸载清理：失活全部在途刷新与保存写回
    disposed = true; // 置卸载标志
    refreshOpId += 1; // 推进序号使在途刷新彻底失活
    listeners.clear(); // 释放全部监听者引用
  };

  return {
    getState: () => state, // 返回当前不可变状态快照
    subscribe(listener) { // 注册监听函数
      listeners.add(listener); // 加入订阅集
      return () => {
        listeners.delete(listener); // 退订移除
      };
    },
    refresh,
    setSelectedAgentId,
    editDisabledToolsDraft,
    saveToolPolicy,
    dispose,
  };
}
