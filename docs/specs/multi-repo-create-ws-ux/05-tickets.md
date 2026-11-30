# 05 · 实施工单索引（`MRW-001`）

> 关联已批准基线（Gate 1–4 `Approved`）：
> - [01 PRD](01-prd.md) `v1.1` (`f4968ba8`)
> - [02 影响分析](02-impact-analysis.md) `v1.1` (`ff8e4659`)
> - [03 技术方案](03-tech-spec.md) `v1.1` (`12fd39f5`)
> - [04 测试方案](04-test-plan.md) `v1.1` (`1ffe43a9`)
>
> 执行约束：全部工单归属 `paseo-multi-repo/` 单仓单写者，按 `T1 → T2 → T3` 串行派发给 `[fe]`（`worker-agy-neon`），每票控制在约 100K 上下文内完成；严禁触碰 `context-handoff/`、`dchat-bridge/`、`smartspace-sync/`、`.gitignore`；每行代码改动必须带中文注释（说明原因、业务背景与影响范围），循 TDD（RED → GREEN → REFACTOR）。

## 依赖拓扑

```mermaid
flowchart LR
    T1["T1: 服务端项目浏览/探测/注册 RPC + 契约 + 命名引擎与 Store"] --> T2["T2: 公共 AddProjectModal 与 BranchPicker + 接入追加仓库/仓库组"]
    T2 --> T3["T3: CreateWorkspaceScreen 极简交互重构 + 完整 E2E 升级"]
    T3 --> QA["独立 QA (qa-codex-sol): 单测 + 真实浏览器 E2E 验收"]
    QA --> CR["独立 CR (reviewer-codex-astra): 代码双轴审查"]
```

---

## Ticket T1：服务端项目浏览/探测/注册 RPC + 契约 + 命名引擎与单仓模式持久化

- **Blocked by**: None（可立即启动）
- **角色**: `[fe]`（`worker-agy-neon`）
- **追溯锚点**: `REQ-MRW001-01..05,07` / `CONTRACT-MRW001-01..04` / `DEC-MRW001-01..06` / `TC-MRW001-01,02,03,06,07,08,09,10,11,12,22`
- **目标文件与行区间**:
  - `paseo-multi-repo/shared/schema.ts`（末尾追加：`BrowseDirectory*`、`ProbeGitRepo*`、`RegisterProject*` Schema，严禁引入宿主/Node 依赖）
  - `paseo-multi-repo/shared/rpc.ts`（L104-137：新增 3 个独立具名导出 `browseDirectoryRpc`、`probeGitRepoRpc`、`registerProjectRpc`，保持 `multiRepoContracts` 为原 10 项）
  - `paseo-multi-repo/server/project-browser.ts`（**新增模块**：实现 `browseDirectory`、`probeGitRepo`、`registerProject`，支持 `execFile`/`fs`/`env`/`paseo` 依赖注入；严格实现：`<=200` 截断、并发上限 16 `.git` 探测、`EACCES`/`EPERM`→`permission_denied`、先 `realpath` 再校验输入和 `gitRoot` 卷根 `root_forbidden`、缺失/空白 `PASEO_HOME` fail-closed 且 CLI 调用为 0、子进程环境副本删 `PASEO_HOST` 显式传 `--home`、全参数 `execFile` 数组禁 shell 拼接）
  - `paseo-multi-repo/index.server.ts`（L2-15, L144-148：注册 3 个新 RPC handler）
  - `paseo-multi-repo/server/provisioner.ts`（L768-784 附近核对聚合目录 `EEXIST` 与分支占用错误可辨识标识，如加稳定前缀 `[SLUG_CONFLICT]` / `[BRANCH_CONFLICT]` 且不破坏既有测试断言）
  - `paseo-multi-repo/client/store/ui-store.ts`（L9-92, L309-329：新增 `SingleRepoIsolationMode` = `"branch-off" | "local" | "checkout-branch"` 持久化与旧快照兼容）
  - `paseo-multi-repo/client/wizard/repo-utils.ts`（L1-127：保留 `slugifyTitle`；新增 `deriveWorkspaceKind`、`generateAutoSlug`、`resolveUniqueAutoSlug`［严格 4 位后缀、最多 10 次重试、耗尽返回 `{ ok: false, error }`］、`resolveWorkspaceSlug`、`resolveDefaultBranchName`、`resolveDefaultWorkspaceTitle`、`isRetryableSlugOrBranchConflictError`；扩展 `buildSingleRepoWorkspaceCreateInput` 支持 `branch-off` 补传 `refName: baseBranch` 及 `checkout-branch` 映射 `action: "checkout"` + `refName: branch`）
  - 测试文件：`paseo-multi-repo/tests/project-browser.test.ts`（新增）、`tests/schema.test.ts`、`tests/repo-utils.test.ts`、`tests/ui-store.test.ts`
- **验收命令与产物路径**:
  - `cd /Users/didi/paseo-plugins/paseo-multi-repo && npm run typecheck && npm test` 全绿（0 failed, 0 skipped）
  - 实测报告落盘 `/tmp/opencode/mrw001-t1-report.md`（含 TDD 红绿证据、新增用例列表、551 子目录 SSD 响应耗时实测值）

