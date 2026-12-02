import assert from "node:assert/strict"; // 引入 Node 严格断言库
import fs from "node:fs/promises"; // 引入异步文件系统 API 用于写锁物理路径测试
import os from "node:os"; // 引入系统临时目录工具
import path from "node:path"; // 引入路径工具
import test from "node:test"; // 引入 Node 原生测试运行器
import { performance } from "node:perf_hooks"; // 引入高精度计时器用于 5,000 行 P95 校验
import { buildPreviewFileDiff } from "../../server/core/adapters/types"; // 引入升级后的预览差异构建入口
import { buildUnifiedDiff } from "../../server/core/diff"; // 引入纯 TS 有界 LCS Unified Diff 引擎
import { FileWriteLockRegistry } from "../../server/core/file-write-lock"; // 引入按物理路径索引的共享写锁注册表
import { Redactor } from "../../server/core/redactor"; // 引入统一脱敏器
import { redactTomlPair } from "../../server/core/toml-redactor"; // 引入原生 TOML 双侧共享保格式脱敏引擎
import { PreviewFileDiffSchema, TabIdSchema } from "../../shared/types"; // 引入共享 Schema 验证外层 DTO 与 Tab 枚举

// 改动原因：覆盖 T02a 核心模块（diff.ts、toml-redactor.ts、file-write-lock.ts、shared/types.ts 与 adapters/types.ts）的 TDD 单测；业务背景：对齐 TC-PCCUX-pcc-004 与 TC-PCCUX-pcc-005；影响范围：tests/core/diff-and-toml.test.ts

function buildJsonLines(count: number, mutator?: (index: number, line: string) => string | string[] | null): string {
  // 构造确定性 N 行 JSON 文本用于测试前缀/后缀剥离与 LCS 定位
  const lines: string[] = ["{"];
  for (let i = 1; i < count - 1; i += 1) {
    const comma = i < count - 2 ? "," : "";
    const baseLine = `  "item_${String(i).padStart(4, "0")}": "value_${i}"${comma}`;
    if (mutator) {
      const mutated = mutator(i, baseLine);
      if (mutated === null) continue;
      if (Array.isArray(mutated)) {
        lines.push(...mutated);
        continue;
      }
      lines.push(mutated);
      continue;
    }
    lines.push(baseLine);
  }
  lines.push("}");
  return lines.join("\n");
}

function assertAllSentinelsAbsent(payload: unknown, sentinels: readonly string[], label: string): void {
  // 逐输出面序列化校验任何哨兵明文或编码变体均不得出现
  const serialized = typeof payload === "string" ? payload : JSON.stringify(payload ?? "");
  for (const s of sentinels) {
    assert.equal(serialized.includes(s), false, `${label} 不得包含敏感哨兵: ${s}`);
  }
}

test("TC-PCCUX-pcc-004.0 · TabIdSchema 扩展含 takeover 且保持向后兼容", () => {
  assert.equal(TabIdSchema.safeParse("takeover").success, true);
  for (const tab of ["providers", "takeover", "mcp", "skills", "hooks"]) {
    assert.equal(TabIdSchema.safeParse(tab).success, true);
  }
});

