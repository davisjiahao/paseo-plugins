# 02 · 影响范围与风险分析：`paseo-multi-repo` 新建工作区重构与现场新增 Project

> 先读 [使用与来源索引](README.md) 与 [01 PRD](01-prd.md)。本文汇总 Gate 2 现状代码/SDK 实证证据（原始报告 `/tmp/opencode/multi-repo-ws-ux-impact-evidence.md`）、已关闭未知项、受影响文件清单及 FMEA 风险控制。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 | `MRW-001` |
| 文档 ID / 模板修订 | `DOC-MRW001-02` / `v2.0` |
| 文档版本 / 状态 | `v1.1` / `InReview` |
| 作者 / 取证人 | `fe`（`worker-agy-neon` 实地取证）+ `led`（汇总核验） |
| 独立评审人 | `reviewer-codex-astra`（首轮 `v1.0` 已评，待 `v1.1` 增量复审） |
| 基线版本 / 日期 | `main @ e6d6a08`（`0bcd924..e6d6a08` 在 `paseo-multi-repo/` 无差异），`@getpaseo/client@0.18.1`，`@getpaseo/plugin@0.18.1` / `2026-11-30` |
| 关联基线 | [01 PRD](01-prd.md) `v1.1`、[03 技术方案](03-tech-spec.md) `v1.1`、[04 测试方案](04-test-plan.md) `v1.1` |

## 1. 现状拓扑与关键未知项核实结论

```mermaid
flowchart TD
    UI1["CreateWorkspaceScreen.tsx (核心重构)"]
    UI2["AttachRepoModal.tsx (接入新增项目)"]
    UI3["RepoSetsScreen.tsx (接入新增项目)"]
    STORE["ui-store.ts (记忆单仓模式)"]
    UTILS["repo-utils.ts (自动命名与单仓入参)"]
    NEWUI["新增: AddProjectModal.tsx + BranchPicker.tsx"]
    SDK["@getpaseo/plugin & client SDK<br/>workspaces.open / workspaces.create / projects.ref"]
    RPC["shared/rpc.ts + shared/schema.ts<br/>新增 3 个独立具名 RPC"]
    SRV["index.server.ts + 新增 server/project-browser.ts"]
    CLI["目标主机 paseo project create --json + Node fs + git"]

    UI1 --> NEWUI
    UI2 --> NEWUI
    UI3 --> NEWUI
    UI1 --> STORE
    UI1 --> UTILS
    UI1 --> SDK
    NEWUI --> RPC
    RPC --> SRV
    SRV --> CLI
```

### 1.1 已核实的关键未知项（U1–U3）

| 未知项 | 核实结论 | 证据级别 | 原始证据来源 |
| --- | --- | --- | --- |
| `U1` 插件服务端注册 Project 与 isolated `--home` | `PluginServerContext` 仅在 RPC 回调注入 `context.paseo`（仅暴露 `projects.list/subscribe`，无 `addProject`）；但插件子进程完整继承 daemon 的 `PASEO_CLI` / `PASEO_HOME` 环境变量，且 `paseo project create <dir> --json` 对已注册项目幂等返回 `{ projectId, name, kind, path }`（exit 0）。**关键防坑（Fail-Closed）**：CLI 在 `PASEO_HOME` 与 `PASEO_HOST` 同时存在时会抛 `TARGET_AMBIGUOUS`，而在两者皆空时会回落默认 `~/.paseo`；因此服务端调用注册 CLI 前**必须确认非空 `process.env.PASEO_HOME`**（缺失/空白直接报错拒绝，CLI 调用数为 0），已知时显式传 `--home <PASEO_HOME>` 且仅在子进程 env 副本中删除 `PASEO_HOST`。 | 静态核查 + 实跑观测 | `plugin-process.js:414-429`, `ps eww`, `daemon-target.js:8-33`, 实测 `paseo project create /Users/didi/paseo-plugins --json` |
| `U2` 单仓 3 模式 SDK 精确契约与 `useProjects` 竞态 | 1) 协议 `source.action` 枚举为 `"branch-off" \| "checkout"`（**不是** `"checkout-branch"`）；<br>2) `action: "checkout"` 必须传 `refName`（缺省抛 `MissingCheckoutTargetError`）；<br>3) `action: "branch-off"` 服务端读取 `input.refName` 作为基准分支（既有 `repo-utils.ts` 仅传 `baseBranch` 存在隐性缺陷，需一并补传 `refName: baseBranch`）；<br>4) `paseo.workspaces.open(cwd)` 调用 `findOrCreateWorkspaceForDirectory` **复用已有本地工作区**并返回 `PaseoWorkspaceHandle`，不自动导航，前端须接着调 `navigation.openWorkspace`；<br>5) `useProjects` 无 `refetch()`，刚注册项目存在推送短延迟，`projects.ref(ref).createWorkspace` 可能同步抛 `Project is no longer available`，需在 `projectRef` 暂缺时回退 `paseo.workspaces.create(...)`。 | 静态核查 | `resolve-worktree-creation-intent.js:34-90`, `session.js:5814-5880`, `reference-api.js:28-34`, `client/dist/index.d.ts:88-96,164-165` |
| `U3` 前端 UI 组件约束与持久化落点 | 1) `@getpaseo/plugin/client/ui` 的 `Combobox`/`Select` 仅限 Composer/NewWorkspaceItem，普通 Screen/Modal 须沿用 RN `View/TextInput/Pressable/ScrollView/Icon` 与 `theme.colors.*`；<br>2) `tests/client-icons.test.ts` 强制校验 `<Icon name="..." />` 为 PascalCase Lucide 名称；<br>3) `client/store/ui-store.ts` 已具备完整 web/RN 安全持久化与跨标签同步，适合新增 `singleRepoIsolationMode`（默认 `"branch-off"`），不污染 host settings。 | 静态核查 | `ui.d.ts:1-236`, `client/store/ui-store.ts:7-92`, `tests/client-icons.test.ts` |
| `U4` isolated E2E daemon 子进程 `PASEO_HOME` 继承实测（残余待验） | 在 `tests/e2e/paseo-multi-repo.e2e.mjs --isolated` 首次触发注册之前，必须先核实 `realpath(pluginProcess.PASEO_HOME) === realpath(TMP_PASEO_HOME)` 作为硬门槛，取证不成功立即退出并清理，防止误写默认 `~/.paseo`。 | 未验证（非阻塞，纳入 E2E 硬门槛实测关闭） | `tests/e2e/paseo-multi-repo.e2e.mjs:653-712` |

