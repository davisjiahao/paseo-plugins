// 改动原因：新增单仓安全归档 UI 逻辑与 MultiRepoSidebar 结构守卫 TDD 单测；业务背景：锁定 fail-closed 二次确认门禁、单根会话归档与工作区归档严格分离、以及解除 Plus 与 Archive 紧邻误触；影响范围：client/wizard/single-archive-model.ts 与 client/sidebar/MultiRepoSidebar.tsx
import assert from "node:assert/strict"; // 引入严格断言库
import fs from "node:fs"; // 引入文件系统读取 MultiRepoSidebar.tsx 源码
import path from "node:path"; // 引入路径工具定位目标源码文件
import test from "node:test"; // 引入 Node 内置测试运行器
import { fileURLToPath } from "node:url"; // 将 ESM URL 转为绝对路径
import { QueryClient, QueryObserver, onlineManager } from "@tanstack/react-query"; // 引入真实 TanStack Query 验证宿主默认 refetchOnMount:false 与 paused 场景
import ts from "typescript"; // 使用 TypeScript AST 精准断言 JSX 与回调函数结构
import {
  advanceInspectAttemptState, // 同步推进弹窗打开/切换尝试序号的纯函数
  allocateInspectAttemptId, // 生成全局递增预检尝试序号的纯函数
  buildSingleArchiveQueryOptions, // 构造强制实时刷新与防暂停缓存的 Query 配置纯函数
  buildSingleArchiveScopeKey, // 构造 hostId:workspaceId:attemptId 隔离键纯函数
  canConfirmSingleWorkspaceArchive, // 单仓安全归档 fail-closed 确认门禁纯函数
  createInitialInspectAttemptState, // 构造初始弹窗尝试状态纯函数
  executeScopedArchiveConfirm, // 改动原因：引入受作用域与卸载清理保护的确认归档协调纯函数（P0-S1）；业务背景：供无 DOM 单测直接验证卸载后迟到回调防串扰；影响范围：tests/single-workspace-archive-ui.test.ts
  isConfirmScopeStillActive, // 校验异步提交回调前后作用域未漂移的纯函数
  resolveEffectiveSingleArchiveCounts, // 服务端与客户端侧栏会话数兜底合并纯函数
  resolveScopedRiskAck, // 基于 scopeKey 首帧物理隔离勾选态的纯函数
} from "../client/wizard/single-archive-model"; // 指向新建单仓弹窗纯逻辑模型

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."); // 定位插件根目录
const SIDEBAR_PATH = path.join(PLUGIN_ROOT, "client", "sidebar", "MultiRepoSidebar.tsx"); // 定位侧边栏主组件源码路径
const MODAL_PATH = path.join(PLUGIN_ROOT, "client", "wizard", "SingleWorkspaceArchiveModal.tsx"); // 定位单仓安全归档弹窗源码路径

// 改动原因：解析 MultiRepoSidebar.tsx 为 TSX AST 辅助函数；业务背景：供本文件结构断言精准定位函数体与 JSX 属性；影响范围：本测试文件
function parseSidebarAst(): { sourceFile: ts.SourceFile; sourceText: string } { // 解析侧边栏源码 AST
  const sourceText = fs.readFileSync(SIDEBAR_PATH, "utf8"); // 读取最新源码全文
  const sourceFile = ts.createSourceFile(SIDEBAR_PATH, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX); // 按 TSX 解析 AST
  return { sourceFile, sourceText }; // 返回 AST 与原文
} // 结束 parseSidebarAst

// 改动原因：在 AST 中按名称查找函数声明辅助函数；业务背景：精准定位 SingleWorkspaceRow 组件；影响范围：本测试文件
function findFunctionDeclaration(sourceFile: ts.SourceFile, fnName: string): ts.FunctionDeclaration { // 查找具名函数声明
  let matched: ts.FunctionDeclaration | null = null; // 暂存命中节点
  const visit = (node: ts.Node) => { // 深度优先遍历 AST
    if (ts.isFunctionDeclaration(node) && node.name?.text === fnName) { // 命中目标函数声明
      matched = node; // 保存节点
      return; // 停止向下搜索
    } // 结束命中判断
    ts.forEachChild(node, visit); // 遍历子节点
  }; // 结束遍历函数
  visit(sourceFile); // 从根节点开始遍历
  assert.ok(matched, `未在 MultiRepoSidebar.tsx 找到函数 ${fnName}`); // 缺失直接失败
  return matched; // 返回命中的函数节点
} // 结束 findFunctionDeclaration

// 改动原因：增强紧凑操作按钮 AST 采集结果，携带原始 JsxAttribute/JSX 元素节点供回调体与无条件渲染断言；业务背景：消除仅靠字符串包含的盲区（P2-T2）；影响范围：本测试文件
interface CollectedActionButton { // 采集的 CompactActionIconButton 结构摘要
  readonly element: ts.JsxOpeningLikeElement; // JSX 节点本身，用于向上回溯是否处于条件渲染分支
  readonly iconName: string; // 图标名属性文本
  readonly label: string; // 无障碍文案属性文本
  readonly onPressExpr: ts.Expression | null; // onPress 回调原始 AST 表达式
  readonly onPress: string; // onPress 源码文本
  readonly disabled: string | null; // disabled 属性原文
} // 结束 CollectedActionButton

