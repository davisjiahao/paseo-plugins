// 改动原因：新增 Ticket 02 方案 A 树枝折叠组件、四处挂载点与搜索豁免契约的 TDD 单测；业务背景：覆盖 TC-SSF001-08 与 TC-SSF001-09；影响范围：tests/sidebar-fold-row.test.ts、InactiveFoldRow.tsx、MultiRepoSidebar.tsx
import assert from "node:assert/strict"; // 引入严格断言校验纯 helper、搜索契约与 AST 守卫
import fs from "node:fs"; // 引入文件系统读取目标源码文件做 AST 扫描
import { registerHooks } from "node:module"; // 引入模块钩子在 Node 单测中 stub react-native 依赖
import os from "node:os"; // 改动原因：引入系统临时目录生成真实 stub 文件供 tsx CJS/ESM 双加载器安全读取；业务背景：避免 data URL 与自定义 load 钩子冲突；影响范围：tests/sidebar-fold-row.test.ts
import path from "node:path"; // 引入路径工具定位源码绝对路径
import test from "node:test"; // 引入 Node 内置测试运行器
import { fileURLToPath, pathToFileURL } from "node:url"; // 改动原因：将临时 stub 路径转为 file URL；业务背景：供 registerHooks resolve 返回真实文件地址；影响范围：tests/sidebar-fold-row.test.ts
import ts from "typescript"; // 使用 TypeScript AST 解析 TSX 组件与 props 绑定
import {
  collectActiveSelectionExpandedKeys,
  collectSearchExpandedKeys,
  partitionInactiveItems,
  toHostScopedKey,
  type AgentLike,
  type AgentTreeNode,
} from "../client/sidebar/sidebar-model"; // 导入纯模型函数验证搜索态与选中豁免一致性

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."); // 定位 paseo-multi-repo 插件根目录
const FOLD_ROW_PATH = path.join(PLUGIN_ROOT, "client", "sidebar", "InactiveFoldRow.tsx"); // 目标折叠条组件源码路径
const SIDEBAR_PATH = path.join(PLUGIN_ROOT, "client", "sidebar", "MultiRepoSidebar.tsx"); // 目标侧栏主组件源码路径

const STUB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-fold-row-stub-")); // 改动原因：创建单测专用临时 stub 目录并在结束后清理；业务背景：兼容 tsx 对文件系统的同步读取；影响范围：tests/sidebar-fold-row.test.ts
const RN_STUB_PATH = path.join(STUB_DIR, "react-native.mjs"); // 改动原因：生成真实文件型 RN stub 路径；业务背景：提供 atrium-primitives 与 InactiveFoldRow 最小 RN 符号；影响范围：tests/sidebar-fold-row.test.ts
const UI_STUB_PATH = path.join(STUB_DIR, "paseo-ui.mjs"); // 改动原因：生成真实文件型插件 UI stub 路径；业务背景：提供最小 Icon 占位导出；影响范围：tests/sidebar-fold-row.test.ts
fs.writeFileSync(
  RN_STUB_PATH,
  `export const Platform = { OS: "web" };
export const Pressable = () => null;
export const Text = () => null;
export const View = () => null;
export const Easing = { linear: () => 0 };
export const Animated = {
  Value: class { constructor(v) { this.v = v; } interpolate() { return 0; } },
  timing: () => ({ start: () => {} }),
  loop: () => ({ start: () => {}, stop: () => {} }),
  View: () => null,
};
`,
  "utf8",
); // 改动原因：写入最小 RN ESM stub 文件；业务背景：避免 Node 解析 react-native Flow 源码；影响范围：tests/sidebar-fold-row.test.ts
fs.writeFileSync(UI_STUB_PATH, `export const Icon = () => null;\n`, "utf8"); // 改动原因：写入最小插件 UI stub 文件；业务背景：供 InactiveFoldRow 导入 Icon；影响范围：tests/sidebar-fold-row.test.ts
const RN_STUB_URL = pathToFileURL(RN_STUB_PATH).href; // 改动原因：转为 file URL 供 resolve 钩子返回；业务背景：支持 Node ESM 与 tsx CJS 双路径加载；影响范围：tests/sidebar-fold-row.test.ts
const UI_STUB_URL = pathToFileURL(UI_STUB_PATH).href; // 改动原因：转为 file URL 供 resolve 钩子返回；业务背景：支持 Node ESM 与 tsx CJS 双路径加载；影响范围：tests/sidebar-fold-row.test.ts

const hooks = registerHooks({ // 注册纯 resolve 钩子，使 InactiveFoldRow.tsx 可在 Node 单测安全解析 stub 依赖
  resolve(specifier, context, nextResolve) { // 拦截 react-native 与插件 UI 导入
    if (specifier === "react-native" && context.parentURL?.includes("/client/")) { // 仅 stub 客户端模块的 react-native
      return { url: RN_STUB_URL, shortCircuit: true }; // 短路返回真实文件 RN stub
    } // 结束 react-native 拦截
    if (specifier === "@getpaseo/plugin/client/ui" && context.parentURL?.includes("/client/")) { // 拦截插件 UI Icon 导入
      return { url: UI_STUB_URL, shortCircuit: true }; // 短路返回真实文件 UI stub
    } // 结束插件 UI 拦截
    return nextResolve(specifier, context); // 其余模块走默认解析与加载
  }, // 结束 resolve
}); // 完成测试模块钩子注册

