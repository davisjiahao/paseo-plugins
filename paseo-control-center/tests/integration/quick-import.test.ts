import assert from "node:assert/strict"; // 引入严格断言验证快速导入契约、零写入、冲突与零泄露
import crypto from "node:crypto"; // 引入 SHA-256 哈希工具核验源配置只读零变化
import fs from "node:fs/promises"; // 引入文件系统读写与只读权限控制 API
import http from "node:http"; // 通过隔离回环 MCP 端点观察实际解析后的请求头
import path from "node:path"; // 引入路径拼接工具
import { DatabaseSync } from "node:sqlite"; // 引入 Node 内置 SQLite 构造 CC Switch 含 WAL 夹具
import test from "node:test"; // 引入 Node 原生测试运行器
import { createDeferred } from "../providers/fixtures/mock-upstream"; // 复用测试用的确定性异步门闩
import { sha256Buffer } from "../../server/core/atomic-fs"; // 引入统一哈希计算工具
import { getMcpModuleController } from "../../server/modules/mcp"; // 通过实际连接池验证未补凭据的建连门禁
import { normalizeMcpStoredConfig } from "../../server/modules/mcp/types"; // 引入 MCP 配置规整器核验落盘禁用态与 Vault 引用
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