// 改动原因：收集指定 AST 子树内的 CompactActionIconButton 属性摘要与 AST 节点；业务背景：精准验证单根与非单根分支行尾操作按钮集合、回调体与渲染条件；影响范围：本测试文件
function collectCompactActionButtons( // 收集指定子树中所有 CompactActionIconButton
  root: ts.Node, // 目标 AST 子树根
  sourceFile: ts.SourceFile, // 所属 SourceFile
): CollectedActionButton[] { // 返回提取的按钮属性与 AST 节点列表
  const buttons: CollectedActionButton[] = []; // 收集数组
  const visit = (node: ts.Node) => { // 遍历子树
    if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) { // 检查 JSX 开标签或自闭合标签
      if (node.tagName.getText(sourceFile) === "CompactActionIconButton") { // 仅采集紧凑图标按钮
        const attrs = new Map<string, string>(); // 映射属性名到源码文本
        let onPressExpr: ts.Expression | null = null; // 保留 onPress AST 表达式
        for (const prop of node.attributes.properties) { // 遍历属性列表
          if (ts.isJsxAttribute(prop) && prop.initializer) { // 仅采集带值的具名属性
            const attrName = prop.name.getText(sourceFile); // 读取属性名
            attrs.set(attrName, prop.initializer.getText(sourceFile)); // 记录源码原文
            if (attrName === "onPress" && ts.isJsxExpression(prop.initializer) && prop.initializer.expression) { // 捕获回调 AST
              onPressExpr = prop.initializer.expression; // 记录表达式节点
            } // 结束 onPress 捕获
          } // 结束属性判断
        } // 结束属性遍历
        buttons.push({ // 记录当前按钮属性摘要
          element: node, // 保存 JSX 节点
          iconName: attrs.get("iconName") ?? "", // 图标名属性
          label: attrs.get("label") ?? "", // 无障碍文案属性
          onPressExpr, // 回调 AST 节点
          onPress: attrs.get("onPress") ?? "", // 点击回调属性
          disabled: attrs.get("disabled") ?? null, // 禁用状态属性
        }); // 结束 push
      } // 结束标签名匹配
    } // 结束 JSX 标签判断
    ts.forEachChild(node, visit); // 递归遍历子节点
  }; // 结束遍历器
  visit(root); // 启动遍历
  return buttons; // 返回采集结果
} // 结束 collectCompactActionButtons

// 改动原因：严格校验箭头函数回调体为无条件直达单一 CallExpression（拒绝 &&/||/三元/多语句/条件分支短路，P2-T2）；业务背景：防止 `() => false && onArchiveAgent(agent)` 绕过 AST 守卫；影响范围：本测试文件
function extractUnconditionalSingleCall(expr: ts.Expression | null, sourceFile: ts.SourceFile): ts.CallExpression { // 仅允许 () => fn(...) 或 () => { fn(...); } 无短路直达调用
  assert.ok(expr && ts.isArrowFunction(expr), `预期 onPress 为箭头函数，实际为：${expr?.getText(sourceFile) ?? "null"}`); // 必须是箭头函数
  let bodyExpr: ts.Expression; // 提取回调主表达式
  if (ts.isBlock(expr.body)) { // 若为块体仅允许恰好 1 条 ExpressionStatement
    assert.equal(expr.body.statements.length, 1, `回调块体仅允许 1 条语句，实际=${expr.body.getText(sourceFile)}`); // 拒绝多语句与控制流
    const onlyStmt = expr.body.statements[0]!; // 读取唯一语句
    assert.ok(ts.isExpressionStatement(onlyStmt), `回调块体仅允许 ExpressionStatement，实际=${onlyStmt.getText(sourceFile)}`); // 拒绝 if/return/throw 等分支语句
    bodyExpr = onlyStmt.expression; // 提取表达式主体
  } else { // 简写箭头体直接使用表达式
    bodyExpr = expr.body; // 提取表达式主体
  } // 结束块体解包
  assert.ok( // 顶层节点必须是直接 CallExpression，拒绝 && / || / ?? / 三元条件短路包裹
    ts.isCallExpression(bodyExpr),
    `回调体必须是无条件直达的 CallExpression（严禁 &&/||/三元短路），实际为：${bodyExpr.getText(sourceFile)}`,
  ); // 结束直接调用断言
  const visitForbiddenBranch = (node: ts.Node) => { // 递归校验调用表达式与参数内部同样不含逻辑短路或条件分支
    assert.ok(
      !ts.isBinaryExpression(node) && !ts.isConditionalExpression(node) && !ts.isIfStatement(node),
      `回调调用内部禁止包含条件或逻辑短路运算符：${node.getText(sourceFile)}`,
    ); // 结束禁止条件判断
    ts.forEachChild(node, visitForbiddenBranch); // 继续检查子节点
  }; // 结束短路扫描器
  visitForbiddenBranch(bodyExpr); // 校验无任何内嵌条件/短路
  return bodyExpr; // 返回唯一无条件直达调用节点
} // 结束 extractUnconditionalSingleCall

// 改动原因：校验给定 JSX 按钮在其 RowTrailingStatusOrActions actions 属性内部为无条件渲染；业务背景：防止 MoreHorizontal 被条件表达式或短路逻辑门控隐藏（P2-T2）；影响范围：本测试文件
function assertUnconditionalInsideActions(element: ts.JsxOpeningLikeElement, sourceFile: ts.SourceFile): void { // 向上回溯至 actions JSX 属性检查无条件表达式
  let cursor: ts.Node | undefined = element.parent; // 从父节点开始上溯
  while (cursor) { // 沿父链遍历
    if (ts.isJsxAttribute(cursor) && cursor.name.getText(sourceFile) === "actions") { // 到达 RowTrailingStatusOrActions.actions 边界即通过
      return; // 确认无条件渲染
    } // 结束边界判断
    assert.ok( // 在到达 actions 边界前严禁出现三元条件、逻辑短路或 if 语句包裹
      !ts.isConditionalExpression(cursor) && !ts.isIfStatement(cursor) && !ts.isBinaryExpression(cursor),
      `按钮 ${element.getText(sourceFile)} 不应被条件表达式包裹，实际祖先节点：${cursor.getText(sourceFile)}`,
    ); // 断言无条件包裹
    cursor = cursor.parent; // 继续上溯
  } // 结束父链遍历
  assert.fail(`未找到 ${element.getText(sourceFile)} 的 RowTrailingStatusOrActions actions 祖先`); // 防护失败
} // 结束 assertUnconditionalInsideActions

