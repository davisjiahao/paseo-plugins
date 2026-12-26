import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  REDACTED_PLACEHOLDER,
  redactSecrets,
  sanitizeLocalPaths,
  sanitizePublicText,
} from "../shared/redact-secrets";

describe("shared/redact-secrets (S1 / S7 / S10)", () => {
  it("S1: redacts quoted JSON and already-split old Authorization values without leaking secrets or corrupting neighbors", () => {
    const splitJson = JSON.stringify({
      Authorization: "[REDACTED] dXNlcjpzZWNyZXRwYXNz",
      note: "Basic auth failed",
    });
    const rawJson = JSON.stringify({
      Authorization: "Basic dXNlcjpzZWNyZXRwYXNz",
      ProxyAuthorization: "ok",
    });
    const customSplit = "Authorization: [REDACTED] Credential=AKIA_TEST/2026/s3, Signature=sig_test_1";
    const unquotedSplit = "Authorization: [REDACTED] dXNlcjpzZWNyZXRwYXNz 请排查";

    assert.equal(
      sanitizePublicText(splitJson, 200),
      JSON.stringify({ Authorization: REDACTED_PLACEHOLDER, note: "Basic auth failed" }),
    );
    assert.equal(
      redactSecrets(rawJson),
      JSON.stringify({ Authorization: `Basic ${REDACTED_PLACEHOLDER}`, ProxyAuthorization: "ok" }),
    );
    assert.equal(redactSecrets(customSplit), `Authorization: ${REDACTED_PLACEHOLDER}`);
    assert.equal(redactSecrets(unquotedSplit), `Authorization: ${REDACTED_PLACEHOLDER} 请排查`);
    assert.equal(redactSecrets(redactSecrets(splitJson)), redactSecrets(splitJson));
  });

  it("S7: keeps ordinary English diagnostics intact and still redacts real credentials", () => {
    for (const phrase of [
      "Basic auth failed",
      "Basic authentication required",
      "Bearer token missing",
      'WWW-Authenticate: Basic realm="MRA Test"',
    ]) {
      assert.equal(redactSecrets(phrase), phrase);
    }
    assert.equal(redactSecrets("Basic dXNlcjpzZWNyZXRwYXNz"), "Basic [REDACTED]");
    assert.equal(redactSecrets("Bearer QA_FAKE_TOKEN_001"), "Bearer [REDACTED]");
  });

  it("S10: strips /var/folders/... and /private/var/... paths in sanitizeLocalPaths and sanitizePublicText", () => {
    assert.equal(
      sanitizeLocalPaths("tmp=/var/folders/11/22/T/a.json priv=/private/var/folders/11/22/T/b.json"),
      "tmp=[LOCAL_PATH] priv=[LOCAL_PATH]",
    );
    assert.equal(
      sanitizePublicText("err at /var/folders/11/22/T/a.json", 200),
      "err at [LOCAL_PATH]",
    );
  });
});
