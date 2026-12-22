# Session Dock 顶栏主会话指标 QA 复验

**PASS**。2026-12-01 在固定工作区独立执行类型检查、110 条全量单测和真实 Chromium 的 7 项 E2E，三个命令退出码均为 0。首轮 560px Token 零宽缺陷已关闭，三项 CR P1 的浏览器呈现均有回归证据。

## 受测版本

- 仓根为 `/Users/didi/paseo-plugins`，插件为 `/Users/didi/paseo-plugins/session-dock`。Git HEAD 为 `5ea2e712d279a07a2ad53893f05c432bcae6e17a`，受测版本包含本地合批改动。
- 本轮前后 `git diff --binary HEAD -- .` 的 SHA-256 均为 `cbd55e6110cbc7149b147388ed1db3e02ae8ffb95d85f652407c05541b33d1ab`。首轮记录为 `2cd55850dbc82d474f7b479e5a7320b9b16a27484f4a2cb7b0f18b809385399a`。本轮写入限于证据目录，业务源码与既有单测以相同的前后 tracked diff 校验。本站规则读取了 `/Users/didi/AGENTS.md` 与 `/Users/didi/CLAUDE.md`，沿插件至证据目录未发现额外规则文件。指定的 `/Users/didi/.agents/projects/paseo-plugins/memory/MEMORY.md` 不存在。
- 真实浏览器加载的新 ESM Bundle SHA-256 为 `26a8d408dc5fdaec356801aa827a55c2a226c9400b32908626f002e11b6a1608`，首轮为 `bd5ac0b2f0b701682d5cc17a741ffce61353a6c64de9df07e688537ff8927074`。构建包含 `client/web.ts`、`client/agent-store.ts` 和 `shared/subagents.ts`，三份源码哈希与重包后 manifest 逐项匹配。见 [bundle-fingerprint.json](bundle-fingerprint.json)。
- 本轮 E2E 使用 Chrome for Testing `145.0.7632.6`、Node `v24.22.3`、esbuild `0.28.2`、e2e `0.25.0`、`@e2e-dev/web` `0.17.0`、`playwright-core` `1.65.1`。最终 runner ID 为 `01a230d4-ae89-7d0c-acc4-640e411b9466`。

## 可原样复跑

```sh
cd /Users/didi/paseo-plugins/session-dock
npm run typecheck > docs/e2e/main-header-metrics/recheck-typecheck.log 2>&1
npm test > docs/e2e/main-header-metrics/recheck-unit.log 2>&1
git diff --binary HEAD -- . | shasum -a 256
```

在插件依赖及默认 Chrome for Testing 已安装的宿主上运行以下命令。独立 runner 尚未准备时，先执行 `npm install --prefix /tmp/opencode/session-dock-e2e-runner --no-audit --no-fund --save-exact e2e@0.25.0 @e2e-dev/web@0.17.0 playwright-core@1.65.1`。浏览器路径和 runner 路径可分别用 `QA_CHROME` 与 `QA_RUNNER_DIR` 覆盖。

```sh
cd /Users/didi/paseo-plugins/session-dock
/Users/didi/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node docs/e2e/main-header-metrics/run-e2e.mjs > docs/e2e/main-header-metrics/recheck-e2e.log 2>&1
```

## 类型检查与单测

- **PASS** `npm run typecheck` 退出 0，`tsc --noEmit` 无诊断。见 [类型检查日志](recheck-typecheck.log)。
- **PASS** `npm test` 退出 0，110 通过、0 失败、0 跳过、0 取消。首轮未改动的 `tests/summarizer.test.ts` 本轮也通过。受改的 5 个单测文件已随全量通过，未触发失败时的单独复跑。见 [全量单测日志](recheck-unit.log)。

## 真实 Chromium E2E