test("canConfirmSingleWorkspaceArchive: 严格执行 fail-closed（含 isFetching/paused/attempt 校验）与高危 linked worktree 二次勾选门禁", () => { // 验证弹窗确认按钮状态矩阵
  // 1. 加载中 / 刷新中 / 离线暂停 / 报错 / 无数据 / 非当前尝试成功 / 归档中 一律 fail-closed 禁用
  assert.equal(
    canConfirmSingleWorkspaceArchive({
      isLoading: true, // 初次加载中
      isFetching: false,
      fetchStatus: "idle",
      isError: false,
      hasData: true,
      isCurrentAttemptSuccess: true,
      isArchiving: false,
      requiresRiskAck: false,
      riskAcknowledged: true,
    }),
    false, // 必须禁用
  );
  assert.equal(
    canConfirmSingleWorkspaceArchive({
      isLoading: false,
      isFetching: true, // 正在后台刷新或重试中
      fetchStatus: "fetching",
      isError: false,
      hasData: true, // 即使已有旧数据也必须禁用
      isCurrentAttemptSuccess: true,
      isArchiving: false,
      requiresRiskAck: false,
      riskAcknowledged: true,
    }),
    false, // 必须禁用
  );
  assert.equal(
    canConfirmSingleWorkspaceArchive({
      isLoading: false,
      isFetching: false,
      fetchStatus: "paused", // 离线暂停态即使缓存命中也必须禁用
      isError: false,
      hasData: true,
      isCurrentAttemptSuccess: true,
      isArchiving: false,
      requiresRiskAck: false,
      riskAcknowledged: true,
    }),
    false, // 必须禁用
  );
  assert.equal(
    canConfirmSingleWorkspaceArchive({
      isLoading: false,
      isFetching: false,
      fetchStatus: "idle",
      isError: false,
      hasData: true,
      isCurrentAttemptSuccess: false, // 响应非当前 (hostId, workspaceId, attemptId) 严格禁用
      isArchiving: false,
      requiresRiskAck: false,
      riskAcknowledged: true,
    }),
    false, // 必须禁用
  );
  assert.equal(
    canConfirmSingleWorkspaceArchive({
      isLoading: false,
      isFetching: false,
      fetchStatus: "idle",
      isError: true, // 检查失败
      hasData: true,
      isCurrentAttemptSuccess: false,
      isArchiving: false,
      requiresRiskAck: false,
      riskAcknowledged: true,
    }),
    false, // 必须禁用
  );
  assert.equal(
    canConfirmSingleWorkspaceArchive({
      isLoading: false,
      isFetching: false,
      fetchStatus: "idle",
      isError: false,
      hasData: false, // 尚未返回检查结果
      isCurrentAttemptSuccess: false,
      isArchiving: false,
      requiresRiskAck: false,
      riskAcknowledged: true,
    }),
    false, // 必须禁用
  );
  assert.equal(
    canConfirmSingleWorkspaceArchive({
      isLoading: false,
      isFetching: false,
      fetchStatus: "idle",
      isError: false,
      hasData: true,
      isCurrentAttemptSuccess: true,
      isArchiving: true, // 正在提交归档
      requiresRiskAck: false,
      riskAcknowledged: true,
    }),
    false, // 必须禁用
  );

  // 2. 高危 linked worktree（requiresRiskAck=true）未勾选风险确认框时严格禁用，勾选后放行
  assert.equal(
    canConfirmSingleWorkspaceArchive({
      isLoading: false,
      isFetching: false,
      fetchStatus: "idle",
      isError: false,
      hasData: true,
      isCurrentAttemptSuccess: true,
      isArchiving: false,
      requiresRiskAck: true, // 高危 worktree
      riskAcknowledged: false, // 尚未勾选
    }),
    false, // 严格禁用确认按钮
  );
  assert.equal(
    canConfirmSingleWorkspaceArchive({
      isLoading: false,
      isFetching: false,
      fetchStatus: "idle",
      isError: false,
      hasData: true,
      isCurrentAttemptSuccess: true,
      isArchiving: false,
      requiresRiskAck: true, // 高危 worktree
      riskAcknowledged: true, // 已显式勾选
    }),
    true, // 放行确认按钮
  );

  // 3. 低风险场景（requiresRiskAck=false）检查就绪即放行，无需勾选风险框
  assert.equal(
    canConfirmSingleWorkspaceArchive({
      isLoading: false,
      isFetching: false,
      fetchStatus: "idle",
      isError: false,
      hasData: true,
      isCurrentAttemptSuccess: true,
      isArchiving: false,
      requiresRiskAck: false, // 低风险或非 worktree
      riskAcknowledged: false, // 未勾选也放行
    }),
    true, // 允许点击确认归档
  );
}); // 结束 canConfirmSingleWorkspaceArchive 单测