## 2. 受影响文件与调用面清单

| IMP ID | 文件路径 | 影响行区间 / 变更类型 | 关联 REQ | 兼容性与回归注意 |
| --- | --- | --- | --- | --- |
| `IMP-MRW001-01` | `paseo-multi-repo/shared/schema.ts` | 末尾追加（新建 3 组 RPC Schema） | `REQ-MRW001-04,05,07` | 严禁导入 `node:`/`react`/`../server`/`../client`（`tests/schema.test.ts:254-260` 门禁） |
| `IMP-MRW001-02` | `paseo-multi-repo/shared/rpc.ts` | L104-137（新增 3 个独立具名 RPC 导出） | `REQ-MRW001-04,05` | 保持 `multiRepoContracts` 维持 10 项不改（`tests/schema.test.ts:243` 门禁） |
| `IMP-MRW001-03` | `paseo-multi-repo/server/project-browser.ts`（新增）+ `index.server.ts` | 新增服务端模块并注册 3 个 `server.handle` | `REQ-MRW001-04,05,07` | 独立成模块不膨胀 `provisioner.ts`（1578 行）；支持依赖注入便于单测 |
| `IMP-MRW001-04` | `paseo-multi-repo/client/store/ui-store.ts` | L9-92, L309-329（新增 `singleRepoIsolationMode`） | `REQ-MRW001-03` | 兼容旧 v1 `localStorage` 快照，非法枚举回退 `"branch-off"` |
| `IMP-MRW001-05` | `paseo-multi-repo/client/wizard/repo-utils.ts` | L1-127（扩展自动命名、无冲突 slug、单仓 `checkout` & `refName`） | `REQ-MRW001-01..03` | 保留既有 `slugifyTitle` 导出行为不变；同步更新 `buildSingleRepoWorkspaceCreateInput` 单测 |
| `IMP-MRW001-06` | `paseo-multi-repo/client/wizard/AddProjectModal.tsx` & `BranchPicker.tsx`（新增） | 新增公共「现场添加 Project」与「可搜索分支选择器」组件 | `REQ-MRW001-03..06` | 所有 `<Icon />` 严格使用 PascalCase Lucide 名称 |
| `IMP-MRW001-07` | `paseo-multi-repo/client/wizard/CreateWorkspaceScreen.tsx` | L37-1108（核心交互与提交流程重构） | `REQ-MRW001-01..04,06` | 4 个外部入口（`index.client.tsx`, `MultiRepoSidebar.tsx`, `MultiRepoChangesPanel.tsx`）调用签名零破坏；兼容 `params.setId` 与静默兼容 `params.mode` |
| `IMP-MRW001-08` | `paseo-multi-repo/client/wizard/AttachRepoModal.tsx` & `client/settings/RepoSetsScreen.tsx` | `AttachRepoModal:114-265`, `RepoSetsScreen:119-636` | `REQ-MRW001-06` | 接入 `AddProjectModal`，注册成功后自动选中/幂等去重 |
| `IMP-MRW001-09` | `paseo-multi-repo/tests/*.test.ts` & `tests/e2e/paseo-multi-repo.e2e.mjs` | 新增服务端/命名/store 单测，同步更新过时的 E2E 文案与新增 UX 用例 | `REQ-MRW001-07` | 严禁触碰同仓无关目录（`context-handoff/`、`dchat-bridge/`、`smartspace-sync/`、`.gitignore`） |