test.after(() => { // 测试文件结束时注销模块钩子并清理临时 stub 目录
  hooks.deregister(); // 清理全局模块钩子
  fs.rmSync(STUB_DIR, { recursive: true, force: true }); // 改动原因：测试收尾删除临时 stub 目录；业务背景：保持临时目录零残留；影响范围：tests/sidebar-fold-row.test.ts
}); // 结束清理钩子

function parseTsxFile(filePath: string): { sourceFile: ts.SourceFile; sourceText: string } { // 解析 TSX 源码为 AST
  const sourceText = fs.readFileSync(filePath, "utf8"); // 读取源码全文
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX); // 按 TSX 构建 AST
  return { sourceFile, sourceText }; // 返回 AST 与原文
} // 结束 parseTsxFile

function findFunctionDeclaration(sourceFile: ts.SourceFile, fnName: string): ts.FunctionDeclaration { // 定位具名函数组件声明
  let matched: ts.FunctionDeclaration | null = null; // 缓存命中节点
  const visit = (node: ts.Node) => { // 递归扫描 AST
    if (ts.isFunctionDeclaration(node) && node.name?.text === fnName) { // 精确匹配函数名
      matched = node; // 记录命中节点
      return; // 终止子树搜索
    } // 结束匹配判断
    ts.forEachChild(node, visit); // 继续遍历子节点
  }; // 结束遍历器
  visit(sourceFile); // 从根节点开始扫描
  assert.ok(matched, `未找到函数声明 ${fnName}`); // 缺失直接失败
  return matched; // 返回目标函数节点
} // 结束 findFunctionDeclaration

function collectJsxElements( // 收集子树中匹配谓词的所有 JSX 元素
  root: ts.Node,
  sourceFile: ts.SourceFile,
  predicate: (opening: ts.JsxOpeningLikeElement) => boolean,
): Array<{ node: ts.JsxElement | ts.JsxSelfClosingElement; opening: ts.JsxOpeningLikeElement; text: string }> {
  const hits: Array<{ node: ts.JsxElement | ts.JsxSelfClosingElement; opening: ts.JsxOpeningLikeElement; text: string }> = []; // 初始化结果列表
  const visit = (node: ts.Node) => { // 递归遍历 JSX 节点
    if (ts.isJsxSelfClosingElement(node) && predicate(node)) { // 匹配自闭合 JSX 标签
      hits.push({ node, opening: node, text: node.getText(sourceFile) }); // 记录命中
    } else if (ts.isJsxElement(node) && predicate(node.openingElement)) { // 匹配成对 JSX 标签
      hits.push({ node, opening: node.openingElement, text: node.getText(sourceFile) }); // 记录命中
    } // 结束标签检查
    ts.forEachChild(node, visit); // 遍历子级
  }; // 结束访问器
  visit(root); // 执行遍历
  return hits; // 返回全部命中节点
} // 结束 collectJsxElements

function getJsxAttrText(opening: ts.JsxOpeningLikeElement, attrName: string, sourceFile: ts.SourceFile): string | null { // 读取指定 JSX 属性源码文本
  for (const prop of opening.attributes.properties) { // 遍历 JSX 属性集合
    if (ts.isJsxAttribute(prop) && prop.name.getText(sourceFile) === attrName && prop.initializer) { // 命中属性名
      return prop.initializer.getText(sourceFile); // 返回初始化表达式文本
    } // 结束属性匹配
  } // 结束遍历
  return null; // 未找到返回 null
} // 结束 getJsxAttrText

