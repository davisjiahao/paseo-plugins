import crypto from "node:crypto"; // 引入确定性哈希生成测试凭据与文件指纹
import fs from "node:fs/promises"; // 引入异步文件读写 API 用于 seed 测试数据
import path from "node:path"; // 引入父目录提取工具
import { ControllableFaultInjector } from "../../../server/core/faults"; // 引入 MOCK-PCC-pcc-001 核心故障注入器
import { type FileVersionAnchor } from "../../../shared/types"; // 引入文件锚点类型
import { readFileAnchor } from "../../../server/core/atomic-fs"; // 引入只读锚点采集工具
import type { PathResolver } from "../../../server/core/paths"; // 引入可注入路径解析器

// 改动原因：交付 T0 共享确定性 DATA 与 MOCK 夹具库（04 §3.1/§4.3）；业务背景：覆盖 DATA-001..004/011/012 与 MOCK-001/005，供 T0 core.test.ts 及后续 M1–M5 只读复用；影响范围：tests/core/helpers/、M1–M5

export const CODEX_SYNTHETIC_TARGET_BYTES = 23435; // DATA-PCC-pcc-001 规定的 Codex 合成 TOML 精确字节数（04 §3.1/TC-002）

async function writeSeedFile(filePath: string, content: string | Buffer, mode?: number): Promise<void> { // 夹具初始化写文件辅助（自动建父目录）
  await fs.mkdir(path.dirname(filePath), { recursive: true }); // 确保父目录存在
  await fs.writeFile(filePath, content, mode !== undefined ? { mode } : undefined); // 写入确定性初始字节
}

/**
 * 构造严格等于 23435 字节的 Codex TOML 合成基线（含编号注释、未知节 [analytics.custom_metrics]、[hooks.state] 及可选 Magpie 3425 节）。
 */
export function buildCodex23435Toml(variant: "magpie" | "unmanaged" = "magpie"): {
  content: string;
  preservedCommentLines: string[];
  preservedUnknownSection: string;
} { // 精确生成 23435B Codex config.toml 并返回需逐字保真的注释与未知节
  const headerLines =
    variant === "magpie"
      ? [
          "# Codex synthetic baseline (DATA-PCC-pcc-001) - keep comments intact",
          'model = "gpt-5.3-codex"',
          'model_provider = "magpie"',
          "",
          "[model_providers.magpie]",
          'name = "Magpie Local"',
          'base_url = "http://127.0.0.1:3425/v1"',
          'wire_api = "responses"',
          'env_key = "MAGPIE_API_KEY"',
          "",
          "[mcp_servers.magpie]",
          'url = "http://127.0.0.1:3425/mcp/codex"',
          "enabled = true",
          "",
        ]
      : [
          "# Codex synthetic baseline (DATA-PCC-pcc-001 unmanaged) - keep comments intact",
          'model = "gpt-5.3-codex"',
          'model_provider = "openai"',
          "",
          "[model_providers.openai]",
          'name = "OpenAI Official"',
          'base_url = "https://api.openai.com/v1"',
          'wire_api = "responses"',
          'env_key = "OPENAI_API_KEY"',
          "",
        ];

  const preservedUnknownSection = [
    "[hooks.state]",
    'trusted_workspace = "/sandbox/demo"',
    'last_sync_rev = 7',
    "",
    "[analytics.custom_metrics]",
    'owner = "pcc-qa"',
    'sample_rate = 100',
    'tags = ["preserve-order", "unknown-section"]',
    "",
  ].join("\n"); // 需在节级补丁后 100% 原样保留的未知节与 [hooks.state]

  const baseHead = `${headerLines.join("\n")}${preservedUnknownSection}`; // 拼接头部配置与保留节
  const commentLines: string[] = []; // 记录所有编号注释行用于接管后字节级保真校验
  let body = baseHead; // 累积完整文本
  let seq = 1; // 编号注释序号

  while (Buffer.byteLength(body, "utf8") < CODEX_SYNTHETIC_TARGET_BYTES - 120) { // 循环追加固定长度编号注释直至接近 23435 字节
    const line = `# pcc-numbered-comment-${String(seq).padStart(4, "0")} :: keep-exact-bytes :: block-${String(seq % 17).padStart(2, "0")}`;
    commentLines.push(line); // 记录注释行
    body += `${line}\n`; // 追加行
    seq += 1; // 递增序号
  }

  const remaining = CODEX_SYNTHETIC_TARGET_BYTES - Buffer.byteLength(body, "utf8"); // 计算最后一行精确填充字节数
  const prefix = "# pcc-pad-tail:"; // 尾行注释前缀
  const padCount = remaining - Buffer.byteLength(prefix, "utf8") - 1; // 减去尾换行符 1 字节
  const tailLine = `${prefix}${"x".repeat(Math.max(0, padCount))}`; // 精确补齐至 23435 字节
  commentLines.push(tailLine); // 记录尾行
  body += `${tailLine}\n`; // 追加尾行与换行

  if (Buffer.byteLength(body, "utf8") !== CODEX_SYNTHETIC_TARGET_BYTES) { // 防御性自检确保精确 23435 字节
    throw new Error(`Codex TOML size mismatch: got ${Buffer.byteLength(body, "utf8")}, want ${CODEX_SYNTHETIC_TARGET_BYTES}`);
  }

  return {
    content: body,
    preservedCommentLines: commentLines,
    preservedUnknownSection,
  };
}

