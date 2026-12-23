# Task-First Paseo × Melos 改造规格（跨仓共享基线）

> 权威基线同步自同工作区 `dd-paseo-plugins/docs/specs/task-first-paseo-melos/SPEC.md`。
> 多仓工作区根目录：`~/.paseo/multi-workspaces/task-first-paseo-melos`
> 分支：`feat/task-first-paseo-melos`
> - `dd-paseo-plugins` 基线 SHA：`c99f5a2276d3a9e2f32d45c63e8bae8558af0469`（含 `melos-hub`、`dchat-bridge`）
> - `paseo-plugins` 基线 SHA：`6cf9c82efcca3267e36a378c7d6e2bde2ceb13d7`（含 `paseo-multi-repo`、`session-dock`）
> - 高保真原型图（已获用户确认）：`./prototypes/01-plan-a-workhub-primary.png`、`02-plan-b-task-sidebar.png`、`03-flow-kickoff-melos.png`、`04-flow-notify-dchat-melos.png`

## 本仓（`paseo-plugins`）承接范围

1. **`paseo-multi-repo`（Wave 1 + Wave 2）**：
   - `server/claim-bridge.ts`：`CLAIM_BRIDGE_ALLOWED_CALLER_PLUGINS` 新增 `"dchat-bridge"`。
   - `client/wizard/MultiRepoPlanningPanel.tsx` + `server/ai-session-planning.ts` + `server/melos-kickoff-client.ts`：
     - MRA-002 开工确认卡内嵌「同步创建 Melos 父单」开关（有代码仓默认开启、0 仓纯咨询默认关闭），经 `melos-kickoff-bridge` 自动推荐项目，确认开工时原子建父单并把 `melos.*` 元数据回写进工作区与 Lead 会话；
     - 提案就绪（`submitPlanningProposal`）与后台建仓完成/失败发桌面通知并通过 `attention-bridge` 推 P1/P2 事件。
   - `client/sidebar/MultiRepoSidebar.tsx` + `client/store/ui-store.ts`（Wave 2）：
     - 侧栏顶部新增「`任务流 | 仓库树`」模式切换与「`+ 新需求`」直达入口（按高保真原型 `02-plan-b-task-sidebar.png`：`等我处理 / AI 干活中 / 已交付 / 讨论中` 4 组，彻底隐藏项目目录与 worktree，一键切回原仓库树零破坏）。
2. **`session-dock`（Wave 2）**：
   - `index.server.ts` + `server/auto-steer.ts` + `server/attention-client.ts`：
     - 15s 监工检测到高危告警（卡死/连续失败/Auto-Steer 耗尽）时调用 `server.notifications.send` 弹桌面通知，并将 `desktopStatus` + 根因摘要 + 快捷操作按钮写入 `dchat-bridge` 的 `attention-bridge`（P0 立即推、按告警键去重防刷屏）。
3. **验证与红线**：
   - 严守 `paseo-multi-repo` 与 `session-dock` 全部既有单测及 `npm run typecheck && npm test` 全绿；
   - 前端 React Native 零 HTML DOM 违规（运行 `paseo-plugin` 规范的 `rg` 审计）；
   - 严禁自动 `git push` 或修改宿主主目录未授权代码。