- **a PASS** · 1280×800 亮色单行。顶栏内容高 32px，含 1px 底边框的外框高 33px，指标与按钮在同一行。2 次 tick 后 `本轮 4m12s · 总 18m30s` 变为 `本轮 4m14s · 总 18m32s`。流式只更新 `ctx 89k`，仍呈现入、出、缓存三项。见 [运行数据](a-desktop-light-running.json)。
- **b PASS** · 1280×800 暗色单行。转 idle 冻结本轮 4m15s。重放较旧的 running 快照与用量后，耗时和 Token 的 DOM 值及样式保持一致（P1-1）。用容量 2 的真实 Store 写入 3 个无关会话，验证普通旧条目已淘汰，较新 idle 元数据仍显示本轮 4m15s、总 19m20s 与完整 Token（P1-3）。新消息带着上一轮 `activeTurn` 重入 running，顶栏从新消息起算，显示本轮 5s（P1-2）。暗色空闲态对比度断言通过。见 [乱序与 LRU 数据](b-desktop-dark-idle-metadata.json)、[新回合数据](b-desktop-dark-restarted.json)。
- **c PASS** · 1280×800 零子 Agent，顶栏内容高 32px，指标与 `会话状态` 相距 6px，无计数徽标或子 Agent 列表。见 [零子 Agent 数据](c-desktop-zero-children.json)。
- **d PASS** · 560×800 窄桌面，顶栏 536×54.38px，耗时节点 139.06×18.69px，Token 节点 183.92×14.17px。Token 的 scrollWidth/clientWidth 为 232/184，截图清楚显示 `ctx 82k · 入 88.8k · 出 164 …`。顶栏 scrollWidth/clientWidth 均为 536px，页面 scrollWidth 为 560px，`2 告警`、`已自动纠偏 1/2` 与三枚按钮均在边界内且无重叠。分别对两个指标节点执行真实 hover，均命中并解析到同一个 `.sd-main-metrics[title]`，子节点的 `getAttribute("title")` 均为 `null`。完整提示为 `主会话：本轮 4m12s · 总 18m30s · ctx 82k · 入 88.8k · 出 164 · 缓存 98%`。见 [窄桌面几何与属性](d-narrow-alerts.json)。
- **e PASS** · 390×844 移动视口，指标与操作区自然换行，页面宽度 390px。三个触控目标高度均为 44px，宽度依次为 82.02、74、50px。Playwright 依次实际点按纠偏、刷新和收起，收起后卡片消失。见 [移动几何](e-mobile-alerts.json)、[点按记录](e-mobile-clicks.json)。
- **f1 PASS** · 纯 ctx 回退显示 `ctx 82.4k`，提示为 `主会话：ctx 82.4k`，耗时节点隐藏。见 [纯 ctx 数据](f1-context-only.json)。
- **f2 PASS** · 无合法时间或用量时，指标父容器和两个子节点均隐藏，无浏览器 JS 错误。见 [无指标数据](f2-no-metrics.json)。

执行退出 0，7 项全部通过。见 [E2E 日志](recheck-e2e.log)、[runner JSON](e2e-runner-report.json)。本轮首次执行时，新增的宽桌面断言将含底边框的 33px 外框与 32px 内容高直接比较，导致 5 项误报。改用 `clientHeight` 后完整复跑通过。见 [首次执行日志](recheck-e2e-initial.log)。

## 最新截图

- [a-desktop-light-running.png](/Users/didi/paseo-plugins/session-dock/docs/e2e/main-header-metrics/a-desktop-light-running.png)
- [b-desktop-dark-idle.png](/Users/didi/paseo-plugins/session-dock/docs/e2e/main-header-metrics/b-desktop-dark-idle.png)
- [b-desktop-dark-idle-metadata.png](/Users/didi/paseo-plugins/session-dock/docs/e2e/main-header-metrics/b-desktop-dark-idle-metadata.png)
- [b-desktop-dark-restarted.png](/Users/didi/paseo-plugins/session-dock/docs/e2e/main-header-metrics/b-desktop-dark-restarted.png)
- [c-desktop-zero-children.png](/Users/didi/paseo-plugins/session-dock/docs/e2e/main-header-metrics/c-desktop-zero-children.png)
- [d-narrow-alerts.png](/Users/didi/paseo-plugins/session-dock/docs/e2e/main-header-metrics/d-narrow-alerts.png)
- [e-mobile-alerts.png](/Users/didi/paseo-plugins/session-dock/docs/e2e/main-header-metrics/e-mobile-alerts.png)
- [f1-context-only.png](/Users/didi/paseo-plugins/session-dock/docs/e2e/main-header-metrics/f1-context-only.png)
- [f2-no-metrics.png](/Users/didi/paseo-plugins/session-dock/docs/e2e/main-header-metrics/f2-no-metrics.png)

## 隔离与清理核验

- 浏览器使用独立临时 Profile 与回环 HTTP。最终 HTTP 端口 `61045`、CDP 端口 `61104` 在关闭后均由脚本重新绑定验证。随后 `lsof -nP -iTCP:<port> -sTCP:LISTEN` 对最终两端口及首次执行的 `60062`、`60133` 均返回 1 且无监听条目。最终 HTTP PID `25393`、Chrome PID `25396` 的 `ps -p <pid>` 均返回 1。见 [独立端口和进程核验](recheck-ports.log)。
- 浏览器覆盖边界为真实 Store 到 Dock DOM/CSS，夹具模拟宿主的快照、面板 pin、定时刷新和操作回调。`index.client.tsx` 的分页/订阅、双面板 pin 生命周期与重绘停止由全量生命周期单测验证。宿主 daemon、线上 RPC 和原生移动设备未纳入本轮浏览器范围，Paseo daemon 未重启。
- tooltip 验证包含真实 hover、命中节点和最近的带 title 祖先。PNG 记录网页视觉结果，浏览器原生提示气泡未单独截图。
