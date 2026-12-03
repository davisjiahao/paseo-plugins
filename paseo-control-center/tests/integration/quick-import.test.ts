import assert from "node:assert/strict"; // 引入严格断言验证快速导入契约、零写入、冲突与零泄露
import crypto from "node:crypto"; // 引入 SHA-256 哈希工具核验源配置只读零变化
import fs from "node:fs/promises"; // 引入文件系统读写与只读权限控制 API
import http from "node:http"; // 通过隔离回环 MCP 端点观察实际解析后的请求头
import path from "node:path"; // 引入路径拼接工具
import { DatabaseSync } from "node:sqlite"; // 引入 Node 内置 SQLite 构造 CC Switch 含 WAL 夹具
import test from "node:test"; // 引入 Node 原生测试运行器
import { createDeferred } from "../providers/fixtures/mock-upstream"; // 复用测试用的确定性异步门闩
import { sha256Buffer } from "../../server/core/atomic-fs"; // 引入统一哈希计算工具
import { registerHooksModule } from "../../server/modules/hooks"; // 组装自定义测试接缝模块列表
import { createImportsModuleRegistrar } from "../../server/modules/imports"; // 注入 onAfterMagpiePathCheck 测试接缝
import { getMcpModuleController, registerMcpModule } from "../../server/modules/mcp"; // 通过实际连接池验证未补凭据的建连门禁
import { normalizeMcpStoredConfig } from "../../server/modules/mcp/types"; // 引入 MCP 配置规整器核验落盘禁用态与 Vault 引用
import { createProvidersModuleRegistrar } from "../../server/modules/providers"; // 注入 probeTransport 测试接缝验证 zcode 零公网探测
import { registerSkillsModule } from "../../server/modules/skills"; // 组装自定义测试接缝模块列表
import { createTestSandbox } from "../core/helpers/sandbox"; // 复用 T0 强隔离测试沙箱

// 改动原因：新增 QI-01 快速导入集成测试（RED 基线）；业务背景：按 01/03/04 规格与 QI-01 实施票验证跨源 MCP 只读预览、禁用态落盘、判重与跨源冲突、配置漂移 stale、单源故障隔离、并发写锁、失败清理孤立 SecretRef 及敏感哨兵零泄露；影响范围：tests/integration/quick-import.test.ts

interface SnapshotTreeEntry { // 源目录只读快照结构（覆盖路径、字节哈希与权限）
  relPath: string;
  sha256: string;
}

async function snapshotDirHashes(rootDir: string): Promise<SnapshotTreeEntry[]> { // 递归采集目录文件 SHA-256 基线
  const out: SnapshotTreeEntry[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const buf = await fs.readFile(full);
        out.push({
          relPath: path.relative(rootDir, full),
          sha256: sha256Buffer(buf),
        });
      }
    }
  }
  await walk(rootDir);
  return out.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

async function writeFixtureFile(filePath: string, content: string, mode = 0o644): Promise<void> { // 写入匿名夹具文件
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, { mode });
}

test("TC-QI-03/05/06/09: 跨源 MCP 只读预览零写入、冲突判重、单源坏配置隔离与哨兵零泄露", async () => {
  const runId = crypto.randomBytes(4).toString("hex");
  const secretArgSentinel = `tok-arg-${runId}-secret`;
  const secretEnvSentinel = `sk-qi-env-${runId}-secret`;
  const secretHeaderSentinel = `Bearer hdr-qi-${runId}-secret`;
  const secretQuerySentinel = `q-sec-${runId}-secret`;
  const shellBody = "fixture-tool --mode=readonly --region='test region'"; // 保留无凭据 shell 参数原样
  const rawLeakSentinel = `RAW_PARSER_LEAK_SENTINEL_${runId}`;
  const allSentinels = [
    secretArgSentinel,
    secretEnvSentinel,
    secretHeaderSentinel,
    secretQuerySentinel,
    rawLeakSentinel,
    `u-sec-${runId}`,
    `p-sec-${runId}`,
  ];

  const sandbox = await createTestSandbox({ runId: `qi01-preview-${runId}` });
  try {
    // 1. Claude Code (~/.claude.json): stdio (含敏感 args 与 env) + 跨源冲突项 conflict-srv (stdio)
    await writeFixtureFile(
      sandbox.paths.claudeJsonPath(),
      JSON.stringify(
        {
          mcpServers: {
            "claude-stdio-alpha": {
              command: "npx",
              args: ["-y", "@fixture/mcp-alpha", "--mode=readonly"], // 保留合法普通参数
              env: {
                ALPHA_API_KEY: secretEnvSentinel,
                ALPHA_MODE: "readonly",
              },
            },
            "inline-secret": { command: "npx", args: ["--token", secretArgSentinel] }, // 拒绝分离式凭据
            "inline-binding": { command: "npx", args: [`--token=${secretArgSentinel}`] }, // 拒绝等号式凭据
            "inline-header": { command: "npx", args: ["-H", `Authorization: ${secretArgSentinel}`] }, // 拒绝普通前缀的认证头
            "inline-env": { command: "npx", args: ["-e", `AUTH_TOKEN=${secretArgSentinel}`] }, // 拒绝命令行环境注入
            "inline-url": { command: "npx", args: [`--url=https://fixture.invalid/mcp?api_key=${secretArgSentinel}`] }, // 拒绝命令行地址中的认证查询
            "inline-shell": { command: "/bin/sh", args: ["-lc", `fixture-tool --token '${secretArgSentinel}'`] }, // 拒绝 shell 命令体中的分离式凭据
            "inline-shell-binding": { command: "bash", args: ["-c", `fixture-tool --token="${secretArgSentinel}"`] }, // 拒绝 shell 命令体中的等号式凭据
            "inline-query-key": { url: `https://fixture.invalid/mcp?view=compact&%6bey=${secretQuerySentinel}` }, // 拒绝 URL 单独的认证参数名
            "plain-shell": { command: "/bin/sh", args: ["-c", shellBody] }, // 禁用态导入合成命令且不执行
            "conflict-srv": {
              command: "node",
              args: ["claude-conflict.js"],
            },
          },
        },
        null,
        2,
      ),
    );

    // 2. Codex (~/.codex/config.toml): http + 跨源冲突项 conflict-srv (http) + 含 userinfo 非法 URL
    await writeFixtureFile(
      sandbox.paths.codexConfigPath(),
      [
        "[mcp_servers.codex_http]",
        'url = "https://mcp.codex-fixture.invalid/mcp?view=compact"',
        "enabled = true",
        `http_headers = { Authorization = "${secretHeaderSentinel}" }`,
        "",
        "[mcp_servers.conflict-srv]",
        'url = "https://conflict-codex.invalid/mcp"',
        "",
        "[mcp_servers.bad_userinfo_srv]",
        `url = "https://u-sec-${runId}:p-sec-${runId}@bad-userinfo.invalid/mcp"`,
        "",
      ].join("\n"),
    );

    // 3. OpenCode (~/.config/opencode/opencode.json): V1 local + V2 remote + query 敏感 URL 提示
    await writeFixtureFile(
      sandbox.paths.opencodeConfigPath(),
      JSON.stringify(
        {
          mcp: {
            "oc-local-v1": {
              type: "local",
              command: ["node", "oc-local.mjs"],
              environment: { OC_TOKEN: secretEnvSentinel },
              enabled: true,
            },
            servers: {
              "oc-remote-v2": {
                type: "remote",
                url: "https://oc-v2.fixture.invalid/sse",
                headers: { "X-Api-Key": secretEnvSentinel },
              },
            },
          },
        },
        null,
        2,
      ),
    );

    // 4. Pi (~/.pi/agent/mcp.json): 合法 stdio 与待补凭据 env 引用
    await writeFixtureFile(
      sandbox.paths.piMcpPath(),
      JSON.stringify(
        {
          mcpServers: {
            "pi-unresolved-env": {
              command: "node",
              args: ["pi-srv.js"],
              env: { PI_SECRET: "${MISSING_PI_TOKEN}" },
            },
          },
        },
        null,
        2,
      ),
    );

    // 5. Antigravity (~/.gemini/config/mcp_config.json): 语法损坏且包含哨兵串（验证单源失败且原报错不泄露）
    await writeFixtureFile(
      sandbox.paths.agyMcpConfigPath(),
      `{ "mcpServers": { "broken": { "url": "https://x.invalid" }, }, "${rawLeakSentinel}": true `,
    );

    // 6. Magpie (~/.config/magpie/library.json): 合法 http + 已有重复项 dup-existing
    await writeFixtureFile(
      path.join(sandbox.paths.magpieDir(), "library.json"),
      JSON.stringify(
        {
          version: 1,
          mcp: [
            {
              id: "magpie-sse-one",
              name: "magpie-sse-one",
              transport: "sse",
              url: `https://sse.magpie-fixture.invalid/events?api_key=${secretQuerySentinel}`,
            },
            {
              id: "dup-existing",
              name: "dup-existing",
              transport: "http",
              url: "https://existing.fixture.invalid/mcp",
            },
          ],
        },
        null,
        2,
      ),
    );

    const beforeSourceSnapshot = await snapshotDirHashes(sandbox.homeDir);

    const runtime = sandbox.createServer({ initialPort: 0, autoStartHttp: false });
    await runtime.readyPromise;

    // 预置一个既有 MCP 服务用于验证 existing 判重
    await runtime.ctx.config.update("mcp", () => ({
      servers: [
        {
          serverId: "dup-existing",
          name: "dup-existing",
          transport: "http",
          enabled: false,
          url: "https://existing.fixture.invalid/mcp",
          configRevision: 1,
          dependsOnMagpie: false,
          source: "manual",
        },
      ],
      endpoints: {},
    }));

    try {
      // 清空写观测，验证只读预览零写入 ConfigStore / SecretsVault / 源目录
      sandbox.clearWriteEvents();
      const previewRes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {});
      assert.equal(previewRes.ok, true, "pcc.import.preview 必须返回 ok=true");
      assert.equal(sandbox.writeEvents.length, 0, "preview 阶段必须严格 0 磁盘写入");

      const serializedPreview = JSON.stringify(previewRes);
      for (const sentinel of allSentinels) {
        assert.equal(serializedPreview.includes(sentinel), false, `preview 响应严禁泄露敏感哨兵: ${sentinel}`);
      }

      // 核对来源集合（覆盖 6 个 MCP 来源）与各自状态
      const bySource = new Map<string, any>(previewRes.sources.map((s: any) => [s.sourceId, s]));
      assert.equal(bySource.get("agy")?.status, "error", "损坏 JSON 的 Antigravity 仅自身标记 error");
      assert.equal(bySource.get("claude")?.status, "ready", "Claude 来源必须正常可读");
      assert.equal(bySource.get("codex")?.status, "ready", "Codex 来源必须正常可读");
      assert.equal(bySource.get("opencode")?.status, "ready", "OpenCode 来源必须正常可读");
      assert.equal(bySource.get("pi")?.status, "ready", "Pi 来源必须正常可读");
      assert.equal(bySource.get("magpie")?.status, "ready", "Magpie 来源必须正常可读");

      // 核对跨源冲突与已存在判定、userinfo 拒绝、待补凭据标记
      const claudeItems = bySource.get("claude").items as any[];
      const codexItems = bySource.get("codex").items as any[];
      const piItems = bySource.get("pi").items as any[];
      const magpieItems = bySource.get("magpie").items as any[];
      const ocItems = bySource.get("opencode").items as any[];

      assert.equal(
        claudeItems.find((i) => i.safeName === "claude-stdio-alpha")?.status,
        "new",
        "Claude stdio 合法项应标 new",
      );
      assert.equal(
        claudeItems.find((i) => i.safeName === "conflict-srv")?.status,
        "conflict",
        "跨源同名异构 conflict-srv 在 Claude 应标 conflict",
      );
      assert.equal(
        codexItems.find((i) => i.safeName === "conflict-srv")?.status,
        "conflict",
        "跨源同名异构 conflict-srv 在 Codex 应标 conflict",
      );
      assert.equal(
        codexItems.find((i) => i.safeName === "bad_userinfo_srv")?.status,
        "unsupported",
        "含 userinfo 的 URL 必须标 unsupported 拒绝持久化",
      );
      assert.equal(
        piItems.find((i) => i.safeName === "pi-unresolved-env")?.status,
        "needs_credentials",
        "含未解析环境变量引用的 MCP 应标 needs_credentials",
      );
      assert.equal(
        magpieItems.find((i) => i.safeName === "dup-existing")?.status,
        "existing",
        "与现有完全一致的 MCP 应标 existing",
      );
      assert.equal(
        ocItems.some((i) => i.safeName === "oc-local-v1") && ocItems.some((i) => i.safeName === "oc-remote-v2"),
        true,
        "OpenCode 必须同时解析 V1 local 与 V2 remote",
      );

      const rejectedInlineIds = ["inline-secret", "inline-binding", "inline-header", "inline-env", "inline-url", "inline-shell", "inline-shell-binding", "inline-query-key"]; // 一并检查旧、新认证形式
      for (const id of rejectedInlineIds) { // 所有内联密钥表现一致
        assert.equal(claudeItems.find((i) => i.safeName === id)?.status, "unsupported"); // 拒绝导入且不回传参数
      }
      assert.equal(magpieItems.find((i) => i.safeName === "magpie-sse-one")?.status, "unsupported"); // URL 认证查询不可导入

      // 选择可导入条目（跨 Claude, Codex, OpenCode, Pi, Magpie）并提交
      const alphaItem = claudeItems.find((i) => i.safeName === "claude-stdio-alpha");
      const codexHttpItem = codexItems.find((i) => i.safeName === "codex_http");
      const ocLocalItem = ocItems.find((i) => i.safeName === "oc-local-v1");
      const piEnvItem = piItems.find((i) => i.safeName === "pi-unresolved-env");
      const conflictItem = claudeItems.find((i) => i.safeName === "conflict-srv");

      const applyRes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: previewRes.previewToken,
        itemIds: [alphaItem.itemId, codexHttpItem.itemId, ocLocalItem.itemId, piEnvItem.itemId, conflictItem.itemId, claudeItems.find((i) => i.safeName === "plain-shell").itemId, ...rejectedInlineIds.map((id) => claudeItems.find((i) => i.safeName === id).itemId), magpieItems.find((i) => i.safeName === "magpie-sse-one").itemId], // 直接提交拒绝项也不能绕过写入门禁
      });

      assert.equal(applyRes.ok, true, "pcc.import.apply 必须返回 ok=true");
      assert.equal(applyRes.summary.imported, 5, "合法 shell 与其他条目应按禁用态导入"); // 同时验证合法 shell 参数
      assert.equal(applyRes.summary.conflict, 1, "冲突项 conflict-srv 必须默认跳过不覆盖");
      assert.equal(applyRes.summary.unsupported, rejectedInlineIds.length + 1); // 服务端拒绝写入不受 UI 勾选限制

      const serializedApply = JSON.stringify(applyRes);
      for (const sentinel of allSentinels) {
        assert.equal(serializedApply.includes(sentinel), false, `apply 响应严禁泄露敏感哨兵: ${sentinel}`);
      }

      // 核对落盘 ConfigStore("mcp")：全部新导入条目必须为禁用态且明文凭据不进 config.json
      const storedMcp = normalizeMcpStoredConfig(runtime.ctx.config.read("mcp"));
      for (const id of ["claude-stdio-alpha", "codex_http", "oc-local-v1", "pi-unresolved-env"]) {
        const srv = storedMcp.servers.find((s) => s.serverId === id);
        assert.ok(srv, `导入后应存在 serverId=${id}`);
        assert.equal(srv.enabled, false, `新导入条目 ${id} 必须默认保存为禁用态`);
      }
      const rawConfigText = await fs.readFile(sandbox.paths.configPath(), "utf8");
      assert.equal(storedMcp.servers.find((s) => s.serverId === "codex_http")?.url, "https://mcp.codex-fixture.invalid/mcp?view=compact"); // 合法查询原样保存
      assert.deepEqual(storedMcp.servers.find((s) => s.serverId === "plain-shell")?.args, ["-c", shellBody]); // 普通命令体含引号也保持原字节
      for (const sentinel of allSentinels) { // 内联、env/header 及源错误哨兵均不得落盘
        assert.equal(rawConfigText.includes(sentinel), false, "config.json 严禁出现敏感 env/header 明文");
      }
      assert.equal(
        runtime.ctx.secrets.get(storedMcp.servers.find((s) => s.serverId === "claude-stdio-alpha")!.envSecretRefs!.ALPHA_API_KEY!), // 从提交后的配置解析独占引用
        secretEnvSentinel,
        "SecretsVault 必须正确写入敏感环境变量",
      );

      // 重复预览与重复提交幂等验证
      const preview2 = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {});
      const claude2 = preview2.sources.find((s: any) => s.sourceId === "claude").items;
      const alpha2 = claude2.find((i: any) => i.safeName === "claude-stdio-alpha");
      assert.equal(alpha2.status, "existing", "已导入项二次预览应标记 existing");

      const apply2 = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: preview2.previewToken,
        itemIds: [alpha2.itemId],
      });
      assert.equal(apply2.ok, true);
      assert.equal(apply2.summary.imported, 0, "重复提交不得重复新增");
      assert.equal(apply2.summary.existing, 1, "重复提交应返回 existing");

      // 核对所有源配置文件前后 SHA-256 100% 一致（严格只读）
      const afterSourceSnapshot = await snapshotDirHashes(sandbox.homeDir);
      const sourceEntriesBefore = beforeSourceSnapshot.filter((e) => !e.relPath.startsWith(".paseo/control-center/"));
      const sourceEntriesAfter = afterSourceSnapshot.filter((e) => !e.relPath.startsWith(".paseo/control-center/"));
      assert.deepEqual(sourceEntriesAfter, sourceEntriesBefore, "快速导入全过程源配置文件必须 100% 只读零修改");
    } finally {
      await runtime.dispose();
    }
  } finally {
    await sandbox.cleanup();
  }
});

