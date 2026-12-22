// 侧边栏折叠行「先图标再箭头」AST 回归测试：防止 5 处折叠行回退为先箭头再图标导致层级对齐误导；影响范围：MultiRepoSidebar 全部 5 处折叠行
import assert from "node:assert/strict"; // 引入严格断言用于校验 AST 节点顺序与无障碍属性
import fs from "node:fs"; // 引入文件系统读取 MultiRepoSidebar.tsx 源码
import path from "node:path"; // 引入路径工具定位插件根目录与目标源码文件
import test from "node:test"; // 引入 Node 内置测试运行器与仓库既有单测保持一致
import { fileURLToPath } from "node:url"; // 将 ESM URL 转为绝对路径，确保跨工作目录执行稳定
import ts from "typescript"; // 使用 TypeScript 编译器 AST 解析 TSX，避免正则表达式误判

// 定位 paseo-multi-repo 插件根目录与目标侧边栏源码路径；影响范围：本测试文件全部用例
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SIDEBAR_PATH = path.join(PLUGIN_ROOT, "client", "sidebar", "MultiRepoSidebar.tsx");

// 解析 MultiRepoSidebar.tsx 为 TSX AST，供各组件结构与顺序断言复用
function parseSidebarSourceFile(): { sourceFile: ts.SourceFile; sourceText: string } {
  const sourceText = fs.readFileSync(SIDEBAR_PATH, "utf8"); // 读取完整源码文本用于 AST 构造与行号定位
  const sourceFile = ts.createSourceFile(
    SIDEBAR_PATH, // 传入真实文件名便于错误定位
    sourceText, // 传入最新源码文本
    ts.ScriptTarget.Latest, // 使用最新语法目标解析全部 TS/TSX 特性
    true, // 设置 parent 指针，支持向上查找宿主函数与嵌套容器
    ts.ScriptKind.TSX, // 显式按 TSX 模式解析 JSX 节点
  );
  return { sourceFile, sourceText }; // 返回 AST 与原始文本
}

// 在顶层声明中按函数名查找组件声明节点；影响范围：5 个待校验侧边栏组件定位
function findFunctionDeclaration(sourceFile: ts.SourceFile, fnName: string): ts.FunctionDeclaration {
  let matched: ts.FunctionDeclaration | null = null; // 记录命中的函数声明
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === fnName) {
      matched = node; // 命中目标组件函数声明
      return; // 找到后停止向下递归
    }
    ts.forEachChild(node, visit); // 遍历子节点查找声明
  };
  visit(sourceFile); // 从源码根节点启动扫描
  assert.ok(matched, `未在 MultiRepoSidebar.tsx 中找到组件函数 ${fnName}`); // 缺失组件直接失败
  return matched; // 返回找到的函数声明节点
}

// 获取 JSX 元素标签名文本，用于识别 ProviderMark、Icon、Pressable 等节点
function getJsxTagName(node: ts.JsxOpeningLikeElement, sourceFile: ts.SourceFile): string {
  return node.tagName.getText(sourceFile); // 返回标签名源码文本
}

// 读取 JSX 元素的指定属性源码文本，供校验图标名与无障碍文案
function getJsxAttrText(
  node: ts.JsxOpeningLikeElement,
  attrName: string,
  sourceFile: ts.SourceFile,
): string | null {
  for (const prop of node.attributes.properties) {
    if (ts.isJsxAttribute(prop) && prop.name.getText(sourceFile) === attrName && prop.initializer) {
      return prop.initializer.getText(sourceFile); // 返回属性初始化表达式原文
    }
  }
  return null; // 未找到指定属性时返回 null
}

// 在给定 AST 子树内收集所有匹配断言的节点及其源码偏移与行号；影响范围：顺序先后比较
interface NodeHit {
  readonly node: ts.Node; // 命中的 AST 节点本身
  readonly start: number; // 源码字符起始偏移，用于严格比较渲染先后顺序
  readonly line: number; // 1-based 行号，用于报错定位
  readonly text: string; // 节点源码文本片段，用于校验属性与事件处理
}

