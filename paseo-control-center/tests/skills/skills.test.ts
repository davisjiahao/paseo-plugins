import assert from "node:assert/strict"; // 引入 Node 严格断言库用于状态、路径与字节完整性校验
import fs from "node:fs/promises"; // 引入异步文件系统 API 构建与核验沙箱测试夹具
import path from "node:path"; // 引入路径工具构造沙箱内受管目录与相对软链
import { describe, it } from "node:test"; // 引入 Node 原生测试运行器描述用例
import { sha256Buffer, statPermissionMode } from "../../server/core/atomic-fs"; // 引入 SHA-256 与权限位采集工具
import { createTestSandbox, type TestSandbox } from "../core/helpers/sandbox"; // 引入 T0 强隔离沙箱夹具

// 改动原因：落地 M3 Skills 治理模块 TDD 测试套件；业务背景：严格覆盖 TC-PCC-pcc-021、TC-PCC-pcc-022 与 DATA-PCC-pcc-009（5-CLI 软链启停/断链/漂移/相对与绝对软链、AGY 只读多路径与 skills.json、SKILL.md 前置元数据保留与校验拒绝、实体目录/普通文件零覆写与 EEXIST 竞态保护、沙箱防逃逸）；影响范围：tests/skills/skills.test.ts

const SKILL_CLI_TARGETS = ["agy", "codex", "claude", "pi", "opencode"] as const; // 5 个受管 CLI 固定顺序
type SkillCliTarget = (typeof SKILL_CLI_TARGETS)[number]; // 5 CLI 目标联合类型

interface SkillLinkView { // 对应 pcc.skills.list 返回的单 CLI 软链状态结构
  state: "linked" | "unlinked" | "broken" | "drifted" | "conflict_dir" | "conflict_file"; // 6 种软链治理状态
  linkPath: string; // 目标 CLI 内的软链路径
  actualTarget: string | null; // 软链指向目标（非软链或未链接时为 null）
}

interface SkillListItem { // 对应 pcc.skills.list 返回的单技能条目
  slug: string; // 权威源目录名
  name: string; // front matter 中的 name
  description?: string; // front matter 中的 description
  skillFilePath: string; // 权威源 SKILL.md 绝对路径
  links: Record<string, SkillLinkView>; // 5 CLI 软链状态字典
}

interface SkillsListOutput { // 对应 pcc.skills.list 完整输出
  ok: true; // 成功标记
  authorityDir: string; // 权威源目录 ~/.agents/skills
  skills: SkillListItem[]; // 扫描得到的合法技能清单
}

interface AgyReadonlyInfoOutput { // 对应 pcc.skills.agy_readonly_info 只读扫描输出
  ok: true; // 成功标记
  primaryDir: string; // AGY 唯一受管主软链目录 ~/.gemini/skills
  extraDirs: Array<{
    dirPath: string; // AGY 额外只读目录路径
    exists: boolean; // 目录是否存在
    entries: Array<{
      slug: string; // 条目名
      state: "linked" | "broken" | "drifted" | "conflict_dir" | "conflict_file"; // 条目状态
      entryPath: string; // 条目完整路径
      actualTarget: string | null; // 若为软链则为指向目标
      conflictsWithPrimary: boolean; // 是否与 ~/.gemini/skills/ 同名冲突
    }>;
  }>;
  skillsJson: {
    filePath: string; // ~/.gemini/config/skills.json 路径
    exists: boolean; // 文件是否存在
    validJson: boolean; // JSON 语法是否合法
    referencesAuthorityDir: boolean; // 是否声明引用 ~/.agents/skills
    declaredPaths: string[]; // 声明的路径列表
    summary: string; // 脱敏只读摘要
    parseError?: string; // 解析失败时的只读提示
  };
}

const DATA_009_FRONT_MATTER = [ // DATA-PCC-pcc-009 合成 front matter（含 name、description、未知字段、嵌套结构与注释）
  "name: qa-s1",
  "description: QA synthetic skill for 5-CLI governance",
  "custom_owner: qa-team",
  "priority: 7",
  "tags:",
  "  - governance",
  "  - symlink",
  "# preserve this custom yaml comment",
].join("\n"); // 拼接标准 LF 行尾前置元数据

const DATA_009_SKILL_MD = `---\n${DATA_009_FRONT_MATTER}\n---\nold-body\n`; // DATA-009 初始完整 SKILL.md 内容

/**
 * 解析指定 CLI 在当前测试沙箱内的技能目录路径（与 PathResolver 严格一致）。
 */
function getCliSkillsDir(sandbox: TestSandbox, target: SkillCliTarget): string { // 按 5 CLI 映射沙箱目录
  switch (target) {
    case "agy":
      return sandbox.paths.agySkillsDir(); // ~/.gemini/skills
    case "codex":
      return sandbox.paths.codexSkillsDir(); // ~/.codex/skills
    case "claude":
      return sandbox.paths.claudeSkillsDir(); // ~/.claude/skills
    case "pi":
      return sandbox.paths.piSkillsDir(); // ~/.pi/agent/skills
    case "opencode":
      return sandbox.paths.opencodeSkillsDir(); // $XDG_CONFIG_HOME/opencode/skills
  }
}

/**
 * 在沙箱权威源 ~/.agents/skills/ 内预置 DATA-PCC-pcc-009 基础技能夹具（含附属文件与另一技能作为漂移目标）。
 */
