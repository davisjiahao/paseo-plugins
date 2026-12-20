import assert from "node:assert/strict"; // 严格断言库，校验 P2b 纯逻辑与静态守卫
import fs from "node:fs/promises"; // 读取 client/tabs/mcp 源码进行静态守卫扫描
import path from "node:path"; // 构造跨平台稳定源码路径
import { describe, it } from "node:test"; // Node 内置测试运行器
import { fileURLToPath } from "node:url"; // 将当前模块 URL 转换为物理路径
import { parseMcpJsonPaste, parsePosixArgs } from "../../client/shell/smart-paste-parsers"; // 引入共享 JSON 粘贴与 POSIX 引号分词器
import {
  buildMcpProbeDraftPayload,
  buildMcpSubmitPayload,
  cloneMcpServerDraft,
  collectActiveKvMap,
  createEmptyKvRow,
  createEmptyMcpServerDraft,
  createKvRowKeyGenerator,
  createMcpArgsValidator,
  draftFromGetServerResponse,
  draftFromParsedMcpItem,
  formatPosixArgsToString,
  isMcpServerDraftDirty,
  type McpGetServerView,
} from "../../client/tabs/mcp/mcp-server-form-helpers"; // 引入 P2b 新增/编辑 MCP 表单纯逻辑
import {
  computeMagpieSelectionSummary,
  createDefaultSelectedMagpieServerIds,
  filterMagpiePreviewItems,
  selectAllVisibleMagpieItems,
  toggleMagpieItemSelection,
  type MagpieSelectableItemLike,
} from "../../client/tabs/mcp/mcp-tab-helpers"; // 引入 P2b Magpie 搜索与逐条勾选纯函数

// 改动原因：P2b 回归单测与静态守卫，覆盖 get_server 脱敏回填+Vault 留空不覆盖、JSON 粘贴单条/多条填充与自动标密、POSIX 引号 args 含空格路径与未闭合引号阻断、probe_draft 载荷构建、稳定自增 rowKey、Magpie 搜索与逐条复选默认全选，以及全 mcp 目录静态安全守卫；影响范围：tests/mcp/

const MCP_CLIENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../client/tabs/mcp");

