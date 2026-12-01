# T02：客户端设置页双向同步 UI

- **工单编号**：`T02`
- **归属角色**：`[fe]`
- **前置阻塞**：`T01`（`blockedBy: T01`）
- **目标仓记忆**：`/Users/didi/.agents/projects/paseo-plugins/memory/MEMORY.md`（当前不存在）

## 1. 追溯引用

- **01-prd.md (`v1.3`)**：`AC-1`, `AC-2`, `AC-5`, `AC-6`, `AC-7`, `AC-8`
- **02-impact-analysis.md (`v1.1`)**：`IMP-CHTS-05`; `RISK-CHTS-02`, `RISK-CHTS-03`, `RISK-CHTS-04`
- **03-tech-spec.md (`v1.3`)**：`CONTRACT-CHTS-04`; `DEC-01`, `DEC-04`
- **04-test-plan.md (`v1.2`)**：`TC-CHTS-03`, `TC-CHTS-04`, `TC-CHTS-06`, `TC-CHTS-19..26`, `TC-CHTS-28`

## 2. 精确文件范围与关键改动点

> **红线要求**：**每一行代码改动都要有中文注释**，说明改动原因、业务背景和影响范围。

1. **修改 `/Users/didi/paseo-plugins/context-handoff/client/settings-screen.tsx`**（保持纯 React Native + `@getpaseo/plugin/client` 零 Node 依赖；可按需拆出纯状态/逻辑 helper 文件如 `client/threshold-sync-state.ts` 以便单测覆盖）
   - 接入 `useRpc(getThresholdSnapshotRpc)` 与 `useRpc(saveThresholdGroupRpc)`。
   - 非受控 `SettingsInput`：由 `mainInputRev` / `subInputRev` 驱动 `key` + `initialValue`。
   - 全量竞态与生命周期守卫：`operationIdRef` + `editVersionRef` + `dirtyGroupsRef` + `unmountedRef` + `savingGroupRef`（`saveToken` 持有者释放锁）。
   - `useEffect([readyValues])` 仅同步非阈值草稿，绝不覆盖 4 个阈值。
   - 首次快照 RPC 失败态展示加载失败提示 +「重试获取生效阈值」按钮（绝不把 `storedSettings` 误标为权威快照）。
   - 前端强校验：`[10_000, 10_000_000]` 纯整数且严格 `handoff < compact`。
   - 完整文档签名保存：`const savePromise = settings.save({ ...values, ...patch }, revision)`；组件卸载后仍放行 `savePromise` 但禁止 `setState` / `toast`；未卸载时 `const saved = await savePromise` 返回 `false` 则 `error` 高于 `warning`，只弹 error toast + `void settings.reload()` + 保留草稿与 `dirty`。
   - `SettingsAction` 使用 `disabled={savingGroup !== null}` 锁定主/子两组阈值保存按钮。
   - 按钮彻底解耦：「保存并同步主/子 Agent 阈值」仅同步 2 阈值；当模式/思考选项为空时独立渲染「保存主/子 Agent 模式与思考强度文本」仅走 `applyPatch` -> `settings.save`（零调用 `saveThresholdGroup`）。
   - 展示逐组来源（同源单标签 / 混合来源逐项展示）、`.env` 路径、漂移提示 Banner 与精确 4 类进程边界说明文案。

2. **新增 `/Users/didi/paseo-plugins/context-handoff/tests/settings-screen-sync.test.ts`**
   - 覆盖：客户端状态编排、`operationId` 正反时序、保存期编辑 `editVersion`、`unmounted` 收尾、`settings.save` 返回 `false`、非阈值保存零副作用、首次快照失败重试等单测。

## 3. 明确不改范围

- 不修改 `server/`、`index.server.ts`、`shared/rpc.ts`、`apply-context-thresholds-env.sh` 或 `session-dock/`。

## 4. 验收命令与证据路径

- 验收命令：
  - `cd /Users/didi/paseo-plugins/context-handoff && npm run typecheck && npm test`
- 证据路径：
  - 实施报告：`/tmp/opencode/ctx-env-bi-sync/t02-report.md`
  - 测试日志：`/tmp/opencode/ctx-env-bi-sync/t02-test.log`
