import type { TabId } from "../../shared/types"; // 引入 5-Tab 标识符类型

// 改动原因：抽出顶栏统一刷新分发与竞态控制器；业务背景：保证单一「刷新」按钮同步拉取壳层数据并分发至当前激活 Tab 加载器，且通过单调 refreshOpId 丢弃慢旧回包并绝不覆盖未保存弹窗草稿（03 §6.2 / TC-009）；影响范围：client/shell/ControlCenterScreen.tsx 与单元测试

export type TabRefreshHandler = () => Promise<void> | void; // 各业务 Tab 注册的刷新函数签名

export interface ShellRefreshControllerOptions<TShellData> { // 控制器依赖注入配置
  readonly fetchShell: () => Promise<TShellData>; // 拉取壳层运行态/扫描/快照只读数据
  readonly onShellSuccess: (data: TShellData) => void; // 仅最新 opId 允许写回壳层状态
  readonly onShellError?: (err: unknown) => void; // 仅最新 opId 允许弹出错误提示
  readonly onRefreshingChange?: (refreshing: boolean) => void; // 同步刷新按钮加载态
}

export interface RefreshRunOptions { // 单次刷新分发选项
  readonly includeTab?: boolean; // 是否同步调用当前激活 Tab 注册的加载器（默认 true）
}

export interface ShellRefreshController { // 壳层统一刷新控制器对外接口
  registerTabRefresh: (tabId: TabId, fn: TabRefreshHandler) => () => void; // 注册或替换某 Tab 的刷新回调并返回注销函数
  refresh: (activeTab: TabId, runOptions?: RefreshRunOptions) => Promise<void>; // 执行单次统一刷新（壳层 + 可选当前激活 Tab）
  getLatestOpId: () => number; // 返回当前最新操作序号供断言或调试
  invalidate: () => void; // 组件卸载时作废全部在途刷新回包
}

export function createShellRefreshController<TShellData>( // 创建带 refreshOpId 守卫的壳层统一刷新控制器
  options: ShellRefreshControllerOptions<TShellData>,
): ShellRefreshController {
  let latestOpId = 0; // 单调递增刷新代际序号
  let disposed = false; // 卸载作废标志
  const tabHandlers = new Map<TabId, TabRefreshHandler>(); // 按 TabId 索引已注册的刷新回调函数

  return {
    registerTabRefresh(tabId: TabId, fn: TabRefreshHandler): () => void { // 注册当前 Tab 的自有列表加载器
      tabHandlers.set(tabId, fn); // 绑定最新回调
      return () => { // 卸载或 Tab 切换清理时仅在引用仍匹配时注销，避免误删新挂载实例回调
        if (tabHandlers.get(tabId) === fn) {
          tabHandlers.delete(tabId);
        }
      };
    },

    async refresh(activeTab: TabId, runOptions?: RefreshRunOptions): Promise<void> { // 触发统一刷新：并行拉取壳层 + 按需触发当前激活 Tab 回调
      if (disposed) return; // 已卸载直接返回
      const opId = ++latestOpId; // 分配本次刷新唯一序号
      options.onRefreshingChange?.(true); // 置刷新中状态

      const includeTab = runOptions?.includeTab ?? true; // 手动刷新与初始默认均协同刷新激活 Tab
      const activeHandler = includeTab ? tabHandlers.get(activeTab) : undefined; // 仅读取当前激活 Tab 注册的加载器（不骚扰其他 Tab）
      const shellPromise = options.fetchShell(); // 启动壳层只读刷新
      const tabPromise = activeHandler
        ? (() => {
            try {
              return Promise.resolve(activeHandler()); // 同步触发激活 Tab 加载器与 shell 并行，并捕获同步抛错
            } catch (syncErr) {
              return Promise.reject(syncErr);
            }
          })()
        : Promise.resolve(); // 未注册或跳过 Tab 刷新时立即完成

      try {
        const [shellData] = await Promise.all([shellPromise, tabPromise]); // 等待壳层与激活 Tab 均完成
        if (disposed || opId !== latestOpId) return; // 丢弃迟到旧回包，绝不覆盖新态或重置草稿
        options.onShellSuccess(shellData); // 写回最新只读状态
      } catch (err) {
        if (disposed || opId !== latestOpId) return; // 忽略过期请求的错误通知
        options.onShellError?.(err); // 仅对最新操作报告错误
      } finally {
        if (!disposed && opId === latestOpId) {
          options.onRefreshingChange?.(false); // 仅当前最新操作有权结束刷新加载态
        }
      }
    },

    getLatestOpId(): number { // 获取当前最新刷新序号
      return latestOpId;
    },

    invalidate(): void { // 卸载时递增序号并清空注册表，阻止旧响应写状态
      disposed = true;
      latestOpId += 1;
      tabHandlers.clear();
    },
  };
}