## 3. FMEA 风险分析与控制措施

| RISK ID | 失效模式 | 触发根因 | 潜在影响 | 预防与控制措施 | 关联 AC |
| --- | --- | --- | --- | --- | --- |
| `RISK-MRW001-01` | Isolated E2E 或多实例场景把测试 Project 误注册到用户真实 `~/.paseo` | 缺失 `PASEO_HOME` 仍放行 CLI、未传 `--home` 或未清洗 `PASEO_HOST` 导致命中默认 home 或抛 `TARGET_AMBIGUOUS` | 污染宿主真实项目列表或注册报错 | 缺失/空白 `PASEO_HOME` 时 fail-closed 直接报错且 CLI 调用为 0；已知时显式传 `--home` 且仅在子进程 env 副本 `delete env.PASEO_HOST`；`U4` 注册前校验进程 `PASEO_HOME` 真路径相等 | `AC-MRW001-06,10` |
| `RISK-MRW001-02` | 命令注入、符号链接绕过卷根拦截或浏览超大目录卡死 daemon | 拼接 shell 命令、未先 `realpath` 导致 symlink 指向 `/` 绕过校验、或对数千子目录逐个跑 `git rev-parse` | 安全漏洞、在卷根执行 Git 或插件服务端阻塞 | 全部子进程强走 `execFile` 数组；目录浏览仅轻量 `fs.access(".git")` + 并发上限 16 + 返回截断 `<= 200`；输入目录与探测所得 `gitRoot` 均先 `realpath` 再校验卷根拦截 `root_forbidden` | `AC-MRW001-09` |
| `RISK-MRW001-03` | 单仓 `checkout-branch` 或自定义 `baseBranch` 提交失败/静默失效 | 错传 `action: "checkout-branch"` 或遗漏 `refName` | 宿主抛 `MissingCheckoutTargetError` 或基准分支静默回退默认分支 | 严格映射 `action: "checkout"` + `refName: branch`；`branch-off` 同时传 `refName: baseBranch` | `AC-MRW001-04` |
| `RISK-MRW001-04` | 现场新增 Project 后立刻点击创建单仓 worktree 报 `Project is no longer available` | `useProjects` 异步推送滞后于 RPC 返回 | 用户刚添加完项目第一次点创建失败 | 新项目直接入 `selectedRepos`；单仓提交优先用 `projectRef`，缺失时自动回退 `paseo.workspaces.create(...)` | `AC-MRW001-06` |
| `RISK-MRW001-05` | 折叠高级设置中存在分支占用冲突导致提交按钮被禁用但用户看不到原因 | 表单折叠隐藏了错误提示 | 用户困惑为何无法点击创建 | 当折叠区内存在校验阻塞或分支占用冲突时，主按钮上方直接展示内联错误提示并提供「一键避冲突 / 展开查看」按钮 | `AC-MRW001-03` |
| `RISK-MRW001-06` | 单仓 `local` 模式被 `listBranchesRpc` 慢请求阻塞 | 仍沿用旧版“等待全部已选仓 `listBranchesRpc` 完成才可提交”校验 | 用户点「直接打开本地目录」仍需等待分支查询 | `single + local` 模式直接跳过分支校验与 `listBranchesRpc` 阻塞，选仓即刻可点「打开本地工作区」 | `AC-MRW001-04` |

## 4. Gate 2 评审记录

| 评审版本 | 关联基线 | 作者 | 评审人/独立性 | 日期 | 结论 | 问题/处置 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` | `01 v1.0` / `0bcd924` | `fe` / `led` | `reviewer-codex-astra`（独立只读 CR） | `2026-11-30` | `ChangesRequested` | [CR 报告](/tmp/opencode/mrw001-docs-cr.md) 提出 `P1-01`、`P1-04`（`b8a04278...`，已由 `v1.1` 替代） |
| `v1.1` | `01 v1.1` / `e6d6a08` | `fe` / `led` | 待 `reviewer-codex-astra` 增量只读复审 | `2026-11-30` | `InReview` | 已闭环 `P1-01`（缺 `PASEO_HOME` fail-closed）与 `P1-04`（先 `realpath` 再卷根校验） |
