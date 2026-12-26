import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 测试环境隔离：严禁单测默认写入本机真实 ~/.paseo/plugin-data/dchat-bridge/attention-bridge
if (!process.env.DCHAT_BRIDGE_ATTENTION_BRIDGE_DIR) {
  const isolatedRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "paseo-multi-repo-test-attention-"),
  );
  process.env.DCHAT_BRIDGE_ATTENTION_BRIDGE_DIR = isolatedRoot;
  process.once("exit", () => {
    try {
      fs.rmSync(isolatedRoot, { recursive: true, force: true });
    } catch {
      // 忽略退出清理竞态
    }
  });
}

// 测试环境隔离：严禁单测默认读取本机真实 ~/.paseo/plugin-data/smartspace-bridge/melos-watch-state.json
if (!process.env.PASEO_MELOS_WATCH_STATE_HOME) {
  const isolatedWatchHome = fs.mkdtempSync(
    path.join(os.tmpdir(), "paseo-multi-repo-test-watch-home-"),
  );
  process.env.PASEO_MELOS_WATCH_STATE_HOME = isolatedWatchHome;
  process.once("exit", () => {
    try {
      fs.rmSync(isolatedWatchHome, { recursive: true, force: true });
    } catch {
      // 忽略退出清理竞态
    }
  });
}

// 测试环境隔离：严禁单测默认读写本机真实 ~/.paseo/plugin-data/external-task-feed
if (!process.env.PASEO_EXTERNAL_TASK_FEED_HOME) {
  const isolatedExternalFeedHome = fs.mkdtempSync(
    path.join(os.tmpdir(), "paseo-multi-repo-test-external-feed-"),
  );
  process.env.PASEO_EXTERNAL_TASK_FEED_HOME = isolatedExternalFeedHome;
  process.once("exit", () => {
    try {
      fs.rmSync(isolatedExternalFeedHome, { recursive: true, force: true });
    } catch {
      // 忽略退出清理竞态
    }
  });
}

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
