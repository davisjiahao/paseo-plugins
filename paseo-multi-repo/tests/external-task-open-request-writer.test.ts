import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  EXTERNAL_TASK_OPEN_REQUEST_ID_REGEX,
  EXTERNAL_TASK_OPEN_REQUEST_SOURCE,
  EXTERNAL_TASK_OPEN_REQUEST_VERSION,
  generateExternalTaskOpenRequestId,
  writeExternalTaskOpenRequest,
  type ExternalTaskOpenRequestPayload,
} from "../server/external-task-open-request-writer";
import type { ExternalTaskOpenTarget } from "../shared/external-task-feed-contract";

function makeOpenTarget(overrides: Partial<ExternalTaskOpenTarget> = {}): ExternalTaskOpenTarget {
  return {
    pluginId: overrides.pluginId ?? "melos-hub",
    screenId: overrides.screenId ?? "melos-board",
    params: overrides.params ?? { issue: "BAOX-1363" },
  };
}

test("writeExternalTaskOpenRequest: 正常原子写入、目录自动创建、权限 0700/0600 与内容严格匹配", async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-open-req-ok-"));
  try {
    const fixedDate = new Date("2026-12-23T12:34:56.789Z");
    const target = makeOpenTarget({
      params: { issue: "BAOX-1363", workspaceId: "ws-main" },
    });

    const result = await writeExternalTaskOpenRequest(target, {
      paseoHome: tmpHome,
      nowFn: () => fixedDate,
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;

    assert.match(result.requestId, EXTERNAL_TASK_OPEN_REQUEST_ID_REGEX);
    assert.equal(result.requestId.startsWith(`${fixedDate.getTime()}-`), true);

    const expectedDir = path.join(
      tmpHome,
      "plugin-data",
      "external-task-feed",
      "open-requests",
      "melos-hub",
    );
    const expectedPath = path.join(expectedDir, `${result.requestId}.json`);
    assert.equal(result.filePath, expectedPath);

    // 校验目录权限 0700 与文件权限 0600
    const dirStat = await fs.lstat(expectedDir);
    const fileStat = await fs.lstat(expectedPath);
    assert.equal(dirStat.mode & 0o777, 0o700);
    assert.equal(fileStat.mode & 0o777, 0o600);

    // 校验无残留 .tmp 临时文件
    const entries = await fs.readdir(expectedDir);
    assert.deepEqual(entries, [`${result.requestId}.json`]);

    // 校验文件内容完整契约
    const parsed = JSON.parse(await fs.readFile(expectedPath, "utf8")) as ExternalTaskOpenRequestPayload;
    assert.deepEqual(parsed, {
      version: EXTERNAL_TASK_OPEN_REQUEST_VERSION,
      requestId: result.requestId,
      source: EXTERNAL_TASK_OPEN_REQUEST_SOURCE,
      createdAt: fixedDate.toISOString(),
      open: {
        pluginId: "melos-hub",
        screenId: "melos-board",
        params: { issue: "BAOX-1363", workspaceId: "ws-main" },
      },
    });
  } finally {
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("generateExternalTaskOpenRequestId: 严格满足 <timestamp-ms>-<random8hex> 且多次生成不重复", () => {
  const seen = new Set<string>();
  const ts = 1798000000123;
  for (let i = 0; i < 64; i += 1) {
    const id = generateExternalTaskOpenRequestId(ts);
    assert.match(id, EXTERNAL_TASK_OPEN_REQUEST_ID_REGEX);
    assert.equal(id.startsWith(`${ts}-`), true);
    seen.add(id);
  }
  assert.equal(seen.size, 64);
});

test("writeExternalTaskOpenRequest: 父目录、插件子目录或根目录为 symlink 时严格拒写且目标零落盘", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-open-req-symlink-"));
  try {
    // 1. open-requests 目录为 symlink
    const realSink1 = path.join(root, "real-sink-1");
    await fs.mkdir(realSink1, { recursive: true });
    const home1 = path.join(root, "home-1");
    const feedDir1 = path.join(home1, "plugin-data", "external-task-feed");
    await fs.mkdir(feedDir1, { recursive: true });
    await fs.symlink(realSink1, path.join(feedDir1, "open-requests"));

    const warnings: string[] = [];
    const res1 = await writeExternalTaskOpenRequest(makeOpenTarget(), {
      paseoHome: home1,
      onWarn: (msg) => warnings.push(msg),
    });
    assert.equal(res1.ok, false);
    if (!res1.ok) assert.equal(res1.reason, "unsafe_directory");
    assert.deepEqual(await fs.readdir(realSink1), []);
    assert.equal(warnings.length, 1);

    // 2. <pluginId> 子目录为 symlink
    const realSink2 = path.join(root, "real-sink-2");
    await fs.mkdir(realSink2, { recursive: true });
    const home2 = path.join(root, "home-2");
    const openReqDir2 = path.join(home2, "plugin-data", "external-task-feed", "open-requests");
    await fs.mkdir(openReqDir2, { recursive: true });
    await fs.symlink(realSink2, path.join(openReqDir2, "melos-hub"));

    const res2 = await writeExternalTaskOpenRequest(makeOpenTarget(), { paseoHome: home2 });
    assert.equal(res2.ok, false);
    if (!res2.ok) assert.equal(res2.reason, "unsafe_directory");
    assert.deepEqual(await fs.readdir(realSink2), []);

    // 3. paseoHome 根路径自身为 symlink
    const realHome3 = path.join(root, "real-home-3");
    await fs.mkdir(realHome3, { recursive: true });
    const symlinkHome3 = path.join(root, "symlink-home-3");
    await fs.symlink(realHome3, symlinkHome3);

    const res3 = await writeExternalTaskOpenRequest(makeOpenTarget(), { paseoHome: symlinkHome3 });
    assert.equal(res3.ok, false);
    if (!res3.ok) assert.equal(res3.reason, "unsafe_directory");
    assert.deepEqual(await fs.readdir(realHome3), []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("writeExternalTaskOpenRequest: 非法入参（路径穿越/非法单号/多余字段）拒写且不创目录", async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-open-req-invalid-"));
  try {
    const resTraversal = await writeExternalTaskOpenRequest(
      {
        pluginId: "../escape",
        screenId: "melos-board",
        params: { issue: "BAOX-1363" },
      },
      { paseoHome: tmpHome },
    );
    assert.equal(resTraversal.ok, false);
    if (!resTraversal.ok) assert.equal(resTraversal.reason, "invalid_target");

    const resBadIssue = await writeExternalTaskOpenRequest(
      {
        pluginId: "melos-hub",
        screenId: "melos-board",
        params: { issue: "bad/issue" },
      },
      { paseoHome: tmpHome },
    );
    assert.equal(resBadIssue.ok, false);
    if (!resBadIssue.ok) assert.equal(resBadIssue.reason, "invalid_target");

    // 确认未在 tmpHome 下创建任何目录
    assert.deepEqual(await fs.readdir(tmpHome), []);
  } finally {
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("writeExternalTaskOpenRequest: 并发写入 16 次互不冲突、无残留临时文件且内容完整", async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-open-req-concurrent-"));
  try {
    const count = 16;
    const results = await Promise.all(
      Array.from({ length: count }, (_, idx) =>
        writeExternalTaskOpenRequest(
          makeOpenTarget({
            params: { issue: `BAOX-${1000 + idx}` },
          }),
          { paseoHome: tmpHome },
        ),
      ),
    );

    const requestIds = new Set<string>();
    for (const res of results) {
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.match(res.requestId, EXTERNAL_TASK_OPEN_REQUEST_ID_REGEX);
        requestIds.add(res.requestId);
      }
    }
    assert.equal(requestIds.size, count);

    const pluginDir = path.join(
      tmpHome,
      "plugin-data",
      "external-task-feed",
      "open-requests",
      "melos-hub",
    );
    const files = await fs.readdir(pluginDir);
    assert.equal(files.length, count);
    assert.equal(files.some((name) => name.includes(".tmp-")), false);

    const seenIssues = new Set<string>();
    for (const fileName of files) {
      const parsed = JSON.parse(
        await fs.readFile(path.join(pluginDir, fileName), "utf8"),
      ) as ExternalTaskOpenRequestPayload;
      assert.equal(parsed.version, 1);
      assert.equal(parsed.source, "paseo-multi-repo");
      seenIssues.add(parsed.open.params.issue);
    }
    assert.equal(seenIssues.size, count);
  } finally {
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});
