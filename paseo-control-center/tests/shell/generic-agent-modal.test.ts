import assert from "node:assert/strict"; // 使用严格断言校验通用 Agent 弹窗与 B2b 全量静态红线守卫
import { readFile } from "node:fs/promises"; // 读取源码文件执行静态红线与既有 testID 守卫
import { registerHooks } from "node:module"; // 仅在 Node 无 RN 环境桩化 react-native 与 Paseo UI 以便加载 GenericAgentModal 辅助函数
import path from "node:path"; // 构造绝对路径
import test from "node:test"; // 使用 Node 原生测试运行器
import { fileURLToPath } from "node:url"; // 解析当前测试目录
import { DEFAULT_GATEWAY_PORT } from "../../shared/constants"; // 引入冻结默认网关端口常量（3460）
import { DEFAULT_REGISTERED_MCP_AGENTS } from "../../server/modules/mcp/types"; // 引入服务端已注册受管 MCP 端点白名单
import {
  PCC_LOCAL_TOKEN_PLACEHOLDER,
  generateGenericAgentSnippet,
} from "../../client/shell/smart-paste-parsers"; // 引入脱敏片段生成器

// 改动原因：新增 B2b 通用 Agent 接入弹窗单测与全量静态红线守卫；业务背景：验证 5 预设×3 协议脱敏输出、零硬编码 hex、零裸 react-native TextInput、全部新增 Modal.Content 显式 scrollable={false}、零明文密钥与既有 E2E testID 零破坏；影响范围：tests/shell/generic-agent-modal.test.ts

const RN_STUB_DATA_URL = `data:text/javascript,${encodeURIComponent(
  [
    'export const View = "View";',
    'export const Text = "Text";',
    'export const Pressable = "Pressable";',
    'export const ScrollView = "ScrollView";',
    "export const StyleSheet = { create: (styles) => styles };",
  ].join("\n"),
)}`;

const PASEO_UI_STUB_DATA_URL = `data:text/javascript,${encodeURIComponent(
  [
    'export const Icon = "Icon";',
    'export const TextInput = "TextInput";',
    "export const Modal = Object.assign(() => null, { Content: () => null });",
    "export const useToast = () => ({ show: () => {}, error: () => {} });",
  ].join("\n"),
)}`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react-native") {
      return { shortCircuit: true, url: RN_STUB_DATA_URL };
    }
    if (specifier === "@getpaseo/plugin/client/ui") {
      return { shortCircuit: true, url: PASEO_UI_STUB_DATA_URL };
    }
    return nextResolve(specifier, context);
  },
});

const genericModalModule = await import("../../client/tabs/takeover/GenericAgentModal");

const {
  DEFAULT_GENERIC_AGENT_PORT,
  DEFAULT_GENERIC_MCP_AGENT,
  GENERIC_AGENT_PRESET_OPTIONS,
  GENERIC_AGENT_PROTOCOL_OPTIONS,
  REGISTERED_GENERIC_MCP_AGENTS,
  resolveGenericGatewayBaseUrl,
  resolveGenericMcpEndpointUrl,
} = genericModalModule;

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(TEST_DIR, "../..");

