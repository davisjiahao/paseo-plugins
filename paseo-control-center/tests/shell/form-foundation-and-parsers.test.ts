import assert from "node:assert/strict"; // 使用严格断言校验 B2a 表单底座、解析器与静态守卫
import { readFile } from "node:fs/promises"; // 读取新增客户端源码执行静态守卫断言
import { registerHooks } from "node:module"; // 仅在 Node 无 RN 运行时环境为 react-native 与宿主 UI 注入最小测试桩
import path from "node:path"; // 构造跨平台绝对路径
import test from "node:test"; // 使用 Node 原生测试运行器
import { fileURLToPath } from "node:url"; // 解析当前测试文件所在目录
import React from "react"; // 引入真实 React 实例校验 useBlurThenLiveValidation Hook 稳定引用语义
import {
  PCC_LOCAL_TOKEN_PLACEHOLDER,
  generateGenericAgentSnippet,
  parseMcpJsonPaste,
  parsePosixArgs,
  parseProviderPaste,
  type GenericAgentPreset,
  type GenericAgentProtocol,
} from "../../client/shell/smart-paste-parsers"; // 引入真实智能解析器与安全片段生成器

// 改动原因：新增 B2a 表单防呆底座、智能解析器与静态守卫全量单测；业务背景：验证 POSIX 参数分词、供应商三格式智能解析、MCP JSON 解析标密、通用 Agent 脱敏片段、失焦即时校验与脏态关闭守卫，以及零硬编码 hex / 零裸 RN TextInput / 零废弃常量静态红线；影响范围：tests/shell/form-foundation-and-parsers.test.ts

// Node 运行环境无法直接解析 react-native 的 Flow 源码，仅经 resolve data URL 桩化宿主 UI 原语以便加载真实 FormField.tsx / useDirtyCloseGuard.ts
const RN_STUB_DATA_URL = `data:text/javascript,${encodeURIComponent(
  [
    'export const View = "View";',
    'export const Text = "Text";',
    'export const Pressable = "Pressable";',
    "export const StyleSheet = { create: (styles) => styles };",
  ].join("\n"),
)}`;