describe("P2b · mcp-server-form-helpers（脱敏回填 / Vault 留空保原值 / JSON 粘贴 / POSIX args / probe_draft）", () => {
  it("get_server 脱敏回填：inVault 行强制置空不回显明文或掩码，编辑保存留空不覆盖原键、重填新值才提交", () => {
    const nextRowKey = createKvRowKeyGenerator("edit");
    const serverDetail: McpGetServerView = {
      serverId: "github-stdio",
      name: "GitHub MCP",
      transport: "stdio",
      enabled: false,
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/Users/My Folder/docs"],
      cwd: "/Users/dev/workspace",
      envEntries: [
        { key: "NODE_ENV", value: "production", inVault: false },
        { key: "GITHUB_TOKEN", inVault: true, maskedHint: "••••" },
      ],
      headerEntries: [
        { key: "X-Region", value: "cn", inVault: false },
        { key: "Authorization", inVault: true, maskedHint: "••••" },
      ],
    };

    const hydrated = draftFromGetServerResponse(serverDetail, nextRowKey);
    assert.equal(hydrated.serverId, "github-stdio");
    assert.equal(hydrated.name, "GitHub MCP");
    assert.equal(hydrated.transport, "stdio");
    assert.equal(hydrated.enabled, false);
    assert.equal(hydrated.endpointVal, "npx");
    assert.equal(hydrated.cwd, "/Users/dev/workspace");

    // args 经 formatPosixArgsToString -> parsePosixArgs 无损往返保留含空格路径
    const reparsedArgs = parsePosixArgs(hydrated.argsText);
    assert.equal(reparsedArgs.unclosedQuote, null);
    assert.deepEqual(reparsedArgs.args, [
      "-y",
      "@modelcontextprotocol/server-filesystem",
      "/Users/My Folder/docs",
    ]);

    // Vault 行必须强制置空 value 且开启 sensitive+inVault，绝不回显明文或掩码
    const tokenRow = hydrated.envRows.find((r) => r.key === "GITHUB_TOKEN");
    assert.ok(tokenRow);
    assert.equal(tokenRow.inVault, true);
    assert.equal(tokenRow.sensitive, true);
    assert.equal(tokenRow.value, "");
    assert.equal(tokenRow.value.includes("••••"), false);

    // 编辑保存时：GITHUB_TOKEN 留空不写入 env 字典，并自动列入 preserveVaultEnvKeys；仅提交非空普通项
    const builtKeepVault = buildMcpSubmitPayload(hydrated, { isEdit: true });
    assert.equal(builtKeepVault.ok, true);
    if (builtKeepVault.ok) {
      assert.equal(builtKeepVault.payload.enabled, false);
      assert.equal(builtKeepVault.payload.cwd, "/Users/dev/workspace");
      assert.deepEqual(builtKeepVault.payload.env, { NODE_ENV: "production" });
      assert.equal("GITHUB_TOKEN" in (builtKeepVault.payload.env ?? {}), false);
      assert.deepEqual(builtKeepVault.payload.preserveVaultEnvKeys, ["GITHUB_TOKEN"]);
    }

    // 用户主动删除 GITHUB_TOKEN 行后，不再列入 preserveVaultEnvKeys（便于后端安全释放旧 Vault 项）
    const deletedVaultRowDraft = {
      ...hydrated,
      envRows: hydrated.envRows.filter((row) => row.key !== "GITHUB_TOKEN"),
    };
    const builtDeletedVault = buildMcpSubmitPayload(deletedVaultRowDraft, { isEdit: true });
    assert.equal(builtDeletedVault.ok, true);
    if (builtDeletedVault.ok) {
      assert.equal(builtDeletedVault.payload.preserveVaultEnvKeys, undefined);
      assert.deepEqual(builtDeletedVault.payload.env, { NODE_ENV: "production" });
    }

    // 用户为 GITHUB_TOKEN 输入新密钥后才纳入提交字典，且不再列入 preserveVaultEnvKeys
    const updatedDraft = {
      ...hydrated,
      enabled: true,
      envRows: hydrated.envRows.map((row) =>
        row.key === "GITHUB_TOKEN" ? { ...row, value: "ghp_new_secret_123" } : row,
      ),
    };
    assert.equal(isMcpServerDraftDirty(updatedDraft, cloneMcpServerDraft(hydrated)), true);
    const builtReplaceVault = buildMcpSubmitPayload(updatedDraft, { isEdit: true });
    assert.equal(builtReplaceVault.ok, true);
    if (builtReplaceVault.ok) {
      assert.equal(builtReplaceVault.payload.enabled, true);
      assert.deepEqual(builtReplaceVault.payload.env, {
        NODE_ENV: "production",
        GITHUB_TOKEN: "ghp_new_secret_123",
      });
      assert.equal(builtReplaceVault.payload.preserveVaultEnvKeys, undefined);
    }

    // HTTP 编辑态留空 inVault 请求头时自动列入 preserveVaultHeaderKeys，且不包含在 vaultHeaderKeys
    const httpEditDraft = {
      ...createEmptyMcpServerDraft(),
      serverId: "remote-http",
      name: "Remote HTTP",
      transport: "http" as const,
      endpointVal: "https://mcp.example.com/v1",
      headerRows: [
        { rowKey: "h-1", key: "Authorization", value: "", sensitive: true, inVault: true },
        { rowKey: "h-2", key: "X-Custom", value: "v1", sensitive: false, inVault: false },
        { rowKey: "h-3", key: "X-Tenant-Code", value: "tenant-99", sensitive: true, inVault: false },
      ],
    };
    const builtHttpKeep = buildMcpSubmitPayload(httpEditDraft, { isEdit: true });
    assert.equal(builtHttpKeep.ok, true);
    if (builtHttpKeep.ok) {
      assert.deepEqual(builtHttpKeep.payload.headers, { "X-Custom": "v1", "X-Tenant-Code": "tenant-99" });
      assert.deepEqual(builtHttpKeep.payload.preserveVaultHeaderKeys, ["Authorization"]);
      assert.deepEqual(builtHttpKeep.payload.vaultHeaderKeys, ["X-Tenant-Code"]);
    }
  });

  it("JSON 粘贴单条与多条解析回填：自动标密疑似敏感键，编辑态强制锁死原 serverId", () => {
    const nextRowKey = createKvRowKeyGenerator("json");

    // 1. 单条 stdio 配置
    const singleParsed = parseMcpJsonPaste(`
      {
        "mcpServers": {
          "fs-local": {
            "command": "npx",
            "args": ["-y", "@mcp/fs", "/Users/Jane Doe/repo"],
            "cwd": "/Users/Jane Doe",
            "env": {
              "LOG_LEVEL": "info",
              "OPENAI_API_KEY": "sk-demo-key"
            }
          }
        }
      }
    `);
    assert.equal(singleParsed.ok, true);
    assert.equal(singleParsed.items.length, 1);

    const singleDraft = draftFromParsedMcpItem(singleParsed.items[0]!, nextRowKey);
    assert.equal(singleDraft.serverId, "fs-local");
    assert.equal(singleDraft.transport, "stdio");
    assert.equal(singleDraft.cwd, "/Users/Jane Doe");
    assert.equal(singleDraft.envRows.find((r) => r.key === "LOG_LEVEL")?.sensitive, false);
    assert.equal(singleDraft.envRows.find((r) => r.key === "OPENAI_API_KEY")?.sensitive, true);

    // 2. 多条配置：支持挑选指定条填入，编辑态透传 lockedServerId 锁死原 serverId
    const multiParsed = parseMcpJsonPaste(`
      {
        "mcpServers": {
          "svc-a": { "url": "https://a.example.com/mcp", "headers": { "Authorization": "Bearer abc", "X-Env": "dev" } },
          "svc-b": { "url": "https://b.example.com/sse" }
        }
      }
    `);
    assert.equal(multiParsed.ok, true);
    assert.equal(multiParsed.items.length, 2);

    const pickedA = draftFromParsedMcpItem(multiParsed.items[0]!, nextRowKey, "locked-id-01");
    assert.equal(pickedA.serverId, "locked-id-01");
    assert.equal(pickedA.transport, "http");
    assert.equal(pickedA.endpointVal, "https://a.example.com/mcp");
    assert.equal(pickedA.headerRows.find((r) => r.key === "Authorization")?.sensitive, true);
    assert.equal(pickedA.headerRows.find((r) => r.key === "X-Env")?.sensitive, false);

    const pickedB = draftFromParsedMcpItem(multiParsed.items[1]!, nextRowKey);
    assert.equal(pickedB.serverId, "svc-b");
    assert.equal(pickedB.transport, "sse");
  });

  it("POSIX 引号 args 校验与提交：保留含空格路径，遇未闭合引号即时报错阻断提交与探测", () => {
    const validateArgs = createMcpArgsValidator();
    assert.equal(validateArgs("")?.status, "idle");

    const okArgs = `-y @mcp/server "/Users/My Folder/a b" 'single quoted'`;
    assert.equal(validateArgs(okArgs)?.status, "valid");

    const unclosedDouble = `-y "/Users/My Folder`;
    const errDouble = validateArgs(unclosedDouble);
    assert.equal(errDouble?.status, "error");
    assert.match(errDouble?.message ?? "", /未闭合引号/);

    const unclosedSingle = `--flag 'missing-end`;
    assert.equal(validateArgs(unclosedSingle)?.status, "error");

    const draft = {
      ...createEmptyMcpServerDraft(),
      serverId: "stdio-space",
      transport: "stdio" as const,
      endpointVal: "node",
      argsText: okArgs,
    };
    const submitted = buildMcpSubmitPayload(draft, { isEdit: false });
    assert.equal(submitted.ok, true);
    if (submitted.ok) {
      assert.deepEqual(submitted.payload.args, [
        "-y",
        "@mcp/server",
        "/Users/My Folder/a b",
        "single quoted",
      ]);
    }

    const blockedSubmit = buildMcpSubmitPayload({ ...draft, argsText: unclosedDouble }, { isEdit: false });
    assert.equal(blockedSubmit.ok, false);
    const blockedProbe = buildMcpProbeDraftPayload({ ...draft, argsText: unclosedSingle }, { editingServerId: null });
    assert.equal(blockedProbe.ok, false);

    // formatPosixArgsToString 特殊字符往返
    const weirdArgs = ["", "plain", "with space", 'quote"inside', "back\\slash"];
    assert.deepEqual(parsePosixArgs(formatPosixArgsToString(weirdArgs)).args, weirdArgs);
  });

  it("probe_draft 载荷构建与稳定自增 rowKey：编辑态透传 existingServerId 且安全省略留空 Vault 项", () => {
    const nextRowKey = createKvRowKeyGenerator("stable");
    const row1 = createEmptyKvRow(nextRowKey, false);
    const row2 = createEmptyKvRow(nextRowKey, true);
    const row3 = createEmptyKvRow(nextRowKey, false);
    assert.deepEqual([row1.rowKey, row2.rowKey, row3.rowKey], ["stable-1", "stable-2", "stable-3"]);

    // 1. 新增态未填 serverId 时自动兜底临时探测标识 draft-mcp
    const createProbe = buildMcpProbeDraftPayload(
      {
        ...createEmptyMcpServerDraft(),
        transport: "http",
        endpointVal: "https://mcp.example.com/v1",
        headerRows: [{ ...row2, key: "Authorization", value: "Bearer tok-1" }],
      },
      { editingServerId: null },
    );
    assert.equal(createProbe.ok, true);
    if (createProbe.ok) {
      assert.equal(createProbe.payload.serverId, "draft-mcp");
      assert.equal(createProbe.payload.existingServerId, undefined);
      assert.deepEqual(createProbe.payload.headers, { Authorization: "Bearer tok-1" });
    }

    // 2. 编辑态仍保留 inVault 行时才透传 existingServerId 与 preserveVaultHeaderKeys，且省略留空 inVault 行
    const editProbe = buildMcpProbeDraftPayload(
      {
        ...createEmptyMcpServerDraft(),
        serverId: "saved-http",
        name: "Saved HTTP",
        transport: "http",
        endpointVal: "https://mcp.example.com/v1",
        headerRows: [
          { rowKey: "k-1", key: "Authorization", value: "", sensitive: true, inVault: true },
          { rowKey: "k-2", key: "X-Trace", value: "1", sensitive: false, inVault: false },
        ],
      },
      { editingServerId: "saved-http" },
    );
    assert.equal(editProbe.ok, true);
    if (editProbe.ok) {
      assert.equal(editProbe.payload.existingServerId, "saved-http");
      assert.deepEqual(editProbe.payload.preserveVaultHeaderKeys, ["Authorization"]);
      assert.deepEqual(editProbe.payload.headers, { "X-Trace": "1" });
    }

    // 2b. P1-3：编辑态删除全部 inVault 行（或换目标改无鉴权）后不再透传 existingServerId 与 preserveVault*
    const editProbeDeletedAllVault = buildMcpProbeDraftPayload(
      {
        ...createEmptyMcpServerDraft(),
        serverId: "saved-http",
        name: "Saved HTTP",
        transport: "http",
        endpointVal: "https://new-target.example.com/v1",
        headerRows: [
          { rowKey: "k-2", key: "X-Trace", value: "1", sensitive: false, inVault: false },
        ],
      },
      { editingServerId: "saved-http" },
    );
    assert.equal(editProbeDeletedAllVault.ok, true);
    if (editProbeDeletedAllVault.ok) {
      assert.equal(editProbeDeletedAllVault.payload.existingServerId, undefined);
      assert.equal(editProbeDeletedAllVault.payload.preserveVaultHeaderKeys, undefined);
      assert.equal(editProbeDeletedAllVault.payload.preserveVaultEnvKeys, undefined);
    }

    // 3. 拒绝带内嵌 userinfo 的远程 URL
    const badUserinfo = buildMcpProbeDraftPayload(
      {
        ...createEmptyMcpServerDraft(),
        transport: "http",
        endpointVal: "https://user:pass@mcp.example.com/v1",
      },
      { editingServerId: null },
    );
    assert.equal(badUserinfo.ok, false);

    // 4. collectActiveKvMap 跳过空键行
    const collected = collectActiveKvMap(
      [
        { rowKey: "a", key: "   ", value: "ignored", sensitive: false, inVault: false },
        { rowKey: "b", key: "VALID", value: "ok", sensitive: false, inVault: false },
      ],
      { isEdit: false },
    );
    assert.deepEqual(collected, { VALID: "ok" });
  });
});

