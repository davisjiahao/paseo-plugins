import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  REDACTED_PLACEHOLDER,
  redactSecrets,
  sanitizeLocalPaths,
  sanitizePublicText,
} from "../shared/redact-secrets.ts";

describe("redact-secrets (S1 / S7 / S10)", () => {
  it("S1: redacts quoted JSON, escaped JSON, whole quoted headers, custom schemes, and already-split old Authorization values idempotently", () => {
    const basicToken = "dXNlcjpzZWNyZXRwYXNz";
    const cases: Array<{ input: string; leaked: string[]; expected?: string; mustKeep?: string[] }> = [
      {
        input: JSON.stringify({ Authorization: `Basic ${basicToken}`, ProxyAuthorization: "ok", note: "普通文本" }),
        leaked: [basicToken],
        expected: JSON.stringify({ Authorization: `Basic ${REDACTED_PLACEHOLDER}`, ProxyAuthorization: "ok", note: "普通文本" }),
      },
      {
        input: JSON.stringify({ Authorization: `[REDACTED] ${basicToken}`, note: "普通文本" }),
        leaked: [basicToken],
        expected: JSON.stringify({ Authorization: REDACTED_PLACEHOLDER, note: "普通文本" }),
      },
      {
        input: `'Authorization': '[REDACTED] ${basicToken}', 'note': 'keep'`,
        leaked: [basicToken],
        expected: `'Authorization': '${REDACTED_PLACEHOLDER}', 'note': 'keep'`,
      },
      {
        input: JSON.stringify({ payload: JSON.stringify({ Authorization: `Basic ${basicToken}`, note: "keep" }) }),
        leaked: [basicToken],
        mustKeep: ['\\"note\\":\\"keep\\"'],
      },
      {
        input: JSON.stringify({ payload: JSON.stringify({ Authorization: `[REDACTED] ${basicToken}`, note: "keep" }) }),
        leaked: [basicToken],
        mustKeep: ['\\"note\\":\\"keep\\"'],
      },
      {
        input: JSON.stringify({
          Authorization: "AWS4-HMAC-SHA256 Credential=AKIA_JSON/20261226/cn/s3/aws4_request, SignedHeaders=host, Signature=json_sig_999",
          CustomAuth: "ok",
        }),
        leaked: ["AKIA_JSON", "json_sig_999"],
        expected: JSON.stringify({ Authorization: `AWS4-HMAC-SHA256 ${REDACTED_PLACEHOLDER}`, CustomAuth: "ok" }),
      },
      {
        input: JSON.stringify({ Authorization: "[REDACTED] Credential=AKIA_SPLIT/20261226/cn/s3, Signature=split_sig_888", note: "keep" }),
        leaked: ["AKIA_SPLIT", "split_sig_888"],
        expected: JSON.stringify({ Authorization: REDACTED_PLACEHOLDER, note: "keep" }),
      },
      {
        input: JSON.stringify({ Authorization: "CustomScheme cust_secret_999", note: "keep" }),
        leaked: ["cust_secret_999", "CustomScheme"],
        expected: JSON.stringify({ Authorization: REDACTED_PLACEHOLDER, note: "keep" }),
      },
      {
        input: JSON.stringify({ Authorization: "[REDACTED] cust_secret_999", note: "keep" }),
        leaked: ["cust_secret_999"],
        expected: JSON.stringify({ Authorization: REDACTED_PLACEHOLDER, note: "keep" }),
      },
      {
        input: `curl -H "Authorization: Digest username=\\"u\\", response=\\"deadbeef\\"" -H 'Authorization: Token tok_abc_123'`,
        leaked: ["deadbeef", "tok_abc_123"],
        mustKeep: ["curl -H", `Authorization: Digest ${REDACTED_PLACEHOLDER}`, `Authorization: Token ${REDACTED_PLACEHOLDER}`],
      },
      {
        input: `Authorization: [REDACTED] ${basicToken} 请排查`,
        leaked: [basicToken],
        expected: `Authorization: ${REDACTED_PLACEHOLDER} 请排查`,
      },
      {
        input: "Authorization: [REDACTED] Credential=AKIA_UQ/2026/s3, SignedHeaders=host;x-amz-date, Signature=uq_sig_000",
        leaked: ["AKIA_UQ", "uq_sig_000"],
        expected: `Authorization: ${REDACTED_PLACEHOLDER}`,
      },
      {
        input: "Authorization: [REDACTED] tok_part_one tok_part_two",
        leaked: ["tok_part_one", "tok_part_two"],
        expected: `Authorization: ${REDACTED_PLACEHOLDER}`,
      },
      {
        input: `{"Authorization": "Basic ${basicToken}", "note": "Basic auth failed"`,
        leaked: [basicToken],
        mustKeep: [`"Authorization": "Basic ${REDACTED_PLACEHOLDER}"`, `"note": "Basic auth failed"`],
      },
      {
        input: `{"Authorization": "[REDACTED] ${basicToken}`,
        leaked: [basicToken],
        expected: `{"Authorization": "${REDACTED_PLACEHOLDER}`,
      },
      {
        input: `{"Authorization": "[REDACTED]"} 普通说明`,
        leaked: [],
        expected: `{"Authorization": "${REDACTED_PLACEHOLDER}"} 普通说明`,
      },
      {
        input: `Authorization: [REDACTED], note=ok`,
        leaked: [],
        expected: `Authorization: ${REDACTED_PLACEHOLDER}, note=ok`,
      },
      {
        input: `Authorization: [REDACTED] Cookie: sid=secret_cookie_123`,
        leaked: ["secret_cookie_123"],
        expected: `Authorization: ${REDACTED_PLACEHOLDER} Cookie: ${REDACTED_PLACEHOLDER}`,
      },
      {
        input: `Authorization: Basic ${REDACTED_PLACEHOLDER}, "note": "Basic auth failed"`,
        leaked: [],
        expected: `Authorization: Basic ${REDACTED_PLACEHOLDER}, "note": "Basic auth failed"`,
      },
      {
        input: "Authorization: Negotiate neg_secret_token_123",
        leaked: ["neg_secret_token_123"],
        expected: `Authorization: Negotiate ${REDACTED_PLACEHOLDER}`,
      },
      {
        input: "Authorization: bare_raw_secret_789",
        leaked: ["bare_raw_secret_789"],
        expected: `Authorization: ${REDACTED_PLACEHOLDER}`,
      },
      {
        input: `{"Authorization": "short"}`,
        leaked: ["short"],
        expected: `{"Authorization": "${REDACTED_PLACEHOLDER}"}`,
      },
      {
        input: "Authorization: Basic auth",
        leaked: [" auth"],
        expected: `Authorization: Basic ${REDACTED_PLACEHOLDER}`,
      },
    ];

    for (const c of cases) {
      const once = redactSecrets(c.input);
      const twice = redactSecrets(once);
      const pub = sanitizePublicText(c.input, 400);
      for (const secret of c.leaked) {
        assert.equal(once.includes(secret), false, `once leaked ${secret} in ${once}`);
        assert.equal(pub.includes(secret), false, `public leaked ${secret} in ${pub}`);
      }
      if (c.expected !== undefined) {
        assert.equal(once, c.expected);
      }
      for (const keep of c.mustKeep ?? []) {
        assert.ok(once.includes(keep), `expected to keep ${keep} in ${once}`);
      }
      assert.equal(twice, once, `not idempotent for ${c.input}`);
    }
  });

  it("S7: preserves ordinary English auth diagnostics while still redacting real standalone Basic/Bearer credentials", () => {
    const ordinaryPhrases = [
      "Basic auth failed",
      "Basic Auth failed",
      "Basic authentication required",
      "Basic auth-check failed",
      "Basic AuthConfig error",
      'WWW-Authenticate: Basic realm="Test Realm"',
      "WWW-Authenticate: Basic realm=example",
      "Bearer token missing",
      "Bearer auth failed",
      "Bearer header required",
      "Bearer read-only mode",
      "Authorization header is missing",
      "Authorization failed with 401",
      "普通中文说明 __MS_SEG_SAFE_0__ 原样保留",
    ];
    for (const phrase of ordinaryPhrases) {
      assert.equal(redactSecrets(phrase), phrase);
      assert.equal(sanitizePublicText(phrase, 200), phrase);
    }

    const realCredentials = [
      { input: "Basic dXNlcjpzZWNyZXRwYXNz", leaked: "dXNlcjpzZWNyZXRwYXNz", expected: "Basic [REDACTED]" },
      { input: "Basic dXNlcjpwYXNzMTIzNA==", leaked: "dXNlcjpwYXNzMTIzNA==", expected: "Basic [REDACTED]" },
      { input: "Basic dXNlcjpwYXNzMTI=", leaked: "dXNlcjpwYXNzMTI=", expected: "Basic [REDACTED]" },
      { input: "Basic Zm9vOmJhcg==", leaked: "Zm9vOmJhcg==", expected: "Basic [REDACTED]" },
      { input: "Bearer QA_FAKE_TOKEN_001", leaked: "QA_FAKE_TOKEN_001", expected: "Bearer [REDACTED]" },
      { input: "Bearer top_secret_xyz", leaked: "top_secret_xyz", expected: "Bearer [REDACTED]" },
      { input: "Bearer tokensecret123", leaked: "tokensecret123", expected: "Bearer [REDACTED]" },
      { input: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig", leaked: "eyJhbGciOiJIUzI1NiJ9", expected: "Bearer [REDACTED]" },
      { input: "Bearer aB1c", leaked: "aB1c", expected: "Bearer [REDACTED]" },
    ];
    for (const item of realCredentials) {
      const out = redactSecrets(item.input);
      assert.equal(out.includes(item.leaked), false, `leaked ${item.leaked} in ${out} (input: ${item.input})`);
      assert.equal(out, item.expected);
      assert.equal(redactSecrets(out), out);
    }
  });

  it("S10: strips both /var/folders/... and /private/var/... macOS temp paths without harming relative text", () => {
    const varFolders = "log at /var/folders/ab/cd1234/T/synth.log done";
    const privateVar = "log at /private/var/folders/ab/cd1234/T/synth.log done";
    const relativeText = "docs refer to var/folders naming and /var/log/app.log";

    assert.equal(sanitizeLocalPaths(varFolders), "log at [LOCAL_PATH] done");
    assert.equal(sanitizePublicText(varFolders, 200), "log at [LOCAL_PATH] done");
    assert.equal(sanitizeLocalPaths(privateVar), "log at [LOCAL_PATH] done");
    assert.equal(sanitizePublicText(privateVar, 200), "log at [LOCAL_PATH] done");
    assert.equal(sanitizeLocalPaths(relativeText), relativeText);
  });
});