/**
 * DATA-PCC-pcc-001（六态只读扫描基线）：
 * AGY=Unmanaged, Codex=Magpie-Managed(23435B), Claude=TakenOver, Pi=Drifted, OpenCode=ParseError('{'), Paseo=Missing。
 */
export async function seedData001SixStates(paths: PathResolver, activePort: number): Promise<string[]> { // 按 04 §3.1 赋 6 种不同目标状态并返回全部受管文件路径
  // 1) AGY -> Unmanaged（合法 mcp_config.json，无 3425 与 PCC 项，保留原生 oauth-personal）
  await writeSeedFile(
    paths.agyMcpConfigPath(),
    JSON.stringify(
      {
        authMode: "oauth-personal",
        mcpServers: {
          localDocs: { url: "https://docs.example.com/mcp" },
        },
      },
      null,
      2,
    ),
  );

  // 2) Codex -> Magpie-Managed（精确 23435B TOML 指向 3425）
  const codexFixture = buildCodex23435Toml("magpie");
  await writeSeedFile(paths.codexConfigPath(), codexFixture.content);

  // 3) Claude -> TakenOver（settings.json + .claude.json 全部指向当前 activePort）
  await writeSeedFile(
    paths.claudeSettingsPath(),
    JSON.stringify(
      {
        env: {
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${activePort}`,
          ANTHROPIC_AUTH_TOKEN: "${PASEO_CC_GATEWAY_TOKEN}",
        },
      },
      null,
      2,
    ),
  );
  await writeSeedFile(
    paths.claudeJsonPath(),
    JSON.stringify(
      {
        mcpServers: {
          pcc: {
            type: "http",
            url: `http://127.0.0.1:${activePort}/mcp/claude`,
            headers: { Authorization: "Bearer ${PASEO_CC_GATEWAY_TOKEN}" },
          },
        },
      },
      null,
      2,
    ),
  );

  // 4) Pi -> Drifted（models.json 指向旧端口 3459 且 settings.json 残留 magpie/group/complex fallback）
  await writeSeedFile(
    paths.piModelsPath(),
    JSON.stringify(
      {
        providers: {
          pcc: {
            baseUrl: "http://127.0.0.1:3459/v1",
            api: "openai-completions",
            authHeader: true,
            apiKey: "${PASEO_CC_GATEWAY_TOKEN}",
            models: [{ id: "group/normal", name: "Normal" }],
          },
        },
      },
      null,
      2,
    ),
  );
  await writeSeedFile(
    paths.piSettingsPath(),
    JSON.stringify(
      {
        defaultProvider: "pcc",
        defaultModel: "pcc/group/normal",
        fallback: ["magpie/group/complex"],
      },
      null,
      2,
    ),
  );
  await writeSeedFile(
    paths.piMcpPath(),
    JSON.stringify(
      {
        mcpServers: {
          pcc: {
            url: "http://127.0.0.1:3459/mcp/pi",
            headers: { Authorization: "Bearer ${PASEO_CC_GATEWAY_TOKEN}" },
          },
        },
      },
      null,
      2,
    ),
  );

  // 5) OpenCode -> ParseError（单字节非法 JSON '{'）
  await writeSeedFile(paths.opencodeConfigPath(), "{");

  // 6) Paseo -> Missing（显式确保不存在 ~/.paseo/config.json）
  await fs.rm(paths.paseoConfigPath(), { force: true }).catch(() => undefined);

  return [
    paths.agyMcpConfigPath(),
    paths.codexConfigPath(),
    paths.claudeSettingsPath(),
    paths.claudeJsonPath(),
    paths.piModelsPath(),
    paths.piSettingsPath(),
    paths.piMcpPath(),
    paths.opencodeConfigPath(),
    paths.paseoConfigPath(),
  ]; // 返回 6 目标全部受管路径供零写断言逐一校验
}

