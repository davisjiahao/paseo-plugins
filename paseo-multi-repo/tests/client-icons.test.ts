import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PASEO_WEB_BUNDLE_DIR =
  "/Applications/Paseo.app/Contents/Resources/app-dist/_expo/static/js/web";

/**
 * 实证来源：本机 `/Applications/Paseo.app/Contents/Resources/app-dist/_expo/static/js/web/index-3589b51598924fb6d64209cbd48da2fa.js`
 * （Paseo v0.18.1 客户端模块 `4012` `parsePluginIcon` / `Icon` 调用 `Reflect.get(lucideModule1413, name)`，
 * 排除 `"Icon"` 与 `"createLucideIcon"`，共 2118 个基础 PascalCase Lucide 图标导出）。
 * 本集合收录经该真实运行时模块 `1413` 核验通过的插件客户端图标白名单，保证无桌面包环境（CI/Linux）也可稳定拦截非法图标名。
 */
const VERIFIED_PASEO_0_18_1_LUCIDE_ICONS = new Set<string>([
  "AlertCircle",
  "AlertTriangle",
  "Archive",
  "ArrowRight",
  "ArrowUpDown", // 改动原因：追加工具栏侧栏排序快捷按钮图标（Paseo 0.18.1 实时 bundle 已验证）；业务背景：侧栏工具栏紧凑排序入口；影响范围：MultiRepoSidebar.tsx 与客户端图标白名单校验
  "Bot",
  "Briefcase",
  "Check", // 改动原因：追加 Phase 2 新增图标（03 §5.4）；业务背景：内联批注草稿保存确认图标；影响范围：客户端图标白名单校验
  "CheckCircle",
  "CheckCircle2",
  "CheckSquare",
  "ChevronDown",
  "ChevronRight",
  "ChevronsDownUp",
  "ChevronsUpDown",
  "Circle",
  "CircleAlert",
  "CircleCheck",
  "Clock",
  "Compass",
  "Edit2",
  "Ellipsis",
  "ExternalLink",
  "Eye", // 改动原因：追加 Phase 2 新增图标（03 §5.4）；业务背景：文件未阅态「标为已阅」入口图标；影响范围：客户端图标白名单校验
  "FileCode",
  "FileDiff",
  "FolderGit2",
  "FolderPlus",
  "GitBranch",
  "GitCommitHorizontal", // 改动原因：追加 Phase 2 新增图标（03 §5.4）；业务背景：单仓 Commit/Amend 与批量提交图标；影响范围：客户端图标白名单校验
  "GitCompare",
  "Info",
  "Layers",
  "Loader2", // 改动原因：补齐 BotsAndTeamsSidebarSection 既有用例（d7a78cd）使用的创建态图标（本机 Paseo.app bundle index-dce8ff286672cf877bc45ef7a9c5ed08.js 2118 图标实测存在；与 bots-teams-ui.test.ts:1558 对齐，未删任何白名单断言）
  "Maximize2",
  "MessageSquarePlus", // 改动原因：追加 Phase 2 新增图标（03 §5.4）；业务背景：Diff 代码行新增 Review 批注图标；影响范围：客户端图标白名单校验
  "MessageSquareText", // 改动原因：追加 Phase 2 新增图标（03 §5.4）；业务背景：Fix comments 入口与已有批注图标；影响范围：客户端图标白名单校验
  "Minus", // 改动原因：追加 Phase 2 新增图标（03 §5.4）；业务背景：文件级与 Hunk 级 Unstage 图标；影响范围：客户端图标白名单校验
  "MoreHorizontal",
  "MoveHorizontal",
  "Network",
  "PanelLeft",
  "Pencil",
  "Plus",
  "Puzzle",
  "RefreshCw",
  "Search",
  "Send", // 改动原因：追加 Phase 2 新增图标（03 §5.4）；业务背景：Fix comments 确认发送与单条重发图标；影响范围：客户端图标白名单校验
  "Settings",
  "Settings2",
  "SlidersHorizontal",
  "Sparkles",
  "Square",
  "SquareCheck",
  "SquarePen",
  "Trash2",
  "TriangleAlert",
  "Undo2", // 改动原因：追加 Phase 2 新增图标（03 §5.4）；业务背景：已追踪文件与 Hunk Discard 还原图标；影响范围：客户端图标白名单校验
  "Upload", // 改动原因：追加 Phase 2 新增图标（03 §5.4）；业务背景：独立 Push 与 Commit & Push 图标；影响范围：客户端图标白名单校验
  "Users",
  "WrapText",
  "X",
]);

interface IconOccurrence {
  file: string;
  line: number;
  column: number;
  iconName: string;
  context: string;
}