test("B2b-GenericAgent/1 · 5 预设 × 3 协议端口推导与脱敏片段严格使用 ${PCC_LOCAL_TOKEN}", () => {
  assert.deepEqual(
    GENERIC_AGENT_PRESET_OPTIONS.map((p) => p.id),
    ["cursor", "windsurf", "cline", "zed", "custom"],
  );
  assert.deepEqual(
    GENERIC_AGENT_PROTOCOL_OPTIONS.map((p) => p.id),
    ["openai", "anthropic", "gemini"],
  );

  // P1-1 回归：默认端口必须严格对齐 shared/constants.ts DEFAULT_GATEWAY_PORT (3460)
  assert.equal(DEFAULT_GENERIC_AGENT_PORT, DEFAULT_GATEWAY_PORT);
  assert.equal(DEFAULT_GENERIC_AGENT_PORT, 3460);

  // 本地端口推导优先级与 3 种协议真实路由对齐：openai 拼 /v1，anthropic/gemini 保持根路径（对齐 gateway.ts）
  assert.equal(resolveGenericGatewayBaseUrl(4321, 3460, "openai"), "http://127.0.0.1:4321/v1");
  assert.equal(resolveGenericGatewayBaseUrl(4321, 3460, "anthropic"), "http://127.0.0.1:4321");
  assert.equal(resolveGenericGatewayBaseUrl(4321, 3460, "gemini"), "http://127.0.0.1:4321");
  assert.equal(resolveGenericGatewayBaseUrl(null, 4200, "openai"), "http://127.0.0.1:4200/v1");
  assert.equal(resolveGenericGatewayBaseUrl(null, 4200, "anthropic"), "http://127.0.0.1:4200");
  assert.equal(resolveGenericGatewayBaseUrl(null, 4200, "gemini"), "http://127.0.0.1:4200");
  assert.equal(resolveGenericGatewayBaseUrl(null, null, "openai"), `http://127.0.0.1:${DEFAULT_GATEWAY_PORT}/v1`);
  assert.equal(resolveGenericGatewayBaseUrl(null, null, "anthropic"), `http://127.0.0.1:${DEFAULT_GATEWAY_PORT}`);
  assert.equal(resolveGenericGatewayBaseUrl(null, null, "gemini"), `http://127.0.0.1:${DEFAULT_GATEWAY_PORT}`);

  // P1-1 回归：默认 MCP 端点严格落在 EndpointAuthorizer 已注册 5 端点集合 ["agy","codex","claude","pi","opencode"] 内，绝不产出 404 的 /mcp/cursor
  const registeredSet = new Set<string>(DEFAULT_REGISTERED_MCP_AGENTS);
  // Hermes 已注册但仅接受 /mcp/hermes/<服务>，不能生成无服务名的聚合地址。
  assert.ok(registeredSet.has("hermes"));
  assert.deepEqual([...REGISTERED_GENERIC_MCP_AGENTS].sort(), DEFAULT_REGISTERED_MCP_AGENTS.filter(id => id !== "hermes").sort());
  for (const agent of REGISTERED_GENERIC_MCP_AGENTS) {
    assert.equal(registeredSet.has(agent), true, `前端可选 MCP 端点 ${agent} 必须命中后端注册集`);
  }
  assert.equal(registeredSet.has(DEFAULT_GENERIC_MCP_AGENT), true);

  assert.equal(resolveGenericMcpEndpointUrl("none", "claude", 4321, 3460), undefined);
  assert.equal(resolveGenericMcpEndpointUrl("default", "claude", 4321, 3460), "http://127.0.0.1:4321/mcp/claude");
  assert.equal(resolveGenericMcpEndpointUrl("default", "codex", null, null), `http://127.0.0.1:${DEFAULT_GATEWAY_PORT}/mcp/codex`);
  // 强塞未注册名称时必须安全回落至已注册默认端点
  assert.equal(
    resolveGenericMcpEndpointUrl("default", "cursor" as unknown as "claude", 4321, 3460),
    `http://127.0.0.1:4321/mcp/${DEFAULT_GENERIC_MCP_AGENT}`,
  );
  assert.equal(
    resolveGenericMcpEndpointUrl("custom", "claude", 4321, 3460, "http://127.0.0.1:4321/mcp/codex"),
    "http://127.0.0.1:4321/mcp/codex",
  );

  // 组合校验：全部预设×协议生成合法脱敏片段，仅含 ${PCC_LOCAL_TOKEN} 且网关/MCP 均与服务端真实路由一致
  for (const preset of GENERIC_AGENT_PRESET_OPTIONS) {
    for (const protocol of GENERIC_AGENT_PROTOCOL_OPTIONS) {
      const gatewayUrl = resolveGenericGatewayBaseUrl(4321, 3460, protocol.id);
      const mcpUrl = resolveGenericMcpEndpointUrl("default", DEFAULT_GENERIC_MCP_AGENT, 4321, 3460);
      assert.ok(mcpUrl);
      const mcpAgentSegment = new URL(mcpUrl).pathname.replace(/^\/mcp\//, "");
      assert.equal(registeredSet.has(mcpAgentSegment), true);
      const snippet = generateGenericAgentSnippet({
        agentPreset: preset.id,
        protocol: protocol.id,
        gatewayBaseUrl: gatewayUrl,
        modelAlias: "coding-fast",
        mcpEndpointUrl: mcpUrl,
      });
      assert.equal(snippet.tokenPlaceholder, PCC_LOCAL_TOKEN_PLACEHOLDER);
      assert.equal(
        snippet.sanitizedGatewayBaseUrl,
        protocol.id === "openai" ? "http://127.0.0.1:4321/v1" : "http://127.0.0.1:4321",
      );
      assert.ok(snippet.envSnippet.includes("${PCC_LOCAL_TOKEN}"));
      assert.ok(snippet.jsonSnippet.includes("${PCC_LOCAL_TOKEN}"));
      assert.doesNotThrow(() => JSON.parse(snippet.jsonSnippet));
    }
  }
});

test("B2b-StaticGuard/2 · 全量新增 TSX/TS 零静态 hex、零裸 react-native TextInput、零 PCC_MODAL_BACKDROP_COLOR、显式 scrollable={false}、零明文密钥", async () => {
  const newFiles = [
    "client/tabs/hooks/hook-builder-helpers.ts",
    "client/tabs/hooks/HookGroupBuilderModal.tsx",
    "client/tabs/skills/skill-create-helpers.ts",
    "client/tabs/skills/SkillCreateModal.tsx",
    "client/tabs/takeover/GenericAgentModal.tsx",
  ];

  const newModalFiles = [
    "client/tabs/hooks/HookGroupBuilderModal.tsx",
    "client/tabs/skills/SkillCreateModal.tsx",
    "client/tabs/takeover/GenericAgentModal.tsx",
  ];

  const hexColorPattern = /#[0-9a-fA-F]{3,8}\b/g;
  const rnImportPattern = /import\s+[\s\S]*?from\s+["']react-native["']/g;
  const modalContentTagPattern = /<Modal\.Content\b([^>]*)>/g;

  for (const relPath of newFiles) {
    const source = await readFile(path.join(PLUGIN_ROOT, relPath), "utf8");

    // 1) 零硬编码静态 hex
    const hexMatches = source.match(hexColorPattern);
    assert.equal(
      hexMatches,
      null,
      `${relPath} 检测到硬编码静态 hex 颜色: ${JSON.stringify(hexMatches)}`,
    );

    // 2) 零裸 react-native TextInput 导入
    const rnImports = source.match(rnImportPattern) ?? [];
    for (const stmt of rnImports) {
      assert.equal(
        /\bTextInput\b/.test(stmt),
        false,
        `${relPath} 严禁导入裸 react-native TextInput: ${stmt}`,
      );
    }

    // 3) 零 PCC_MODAL_BACKDROP_COLOR 引用
    assert.equal(
      source.includes("PCC_MODAL_BACKDROP_COLOR"),
      false,
      `${relPath} 严禁引用已废弃常量 PCC_MODAL_BACKDROP_COLOR`,
    );
  }

  for (const relPath of newModalFiles) {
    const source = await readFile(path.join(PLUGIN_ROOT, relPath), "utf8");

    // 4) 所有新增弹窗必须从宿主 UI 套件导入 TextInput
    assert.ok(
      /import\s+\{[^}]*\bTextInput\b[^}]*\}\s+from\s+["']@getpaseo\/plugin\/client\/ui["']/.test(source),
      `${relPath} 必须从 @getpaseo/plugin/client/ui 导入 TextInput`,
    );

    // 5) 所有新增 <Modal.Content> 必须显式 scrollable={false}
    const modalContentMatches = [...source.matchAll(modalContentTagPattern)];
    assert.ok(modalContentMatches.length >= 1, `${relPath} 应包含 <Modal.Content scrollable={false}>`);
    for (const match of modalContentMatches) {
      const attrs = match[1] ?? "";
      assert.ok(
        /\bscrollable=\{false\}/.test(attrs),
        `${relPath} 中 <Modal.Content> 必须显式传入 scrollable={false}，实际: ${match[0]}`,
      );
    }
  }

  // 6) 通用 Agent 弹窗安全守卫：显式引用脱敏占位符且绝不硬编码明文密钥或读取真实网关密钥字段
  const genericSource = await readFile(
    path.join(PLUGIN_ROOT, "client/tabs/takeover/GenericAgentModal.tsx"),
    "utf8",
  );
  assert.ok(genericSource.includes("PCC_LOCAL_TOKEN_PLACEHOLDER"));
  assert.ok(genericSource.includes("绝不输出明文密钥"));
  assert.equal(/\bsk-[A-Za-z0-9_-]{8,}\b/.test(genericSource), false, "严禁包含任何硬编码 API Key 样本");
  assert.equal(genericSource.includes("gatewayTokenMasked"), false, "通用 Agent 弹窗不依赖或透传任何真实网关令牌字段");
});

test("B2b-StaticGuard/3 · HooksTab / SkillsTab / TakeoverTab 既有 E2E testID 零破坏且新增入口 testID 完整接线", async () => {
  const hooksSource = await readFile(path.join(PLUGIN_ROOT, "client/tabs/hooks/HooksTab.tsx"), "utf8");
  const hookCardSource = await readFile(path.join(PLUGIN_ROOT, "client/tabs/hooks/CliHookGroupCard.tsx"), "utf8");
  const skillsSource = await readFile(path.join(PLUGIN_ROOT, "client/tabs/skills/SkillsTab.tsx"), "utf8");
  const takeoverSource = await readFile(path.join(PLUGIN_ROOT, "client/tabs/takeover/TakeoverTab.tsx"), "utf8");

  // HooksTab：保留顶层面板、弹窗与新增入口按钮，并正确委托 CliHookGroupCard 渲染每组操作
  assert.ok(hooksSource.includes("CliHookGroupCard"), "HooksTab.tsx 必须挂载 CliHookGroupCard");
  const expectedHooksTabTestIds = [
    "pcc-tab-panel-hooks",
    "pcc-hook-create-group-btn",
    "pcc-hook-preview-modal",
    "pcc-hook-preview-confirm-btn",
    "pcc-hook-diff",
  ];
  for (const tid of expectedHooksTabTestIds) {
    assert.ok(hooksSource.includes(tid), `HooksTab.tsx 缺少关键 testID: ${tid}`);
  }
  const expectedHookCardTestIds = [
    "pcc-hook-group-${group.groupId}",
    "pcc-hook-owner-badge-${group.groupId}",
    "pcc-hook-lock-badge-${group.groupId}",
    "pcc-hook-edit-btn-${group.groupId}",
    "pcc-hook-delete-btn-${group.groupId}",
    "pcc-hook-mode-structured-${group.groupId}",
    "pcc-hook-mode-json-${group.groupId}",
    "pcc-hook-save-btn-${group.groupId}",
  ];
  for (const tid of expectedHookCardTestIds) {
    assert.ok(hookCardSource.includes(tid), `CliHookGroupCard.tsx 缺少关键 testID: ${tid}`);
  }

  // SkillsTab：保留所有既有关键 testID + 新增入口按钮
  const expectedSkillsTestIds = [
    "pcc-tab-panel-skills",
    "pcc-skill-create-btn",
    "pcc-skills-search-input",
    "pcc-skills-filter-${opt.id}",
    "pcc-skill-row-${skill.slug}",
    "pcc-skill-expand-btn-${skill.slug}",
    "pcc-skill-matrix-${skill.slug}",
    "pcc-skill-edit-${skill.slug}",
    "pcc-skill-enable-${skill.slug}-${targetId}",
    "pcc-skill-disable-${skill.slug}-${targetId}",
    "pcc-skill-repair-${skill.slug}-${targetId}",
    "pcc-skill-conflict-${skill.slug}-${targetId}",
  ];
  for (const tid of expectedSkillsTestIds) {
    assert.ok(skillsSource.includes(tid), `SkillsTab.tsx 缺少关键 testID: ${tid}`);
  }

  // TakeoverTab：保留所有既有关键 testID + 新增入口按钮
  const expectedTakeoverTestIds = [
    "pcc-takeover-tab",
    "pcc-generic-agent-btn",
    "pcc-restore-result",
    "pcc-target-row-${target.targetId}",
    "pcc-target-status-${target.targetId}",
    "pcc-preview-btn-${target.targetId}",
    "pcc-restore-btn-${target.targetId}",
  ];
  for (const tid of expectedTakeoverTestIds) {
    assert.ok(takeoverSource.includes(tid), `TakeoverTab.tsx 缺少关键 testID: ${tid}`);
  }
});