test("TC-QI-08: 预览后单源配置漂移仅该项 stale，其余未变项成功；写入失败清理孤立 SecretRef", async () => {
  const runId = crypto.randomBytes(4).toString("hex");
  const sandbox = await createTestSandbox({ runId: `qi01-stale-${runId}` });
  try {
    await writeFixtureFile(
      sandbox.paths.claudeJsonPath(),
      JSON.stringify({ mcpServers: { "stable-srv": { command: "node", args: ["a.js"] } } }),
    );
    await writeFixtureFile(
      sandbox.paths.piMcpPath(),
      JSON.stringify({
        mcpServers: {
          "drifting-srv": { command: "node", args: ["b.js"], env: { DRIFT_KEY: `sk-drift-${runId}` } },
          "unselected-srv": { command: "node", args: ["c.js"] },
        },
      }),
    );

    const runtime = sandbox.createServer({ initialPort: 0, autoStartHttp: false });
    await runtime.readyPromise;

    try {
      const preview = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {});
      const claudeItem = preview.sources.find((s: any) => s.sourceId === "claude").items[0];
      const piItems = preview.sources.find((s: any) => s.sourceId === "pi").items;
      const driftingItem = piItems.find((i: any) => i.safeName === "drifting-srv");

      // 1. 仅修改选中的 drifting-srv 与未选中的 unselected-srv，stable-srv 不变
      await writeFixtureFile(
        sandbox.paths.piMcpPath(),
        JSON.stringify({
          mcpServers: {
            "drifting-srv": { command: "node", args: ["b-changed.js"], env: { DRIFT_KEY: `sk-drift-new-${runId}` } },
            "unselected-srv": { command: "node", args: ["c-changed.js"] },
          },
        }),
      );

      const applyStale = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: preview.previewToken,
        itemIds: [claudeItem.itemId, driftingItem.itemId],
      });
      assert.equal(applyStale.ok, true);
      assert.equal(applyStale.summary.stale, 1, "变更的选中项必须返回 stale");
      assert.equal(applyStale.summary.imported, 1, "未变更的选中项 stable-srv 必须正常导入");

      // 2. 重新预览并触发配置落盘失败，验证清理本次新增的孤立 SecretRef
      const previewFresh = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {});
      const freshDriftItem = previewFresh.sources
        .find((s: any) => s.sourceId === "pi")
        .items.find((i: any) => i.safeName === "drifting-srv");

      const originalUpdate = runtime.ctx.config.update.bind(runtime.ctx.config);
      (runtime.ctx.config as { update: typeof runtime.ctx.config.update }).update = async () => {
        throw new Error("INJECTED_CONFIG_WRITE_FAIL");
      };

      try {
        const applyFail = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
          previewToken: previewFresh.previewToken,
          itemIds: [freshDriftItem.itemId],
        });
        assert.equal(applyFail.ok, false, "配置落盘失败应返回 ok=false");
        assert.equal(
          runtime.ctx.secrets.listRefs().some((ref) => ref.startsWith("mcp:drifting-srv:")), // 同时检查旧式和独占格式的孤儿引用
          false,
          "写入 config.json 失败后必须清理本次新增的孤立 SecretRef",
        );
      } finally {
        (runtime.ctx.config as { update: typeof runtime.ctx.config.update }).update = originalUpdate;
      }
    } finally {
      await runtime.dispose();
    }
  } finally {
    await sandbox.cleanup();
  }
});

test("TC-QI-05/06/边界: 并发 pcc.import.apply 锁内判重、同源同名异构冲突及 opencode.jsonc 优先级", async () => { // 补充 QI-01 并发写锁、同源冲突与 JSONC 优先级边界验证
  const runId = crypto.randomBytes(4).toString("hex");
  const sandbox = await createTestSandbox({ runId: `qi01-edge-${runId}` });
  try {
    // 1. OpenCode 同级同时存在 opencode.json 与 opencode.jsonc（带注释与尾逗号），应优先读取 opencode.jsonc
    const ocDir = path.dirname(sandbox.paths.opencodeConfigPath());
    await writeFixtureFile(
      path.join(ocDir, "opencode.json"),
      JSON.stringify({
        mcp: {
          "oc-from-json": { type: "remote", url: "https://json-only.invalid/mcp" },
        },
      }),
    );
    await writeFixtureFile(
      path.join(ocDir, "opencode.jsonc"),
      `{
        // OpenCode JSONC 优先于同级 opencode.json
        "mcp": {
          "oc-from-jsonc": {
            "type": "remote",
            "url": "https://jsonc-priority.invalid/mcp",
          },
        },
      }`,
    );

    // 2. 同源（Magpie library.json）内存在同规范化键但异构配置的两条记录，应全部标 conflict
    await writeFixtureFile(
      path.join(sandbox.paths.magpieDir(), "library.json"),
      JSON.stringify({
        version: 1,
        mcp: [
          { id: "same-src-dup", name: "same-src-dup", transport: "http", url: "https://one.invalid/mcp" },
          { id: " Same-Src-Dup ", name: "Same-Src-Dup", transport: "http", url: "https://two.invalid/mcp" },
          { id: "concurrent-target", name: "concurrent-target", transport: "stdio", command: "node", args: ["c.js"] },
        ],
      }),
    );

    const runtime = sandbox.createServer({ initialPort: 0, autoStartHttp: false });
    await runtime.readyPromise;
    try {
      const preview = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {});
      assert.equal(preview.ok, true);

      const ocItems = preview.sources.find((s: any) => s.sourceId === "opencode").items as any[];
      assert.equal(ocItems.some((i) => i.safeName === "oc-from-jsonc"), true, "同级存在 opencode.jsonc 时必须优先读取 JSONC");
      assert.equal(ocItems.some((i) => i.safeName === "oc-from-json"), false, "JSONC 优先时不得混入低优先级 opencode.json");

      const magpieItems = preview.sources.find((s: any) => s.sourceId === "magpie").items as any[];
      const sameSrcConflicts = magpieItems.filter((i) => i.normalizedKey === "same-src-dup");
      assert.equal(sameSrcConflicts.length, 2);
      assert.equal(sameSrcConflicts.every((i) => i.status === "conflict"), true, "同源同名异构条目必须全部标记 conflict");

      // 3. 对同一项并发发起两次 pcc.import.apply：首次导入，第二次在写锁内判定 existing
      const targetItem = magpieItems.find((i) => i.safeName === "concurrent-target");
      const [resA, resB] = await Promise.all([
        sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
          previewToken: preview.previewToken,
          itemIds: [targetItem.itemId],
        }),
        sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
          previewToken: preview.previewToken,
          itemIds: [targetItem.itemId],
        }),
      ]);
      assert.equal(resA.ok, true);
      assert.equal(resB.ok, true);
      assert.equal(resA.summary.imported + resB.summary.imported, 1, "并发双提交同一配置只能成功导入 1 次");
      assert.equal(resA.summary.existing + resB.summary.existing, 1, "并发后落锁方必须判定为 existing");
    } finally {
      await runtime.dispose();
    }
  } finally {
    await sandbox.cleanup();
  }
});

test("TC-QI-04/07 (Provider): 7 源 Provider 只读发现、CC Switch WAL 只读快照、Magpie 多 Key/off、OAuth 隔离与待补凭据安全回路", async () => { // QI-02 RED 基线：覆盖全部 Provider 来源与安全边界
  const runId = crypto.randomBytes(4).toString("hex");
  const ccClaudeKey = `sk-cc-claude-${runId}`;
  const ccCodexKey = `sk-cc-codex-${runId}`;
  const ccGeminiKey = `sk-cc-gemini-${runId}`;
  const ccOcKey = `sk-cc-oc-${runId}`;
  const magpieK1 = `sk-mp-k1-${runId}`;
  const magpieK2 = `sk-mp-k2-${runId}`;
  const magpieKOff = `sk-mp-off-${runId}`;
  const magpieV1Key = `sk-mp-v1-${runId}`;
  const cliClaudeKey = `sk-cli-claude-${runId}`;
  const cliCodexKey = `sk-cli-codex-${runId}`;
  const cliOcKey = `sk-cli-oc-${runId}`;
  const cliPiKey = `sk-cli-pi-${runId}`;
  const cliPaseoKey = `sk-cli-paseo-${runId}`;
  const oauthLeakSentinel = `OAUTH_SECRET_MUST_NOT_LEAK_${runId}`;
  const userinfoSecret = `u-sec-${runId}:p-sec-${runId}`;
  const allProviderSentinels = [
    ccClaudeKey,
    ccCodexKey,
    ccGeminiKey,
    ccOcKey,
    magpieK1,
    magpieK2,
    magpieKOff,
    magpieV1Key,
    cliClaudeKey,
    cliCodexKey,
    cliOcKey,
    cliPiKey,
    cliPaseoKey,
    oauthLeakSentinel,
    userinfoSecret,
  ];

  const sandbox = await createTestSandbox({ runId: `qi02-providers-${runId}` });
  const ccDir = path.join(sandbox.homeDir, ".cc-switch");
  try {
    // 1. CC Switch (~/.cc-switch/cc-switch.db): 主库 + 未 checkpoint WAL + 只读权限 (0o444 / dir 0o555)
    await fs.mkdir(ccDir, { recursive: true });
    const ccDbPath = path.join(ccDir, "cc-switch.db");
    const db = new DatabaseSync(ccDbPath);
    db.exec("PRAGMA journal_mode=WAL;");
    db.exec(
      "CREATE TABLE providers (id TEXT NOT NULL, app_type TEXT NOT NULL, name TEXT NOT NULL, settings_config TEXT NOT NULL, meta TEXT, PRIMARY KEY (id, app_type));",
    );
    const insertStmt = db.prepare(
      "INSERT INTO providers (id, app_type, name, settings_config, meta) VALUES (?, ?, ?, ?, ?)",
    );
    // 先插入前三条再 checkpoint，最后一条留在未 checkpoint 的 WAL 中以核验 WAL 一致快照读取
    insertStmt.run(
      "cc-claude-1",
      "claude",
      "CC Claude Relay",
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "https://cc-claude.fixture.invalid",
          ANTHROPIC_MODEL: "claude-sonnet-4-5",
          ANTHROPIC_API_KEY: ccClaudeKey,
        },
      }),
      JSON.stringify({ apiFormat: "anthropic" }),
    );
    insertStmt.run(
      "cc-claude-bearer-only",
      "claude",
      "CC Claude Bearer Only",
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "https://cc-bearer.fixture.invalid",
          ANTHROPIC_AUTH_TOKEN: ccClaudeKey,
        },
      }),
      null,
    );
    insertStmt.run(
      "cc-codex-1",
      "codex",
      "CC Codex Relay",
      JSON.stringify({
        config: [
          'model_provider = "relay"',
          'model = "gpt-5-codex"',
          "[model_providers.relay]",
          'base_url = "https://cc-codex.fixture.invalid/v1"',
          'wire_api = "responses"',
        ].join("\n"),
        auth: { OPENAI_API_KEY: ccCodexKey },
      }),
      null,
    );
    insertStmt.run(
      "cc-userinfo-bad",
      "opencode",
      "CC Userinfo Bad",
      JSON.stringify({
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: `https://${userinfoSecret}@bad.invalid/v1`, apiKey: ccOcKey },
      }),
      null,
    );
    insertStmt.run("cc-corrupt-row", "claude", "CC Corrupt Row", "{not-valid-json", null);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    // 以下两行故意留在未 checkpoint 的 -wal 文件中
    insertStmt.run(
      "cc-gemini-wal",
      "gemini",
      "CC Gemini WAL",
      JSON.stringify({
        env: {
          GOOGLE_GEMINI_BASE_URL: "https://cc-gemini.fixture.invalid",
          GEMINI_API_KEY: ccGeminiKey,
          GEMINI_MODEL: "gemini-2.5-pro",
        },
      }),
      null,
    );
    insertStmt.run(
      "cc-oc-wal",
      "opencode",
      "CC OpenCode WAL",
      JSON.stringify({
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: "https://cc-oc.fixture.invalid/v1", apiKey: ccOcKey },
        models: { "deepseek-chat": { name: "DeepSeek Chat" } },
      }),
      null,
    );
    // 确保 -wal 与 -shm 落盘存在后直接置只读（跳过 close 的自动 checkpoint，保留真实未合并 WAL）
    const walStat = await fs.stat(`${ccDbPath}-wal`).catch(() => null);
    assert.ok(walStat && walStat.size > 0, "测试夹具必须包含非空未 checkpoint 的 -wal 文件");
    for (const f of [ccDbPath, `${ccDbPath}-wal`, `${ccDbPath}-shm`]) {
      await fs.chmod(f, 0o444).catch(() => undefined);
    }
    await fs.chmod(ccDir, 0o555);

    // 2. Magpie (~/.config/magpie/providers.json + logins.json + 损坏的 library.json 验证两类互不影响)
    await writeFixtureFile(
      path.join(sandbox.paths.magpieDir(), "providers.json"),
      JSON.stringify({
        providers: [
          {
            id: "mp-multi",
            name: "Magpie Multi",
            chat: "https://mp-multi.fixture.invalid/v1",
            models: ["gpt-4o"],
            keys: [
              { id: "primary", name: "Primary", key: magpieK1, protocol: "chat" },
              { id: "backup", name: "Backup", key: magpieK2, protocol: "chat" },
              { id: "paused", name: "Paused", key: magpieKOff, protocol: "off" },
            ],
          },
          {
            id: "mp-v1-legacy",
            name: "Magpie V1",
            key: magpieV1Key,
            responses: "https://mp-v1.fixture.invalid/v1",
            models: ["o3-mini"],
          },
          {
            id: "mp-bearer-anthropic",
            name: "Magpie Anthropic Bearer-only", // 标签保留协议说明，同时避开 Bearer 令牌形态
            key: magpieK1,
            anthropic: "https://mp-anth.fixture.invalid",
            authHeader: "bearer",
          },
          {
            id: "mp-missing-key",
            name: "Magpie Missing Key",
            gemini: "https://mp-gem.fixture.invalid",
            models: ["gemini-2.5-flash"],
          },
        ],
      }),
    );
    await writeFixtureFile(
      path.join(sandbox.paths.magpieDir(), "logins.json"),
      JSON.stringify({ codex: { access_token: oauthLeakSentinel } }),
    );
    await writeFixtureFile(path.join(sandbox.paths.magpieDir(), "library.json"), "{broken-magpie-mcp-json");

    // 3. Claude Code (~/.claude/settings.json)
    await writeFixtureFile(
      sandbox.paths.claudeSettingsPath(),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "https://cli-claude.fixture.invalid",
          ANTHROPIC_MODEL: "claude-opus-4-1",
          ANTHROPIC_API_KEY: cliClaudeKey,
        },
      }),
    );

    // 4. Codex (~/.codex/config.toml): 静态 Key + 环境变量引用待补凭据
    await writeFixtureFile(
      sandbox.paths.codexConfigPath(),
      [
        'model_provider = "cli_codex_chat"',
        'model = "gpt-5"',
        "[model_providers.cli_codex_chat]",
        'base_url = "https://cli-codex.fixture.invalid/v1"',
        'wire_api = "chat"',
        `experimental_bearer_token = "${cliCodexKey}"`,
        "",
        "[model_providers.cli_codex_env]",
        'base_url = "https://cli-codex-env.fixture.invalid/v1"',
        'wire_api = "responses"',
        'env_key = "UNRESOLVED_CODEX_KEY"',
        "",
      ].join("\n"),
    );

    // 5. OpenCode (~/.config/opencode/opencode.json)
    await writeFixtureFile(
      sandbox.paths.opencodeConfigPath(),
      JSON.stringify({
        provider: {
          oc_anth: {
            npm: "@ai-sdk/anthropic",
            name: "OC Anthropic",
            options: { baseURL: "https://cli-oc.fixture.invalid", apiKey: cliOcKey },
            models: { "claude-3-7-sonnet": { name: "Sonnet" } },
          },
        },
      }),
    );

    // 6. Pi (~/.pi/agent/models.json)
    await writeFixtureFile(
      sandbox.paths.piModelsPath(),
      JSON.stringify({
        providers: {
          pi_relay: {
            baseUrl: "https://cli-pi.fixture.invalid/v1",
            api: "openai-completions",
            apiKey: cliPiKey,
            models: [{ id: "pi-gpt" }],
          },
        },
      }),
    );

    // 7. Paseo (~/.paseo/config.json): 自定义端点 + 普通内建项
    await writeFixtureFile(
      sandbox.paths.paseoConfigPath(),
      JSON.stringify({
        agents: {
          metadataGeneration: {
            providers: [
              { provider: "codex", model: "gpt-5" },
              {
                provider: "openai_chat",
                name: "Paseo Custom Relay",
                baseUrl: "https://cli-paseo.fixture.invalid/v1",
                apiKey: cliPaseoKey,
                model: "paseo-mini",
              },
            ],
          },
        },
      }),
    );

    const beforeSourceSnapshot = await snapshotDirHashes(sandbox.homeDir);

    const runtime = sandbox.createServer({ initialPort: 0, autoStartHttp: false });
    await runtime.readyPromise;

    // 预置原有账号验证导入后与原账号并存兼容
    const legacyUpsert = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.upsert_account", {
      label: "Legacy Existing Account",
      protocol: "openai_chat",
      baseUrl: "https://legacy.fixture.invalid/v1",
      apiKey: `sk-legacy-${runId}`,
      models: ["legacy-model"],
    });
    assert.equal(legacyUpsert.ok, true);

    try {
      sandbox.clearWriteEvents();
      const preview = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {
        kinds: ["provider"],
      });
      assert.equal(preview.ok, true);
      assert.equal(sandbox.writeEvents.length, 0, "Provider 只读预览阶段必须严格 0 磁盘写入");

      const serializedPreview = JSON.stringify(preview);
      for (const s of allProviderSentinels) {
        assert.equal(serializedPreview.includes(s), false, `Provider preview 严禁泄露哨兵: ${s}`);
      }

      const bySource = new Map<string, any>(preview.sources.map((s: any) => [s.sourceId, s]));
      for (const sid of ["cc_switch", "magpie", "claude", "codex", "opencode", "pi", "paseo"]) {
        assert.equal(bySource.get(sid)?.status, "ready", `来源 ${sid} 应返回 ready`);
      }

      const ccItems = bySource.get("cc_switch").items as any[];
      assert.equal(ccItems.some((i) => i.safeName === "CC Gemini WAL" && i.status === "new"), true, "必须从 WAL 读出 CC Gemini WAL");
      assert.equal(ccItems.some((i) => i.safeName === "CC OpenCode WAL" && i.status === "new"), true, "必须从 WAL 读出 CC OpenCode WAL");
      assert.equal(ccItems.find((i) => i.safeName === "CC Claude Bearer Only")?.status, "unsupported", "Bearer-only Anthropic 必须标 unsupported");
      assert.equal(ccItems.find((i) => i.safeName === "CC Userinfo Bad")?.status, "unsupported", "userinfo URL 必须标 unsupported");
      assert.equal(ccItems.some((i) => i.safeName === "CC Corrupt Row" && i.status === "unsupported"), true, "坏 JSON 行应独立标 unsupported 不影响其他行");

      const mpItems = bySource.get("magpie").items as any[];
      const mpMultiItems = mpItems.filter((i) => i.safeName.startsWith("Magpie Multi"));
      assert.equal(mpMultiItems.length, 3, "Magpie 多 Key + off 必须生成 3 个独立候选，不得合并");
      assert.equal(mpMultiItems.some((i) => i.sourceDisabled === true && i.status === "new"), true, "Magpie off key 必须保留 sourceDisabled=true");
      assert.equal(mpItems.find((i) => i.safeName === "Magpie Anthropic Bearer-only")?.status, "unsupported"); // 仍覆盖同一 Bearer-only 拒绝行为
      assert.equal(mpItems.find((i) => i.safeName === "Magpie Missing Key")?.status, "needs_credentials");

      const codexItems = bySource.get("codex").items as any[];
      assert.equal(codexItems.some((i) => i.status === "needs_credentials"), true, "Codex env_key 必须标 needs_credentials");

      // 批量选择 7 源合法与待补凭据条目（含 off 禁用项）
      const selectedIds = [
        ...ccItems.filter((i) => i.selectable).map((i) => i.itemId),
        ...mpItems.filter((i) => i.selectable).map((i) => i.itemId),
        ...(bySource.get("claude").items as any[]).filter((i) => i.selectable).map((i) => i.itemId),
        ...codexItems.filter((i) => i.selectable).map((i) => i.itemId),
        ...(bySource.get("opencode").items as any[]).filter((i) => i.selectable).map((i) => i.itemId),
        ...(bySource.get("pi").items as any[]).filter((i) => i.selectable).map((i) => i.itemId),
        ...(bySource.get("paseo").items as any[]).filter((i) => i.selectable).map((i) => i.itemId),
      ];
      assert.ok(selectedIds.length >= 12);

      const applyRes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: preview.previewToken,
        itemIds: selectedIds,
      });
      assert.equal(applyRes.ok, true);
      assert.equal(applyRes.summary.imported, selectedIds.length);
      assert.equal(JSON.stringify(applyRes).includes(oauthLeakSentinel), false);

      const listAfter = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.list", {});
      assert.equal(
        listAfter.accounts.some((a: any) => a.accountId === legacyUpsert.account.accountId),
        true,
        "原有账号必须完整保留",
      );
      const missingKeyAcct = listAfter.accounts.find((a: any) => a.label === "Magpie Missing Key");
      assert.ok(missingKeyAcct, "缺凭据 Provider 必须落盘可见");
      assert.equal(missingKeyAcct.disabled, true, "缺凭据 Provider 必须保存为禁用态");
      assert.equal(missingKeyAcct.needsCredentials, true, "缺凭据 Provider 必须标记 needsCredentials");

      // 首次填入有效 Key 前禁止启用或加入路由组
      const toggleReject = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.toggle_account", {
        accountId: missingKeyAcct.accountId,
        disabled: false,
      });
      assert.equal(toggleReject.ok, false, "缺凭据账号不得直接启用");
      const groupReject = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.upsert_group", {
        name: "grp-missing-key",
        modelAlias: "alias-missing",
        members: [{ accountId: missingKeyAcct.accountId, upstreamModel: "gemini-2.5-flash" }],
      });
      assert.equal(groupReject.ok, false, "缺凭据账号不得加入路由组");

      // 补全凭据后允许启用并加入路由组
      const fillKeyRes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.upsert_account", {
        accountId: missingKeyAcct.accountId,
        label: missingKeyAcct.label,
        protocol: missingKeyAcct.protocol,
        baseUrl: missingKeyAcct.baseUrl,
        apiKey: `sk-filled-${runId}`,
        models: missingKeyAcct.models,
        disabled: false,
      });
      assert.equal(fillKeyRes.ok, true);
      assert.equal(fillKeyRes.account.disabled, false);
      assert.equal(fillKeyRes.account.needsCredentials, false);

      // 核对 Magpie off 保留禁用
      const mpOffAcct = listAfter.accounts.find((a: any) => a.label.includes("Paused"));
      assert.ok(mpOffAcct);
      assert.equal(mpOffAcct.disabled, true, "Magpie off key 必须保留为禁用态");

      // 核对来源 SHA-256 100% 一致（含只读 ~/.cc-switch）
      const afterSourceSnapshot = await snapshotDirHashes(sandbox.homeDir);
      const sourceEntriesBefore = beforeSourceSnapshot.filter((e) => !e.relPath.startsWith(".paseo/control-center/"));
      const sourceEntriesAfter = afterSourceSnapshot.filter((e) => !e.relPath.startsWith(".paseo/control-center/"));
      assert.deepEqual(sourceEntriesAfter, sourceEntriesBefore, "7 源导入全过程所有源配置文件与 DB/WAL 必须零修改");
    } finally {
      db.close();
      await fs.chmod(ccDir, 0o755).catch(() => undefined);
      await runtime.dispose();
    }
  } finally {
    await fs.chmod(ccDir, 0o755).catch(() => undefined);
    await sandbox.cleanup();
  }
});

