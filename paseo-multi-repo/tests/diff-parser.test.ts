import assert from "node:assert/strict";
import test from "node:test";
import { parseUnifiedDiff } from "../server/diff-parser";

test("diff-parser: 多 Hunk 行号递增与 Split zip 配对正确", () => {
  const raw = [
    "diff --git a/src/app.ts b/src/app.ts",
    "index 1111111..2222222 100644",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -10,5 +10,6 @@ function greet() {",
    " const a = 1;",
    "-const b = 2;",
    "-const c = 3;",
    "+const b = 20;",
    "+const c = 30;",
    "+const d = 40;",
    " return a;",
    "@@ -30,2 +31,1 @@ function bye() {",
    "-console.log('old');",
    " return true;",
    "",
  ].join("\n");

  const parsed = parseUnifiedDiff(raw);
  assert.equal(parsed.isBinary, false);
  assert.equal(parsed.truncated, false);
  assert.equal(parsed.diffHash.length, 16);
  assert.equal(parsed.hunks.length, 2);

  const h1 = parsed.hunks[0]!;
  assert.equal(h1.oldStart, 10);
  assert.equal(h1.newStart, 10);
  assert.deepEqual(
    h1.lines.map((l) => [l.kind, l.oldLineNumber, l.newLineNumber, l.content]),
    [
      ["context", 10, 10, "const a = 1;"],
      ["remove", 11, null, "const b = 2;"],
      ["remove", 12, null, "const c = 3;"],
      ["add", null, 11, "const b = 20;"],
      ["add", null, 12, "const c = 30;"],
      ["add", null, 13, "const d = 40;"],
      ["context", 13, 14, "return a;"],
    ],
  );

  // Split 配对：2 删除 + 3 新增应产生 3 行对齐，第 3 行旧侧补 null
  assert.equal(h1.split.length, 5);
  assert.deepEqual(h1.split[0], {
    old: { lineNumber: 10, kind: "context", content: "const a = 1;" },
    new: { lineNumber: 10, kind: "context", content: "const a = 1;" },
  });
  assert.deepEqual(h1.split[1], {
    old: { lineNumber: 11, kind: "remove", content: "const b = 2;" },
    new: { lineNumber: 11, kind: "add", content: "const b = 20;" },
  });
  assert.deepEqual(h1.split[2], {
    old: { lineNumber: 12, kind: "remove", content: "const c = 3;" },
    new: { lineNumber: 12, kind: "add", content: "const c = 30;" },
  });
  assert.deepEqual(h1.split[3], {
    old: null,
    new: { lineNumber: 13, kind: "add", content: "const d = 40;" },
  });
  assert.deepEqual(h1.split[4], {
    old: { lineNumber: 13, kind: "context", content: "return a;" },
    new: { lineNumber: 14, kind: "context", content: "return a;" },
  });

  const h2 = parsed.hunks[1]!;
  assert.equal(h2.split.length, 2);
  assert.deepEqual(h2.split[0], {
    old: { lineNumber: 30, kind: "remove", content: "console.log('old');" },
    new: null,
  });
});

test("diff-parser: 处理 \\ No newline at end of file 不破坏行号与配对", () => {
  const raw = [
    "diff --git a/a.txt b/a.txt",
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -1,2 +1,2 @@",
    " line1",
    "-old last",
    "\\ No newline at end of file",
    "+new last",
    "\\ No newline at end of file",
  ].join("\n");

  const parsed = parseUnifiedDiff(raw);
  assert.equal(parsed.hunks.length, 1);
  const hunk = parsed.hunks[0]!;
  assert.equal(hunk.lines.length, 3);
  assert.equal(hunk.split.length, 2);
  assert.deepEqual(hunk.split[1], {
    old: { lineNumber: 2, kind: "remove", content: "old last" },
    new: { lineNumber: 2, kind: "add", content: "new last" },
  });
});

test("diff-parser: Binary 识别、超 maxLines 截断与 diffHash 稳定性", () => {
  const binaryRaw = [
    "diff --git a/logo.png b/logo.png",
    "index 0000000..1234567 100644",
    "Binary files /dev/null and b/logo.png differ",
  ].join("\n");
  const binRes = parseUnifiedDiff(binaryRaw);
  assert.equal(binRes.isBinary, true);
  assert.equal(binRes.hunks.length, 0);
  assert.equal(binRes.diffHash.length, 16);

  const gitBinPatch = parseUnifiedDiff("diff --git a/a.bin b/a.bin\nGIT binary patch\nliteral 4\n");
  assert.equal(gitBinPatch.isBinary, true);

  // 确保正文含相同字面量不会被误判为 binary
  const nonBinText = [
    "diff --git a/doc.md b/doc.md",
    "--- a/doc.md",
    "+++ b/doc.md",
    "@@ -1,1 +1,1 @@",
    "-Binary files a and b differ",
    "+normal text",
  ].join("\n");
  assert.equal(parseUnifiedDiff(nonBinText).isBinary, false);

  // maxLines 截断与 diffHash 稳定性
  const bigLines = [
    "diff --git a/big.txt b/big.txt",
    "--- a/big.txt",
    "+++ b/big.txt",
    "@@ -1,0 +1,20 @@",
    ...Array.from({ length: 20 }, (_, idx) => `+line-${idx + 1}`),
  ];
  const bigRaw = bigLines.join("\n");
  const truncRes = parseUnifiedDiff(bigRaw, 10);
  assert.equal(truncRes.truncated, true);
  assert.equal(truncRes.totalLines, 24);
  assert.equal(truncRes.hunks[0]?.lines.length, 6);
  assert.equal(truncRes.diffHash, parseUnifiedDiff(bigRaw, 10).diffHash);
  assert.notEqual(truncRes.diffHash, parseUnifiedDiff(bigRaw + "\n+extra", 10).diffHash);

  // S7: 字节截断与 NUL 字节二进制短路
  const byteTruncRes = parseUnifiedDiff(
    "diff --git a/single.txt b/single.txt\n--- a/single.txt\n+++ b/single.txt\n@@ -1,0 +1,1 @@\n+hello\n",
    1500,
    { truncatedByBytes: true },
  );
  assert.equal(byteTruncRes.truncated, true);
  assert.equal(byteTruncRes.isBinary, false);

  const nulBinRes = parseUnifiedDiff("anything", 1500, { hasNullByte: true });
  assert.equal(nulBinRes.isBinary, true);
  assert.equal(nulBinRes.hunks.length, 0);
});