test("TC-SSF001-09(纯 helper): resolveInactiveFoldRowModel 计算文案、计数、无障碍、透明度与 TreeConnectors 端点", async () => { // 验证纯 helper 逻辑契约
  const mod = await import("../client/sidebar/InactiveFoldRow"); // 动态导入新增纯组件模块
  const resolveInactiveFoldRowModel = mod.resolveInactiveFoldRowModel; // 读取导出的纯辅助函数
  assert.equal(typeof resolveInactiveFoldRowModel, "function", "InactiveFoldRow.tsx 必须导出 resolveInactiveFoldRowModel"); // 断言纯函数存在

  // 1. 会话折叠态 + TreeConnectors (SingleWorkspaceRow 多根分支)
  const sessionFolded = resolveInactiveFoldRowModel({
    groupKey: "workspace:host-1\0ws-1", // 作用域键
    variant: "session", // 会话粒度文案
    count: 3, // 未活跃会话数
    expanded: false, // 折叠态
    disabled: false, // 可点击态
    treeConnector: { depth: 0, continues: [] }, // 传入树线端点配置
  }); // 生成视图模型
  assert.equal(sessionFolded.label, "未活跃会话 · 3"); // 校验折叠条文案
  assert.equal(sessionFolded.iconName, "ChevronRight"); // 折叠态右箭头
  assert.equal(sessionFolded.testID, "inactive-fold-workspace:host-1\0ws-1"); // 校验 testID
  assert.equal(sessionFolded.accessibilityRole, "button"); // 校验 button 语义
  assert.deepEqual(sessionFolded.accessibilityState, { expanded: false, disabled: false }); // 校验无障碍状态
  assert.match(sessionFolded.accessibilityLabel, /展开.*未活跃会话 · 3/); // 校验无障碍提示包含动作与计数
  assert.equal(sessionFolded.opacity, 1); // 非禁用态透明度为 1
  assert.equal(sessionFolded.paddingLeft, 32); // slotX(0) === 16 + 24 - 8 === 32
  assert.deepEqual(sessionFolded.treeConnector, { continues: [], last: true }); // 树线末端固定 last=true

  // 2. 工作区展开态 + 搜索禁用态 + 无 TreeConnectors (ProjectGroupSection)
  const workspaceExpandedDisabled = resolveInactiveFoldRowModel({
    groupKey: "project:proj-1", // 项目作用域键
    variant: "workspace", // 工作区粒度文案
    count: 3, // 未活跃工作区数
    expanded: true, // 搜索临时展开态
    disabled: true, // 搜索态禁用
    indentLeft: 10, // 与 SingleWorkspaceRow 左对齐
  }); // 生成视图模型
  assert.equal(workspaceExpandedDisabled.label, "未活跃工作区 · 3"); // 校验工作区文案
  assert.equal(workspaceExpandedDisabled.iconName, "ChevronDown"); // 展开态下箭头
  assert.equal(workspaceExpandedDisabled.testID, "inactive-fold-project:proj-1"); // 校验 testID
  assert.deepEqual(workspaceExpandedDisabled.accessibilityState, { expanded: true, disabled: true }); // 校验展开且禁用无障碍态
  assert.match(workspaceExpandedDisabled.accessibilityLabel, /收起.*未活跃工作区 · 3/); // 校验无障碍提示
  assert.equal(workspaceExpandedDisabled.opacity, 0.45); // 搜索禁用态透明度严格 0.45
  assert.equal(workspaceExpandedDisabled.paddingLeft, 10); // 沿用 indentLeft=10
  assert.equal(workspaceExpandedDisabled.treeConnector, null); // 无 TreeConnectors 时返回 null

  // 3. 多仓聚合区/子仓对齐 (indentLeft: 18)
  const multiRow = resolveInactiveFoldRowModel({
    groupKey: "multi-repo:host-1\0ws-m:r-api", // 子仓作用域键
    variant: "session", // 会话粒度
    count: 2, // 计数
    expanded: false, // 折叠态
    disabled: false, // 启用态
    indentLeft: 18, // 对齐 DirectWorkspaceAgentRow paddingLeft=18
  }); // 生成视图模型
  assert.equal(multiRow.paddingLeft, 18); // 校验 18px 缩进
  assert.equal(multiRow.treeConnector, null); // 不挂载 TreeConnectors
}); // 结束纯 helper 用例