export interface MigratableData001Result { // 6 目标可迁移基线返回元数据
  codexCommentLines: string[]; // Codex 23435B 原注释行清单
  codexUnknownSection: string; // Codex 未知节原文
  allManagedPaths: string[]; // 6 目标全部受管文件路径
}

/**
 * DATA-PCC-pcc-001（成功迁移组）：全部 6 个目标均处于有效可迁移起始配置（原 Magpie 3425 基线），用于 TC-002 6/6 接管与还原。
 */
export async function seedData001MigratableAll(paths: PathResolver): Promise<MigratableData001Result> { // 初始化 6 目标有效起始配置
  // 1) AGY：保留 oauth-personal、一个外部 MCP 与一个旧 Magpie 3425 MCP
  await writeSeedFile(
    paths.agyMcpConfigPath(),
    JSON.stringify(
      {
        authMode: "oauth-personal",
        mcpServers: {
          magpie: { url: "http://127.0.0.1:3425/mcp/agy" },
          keepOther: { url: "https://keep.example.com/mcp" },
        },
      },
      null,
      2,
    ),
  );

  // 2) Codex：精确 23435 字节含编号注释、[hooks.state]、未知节及 3425 配置
  const codex = buildCodex23435Toml("magpie");
  await writeSeedFile(paths.codexConfigPath(), codex.content);

  // 3) Claude：settings.json + .claude.json 均指向 Magpie 3425，保留其他字段
  await writeSeedFile(
    paths.claudeSettingsPath(),
    JSON.stringify(
      {
        theme: "dark",
        env: {
          ANTHROPIC_BASE_URL: "http://127.0.0.1:3425",
          ANTHROPIC_AUTH_TOKEN: "old-magpie-token",
          CUSTOM_KEEP: "yes",
        },
      },
      null,
      2,
    ),
  );
  await writeSeedFile(
    paths.claudeJsonPath(),
    JSON.stringify(
      {
        projects: { "/demo": { allowedTools: ["Read"] } },
        mcpServers: {
          magpie: { type: "http", url: "http://127.0.0.1:3425/mcp/claude" },
          customLocal: { type: "http", url: "https://custom.example.com/mcp" },
        },
      },
      null,
      2,
    ),
  );

  // 4) Pi：models.json + settings.json（含默认与 fallback magpie/group/*）+ mcp.json（3425）
  await writeSeedFile(
    paths.piModelsPath(),
    JSON.stringify(
      {
        providers: {
          magpie: {
            baseUrl: "http://127.0.0.1:3425/v1",
            api: "openai-completions",
            authHeader: true,
            apiKey: "old-magpie-key",
            models: [
              { id: "group/normal", name: "Magpie Normal" },
              { id: "group/complex", name: "Magpie Complex" },
            ],
          },
        },
      },
      null,
      2,
    ),
  );
  await writeSeedFile(
    paths.piSettingsPath(),
    JSON.stringify(
      {
        defaultProvider: "magpie",
        defaultModel: "magpie/group/normal",
        fallback: ["magpie/group/complex", "openai/gpt-5"],
        uiDensity: "compact",
      },
      null,
      2,
    ),
  );
  await writeSeedFile(
    paths.piMcpPath(),
    JSON.stringify(
      {
        mcpServers: {
          magpie: { url: "http://127.0.0.1:3425/mcp/pi" },
          keepTool: { url: "https://pi-keep.example.com/mcp" },
        },
      },
      null,
      2,
    ),
  );

  // 5) OpenCode：顶层 model + agents.*.model 指向 magpie/group/* + 3425 MCP
  await writeSeedFile(
    paths.opencodeConfigPath(),
    JSON.stringify(
      {
        model: "magpie/group/normal",
        provider: {
          magpie: {
            options: {
              baseURL: "http://127.0.0.1:3425/v1",
              apiKey: "old-magpie-oc-key",
            },
          },
        },
        agents: {
          coder: { model: "magpie/group/complex" },
          reviewer: { model: "magpie/group/normal" },
        },
        mcp: {
          magpie: { type: "remote", url: "http://127.0.0.1:3425/mcp/opencode", enabled: true },
          keepRemote: { type: "remote", url: "https://oc-keep.example.com/mcp", enabled: true },
        },
      },
      null,
      2,
    ),
  );

  // 6) Paseo：agents.metadataGeneration.providers 指向 magpie/group/normal 且含 thinkingOptionId 与未知字段
  await writeSeedFile(
    paths.paseoConfigPath(),
    JSON.stringify(
      {
        version: 1,
        agents: {
          metadataGeneration: {
            providers: [
              {
                provider: "pi",
                model: "magpie/group/normal",
                thinkingOptionId: "high",
                extraField: "keep-zod-passthrough",
              },
            ],
          },
        },
      },
      null,
      2,
    ),
  );

  // 7) PCC 控制中心基础启用目录（loopback-none 账号 + group/normal & group/complex，不入 allManagedPaths；T02b-1）
  const configPath = paths.configPath(); // 改动原因：为可迁移基线预置有效启用路由组与免密环回账号，支撑同源目录迁移（T02b-1）；业务背景：保持 TC-002/compat/cross-module 与目录真值门禁一致；影响范围：tests/core/helpers/fixtures.ts
  await fs.mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 }); // 确保控制中心目录权限为 0700
  await fs.chmod(path.dirname(configPath), 0o700); // 显式收紧目录权限不受 umask 影响
  await writeSeedFile(
    configPath,
    `${JSON.stringify(
      {
        version: 1, // ConfigDocument 版本 1
        configVersion: 1, // 预置初始配置版本号
        sections: {
          providers: {
            accounts: [
              {
                accountId: "seed-loopback-account", // 预置环回免密账号 ID
                label: "Seed Local Loopback", // 预置账号展示名
                protocol: "openai_chat", // 标准 OpenAI 协议
                authType: "api_key", // API Key 鉴权类别
                baseUrl: "http://127.0.0.1:11434/v1", // 本地环回基址满足 loopback-none 校验
                credentialMode: "loopback-none", // 环回免密模式避免写 Vault 密钥
                secretRef: "account:seed-loopback-account:api_key", // 逻辑引用键
                disabled: false, // 账号启用
                state: "active", // 账号活跃态
                cooldownUntil: null, // 无冷却
                consecutiveFailures: 0, // 零失败
                credentialEpoch: 1, // 初始凭据纪元
                models: ["group/normal", "group/complex"], // 声明支持的路由模型
              },
            ],
            groups: [
              {
                groupId: "seed-group-normal", // 预置常规路由组 ID
                name: "Normal Group", // 路由组名称
                modelAlias: "group/normal", // 对应 DATA-001 magpie/group/normal
                disabled: false, // 启用状态
                members: [{ accountId: "seed-loopback-account", upstreamModel: "group/normal" }], // 指向预置环回账号
              },
              {
                groupId: "seed-group-complex", // 预置复杂路由组 ID
                name: "Complex Group", // 路由组名称
                modelAlias: "group/complex", // 对应 DATA-001 magpie/group/complex
                disabled: false, // 启用状态
                members: [{ accountId: "seed-loopback-account", upstreamModel: "group/complex" }], // 指向预置环回账号
              },
            ],
          },
          mcp: { servers: [], endpoints: {} }, // 默认空 MCP 分区
          skills: { notes: {} }, // 默认空 Skills 分区
          hooks: { paseoRules: [], selfChecks: {} }, // 默认空 Hooks 分区
          runtime: { lastPort: null }, // 默认运行态分区
        },
      },
      null,
      2,
    )}\n`,
    0o600, // 配置文件 0600 权限
  );
  await fs.chmod(configPath, 0o600); // 显式收紧 config.json 为 0600

  return {
    codexCommentLines: codex.preservedCommentLines,
    codexUnknownSection: codex.preservedUnknownSection,
    allManagedPaths: [
      paths.agyMcpConfigPath(),
      paths.codexConfigPath(),
      paths.claudeSettingsPath(),
      paths.claudeJsonPath(),
      paths.piModelsPath(),
      paths.piSettingsPath(),
      paths.piMcpPath(),
      paths.opencodeConfigPath(),
      paths.paseoConfigPath(),
    ],
  };
}