/** 递归枚举目录下全部 `.ts`/`.tsx` 客户端源码文件，确保新增组件自动纳入白名单守卫。 */
function collectClientFiles(): string[] {
  const files: string[] = [path.join(PLUGIN_ROOT, "index.client.tsx")];
  const clientDir = path.join(PLUGIN_ROOT, "client");
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (/\.(ts|tsx)$/.test(entry.name)) {
        files.push(fullPath);
      }
    }
  };
  walk(clientDir);
  return files.sort();
}

/** 从 JSX 属性或对象字面量表达式中提取所有图标名字符串字面量（支持三元条件与逻辑回退表达式）。 */
function extractIconLiteralsFromExpr(expr: ts.Expression): string[] {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return [expr.text];
  }
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
    return extractIconLiteralsFromExpr(expr.expression);
  }
  if (ts.isConditionalExpression(expr)) {
    return [
      ...extractIconLiteralsFromExpr(expr.whenTrue),
      ...extractIconLiteralsFromExpr(expr.whenFalse),
    ];
  }
  if (ts.isBinaryExpression(expr)) {
    return [
      ...extractIconLiteralsFromExpr(expr.left),
      ...extractIconLiteralsFromExpr(expr.right),
    ];
  }
  return [];
}

/** 获取 JSX 元素标签名，用于区分 `<Icon name=...>` 与普通组件的 `name` 属性。 */
function getJsxTagName(attr: ts.JsxAttribute): string | null {
  const attrs = attr.parent;
  const opening = attrs.parent;
  if (ts.isJsxOpeningElement(opening) || ts.isJsxSelfClosingElement(opening)) {
    return ts.isIdentifier(opening.tagName) ? opening.tagName.text : opening.tagName.getText();
  }
  return null;
}

/** 利用 TypeScript AST 扫描客户端源码中的所有图标字符串字面量传参。 */
function scanClientIconOccurrences(): IconOccurrence[] {
  const occurrences: IconOccurrence[] = [];

  for (const filePath of collectClientFiles()) {
    const relFile = path.relative(PLUGIN_ROOT, filePath);
    const sourceText = fs.readFileSync(filePath, "utf8");
    const scriptKind = filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKind);

    const record = (node: ts.Node, iconName: string, context: string) => {
      const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      occurrences.push({
        file: relFile,
        line: pos.line + 1,
        column: pos.character + 1,
        iconName,
        context,
      });
    };

    const visit = (node: ts.Node) => {
      // 1) 扫描 JSX 属性：`icon="..."` / `icon={...}`，以及 `<Icon name="..." />` / `<Icon name={...} />`
      if (ts.isJsxAttribute(node) && node.initializer) {
        const attrName = node.name.getText(sourceFile);
        const tagName = getJsxTagName(node);
        const isIconProp = attrName === "icon" || (attrName === "name" && tagName === "Icon");
        if (isIconProp) {
          if (ts.isStringLiteral(node.initializer)) {
            record(node.initializer, node.initializer.text, `<${tagName ?? "Component"} ${attrName}=... />`);
          } else if (ts.isJsxExpression(node.initializer) && node.initializer.expression) {
            for (const literal of extractIconLiteralsFromExpr(node.initializer.expression)) {
              record(
                node.initializer.expression,
                literal,
                `<${tagName ?? "Component"} ${attrName}={...} />`,
              );
            }
          }
        }
      }

      // 2) 扫描对象字面量中的 `icon: "..."` 或 `icon: cond ? "..." : "..."`（覆盖 addSettingsScreen/addCommandCenterItem/addWorkspacePanel/addHeaderButton）
      if (ts.isPropertyAssignment(node)) {
        const propName = ts.isIdentifier(node.name)
          ? node.name.text
          : ts.isStringLiteral(node.name)
            ? node.name.text
            : "";
        if (propName === "icon") {
          for (const literal of extractIconLiteralsFromExpr(node.initializer)) {
            record(node.initializer, literal, "object property `icon:`");
          }
        }
      }

      // 3) 扫描图标常量映射表（如 `const GROUP_ICON_BY_KEY = { ... }`）中的全部字符串值
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        /ICON/i.test(node.name.text) &&
        node.initializer
      ) {
        const unwrapped =
          ts.isAsExpression(node.initializer) || ts.isSatisfiesExpression(node.initializer)
            ? node.initializer.expression
            : node.initializer;
        if (ts.isObjectLiteralExpression(unwrapped)) {
          for (const prop of unwrapped.properties) {
            if (ts.isPropertyAssignment(prop)) {
              for (const literal of extractIconLiteralsFromExpr(prop.initializer)) {
                record(prop.initializer, literal, `icon map \`${node.name.text}\``);
              }
            }
          }
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
  }

  return occurrences;
}

/**
 * 若本机安装有 Paseo.app，则从其 Web bundle 提取真实 `lucide-react-native` 导出图标名集合用于实时交叉校验；
 * 若无桌面包（如 CI 环境）则返回 null，避免环境耦合导致单测失败。
 */
function loadLocalPaseoBundleLucideIcons(): Set<string> | null {
  if (!fs.existsSync(PASEO_WEB_BUNDLE_DIR)) {
    return null;
  }
  const bundleFiles = fs
    .readdirSync(PASEO_WEB_BUNDLE_DIR)
    .filter((name) => /^index-.*\.js$/.test(name))
    .map((name) => path.join(PASEO_WEB_BUNDLE_DIR, name));

  for (const bundlePath of bundleFiles) {
    const content = fs.readFileSync(bundlePath, "utf8");
    // 兼容新版 Paseo bundle（LUCIDE_BASE_NAMES 空格分隔常量字符串）
    const baseNamesIdx = content.indexOf("AArrowDown AArrowUp");
    if (baseNamesIdx !== -1) {
      const quoteEnd = content.indexOf('"', baseNamesIdx);
      if (quoteEnd > baseNamesIdx) {
        const icons = new Set(
          content
            .slice(baseNamesIdx, quoteEnd)
            .split(" ")
            .filter((n) => n && n !== "Icon" && n !== "createLucideIcon"),
        );
        if (icons.size > 0) return icons;
      }
    }
    const marker = content.indexOf('Object.defineProperty(f,"AArrowUp"');
    if (marker === -1) continue;
    const modStart = content.lastIndexOf("__d(function(", marker);
    const modEnd = content.indexOf("]);", marker);
    if (modStart === -1 || modEnd === -1) continue;
    const modSource = content.slice(modStart, modEnd);
    const icons = new Set<string>();
    const re = /Object\.defineProperty\(f,"([^"]+)"/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(modSource)) !== null) {
      const name = match[1];
      if (name && name !== "__esModule" && name !== "Icon" && name !== "createLucideIcon") {
        icons.add(name);
      }
    }
    if (icons.size > 0) {
      return icons;
    }
  }
  return null;
}

