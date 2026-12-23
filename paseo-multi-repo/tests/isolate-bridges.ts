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