test("P0-S1: 真实 TanStack Query（宿主默认 refetchOnMount:false）验证重开重查、paused 拦截、A/B 首帧清零与迟到回包隔离", async () => { // 真实 QueryClient + QueryObserver 生命周期回归
  // 1. 构造与 Paseo 0.18.2 桌面 Web bundle 一致的 QueryClient 默认配置（refetchOnMount: false）
  const queryClient = new QueryClient({ // 复现宿主默认配置
    defaultOptions: { queries: { refetchOnMount: false, retry: false } }, // 宿主默认禁用挂载重查
  }); // 结束 QueryClient 构造

  let rpcCalls = 0; // 记录真实 RPC 调用次数
  const createInspectResult = (workspaceId: string, requiresRiskAck: boolean) => ({ // 构造预检返回值
    workspaceId,
    workspaceTitle: workspaceId,
    directory: `/tmp/${workspaceId}`,
    workspaceKind: "worktree",
    isLinkedWorktree: true,
    directoryExists: true,
    isGitRepo: true,
    branch: "main",
    dirtyCount: requiresRiskAck ? 1 : 0,
    untrackedCount: 0,
    unpushedCount: 0,
    hasUpstream: true,
    unarchivedAgentCount: 0,
    runningAgentCount: 0,
    hasRisk: requiresRiskAck,
    requiresRiskAck,
    warnings: requiresRiskAck ? ["存在 1 个未提交的已跟踪改动文件。"] : [],
  });

  // 场景①：首次干净预检关闭后重开同一工作区（即使宿主 refetchOnMount:false），必须发起第 2 次 RPC 且旧缓存不可放行
  let attemptState = createInitialInspectAttemptState(); // 初始关闭态
  attemptState = advanceInspectAttemptState(attemptState, { open: true, hostId: "h1", workspaceId: "ws-1" }); // 第 1 次打开
  const firstAttemptId = attemptState.attemptId; // 记录第 1 次尝试 ID
  const firstScopeKey = buildSingleArchiveScopeKey("h1", "ws-1", firstAttemptId); // 构建第 1 次作用域键
  let dirtyNow = false; // 第 1 次打开时仓库干净
  const firstOptions = buildSingleArchiveQueryOptions({ // 生成第 1 次打开 Query 配置
    open: true,
    hostId: "h1",
    workspaceId: "ws-1",
    attemptId: firstAttemptId,
    inspectFn: async ({ workspaceId }) => {
      rpcCalls += 1; // 累加 RPC 次数
      return createInspectResult(workspaceId, dirtyNow); // 返回当前状态
    },
  });
  const firstObserver = new QueryObserver(queryClient, firstOptions); // 挂载第 1 次观察器
  const unsubFirst = firstObserver.subscribe(() => {}); // 激活订阅触发请求
  await firstObserver.refetch(); // 等待第 1 次请求完成
  const firstResult = firstObserver.getCurrentResult(); // 读取第 1 次结果
  assert.equal(rpcCalls, 1); // 确认发起第 1 次 RPC
  assert.equal(firstResult.data?.inspect.requiresRiskAck, false); // 第 1 次干净
  unsubFirst(); // 关闭并卸载第 1 次弹窗
  firstObserver.destroy(); // 销毁第 1 次观察器

  // 关闭期间工作区被改脏，重开同一工作区弹窗（open false -> true 或重新挂载）
  dirtyNow = true; // 模拟磁盘变脏
  attemptState = advanceInspectAttemptState(attemptState, { open: false, hostId: "h1", workspaceId: "ws-1" }); // 先关闭
  attemptState = advanceInspectAttemptState(attemptState, { open: true, hostId: "h1", workspaceId: "ws-1" }); // 第 2 次重开
  const secondAttemptId = attemptState.attemptId; // 第 2 次尝试 ID 必须严格递增
  assert.ok(secondAttemptId > firstAttemptId, "重开弹窗必须分配新的递增 inspectAttemptId"); // 校验序号递增
  const secondOptions = buildSingleArchiveQueryOptions({ // 生成第 2 次打开 Query 配置
    open: true,
    hostId: "h1",
    workspaceId: "ws-1",
    attemptId: secondAttemptId,
    inspectFn: async ({ workspaceId }) => {
      rpcCalls += 1; // 累加 RPC 次数
      return createInspectResult(workspaceId, dirtyNow); // 返回变脏后的最新状态
    },
  });
  assert.equal(secondOptions.staleTime, 0); // 必须配置 staleTime: 0
  assert.equal(secondOptions.gcTime, 0); // 必须配置 gcTime: 0
  assert.equal(secondOptions.refetchOnMount, "always"); // 必须覆盖宿主默认 refetchOnMount: false
  assert.equal(secondOptions.networkMode, "always"); // 必须配置 networkMode: always 防离线静默挂起

  const secondObserver = new QueryObserver(queryClient, secondOptions); // 挂载第 2 次弹窗观察器
  const beforeSecondFetch = secondObserver.getCurrentResult(); // 获取挂载首帧快照
  assert.equal(beforeSecondFetch.data, undefined, "新 attemptId 绝不能命中第 1 次干净缓存"); // 首帧不得复用旧缓存
  assert.equal(
    canConfirmSingleWorkspaceArchive({
      isLoading: beforeSecondFetch.isLoading,
      isFetching: beforeSecondFetch.isFetching,
      fetchStatus: beforeSecondFetch.fetchStatus,
      isError: beforeSecondFetch.isError,
      hasData: Boolean(beforeSecondFetch.data),
      isCurrentAttemptSuccess: false,
      isArchiving: false,
      requiresRiskAck: false,
      riskAcknowledged: false,
    }),
    false, // 首帧等待第 2 次 RPC 时必须禁用确认
  );
  const unsubSecond = secondObserver.subscribe(() => {}); // 激活第 2 次订阅
  await new Promise((resolve) => setTimeout(resolve, 20)); // 等待真实 QueryClient 自动发起第 2 次 RPC
  assert.equal(rpcCalls, 2, "重开同一工作区必须触发第 2 次 RPC，不得复用旧缓存"); // 确认实际重发第 2 次 RPC
  const afterSecondFetch = secondObserver.getCurrentResult(); // 获取第 2 次结果
  assert.equal(afterSecondFetch.data?.inspect.requiresRiskAck, true); // 必须看到最新变脏状态
  unsubSecond(); // 卸载
  secondObserver.destroy(); // 清理

  // 场景②：模拟离线 fetchStatus === "paused" 时即使存在缓存命中也必须禁用确认
  onlineManager.setOnline(false); // 切换 TanStack Query 全局离线态
  try {
    const pausedAttempt = allocateInspectAttemptId(); // 分配新尝试 ID
    const pausedKey = buildSingleArchiveQueryOptions({
      open: true,
      hostId: "h1",
      workspaceId: "ws-paused",
      attemptId: pausedAttempt,
      inspectFn: async ({ workspaceId }) => createInspectResult(workspaceId, false),
    }).queryKey;
    const pausedScope = buildSingleArchiveScopeKey("h1", "ws-paused", pausedAttempt); // 作用域键
    queryClient.setQueryData(pausedKey, { scopeKey: pausedScope, inspect: createInspectResult("ws-paused", false) }); // 预置缓存命中
    const pausedObserver = new QueryObserver(queryClient, {
      queryKey: pausedKey,
      queryFn: async () => ({ scopeKey: pausedScope, inspect: createInspectResult("ws-paused", false) }),
      staleTime: 0,
      refetchOnMount: "always",
      networkMode: "online", // 观察离线导致的 fetchStatus === "paused" 行为
    });
    const unsubPaused = pausedObserver.subscribe(() => {}); // 触发挂载
    const pausedSnapshot = pausedObserver.getCurrentResult(); // 读取当前快照
    assert.equal(pausedSnapshot.status, "success"); // 缓存已命中
    assert.equal(pausedSnapshot.fetchStatus, "paused"); // 因离线处于 paused 态
    assert.equal(
      canConfirmSingleWorkspaceArchive({
        isLoading: pausedSnapshot.isLoading,
        isFetching: pausedSnapshot.isFetching,
        fetchStatus: pausedSnapshot.fetchStatus,
        isError: pausedSnapshot.isError,
        hasData: Boolean(pausedSnapshot.data),
        isCurrentAttemptSuccess:
          pausedSnapshot.isSuccess &&
          !pausedSnapshot.isFetching &&
          pausedSnapshot.fetchStatus !== "paused" &&
          pausedSnapshot.data?.scopeKey === pausedScope,
        isArchiving: false,
        requiresRiskAck: false,
        riskAcknowledged: false,
      }),
      false, // fetchStatus === "paused" 时哪怕命中干净缓存也必须禁用确认
    );
    unsubPaused(); // 卸载
    pausedObserver.destroy(); // 清理
  } finally {
    onlineManager.setOnline(true); // 恢复在线状态避免影响后续测试
  }

  // 场景③ & ④：A/B 目标切换首帧自动清零勾选 + 迟到 A 回包不激活 B 确认 + 异步提交校验 scopeKey
  const stateA = advanceInspectAttemptState(createInitialInspectAttemptState(), { open: true, hostId: "h1", workspaceId: "ws-A" }); // 打开目标 A
  const scopeA = buildSingleArchiveScopeKey("h1", "ws-A", stateA.attemptId); // A 作用域键
  const ackStateA = { scopeKey: scopeA, checked: true }; // 用户已勾选 A 的高危确认框
  assert.equal(resolveScopedRiskAck(ackStateA, scopeA), true); // A 生效

  let resolveLateA!: (val: ReturnType<typeof createInspectResult>) => void; // 延迟控制 A 的异步回包
  const lateAOptions = buildSingleArchiveQueryOptions({
    open: true,
    hostId: "h1",
    workspaceId: "ws-A",
    attemptId: stateA.attemptId,
    inspectFn: () => new Promise((resolve) => { resolveLateA = resolve; }), // 挂起 A 的 RPC
  });
  const lateAObserver = new QueryObserver(queryClient, lateAOptions); // 启动 A 查询
  const unsubA = lateAObserver.subscribe(() => {}); // 触发 A 请求

  // 同一挂载实例立即切换到目标 B（首帧，尚未触发任何 useEffect）
  const stateB = advanceInspectAttemptState(stateA, { open: true, hostId: "h2", workspaceId: "ws-B" }); // 切换目标 B
  const scopeB = buildSingleArchiveScopeKey("h2", "ws-B", stateB.attemptId); // B 作用域键
  assert.notEqual(scopeA, scopeB); // 作用域键必须完全不同
  assert.equal(resolveScopedRiskAck(ackStateA, scopeB), false, "切到 B 的首帧勾选态必须立即物理隔离清零"); // 首帧即清零
  assert.equal(isConfirmScopeStillActive(scopeA, scopeB), false, "迟到提交回调不得对新目标 B 写入状态"); // 迟到回调阻断

  // A 的旧请求此时才迟到返回干净结果
  resolveLateA(createInspectResult("ws-A", false)); // A 迟到成功
  await new Promise((resolve) => setTimeout(resolve, 20)); // 等待 Promise 微任务结算
  const bOptions = buildSingleArchiveQueryOptions({
    open: true,
    hostId: "h2",
    workspaceId: "ws-B",
    attemptId: stateB.attemptId,
    inspectFn: () => new Promise<ReturnType<typeof createInspectResult>>(() => {}), // B 仍在加载中
  });
  const bObserver = new QueryObserver(queryClient, bOptions); // B 观察器
  const unsubB = bObserver.subscribe(() => {}); // 激活 B
  const bResult = bObserver.getCurrentResult(); // 读取 B 当前状态
  const isBCurrentSuccess = Boolean( // 先于断言计算当前尝试成功态，避免 TS 控制流将 isSuccess 收窄为 never
    bResult.isSuccess &&
      !bResult.isFetching &&
      bResult.fetchStatus === "idle" &&
      bResult.data?.scopeKey === scopeB,
  );
  assert.equal(bResult.data, undefined, "A 的迟到回包不得污染 B 的缓存槽位"); // 缓存隔离
  assert.equal(
    canConfirmSingleWorkspaceArchive({
      isLoading: bResult.isLoading,
      isFetching: bResult.isFetching,
      fetchStatus: bResult.fetchStatus,
      isError: bResult.isError,
      hasData: Boolean(bResult.data),
      isCurrentAttemptSuccess: isBCurrentSuccess,
      isArchiving: false,
      requiresRiskAck: false,
      riskAcknowledged: resolveScopedRiskAck(ackStateA, scopeB),
    }),
    false, // B 绝不能因 A 迟到回包而被激活确认
  );
  assert.equal(isConfirmScopeStillActive(firstScopeKey, scopeB), false); // 校验历史作用域失效
  unsubA();
  lateAObserver.destroy();
  unsubB();
  bObserver.destroy();
  queryClient.clear(); // 清理查询缓存
}); // 结束 P0-S1 真实 QueryClient 测试

