#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { copyFile, cp, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const evidence = dirname(fileURLToPath(import.meta.url));
const plugin = join(evidence, "../../..");
const require = createRequire(join(plugin, "package.json"));
const { build } = require("esbuild");
const chromePath = process.env.QA_CHROME ?? "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
const runner = await realpath(process.env.QA_RUNNER_DIR ?? "/tmp/opencode/session-dock-e2e-runner");
const cli = join(runner, "node_modules/e2e/dist/cli/bin.js");
const sandbox = await mkdtemp(join(runner, "dock-polish-qa-"));
const profile = await mkdtemp(join(tmpdir(), "dock-polish-chrome-"));
const pinned = { "e2e": "0.25.0", "@e2e-dev/web": "0.17.0", "playwright-core": "1.65.1" };
let server;
let chrome;
let browserLog = "";
let httpPort;
let cdpPort;

async function verifyReleased(port, label) {
  const probe = createTcpServer();
  probe.listen(port, "127.0.0.1");
  await once(probe, "listening");
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  console.log(`${label} port ${port} released (bind verified)`);
}

try {
  for (const [name, version] of Object.entries(pinned)) {
    const actual = JSON.parse(await readFile(join(runner, `node_modules/${name}/package.json`))).version;
    if (actual !== version) throw new Error(`${name} ${actual}; expected ${version}`);
  }
  const esbuild = await build({
    absWorkingDir: plugin, entryPoints: [join(evidence, "fixture.tsx")], bundle: true,
    format: "esm", platform: "browser", jsx: "automatic", write: false, metafile: true,
    define: { "process.env.NODE_ENV": '"production"' },
    alias: {
      "react-dom": join(process.env.QA_REACT_DIR ?? "/tmp/opencode/session-dock-e2e-react", "node_modules/react-dom"),
      "react": join(process.env.QA_REACT_DIR ?? "/tmp/opencode/session-dock-e2e-react", "node_modules/react"),
      "react-native": join(evidence, "native-host.mjs"),
      "@getpaseo/plugin/client/ui": join(evidence, "paseo-host.mjs"),
      "@getpaseo/plugin/client": join(evidence, "paseo-host.mjs"),
    },
  });
  const bundle = esbuild.outputFiles[0].text;
  const testedFiles = ["client/web.ts", "index.client.tsx", "shared/subagents.ts", "shared/hud-rules.ts", "client/ui-state.ts", "client/timeline-monitor.ts"];
  const hashes = {
    bundle: createHash("sha256").update(bundle).digest("hex"),
    files: Object.fromEntries(await Promise.all(testedFiles.map(async (file) => {
      if (!esbuild.metafile.inputs[file]) throw new Error(`Required source absent from bundle: ${file}`);
      return [file, createHash("sha256").update(await readFile(join(plugin, file))).digest("hex")];
    }))),
  };
  await writeFile(join(evidence, "bundle-fingerprint.json"), JSON.stringify(hashes, null, 2) + "\n");
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Session Dock QA</title>
<style>body{margin:0;font:14px system-ui,sans-serif} #host{margin:24px auto;width:calc(100% - 24px);max-width:960px} #qa-pill{display:inline-flex;gap:6px;align-items:center;padding:6px 9px} #pill{margin:0 0 6px}</style>
<main id="host"><div><div data-testid="composer-track-scroll"><div id="pill"></div></div></div>
<div id="composer"></div></main>
<link rel="icon" href="data:,"><script type="module" src="/fixture.js"></script></html>`;
  server = createServer((request, response) => {
    const path = new URL(request.url, "http://127.0.0.1").pathname;
    if (path === "/fixture.js") response.writeHead(200, { "content-type": "text/javascript" }).end(bundle);
    else if (path === "/") response.writeHead(200, { "content-type": "text/html" }).end(html);
    else response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  httpPort = server.address().port;
  const url = `http://127.0.0.1:${httpPort}`;
  console.log(`Fixture server PID ${process.pid}, ${url}`);

  // 用独立 Chrome Profile 提供 CDP，确保整个测试套件只启动一个浏览器。
  chrome = spawn(chromePath, [
    "--headless", "--no-first-run", "--no-default-browser-check",
    "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
    `--user-data-dir=${profile}`, "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  const cdpUrl = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Chrome CDP startup timed out")), 15000);
    const finish = (result) => { clearTimeout(timeout); resolve(result); };
    chrome.stderr.on("data", (chunk) => {
      browserLog += chunk;
      const match = browserLog.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) finish(match[1]);
    });
    chrome.once("error", (error) => { clearTimeout(timeout); reject(error); });
    chrome.once("exit", (code) => { clearTimeout(timeout); reject(new Error(`Chrome exited ${code}`)); });
  });
  cdpPort = Number(new URL(cdpUrl).port);
  const browserVersion = await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then((response) => response.json());
  console.log(`Chrome PID ${chrome.pid}, ${browserVersion.Browser}, CDP port ${cdpPort}`);
  console.log(`Node ${process.version}, esbuild ${require("esbuild/package.json").version}, ${JSON.stringify(pinned)}`);
  for (const name of ["e2e.config.mjs", "ui-polish.e2e.mjs"]) {
    await copyFile(join(evidence, name), join(sandbox, name));
  }
  await writeFile(join(sandbox, "package.json"), JSON.stringify({ name: "session-dock-browser-qa", private: true, type: "module" }));
  const runnerOutput = join(sandbox, ".e2e");
  const grep = process.env.QA_TEST_GREP;
  const test = spawn(process.execPath, [cli, "run", "--config", join(sandbox, "e2e.config.mjs"),
    "--output", runnerOutput, "--workers", "1", "--no-cache", ...(grep ? ["--grep", grep] : [])], {
    cwd: plugin, stdio: "inherit",
    env: { ...process.env, QA_HTTP_URL: url, QA_CDP_URL: cdpUrl, QA_EVIDENCE_DIR: evidence },
  });
  const [code, signal] = await once(test, "exit");
  console.log(`e2e runner exit=${code ?? signal}`);
  process.exitCode = code ?? 1;
  const reportPath = join(runnerOutput, "report.json");
  try {
    await copyFile(reportPath, join(evidence, grep ? "e2e-focused-report.json" : "e2e-runner-report.json"));
    if (code !== 0) {
      await cp(join(runnerOutput, "results"), join(evidence, "failure-traces"), { recursive: true });
    }
  } catch (error) {
    if (error.code !== "ENOENT" || code === 0) throw error;
    console.error("The e2e runner exited before writing its JSON report");
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (chrome?.pid && chrome.exitCode === null && chrome.signalCode === null) {
    const exited = once(chrome, "exit");
    chrome.kill("SIGTERM");
    const force = setTimeout(() => chrome.kill("SIGKILL"), 4000);
    try { await exited; } finally { clearTimeout(force); }
  }
  if (server?.listening) {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
  await writeFile(join(evidence, "chrome.log"), browserLog);
  if (httpPort) await verifyReleased(httpPort, "Fixture HTTP");
  if (cdpPort) await verifyReleased(cdpPort, "Chrome CDP");
  if (chrome?.pid) {
    // 同时核对退出的 Chrome 主进程与使用本轮独立 profile 的残留命令行。
    const rows = execFileSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" }).trim().split("\n");
    const processes = rows.filter((row) => Number(row.trim().split(/\s+/, 1)[0]) === chrome.pid ||
      row.includes(`--user-data-dir=${profile}`));
    console.log(`Chrome PID ${chrome.pid} exit=${chrome.exitCode ?? chrome.signalCode}; matching processes=${processes.length}`);
    if (processes.length) throw new Error("QA Chrome is still running");
  }
  await rm(profile, { recursive: true, force: true });
  await rm(sandbox, { recursive: true, force: true });
}
