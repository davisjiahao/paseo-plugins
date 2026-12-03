import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AutoRetryStateStore } from "../server/state-store";
import {
  DEFAULT_SETTINGS,
  addPatternRule,
  validateAutoRetrySettings,
} from "../shared/settings";
import {
  escapeRegExp,
  sanitizeErrorText,
  truncateSummary,
} from "../shared/sanitize";
import {
  classifyTurn,
  computeRetryDelay,
  isDisguisedNetworkCompletion,
  parseRetryAfterSec,
} from "../shared/classifier";

describe("sanitize & settings validation (AR-001)", () => {
  it("redacts Bearer, Cookie, token, api_key, secret, password and truncates <= 240", () => {
    const raw =
      "HTTP/2 GOAWAY: Authorization: Bearer eyJhbGciOi.secret123 Cookie: sid=abc; token=abc123 api_key=sk-test-1234567890abcdef secret=mysec password=pw123 (edge-node-1).";
    const sanitized = sanitizeErrorText(raw);
    assert.equal(sanitized.includes("eyJhbGciOi"), false);
    assert.equal(sanitized.includes("sid=abc"), false);
    assert.equal(sanitized.includes("abc123"), false);
    assert.equal(sanitized.includes("sk-test-1234567890abcdef"), false);
    assert.equal(sanitized.includes("mysec"), false);
    assert.equal(sanitized.includes("pw123"), false);
    assert.match(sanitized, /\[REDACTED\]/);

    const longStr = "x".repeat(300);
    assert.equal(truncateSummary(longStr, 240).length, 240);
    assert.equal(escapeRegExp("a.b*c+d?^e$f(g)[h]{i}|j\\k"), "a\\.b\\*c\\+d\\?\\^e\\$f\\(g\\)\\[h\\]\\{i\\}\\|j\\\\k");
  });

  it("validates settings boundaries and rejects invalid regex, out-of-range numbers, empty backoff, blank prompts", () => {
    const valid = validateAutoRetrySettings(DEFAULT_SETTINGS);
    assert.equal(valid.ok, true);

    const invalid = validateAutoRetrySettings({
      ...DEFAULT_SETTINGS,
      maxRetries: 0,
      backoffMs: [],
      maxOfflineWaitSec: 1801,
      probeIntervalSec: 1,
      autoDetectMaxRetries: 11,
      maxRetryAfterSec: 4,
      customMatchPatterns: ["[unclosed"],
      excludePatterns: ["valid", ""],
      retryPrompt: "   ",
      toolAwareRetryPrompt: "",
    });
    assert.equal(invalid.ok, false);
    if (!invalid.ok) {
      assert.ok(invalid.errors.maxRetries);
      assert.ok(invalid.errors.backoffMs);
      assert.ok(invalid.errors.maxOfflineWaitSec);
      assert.ok(invalid.errors.probeIntervalSec);
      assert.ok(invalid.errors.autoDetectMaxRetries);
      assert.ok(invalid.errors.maxRetryAfterSec);
      assert.ok(invalid.errors.customMatchPatterns);
      assert.ok(invalid.errors.excludePatterns);
      assert.ok(invalid.errors.retryPrompt);
      assert.ok(invalid.errors.toolAwareRetryPrompt);
    }

    const overMax = validateAutoRetrySettings({ ...DEFAULT_SETTINGS, maxRetries: 21 });
    assert.equal(overMax.ok, false);
  });

  it("AC-09 Layer 3 sanitization + addPatternRule deduplication + excludePatterns interception", () => {
    const raw1 = "HTTP/2 GOAWAY: ENHANCE_YOUR_CALM token=abc123 (edge-node-1).";
    const c1 = classifyTurn(
      { outcome: { kind: "failed", error: { message: raw1 } } },
      DEFAULT_SETTINGS,
    );
    assert.equal(c1.kind, "retryable");
    assert.equal(c1.matchedBy, "auto-detect");
    assert.equal(c1.sanitizedSummary.includes("abc123"), false);
    assert.ok(c1.sanitizedSummary.includes("[REDACTED]"));
    assert.ok(c1.sanitizedSummary.length <= 240);

    const firstAdd = addPatternRule(DEFAULT_SETTINGS, "excludePatterns", raw1);
    assert.equal(firstAdd.ok, true);
    if (!firstAdd.ok) return;
    assert.equal(firstAdd.added, true);
    assert.equal(firstAdd.settings.excludePatterns.length, 1);
    assert.equal(firstAdd.pattern.includes("abc123"), false);
    assert.ok(firstAdd.pattern.includes("\\[REDACTED\\]"));

    // 重复添加同一脱敏摘要应幂等去重
    const dupAdd = addPatternRule(firstAdd.settings, "excludePatterns", raw1);
    assert.equal(dupAdd.ok, true);
    if (!dupAdd.ok) return;
    assert.equal(dupAdd.added, false);
    assert.equal(dupAdd.settings.excludePatterns.length, 1);

    // 换新凭据的同类错误 100% 被 excludePatterns 拦截
    const raw2 = "HTTP/2 GOAWAY: ENHANCE_YOUR_CALM token=xyz999 (edge-node-1).";
    const c2 = classifyTurn(
      { outcome: { kind: "failed", error: { message: raw2 } } },
      dupAdd.settings,
    );
    assert.equal(c2.kind, "non_retryable_failed");
    assert.equal(c2.matchedBy, "exclude-pattern");
  });
});

