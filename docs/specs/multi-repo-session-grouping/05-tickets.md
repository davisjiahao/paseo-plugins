# 05 · 工单列表：多仓侧边栏按子仓挂载会话（`MSG-001`）

> 四份基线文档已完成 Gate 1–4 评审与关闭核验（[README](README.md)、[01-prd.md](01-prd.md) `v1.0 Approved`、[02-impact-analysis.md](02-impact-analysis.md) `v1.1 Approved`、[03-tech-spec.md](03-tech-spec.md) `v1.2 Approved`、[04-test-plan.md](04-test-plan.md) `v1.2 Approved`；评审证据：`/tmp/opencode/msg001-docs-cr-report.md`、`/tmp/opencode/msg001-docs-cr-r2-report.md` 及 P1-1 旧键 `labels["multi-repo-alias"]` 同序对齐核验）。

## 依赖拓扑

```mermaid
flowchart LR
    T1["T1: 侧边栏模型与 UI Store（TDD）"] --> T3["T3: 多仓侧边栏 UI 拓扑重构与交互"]
    T2["T2: Bridge 防提权/选仓统一与 CLI --repo（TDD）"] --> T4["T4: 独立 QA 验证与真实浏览器 E2E"]
    T3 --> T4
    T4 --> T5["T5: 独立代码 CR 审查与收尾"]
```

---

## Ticket T1 · 侧边栏归属解析、唯一归位分区与 `ui-store` 子仓折叠态（TDD）

- **角色 / 依赖**：`[fe]`（`worker-agy-neon`） / 无前置阻塞（可先执行）
- **追溯基线**：`REQ-MSG001-01..05`、`AC-MSG001-01..06`、`CONTRACT-MSG001-01..04`、`TC-MSG001-01..06`
- **精确改动文件与行区间**（相对 `/Users/didi/paseo-plugins/paseo-multi-repo/`）：
  1. `client/sidebar/sidebar-model.ts`（`L117-125, L218-320, L363-440, L487-501, L814-983`）：
     - 扩展 `matchAgentRepoAlias` 入参保持 `title?: string | null` 可选兼容，按 `metadata.multiRepoRepoAlias` → `labels["paseo.multi-repo.repo-alias"]` → `labels["multi-repo-alias"]` → `metadata.multiRepoRepoId` → `labels["paseo.multi-repo.repo-id"]` → `cwd` 最长目录边界前缀 → `matchRepoAliasFromTitlePrefix(title, validAliases)` 顺序解析；导出 `hasAmbiguousMultiRepoTitlePrefix`；
     - 在 `AgentTreeNode` 增加可选字段 `delegatedRepoDescendantCount?: number`、`delegatedRepoRunningCount?: number`；
     - 新增 `MultiRepoSessionGroup`、`MultiRepoAgentPartition` 与纯函数 `partitionMultiRepoAgents`（父链继承、双 alias 标题不继承、唯一归位、跨仓聚合祖先归位计数回填）；
     - 扩展 `formatSubSessionCaption` 兼容 `delegatedRepoTotal` / `delegatedRepoRunning` 六种真值表组合；
     - 扩展 `UnifiedWorkspaceEntry` 新增 `unassignedAgentForest` 与 `repoSessionGroups`（保留 `agentForest` 兼容），`buildUnifiedSidebarModel` 对多仓（`isMultiRepo`）按分区构建并仅将真实可展开父节点纳入 `allParentKeys`。
  2. `client/store/ui-store.ts`（`L7-92, L170-245`）：
     - 在 `UiStoreState` 新增 `collapsedMultiRepos: Readonly<Record<string, true>>`（默认值 `{}`，经 `sanitizeBooleanFlags` 向后兼容 `v1` 快照）；
     - 导出 `toggleMultiRepo(repoKey)`、`expandMultiRepo(repoKey)`、`expandAllMultiRepos()`。
  3. `tests/sidebar-model.test.ts` 与 `tests/ui-store.test.ts`（保留他人已有未提交改动，仅增量追加 `TC-MSG001-01..06` 对应 TDD 单测；先跑 RED 再写实现转 GREEN）。
- **编码纪律**：每一行新增/修改代码均写清中文注释（改动原因、业务背景、影响范围）；不触碰无关文件。
- **验收命令与产物路径**：
  - `cd /Users/didi/paseo-plugins/paseo-multi-repo && npm run typecheck && node --import tsx --test --test-concurrency=2 tests/sidebar-model.test.ts tests/ui-store.test.ts`
  - 验证日志落盘 `/tmp/opencode/msg001/t1-verify.log`。

