import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 测试环境隔离：严禁单测默认读取或写入本机真实 ~/.yuguang 与 ~/.paseo
const home = os.homedir();
const defaultPaseoHome = path.resolve(home, ".paseo");
const raw = process.env.PASEO_HOME?.trim() || "~/.paseo";
const resolved = /^~(?:[\\/]|$)/.test(raw)
  ? path.resolve(home, raw.slice(2))
  : path.resolve(raw);

if (resolved === defaultPaseoHome || process.env.YUGUANG_TEST_ISOLATED_PASEO_HOME === "1") {
  const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-yuguang-test-"));
  process.env.PASEO_HOME = isolatedRoot;
  process.env.YUGUANG_TEST_ISOLATED_PASEO_HOME = "1";
  process.once("exit", () => {
    try {
      fs.rmSync(isolatedRoot, { recursive: true, force: true });
    } catch {
      // 忽略退出清理竞态
    }
  });
}