describe("classifier & Retry-After (AC-01 ~ AC-05, NFR01)", () => {
  it("AC-01: detects all 5 positive disguised agy network completion forms", () => {
    const samples = [
      "\n⚠ There was a network issue connecting to the server, please try again.\n",
      "\n⚠️ There was a network issue connecting to the server, please try again.   \n\n",
      "已完成前两步修改，继续验证时发生中断。\n⚠ There was a network issue connecting to the server, please try again.\n",
      "部分工具已执行。\n⚠ There was a network issue connecting to the server, please try again.\n\n⚠ There was a network issue connecting to the server, please try again.\n",
      "```ts\nconst x = 1;\n⚠ There was a network issue connecting to the server, please try again.\n",
    ];
    for (const text of samples) {
      assert.equal(isDisguisedNetworkCompletion(text), true, `Expected disguised completion for: ${text}`);
      const res = classifyTurn(
        {
          outcome: { kind: "completed" },
          assistantMessages: [text, "   "],
        },
        DEFAULT_SETTINGS,
      );
      assert.equal(res.kind, "retryable");
      assert.equal(res.matchedBy, "known-agy");
    }
  });

  it("AC-02: classifies failed transient errors and computes exact Retry-After delays (RULE-06)", () => {
    const nowMs = Date.UTC(2026, 11, 3, 0, 0, 0);
    const httpDate45s = new Date(nowMs + 45_000).toUTCString();

    const s1 = classifyTurn(
      { outcome: { kind: "failed", error: { message: "ACP connection closed" } } },
      DEFAULT_SETTINGS,
      nowMs,
    );
    assert.equal(s1.kind, "retryable");

    const s2 = classifyTurn(
      {
        outcome: {
          kind: "failed",
          error: { message: '503 "acp-proxy failure: connect-refused 127.0.0.1:3425 (circuit open, next probe +28s)"' },
        },
      },
      DEFAULT_SETTINGS,
      nowMs,
    );
    assert.equal(s2.kind, "retryable");
    assert.equal(s2.parsedRetryAfterSec, 28);

    // ③ 429 (Retry-After: 300) clamped by maxRetryAfterSec=120 -> 120000ms
    assert.equal(
      computeRetryDelay({
        attempt: 1,
        backoffMs: [2000],
        parsedRetryAfterSec: parseRetryAfterSec("429 Too Many Requests (Retry-After: 300)", nowMs),
        maxRetryAfterSec: 120,
        jitterFn: () => 0,
      }).delayMs,
      120_000,
    );

    // ④ short backoffMs=[2000], k=2, Retry-After: 30 -> 30000ms
    assert.equal(
      computeRetryDelay({
        attempt: 2,
        backoffMs: [2000],
        parsedRetryAfterSec: parseRetryAfterSec("429 Retry-After: 30", nowMs),
        maxRetryAfterSec: 120,
        jitterFn: () => 0,
      }).delayMs,
      30_000,
    );

    // ⑤ HTTP-date +45s -> 45000ms
    assert.equal(
      computeRetryDelay({
        attempt: 1,
        backoffMs: [2000],
        parsedRetryAfterSec: parseRetryAfterSec(`429 Retry-After: ${httpDate45s}`, nowMs),
        maxRetryAfterSec: 120,
        jitterFn: () => 0,
      }).delayMs,
      45_000,
    );

    // ⑥ 0 / -5 / invalid -> fallback baseBackoffMs
    for (const msg of ["429 Retry-After: 0", "429 Retry-After: -5", "429 Retry-After: invalid-xyz"]) {
      assert.equal(parseRetryAfterSec(msg, nowMs), 0);
      assert.equal(
        computeRetryDelay({
          attempt: 1,
          backoffMs: [2000],
          parsedRetryAfterSec: parseRetryAfterSec(msg, nowMs),
          maxRetryAfterSec: 120,
          jitterFn: () => 0,
        }).delayMs,
        2000,
      );
    }

    // ⑦ 3600 vs 3601
    const boundary3600 = computeRetryDelay({
      attempt: 1,
      backoffMs: [2000],
      parsedRetryAfterSec: 3600,
      maxRetryAfterSec: 120,
      jitterFn: () => 0,
    });
    assert.equal(boundary3600.longBan, false);
    assert.equal(boundary3600.delayMs, 120_000);

    const boundary3601 = computeRetryDelay({
      attempt: 1,
      backoffMs: [2000],
      parsedRetryAfterSec: 3601,
      maxRetryAfterSec: 120,
      jitterFn: () => 0,
    });
    assert.equal(boundary3601.longBan, true);

    // ⑧ 429 with insufficient_quota -> hard blacklist
    const quota429 = classifyTurn(
      { outcome: { kind: "failed", error: { message: "429 insufficient_quota: billing limit reached" } } },
      DEFAULT_SETTINGS,
      nowMs,
    );
    assert.equal(quota429.kind, "non_retryable_failed");
    assert.equal(quota429.matchedBy, "hard-blacklist");
  });

  it("AC-03: Layer 3 auto-detect on/off for failed and completed turns", () => {
    const unknownFailed = [
      "HTTP/2 GOAWAY: ENHANCE_YOUR_CALM",
      "upstream TLS handshake timed out",
      "gRPC UNAVAILABLE: upstream connect error",
    ];
    for (const message of unknownFailed) {
      const onRes = classifyTurn(
        { outcome: { kind: "failed", error: { message } } },
        { ...DEFAULT_SETTINGS, autoDetectUnknownTransient: true },
      );
      assert.equal(onRes.kind, "retryable");
      assert.equal(onRes.matchedBy, "auto-detect");

      const offRes = classifyTurn(
        { outcome: { kind: "failed", error: { message } } },
        { ...DEFAULT_SETTINGS, autoDetectUnknownTransient: false },
      );
      assert.equal(offRes.kind, "non_retryable_failed");
    }

    const unknownCompleted = "当前进度已完成一半。\n⚠ Temporary server overload, please retry later.\n";
    const onComp = classifyTurn(
      { outcome: { kind: "completed" }, assistantMessages: [unknownCompleted] },
      { ...DEFAULT_SETTINGS, autoDetectUnknownTransient: true },
    );
    assert.equal(onComp.kind, "retryable");
    assert.equal(onComp.matchedBy, "auto-detect");

    const offComp = classifyTurn(
      { outcome: { kind: "completed" }, assistantMessages: [unknownCompleted] },
      { ...DEFAULT_SETTINGS, autoDetectUnknownTransient: false },
    );
    assert.equal(offComp.kind, "suspected_interrupt_not_retried");
  });

  it("AC-04: rejects all 5 negative sample categories with 0 false positives", () => {
    // ① d70f1bc7 inline list/backtick citation
    const d70Sample =
      "1. **报错精确出处与层级**：`⚠ There was a network issue connecting to the server, please try again.` 硬编码于二进制偏移处。\n2. 后续分析完成。";
    assert.equal(
      classifyTurn({ outcome: { kind: "completed" }, assistantMessages: [d70Sample] }, DEFAULT_SETTINGS).kind,
      "normal_completion",
    );

    // ② closed fence / quote / list on last line
    const quotedSamples = [
      "复现输出：\n```\n⚠ There was a network issue connecting to the server, please try again.\n```",
      '- `⚠ There was a network issue connecting to the server, please try again.`',
      '> "⚠ There was a network issue connecting to the server, please try again."',
    ];
    for (const msg of quotedSamples) {
      assert.equal(isDisguisedNetworkCompletion(msg), false);
      assert.equal(
        classifyTurn({ outcome: { kind: "completed" }, assistantMessages: [msg] }, DEFAULT_SETTINGS).kind,
        "normal_completion",
      );
    }

    // ③ non-transient business warning
    const bizWarn = "已完成检查。\n⚠ 注意：以下配置项需手动核对";
    assert.equal(isDisguisedNetworkCompletion(bizWarn), false);
    assert.equal(
      classifyTurn({ outcome: { kind: "completed" }, assistantMessages: [bizWarn] }, DEFAULT_SETTINGS).kind,
      "normal_completion",
    );

    // ④ failed business/validation/test errors containing timeout/connection roots
    for (const message of [
      "ValidationError: invalid connection string format",
      "Jest test timeout in user unit test",
    ]) {
      assert.equal(
        classifyTurn({ outcome: { kind: "failed", error: { message } } }, DEFAULT_SETTINGS).kind,
        "non_retryable_failed",
      );
    }

    // ⑤ ordinary completion
    assert.equal(
      classifyTurn({ outcome: { kind: "completed" }, assistantMessages: ["所有测试已通过。"] }, DEFAULT_SETTINGS).kind,
      "normal_completion",
    );
  });

  it("AC-05: hard blacklist overrides customMatchPatterns and auto-detect", () => {
    const hardErrors = [
      "401 Unauthorized",
      "403 Forbidden",
      "404 Not Found",
      '404: {"code":"MODEL_NOT_ROUTABLE","type":"invalid_request_error"}',
      "workspace routing discovery failed",
      "Codex app-server exited error=tool call cancelled",
      "context_length_exceeded: maximum context length reached",
      "AGENT_NOT_FOUND",
      "insufficient_quota",
      "billing_hard_limit_reached",
      "ACP process exited (1)",
    ];
    const adversarialSettings = {
      ...DEFAULT_SETTINGS,
      customMatchPatterns: ["ACP process exited", "401", "MODEL_NOT_ROUTABLE"],
    };
    for (const message of hardErrors) {
      const res = classifyTurn(
        { outcome: { kind: "failed", error: { message } } },
        adversarialSettings,
      );
      assert.equal(res.kind, "non_retryable_failed", `Expected hard-blacklist for: ${message}`);
      assert.equal(res.matchedBy, "hard-blacklist");
    }
  });

  it("NFR01: classifyTurn P95 latency < 10ms across 1000 typical turns", () => {
    const durations: number[] = [];
    const sampleMsgs = [
      "这是一段正常的完成输出，包含代码片段和总结说明。",
      "```\nconst a = 1;\n```\n全部检查已完成。",
      "进展顺利。\n⚠ There was a network issue connecting to the server, please try again.\n",
    ];
    for (let i = 0; i < 1000; i += 1) {
      const msg = sampleMsgs[i % sampleMsgs.length]!;
      const start = performance.now();
      classifyTurn({ outcome: { kind: "completed" }, assistantMessages: [msg] }, DEFAULT_SETTINGS);
      durations.push(performance.now() - start);
    }
    durations.sort((a, b) => a - b);
    const p95 = durations[Math.floor(durations.length * 0.95)]!;
    assert.ok(p95 < 10, `Expected P95 < 10ms, got ${p95.toFixed(3)}ms`);
  });

  it("P1-S2, P1-B2, P1-B3: redacts JSON-escaped quotes, enforces semicolon 401 hard-blacklist, spares Chinese-quoted/upstream-config tails, and keeps region=\"east asia\" whitelist consistent", async () => {
    const rawQuoted = 'fetch failed password="dummy two parts" token=\'a b\' Authorization: Bearer "my secret"';
    const cQuoted = classifyTurn({ outcome: { kind: "failed", error: { message: rawQuoted } } }, DEFAULT_SETTINGS);
    assert.equal(cQuoted.sanitizedSummary.includes("dummy two parts"), false);
    assert.equal(cQuoted.sanitizedSummary.includes("a b"), false);
    assert.equal(cQuoted.sanitizedSummary.includes("my secret"), false);
    assert.equal(cQuoted.sanitizedSummary, 'fetch failed password="[REDACTED]" token=\'[REDACTED]\' Authorization: Bearer "[REDACTED]"');

    // P1-S2: JSON.stringify 含转义双引号的凭据依次通过分类摘要、历史持久化与 addPatternRule，三处均零残留
    const jsonSecretPayload = JSON.stringify({
      error: "HTTP/2 GOAWAY: ENHANCE_YOUR_CALM",
      password: 'first "second half"',
      Authorization: 'Bearer "alpha \\"second half\\""',
    });
    const cJson = classifyTurn(
      { outcome: { kind: "failed", error: { message: jsonSecretPayload } } },
      DEFAULT_SETTINGS,
    );
    assert.equal(cJson.sanitizedSummary.includes("first"), false);
    assert.equal(cJson.sanitizedSummary.includes("second half"), false);
    assert.equal(cJson.sanitizedSummary.includes("alpha"), false);

    const histDir = await fs.mkdtemp(path.join(os.tmpdir(), "ar-p1-s2-"));
    try {
      const store = new AutoRetryStateStore(histDir);
      const savedEntry = await store.recordHistory({
        agentId: "agent-s2",
        matchedBy: cJson.matchedBy,
        outcomeKind: "failed",
        rawOrSanitizedSummary: jsonSecretPayload,
        fingerprint: cJson.fingerprint,
      });
      assert.equal(savedEntry.sanitizedSummary.includes("first"), false);
      assert.equal(savedEntry.sanitizedSummary.includes("second half"), false);
      const persistedRaw = await fs.readFile(store.stateFilePath, "utf8");
      assert.equal(persistedRaw.includes("second half"), false);
      assert.equal(persistedRaw.includes("first "), false);
    } finally {
      await fs.rm(histDir, { recursive: true, force: true });
    }

    const jsonRuleRes = addPatternRule(DEFAULT_SETTINGS, "excludePatterns", jsonSecretPayload);
    assert.equal(jsonRuleRes.ok, true);
    if (jsonRuleRes.ok) {
      assert.equal(jsonRuleRes.pattern.includes("second half"), false);
      assert.equal(jsonRuleRes.pattern.includes("first"), false);
    }

    const ruleRes = addPatternRule(DEFAULT_SETTINGS, "excludePatterns", 'fetch failed password="dummy two parts"');
    assert.equal(ruleRes.ok, true);
    if (ruleRes.ok) {
      assert.equal(ruleRes.pattern.includes("dummy two parts"), false);
      assert.ok(ruleRes.pattern.includes('password="\\[REDACTED\\]"'));
    }

    // P1-B2: 分号分隔 HTTP 状态码与网络白名单同时出现时仍命中硬黑名单
    const adversarial = { ...DEFAULT_SETTINGS, customMatchPatterns: ["fetch failed", "401"] };
    for (const json401 of [
      '{"status":401,"message":"fetch failed"}',
      "status=401 fetch failed",
      "status=401; message=fetch failed",
      "HTTP 401; fetch failed",
    ]) {
      const res = classifyTurn({ outcome: { kind: "failed", error: { message: json401 } } }, adversarial);
      assert.equal(res.kind, "non_retryable_failed");
      assert.equal(res.matchedBy, "hard-blacklist");
    }
    const tsRes = classifyTurn({ outcome: { kind: "failed", error: { message: "12:401 fetch failed" } } }, DEFAULT_SETTINGS);
    assert.equal(tsRes.kind, "retryable");
    assert.equal(tsRes.matchedBy, "known-transient");

    // P1-B3: 中文引号引用与普通 upstream/gateway 配置告警不得误触发重试
    for (const nonTransientTail of [
      "⚠ Example: `There was a network issue connecting to the server, please try again.` is a diagnostic message.",
      "⚠ 示例：“There was a network issue connecting to the server, please try again.” 属于诊断说明。",
      "⚠ Increase the unit test timeout to 60 seconds.",
      "⚠ The upstream gateway configuration still requires manual review.",
    ]) {
      assert.equal(isDisguisedNetworkCompletion(nonTransientTail), false);
      const res = classifyTurn(
        { outcome: { kind: "completed" }, assistantMessages: [nonTransientTail] },
        DEFAULT_SETTINGS,
      );
      assert.equal(res.kind, "normal_completion");
    }

    // P1-B3: 含 region="east asia" 的过载原文加白后，关闭 Layer 3 仍能匹配生效
    const regionOverload = '部分分析完成。\n⚠ Temporary server overload, region="east asia"';
    const autoRes = classifyTurn(
      { outcome: { kind: "completed" }, assistantMessages: [regionOverload] },
      DEFAULT_SETTINGS,
    );
    assert.equal(autoRes.kind, "retryable");
    assert.equal(autoRes.matchedBy, "auto-detect");
    const whitelistRes = addPatternRule(DEFAULT_SETTINGS, "customMatchPatterns", autoRes.sanitizedSummary);
    assert.equal(whitelistRes.ok, true);
    if (whitelistRes.ok) {
      const manualMatch = classifyTurn(
        { outcome: { kind: "completed" }, assistantMessages: [regionOverload] },
        { ...whitelistRes.settings, autoDetectUnknownTransient: false },
      );
      assert.equal(manualMatch.kind, "retryable");
      assert.equal(manualMatch.matchedBy, "custom-pattern");
    }
  });

  it("P1-S2 & P1-B3 CR v3/v4/v5 regressions: redacts JSON & plain Cookie (including RFC 9110 '+' names) across classify/history/rule and handles 504 ms vs 504 + increase timeout", async () => {
    // P1-S2: JSON.stringify 构造含 Cookie 字段（值含引号）与普通 Cookie: session="first second"、含 + 命名 Cookie 头同时通过三处脱敏，均无凭据片段残留
    const cookiePayload = JSON.stringify({
      error: "HTTP/2 GOAWAY: ENHANCE_YOUR_CALM",
      Cookie: 'session="s3cr3t cookie val"; theme=dark',
    });
    const plainCookiePayload =
      'HTTP/2 GOAWAY: ENHANCE_YOUR_CALM Cookie: session="first second"';
    const plusSecondSegmentCookie =
      'HTTP/2 GOAWAY: Cookie: theme=dark; session+id=syntheticValue region="east asia" requestId=abc';
    const plusFirstQuotedCookie =
      'HTTP/2 GOAWAY: Cookie: session+id="first second" region="east asia" requestId=abc';
    const plainCookieMulti = sanitizeErrorText(
      'HTTP/2 GOAWAY: Cookie: theme=dark; session="first \\"inner\\" second"',
    );
    assert.equal(plainCookieMulti, "HTTP/2 GOAWAY: Cookie: [REDACTED]");

    const classified = classifyTurn(
      { outcome: { kind: "failed", error: { message: cookiePayload } } },
      DEFAULT_SETTINGS,
    );
    assert.equal(classified.sanitizedSummary.includes("s3cr3t"), false);
    assert.equal(classified.sanitizedSummary.includes("cookie val"), false);
    assert.equal(classified.sanitizedSummary.includes("theme=dark"), false);

    const classifiedPlain = classifyTurn(
      { outcome: { kind: "failed", error: { message: plainCookiePayload } } },
      DEFAULT_SETTINGS,
    );
    assert.equal(classifiedPlain.sanitizedSummary.includes("first"), false);
    assert.equal(classifiedPlain.sanitizedSummary.includes("second"), false);
    assert.equal(classifiedPlain.sanitizedSummary.includes("first second"), false);
    assert.ok(classifiedPlain.sanitizedSummary.includes("Cookie: [REDACTED]"));

    const classifiedPlusSecond = classifyTurn(
      { outcome: { kind: "failed", error: { message: plusSecondSegmentCookie } } },
      DEFAULT_SETTINGS,
    );
    assert.equal(classifiedPlusSecond.sanitizedSummary.includes("syntheticValue"), false);
    assert.equal(classifiedPlusSecond.sanitizedSummary.includes("theme=dark"), false);
    assert.equal(classifiedPlusSecond.sanitizedSummary.includes("session+id"), false);
    assert.ok(classifiedPlusSecond.sanitizedSummary.includes('Cookie: [REDACTED] region="east asia" requestId=abc'));

    const classifiedPlusFirst = classifyTurn(
      { outcome: { kind: "failed", error: { message: plusFirstQuotedCookie } } },
      DEFAULT_SETTINGS,
    );
    assert.equal(classifiedPlusFirst.sanitizedSummary.includes("first"), false);
    assert.equal(classifiedPlusFirst.sanitizedSummary.includes("second"), false);
    assert.equal(classifiedPlusFirst.sanitizedSummary.includes("session+id"), false);
    assert.ok(classifiedPlusFirst.sanitizedSummary.includes('Cookie: [REDACTED] region="east asia" requestId=abc'));

    const histDir = await fs.mkdtemp(path.join(os.tmpdir(), "ar-p1-s2-cookie-"));
    try {
      const store = new AutoRetryStateStore(histDir);
      const savedEntry = await store.recordHistory({
        agentId: "agent-s2-cookie",
        matchedBy: classified.matchedBy,
        outcomeKind: "failed",
        rawOrSanitizedSummary: cookiePayload,
        fingerprint: classified.fingerprint,
      });
      assert.equal(savedEntry.sanitizedSummary.includes("s3cr3t"), false);
      assert.equal(savedEntry.sanitizedSummary.includes("cookie val"), false);

      const savedPlain = await store.recordHistory({
        agentId: "agent-s2-plain-cookie",
        matchedBy: classifiedPlain.matchedBy,
        outcomeKind: "failed",
        rawOrSanitizedSummary: plainCookiePayload,
        fingerprint: classifiedPlain.fingerprint,
      });
      assert.equal(savedPlain.sanitizedSummary.includes("first"), false);
      assert.equal(savedPlain.sanitizedSummary.includes("second"), false);

      const savedPlusSecond = await store.recordHistory({
        agentId: "agent-s2-plus-second",
        matchedBy: classifiedPlusSecond.matchedBy,
        outcomeKind: "failed",
        rawOrSanitizedSummary: plusSecondSegmentCookie,
        fingerprint: classifiedPlusSecond.fingerprint,
      });
      assert.equal(savedPlusSecond.sanitizedSummary.includes("syntheticValue"), false);
      assert.ok(savedPlusSecond.sanitizedSummary.includes('region="east asia"'));

      const savedPlusFirst = await store.recordHistory({
        agentId: "agent-s2-plus-first",
        matchedBy: classifiedPlusFirst.matchedBy,
        outcomeKind: "failed",
        rawOrSanitizedSummary: plusFirstQuotedCookie,
        fingerprint: classifiedPlusFirst.fingerprint,
      });
      assert.equal(savedPlusFirst.sanitizedSummary.includes("first second"), false);
      assert.ok(savedPlusFirst.sanitizedSummary.includes('region="east asia"'));

      const persistedRaw = await fs.readFile(store.stateFilePath, "utf8");
      assert.equal(persistedRaw.includes("s3cr3t"), false);
      assert.equal(persistedRaw.includes("cookie val"), false);
      assert.equal(persistedRaw.includes("theme=dark"), false);
      assert.equal(persistedRaw.includes("syntheticValue"), false);
      assert.equal(persistedRaw.includes("session+id"), false);
      assert.equal(persistedRaw.includes("first "), false);
      assert.equal(persistedRaw.includes("first second"), false);
      assert.equal(persistedRaw.includes("second"), false);
      assert.ok(persistedRaw.includes('region=\\"east asia\\"'));
    } finally {
      await fs.rm(histDir, { recursive: true, force: true });
    }

    const cookieRule = addPatternRule(DEFAULT_SETTINGS, "excludePatterns", cookiePayload);
    assert.equal(cookieRule.ok, true);
    if (cookieRule.ok) {
      assert.equal(cookieRule.pattern.includes("s3cr3t"), false);
      assert.equal(cookieRule.pattern.includes("cookie val"), false);
      assert.equal(cookieRule.pattern.includes("theme=dark"), false);
    }

    const plainCookieRule = addPatternRule(DEFAULT_SETTINGS, "excludePatterns", plainCookiePayload);
    assert.equal(plainCookieRule.ok, true);
    if (plainCookieRule.ok) {
      assert.equal(plainCookieRule.pattern.includes("first"), false);
      assert.equal(plainCookieRule.pattern.includes("second"), false);
      assert.ok(plainCookieRule.pattern.includes("\\[REDACTED\\]"));
    }

    for (const plusCookieSample of [plusSecondSegmentCookie, plusFirstQuotedCookie]) {
      const plusRule = addPatternRule(DEFAULT_SETTINGS, "excludePatterns", plusCookieSample);
      assert.equal(plusRule.ok, true);
      if (plusRule.ok) {
        assert.equal(plusRule.pattern.includes("syntheticValue"), false);
        assert.equal(plusRule.pattern.includes("theme=dark"), false);
        assert.equal(plusRule.pattern.includes("session+id"), false);
        assert.equal(plusRule.pattern.includes("first"), false);
        assert.equal(plusRule.pattern.includes("second"), false);
        assert.ok(plusRule.pattern.includes('\\[REDACTED\\] region="east asia" requestId=abc'));
      }
    }

    // P1-B3: 配置/人工核对提示（含 504 ms 数值）不被误判，同时明确 504 附带配置或 Increase timeout 提示仍判定 retryable
    for (const settingWarning of [
      "⚠ The upstream gateway timeout setting still requires manual review.",
      "⚠ The upstream gateway timeout setting is 504 ms and still requires manual review.",
    ]) {
      assert.equal(isDisguisedNetworkCompletion(settingWarning), false);
      const settingRes = classifyTurn(
        { outcome: { kind: "completed" }, assistantMessages: [settingWarning] },
        DEFAULT_SETTINGS,
      );
      assert.equal(settingRes.kind, "normal_completion");
    }

    for (const explicit504WithHint of [
      "⚠ 504 Gateway Timeout. Check the upstream gateway configuration.",
      "⚠ 504 Gateway Timeout. Increase the upstream timeout.",
    ]) {
      assert.equal(isDisguisedNetworkCompletion(explicit504WithHint), true);
      const res504WithHint = classifyTurn(
        { outcome: { kind: "completed" }, assistantMessages: [explicit504WithHint] },
        DEFAULT_SETTINGS,
      );
      assert.equal(res504WithHint.kind, "retryable");
      assert.equal(res504WithHint.matchedBy, "auto-detect");
    }

    const real504 = classifyTurn(
      { outcome: { kind: "failed", error: { message: "504 Gateway Timeout" } } },
      DEFAULT_SETTINGS,
    );
    assert.equal(real504.kind, "retryable");
    assert.equal(real504.matchedBy, "known-transient");
    assert.equal(isDisguisedNetworkCompletion("⚠ 504 Gateway Timeout"), true);
  });
});