const PASEO_UI_STUB_DATA_URL = `data:text/javascript,${encodeURIComponent(
  ['export const Icon = "Icon";', 'export const TextInput = "TextInput";'].join("\n"),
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

const formFieldModule = await import("../../client/shell/FormField");
const dirtyGuardModule = await import("../../client/shell/useDirtyCloseGuard");

const {
  INITIAL_BLUR_THEN_LIVE_VALIDATION_STATE,
  VAULT_PLACEHOLDER_DEFAULT_HINT,
  resolveBlurThenLiveValidation,
  resolveSecretInputState,
  useBlurThenLiveValidation,
} = formFieldModule;

const {
  DEFAULT_DIRTY_GUARD_PROMPT,
  DirtyGuardBanner,
  createDirtyCloseGuardController,
} = dirtyGuardModule;

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(TEST_DIR, "../..");

test("B2a/1 · parsePosixArgs 支持含空格引号路径、嵌套引号、转义、空引号与未闭合引号检测", () => {
  // 空串与纯空白
  assert.deepEqual(parsePosixArgs(""), { args: [], unclosedQuote: null });
  assert.deepEqual(parsePosixArgs("   \t\n  "), { args: [], unclosedQuote: null });

  // 含空格的双引号与单引号路径（彻底修复 split(/\s+/) 破坏路径问题）
  assert.deepEqual(
    parsePosixArgs('"/Users/my user/bin/mcp server" --config \'/Library/Application Support/app.json\''),
    {
      args: ["/Users/my user/bin/mcp server", "--config", "/Library/Application Support/app.json"],
      unclosedQuote: null,
    },
  );

  // 嵌套引号与双引号内转义、单引号内原样字面保留
  assert.deepEqual(
    parsePosixArgs(`--title "it's \\"quoted\\" \\$HOME" --raw 'keep "double" and \\n literal'`),
    {
      args: ["--title", 'it\'s "quoted" $HOME', "--raw", 'keep "double" and \\n literal'],
      unclosedQuote: null,
    },
  );

  // 引号外反斜杠转义空格与行尾续行
  assert.deepEqual(parsePosixArgs("/opt/my\\ app/run \\\n --flag=1"), {
    args: ["/opt/my app/run", "--flag=1"],
    unclosedQuote: null,
  });

  // 保留空引号参数 "" 与 ''
  assert.deepEqual(parsePosixArgs('--prefix "" \'\' --end'), {
    args: ["--prefix", "", "", "--end"],
    unclosedQuote: null,
  });

  // 未闭合双引号与未闭合单引号明确报错并返回空 args
  assert.deepEqual(parsePosixArgs('--path "/Users/demo/unclosed'), {
    args: [],
    unclosedQuote: '"',
  });
  assert.deepEqual(parsePosixArgs("--path '/Users/demo/unclosed"), {
    args: [],
    unclosedQuote: "'",
  });
});

test("B2a/2 · parseProviderPaste 支持 OpenAI/Anthropic/Gemini 多行 cURL、.env、JSON 别名与 URL 清洗", () => {
  // 1) OpenAI Chat 多行 cURL
  const openaiCurl = parseProviderPaste(`
    curl https://api.openai.com/v1/chat/completions \\
      -H "Content-Type: application/json" \\
      -H "Authorization: Bearer sk-openai-demo-123" \\
      -d '{
        "model": "gpt-4o-mini",
        "messages": [{"role": "user", "content": "ping"}]
      }'
  `);
  assert.equal(openaiCurl.detected, true);
  assert.equal(openaiCurl.format, "curl");
  assert.equal(openaiCurl.baseUrl, "https://api.openai.com");
  assert.equal(openaiCurl.apiKey, "sk-openai-demo-123");
  assert.equal(openaiCurl.protocol, "openai-chat");
  assert.deepEqual(openaiCurl.models, ["gpt-4o-mini"]);
  assert.deepEqual(openaiCurl.filledFields, ["baseUrl", "apiKey", "protocol", "models"]);
  assert.deepEqual(openaiCurl.warnings, []);

  // 2) OpenAI Responses cURL + 脏 URL (?query + #fragment) 强制剥离并提示告警
  const responsesCurl = parseProviderPaste(
    `curl -X POST "https://gateway.example.com/proxy/v1/responses?debug=1&trace=abc#section" -H "Authorization: Bearer sk-resp-456" --data-raw '{"model":"gpt-5"}'`,
  );
  assert.equal(responsesCurl.detected, true);
  assert.equal(responsesCurl.format, "curl");
  assert.equal(responsesCurl.baseUrl, "https://gateway.example.com/proxy");
  assert.equal(responsesCurl.protocol, "openai-responses");
  assert.equal(responsesCurl.apiKey, "sk-resp-456");
  assert.deepEqual(responsesCurl.models, ["gpt-5"]);
  assert.ok(responsesCurl.warnings.some((w) => w.includes("?query") || w.includes("#fragment")));

  // 3) Anthropic 多行 cURL (--header x-api-key + /v1/messages)
  const anthropicCurl = parseProviderPaste(`
    $ curl https://api.anthropic.com/v1/messages \\
      --header "x-api-key: sk-ant-demo-789" \\
      --header "anthropic-version: 2023-06-01" \\
      --data '{"model":"claude-sonnet-4","max_tokens":512}'
  `);
  assert.equal(anthropicCurl.detected, true);
  assert.equal(anthropicCurl.format, "curl");
  assert.equal(anthropicCurl.baseUrl, "https://api.anthropic.com");
  assert.equal(anthropicCurl.apiKey, "sk-ant-demo-789");
  assert.equal(anthropicCurl.protocol, "anthropic");
  assert.deepEqual(anthropicCurl.models, ["claude-sonnet-4"]);

  // 4) Gemini cURL (x-goog-api-key + /v1beta/models/<model>:generateContent)
  const geminiCurl = parseProviderPaste(`
    curl "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent" \\
      -H "x-goog-api-key: AIzaDemoGeminiKey" \\
      -d '{"contents":[{"parts":[{"text":"hi"}]}]}'
  `);
  assert.equal(geminiCurl.detected, true);
  assert.equal(geminiCurl.format, "curl");
  assert.equal(geminiCurl.baseUrl, "https://generativelanguage.googleapis.com");
  assert.equal(geminiCurl.apiKey, "AIzaDemoGeminiKey");
  assert.equal(geminiCurl.protocol, "gemini");
  assert.deepEqual(geminiCurl.models, ["gemini-2.5-pro"]);

  // 5) .env 键值对（export 前缀、单双引号与 URL 清洗）
  const envParsed = parseProviderPaste(`
    # Anthropic 环境配置
    export ANTHROPIC_BASE_URL="https://claude-proxy.internal/v1/messages?env=staging#frag"
    export ANTHROPIC_AUTH_TOKEN='sk-ant-env-secret'
    ANTHROPIC_MODEL=claude-3-7-sonnet
  `);
  assert.equal(envParsed.detected, true);
  assert.equal(envParsed.format, "env");
  assert.equal(envParsed.baseUrl, "https://claude-proxy.internal");
  assert.equal(envParsed.apiKey, "sk-ant-env-secret");
  assert.equal(envParsed.protocol, "anthropic");
  assert.deepEqual(envParsed.models, ["claude-3-7-sonnet"]);
  assert.ok(envParsed.warnings.length >= 1);

  const geminiEnv = parseProviderPaste(`
    GOOGLE_API_KEY="AIzaGoogleEnvKey"
  `);
  assert.equal(geminiEnv.detected, true);
  assert.equal(geminiEnv.format, "env");
  assert.equal(geminiEnv.apiKey, "AIzaGoogleEnvKey");
  assert.equal(geminiEnv.protocol, "gemini");

  // 6) JSON 配置对象（别名 + Markdown 围栏 + 尾逗号容错 + URL 清洗）
  const jsonParsed = parseProviderPaste([
    "```json",
    "{",
    '  "apiBase": "https://openrouter.ai/api/v1/chat/completions?ref=promo#top",',
    '  "token": "sk-or-v1-demo",',
    '  "models": ["openai/gpt-4o", "anthropic/claude-3.7-sonnet"],',
    '  "protocol": "openai_chat",',
    "}",
    "```",
  ].join("\n"));
  assert.equal(jsonParsed.detected, true);
  assert.equal(jsonParsed.format, "json");
  assert.equal(jsonParsed.baseUrl, "https://openrouter.ai/api");
  assert.equal(jsonParsed.apiKey, "sk-or-v1-demo");
  assert.equal(jsonParsed.protocol, "openai-chat");
  assert.deepEqual(jsonParsed.models, ["openai/gpt-4o", "anthropic/claude-3.7-sonnet"]);
  assert.ok(jsonParsed.warnings.length >= 1);

  // 7) 无法识别输入
  const unknownText = parseProviderPaste("just some random plain text without config");
  assert.equal(unknownText.detected, false);
  assert.equal(unknownText.format, "unknown");
  assert.deepEqual(unknownText.filledFields, []);

  const unrelatedJson = parseProviderPaste('{"hello": "world", "count": 42}');
  assert.equal(unrelatedJson.detected, false);
  assert.equal(unrelatedJson.format, "unknown");
});

