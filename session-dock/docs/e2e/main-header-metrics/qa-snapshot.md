# 独立 QA 里程碑快照

- 目标为 `/Users/didi/paseo-plugins/session-dock` 的 Web Dock 主会话耗时与 Token 展示。固定工作区与证据目录已遵守。QA 范围仅写证据，禁改业务与既有单测、清理 worktree、重启 daemon。
- 验收 **FAIL**。类型检查两轮均 exit 0，单测两轮均 exit 1（102/103）。`tests/summarizer.test.ts:1780` 缺 `grandchild.pid`。
- Chromium 真实 E2E 两次完整运行均 6/7，最终 exit 1。560px Token 宽度 0px，父容器 tooltip 完整，告警与按钮未裁切。其他场景通过。两项均 P2。
- 证据位于 `/Users/didi/paseo-plugins/session-dock/docs/e2e/main-header-metrics/`，入口 `qa-report.md`、`run-e2e.mjs`、`main-header.e2e.mjs`、`e2e.log`、`e2e-runner-report.json`、`unit-typecheck-retry.log`。8 张 PNG 与状态 JSON 已落盘。末轮 HTTP 64195 和 CDP 64249 已验证释放。
- 本轮验收已结束。若主控安排复验，先处理 `client/web.ts:340` 的窄幅 Token 挤压及单测失败，再按 `qa-report.md` 命令复跑。窄幅失败断言位于 `main-header.e2e.mjs:218`。活跃 Paseo 客户端热重载与本地 daemon 链路在覆盖范围之外。
