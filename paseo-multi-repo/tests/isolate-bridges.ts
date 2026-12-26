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

// 测试环境隔离：严禁单测继承宿主机系统/全局 gitconfig（如 core.hooksPath、trace2.eventtarget、credential.helper），
// 防止外部 Git AI 追踪守护进程异步写入 .git/ai/working_logs 与 .git/refs 引发清理 ENOTEMPTY 竞态及慢 Git 超时
if (!process.env.GIT_CONFIG_NOSYSTEM) {
  process.env.GIT_CONFIG_NOSYSTEM = "1";
}
if (!process.env.GIT_CONFIG_SYSTEM) {
  process.env.GIT_CONFIG_SYSTEM = "/dev/null";
}
if (!process.env.GIT_CONFIG_GLOBAL) {
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
}