async function seedData009Authority(sandbox: TestSandbox): Promise<{
  authorityDir: string;
  qaS1Dir: string;
  qaS1SkillMd: string;
  qaS1SiblingFile: string;
  qaS1SiblingSha: string;
  otherSkillDir: string;
  otherSkillMdSha: string;
}> { // 构造权威源标准夹具与完整性基线
  const authorityDir = sandbox.paths.skillsAuthorityDir(); // 获取沙箱 ~/.agents/skills
  const qaS1Dir = path.join(authorityDir, "qa-s1"); // 主测技能目录
  const qaS1SkillMd = path.join(qaS1Dir, "SKILL.md"); // 主测 SKILL.md
  const qaS1SiblingDir = path.join(qaS1Dir, "references"); // 技能内附属子目录
  const qaS1SiblingFile = path.join(qaS1SiblingDir, "keep-me.md"); // 技能内其他文件（必须全程不变）
  const qaS1SiblingContent = "DO-NOT-TOUCH-SIBLING-FILE-v1\n"; // 附属文件固定内容

  const otherSkillDir = path.join(authorityDir, "qa-other"); // 第二技能目录（用于构造合法沙箱内漂移目标）
  const otherSkillMd = path.join(otherSkillDir, "SKILL.md"); // 第二技能 SKILL.md
  const otherSkillContent = "---\nname: qa-other\ndescription: Another authority skill\n---\nother-body\n"; // 第二技能内容

  await fs.mkdir(qaS1SiblingDir, { recursive: true }); // 创建主测技能与附属目录
  await fs.mkdir(otherSkillDir, { recursive: true }); // 创建第二技能目录
  await fs.writeFile(qaS1SkillMd, DATA_009_SKILL_MD, { mode: 0o644 }); // 写入 DATA-009 SKILL.md
  await fs.writeFile(qaS1SiblingFile, qaS1SiblingContent, { mode: 0o644 }); // 写入附属文件
  await fs.writeFile(otherSkillMd, otherSkillContent, { mode: 0o644 }); // 写入第二技能
  await fs.writeFile(path.join(authorityDir, ".DS_Store"), "mac-finder-noise"); // 写入系统隐藏文件验证扫描自动忽略

  return {
    authorityDir,
    qaS1Dir,
    qaS1SkillMd,
    qaS1SiblingFile,
    qaS1SiblingSha: sha256Buffer(qaS1SiblingContent),
    otherSkillDir,
    otherSkillMdSha: sha256Buffer(otherSkillContent),
  };
}

