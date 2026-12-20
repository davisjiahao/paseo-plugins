import assert from "node:assert/strict"; // 使用严格断言校验 Skill 模板新建脚手架辅助函数
import { registerHooks } from "node:module"; // 桩化 react-native 与 Paseo 客户端 UI 以便挂载验证真实 SkillCreateModal
import test from "node:test"; // 使用 Node 原生测试运行器
import React from "react"; // 引入真实 React 实例驱动 SkillCreateModal 重渲染与开窗跃迁回归测试
import {
  CREATE_SKILL_SLUG_REGEX,
  SKILL_CREATE_LINK_TARGETS,
  SKILL_CREATE_TEMPLATES,
  getSelectableSkillLinkTargetIds,
  renderSkillPreviewMarkdown,
  sanitizeSkillLinkTargets,
  suggestSkillSlug,
  validateSkillDescriptionInput,
  validateSkillNameInput,
  validateSkillSlugInput,
} from "../../client/tabs/skills/skill-create-helpers"; // 引入 Skill 模板、slug 校验与 AGY 只读策略函数

// 改动原因：新增 B2b Skill 模板新建脚手架单测；业务背景：覆盖 3 套模板、slug 规范化与边界校验（路径穿越/大写/超长/非法前缀拦截）、Markdown front matter 预览、AGY 只读不可勾选红线及开窗跃迁重置守卫回归（P0-1）；影响范围：tests/skills/skill-create.test.ts

const RN_STUB_DATA_URL = `data:text/javascript,${encodeURIComponent(
  [
    'export const View = "View";',
    'export const Text = "Text";',
    'export const Pressable = "Pressable";',
    'export const ScrollView = "ScrollView";',
    "export const StyleSheet = { create: (styles) => styles };",
  ].join("\n"),
)}`;

const PASEO_CLIENT_STUB_DATA_URL = `data:text/javascript,${encodeURIComponent(
  "export const useRpc = () => async () => ({ ok: true, skillId: 'demo', path: '/tmp/SKILL.md', linkResults: [] });",
)}`;

const PASEO_UI_STUB_DATA_URL = `data:text/javascript,${encodeURIComponent(
  [
    'export const Icon = "Icon";',
    'export const TextInput = "TextInput";',
    "export const Modal = Object.assign(({ children }) => children ?? null, { Content: ({ children }) => children ?? null });",
    "export const useToast = () => ({ show: () => {}, error: () => {} });",
  ].join("\n"),
)}`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react-native") {
      return { shortCircuit: true, url: RN_STUB_DATA_URL };
    }
    if (specifier === "@getpaseo/plugin/client") {
      return { shortCircuit: true, url: PASEO_CLIENT_STUB_DATA_URL };
    }
    if (specifier === "@getpaseo/plugin/client/ui") {
      return { shortCircuit: true, url: PASEO_UI_STUB_DATA_URL };
    }
    return nextResolve(specifier, context);
  },
});

const { SkillCreateModal } = await import("../../client/tabs/skills/SkillCreateModal");

test("B2b-Skills/1 · 3 套模板完整且 AGY 严格只读不可勾选", () => {
  assert.deepEqual(
    SKILL_CREATE_TEMPLATES.map((t) => t.id),
    ["workflow", "runbook", "tooling"],
  );
  for (const tpl of SKILL_CREATE_TEMPLATES) {
    assert.ok(tpl.defaultName.trim().length > 0);
    assert.ok(tpl.defaultDescription.trim().length > 0);
    assert.ok(tpl.defaultBody.trim().length > 0);
  }

  // AGY 必须显式标只读且不可勾选
  const agyOption = SKILL_CREATE_LINK_TARGETS.find((t) => t.targetId === "agy");
  assert.ok(agyOption);
  assert.equal(agyOption.readonly, true);
  assert.equal(agyOption.selectable, false);
  assert.ok(agyOption.readonlyReason && agyOption.readonlyReason.includes("AGY"));

  // 可勾选列表严格排除 agy
  const selectable = getSelectableSkillLinkTargetIds();
  assert.equal(selectable.includes("agy"), false);
  assert.deepEqual(selectable, ["codex", "claude", "pi", "opencode"]);

  // sanitizeSkillLinkTargets 自动剥离 agy 并去重保序
  assert.deepEqual(
    sanitizeSkillLinkTargets(["agy", "claude", "codex", "claude", "agy"]),
    ["claude", "codex"],
  );
});

