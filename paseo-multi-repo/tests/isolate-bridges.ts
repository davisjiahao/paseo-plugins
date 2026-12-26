import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function ensureIsolatedEnvDir(envName: string, prefix: string): void {
  if (!process.env[envName]) {
    const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    process.env[envName] = isolatedRoot;
    process.once("exit", () => {
      try {
        fs.rmSync(isolatedRoot, { recursive: true, force: true });
      } catch {
        // 忽略退出清理竞态
      }
    });
  }
}

// 测试环境隔离：严禁单测默认读写本机真实 ~/.paseo/plugin-data/* 桥接目录
ensureIsolatedEnvDir("PASEO_ATTENTION_BRIDGE_DIR", "paseo-multi-repo-test-attention-");
ensureIsolatedEnvDir("PASEO_EXTERNAL_WATCH_STATE_DIR", "paseo-multi-repo-test-watch-dir-");
ensureIsolatedEnvDir("PASEO_EXTERNAL_TASK_FEED_HOME", "paseo-multi-repo-test-external-feed-");
ensureIsolatedEnvDir("PASEO_EXTERNAL_KICKOFF_BRIDGE_DIR", "paseo-multi-repo-test-kickoff-");
ensureIsolatedEnvDir("PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR", "paseo-multi-repo-test-claim-");
