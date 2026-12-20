import assert from "node:assert/strict"; // 引入严格断言校验 Skill 新建、路径穿越阻断与 YAML 防注入
import fs from "node:fs/promises"; // 引入异步文件系统 API 构造测试夹具与核验磁盘状态
import os from "node:os"; // 引入系统临时目录构造权威源软链逃逸负例
import path from "node:path"; // 引入路径工具
import { describe, it } from "node:test"; // 引入 Node 原生测试运行器
import { sha256Buffer } from "../../server/core/atomic-fs"; // 引入 SHA-256 校验原文件零变动
import { parseSkillDocument } from "../../server/modules/skills/doc-editor"; // 引入严格 YAML front matter 解析器验证安全转义
import { pccContracts } from "../../shared/rpc"; // 引入契约收敛导出
import { createTestSandbox } from "../core/helpers/sandbox"; // 引入隔离沙箱

// B1b 单测：覆盖 pcc.skills.create_doc 正常新建、可选软链（严拒只读 agy）、路径穿越/隐藏点名阻断、软链逃逸 authoritative root 拦截、已存在目录/文件防覆盖、YAML front matter 换行注入安全转义

type SkillCreateOutput =
  | {
      ok: true;
      skillId: string;
      path: string;
      linkResults: Array<{ target: "agy" | "codex" | "claude" | "pi" | "opencode"; ok: boolean; error?: string }>;
    }
  | { ok: false; code: string; message: string };

