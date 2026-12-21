import assert from "node:assert/strict"; // 使用严格断言校验 P4-B 调试台前端纯逻辑与源码静态守卫
import fs from "node:fs"; // 读取 client 源码执行静态门禁核对
import path from "node:path"; // 构造跨平台路径
import test from "node:test"; // 使用 Node 内置测试运行器
import type { McpToolSchemaView } from "../../shared/rpc"; // 引入 MCP 工具 Schema 类型
import {
  BRIDGE_PLAYGROUND_PRESETS,
  BRIDGE_PROTOCOL_OPTIONS,
  buildBridgePresetPayload,
  buildBridgeResultSummary,
  classifyBridgeDebugError,
  createMonotonicOpGuard,
  formatBridgeFailureMessage,
  formatBridgeOutputJson,
  formatBridgePresetJson,
  formatBridgeSkippedReason,
  parseBridgePayloadJson,
  parseDebugTimeoutSecToMs,
  resolveBridgePlaygroundOpenTransition,
  resolveInitialPlaygroundGroupId,
  type DebugBridgeSuccess,
} from "../../client/tabs/providers/bridge-playground-helpers"; // 引入协议调试纯函数
import {
  buildBestEffortMcpArgsJsonFromForm,
  buildInitialMcpFormValues,
  buildMcpArgsFromForm,
  canTestMcpServer,
  classifyMcpTesterError,
  createMonotonicMcpOpGuard,
  extractMcpSchemaFields,
  filterMcpToolSchemas,
  formatMcpCallResultDisplay,
  hydrateMcpFormFromJson,
  parseMcpRawArgsJson,
  parseMcpTimeoutSecToMs,
  serializeMcpArgsToJson,
} from "../../client/tabs/mcp/mcp-tool-tester-helpers"; // 引入 MCP 工具试调纯函数
import { MCP_STATUS_LABELS } from "../../client/shell/tokens"; // 核对既有五态标签向后兼容
import {
  computeMcpServerFilterCounts,
  filterAndSortMcpServers,
  getMcpServerDisplayStatusBadge,
  getMcpServerStatusBadge,
  isMcpServerColdStandby,
  isMcpServerIssue,
} from "../../client/tabs/mcp/mcp-tab-helpers"; // 引入冷启动待连接判定与筛选排序纯函数
import type { McpServerItemView } from "../../client/tabs/mcp/mcp-tab-state"; // 引入 MCP 服务视图类型

// 改动原因：P4-B 补充内置调试台前端单测（协议调试 6 模板 × 4 协议、Dry-Run/Live 状态映射、单调 opId 防晚回包、MCP inputSchema 表单/JSON 转换校验与脱敏截断映射，以及 5-Tab/零静态 hex/单滚/零裸 TextInput 静态守卫）；影响范围：tests/shell/

const CLIENT_ROOT = path.resolve(import.meta.dirname, "../../client");

test("P4-B/1 · 协议调试 6 套模板 × 4 种入站协议均生成严格合法 JSON 与正确协议结构", () => {
  assert.equal(BRIDGE_PLAYGROUND_PRESETS.length, 6);
  assert.equal(BRIDGE_PROTOCOL_OPTIONS.length, 4);

  for (const preset of BRIDGE_PLAYGROUND_PRESETS) {
    for (const proto of BRIDGE_PROTOCOL_OPTIONS) {
      const jsonStr = formatBridgePresetJson(preset.id, proto.value, "group/smart");
      const parsed = parseBridgePayloadJson(jsonStr);
      assert.equal(
        parsed.ok,
        true,
        `模板 ${preset.id} × 协议 ${proto.value} 必须生成合法 JSON 对象`,
      );
      if (!parsed.ok) continue;

      const obj = buildBridgePresetPayload(preset.id, proto.value, "group/smart");
      assert.deepEqual(parsed.payload, obj);

      // 校验各协议核心载荷形态
      if (proto.value === "openai_chat") {
        assert.equal(obj.model, "group/smart");
        assert.ok(Array.isArray(obj.messages), "openai_chat 必须含 messages 数组");
      } else if (proto.value === "openai_responses") {
        assert.equal(obj.model, "group/smart");
        assert.ok(Array.isArray(obj.input), "openai_responses 必须含 input 数组");
      } else if (proto.value === "anthropic_messages") {
        assert.equal(obj.model, "group/smart");
        assert.ok(Array.isArray(obj.messages), "anthropic_messages 必须含 messages 数组");
        assert.equal(typeof obj.max_tokens, "number");
      } else {
        assert.ok(Array.isArray(obj.contents), "gemini 必须含 contents 数组");
      }

      // 校验各模板特性字段
      if (preset.id === "streaming_chat") {
        assert.equal(obj.stream, true, `${proto.value} 流式模板应显式开启 stream: true`);
      } else if (preset.id === "tool_calls") {
        assert.ok(Array.isArray(obj.tools), `${proto.value} Tool Calls 模板应含 tools`);
      } else if (preset.id === "multimodal_image") {
        assert.match(jsonStr, /iVBORw0KGgo/, `${proto.value} 多模态模板应含 1x1 PNG base64`);
      } else if (preset.id === "json_schema") {
        assert.match(jsonStr, /"city"/, `${proto.value} JSON Schema 模板应含 schema 字段定义`);
      } else if (preset.id === "redaction_test") {
        assert.match(jsonStr, /sk-test-redaction-sample/, `${proto.value} 脱敏模板应含合成测试占位令牌`);
      }
    }
  }

  // 非法 JSON 与非对象根节点必须被明确拦截
  assert.equal(parseBridgePayloadJson("").ok, false);
  assert.equal(parseBridgePayloadJson("{bad json").ok, false);
  assert.equal(parseBridgePayloadJson("[1, 2, 3]").ok, false);
  assert.equal(parseBridgePayloadJson('"just a string"').ok, false);

  // 超时秒数校验（1..60 整数，留空回退 30s）
  assert.deepEqual(parseDebugTimeoutSecToMs(""), { ok: true, timeoutMs: 30_000 });
  assert.deepEqual(parseDebugTimeoutSecToMs("15"), { ok: true, timeoutMs: 15_000 });
  assert.equal(parseDebugTimeoutSecToMs("0").ok, false);
  assert.equal(parseDebugTimeoutSecToMs("61").ok, false);
  assert.equal(parseDebugTimeoutSecToMs("3.5").ok, false);
  assert.equal(parseDebugTimeoutSecToMs("abc").ok, false);
});

