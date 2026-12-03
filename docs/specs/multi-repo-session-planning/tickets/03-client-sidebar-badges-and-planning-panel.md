# T3 · 客户端侧栏状态徽标（方案 C-1）与空多仓规划/后台进度面板

- **依赖**：Blocked by `T2`
- **前置口径**：`docs/specs/multi-repo-session-planning/tickets/SCOPE-MVP-SLIM.md`
- **目标文件**：
  - `paseo-multi-repo/client/sidebar/sidebar-model.ts`
  - `paseo-multi-repo/client/sidebar/MultiRepoSidebar.tsx`
  - `paseo-multi-repo/client/wizard/ai-workspace-model.ts`
  - `paseo-multi-repo/client/wizard/AiWorkspacePanel.tsx`
  - `paseo-multi-repo/index.client.tsx`
  - 对应单测：`tests/sidebar-model.test.ts`、`tests/ai-workspace-model.test.ts`
- **改动要点**：
  1. **侧栏方案 C-1 状态徽标（`sidebar-model.ts` & `MultiRepoSidebar.tsx`）**：
     - 在工作区行模型中映射 `planningPhase` 对应的简洁状态徽标（`planning` → 「规划中」、`proposal_ready` → 「待确认」、`provisioning` → 「准备中」、`failed` → 「失败」，`ready` 或历史多仓不显示徽标）；
     - 严格保留 `BO-01`/`BO-02`（Bots/自由对话独立折叠与搜索态禁折叠）、`MRS-001` 手动单仓与 `shared/layout.ts` 跨端双门禁零回归。
  2. **AI 新建多仓秒建跳转 + 规划/后台进度面板（`ai-workspace-model.ts`、`AiWorkspacePanel.tsx`、`index.client.tsx`）**：
     - 入口不再停留在长时间转圈的阻塞弹窗：用户输入需求后调用 `startAiSessionPlanningRpc`，**秒建空多仓工作区并自动导航切入该工作区**；
     - 在规划态多仓工作区内展示右侧/工作区规划面板（切走或刷新页面后重进自动通过 `getPlanningStateRpc` + `watchPlanningProgressSubscription` 恢复实时状态！）：
       - `planning`：展示规划会话状态（失败可一键重试）、放弃空多仓按钮、引导用户在会话中讨论或补充需求；
       - `proposal_ready`：展示建议仓库清单（支持勾选/调整分支/删除仓库）、纯外链告警时的「补充需求正文」输入框或人工确认复选框、「确认并后台拉仓」主按钮、「放弃空多仓」按钮；
       - `provisioning`：展示逐仓实时进度列表与总进度、提示“可随时切走，后台持续执行”、「取消建仓」按钮；
       - `failed`：展示清晰报错、支持「重试拉仓」或「返回提案」或「放弃空多仓」。
  3. 补全客户端纯模型与状态流转单测。
- **验收命令**：`cd paseo-multi-repo && npm run check`
- **交付**：本地保护提交 + 报告落盘 `/tmp/opencode/mra002-t3-report.md`。
