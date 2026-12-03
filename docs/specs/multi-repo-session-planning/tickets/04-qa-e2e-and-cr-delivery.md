# T4 · 独立 QA 真浏览器 Playwright E2E 验收与独立 CR 收口

- **依赖**：Blocked by `T3`
- **前置口径**：`docs/specs/multi-repo-session-planning/tickets/SCOPE-MVP-SLIM.md`、`paseo-multi-repo/tests/e2e/README.md`
- **验收内容**：
  1. 独立 `qa` 新增并实跑 `paseo-multi-repo/tests/e2e/mra002-cases.mjs`（接入真浏览器 Playwright E2E，参照 `mra001-cases.mjs`）：
     - 场景 1：点击 AI 新建多仓 → 秒建空多仓并跳转 → 侧栏显示「规划中」徽标；
     - 场景 2：切走/刷新页面后重进 → 规划状态与提案完整保留不丢失；
     - 场景 3：提交提案进入「待确认」→ 点击后台拉仓进入「准备中」显示逐仓进度 → 完成后切换 `ready`（徽标消失、多仓就绪）；
     - 场景 4：取消后台拉仓回退 `proposal_ready` & 放弃空多仓清理；
     - 场景 5：既有 `BO-01`/`BO-02`/`MRS-001` 与全量 `npm run check` 零回归；
     - 截图留证。
  2. 独立 `cr`（Codex `auto-review`）基于 `SCOPE-MVP-SLIM.md` 与 `paseo-multi-repo/CODING_STANDARDS.md` 一次性审查代码 diff + 测试证据。
  3. 确认放行后执行 `paseo plugin reload paseo-multi-repo && paseo plugin ls` 核验加载，汇总交付报告与前后对比截图。
