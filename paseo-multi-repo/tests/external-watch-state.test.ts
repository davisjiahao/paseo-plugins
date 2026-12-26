import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  EXTERNAL_WATCH_STATE_ENV_VAR,
  MAX_EXTERNAL_WATCH_STATE_BYTES,
  loadExternalWatchBindings,
} from "../server/external-watch-state";

test("loadExternalWatchBindings: 正常扫描多源 *.json 按最新 seen_at 确定性合并，且零路径/PII 泄露", async () => {
  const home = await mkdtemp(join(tmpdir(), "paseo-watch-state-ok-"));
  try {
    const dir = join(home, "plugin-data", "external-task-watch");
    await mkdir(dir, { recursive: true });

    await writeFile(
      join(dir, "tracker-a.json"),
      JSON.stringify(
        {
          version: 1,
          updated_at: "2026-12-23T10:00:00.000Z",
          seen: {
            "k-old": {
              id: "iss-1",
              identifier: "proj-1001",
              ws: "/Users/secret/work/repo-a",
              title: "旧单号",
              priority: "P1",
              paseo_workspace_id: "wks_shared",
              paseo_agent_id: "ag_shared",
              issue_file: "/Users/secret/.paseo/private/issue-1001.md",
              branch: "feat/proj-1001",
              seen_at: "2026-12-22T09:00:00.000Z",
            },
            "k-tie-a": {
              identifier: "core-100",
              paseo_workspace_id: "wks_tie",
              seen_at: "2026-12-23T08:00:00.000Z",
            },
            "k-bad-1": {
              identifier: "../etc/passwd",
              paseo_workspace_id: "wks_bad_1",
              seen_at: "2026-12-23T10:00:00.000Z",
            },
            "k-bad-2": {
              identifier: "PROJ-123456789",
              paseo_workspace_id: "wks_bad_2",
              seen_at: "2026-12-23T10:00:00.000Z",
            },
            "k-bad-3": {
              identifier: "非单号文本",
              paseo_agent_id: "ag_bad_3",
              seen_at: "2026-12-23T10:00:00.000Z",
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    await writeFile(
      join(dir, "tracker-b.json"),
      JSON.stringify(
        {
          version: 1,
          updated_at: "2026-12-23T10:05:00.000Z",
          seen: {
            "k-new": {
              id: "iss-2",
              identifier: "proj-2002",
              ws: "/Users/secret/work/repo-b",
              title: "最新单号",
              priority: "P0",
              paseo_workspace_id: "wks_shared",
              paseo_agent_id: "ag_shared",
              issue_file: "/Users/secret/.paseo/private/issue-2002.md",
              branch: "feat/proj-2002",
              seen_at: "2026-12-23T09:00:00.000Z",
            },
            "k-tie-b": {
              identifier: "core-200",
              paseo_workspace_id: "wks_tie",
              seen_at: "2026-12-23T08:00:00.000Z",
            },
            "k-only-b": {
              identifier: "ops-305",
              paseo_workspace_id: "wks_only_b",
              seen_at: "2026-12-23T07:00:00.000Z",
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const prevEnv = process.env[EXTERNAL_WATCH_STATE_ENV_VAR];
    try {
      delete process.env[EXTERNAL_WATCH_STATE_ENV_VAR];
      const bindings = await loadExternalWatchBindings({ paseoHome: home });
      assert.deepEqual(bindings, {
        byWorkspaceId: {
          wks_shared: "PROJ-2002",
          wks_tie: "CORE-200",
          wks_only_b: "OPS-305",
        },
        byAgentId: {
          ag_shared: "PROJ-2002",
        },
      });

      const serialized = JSON.stringify(bindings);
      assert.equal(serialized.includes("/Users/"), false, "严禁泄露 ws/issue_file 等路径信息");
      assert.equal(serialized.includes("issue_file"), false);
      assert.equal(serialized.includes("passwd"), false);
    } finally {
      if (prevEnv === undefined) {
        delete process.env[EXTERNAL_WATCH_STATE_ENV_VAR];
      } else {
        process.env[EXTERNAL_WATCH_STATE_ENV_VAR] = prevEnv;
      }
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("loadExternalWatchBindings: 安全负例（缺失、非法 JSON、目标/父级符号链接、超限大文件）全部 fail-open 返回空映射", async () => {
  const prevEnv = process.env[EXTERNAL_WATCH_STATE_ENV_VAR];
  delete process.env[EXTERNAL_WATCH_STATE_ENV_VAR];
  try {
    // 1. 目录/文件缺失
    const missingHome = await mkdtemp(join(tmpdir(), "paseo-watch-state-missing-"));
    try {
      assert.deepEqual(await loadExternalWatchBindings({ paseoHome: missingHome }), {
        byWorkspaceId: {},
        byAgentId: {},
      });
    } finally {
      await rm(missingHome, { recursive: true, force: true });
    }

    // 2. 非法 JSON
    const badJsonHome = await mkdtemp(join(tmpdir(), "paseo-watch-state-badjson-"));
    try {
      const dir = join(badJsonHome, "plugin-data", "external-task-watch");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "tracker-a.json"), "{broken json", "utf8");
      assert.deepEqual(await loadExternalWatchBindings({ paseoHome: badJsonHome }), {
        byWorkspaceId: {},
        byAgentId: {},
      });
    } finally {
      await rm(badJsonHome, { recursive: true, force: true });
    }

    // 3. 目标文件为符号链接（应跳过，不阻断同目录其他合法文件）
    const symlinkFileHome = await mkdtemp(join(tmpdir(), "paseo-watch-state-symfile-"));
    try {
      const dir = join(symlinkFileHome, "plugin-data", "external-task-watch");
      await mkdir(dir, { recursive: true });
      const outsidePath = join(symlinkFileHome, "outside.json");
      await writeFile(
        outsidePath,
        JSON.stringify({ version: 1, seen: { a: { identifier: "PROJ-777", paseo_workspace_id: "wks_sym" } } }),
        "utf8",
      );
      await symlink(outsidePath, join(dir, "evil.json"));
      await writeFile(
        join(dir, "good.json"),
        JSON.stringify({ version: 1, seen: { a: { identifier: "PROJ-778", paseo_workspace_id: "wks_good" } } }),
        "utf8",
      );
      assert.deepEqual(await loadExternalWatchBindings({ paseoHome: symlinkFileHome }), {
        byWorkspaceId: { wks_good: "PROJ-778" },
        byAgentId: {},
      });
    } finally {
      await rm(symlinkFileHome, { recursive: true, force: true });
    }

    // 4. 父级目录 external-task-watch 为符号链接
    const symlinkDirHome = await mkdtemp(join(tmpdir(), "paseo-watch-state-symdir-"));
    try {
      const pluginDataDir = join(symlinkDirHome, "plugin-data");
      const outsideDir = join(symlinkDirHome, "outside-watch");
      await mkdir(pluginDataDir, { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      await writeFile(
        join(outsideDir, "tracker-a.json"),
        JSON.stringify({ version: 1, seen: { a: { identifier: "PROJ-888", paseo_workspace_id: "wks_symdir" } } }),
        "utf8",
      );
      await symlink(outsideDir, join(pluginDataDir, "external-task-watch"));
      assert.deepEqual(await loadExternalWatchBindings({ paseoHome: symlinkDirHome }), {
        byWorkspaceId: {},
        byAgentId: {},
      });
    } finally {
      await rm(symlinkDirHome, { recursive: true, force: true });
    }

    // 5. 超限大文件（> 2MB）
    const hugeHome = await mkdtemp(join(tmpdir(), "paseo-watch-state-huge-"));
    try {
      const dir = join(hugeHome, "plugin-data", "external-task-watch");
      await mkdir(dir, { recursive: true });
      const hugePadding = "x".repeat(MAX_EXTERNAL_WATCH_STATE_BYTES + 1024);
      await writeFile(
        join(dir, "tracker-a.json"),
        JSON.stringify({
          version: 1,
          seen: { a: { identifier: "PROJ-999", paseo_workspace_id: "wks_huge", pad: hugePadding } },
        }),
        "utf8",
      );
      assert.deepEqual(await loadExternalWatchBindings({ paseoHome: hugeHome }), {
        byWorkspaceId: {},
        byAgentId: {},
      });
    } finally {
      await rm(hugeHome, { recursive: true, force: true });
    }
  } finally {
    if (prevEnv === undefined) {
      delete process.env[EXTERNAL_WATCH_STATE_ENV_VAR];
    } else {
      process.env[EXTERNAL_WATCH_STATE_ENV_VAR] = prevEnv;
    }
  }
});

test("loadExternalWatchBindings: paseoHome 根路径为符号链接时 fail-open 返回空映射", async () => {
  const prevEnv = process.env[EXTERNAL_WATCH_STATE_ENV_VAR];
  delete process.env[EXTERNAL_WATCH_STATE_ENV_VAR];
  const realHome = await mkdtemp(join(tmpdir(), "paseo-watch-state-realhome-"));
  const linkParent = await mkdtemp(join(tmpdir(), "paseo-watch-state-linkparent-"));
  try {
    const dir = join(realHome, "plugin-data", "external-task-watch");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "tracker-a.json"),
      JSON.stringify({
        version: 1,
        seen: { a: { identifier: "PROJ-666", paseo_workspace_id: "wks_symhome" } },
      }),
      "utf8",
    );
    assert.deepEqual(await loadExternalWatchBindings({ paseoHome: realHome }), {
      byWorkspaceId: { wks_symhome: "PROJ-666" },
      byAgentId: {},
    });

    const symlinkHome = join(linkParent, "paseo-home-link");
    await symlink(realHome, symlinkHome);
    assert.deepEqual(await loadExternalWatchBindings({ paseoHome: symlinkHome }), {
      byWorkspaceId: {},
      byAgentId: {},
    });
  } finally {
    if (prevEnv === undefined) {
      delete process.env[EXTERNAL_WATCH_STATE_ENV_VAR];
    } else {
      process.env[EXTERNAL_WATCH_STATE_ENV_VAR] = prevEnv;
    }
    await rm(linkParent, { recursive: true, force: true });
    await rm(realHome, { recursive: true, force: true });
  }
});

test("loadExternalWatchBindings: PASEO_EXTERNAL_WATCH_STATE_DIR 优先于 PASEO_HOME，空白值安全回退", async () => {
  const paseoHomeDir = await mkdtemp(join(tmpdir(), "paseo-watch-state-env-paseo-"));
  const watchDirOverride = await mkdtemp(join(tmpdir(), "paseo-watch-state-env-dir-"));
  const origPaseoHome = process.env.PASEO_HOME;
  const origWatchDir = process.env[EXTERNAL_WATCH_STATE_ENV_VAR];
  try {
    const paseoWatchDir = join(paseoHomeDir, "plugin-data", "external-task-watch");
    await mkdir(paseoWatchDir, { recursive: true });
    await writeFile(
      join(paseoWatchDir, "tracker-a.json"),
      JSON.stringify({
        version: 1,
        seen: { a: { identifier: "PROJ-1111", paseo_workspace_id: "wks_env_paseo" } },
      }),
      "utf8",
    );
    await writeFile(
      join(watchDirOverride, "tracker-b.json"),
      JSON.stringify({
        version: 1,
        seen: { a: { identifier: "PROJ-2222", paseo_workspace_id: "wks_env_watch" } },
      }),
      "utf8",
    );

    process.env.PASEO_HOME = paseoHomeDir;
    process.env[EXTERNAL_WATCH_STATE_ENV_VAR] = watchDirOverride;
    assert.deepEqual(await loadExternalWatchBindings(), {
      byWorkspaceId: { wks_env_watch: "PROJ-2222" },
      byAgentId: {},
    });

    // 空白环境变量回退到 PASEO_HOME
    process.env[EXTERNAL_WATCH_STATE_ENV_VAR] = "   ";
    assert.deepEqual(await loadExternalWatchBindings(), {
      byWorkspaceId: { wks_env_paseo: "PROJ-1111" },
      byAgentId: {},
    });

    // 空白显式 watchStateDir 回退到环境变量
    process.env[EXTERNAL_WATCH_STATE_ENV_VAR] = watchDirOverride;
    assert.deepEqual(await loadExternalWatchBindings({ watchStateDir: "   " }), {
      byWorkspaceId: { wks_env_watch: "PROJ-2222" },
      byAgentId: {},
    });
  } finally {
    if (origPaseoHome === undefined) {
      delete process.env.PASEO_HOME;
    } else {
      process.env.PASEO_HOME = origPaseoHome;
    }
    if (origWatchDir === undefined) {
      delete process.env[EXTERNAL_WATCH_STATE_ENV_VAR];
    } else {
      process.env[EXTERNAL_WATCH_STATE_ENV_VAR] = origWatchDir;
    }
    await rm(paseoHomeDir, { recursive: true, force: true });
    await rm(watchDirOverride, { recursive: true, force: true });
  }
});
