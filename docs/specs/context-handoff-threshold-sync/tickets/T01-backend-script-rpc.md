# T01：后端 RPC、原子回写与同步脚本

- **工单编号**：`T01`
- **归属角色**：`[rd]`
- **前置阻塞**：无（`blockedBy: none`）
- **目标仓记忆**：`/Users/didi/.agents/projects/paseo-plugins/memory/MEMORY.md`（当前不存在）

## 1. 追溯引用

- **01-prd.md (`v1.3`)**：`AC-1`, `AC-2`, `AC-3`, `AC-4`, `AC-5`, `AC-7`, `AC-8`
- **02-impact-analysis.md (`v1.1`)**：`IMP-CHTS-01`, `IMP-CHTS-03`, `IMP-CHTS-04`, `IMP-CHTS-06`, `IMP-CHTS-09`, `IMP-CHTS-10`；`RISK-CHTS-01`, `RISK-CHTS-02`, `RISK-CHTS-04`, `RISK-CHTS-05`, `RISK-CHTS-06`
- **03-tech-spec.md (`v1.3`)**：`CONTRACT-CHTS-01`, `CONTRACT-CHTS-02`, `CONTRACT-CHTS-03`, `CONTRACT-CHTS-05`；`DEC-01`..`DEC-05`
- **04-test-plan.md (`v1.2`)**：`TC-CHTS-01`, `TC-CHTS-02`, `TC-CHTS-05`, `TC-CHTS-06`, `TC-CHTS-07..20`, `TC-CHTS-27`

## 2. 精确文件范围与关键改动点

> **红线要求**：**每一行代码改动都要有中文注释**，说明改动原因、业务背景和影响范围。

1. **修改 `/Users/didi/.agents/scripts/apply-context-thresholds-env.sh`**
   - 顶部增加参数解析，支持 `--force-keys K1,K2` 与 `--force-keys=K1,K2`。
   - 实施 4 键白名单校验（仅允许 `AGENT_CTX_MAIN_HANDOFF_TOKENS`、`AGENT_CTX_MAIN_COMPACT_TOKENS`、`AGENT_CTX_SUB_HANDOFF_TOKENS`、`AGENT_CTX_SUB_COMPACT_TOKENS`），记录 `FORCE_MODE`、`FORCE_FAILED`、`STATE_WRITE_FAILED` 粘滞失败位。
   - 修改 `L310–358` 区间：在 `FORCE_MODE` 下对白名单内目标键执行强制覆盖，并增加 `[ ! -d "$STATE_FILE" ]` 目录防护。
   - 退出码契约：强制模式下任一目标键同步失败或状态文件写入失败必须 `exit 1`；无参调用保持既有行为与 `exit 0`（含 P1-6）。

2. **新建 `/Users/didi/.agents/hooks/tests/test_apply_context_thresholds_env_force_keys.py`**
   - 纯 fixture 隔离单测，**零触碰** `~/.zshenv`、真实 `.env` 或 `/bin/launchctl`。
   - 覆盖：无参等价性、4 键白名单、混合与纯非法列表、`--force-keys K1,K2` 与 `--force-keys=K1,K2` 两种拼法、首键失败第二键成功、状态文件目录/写/`mv` 失败、Python Hook 4 类进程边界 `4a/4b` 对照。

3. **新建 `/Users/didi/paseo-plugins/context-handoff/shared/rpc.ts`**
   - 保持零 Node 依赖。
   - 严格按 `03-tech-spec.md` (`v1.3`) §4.1 定义 `getThresholdSnapshotRpc`、`saveThresholdGroupRpc` 及对应 Zod schema。

4. **修改 `/Users/didi/paseo-plugins/context-handoff/server/env-thresholds.ts`**
   - 新增 `buildThresholdSnapshot`、`updateThresholdEnvFileContent`、`writeThresholdEnvFileAtomic`、`syncLaunchctlKeys(keys, options: SyncLaunchctlOptions)`（含必填 `resolvedEnvFilePath`）。
   - 构造最小 `childEnv`；提供分阶段安全中文错误消息（不泄露敏感信息）。
   - 原子写盘路径校验：`lstatSync` + `realpathSync` + `isFile()` + `W_OK` + `O_EXCL` + `chmodSync` + `renameSync`。

5. **修改 `/Users/didi/paseo-plugins/context-handoff/index.server.ts`**
   - 扩展 `ServerContributionOverrides`，新增 `applyScriptPath`、`syncStateFilePath`、`launchctlBin`、`runSyncCommand`。
   - 注册 `server.handle(getThresholdSnapshotRpc, ...)` 与 `server.handle(saveThresholdGroupRpc, ...)`。
   - 实现 `envSyncQueue` 异常恢复队列；当 `thresholdEnvFile === null` 时显式拒绝保存。

6. **修改 `/Users/didi/paseo-plugins/context-handoff/tests/env-thresholds.test.ts`**
   - 更新 `L942–957` 处的 `contribute` 测试替身以支持 `handle()`。
   - 增补覆盖 `TC-CHTS-01, 02, 05..15, 19, 20, 27` 的全部单测，以及 A/B 路径冲突、哨兵变量隔离、FIFO/0444/软链/`umask`、队列异常恢复用例。

## 3. 明确不改范围

- 不修改 `client/settings-screen.tsx`、`server/handoff-engine.ts`、`session-dock/` 或宿主真实 `.env` / `launchctl`。

## 4. 验收命令与证据路径

- 验收命令：
  1. `sh -n /Users/didi/.agents/scripts/apply-context-thresholds-env.sh`
  2. `python3 -B /Users/didi/.agents/hooks/tests/test_apply_context_thresholds_env_force_keys.py`
  3. `cd /Users/didi/paseo-plugins/context-handoff && npm run typecheck && npm test`
- 证据路径：
  - 实施报告：`/tmp/opencode/ctx-env-bi-sync/t01-report.md`
  - 测试日志：`/tmp/opencode/ctx-env-bi-sync/t01-test.log`