test("TC-SSF001-09(静态 AST 守卫): InactiveFoldRow 样式/事件/TreeConnectors 与 MultiRepoSidebar 四处挂载点契约", () => { // 校验 JSX/AST 静态契约
  const { sourceFile: foldSf, sourceText: foldText } = parseTsxFile(FOLD_ROW_PATH); // 解析 InactiveFoldRow.tsx
  const foldFn = findFunctionDeclaration(foldSf, "InactiveFoldRow"); // 定位组件函数
  const foldFnText = foldFn.getText(foldSf); // 提取组件源码

  // 校验方案 A 样式与事件防冒泡守卫
  assert.ok(foldText.includes("ChevronRight") && foldText.includes("ChevronDown"), "InactiveFoldRow 必须使用白名单 ChevronRight/ChevronDown"); // 白名单图标
  assert.match(foldFnText, /minHeight:\s*ROW\.minHeight/, "InactiveFoldRow 必须使用 ROW.minHeight(36) 保障桌面与窄屏热区"); // 36px 高度
  assert.doesNotMatch(foldFnText, /borderWidth\s*:/, "方案 A 轻折叠条不得添加重外边框"); // 禁止外边框
  assert.match(foldFnText, /fontSize:\s*12/, "折叠条文案字号必须为 12"); // 12px 字号
  assert.match(foldFnText, /palette\.muted/, "折叠条必须使用 palette.muted 次要文本色"); // 次要色
  assert.match(foldFnText, /tabular-nums/, "折叠条数字计数必须启用 tabular-nums 等宽对齐"); // tabular-nums
  assert.match(foldFnText, /e\.stopPropagation\(\);\s*if\s*\(disabled\)\s*return;\s*onToggle\(groupKey\);/, "onPress 必须先阻断冒泡并在 disabled 时早退"); // 防冒泡与禁用守卫
  assert.match(foldFnText, /disabled=\{disabled\}/, "Pressable 必须透传 disabled 属性"); // disabled prop
  assert.match(foldFnText, /<TreeConnectors[\s\S]*continues=\{model\.treeConnector\.continues\}[\s\S]*last=\{true\}/, "treeConnector 模式必须渲染 last={true} 的真实 TreeConnectors"); // 树线端点

  // 校验 MultiRepoSidebar.tsx 4 处挂载点与禁止事项
  const { sourceFile: sbSf, sourceText: sbText } = parseTsxFile(SIDEBAR_PATH); // 解析 MultiRepoSidebar.tsx
  assert.match(sbText, /from\s+["']\.\/InactiveFoldRow["']/, "MultiRepoSidebar 必须从独立组件文件导入 InactiveFoldRow"); // 独立导入
  assert.match(sbText, /computeAgentTreeUrgentBucket/, "MultiRepoSidebar 必须复用 sidebar-status.ts 的 computeAgentTreeUrgentBucket"); // 复用统一紧急度函数
  assert.doesNotMatch(sbText, /function\s+computeTreeUrgentBucket\b/, "MultiRepoSidebar 禁止保留重复的本地 computeTreeUrgentBucket"); // 消除本地重复实现
  assert.match(sbText, /expandedInactiveGroups[\s\S]*useState<Readonly<Record<string,\s*true>>>\(\{\}\)/, "expandedInactiveGroups 必须仅存组件局部内存 state 且默认 {}"); // 局部内存态
  assert.match(sbText, /!hasSearchQuery[\s\S]*collectActiveSelectionExpandedKeys|collectActiveSelectionExpandedKeys[\s\S]*!hasSearchQuery/, "非搜索态才应用 collectActiveSelectionExpandedKeys"); // 搜索门禁优先级

  // 挂载点 1：ProjectGroupSection
  const projectGroupFn = findFunctionDeclaration(sbSf, "ProjectGroupSection"); // 定位项目分组组件
  const projectGroupText = projectGroupFn.getText(sbSf); // 获取项目分组源码
  const projectFoldHits = collectJsxElements(projectGroupFn, sbSf, (o) => o.tagName.getText(sbSf) === "InactiveFoldRow"); // 定位折叠条挂载
  assert.equal(projectFoldHits.length, 1, "ProjectGroupSection 必须挂载 1 处 InactiveFoldRow"); // 校验挂载数
  assert.equal(getJsxAttrText(projectFoldHits[0]!.opening, "variant", sbSf), '"workspace"'); // 工作区粒度
  assert.equal(getJsxAttrText(projectFoldHits[0]!.opening, "indentLeft", sbSf), "{10}"); // 10px 缩进
  assert.equal(getJsxAttrText(projectFoldHits[0]!.opening, "treeConnector", sbSf), null); // 无树线
  assert.match(getJsxAttrText(projectFoldHits[0]!.opening, "groupKey", sbSf) ?? "", /project:\$\{group\.groupKey\}/); // 稳定 groupKey
  assert.match(projectGroupText, /disabled=\{hasSearchQuery\}/, "ProjectGroupSection 搜索态必须禁用头折叠按钮"); // BO-02 同款禁用
  assert.match(projectGroupText, /if\s*\(hasSearchQuery\)\s*return;/, "ProjectGroupSection 头折叠按钮 onPress 必须含 hasSearchQuery 守卫"); // 点击守卫
  assert.match(projectGroupText, /opacity:\s*hasSearchQuery\s*\?\s*0\.45\s*:\s*1/, "ProjectGroupSection 搜索禁用态透明度须为 0.45"); // 0.45 禁用视觉

  // 挂载点 2：SingleWorkspaceRow（仅多根分支，单根绝不双层套娃）
  const singleWsFn = findFunctionDeclaration(sbSf, "SingleWorkspaceRow"); // 定位单仓行组件
  let singleRootIf: ts.IfStatement | null = null; // 记录单根分支 if 语句
  const findIf = (node: ts.Node) => { // 搜索 agentForest.length === 1 分支
    if (ts.isIfStatement(node) && node.expression.getText(sbSf).includes("agentForest.length === 1")) {
      singleRootIf = node; // 命中单根分支
      return; // 结束搜索
    }
    ts.forEachChild(node, findIf); // 递归子树
  };
  findIf(singleWsFn); // 查找分支
  assert.ok(singleRootIf, "SingleWorkspaceRow 必须保留 agentForest.length === 1 单根分支"); // 校验分支存在
  const singleRootFoldHits = collectJsxElements((singleRootIf as ts.IfStatement).thenStatement, sbSf, (o) => o.tagName.getText(sbSf) === "InactiveFoldRow"); // 检查单根分支
  assert.equal(singleRootFoldHits.length, 0, "SingleWorkspaceRow 单根分支绝不能渲染内层 InactiveFoldRow"); // 严禁套娃
  assert.ok((singleRootIf as ts.IfStatement).thenStatement.getText(sbSf).includes("tempExpandedParentKeys"), "单根分支必须接入 tempExpandedParentKeys"); // 单根搜索/选中穿透

  const singleWsText = singleWsFn.getText(sbSf); // 读取多根部分源码
  const singleWsFoldHits = collectJsxElements(singleWsFn, sbSf, (o) => o.tagName.getText(sbSf) === "InactiveFoldRow"); // 检查多根分支挂载
  assert.equal(singleWsFoldHits.length, 1, "SingleWorkspaceRow 仅在多根分支挂载 1 处 InactiveFoldRow"); // 校验唯一挂载
  assert.equal(getJsxAttrText(singleWsFoldHits[0]!.opening, "variant", sbSf), '"session"'); // 会话粒度
  assert.match(getJsxAttrText(singleWsFoldHits[0]!.opening, "groupKey", sbSf) ?? "", /workspace:\$\{workspaceKey\}/); // 稳定 groupKey
  assert.match(getJsxAttrText(singleWsFoldHits[0]!.opening, "treeConnector", sbSf) ?? "", /depth:\s*0[\s\S]*continues:\s*\[\]/); // depth=0 continues=[]
  assert.match(singleWsText, /last=\{index === visibleRoots\.length - 1 && !showWorkspaceFoldRow(?: && safeChildWorkspaces\.length === 0)?\}/, "SingleWorkspaceRow 多根末项 SubAgentBranch 必须传 !showWorkspaceFoldRow"); // 树线穿底衔接
  assert.match(singleWsText, /<NestedChildWorkspaceBranch[\s\S]*?last=\{index === safeChildWorkspaces\.length - 1 && !showWorkspaceFoldRow\}/, "SingleWorkspaceRow 多根末项 NestedChildWorkspaceBranch 必须传 !showWorkspaceFoldRow 保持树线衔接至 InactiveFoldRow"); // D2 末项与折叠条树线穿底衔接

  // 挂载点 3 & 4：MultiRepoWorkspaceSection（聚合根区 + 非空子仓）
  const multiWsFn = findFunctionDeclaration(sbSf, "MultiRepoWorkspaceSection"); // 定位多仓组件
  const multiWsFoldHits = collectJsxElements(multiWsFn, sbSf, (o) => o.tagName.getText(sbSf) === "InactiveFoldRow"); // 收集多仓挂载点
  assert.equal(multiWsFoldHits.length, 2, "MultiRepoWorkspaceSection 必须挂载聚合区与子仓 2 处 InactiveFoldRow"); // 校验 2 处挂载
  assert.match(getJsxAttrText(multiWsFoldHits[0]!.opening, "groupKey", sbSf) ?? "", /multi-unassigned:\$\{workspaceKey\}/); // 挂载点 3 groupKey
  assert.equal(getJsxAttrText(multiWsFoldHits[0]!.opening, "variant", sbSf), '"session"'); // 会话粒度
  assert.equal(getJsxAttrText(multiWsFoldHits[0]!.opening, "indentLeft", sbSf), "{18}"); // 对齐 DirectWorkspaceAgentRow 18px
  assert.equal(getJsxAttrText(multiWsFoldHits[0]!.opening, "treeConnector", sbSf), null); // 无树线
  assert.match(getJsxAttrText(multiWsFoldHits[1]!.opening, "groupKey", sbSf) ?? "", /multi-repo:\$\{workspaceKey\}:\$\{repo\.id\}/); // 挂载点 4 groupKey
  assert.equal(getJsxAttrText(multiWsFoldHits[1]!.opening, "variant", sbSf), '"session"'); // 会话粒度
  assert.equal(getJsxAttrText(multiWsFoldHits[1]!.opening, "indentLeft", sbSf), "{18}"); // 对齐 DirectWorkspaceAgentRow 18px
  assert.equal(getJsxAttrText(multiWsFoldHits[1]!.opening, "treeConnector", sbSf), null); // 无树线

  // 自由对话与 Bots 置顶区不新增 InactiveFoldRow
  const mainSidebarFn = findFunctionDeclaration(sbSf, "MultiRepoSidebar"); // 定位主组件
  const mainAllFolds = collectJsxElements(mainSidebarFn, sbSf, (o) => o.tagName.getText(sbSf) === "InactiveFoldRow"); // 检查主组件内直接渲染
  assert.equal(mainAllFolds.length, 0, "自由对话与 Bots 置顶区绝不直接挂载 InactiveFoldRow"); // 置顶区零折叠条
}); // 结束静态 AST 守卫用例

test("TC-SSF001-08(纯模型与搜索豁免一致性): 搜索态与非搜索态共用 isExempt，单仓深层命中展开且未命中子仓保持原折叠态", () => { // 验证 TC-08 契约
  const mkAgent = (id: string, title: string, parentAgentId: string | null = null): AgentLike => ({ // 构造最小测试会话
    id, // 会话 ID
    hostId: "host-1", // 宿主 ID
    workspaceId: "ws-1", // 工作区 ID
    provider: "claude", // 驱动类型
    status: "idle", // 未活跃空闲态
    title, // 标题
    cwd: "/repo/a", // 工作目录
    parentAgent: null, // 无对象引用
    parentAgentId, // 父会话 ID
  }); // 结束会话工厂

  const mkNode = (agent: AgentLike, children: AgentTreeNode<AgentLike>[] = []): AgentTreeNode<AgentLike> => ({ // 构造树节点
    key: toHostScopedKey(agent.hostId, agent.id), // 生成 Host-scoped key
    agent, // 会话对象
    children, // 子树
    descendantCount: children.length, // 直接子代计数
    runningDescendantCount: 0, // 空闲态无运行子代
    effectiveBucket: "done", // 未活跃 done
  }); // 结束节点工厂

  // 1. 搜索态唯一命中且该项为当前选中豁免项：collapsibleCount === 0, showFoldRow === false
  const singleDone = mkNode(mkAgent("a-sel", "fix login bug")); // 唯一命中项
  const activeKey = singleDone.key; // 当前正被选中
  const searchOnlyExempt = partitionInactiveItems({
    items: [singleDone], // 仅 1 条未活跃且命中
    isInactive: () => true, // 均为 done
    isExempt: (n) => n.key === activeKey, // 搜索与非搜索复用同一选中豁免判定
    expanded: true, // hasSearchQuery === true 临时展开
  }); // 执行分区
  assert.equal(searchOnlyExempt.collapsibleCount, 0); // 可折叠数严格为 0
  assert.equal(searchOnlyExempt.showFoldRow, false); // 绝不渲染「· 1」或「· 0」禁用条
  assert.equal(searchOnlyExempt.visibleItems.length, 1); // 唯一选中项可见
  assert.deepEqual(searchOnlyExempt.foldedItems, []); // 搜索态不折叠

  // 2. 搜索态多条空闲含 1 条选中豁免：collapsibleCount 仅计入非豁免项，visibleItems 连续有序
  const otherDone1 = mkNode(mkAgent("a-1", "other one")); // 未选中空闲项 1
  const otherDone2 = mkNode(mkAgent("a-2", "other two")); // 未选中空闲项 2
  const searchMixed = partitionInactiveItems({
    items: [otherDone1, singleDone, otherDone2], // 共 3 条空闲
    isInactive: () => true, // 均 done
    isExempt: (n) => n.key === activeKey, // 中间项选中豁免
    expanded: true, // 搜索态临时展开
  }); // 执行分区
  assert.equal(searchMixed.collapsibleCount, 2); // 仅 2 条可折叠
  assert.equal(searchMixed.showFoldRow, true); // 展示禁用态「未活跃会话 · 2」
  assert.deepEqual(searchMixed.visibleItems.map((n) => n.agent.id), ["a-1", "a-sel", "a-2"]); // 连续无重复
  assert.deepEqual(searchMixed.foldedItems, []); // 搜索态不隐藏

  // 3. 单仓深层父会话命中写入 parentAgentKeys，多仓未命中子仓不进入 repoIds（保持原折叠态）
  const grandChild = mkNode(mkAgent("grand", "target keyword", "parent")); // 孙会话命中
  const parent = mkNode(mkAgent("parent", "wrapper"), [grandChild]); // 父会话不直接命中
  const unmatchedRepoNode = mkNode(mkAgent("other", "unrelated")); // 未命中子仓会话
  const expansion = collectSearchExpandedKeys({
    searchQuery: "target keyword", // 搜索关键词
    agentForest: [parent], // 单仓父会话树
    repoSessionGroups: [
      {
        repo: {
          id: "r-untouched", // 未命中子仓
          projectId: "p-u",
          alias: "untouched",
          repoRoot: "/src/u",
          worktreePath: "/multi/m/u",
          baseBranch: "main",
          branch: "main",
        }, // 绑定子仓信息
        agents: [unmatchedRepoNode.agent], // 会话数组
        agentForest: [unmatchedRepoNode], // 未命中树
      },
    ], // 传入多仓子仓
  }); // 计算搜索展开集
  assert.equal(expansion.parentAgentKeys.has(parent.key), true); // 单仓祖先父节点进入临时展开集
  assert.equal(expansion.repoIds.has("r-untouched"), false); // 未命中子仓绝不临时展开

  // 4. 非匹配当前选中项不会被 collectActiveSelectionExpandedKeys 强行拉入搜索结果外
  const emptyActive = collectActiveSelectionExpandedKeys({
    model: {
      chatEntries: [],
      botsEntries: [],
      workspaceEntries: [], // 改动原因：补齐 UnifiedSidebarModel 必填 workspaceEntries 字段以通过 tsc 类型检查；业务背景：TC-08 空模型夹具；影响范围：tests/sidebar-fold-row.test.ts
      unifiedItems: [],
      allParentKeys: [],
      hiddenEmptyCount: 0,
    }, // 模拟过滤后未命中当前选中工作区的搜索模型
    activeWorkspaceKey: "host-1\0non-matching-ws", // 未命中搜索词的当前工作区
    activeAgentKey: null, // 无会话
  }); // 计算选中穿透
  assert.equal(emptyActive.projectGroupKeys.size, 0); // 绝不拉入不匹配工作区
  assert.equal(emptyActive.multiWorkspaceKeys.size, 0); // 绝不拉入不匹配多仓
}); // 结束 TC-08 用例

test("SSF-001 CR-P1: 搜索态禁用 5 处折叠箭头按钮且点击早退不写入持久化折叠态", () => { // 验证搜索临时展开期间 5 处既有折叠箭头禁改 ui-store
  const { sourceFile: sbSf } = parseTsxFile(SIDEBAR_PATH); // 解析 MultiRepoSidebar.tsx AST

  // 辅助：在指定作用域内查找包含 ChevronRight/ChevronDown 图标的折叠箭头 <Pressable>
  const findChevronPressables = (scope: ts.Node): ts.JsxElement[] => {
    const iconHits = collectJsxElements(scope, sbSf, (opening) => {
      if (opening.tagName.getText(sbSf) !== "Icon") return false;
      const nameAttr = getJsxAttrText(opening, "name", sbSf) ?? "";
      return nameAttr.includes("ChevronRight") && nameAttr.includes("ChevronDown");
    });
    return iconHits.map((hit) => {
      let cursor: ts.Node | undefined = hit.node.parent;
      while (cursor && cursor !== scope) {
        if (ts.isJsxElement(cursor) && cursor.openingElement.tagName.getText(sbSf) === "Pressable") {
          return cursor;
        }
        cursor = cursor.parent;
      }
      const line = sbSf.getLineAndCharacterOfPosition(hit.node.getStart(sbSf)).line + 1;
      assert.fail(`未找到第 ${line} 行折叠箭头的宿主 <Pressable>`);
    });
  };

  // 1. 精确定位 5 处目标折叠箭头按钮
  const subAgentFn = findFunctionDeclaration(sbSf, "SubAgentBranch");
  const multiWsFn = findFunctionDeclaration(sbSf, "MultiRepoWorkspaceSection");
  const directRowFn = findFunctionDeclaration(sbSf, "DirectWorkspaceAgentRow");
  const singleWsFn = findFunctionDeclaration(sbSf, "SingleWorkspaceRow");

  const multiHeaderPressable = collectJsxElements(
    multiWsFn,
    sbSf,
    (o) =>
      o.tagName.getText(sbSf) === "Pressable" &&
      Boolean(getJsxAttrText(o, "accessibilityLabel", sbSf)?.includes("多仓工作区 ${displayTitle}")),
  )[0]?.node;
  assert.ok(multiHeaderPressable, "应定位 MultiRepoWorkspaceSection 头部 Pressable");

  const subRepoPressable = collectJsxElements(
    multiWsFn,
    sbSf,
    (o) =>
      o.tagName.getText(sbSf) === "Pressable" &&
      Boolean(getJsxAttrText(o, "accessibilityLabel", sbSf)?.includes("子仓 ${repo.alias} 分支")),
  )[0]?.node;
  assert.ok(subRepoPressable, "应定位 MultiRepoWorkspaceSection 子仓行 Pressable");

  let singleRootIfBranch: ts.Statement | null = null;
  const findSingleRootIf = (node: ts.Node) => {
    if (ts.isIfStatement(node) && node.expression.getText(sbSf).includes("agentForest.length === 1")) {
      singleRootIfBranch = node.thenStatement;
      return;
    }
    ts.forEachChild(node, findSingleRootIf);
  };
  findSingleRootIf(singleWsFn);
  assert.ok(singleRootIfBranch, "应定位 SingleWorkspaceRow 单根分支");

  const targets = [
    { name: "SubAgentBranch", pressable: findChevronPressables(subAgentFn)[0]!, toggleFn: "toggleParentAgent" },
    { name: "MultiRepoWorkspaceSection(header)", pressable: findChevronPressables(multiHeaderPressable)[0]!, toggleFn: "toggleMultiWorkspace" },
    { name: "MultiRepoWorkspaceSection(sub-repo)", pressable: findChevronPressables(subRepoPressable)[0]!, toggleFn: "toggleMultiRepo" },
    { name: "DirectWorkspaceAgentRow", pressable: findChevronPressables(directRowFn)[0]!, toggleFn: "toggleParentAgent" },
    { name: "SingleWorkspaceRow(single-root)", pressable: findChevronPressables(singleRootIfBranch)[0]!, toggleFn: "toggleParentAgent" },
  ] as const;

  for (const target of targets) {
    assert.ok(target.pressable, `${target.name} 必须存在唯一折叠箭头 <Pressable>`);
    const opening = target.pressable.openingElement;
    assert.equal(getJsxAttrText(opening, "disabled", sbSf), "{hasSearchQuery}", `${target.name} 折叠按钮必须绑定 disabled={hasSearchQuery}`);
    assert.match(
      getJsxAttrText(opening, "accessibilityState", sbSf) ?? "",
      /disabled:\s*hasSearchQuery/,
      `${target.name} 折叠按钮 accessibilityState 必须声明 disabled: hasSearchQuery`,
    );
    assert.match(
      getJsxAttrText(opening, "style", sbSf) ?? "",
      /opacity:\s*hasSearchQuery\s*\?\s*0\.45\s*:\s*1/,
      `${target.name} 折叠按钮必须声明搜索禁用透明度 hasSearchQuery ? 0.45 : 1`,
    );

    const onPressText = getJsxAttrText(opening, "onPress", sbSf);
    assert.ok(onPressText, `${target.name} 折叠按钮必须定义 onPress`);
    assert.match(
      onPressText,
      new RegExp(`e\\.stopPropagation\\(\\);[\\s\\S]*?if\\s*\\(hasSearchQuery\\)\\s*return;[\\s\\S]*?${target.toggleFn}\\(`),
      `${target.name} onPress 必须在 e.stopPropagation() 后首行守卫 if (hasSearchQuery) return; 再调用 ${target.toggleFn}`,
    );

    // 行为校验：剥离外层 `{...}` 并转译执行，验证搜索态下点击不触发持久化写入函数、非搜索态正常触发
    const handlerExprTs = onPressText.slice(1, -1).trim();
    const handlerExprJs = ts
      .transpileModule(`const __h = (${handlerExprTs});`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      })
      .outputText.trim();
    const buildHandler = new Function(
      "hasSearchQuery",
      "node",
      "rootNode",
      "workspaceKey",
      "repoActionKey",
      "toggleParentAgent",
      "toggleMultiWorkspace",
      "toggleMultiRepo",
      "expanded",
      "tempExpandedParentKeys",
      `${handlerExprJs}\nreturn __h;`,
    ) as (
      hasSearchQuery: boolean,
      node: { key: string },
      rootNode: { key: string },
      workspaceKey: string,
      repoActionKey: string,
      toggleParentAgent: (k: string) => void,
      toggleMultiWorkspace: (k: string) => void,
      toggleMultiRepo: (k: string) => void,
      expanded?: boolean,
      tempExpandedParentKeys?: ReadonlySet<string>,
    ) => (e: { stopPropagation: () => void }) => void;

    const calls: string[] = [];
    let stopCount = 0;
    const searchHandler = buildHandler(
      true,
      { key: "ag-1" },
      { key: "ag-root" },
      "ws-1",
      "ws-1:repo-a",
      (k) => calls.push(`parent:${k}`),
      (k) => calls.push(`ws:${k}`),
      (k) => calls.push(`repo:${k}`),
    );
    searchHandler({ stopPropagation: () => { stopCount += 1; } });
    assert.equal(stopCount, 1, `${target.name} 搜索态兜底执行应先阻断事件冒泡`);
    assert.equal(calls.length, 0, `${target.name} 搜索态点击绝不能调用 ${target.toggleFn} 写入持久化折叠态`);

    const normalCalls: string[] = [];
    const normalHandler = buildHandler(
      false,
      { key: "ag-1" },
      { key: "ag-root" },
      "ws-1",
      "ws-1:repo-a",
      (k) => normalCalls.push(`parent:${k}`),
      (k) => normalCalls.push(`ws:${k}`),
      (k) => normalCalls.push(`repo:${k}`),
    );
    normalHandler({ stopPropagation: () => { stopCount += 1; } });
    assert.equal(normalCalls.length, 1, `${target.name} 非搜索态点击应正常触发 ${target.toggleFn}`);
  }

  // 2. 校验 hasSearchQuery 沿四组件透传不断链（含 DirectWorkspaceAgentRow 两处、SubAgentBranch 四处）
  const multiDirectCalls = collectJsxElements(multiWsFn, sbSf, (o) => o.tagName.getText(sbSf) === "DirectWorkspaceAgentRow");
  assert.equal(multiDirectCalls.length, 2, "MultiRepoWorkspaceSection 应有 2 处 DirectWorkspaceAgentRow 挂载点");
  for (const hit of multiDirectCalls) {
    assert.equal(getJsxAttrText(hit.opening, "hasSearchQuery", sbSf), "{hasSearchQuery}", "MultiRepoWorkspaceSection 必须透传 hasSearchQuery 给 DirectWorkspaceAgentRow");
  }

  const directSubCalls = collectJsxElements(directRowFn, sbSf, (o) => o.tagName.getText(sbSf) === "SubAgentBranch");
  assert.equal(directSubCalls.length, 2, "DirectWorkspaceAgentRow 应有直属子树与 D3 跨区子树 2 处 SubAgentBranch 挂载点");
  for (const hit of directSubCalls) {
    assert.equal(getJsxAttrText(hit.opening, "hasSearchQuery", sbSf), "{hasSearchQuery}", "DirectWorkspaceAgentRow 必须透传 hasSearchQuery 给 SubAgentBranch");
  }

  const singleSubCalls = collectJsxElements(singleWsFn, sbSf, (o) => o.tagName.getText(sbSf) === "SubAgentBranch");
  assert.equal(singleSubCalls.length, 3, "SingleWorkspaceRow 应有单根子树、D3 跨区子树与多根 3 处 SubAgentBranch 挂载点");
  for (const hit of singleSubCalls) {
    assert.equal(getJsxAttrText(hit.opening, "hasSearchQuery", sbSf), "{hasSearchQuery}", "SingleWorkspaceRow 必须透传 hasSearchQuery 给 SubAgentBranch");
  }

  const recursiveSubCalls = collectJsxElements(subAgentFn, sbSf, (o) => o.tagName.getText(sbSf) === "SubAgentBranch");
  assert.equal(recursiveSubCalls.length, 2, "SubAgentBranch 应有直属子树与 D3 跨区子树 2 处递归挂载点");
  for (const hit of recursiveSubCalls) {
    assert.equal(getJsxAttrText(hit.opening, "hasSearchQuery", sbSf), "{hasSearchQuery}", "SubAgentBranch 必须递归透传 hasSearchQuery");
  }
}); // 结束搜索态 5 处折叠箭头禁用回归用例