test("P4-B/2 · 协议调试 Dry-Run / Live 状态映射、单调 runOpId 防晚回包与老服务端降级", () => {
  // 1. 单调 runOpId 守卫：后发请求或关闭作废后，早发晚回包必须被忽略
  const guard = createMonotonicOpGuard();
  const op1 = guard.begin();
  assert.equal(guard.isCurrent(op1), true);
  const op2 = guard.begin();
  assert.equal(guard.isCurrent(op1), false, "晚回包 op1 必须被新请求 op2 淘汰");
  assert.equal(guard.isCurrent(op2), true);
  guard.invalidate();
  assert.equal(guard.isCurrent(op2), false, "弹窗关闭/卸载作废后在途请求不得写回状态");

  // 2. 初始路由组预选优先级：指定 groupId > 首个启用组 > 首组
  const groups = [
    { groupId: "g-disabled", name: "Disabled", modelAlias: "alias/off", disabled: true, members: [] },
    { groupId: "g-active", name: "Active", modelAlias: "alias/on", disabled: false, members: [] },
  ];
  assert.equal(resolveInitialPlaygroundGroupId(groups, "g-disabled"), "g-disabled");
  assert.equal(resolveInitialPlaygroundGroupId(groups, null), "g-active");
  assert.equal(resolveInitialPlaygroundGroupId(groups, "missing"), "g-active");
  assert.equal(resolveInitialPlaygroundGroupId([], null), "");

  // 3. Dry-Run 正常预演 + 跳过原因与脱敏命中摘要
  const dryRunRes: DebugBridgeSuccess = {
    ok: true,
    mode: "dry_run",
    groupId: "g-active",
    modelAlias: "alias/on",
    inboundProtocol: "anthropic_messages",
    strategy: "weighted",
    blockedByRedaction: false,
    redaction: { mode: "redact", action: "redact", hits: 2 },
    canonicalIr: { messages: [] },
    outboundProtocol: "openai_chat",
    outboundModel: "gpt-4.1",
    selectedCandidate: {
      accountId: "a2",
      label: "OpenAI-2",
      protocol: "openai_chat",
      upstreamModel: "gpt-4.1",
    },
    skippedCandidates: [{ accountId: "a1", label: "TextOnly", reason: "vision_unsupported" }],
    outboundPayload: { model: "gpt-4.1" },
    truncated: false,
  };
  const drySummary = buildBridgeResultSummary(dryRunRes);
  assert.equal(drySummary.statusBadge.tone, "success");
  assert.match(drySummary.statusBadge.label, /Dry-Run/);
  assert.equal(drySummary.redactionBadge.tone, "warning");
  assert.match(drySummary.redactionBadge.label, /命中 2 处/);
  assert.equal(drySummary.protocolPairText, "Anthropic Messages → OpenAI Chat");
  assert.equal(drySummary.liveLatencyText, null);
  assert.equal(formatBridgeSkippedReason("vision_unsupported"), "成员不支持视觉输入");

  // 4. Dry-Run 脱敏 block 阻断与 validationError 结构化提示
  const blockedSummary = buildBridgeResultSummary({
    ...dryRunRes,
    blockedByRedaction: true,
    redaction: { mode: "block", action: "block", hits: 1 },
    canonicalIr: undefined,
    outboundPayload: undefined,
  });
  assert.equal(blockedSummary.statusBadge.tone, "danger");
  assert.match(blockedSummary.errorSummary ?? "", /脱敏阻断/);

  const validationSummary = buildBridgeResultSummary({
    ...dryRunRes,
    validationError: { code: "UNSUPPORTED_FILE_URI", message: "不支持 gs:// 协议" },
    outboundPayload: undefined,
  });
  assert.equal(validationSummary.statusBadge.tone, "warning");
  assert.match(validationSummary.errorSummary ?? "", /UNSUPPORTED_FILE_URI/);

  // 5. Live Run 完整指标（HTTP 200 / TTFT / 总耗时 / Failover / 缓存与推理 Token / truncated）
  const liveSummary = buildBridgeResultSummary({
    ...dryRunRes,
    mode: "live",
    statusCode: 200,
    ttftMs: 142.4,
    durationMs: 688.6,
    attempts: 2,
    failoverCount: 1,
    truncated: true,
    usage: {
      inputTokens: 120,
      outputTokens: 45,
      totalTokens: 165,
      cachedTokens: 64,
      cacheCreationTokens: 16,
      reasoningTokens: 21,
    },
    clientResponse: { id: "resp_1" },
  });
  assert.equal(liveSummary.statusBadge.tone, "success");
  assert.match(liveSummary.statusBadge.label, /HTTP 200/);
  assert.equal(liveSummary.liveLatencyText, "TTFT 142ms · 总耗时 689ms");
  assert.equal(liveSummary.liveFailoverText, "尝试 2 次 · Failover 1 次");
  assert.match(liveSummary.usageText ?? "", /缓存命中 64/);
  assert.match(liveSummary.usageText ?? "", /缓存写入 16/);
  assert.match(liveSummary.usageText ?? "", /推理 21/);
  assert.match(formatBridgeOutputJson(undefined, "空提示"), /空提示/);

  // 6. 老服务端不支持降级与服务端业务失败码中文翻译
  const unsupported = classifyBridgeDebugError(new Error("METHOD_NOT_FOUND: pcc.providers.debug_bridge"));
  assert.equal(unsupported.unsupported, true);
  assert.equal(unsupported.tone, "muted");
  assert.match(unsupported.message, /pcc\.providers\.debug_bridge/);

  const runtimeErr = classifyBridgeDebugError(new Error("ECONNRESET"));
  assert.equal(runtimeErr.unsupported, false);
  assert.equal(runtimeErr.tone, "danger");

  assert.match(formatBridgeFailureMessage({ ok: false, code: "GROUP_DISABLED", message: "disabled" }), /已停用/);
  assert.match(formatBridgeFailureMessage({ ok: false, code: "PAYLOAD_TOO_LARGE", message: "too large" }), /2MB/);
});

