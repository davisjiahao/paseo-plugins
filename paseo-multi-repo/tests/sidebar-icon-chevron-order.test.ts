// 侧边栏折叠行「先图标再箭头」AST 回归测试：防止 5 处折叠行回退为先箭头再图标导致层级对齐误导；影响范围：MultiRepoSidebar 全部 5 处折叠行
import assert from "node:assert/strict"; // 引入严格断言用于校验 AST 节点顺序与无障碍属性
import fs from "node:fs"; // 引入文件系统读取 MultiRepoSidebar.tsx 源码
import path from "node:path"; // 引入路径工具定位插件根目录与目标源码文件
import test from "node:test"; // 引入 Node 内置测试运行器与仓库既有单测保持一致
import { fileURLToPath } from "node:url"; // 将 ESM URL 转为绝对路径，确保跨工作目录执行稳定
import ts from "typescript"; // 使用 TypeScript 编译器 AST 解析 TSX，避免正则表达式误判

// 定位 paseo-multi-repo 插件根目录与目标侧边栏源码路径；影响范围：本测试文件全部用例
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."); // 从测试文件位置定位插件根目录
const SIDEBAR_PATH = path.join(PLUGIN_ROOT, "client", "sidebar", "MultiRepoSidebar.tsx"); // 明确读取当前 worktree 的侧边栏实现