test("B2a/3 · parseMcpJsonPaste 支持多条 mcpServers、Markdown 围栏尾逗号、单条 HTTP/SSE、自动标密与错误拦截", () => {
  // 1) 标准 mcpServers + Markdown 围栏 + 尾逗号 + stdio/http/sse 混合 + 敏感键标密
  const fencedMulti = parseMcpJsonPaste([
    "```json",
    "{",
    '  "mcpServers": {',
    '    "github-local": {',
    '      "command": "npx",',
    '      "args": ["-y", "@modelcontextprotocol/server-github"],',
    '      "cwd": "/Users/demo/workspace",',
    '      "env": {',
    '        "GITHUB_PERSONAL_ACCESS_TOKEN": "ghp_demo_token",',
    '        "LOG_LEVEL": "info",',
    '        "WEBHOOK_SECRET": "sec_123",',
    "      },",
    "    },",
    '    "remote-docs": {',
    '      "url": "https://mcp.example.com/v1/mcp",',
    '      "headers": {',
    '        "Authorization": "Bearer mcp_live_token",',
    '        "X-Client-Name": "paseo",',
    "      },",
    "    },",
    '    "legacy-sse": {',
    '      "url": "https://mcp.example.com/events/sse",',
    "    },",
    "  },",
    "}",
    "```",
  ].join("\n"));

  assert.equal(fencedMulti.ok, true);
  assert.equal(fencedMulti.items.length, 3);
  assert.ok(fencedMulti.warnings.some((w) => w.includes("尾逗号")));

  const github = fencedMulti.items[0]!;
  assert.equal(github.id, "github-local");
  assert.equal(github.transport, "stdio");
  assert.equal(github.command, "npx");
  assert.deepEqual(github.args, ["-y", "@modelcontextprotocol/server-github"]);
  assert.equal(github.cwd, "/Users/demo/workspace");
  assert.deepEqual(github.sensitiveEnvKeys, ["GITHUB_PERSONAL_ACCESS_TOKEN", "WEBHOOK_SECRET"]);
  assert.equal(github.envEntries.find((e) => e.key === "LOG_LEVEL")?.suggestVault, false);
  assert.equal(github.envEntries.find((e) => e.key === "GITHUB_PERSONAL_ACCESS_TOKEN")?.suggestVault, true);

  const remoteDocs = fencedMulti.items[1]!;
  assert.equal(remoteDocs.id, "remote-docs");
  assert.equal(remoteDocs.transport, "http");
  assert.equal(remoteDocs.url, "https://mcp.example.com/v1/mcp");
  assert.deepEqual(remoteDocs.sensitiveHeaderKeys, ["Authorization"]);
  assert.equal(remoteDocs.headerEntries.find((h) => h.key === "X-Client-Name")?.suggestVault, false);

  const legacySse = fencedMulti.items[2]!;
  assert.equal(legacySse.id, "legacy-sse");
  assert.equal(legacySse.transport, "sse");

  // 2) 单条 HTTP/SSE 配置对象与 servers 格式兼容
  const singleSse = parseMcpJsonPaste(
    JSON.stringify({
      id: "solo-sse",
      name: "Solo SSE MCP",
      type: "sse",
      url: "https://sse.internal/stream",
      headers: { "X-API-KEY": "demo-key", "X-Env": "dev" },
    }),
  );
  assert.equal(singleSse.ok, true);
  assert.equal(singleSse.items.length, 1);
  assert.equal(singleSse.items[0]?.transport, "sse");
  assert.deepEqual(singleSse.items[0]?.sensitiveHeaderKeys, ["X-API-KEY"]);

  const vsCodeServers = parseMcpJsonPaste(
    JSON.stringify({
      servers: {
        sqlite: {
          command: "uvx",
          args: ["mcp-server-sqlite", "--db-path", "/tmp/my db.sqlite"],
          env: { DB_PASSWORD: "pw" },
        },
      },
    }),
  );
  assert.equal(vsCodeServers.ok, true);
  assert.equal(vsCodeServers.items[0]?.id, "sqlite");
  assert.deepEqual(vsCodeServers.items[0]?.sensitiveEnvKeys, ["DB_PASSWORD"]);

  // 3) 非法 JSON 与缺失必填字段显性失败
  const invalidJson = parseMcpJsonPaste("{ invalid json");
  assert.equal(invalidJson.ok, false);
  assert.equal(invalidJson.items.length, 0);
  assert.ok(invalidJson.error && invalidJson.error.includes("JSON 解析失败"));

  const emptyConfig = parseMcpJsonPaste('{"mcpServers": {"broken": {"env": {"A": "1"}}}}');
  assert.equal(emptyConfig.ok, false);
  assert.ok(emptyConfig.error);
});