test("B2b-Skills/2 · suggestSkillSlug 与 validateSkillSlugInput 严格对齐后端白名单并阻断穿越/大写/超长", () => {
  // 1) suggestSkillSlug 规范化
  assert.equal(suggestSkillSlug("Release Guardrail v2"), "release-guardrail-v2");
  assert.equal(suggestSkillSlug("  ---My_Tool!!  "), "my_tool");
  assert.equal(suggestSkillSlug("a".repeat(80)).length, 64);
  assert.equal(suggestSkillSlug("纯中文名称"), "");

  // 2) 合法边界 slug
  for (const validSlug of ["a", "skill-1", "my_skill_02", "a".repeat(64)]) {
    assert.equal(CREATE_SKILL_SLUG_REGEX.test(validSlug), true);
    const res = validateSkillSlugInput(validSlug);
    assert.equal(res.status, "valid", `${validSlug} 应校验通过`);
  }

  // 3) 非法 slug：空串、路径穿越、斜杠、大写、隐藏点名、空格、65 字符超长
  const invalidCases: Array<{ slug: string; expectKeyword: string }> = [
    { slug: "", expectKeyword: "请输入" },
    { slug: "../escape", expectKeyword: "路径穿越" },
    { slug: "../../etc/passwd", expectKeyword: "路径穿越" },
    { slug: "a/b", expectKeyword: "路径" },
    { slug: "a\\b", expectKeyword: "路径" },
    { slug: "MySkill", expectKeyword: "大写" },
    { slug: ".hidden", expectKeyword: "小写字母" },
    { slug: "-dash-start", expectKeyword: "小写字母" },
    { slug: "bad space", expectKeyword: "仅允许" },
    { slug: " leading", expectKeyword: "空格" },
    { slug: "a".repeat(65), expectKeyword: "64" },
  ];
  for (const tc of invalidCases) {
    const res = validateSkillSlugInput(tc.slug);
    assert.equal(res.status, "error", `必须拦截非法 slug: ${tc.slug}`);
    assert.ok(
      res.message && res.message.includes(tc.expectKeyword),
      `slug "${tc.slug}" 错误提示应含 "${tc.expectKeyword}"，实际: ${res.message}`,
    );
  }
});

test("B2b-Skills/3 · name/description 校验与 renderSkillPreviewMarkdown 安全转义 YAML front matter", () => {
  assert.equal(validateSkillNameInput("").status, "error");
  assert.equal(validateSkillNameInput("---").status, "error");
  assert.equal(validateSkillNameInput("line1\nline2").status, "error");
  assert.equal(validateSkillNameInput("发布检查清单").status, "valid");

  assert.equal(validateSkillDescriptionInput("").status, "error");
  assert.equal(validateSkillDescriptionInput("hello\n---\nworld").status, "error");
  assert.equal(validateSkillDescriptionInput("用于发布前只读检查").status, "valid");

  const rendered = renderSkillPreviewMarkdown({
    name: "发布: 安全核验",
    description: "包含冒号: 与 \"引号\" 的简介",
    body: "# 步骤\n\n1. 执行检查",
  });
  assert.ok(rendered.startsWith("---\n"));
  assert.ok(rendered.includes('name: "发布: 安全核验"'));
  assert.ok(rendered.includes('description: "包含冒号: 与 \\"引号\\" 的简介"'));
  assert.ok(rendered.includes("# 步骤\n\n1. 执行检查"));
});