test("P2-S6: SingleWorkspaceArchiveModal Worktree 文案严谨化且保留关键风险词与普通目录表述", () => { // 校验 P2-S6 文案与 S1 接入
  const modalSource = fs.readFileSync(MODAL_PATH, "utf8"); // 读取弹窗源码
  assert.ok(
    modalSource.includes("Git Worktree") && modalSource.includes("永久删除") && modalSource.includes("尝试") && modalSource.includes("不可通过侧栏撤回"),
    "Worktree 横幅文案必须包含 Git Worktree、永久删除、尝试及不可通过侧栏撤回等严谨风险提示",
  ); // 校验横幅严谨文案
  assert.ok(
    !modalSource.includes("Git Worktree：归档后将从磁盘永久删除该工作树目录"),
    "不得保留将不确定删除表述为绝对结果的旧文案",
  ); // 校验移除旧绝对文案
  assert.ok(
    modalSource.includes("普通本地目录：仅从侧栏归档，不会删除磁盘源码目录"),
    "普通本地目录提示文案必须保持不变",
  ); // 校验普通目录文案不变
  assert.ok(
    modalSource.includes("buildSingleArchiveQueryOptions") && modalSource.includes("advanceInspectAttemptState"),
    "SingleWorkspaceArchiveModal 必须接入统一的尝试序号与防旧缓存 Query 配置",
  ); // 校验 Modal 接入
}); // 结束 P2-S6 文案校验

