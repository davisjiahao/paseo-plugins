# Ticket 03 · 性能微基准、隔离 E2E 专项套件与既有 E2E 适配（SSF-001）

- **归属服务 / 工作区**：`paseo-multi-repo` · `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold`（分支 `feat/sidebar-status-sort-fold`）
- **依赖 / 阻塞边**：Blocked by `02-inactive-fold-ui-and-settings.md`
- **追溯基线（`v1.3 Approved`）**：
  - `01-prd.md`：`AC-01..12`、§6
  - `02-impact-analysis.md`：§2.3.B（既有 E2E 影响与 R2-NEW-01）
  - `03-tech-spec.md`：§8
  - `04-test-plan.md`：`TC-11..19`、`DATA-05`、`DATA-06`

## 目标文件与精确改动点（每行代码改动加中文注释）
1. **`paseo-multi-repo/scripts/bench-sidebar-model.ts`（新增）**：
   - 实现 `DATA-SSF001-05` 确定性生成器：**50 工作区合计 200 会话**（10 多仓 + 40 单仓归属 8 项目组，每工作区 4 会话含嵌套子 Agent，5 档状态分布）。
   - 单进程执行 10 次预热 + 50 次实测（含 `buildUnifiedSidebarModel(..., "status")` + 全作用域 `partitionInactiveItems` + `collectActiveSelectionExpandedKeys`），计算中位数与 nearest-rank P95（`sorted[Math.ceil(0.95 * n) - 1]`），打印 JSON 结果并断言 `medianMs < 20`。
2. **`paseo-multi-repo/tests/e2e/ssf001-cases.mjs`（新增）**与 **`paseo-multi-repo/tests/e2e/paseo-multi-repo.e2e.mjs`（扩展 CLI 与隔离保护）**：
   - 新增 `--isolated --ssf001` 专项入口（与默认套件互斥；未带 `--isolated` 立即退出拒绝；支持 `--plugin-dir` / `PASEO_E2E_PLUGIN_DIR` 覆盖并开跑前核验隔离 `PASEO_HOME` 与本 worktree 插件已加载）。
   - **修复 R2-NEW-01 安全接线**：确保 `--isolated --msg001` 安全走隔离分支执行 `verifyMsg001`（严禁裸跑直连主 daemon `6767`）。
   - 在 `ssf001-cases.mjs` 实现 `DATA-SSF001-06` 造数与 `TC-12..19` 真实浏览器断言：
     - 独立参考函数由隔离 Daemon 原始 SDK 快照算出有序预期 ID 队列对照 DOM 实际顺序；
     - 5 档排序菜单切换、工具栏 ↔ 设置页双向同步、`page.reload()` 持久化、`"status"` 恢复常规色；
     - 四处折叠作用域展开/收起、多根 B 两级展开 vs 单根 C 单级紧凑卡、防误导航、Chat/Bots 无折叠条；
     - 选中豁免（含纯空闲工作区 B 与纯空闲多仓 `mr-idle` 双路径深链、唯一空闲直选隐藏按钮、三类切走恢复）；
     - 搜索态临时展开、真实鼠标坐标点击（`page.mouse.click`）+ 键盘 `Enter`/`Space` 测禁用条、清空后原折叠/原展开双态恢复；
     - 双视口（`1280×800` & `390×844`）× 亮/暗色几何零交叠、零溢出、热区高度、TreeConnectors 端点检查、0 console/pageerror 及 `@2x` 实拍图落盘 `paseo-multi-repo/test-results/ssf001/`；
     - 活体状态触发遵循 `04` `v1.3` 能力映射表：受控 provider 不可用时精确标对应子断言 `BLOCKED(env)`，绝不假绿；
     - `try/finally` 复用 `stopOwnedIsolatedDaemon` 与 Chrome `userDataDir`/PID 归属清理并校验 `~/.paseo/config.json` SHA-256 与目录快照。
   - 适配 `paseo-multi-repo.e2e.mjs` / `msg001-cases.mjs` / `mrs001-cases.mjs` 中依赖默认展开空闲工作区/会话的夹具（仅先展开折叠条，绝不削弱原断言）。

## 验收命令与产物路径
```bash
cd /Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold/paseo-multi-repo && \
npm run typecheck && \
for f in tests/e2e/*.mjs; do node --check "$f" || exit $?; done && \
node --import tsx scripts/bench-sidebar-model.ts 2>&1 | tee /tmp/opencode/paseo-sidebar-status-sort/t03-bench.log
```
完成后创建本地保护提交（绝不提交 `node_modules` 软链或 `test-results/` 临时产物），交独立 QA 执行全量真浏览器 E2E 与独立 CR 双轴代码审查。
