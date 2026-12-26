import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runSyncSharedUtils } from "./sync-shared-utils.mjs";
import { getDefaultForbiddenTerms, runZeroIntranetCheck } from "./check-zero-intranet.mjs";

describe("scripts/sync-shared-utils.mjs & check-zero-intranet.mjs", () => {
  it("detects missing/drifted copies on --check and restores exact SHA256 match on --sync", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-sync-test-"));
    try {
      const srcDir = path.join(tmpRoot, "contracts", "shared-utils");
      const dstDir = path.join(tmpRoot, "sample-plugin", "shared");
      await fs.mkdir(srcDir, { recursive: true });
      await fs.mkdir(dstDir, { recursive: true });

      const srcFile = path.join(srcDir, "helper.ts");
      await fs.writeFile(srcFile, "export const VALUE = 42;\n", "utf8");

      const manifestPath = path.join(tmpRoot, "contracts", "sync-manifest.json");
      await fs.writeFile(
        manifestPath,
        JSON.stringify(
          {
            version: 1,
            entries: [
              {
                source: "contracts/shared-utils/helper.ts",
                targets: ["sample-plugin/shared/helper.ts"],
              },
            ],
          },
          null,
          2,
        ),
        "utf8",
      );

      // 1. Missing target -> --check fails
      const checkMissing = await runSyncSharedUtils({
        mode: "check",
        rootDir: tmpRoot,
        manifestPath,
      });
      assert.equal(checkMissing.ok, false);
      assert.equal(checkMissing.drifted.length, 1);
      assert.equal(checkMissing.drifted[0].status, "missing");

      // 2. --sync creates exact copy with read-only generated header
      const syncRes = await runSyncSharedUtils({
        mode: "sync",
        rootDir: tmpRoot,
        manifestPath,
      });
      assert.equal(syncRes.ok, true);
      assert.equal(syncRes.synced.length, 1);

      const syncedContent = await fs.readFile(path.join(dstDir, "helper.ts"), "utf8");
      assert.equal(syncedContent.includes("@generated-sync-copy"), true);
      assert.equal(syncedContent.includes("export const VALUE = 42;"), true);

      // 3. --check passes immediately after --sync
      const checkOk = await runSyncSharedUtils({
        mode: "check",
        rootDir: tmpRoot,
        manifestPath,
      });
      assert.equal(checkOk.ok, true);
      assert.equal(checkOk.drifted.length, 0);

      // 4. Manual tamper causes drift -> --check catches it
      await fs.writeFile(path.join(dstDir, "helper.ts"), `${syncedContent}// tampered\n`, "utf8");
      const checkDrifted = await runSyncSharedUtils({
        mode: "check",
        rootDir: tmpRoot,
        manifestPath,
      });
      assert.equal(checkDrifted.ok, false);
      assert.equal(checkDrifted.drifted.length, 1);
      assert.equal(checkDrifted.drifted[0].status, "drifted");

      // 5. --sync restores exact match and --check passes again
      await runSyncSharedUtils({
        mode: "sync",
        rootDir: tmpRoot,
        manifestPath,
      });
      const checkRestored = await runSyncSharedUtils({
        mode: "check",
        rootDir: tmpRoot,
        manifestPath,
      });
      assert.equal(checkRestored.ok, true);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("detects forbidden intranet terms with exact file:line and passes clean directories", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-zero-intranet-test-"));
    try {
      const cleanDir = path.join(tmpRoot, "clean-pkg");
      const dirtyDir = path.join(tmpRoot, "dirty-pkg");
      await fs.mkdir(cleanDir, { recursive: true });
      await fs.mkdir(dirtyDir, { recursive: true });

      await fs.writeFile(
        path.join(cleanDir, "index.ts"),
        "export const source = 'generic-provider';\n",
        "utf8",
      );

      const terms = getDefaultForbiddenTerms();
      assert.equal(terms.length, 4);
      await fs.writeFile(
        path.join(dirtyDir, "leak.ts"),
        `const ok = 1;\nconst bad = "${terms[0]}-hub";\nconst host = "api.${terms[3]}.com";\n`,
        "utf8",
      );

      const cleanRes = await runZeroIntranetCheck({
        paths: ["clean-pkg"],
        rootDir: tmpRoot,
      });
      assert.equal(cleanRes.ok, true);
      assert.equal(cleanRes.hits.length, 0);

      const dirtyRes = await runZeroIntranetCheck({
        paths: ["dirty-pkg"],
        rootDir: tmpRoot,
      });
      assert.equal(dirtyRes.ok, false);
      assert.equal(dirtyRes.hits.length, 2);
      assert.equal(dirtyRes.hits[0].file, "dirty-pkg/leak.ts");
      assert.equal(dirtyRes.hits[0].line, 2);
      assert.equal(dirtyRes.hits[1].file, "dirty-pkg/leak.ts");
      assert.equal(dirtyRes.hits[1].line, 3);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("ignores package-lock.json, exempts exact addChatFooterItem, and still catches real intranet terms", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-zero-intranet-edge-"));
    try {
      const pkgDir = path.join(tmpRoot, "edge-pkg");
      await fs.mkdir(pkgDir, { recursive: true });
      const terms = getDefaultForbiddenTerms();
      const issueTerm = terms[0];
      const chatTerm = terms[1];
      const domainTerm = terms[3];

      // ① package-lock.json 应被忽略，但 package.json 仍必须被扫描
      await fs.writeFile(
        path.join(pkgDir, "package-lock.json"),
        JSON.stringify({ resolved: `http://mirror.example.${domainTerm}.com/pkg.tgz` }),
        "utf8",
      );
      await fs.writeFile(
        path.join(pkgDir, "package.json"),
        JSON.stringify({ name: "edge-pkg", description: `clean ${chatTerm}` }),
        "utf8",
      );

      // ② addChatFooterItem 与 shouldShowPinnedChatSection 精确豁免，同行夹带真实内网词仍须拦截
      const sdkSafeFile = path.join(pkgDir, "sdk-safe.ts");
      await fs.writeFile(
        sdkSafeFile,
        "server.addChatFooterItem(() => null);\nconst visible = shouldShowPinnedChatSection(state);\n",
        "utf8",
      );

      const sdkSafeRes = await runZeroIntranetCheck({
        paths: ["edge-pkg/sdk-safe.ts"],
        rootDir: tmpRoot,
      });
      assert.equal(sdkSafeRes.ok, true);
      assert.equal(sdkSafeRes.hits.length, 0);

      const lockOnlyRes = await runZeroIntranetCheck({
        paths: ["edge-pkg/package-lock.json"],
        rootDir: tmpRoot,
      });
      assert.equal(lockOnlyRes.ok, true);
      assert.equal(lockOnlyRes.scannedFileCount, 0);

      // ③ pending*Twin / chatTerm / issueTerm / 同行混写仍须精确拦截
      const capChat = chatTerm[0].toUpperCase() + chatTerm.slice(1);
      await fs.writeFile(
        path.join(pkgDir, "mixed.ts"),
        [
          `const pending${capChat}Twin = true;`,
          `const raw = "${chatTerm}";`,
          `const hub = "${issueTerm}-hub";`,
          `server.addChatFooterItem(() => "${chatTerm}");`,
        ].join("\n"),
        "utf8",
      );

      const dirRes = await runZeroIntranetCheck({
        paths: ["edge-pkg"],
        rootDir: tmpRoot,
      });
      assert.equal(dirRes.ok, false);
      assert.equal(
        dirRes.hits.some((h) => h.file.endsWith("package-lock.json")),
        false,
      );
      assert.equal(
        dirRes.hits.some((h) => h.file === "edge-pkg/package.json" && h.term === chatTerm),
        true,
      );
      assert.equal(
        dirRes.hits.some((h) => h.file === "edge-pkg/mixed.ts" && h.line === 1 && h.term === chatTerm),
        true,
      );
      assert.equal(
        dirRes.hits.some((h) => h.file === "edge-pkg/mixed.ts" && h.line === 2 && h.term === chatTerm),
        true,
      );
      assert.equal(
        dirRes.hits.some((h) => h.file === "edge-pkg/mixed.ts" && h.line === 3 && h.term === issueTerm),
        true,
      );
      assert.equal(
        dirRes.hits.some((h) => h.file === "edge-pkg/mixed.ts" && h.line === 4 && h.term === chatTerm),
        true,
      );
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
