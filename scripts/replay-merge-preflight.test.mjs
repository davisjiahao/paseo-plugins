// 使用临时 Git 仓模拟主 checkout，固定 replay 门禁的可观察行为。
import assert from "node:assert/strict"; // 对退出状态和诊断逐例断言
import { spawnSync, execFileSync } from "node:child_process"; // 执行真实 Git 和预检脚本
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"; // 构造并回收独立文件夹具
import { tmpdir } from "node:os"; // 隔离测试与实际 checkout
import path from "node:path"; // 处理含空格的仓库和文件路径
import { fileURLToPath } from "node:url"; // 获取与调用目录无关的脚本路径
import test from "node:test"; // 通过 Node 测试入口运行夹具

const script = fileURLToPath(new URL("./replay-merge-preflight.sh", import.meta.url)); // 定位待验证的实际可执行文件
for (const mode of ["clean", "identical", "different", "overlap", "locked-match", "locked-drift", "locked-symlink"]) { // 分别检验快进、碰撞、重叠和指纹
  test(`replay preflight: ${mode}`, (t) => { // 为每种风险创建独立主分支
    const repo = mkdtempSync(path.join(tmpdir(), "replay preflight ")); // 空格覆盖参数引用
    t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 3 })); // 瞬时文件系统残留时有界重试，仅回收本例临时仓
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" }; // 夹具隔离用户 Git 配置和全局进程行为
    const git = (...args) => execFileSync("git", ["-C", repo, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); // Git 调用保持独立 argv
    const write = (file, bytes) => writeFileSync(path.join(repo, file), bytes); // 精确控制被比对的字节
    git("init", "-b", "main"); // 初始化显式主分支
    git("config", "user.name", "Test"); // 使用本仓身份配置
    git("config", "user.email", "test@example.com"); // 允许测试提交
    git("config", "core.hooksPath", "/dev/null"); // 屏蔽用户级 Git hook 对夹具的干扰
    git("config", "gc.auto", "0"); // 临时夹具避免由 Git 启动后台维护
    write("shared.txt", "ancestor\n"); // 准备双方可能同时修改的文件
    if (mode === "locked-symlink") write("spec.md", "target.md"); // 基线普通文件的 blob 精确等于链接目标文本
    git("add", "."); // 暂存公共祖先
    git("commit", "-m", "base"); // 建立双方共同历史
    git("switch", "-c", "feature"); // 建立候选分支
    write("locked spec.md", "locked\n"); // 候选分支的锁定规格
    write("shared.txt", "branch\n"); // 候选分支修改公共文件
    if (mode === "locked-symlink") { // 在候选提交中仅替换规格类型
      rmSync(path.join(repo, "spec.md")); // 移除夹具中的普通文件
      symlinkSync("target.md", path.join(repo, "spec.md")); // 构造与基线 blob 相同的不可接受树模式
    } // 完成类型漂移夹具
    git("add", "."); // 暂存候选变更
    git("commit", "-m", "branch"); // 构造真实快进目标
    git("switch", "main"); // 回到模拟主 checkout
    if (["identical", "locked-match"].includes(mode)) write("locked spec.md", "locked\n"); // 同路径且字节一致
    if (["different", "locked-drift"].includes(mode)) write("locked spec.md", "drift\n"); // 同路径但字节分歧
    if (mode === "overlap") { // 制造两边分别提交的路径重叠
      write("shared.txt", "main\n"); // 主分支独立演化
      git("commit", "-am", "main advanced"); // 构造无法直接快进的历史
    } // 完成双边改动
    const before = git("status", "--porcelain"); // 留存真实工作区状态
    const locked = mode.startsWith("locked-") ? ["--locked-specs", mode === "locked-symlink" ? "spec.md" : "locked spec.md"] : []; // 只有规格用例启用 SHA-256 检查
    const result = spawnSync(script, ["--repo", repo, "--branch", "feature", "--backup-dir", path.join(repo, "backup"), ...locked], { env, encoding: "utf8" }); // 运行预检入口
    assert.ifError(result.error); // 检测脚本存在且可执行
    const output = result.stdout + result.stderr; // 合并诊断供断言
    const shouldPass = ["clean", "identical", "locked-match"].includes(mode); // 允许快进或先备份的场景
    assert.equal(result.status, shouldPass ? 0 : 1, output); // 不允许误放行分歧
    if (mode === "clean") assert.match(output, /FAST_FORWARD/); // 干净历史明确显示快进
    if (mode === "identical") assert.match(output, /IDENTICAL[\s\S]*mkdir[\s\S]*noclobber/); // 仅列防覆盖的安全备份命令
    if (mode === "different") assert.match(output, /UNTRACKED_DIVERGED/); // 分歧精确归因
    if (mode === "overlap") assert.match(output, /OVERLAP.*shared\.txt/); // 双边提交修改重叠路径
    if (mode === "locked-match") assert.match(output, /SHA256_MATCH.*[a-f0-9]{64}/); // 输出一致的规格指纹
    if (mode === "locked-drift") assert.match(output, /SHA256_MISMATCH/); // 规格漂移有独立判定
    if (mode === "locked-symlink") { // 只有树模式能识别该替换
      assert.equal(git("rev-parse", "main:spec.md"), git("rev-parse", "feature:spec.md")); // 证实候选与基线实际共享同一 blob
      assert.match(output, /LOCKED_SPEC_NOT_REGULAR_FILE/); // 精确报告树条目类型漂移
      assert.doesNotMatch(output, /SHA256_MATCH/); // 同内容链接不能形成放行证据
    } // 完成符号链接反例
    assert.equal(git("status", "--porcelain"), before); // 预检过程只读主 checkout
  }); // 结束可执行脚本回归
} // 完成所有夹具