// 递归收集子树中所有满足条件的 JSX 元素节点（含自闭合与成对标签）
function collectJsxElements(
  root: ts.Node,
  sourceFile: ts.SourceFile,
  predicate: (opening: ts.JsxOpeningLikeElement, fullNode: ts.JsxElement | ts.JsxSelfClosingElement) => boolean,
): NodeHit[] {
  const hits: NodeHit[] = []; // 按源码出现顺序收集命中节点
  const visit = (node: ts.Node) => {
    if (ts.isJsxSelfClosingElement(node)) {
      if (predicate(node, node)) {
        const start = node.getStart(sourceFile); // 记录自闭合标签起始偏移
        const line = sourceFile.getLineAndCharacterOfPosition(start).line + 1; // 转为 1-based 行号
        hits.push({ node, start, line, text: node.getText(sourceFile) }); // 收集命中信息
      }
    } else if (ts.isJsxElement(node)) {
      if (predicate(node.openingElement, node)) {
        const start = node.getStart(sourceFile); // 记录成对标签起始偏移
        const line = sourceFile.getLineAndCharacterOfPosition(start).line + 1; // 转为 1-based 行号
        hits.push({ node, start, line, text: node.getText(sourceFile) }); // 收集命中信息
      }
    }
    ts.forEachChild(node, visit); // 继续遍历全部后代 JSX 节点
  };
  visit(root); // 从目标组件或分支节点启动收集
  return hits; // 返回按源码顺序排列的命中列表
}

// 判断一个 Icon JSX 元素是否为折叠箭头（同时含 ChevronRight 与 ChevronDown 三元切换）
function isCollapsibleChevronIcon(opening: ts.JsxOpeningLikeElement, sourceFile: ts.SourceFile): boolean {
  if (getJsxTagName(opening, sourceFile) !== "Icon") return false; // 仅匹配 Icon 组件
  const nameAttr = getJsxAttrText(opening, "name", sourceFile); // 提取 name 属性文本
  return Boolean(nameAttr && nameAttr.includes("ChevronRight") && nameAttr.includes("ChevronDown")); // 匹配折叠态双向箭头
}