describe("P2b · MagpieImportModal 搜索过滤与逐条复选（默认全选有效项 -> E2E 零破坏）", () => {
  const sampleItems: MagpieSelectableItemLike[] = [
    {
      serverId: "mag-github",
      name: "GitHub Server",
      transport: "http",
      valid: true,
      conflict: false,
      dependsOnMagpie: false,
    },
    {
      serverId: "mag-fs",
      name: "Filesystem Local",
      transport: "stdio",
      valid: true,
      conflict: true,
      dependsOnMagpie: false,
      warning: "与现有上游同名",
    },
    {
      serverId: "mag-3425",
      name: "Legacy Relay",
      transport: "sse",
      valid: true,
      conflict: false,
      dependsOnMagpie: true,
      warning: "指向 3425 端口",
    },
    {
      serverId: "mag-broken",
      name: "Broken Entry",
      valid: false,
      conflict: false,
      dependsOnMagpie: false,
      warning: "缺少 command 或 url",
    },
  ];

  it("默认全选全部有效条目（排除坏项），并支持关键词过滤、单条切换、全选可见项与 0 选中判定", () => {
    // 1. 默认全选全部有效项（3 项有效，坏项 mag-broken 不在其中）
    const initial = createDefaultSelectedMagpieServerIds(sampleItems);
    const initSummary = computeMagpieSelectionSummary(sampleItems, sampleItems, initial);
    assert.equal(initSummary.totalValidCount, 3);
    assert.equal(initSummary.selectedCount, 3);
    assert.deepEqual(initSummary.selectedServerIds, ["mag-github", "mag-fs", "mag-3425"]);

    // 2. 关键词按名称、ID、传输协议、warning 模糊搜索
    assert.deepEqual(
      filterMagpiePreviewItems(sampleItems, "STDIO").map((i) => i.serverId),
      ["mag-fs"],
    );
    assert.deepEqual(
      filterMagpiePreviewItems(sampleItems, "3425").map((i) => i.serverId),
      ["mag-3425"],
    );
    assert.deepEqual(
      filterMagpiePreviewItems(sampleItems, "github").map((i) => i.serverId),
      ["mag-github"],
    );

    // 3. 取消勾选单条有效项 & 尝试勾选坏项必须被拦截
    const afterUncheck = toggleMagpieItemSelection(initial, sampleItems[0]!);
    const afterTryInvalid = toggleMagpieItemSelection(afterUncheck, sampleItems[3]!);
    assert.equal(afterTryInvalid.has("mag-github"), false);
    assert.equal(afterTryInvalid.has("mag-broken"), false);

    // 4. 清空已选后仅「全选可见项」只勾选当前搜索命中的有效项
    const visibleOnlyFs = filterMagpiePreviewItems(sampleItems, "filesystem");
    const afterSelectVisible = selectAllVisibleMagpieItems(new Set(), visibleOnlyFs);
    const partialSummary = computeMagpieSelectionSummary(sampleItems, visibleOnlyFs, afterSelectVisible);
    assert.equal(partialSummary.selectedCount, 1);
    assert.equal(partialSummary.allVisibleValidSelected, true);
    assert.deepEqual(partialSummary.selectedServerIds, ["mag-fs"]);

    // 5. 清空已选 -> selectedCount 为 0（弹窗确认按钮禁用）
    const emptySummary = computeMagpieSelectionSummary(sampleItems, sampleItems, new Set());
    assert.equal(emptySummary.selectedCount, 0);
    assert.deepEqual(emptySummary.selectedServerIds, []);
  });
});