---

## Ticket T2：公共 `AddProjectModal` 与 `BranchPicker` 组件 + 接入追加仓库与仓库组设置

- **Blocked by**: T1
- **角色**: `[fe]`（`worker-agy-neon`）
- **追溯锚点**: `REQ-MRW001-03..06` / `AC-MRW001-05,06,07,08` / `TC-MRW001-17,18,19,20,24`
- **目标文件与行区间**:
  - `paseo-multi-repo/client/wizard/AddProjectModal.tsx`（**新增公共组件**：遵循 RN 原语 + `theme.colors.*` + PascalCase Lucide `<Icon />`；包含常用根目录快捷 Chip、顶部路径输入与 `~` 跳转、子目录过滤、上级 `..` 导航、Git 仓徽标列表、250ms 防抖 `probeGitRepoRpc` 实时状态条［正常 Git 仓 + 默认分支 / Git 子目录提示与一键切根目录 / 非 Git 目录禁用确认 / 已注册提示］、调用 `registerProjectRpc` 并在失败时保留路径与报错允许原地重试、成功后回调 `onProjectAdded`）
  - `paseo-multi-repo/client/wizard/BranchPicker.tsx`（**新增公共可搜索分支选择器组件**：支持关键词实时过滤本地/远端分支、区分展示占用状态［`occupiedByWorktrees`］并在 `mode="checkout"` 时禁选占用分支且展示占用路径）
  - `paseo-multi-repo/client/wizard/AttachRepoModal.tsx`（L106-118, L161-176, L244-265：在标题行和空列表态接入 `AddProjectModal`，注册成功后自动选中并支持新项目在 `useProjects` 推送前不丢失展示）
  - `paseo-multi-repo/client/settings/RepoSetsScreen.tsx`（L114-123, L213-237, L614-636：在编辑仓库组 Modal 的仓库选择区及空态接入 `AddProjectModal`，注册成功后幂等加入 `draftRepos` 且在推送前正常展示）
  - 测试文件：新增 `paseo-multi-repo/tests/add-project-modal.test.ts`（测试纯辅助逻辑、幂等加入去重与失败保留状态）并确保 `tests/client-icons.test.ts` 全绿
- **验收命令与产物路径**:
  - `cd /Users/didi/paseo-plugins/paseo-multi-repo && npm run typecheck && npm test` 全绿
  - 实测报告落盘 `/tmp/opencode/mrw001-t2-report.md`

---

## Ticket T3：`CreateWorkspaceScreen` 极简交互重构 + 竞态/重试单测 + E2E 用例升级

- **Blocked by**: T1, T2
- **角色**: `[fe]`（`worker-agy-neon`）
- **追溯锚点**: `REQ-MRW001-01..07` / `AC-MRW001-01..10` / `TC-MRW001-04,05,13..21,23,24`
- **目标文件与行区间**:
  - `paseo-multi-repo/client/wizard/CreateWorkspaceScreen.tsx`（全量重构 L37-1108：移除显式单/多仓模式按钮，改为 `deriveWorkspaceKind` 自动推导；置顶可搜索仓库列表 + `+ 新增本地项目`［复用 `AddProjectModal`］+ 仓库组模板 Chip + 兼容 `params.setId`/`params.mode`；单仓呈现 3 选 1 隔离分段［`ui-store` 持久化］、零 `alias`、零重复分支框、`local` 零分支阻塞直接调 `paseo.workspaces.open` + `navigation.openWorkspace`、`checkout-branch` 用 `BranchPicker` 自动预选首个未占用非默认分支、`branch-off`/`checkout-branch` 缺失 `projectRef` 回退 `paseo.workspaces.create`；多仓提供可选标题 + 折叠高级设置 + 自动生成 slug 遇 `EEXIST`/分支占用最多 3 次自动换 4 位后缀重试 + 折叠冲突外露告警卡片与一键避冲突；所有失败保留完整表单状态）
  - `paseo-multi-repo/tests/create-workspace-flow.test.ts`（新增：覆盖 `TC-MRW001-04` 推送竞态回退、`TC-MRW001-05` local 模式跳过 pending 分支查询、`TC-MRW001-01/15` 提交自动换后缀重试 3 次与耗尽保留输入、`TC-MRW001-24` 失败原地重试）
  - `paseo-multi-repo/tests/e2e/paseo-multi-repo.e2e.mjs`（修复漂移旧文案并完整扩展 MRW-001 真实浏览器 E2E 场景：`U4` 注册前插件进程 `PASEO_HOME` 硬门槛 + 真实 `~/.paseo` 前后比对、`TC-MRW001-13..21, 23` 全量断言及完善 `finally` 清理）
- **验收命令与产物路径**:
  - `cd /Users/didi/paseo-plugins/paseo-multi-repo && npm run typecheck && npm test` 全绿（不在此票宣称独立 E2E 验收通过，真实浏览器 E2E 交由独立 QA `qa-codex-sol` 执行核验）
  - 实测报告落盘 `/tmp/opencode/mrw001-t3-report.md`
