# Session Dock 合并回归复验 R2

**总评 PASS。** 场景 1–6 通过。390px 的长阻塞正文恢复为默认截取两行，展开显示全文，收起精确恢复。浏览器套件合并运行一次，8/8 通过，用时 23.618 s，无重试。

## 工作树与验收环境

- 工作目录 `/Users/didi/paseo-plugins/session-dock`。HEAD `0b5bca079f7595fe95fd1c7022a9df251c5c0cda`，包含当时最新的未提交改动。目标仓记忆文件 `/Users/didi/.agents/projects/paseo-plugins/memory/MEMORY.md` 不存在。
- Chrome for Testing 145.0.7632.6 由 Playwright Core 1.65.1 通过 CDP 驱动。e2e 0.25.0、@e2e-dev/web 0.17.0、Node 24.22.3、esbuild 0.28.2。桌面 CSS 视口 1280×800，移动端 390×844，均为 DPR 2，移动端启用触控仿真。
- esbuild 重新打包工作树的真实插件入口、Dock DOM/CSS、HUD 与 UI 状态模块。夹具提供 Paseo Composer 插槽、会话与时间线快照、主题和摘要 RPC。浏览器运行 ID `01a2316a-0358-7d85-b059-4c67a982187d`。[夹具](/Users/didi/paseo-plugins/session-dock/docs/e2e/ui-polish/fixture.tsx) · [E2E 用例](/Users/didi/paseo-plugins/session-dock/docs/e2e/ui-polish/ui-polish.e2e.mjs) · [运行日志](e2e.log) · [runner 原始报告](e2e-runner-report.json)
- 浏览器 bundle SHA-256 为 `65e3a73dad17edffa25b970e56f4d5d7bdea064a1a52f9aba330c58797cc8ea6`。[bundle 与生产输入指纹](bundle-fingerprint.json)

## 1 · 回归基线 · PASS

从固定工作目录执行 `npm run typecheck && npm test`，均退出 0。124/124 通过，失败、跳过、取消均为 0。Node 测试耗时 4,751.906 ms，两个 npm 入口的墙钟耗时分别为 4.61 s 和 5.01 s。[基线日志](baseline.log) · [退出码](baseline.exit)

## 2 · 亮色桌面 · PASS

- 排序依次为「告警 · 检查服务依赖」→「较新 · 验证 Dock 渲染」→「较早 · 复核移动端交互」→「已完成 · 汇总回归证据」。两个进行中样本更新时间相差 10 秒。
- 卡片边框宽 962 px，内容宽 960 px。四行 Y 区间分别为 231.09375–302.078125、302.078125–355.21875、355.21875–426.203125、426.203125–478.34375 CSS px，相邻行间距均为 **0 px**，重叠均为 **0 px**。
- 四条时列表 `clientHeight=195`、`scrollHeight=247`、`scrollTop=0`。显示前三条，第三条边框底部与整数裁剪边相差 0.109375 CSS px，符合 0.5 px 容差。第四条可滑动查看，底部提示剩余一条。三条时 `clientHeight=scrollHeight=194`，底部滑动提示消失。
- 四个状态胶囊均为行头最后一个节点，右缘偏差均为 0 px。模型文字为 `gemini-4-hydrogen`，悬停完整值为 `antigravity/gemini-4-hydrogen`。摘要中显示在元信息行内。heredoc 内的 `npm test` 和主子任务假阻塞均被过滤，真实 503 阻塞显示正常。

[四行 DOM](02-desktop-light.json) · [三行 DOM](02d-three.json) · [主任务假阻塞 DOM](02g-fake-main.json) · [亮色首屏](desktop-light-top.png)

## 3 · 结构重绘、秒级刷新及桌面阻塞 · PASS

- 滑至底部后 `scrollTop=52` px，提示变为「已滑到底部（共 4 条）」。第四条底边与整数裁剪边相差 0.25 CSS px，符合 0.5 px 容差。
- 结构重绘通过更新第三条标题触发。重绘前、DOM 变更的首个 MutationObserver 回调、随后三帧的 `scrollTop` 均为 **52 px**，重绘后列表 `clientHeight/scrollHeight=195/247`，计算 `scroll-behavior: auto`，未观测到回弹。此次重绘替换列表、收起、刷新摘要和阻塞切换节点。
- 1 秒指标刷新时，前 3 次 ctx 依次为 83k、84k、85k，相邻样本间隔 998.5 ms、1,002.6 ms。全部 6 次采样的 `scrollTop` 均为 52 px，列表、卡片收起、刷新摘要和阻塞切换节点引用逐次比较均为 `===`。按钮引用验收沿用 R1 的秒级指标更新场景。
- 桌面阻塞正文高度为 **32.65625 → 48.984375 → 32.65625 px**，计算 `-webkit-line-clamp` 为 `2 → none → 2`。展开态 `scrollHeight=clientHeight=49` px，跨后续指标刷新保持展开，滚动位置保持在 52 px。

[滚动、结构及节点采样](03-scroll-refresh.json) · [滚动并展开实拍](desktop-light-scrolled.png)

## 4 · 按钮专项 · PASS

