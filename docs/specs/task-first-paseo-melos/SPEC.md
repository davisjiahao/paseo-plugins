# Task-First Paseo 与外部工单协作（公开仓历史规格）

> 本文保留原改造的功能范围，接入方式按[公开插件契约](../../adr/0001-plugin-decoupling-and-zero-intranet-spi.md)更新。
> 原始基线为公开仓 `6cf9c82efcca3267e36a378c7d6e2bde2ceb13d7` 和提供方仓库 `c99f5a2276d3a9e2f32d45c63e8bae8558af0469`。
> [已确认的原型](./prototypes/)依次记录主看板、任务侧栏、开工建单和告警通知。

## 本仓（`paseo-plugins`）承接范围

1. **`paseo-multi-repo`（Wave 1 + Wave 2）**：
   - `server/claim-bridge.ts`：通过 `PASEO_CLAIM_BRIDGE_ALLOWED_CALLERS` 显式允许受信任的消息桥接插件。
   - `client/wizard/MultiRepoPlanningPanel.tsx` + `server/ai-session-planning.ts` + `server/external-kickoff-client.ts`：
     - MRA-002 开工确认卡内嵌「同步创建外部父单」开关（有代码仓默认开启、0 仓纯咨询默认关闭），经 外部开工接口 自动推荐项目，确认开工时原子建父单并把 `external.*` 元数据回写进工作区与 Lead 会话；
     - 提案就绪（`submitPlanningProposal`）与后台建仓完成/失败发桌面通知并通过 `attention-bridge` 推 P1/P2 事件。
   - `client/sidebar/MultiRepoSidebar.tsx` + `client/store/ui-store.ts`（Wave 2）：
     - 侧栏顶部新增「`任务流 | 仓库树`」模式切换与「`+ 新需求`」直达入口（按高保真原型 `02-plan-b-task-sidebar.png`：`等我处理 / AI 干活中 / 已交付 / 讨论中` 4 组，彻底隐藏项目目录与 worktree，一键切回原仓库树零破坏）。
2. **`session-dock`（Wave 2）**：
   - `index.server.ts` + `server/auto-steer.ts` + `server/attention-client.ts`：
     - 15s 监工检测到高危告警（卡死/连续失败/Auto-Steer 耗尽）时调用 `server.notifications.send` 弹桌面通知，并将 `desktopStatus` + 根因摘要 + 快捷操作按钮写入消息桥接插件监听的 `attention-bridge` 信箱（P0 立即推、按告警键去重防刷屏）。
3. **验证与红线**：
   - 严守 `paseo-multi-repo` 与 `session-dock` 全部既有单测及 `npm run typecheck && npm test` 全绿；
   - 前端 React Native 零 HTML DOM 违规（运行 `paseo-plugin` 规范的 `rg` 审计）；
   - 严禁自动 `git push` 或修改宿主主目录未授权代码。