// 校验指定组件内的「主图标」严格排在「折叠箭头」之前，且折叠交互语义完整保留
function assertIconBeforeChevron(options: {
  readonly fnName: string; // 组件函数名
  readonly iconDesc: string; // 主图标可读描述
  readonly isMainIcon: (opening: ts.JsxOpeningLikeElement, sourceFile: ts.SourceFile) => boolean; // 主图标判定器
  readonly expectedLabels: readonly string[]; // 必须保留的无障碍标签文案片段
  readonly expectChevronStopPropagation: boolean; // 独立折叠按钮是否必须阻止事件冒泡
  readonly targetNode?: ts.Node; // 可选限定子树（用于 SingleWorkspaceRow 的单根会话分支）
  readonly sourceFile: ts.SourceFile; // 已解析的 AST 源文件
}) {
  const {
    fnName,
    iconDesc,
    isMainIcon,
    expectedLabels,
    expectChevronStopPropagation,
    targetNode,
    sourceFile,
  } = options; // 解构校验配置
  const scopeNode = targetNode ?? findFunctionDeclaration(sourceFile, fnName); // 定位待检查作用域子树

  // 1. 收集主图标与折叠箭头节点
  const iconHits = collectJsxElements(scopeNode, sourceFile, (opening) => isMainIcon(opening, sourceFile));
  const chevronHits = collectJsxElements(scopeNode, sourceFile, (opening) =>
    isCollapsibleChevronIcon(opening, sourceFile),
  );

  assert.equal(
    iconHits.length,
    1,
    `${fnName} 预期恰好包含 1 处主图标 (${iconDesc})，实际找到 ${iconHits.length} 处`,
  ); // 确保精确定位到唯一主图标
  assert.equal(
    chevronHits.length,
    1,
    `${fnName} 预期恰好包含 1 处折叠箭头 (ChevronRight/ChevronDown)，实际找到 ${chevronHits.length} 处`,
  ); // 确保精确定位到唯一折叠箭头

  const iconHit = iconHits[0]!; // 取主图标命中记录
  const chevronHit = chevronHits[0]!; // 取折叠箭头命中记录

  // 2. 核心断言：主图标必须严格渲染在折叠箭头之前（「先图标再箭头」）
  assert.ok(
    iconHit.start < chevronHit.start,
    `${fnName} 必须为「先图标再箭头」：当前主图标 (${iconDesc}) 位于第 ${iconHit.line} 行，折叠箭头位于第 ${chevronHit.line} 行`,
  );

  // 3. 校验无障碍标签与折叠按钮防冒泡语义未被破坏（兼容既有 E2E 选择器）
  const scopeText = scopeNode.getText(sourceFile); // 获取作用域源码文本核验语义约束
  for (const label of expectedLabels) {
    assert.ok(
      scopeText.includes(label),
      `${fnName} 缺失既有无障碍标签片段 "${label}"，可能破坏 E2E 选择器`,
    ); // 校验每个预期无障碍标签存在
  }

  if (expectChevronStopPropagation) {
    // 向上查找包裹折叠箭头的最近 Pressable，确认其保留 e.stopPropagation()
    let cursor: ts.Node | undefined = chevronHit.node.parent; // 从箭头父节点向上追溯
    let chevronPressable: ts.JsxElement | null = null; // 记录直接包裹箭头的 Pressable
    while (cursor && cursor !== scopeNode) {
      if (ts.isJsxElement(cursor) && getJsxTagName(cursor.openingElement, sourceFile) === "Pressable") {
        chevronPressable = cursor; // 找到最近一层 Pressable 按钮
        break; // 仅检查直接交互按钮
      }
      cursor = cursor.parent; // 继续向父节点查找
    }
    assert.ok(chevronPressable, `${fnName} 的折叠箭头必须由独立 <Pressable> 包裹`); // 确保折叠箭头可独立点击
    const pressableText = chevronPressable.getText(sourceFile); // 提取折叠按钮源码
    assert.ok(
      pressableText.includes("e.stopPropagation()"),
      `${fnName} 的折叠箭头 <Pressable> 必须保留 e.stopPropagation() 防止触发整行点击`,
    ); // 确保点击折叠箭头不误触整行打开
    assert.ok(
      iconHit.start < chevronPressable.getStart(sourceFile),
      `${fnName} 主图标 (${iconDesc}) 必须位于折叠箭头 <Pressable> 之前`,
    ); // 确保主图标在折叠按钮整个容器之前而非嵌在按钮后面
  }
}