test("P4-B/3 · MCP 工具试调 inputSchema 字段提取、表单按类型转 JSON 校验、JSON 双向同步与结果映射", () => {
  const sampleTools: McpToolSchemaView[] = [
    {
      name: "search_docs",
      description: "按关键词检索知识库文档",
      inputSchema: {
        type: "object",
        properties: {
          optional_flag: { type: "boolean", description: "是否仅精确匹配" },
          query: { type: "string", description: "检索关键词" },
          limit: { type: "integer", default: 10 },
          threshold: { type: ["number", "null"] },
          mode: { type: "string", enum: ["fast", "deep"], default: "fast" },
          filters: { type: "object", description: "复杂筛选条件" },
        },
        required: ["query", "limit"],
      },
    },
    {
      name: "ping_health",
      description: "健康检查无参数工具",
      inputSchema: { type: "object", properties: {} },
    },
  ];

  // 1. 工具搜索筛选（按名称与中文描述均命中）
  assert.equal(filterMcpToolSchemas(sampleTools, "").length, 2);
  assert.deepEqual(
    filterMcpToolSchemas(sampleTools, "知识库").map((t) => t.name),
    ["search_docs"],
  );
  assert.deepEqual(
    filterMcpToolSchemas(sampleTools, "PING").map((t) => t.name),
    ["ping_health"],
  );

  // 2. inputSchema 字段提取：必填项置前，完整识别 6 种类型（含 nullable 数组类型与复杂 object）
  const fields = extractMcpSchemaFields(sampleTools[0]!.inputSchema);
  assert.deepEqual(
    fields.map((f) => `${f.name}:${f.kind}:${f.required ? "req" : "opt"}`),
    [
      "query:string:req",
      "limit:integer:req",
      "optional_flag:boolean:opt",
      "threshold:number:opt",
      "mode:enum:opt",
      "filters:json:opt",
    ],
  );

  // 3. 初始表单值保留 schema default
  const initialValues = buildInitialMcpFormValues(fields);
  assert.equal(initialValues.limit, "10");
  assert.equal(initialValues.mode, "fast");
  assert.equal(initialValues.query, "");

  // 4. 缺失必填字段被拦截
  const missingReq = buildMcpArgsFromForm(fields, initialValues);
  assert.equal(missingReq.ok, false);
  if (!missingReq.ok) {
    assert.ok(missingReq.fieldErrors.query);
    assert.match(missingReq.message, /query/);
  }

  // 5. 非法整数 / 非法数字 / 非法复杂 JSON 均拦截
  const badInt = buildMcpArgsFromForm(fields, { ...initialValues, query: "abc", limit: "2.5" });
  assert.equal(badInt.ok, false);
  if (!badInt.ok) {
    assert.match(badInt.fieldErrors.limit ?? "", /整数/);
  }

  const badNum = buildMcpArgsFromForm(fields, { ...initialValues, query: "abc", threshold: "not-num" });
  assert.equal(badNum.ok, false);
  if (!badNum.ok) {
    assert.match(badNum.fieldErrors.threshold ?? "", /有效数字/);
  }

  const badJson = buildMcpArgsFromForm(fields, { ...initialValues, query: "abc", filters: "{broken" });
  assert.equal(badJson.ok, false);
  if (!badJson.ok) {
    assert.match(badJson.fieldErrors.filters ?? "", /JSON 解析失败/);
  }

  // 6. 合法表单转换为强类型参数对象并支持 JSON 双向回填
  const validBuilt = buildMcpArgsFromForm(fields, {
    query: "paseo",
    limit: "25",
    optional_flag: "true",
    threshold: "0.85",
    mode: "deep",
    filters: '{"tag":"v4"}',
  });
  assert.equal(validBuilt.ok, true);
  if (!validBuilt.ok) return;
  assert.deepEqual(validBuilt.args, {
    query: "paseo",
    limit: 25,
    optional_flag: true,
    threshold: 0.85,
    mode: "deep",
    filters: { tag: "v4" },
  });

  const serialized = serializeMcpArgsToJson(validBuilt.args);
  assert.equal(parseMcpRawArgsJson(serialized).ok, true);
  assert.equal(parseMcpRawArgsJson("").ok, true);
  assert.equal(parseMcpRawArgsJson("[1,2]").ok, false);
  assert.equal(parseMcpRawArgsJson("{invalid").ok, false);

  const hydrated = hydrateMcpFormFromJson(fields, JSON.stringify({ ...validBuilt.args, extra_custom: 1 }));
  assert.equal(hydrated.ok, true);
  if (hydrated.ok) {
    assert.equal(hydrated.values.query, "paseo");
    assert.equal(hydrated.values.limit, "25");
    assert.equal(hydrated.values.optional_flag, "true");
    assert.deepEqual(hydrated.extraKeys, ["extra_custom"]);
  }

  // 7. 试调资格（停用/缺凭据硬阻断）、超时校验与单调 callOpId 守卫
  assert.equal(canTestMcpServer({ enabled: false, needsCredentials: false }).allowed, false);
  assert.equal(canTestMcpServer({ enabled: true, needsCredentials: true }).allowed, false);
  assert.equal(canTestMcpServer({ enabled: true, needsCredentials: false }).allowed, true);

  assert.deepEqual(parseMcpTimeoutSecToMs(""), { ok: true, timeoutMs: 30_000 });
  assert.equal(parseMcpTimeoutSecToMs("0").ok, false);
  assert.equal(parseMcpTimeoutSecToMs("61").ok, false);

  const callGuard = createMonotonicMcpOpGuard();
  const c1 = callGuard.begin();
  const c2 = callGuard.begin();
  assert.equal(callGuard.isCurrent(c1), false);
  assert.equal(callGuard.isCurrent(c2), true);
  callGuard.invalidate();
  assert.equal(callGuard.isCurrent(c2), false);

  // 8. 调用结果展示映射（成功 / isError / 超时 / 64KB 截断 / 老服务端降级）
  const okDisplay = formatMcpCallResultDisplay({
    ok: true,
    durationMs: 84.3,
    isError: false,
    content: [{ type: "text", text: "脱敏结果 [REDACTED]" }],
    rawText: "脱敏结果 [REDACTED]",
    truncated: true,
  });
  assert.equal(okDisplay.statusBadge.tone, "success");
  assert.equal(okDisplay.durationText, "耗时 84ms");
  assert.ok(okDisplay.truncatedNotice);
  assert.match(okDisplay.outputText, /\[REDACTED\]/);

  const toolErrDisplay = formatMcpCallResultDisplay({
    ok: true,
    durationMs: 32,
    isError: true,
    content: [{ type: "text", text: "invalid query" }],
    rawText: "invalid query",
    truncated: false,
  });
  assert.equal(toolErrDisplay.statusBadge.tone, "warning");
  assert.ok(toolErrDisplay.errorSummary);

  const timeoutDisplay = formatMcpCallResultDisplay({
    ok: false,
    durationMs: 30_001,
    isError: true,
    content: [],
    rawText: "",
    truncated: false,
    errorCode: "CALL_TIMEOUT",
    errorMessage: "timeout",
  });
  assert.equal(timeoutDisplay.statusBadge.tone, "warning");
  assert.match(timeoutDisplay.errorSummary ?? "", /CALL_TIMEOUT/);

  const legacyErr = classifyMcpTesterError(new Error("METHOD_NOT_FOUND: pcc.mcp.call_tool"), "pcc.mcp.call_tool");
  assert.equal(legacyErr.unsupported, true);
  assert.equal(legacyErr.tone, "muted");
});

