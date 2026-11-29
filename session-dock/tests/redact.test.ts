import assert from "node:assert/strict";
import test from "node:test";
// 原因：在 T1 TDD RED 阶段导入脱敏增强函数；业务背景：验证裸 token= 脱敏、未核验 SHA 清洗与 8KB 输入截断；影响范围：redact 单测。
import { redactSecrets, sanitizeSummaryInput, stripUnverifiedCommitSha } from "../server/redact";

test("TC-SD001-07: redactSecrets 覆盖 sk-/Bearer/裸 token=/password=/Cookie/私钥", () => {
  const raw = [
    "OPENAI_API_KEY=sk-proj-abcdef1234567890abcd",
    "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
    "npm test -- --token=my_secret_9876",
    "token: bare_token_val_1234",
    "password=superSecretPassword1",
    "Cookie: session=xyz987654321",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----",
  ].join("\n");

  const redacted = redactSecrets(raw);
  assert.equal(redacted.includes("sk-proj-abcdef1234567890abcd"), false);
  assert.equal(redacted.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"), false);
  assert.equal(redacted.includes("my_secret_9876"), false);
  assert.equal(redacted.includes("bare_token_val_1234"), false);
  assert.equal(redacted.includes("superSecretPassword1"), false);
  assert.equal(redacted.includes("xyz987654321"), false);
  assert.equal(redacted.includes("MIIEpAIBAAKCAQEA"), false);
  assert.ok(redacted.includes("[REDACTED]"));
  assert.ok(redacted.includes("[REDACTED_PRIVATE_KEY]"));

  // 原因：验证普通计数字段如 tokens: 500 不会被裸 token= 正则误伤；业务背景：避免破坏正常 token 统计展示；影响范围：GENERIC_SECRET_KV_RE。
  assert.equal(redactSecrets("used tokens: 500, token=secret9999"), "used tokens: 500, token=[REDACTED]");
});

test("TC-SD001-06: stripUnverifiedCommitSha 清洗自由文本未经核验的 commit SHA 且不误伤语义版本号", () => {
  const dirty =
    "已完成修复（基于 commit 9f8e7d6c5b4a 已核验），版本 v1.2.3 耗时 1796000000000ms，详见 SHA: e4a2778926267fb76eadd60f91e016f0c1382f4d";
  const cleaned = stripUnverifiedCommitSha(dirty);
  assert.equal(cleaned.includes("9f8e7d6c5b4a"), false, "12位十六进制 SHA 应被清洗");
  assert.equal(cleaned.includes("e4a2778926267fb76eadd60f91e016f0c1382f4d"), false, "40位 SHA 应被清洗");
  assert.ok(cleaned.includes("v1.2.3"), "语义版本号不应被误杀");
  assert.ok(cleaned.includes("1796000000000ms"), "纯十进制时间戳不应被误杀");
});

test("TC-SD001-07: sanitizeSummaryInput 先全链路脱敏再按 8192 UTF-8 字节安全截断", () => {
  const longText = `token=leak_999 ${"中文日志".repeat(2500)} Bearer secretTokenValue999`;
  const sanitized = sanitizeSummaryInput(longText, 8192);
  assert.equal(sanitized.includes("leak_999"), false);
  assert.equal(sanitized.includes("secretTokenValue999"), false);
  assert.ok(Buffer.byteLength(sanitized, "utf8") <= 8192, "输出字节数必须 <= 8192");
});

test("CR P1-04: redactSecrets 覆盖含空格引号凭据，stripUnverifiedCommitSha 清洗 Markdown 反引号短 SHA", () => {
  // 原因：验证含空格引号凭据与裸 token= 均被完整脱敏；业务背景：防止带空格 token 引号只脱半截；影响范围：redactSecrets。
  const quoted = 'export cmd="run" token="abc def" password=\'my secret 42\' token=bare_val_99';
  const redacted = redactSecrets(quoted);
  assert.equal(redacted.includes("abc def"), false);
  assert.equal(redacted.includes("my secret 42"), false);
  assert.equal(redacted.includes("bare_val_99"), false);
  assert.ok(redacted.includes('token="[REDACTED]"'));
  assert.ok(redacted.includes("password='[REDACTED]'"));

  // 原因：验证 Markdown 反引号包裹的 7-40 位短 SHA（如 commit `e4a2778` 及孤立 `a1b2c3d`）均被清洗且不误伤 `v1.2.3`；业务背景：P1-04 DTO 清洗防绕过；影响范围：stripUnverifiedCommitSha。
  const shaText = "已核对 commit `e4a2778` 与提交 `a1b2c3d`，版本 `v1.2.3` 保持不变";
  const cleaned = stripUnverifiedCommitSha(shaText);
  assert.equal(cleaned.includes("e4a2778"), false);
  assert.equal(cleaned.includes("a1b2c3d"), false);
  assert.ok(cleaned.includes("`v1.2.3`"));

  // 原因：验证 pwd="mock abc" 与含转义引号 password="a\"b secret" / password='x\'y secret' 均完整脱敏且不漏后半段明文；业务背景：闭合 P1-04；影响范围：redactSecrets。
  const escaped = 'pwd="mock abc" password="a\\"b secret" password=\'x\\\'y secret\' done';
  const escapedRedacted = redactSecrets(escaped);
  assert.equal(escapedRedacted.includes("mock abc"), false);
  assert.equal(escapedRedacted.includes("secret"), false);
  assert.ok(escapedRedacted.includes('pwd="[REDACTED]"'));
  assert.ok(escapedRedacted.includes('password="[REDACTED]"'));
  assert.ok(escapedRedacted.includes("password='[REDACTED]'"));
});
