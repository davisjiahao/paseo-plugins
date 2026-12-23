import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MAX_MELOS_WATCH_STATE_BYTES,
  loadMelosWatchBindings,
} from "../server/melos-watch-state";

test("loadMelosWatchBindings: 正常解析 seen 最新 seen_at 确定性投影，且零路径/PII 泄露", async () => {
  const home = await mkdtemp(join(tmpdir(), "paseo-watch-state-ok-"));
  try {
    const dir = join(home, "plugin-data", "smartspace-bridge");
    await mkdir(dir, { recursive: true });
    const filePath = join(dir, "melos-watch-state.json");
    const payload = {
      version: 1,
      updated_at: "2026-12-23T10:00:00.000Z",
      seen: {
        "k-old": {
          id: "iss-1",
          identifier: "baox-1001",
          ws: "/Users/secret/work/repo-a",
          title: "旧单号",
          priority: "P1",
          paseo_workspace_id: "wks_shared",
          paseo_agent_id: "ag_shared",
          issue_file: "/Users/secret/.paseo/private/issue-1001.md",
          branch: "feat/baox-1001",
          ack_sent: true,
          route_fallback: false,
          mode: "auto",
          seen_at: "2026-12-22T09:00:00.000Z",
        },
        "k-new": {
          id: "iss-2",
          identifier: "baox-2002",
          ws: "/Users/secret/work/repo-b",
          title: "最新单号",
          priority: "P0",
          paseo_workspace_id: "wks_shared",
          paseo_agent_id: "ag_shared",
          issue_file: "/Users/secret/.paseo/private/issue-2002.md",
          branch: "feat/baox-2002",
          ack_sent: true,
          route_fallback: false,
          mode: "auto",
          seen_at: "2026-12-23T09:00:00.000Z",
        },
        "k-tie-a": {
          identifier: "crm-100",
          paseo_workspace_id: "wks_tie",
          seen_at: "2026-12-23T08:00:00.000Z",
        },
        "k-tie-b": {
          identifier: "crm-200",
          paseo_workspace_id: "wks_tie",
          seen_at: "2026-12-23T08:00:00.000Z",
        },
        "k-bad-1": {
          identifier: "../etc/passwd",
          paseo_workspace_id: "wks_bad_1",
          seen_at: "2026-12-23T10:00:00.000Z",
        },
        "k-bad-2": {
          identifier: "BAOX-123456789",
          paseo_workspace_id: "wks_bad_2",
          seen_at: "2026-12-23T10:00:00.000Z",
        },
        "k-bad-3": {
          identifier: "非单号文本",
          paseo_agent_id: "ag_bad_3",
          seen_at: "2026-12-23T10:00:00.000Z",
        },
      },
    };
    await writeFile(filePath, JSON.stringify(payload, null, 2), "utf8");

    const bindings = await loadMelosWatchBindings({ paseoHome: home });
    assert.deepEqual(bindings, {
      byWorkspaceId: {
        wks_shared: "BAOX-2002",
        wks_tie: "CRM-200",
      },
      byAgentId: {
        ag_shared: "BAOX-2002",
      },
    });

    const serialized = JSON.stringify(bindings);
    assert.equal(serialized.includes("/Users/"), false, "严禁泄露 ws/issue_file 等路径信息");
    assert.equal(serialized.includes("issue_file"), false);
    assert.equal(serialized.includes("passwd"), false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("loadMelosWatchBindings: 安全负例（缺失、非法 JSON、目标/父级符号链接、超限大文件）全部 fail-open 返回空映射", async () => {
  // 1. 文件缺失
  const missingHome = await mkdtemp(join(tmpdir(), "paseo-watch-state-missing-"));
  try {
    assert.deepEqual(await loadMelosWatchBindings({ paseoHome: missingHome }), {
      byWorkspaceId: {},
      byAgentId: {},
    });
  } finally {
    await rm(missingHome, { recursive: true, force: true });
  }

  // 2. 非法 JSON
  const badJsonHome = await mkdtemp(join(tmpdir(), "paseo-watch-state-badjson-"));
  try {
    const dir = join(badJsonHome, "plugin-data", "smartspace-bridge");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "melos-watch-state.json"), "{broken json", "utf8");
    assert.deepEqual(await loadMelosWatchBindings({ paseoHome: badJsonHome }), {
      byWorkspaceId: {},
      byAgentId: {},
    });
  } finally {
    await rm(badJsonHome, { recursive: true, force: true });
  }

  // 3. 目标文件为符号链接
  const symlinkFileHome = await mkdtemp(join(tmpdir(), "paseo-watch-state-symfile-"));
  try {
    const dir = join(symlinkFileHome, "plugin-data", "smartspace-bridge");
    await mkdir(dir, { recursive: true });
    const outsidePath = join(symlinkFileHome, "outside.json");
    await writeFile(
      outsidePath,
      JSON.stringify({ version: 1, seen: { a: { identifier: "BAOX-777", paseo_workspace_id: "wks_sym" } } }),
      "utf8",
    );
    await symlink(outsidePath, join(dir, "melos-watch-state.json"));
    assert.deepEqual(await loadMelosWatchBindings({ paseoHome: symlinkFileHome }), {
      byWorkspaceId: {},
      byAgentId: {},
    });
  } finally {
    await rm(symlinkFileHome, { recursive: true, force: true });
  }

  // 4. 父级目录 smartspace-bridge 为符号链接
  const symlinkDirHome = await mkdtemp(join(tmpdir(), "paseo-watch-state-symdir-"));
  try {
    const pluginDataDir = join(symlinkDirHome, "plugin-data");
    const outsideDir = join(symlinkDirHome, "outside-bridge");
    await mkdir(pluginDataDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(
      join(outsideDir, "melos-watch-state.json"),
      JSON.stringify({ version: 1, seen: { a: { identifier: "BAOX-888", paseo_workspace_id: "wks_symdir" } } }),
      "utf8",
    );
    await symlink(outsideDir, join(pluginDataDir, "smartspace-bridge"));
    assert.deepEqual(await loadMelosWatchBindings({ paseoHome: symlinkDirHome }), {
      byWorkspaceId: {},
      byAgentId: {},
    });
  } finally {
    await rm(symlinkDirHome, { recursive: true, force: true });
  }

  // 5. 超限大文件（> 2MB）
  const hugeHome = await mkdtemp(join(tmpdir(), "paseo-watch-state-huge-"));
  try {
    const dir = join(hugeHome, "plugin-data", "smartspace-bridge");
    await mkdir(dir, { recursive: true });
    const hugePadding = "x".repeat(MAX_MELOS_WATCH_STATE_BYTES + 1024);
    await writeFile(
      join(dir, "melos-watch-state.json"),
      JSON.stringify({
        version: 1,
        seen: { a: { identifier: "BAOX-999", paseo_workspace_id: "wks_huge", pad: hugePadding } },
      }),
      "utf8",
    );
    assert.deepEqual(await loadMelosWatchBindings({ paseoHome: hugeHome }), {
      byWorkspaceId: {},
      byAgentId: {},
    });
  } finally {
    await rm(hugeHome, { recursive: true, force: true });
  }
});

test("loadMelosWatchBindings: paseoHome 根路径为符号链接时 fail-open 返回空映射", async () => {
  const realHome = await mkdtemp(join(tmpdir(), "paseo-watch-state-realhome-"));
  const linkParent = await mkdtemp(join(tmpdir(), "paseo-watch-state-linkparent-"));
  try {
    const dir = join(realHome, "plugin-data", "smartspace-bridge");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "melos-watch-state.json"),
      JSON.stringify({
        version: 1,
        seen: { a: { identifier: "BAOX-666", paseo_workspace_id: "wks_symhome" } },
      }),
      "utf8",
    );
    // 先确认真实目录夹具可正常读取
    assert.deepEqual(await loadMelosWatchBindings({ paseoHome: realHome }), {
      byWorkspaceId: { wks_symhome: "BAOX-666" },
      byAgentId: {},
    });

    const symlinkHome = join(linkParent, "paseo-home-link");
    await symlink(realHome, symlinkHome);
    assert.deepEqual(await loadMelosWatchBindings({ paseoHome: symlinkHome }), {
      byWorkspaceId: {},
      byAgentId: {},
    });
  } finally {
    await rm(linkParent, { recursive: true, force: true });
    await rm(realHome, { recursive: true, force: true });
  }
});

test("loadMelosWatchBindings: PASEO_MELOS_WATCH_STATE_HOME 优先于 PASEO_HOME，空白值安全回退", async () => {
  const paseoHomeDir = await mkdtemp(join(tmpdir(), "paseo-watch-state-env-paseo-"));
  const watchHomeDir = await mkdtemp(join(tmpdir(), "paseo-watch-state-env-watch-"));
  const origPaseoHome = process.env.PASEO_HOME;
  const origWatchHome = process.env.PASEO_MELOS_WATCH_STATE_HOME;
  try {
    const paseoDir = join(paseoHomeDir, "plugin-data", "smartspace-bridge");
    const watchDir = join(watchHomeDir, "plugin-data", "smartspace-bridge");
    await mkdir(paseoDir, { recursive: true });
    await mkdir(watchDir, { recursive: true });
    await writeFile(
      join(paseoDir, "melos-watch-state.json"),
      JSON.stringify({
        version: 1,
        seen: { a: { identifier: "BAOX-1111", paseo_workspace_id: "wks_env_paseo" } },
      }),
      "utf8",
    );
    await writeFile(
      join(watchDir, "melos-watch-state.json"),
      JSON.stringify({
        version: 1,
        seen: { a: { identifier: "BAOX-2222", paseo_workspace_id: "wks_env_watch" } },
      }),
      "utf8",
    );

    process.env.PASEO_HOME = paseoHomeDir;
    process.env.PASEO_MELOS_WATCH_STATE_HOME = watchHomeDir;
    assert.deepEqual(await loadMelosWatchBindings(), {
      byWorkspaceId: { wks_env_watch: "BAOX-2222" },
      byAgentId: {},
    });

    // 空白测试隔离变量应回退到 PASEO_HOME
    process.env.PASEO_MELOS_WATCH_STATE_HOME = "   ";
    assert.deepEqual(await loadMelosWatchBindings(), {
      byWorkspaceId: { wks_env_paseo: "BAOX-1111" },
      byAgentId: {},
    });

    // 空白显式参数应回退到 PASEO_MELOS_WATCH_STATE_HOME
    process.env.PASEO_MELOS_WATCH_STATE_HOME = watchHomeDir;
    assert.deepEqual(await loadMelosWatchBindings({ paseoHome: "   " }), {
      byWorkspaceId: { wks_env_watch: "BAOX-2222" },
      byAgentId: {},
    });
  } finally {
    if (origPaseoHome === undefined) {
      delete process.env.PASEO_HOME;
    } else {
      process.env.PASEO_HOME = origPaseoHome;
    }
    if (origWatchHome === undefined) {
      delete process.env.PASEO_MELOS_WATCH_STATE_HOME;
    } else {
      process.env.PASEO_MELOS_WATCH_STATE_HOME = origWatchHome;
    }
    await rm(paseoHomeDir, { recursive: true, force: true });
    await rm(watchHomeDir, { recursive: true, force: true });
  }
});