describe("M3 Skills 治理：5-CLI 软链矩阵、冲突零覆写保护与 SKILL.md 编辑", () => {
  it("TC-PCC-pcc-021：5 CLI 全部路径启停、断链/漂移修复、相对/绝对软链识别、AGY 只读多路径与 SKILL.md 编辑保真", async () => {
    const sandbox = await createTestSandbox({ runId: "m3-tc021" }); // 初始化独立隔离沙箱
    try {
      const seeded = await seedData009Authority(sandbox); // 预置权威源 DATA-009
      const server = sandbox.createServer({ autoStartHttp: false }); // 创建服务端运行时（无需占端口）
      await server.readyPromise; // 等待模块挂载就绪

      // 1. 在 5 个 CLI 初始布置混合状态：相对软链、绝对软链、断链、目标漂移、未链接
      const agyDir = getCliSkillsDir(sandbox, "agy"); // AGY 主软链目录 ~/.gemini/skills
      const codexDir = getCliSkillsDir(sandbox, "codex"); // Codex 技能目录
      const claudeDir = getCliSkillsDir(sandbox, "claude"); // Claude 技能目录
      const piDir = getCliSkillsDir(sandbox, "pi"); // Pi 技能目录
      const opencodeDir = getCliSkillsDir(sandbox, "opencode"); // OpenCode 技能目录

      await Promise.all([
        fs.mkdir(agyDir, { recursive: true }),
        fs.mkdir(codexDir, { recursive: true }),
        fs.mkdir(claudeDir, { recursive: true }),
        fs.mkdir(piDir, { recursive: true }),
        fs.mkdir(opencodeDir, { recursive: true }),
      ]); // 创建 5 CLI 技能目录

      // Codex 使用相对软链指向 ~/.agents/skills/qa-s1（对齐本机实测 ../../.agents/skills/...）
      const codexRelTarget = path.relative(codexDir, seeded.qaS1Dir); // 计算相对路径
      await fs.symlink(codexRelTarget, path.join(codexDir, "qa-s1")); // 布置相对软链 -> 应识别为 linked

      // OpenCode 使用绝对软链指向 ~/.agents/skills/qa-s1（对齐本机实测绝对路径）
      await fs.symlink(seeded.qaS1Dir, path.join(opencodeDir, "qa-s1")); // 布置绝对软链 -> 应识别为 linked

      // Claude 布置断链（指向沙箱内不存在目录）
      await fs.symlink(path.join(seeded.authorityDir, "nonexistent-skill"), path.join(claudeDir, "qa-s1")); // 应识别为 broken

      // Pi 布置漂移软链（指向沙箱内另一个合法技能 qa-other）
      await fs.symlink(seeded.otherSkillDir, path.join(piDir, "qa-s1")); // 应识别为 drifted

      // AGY 主目录未链接；同时在 AGY 其余只读路径与 skills.json 布置样本
      const agyConfigSkillsDir = path.join(sandbox.homeDir, ".gemini", "config", "skills"); // AGY 只读扩展路径 1
      const agyAntigravitySkillsDir = path.join(sandbox.homeDir, ".gemini", "antigravity", "skills"); // AGY 只读扩展路径 2
      const agySkillsJsonPath = path.join(sandbox.homeDir, ".gemini", "config", "skills.json"); // AGY 声明式配置
      await fs.mkdir(path.join(agyConfigSkillsDir, "qa-s1"), { recursive: true }); // 只读路径 1 放实体冲突目录
      await fs.writeFile(path.join(agyConfigSkillsDir, "qa-s1", "local.txt"), "agy-config-readonly"); // 写入特征字节
      await fs.mkdir(agyAntigravitySkillsDir, { recursive: true }); // 创建只读路径 2
      await fs.symlink(seeded.qaS1Dir, path.join(agyAntigravitySkillsDir, "qa-s1")); // 只读路径 2 放软链
      const agySkillsJsonRaw = JSON.stringify(
        { paths: [seeded.authorityDir], enabled: ["qa-s1"] },
        null,
        2,
      ); // 构造声明式 skills.json
      await fs.writeFile(agySkillsJsonPath, agySkillsJsonRaw, { mode: 0o644 }); // 写入 skills.json
      const agySkillsJsonSha = sha256Buffer(agySkillsJsonRaw); // 记录初始哈希确认只读 0 写入

      sandbox.clearWriteEvents(); // 清空夹具预置期写事件

      // 2. 验证只读扫描零写入且准确识别全部 5 CLI 状态与 AGY 只读扩展路径
      const listRes = await sandbox.host.invokeRpc<Record<string, never>, SkillsListOutput>("pcc.skills.list", {}); // 调用列表 RPC
      assert.equal(listRes.ok, true, "pcc.skills.list 应返回 ok=true");
      assert.equal(listRes.authorityDir, seeded.authorityDir, "authorityDir 必须指向沙箱权威源");
      assert.equal(sandbox.writeEvents.length, 0, "只读扫描 pcc.skills.list 必须 0 写盘");

      const qaS1 = listRes.skills.find((item) => item.slug === "qa-s1"); // 查找主测技能
      assert.ok(qaS1, "应扫描到权威源技能 qa-s1");
      assert.equal(qaS1.name, "qa-s1", "应解析 front matter name");
      assert.equal(qaS1.description, "QA synthetic skill for 5-CLI governance", "应解析 front matter description");
      assert.equal(qaS1.links.agy?.state, "unlinked", "AGY 主路径初始应为 unlinked");
      assert.equal(qaS1.links.agy?.linkPath, path.join(agyDir, "qa-s1"), "AGY 主软链路径必须固定为 ~/.gemini/skills/qa-s1");
      assert.equal(qaS1.links.codex?.state, "linked", "Codex 相对软链应准确识别为 linked");
      assert.equal(qaS1.links.opencode?.state, "linked", "OpenCode 绝对软链应准确识别为 linked");
      assert.equal(qaS1.links.claude?.state, "broken", "Claude 断链应识别为 broken");
      assert.equal(qaS1.links.pi?.state, "drifted", "Pi 指向其他技能的软链应识别为 drifted");

      const agyReadonly = await sandbox.host.invokeRpc<Record<string, never>, AgyReadonlyInfoOutput>(
        "pcc.skills.agy_readonly_info",
        {},
      ); // 查询 AGY 只读扩展路径与 skills.json
      assert.equal(agyReadonly.ok, true, "AGY 只读信息查询应成功");
      assert.equal(agyReadonly.primaryDir, agyDir, "AGY primaryDir 固定为 ~/.gemini/skills");
      assert.equal(agyReadonly.skillsJson.exists, true, "应识别 ~/.gemini/config/skills.json 存在");
      assert.equal(agyReadonly.skillsJson.validJson, true, "skills.json 应解析合法");
      assert.equal(agyReadonly.skillsJson.referencesAuthorityDir, true, "应识别 skills.json 引用权威目录");
      const configDirReport = agyReadonly.extraDirs.find((d) => d.dirPath === agyConfigSkillsDir); // 检索扩展目录 1
      assert.ok(configDirReport?.exists, "应检出 ~/.gemini/config/skills/");
      assert.equal(configDirReport?.entries.find((e) => e.slug === "qa-s1")?.state, "conflict_dir", "应只读标出扩展路径中的实体目录冲突");
      const agDirReport = agyReadonly.extraDirs.find((d) => d.dirPath === agyAntigravitySkillsDir); // 检索扩展目录 2
      assert.ok(agDirReport?.exists, "应检出 ~/.gemini/antigravity/skills/");
      assert.equal(agDirReport?.entries.find((e) => e.slug === "qa-s1")?.state, "linked", "应只读标出 antigravity 目录内软链");
      assert.equal(sandbox.writeEvents.length, 0, "AGY 只读展示必须严格 0 写盘");

      // 3. 在 5 个 CLI 全部覆盖：修复断链/漂移、启停软链并验证权威源始终完好
      // 3a. 显式修复 Claude 断链与 Pi 漂移软链
      const repairClaude = await sandbox.host.invokeRpc<
        { slug: string; targetId: SkillCliTarget },
        { ok: boolean; state?: string; code?: string }
      >("pcc.skills.repair_link", { slug: "qa-s1", targetId: "claude" }); // 修复 Claude 断链
      assert.equal(repairClaude.ok, true, "修复 Claude 断链应成功");
      assert.equal(repairClaude.state, "linked", "修复后 Claude 状态应为 linked");

      const repairPi = await sandbox.host.invokeRpc<
        { slug: string; targetId: SkillCliTarget },
        { ok: boolean; state?: string; code?: string }
      >("pcc.skills.repair_link", { slug: "qa-s1", targetId: "pi" }); // 修复 Pi 漂移软链
      assert.equal(repairPi.ok, true, "修复 Pi 漂移软链应成功");
      assert.equal(repairPi.state, "linked", "修复后 Pi 状态应为 linked");

      const realAuthQaS1 = await fs.realpath(seeded.qaS1Dir); // 权威源真实路径基准

      // 3b. 对全部 5 CLI 执行启用 -> 核验 lstat/realpath -> 关闭 -> 核验仅删软链不删权威源 -> 再启用
      for (const targetId of SKILL_CLI_TARGETS) {
        const linkPath = path.join(getCliSkillsDir(sandbox, targetId), "qa-s1"); // 目标软链路径

        // 启用（已链接时保持幂等）
        const enableRes = await sandbox.host.invokeRpc<
          { slug: string; targetId: SkillCliTarget; enabled: boolean },
          { ok: boolean; state?: string }
        >("pcc.skills.toggle_link", { slug: "qa-s1", targetId, enabled: true });
        assert.equal(enableRes.ok, true, `${targetId} 启用软链应成功`);
        assert.equal(enableRes.state, "linked", `${targetId} 启用后状态应为 linked`);

        const st = await fs.lstat(linkPath); // 使用 lstat 核验符号链接类型
        assert.equal(st.isSymbolicLink(), true, `${targetId} 启用后必须为符号链接`);
        assert.equal(await fs.realpath(linkPath), realAuthQaS1, `${targetId} realpath 必须指向权威源 qa-s1`);

        // 关闭（仅删除软链本身，绝不删除权威源）
        const disableRes = await sandbox.host.invokeRpc<
          { slug: string; targetId: SkillCliTarget; enabled: boolean },
          { ok: boolean; state?: string }
        >("pcc.skills.toggle_link", { slug: "qa-s1", targetId, enabled: false });
        assert.equal(disableRes.ok, true, `${targetId} 关闭软链应成功`);
        assert.equal(disableRes.state, "unlinked", `${targetId} 关闭后状态应为 unlinked`);
        await assert.rejects(() => fs.lstat(linkPath), { code: "ENOENT" }, `${targetId} 关闭后软链应已移除`);
        assert.equal((await fs.stat(seeded.qaS1SkillMd)).isFile(), true, `${targetId} 关闭绝不可删除权威源 SKILL.md`);

        // 重新启用验证 unlinked -> linked 完整闭环
        const reEnableRes = await sandbox.host.invokeRpc<
          { slug: string; targetId: SkillCliTarget; enabled: boolean },
          { ok: boolean; state?: string }
        >("pcc.skills.toggle_link", { slug: "qa-s1", targetId, enabled: true });
        assert.equal(reEnableRes.ok, true, `${targetId} 重新启用应成功`);
        assert.equal(await fs.realpath(linkPath), realAuthQaS1, `${targetId} 重新启用后应再次指向权威源`);
      }

      // 确认 AGY 只读目录与 skills.json 在启停操作后 0 修改
      assert.equal(
        sha256Buffer(await fs.readFile(agySkillsJsonPath)),
        agySkillsJsonSha,
        "AGY skills.json 必须保持只读 0 字节变动",
      );
      assert.equal(
        await fs.readFile(path.join(agyConfigSkillsDir, "qa-s1", "local.txt"), "utf8"),
        "agy-config-readonly",
        "AGY 扩展只读目录内实体文件不得受影响",
      );

      // 4. SKILL.md 在线读取、合法编辑保存（保留未知 front matter）、非法 front matter 拒绝与零修改校验
      const readRes = await sandbox.host.invokeRpc<
        { slug: string },
        { ok: true; slug: string; rawContent: string; body: string }
      >("pcc.skills.read_doc", { slug: "qa-s1" }); // 读取 SKILL.md
      assert.equal(readRes.ok, true, "读取 SKILL.md 应成功");
      assert.equal(readRes.rawContent, DATA_009_SKILL_MD, "rawContent 应与磁盘原文件一致");
      assert.equal(readRes.body, "old-body\n", "body 应剥离 front matter 返回正文");

      // 4a. 编辑正文 old-body -> new-body，核对原 front matter（含未知字段与注释）100% 原样保留
      const saveBodyRes = await sandbox.host.invokeRpc<
        { slug: string; body: string },
        { ok: boolean; code?: string }
      >("pcc.skills.save_doc", { slug: "qa-s1", body: "new-body\n" }); // 仅修改正文
      assert.equal(saveBodyRes.ok, true, "合法正文编辑应保存成功");
      const afterBodySave = await fs.readFile(seeded.qaS1SkillMd, "utf8"); // 回读磁盘内容
      assert.equal(
        afterBodySave,
        `---\n${DATA_009_FRONT_MATTER}\n---\nnew-body\n`,
        "编辑正文必须原样保留原始 front matter（含 custom_owner/priority/tags 与注释）",
      );
      const savedSha = sha256Buffer(afterBodySave); // 记录已保存文件 SHA-256

      // 4b. 非法 front matter（空 name / 空 description / 畸形内联 YAML）全部拒绝且原文件 0 字节变动
      const invalidNameRes = await sandbox.host.invokeRpc<
        { slug: string; body: string; name?: string },
        { ok: boolean; code?: string; message?: string }
      >("pcc.skills.save_doc", { slug: "qa-s1", body: "should-not-write", name: "   " }); // 空 name 拒绝
      assert.equal(invalidNameRes.ok, false, "空白 name 必须拒绝保存");
      assert.equal(invalidNameRes.code, "INVALID_FRONT_MATTER", "应返回 INVALID_FRONT_MATTER 错误码");
      assert.equal(sha256Buffer(await fs.readFile(seeded.qaS1SkillMd)), savedSha, "拒绝后原文件 SHA-256 必须 0 变动");

      const invalidDescRes = await sandbox.host.invokeRpc<
        { slug: string; body: string; description?: string },
        { ok: boolean; code?: string }
      >("pcc.skills.save_doc", { slug: "qa-s1", body: "should-not-write", description: "" }); // 空 description 拒绝
      assert.equal(invalidDescRes.ok, false, "空 description 必须拒绝保存");
      assert.equal(invalidDescRes.code, "INVALID_FRONT_MATTER", "空 description 应返回 INVALID_FRONT_MATTER");
      assert.equal(sha256Buffer(await fs.readFile(seeded.qaS1SkillMd)), savedSha, "拒绝后原文件 SHA-256 必须 0 变动");

      const malformedRawRes = await sandbox.host.invokeRpc<
        { slug: string; body: string },
        { ok: boolean; code?: string }
      >("pcc.skills.save_doc", { slug: "qa-s1", body: "---\nname: [unclosed\n---\nbody\n" }); // 畸形 YAML front matter 拒绝
      assert.equal(malformedRawRes.ok, false, "畸形 YAML front matter 必须拒绝保存");
      assert.equal(malformedRawRes.code, "INVALID_FRONT_MATTER", "畸形 YAML 应返回 INVALID_FRONT_MATTER");
      assert.equal(sha256Buffer(await fs.readFile(seeded.qaS1SkillMd)), savedSha, "畸形保存失败后原文件 0 变动");

      const missingDescRawRes = await sandbox.host.invokeRpc<
        { slug: string; body: string },
        { ok: boolean; code?: string }
      >("pcc.skills.save_doc", { slug: "qa-s1", body: "---\nname: qa-s1\n---\nbody\n" }); // 缺必填 description 拒绝
      assert.equal(missingDescRawRes.ok, false, "缺少必填 description 的 front matter 必须拒绝保存");
      assert.equal(sha256Buffer(await fs.readFile(seeded.qaS1SkillMd)), savedSha, "缺少必填字段失败后原文件 0 变动");

      // 4c. 合法显式修改 description 时仍保留未知字段与注释
      const updateDescRes = await sandbox.host.invokeRpc<
        { slug: string; body: string; description: string },
        { ok: boolean }
      >("pcc.skills.save_doc", {
        slug: "qa-s1",
        body: "new-body-v2\n",
        description: "Updated QA description",
      }); // 显式更新 description
      assert.equal(updateDescRes.ok, true, "合法显式修改 description 应成功");
      const afterDescSave = await fs.readFile(seeded.qaS1SkillMd, "utf8"); // 回读磁盘
      assert.ok(afterDescSave.includes("description: Updated QA description"), "应更新 description");
      assert.ok(afterDescSave.includes("custom_owner: qa-team"), "应保留未知标量字段 custom_owner");
      assert.ok(afterDescSave.includes("  - governance"), "应保留未知列表字段 tags");
      assert.ok(afterDescSave.includes("# preserve this custom yaml comment"), "应保留注释");
      assert.ok(afterDescSave.endsWith("new-body-v2\n"), "应保存更新后的正文");

      // 4d. 权威目录内其他文件与另一技能必须 100% 字节原样不变
      assert.equal(
        sha256Buffer(await fs.readFile(seeded.qaS1SiblingFile)),
        seeded.qaS1SiblingSha,
        "权威技能目录下其他附属文件 SHA-256 必须不变",
      );
      assert.equal(
        sha256Buffer(await fs.readFile(path.join(seeded.otherSkillDir, "SKILL.md"))),
        seeded.otherSkillMdSha,
        "权威目录内其他技能 SKILL.md SHA-256 必须不变",
      );
    } finally {
      await sandbox.cleanup(); // 严格执行沙箱与根外哨兵清理核验
    }
  });

  it("TC-PCC-pcc-022：实体目录/普通文件冲突零覆写保护、TOCTOU EEXIST 竞态拦截与沙箱防逃逸", async () => {
    const sandbox = await createTestSandbox({ runId: "m3-tc022" }); // 初始化独立隔离沙箱
    try {
      const seeded = await seedData009Authority(sandbox); // 预置权威源 DATA-009
      const server = sandbox.createServer({ autoStartHttp: false }); // 创建服务端运行时
      await server.readyPromise; // 等待挂载就绪

      // 1. 构造两类真实冲突路径：Claude 下为实体目录冲突，Codex 下为普通文件冲突
      const claudeDir = getCliSkillsDir(sandbox, "claude"); // Claude 技能目录
      const conflictDirPath = path.join(claudeDir, "qa-s1"); // 实体目录冲突路径
      const conflictDirSubDir = path.join(conflictDirPath, "nested"); // 实体目录内嵌套子目录
      const conflictDirFile = path.join(conflictDirSubDir, "user-note.txt"); // 实体目录内用户重要文件
      const conflictDirBytes = Buffer.from("USER-OWNED-DIR-CONTENT-0xDEADBEEF\n", "utf8"); // 特征字节
      await fs.mkdir(conflictDirSubDir, { recursive: true }); // 创建实体目录与嵌套子目录
      await fs.writeFile(conflictDirFile, conflictDirBytes, { mode: 0o640 }); // 写入特征文件
      await fs.chmod(conflictDirPath, 0o750); // 设定明确目录权限位
      const conflictDirFileSha = sha256Buffer(conflictDirBytes); // 记录文件 SHA-256
      const conflictDirMode = await statPermissionMode(conflictDirPath); // 记录目录权限位
      const conflictDirFileMode = await statPermissionMode(conflictDirFile); // 记录文件权限位

      const codexDir = getCliSkillsDir(sandbox, "codex"); // Codex 技能目录
      const conflictFilePath = path.join(codexDir, "qa-s1"); // 普通文件冲突路径
      const conflictFileBytes = Buffer.from("USER-OWNED-REGULAR-FILE-PAYLOAD-9981\n", "utf8"); // 特征字节
      await fs.mkdir(codexDir, { recursive: true }); // 创建父目录
      await fs.writeFile(conflictFilePath, conflictFileBytes, { mode: 0o640 }); // 写入普通文件冲突
      const conflictFileSha = sha256Buffer(conflictFileBytes); // 记录普通文件 SHA-256
      const conflictFileMode = await statPermissionMode(conflictFilePath); // 记录普通文件权限位

      // 2. 验证扫描准确区分 conflict_dir 与 conflict_file
      const scanRes = await sandbox.host.invokeRpc<Record<string, never>, SkillsListOutput>("pcc.skills.list", {});
      const qaS1 = scanRes.skills.find((s) => s.slug === "qa-s1");
      assert.ok(qaS1, "应扫描到 qa-s1");
      assert.equal(qaS1.links.claude?.state, "conflict_dir", "实体目录必须标记为 conflict_dir");
      assert.equal(qaS1.links.claude?.linkPath, conflictDirPath, "应返回精确冲突目录路径");
      assert.equal(qaS1.links.codex?.state, "conflict_file", "普通文件必须标记为 conflict_file");
      assert.equal(qaS1.links.codex?.linkPath, conflictFilePath, "应返回精确冲突文件路径");

      sandbox.clearWriteEvents(); // 清空基线写事件

      // 3. 对实体目录与普通文件分别尝试启用、禁用与修复，全部必须拒绝且 0 unlink/rm、100% 字节与权限保留
      for (const op of [
        { name: "pcc.skills.toggle_link", input: { slug: "qa-s1", targetId: "claude", enabled: true } },
        { name: "pcc.skills.toggle_link", input: { slug: "qa-s1", targetId: "claude", enabled: false } },
        { name: "pcc.skills.repair_link", input: { slug: "qa-s1", targetId: "claude" } },
      ]) {
        const res = await sandbox.host.invokeRpc<typeof op.input, { ok: boolean; code?: string; message?: string }>(
          op.name,
          op.input,
        );
        assert.equal(res.ok, false, `对实体目录执行 ${op.name} 必须拒绝`);
        assert.equal(res.code, "SKILL_PATH_CONFLICT", `实体目录拒绝码应为 SKILL_PATH_CONFLICT`);
        assert.ok(res.message?.includes(conflictDirPath), "错误消息必须包含精确冲突目录路径");
        assert.ok(res.message?.includes("conflict_dir") || res.message?.includes("实体目录"), "错误消息必须指明冲突类型");
      }

      for (const op of [
        { name: "pcc.skills.toggle_link", input: { slug: "qa-s1", targetId: "codex", enabled: true } },
        { name: "pcc.skills.toggle_link", input: { slug: "qa-s1", targetId: "codex", enabled: false } },
        { name: "pcc.skills.repair_link", input: { slug: "qa-s1", targetId: "codex" } },
      ]) {
        const res = await sandbox.host.invokeRpc<typeof op.input, { ok: boolean; code?: string; message?: string }>(
          op.name,
          op.input,
        );
        assert.equal(res.ok, false, `对普通文件执行 ${op.name} 必须拒绝`);
        assert.equal(res.code, "SKILL_PATH_CONFLICT", `普通文件拒绝码应为 SKILL_PATH_CONFLICT`);
        assert.ok(res.message?.includes(conflictFilePath), "错误消息必须包含精确冲突文件路径");
        assert.ok(res.message?.includes("conflict_file") || res.message?.includes("普通文件"), "错误消息必须指明冲突类型");
      }

      // 核验实体目录与普通文件内容、权限、子目录清单 100% 原样保留且 unlink 次数 = 0
      assert.equal(
        sandbox.writeEvents.filter((e) => e.action === "unlink").length,
        0,
        "面对实体冲突时 unlink 写事件次数必须严格为 0",
      );
      assert.equal((await fs.lstat(conflictDirPath)).isDirectory(), true, "实体目录不得被替换为软链");
      assert.deepEqual(await fs.readdir(conflictDirPath), ["nested"], "实体目录子目录清单必须原样保留");
      assert.equal(sha256Buffer(await fs.readFile(conflictDirFile)), conflictDirFileSha, "实体目录内文件 SHA-256 必须不变");
      assert.equal(await statPermissionMode(conflictDirPath), conflictDirMode, "实体目录权限位必须不变");
      assert.equal(await statPermissionMode(conflictDirFile), conflictDirFileMode, "实体目录内文件权限位必须不变");

      assert.equal((await fs.lstat(conflictFilePath)).isFile(), true, "普通文件不得被替换为软链");
      assert.equal(sha256Buffer(await fs.readFile(conflictFilePath)), conflictFileSha, "普通文件 SHA-256 必须不变");
      assert.equal(await statPermissionMode(conflictFilePath), conflictFileMode, "普通文件权限位必须不变");

      // 4. TOCTOU 竞态测试 A：在 lstat 确认 ENOENT 后、排他 fs.symlink 之前，通过 barrier 抢先创建同名普通文件
      const piDir = getCliSkillsDir(sandbox, "pi"); // Pi 技能目录
      const raceFilePath = path.join(piDir, "qa-s1"); // 竞态普通文件路径
      const raceFileBytes = Buffer.from("TOCTOU-RACE-REGULAR-FILE-BYTES\n", "utf8"); // 竞态文件特征字节
      const raceFileSha = sha256Buffer(raceFileBytes); // 预期 SHA-256
      await fs.mkdir(piDir, { recursive: true }); // 确保父目录存在

      sandbox.clearWriteEvents(); // 清空写事件用于精确计数
      const removeRaceFileRule = sandbox.faults.addRule({
        stage: "file_write", // 在 lstat 确认不存在之后、fs.symlink 之前触发
        targetId: "pi",
        filePath: raceFilePath,
        maxHits: 1,
        onHit: async () => {
          await fs.writeFile(raceFilePath, raceFileBytes, { mode: 0o644 }); // 模拟并发进程抢先落盘普通文件
        },
      });
      try {
        const raceFileRes = await sandbox.host.invokeRpc<
          { slug: string; targetId: SkillCliTarget; enabled: boolean },
          { ok: boolean; code?: string; message?: string }
        >("pcc.skills.toggle_link", { slug: "qa-s1", targetId: "pi", enabled: true });
        assert.equal(raceFileRes.ok, false, "EEXIST 竞态（普通文件）必须明确失败");
        assert.equal(raceFileRes.code, "SKILL_PATH_CONFLICT", "EEXIST 竞态应返回 SKILL_PATH_CONFLICT");
        assert.ok(raceFileRes.message?.includes(raceFilePath), "EEXIST 拒绝消息必须含精确冲突路径");
        assert.equal(
          sandbox.writeEvents.filter((e) => e.action === "unlink").length,
          0,
          "EEXIST 竞态下绝不可调用 unlink/rm（次数必须为 0）",
        );
        assert.equal((await fs.lstat(raceFilePath)).isFile(), true, "竞态创建的普通文件必须原样保留");
        assert.equal(sha256Buffer(await fs.readFile(raceFilePath)), raceFileSha, "竞态普通文件字节必须 100% 不变");
      } finally {
        removeRaceFileRule(); // 卸载故障规则
      }

      // 5. TOCTOU 竞态测试 B：在 lstat 确认 ENOENT 后、排他 fs.symlink 之前，通过 barrier 抢先创建同名实体目录
      const opencodeDir = getCliSkillsDir(sandbox, "opencode"); // OpenCode 技能目录
      const raceDirPath = path.join(opencodeDir, "qa-s1"); // 竞态实体目录路径
      const raceDirInnerFile = path.join(raceDirPath, "marker.txt"); // 竞态目录内文件
      const raceDirInnerBytes = Buffer.from("TOCTOU-RACE-DIR-MARKER\n", "utf8"); // 特征字节
      const raceDirInnerSha = sha256Buffer(raceDirInnerBytes); // 预期 SHA-256
      await fs.mkdir(opencodeDir, { recursive: true }); // 确保父目录存在

      sandbox.clearWriteEvents(); // 清空写事件
      const removeRaceDirRule = sandbox.faults.addRule({
        stage: "file_write", // 在 lstat 确认不存在之后、fs.symlink 之前触发
        targetId: "opencode",
        filePath: raceDirPath,
        maxHits: 1,
        onHit: async () => {
          await fs.mkdir(raceDirPath, { recursive: true }); // 抢先创建实体目录
          await fs.writeFile(raceDirInnerFile, raceDirInnerBytes, { mode: 0o644 }); // 写入目录内文件
        },
      });
      try {
        const raceDirRes = await sandbox.host.invokeRpc<
          { slug: string; targetId: SkillCliTarget; enabled: boolean },
          { ok: boolean; code?: string; message?: string }
        >("pcc.skills.toggle_link", { slug: "qa-s1", targetId: "opencode", enabled: true });
        assert.equal(raceDirRes.ok, false, "EEXIST 竞态（实体目录）必须明确失败");
        assert.equal(raceDirRes.code, "SKILL_PATH_CONFLICT", "EEXIST 目录竞态应返回 SKILL_PATH_CONFLICT");
        assert.ok(raceDirRes.message?.includes(raceDirPath), "EEXIST 拒绝消息必须含精确目录路径");
        assert.equal(
          sandbox.writeEvents.filter((e) => e.action === "unlink").length,
          0,
          "EEXIST 目录竞态下 unlink/rm 次数必须严格为 0",
        );
        assert.equal((await fs.lstat(raceDirPath)).isDirectory(), true, "竞态创建的实体目录必须原样保留");
        assert.equal(sha256Buffer(await fs.readFile(raceDirInnerFile)), raceDirInnerSha, "竞态目录内文件字节必须 100% 不变");
      } finally {
        removeRaceDirRule(); // 卸载故障规则
      }

      // 6. 路径穿越与沙箱逃逸拦截：非法 slug 与指向沙箱外的符号链接父目录均被阻断
      const traversalRes = await sandbox.host.invokeRpc<
        { slug: string; targetId: SkillCliTarget; enabled: boolean },
        { ok: boolean; code?: string }
      >("pcc.skills.toggle_link", { slug: "../outside", targetId: "agy", enabled: true });
      assert.equal(traversalRes.ok, false, "包含路径穿越的 slug 必须被拒绝");
      assert.equal(traversalRes.code, "INVALID_SKILL_SLUG", "非法 slug 应返回 INVALID_SKILL_SLUG");

      // 在 AGY 技能目录位置布置指向沙箱外哨兵目录的符号链接，验证 SandboxPathGuard 阻断逃逸
      const agyDir = getCliSkillsDir(sandbox, "agy"); // ~/.gemini/skills
      await fs.mkdir(path.dirname(agyDir), { recursive: true }); // 创建 ~/.gemini
      await fs.symlink(sandbox.sentinel.dirPath, agyDir); // 将 ~/.gemini/skills 指向根外哨兵目录
      const escapeRes = await sandbox.host.invokeRpc<
        { slug: string; targetId: SkillCliTarget; enabled: boolean },
        { ok: boolean; code?: string; message?: string }
      >("pcc.skills.toggle_link", { slug: "qa-s1", targetId: "agy", enabled: true });
      assert.equal(escapeRes.ok, false, "父目录软链指向沙箱外时必须被 SandboxPathGuard 拦截");
      assert.equal(escapeRes.code, "SANDBOX_ESCAPE_BLOCKED", "越界写入必须返回 SANDBOX_ESCAPE_BLOCKED");
      assert.equal(seeded.qaS1SkillMd.endsWith("SKILL.md"), true, "权威源路径保持不变");
    } finally {
      await sandbox.cleanup(); // 清理沙箱并断言根外哨兵 0 字节变动
    }
  });

  it("CR-S14：严格递归校验未知嵌套 YAML（未闭合流集合/引号/缩进/重复键/非字符串必填字段）拒写且原文件零变动", async () => {
    const sandbox = await createTestSandbox({ runId: "cr-s14-yaml" }); // 初始化独立隔离沙箱
    try {
      const seeded = await seedData009Authority(sandbox); // 预置权威源 DATA-009
      const server = sandbox.createServer({ autoStartHttp: false }); // 创建服务端运行时
      await server.readyPromise; // 等待挂载就绪

      const origSha = sha256Buffer(await fs.readFile(seeded.qaS1SkillMd)); // 记录原 SKILL.md SHA-256

      // 构造 6 类嵌套/类型非法 YAML 载荷，全部必须返回 INVALID_FRONT_MATTER 且原文件 0 字节变动
      const invalidCases: Array<{ label: string; body: string }> = [
        {
          label: "嵌套未知字段含未闭合流数组",
          body: "---\nname: qa-s1\ndescription: ok\nmetadata:\n  broken: [a, b\n---\nbody\n",
        },
        {
          label: "嵌套未知字段含未闭合流对象",
          body: "---\nname: qa-s1\ndescription: ok\nmetadata:\n  nested:\n    obj: {k: 1\n---\nbody\n",
        },
        {
          label: "嵌套序列项含未闭合双引号",
          body: '---\nname: qa-s1\ndescription: ok\ntags:\n  - "unclosed-quote\n---\nbody\n',
        },
        {
          label: "嵌套子树含同级重复键",
          body: "---\nname: qa-s1\ndescription: ok\nmetadata:\n  owner: a\n  owner: b\n---\nbody\n",
        },
        {
          label: "嵌套映射子树含非法裸文本行",
          body: "---\nname: qa-s1\ndescription: ok\nmetadata:\n  owner: a\n  not-a-kv-or-seq\n---\nbody\n",
        },
        {
          label: "嵌套未知字段含非法紧凑映射 label: one: two",
          body: "---\nname: qa-s1\ndescription: ok\nmetadata:\n  label: one: two\n---\nbody\n",
        },
        {
          label: "必填 name 为非字符串数值标量",
          body: "---\nname: 12345\ndescription: ok\n---\nbody\n",
        },
        {
          label: "必填 description 为布尔标量",
          body: "---\nname: qa-s1\ndescription: true\n---\nbody\n",
        },
      ];

      for (const tc of invalidCases) { // 逐项验证严拒与原哈希零变动
        const res = await sandbox.host.invokeRpc<{ slug: string; body: string }, { ok: boolean; code?: string }>(
          "pcc.skills.save_doc",
          { slug: "qa-s1", body: tc.body },
        );
        assert.equal(res.ok, false, `CR-S14 [${tc.label}] 必须拒绝写入`);
        assert.equal(res.code, "INVALID_FRONT_MATTER", `CR-S14 [${tc.label}] 必须返回 INVALID_FRONT_MATTER`);
        assert.equal(
          sha256Buffer(await fs.readFile(seeded.qaS1SkillMd)),
          origSha,
          `CR-S14 [${tc.label}] 拒写后原文件 SHA-256 必须 0 变动`,
        );
      }

      // 正例：合法深层嵌套映射 + 闭合多行流数组 + 行内映射序列应正常通过，且再次仅编辑正文时 100% 字节保真
      const validComplexFm = [
        "name: qa-s1",
        'description: "valid nested yaml"',
        "metadata:",
        "  inline_arr: [alpha, beta]",
        "  nested_map:",
        "    obj: {a: 1, b: [true, 'x']}",
        "  rules:",
        "    - id: r1",
        "      enabled: true",
      ].join("\n");
      const saveValid = await sandbox.host.invokeRpc<{ slug: string; body: string }, { ok: boolean }>(
        "pcc.skills.save_doc",
        { slug: "qa-s1", body: `---\n${validComplexFm}\n---\ninitial-body\n` },
      );
      assert.equal(saveValid.ok, true, "CR-S14：合法复杂嵌套 YAML 必须允许保存");

      const saveBodyOnly = await sandbox.host.invokeRpc<{ slug: string; body: string }, { ok: boolean }>(
        "pcc.skills.save_doc",
        { slug: "qa-s1", body: "updated-body-only\n" },
      );
      assert.equal(saveBodyOnly.ok, true, "CR-S14：仅改正文应成功");
      const finalDisk = await fs.readFile(seeded.qaS1SkillMd, "utf8");
      assert.equal(finalDisk, `---\n${validComplexFm}\n---\nupdated-body-only\n`, "CR-S14：原始 front matter 字节必须 100% 原样保留");
    } finally {
      await sandbox.cleanup(); // 清理沙箱并断言根外哨兵 0 字节变动
    }
  });
});