test("MultiRepoSidebar 全部折叠行（含原 5 处、MSG-001 子仓行及 BO-02 自由对话/Bots 标题行共 8 处）统一为「先图标再箭头」且保持对齐与 E2E 语义", () => {
  const { sourceFile } = parseSidebarSourceFile(); // 解析目标侧边栏 TSX AST

  // 1. SubAgentBranch：先 ProviderMark，再条件折叠箭头，且保留 TreeConnectors 与 slotX(depth) 对齐
  const subAgentFn = findFunctionDeclaration(sourceFile, "SubAgentBranch"); // 获取 SubAgentBranch 组件声明
  assertIconBeforeChevron({
    fnName: "SubAgentBranch", // 校验子会话分支行
    iconDesc: "<ProviderMark />", // 主图标为 ProviderMark
    isMainIcon: (opening, sf) => getJsxTagName(opening, sf) === "ProviderMark", // 匹配 ProviderMark 标签
    expectedLabels: ["折叠下级会话", "展开下级会话"], // 保持下级会话折叠/展开无障碍标签不变
    expectChevronStopPropagation: true, // 独立折叠箭头按钮必须阻止事件冒泡
    targetNode: subAgentFn, // 限定在 SubAgentBranch 内检查
    sourceFile, // 传入共享 AST
  });
  const subAgentText = subAgentFn.getText(sourceFile); // 读取 SubAgentBranch 源码校验几何对齐不回归
  assert.ok(
    subAgentText.includes("paddingLeft: slotX(depth)"),
    "SubAgentBranch 必须保留 paddingLeft: slotX(depth) 以确保同级图标严格对齐连接线",
  ); // 确认行首缩进基准未被破坏
  const treeConnectorsHits = collectJsxElements(
    subAgentFn,
    sourceFile,
    (opening) => getJsxTagName(opening, sourceFile) === "TreeConnectors", // 使用外层 sourceFile 读取标签名
  ); // 定位树连接线节点
  const subAgentIconHits = collectJsxElements(
    subAgentFn,
    sourceFile,
    (opening) => getJsxTagName(opening, sourceFile) === "ProviderMark", // 使用外层 sourceFile 读取标签名
  ); // 定位子会话主图标节点
  assert.equal(treeConnectorsHits.length, 1, "SubAgentBranch 应包含 1 处 TreeConnectors"); // 确认树连接线存在
  assert.ok(
    treeConnectorsHits[0]!.start < subAgentIconHits[0]!.start,
    "SubAgentBranch 中 TreeConnectors 必须保持在 ProviderMark 之前渲染",
  ); // 确认连接线渲染顺序不变

  // 2. MultiRepoWorkspaceSection 头部：先 Layers 图标，再折叠箭头按钮，且保留 WorktreeBar
  const multiRepoFn = findFunctionDeclaration(sourceFile, "MultiRepoWorkspaceSection"); // 获取多仓工作区区块组件
  const multiHeaderPressables = collectJsxElements(
    multiRepoFn,
    sourceFile,
    (opening) =>
      getJsxTagName(opening, sourceFile) === "Pressable" &&
      Boolean(getJsxAttrText(opening, "accessibilityLabel", sourceFile)?.includes("多仓工作区 ${displayTitle}")), // 精准定位多仓头部 Pressable
  );
  assert.equal(multiHeaderPressables.length, 1, "MultiRepoWorkspaceSection 应包含 1 处多仓头部 Pressable"); // 确保头部唯一
  assertIconBeforeChevron({
    fnName: "MultiRepoWorkspaceSection(header)", // 校验多仓头行
    iconDesc: '<Icon name="Layers" />', // 主图标为 Layers
    isMainIcon: (opening, sf) =>
      getJsxTagName(opening, sf) === "Icon" && getJsxAttrText(opening, "name", sf) === '"Layers"', // 匹配 Layers 图标
    expectedLabels: ["展开多仓工作区", "折叠多仓工作区"], // 保持多仓工作区折叠无障碍标签不变
    expectChevronStopPropagation: true, // 独立折叠箭头按钮必须阻止事件冒泡
    targetNode: multiHeaderPressables[0]!.node, // 限定在多仓头部 Pressable 内检查
    sourceFile, // 传入共享 AST
  });
  const multiWorktreeBars = collectJsxElements(
    multiRepoFn,
    sourceFile,
    (opening) => getJsxTagName(opening, sourceFile) === "WorktreeBar", // 使用外层 sourceFile 读取标签名
  ); // 确认左侧 WorktreeBar 竖条保留
  assert.equal(multiWorktreeBars.length, 1, "MultiRepoWorkspaceSection 应保留左侧 WorktreeBar"); // 确认竖条未被误删

  // 2b. MultiRepoWorkspaceSection 子仓行（MSG-001 并发新增）：同样遵循先 FolderGit2 再条件折叠箭头，避免图标右移
  const subRepoPressables = collectJsxElements(
    multiRepoFn,
    sourceFile,
    (opening) =>
      getJsxTagName(opening, sourceFile) === "Pressable" &&
      Boolean(getJsxAttrText(opening, "accessibilityLabel", sourceFile)?.includes("子仓 ${repo.alias} 分支")), // 精准定位子仓行外层 Pressable，排除内层折叠按钮
  );
  assert.equal(subRepoPressables.length, 1, "MultiRepoWorkspaceSection 应包含 1 处子仓行 Pressable"); // 确保子仓行唯一
  assertIconBeforeChevron({
    fnName: "MultiRepoWorkspaceSection(sub-repo)", // 校验多仓子仓折叠行
    iconDesc: '<Icon name="FolderGit2" />', // 主图标为 FolderGit2
    isMainIcon: (opening, sf) =>
      getJsxTagName(opening, sf) === "Icon" && getJsxAttrText(opening, "name", sf) === '"FolderGit2"', // 匹配 FolderGit2 图标
    expectedLabels: ["展开子仓", "折叠子仓"], // 保持 MSG-001 子仓折叠无障碍标签不变
    expectChevronStopPropagation: true, // 独立折叠箭头按钮必须阻止事件冒泡
    targetNode: subRepoPressables[0]!.node, // 限定在子仓行 Pressable 内检查
    sourceFile, // 传入共享 AST
  });

  // 3. DirectWorkspaceAgentRow：先 ProviderMark，再条件折叠箭头按钮
  assertIconBeforeChevron({
    fnName: "DirectWorkspaceAgentRow", // 校验多仓直属根会话行
    iconDesc: "<ProviderMark />", // 主图标为 ProviderMark
    isMainIcon: (opening, sf) => getJsxTagName(opening, sf) === "ProviderMark", // 匹配 ProviderMark 标签
    expectedLabels: ["折叠下级会话", "展开下级会话"], // 保持下级会话折叠无障碍标签不变
    expectChevronStopPropagation: true, // 独立折叠箭头按钮必须阻止事件冒泡
    sourceFile, // 传入共享 AST
  });

  // 4. SingleWorkspaceRow 单根会话分支：先 ProviderMark，再条件折叠箭头按钮，且保留左侧 WorktreeBar
  const singleWsFn = findFunctionDeclaration(sourceFile, "SingleWorkspaceRow"); // 获取单仓工作区行组件
  let singleRootIfBranch: ts.Statement | null = null; // 定位 agentForest.length === 1 分支
  const findSingleRootBranch = (node: ts.Node) => {
    if (ts.isIfStatement(node) && node.expression.getText(sourceFile).includes("agentForest.length === 1")) {
      singleRootIfBranch = node.thenStatement; // 记录单根会话分支块
      return; // 找到后停止递归
    }
    ts.forEachChild(node, findSingleRootBranch); // 递归查找分支语句
  };
  findSingleRootBranch(singleWsFn); // 在 SingleWorkspaceRow 中定位单根分支
  assert.ok(singleRootIfBranch, "未找到 SingleWorkspaceRow 中 agentForest.length === 1 的单根会话分支"); // 确保分支存在
  assertIconBeforeChevron({
    fnName: "SingleWorkspaceRow(single-root)", // 校验单仓单根会话行
    iconDesc: "<ProviderMark />", // 主图标为 ProviderMark
    isMainIcon: (opening, sf) => getJsxTagName(opening, sf) === "ProviderMark", // 匹配 ProviderMark 标签
    expectedLabels: ["折叠下级会话", "展开下级会话"], // 保持下级会话折叠无障碍标签不变
    expectChevronStopPropagation: true, // 独立折叠箭头按钮必须阻止事件冒泡
    targetNode: singleRootIfBranch, // 限定在单根会话分支内检查
    sourceFile, // 传入共享 AST
  });
  const singleWorktreeBars = collectJsxElements(
    singleRootIfBranch,
    sourceFile,
    (opening) => getJsxTagName(opening, sourceFile) === "WorktreeBar", // 使用外层 sourceFile 读取标签名
  ); // 确认单根分支左侧 WorktreeBar 保留
  const singleProviderMarks = collectJsxElements(
    singleRootIfBranch,
    sourceFile,
    (opening) => getJsxTagName(opening, sourceFile) === "ProviderMark", // 使用外层 sourceFile 读取标签名
  ); // 定位单根分支 ProviderMark
  assert.equal(singleWorktreeBars.length, 1, "SingleWorkspaceRow 单根分支应保留 WorktreeBar"); // 校验竖条存在
  assert.ok(
    singleWorktreeBars[0]!.start < singleProviderMarks[0]!.start,
    "SingleWorkspaceRow 单根分支中 WorktreeBar 必须保持在 ProviderMark 之前",
  ); // 校验最左侧绝对定位竖条顺序不变

  // 5. ProjectGroupSection：先 FolderGit2 图标，再折叠箭头
  const projectGroupFn = findFunctionDeclaration(sourceFile, "ProjectGroupSection"); // 获取单仓项目分组区块组件
  assertIconBeforeChevron({
    fnName: "ProjectGroupSection", // 校验项目分组头
    iconDesc: '<Icon name="FolderGit2" />', // 主图标为 FolderGit2
    isMainIcon: (opening, sf) =>
      getJsxTagName(opening, sf) === "Icon" && getJsxAttrText(opening, "name", sf) === '"FolderGit2"', // 匹配 FolderGit2 图标
    expectedLabels: ["展开", "折叠", "项目分组"], // 保持项目分组头无障碍文案不变
    expectChevronStopPropagation: false, // 整个项目分组头为单一 Pressable，无嵌套折叠按钮
    targetNode: projectGroupFn, // 限定在 ProjectGroupSection 内检查
    sourceFile, // 传入共享 AST
  });

  // 5b. V4 彻底干掉独立「自由对话」分组（.paseo-chat 会话已无损归属总控调度台）
  const multiSidebarFn = findFunctionDeclaration(sourceFile, "MultiRepoSidebar");
  const pinnedHeaderRows = collectJsxElements(
    multiSidebarFn,
    sourceFile,
    (opening) =>
      getJsxTagName(opening, sourceFile) === "View" &&
      Boolean(getJsxAttrText(opening, "style", sourceFile)?.includes("styles.pinnedHeaderRow")),
  );
  assert.equal(pinnedHeaderRows.length, 0, "V4 必须移除独立「自由对话」标题行");

  // 5c. V4 统一工作台（Bots + 小队同列不分 Tab，各自遵循「先图标再箭头」）与左侧 40px 竖向图标栏校验
  const botsSectionPath = path.join(PLUGIN_ROOT, "client", "sidebar", "BotsAndTeamsSidebarSection.tsx");
  const botsSectionText = fs.readFileSync(botsSectionPath, "utf8");
  const botsSectionSf = ts.createSourceFile(botsSectionPath, botsSectionText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const botsSectionFn = findFunctionDeclaration(botsSectionSf, "BotsUnifiedSection");
  const teamsSectionFn = findFunctionDeclaration(botsSectionSf, "TeamsUnifiedSection");
  assertIconBeforeChevron({
    fnName: "BotsUnifiedSection",
    iconDesc: '<Icon name="Bot" />',
    isMainIcon: (opening, sf) =>
      getJsxTagName(opening, sf) === "Icon" && getJsxAttrText(opening, "name", sf) === '"Bot"',
    expectedLabels: ["展开 Bots", "折叠 Bots"],
    expectChevronStopPropagation: true,
    targetNode: botsSectionFn,
    sourceFile: botsSectionSf,
  });
  assertIconBeforeChevron({
    fnName: "TeamsUnifiedSection",
    iconDesc: '<Icon name="Users" />',
    isMainIcon: (opening, sf) =>
      getJsxTagName(opening, sf) === "Icon" && getJsxAttrText(opening, "name", sf) === '"Users"',
    expectedLabels: ["展开小队", "折叠小队"],
    expectChevronStopPropagation: true,
    targetNode: teamsSectionFn,
    sourceFile: botsSectionSf,
  });
  assert.ok(botsSectionFn.getText(botsSectionSf).includes('testID="sidebar-create-bot-btn"'), "Bots 区块必须保留 `+` 新建入口");
  assert.ok(botsSectionFn.getText(botsSectionSf).includes('testID="sidebar-bots-card-grid"'), "Bots 区块必须使用横向 2 列卡片网格");
  assert.ok(botsSectionFn.getText(botsSectionSf).includes('testID="sidebar-bot-new-session-btn"'), "选中 Bot 面板必须保留 `+ 新建会话` 入口");
  assert.ok(teamsSectionFn.getText(botsSectionSf).includes('testID="sidebar-create-team-btn"'), "小队区块必须保留 `+` 新建入口");
  assert.ok(teamsSectionFn.getText(botsSectionSf).includes('testID="sidebar-teams-card-grid"'), "小队区块必须使用横向 2 列卡片网格");
  assert.ok(teamsSectionFn.getText(botsSectionSf).includes("sidebar-team-quick-tab-"), "激活小队下方必须提供四 Tab 快捷胶囊");

  const globalRailPath = path.join(PLUGIN_ROOT, "client", "sidebar", "GlobalNavRail.tsx");
  const globalRailText = fs.readFileSync(globalRailPath, "utf8");
  assert.ok(globalRailText.includes('testID="global-nav-icon-rail"'), "必须渲染 40px 左侧竖向图标栏");
  assert.ok(globalRailText.includes('testID="global-nav-item-__workspace__"'), "左侧竖栏顶位必须固定工作台入口");
  assert.ok(globalRailText.includes('testID="sidebar-toggle-host-nav-btn"'), "左侧竖栏底部必须提供唯一原生菜单切换开关");
  assert.ok(globalRailText.includes('"aria-selected"'), "左侧竖栏图标必须显式透出 Web aria-selected");
  assert.ok(globalRailText.includes('"aria-expanded"'), "底部原生菜单开关必须显式透出 Web aria-expanded");

  // 5d. DerivedWorkspaceBranch 与 NestedChildWorkspaceBranch（MRH-001）：先图标再箭头
  const derivedWsFn = findFunctionDeclaration(sourceFile, "DerivedWorkspaceBranch");
  assertIconBeforeChevron({
    fnName: "DerivedWorkspaceBranch",
    iconDesc: "<ProviderMark />",
    isMainIcon: (opening, sf) => getJsxTagName(opening, sf) === "ProviderMark",
    expectedLabels: ["折叠下级会话", "展开下级会话"],
    expectChevronStopPropagation: true,
    targetNode: derivedWsFn,
    sourceFile,
  });

  const nestedChildWsFn = findFunctionDeclaration(sourceFile, "NestedChildWorkspaceBranch");
  const nestedHeaderPressables = collectJsxElements(
    nestedChildWsFn,
    sourceFile,
    (opening) =>
      getJsxTagName(opening, sourceFile) === "Pressable" &&
      Boolean(getJsxAttrText(opening, "accessibilityLabel", sourceFile)?.includes("打开工作区 ${title}")),
  );
  assert.equal(nestedHeaderPressables.length, 1, "NestedChildWorkspaceBranch 应包含 1 处嵌套工作区头部 Pressable");
  assertIconBeforeChevron({
    fnName: "NestedChildWorkspaceBranch(header)",
    iconDesc: '<Icon name={isMulti ? "Layers" : "FolderGit2"} />',
    isMainIcon: (opening, sf) =>
      getJsxTagName(opening, sf) === "Icon" &&
      Boolean(getJsxAttrText(opening, "name", sf)?.includes("FolderGit2")),
    expectedLabels: ["折叠工作区会话", "展开工作区会话"],
    expectChevronStopPropagation: true,
    targetNode: nestedHeaderPressables[0]!.node,
    sourceFile,
  });

  const nestedSubRepoPressables = collectJsxElements(
    nestedChildWsFn,
    sourceFile,
    (opening) =>
      getJsxTagName(opening, sourceFile) === "Pressable" &&
      Boolean(getJsxAttrText(opening, "accessibilityLabel", sourceFile)?.includes("子仓 ${repo.alias} 分支")),
  );
  assert.equal(nestedSubRepoPressables.length, 1, "NestedChildWorkspaceBranch 应包含 1 处嵌套多仓子仓行 Pressable");
  assertIconBeforeChevron({
    fnName: "NestedChildWorkspaceBranch(sub-repo)",
    iconDesc: '<Icon name="FolderGit2" />',
    isMainIcon: (opening, sf) =>
      getJsxTagName(opening, sf) === "Icon" && getJsxAttrText(opening, "name", sf) === '"FolderGit2"',
    expectedLabels: ["展开子仓", "折叠子仓"],
    expectChevronStopPropagation: true,
    targetNode: nestedSubRepoPressables[0]!.node,
    sourceFile,
  });

  // 6. 全局完备性守卫：MultiRepoSidebar.tsx 内 9 处工作区/会话折叠箭头（独立自由对话已合入 Bots），无遗漏角落
  const allCollapsibleChevrons = collectJsxElements(sourceFile, sourceFile, (opening) =>
    isCollapsibleChevronIcon(opening, sourceFile), // 使用外层 sourceFile 校验折叠箭头图标名
  );
  assert.equal(
    allCollapsibleChevrons.length,
    9,
    `预期 MultiRepoSidebar.tsx 共有 9 处折叠箭头，实际扫描到 ${allCollapsibleChevrons.length} 处（行号：${allCollapsibleChevrons.map((h) => h.line).join(", ")}）`,
  ); // 防止新增或遗漏折叠行未统一「先图标再箭头」方向
});

test("BO-02 & V4 统一工作台收口: 干掉自由对话无损归入总控调度台、Bots+小队+工作区同列不分 Tab、消费侧过滤本地 Bot 目录", () => {
  const { sourceFile } = parseSidebarSourceFile(); // 解析最新侧栏 TSX AST
  const directRowFn = findFunctionDeclaration(sourceFile, "DirectWorkspaceAgentRow"); // 定位直属会话行组件
  const directRowText = directRowFn.getText(sourceFile); // 读取组件源码文本
  assert.ok(
    directRowText.includes("formatDirectAgentRowTitle"),
    "DirectWorkspaceAgentRow 必须复用 formatDirectAgentRowTitle 统一计算展示与可访问标题",
  ); // 确保展示文案、accessibilityLabel 与归档标签同源
  assert.match(
    directRowText,
    /accessibilityLabel=\{`会话 \$\{displayTitle\}`\}/,
    "DirectWorkspaceAgentRow 可访问名称必须包含格式化后的 displayTitle（含 Bot 名称）",
  ); // 确保三个 hello 在无障碍树中可区分
  assert.match(
    directRowText,
    /label=\{`归档会话 \$\{displayTitle\}`\}/,
    "DirectWorkspaceAgentRow 归档按钮标签必须包含 displayTitle（含 Bot 名称）",
  ); // 确保归档操作无障碍标签也可区分

  const multiRepoSidebarFn = findFunctionDeclaration(sourceFile, "MultiRepoSidebar"); // 定位顶层侧栏组件
  const sidebarText = multiRepoSidebarFn.getText(sourceFile); // 读取顶层组件源码文本
  assert.match(
    sidebarText,
    /buildEffectiveBotsAndSessions\(/,
    "MultiRepoSidebar 必须通过 buildEffectiveBotsAndSessions 聚合各 Bot 归属会话",
  );
  assert.match(
    sidebarText,
    /resolveBotWorkspaceDisplayName\(item\.workspace\)/,
    "MultiRepoSidebar 渲染 Bot 会话行时必须对受管 Bots 工作区透传 resolveBotWorkspaceDisplayName",
  );
  assert.match(
    sidebarText,
    /isLocalManagedBotWorkspace\(/,
    "MultiRepoSidebar 必须在消费侧过滤本地 Bot 专用目录工作区，避免污染工作区项目列表",
  );
  assert.match(
    sidebarText,
    /chatEntries:\s*sidebarModel\.chatEntries/,
    "MultiRepoSidebar 必须将 sidebarModel.chatEntries 传入 buildEffectiveBotsAndSessions 无损归属至总控调度台",
  );
  assert.ok(
    !sidebarText.includes("workspacesActive={true}"),
    "严禁硬编码 workspacesActive={true}",
  );
  assert.ok(
    !sidebarText.includes("SidebarPrimaryTabBar"),
    "V4 必须移除三段水平 Tab 栏，Bots + 小队 + 工作区同列展示",
  );
  assert.ok(
    !sidebarText.includes("hostNavToggle"),
    "必须移除工作区工具栏内重复且失效的 Layers 按钮",
  );
});