describe("P2b · client/tabs/mcp/** 静态守卫（零 hex / 零裸 TextInput / scrollable={false} / 禁 220|280|560 / prevOpenRef / seqRef / E2E testID）", () => {
  it("全部 MCP 源码满足视觉、架构、并发防抖与 E2E testID 零破坏门禁", async () => {
    const entries = await fs.readdir(MCP_CLIENT_DIR);
    const tsFiles = entries.filter((name) => /\.(ts|tsx)$/.test(name)).sort();
    assert.ok(tsFiles.length >= 8, `应包含拆分后的全部 MCP 源码文件，实际: ${tsFiles.join(", ")}`);

    const sources = new Map<string, string>();
    const hexRe = /["'`]#[0-9a-fA-F]{3,8}["'`]/g;

    for (const file of tsFiles) {
      const src = await fs.readFile(path.join(MCP_CLIENT_DIR, file), "utf8");
      sources.set(file, src);

      // 1. 零静态 hex
      assert.deepEqual(src.match(hexRe) ?? [], [], `${file} 严禁包含静态 hex 颜色`);

      // 2. 零裸 react-native TextInput 导入
      const rnImports = src.match(/import\s+\{([^}]*)\}\s+from\s+["']react-native["']/g) ?? [];
      for (const stmt of rnImports) {
        const inner = stmt.slice(stmt.indexOf("{") + 1, stmt.lastIndexOf("}"));
        for (const spec of inner.split(",").map((s) => s.trim()).filter(Boolean)) {
          if (/^type\s+/.test(spec)) continue;
          assert.equal(/\bTextInput\b/.test(spec), false, `${file} 不得从 react-native 导入 TextInput`);
        }
      }

      // 3. 零已废弃常量与禁止的固定双滚高度
      assert.equal(src.includes("PCC_MODAL_BACKDROP_COLOR"), false, `${file} 不得包含 PCC_MODAL_BACKDROP_COLOR`);
      assert.equal(/\bmaxHeight\s*:\s*(220|280|560)\b/.test(src), false, `${file} 严禁出现 maxHeight: 220/280/560`);

      // 4. 所有 <Modal.Content> 均须 scrollable={false}
      const modalContentTags = src.match(/<Modal\.Content\b[\s\S]*?>/g) ?? [];
      for (const tag of modalContentTags) {
        assert.match(tag, /\bscrollable=\{\s*false\s*\}/, `${file} 中的 <Modal.Content> 必须 scrollable={false}`);
      }

      // 5. 彻底移除原始 args split(/\s+/)
      assert.equal(src.includes("split(/\\s+/)"), false, `${file} 必须改用 parsePosixArgs 替换 split(/\\s+/)`);
    }

    // 6. McpServerModal 并发/跃迁/安全关键不变量
    const serverModalSrc = sources.get("McpServerModal.tsx")!;
    assert.match(serverModalSrc, /prevOpenRef/);
    assert.match(serverModalSrc, /!wasOpen\s*&&\s*open/);
    assert.match(serverModalSrc, /loadSeqRef/);
    assert.match(serverModalSrc, /probeSeqRef/);
    assert.match(serverModalSrc, /SecretTextInput/);
    assert.match(serverModalSrc, /vaultPlaceholder=\{row\.inVault\}/);
    assert.match(serverModalSrc, /useDirtyCloseGuard/);
    assert.match(serverModalSrc, /DirtyGuardBanner/);
    assert.match(serverModalSrc, /parseMcpJsonPaste/);
    assert.match(serverModalSrc, /parsePosixArgs/);
    for (const tid of [
      'testID="pcc-mcp-server-modal"',
      'testID="pcc-mcp-mode-form"',
      'testID="pcc-mcp-mode-json"',
      'testID="pcc-mcp-form-id"',
      'testID="pcc-mcp-form-name"',
      'testID={`pcc-mcp-form-transport-${opt.value}`}',
      'testID="pcc-mcp-form-target"',
      'testID="pcc-mcp-form-args"',
      'testID="pcc-mcp-form-cwd"',
      'testID="pcc-mcp-form-enabled-toggle"',
      'testID="pcc-mcp-probe-btn"',
      'testID="pcc-mcp-form-cancel-btn"',
      'testID="pcc-mcp-form-save-btn"',
    ]) {
      assert.ok(serverModalSrc.includes(tid), `McpServerModal 缺少关键 testID: ${tid}`);
    }

    // 7. MagpieImportModal 跃迁/搜索/复选/透传 selectedServerIds 不变量
    const magpieModalSrc = sources.get("MagpieImportModal.tsx")!;
    assert.match(magpieModalSrc, /prevOpenRef/);
    assert.match(magpieModalSrc, /!wasOpen\s*&&\s*open/);
    assert.match(magpieModalSrc, /createDefaultSelectedMagpieServerIds/);
    for (const tid of [
      'testID="pcc-mcp-magpie-modal"',
      'testID="pcc-magpie-search-input"',
      'testID="pcc-magpie-selected-count"',
      'testID="pcc-magpie-select-visible-btn"',
      'testID="pcc-magpie-clear-selection-btn"',
      'testID={`pcc-magpie-item-check-${item.serverId}`}',
      'testID="pcc-mcp-magpie-cancel-btn"',
      'testID="pcc-mcp-magpie-confirm-btn"',
    ]) {
      assert.ok(magpieModalSrc.includes(tid), `MagpieImportModal 缺少关键 testID: ${tid}`);
    }

    // 8. McpTab 瘦身与编辑入口 + selectedServerIds 接通
    const mcpTabSrc = sources.get("McpTab.tsx")!;
    const mcpCardSrc = sources.get("McpUpstreamCard.tsx")!;
    const mcpPolicySrc = sources.get("McpEndpointPolicySection.tsx")!;
    assert.ok(mcpTabSrc.split("\n").length < 1200, "McpTab.tsx 拆出子组件后应显著瘦身（原 1887L -> <1200L）");
    assert.ok(mcpCardSrc.length > 0 && mcpPolicySrc.length > 0, "已拆出 McpUpstreamCard 与 McpEndpointPolicySection");
    assert.match(mcpTabSrc, /McpUpstreamCard/);
    assert.match(mcpTabSrc, /McpEndpointPolicySection/);
    assert.match(mcpTabSrc, /mcpGetServerRpc/);
    assert.match(mcpTabSrc, /mcpProbeDraftRpc/);
    assert.match(mcpTabSrc, /selectedServerIds/);
    assert.ok(mcpCardSrc.includes("testID={`pcc-mcp-edit-btn-${server.serverId}`}"));
  });
});