test("resolveEffectiveSingleArchiveCounts: 与客户端侧栏会话数取最大值兜底并同步升级高危确认门禁", () => { // 验证客户端兜底计数合并逻辑
  const merged = resolveEffectiveSingleArchiveCounts({ // 服务端返回 0 但客户端已知存在 1 个运行中会话
    isLinkedWorktree: true, // linked worktree 场景
    serverUnarchivedAgentCount: 0, // 服务端未查到
    serverRunningAgentCount: 0, // 服务端未查到运行态
    serverRequiresRiskAck: false, // 服务端判定低风险
    fallbackUnarchivedAgentCount: 2, // 客户端侧栏存在 2 个未归档会话
    fallbackRunningAgentCount: 1, // 客户端侧栏存在 1 个运行中会话
  }); // 结束合并计算
  assert.equal(merged.unarchivedAgentCount, 2); // 取最大值 2
  assert.equal(merged.runningAgentCount, 1); // 取最大值 1
  assert.equal(merged.requiresRiskAck, true); // worktree + 兜底运行中会话自动升级要求风险勾选
}); // 结束兜底计数单测

test("MultiRepoSidebar 结构守卫: 单根分离归档会话、非单根移除紧邻 Plus 的 Archive、两分支均有 MoreHorizontal 且不直调 SDK archive()", () => { // AST 守卫验证三项核心改造
  const { sourceFile, sourceText } = parseSidebarAst(); // 解析最新侧边栏源码
  const singleWsFn = findFunctionDeclaration(sourceFile, "SingleWorkspaceRow"); // 定位 SingleWorkspaceRow

  // 定位 SingleWorkspaceRow 中 `if (agentForest.length === 1)` 语句块
  let singleRootIfStmt: ts.IfStatement | null = null; // 暂存单根分支 if 语句
  const findSingleRootIf = (node: ts.Node) => { // 遍历查找单根分支
    if (ts.isIfStatement(node) && node.expression.getText(sourceFile).includes("agentForest.length === 1")) { // 命中单根分支
      singleRootIfStmt = node; // 保存节点
      return; // 停止递归
    } // 结束判断
    ts.forEachChild(node, findSingleRootIf); // 递归子节点
  }; // 结束查找器
  findSingleRootIf(singleWsFn); // 在 SingleWorkspaceRow 中定位
  assert.ok(singleRootIfStmt, "未找到 SingleWorkspaceRow 的 agentForest.length === 1 分支"); // 必须存在
  const confirmedSingleRootIf: ts.IfStatement = singleRootIfStmt; // 收窄为非空 IfStatement

  // 1. P0 & P2-T2 单根会话分支：AST 严格校验 Archive 回调体无条件直达 onArchiveAgent(agent)，且 MoreHorizontal 无条件渲染并无短路直达 onOpenActionMenu
  const singleRootButtons = collectCompactActionButtons(confirmedSingleRootIf.thenStatement, sourceFile); // 采集单根分支按钮
  const singleRootArchiveBtns = singleRootButtons.filter((b) => b.iconName === '"Archive"'); // 筛选 Archive 按钮
  assert.equal(singleRootArchiveBtns.length, 1, "单根分支应恰好包含 1 个 Archive 按钮用于归档当前会话"); // 精确 1 个
  const singleArchiveCall = extractUnconditionalSingleCall(singleRootArchiveBtns[0]!.onPressExpr, sourceFile); // 严格校验无条件直达单一调用
  assert.equal(
    singleArchiveCall.expression.getText(sourceFile),
    "onArchiveAgent", // 精确匹配调用函数名
    `单根分支 Archive 必须仅调用 onArchiveAgent(agent)，实际为：${singleArchiveCall.getText(sourceFile)}`, // 报错说明
  ); // 校验回调目标
  assert.equal(singleArchiveCall.arguments.length, 1); // 仅传 1 个参数
  assert.equal(singleArchiveCall.arguments[0]!.getText(sourceFile), "agent"); // 精确传入 agent
  assert.ok(
    singleRootArchiveBtns[0]!.label.includes("归档会话"), // 文案明确为「归档会话 ...」
    `单根分支 Archive 文案必须包含「归档会话」，实际为：${singleRootArchiveBtns[0]!.label}`, // 报错说明
  ); // 校验文案
  assert.equal(singleRootArchiveBtns[0]!.disabled, null, "单根分支归档会话按钮不再绑定工作区 archiveDisabled"); // 校验不再绑 archiveDisabled

  const singleRootMoreBtns = singleRootButtons.filter((b) => b.iconName === '"MoreHorizontal"'); // 筛选 MoreHorizontal 按钮
  assert.equal(singleRootMoreBtns.length, 1, "单根分支必须渲染 MoreHorizontal 操作菜单按钮"); // 精确 1 个
  assertUnconditionalInsideActions(singleRootMoreBtns[0]!.element, sourceFile); // 校验单根 MoreHorizontal 无条件渲染
  const singleMoreCall = extractUnconditionalSingleCall(singleRootMoreBtns[0]!.onPressExpr, sourceFile); // 严格校验无条件直达单一调用
  assert.equal(singleMoreCall.expression.getText(sourceFile), "onOpenActionMenu"); // 精确指向 onOpenActionMenu
  assert.ok(
    singleRootMoreBtns[0]!.label.includes("聚合工作区") && singleRootMoreBtns[0]!.label.includes("工作区 ${title} 操作菜单"), // 区分 meta 非空与空文案
    `单根分支 MoreHorizontal 文案需兼容聚合与普通单仓，实际为：${singleRootMoreBtns[0]!.label}`, // 报错说明
  ); // 校验文案

  // 2. P1 & P2-T2 非单根分支（agentForest.length !== 1）：断言移除紧邻 Plus 的 Archive，且 MoreHorizontal 无条件渲染并无短路直达 onOpenActionMenu
  const singleWsBody = singleWsFn.body; // 获取函数体语句块
  assert.ok(singleWsBody, "SingleWorkspaceRow 缺少函数体"); // 必须有函数体
  const nonSingleStatements = singleWsBody.statements.filter((stmt) => stmt.getStart(sourceFile) > confirmedSingleRootIf.getEnd()); // 取单根 if 之后的全部语句
  const nonSingleButtons = nonSingleStatements.flatMap((stmt) => collectCompactActionButtons(stmt, sourceFile)); // 采集非单根分支按钮
  assert.equal(
    nonSingleButtons.filter((b) => b.iconName === '"Archive"').length, // 统计非单根分支暴露的 Archive 按钮数
    0, // 必须为 0，彻底解除与 Plus 紧邻误触
    "非单根单仓分支严禁在 Plus 旁直接暴露工作区 Archive 按钮", // 报错说明
  ); // 校验移除 Archive
  assert.equal(
    nonSingleButtons.filter((b) => b.iconName === '"Plus"').length, // 统计 Plus 按钮
    1, // 保留 1 个 Plus
    "非单根单仓分支应保留 Plus 新建会话按钮", // 报错说明
  ); // 校验保留 Plus
  const nonSingleMoreBtns = nonSingleButtons.filter((b) => b.iconName === '"MoreHorizontal"'); // 统计 MoreHorizontal 按钮
  assert.equal(nonSingleMoreBtns.length, 1, "非单根单仓分支必须渲染 MoreHorizontal 操作菜单按钮"); // 保留 1 个 MoreHorizontal
  assertUnconditionalInsideActions(nonSingleMoreBtns[0]!.element, sourceFile); // 校验非单根 MoreHorizontal 无条件渲染
  const nonSingleMoreCall = extractUnconditionalSingleCall(nonSingleMoreBtns[0]!.onPressExpr, sourceFile); // 严格校验无条件直达单一调用
  assert.equal(nonSingleMoreCall.expression.getText(sourceFile), "onOpenActionMenu"); // 精确指向 onOpenActionMenu
  assert.ok(
    nonSingleMoreBtns[0]!.label.includes("聚合工作区") && nonSingleMoreBtns[0]!.label.includes("工作区 ${title} 操作菜单"), // 区分 meta 非空与空文案
    `非单根分支 MoreHorizontal 文案需兼容聚合与普通单仓，实际为：${nonSingleMoreBtns[0]!.label}`, // 报错说明
  ); // 校验文案

  // 3. P0 & P2-T2 全局 AST 遍历整个 MultiRepoSidebar.tsx，确保零直接调用 paseo.workspaces.ref(...).archive()，且 handleArchiveSingleWorkspace 打开弹窗
  const directWorkspaceArchiveCalls: string[] = []; // 记录整份文件内违规直调工作区 archive() 的源码位置
  const scanWorkspaceArchiveCalls = (node: ts.Node) => { // 全局 AST 扫描所有调用表达式
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "archive") { // 命中 .archive(...) 调用
      const receiverText = node.expression.expression.getText(sourceFile); // 读取接收者表达式
      if (receiverText.includes("workspaces")) { // 命中任何 workspaces...archive() 调用
        const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)); // 定位行号
        directWorkspaceArchiveCalls.push(`L${pos.line + 1}: ${node.getText(sourceFile)}`); // 登记违规调用
      } // 结束工作区接收者判断
    } // 结束 .archive() 判断
    ts.forEachChild(node, scanWorkspaceArchiveCalls); // 递归全文件节点
  }; // 结束全局扫描器
  scanWorkspaceArchiveCalls(sourceFile); // 启动全文件 AST 扫描
  assert.deepEqual(
    directWorkspaceArchiveCalls,
    [], // 全文件必须零直接调用 workspaces.ref(...).archive()
    `MultiRepoSidebar.tsx 严禁任何位置直接调用工作区 archive()，发现：${directWorkspaceArchiveCalls.join("; ")}`, // 报错说明
  ); // 校验全文件零直调

  let handleArchiveSingleNode: ts.VariableDeclaration | null = null; // 定位 handleArchiveSingleWorkspace 声明
  const findHandleArchiveSingle = (node: ts.Node) => { // 遍历查找变量声明
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "handleArchiveSingleWorkspace") { // 命中目标回调
      handleArchiveSingleNode = node; // 保存节点
      return; // 停止搜索
    } // 结束判断
    ts.forEachChild(node, findHandleArchiveSingle); // 递归查找
  }; // 结束查找器
  findHandleArchiveSingle(sourceFile); // 全局查找
  assert.ok(handleArchiveSingleNode, "未在 MultiRepoSidebar.tsx 找到 handleArchiveSingleWorkspace"); // 必须存在
  const handleArchiveSingleText = (handleArchiveSingleNode as ts.VariableDeclaration).getText(sourceFile); // 获取回调完整源码
  assert.ok(
    handleArchiveSingleText.includes("setSingleArchiveTarget"), // 必须改为设置单仓归档弹窗目标
    "handleArchiveSingleWorkspace 必须调用 setSingleArchiveTarget 打开单仓安全归档确认弹窗", // 报错说明
  ); // 校验弹窗接线
  assert.ok(
    sourceText.includes("<SingleWorkspaceArchiveModal"), // 确认侧边栏已挂载单仓确认弹窗组件
    "MultiRepoSidebar.tsx 必须挂载 SingleWorkspaceArchiveModal 组件", // 报错说明
  ); // 校验组件挂载

  // 4. P2-T2 守卫自检：确保短路反例 `() => false && onArchiveAgent(agent)` 与三元反例必被守卫拒绝
  const parseCallbackExpr = (code: string): ts.Expression => { // 解析伪造反例 JSX 回调表达式
    const sf = ts.createSourceFile("mutation.tsx", `const fn = ${code};`, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX); // 编译内存 AST
    const decl = sf.statements[0] as ts.VariableStatement; // 获取变量声明语句
    return decl.declarationList.declarations[0]!.initializer!; // 返回箭头函数节点
  }; // 结束反例解析器
  assert.throws( // 验证短路反例必被拒绝
    () => extractUnconditionalSingleCall(parseCallbackExpr("() => false && onArchiveAgent(agent)"), ts.createSourceFile("m.tsx", "", ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)),
    /无条件直达|CallExpression/, // 校验拒绝短路
  ); // 结束短路反例断言
  assert.throws( // 验证块体多语句或条件分支必被拒绝
    () => extractUnconditionalSingleCall(parseCallbackExpr("() => { if (ok) onArchiveAgent(agent); }"), ts.createSourceFile("m.tsx", "", ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)),
    /ExpressionStatement|语句/, // 校验拒绝条件块
  ); // 结束条件块反例断言
}); // 结束 MultiRepoSidebar 结构守卫单测

