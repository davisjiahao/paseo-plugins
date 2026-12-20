import {
  skillsCreateDocRpc, // B1b：引入安全新建 Skill 文档模板与可选软链 RPC 契约
  skillsListRpc,
  skillsReadDocRpc,
  skillsSaveDocRpc,
  skillsToggleLinkRpc,
} from "../../../shared/rpc"; // 引入 Skills 核心管理面 RPC 契约
import type { ModuleContext } from "../../core/module-context"; // 引入 T0 冻结模块上下文
import { SkillDocEditor } from "./doc-editor"; // 引入 SKILL.md 安全编辑器
import { SkillsScanner } from "./scanner"; // 引入权威源与 5-CLI 只读扫描器
import { ExclusiveSymlinkMgr } from "./symlink-mgr"; // 引入排他防竞态软链治理器
import { skillsAgyReadonlyRpc, skillsRepairLinkRpc } from "./types"; // 引入 M3 显式修复与 AGY 只读扩展 RPC 契约

// 改动原因：装配并注册 M3 Skills 全部管理面 RPC 处理器；业务背景：使管理操作 100% 经 Paseo 认证 RPC 通道执行，零数据面暴露（DEC-PCC-pcc-003/008）；影响范围：server/modules/skills/rpc.ts

/**
 * 向 Paseo 服务端上下文注册 M3 Skills 全部 6 条 RPC（4 条 T0 冻结契约 + 2 条 M3 显式修复/只读扩展契约）。
 */
export function registerSkillsRpcHandlers(ctx: ModuleContext): {
  scanner: SkillsScanner;
  symlinkMgr: ExclusiveSymlinkMgr;
  docEditor: SkillDocEditor;
} {
  const scanner = new SkillsScanner(ctx.paths); // 初始化严格只读扫描器
  const symlinkMgr = new ExclusiveSymlinkMgr({ // 初始化排他软链治理器（注入沙箱守卫与故障接缝）
    paths: ctx.paths,
    faults: ctx.faults,
    redactor: ctx.redactor,
    fsOptions: ctx.fsOptions,
  });
  const docEditor = new SkillDocEditor({ // 初始化 SKILL.md 校验与原子保存编辑器
    paths: ctx.paths,
    redactor: ctx.redactor,
    fsOptions: ctx.fsOptions,
    fileWriteLocks: ctx.fileWriteLocks, // B1b：注入共享物理文件写锁注册表
  });

  // 1. 只读扫描权威源 ~/.agents/skills/ 及 5-CLI 6 态软链矩阵（严格 0 写入）
  ctx.server.handle(skillsListRpc, async () => {
    return scanner.scanMatrix(); // 返回权威目录路径与全部合法技能状态
  });

  // 2. 排他启用或安全禁用单个 CLI 的 Skill 软链
  ctx.server.handle(skillsToggleLinkRpc, async (input) => {
    return input.enabled
      ? symlinkMgr.enableLink(input.slug, input.targetId) // 启用：lstat 预检 + 排他 fs.symlink
      : symlinkMgr.disableLink(input.slug, input.targetId); // 禁用：仅当 lstat 确认软链时才 unlink
  });

  // 3. 显式修复断链或目标漂移软链（仅替换已确认的符号链接，绝不删实体目录/普通文件）
  ctx.server.handle(skillsRepairLinkRpc, async (input) => {
    const res = await symlinkMgr.repairLink(input.slug, input.targetId); // 执行显式修复
    if (res.ok && res.state === "linked") {
      return { ok: true as const, slug: res.slug, targetId: res.targetId, state: "linked" as const };
    }
    if (!res.ok) return res; // 返回结构化拒绝（如 SKILL_PATH_CONFLICT）
    return { ok: false as const, code: "SKILL_REPAIR_FAILED", message: "修复后状态未收敛至 linked" };
  });

  // 4. 只读查询 AGY 扩展目录与声明式 ~/.gemini/config/skills.json（严格 0 写入）
  ctx.server.handle(skillsAgyReadonlyRpc, async () => {
    return scanner.scanAgyReadonlyInfo(); // 返回 AGY 只读多路径与冲突摘要
  });

  // 5. 只读获取指定技能的 SKILL.md 原文与正文
  ctx.server.handle(skillsReadDocRpc, async (input) => {
    return docEditor.readDoc(input.slug); // 返回 rawContent 与 body
  });

  // 6. 校验 front matter 并原子保存 SKILL.md（保留未知前置元数据，非法格式零修改）
  ctx.server.handle(skillsSaveDocRpc, async (input) => {
    return docEditor.saveDoc(input); // 执行前置校验与原子写盘
  });

  // 7. B1b：安全新建权威源 SKILL.md 模板与可选软链（严禁覆盖已有目录，严格拒绝只读 agy 写操作）
  ctx.server.handle(skillsCreateDocRpc, async (input) => {
    const created = await docEditor.createDoc({
      slug: input.slug,
      name: input.name,
      description: input.description,
      body: input.body,
    });
    if (!created.ok) {
      return created;
    }

    const linkResults: Array<{ target: "agy" | "codex" | "claude" | "pi" | "opencode"; ok: boolean; error?: string }> = [];
    const uniqueTargets = [...new Set(input.linkTargets ?? [])];
    for (const target of uniqueTargets) {
      // 安全红线：严禁在 create_doc 流程中对只读受保护目标 agy 执行软链写操作
      if (target === "agy") {
        linkResults.push({
          target,
          ok: false,
          error: "AGY 技能目录受只读策略保护，已拒绝自动创建软链",
        });
        continue;
      }
      const linked = await symlinkMgr.enableLink(created.skillId, target);
      if (linked.ok) {
        linkResults.push({ target, ok: true });
      } else {
        linkResults.push({ target, ok: false, error: linked.message });
      }
    }

    return {
      ok: true as const,
      skillId: created.skillId,
      path: created.path,
      linkResults,
    };
  });

  return { scanner, symlinkMgr, docEditor }; // 返回模块服务实例供需要时复用
}