test("TC-PCCUX-pcc-004.1 · 100 行 JSON 插入与删除不偏移、3 行上下文、标准单字符前缀与外层 DTO safeParse", () => {
  const before = buildJsonLines(100);
  const after = buildJsonLines(100, (idx, line) => {
    if (idx === 10) {
      return [
        line,
        '  "inserted_a": "alpha",',
        '  "inserted_b": "beta",',
        '  "inserted_c": "gamma",',
      ];
    }
    if (idx === 80 || idx === 81) {
      return null; // 在第 80–81 行删除 2 行
    }
    return line;
  });

  const res = buildUnifiedDiff(before, after, { contextLines: 3 });
  assert.equal(res.diffMode, "unified");
  assert.equal(res.hasChanges, true);
  assert.equal(res.truncated, false);
  assert.equal(res.addedLines, 3);
  assert.equal(res.removedLines, 2);
  assert.ok(res.hunks && res.hunks.length === 2, `期望生成 2 个独立 @@ hunk，实际为 ${res.hunks?.length}`);

  // 校验第 1 个 hunk：第 10 行后插入 3 行，应含前后各 3 行上下文（第 11..79 行绝不出现假性 diff）
  const hunk1 = res.hunks[0]!;
  assert.match(hunk1.header, /^@@ -\d+,\d+ \+\d+,\d+ @@$/);
  const hunk1DiffLines = hunk1.lines.filter((l) => l.type !== "context");
  assert.equal(hunk1DiffLines.length, 3);
  assert.ok(hunk1DiffLines.every((l) => l.type === "add" && l.oldLine === null && typeof l.newLine === "number"));

  // 校验第 2 个 hunk：删除 2 行
  const hunk2 = res.hunks[1]!;
  assert.match(hunk2.header, /^@@ -\d+,\d+ \+\d+,\d+ @@$/);
  const hunk2DiffLines = hunk2.lines.filter((l) => l.type !== "context");
  assert.equal(hunk2DiffLines.length, 2);
  assert.ok(hunk2DiffLines.every((l) => l.type === "remove" && typeof l.oldLine === "number" && l.newLine === null));

  // 校验 redactedDiff 标准单字符前缀（'+' / '-' / ' '，不附加多余空格）
  const bodyLines = res.redactedDiff.split("\n").filter((line) => !line.startsWith("@@"));
  for (const line of bodyLines) {
    assert.ok(
      line.startsWith("+") || line.startsWith("-") || line.startsWith(" "),
      `标准 Unified Diff 行必须以单字符 + / - / 空格开头: ${JSON.stringify(line)}`,
    );
  }
  assert.ok(bodyLines.some((line) => line.startsWith('+  "inserted_a": "alpha",')));
  assert.ok(bodyLines.some((line) => line.startsWith('-  "item_0080": "value_80",')));

  // 构造完整外层 PreviewFileDiff DTO 经 Schema 校验
  const dto = buildPreviewFileDiff({
    path: "/tmp/sandbox/settings.json",
    existed: true,
    willCreate: false,
    beforeText: before,
    afterText: after,
    redactor: new Redactor(),
    dimension: "providers",
  });
  const parsed = PreviewFileDiffSchema.safeParse(dto);
  assert.equal(parsed.success, true, `外层 DTO 必须通过 PreviewFileDiffSchema: ${JSON.stringify(parsed.error?.issues)}`);
  assert.equal(dto.diffMode, "unified");
  assert.equal(dto.hasChanges, true);
  assert.equal(dto.addedLines, 3);
  assert.equal(dto.removedLines, 2);
  assert.equal(typeof dto.beforeRedacted, "string");
  assert.equal(typeof dto.afterRedacted, "string");
});