test("P0-S1: 卸载后旧实例提交回调绝对不能串扰新弹窗（A 提交 → A 卸载清空自身 ref → 打开 B → 释放 A Promise）", async () => { // 验证真实确认协调 helper 卸载竞态隔离
  let sidebarTarget: "A" | "B" | null = "A"; // 模拟侧栏当前打开的 singleArchiveTarget 状态
  const events: string[] = []; // 记录全部 toast 与刷新副作用
  const aRef: { current: string | null } = { current: "host:ws-A:1" }; // 实例 A 自身持有的 activeScopeKeyRef
  const bRef: { current: string | null } = { current: null }; // 实例 B 尚未挂载
  let resolveArchiveA!: (res: { readonly error?: string | null }) => void; // 挂起 A 的宿主归档 Promise

  const aSubmitPromise = executeScopedArchiveConfirm({ // 1. 实例 A 点击确认发起归档
    submittedScopeKey: "host:ws-A:1", // A 捕获提交瞬间的作用域键
    getActiveScopeKey: () => aRef.current, // 读取 A 实例自己的 activeScopeKeyRef
    workspaceTitle: "工作区 A", // A 标题
    archive: () => new Promise((resolve) => { resolveArchiveA = resolve; }), // 挂起 A 的宿主请求
    setArchivingState: (next) => events.push(`A:archiving:${next.scopeKey}:${String(next.active)}`), // 记录 A 提交态
    setArchiveErrorState: (next) => events.push(`A:error:${next ? next.message : "null"}`), // 记录 A 错误态
    showSuccessToast: (msg) => events.push(`A:toast:${msg}`), // 记录成功 toast
    showErrorToast: (msg) => events.push(`A:errToast:${msg}`), // 记录失败 toast
    onArchived: () => events.push("A:onArchived"), // 记录刷新回调
    onOpenChange: (nextOpen) => { // 模拟侧栏收到关闭通知时清空当前弹窗目标
      events.push(`A:onOpenChange:${String(nextOpen)}`); // 记录关闭调用
      if (!nextOpen) sidebarTarget = null; // 侧栏统一关闭当前弹窗
    }, // 结束关闭回调
  }); // 结束 A 提交发起

  assert.equal(sidebarTarget, "A"); // 确认提交前目标为 A
  assert.ok(events.includes("A:archiving:host:ws-A:1:true")); // 确认进入提交中状态

  // 2. 模拟关闭 A 并卸载实例 A（useEffect 卸载清理立即清空 A 自己的 ref）
  aRef.current = null; // P0-S1：SingleWorkspaceArchiveModal 卸载清理将 aRef.current 置空
  // 3. 模拟用户在侧栏打开新工作区 B，生成独立实例 B 与全新 ref
  sidebarTarget = "B"; // 侧栏切换目标为 B
  bRef.current = "host:ws-B:2"; // B 实例持有自身 ref

  // 4. 释放 A 挂起的 Promise 返回成功
  resolveArchiveA({ error: null }); // A 异步请求此时才返回
  await aSubmitPromise; // 等待 A 协调流程结束

  // 5. 断言 B 完全未受 A 迟到回调影响，A 的 toast / onArchived / onOpenChange(false) 与收尾 setArchivingState 均未触发
  assert.equal(sidebarTarget, "B", "卸载后的 A 迟到回调绝不能调用 onOpenChange(false) 关闭新打开的弹窗 B"); // B 保持打开
  assert.equal(bRef.current, "host:ws-B:2"); // B 的作用域保持完好
  assert.deepEqual(
    events.filter((e) => !e.startsWith("A:archiving:host:ws-A:1:true") && !e.startsWith("A:error:null")),
    [], // 卸载后不得再有 toast、onArchived、onOpenChange(false) 或 active:false 写入
    `卸载后的 A 不应触发任何后续副作用，实际 events=${JSON.stringify(events)}`, // 报错详情
  ); // 结束无副作用断言

  // 6. 验证宿主源码 SingleWorkspaceArchiveModal.tsx 确实接入卸载清理 useEffect 与 executeScopedArchiveConfirm
  const modalSource = fs.readFileSync(MODAL_PATH, "utf8"); // 读取弹窗源码
  assert.ok(
    modalSource.includes("executeScopedArchiveConfirm") && modalSource.includes("activeScopeKeyRef.current = null"),
    "SingleWorkspaceArchiveModal 必须在卸载 useEffect 中清空 activeScopeKeyRef.current 并调用 executeScopedArchiveConfirm",
  ); // 结束源码接入校验

  // 7. 验证同实例未卸载且未切目标时正常执行全部成功回调
  const sameRef: { current: string | null } = { current: "host:ws-C:3" }; // 同实例保持挂载
  const sameEvents: string[] = []; // 记录正常路径事件
  await executeScopedArchiveConfirm({
    submittedScopeKey: "host:ws-C:3",
    getActiveScopeKey: () => sameRef.current,
    workspaceTitle: "工作区 C",
    archive: async () => ({}),
    setArchivingState: (next) => sameEvents.push(`archiving:${String(next.active)}`),
    setArchiveErrorState: (next) => sameEvents.push(`error:${next ? next.message : "null"}`),
    showSuccessToast: (msg) => sameEvents.push(`toast:${msg}`),
    showErrorToast: (msg) => sameEvents.push(`errToast:${msg}`),
    onArchived: () => sameEvents.push("onArchived"),
    onOpenChange: (nextOpen) => sameEvents.push(`onOpenChange:${String(nextOpen)}`),
  });
  assert.ok(sameEvents.includes("toast:已归档工作区「工作区 C」")); // 成功弹出提示
  assert.ok(sameEvents.includes("onArchived")); // 触发刷新
  assert.ok(sameEvents.includes("onOpenChange:false")); // 关闭当前弹窗
  assert.ok(sameEvents.includes("archiving:false")); // 复位提交态
}); // 结束 P0-S1 卸载竞态单测

test("P1-S5: SingleWorkspaceArchiveModal 必须保守披露宿主 internal 会话边界且不承诺绝对零内部会话", () => { // 校验 P1-S5 弹窗保守文案
  const modalSource = fs.readFileSync(MODAL_PATH, "utf8"); // 读取弹窗源码
  assert.ok(
    modalSource.includes("归档会同时停止该工作区下全部会话（含后台及宿主内部会话）"),
    "SingleWorkspaceArchiveModal 必须明确保守披露归档会停止后台及宿主内部会话",
  ); // 校验保守披露文案
  assert.ok(
    !modalSource.includes("未检测到未提交改动、未推送提交或运行中会话；"),
    "不得向用户作出模糊或绝对零内部会话的过度承诺，应明确限定为可见运行中会话并披露内部会话边界",
  ); // 校验移除过度承诺旧文案
}); // 结束 P1-S5 弹窗文案校验