/**
 * DATA-PCC-pcc-002：采集指定路径集合的存在性与 SHA-256 锚点，供接管前/后/还原前/故障后精确对比。
 */
export async function captureFileAnchors(filePaths: readonly string[]): Promise<FileVersionAnchor[]> { // 批量采集只读文件锚点
  return Promise.all(filePaths.map((filePath) => readFileAnchor(filePath))); // 并行读取避免副作用
}

/**
 * DATA-PCC-pcc-003：按 runId 确定性生成测试合成敏感值（仅存内存供 Vault 与 Redactor 断言，严禁落入日志）。
 */
export function createData003SecretsFixture(runId: string): {
  apiKey: string;
  oauthAccess: string;
  oauthRefresh: string;
  shortSecret7: string;
  corruptJsonBytes: string;
} { // 确定性构造本轮合成假凭据与 7 字符短值
  const digest = crypto.createHash("sha256").update(`DATA-003:${runId}`).digest("hex"); // 按 runId 派生唯一假值
  return {
    apiKey: `sk-pcc-test-${digest.slice(0, 24)}`, // 假上游 API Key
    oauthAccess: `ya29.pcc-access-${digest.slice(24, 48)}`, // 假 OAuth access token
    oauthRefresh: `1//pcc-refresh-${digest.slice(40, 64)}`, // 假 OAuth refresh token
    shortSecret7: `S${digest.slice(0, 6)}`, // 精确 7 字符短值（<8 必须全掩码 ****）
    corruptJsonBytes: '{"keys":', // 04 §3.1 规定的坏 JSON 字节样本
  };
}

