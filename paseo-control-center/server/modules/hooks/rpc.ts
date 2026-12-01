import { defineRpc } from "@getpaseo/plugin"; // 引入 defineRpc 注册兼容别名 RPC
import { z } from "zod"; // 引入 Zod 校验别名 RPC 入参与出参
import {
  hooksListRpc,
  hooksTogglePaseoRuleRpc,
  hooksUpdateCliGroupRpc,
  retirementSelfCheckRpc,
  retirementStatusRpc,
} from "../../../shared/rpc"; // 引入 T0 冻结的 5 条 M4 管理面 RPC 契约
import type { ModuleContext } from "../../core/module-context"; // 引入 T0 模块上下文
import type { CliHooksManager } from "./cli-hooks"; // 引入 CLI Hooks 管理器
import type { PaseoHooksManager } from "./paseo-hooks"; // 引入 Paseo 生命周期规则管理器
import type { MagpieRetirementScanner } from "./retirement"; // 引入 Magpie 退场扫描器

// 改动原因：统一注册 M4 全部管理面 RPC（5 条 T0 冻结契约 + 兼容别名 pcc.hooks.save_cli / pcc.hooks.logs）；业务背景：确保前端 UI、单元测试与后续 M5 集成使用统一强校验入口且绝不暴露到数据面 HTTP（DEC-003/CONTRACT-009）；影响范围：server/modules/hooks/

const hooksSaveCliAliasRpc = defineRpc({ // 兼容别名：pcc.hooks.save_cli（与 pcc.hooks.update_cli_group 共用后端硬锁与快照逻辑）
  name: "pcc.hooks.save_cli",
  input: z.object({
    groupId: z.string().min(1),
    targetId: z.enum(["agy", "codex", "claude", "pi", "opencode"]),
    action: z.enum(["update", "delete"]).optional(),
    entries: z.array(z.record(z.string(), z.unknown())).default([]),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), snapshotId: z.string() }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

const hooksLogsAliasRpc = defineRpc({ // 兼容别名：pcc.hooks.logs（独立拉取脱敏环状缓冲日志）
  name: "pcc.hooks.logs",
  input: z.object({}),
  output: z.object({
    ok: z.literal(true),
    logs: z.array(
      z.object({
        ts: z.string(),
        ruleId: z.string(),
        event: z.string(),
        durationMs: z.number(),
        status: z.enum(["ok", "error"]),
        detail: z.string().optional(),
      }),
    ),
  }),
});

export interface HooksRpcDeps { // registerHooksRpcHandlers 依赖集合
  ctx: ModuleContext; // T0 模块上下文
  cliHooks: CliHooksManager; // CLI Hooks 管理器
  paseoHooks: PaseoHooksManager; // Paseo 生命周期管理器
  retirement: MagpieRetirementScanner; // Magpie 退场自检与扫描器
}

export function registerHooksRpcHandlers(deps: HooksRpcDeps): void { // 向 Paseo 宿主注册全部 M4 RPC 处理器
  const { ctx, cliHooks, paseoHooks, retirement } = deps;

  // 1. pcc.hooks.list：只读列出 5 CLI 分组（含锁定徽标元数据）、Paseo 生命周期规则与脱敏日志
  ctx.server.handle(hooksListRpc, async () => {
    const cliGroups = await cliHooks.listGroups(); // 严格 0 写入扫描 5 CLI hooks
    return {
      ok: true as const,
      cliGroups,
      paseoRules: paseoHooks.listRules(),
      recentLogs: paseoHooks.getRecentLogs(),
    };
  });

  // 2. pcc.hooks.update_cli_group：受控更新用户组（herdr/external-unknown 硬拒绝，混存写前快照与结构保真）
  ctx.server.handle(hooksUpdateCliGroupRpc, async (input) => {
    return cliHooks.updateCliGroup({
      groupId: input.groupId,
      targetId: input.targetId,
      entries: input.entries,
    });
  });

  // 2b. pcc.hooks.save_cli：等价别名（支持显式 action: "update" | "delete"）
  ctx.server.handle(hooksSaveCliAliasRpc, async (input) => {
    return cliHooks.updateCliGroup({
      groupId: input.groupId,
      targetId: input.targetId,
      entries: input.entries,
      action: input.action,
    });
  });

  // 3. pcc.hooks.toggle_paseo_rule：启停 Paseo 生命周期 addHook 规则并持久化
  ctx.server.handle(hooksTogglePaseoRuleRpc, async (input) => {
    return paseoHooks.toggleRule(input.ruleId, input.enabled);
  });

  // 3b. pcc.hooks.logs：独立获取 Paseo 生命周期脱敏环状缓冲日志
  ctx.server.handle(hooksLogsAliasRpc, async () => {
    return {
      ok: true as const,
      logs: paseoHooks.getRecentLogs(),
    };
  });

  // 4. pcc.retirement.self_check：执行绑定有效配置指纹/端口/Token 纪元的连通自检
  ctx.server.handle(retirementSelfCheckRpc, async (input) => {
    return retirement.runSelfCheck(input.targetId);
  });

  // 5. pcc.retirement.status：实时只读计算 Magpie 退场 5 条件清单与未纳管客户端提醒
  ctx.server.handle(retirementStatusRpc, async () => {
    return retirement.getStatus();
  });
}