test("P4-B/4 · 源码静态守卫（ProvidersTab & McpTab 接入弹窗、严守 5-Tab 无第 6 Tab、零静态 hex、scrollable={false}、防误关与零裸 RN TextInput）", () => {
  // 1. 严守 01-prd.md §1.2 5-Tab 约束：ControlCenterScreen 与 tokens.ts 仅有 5 个顶层 Tab，绝不新增第 6 Tab
  const screenSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/ControlCenterScreen.tsx"), "utf8");
  const orderedTabsMatch = screenSrc.match(/const\s+ORDERED_TABS\s*:[\s\S]*?=\s*\[([\s\S]*?)\];/);
  assert.ok(orderedTabsMatch, "ControlCenterScreen 必须保留 ORDERED_TABS 定义");
  const tabEntries = orderedTabsMatch[1]!.match(/\{\s*def:/g) ?? [];
  assert.equal(tabEntries.length, 5, `顶层导航必须严格保持 5-Tab，禁止新增第 6 Tab，实际为 ${tabEntries.length}`);

  const tokensSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/tokens.ts"), "utf8");
  assert.match(
    tokensSrc,
    /new Set<TabId>\(\["providers",\s*"takeover",\s*"mcp",\s*"skills",\s*"hooks"\]\)/,
    "tokens.ts VALID_TAB_IDS 必须严格保持 5-Tab 白名单",
  );

  // 2. ProvidersTab 与 RoutingGroupCard 接入 BridgePlaygroundModal 入口（且从路由组行打开时透传 groupId）
  const providersSrc = fs.readFileSync(path.join(CLIENT_ROOT, "tabs/providers/ProvidersTab.tsx"), "utf8");
  assert.ok(providersSrc.includes("BridgePlaygroundModal"), "ProvidersTab 必须挂载 BridgePlaygroundModal");
  assert.ok(providersSrc.includes("pcc-providers-playground-btn"), "ProvidersTab 顶栏必须提供协议调试入口");
  assert.match(providersSrc, /onOpenPlayground=\{\(g\)\s*=>\s*\{\s*handleOpenPlayground\(g\.groupId\);/);

  const groupCardSrc = fs.readFileSync(path.join(CLIENT_ROOT, "tabs/providers/RoutingGroupCard.tsx"), "utf8");
  assert.ok(groupCardSrc.includes("pcc-group-playground-"), "RoutingGroupCard 必须提供协议调试操作入口");

  // 3. McpTab 与拆分后的 McpUpstreamCard 接入 McpToolTesterModal 与停用服务禁用态
  const mcpTabSrc = fs.readFileSync(path.join(CLIENT_ROOT, "tabs/mcp/McpTab.tsx"), "utf8");
  const mcpCardSrc = fs.readFileSync(path.join(CLIENT_ROOT, "tabs/mcp/McpUpstreamCard.tsx"), "utf8");
  const mcpCombinedSrc = `${mcpTabSrc}\n${mcpCardSrc}`;
  assert.ok(mcpTabSrc.includes("McpToolTesterModal"), "McpTab 必须挂载 McpToolTesterModal");
  assert.ok(mcpTabSrc.includes("onTestTools="), "McpTab 必须向 McpUpstreamCard 透传 onTestTools 回调");
  assert.ok(mcpCardSrc.includes("pcc-mcp-test-btn-"), "McpUpstreamCard 服务行必须提供试调入口");
  assert.ok(mcpCardSrc.includes("canTestMcpServer"), "McpUpstreamCard 必须通过 canTestMcpServer 限制停用/缺凭据服务试调");
  assert.ok(mcpCombinedSrc.includes("setTestingServer"), "McpTab 与子组件必须接线 setTestingServer 打开与删除清理");

  // 4. 两个新弹窗与纯函数文件：零静态 hex、Modal.Content scrollable={false}、运行期防误关、零裸 RN TextInput
  const p4Files = [
    "tabs/providers/BridgePlaygroundModal.tsx",
    "tabs/providers/bridge-playground-helpers.ts",
    "tabs/mcp/McpToolTesterModal.tsx",
    "tabs/mcp/mcp-tool-tester-helpers.ts",
  ];
  for (const relPath of p4Files) {
    const src = fs.readFileSync(path.join(CLIENT_ROOT, relPath), "utf8");
    const hexMatches = src.match(/["'`]#[0-9a-fA-F]{3,8}["'`]/g) ?? [];
    assert.deepEqual(hexMatches, [], `${relPath} 严禁硬编码静态 hex: ${hexMatches.join(", ")}`);

    const rnImportMatch = src.match(/import\s+\{([^}]*)\}\s+from\s+["']react-native["']/);
    if (rnImportMatch) {
      assert.equal(
        /\bTextInput\b/.test(rnImportMatch[1]!),
        false,
        `${relPath} 严禁从 react-native 导入裸 TextInput`,
      );
    }

    if (relPath.endsWith("Modal.tsx")) {
      const modalTags = src.match(/<Modal\.Content\b[\s\S]*?>/g) ?? [];
      assert.equal(modalTags.length, 1, `${relPath} 应恰好包含 1 处 <Modal.Content>`);
      assert.match(modalTags[0]!, /\bscrollable=\{\s*false\s*\}/, `${relPath} 必须声明 scrollable={false}`);
      assert.equal(
        /\bmaxHeight\s*:\s*(220|280|560)\b/.test(src),
        false,
        `${relPath} 不得包含硬编码双滚 maxHeight: 220/280/560`,
      );
      assert.match(
        src,
        /onOpenChange=\{\(nextOpen\)\s*=>\s*\{\s*if\s*\(!nextOpen\s*&&\s*!(running|calling)\)\s*\{\s*onClose\(\);/,
        `${relPath} 必须在执行中拦截遮罩/ESC 误关`,
      );
    }
  }
});

test("P4-CR/1 · BridgePlaygroundModal 仅闭→开跃迁初始化，开窗期间 groups 刷新不重置草稿与结果，且跳过原因映射完整", () => {
  // 1. 状态跃迁纯逻辑：仅闭→开初始化、开→闭作废、开→开（groups 刷新）与闭→闭均保活不重置
  assert.equal(resolveBridgePlaygroundOpenTransition(false, false), "preserve");
  assert.equal(resolveBridgePlaygroundOpenTransition(false, true), "initialize");
  assert.equal(resolveBridgePlaygroundOpenTransition(true, true), "preserve");
  assert.equal(resolveBridgePlaygroundOpenTransition(true, false), "close");

  // 2. 源码守卫：必须通过 prevOpenRef + groupsRef 守卫，且初始化 useEffect 仅依赖 [open]（严禁依赖 groups）
  const modalSrc = fs.readFileSync(path.join(CLIENT_ROOT, "tabs/providers/BridgePlaygroundModal.tsx"), "utf8");
  assert.ok(modalSrc.includes("prevOpenRef"), "BridgePlaygroundModal 必须使用 prevOpenRef 识别闭→开跃迁");
  assert.ok(modalSrc.includes("groupsRef"), "BridgePlaygroundModal 必须经 groupsRef 读取最新路由组列表");
  const initEffectMatch = modalSrc.match(
    /useEffect\(\(\)\s*=>\s*\{[\s\S]*?resolveBridgePlaygroundOpenTransition\(wasOpen,\s*open\)[\s\S]*?\},\s*\[([^\]]*)\]\);/,
  );
  assert.ok(initEffectMatch, "BridgePlaygroundModal 必须由 resolveBridgePlaygroundOpenTransition 驱动开/关窗初始化与作废");
  assert.equal(
    initEffectMatch[1]!.trim(),
    "open",
    `初始化 useEffect 依赖必须仅含 [open]，禁止因 groups 刷新清空草稿与结果，实际依赖: [${initEffectMatch[1]}]`,
  );
  assert.match(
    initEffectMatch[0]!,
    /transition\s*===\s*"close"[\s\S]*?runGuardRef\.current\.invalidate\(\)/,
    "关窗跃迁必须递增 runGuardRef 作废在途请求",
  );

  // 3. P2-1 跳过原因中文映射覆盖带括号详情的上下文与限流原因
  assert.match(formatBridgeSkippedReason("context_exceeded(12000>8192)"), /^超出成员上下文上限/);
  assert.match(formatBridgeSkippedReason("rpm_limit(retryAfter=12s)"), /^命中 RPM 限流/);
  assert.match(formatBridgeSkippedReason("tpm_limit(retryAfter=30s)"), /^命中 TPM 限流/);
  assert.match(formatBridgeSkippedReason("max_concurrency(retryAfter=1s)"), /^达到并发上限/);
});

test("P4-CR/2 · McpToolTesterModal 必填留空切 JSON 原文保留数字/布尔/对象类型且往返不二次转义，updater 无副作用", () => {
  const fields = extractMcpSchemaFields({
    type: "object",
    properties: {
      query: { type: "string", description: "必填查询词" },
      limit: { type: "integer", default: 10 },
      strict: { type: "boolean", default: true },
      filters: { type: "object", default: { a: 1 } },
      ratio: { type: "number" },
    },
    required: ["query"],
  });

  // 1. 必填字符串 query 为空，但已填 limit/strict/filters 时切至 JSON 原文，必须保留强类型而非劣化成字符串
  const bestEffortJson = buildBestEffortMcpArgsJsonFromForm(fields, {
    query: "",
    limit: "10",
    strict: "true",
    filters: '{"a":1}',
    ratio: "0.75",
  });
  const parsed = JSON.parse(bestEffortJson);
  assert.deepEqual(parsed, {
    limit: 10,
    strict: true,
    filters: { a: 1 },
    ratio: 0.75,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, "query"), false, "未填必填项应跳过不写");

  // 2. 往返切回表单后 filters 为结构化 JSON 字符串，绝不出现二次转义字符串
  const hydrated = hydrateMcpFormFromJson(fields, bestEffortJson);
  assert.equal(hydrated.ok, true);
  if (hydrated.ok) {
    assert.equal(hydrated.values.query, "");
    assert.equal(hydrated.values.limit, "10");
    assert.equal(hydrated.values.strict, "true");
    assert.deepEqual(JSON.parse(hydrated.values.filters), { a: 1 });
  }

  // 3. 单个字段自身非法时仅该字段回退原串，不影响其余合法字段的类型
  const partialInvalid = JSON.parse(
    buildBestEffortMcpArgsJsonFromForm(fields, {
      query: "",
      limit: "not-int",
      strict: "true",
      filters: '{"a":1}',
      ratio: "",
    }),
  );
  assert.deepEqual(partialInvalid, {
    limit: "not-int",
    strict: true,
    filters: { a: 1 },
  });

  // 4. 默认值初始化（query 必填无默认，其余有默认）应保留非空强类型默认值
  const initialValues = buildInitialMcpFormValues(fields);
  assert.deepEqual(JSON.parse(buildBestEffortMcpArgsJsonFromForm(fields, initialValues)), {
    limit: 10,
    strict: true,
    filters: { a: 1 },
  });

  // 5. 源码守卫：McpToolTesterModal 使用 buildBestEffortMcpArgsJsonFromForm 且不在 setSelectedToolName updater 内调用 initializeToolInputs
  const mcpModalSrc = fs.readFileSync(path.join(CLIENT_ROOT, "tabs/mcp/McpToolTesterModal.tsx"), "utf8");
  assert.ok(mcpModalSrc.includes("buildBestEffortMcpArgsJsonFromForm"), "McpToolTesterModal 必须接入 buildBestEffortMcpArgsJsonFromForm");
  assert.ok(mcpModalSrc.includes("selectedToolNameRef"), "McpToolTesterModal 必须通过 selectedToolNameRef 外移 initializeToolInputs");
  assert.equal(
    /setSelectedToolName\(\s*\([^)]*\)\s*=>\s*\{[\s\S]*?initializeToolInputs/.test(mcpModalSrc),
    false,
    "严禁在 setSelectedToolName updater 内调用含多 setState 的 initializeToolInputs",
  );
});

test("P4-QA/1 · 两套调试弹窗输出框具备 maxHeight 独立内滚结构（零静态 hex、零裸 RN TextInput）", () => {
  const modalTargets = [
    { relPath: "tabs/mcp/McpToolTesterModal.tsx", testId: "pcc-mcp-tester-output-box", textVar: "activeOutputString" },
    { relPath: "tabs/providers/BridgePlaygroundModal.tsx", testId: "pcc-bridge-json-viewer", textVar: "activeJsonPreview" },
  ] as const;

  for (const target of modalTargets) {
    const src = fs.readFileSync(path.join(CLIENT_ROOT, target.relPath), "utf8");
    // 1. 宿主 ScrollView 独立内滚且保留 testID 在外层容器
    const boxPattern = new RegExp(
      `<View\\s+testID="${target.testId}"[\\s\\S]*?styles\\.codeBox[\\s\\S]*?>\\s*<ScrollView\\s+nestedScrollEnabled\\s+style=\\{styles\\.codeBoxScroll\\}\\s+contentContainerStyle=\\{styles\\.codeBoxContent\\}\\s*>\\s*<Text\\s+selectable[\\s\\S]*?\\{${target.textVar}\\}[\\s\\S]*?<\\/Text>\\s*<\\/ScrollView>\\s*<\\/View>`,
    );
    assert.match(src, boxPattern, `${target.relPath} 的 ${target.testId} 必须使用嵌套 <ScrollView nestedScrollEnabled> 包裹 selectable <Text>`);
    // 2. 外层容器与内层 ScrollView 均具高度上限且裁剪溢出，内边距置于 contentContainerStyle
    assert.match(src, /codeBox:\s*\{[^}]*maxHeight:\s*340[^}]*overflow:\s*"hidden"/, `${target.relPath} codeBox 必须声明 maxHeight: 340 与 overflow: "hidden"`);
    assert.match(src, /codeBoxScroll:\s*\{\s*maxHeight:\s*338,?\s*\}/, `${target.relPath} codeBoxScroll 必须声明 maxHeight: 338`);
    assert.match(src, /codeBoxContent:\s*\{\s*padding:\s*10,?\s*\}/, `${target.relPath} codeBoxContent 必须声明 padding: 10`);
    // 3. 零静态 hex、零裸 RN TextInput、保持 Modal.Content scrollable={false}
    assert.deepEqual(src.match(/["'`]#[0-9a-fA-F]{3,8}["'`]/g) ?? [], [], `${target.relPath} 严禁硬编码静态 hex`);
    const rnImportMatch = src.match(/import\s+\{([^}]*)\}\s+from\s+["']react-native["']/);
    assert.equal(rnImportMatch ? /\bTextInput\b/.test(rnImportMatch[1]!) : false, false, `${target.relPath} 严禁裸导 RN TextInput`);
    assert.match(src, /<Modal\.Content[\s\S]*?\bscrollable=\{\s*false\s*\}/, `${target.relPath} 必须保持 scrollable={false}`);
  }
});

test("P4-QA/2 · 冷启动 MCP 待连接状态提示、筛选计数、排序权重与向后兼容契约", () => {
  // 1. 既有五态契约保持不变
  assert.equal(MCP_STATUS_LABELS.offline, "离线");
  assert.deepEqual(getMcpServerStatusBadge("offline"), { label: "离线", tone: "danger" });
  const rpcSrc = fs.readFileSync(path.resolve(CLIENT_ROOT, "../shared/rpc.ts"), "utf8");
  assert.match(rpcSrc, /status:\s*z\.enum\(\["ready",\s*"connecting",\s*"degraded",\s*"offline",\s*"disabled"\]\)/);
  assert.match(rpcSrc, /lazyStandby:\s*z\.boolean\(\)\.optional\(\)/);

  const makeServer = (patch: Partial<McpServerItemView> & Pick<McpServerItemView, "serverId">): McpServerItemView => ({
    name: patch.serverId,
    transport: "http",
    enabled: true,
    status: "offline",
    configRevision: 1,
    toolCount: 0,
    dependsOnMagpie: false,
    lastError: null,
    ...patch,
  });

  const cold = makeServer({ serverId: "cold", lazyStandby: true });
  const faultErr = makeServer({ serverId: "fault-err", lazyStandby: true, lastError: "ECONNREFUSED" });
  const faultLegacy = makeServer({ serverId: "fault-legacy" });
  const faultFalse = makeServer({ serverId: "fault-false", lazyStandby: false });
  const needsCred = makeServer({ serverId: "needs-cred", lazyStandby: true, needsCredentials: true });
  const needsCredPending = makeServer({ serverId: "needs-cred-pending", enabled: false, status: "disabled", needsCredentials: true });
  const disabledSrv = makeServer({ serverId: "disabled", enabled: false, status: "disabled", lazyStandby: true });
  const disabledOffline = makeServer({ serverId: "disabled-offline", enabled: false, status: "offline", lazyStandby: true });
  const readySrv = makeServer({ serverId: "ready", status: "ready", toolCount: 2 });
  const connectingSrv = makeServer({ serverId: "connecting", status: "connecting" });
  const magpieSrv = makeServer({ serverId: "magpie", status: "ready", dependsOnMagpie: true });

  // 2. 冷启动待连接：显中性「待连接」且不视为异常
  assert.equal(isMcpServerColdStandby(cold), true);
  assert.deepEqual(getMcpServerDisplayStatusBadge(cold), { label: "待连接", tone: "muted" });
  assert.equal(isMcpServerIssue(cold), false);

  // 3. 真实故障 / 旧夹具 / lazyStandby: false / 待补凭据 / 停用均不误判待连接
  for (const s of [faultErr, faultLegacy, faultFalse]) {
    assert.equal(isMcpServerColdStandby(s), false, `${s.serverId} 不得误判为待连接`);
    assert.deepEqual(getMcpServerDisplayStatusBadge(s), { label: "离线", tone: "danger" });
    assert.equal(isMcpServerIssue(s), true);
  }
  assert.equal(isMcpServerColdStandby(needsCred), false);
  assert.equal(isMcpServerColdStandby(disabledSrv), false);
  assert.deepEqual(getMcpServerDisplayStatusBadge(disabledSrv), { label: "已禁用", tone: "muted" });
  assert.equal(isMcpServerColdStandby(disabledOffline), false);
  assert.equal(isMcpServerIssue(disabledOffline), true);

  // 4. 筛选计数：冷启动待连接不计入「异常」
  const counts = computeMcpServerFilterCounts([cold, faultErr, faultLegacy, faultFalse, needsCred, disabledSrv, readySrv]);
  assert.deepEqual(counts, {
    all: 7,
    ready: 1,
    issue: 4,
    magpie3425: 0,
    needsCredentials: 1,
    disabled: 1,
  });

  // 5. 排障排序权重：异常 > 待补凭据 > 依赖 3425 > 连接中 > 健康 > 待连接 > 已禁用
  const sorted = filterAndSortMcpServers([disabledSrv, cold, readySrv, connectingSrv, magpieSrv, needsCredPending, faultLegacy]);
  assert.deepEqual(
    sorted.map((s) => s.serverId),
    ["fault-legacy", "needs-cred-pending", "magpie", "connecting", "ready", "cold", "disabled"],
  );
  assert.deepEqual(
    filterAndSortMcpServers([cold, faultLegacy], { filter: "issue" }).map((s) => s.serverId),
    ["fault-legacy"],
  );

  // 6. McpUpstreamCard 改用展示徽标纯函数
  const cardSrc = fs.readFileSync(path.join(CLIENT_ROOT, "tabs/mcp/McpUpstreamCard.tsx"), "utf8");
  assert.ok(cardSrc.includes("getMcpServerDisplayStatusBadge(server)"));
  assert.equal(cardSrc.includes("getMcpServerStatusBadge(server.status)"), false);
});