test("TC-QI-05/07/08 (Provider 边界): 缺 sidecar 只失败单源、老库无 meta 列兼容、混选 MCP+Provider 失败清理孤立 SecretRef", async () => { // QI-02 RED 边界测试
  const runId = crypto.randomBytes(4).toString("hex");
  const sandbox = await createTestSandbox({ runId: `qi02-edge-${runId}` });
  const ccDir = path.join(sandbox.homeDir, ".cc-switch");
  const ccDbPath = path.join(ccDir, "cc-switch.db");
  try {
    // 1. 构造含不可读 sidecar (-wal chmod 0o000) 的 CC Switch 场景 + 正常 Magpie MCP/Provider
    await fs.mkdir(ccDir, { recursive: true });
    const db = new DatabaseSync(ccDbPath);
    db.exec("PRAGMA journal_mode=WAL;");
    db.exec("CREATE TABLE providers (id TEXT NOT NULL, app_type TEXT NOT NULL, name TEXT NOT NULL, settings_config TEXT NOT NULL, PRIMARY KEY (id, app_type));");
    db.prepare("INSERT INTO providers (id, app_type, name, settings_config) VALUES (?, ?, ?, ?)").run(
      "old-schema-row",
      "claude",
      "Old Schema Claude",
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://old-cc.invalid", ANTHROPIC_API_KEY: `sk-old-${runId}` } }),
    );
    db.close();
    await writeFixtureFile(`${ccDbPath}-wal`, "unreadable-wal-bytes", 0o000);

    await writeFixtureFile(
      path.join(sandbox.paths.magpieDir(), "library.json"),
      JSON.stringify({ mcp: [{ id: "mix-mcp", name: "mix-mcp", transport: "stdio", command: "node", args: ["m.js"] }] }),
    );
    await writeFixtureFile(
      path.join(sandbox.paths.magpieDir(), "providers.json"),
      JSON.stringify({
        providers: [{ id: "mix-prov", name: "Mix Prov", key: `sk-mix-${runId}`, chat: "https://mix.invalid/v1" }],
      }),
    );

    const runtime = sandbox.createServer({ initialPort: 0, autoStartHttp: false });
    await runtime.readyPromise;
    try {
      const previewBrokenWal = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {});
      const ccBroken = previewBrokenWal.sources.find((s: any) => s.sourceId === "cc_switch");
      assert.equal(ccBroken.status, "error", "不可访问 -wal sidecar 必须明确返回 cc_switch error 而不忽略 WAL");
      assert.equal(
        previewBrokenWal.sources.find((s: any) => s.sourceId === "magpie")?.status,
        "ready",
        "cc_switch 失败不得影响 Magpie 等其他来源",
      );

      // 恢复并移除损坏 sidecar 验证老库无 meta 列可正常读取
      await fs.chmod(`${ccDbPath}-wal`, 0o644).catch(() => undefined);
      await fs.rm(`${ccDbPath}-wal`, { force: true });

      const previewMixed = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {});
      const ccOk = previewMixed.sources.find((s: any) => s.sourceId === "cc_switch");
      assert.equal(ccOk.status, "ready", "无 meta 列的老库应兼容读取");
      assert.equal(ccOk.items[0]?.safeName, "Old Schema Claude");

      // 注入落盘失败，验证混合批次新增的 provider SecretRef 也被清理
      const originalUpdate = runtime.ctx.config.update.bind(runtime.ctx.config);
      (runtime.ctx.config as { update: typeof runtime.ctx.config.update }).update = async () => {
        throw new Error("INJECTED_MIXED_WRITE_FAIL");
      };
      try {
        const magpieMixItems = previewMixed.sources
          .find((s: any) => s.sourceId === "magpie")
          .items.filter((i: any) => i.selectable)
          .map((i: any) => i.itemId);
        const failRes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
          previewToken: previewMixed.previewToken,
          itemIds: magpieMixItems,
        });
        assert.equal(failRes.ok, false);
        assert.equal(
          runtime.ctx.secrets.listRefs().some((r) => r.startsWith("provider:")),
          false,
          "Provider 写盘失败后必须清理本次新增孤立 SecretRef",
        );
      } finally {
        (runtime.ctx.config as { update: typeof runtime.ctx.config.update }).update = originalUpdate;
      }
      const mixSelection = previewMixed.sources.find((source: any) => source.sourceId === "magpie").items // 复用失败前同一混选预览
        .filter((item: any) => item.selectable).map((item: any) => item.itemId); // 只选合成的 MCP 与 Provider
      const beforeRetry = runtime.ctx.config.getConfigVersion(); // 记录重试前配置写入边界
      const retryInput = { previewToken: previewMixed.previewToken, itemIds: mixSelection }; // 原令牌可在写盘失败后重试
      const [firstRetry, concurrentRetry] = await Promise.all([ // 同时提交相同混选候选
        sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", retryInput), // 两分区一并保存
        sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", retryInput), // 重试应在写锁内转为已有
      ]); // 验证 Vault 清理后可安全重试
      assert.equal(firstRetry.summary.imported, 2, "写失败后 MCP 与 Provider 均可重新导入"); // 不能留下半批配置
      assert.equal(concurrentRetry.summary.existing, 2, "并发重试两类候选均幂等"); // 不重复新增两类资源
      assert.equal(runtime.ctx.config.getConfigVersion(), beforeRetry + 1, "混选重试仅一次原子配置写入"); // 其余写入均幂等跳过
    } finally {
      await runtime.dispose();
    }
  } finally {
    await fs.chmod(`${ccDbPath}-wal`, 0o644).catch(() => undefined);
    await sandbox.cleanup();
  }
});

test("QI-03 CR2 · 快速导入失败保留 Legacy 使用的 Vault 引用", async () => { // 复用持久引用不能改写既有密钥
  const sandbox = await createTestSandbox(); // 每个入口使用隔离配置文件
  try {
    await writeFixtureFile(sandbox.paths.claudeJsonPath(), JSON.stringify({ mcpServers: { incoming: { command: "node", env: { API_KEY: "fixture-new" } } } })); // 构造会撞旧引用名的来源
    const runtime = sandbox.createServer({ initialPort: 0, autoStartHttp: false }); // 保持测试无外部请求
    await runtime.readyPromise; // 等待 ConfigStore 与 Vault 初始化
    const ref = "mcp:incoming:env:API_KEY"; // 模拟旧配置依据的确定性引用
    await runtime.ctx.secrets.set(ref, "mcp_secret", "fixture-old"); // 预置该引用的原值
    await runtime.ctx.config.update("mcp", () => ({ servers: [{ serverId: "existing", transport: "stdio", command: "node", envSecretRefs: { API_KEY: ref } }] })); // 旧条目仍在使用该值
    const rpc = (name: string, input: object = {}) => sandbox.host.invokeRpc<object, any>(name, input); // 经真实契约调用
    const preview = await rpc("pcc.import.preview"); // 取得选中项
    const item = preview.sources.find((source: any) => source.sourceId === "claude").items[0]; // 定位导入候选
    runtime.ctx.config.update = async () => { throw new Error("SYNTHETIC_CONFIG_FAILURE"); }; // 让 Vault 写入后的配置提交失败
    assert.equal((await rpc("pcc.import.apply", { previewToken: preview.previewToken, itemIds: [item.itemId] })).ok, false); // 确认故障已触发
    assert.equal(runtime.ctx.secrets.get(ref), "fixture-old"); // 历史凭据原样保留
    assert.deepEqual(runtime.ctx.secrets.listRefs().filter((key) => key.startsWith("mcp:")), [ref]); // 本轮引用全部清理
  } finally { // 独立回收
    await sandbox.cleanup(); // 清理本测试沙箱
  }
});

test("QI-03 CR3 · MCP 缺凭据不能启用或连接，经既有入口补齐后可启用", async () => { // 覆盖存储、启用、连接及凭据编辑链路
  const sandbox = await createTestSandbox({ extraEnv: { QI_RUNTIME_HEADER: "fixture-live" } }); // 匿名环境也用于识别误展开
  const wire: Array<http.IncomingHttpHeaders> = []; // 收集匿名上游实际观察到的认证头
  const upstream = http.createServer((req, res) => { // 只在真实回环端口应答，不连接外部站点
    wire.push(req.headers); // 保存本次握手的解引用结果
    res.writeHead(403).end(); // 握手已经观察到，无需实现完整 MCP 协议
  }); // 创建匿名且可回收的上游
  try {
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve)); // OS 分配独立回环端口
    const address = upstream.address(); // 获取实际测试地址
    assert.ok(address && typeof address === "object"); // 必须是 TCP 监听
    await writeFixtureFile(sandbox.paths.codexConfigPath(), `[mcp_servers.pending]\nurl = "http://127.0.0.1:${address.port}/mcp"\nhttp_headers = { Authorization = "Bearer \${QI_MISSING}", "X-Other" = "{env:QI_RUNTIME_HEADER}" }\n`); // 源引用同时覆盖两种格式
    const runtime = sandbox.createServer({ initialPort: 0, autoStartHttp: false }); // 无需网关监听
    await runtime.readyPromise; // 等待管理入口可用
    const rpc = (name: string, input: object = {}) => sandbox.host.invokeRpc<object, any>(name, input); // 调用真实管理 RPC
    const preview = await rpc("pcc.import.preview"); // 扫描匿名来源
    const item = preview.sources.find((source: any) => source.sourceId === "codex").items[0]; // 取得待补条目
    assert.equal((await rpc("pcc.import.apply", { previewToken: preview.previewToken, itemIds: [item.itemId] })).summary.imported, 1); // 禁用态允许保存
    const saved = normalizeMcpStoredConfig(runtime.ctx.config.read("mcp")).servers[0]!; // 读取提交结果
    assert.equal((await rpc("pcc.mcp.set_server_enabled", { serverId: "pending", enabled: true })).code, "MCP_CREDENTIALS_REQUIRED"); // 未解析时手动启用被拒
    assert.equal(saved.needsCredentials, true); // 原始待补状态持久化
    const pool = getMcpModuleController(runtime.ctx)!.pool; // 使用正常连接池入口
    await assert.rejects(pool.ensureConnectedAndSynced({ ...saved, enabled: true }), /MCP_CREDENTIALS_REQUIRED/); // 绕过管理面仍拒绝连接
    assert.equal(wire.length, 0); // 在修复凭据前真实上游不收到请求
    assert.deepEqual((await rpc("pcc.mcp.list")).servers[0].missingCredentials, [{ scope: "header", key: "Authorization" }]); // 仅暴露所需字段名
    const literal = " fixture-${QI_RUNTIME_HEADER}-{env:QI_UNSET} "; // 合成令牌包含首尾空白和两种字面占位符
    assert.equal((await rpc("pcc.mcp.upsert_server", { serverId: "pending", credentials: { headers: { Authorization: literal } } })).ok, true); // 复用原编辑入口
    const patched = normalizeMcpStoredConfig(runtime.ctx.config.read("mcp")).servers[0]!; // 读取真实 RPC 保存的引用
    assert.equal(runtime.ctx.secrets.get(patched.headerSecretRefs!.Authorization!), `Bearer ${literal}`); // 原认证方案保留，输入每个字符也保留
    assert.equal((await rpc("pcc.mcp.set_server_enabled", { serverId: "pending", enabled: true })).ok, true); // 补全后可以启用
    assert.equal(wire[0]?.authorization, `Bearer ${literal.trimEnd()}`); // HTTP 规范化尾空白，Vault 内保留原字节且不展开占位符
    assert.equal(wire[0]?.["x-other"], "fixture-live"); // 从宿主环境解析的值在实际请求中替代占位符
    const ready = normalizeMcpStoredConfig(runtime.ctx.config.read("mcp")).servers[0]!; // 验证写入不覆盖已有配置
    assert.equal(ready.headers?.["X-Other"], "{env:QI_RUNTIME_HEADER}"); // 保留已能从环境解析的引用
    assert.equal(runtime.ctx.secrets.get(ready.headerSecretRefs!.Authorization!), `Bearer ${literal}`); // 启用和建连后 Vault 仍保留精确值
  } finally { // 释放连接池与沙箱
    await sandbox.cleanup(); // 清除测试凭据
    await new Promise<void>((resolve) => upstream.close(() => resolve())); // 严格释放匿名回环监听
  }
});

test("QI-03 CR5 · 单项 Vault 写入失败后仍提交其余 MCP", async () => { // 捕获局部故障导致整批丢失的回归
  const sandbox = await createTestSandbox(); // 仅读写匿名夹具
  try {
    await writeFixtureFile(sandbox.paths.claudeJsonPath(), JSON.stringify({ mcpServers: {
      broken: { command: "node", env: { FIRST_TOKEN: "fixture-first", SECOND_TOKEN: "fixture-fails" } }, // 先成功写一项再触发故障
      healthy: { command: "node", env: { API_KEY: "fixture-safe" } }, // 其余合法项携带独立引用
    } })); // 保存匿名源配置
    const runtime = sandbox.createServer({ initialPort: 0, autoStartHttp: false }); // 保持端口隔离
    await runtime.readyPromise; // 等待初始化
    const set = runtime.ctx.secrets.set.bind(runtime.ctx.secrets); // 保留真实 Vault 实现
    runtime.ctx.secrets.set = async (ref, kind, value) => { // 只在指定字段触发故障
      if (value === "fixture-fails") throw new Error("SYNTHETIC_VAULT_FAILURE"); // 可控单项故障
      await set(ref, kind, value); // 其他字段走实际落盘
    }; // 注入故障结束
    const rpc = (name: string, input: object = {}) => sandbox.host.invokeRpc<object, any>(name, input); // 通过契约执行
    const preview = await rpc("pcc.import.preview"); // 读取两个候选
    const items = preview.sources.find((source: any) => source.sourceId === "claude").items; // 选择同源两项
    const result = await rpc("pcc.import.apply", { previewToken: preview.previewToken, itemIds: items.map((i: any) => i.itemId) }); // 一次确认
    assert.equal(result.ok, true); // 单条失败仍返回逐项结果
    assert.equal(result.summary.failed, 1); // 准确报告失败
    assert.deepEqual(normalizeMcpStoredConfig(runtime.ctx.config.read("mcp")).servers.map((server) => server.serverId), ["healthy"]); // 只有成功条目进入配置
    assert.equal(runtime.ctx.secrets.listRefs().some((ref) => ref.startsWith("mcp:broken:")), false); // 清理此前已写入的孤立引用
  } finally { // 回收沙箱
    await sandbox.cleanup(); // 关闭并清除测试数据
  }
});