/**
 * DATA-PCC-pcc-004：端口校验输入矩阵与未注册 Agent 名称常量。
 */
export const DATA_004_PORT_CASES = { // 对齐 04 §3.1 与 TC-008
  invalidPorts: [80, 70000, 3460.5, 1023, 65536] as readonly number[], // 必须拒绝的非法端口列表
  validBoundaryPorts: [1024, 65535] as readonly number[], // 必须通过字段校验的边界合法端口
  emptyResetInputs: ["", "   ", undefined, null] as readonly unknown[], // 清空/空值恢复默认 3460
  unknownAgentName: "unknown" as const, // 未注册 MCP Agent 名称
};

/**
 * DATA-PCC-pcc-011：已检查可退场基线（OpenCode Missing，其余全部指向 PCC）。
 */
export async function seedData011RetireReady( // 供 M4/T0 共享复用：支持写入与当前本地网关匹配的静态 AGY Token（配合 S12 真实凭据探针）
  paths: PathResolver,
  activePort: number,
  agyInlineToken = "local-tok",
): Promise<void> {
  await writeSeedFile(
    paths.agyMcpConfigPath(),
    JSON.stringify({ mcpServers: { pcc: { url: `http://127.0.0.1:${activePort}/mcp/agy`, headers: { Authorization: `Bearer ${agyInlineToken}` } } } }),
  );
  await writeSeedFile(
    paths.codexConfigPath(),
    [
      'model_provider = "pcc"',
      "[model_providers.pcc]",
      `base_url = "http://127.0.0.1:${activePort}/v1"`,
      'wire_api = "responses"',
      'env_key = "PASEO_CC_GATEWAY_TOKEN"',
      "[mcp_servers.pcc]",
      `url = "http://127.0.0.1:${activePort}/mcp/codex"`,
      'bearer_token_env_var = "PASEO_CC_GATEWAY_TOKEN"',
      "enabled = true",
    ].join("\n"),
  );
  await writeSeedFile(
    paths.claudeSettingsPath(),
    JSON.stringify({ env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${activePort}`, ANTHROPIC_AUTH_TOKEN: "${PASEO_CC_GATEWAY_TOKEN}" } }),
  );
  await writeSeedFile(
    paths.claudeJsonPath(),
    JSON.stringify({ mcpServers: { pcc: { type: "http", url: `http://127.0.0.1:${activePort}/mcp/claude`, headers: { Authorization: "Bearer ${PASEO_CC_GATEWAY_TOKEN}" } } } }),
  );
  await writeSeedFile(
    paths.piModelsPath(),
    JSON.stringify({ providers: { pcc: { baseUrl: `http://127.0.0.1:${activePort}/v1`, api: "openai-completions", authHeader: true, apiKey: "${PASEO_CC_GATEWAY_TOKEN}", models: [{ id: "group/normal" }] } } }),
  );
  await writeSeedFile(paths.piSettingsPath(), JSON.stringify({ defaultProvider: "pcc", defaultModel: "pcc/group/normal", fallback: ["pcc/group/complex"] }));
  await writeSeedFile(
    paths.piMcpPath(),
    JSON.stringify({ mcpServers: { pcc: { url: `http://127.0.0.1:${activePort}/mcp/pi`, headers: { Authorization: "Bearer ${PASEO_CC_GATEWAY_TOKEN}" } } } }),
  );
  await fs.rm(paths.opencodeConfigPath(), { force: true }).catch(() => undefined); // OpenCode Missing
  await writeSeedFile(paths.paseoConfigPath(), JSON.stringify({ agents: { metadataGeneration: { providers: [{ provider: "pi", model: "pcc/group/normal" }] } } }));
}

/**
 * MOCK-PCC-pcc-001：创建独立的 ControllableFaultInjector 实例。
 */
export function createMock001FaultInjector(): ControllableFaultInjector { // 返回可精确匹配 opId/stage/fileIndex/attempt 的故障注入器
  return new ControllableFaultInjector();
}

export interface RpcDropRule { // MOCK-PCC-pcc-005 消费侧单次丢包或拦截规则
  rpcName: string; // 目标 RPC 名称（如 pcc.cli.takeover / pcc.cli.restore）
  opId: string; // 精确匹配的 opId
  mode: "drop_response" | "block_before_delivery"; // drop_response=送达服务端并执行但丢失回包；block_before_delivery=请求未送达即断连
}

export interface RpcDropRecord { // MOCK-PCC-pcc-005 观测记录
  rpcName: string; // RPC 名
  opId: string; // 操作 opId
  mode: "drop_response" | "block_before_delivery"; // 拦截模式
  deliveredToServer: boolean; // 是否真正送达服务端
  droppedAt: number; // 丢包发生单调时间戳
  droppedOutput?: unknown; // 服务端实际返回（仅测试断言用，未交付给消费侧）
}

/**
 * MOCK-PCC-pcc-005：RPC 消费侧单次回包丢失 / 送达前拦截包装器（精确按 rpcName + opId 命中 1 次并自动卸载）。
 */
export function createMock005RpcDropper(
  invokeRaw: <TInput = unknown, TOutput = unknown>(name: string, input: TInput) => Promise<TOutput>,
): {
  addRule(rule: RpcDropRule): () => void;
  invoke<TInput = unknown, TOutput = unknown>(name: string, input: TInput): Promise<TOutput>;
  readonly records: RpcDropRecord[];
  clear(): void;
} { // 构造消费侧丢包测试接缝（真实对账调用 pcc.tx.get / pcc.cli.scan 照常放行）
  const rules: RpcDropRule[] = []; // 待命中规则表
  const records: RpcDropRecord[] = []; // 命中审计记录

  return {
    addRule(rule: RpcDropRule) { // 注册一次性规则并返回手动卸载句柄
      rules.push(rule); // 登记
      return () => { // 卸载函数
        const idx = rules.indexOf(rule);
        if (idx >= 0) rules.splice(idx, 1);
      };
    },
    async invoke<TInput = unknown, TOutput = unknown>(name: string, input: TInput): Promise<TOutput> { // 经消费侧规则过滤后调用底层 RPC
      const inputOpId =
        input && typeof input === "object" && "opId" in input && typeof (input as { opId?: unknown }).opId === "string"
          ? (input as { opId: string }).opId
          : undefined; // 安全提取可选 opId
      const idx = inputOpId ? rules.findIndex((r) => r.rpcName === name && r.opId === inputOpId) : -1; // 精确匹配 rpcName + opId
      if (idx < 0) { // 未命中规则直接透传真实调用
        return invokeRaw<TInput, TOutput>(name, input);
      }
      const [matched] = rules.splice(idx, 1); // 命中即自动卸载，确保仅丢 1 次
      if (matched.mode === "block_before_delivery") { // 送达前断连：服务端根本收不到该请求
        records.push({
          rpcName: name,
          opId: matched.opId,
          mode: matched.mode,
          deliveredToServer: false,
          droppedAt: performance.now(),
        });
        throw new Error(`RPC_TRANSPORT_LOST_BEFORE_DELIVERY:${name}:${matched.opId}`); // 模拟未送达断连
      }
      // drop_response：请求正常送达服务端并执行完毕，但消费侧在收包前断连丢失回包
      const actualOutput = await invokeRaw<TInput, TOutput>(name, input);
      records.push({
        rpcName: name,
        opId: matched.opId,
        mode: matched.mode,
        deliveredToServer: true,
        droppedAt: performance.now(),
        droppedOutput: actualOutput,
      });
      throw new Error(`RPC_RESPONSE_DROPPED:${name}:${matched.opId}`); // 向消费侧抛出传输超时/断连异常
    },
    records,
    clear() { // 清空剩余规则与记录
      rules.length = 0;
      records.length = 0;
    },
  };
}
