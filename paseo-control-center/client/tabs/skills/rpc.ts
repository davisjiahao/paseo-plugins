import { defineRpc } from "@getpaseo/plugin"; // 引入 Paseo 强类型 RPC 构造器（无 Node 依赖，纯客户端安全）
import { z } from "zod"; // 引入 Zod 校验入出参

// 改动原因：在客户端 Skills Tab 侧声明与服务端完全一致的 M3 扩展 RPC 契约；业务背景：避免客户端直接引入含 node:path 的服务端模块，同时严守不改 shared/rpc.ts 边界；影响范围：client/tabs/skills/

export const CLIENT_SKILL_CLI_TARGETS = ["agy", "codex", "claude", "pi", "opencode"] as const; // 5 个受管 CLI 固定顺序
export type ClientSkillCliTargetId = (typeof CLIENT_SKILL_CLI_TARGETS)[number]; // 5 CLI 目标联合类型

export type ClientSkillLinkState =
  | "linked"
  | "unlinked"
  | "broken"
  | "drifted"
  | "conflict_dir"
  | "conflict_file"; // 软链 6 态联合类型

export const skillsRepairLinkClientRpc = defineRpc({ // 客户端调用显式修复断链/漂移软链 RPC
  name: "pcc.skills.repair_link", // 与服务端 server/modules/skills/types.ts 严格同名
  input: z.object({
    slug: z.string().min(1),
    targetId: z.enum(CLIENT_SKILL_CLI_TARGETS),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      slug: z.string(),
      targetId: z.string(),
      state: z.literal("linked"),
    }),
    z.object({
      ok: z.literal(false),
      code: z.string(),
      message: z.string(),
    }),
  ]),
});

export const skillsAgyReadonlyClientRpc = defineRpc({ // 客户端只读查询 AGY 多路径冲突与 skills.json 摘要 RPC
  name: "pcc.skills.agy_readonly_info", // 与服务端严格同名
  input: z.object({}),
  output: z.object({
    ok: z.literal(true),
    primaryDir: z.string(),
    extraDirs: z.array(
      z.object({
        dirPath: z.string(),
        exists: z.boolean(),
        entries: z.array(
          z.object({
            slug: z.string(),
            state: z.enum(["linked", "broken", "drifted", "conflict_dir", "conflict_file"]),
            entryPath: z.string(),
            actualTarget: z.string().nullable(),
            conflictsWithPrimary: z.boolean(),
          }),
        ),
      }),
    ),
    skillsJson: z.object({
      filePath: z.string(),
      exists: z.boolean(),
      validJson: z.boolean(),
      referencesAuthorityDir: z.boolean(),
      declaredPaths: z.array(z.string()),
      summary: z.string(),
      parseError: z.string().optional(),
    }),
  }),
});

export type AgyReadonlyClientView = z.infer<typeof skillsAgyReadonlyClientRpc.output>; // AGY 只读视图类型