test("B2a/4 · generateGenericAgentSnippet 覆盖 5 预设 × 3 协议，强制写死 ${PCC_LOCAL_TOKEN} 并剥离 URL 凭据", () => {
  const presets: readonly GenericAgentPreset[] = ["cursor", "windsurf", "cline", "zed", "custom"];
  const protocols: readonly GenericAgentProtocol[] = ["openai", "anthropic", "gemini"];

  const dirtyGatewayUrl = "http://leakuser:leakpass@127.0.0.1:4100/v1?api_key=sk-secret-999#frag";
  const dirtyMcpUrl = "http://mcpadmin:mcpsecret@127.0.0.1:4100/mcp/custom?token=tok-xyz#top";
  const forbiddenLeaks = ["leakuser", "leakpass", "sk-secret-999", "frag", "mcpadmin", "mcpsecret", "tok-xyz", "top"];

  for (const agentPreset of presets) {
    for (const protocol of protocols) {
      const result = generateGenericAgentSnippet({
        agentPreset,
        protocol,
        gatewayBaseUrl: dirtyGatewayUrl,
        modelAlias: "team-default",
        mcpEndpointUrl: dirtyMcpUrl,
      });

      assert.equal(result.tokenPlaceholder, PCC_LOCAL_TOKEN_PLACEHOLDER);
      assert.equal(result.sanitizedGatewayBaseUrl, "http://127.0.0.1:4100/v1");
      assert.equal(result.sanitizedMcpEndpointUrl, "http://127.0.0.1:4100/mcp/custom");
      assert.ok(result.envSnippet.includes("${PCC_LOCAL_TOKEN}"), `${agentPreset}/${protocol} envSnippet 必须含占位符`);
      assert.ok(result.jsonSnippet.includes("${PCC_LOCAL_TOKEN}"), `${agentPreset}/${protocol} jsonSnippet 必须含占位符`);
      assert.ok(result.instructions.length >= 2);
      assert.ok(result.warnings.length >= 2, "必须记录 URL 凭据与 query 清洗告警");

      // JSON 片段必须是合法可解析 JSON
      const parsedJson = JSON.parse(result.jsonSnippet) as Record<string, unknown>;
      assert.equal(typeof parsedJson, "object");

      // 安全铁律：所有输出文本不得泄露任何误传入 URL 的凭据、query 或 fragment
      const fullOutput = [
        result.sanitizedGatewayBaseUrl,
        result.sanitizedMcpEndpointUrl ?? "",
        result.envSnippet,
        result.jsonSnippet,
        ...result.instructions,
      ].join("\n");
      for (const secret of forbiddenLeaks) {
        assert.equal(
          fullOutput.includes(secret),
          false,
          `${agentPreset}/${protocol} 不得泄露 URL 凭据/参数片段: ${secret}`,
        );
      }
    }
  }

  // 非法网关地址显式抛错
  assert.throws(() =>
    generateGenericAgentSnippet({
      agentPreset: "custom",
      protocol: "openai",
      gatewayBaseUrl: "ftp://127.0.0.1:4100",
    }),
  );
});