test("B2b-Skills/4 · SkillCreateModal 开窗跃迁重置守卫（P0-1）：连续输入/套用模板/切换预览绝不清空草稿，关窗重开才重置", () => {
  const reactInternals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  assert.ok(reactInternals, "React 19 内部 Hook 分发槽必须存在");

  const slots: unknown[] = [];
  let cursor = 0;
  let pendingEffects: Array<() => void> = [];

  const depsEqual = (prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean => {
    if (!prev || !next || prev.length !== next.length) return false;
    return prev.every((item, idx) => Object.is(item, next[idx]));
  };

  const dispatcher = {
    useState<T>(initial: T | (() => T)) {
      const idx = cursor++;
      if (!(idx in slots)) {
        slots[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        slots[idx] = typeof next === "function" ? (next as (prev: T) => T)(slots[idx] as T) : next;
      };
      return [slots[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const idx = cursor++;
      if (!(idx in slots)) {
        slots[idx] = { current: initial };
      }
      return slots[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) {
      const idx = cursor++;
      const prev = slots[idx] as { fn: T; deps?: readonly unknown[] } | undefined;
      if (!prev || !depsEqual(prev.deps, deps)) {
        slots[idx] = { fn, deps };
      }
      return (slots[idx] as { fn: T }).fn;
    },
    useMemo<T>(factory: () => T, deps?: readonly unknown[]) {
      const idx = cursor++;
      const prev = slots[idx] as { value: T; deps?: readonly unknown[] } | undefined;
      if (!prev || !depsEqual(prev.deps, deps)) {
        slots[idx] = { value: factory(), deps };
      }
      return (slots[idx] as { value: T }).value;
    },
    useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
      const idx = cursor++;
      const prev = slots[idx] as { deps?: readonly unknown[] } | undefined;
      if (!prev || deps === undefined || !depsEqual(prev.deps, deps)) {
        slots[idx] = { deps };
        pendingEffects.push(() => {
          effect();
        });
      }
    },
  };

  const mockTheme = {
    colors: {
      surface0: "surface0",
      surface1: "surface1",
      surface2: "surface2",
      border: "border",
      foreground: "foreground",
      foregroundMuted: "foregroundMuted",
      accent: "accent",
      accentForeground: "accentForeground",
      statusSuccess: "statusSuccess",
      statusWarning: "statusWarning",
      statusDanger: "statusDanger",
    },
  } as Parameters<typeof SkillCreateModal>[0]["theme"];

  const renderModal = (open: boolean) => {
    const prevH = reactInternals.H;
    cursor = 0;
    pendingEffects = [];
    reactInternals.H = dispatcher;
    let tree: unknown;
    try {
      tree = SkillCreateModal({
        open,
        theme: mockTheme,
        onCreated: () => {},
        onClose: () => {},
      });
    } finally {
      reactInternals.H = prevH;
    }
    const effects = pendingEffects;
    pendingEffects = [];
    for (const run of effects) {
      run();
    }
    return tree;
  };

  const findByTestId = (node: unknown, testID: string): Record<string, unknown> | null => {
    if (!node || typeof node !== "object") return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = findByTestId(item, testID);
        if (found) return found;
      }
      return null;
    }
    const el = node as { props?: Record<string, unknown> };
    if (el.props?.testID === testID) return el.props;
    if (el.props && "children" in el.props) {
      return findByTestId(el.props.children, testID);
    }
    return null;
  };

  // 1) 初始关闭 -> 打开跃迁：执行一次干净初始化
  renderModal(false);
  let tree = renderModal(true);
  tree = renderModal(true);

  const nameInput1 = findByTestId(tree, "pcc-skill-create-name-input");
  const slugInput1 = findByTestId(tree, "pcc-skill-create-slug-input");
  const descInput1 = findByTestId(tree, "pcc-skill-create-desc-input");
  assert.ok(nameInput1 && slugInput1 && descInput1);
  assert.equal(nameInput1.value, "");
  assert.equal(slugInput1.value, "");

  // 2) 连续键入字符并触发多次重渲染：草稿必须 100% 保留，绝不被二次重置清空
  (nameInput1.onChangeText as (v: string) => void)("Release Checklist");
  tree = renderModal(true);
  const slugInput2 = findByTestId(tree, "pcc-skill-create-slug-input")!;
  const descInput2 = findByTestId(tree, "pcc-skill-create-desc-input")!;
  assert.equal(findByTestId(tree, "pcc-skill-create-name-input")?.value, "Release Checklist");
  assert.equal(slugInput2.value, "release-checklist");

  (descInput2.onChangeText as (v: string) => void)("发版前安全检查");
  tree = renderModal(true);
  // 切换至 Markdown 预览再重渲染，确认草稿仍然完整
  const previewTab = findByTestId(tree, "pcc-skill-create-body-mode-preview")!;
  (previewTab.onPress as () => void)();
  tree = renderModal(true);
  tree = renderModal(true);
  assert.equal(findByTestId(tree, "pcc-skill-create-name-input")?.value, "Release Checklist");
  assert.equal(findByTestId(tree, "pcc-skill-create-slug-input")?.value, "release-checklist");
  assert.equal(findByTestId(tree, "pcc-skill-create-desc-input")?.value, "发版前安全检查");
  assert.ok(findByTestId(tree, "pcc-skill-create-markdown-preview"), "预览模式应保持激活而非被重置回 edit");

  // 3) 仅在关闭 (false) 后再次打开 (true) 跃迁时才清空旧草稿
  renderModal(false);
  renderModal(true);
  tree = renderModal(true);
  assert.equal(findByTestId(tree, "pcc-skill-create-name-input")?.value, "");
  assert.equal(findByTestId(tree, "pcc-skill-create-slug-input")?.value, "");
  assert.equal(findByTestId(tree, "pcc-skill-create-desc-input")?.value, "");
});
