#!/usr/bin/env node
/**
 * 公开仓零内网词门禁脚本：
 * 扫描指定目录内所有文本源码、测试、契约与配置，拦截内网业务品牌/域名词并输出精确 `file:line`。
 *
 * 用法：
 *   node scripts/check-zero-intranet.mjs --paths contracts,scripts,paseo-yuguang [--root <dir>]
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, "..");

// Base64 编码存储黑名单词表，避免门禁脚本自身源码包含原始内网敏感字样。
const DEFAULT_FORBIDDEN_TERMS_B64 = [
  "bWVsb3M=",
  "ZGNoYXQ=",
  "c21hcnRzcGFjZQ==",
  "eGlhb2p1a2VqaQ==",
];

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  ".scratch",
  "coverage",
  ".next",
]);

const IGNORED_FILES = new Set([
  "package-lock.json",
]);

// 精确豁免合法 API / 模型标识符（Base64 编码避免门禁脚本自身源码触发误命中），同行其余内容仍严格扫描。
const ALLOWED_IDENTIFIERS_B64 = [
  "YWRkQ2hhdEZvb3Rlckl0ZW0=",
  "c2hvdWxkU2hvd1Bpbm5lZENoYXRTZWN0aW9u",
];

const ALLOWED_IDENTIFIERS = ALLOWED_IDENTIFIERS_B64.map(
  (b64) => new RegExp(`\\b${escapeRegex(Buffer.from(b64, "base64").toString("utf8"))}\\b`, "g"),
);

function stripAllowedIdentifiers(line) {
  let out = line;
  for (const pattern of ALLOWED_IDENTIFIERS) {
    out = out.replace(pattern, " ");
  }
  return out;
}

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".zip",
  ".gz",
  ".tar",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".mp4",
  ".mov",
  ".sqlite",
  ".db",
]);

export function getDefaultForbiddenTerms() {
  return DEFAULT_FORBIDDEN_TERMS_B64.map((b64) => Buffer.from(b64, "base64").toString("utf8"));
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildTermMatchers(terms) {
  return terms.map((term) => ({
    term,
    regex: new RegExp(escapeRegex(term), "i"),
  }));
}

async function collectFiles(targetPath, out) {
  const st = await fs.lstat(targetPath);
  if (st.isSymbolicLink()) return;
  if (st.isFile()) {
    if (IGNORED_FILES.has(path.basename(targetPath))) return;
    const ext = path.extname(targetPath).toLowerCase();
    if (!BINARY_EXTENSIONS.has(ext)) {
      out.push(targetPath);
    }
    return;
  }
  if (!st.isDirectory()) return;

  const entries = await fs.readdir(targetPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
    await collectFiles(path.join(targetPath, entry.name), out);
  }
}

export async function runZeroIntranetCheck({
  paths,
  rootDir = DEFAULT_ROOT,
  terms = getDefaultForbiddenTerms(),
}) {
  const matchers = buildTermMatchers(terms);
  const files = [];

  for (const rawRel of paths) {
    const trimmed = rawRel.trim();
    if (!trimmed) continue;
    const abs = path.resolve(rootDir, trimmed);
    await collectFiles(abs, files);
  }

  const hits = [];
  for (const fileAbs of files) {
    const rawBuffer = await fs.readFile(fileAbs);
    // 跳过含 NUL 字节的二进制文件
    if (rawBuffer.includes(0)) continue;

    const text = rawBuffer.toString("utf8");
    const lines = text.split(/\r?\n/);
    const relPath = path.relative(rootDir, fileAbs).replace(/\\/g, "/");

    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      const scannable = stripAllowedIdentifiers(line);
      for (const matcher of matchers) {
        if (matcher.regex.test(scannable)) {
          hits.push({
            file: relPath,
            line: idx + 1,
            term: matcher.term,
            snippet: line.trim().slice(0, 160),
          });
        }
      }
    }
  }

  return {
    ok: hits.length === 0,
    scannedFileCount: files.length,
    hits,
  };
}

function parseCliArgs(argv) {
  let pathsArg =
    "contracts,scripts,paseo-yuguang,paseo-multi-repo,session-dock,paseo-control-center,context-handoff,auto-retry,session-fresh";
  let rootDir = DEFAULT_ROOT;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--paths") {
      const val = argv[i + 1];
      if (!val) throw new Error("--paths requires a comma-separated list of directories");
      pathsArg = val;
      i += 1;
    } else if (arg === "--root") {
      const val = argv[i + 1];
      if (!val) throw new Error("--root requires a directory path");
      rootDir = path.resolve(val);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const paths = pathsArg
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (paths.length === 0) {
    throw new Error("--paths must include at least one directory");
  }
  return { paths, rootDir };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const result = await runZeroIntranetCheck(opts);
    if (!result.ok) {
      console.error(`[check-zero-intranet] FAIL: found ${result.hits.length} forbidden intranet reference(s):`);
      for (const hit of result.hits) {
        console.error(`  ${hit.file}:${hit.line} [${hit.term}] ${hit.snippet}`);
      }
      process.exit(1);
    }
    console.log(
      `[check-zero-intranet] OK: scanned ${result.scannedFileCount} file(s) in [${opts.paths.join(", ")}] with 0 hits.`,
    );
  } catch (err) {
    console.error(`[check-zero-intranet] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
}