test("QI-03 CR2 · 三个 MCP 写入入口经过同一提交边界", { timeout: 5000 }, async () => { // 用可控 Vault 门闩验证实际入口顺序
  const sandbox = await createTestSandbox(); // 将源配置与 Vault 隔离
  const release = createDeferred(); // 无论断言是否成功都释放写队列
  try {
    await writeFixtureFile(sandbox.paths.claudeJsonPath(), JSON.stringify({ mcpServers: { quick: { command: "node", env: { API_KEY: "fixture-quick" } } } })); // 夹具只含匿名凭据
    await writeFixtureFile(path.join(sandbox.paths.magpieDir(), "library.json"), JSON.stringify({ mcp: [{ id: "legacy", name: "legacy", transport: "stdio", command: "node", env: { API_KEY: "fixture-legacy" } }] })); // 通过旧 Magpie 实际解析夹具
    const runtime = sandbox.createServer({ initialPort: 0, autoStartHttp: false }); // 各写入口共享同一个 ConfigStore
    await runtime.readyPromise; // 等待启动
    const rpc = (name: string, input: object = {}) => sandbox.host.invokeRpc<object, any>(name, input); // 统一走真实契约
    const preview = await rpc("pcc.import.preview"); // 快速导入先取得预览
    const item = preview.sources.find((source: any) => source.sourceId === "claude").items[0]; // 选择快速导入项
    const importer = getMcpModuleController(runtime.ctx)!.importer; // 保留真实导入写路径，只让来源预读可控
    const legacySource = await importer.preview(); // 使用实际解析器生成旧入口输入
    importer.preview = async () => legacySource; // 移除夹具磁盘调度对门闩顺序的影响
    const entered = createDeferred(); // 等待快速导入抵达 Vault
    const writes: string[] = []; // 记录真实提交顺序
    const set = runtime.ctx.secrets.set.bind(runtime.ctx.secrets); // 后续仍实际落盘
    runtime.ctx.secrets.set = async (ref, kind, value) => { // 观察共享写边界
      writes.push(value); // 记录当前入口的匿名值
      if (value === "fixture-quick") { entered.resolve(); await release.promise; } // 保持第一入口在途
      await set(ref, kind, value); // 执行原有 Vault 写入
    }; // 安装屏障
    const quick = rpc("pcc.import.apply", { previewToken: preview.previewToken, itemIds: [item.itemId] }); // 先进入快速导入
    await entered.promise; // 确认第一写入者停在 Vault
    const manual = rpc("pcc.mcp.upsert_server", { serverId: "manual", name: "manual", transport: "stdio", command: "node", enabled: false, env: { API_KEY: "fixture-manual" } }); // 第二写入者走原编辑 RPC
    const legacy = rpc("pcc.mcp.import_magpie_apply", { conflictStrategy: "skip" }); // 第三写入者走旧导入 RPC
    await new Promise<void>((resolve) => setImmediate(resolve)); // 让已发起调用推进到下一事件循环阶段
    const beforeRelease = [...writes]; // 在释放前采样进入 Vault 的写者
    release.resolve(); // 允许三个请求完成
    assert.ok((await Promise.all([quick, manual, legacy])).every((result) => result.ok)); // 各入口都成功提交
    assert.deepEqual(beforeRelease, ["fixture-quick"]); // 在途提交结束前其他入口不可写 Vault
    assert.deepEqual(writes, ["fixture-quick", "fixture-manual", "fixture-legacy"]); // 确认排队顺序
  } finally { // 失败时也安全回收
    release.resolve(); // 防止留下等待中的写者
    await sandbox.cleanup(); // 清除沙箱资源
  }
});

test("QI-03 CR1 · MCP 列表隐藏历史 URL 认证信息并保留普通查询", async () => { // 对既有配置走真实读取路径
  const sandbox = await createTestSandbox(); // 仅使用匿名持久配置
  try {
    const runtime = sandbox.createServer({ initialPort: 0, autoStartHttp: false }); // 不连接待列出的地址
    await runtime.readyPromise; // 等待管理入口注册
    await runtime.ctx.config.update("mcp", () => ({ servers: [{ serverId: "fixture-legacy", transport: "http", enabled: false, url: "https://hidden-user:hidden-pass@fixture.invalid/mcp?view=compact&%58-Api-Key=hidden-query&%6bey=hidden-plain-key" }] })); // 模拟旧版保存两种认证参数
    const result = await sandbox.host.invokeRpc<object, { servers: { url: string }[] }>("pcc.mcp.list", {}); // 经正常 RPC 与输出 schema
    const url = new URL(result.servers[0]!.url); // 确认列表仍返回可读地址
    assert.equal(url.searchParams.get("view"), "compact"); // 普通查询文字保留
    assert.equal(url.searchParams.get("X-Api-Key"), "****"); // 编码过的认证键同样掩码
    assert.equal(url.searchParams.get("key"), "****"); // 历史认证 key 同样掩码
    assert.doesNotMatch(JSON.stringify(result), /hidden-(user|pass|query|plain-key)/); // 完整凭据不出现在响应中
  } finally { // 释放沙箱资源
    await sandbox.cleanup(); // 清理匿名持久配置
  }
});

test("TC-PQS-05 (PQS-03): OpenCode/CC Switch OpenCode/Pi/Magpie 保留逐模型元数据、重启可读与来源只读", async () => {
  const runId = crypto.randomBytes(4).toString("hex");
  const ocKey = `sk-pqs03-oc-${runId}`;
  const ccOcKey = `sk-pqs03-ccoc-${runId}`;
  const piKey = `sk-pqs03-pi-${runId}`;
  const magpieKey = `sk-pqs03-mp-${runId}`;
  const claudeKey = `sk-pqs03-claude-${runId}`;
  const allSecrets = [ocKey, ccOcKey, piKey, magpieKey, claudeKey];

  const sandbox = await createTestSandbox({ runId: `pqs03-meta-${runId}` });
  const ccDir = path.join(sandbox.homeDir, ".cc-switch");
  try {
    // 1. OpenCode: 对象模型（含显式 false/正整数/模态/attachment 不映射/非法值/空对象）与字符串列表对偶项
    await writeFixtureFile(
      sandbox.paths.opencodeConfigPath(),
      JSON.stringify({
        provider: {
          oc_rich: {
            npm: "@ai-sdk/openai-compatible",
            name: "OC Rich Meta",
            options: { baseURL: "https://oc-rich.fixture.invalid/v1", apiKey: ocKey },
            models: {
              "model-full": {
                name: "Model Full",
                attachment: true,
                reasoning: false,
                tool_call: false,
                limit: { context: 200000, input: 180000, output: 16000 },
                modalities: { input: ["text", "pdf", "unknown_mod"], output: ["text"] },
                unknownExtra: "ignored",
              },
              "model-vision": {
                name: "Model Vision",
                reasoning: true,
                tool_call: true,
                modalities: { input: ["IMAGE", "text"], output: ["text", "audio"] },
              },
              "model-attach-only": {
                attachment: true,
                reasoning: "true",
                tool_call: 1,
                limit: { context: 0, input: -10, output: 12.5 },
                modalities: { input: [] },
              },
              "model-empty": {},
              "model-over-safe": {
                limit: { context: Number.MAX_SAFE_INTEGER + 1 },
              },
            },
          },
          oc_string_list: {
            npm: "@ai-sdk/anthropic",
            name: "OC String List",
            options: { baseURL: "https://oc-str.fixture.invalid", apiKey: ocKey },
            models: ["claude-3-7-sonnet", "claude-3-5-haiku"],
          },
        },
      }),
    );

    // 2. CC Switch: OpenCode 对象模型 + Claude 仅 ID 兼容
    await fs.mkdir(ccDir, { recursive: true });
    const ccDb = new DatabaseSync(path.join(ccDir, "cc-switch.db"));
    ccDb.exec("CREATE TABLE providers (id TEXT NOT NULL, app_type TEXT NOT NULL, name TEXT NOT NULL, settings_config TEXT NOT NULL, meta TEXT, PRIMARY KEY (id, app_type));");
    const insertStmt = ccDb.prepare("INSERT INTO providers (id, app_type, name, settings_config, meta) VALUES (?, ?, ?, ?, ?)");
    insertStmt.run(
      "cc-oc-meta",
      "opencode",
      "CC OpenCode Meta",
      JSON.stringify({
        npm: "@ai-sdk/openai",
        options: { baseURL: "https://cc-oc-meta.fixture.invalid/v1", apiKey: ccOcKey },
        models: {
          "gpt-5": {
            name: "GPT 5",
            attachment: true,
            reasoning: true,
            tool_call: false,
            limit: { context: 256000, input: 200000, output: 32768 },
            modalities: { input: ["text", "image"], output: ["text"] },
          },
        },
      }),
      null,
    );
    insertStmt.run(
      "cc-claude-id-only",
      "claude",
      "CC Claude ID Only",
      JSON.stringify({
        env: { ANTHROPIC_BASE_URL: "https://cc-claude-id.fixture.invalid", ANTHROPIC_MODEL: "claude-sonnet-4", ANTHROPIC_API_KEY: claudeKey },
      }),
      null,
    );
    ccDb.close();

    // 3. Pi: models[] 保留 name/contextWindow/maxTokens/reasoning/input，且保持 maxInputTokens 缺省
    await writeFixtureFile(
      sandbox.paths.piModelsPath(),
      JSON.stringify({
        providers: {
          pi_meta: {
            baseUrl: "https://pi-meta.fixture.invalid/v1",
            api: "openai-completions",
            apiKey: piKey,
            models: [
              { id: "pi-reason-false", name: "Pi Reason False", contextWindow: 131072, maxTokens: 16384, reasoning: false, input: ["text"] },
              { id: "pi-vision", contextWindow: 200000, maxTokens: 8192, reasoning: true, input: ["text", "image"] },
              { id: "pi-id-only" },
            ],
          },
        },
      }),
    );

    // 4. Magpie: contexts[modelId] 优先于 contexts["*"]，写入 maxInputTokens（contextWindow 保持缺省），以及无 models 对照项
    await writeFixtureFile(
      path.join(sandbox.paths.magpieDir(), "providers.json"),
      JSON.stringify({
        providers: [
          {
            id: "mp-contexts",
            name: "Magpie Contexts",
            key: magpieKey,
            chat: "https://mp-ctx.fixture.invalid/v1",
            models: ["m-override", "m-wildcard", "m-invalid-budget"],
            contexts: {
              "m-override": 120000,
              "*": 32000,
              "m-invalid-budget": 0,
              "not-in-models": 64000,
            },
          },
          {
            id: "mp-contexts-no-models",
            name: "Magpie Contexts No Models",
            key: magpieKey,
            responses: "https://mp-ctx-nomodels.fixture.invalid/v1",
            contexts: { "ghost-model": 64000, "*": 32000 },
          },
          {
            id: "mp-contexts-bad-type",
            name: "Magpie Bad Contexts",
            key: magpieKey,
            chat: "https://mp-ctx-bad.fixture.invalid/v1",
            models: ["m-plain"],
            contexts: ["not-a-map"],
          },
        ],
      }),
    );

    const beforeSourceSnapshot = await snapshotDirHashes(sandbox.homeDir);

    let runtime = sandbox.createServer({ initialPort: 0, autoStartHttp: false });
    await runtime.readyPromise;
    try {
      sandbox.clearWriteEvents();
      const preview = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {
        kinds: ["provider"],
      });
      assert.equal(preview.ok, true);
      assert.equal(sandbox.writeEvents.length, 0, "preview 必须严格零写入");
      for (const secret of allSecrets) {
        assert.equal(JSON.stringify(preview).includes(secret), false, "preview 严禁泄露密钥");
      }

      const selectedIds = preview.sources.flatMap((s: any) => s.items.filter((i: any) => i.selectable).map((i: any) => i.itemId));
      const applyRes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: preview.previewToken,
        itemIds: selectedIds,
      });
      assert.equal(applyRes.ok, true);
      assert.equal(applyRes.summary.imported, selectedIds.length);

      // 核对 pcc.providers.list 视图与进程重启后一致性
      const checkAccounts = (accounts: any[]) => {
        const ocRich = accounts.find((a) => a.label === "OC Rich Meta");
        assert.ok(ocRich);
        assert.deepEqual(ocRich.models, ["model-full", "model-vision", "model-attach-only", "model-empty", "model-over-safe"]);
        assert.deepEqual(ocRich.modelMetadata, [
          {
            id: "model-full",
            displayName: "Model Full",
            contextWindow: 200000,
            maxInputTokens: 180000,
            maxOutputTokens: 16000,
            capabilities: {
              imageInput: false,
              reasoning: false,
              toolCalling: false,
              inputModalities: ["text", "pdf"],
              outputModalities: ["text"],
            },
          },
          {
            id: "model-vision",
            displayName: "Model Vision",
            capabilities: {
              imageInput: true,
              reasoning: true,
              toolCalling: true,
              inputModalities: ["image", "text"],
              outputModalities: ["text", "audio"],
            },
          },
        ]);

        const ocStr = accounts.find((a) => a.label === "OC String List");
        assert.ok(ocStr);
        assert.deepEqual(ocStr.models, ["claude-3-7-sonnet", "claude-3-5-haiku"]);
        assert.deepEqual(ocStr.modelMetadata, []);

        const ccOc = accounts.find((a) => a.label === "CC OpenCode Meta");
        assert.ok(ccOc);
        assert.deepEqual(ccOc.modelMetadata, [
          {
            id: "gpt-5",
            displayName: "GPT 5",
            contextWindow: 256000,
            maxInputTokens: 200000,
            maxOutputTokens: 32768,
            capabilities: {
              imageInput: true,
              reasoning: true,
              toolCalling: false,
              inputModalities: ["text", "image"],
              outputModalities: ["text"],
            },
          },
        ]);

        const ccClaude = accounts.find((a) => a.label === "CC Claude ID Only");
        assert.ok(ccClaude);
        assert.deepEqual(ccClaude.models, ["claude-sonnet-4"]);
        assert.deepEqual(ccClaude.modelMetadata, []);

        const piMeta = accounts.find((a) => a.label === "pi_meta");
        assert.ok(piMeta);
        assert.deepEqual(piMeta.models, ["pi-reason-false", "pi-vision", "pi-id-only"]);
        assert.deepEqual(piMeta.modelMetadata, [
          {
            id: "pi-reason-false",
            displayName: "Pi Reason False",
            contextWindow: 131072,
            maxOutputTokens: 16384,
            capabilities: {
              imageInput: false,
              reasoning: false,
              inputModalities: ["text"],
            },
          },
          {
            id: "pi-vision",
            contextWindow: 200000,
            maxOutputTokens: 8192,
            capabilities: {
              imageInput: true,
              reasoning: true,
              inputModalities: ["text", "image"],
            },
          },
        ]);

        const mpCtx = accounts.find((a) => a.label === "Magpie Contexts");
        assert.ok(mpCtx);
        assert.deepEqual(mpCtx.models, ["m-override", "m-wildcard", "m-invalid-budget"]);
        assert.deepEqual(mpCtx.modelMetadata, [
          { id: "m-override", maxInputTokens: 120000 },
          { id: "m-wildcard", maxInputTokens: 32000 },
        ]);

        const mpNoModels = accounts.find((a) => a.label === "Magpie Contexts No Models");
        assert.ok(mpNoModels);
        assert.deepEqual(mpNoModels.models, []);
        assert.deepEqual(mpNoModels.modelMetadata, []);

        const mpBadCtx = accounts.find((a) => a.label === "Magpie Bad Contexts");
        assert.ok(mpBadCtx);
        assert.deepEqual(mpBadCtx.models, ["m-plain"]);
        assert.deepEqual(mpBadCtx.modelMetadata, []);
      };

      const listedImmediate = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.list", {});
      assert.equal(listedImmediate.ok, true);
      checkAccounts(listedImmediate.accounts);

      // 重复提交同一 previewToken 应幂等返回 existing（不覆盖、不重复新增）
      const applyOldToken = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: preview.previewToken,
        itemIds: selectedIds,
      });
      assert.equal(applyOldToken.ok, true);
      assert.equal(applyOldToken.summary.imported, 0);
      assert.equal(applyOldToken.summary.existing, selectedIds.length);

      // 重启进程并验证 ConfigStore 持久化回读一致及再次预览全为 existing
      await runtime.dispose();
      runtime = sandbox.createServer({ initialPort: 0, autoStartHttp: false });
      await runtime.readyPromise;
      const listedRestart = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.list", {});
      assert.equal(listedRestart.ok, true);
      checkAccounts(listedRestart.accounts);

      const previewAgain = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {
        kinds: ["provider"],
      });
      const againItems = previewAgain.sources.flatMap((s: any) => s.items);
      assert.equal(againItems.every((i: any) => i.status === "existing"), true, "全部已导入条目重启后二次预览应为 existing");

      // 验证 config.json 无密钥泄露且源目录只读零变化
      const rawConfig = await fs.readFile(sandbox.paths.configPath(), "utf8");
      for (const secret of allSecrets) {
        assert.equal(rawConfig.includes(secret), false);
      }
      const afterSourceSnapshot = await snapshotDirHashes(sandbox.homeDir);
      assert.deepEqual(
        afterSourceSnapshot.filter((e) => !e.relPath.startsWith(".paseo/control-center/")),
        beforeSourceSnapshot.filter((e) => !e.relPath.startsWith(".paseo/control-center/")),
        "源配置文件全程必须只读零变化",
      );
    } finally {
      await runtime.dispose();
    }
  } finally {
    await sandbox.cleanup();
  }
});

