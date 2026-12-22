# Session Dock QA R2 快照

- 固定 cwd `/Users/didi/paseo-plugins/session-dock`。单次合并复验场景 1–6，产物在 `docs/e2e/ui-polish/`，报告、五张图和关键原始证据镜像至 `/tmp/opencode/session-dock-qa/`。生产源码和单测禁止修改，工作区禁止破坏性清理。主仓 MEMORY.md 不存在。
- 完成。基线 124/124、E2E 8/8，一次浏览器运行。移动端 32.65625 → 163.28125 → 32.65625 CSS px。结构重绘与指标刷新滚动位置均保持 52 px，指标刷新按钮节点引用严格相等。
- 源码与单测 diff SHA-256 前后均为 `cf5c6f50972e31bbd737a359df51f677e7cd411cc108821047873615dc1bc4cb`。bundle SHA-256 `65e3a73dad17edffa25b970e56f4d5d7bdea064a1a52f9aba330c58797cc8ea6`。端口和进程均已释放。
- 改动路径均位于 `docs/e2e/ui-polish/`，包括 `fixture.tsx`、`run-e2e.mjs`、`ui-polish.e2e.mjs` 和 R2 证据。
- 无待执行项。入口 `/Users/didi/paseo-plugins/session-dock/docs/e2e/ui-polish/qa-report.md`。