test("B2a/5 · resolveBlurThenLiveValidation 失焦即时校验状态机与 SecretTextInput 保险库安全门禁", () => {
  const validateUrl = (val: string) => {
    if (!val.trim()) return { status: "error" as const, message: "请输入 Base URL" };
    if (!val.startsWith("https://")) return { status: "error" as const, message: "必须以 https:// 开头" };
    return { status: "valid" as const, message: "格式合法" };
  };

  // 1) 未失焦前敲入非法首字符不飘红（保持 idle）
  let state = INITIAL_BLUR_THEN_LIVE_VALIDATION_STATE;
  state = resolveBlurThenLiveValidation(state, "change", "h", validateUrl);
  assert.equal(state.touched, false);
  assert.equal(state.status, "idle");
  assert.equal(state.message, null);

  // 2) 失焦后立即校验并进入 error + liveValidating
  state = resolveBlurThenLiveValidation(state, "blur", "http://bad", validateUrl);
  assert.equal(state.touched, true);
  assert.equal(state.liveValidating, true);
  assert.equal(state.status, "error");
  assert.equal(state.message, "必须以 https:// 开头");

  // 3) error 态下继续输入仍非法 -> 实时保持 error
  state = resolveBlurThenLiveValidation(state, "change", "http://still-bad", validateUrl);
  assert.equal(state.status, "error");
  assert.equal(state.liveValidating, true);

  // 4) 一旦输入修正合法 -> 立即转 valid（转绿）并退出实时报错态
  state = resolveBlurThenLiveValidation(state, "change", "https://api.openai.com", validateUrl);
  assert.equal(state.status, "valid");
  assert.equal(state.message, "格式合法");
  assert.equal(state.liveValidating, false);

  // 5) submit (validateNow) 对未触碰的非法表单直接报错，reset 恢复初始态
  const submitted = resolveBlurThenLiveValidation(
    INITIAL_BLUR_THEN_LIVE_VALIDATION_STATE,
    "submit",
    "",
    validateUrl,
  );
  assert.equal(submitted.touched, true);
  assert.equal(submitted.status, "error");
  assert.equal(submitted.message, "请输入 Base URL");

  const reset = resolveBlurThenLiveValidation(submitted, "reset", "", validateUrl);
  assert.deepEqual(reset, INITIAL_BLUR_THEN_LIVE_VALIDATION_STATE);

  // 6) SecretTextInput 安全门禁：vaultPlaceholder=true 且空输入时强制禁用显隐并锁死遮罩
  assert.equal(VAULT_PLACEHOLDER_DEFAULT_HINT, "已存保险库 · 留空保持不变");
  const vaultLocked = resolveSecretInputState({
    value: "",
    vaultPlaceholder: true,
    revealed: true, // 即便状态误传 true 也必须被强制锁回 false
    editable: true,
  });
  assert.equal(vaultLocked.isVaultLocked, true);
  assert.equal(vaultLocked.toggleDisabled, true);
  assert.equal(vaultLocked.effectiveRevealed, false);
  assert.equal(vaultLocked.secureTextEntry, true);
  assert.equal(vaultLocked.showVaultHint, true);

  // 用户录入新字符后才允许显隐核对
  const userTyped = resolveSecretInputState({
    value: "sk-new-key",
    vaultPlaceholder: true,
    revealed: true,
    editable: true,
  });
  assert.equal(userTyped.isVaultLocked, false);
  assert.equal(userTyped.toggleDisabled, false);
  assert.equal(userTyped.effectiveRevealed, true);
  assert.equal(userTyped.secureTextEntry, false);
  assert.equal(userTyped.showVaultHint, false);

  // 7) useBlurThenLiveValidation Hook 稳定引用回归（P0-1）：内联 validator 变化与静默重渲染不触发对象/回调引用抖动
  const reactInternals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  assert.ok(reactInternals, "React 19 内部 Hook 分发槽必须存在以便验证真实 Hook 记忆化");

  const hookSlots: unknown[] = [];
  let hookCursor = 0;
  const depsEqual = (prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean => {
    if (!prev || !next || prev.length !== next.length) return false;
    return prev.every((item, idx) => Object.is(item, next[idx]));
  };

  const minimalDispatcher = {
    useState<T>(initial: T | (() => T)) {
      const idx = hookCursor++;
      if (!(idx in hookSlots)) {
        hookSlots[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        hookSlots[idx] = typeof next === "function" ? (next as (prev: T) => T)(hookSlots[idx] as T) : next;
      };
      return [hookSlots[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const idx = hookCursor++;
      if (!(idx in hookSlots)) {
        hookSlots[idx] = { current: initial };
      }
      return hookSlots[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) {
      const idx = hookCursor++;
      const prev = hookSlots[idx] as { fn: T; deps?: readonly unknown[] } | undefined;
      if (!prev || !depsEqual(prev.deps, deps)) {
        hookSlots[idx] = { fn, deps };
      }
      return (hookSlots[idx] as { fn: T }).fn;
    },
    useMemo<T>(factory: () => T, deps?: readonly unknown[]) {
      const idx = hookCursor++;
      const prev = hookSlots[idx] as { value: T; deps?: readonly unknown[] } | undefined;
      if (!prev || !depsEqual(prev.deps, deps)) {
        hookSlots[idx] = { value: factory(), deps };
      }
      return (hookSlots[idx] as { value: T }).value;
    },
  };

  const renderHook = <T,>(fn: () => T): T => {
    const prevDispatcher = reactInternals.H;
    hookCursor = 0;
    reactInternals.H = minimalDispatcher;
    try {
      return fn();
    } finally {
      reactInternals.H = prevDispatcher;
    }
  };

  const r1 = renderHook(() => useBlurThenLiveValidation("a", (v) => validateUrl(v)));
  const r2 = renderHook(() => useBlurThenLiveValidation("ab", (v) => validateUrl(v)));
  assert.strictEqual(r1, r2, "静默重渲染且传入新内联 validator 时返回对象引用必须稳定");
  assert.strictEqual(r1.reset, r2.reset, "reset 回调引用必须跨渲染稳定");
  assert.strictEqual(r1.handleChange, r2.handleChange, "handleChange 回调引用必须跨渲染稳定");
  assert.strictEqual(r1.handleBlur, r2.handleBlur, "handleBlur 回调引用必须跨渲染稳定");
  assert.strictEqual(r1.validateNow, r2.validateNow, "validateNow 回调引用必须跨渲染稳定");

  // 失焦后状态跃迁为 error：返回对象更新反映新状态，但 4 个回调引用仍保持稳定
  r2.handleBlur("http://bad");
  const r3 = renderHook(() => useBlurThenLiveValidation("http://bad", (v) => validateUrl(v)));
  assert.notStrictEqual(r3, r2);
  assert.equal(r3.status, "error");
  assert.strictEqual(r3.reset, r1.reset);
  assert.strictEqual(r3.handleChange, r1.handleChange);
  const r4 = renderHook(() => useBlurThenLiveValidation("http://bad", (v) => validateUrl(v)));
  assert.strictEqual(r4, r3, "状态未变时返回对象必须继续命中 useMemo 缓存");
});

test("B2a/6 · createDirtyCloseGuardController 干净直关、脏态拦截、继续编辑、放弃关闭与自动收起", () => {
  let closeCalls = 0;
  let extraDiscardCalls = 0;
  let oauthSwitchCalls = 0;

  const controller = createDirtyCloseGuardController({
    isDirty: false,
    onConfirmClose: () => {
      closeCalls += 1;
    },
    onDiscardExtra: () => {
      extraDiscardCalls += 1;
    },
  });

  // 1) 干净态直接放行关闭
  assert.equal(controller.requestClose(), true);
  assert.equal(closeCalls, 1);
  assert.equal(controller.getState().guardVisible, false);

  // 2) 脏态拦截关闭并展示默认提示横幅
  controller.setDirty(true);
  assert.equal(controller.requestClose(), false);
  assert.equal(closeCalls, 1);
  assert.equal(controller.getState().guardVisible, true);
  assert.equal(controller.getState().promptMessage, DEFAULT_DIRTY_GUARD_PROMPT);

  // 3) 点击继续编辑收起横幅，不触发关闭
  controller.continueEditing();
  assert.equal(controller.getState().guardVisible, false);
  assert.equal(closeCalls, 1);

  // 4) 自定义拦截意图（如切换 OAuth 将清空当前表单）与回调覆盖
  assert.equal(
    controller.requestClose({
      prompt: "切换 OAuth 将清空当前表单，是否继续？",
      onConfirm: () => {
        oauthSwitchCalls += 1;
      },
    }),
    false,
  );
  assert.equal(controller.getState().guardVisible, true);
  assert.equal(controller.getState().promptMessage, "切换 OAuth 将清空当前表单，是否继续？");

  // 5) 点击放弃改动 -> 触发 onDiscardExtra 与自定义确认回调
  controller.discardAndClose();
  assert.equal(controller.getState().guardVisible, false);
  assert.equal(extraDiscardCalls, 1);
  assert.equal(oauthSwitchCalls, 1);
  assert.equal(closeCalls, 1);

  // 6) 再次脏态拦截后，外部表单恢复干净 (setDirty(false)) 自动收起横幅
  assert.equal(controller.requestClose(), false);
  assert.equal(controller.getState().guardVisible, true);
  controller.setDirty(false);
  assert.equal(controller.getState().guardVisible, false);

  // 7) 核验 DirtyGuardBanner 组件在不可见时返回 null，可见时可正常构造元素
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
  };
  assert.equal(
    DirtyGuardBanner({
      theme: mockTheme,
      visible: false,
      onContinue: () => {},
      onDiscard: () => {},
    }),
    null,
  );
  const rendered = DirtyGuardBanner({
    theme: mockTheme,
    visible: true,
    onContinue: () => {},
    onDiscard: () => {},
  });
  assert.ok(rendered !== null);
});

test("B2a/7 · 静态守卫：新增 3 个客户端文件零硬编码 hex、零裸 react-native TextInput 导入、零 PCC_MODAL_BACKDROP_COLOR 引用", async () => {
  const clientFiles = [
    "client/shell/FormField.tsx",
    "client/shell/useDirtyCloseGuard.ts",
    "client/shell/smart-paste-parsers.ts",
  ];

  const hexColorPattern = /#[0-9a-fA-F]{3,8}\b/g;
  const rnImportPattern = /import\s+[\s\S]*?from\s+["']react-native["']/g;

  for (const relPath of clientFiles) {
    const absPath = path.join(PLUGIN_ROOT, relPath);
    const source = await readFile(absPath, "utf8");

    // 1) 严禁硬编码静态 hex 颜色
    const hexMatches = source.match(hexColorPattern);
    assert.equal(
      hexMatches,
      null,
      `${relPath} 检测到硬编码静态 hex 颜色: ${JSON.stringify(hexMatches)}`,
    );

    // 2) 严禁从 react-native 导入 TextInput
    const rnImports = source.match(rnImportPattern) ?? [];
    for (const stmt of rnImports) {
      assert.equal(
        /\bTextInput\b/.test(stmt),
        false,
        `${relPath} 严禁导入裸 react-native TextInput: ${stmt}`,
      );
    }

    // 3) 严禁引用已废弃常量 PCC_MODAL_BACKDROP_COLOR
    assert.equal(
      source.includes("PCC_MODAL_BACKDROP_COLOR"),
      false,
      `${relPath} 严禁引用已废弃常量 PCC_MODAL_BACKDROP_COLOR`,
    );
  }

  // 正向核验 FormField.tsx 确实使用宿主 @getpaseo/plugin/client/ui 的 TextInput
  const formFieldSource = await readFile(path.join(PLUGIN_ROOT, "client/shell/FormField.tsx"), "utf8");
  assert.ok(
    /import\s+\{[^}]*\bTextInput\b[^}]*\}\s+from\s+["']@getpaseo\/plugin\/client\/ui["']/.test(formFieldSource),
    "FormField.tsx 必须从 @getpaseo/plugin/client/ui 导入 TextInput",
  );
});