- **4A** 初始无 toolbar 且未挂载。等待 14 个 `requestAnimationFrame` 后仍未挂载。在页面启动后 644.2 ms 插入 toolbar，815.9 ms 时确认已自动挂载并生成四行。仅插入 DOM 即在 2.5 s 观察窗口内挂载，跨过六帧重试预算。[延迟挂载采样](04a-late.json)
- **4B** 胶囊已呈逻辑展开而 Dock 尚未挂载。点击后 `manualState` 从 `auto` 变为 `expanded`，插槽出现后自动挂载四行。[挂载前点击采样](04b-premount.json)
- **4C** 每 35 ms 更新指标，五次连点对应 tick 为 7、9、12、15、18，胶囊提示、`manualState` 与 Dock 实际展开状态 5/5 同步。[连点采样](04c-rapid.json)
- **4D** 主、子任务各触发真实高危 `repeat_fail`。点击收起记录两个独立告警键，下一次 1 秒 tick 仍为 `collapsed` 且 DOM 保持卸载。[高危收起采样](04d-high-collapse.json)

## 5 · 暗色与移动端 · PASS

- **5A** 暗色卡片宽 962 px、高 389.09375 px，列表可视高 195 px、滚动内容高 247 px。11 处采样文字的对比度为 **5.43:1–15.63:1**，均 ≥4.5:1。计算背景未检出亮色残留，截图目检一致。[计算色值及几何](05a-dark.json) · [暗色实拍](desktop-dark.png)
- **5B** 390×844 CSS px，DPR 2。默认折叠、展开、再次收起的正文高度分别为 **32.65625 / 163.28125 / 32.65625 CSS px**，展开增加 **130.625 px**。计算行高 16.33 px，`-webkit-line-clamp` 依次为 **`2 / none / 2`**，`clientHeight/scrollHeight` 依次为 **33/163、163/163、33/163 px**。按钮文本依次为「展开」「收起」「展开」。
- **5B** 文档 `clientWidth/scrollWidth=390/390` px，卡片边框宽 368 px，`clientWidth/scrollWidth=366/366` px，重开前后均无横向溢出。移动列表可视高 225 px，内容高 285 px。刷新摘要命中区 74×44 px，左上角为 (239, 87.859375) CSS px。5/5 触控派发 `pointerType=touch`，驱动一次刷新 RPC、两次阻塞切换、一次卡片关闭及一次重开。[移动 DOM、几何和触控](05b-mobile.json) · [390px 实拍](mobile-390.png)

## 6 · 截图及前后对比 · PASS

本轮四张浏览器实拍均在同一运行生成，已检查图像尺寸并目检。对比图将提供的 `/tmp/opencode/session-dock-mockups/before-panel.png`（1232×370 px）等比例缩放到 1924 px 宽置于上半区。本轮 `desktop-light-top.png` 保持原始 1924×779 px 置于下半区，裁回下半区与本轮图像逐像素比较，差异为 **0**。两张输入使用各自会话数据，比较布局与状态呈现。[图像完整性与 SHA-256](06-screenshots.log)

- 亮色首屏 1924×779 px  
  `/Users/didi/paseo-plugins/session-dock/docs/e2e/ui-polish/desktop-light-top.png`  
  `/tmp/opencode/session-dock-qa/desktop-light-top.png`
- 亮色滚动与展开 1924×811 px  
  `/Users/didi/paseo-plugins/session-dock/docs/e2e/ui-polish/desktop-light-scrolled.png`  
  `/tmp/opencode/session-dock-qa/desktop-light-scrolled.png`
- 暗色 1924×779 px  
  `/Users/didi/paseo-plugins/session-dock/docs/e2e/ui-polish/desktop-dark.png`  
  `/tmp/opencode/session-dock-qa/desktop-dark.png`
- 移动端 780×1688 px  
  `/Users/didi/paseo-plugins/session-dock/docs/e2e/ui-polish/mobile-390.png`  
  `/tmp/opencode/session-dock-qa/mobile-390.png`
- 前后对比 1924×1357 px  
  `/Users/didi/paseo-plugins/session-dock/docs/e2e/ui-polish/before-after-real.png`  
  `/tmp/opencode/session-dock-qa/before-after-real.png`

## 环境释放与工作树完整性 · PASS

- HTTP 53170、CDP 53216 已关闭并验证可重新绑定。夹具进程 71018 和 Chrome 主进程 71025 均已退出，独立浏览器 profile 残留进程数为 0。两端口的独立 `lsof` 复核均无监听。[运行日志](e2e.log) · [退出后复核](cleanup-verification.log)
- HEAD、完整二进制 diff 及生产和单测逐文件 SHA-256 清单前后一致。生产与单测 diff SHA-256 均为 `cf5c6f50972e31bbd737a359df51f677e7cd411cc108821047873615dc1bc4cb`。本轮仅更新 QA 目录中的夹具、断言和证据。[前 diff](source-before.sha256) · [后 diff](source-after.sha256) · [前文件清单](source-files-before.sha256) · [后文件清单](source-files-after.sha256)

完整报告落在 `/Users/didi/paseo-plugins/session-dock/docs/e2e/ui-polish/qa-report.md` 与 `/tmp/opencode/session-dock-qa/qa-report.md`。

从固定工作目录复跑一次浏览器套件使用以下命令。依赖为现有隔离的 e2e/React 目录、Chrome for Testing 和 ImageMagick。

```bash
env -u QA_TEST_GREP /Users/didi/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node docs/e2e/ui-polish/run-e2e.mjs
```