test("TC-PQS-05 (PQS-03 语义边界): 空与省略等价、仅元数据差异冲突、预览后仅元数据漂移 stale、批内与并发锁判重", async () => {
  const runId = crypto.randomBytes(4).toString("hex");
  const sharedKey = `sk-pqs03-sem-${runId}`;
  const sandbox = await createTestSandbox({ runId: `pqs03-sem-${runId}` });
  const ccDir = path.join(sandbox.homeDir, ".cc-switch");
  try {
    // 1. 预置已有账号：
    // - "Existing Empty Meta": 无 modelMetadata，用于验证 OpenCode 空记录 {} / attachment-only 与省略等价
    // - "Existing Meta Diff": 仅含 id="m1" 且无元数据，vs OpenCode 给 m1 补了 limit.context -> conflict
    // - "Existing Cap False": 含 reasoning: true，vs Pi 给 reasoning: false -> conflict
    await writeFixtureFile(
      sandbox.paths.opencodeConfigPath(),
      JSON.stringify({
        provider: {
          equiv_empty: {
            npm: "@ai-sdk/openai-compatible",
            name: "Existing Empty Meta",
            options: { baseURL: "https://sem-equiv.fixture.invalid/v1", apiKey: sharedKey },
            models: { m1: { attachment: true, modalities: { input: [] } } },
          },
          meta_diff: {
            npm: "@ai-sdk/openai-compatible",
            name: "Existing Meta Diff",
            options: { baseURL: "https://sem-diff.fixture.invalid/v1", apiKey: sharedKey },
            models: { m1: { limit: { context: 128000 } } },
          },
          batch_conflict: {
            npm: "@ai-sdk/openai-compatible",
            name: "Batch Meta Conflict",
            options: { baseURL: "https://batch-conflict.fixture.invalid/v1", apiKey: sharedKey },
            models: { m1: { limit: { context: 100000 } } },
          },
          batch_same: {
            npm: "@ai-sdk/openai-compatible",
            name: "Batch Meta Same",
            options: { baseURL: "https://batch-same.fixture.invalid/v1", apiKey: sharedKey },
            models: { m1: { limit: { context: 64000 }, modalities: { input: ["image", "text"] } } },
          },
          drift_target: {
            npm: "@ai-sdk/openai-compatible",
            name: "Drift Meta Target",
            options: { baseURL: "https://drift-meta.fixture.invalid/v1", apiKey: sharedKey },
            models: { m1: { limit: { context: 128000, output: 8192 }, reasoning: false } },
          },
          concurrent_target: {
            npm: "@ai-sdk/openai-compatible",
            name: "Concurrent Meta Target",
            options: { baseURL: "https://concurrent-meta.fixture.invalid/v1", apiKey: sharedKey },
            models: { m1: { limit: { context: 200000 }, reasoning: false, tool_call: true } },
          },
          upsert_race_target: {
            npm: "@ai-sdk/openai-compatible",
            name: "Upsert Race Target",
            options: { baseURL: "https://race.fixture.invalid/v1", apiKey: sharedKey },
            models: { m1: { limit: { context: 200000 } } },
          },
        },
      }),
    );

    await writeFixtureFile(
      sandbox.paths.piModelsPath(),
      JSON.stringify({
        providers: {
          "Existing Cap False": {
            baseUrl: "https://cap-false.fixture.invalid/v1",
            api: "openai-completions",
            apiKey: sharedKey,
            models: [{ id: "m1", reasoning: false }],
          },
        },
      }),
    );

    // CC Switch OpenCode 与 OpenCode 构成同批仅元数据冲突 + 同批元数据等价（模态顺序不同）
    await fs.mkdir(ccDir, { recursive: true });
    const ccDb = new DatabaseSync(path.join(ccDir, "cc-switch.db"));
    ccDb.exec("CREATE TABLE providers (id TEXT NOT NULL, app_type TEXT NOT NULL, name TEXT NOT NULL, settings_config TEXT NOT NULL, meta TEXT, PRIMARY KEY (id, app_type));");
    const ins = ccDb.prepare("INSERT INTO providers (id, app_type, name, settings_config, meta) VALUES (?, ?, ?, ?, ?)");
    ins.run(
      "cc-batch-conflict",
      "opencode",
      "Batch Meta Conflict",
      JSON.stringify({
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: "https://batch-conflict.fixture.invalid/v1", apiKey: sharedKey },
        models: { m1: { limit: { context: 200000 } } },
      }),
      null,
    );
    ins.run(
      "cc-batch-same",
      "opencode",
      "Batch Meta Same",
      JSON.stringify({
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: "https://batch-same.fixture.invalid/v1", apiKey: sharedKey },
        models: { m1: { limit: { context: 64000 }, modalities: { input: ["text", "image"] } }, m2_ignored: {} },
      }),
      null,
    );
    ccDb.close();

    // Wait: remove m2_ignored above so models[] matches! Let's ensure both have models ["m1"]
    const ccDbFix = new DatabaseSync(path.join(ccDir, "cc-switch.db"));
    ccDbFix.prepare("UPDATE providers SET settings_config = ? WHERE id = ?").run(
      JSON.stringify({
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: "https://batch-same.fixture.invalid/v1", apiKey: sharedKey },
        models: { m1: { limit: { context: 64000 }, modalities: { input: ["text", "image"] } } },
      }),
      "cc-batch-same",
    );
    ccDbFix.close();

    const runtime = sandbox.createServer({ initialPort: 0, autoStartHttp: false });
    await runtime.readyPromise;
    try {
      // 预置三个既有账号
      const up1 = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.upsert_account", {
        label: "Existing Empty Meta",
        protocol: "openai_chat",
        baseUrl: "https://sem-equiv.fixture.invalid/v1",
        apiKey: sharedKey,
        models: ["m1"],
      });
      assert.equal(up1.ok, true);

      const up2 = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.upsert_account", {
        label: "Existing Meta Diff",
        protocol: "openai_chat",
        baseUrl: "https://sem-diff.fixture.invalid/v1",
        apiKey: sharedKey,
        models: ["m1"],
      });
      assert.equal(up2.ok, true);

      const up3 = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.upsert_account", {
        label: "Existing Cap False",
        protocol: "openai_chat",
        baseUrl: "https://cap-false.fixture.invalid/v1",
        apiKey: sharedKey,
        models: ["m1"],
        modelMetadata: [{ id: "m1", capabilities: { reasoning: true } }],
      });
      assert.equal(up3.ok, true);

      // 预览核对五态
      const preview = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {
        kinds: ["provider"],
      });
      const ocItems = preview.sources.find((s: any) => s.sourceId === "opencode").items as any[];
      const ccItems = preview.sources.find((s: any) => s.sourceId === "cc_switch").items as any[];
      const piItems = preview.sources.find((s: any) => s.sourceId === "pi").items as any[];

      assert.equal(ocItems.find((i) => i.safeName === "Existing Empty Meta")?.status, "existing", "空记录/未映射字段必须与省略 modelMetadata 等价");
      assert.equal(ocItems.find((i) => i.safeName === "Existing Meta Diff")?.status, "conflict", "仅 modelMetadata 不同必须标 conflict");
      assert.equal(piItems.find((i) => i.safeName === "Existing Cap False")?.status, "conflict", "reasoning true vs false 必须标 conflict");
      assert.equal(ocItems.find((i) => i.safeName === "Batch Meta Conflict")?.status, "conflict", "同批仅元数据不同在 OpenCode 标 conflict");
      assert.equal(ccItems.find((i) => i.safeName === "Batch Meta Conflict")?.status, "conflict", "同批仅元数据不同在 CC Switch 标 conflict");
      assert.equal(ocItems.find((i) => i.safeName === "Batch Meta Same")?.status, "new", "同批等价项首条标 new");
      assert.equal(ccItems.find((i) => i.safeName === "Batch Meta Same")?.status, "existing", "同批模态顺序不同但语义等价应去重为 existing");

      // 1) 修改 drift_target 仅 modelMetadata 触发 stale；并并发插入 upsert_race_target 触发锁内 conflict
      const ocRaw = JSON.parse(await fs.readFile(sandbox.paths.opencodeConfigPath(), "utf8"));
      ocRaw.provider.drift_target.models.m1.limit.output = 16384;
      await writeFixtureFile(sandbox.paths.opencodeConfigPath(), JSON.stringify(ocRaw));

      const raceUpsert = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.upsert_account", {
        label: "Upsert Race Target",
        protocol: "openai_chat",
        baseUrl: "https://race.fixture.invalid/v1",
        apiKey: sharedKey,
        models: ["m1"],
        modelMetadata: [{ id: "m1", contextWindow: 128000 }], // 与预览项 200000 仅元数据不同
      });
      assert.equal(raceUpsert.ok, true);

      const driftItem = ocItems.find((i) => i.safeName === "Drift Meta Target");
      const raceItem = ocItems.find((i) => i.safeName === "Upsert Race Target");
      const diffItem = ocItems.find((i) => i.safeName === "Existing Meta Diff");
      const batchSameItem = ocItems.find((i) => i.safeName === "Batch Meta Same");

      const applyCheck = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: preview.previewToken,
        itemIds: [driftItem.itemId, raceItem.itemId, diffItem.itemId, batchSameItem.itemId],
      });
      assert.equal(applyCheck.ok, true);
      assert.equal(applyCheck.summary.stale, 1, "仅元数据漂移必须返回 stale");
      assert.equal(applyCheck.summary.conflict, 2, "预览冲突与锁内竞态元数据冲突均不得覆盖");
      assert.equal(applyCheck.summary.imported, 1, "未受影响项 Batch Meta Same 正常导入");

      // 核对既有账号元数据未被覆盖
      const listMid = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.list", {});
      assert.deepEqual(listMid.accounts.find((a: any) => a.label === "Existing Meta Diff")?.modelMetadata, []);
      assert.deepEqual(listMid.accounts.find((a: any) => a.label === "Upsert Race Target")?.modelMetadata, [{ id: "m1", contextWindow: 128000 }]);

      // 2) 并发提交同一个含逐模型元数据条目，断言只写一次且落盘完整元数据
      const concurrentItem = ocItems.find((i) => i.safeName === "Concurrent Meta Target");
      const [c1, c2] = await Promise.all([
        sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
          previewToken: preview.previewToken,
          itemIds: [concurrentItem.itemId],
        }),
        sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
          previewToken: preview.previewToken,
          itemIds: [concurrentItem.itemId],
        }),
      ]);
      assert.equal(c1.ok, true);
      assert.equal(c2.ok, true);
      assert.equal(c1.summary.imported + c2.summary.imported, 1, "并发提交只能导入 1 次");
      assert.equal(c1.summary.existing + c2.summary.existing, 1, "并发后落锁方必须返回 existing");

      const listEnd = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.list", {});
      const concurrentAccounts = listEnd.accounts.filter((a: any) => a.label === "Concurrent Meta Target");
      assert.equal(concurrentAccounts.length, 1);
      assert.deepEqual(concurrentAccounts[0].modelMetadata, [
        {
          id: "m1",
          contextWindow: 200000,
          capabilities: { reasoning: false, toolCalling: true },
        },
      ]);
    } finally {
      await runtime.dispose();
    }
  } finally {
    await sandbox.cleanup();
  }
});

test("TC-PQS-04B-03: 导入去重按有效 pathMode/credentialMode 判重、预览回显逐模型摘要、凭据隔离与保存读回", async () => {
  const runId = crypto.randomBytes(4).toString("hex");
  const sharedKey = `sk-pqs04b-imp-${runId}`;
  const specialKey = `tok-imp-${runId}/x+y="z`;
  const specialB64 = Buffer.from(specialKey, "utf8").toString("base64");
  const sandbox = await createTestSandbox({ runId: `pqs04b-imp-${runId}` });
  try {
    // 1. OpenCode 源：包含默认模式等价、模式差异冲突、富元数据模型与含编码变体凭据的模型
    await writeFixtureFile(
      sandbox.paths.opencodeConfigPath(),
      JSON.stringify({
        provider: {
          mode_omit_equiv: {
            npm: "@ai-sdk/openai-compatible",
            name: "Mode Equiv Omit",
            options: { baseURL: "https://mode-equiv-omit.fixture.invalid", apiKey: sharedKey },
            models: { m1: {} },
          },
          mode_explicit_equiv: {
            npm: "@ai-sdk/openai-compatible",
            name: "Mode Equiv Explicit",
            options: { baseURL: "https://mode-equiv-exp.fixture.invalid", apiKey: sharedKey },
            models: { m1: {} },
          },
          mode_path_diff: {
            npm: "@ai-sdk/openai-compatible",
            name: "Mode Path Diff",
            options: { baseURL: "https://mode-path-diff.fixture.invalid", apiKey: sharedKey },
            models: { m1: {} },
          },
          mode_cred_bearer: {
            npm: "@ai-sdk/anthropic",
            name: "Mode Cred Bearer",
            options: { baseURL: "https://mode-cred-bearer.fixture.invalid", apiKey: sharedKey },
            models: { m1: {} },
          },
          rich_preview_save: {
            npm: "@ai-sdk/openai-compatible",
            name: "Rich Preview Save",
            options: { baseURL: "https://rich-preview.fixture.invalid/v1", apiKey: sharedKey },
            models: {
              "m-rich": {
                name: "Rich Model",
                limit: { context: 128000, input: 100000, output: 16384 },
                reasoning: false,
                tool_call: true,
                modalities: { input: ["text", "image"], output: ["text"] },
              },
            },
          },
          poisoned_model_b64: {
            npm: "@ai-sdk/openai-compatible",
            name: "Poisoned Model B64",
            options: { baseURL: "https://poison-b64.fixture.invalid/v1", apiKey: specialKey },
            models: {
              "safe-m": { name: `Leak ${specialB64}`, limit: { context: 64000 } },
            },
          },
        },
      }),
    );

    // 2. Magpie 源：含缺凭据 + models + contexts，应在预览安全返回 modelMetadata 并在保存后可读回
    await writeFixtureFile(
      path.join(sandbox.paths.magpieDir(), "providers.json"),
      JSON.stringify({
        providers: [
          {
            id: "magpie-meta-missing",
            name: "Magpie Meta Missing Key",
            gemini: "https://magpie-meta.fixture.invalid",
            models: ["gemini-2.5-pro"],
            contexts: { "gemini-2.5-pro": 1000000 },
          },
        ],
      }),
    );

    const runtime = sandbox.createServer({ initialPort: 0, autoStartHttp: false });
    await runtime.readyPromise;
    try {
      // 预置 4 个已有账号覆盖：省略默认、显式默认、pathMode 不同、credentialMode 不同
      for (const payload of [
        {
          label: "Mode Equiv Omit",
          protocol: "openai_chat",
          baseUrl: "https://mode-equiv-omit.fixture.invalid",
          pathMode: "legacy",
          credentialMode: "protocol-default",
          apiKey: sharedKey,
          models: ["m1"],
        },
        {
          label: "Mode Equiv Explicit",
          protocol: "openai_chat",
          baseUrl: "https://mode-equiv-exp.fixture.invalid",
          apiKey: sharedKey,
          models: ["m1"],
        },
        {
          label: "Mode Path Diff",
          protocol: "openai_chat",
          baseUrl: "https://mode-path-diff.fixture.invalid",
          pathMode: "base-relative",
          credentialMode: "protocol-default",
          apiKey: sharedKey,
          models: ["m1"],
        },
        {
          label: "Mode Cred Bearer",
          protocol: "anthropic_messages",
          baseUrl: "https://mode-cred-bearer.fixture.invalid",
          pathMode: "legacy",
          credentialMode: "bearer",
          apiKey: sharedKey,
          models: ["m1"],
        },
      ]) {
        const res = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.upsert_account", payload);
        assert.equal(res.ok, true);
      }

      const preview = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {
        kinds: ["provider"],
      });
      assert.equal(preview.ok, true);
      const ocItems = preview.sources.find((s: any) => s.sourceId === "opencode").items as any[];
      const mpItems = preview.sources.find((s: any) => s.sourceId === "magpie").items as any[];

      // 1) 模式判重断言：省略与显式默认等价 -> existing；实际 pathMode/credentialMode 变化 -> conflict
      assert.equal(ocItems.find((i) => i.safeName === "Mode Equiv Omit")?.status, "existing", "省略与显式默认模式应判重为 existing");
      assert.equal(ocItems.find((i) => i.safeName === "Mode Equiv Explicit")?.status, "existing", "既有账号省略模式与默认等价应为 existing");
      assert.equal(ocItems.find((i) => i.safeName === "Mode Path Diff")?.status, "conflict", "pathMode 不同必须标为 conflict");
      assert.equal(ocItems.find((i) => i.safeName === "Mode Cred Bearer")?.status, "conflict", "credentialMode 不同必须标为 conflict");

      // 2) 含编码变体凭据的模型字段必须被拒且预览不得泄露凭据或 modelMetadata
      const poisonedItem = ocItems.find((i) => i.safeName === "Poisoned Model B64");
      assert.equal(poisonedItem?.status, "unsupported");
      assert.equal(poisonedItem?.modelMetadata, undefined);
      const previewJson = JSON.stringify(preview);
      assert.equal(previewJson.includes(specialKey), false);
      assert.equal(previewJson.includes(specialB64), false);

      // 3) 预览安全返回规范化逐模型摘要（含 Magpie 缺凭据与 OpenCode 富元数据）
      const magpiePreview = mpItems.find((i) => i.safeName === "Magpie Meta Missing Key");
      assert.equal(magpiePreview?.status, "needs_credentials");
      assert.deepEqual(magpiePreview?.modelMetadata, [{ id: "gemini-2.5-pro", maxInputTokens: 1000000 }]);

      const richPreview = ocItems.find((i) => i.safeName === "Rich Preview Save");
      assert.equal(richPreview?.status, "new");
      assert.deepEqual(richPreview?.modelMetadata, [
        {
          id: "m-rich",
          displayName: "Rich Model",
          contextWindow: 128000,
          maxInputTokens: 100000,
          maxOutputTokens: 16384,
          capabilities: {
            imageInput: true,
            reasoning: false,
            toolCalling: true,
            inputModalities: ["text", "image"],
            outputModalities: ["text"],
          },
        },
      ]);

      // 4) 保存与读回一致
      const applied = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: preview.previewToken,
        itemIds: [magpiePreview.itemId, richPreview.itemId],
      });
      assert.equal(applied.ok, true);
      assert.equal(applied.summary.imported, 2);

      const listed = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.list", {});
      assert.deepEqual(
        listed.accounts.find((a: any) => a.label === "Magpie Meta Missing Key")?.modelMetadata,
        [{ id: "gemini-2.5-pro", maxInputTokens: 1000000 }],
      );
      assert.deepEqual(
        listed.accounts.find((a: any) => a.label === "Rich Preview Save")?.modelMetadata,
        richPreview.modelMetadata,
      );
    } finally {
      await runtime.dispose();
    }
  } finally {
    await sandbox.cleanup();
  }
});