test("TC-PCCUX-pcc-004.2 · 空文件创建/删除与 before === after 走 diffMode: empty 且省略全文", () => {
  // 1) before === after 相同文本
  const sameJson = JSON.stringify({ model: "gpt-5", timeout: 3000 }, null, 2);
  const sameDto = buildPreviewFileDiff({
    path: "/tmp/sandbox/same.json",
    existed: true,
    willCreate: false,
    beforeText: sameJson,
    afterText: sameJson,
    redactor: new Redactor(),
  });
  assert.equal(PreviewFileDiffSchema.safeParse(sameDto).success, true);
  assert.equal(sameDto.diffMode, "empty");
  assert.equal(sameDto.hasChanges, false);
  assert.deepEqual(sameDto.hunks, []);
  assert.equal(sameDto.redactedDiff, "(无文本变化)");
  assert.equal(sameDto.beforeRedacted, undefined);
  assert.equal(sameDto.afterRedacted, undefined);

  // 2) 空文件创建（null -> ""）与空文件无实质内容（"" -> ""）
  const emptyCreateDto = buildPreviewFileDiff({
    path: "/tmp/sandbox/empty.json",
    existed: false,
    willCreate: true,
    beforeText: null,
    afterText: "",
    redactor: new Redactor(),
  });
  assert.equal(PreviewFileDiffSchema.safeParse(emptyCreateDto).success, true);
  assert.equal(emptyCreateDto.diffMode, "empty");
  assert.equal(emptyCreateDto.hasChanges, false);
  assert.deepEqual(emptyCreateDto.hunks, []);
  assert.equal(emptyCreateDto.redactedDiff, "(无文本变化)");
  assert.equal(emptyCreateDto.beforeRedacted, undefined);
  assert.equal(emptyCreateDto.afterRedacted, undefined);

  // 3) safe_summary 分支外层 DTO 校验（未知格式省略全文、hunks 与 summaryItems）
  const safeDto = buildPreviewFileDiff({
    path: "/tmp/sandbox/opaque.conf",
    existed: true,
    willCreate: false,
    beforeText: "<<<OPAQUE_A>>>\napi_key=raw-secret-1",
    afterText: "<<<OPAQUE_B>>>\napi_key=raw-secret-2",
    redactor: new Redactor(),
  });
  assert.equal(PreviewFileDiffSchema.safeParse(safeDto).success, true);
  assert.equal(safeDto.diffMode, "safe_summary");
  assert.equal(safeDto.hunks, undefined);
  assert.equal(safeDto.beforeRedacted, undefined);
  assert.equal(safeDto.afterRedacted, undefined);
  assert.equal(safeDto.summaryItems, undefined);
  assertAllSentinelsAbsent(safeDto, ["raw-secret-1", "raw-secret-2"], "safe_summary DTO");
});