---

## Ticket T2 · Server Bridge 防提权/选仓统一 与本机 `paseo-profile-run --repo`（TDD）

- **角色 / 依赖**：`[rd]` / `[fe]`（`worker-agy-neon`） / 串行于 T1 之后（保持单写者卫生）
- **追溯基线**：`REQ-MSG001-06`、`AC-MSG001-05/07`、`RISK-MSG001-01/06`、`CONTRACT-MSG001-06..07`、`TC-MSG001-07..12`
- **精确改动文件与行区间**：
  1. `paseo-multi-repo/server/agent-bridge.ts`（`L150-210`）：
     - 调整 `extractRoleMarkers`：保留分源仓位字段（`metaRepoAlias`、`labelRepoAlias`、`legacyLabelRepoAlias`、`metaRepoId`、`labelRepoId`）；当未显式声明 `lead` 角色但存在任意仓位提示时，自动判定 `isWorkerMarked = true`、`hasNonLeadRoleMarker = true`；
     - 调整 `resolveTargetRepoForWorker`：严格按与前端 `CONTRACT-MSG001-01` 完全同序校验 `metadata.multiRepoRepoAlias` → `labels["paseo.multi-repo.repo-alias"]` → `labels["multi-repo-alias"]` → `metadata.multiRepoRepoId` → `labels["paseo.multi-repo.repo-id"]` → `cwd` → `metadata.multiRepoWorktreePath`。
  2. `paseo-multi-repo/tests/agent-bridge.test.ts`：按 TDD 新增 `TC-MSG001-07..08`（含仅传 `repo-alias`/`repo-id` 防提权、标准键与旧键 `multi-repo-alias` 与 `metadata.multiRepoRepoId` 冲突均绑定 A、无标记 Lead 回归）。
  3. `/Users/didi/.agents/workflow/scripts/paseo-profile-run`（**改动前必先备份基线至 `/tmp/opencode/paseo-profile-run.bak` 并记录 `shasum -a 256`**）：
     - 在 `parse_wrapper_args` 新增 `--repo <alias>` / `--repo=<alias>`（出现在 `--` 之前）；缺失值、空/纯空白、以 `-` 开头或重复传 `--repo` 一律中文报错至 stderr 并 `sys.exit(2)`；
     - 在 `build_paseo_command` 自动注入 `--label paseo.multi-repo.repo-alias=<alias>`，且当 `passthrough` 未显式指定 `paseo.multi-repo.role=`（兼容 `--label k=v` 与 `--label=k=v`，不扫描 `--` 之后）时自动补 `--label paseo.multi-repo.role=service-worker`；
     - 更新 `print_usage()`；不传 `--repo` 时输出与基线完全一致。
- **验收命令与产物路径**：
  - `cd /Users/didi/paseo-plugins/paseo-multi-repo && npm run typecheck && GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null node --import tsx --test tests/agent-bridge.test.ts`
  - 使用临时 `--home` 与 PATH 门哨实跑 `TC-MSG001-09..12` 并确认原脚本权限/软链 `/Users/didi/.local/bin/paseo-profile-run` 完好；日志落盘 `/tmp/opencode/msg001/t2-verify.log`。

---

## Ticket T3 · 多仓侧边栏 UI 拓扑重构、子仓折叠与搜索临时展开