test("客户端全量图标必须为 PascalCase 且命中 Paseo 0.18.1 Lucide 白名单", () => {
  const occurrences = scanClientIconOccurrences();
  assert.ok(
    occurrences.length >= 30,
    `预期至少扫描到 30 处客户端图标传参，实际仅扫描到 ${occurrences.length} 处`,
  );

  // 1. 禁止任何 kebab-case、空字符串或非 PascalCase 图标名
  const nonPascal = occurrences.filter((item) => !/^[A-Z][A-Za-z0-9]*$/.test(item.iconName));
  assert.deepEqual(
    nonPascal,
    [],
    `发现非 PascalCase 图标名：\n${nonPascal
      .map((i) => `- ${i.file}:${i.line}:${i.column} "${i.iconName}" (${i.context})`)
      .join("\n")}`,
  );

  // 2. 禁止 Paseo parsePluginIcon 显式排除的工具导出名
  const forbiddenNames = occurrences.filter(
    (item) => item.iconName === "Icon" || item.iconName === "createLucideIcon",
  );
  assert.deepEqual(forbiddenNames, [], "不得使用 Icon/createLucideIcon 非图标导出名");

  // 3. 逐一核对实证确认的 Paseo 0.18.1 白名单
  const notInWhitelist = occurrences.filter(
    (item) => !VERIFIED_PASEO_0_18_1_LUCIDE_ICONS.has(item.iconName),
  );
  assert.deepEqual(
    notInWhitelist,
    [],
    `发现未在 Paseo 0.18.1 实证白名单中的图标名：\n${notInWhitelist
      .map((i) => `- ${i.file}:${i.line}:${i.column} "${i.iconName}" (${i.context})`)
      .join("\n")}`,
  );

  // 4. 若本机存在 Paseo.app 桌面端 bundle，同步对照宿主实际导出的 Lucide 图标集
  const liveHostIcons = loadLocalPaseoBundleLucideIcons();
  if (liveHostIcons) {
    const missingInLiveHost = occurrences.filter((item) => !liveHostIcons.has(item.iconName));
    assert.deepEqual(
      missingInLiveHost,
      [],
      `本机 Paseo.app 真实 Lucide 模块缺失以下图标：\n${missingInLiveHost
        .map((i) => `- ${i.file}:${i.line}:${i.column} "${i.iconName}"`)
        .join("\n")}`,
    );
  }
});