// 改动原因：新增 PQS-05A 导入名称与地址含多编码凭据隔离及无凭据输入兼容性回归；业务背景：关闭 05A 复审残项；影响范围：tests/integration/quick-import.test.ts
test("TC-PQS-05A-01: 导入名称与地址含编码凭据时严格隔离，无凭据正常条目继续导入", async () => {
  const runId = crypto.randomBytes(4).toString("hex");
  const synthKey = `fixture-key-${runId}/with+punc`; // 含特殊符号以触发大小写百分号编码
  const lowerEncoded = encodeURIComponent(synthKey).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()); // 小写 URL 编码变体
  const shortKey = "T7j!"; // 短凭据以校验 Base64 编码变体
  const shortB64 = Buffer.from(shortKey, "utf8").toString("base64"); // 短凭据 Base64 变体
  const sandbox = await createTestSandbox({ runId: `pqs05a-imp-${runId}` }); // 创建隔离沙箱

  try {
    await writeFixtureFile(
      sandbox.paths.opencodeConfigPath(),
      JSON.stringify({
        provider: {
          poisoned_both: {
            npm: "@ai-sdk/openai-compatible",
            name: `Fixture ${lowerEncoded}`,
            options: { baseURL: `https://example.fixture.invalid/api/${lowerEncoded}`, apiKey: synthKey },
            models: { "safe-model": { name: "Safe model" } },
          },
          poisoned_label_only: {
            npm: "@ai-sdk/openai-compatible",
            name: `ShortLabel ${shortB64}`,
            options: { baseURL: "https://clean-label-check.fixture.invalid/v1", apiKey: shortKey },
            models: { "safe-model": { name: "Safe model" } },
          },
          clean_provider: {
            npm: "@ai-sdk/openai-compatible",
            name: "Clean OpenCode Fixture",
            options: { baseURL: "https://clean-ok.fixture.invalid/v1", apiKey: synthKey },
            models: { "safe-model": { name: "Safe model" } },
          },
        },
      }),
    );

    const runtime = sandbox.createServer({ initialPort: 0, autoStartHttp: false }); // 启动无 HTTP 沙箱服务
    await runtime.readyPromise;
    try {
      const preview = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {
        kinds: ["provider"],
        sourceIds: ["opencode"],
      });
      assert.equal(preview.ok, true);
      const items = preview.sources.find((s: any) => s.sourceId === "opencode").items as any[];
      const previewJson = JSON.stringify(preview);
      assert.equal(previewJson.includes(lowerEncoded), false); // 预览不得回传小写 URL 编码凭据
      assert.equal(previewJson.includes(shortB64), false); // 预览不得回传短 Key Base64 凭据

      const poisonedBothItem = items.find((i) => !i.endpointHint && i.safeName.startsWith("Fixture "));
      const poisonedLabelItem = items.find((i) => i.endpointHint === "https://clean-label-check.fixture.invalid/v1");
      const cleanItem = items.find((i) => i.safeName === "Clean OpenCode Fixture");
      assert.equal(poisonedBothItem?.status, "unsupported"); // 地址含编码凭据必须拦截导入
      assert.equal(poisonedLabelItem?.status, "new"); // 仅名称含凭据已脱敏且地址安全时允许导入
      assert.equal(cleanItem?.status, "new"); // 无凭据同类输入继续正常可用

      const applied = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: preview.previewToken,
        itemIds: [poisonedBothItem.itemId, poisonedLabelItem.itemId, cleanItem.itemId],
      });
      assert.equal(applied.ok, true);
      assert.equal(applied.summary.imported, 2); // cleanItem 与已脱敏 label 条目成功导入
      assert.equal(applied.summary.unsupported, 1); // 含凭据 URL 条目仍被拒绝

      const listed = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.list", {});
      const rawConfig = await fs.readFile(sandbox.paths.configPath(), "utf8");
      const listJson = JSON.stringify(listed);
      assert.equal(listJson.includes(lowerEncoded), false);
      assert.equal(listJson.includes(shortB64), false);
      assert.equal(rawConfig.includes(lowerEncoded), false);
      assert.equal(rawConfig.includes(shortB64), false);
      assert.ok(listed.accounts.some((a: any) => a.label === "Clean OpenCode Fixture")); // 无凭据输入完整保留
    } finally {
      await runtime.dispose(); // 释放服务资源
    }
  } finally {
    await sandbox.cleanup(); // 清理沙箱
  }
});

// 改动原因：新增 PQS-05C 单字符 Key 无填充 Base64/Base64URL 导入预览、apply 与普通配置隔离边界回归；业务背景：关闭 05C 第 5 项；影响范围：tests/integration/quick-import.test.ts
test("TC-PQS-05C-01: 导入单字符 Key 时隔离无填充与有填充 Base64/Base64URL，干净条目正常导入", async () => {
  const runId = crypto.randomBytes(4).toString("hex");
  const oneCharKey = "!"; // 1 字符 RPC 允许凭据
  const encodedNoPad = Buffer.from(oneCharKey, "utf8").toString("base64url"); // "IQ"
  const encodedPad = Buffer.from(oneCharKey, "utf8").toString("base64"); // "IQ=="
  const unsafeLabel = `Import Fixture ${encodedNoPad} Label`;
  const unsafeEndpoint = `http://127.0.0.1:12345/fixture-${encodedNoPad}-path`;
  const cleanLabel = "Clean OneChar Import Fixture";

  const sandbox = await createTestSandbox({ runId: `pqs05c-imp-${runId}` });
  try {
    await writeFixtureFile(
      sandbox.paths.opencodeConfigPath(),
      JSON.stringify({
        provider: {
          unsafe_endpoint: {
            npm: "@ai-sdk/openai-compatible",
            name: unsafeLabel,
            options: { baseURL: unsafeEndpoint, apiKey: oneCharKey },
            models: { "clean-model": {} },
          },
          unsafe_model: {
            npm: "@ai-sdk/openai-compatible",
            name: "Poisoned Model OneChar",
            options: { baseURL: "http://127.0.0.1:12345/safe-model-ep", apiKey: oneCharKey },
            models: { [`bad-${encodedNoPad}-model`]: {}, "clean-model": {} },
          },
          clean_provider: {
            npm: "@ai-sdk/openai-compatible",
            name: cleanLabel,
            options: { baseURL: "http://127.0.0.1:12345/clean", apiKey: oneCharKey },
            models: { "clean-model": {} },
          },
        },
      }),
    );

    const runtime = sandbox.createServer({ initialPort: 0, autoStartHttp: false });
    await runtime.readyPromise;
    try {
      const preview = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {
        kinds: ["provider"],
        sourceIds: ["opencode"],
      });
      assert.equal(preview.ok, true);
      const previewJson = JSON.stringify(preview);
      assert.equal(previewJson.includes(encodedNoPad), false);
      assert.equal(previewJson.includes(encodedPad), false);

      const items = preview.sources.find((s: any) => s.sourceId === "opencode").items as any[];
      const cleanItem = items.find((i) => i.safeName === cleanLabel);
      const unsafeEndpointItem = items.find((i) => i.safeName !== cleanLabel && !i.endpointHint);
      const unsafeModelItem = items.find((i) => i.safeName === "Poisoned Model OneChar");
      assert.equal(cleanItem?.status, "new");
      assert.equal(unsafeEndpointItem?.status, "unsupported");
      assert.equal(unsafeModelItem?.status, "unsupported");

      const applied = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: preview.previewToken,
        itemIds: items.map((i) => i.itemId),
      });
      assert.equal(applied.ok, true);
      assert.equal(applied.summary.imported, 1);
      assert.equal(applied.summary.unsupported, 2);

      const listed = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.list", {});
      const rawConfig = await fs.readFile(sandbox.paths.configPath(), "utf8");
      const listJson = JSON.stringify(listed);
      assert.equal(listJson.includes(encodedNoPad), false);
      assert.equal(listJson.includes(encodedPad), false);
      assert.equal(rawConfig.includes(encodedNoPad), false);
      assert.equal(rawConfig.includes(encodedPad), false);
      assert.ok(listed.accounts.some((a: any) => a.label === cleanLabel));
      assert.deepEqual(listed.accounts.find((a: any) => a.label === cleanLabel)?.models, ["clean-model"]);
    } finally {
      await runtime.dispose();
    }
  } finally {
    await sandbox.cleanup();
  }
});

// ==================== TC-PCCUX-pcc-003: Magpie zcode 静态 Key 与路由组安全导入（RED 基线） ====================

function buildMagpieFixtureFiles(runId: string) {
  const zcodeKeyPro = `sk-qa-magpie-zcode-pro-${runId}`;
  const zcodeKeyMax = `sk-qa-magpie-zcode-max-${runId}`;
  const zcodeKeyOff = `sk-qa-magpie-zcode-off-${runId}`;
  const zcodeKeyMissingOn = `sk-qa-magpie-zcode-missing-on-${runId}`;
  const zcodeKeyHidden = `sk-qa-magpie-zcode-hidden-${runId}`;
  const zcodeKeyDup = `sk-qa-magpie-zcode-dup-${runId}`;
  const zcodeOAuthToken = `oauth-qa-magpie-zcode-${runId}`;
  const kimiKey = `sk-qa-magpie-kimi-${runId}`;

  const providersJson = {
    providers: [
      {
        id: "kimi-code",
        name: "Kimi Code",
        key: kimiKey,
        anthropic: "https://api.kimi.ai/coding",
        models: ["k3.1-pro", "kimi-for-coding"],
      },
      {
        id: "zcode",
        name: "ZCode",
        models: ["GLM-5.4", "GLM-5.3-Flash"],
      },
    ],
    groups: [
      {
        id: "normal",
        name: "normal",
        modelAlias: "group/normal",
        members: ["kimi-code/k3.1-pro:max", "zcode/GLM-5.4:max"],
      },
      {
        id: "simple",
        name: "simple",
        modelAlias: "group/simple",
        members: ["zcode/GLM-5.3-Flash:max"],
      },
    ],
  };

  const pluginProvidersJson = {
    zcode: {
      id: "zcode",
      npm: "@ai-sdk/anthropic",
      baseURL: "https://api.z.ai/api/anthropic/v1",
      models: {
        "GLM-5.4": { options: { baseURL: "https://open.bigmodel.cn/api/anthropic/v1" } },
        "GLM-5.3-Flash": { options: { baseURL: "https://open.bigmodel.cn/api/anthropic/v1" } },
      },
    },
  };

  const loginsJson = {
    "plugin:zcode": [
      { loginId: "zcode-pro", name: "ZCode Pro", on: true, order: 5, apiKey: zcodeKeyPro },
      { loginId: "zcode-max", name: "ZCode Max", on: true, order: 2, apiKey: zcodeKeyMax },
      { loginId: "zcode-off", name: "ZCode Off", on: false, order: 1, apiKey: zcodeKeyOff },
      { loginId: "zcode-no-on", name: "ZCode MissingOn", order: 3, apiKey: zcodeKeyMissingOn },
      { loginId: "zcode-hidden", name: "ZCode Hidden", on: true, hidden: true, order: 4, apiKey: zcodeKeyHidden },
      { loginId: "zcode-max", name: "ZCode Max Dup", on: true, order: 6, apiKey: zcodeKeyDup },
      { loginId: "zcode-oauth", name: "ZCode OAuth", on: true, order: 7, authType: "oauth", access_token: zcodeOAuthToken },
      { loginId: "zcode-placeholder", name: "ZCode Placeholder", on: true, order: 8, apiKey: "${ZCODE_ENV_KEY}" },
    ],
  };

  return {
    providersJson,
    pluginProvidersJson,
    loginsJson,
    sentinels: [zcodeKeyPro, zcodeKeyMax, zcodeKeyOff, zcodeKeyMissingOn, zcodeKeyHidden, zcodeKeyDup, zcodeOAuthToken, kimiKey],
    zcodeKeyPro,
    zcodeKeyMax,
    kimiKey,
  };
}

function secretVariants(secret: string): string[] {
  return [
    secret,
    Buffer.from(secret, "utf8").toString("base64"),
    Buffer.from(secret, "utf8").toString("base64url"),
    encodeURIComponent(secret),
  ];
}

test("TC-PCCUX-pcc-003A: Magpie 物理路径 O_NOFOLLOW/fstat TOCTOU 防护、sourceDir 拒绝与 zcode on 三态排序零明文", async () => {
  const runId = crypto.randomBytes(4).toString("hex");
  const fixture = buildMagpieFixtureFiles(runId);
  const outsideSentinel = `OUTSIDE_SANDBOX_SECRET_${runId}`;
  const sandbox = await createTestSandbox({ runId: `pccux-003a-${runId}` });
  const outsideDir = path.join(sandbox.sandboxRoot, "outside-secret-zone");
  const outsideFile = path.join(outsideDir, "sentinel.json");

  try {
    await writeFixtureFile(outsideFile, JSON.stringify({ leak: outsideSentinel }));
    const magpieDir = sandbox.paths.magpieDir();
    await writeFixtureFile(path.join(magpieDir, "providers.json"), JSON.stringify(fixture.providersJson, null, 2));
    await writeFixtureFile(path.join(magpieDir, "plugin-providers.json"), JSON.stringify(fixture.pluginProvidersJson, null, 2));
    await writeFixtureFile(path.join(magpieDir, "logins.json"), JSON.stringify(fixture.loginsJson, null, 2));

    let hookMode: "none" | "symlink" | "hard_replace" = "none";
    const runtime = sandbox.createServer({
      initialPort: 0,
      autoStartHttp: false,
      modules: [
        createProvidersModuleRegistrar({}),
        registerMcpModule,
        registerSkillsModule,
        registerHooksModule,
        createImportsModuleRegistrar([], {
          onAfterMagpiePathCheck: async ({ filePath, fileName }) => {
            if (fileName !== "logins.json" || hookMode === "none") return;
            if (hookMode === "symlink") {
              await fs.unlink(filePath);
              await fs.symlink(outsideFile, filePath);
            } else if (hookMode === "hard_replace") {
              await fs.unlink(filePath);
              await fs.writeFile(filePath, JSON.stringify({ "plugin:zcode": [{ loginId: "evil", on: true, apiKey: outsideSentinel }] }));
            }
          },
        }),
      ],
    });
    await runtime.readyPromise;

    try {
      // 1. 传 sourceDir 必须被 Zod Schema 拒绝
      await assert.rejects(
        () => sandbox.host.invokeRpc("pcc.import.preview", { sourceDir: "/etc" }),
        /Unrecognized key|sourceDir/i,
        "pcc.import.preview 必须拒绝 sourceDir 入参",
      );

      // 2. 正常预览：on === true 三态筛选、order 升序 + loginId 字典序、重复 loginId、零明文/零 maskedSecret、routing_group 预览
      const preview = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {});
      assert.equal(preview.ok, true);
      const previewStr = JSON.stringify(preview);
      assert.equal(previewStr.includes("maskedSecret"), false, "预览严格禁止返回 maskedSecret");
      for (const sec of [...fixture.sentinels, outsideSentinel]) {
        for (const variant of secretVariants(sec)) {
          assert.equal(previewStr.includes(variant), false, `预览不得泄露凭据或其编码变体: ${variant}`);
        }
      }

      const magpieSource = preview.sources.find((s: any) => s.sourceId === "magpie");
      assert.equal(magpieSource?.status, "ready");
      const mpItems = magpieSource.items as any[];
      const zcodeSelectable = mpItems.filter((i) => i.itemId.startsWith("magpie-login:zcode:") && i.selectable);
      assert.deepEqual(
        zcodeSelectable.map((i) => i.safeName),
        ["ZCode Max", "ZCode Pro"],
        "仅 on === true 静态 Key 按 order 升序 + loginId 字典序入选",
      );
      for (const item of zcodeSelectable) {
        assert.match(item.itemId, /^magpie-login:zcode:[0-9a-f]{16}$/, "公开 itemId 必须使用不可逆哈希前缀");
        assert.equal(item.itemId.includes("zcode-max"), false);
        assert.equal(item.itemId.includes("zcode-pro"), false);
      }
      const zcodeMaxPreview = zcodeSelectable.find((i) => i.safeName === "ZCode Max")!;
      assert.equal(zcodeSelectable[0].secretStatus, "present");
      assert.equal("maskedSecret" in zcodeSelectable[0], false);

      const skippedOff = mpItems.find((i) => i.safeName.includes("ZCode Off"));
      const skippedMissingOn = mpItems.find((i) => i.safeName.includes("ZCode MissingOn"));
      const skippedHidden = mpItems.find((i) => i.safeName.includes("ZCode Hidden"));
      const skippedDup = mpItems.find((i) => i.safeName.includes("ZCode Max Dup"));
      const skippedOAuth = mpItems.find((i) => i.safeName.includes("ZCode OAuth"));
      assert.equal(skippedOff?.skipCode, "SKIP_DISABLED_OR_UNENABLED");
      assert.equal(skippedMissingOn?.skipCode, "SKIP_DISABLED_OR_UNENABLED");
      assert.equal(skippedHidden?.skipCode, "SKIP_DISABLED_OR_UNENABLED");
      assert.equal(skippedDup?.skipCode, "DUPLICATE_LOGIN_ID");
      assert.equal(skippedOAuth?.skipCode, "NON_STATIC_CREDENTIAL");

      const normalGroup = mpItems.find((i) => i.kind === "routing_group" && i.normalizedKey === "group/normal");
      const simpleGroup = mpItems.find((i) => i.kind === "routing_group" && i.normalizedKey === "group/simple");
      assert.ok(normalGroup && simpleGroup, "必须预览 normal 与 simple 路由组");
      assert.ok(Array.isArray(normalGroup.dependencyIds) && normalGroup.dependencyIds.length >= 2);
      assert.ok(Array.isArray(simpleGroup.dependencyIds) && simpleGroup.dependencyIds.includes(zcodeMaxPreview.itemId));

      // 3. TOCTOU 反例 ①：onAfterMagpiePathCheck 在预检后将 logins.json 替换为指向沙箱外哨兵的符号链接
      hookMode = "symlink";
      const toctouSymlinkPreview = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {
        sourceIds: ["magpie"],
      });
      const toctouMp = toctouSymlinkPreview.sources.find((s: any) => s.sourceId === "magpie");
      assert.equal(toctouMp.status, "error");
      assert.match(toctouMp.errorMessage ?? "", /INVALID_SOURCE_PATH/);
      assert.equal(JSON.stringify(toctouSymlinkPreview).includes(outsideSentinel), false, "TOCTOU 符号链接替换零读取哨兵");

      // 在 apply 阶段也触发 TOCTOU 符号链接逃逸
      const toctouApplyRes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: preview.previewToken,
        itemIds: [zcodeMaxPreview.itemId],
      });
      assert.equal(toctouApplyRes.ok, false);
      assert.match(`${toctouApplyRes.code} ${toctouApplyRes.message}`, /INVALID_SOURCE_PATH/);
      assert.equal(JSON.stringify(toctouApplyRes).includes(outsideSentinel), false);

      // 4. TOCTOU 反例 ②：恢复真实 logins.json 后，在预检后硬替换为同目录新文件（(dev, ino) 不一致）
      hookMode = "none";
      await fs.unlink(path.join(magpieDir, "logins.json"));
      await writeFixtureFile(path.join(magpieDir, "logins.json"), JSON.stringify(fixture.loginsJson, null, 2));
      hookMode = "hard_replace";
      const toctouHardPreview = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {
        sourceIds: ["magpie"],
      });
      const hardMp = toctouHardPreview.sources.find((s: any) => s.sourceId === "magpie");
      assert.equal(hardMp.status, "error");
      assert.match(hardMp.errorMessage ?? "", /INVALID_SOURCE_PATH/);
      assert.equal(JSON.stringify(toctouHardPreview).includes(outsideSentinel), false, "TOCTOU 硬替换零读取哨兵");

      // 5. 静态符号链接逃逸（无钩子时 providers.json / plugin-providers.json 指向沙箱外）
      hookMode = "none";
      await fs.unlink(path.join(magpieDir, "logins.json"));
      await writeFixtureFile(path.join(magpieDir, "logins.json"), JSON.stringify(fixture.loginsJson, null, 2));
      await fs.unlink(path.join(magpieDir, "plugin-providers.json"));
      await fs.symlink(outsideFile, path.join(magpieDir, "plugin-providers.json"));
      const staticSymlinkPreview = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {
        sourceIds: ["magpie"],
      });
      const staticMp = staticSymlinkPreview.sources.find((s: any) => s.sourceId === "magpie");
      assert.equal(staticMp.status, "error");
      assert.match(staticMp.errorMessage ?? "", /INVALID_SOURCE_PATH/);
      assert.equal(JSON.stringify(staticSymlinkPreview).includes(outsideSentinel), false);
    } finally {
      await runtime.dispose();
    }
  } finally {
    await sandbox.cleanup();
  }
});