// 解析 MultiRepoSidebar.tsx 为 TSX AST，供各组件结构与顺序断言复用
function parseSidebarSourceFile(): { sourceFile: ts.SourceFile; sourceText: string } {
  const sourceText = fs.readFileSync(SIDEBAR_PATH, "utf8"); // 读取完整源码文本用于 AST 构造与行号定位
  const sourceFile = ts.createSourceFile( // 用编译器解析实际的 TSX 结构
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
  const visit = (node: ts.Node) => { // 定义当前 AST 子树的遍历入口
    if (ts.isFunctionDeclaration(node) && node.name?.text === fnName) { // 按声明名精确筛选目标组件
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
  node: ts.JsxOpeningLikeElement, // 从 JSX 开标签读取属性
  attrName: string, // 按属性名称定位节点
  sourceFile: ts.SourceFile, // 使用同一源码上下文定位属性或节点
): string | null {
  for (const prop of node.attributes.properties) { // 遍历当前 JSX 元素的显式属性
    if (ts.isJsxAttribute(prop) && prop.name.getText(sourceFile) === attrName && prop.initializer) { // 只检查带初始化值的指定属性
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
  root: ts.Node, // 将收集范围限定在调用方选定的子树
  sourceFile: ts.SourceFile, // 使用同一源码上下文定位属性或节点
  predicate: (opening: ts.JsxOpeningLikeElement, fullNode: ts.JsxElement | ts.JsxSelfClosingElement) => boolean, // 由调用方判断标签与属性是否匹配
): NodeHit[] {
  const hits: NodeHit[] = []; // 按源码出现顺序收集命中节点
  const visit = (node: ts.Node) => { // 定义当前 AST 子树的遍历入口
    if (ts.isJsxSelfClosingElement(node)) { // 单独处理自闭合图标等节点
      if (predicate(node, node)) { // 匹配后再提取自闭合元素的行号
        const start = node.getStart(sourceFile); // 记录自闭合标签起始偏移
        const line = sourceFile.getLineAndCharacterOfPosition(start).line + 1; // 转为 1-based 行号
        hits.push({ node, start, line, text: node.getText(sourceFile) }); // 收集命中信息
      }
    } else if (ts.isJsxElement(node)) {
      if (predicate(node.openingElement, node)) { // 匹配后再提取成对元素的范围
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
    fnName, // 组件名用作失败信息
    iconDesc, // 图标描述用作失败信息
    isMainIcon, // 组件各自主图标的匹配条件
    expectedLabels, // 折叠交互的既有无障碍文案
    expectChevronStopPropagation, // 区分独立按钮和整行操作
    targetNode, // 可收窄到组件内的指定分支
    sourceFile, // 沿用当前文件的 AST 上下文
  } = options; // 解构校验配置
  const scopeNode = targetNode ?? findFunctionDeclaration(sourceFile, fnName); // 定位待检查作用域子树

  // 1. 收集主图标与折叠箭头节点
  const iconHits = collectJsxElements(scopeNode, sourceFile, (opening) => isMainIcon(opening, sourceFile)); // 只收集当前折叠行的主图标
  const chevronHits = collectJsxElements(scopeNode, sourceFile, (opening) => // 只收集当前折叠行的折叠箭头
    isCollapsibleChevronIcon(opening, sourceFile), // 排除普通导航箭头和其他图标
  );

  assert.equal( // 验证目标节点数量
    iconHits.length, // 防止误选多个主图标
    1, // 每行只允许一个匹配结果
    `${fnName} 预期恰好包含 1 处主图标 (${iconDesc})，实际找到 ${iconHits.length} 处`, // 提供具体失败原因与定位线索
  ); // 确保精确定位到唯一主图标
  assert.equal( // 验证目标节点数量
    chevronHits.length, // 防止误选多个折叠箭头
    1, // 每行只允许一个匹配结果
    `${fnName} 预期恰好包含 1 处折叠箭头 (ChevronRight/ChevronDown)，实际找到 ${chevronHits.length} 处`, // 提供具体失败原因与定位线索
  ); // 确保精确定位到唯一折叠箭头

  const iconHit = iconHits[0]!; // 取主图标命中记录
  const chevronHit = chevronHits[0]!; // 取折叠箭头命中记录

  // 2. 核心断言：主图标必须严格渲染在折叠箭头之前（「先图标再箭头」）
  assert.ok( // 验证下面的结构或行为约束
    iconHit.start < chevronHit.start, // 按源码顺序校验主图标在左
    `${fnName} 必须为「先图标再箭头」：当前主图标 (${iconDesc}) 位于第 ${iconHit.line} 行，折叠箭头位于第 ${chevronHit.line} 行`, // 提供具体失败原因与定位线索
  );

  // 3. 校验无障碍标签与折叠按钮防冒泡语义未被破坏（兼容既有 E2E 选择器）
  const scopeText = scopeNode.getText(sourceFile); // 获取作用域源码文本核验语义约束
  for (const label of expectedLabels) { // 逐个核验展开和折叠文案
    assert.ok( // 验证下面的结构或行为约束
      scopeText.includes(label), // 在对应组件作用域内确认文案
      `${fnName} 缺失既有无障碍标签片段 "${label}"，可能破坏 E2E 选择器`, // 提供具体失败原因与定位线索
    ); // 校验每个预期无障碍标签存在
  }

  if (expectChevronStopPropagation) { // 仅独立折叠按钮需要隔离整行点击
    // 向上查找包裹折叠箭头的最近 Pressable，确认其保留 e.stopPropagation()
    let cursor: ts.Node | undefined = chevronHit.node.parent; // 从箭头父节点向上追溯
    let chevronPressable: ts.JsxElement | null = null; // 记录直接包裹箭头的 Pressable
    while (cursor && cursor !== scopeNode) { // 沿父节点查找当前作用域内的按钮
      if (ts.isJsxElement(cursor) && getJsxTagName(cursor.openingElement, sourceFile) === "Pressable") { // 准确挑出包含箭头的最近按钮
        chevronPressable = cursor; // 找到最近一层 Pressable 按钮
        break; // 仅检查直接交互按钮
      }
      cursor = cursor.parent; // 继续向父节点查找
    }
    assert.ok(chevronPressable, `${fnName} 的折叠箭头必须由独立 <Pressable> 包裹`); // 确保折叠箭头可独立点击
    const pressableText = chevronPressable.getText(sourceFile); // 提取折叠按钮源码
    assert.ok( // 验证下面的结构或行为约束
      pressableText.includes("e.stopPropagation()"), // 点击箭头由独立按钮消费事件
      `${fnName} 的折叠箭头 <Pressable> 必须保留 e.stopPropagation() 防止触发整行点击`, // 提供具体失败原因与定位线索
    ); // 确保点击折叠箭头不误触整行打开
    assert.ok( // 验证下面的结构或行为约束
      iconHit.start < chevronPressable.getStart(sourceFile), // 确保主图标在按钮容器左侧
      `${fnName} 主图标 (${iconDesc}) 必须位于折叠箭头 <Pressable> 之前`, // 提供具体失败原因与定位线索
    ); // 确保主图标在折叠按钮整个容器之前而非嵌在按钮后面
  }
}

test("MultiRepoSidebar 全部 5 处折叠行统一为「先图标再箭头」且保持对齐与 E2E 语义", () => {
  const { sourceFile } = parseSidebarSourceFile(); // 解析目标侧边栏 TSX AST

  // 1. SubAgentBranch：先 ProviderMark，再条件折叠箭头，且保留 TreeConnectors 与 slotX(depth) 对齐
  const subAgentFn = findFunctionDeclaration(sourceFile, "SubAgentBranch"); // 获取 SubAgentBranch 组件声明
  assertIconBeforeChevron({ // 核验当前折叠行的图标顺序及交互
    fnName: "SubAgentBranch", // 校验子会话分支行
    iconDesc: "<ProviderMark />", // 主图标为 ProviderMark
    isMainIcon: (opening, sf) => getJsxTagName(opening, sf) === "ProviderMark", // 匹配 ProviderMark 标签
    expectedLabels: ["折叠下级会话", "展开下级会话"], // 保持下级会话折叠/展开无障碍标签不变
    expectChevronStopPropagation: true, // 独立折叠箭头按钮必须阻止事件冒泡
    targetNode: subAgentFn, // 限定在 SubAgentBranch 内检查
    sourceFile, // 传入共享 AST
  });
  const subAgentText = subAgentFn.getText(sourceFile); // 读取 SubAgentBranch 源码校验几何对齐不回归
  assert.ok( // 验证下面的结构或行为约束
    subAgentText.includes("paddingLeft: slotX(depth)"), // 保持子会话的层级缩进
    "SubAgentBranch 必须保留 paddingLeft: slotX(depth) 以确保同级图标严格对齐连接线", // 提供具体失败原因与定位线索
  ); // 确认行首缩进基准未被破坏
  const treeConnectorsHits = collectJsxElements( // 定位子会话树的连接线
    subAgentFn, // 限制为子会话行，避免跨层匹配
    sourceFile, // 沿用当前文件的 AST 上下文
    (opening) => getJsxTagName(opening, sourceFile) === "TreeConnectors", // 使用外层 sourceFile 读取标签名
  ); // 定位树连接线节点
  const subAgentIconHits = collectJsxElements( // 定位子会话行的提供方图标
    subAgentFn, // 限制为子会话行，避免跨层匹配
    sourceFile, // 沿用当前文件的 AST 上下文
    (opening) => getJsxTagName(opening, sourceFile) === "ProviderMark", // 使用外层 sourceFile 读取标签名
  ); // 定位子会话主图标节点
  assert.equal(treeConnectorsHits.length, 1, "SubAgentBranch 应包含 1 处 TreeConnectors"); // 确认树连接线存在
  assert.ok( // 验证下面的结构或行为约束
    treeConnectorsHits[0]!.start < subAgentIconHits[0]!.start, // 连接线先于提供方图标渲染
    "SubAgentBranch 中 TreeConnectors 必须保持在 ProviderMark 之前渲染", // 提供具体失败原因与定位线索
  ); // 确认连接线渲染顺序不变

  // 2. MultiRepoWorkspaceSection 头部：先 Layers 图标，再折叠箭头按钮，且保留 WorktreeBar
  const multiRepoFn = findFunctionDeclaration(sourceFile, "MultiRepoWorkspaceSection"); // 获取多仓工作区区块组件
  const multiHeaderPressables = collectJsxElements( // 定位多仓工作区头部的外层按钮
    multiRepoFn, // 限制在多仓工作区区块内部
    sourceFile, // 沿用当前文件的 AST 上下文
    (opening) => // 使用下面的条件匹配目标元素
      getJsxTagName(opening, sourceFile) === "Pressable" && // 先排除图标和非按钮节点
      Boolean(getJsxAttrText(opening, "accessibilityLabel", sourceFile)?.includes("多仓工作区 ${displayTitle}")), // 精准定位多仓头部 Pressable
  );
  assert.equal(multiHeaderPressables.length, 1, "MultiRepoWorkspaceSection 应包含 1 处多仓头部 Pressable"); // 确保头部唯一
  assertIconBeforeChevron({ // 核验当前折叠行的图标顺序及交互
    fnName: "MultiRepoWorkspaceSection(header)", // 校验多仓头行
    iconDesc: '<Icon name="Layers" />', // 主图标为 Layers
    isMainIcon: (opening, sf) => // 按 JSX 标签和图标名识别主图标
      getJsxTagName(opening, sf) === "Icon" && getJsxAttrText(opening, "name", sf) === '"Layers"', // 匹配 Layers 图标
    expectedLabels: ["展开多仓工作区", "折叠多仓工作区"], // 保持多仓工作区折叠无障碍标签不变
    expectChevronStopPropagation: true, // 独立折叠箭头按钮必须阻止事件冒泡
    targetNode: multiHeaderPressables[0]!.node, // 限定在多仓头部 Pressable 内检查
    sourceFile, // 传入共享 AST
  });
  const multiWorktreeBars = collectJsxElements( // 定位多仓头部左侧工作区竖条
    multiRepoFn, // 限制在多仓工作区区块内部
    sourceFile, // 沿用当前文件的 AST 上下文
    (opening) => getJsxTagName(opening, sourceFile) === "WorktreeBar", // 使用外层 sourceFile 读取标签名
  ); // 确认左侧 WorktreeBar 竖条保留
  assert.equal(multiWorktreeBars.length, 1, "MultiRepoWorkspaceSection 应保留左侧 WorktreeBar"); // 确认竖条未被误删

  // 2b. MultiRepoWorkspaceSection 子仓行（MSG-001 新增）：同样遵循先 FolderGit2 再条件折叠箭头，避免图标右移
  const subRepoPressables = collectJsxElements( // 收集多仓工作区子仓行容器
    multiRepoFn, // 限定在多仓工作区区块组件内
    sourceFile, // 沿用共享 AST 上下文
    (opening) => // 按无障碍标签匹配子仓行外层按钮
      getJsxTagName(opening, sourceFile) === "Pressable" && // 仅匹配 Pressable 容器
      Boolean(getJsxAttrText(opening, "accessibilityLabel", sourceFile)?.includes("子仓 ${repo.alias} 分支")), // 精准定位子仓行外层 Pressable，排除内层折叠按钮
  ); // 完成子仓行收集
  assert.equal(subRepoPressables.length, 1, "MultiRepoWorkspaceSection 应包含 1 处子仓行 Pressable"); // 确保子仓行唯一
  assertIconBeforeChevron({ // 核验 MSG-001 新增子仓折叠行的先图标再箭头规范
    fnName: "MultiRepoWorkspaceSection(sub-repo)", // 校验多仓子仓折叠行
    iconDesc: '<Icon name="FolderGit2" />', // 主图标为 FolderGit2
    isMainIcon: (opening, sf) => // 按 JSX 标签和图标名识别主图标
      getJsxTagName(opening, sf) === "Icon" && getJsxAttrText(opening, "name", sf) === '"FolderGit2"', // 匹配 FolderGit2 图标
    expectedLabels: ["展开子仓", "折叠子仓"], // 保持 MSG-001 子仓折叠无障碍标签不变
    expectChevronStopPropagation: true, // 独立折叠箭头按钮必须阻止事件冒泡
    targetNode: subRepoPressables[0]!.node, // 限定在子仓行 Pressable 内检查
    sourceFile, // 传入共享 AST
  }); // 完成子仓行图标顺序断言

  // 3. DirectWorkspaceAgentRow：先 ProviderMark，再条件折叠箭头按钮
  assertIconBeforeChevron({ // 核验当前折叠行的图标顺序及交互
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
  const findSingleRootBranch = (node: ts.Node) => { // 按单根条件定位对应分支
    if (ts.isIfStatement(node) && node.expression.getText(sourceFile).includes("agentForest.length === 1")) { // 仅识别单根会话的条件块
      singleRootIfBranch = node.thenStatement; // 记录单根会话分支块
      return; // 找到后停止递归
    }
    ts.forEachChild(node, findSingleRootBranch); // 递归查找分支语句
  };
  findSingleRootBranch(singleWsFn); // 在 SingleWorkspaceRow 中定位单根分支
  assert.ok(singleRootIfBranch, "未找到 SingleWorkspaceRow 中 agentForest.length === 1 的单根会话分支"); // 确保分支存在
  assertIconBeforeChevron({ // 核验当前折叠行的图标顺序及交互
    fnName: "SingleWorkspaceRow(single-root)", // 校验单仓单根会话行
    iconDesc: "<ProviderMark />", // 主图标为 ProviderMark
    isMainIcon: (opening, sf) => getJsxTagName(opening, sf) === "ProviderMark", // 匹配 ProviderMark 标签
    expectedLabels: ["折叠下级会话", "展开下级会话"], // 保持下级会话折叠无障碍标签不变
    expectChevronStopPropagation: true, // 独立折叠箭头按钮必须阻止事件冒泡
    targetNode: singleRootIfBranch, // 限定在单根会话分支内检查
    sourceFile, // 传入共享 AST
  });
  const singleWorktreeBars = collectJsxElements( // 定位单根行的工作区竖条
    singleRootIfBranch, // 只在单根会话分支中查找
    sourceFile, // 沿用当前文件的 AST 上下文
    (opening) => getJsxTagName(opening, sourceFile) === "WorktreeBar", // 使用外层 sourceFile 读取标签名
  ); // 确认单根分支左侧 WorktreeBar 保留
  const singleProviderMarks = collectJsxElements( // 定位单根行的提供方图标
    singleRootIfBranch, // 只在单根会话分支中查找
    sourceFile, // 沿用当前文件的 AST 上下文
    (opening) => getJsxTagName(opening, sourceFile) === "ProviderMark", // 使用外层 sourceFile 读取标签名
  ); // 定位单根分支 ProviderMark
  assert.equal(singleWorktreeBars.length, 1, "SingleWorkspaceRow 单根分支应保留 WorktreeBar"); // 校验竖条存在
  assert.ok( // 验证下面的结构或行为约束
    singleWorktreeBars[0]!.start < singleProviderMarks[0]!.start, // 保留竖条在主图标左侧的布局
    "SingleWorkspaceRow 单根分支中 WorktreeBar 必须保持在 ProviderMark 之前", // 提供具体失败原因与定位线索
  ); // 校验最左侧绝对定位竖条顺序不变

  // 5. ProjectGroupSection：先 FolderGit2 图标，再折叠箭头
  const projectGroupFn = findFunctionDeclaration(sourceFile, "ProjectGroupSection"); // 获取单仓项目分组区块组件
  assertIconBeforeChevron({ // 核验当前折叠行的图标顺序及交互
    fnName: "ProjectGroupSection", // 校验项目分组头
    iconDesc: '<Icon name="FolderGit2" />', // 主图标为 FolderGit2
    isMainIcon: (opening, sf) => // 按 JSX 标签和图标名识别主图标
      getJsxTagName(opening, sf) === "Icon" && getJsxAttrText(opening, "name", sf) === '"FolderGit2"', // 匹配 FolderGit2 图标
    expectedLabels: ["展开", "折叠", "项目分组"], // 保持项目分组头无障碍文案不变
    expectChevronStopPropagation: false, // 整个项目分组头为单一 Pressable，无嵌套折叠按钮
    targetNode: projectGroupFn, // 限定在 ProjectGroupSection 内检查
    sourceFile, // 传入共享 AST
  });

  // 6. 全局完备性守卫：确认 MultiRepoSidebar.tsx 内恰好存在这 6 处折叠箭头（原 5 处 + MSG-001 子仓行），无遗漏角落
  const allCollapsibleChevrons = collectJsxElements(sourceFile, sourceFile, (opening) => // 在全文件收集折叠箭头
    isCollapsibleChevronIcon(opening, sourceFile), // 使用外层 sourceFile 校验折叠箭头图标名
  );
  assert.equal( // 验证目标节点数量
    allCollapsibleChevrons.length, // 核对全部折叠行均纳入测试
    6, // 原 5 处 + MSG-001 新增子仓折叠行共 6 处
    `预期 MultiRepoSidebar.tsx 共有 6 处折叠箭头，实际扫描到 ${allCollapsibleChevrons.length} 处（行号：${allCollapsibleChevrons.map((h) => h.line).join(", ")}）`, // 提供具体失败原因与定位线索
  ); // 防止新增或遗漏折叠行未统一「先图标再箭头」方向
});
