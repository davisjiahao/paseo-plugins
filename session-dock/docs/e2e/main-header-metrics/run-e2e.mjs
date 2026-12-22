#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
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
const sandbox = await mkdtemp(join(runner, "dock-metrics-qa-"));
const profile = await mkdtemp(join(tmpdir(), "dock-metrics-chrome-"));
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
    absWorkingDir: plugin, entryPoints: [join(evidence, "fixture.mts")], bundle: true,
    format: "esm", platform: "browser", write: false, metafile: true,
  });
  const bundle = esbuild.outputFiles[0].text;
  const testedFiles = ["client/web.ts", "client/agent-store.ts", "shared/subagents.ts"];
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
<style>body{margin:0;font:14px system-ui,sans-serif} #host{margin:24px auto;width:calc(100% - 24px);max-width:960px} textarea{box-sizing:border-box;width:100%}</style>
<main id="host"><div><div data-testid="composer-track-scroll"><div id="anchor"></div></div></div>
<div><textarea aria-label="Composer fixture"></textarea><div data-testid="agent-controls-toolbar"></div></div></main>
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
  for (const name of ["e2e.config.mjs", "main-header.e2e.mjs"]) {
    await copyFile(join(evidence, name), join(sandbox, name));
  }
  await writeFile(join(sandbox, "package.json"), JSON.stringify({ name: "session-dock-browser-qa", private: true, type: "module" }));
  const test = spawn(process.execPath, [cli, "run", "--workers", "1"], {
    cwd: sandbox, stdio: "inherit",
    env: { ...process.env, QA_HTTP_URL: url, QA_CDP_URL: cdpUrl, QA_EVIDENCE_DIR: evidence },
  });
  const [code, signal] = await once(test, "exit");
  console.log(`e2e runner exit=${code ?? signal}`);
  process.exitCode = code ?? 1;
  const reportPath = join(sandbox, ".e2e/report.json");
  try {
    await copyFile(reportPath, join(evidence, "e2e-runner-report.json"));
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
  await rm(profile, { recursive: true, force: true });
  await rm(sandbox, { recursive: true, force: true });
}