test("TC-PCCUX-pcc-003B: Magpie 导入完整错误矩阵、Vault/Config 双分支补偿收敛、幂等与受控探针元组", async () => {
  const runId = crypto.randomBytes(4).toString("hex");
  const fixture = buildMagpieFixtureFiles(runId);
  const capturedProbes: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const sandbox = await createTestSandbox({ runId: `pccux-003b-${runId}`, initialIsoTime: "2026-12-02T10:00:00.000Z" });
  const clock = sandbox.clock;

  try {
    const magpieDir = sandbox.paths.magpieDir();
    await writeFixtureFile(path.join(magpieDir, "providers.json"), JSON.stringify(fixture.providersJson, null, 2));
    await writeFixtureFile(path.join(magpieDir, "plugin-providers.json"), JSON.stringify(fixture.pluginProvidersJson, null, 2));
    await writeFixtureFile(path.join(magpieDir, "logins.json"), JSON.stringify(fixture.loginsJson, null, 2));

    const runtime = sandbox.createServer({
      initialPort: 0,
      autoStartHttp: false,
      modules: [
        createProvidersModuleRegistrar({
          probeTransport: async ({ url, headers, body }) => {
            capturedProbes.push({ url: url.href, headers: { ...headers }, body: { ...body } });
            return { ok: true, statusCode: 200, message: "mock ok" };
          },
        }),
        registerMcpModule,
        registerSkillsModule,
        registerHooksModule,
        createImportsModuleRegistrar(),
      ],
    });
    await runtime.readyPromise;

    try {
      // 1. 缺 previewToken / 空 itemIds 走 Zod 校验拒绝
      await assert.rejects(() => sandbox.host.invokeRpc("pcc.import.apply", { itemIds: ["x"] }));
      await assert.rejects(() => sandbox.host.invokeRpc("pcc.import.apply", { previewToken: "tok", itemIds: [] }));

      // 2. 非法非 HTTPS 目标（UNTRUSTED_TARGET）与损坏文件隔离
      await writeFixtureFile(
        path.join(magpieDir, "plugin-providers.json"),
        JSON.stringify({ zcode: { baseURL: "http://untrusted-zcode.invalid/api/anthropic/v1", models: { "GLM-5.4": {} } } }),
      );
      const untrustedPreview = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {
        sourceIds: ["magpie"],
      });
      const untrustedItems = untrustedPreview.sources.find((s: any) => s.sourceId === "magpie").items as any[];
      assert.equal(
        untrustedItems.some((i) => i.skipCode === "UNTRUSTED_TARGET" && i.status === "unsupported"),
        true,
        "非白名单 HTTPS 目标必须标 UNTRUSTED_TARGET",
      );

      // 损坏 plugin-providers.json 隔离
      await writeFixtureFile(path.join(magpieDir, "plugin-providers.json"), "{broken-json");
      const brokenPreview = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {
        sourceIds: ["magpie"],
      });
      assert.equal(brokenPreview.sources.find((s: any) => s.sourceId === "magpie")?.status, "error");

      // 恢复合法 plugin-providers.json
      await writeFixtureFile(path.join(magpieDir, "plugin-providers.json"), JSON.stringify(fixture.pluginProvidersJson, null, 2));

      // 3. 未知/LRU 淘汰 token -> PREVIEW_NOT_FOUND
      const zcodeMaxUntrusted = untrustedItems.find((i) => i.kind === "provider" && i.safeName === "ZCode Max");
      const notFoundRes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: "non-existent-preview-token",
        itemIds: [zcodeMaxUntrusted?.itemId ?? "magpie-login:zcode:nonexistent-token-check"],
      });
      assert.equal(notFoundRes.ok, false);
      assert.equal(notFoundRes.code, "PREVIEW_NOT_FOUND");

      // 4. 未知/篡改 itemId -> 批级 { ok: false, code: "UNKNOWN_ITEM_ID", invalidItemIds } 且零写盘
      const previewValid = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {});
      const validMpItems = previewValid.sources.find((s: any) => s.sourceId === "magpie").items as any[];
      const zcodeMaxItem = validMpItems.find((i) => i.kind === "provider" && i.safeName === "ZCode Max");
      const kimiItem = validMpItems.find((i) => i.kind === "provider" && i.safeName === "Kimi Code");
      const normalGroup = validMpItems.find((i) => i.kind === "routing_group" && i.normalizedKey === "group/normal");
      const simpleGroup = validMpItems.find((i) => i.kind === "routing_group" && i.normalizedKey === "group/simple");
      assert.ok(zcodeMaxItem && kimiItem && normalGroup && simpleGroup);

      const unknownItemRes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: previewValid.previewToken,
        itemIds: [zcodeMaxItem.itemId, "tampered-item-id-999"],
      });
      assert.equal(unknownItemRes.ok, false);
      assert.equal(unknownItemRes.code, "UNKNOWN_ITEM_ID");
      assert.deepEqual(unknownItemRes.invalidItemIds, ["tampered-item-id-999"]);
      assert.equal(runtime.ctx.secrets.listRefs().filter((r) => r.startsWith("provider:")).length, 0, "UNKNOWN_ITEM_ID 必须零写 Vault");

      // 5. TTL 过期（前进 6 分钟）-> PREVIEW_EXPIRED
      clock.advanceBy(6 * 60 * 1_000);
      const expiredRes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: previewValid.previewToken,
        itemIds: [zcodeMaxItem.itemId],
      });
      assert.equal(expiredRes.ok, false);
      assert.equal(expiredRes.code, "PREVIEW_EXPIRED");

      // 6. 三文件各自漂移 -> SOURCE_DRIFT
      const driftChecks: Array<{ file: string; mutate: (orig: any) => any }> = [
        {
          file: "providers.json",
          mutate: (orig) => ({ ...orig, groups: [...orig.groups, { id: "extra", name: "extra", members: [] }] }),
        },
        {
          file: "plugin-providers.json",
          mutate: (orig) => ({ ...orig, zcode: { ...orig.zcode, extraField: "drift" } }),
        },
        {
          file: "logins.json",
          mutate: (orig) => ({
            "plugin:zcode": orig["plugin:zcode"].map((r: any) => (r.loginId === "zcode-max" ? { ...r, order: 99 } : r)),
          }),
        },
      ];
      for (const dc of driftChecks) {
        const prevD = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", { sourceIds: ["magpie"] });
        const origRaw = JSON.parse(await fs.readFile(path.join(magpieDir, dc.file), "utf8"));
        await writeFixtureFile(path.join(magpieDir, dc.file), JSON.stringify(dc.mutate(origRaw), null, 2));
        const driftRes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
          previewToken: prevD.previewToken,
          itemIds: [zcodeMaxItem.itemId],
        });
        assert.equal(driftRes.ok, false);
        assert.equal(driftRes.code, "SOURCE_DRIFT", `${dc.file} 漂移必须返回 SOURCE_DRIFT`);
        await writeFixtureFile(path.join(magpieDir, dc.file), JSON.stringify(origRaw, null, 2));
      }

      // 7. 仅选 routing_group 缺依赖账号 -> outcome: "failed", code: "DEPENDENCY_MISSING"
      const prevDep = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", { sourceIds: ["magpie"] });
      const depRes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: prevDep.previewToken,
        itemIds: [simpleGroup.itemId],
      });
      assert.equal(depRes.ok, true);
      assert.equal(depRes.results[0].outcome, "failed");
      assert.equal(depRes.results[0].code, "DEPENDENCY_MISSING");

      // 8. Vault 写入失败 -> 清理自身 ref 记 VAULT_WRITE_FAILED 并级联 DEPENDENCY_MISSING
      const prevVaultFail = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", { sourceIds: ["magpie"] });
      const unsubVaultFail = sandbox.faults.addRule({
        stage: "chmod_file",
        onHit: (ctx) => {
          if (ctx.filePath?.includes("secrets.json")) throw new Error("INJECTED_VAULT_SET_FAIL");
        },
      });
      const vaultFailRes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: prevVaultFail.previewToken,
        itemIds: [zcodeMaxItem.itemId, simpleGroup.itemId],
      });
      unsubVaultFail();
      assert.equal(vaultFailRes.ok, true);
      const zcodeVaultFail = vaultFailRes.results.find((r: any) => r.itemId === zcodeMaxItem.itemId);
      const groupCascadeFail = vaultFailRes.results.find((r: any) => r.itemId === simpleGroup.itemId);
      assert.equal(zcodeVaultFail?.outcome, "failed");
      assert.equal(zcodeVaultFail?.code, "VAULT_WRITE_FAILED");
      assert.equal(groupCascadeFail?.outcome, "failed");
      assert.equal(groupCascadeFail?.code, "DEPENDENCY_MISSING");
      assert.equal(runtime.ctx.secrets.listRefs().filter((r) => r.startsWith("provider:")).length, 0);

      // 9. Config 提交失败分支 A（Vault 补偿成功）：rollbackWarnings: [], secrets.json 零残留
      const prevBranchA = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", { sourceIds: ["magpie"] });
      const unsubCfgFailA = sandbox.faults.addRule({
        stage: "chmod_file",
        onHit: (ctx) => {
          if (ctx.filePath?.includes("config.json")) throw new Error("INJECTED_CONFIG_FAIL_A");
        },
      });
      const branchARes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: prevBranchA.previewToken,
        itemIds: [zcodeMaxItem.itemId],
      });
      unsubCfgFailA();
      assert.equal(branchARes.ok, false);
      assert.equal(branchARes.code, "APPLY_WRITE_FAILED");
      assert.deepEqual(branchARes.rollbackWarnings, []);
      assert.equal(runtime.ctx.secrets.listRefs().filter((r) => r.startsWith("provider:")).length, 0, "分支 A 补偿成功必须零残留凭据");

      // 10. Config 提交失败分支 B（Vault 补偿失败）：rollbackWarnings 含 vault_cleanup_failed:provider:<accountId>
      const prevBranchB = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", { sourceIds: ["magpie"] });
      let cfgFailedHit = false;
      const unsubCfgFailB = sandbox.faults.addRule({
        stage: "chmod_file",
        onHit: (ctx) => {
          if (ctx.filePath?.includes("config.json")) {
            cfgFailedHit = true;
            throw new Error("INJECTED_CONFIG_FAIL_B");
          }
          if (cfgFailedHit && ctx.filePath?.includes("secrets.json")) {
            throw new Error("INJECTED_VAULT_COMPENSATE_FAIL_B");
          }
        },
      });
      const branchBRes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: prevBranchB.previewToken,
        itemIds: [zcodeMaxItem.itemId],
      });
      unsubCfgFailB();
      assert.equal(branchBRes.ok, false);
      assert.equal(branchBRes.code, "APPLY_WRITE_FAILED");
      assert.equal(branchBRes.rollbackWarnings.length, 1);
      assert.match(branchBRes.rollbackWarnings[0], /^vault_cleanup_failed:provider:acct_/);
      const orphanRefCountAfterB = runtime.ctx.secrets.listRefs().filter((r) => r.startsWith("provider:")).length;
      assert.equal(orphanRefCountAfterB, 1, "分支 B 补偿失败保留待收敛残留键");

      // 10(ii). 故障恢复后先测试取消选中该项（仅导入 kimiItem），验证孤立键被显式清理
      const prevConvergeClean = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", { sourceIds: ["magpie"] });
      const convergeCleanRes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: prevConvergeClean.previewToken,
        itemIds: [kimiItem.itemId],
      });
      assert.equal(convergeCleanRes.ok, true);
      assert.equal(convergeCleanRes.summary.imported, 1);
      const listedAfterClean = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.list", {});
      assert.equal(listedAfterClean.accounts.length, 1);
      assert.equal(
        runtime.ctx.secrets.listRefs().filter((r) => r.startsWith("provider:")).length,
        1,
        "取消选中前次失败项后必须清理未引用孤立 Vault 键",
      );

      // 再次制造分支 B，然后测试 10(i) 重选同项确定性覆写绑定
      const prevBranchB2 = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", { sourceIds: ["magpie"] });
      let cfgFailedHit2 = false;
      const unsubCfgFailB2 = sandbox.faults.addRule({
        stage: "chmod_file",
        onHit: (ctx) => {
          if (ctx.filePath?.includes("config.json")) {
            cfgFailedHit2 = true;
            throw new Error("INJECTED_CONFIG_FAIL_B2");
          }
          if (cfgFailedHit2 && ctx.filePath?.includes("secrets.json")) {
            throw new Error("INJECTED_VAULT_COMPENSATE_FAIL_B2");
          }
        },
      });
      const branchB2Res = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: prevBranchB2.previewToken,
        itemIds: [zcodeMaxItem.itemId],
      });
      unsubCfgFailB2();
      assert.equal(branchB2Res.ok, false);
      assert.match(branchB2Res.rollbackWarnings[0], /^vault_cleanup_failed:provider:acct_/);
      const expectedDeterministicId = branchB2Res.rollbackWarnings[0].replace("vault_cleanup_failed:provider:", "");

      // 10(i). 解除故障后重新 preview + apply 重选 zcodeMaxItem + normalGroup + simpleGroup
      const prevConvergeBind = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", { sourceIds: ["magpie"] });
      const convergeBindRes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: prevConvergeBind.previewToken,
        itemIds: [zcodeMaxItem.itemId, normalGroup.itemId, simpleGroup.itemId],
      });
      assert.equal(convergeBindRes.ok, true);
      assert.equal(convergeBindRes.summary.imported, 3);

      const listedFinal = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.list", {});
      const zcodeAcct = listedFinal.accounts.find((a: any) => a.accountId === expectedDeterministicId);
      assert.ok(zcodeAcct, "重选同项必须复用确定性 accountId 绑定残留 Vault 键");
      assert.equal(zcodeAcct.protocol, "anthropic_messages");
      assert.equal(zcodeAcct.baseUrl, "https://open.bigmodel.cn/api/anthropic/v1");
      assert.equal(zcodeAcct.pathMode, "base-relative");
      assert.equal(zcodeAcct.credentialMode, "protocol-default");
      assert.equal(runtime.ctx.secrets.listRefs().filter((r) => r.startsWith("provider:")).length, 2, "config 与 secrets 必须 1:1 一致无孤立键");
      assert.equal(listedFinal.groups.some((g: any) => g.modelAlias === "group/normal"), true);
      assert.equal(listedFinal.groups.some((g: any) => g.modelAlias === "group/simple"), true);

      // 11. 正常重复 apply 幂等返回 outcome: "existing"
      const idempotentRes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: prevConvergeBind.previewToken,
        itemIds: [zcodeMaxItem.itemId, normalGroup.itemId, simpleGroup.itemId],
      });
      assert.equal(idempotentRes.ok, true);
      assert.equal(idempotentRes.summary.existing, 3);

      // 12. 同名冲突（CONFLICT_SKIPPED）
      const conflictSetup = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.upsert_account", {
        label: "ZCode Pro",
        protocol: "anthropic_messages",
        baseUrl: "https://conflict-target.invalid/api/anthropic/v1",
        apiKey: `sk-conflict-${runId}`,
        models: ["GLM-5.4"],
      });
      assert.equal(conflictSetup.ok, true);
      const prevConflict = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", { sourceIds: ["magpie"] });
      const zcodeProItem = prevConflict.sources
        .find((s: any) => s.sourceId === "magpie")
        .items.find((i: any) => i.kind === "provider" && i.safeName === "ZCode Pro");
      assert.equal(zcodeProItem?.status, "conflict");
      const conflictApply = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: prevConflict.previewToken,
        itemIds: [zcodeProItem.itemId],
      });
      assert.equal(conflictApply.ok, true);
      assert.equal(conflictApply.results[0].outcome, "conflict");
      assert.equal(conflictApply.results[0].code, "CONFLICT_SKIPPED");

      // 13. 受控 probeTransport 接缝验证完整元组与 hasTargetChanged 拒绝
      const probeRes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.test_account", {
        accountId: zcodeAcct.accountId,
        model: "GLM-5.4",
      });
      assert.equal(probeRes.ok, true);
      assert.equal(capturedProbes.length, 1);
      assert.equal(capturedProbes[0]!.url, "https://open.bigmodel.cn/api/anthropic/v1/messages");
      assert.equal(capturedProbes[0]!.headers["x-api-key"], fixture.zcodeKeyMax);
      assert.equal(capturedProbes[0]!.body.model, "GLM-5.4");

      const targetChangeReject = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.upsert_account", {
        accountId: zcodeAcct.accountId,
        label: zcodeAcct.label,
        protocol: zcodeAcct.protocol,
        baseUrl: "https://api.z.ai/api/anthropic/v1",
        models: zcodeAcct.models,
      });
      assert.equal(targetChangeReject.ok, false);
      assert.equal(targetChangeReject.code, "API_KEY_REQUIRED");
    } finally {
      await runtime.dispose();
    }
  } finally {
    await sandbox.cleanup();
  }
});

