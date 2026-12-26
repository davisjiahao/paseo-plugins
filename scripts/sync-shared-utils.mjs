#!/usr/bin/env node
/**
 * 零运行时共享微工具与薄契约同步/漂移校验脚本。
 *
 * 用法：
 *   node scripts/sync-shared-utils.mjs --check [--manifest <path>] [--root <dir>]
 *   node scripts/sync-shared-utils.mjs --sync  [--manifest <path>] [--root <dir>]
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, "..");
const DEFAULT_MANIFEST = path.join(DEFAULT_ROOT, "contracts", "sync-manifest.json");

export function buildGeneratedHeader(sourceRelPath) {
  return [
    `// @generated-sync-copy source=${sourceRelPath}`,
    "// DO NOT EDIT DIRECTLY — edit the source template and run: node scripts/sync-shared-utils.mjs --sync",
    "",
  ].join("\n");
}

export function sha256Hex(content) {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

function resolveInsideRoot(rootDir, relPath) {
  if (typeof relPath !== "string" || !relPath.trim() || path.isAbsolute(relPath)) {
    throw new Error(`Invalid relative manifest path: ${String(relPath)}`);
  }
  const abs = path.resolve(rootDir, relPath);
  const rel = path.relative(rootDir, abs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Manifest path escapes repository root: ${relPath}`);
  }
  return abs;
}

export async function runSyncSharedUtils({
  mode,
  rootDir = DEFAULT_ROOT,
  manifestPath = DEFAULT_MANIFEST,
}) {
  if (mode !== "check" && mode !== "sync") {
    throw new Error("Must specify --check or --sync");
  }

  const rawManifest = await fs.readFile(manifestPath, "utf8");
  const manifest = JSON.parse(rawManifest);
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.entries)) {
    throw new Error(`Invalid sync-manifest format at ${manifestPath}`);
  }

  const checked = [];
  const drifted = [];
  const synced = [];

  for (const entry of manifest.entries) {
    if (!entry || typeof entry.source !== "string" || !Array.isArray(entry.targets)) {
      throw new Error("Invalid entry in sync-manifest.json");
    }
    const sourceRel = entry.source.replace(/\\/g, "/");
    const sourceAbs = resolveInsideRoot(rootDir, sourceRel);
    const sourceText = await fs.readFile(sourceAbs, "utf8");
    const expectedText = `${buildGeneratedHeader(sourceRel)}${sourceText}`;
    const expectedSha = sha256Hex(expectedText);

    for (const target of entry.targets) {
      const targetRel = String(target).replace(/\\/g, "/");
      const targetAbs = resolveInsideRoot(rootDir, targetRel);
      checked.push({ source: sourceRel, target: targetRel, expectedSha });

      let actualText = null;
      try {
        actualText = await fs.readFile(targetAbs, "utf8");
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }

      const actualSha = actualText === null ? null : sha256Hex(actualText);
      if (actualSha === expectedSha) {
        continue;
      }

      if (mode === "check") {
        drifted.push({
          source: sourceRel,
          target: targetRel,
          status: actualSha === null ? "missing" : "drifted",
          expectedSha,
          actualSha,
        });
      } else {
        await fs.mkdir(path.dirname(targetAbs), { recursive: true });
        await fs.writeFile(targetAbs, expectedText, "utf8");
        synced.push({
          source: sourceRel,
          target: targetRel,
          sha256: expectedSha,
        });
      }
    }
  }

  return {
    ok: mode === "sync" ? true : drifted.length === 0,
    checkedCount: checked.length,
    drifted,
    synced,
  };
}

function parseCliArgs(argv) {
  let mode = null;
  let rootDir = DEFAULT_ROOT;
  let manifestPath = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      mode = "check";
    } else if (arg === "--sync") {
      mode = "sync";
    } else if (arg === "--root") {
      const val = argv[i + 1];
      if (!val) throw new Error("--root requires a directory path");
      rootDir = path.resolve(val);
      i += 1;
    } else if (arg === "--manifest") {
      const val = argv[i + 1];
      if (!val) throw new Error("--manifest requires a file path");
      manifestPath = path.resolve(val);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!mode) {
    throw new Error("Usage: node scripts/sync-shared-utils.mjs (--check | --sync) [--manifest <path>] [--root <dir>]");
  }
  return {
    mode,
    rootDir,
    manifestPath: manifestPath ?? path.join(rootDir, "contracts", "sync-manifest.json"),
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const result = await runSyncSharedUtils(opts);
    if (opts.mode === "check") {
      if (!result.ok) {
        console.error(`[sync-shared-utils] FAIL: ${result.drifted.length} drifted/missing synced file(s):`);
        for (const item of result.drifted) {
          console.error(
            `  - ${item.target} (${item.status}) <- ${item.source} [expected ${item.expectedSha.slice(0, 12)}, actual ${item.actualSha ? item.actualSha.slice(0, 12) : "missing"}]`,
          );
        }
        process.exit(1);
      }
      console.log(
        `[sync-shared-utils] OK: ${result.checkedCount} synced file(s) match SHA256 manifest.`,
      );
    } else {
      console.log(
        `[sync-shared-utils] SYNCED: updated ${result.synced.length} / ${result.checkedCount} target file(s).`,
      );
      for (const item of result.synced) {
        console.log(`  - ${item.target} <- ${item.source} (${item.sha256.slice(0, 12)})`);
      }
    }
  } catch (err) {
    console.error(`[sync-shared-utils] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
}