test("TC-PCCUX-pcc-004.3 · 5,000 行确定样本端到端脱敏+Diff P95 与最大值 <= 100ms 且不触发降级", () => {
  // 构造精确 5,000 行、约 250KB、含 10 处敏感键且改动集中于第 500–1500 行区间的 JSON 样本
  const linesBefore: string[] = ["{"];
  const linesAfter: string[] = ["{"];
  const changedIndices = new Set([500, 750, 1000, 1250, 1500]);
  const secretValues: string[] = [];

  for (let i = 1; i <= 4998; i += 1) {
    const comma = i < 4998 ? "," : "";
    if (i <= 10) {
      const sec = `sk-5000-secret-token-${String(i).padStart(2, "0")}-abcdef123456`;
      secretValues.push(sec);
      const kv = `  "api_key_${String(i).padStart(4, "0")}": "${sec}"${comma}`;
      linesBefore.push(kv);
      linesAfter.push(kv);
    } else {
      const pad = "x".repeat(25);
      const bLine = `  "entry_${String(i).padStart(4, "0")}": "${pad}_orig"${comma}`;
      const aLine = changedIndices.has(i)
        ? `  "entry_${String(i).padStart(4, "0")}": "${pad}_next"${comma}`
        : bLine;
      linesBefore.push(bLine);
      linesAfter.push(aLine);
    }
  }
  linesBefore.push("}");
  linesAfter.push("}");
  const before5000 = linesBefore.join("\n");
  const after5000 = linesAfter.join("\n");
  const byteSize = Buffer.byteLength(before5000, "utf8");
  assert.equal(linesBefore.length, 5000);
  assert.ok(byteSize >= 249_900 && byteSize <= 250_100, `期望 ~250KB (±100B)，实际 ${byteSize}B`);

  const runOnce = () =>
    buildPreviewFileDiff({
      path: "/tmp/sandbox/large-5000.json",
      existed: true,
      willCreate: false,
      beforeText: before5000,
      afterText: after5000,
      redactor: new Redactor(),
      contextLines: 3,
    });

  // 预热 1 次消除 JIT 冷启动
  const warmup = runOnce();
  assert.equal(warmup.diffMode, "unified");
  assert.equal(warmup.truncated, false);
  assert.equal(warmup.addedLines, 5);
  assert.equal(warmup.removedLines, 5);
  assertAllSentinelsAbsent(warmup, secretValues, "5000行端到端脱敏输出");

  const samples: number[] = [];
  for (let round = 0; round < 5; round += 1) {
    const t0 = performance.now();
    const res = runOnce();
    const elapsed = performance.now() - t0;
    samples.push(elapsed);
    assert.equal(res.diffMode, "unified");
    assert.equal(res.truncated, false);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
  const maxMs = sorted[sorted.length - 1]!;
  assert.ok(p95 <= 100 && maxMs <= 100, `5000行端到端脱敏+Diff P95=${p95.toFixed(2)}ms, max=${maxMs.toFixed(2)}ms 须 <= 100ms`);
});

test("TC-PCCUX-pcc-004.4 · 矩阵边界 4000x4000 不降级 vs 4001x4001 超界降级且事件循环有界耗时", () => {
  // 1) 精确 m*n === 4000 * 4000 (16_000_000) 边界：不降级
  const makeLines = (n: number, prefix: string) =>
    Array.from({ length: n }, (_, i) => `${prefix}_${i}`).join("\n");

  const b4000 = `head\n${makeLines(4000, "old")}\ntail`;
  const a4000 = `head\n${makeLines(4000, "new")}\ntail`;
  const resBoundary = buildUnifiedDiff(b4000, a4000, { contextLines: 3 });
  assert.equal(resBoundary.truncated, false, "m*n === 4000*4000 边界绝不可误触发降级");
  assert.equal(resBoundary.diffMode, "unified");
  assert.equal(resBoundary.hasChanges, true);

  // 2) 独立 4001 * 4001 超界矩阵：不抛 OOM、单次耗时 <= 50ms、显式 truncated: true + safe_summary
  const b4001 = `head\n${makeLines(4001, "old")}\ntail`;
  const a4001 = `head\n${makeLines(4001, "new")}\ntail`;
  const t0 = performance.now();
  const resOverflow = buildUnifiedDiff(b4001, a4001, { contextLines: 3 });
  const overflowMs = performance.now() - t0;
  assert.ok(overflowMs <= 50, `4001x4001 超界降级耗时 ${overflowMs.toFixed(2)}ms 须 <= 50ms`);
  assert.equal(resOverflow.truncated, true);
  assert.equal(resOverflow.diffMode, "safe_summary");
  assert.equal(resOverflow.hasChanges, true);
  assert.equal(resOverflow.hunks, undefined);
  assert.ok(resOverflow.redactedDiff.includes("[差异矩阵超界，已降级为受控摘要]"));

  const overflowDto = PreviewFileDiffSchema.safeParse({
    path: "/tmp/sandbox/huge.txt",
    existed: true,
    willCreate: false,
    redactedDiff: resOverflow.redactedDiff,
    diffMode: resOverflow.diffMode,
    hasChanges: resOverflow.hasChanges,
    truncated: resOverflow.truncated,
    addedLines: resOverflow.addedLines,
    removedLines: resOverflow.removedLines,
  });
  assert.equal(overflowDto.success, true);
});

test("TC-PCCUX-pcc-005.1 · TOML 正例保留注释/结构/白名单头，自定义头保守脱敏且非 JSON", () => {
  const beforeToml = [
    "# 顶部注释必须保留",
    'model_provider = "magpie"',
    "",
    "[model_providers.magpie]",
    'name = "Magpie"',
    'env_key = "OPENAI_API_KEY"',
    'http_headers = { Authorization = "Bearer tok-qa-inline-secret", Content-Type = "application/json", X-Custom = "custom-hdr-secret" }',
  ].join("\n");

  const afterToml = [
    "# 顶部注释必须保留",
    'model_provider = "pcc"',
    "",
    "[model_providers.pcc]",
    'name = "PCC"',
    'env_key = "OPENAI_API_KEY"',
    'http_headers = { Authorization = "Bearer tok-qa-next-secret", Content-Type = "application/json", X-Custom = "custom-hdr-next" }',
  ].join("\n");

  const dto = buildPreviewFileDiff({
    path: "/tmp/sandbox/config.toml",
    existed: true,
    willCreate: false,
    beforeText: beforeToml,
    afterText: afterToml,
    redactor: new Redactor(),
    dimension: "providers",
  });

  assert.equal(PreviewFileDiffSchema.safeParse(dto).success, true);
  assert.equal(dto.format, "toml");
  assert.equal(dto.diffMode, "unified");
  assert.ok(dto.afterRedacted?.includes("# 顶部注释必须保留"), "必须保留原 TOML 注释");
  assert.ok(dto.afterRedacted?.includes("[model_providers.pcc]"), "必须保留原 TOML 节头，禁止强转为 JSON");
  assert.equal(dto.afterRedacted?.trim().startsWith("{"), false, "TOML 不得强转为 JSON");
  assert.ok(dto.afterRedacted?.includes('env_key = "OPENAI_API_KEY"'), "env_key 指针白名单应保留");
  assert.ok(dto.afterRedacted?.includes('Content-Type = "application/json"'), "白名单头 Content-Type 应保留");
  assert.ok(dto.afterRedacted?.includes('Authorization = "Bearer ****"'), "Authorization 应脱敏为 Bearer ****");
  assert.ok(dto.afterRedacted?.includes('X-Custom = "****"'), "非白名单自定义头 X-Custom 应保守脱敏");

  const sentinels = [
    "tok-qa-inline-secret",
    "custom-hdr-secret",
    "tok-qa-next-secret",
    "custom-hdr-next",
  ];
  assertAllSentinelsAbsent(dto, sentinels, "TOML 正例完整 DTO");
  assertAllSentinelsAbsent(dto.redactedDiff, sentinels, "TOML redactedDiff");
  assertAllSentinelsAbsent(dto.beforeRedacted, sentinels, "TOML beforeRedacted");
  assertAllSentinelsAbsent(dto.afterRedacted, sentinels, "TOML afterRedacted");
  assertAllSentinelsAbsent(dto.summaryItems, sentinels, "TOML summaryItems");
});

test("TC-PCCUX-pcc-005.2 · TOML 双侧共享收集短值与编码变体（含普通字段 note）全输出面零明文", () => {
  // before 侧未预登记短值 "tk+9=a" (<8字符)，after 侧含 Base64 "dGsrOT1h" 与 URL 编码 "tk%2B9%3Da"，且普通字段 note 含 "prefix-dGsrOT1h-suffix"
  const beforeToml = [
    'model = "gpt-5"',
    'note = "clean"',
    "",
    "[env]",
    'MY_API_TOKEN = "tk+9=a"',
    'SAFE_MODE = "fast"',
  ].join("\n");

  const afterToml = [
    'model = "gpt-5.1"',
    'note = "prefix-dGsrOT1h-suffix"',
    "",
    "[model_providers.pcc]",
    'api_key = "tk%2B9%3Da"',
    'http_headers = { X-Custom = "dGsrOT1h", Accept = "application/json" }',
  ].join("\n");

  const dto = buildPreviewFileDiff({
    path: "/tmp/sandbox/config.toml",
    existed: true,
    willCreate: false,
    beforeText: beforeToml,
    afterText: afterToml,
    redactor: new Redactor(), // 空脱敏器，完全依赖双侧共享收集
    dimension: "providers",
  });

  assert.equal(PreviewFileDiffSchema.safeParse(dto).success, true);
  assert.equal(dto.format, "toml");
  assert.equal(dto.diffMode, "unified");
  assert.ok(dto.afterRedacted?.includes('Accept = "application/json"'));
  assert.ok(dto.afterRedacted?.includes('note = "prefix-****-suffix"'), "普通字段 note 中的短值编码变体也必须被脱敏");

  const sentinels = ["tk+9=a", "dGsrOT1h", "tk%2B9%3Da"];
  assertAllSentinelsAbsent(dto.redactedDiff, sentinels, "双侧短值 redactedDiff");
  assertAllSentinelsAbsent(dto.beforeRedacted, sentinels, "双侧短值 beforeRedacted");
  assertAllSentinelsAbsent(dto.afterRedacted, sentinels, "双侧短值 afterRedacted");
  assertAllSentinelsAbsent(dto.summaryItems, sentinels, "双侧短值 summaryItems");
  assertAllSentinelsAbsent(dto, sentinels, "双侧短值完整 DTO");
});

test("TC-PCCUX-pcc-005.3 · TOML 不安全跨度、坏语法不回落 KV 与单侧不安全均强制降级 safe_summary", () => {
  const safeSide = [
    "# 合法侧",
    'model = "gpt-5"',
    "[model_providers.pcc]",
    'api_key = "sk-safe-side-secret-123"',
  ].join("\n");

  const unsafeCases: Array<{ name: string; before: string; after: string; sentinels: string[] }> = [
    {
      name: "敏感键含转义符",
      before: safeSide,
      after: '[model_providers.pcc]\napi_key = "sk-esc-\\"val\\""',
      sentinels: ["sk-safe-side-secret-123", "sk-esc-"],
    },
    {
      name: "敏感键为多行字符串",
      before: safeSide,
      after: '[model_providers.pcc]\napi_key = """\nsk-multiline-secret-1\n"""',
      sentinels: ["sk-safe-side-secret-123", "sk-multiline-secret-1"],
    },
    {
      name: "敏感键为数组",
      before: safeSide,
      after: '[model_providers.pcc]\napi_key = [\n  "sk-arr-1",\n  "sk-arr-2"\n]',
      sentinels: ["sk-safe-side-secret-123", "sk-arr-1", "sk-arr-2"],
    },
    {
      name: "env 容器内多行数组",
      before: safeSide,
      after: '[env]\nMY_TOKEN_LIST = [\n  "sk-env-arr-1"\n]',
      sentinels: ["sk-safe-side-secret-123", "sk-env-arr-1"],
    },
    {
      name: "非字符串敏感值",
      before: safeSide,
      after: "[model_providers.pcc]\napi_token = 987654\nsecret_flag = true",
      sentinels: ["sk-safe-side-secret-123", "987654"],
    },
    {
      name: "敏感键值为内联表",
      before: safeSide,
      after: '[model_providers.pcc]\napi_key = { raw = "sk-nested-inline-table" }',
      sentinels: ["sk-safe-side-secret-123", "sk-nested-inline-table"],
    },
    {
      name: "仅 before 侧不安全（单侧触发全文件降级）",
      before: '[model_providers.pcc]\napi_key = \'\'\'\nsk-before-multiline\n\'\'\'',
      after: safeSide,
      sentinels: ["sk-before-multiline", "sk-safe-side-secret-123"],
    },
    {
      name: "损坏 TOML 语法（诱发 KV 样式）严禁回落 KV",
      before: safeSide,
      after: "key = val\napi_key = sk-bad-toml-secret\n[broken",
      sentinels: ["sk-safe-side-secret-123", "sk-bad-toml-secret"],
    },
  ];

  for (const item of unsafeCases) {
    const dto = buildPreviewFileDiff({
      path: "/tmp/sandbox/config.toml",
      existed: true,
      willCreate: false,
      beforeText: item.before,
      afterText: item.after,
      redactor: new Redactor(),
      dimension: "providers",
    });

    assert.equal(PreviewFileDiffSchema.safeParse(dto).success, true, `${item.name} DTO 必须合法`);
    assert.equal(dto.diffMode, "safe_summary", `${item.name} 必须降级为 safe_summary`);
    assert.equal(dto.format, "unknown", `${item.name} format 必须为 unknown（严禁回落 kv）`);
    assert.equal(dto.beforeRedacted, undefined, `${item.name} 必须省略 beforeRedacted`);
    assert.equal(dto.afterRedacted, undefined, `${item.name} 必须省略 afterRedacted`);
    assert.equal(dto.hunks, undefined, `${item.name} 必须省略 hunks`);
    assert.equal(dto.summaryItems, undefined, `${item.name} 必须省略 summaryItems`);
    assert.equal(dto.redactedDiff.includes("Unexpected"), false, `${item.name} 不得泄露 smol-toml 原始异常`);
    assert.equal(dto.redactedDiff.includes("Parse error"), false, `${item.name} 不得泄露解析器原始异常`);
    assertAllSentinelsAbsent(dto, item.sentinels, item.name);

    // 直接测试 redactTomlPair 同样返回 safe: false 且零哨兵/异常
    const pair = redactTomlPair(item.before, item.after, new Redactor());
    assert.equal(pair.safe, false, `${item.name} redactTomlPair 必须判定 unsafe`);
    assertAllSentinelsAbsent(pair, item.sentinels, `${item.name} pair`);
  }
});

test("TC-PCCUX-pcc-004/007 · FileWriteLockRegistry 按物理路径 realpath 串行互斥与多锁防死锁", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pcc-file-lock-test-"));
  try {
    const realFile = path.join(tempDir, "settings.json");
    const symlinkFile = path.join(tempDir, "settings.link.json");
    const otherFile = path.join(tempDir, "other.json");
    const nonExistentFile = path.join(tempDir, "future-sub", "new.json");

    await fs.writeFile(realFile, "{}", "utf8");
    await fs.writeFile(otherFile, "{}", "utf8");
    await fs.symlink(realFile, symlinkFile);

    const registry = new FileWriteLockRegistry();

    // 1) 通过原路径与符号链接并发竞争同一物理文件，必须严格串行不交错
    const timeline: string[] = [];
    const task1 = registry.withLock(realFile, async () => {
      timeline.push("enter-real");
      await new Promise((resolve) => setTimeout(resolve, 25));
      timeline.push("exit-real");
      return 1;
    });
    const task2 = registry.withLock(symlinkFile, async () => {
      timeline.push("enter-link");
      await new Promise((resolve) => setTimeout(resolve, 10));
      timeline.push("exit-link");
      return 2;
    });
    const [r1, r2] = await Promise.all([task1, task2]);
    assert.deepEqual([r1, r2], [1, 2]);
    assert.deepEqual(timeline, ["enter-real", "exit-real", "enter-link", "exit-link"]);

    // 2) 异常后自动释放锁，后续调用不会卡死
    await assert.rejects(
      () =>
        registry.withLock(realFile, async () => {
          throw new Error("boom");
        }),
      /boom/,
    );
    const afterErr = await registry.withLock(symlinkFile, async () => "recovered");
    assert.equal(afterErr, "recovered");

    // 3) 多路径反向传参去重排序防死锁
    const multiEvents: string[] = [];
    await Promise.all([
      registry.withLocks([realFile, otherFile, symlinkFile], async () => {
        multiEvents.push("m1-start");
        await new Promise((resolve) => setTimeout(resolve, 15));
        multiEvents.push("m1-end");
      }),
      registry.withLocks([otherFile, symlinkFile], async () => {
        multiEvents.push("m2-start");
        await new Promise((resolve) => setTimeout(resolve, 10));
        multiEvents.push("m2-end");
      }),
    ]);
    assert.deepEqual(multiEvents, ["m1-start", "m1-end", "m2-start", "m2-end"]);

    // 4) 尚未存在的文件通过祖先 realpath 也能正常加锁
    const createdVal = await registry.withLock(nonExistentFile, async () => "ok-missing");
    assert.equal(createdVal, "ok-missing");
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