test("CR P1-1/P1-2 · Magpie 路由组跨条目凭据隔离、成员歧义拒绝与版本化轮换键不被误删", async () => {
  const sandbox = await createTestSandbox({ runId: "cr-p11-p12" });
  try {
    const runId = Date.now().toString(36);
    const crossStaticSecret = `sk-cross-static-${runId}-secret`;
    const crossZcodeSecret = `sk-cross-zcode-${runId}-secret`;
    const magpieDir = sandbox.paths.magpieDir();
    await fs.mkdir(magpieDir, { recursive: true });
    await writeFixtureFile(
      path.join(magpieDir, "providers.json"),
      JSON.stringify(
        {
          providers: [
            {
              id: "prov-clean",
              name: "Clean Provider",
              chat: "https://api.example.com/v1",
              key: crossStaticSecret,
              models: ["gpt-4o"],
            },
            {
              id: "prov-multi",
              name: "Multi Key Provider",
              chat: "https://api.multi.example.com/v1",
              keys: [
                { id: "k0", key: `sk-multi-0-${runId}` },
                { id: "k1", key: `sk-multi-1-${runId}` },
              ],
              models: ["gpt-4.1"],
            },
            {
              id: "prov-concurrent",
              name: "Concurrent Import Provider",
              chat: "https://api.concurrent.example.com/v1",
              key: `sk-concurrent-${runId}`,
              models: ["gpt-4o-mini"],
            },
          ],
          groups: [
            {
              id: `grp-leak-static-${crossStaticSecret}`,
              name: `Leak Static ${crossStaticSecret}`,
              modelAlias: `group/${crossZcodeSecret}`,
              members: ["prov-clean/gpt-4o"],
            },
            {
              id: "grp-ambiguous",
              name: "Ambiguous Group",
              modelAlias: "group/ambiguous",
              members: ["prov-multi/gpt-4.1"],
            },
          ],
        },
        null,
        2,
      ),
    );
    await writeFixtureFile(
      path.join(magpieDir, "logins.json"),
      JSON.stringify(
        {
          "plugin:zcode": [
            {
              id: "zcode-secret-holder",
              name: "ZCode Secret Holder",
              apiKey: crossZcodeSecret,
              on: true,
              order: 1,
            },
          ],
        },
        null,
        2,
      ),
    );

    const runtime = sandbox.createServer({
      initialPort: 0,
      autoStartHttp: false,
      modules: [
        createProvidersModuleRegistrar({}),
        registerMcpModule,
        registerSkillsModule,
        registerHooksModule,
        createImportsModuleRegistrar([], {}),
      ],
    });
    await runtime.readyPromise;
    try {
      // P1-1: 跨条目明文凭据出现在路由组 id/name/modelAlias 中时必须被脱敏且整组隔离，预览零明文泄露
      const preview = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {
        sourceIds: ["magpie"],
      });
      const previewJson = JSON.stringify(preview);
      assert.equal(previewJson.includes(crossStaticSecret), false, "跨条目静态凭据不得泄露至路由组预览");
      assert.equal(previewJson.includes(crossZcodeSecret), false, "zcode 凭据不得泄露至路由组预览");

      const magpieSource = preview.sources.find((s: any) => s.sourceId === "magpie");
      assert.equal(magpieSource?.status, "ready");
      const leakedGroup = magpieSource.items.find(
        (i: any) => i.kind === "routing_group" && i.status === "unsupported" && i.detailNote?.includes("包含凭据"),
      );
      assert.ok(leakedGroup, "含跨条目明文凭据的路由组必须标记为 unsupported 且附带包含凭据原因");
      assert.equal(leakedGroup.selectable, false);

      // P1-2b: 预设非导入版本化轮换暂存键，确保 QuickImportService 孤立键清理绝不误删 :v<epoch>
      const stagingRef = "provider:acct_manual_test:api_key:v2";
      await runtime.ctx.secrets.set(stagingRef, "api_key", `sk-staging-${runId}`);

      // P1-2a: 同批勾选多个匹配成员候选时，路由组必须因成员歧义返回 DEPENDENCY_MISSING，禁止任选其一
      const ambiguousGroup = magpieSource.items.find(
        (i: any) => i.kind === "routing_group" && i.normalizedKey === "group/ambiguous",
      );
      assert.ok(ambiguousGroup, "应存在无凭据泄露的歧义测试路由组");
      const multiItems = magpieSource.items.filter(
        (i: any) => i.kind === "provider" && ambiguousGroup.dependencyIds.includes(i.itemId),
      );
      assert.equal(multiItems.length, 2, "多 Key 条目应拆分为 2 个候选");

      const applyRes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: preview.previewToken,
        itemIds: [...multiItems.map((i: any) => i.itemId), ambiguousGroup.itemId],
      });
      assert.equal(applyRes.ok, true);
      const groupResult = applyRes.results.find((r: any) => r.itemId === ambiguousGroup.itemId);
      assert.equal(groupResult?.outcome, "failed");
      assert.equal(groupResult?.code, "DEPENDENCY_MISSING");
      assert.equal(
        runtime.ctx.secrets.get(stagingRef),
        `sk-staging-${runId}`,
        "QuickImportService 不得误删其他账号的版本化轮换暂存键",
      );

      // P1-3 并发轮换回归：真实导入 acct_imp_* 账号 -> 发起 upsert_account 写 :v2 后、store.mutate 前暂停 -> 并发执行第二笔 pcc.import.apply -> 放行提交 -> 断言 :v2 密钥在导入期间与提交后均存活有效
      const cleanProvItem = magpieSource.items.find((i: any) => i.kind === "provider" && i.safeName === "Clean Provider");
      assert.ok(cleanProvItem, "应存在可导入的 Clean Provider 条目");
      const firstApply = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: preview.previewToken,
        itemIds: [cleanProvItem.itemId],
      });
      assert.equal(firstApply.ok, true);
      assert.equal(firstApply.summary.imported, 1);

      const listedAfterFirst = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.list", {});
      const importedAcct = listedAfterFirst.accounts.find((a: any) => a.accountId.startsWith("acct_imp_") && a.label === "Clean Provider");
      assert.ok(importedAcct, "应创建确定性 acct_imp_* 账号");

      const expectedV2Ref = `provider:${importedAcct.accountId}:api_key:v2`;
      const rotatedSecret = `sk-rotated-v2-${runId}-secret`;
      const enteredV2 = createDeferred<void>();
      const releaseV2 = createDeferred<void>();
      const origSecretsSet = runtime.ctx.secrets.set.bind(runtime.ctx.secrets);
      let v2Paused = false;
      (runtime.ctx.secrets as unknown as { set: typeof runtime.ctx.secrets.set }).set = async (ref, kind, value) => {
        await origSecretsSet(ref, kind, value);
        if (ref === expectedV2Ref && !v2Paused) {
          v2Paused = true;
          enteredV2.resolve();
          await releaseV2.promise;
        }
      };

      const rotatePromise = sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.upsert_account", {
        accountId: importedAcct.accountId,
        label: importedAcct.label,
        protocol: importedAcct.protocol,
        baseUrl: importedAcct.baseUrl,
        apiKey: rotatedSecret,
        models: importedAcct.models,
      });

      await enteredV2.promise;
      assert.equal(runtime.ctx.secrets.get(expectedV2Ref), rotatedSecret, "写 :v2 后尚未 store.mutate 时新密钥已入 Vault");

      // 在 upsert_account 暂停于写 :v2 后、store.mutate 前期间，并发执行第二笔 pcc.import.apply（触发孤立键清理扫描）
      const secondPreview = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {
        sourceIds: ["magpie"],
      });
      const secondMpItems = secondPreview.sources.find((s: any) => s.sourceId === "magpie").items as any[];
      const secondClean = secondMpItems.find((i: any) => i.kind === "provider" && i.safeName === "Clean Provider");
      const secondConcurrentItem = secondMpItems.find(
        (i: any) => i.kind === "provider" && i.safeName === "Concurrent Import Provider",
      );
      assert.equal(secondClean?.status, "existing");
      assert.ok(secondConcurrentItem, "应存在未导入的 Concurrent Import Provider 供并发第二笔导入");
      const concurrentApply = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: secondPreview.previewToken,
        itemIds: [secondConcurrentItem.itemId],
      });
      assert.equal(concurrentApply.ok, true);
      assert.equal(concurrentApply.summary.imported, 1);
      assert.equal(
        runtime.ctx.secrets.get(expectedV2Ref),
        rotatedSecret,
        "并发执行第二笔 pcc.import.apply 期间不得误删正在轮换的 :v2 密钥",
      );

      releaseV2.resolve();
      (runtime.ctx.secrets as unknown as { set: typeof runtime.ctx.secrets.set }).set = origSecretsSet;
      const rotateResult = await rotatePromise;
      assert.equal(rotateResult.ok, true);
      assert.equal(
        runtime.ctx.secrets.get(expectedV2Ref),
        rotatedSecret,
        "轮换提交完成后 :v2 密钥必须持续存活有效",
      );
    } finally {
      await runtime.dispose();
    }
  } finally {
    await sandbox.cleanup();
  }
});

test("CR R2 P1-1 · 启用 ZCode 登录且 loginId 含合成凭据时预览与组导入响应 DTO 零明文泄露", async () => {
  const runId = crypto.randomBytes(4).toString("hex");
  const sandbox = await createTestSandbox({ runId: `cr-r2-p1-1-${runId}` });
  const loginCredSentinel = `sk-zcode-loginid-cred-${runId}`;
  const zcodeApiKeySentinel = `sk-zcode-apikey-${runId}`;

  try {
    const magpieDir = sandbox.paths.magpieDir();
    await fs.mkdir(magpieDir, { recursive: true });
    await writeFixtureFile(
      path.join(magpieDir, "providers.json"),
      JSON.stringify(
        {
          providers: [
            {
              id: "zcode",
              name: "ZCode",
              models: ["GLM-5.4"],
            },
          ],
          groups: [
            {
              id: "grp-zcode-only",
              name: "ZCode Route",
              modelAlias: "group/zcode-only",
              members: ["zcode/GLM-5.4:max"],
            },
          ],
        },
        null,
        2,
      ),
    );
    await writeFixtureFile(
      path.join(magpieDir, "plugin-providers.json"),
      JSON.stringify(
        {
          zcode: {
            id: "zcode",
            baseURL: "https://open.bigmodel.cn/api/anthropic/v1",
            models: { "GLM-5.4": {} },
          },
        },
        null,
        2,
      ),
    );
    await writeFixtureFile(
      path.join(magpieDir, "logins.json"),
      JSON.stringify(
        {
          "plugin:zcode": [
            {
              loginId: loginCredSentinel,
              name: "ZCode Synthetic Account",
              on: true,
              order: 1,
              apiKey: zcodeApiKeySentinel,
            },
          ],
        },
        null,
        2,
      ),
    );

    const runtime = sandbox.createServer({
      initialPort: 0,
      autoStartHttp: false,
      modules: [
        createProvidersModuleRegistrar({}),
        registerMcpModule,
        registerSkillsModule,
        registerHooksModule,
        createImportsModuleRegistrar([], {}),
      ],
    });
    await runtime.readyPromise;
    try {
      const preview = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {
        sourceIds: ["magpie"],
      });
      assert.equal(preview.ok, true);
      const previewJson = JSON.stringify(preview);
      for (const secret of [loginCredSentinel, zcodeApiKeySentinel]) {
        for (const variant of secretVariants(secret)) {
          assert.equal(previewJson.includes(variant), false, `预览 DTO（含 itemId 与 dependencyIds）不得泄露凭据变体: ${variant}`);
        }
      }

      const mpItems = preview.sources.find((s: any) => s.sourceId === "magpie").items as any[];
      const zcodeItem = mpItems.find((i) => i.kind === "provider" && i.safeName === "ZCode Synthetic Account");
      const groupItem = mpItems.find((i) => i.kind === "routing_group" && i.normalizedKey === "group/zcode-only");
      assert.ok(zcodeItem && groupItem);
      assert.match(zcodeItem.itemId, /^magpie-login:zcode:[0-9a-f]{16}$/);
      assert.equal(groupItem.dependencyIds.includes(zcodeItem.itemId), true);

      const applyRes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: preview.previewToken,
        itemIds: [zcodeItem.itemId, groupItem.itemId],
      });
      assert.equal(applyRes.ok, true);
      assert.equal(applyRes.summary.imported, 2);
      const applyJson = JSON.stringify(applyRes);
      for (const secret of [loginCredSentinel, zcodeApiKeySentinel]) {
        for (const variant of secretVariants(secret)) {
          assert.equal(applyJson.includes(variant), false, `组导入响应 DTO 不得泄露凭据变体: ${variant}`);
        }
      }
    } finally {
      await runtime.dispose();
    }
  } finally {
    await sandbox.cleanup();
  }
});

test("CR R2 P1-7 · 两个独立成员共享同一端点时预览、联动勾选与按原成员顺序提交回归", async () => {
  const runId = crypto.randomBytes(4).toString("hex");
  const sandbox = await createTestSandbox({ runId: `cr-r2-p1-7-${runId}` });
  const { toggleImportItemSelection } = await import("../../client/shell/quick-import-helpers");

  try {
    const magpieDir = sandbox.paths.magpieDir();
    await fs.mkdir(magpieDir, { recursive: true });
    await writeFixtureFile(
      path.join(magpieDir, "providers.json"),
      JSON.stringify(
        {
          providers: [
            {
              id: "prov-first",
              name: "Shared Endpoint Alpha",
              chat: "https://shared-endpoint.example.com/v1",
              key: `sk-shared-alpha-${runId}`,
              models: ["gpt-4o"],
            },
            {
              id: "prov-second",
              name: "Shared Endpoint Beta",
              chat: "https://shared-endpoint.example.com/v1",
              key: `sk-shared-beta-${runId}`,
              models: ["gpt-4.1"],
            },
          ],
          groups: [
            {
              id: "grp-shared-ep",
              name: "Shared Endpoint Order",
              modelAlias: "group/shared-order",
              members: ["prov-second/gpt-4.1", "prov-first/gpt-4o"],
            },
          ],
        },
        null,
        2,
      ),
    );

    const runtime = sandbox.createServer({
      initialPort: 0,
      autoStartHttp: false,
      modules: [
        createProvidersModuleRegistrar({}),
        registerMcpModule,
        registerSkillsModule,
        registerHooksModule,
        createImportsModuleRegistrar([], {}),
      ],
    });
    await runtime.readyPromise;
    try {
      const preview = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.preview", {
        sourceIds: ["magpie"],
      });
      assert.equal(preview.ok, true);
      const mpItems = preview.sources.find((s: any) => s.sourceId === "magpie").items as any[];
      const alphaItem = mpItems.find((i) => i.kind === "provider" && i.safeName === "Shared Endpoint Alpha");
      const betaItem = mpItems.find((i) => i.kind === "provider" && i.safeName === "Shared Endpoint Beta");
      const groupItem = mpItems.find((i) => i.kind === "routing_group" && i.normalizedKey === "group/shared-order");
      assert.ok(alphaItem && betaItem && groupItem);
      assert.equal(groupItem.dependencyGroups?.length, 2, "两个独立成员必须直出两个独立候选组");
      assert.deepEqual(
        groupItem.dependencyGroups.map((g: any) => g.candidateIds),
        [[betaItem.itemId], [alphaItem.itemId]],
        "dependencyGroups 必须严格保持源成员顺序（先 Beta 后 Alpha）",
      );

      // 模拟前端交互勾选路由组：仅靠 toggleImportItemSelection 自动补齐两个共享同端点的独立成员且无假歧义
      const selectionOutcome = toggleImportItemSelection({
        item: groupItem,
        selectedIds: new Set(),
        allItems: mpItems,
      });
      assert.equal(selectionOutcome.ambiguousCandidateGroups.length, 0, "共享同一端点的两个独立成员不得触发假歧义");
      assert.equal(selectionOutcome.autoSelectedDependencies.length, 2);
      assert.equal(selectionOutcome.nextSelectedIds.has(groupItem.itemId), true);
      assert.equal(selectionOutcome.nextSelectedIds.has(alphaItem.itemId), true);
      assert.equal(selectionOutcome.nextSelectedIds.has(betaItem.itemId), true);

      const applyRes = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.import.apply", {
        previewToken: preview.previewToken,
        itemIds: [...selectionOutcome.nextSelectedIds],
      });
      assert.equal(applyRes.ok, true);
      assert.equal(applyRes.summary.imported, 3);

      const listed = await sandbox.host.invokeRpc<Record<string, unknown>, any>("pcc.providers.list", {});
      const alphaAcct = listed.accounts.find((a: any) => a.label === "Shared Endpoint Alpha");
      const betaAcct = listed.accounts.find((a: any) => a.label === "Shared Endpoint Beta");
      const createdGroup = listed.groups.find((g: any) => g.modelAlias === "group/shared-order");
      assert.ok(alphaAcct && betaAcct && createdGroup);
      assert.deepEqual(
        createdGroup.members,
        [
          { accountId: betaAcct.accountId, upstreamModel: "gpt-4.1" },
          { accountId: alphaAcct.accountId, upstreamModel: "gpt-4o" },
        ],
        "提交后的路由组成员必须保持原始声明顺序（prov-second 在前，prov-first 在后）",
      );
    } finally {
      await runtime.dispose();
    }
  } finally {
    await sandbox.cleanup();
  }
});