- **角色 / 依赖**：`[fe]`（`worker-agy-neon`） / 阻塞依赖：`T1`
- **追溯基线**：`REQ-MSG001-01..05`、`AC-MSG001-01..06`、`RISK-MSG001-03..05`、`CONTRACT-MSG001-05`
- **精确改动文件与行区间**（相对 `/Users/didi/paseo-plugins/paseo-multi-repo/`）：
  1. `client/sidebar/MultiRepoSidebar.tsx`（`L34-45, L242-430, L437-942, L1745-1884, L2065-2100, L2200-2245`）：
     - `DirectWorkspaceAgentRow` 与递归 `SubAgentBranch`：
       - 接收可选 `hideRepoBadge?: boolean`（`true` 时隐藏行尾 `[repoAlias]` 徽标，并向下透传给递归 `SubAgentBranch`）；
       - 接收可选 `forceExpanded?: boolean`（搜索命中祖先链路时渲染期临时展开，不写 `ui-store`）；
       - 读取 `node.delegatedRepoDescendantCount ?? 0` 与 `node.delegatedRepoRunningCount ?? 0` 传入 `formatSubSessionCaption`；仅 `descendantCount > 0` 时渲染左折叠箭头与可点击折叠副文案；若 `descendantCount === 0 && delegatedRepoDescendantCount > 0` 则不渲染空箭头并以纯信息 `Text` 展示副文案；运行态配色条件为 `runningDescendantCount > 0 || delegatedRepoRunningCount > 0`。
     - `MultiRepoWorkspaceSection`：
       - 接收 `unassignedAgentForest`、`repoSessionGroups`、`collapsedMultiRepos`、`searchQuery`；
       - 顶行 `overallBucket` 聚合 `unassignedAgentForest` 与所有 `repoSessionGroups[].agentForest`；
       - 搜索命中临时展开：当 `searchQuery.trim().length > 0` 时，渲染期临时将命中多仓工作区、命中子仓（或含命中会话的子仓）及含命中后代的祖先父节点展开，绝不修改 `ui-store`；
       - L2 上区渲染 `unassignedAgentForest`，下区遍历 `repoSessionGroups`：有会话子仓左侧显示折叠箭头（`hitSlop={{ top: 12, bottom: 12, left: 10, right: 10 }}` + `e.stopPropagation()` + `toggleMultiRepo`）、无会话子仓不显示箭头；点击子仓整行保持 `setFocusedRepo + onOpenWorkspace`；有会话子仓在 `+` 左侧显示聚合 `StatusRing`（保留 `+` 常驻及 `hitSlop={12}`）；未折叠且有会话时下方缩进渲染 `group.agentForest`（传 `hideRepoBadge={true}`）。
     - `handleCreateRepoSession` 创建会话成功后调用 `expandMultiRepo(repoActionKey)`；
     - 顶部工具栏「展开子会话 / 折叠子会话」：展开时同步调 `expandAllSubAgents` + `expandAllMultiRepos()`；折叠时仅调 `collapseAllSubAgents()`；支持仅存在 `collapsedMultiRepos` 时一键恢复全展开。
  2. 如抽离搜索命中临时展开计算纯函数至 `sidebar-model.ts`，在 `tests/sidebar-model.test.ts` 同步补单测。
- **验收命令与产物路径**：
  - `cd /Users/didi/paseo-plugins/paseo-multi-repo && npm run typecheck && node --import tsx --test --test-concurrency=2 tests/sidebar-model.test.ts tests/ui-store.test.ts tests/agent-bridge.test.ts tests/client-icons.test.ts`
  - 验证日志落盘 `/tmp/opencode/msg001/t3-verify.log`。

---

## Ticket T4 · 独立 QA 验证与真实 Chrome 浏览器 E2E 验收

- **角色 / 依赖**：`[qa]`（`qa-codex-sol`） / 阻塞依赖：`T1, T2, T3`
- **追溯基线**：`04-test-plan.md`（`v1.2 Approved`）、`TC-MSG001-01..18`
- **任务要点**：
  1. 独立执行 `npm run typecheck`、定向单测、全量 `npm test`（对照基线区分既有 `git-engine-watcher` 3 项失败）及 CLI `TC-MSG001-09..12` 实测；
  2. 扩展并实跑 `paseo-multi-repo/tests/e2e/paseo-multi-repo.e2e.mjs --isolated`（真实 Chrome + 临时回环 Daemon + `DaemonClient` seed），强制执行并断言 `TC-MSG001-13..18`（涵盖唯一归位、混合与递归副文案、子仓折叠与 Diff 聚焦分离、`+` 新建自动展开、390x844 触控热区、三层折叠搜索临时展开与清空恢复、工具栏协同与 1-repo/单仓回归）；
  3. 完整证据落盘 `paseo-multi-repo/tests/e2e/artifacts/`（JSON 报告、4 组截图、trace ZIP）与 `/tmp/opencode/msg001/qa-report.md`，确保临时 Daemon/浏览器/临时目录全部清理释放端口。

---

## Ticket T5 · 独立代码双轴 CR 审查与收尾

- **角色 / 依赖**：`[cr]`（新开独立 `codex/gpt-6.2-astra`） / 阻塞依赖：`T4`
- **任务要点**：严格只读，对本次改动全部 diff（含 `paseo-multi-repo/` 源码/测试与 `paseo-profile-run` 脚本）、QA 实测日志与 E2E 产物执行 Spec + Standards 双轴审查，报告落 `/tmp/opencode/msg001/code-cr-report.md`。无 P0/P1 阻塞项即放行收尾并归档全部临时子 Agent。