describe("B1b · pcc.skills.create_doc 安全新建 Skill 模板与可选软链", () => {
  it("契约纳入 pccContracts，正常新建 Skill 并按 linkTargets 建链（严格拒绝只读 agy 写操作）", async () => {
    assert.equal(pccContracts.skillsCreateDoc.name, "pcc.skills.create_doc");

    const sandbox = await createTestSandbox({ runId: "b1b-skills-create-ok" });
    try {
      const runtime = sandbox.createServer({ autoStartHttp: false });
      await runtime.readyPromise;
      sandbox.clearWriteEvents();

      const res = await sandbox.host.invokeRpc<unknown, SkillCreateOutput>("pcc.skills.create_doc", {
        slug: "demo_skill-01",
        name: "Demo Skill",
        description: "用于验证 B1b 新建模板与软链",
        body: "# Demo Skill\n\nHello world.",
        linkTargets: ["codex", "claude", "agy", "codex"], // 含重复与只读 agy
      });

      assert.equal(res.ok, true, `create_doc 必须成功: ${JSON.stringify(res)}`);
      if (!res.ok) return;

      const expectedFile = path.join(sandbox.paths.skillsAuthorityDir(), "demo_skill-01", "SKILL.md");
      assert.equal(res.skillId, "demo_skill-01");
      assert.equal(res.path, expectedFile);

      // 验证写入的 SKILL.md 可经严格 YAML 解析器通过且正文完整
      const rawContent = await fs.readFile(expectedFile, "utf8");
      const parsed = parseSkillDocument(rawContent);
      assert.equal(parsed.ok, true);
      if (parsed.ok) {
        assert.equal(parsed.doc.frontMatter.name, "Demo Skill");
        assert.equal(parsed.doc.frontMatter.description, "用于验证 B1b 新建模板与软链");
        assert.deepEqual(parsed.doc.frontMatter.keys, ["name", "description"]);
        assert.equal(parsed.doc.body, "# Demo Skill\n\nHello world.\n");
      }

      // 验证 linkResults：codex 与 claude 成功，只读 agy 明确拒绝且 ~/.gemini/skills 零写入
      assert.equal(res.linkResults.length, 3, "重复 target 必须去重");
      const byTarget = new Map(res.linkResults.map((r) => [r.target, r]));
      assert.equal(byTarget.get("codex")?.ok, true);
      assert.equal(byTarget.get("claude")?.ok, true);
      assert.equal(byTarget.get("agy")?.ok, false, "只读目标 agy 必须被拒绝建链");
      assert.ok((byTarget.get("agy")?.error ?? "").length > 0);

      // 核对真实文件系统软链指向与 agy 目录不存在该条目
      const codexLink = path.join(sandbox.paths.codexSkillsDir(), "demo_skill-01");
      const claudeLink = path.join(sandbox.paths.claudeSkillsDir(), "demo_skill-01");
      const agyLink = path.join(sandbox.paths.agySkillsDir(), "demo_skill-01");
      assert.equal((await fs.lstat(codexLink)).isSymbolicLink(), true);
      assert.equal((await fs.lstat(claudeLink)).isSymbolicLink(), true);
      assert.equal(await fs.realpath(codexLink), await fs.realpath(path.dirname(expectedFile)));
      await assert.rejects(
        () => fs.lstat(agyLink),
        (err: NodeJS.ErrnoException) => err.code === "ENOENT",
        "只读 agy 目录下严禁写入任何软链或文件",
      );
    } finally {
      await sandbox.cleanup();
    }
  });

  it("负例：严格阻断路径穿越 slug、隐藏点名、已存在目录/文件防覆盖、YAML 换行注入转义与权威源软链逃逸", async () => {
    const sandbox = await createTestSandbox({ runId: "b1b-skills-create-neg" });
    try {
      const runtime = sandbox.createServer({ autoStartHttp: false });
      await runtime.readyPromise;
      sandbox.clearWriteEvents();

      // 1) 路径穿越、空串、隐藏点名、大小写、超长 slug 全部返回 INVALID_SKILL_SLUG 且零写盘
      const badSlugs = [
        "../escape",
        "../../etc/passwd",
        "a/b",
        "a\\b",
        "",
        ".hidden",
        "..dot",
        "-leading-dash",
        "_leading-underscore",
        "UpperCase",
        "has space",
        "a".repeat(65),
      ];
      for (const badSlug of badSlugs) {
        const res = await sandbox.host.invokeRpc<unknown, SkillCreateOutput>("pcc.skills.create_doc", {
          slug: badSlug,
          name: "Bad",
          description: "Bad slug",
          body: "body",
        });
        assert.equal(res.ok, false, `非法 slug "${badSlug}" 必须拒绝`);
        if (!res.ok) assert.equal(res.code, "INVALID_SKILL_SLUG");
      }
      assert.equal(sandbox.writeEvents.length, 0, "所有非法 slug 拒绝分支必须零写盘");

      // 2) YAML front matter 换行注入与 --- 围栏逃逸：安全单行双引号转义，绝不注入多余顶层键
      const injectedName = "SafeName\ninjected_key: hacked\n---\n# fake-body";
      const injectedDesc = "Line1\n---\nother_key: 123";
      const escapedRes = await sandbox.host.invokeRpc<unknown, SkillCreateOutput>("pcc.skills.create_doc", {
        slug: "yaml-safe-skill",
        name: injectedName,
        description: injectedDesc,
        body: "Real Body Content",
      });
      assert.equal(escapedRes.ok, true, `含特殊字符与换行的元数据应安全转义写入: ${JSON.stringify(escapedRes)}`);
      if (!escapedRes.ok) return;

      const escapedRaw = await fs.readFile(escapedRes.path, "utf8");
      const escapedParsed = parseSkillDocument(escapedRaw);
      assert.equal(escapedParsed.ok, true, "转义后的 SKILL.md 必须通过严格 yaml.parseDocument 校验");
      if (escapedParsed.ok) {
        assert.deepEqual(
          escapedParsed.doc.frontMatter.keys,
          ["name", "description"],
          "严禁注入 injected_key 或 other_key 顶层字段",
        );
        assert.equal(escapedParsed.doc.frontMatter.name, injectedName);
        assert.equal(escapedParsed.doc.frontMatter.description, injectedDesc);
        assert.equal(escapedParsed.doc.body, "Real Body Content\n");
      }

      // 2b. P2-3 回归：YAML 1.2 数值与特殊字面量（-1 / 1e5 / 0x10 / .inf / .nan）必须安全加引号且解析回字符串
      const yamlLiterals = ["-1", "1e5", "0x10", ".inf", ".nan"];
      for (let i = 0; i < yamlLiterals.length; i += 1) {
        const lit = yamlLiterals[i]!;
        const litSlug = `yaml-lit-${i}`;
        const litRes = await sandbox.host.invokeRpc<unknown, SkillCreateOutput>("pcc.skills.create_doc", {
          slug: litSlug,
          name: lit,
          description: lit,
          body: "Literal test",
        });
        assert.equal(litRes.ok, true, `YAML 字面量 "${lit}" 必须被安全编码为字符串: ${JSON.stringify(litRes)}`);
        if (!litRes.ok) continue;
        const litParsed = parseSkillDocument(await fs.readFile(litRes.path, "utf8"));
        assert.equal(litParsed.ok, true);
        if (litParsed.ok) {
          assert.equal(litParsed.doc.frontMatter.name, lit);
          assert.equal(litParsed.doc.frontMatter.description, lit);
        }
      }

      // 2c. P2-3 回归：writeFileAtomic 异常时应清理本次新建的空 skillDir，防止重试误命中 SKILL_ALREADY_EXISTS
      const { SkillDocEditor } = await import("../../server/modules/skills/doc-editor");
      let writeGuardCalls = 0;
      const failWriteEditor = new SkillDocEditor({
        paths: runtime.ctx.paths,
        redactor: runtime.ctx.redactor,
        fsOptions: {
          writableRootGuard: async (targetPath, op) => {
            if (op === "write" && targetPath.includes("cleanup-empty-dir")) {
              writeGuardCalls += 1;
              if (writeGuardCalls >= 2) {
                // 第 1 次为 createDoc 写前预检，第 2 次为 ensureDirSafe(skillDir) 之后 writeFileAtomic 内部触发
                throw new Error("simulated write failure after mkdir");
              }
            }
          },
        },
      });
      const failedCreate = await failWriteEditor.createDoc({
        slug: "cleanup-empty-dir",
        name: "Cleanup Check",
        description: "Verify empty dir cleanup",
        body: "hello",
      });
      assert.equal(failedCreate.ok, false);
      assert.ok(writeGuardCalls >= 2, "必须验证已越过 mkdir 进入 writeFileAtomic 阶段才触发异常");
      const cleanupDir = path.join(sandbox.paths.skillsAuthorityDir(), "cleanup-empty-dir");
      await assert.rejects(
        () => fs.lstat(cleanupDir),
        (err: NodeJS.ErrnoException) => err.code === "ENOENT",
        "写盘异常时本次新建的空 skillDir 必须被清理",
      );

      // 3) 已存在 slug 明确拒绝（严禁静默覆盖）
      const originalSha = sha256Buffer(await fs.readFile(escapedRes.path));
      sandbox.clearWriteEvents();
      const dupRes = await sandbox.host.invokeRpc<unknown, SkillCreateOutput>("pcc.skills.create_doc", {
        slug: "yaml-safe-skill",
        name: "Overwrite Attempt",
        description: "Should fail",
        body: "overwritten",
      });
      assert.equal(dupRes.ok, false);
      if (!dupRes.ok) assert.equal(dupRes.code, "SKILL_ALREADY_EXISTS");
      assert.equal(sandbox.writeEvents.length, 0, "重名拒绝必须零写盘");
      assert.equal(sha256Buffer(await fs.readFile(escapedRes.path)), originalSha, "原 SKILL.md 必须零字节变动");

      // 4) 同名悬空软链也按 SKILL_ALREADY_EXISTS 拦截，绝不跟随软链写外部
      const outsideTarget = path.join(sandbox.sentinel.dirPath, "escaped-dir");
      const danglingSlugDir = path.join(sandbox.paths.skillsAuthorityDir(), "dangling-link-skill");
      await fs.symlink(outsideTarget, danglingSlugDir);
      const danglingRes = await sandbox.host.invokeRpc<unknown, SkillCreateOutput>("pcc.skills.create_doc", {
        slug: "dangling-link-skill",
        name: "Escape",
        description: "Should block dangling symlink",
        body: "nope",
      });
      assert.equal(danglingRes.ok, false);
      if (!danglingRes.ok) {
        assert.ok(
          danglingRes.code === "SKILL_ALREADY_EXISTS" || danglingRes.code === "SANDBOX_ESCAPE_BLOCKED",
          `悬空软链必须拦截，实际错误码: ${danglingRes.code}`,
        );
      }
      await assert.rejects(
        () => fs.lstat(outsideTarget),
        (err: NodeJS.ErrnoException) => err.code === "ENOENT",
        "绝不可在沙箱外创建任何目录或文件",
      );

      // 5) 权威源根目录本身被替换为指向沙箱外目录的软链 -> SANDBOX_ESCAPE_BLOCKED 严格阻断
      const outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pcc-b1b-outside-skills-"));
      try {
        const escapeSandbox = await createTestSandbox({ runId: "b1b-skills-root-escape" });
        try {
          await fs.mkdir(path.dirname(escapeSandbox.paths.skillsAuthorityDir()), { recursive: true });
          await fs.symlink(outsideRoot, escapeSandbox.paths.skillsAuthorityDir());
          const escapeRuntime = escapeSandbox.createServer({ autoStartHttp: false });
          await escapeRuntime.readyPromise;

          const escapeRes = await escapeSandbox.host.invokeRpc<unknown, SkillCreateOutput>("pcc.skills.create_doc", {
            slug: "escape-test",
            name: "Escape",
            description: "Escape root symlink",
            body: "blocked",
          });
          assert.equal(escapeRes.ok, false);
          if (!escapeRes.ok) assert.equal(escapeRes.code, "SANDBOX_ESCAPE_BLOCKED");
          assert.deepEqual(await fs.readdir(outsideRoot), [], "沙箱外目录必须零写入");
        } finally {
          await escapeSandbox.cleanup();
        }
      } finally {
        await fs.rm(outsideRoot, { recursive: true, force: true });
      }
    } finally {
      await sandbox.cleanup();
    }
  });
});
