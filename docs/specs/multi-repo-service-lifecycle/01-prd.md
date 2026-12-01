# 01 · 产品需求文档：`paseo-multi-repo` 服务动态增删、代理自动编排与单仓升级多仓

> 先读 [使用与来源索引](README.md) 的落点、状态、ID 和门禁约定。本文回答业务“为什么、为谁、做到什么”，现状影响与技术契约将在后续 `02-impact-analysis.md` 与 `03-tech-spec.md` 中展开。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `MRS-001` / 本地规划（无外部 Tracker） |
| 文档视角 / 归属服务 | 单仓单插件：`paseo-multi-repo`（Client UI + Plugin Server RPC + Agent Tools） |
| 文档 ID / 模板修订 | `DOC-MRS001-01` / `v2.0` |
| 文档版本 / 内容指纹 | `v1.1` / 基线 `main`（`2872701`） |
| 文档状态 | `InReview` |
| 作者 / 责任人 | `led`（主控，委托 `easy` 起草初稿，`fe` 按 QA 意见收口 `v1.1`） |
| 贡献人 / 各服务设计人 | `fe`（`02/03` 起草与 `v1.1` 收口），`qa`（`qa-codex-sol` 已完成 Gate 1/3 可测性审阅，见 `/tmp/opencode/mrs001-qa-input.md`） |
| 独立评审人 / led 核验人 | 待独立只读 CR 评审 / `led` |
| 更新日期 / 来源核查日期 | `2026-11-30` / `2026-11-30` |
| 关联文档与精确版本 | [README 索引](README.md) `v1.1`；[02 影响分析](02-impact-analysis.md) `v1.1`（InReview）；[03 技术方案](03-tech-spec.md) `v1.1`（InReview）；[04 独立测试方案](04-test-plan.md) `v1.0`（Draft） |
| 共享总纲 / 共享契约 | N/A（单插件需求，无跨仓共享契约） |
| 本服务切片 / 实际工作区 | `/Users/didi/paseo-plugins/paseo-multi-repo`（repo root `/Users/didi/paseo-plugins`，分支 `main`） |
| 适用 / 裁剪 | 全部核心章节适用；2.1 权限模型按本机/已授权 Paseo Host 裁剪（无多租户 RBAC） |
| Gate / 审批对应版本 | `Gate 1` / 用户已确认 Q1–Q10，`qa` 可测性审阅（B1–B3）已闭环至 `v1.1`，待独立只读 CR 审批 |

### 0.1 来源、假设与用户锁定决策

| 来源 ID | 来源文件 / 对话记录 | 可核实的业务事实 | 关联 REQ/AC | 备注 |
| --- | --- | --- | --- | --- |
| `SRC-01` | 用户原始需求（`2026-11-30`） | 多仓库工作区需支持手动增删服务、代理自动增删服务，以及单仓工作区升级为多仓工作区 | `REQ-MRS001-01..10` | 原始需求 |
| `SRC-02` | 现状代码调研报告（`/tmp/opencode/multi-repo-service-mgmt-research.md`） | `attachRepo` 已实现但缺同 `repoRoot` 服务端去重；`detachRepo` 仅服务端实现且缺全量安全校验、`repos.min(1)` 与活跃进程校验，前端 UI 完全缺失；Lead 尚无项目发现与服务增删工具；Paseo 0.18.1 不支持原地改 `workspaceDirectory`/`agent.workspaceId` | `REQ-MRS001-01..10` | 静态核查 |
| `SRC-03` | 用户锁定决策 Q1–Q10（`2026-11-30`） | 锁定服务有改动口径与删除逃生舱（Q1/Q7）、最小 1 服务边界（Q2）、代理新增来源与分支策略（Q3）、Lead 专属与 `reason` 审计及禁 `reload()`（Q4）、新建单仓 1-repo 容器（Q5/Q8）、存量单仓升级与自包含跨工作区 Handoff（Q6/Q9/Q10） | `REQ-MRS001-01..10` | 已锁定基线 |

## 1. 业务问题、目标与范围

### 1.1 现状与目标

- **当前行为**：
  1. **手动增删不完整**：`attachRepo` 可通过「挂载兄弟仓」弹窗新增服务，但服务端未拦截同 `repoRoot` 重复挂载；`detachRepo` 前端完全无入口，且服务端仅检查工作区 dirty，不拦截未推送提交/敏感忽略文件/活跃子会话，甚至允许删至 0 服务空壳。
  2. **代理无法自主调整服务范围**：Lead Agent 仅拥有 `multi_repo_list`、`multi_repo_git_status`、`multi_repo_spawn_service_agent`、`multi_repo_open_terminal`，发现需求牵涉新服务或可排除某服务时，只能口头让用户手动操作。
  3. **单仓向多仓演进断流**：新建单仓为原生目录无法原地挂入第 2 个服务；存量单仓遇到跨仓需求时，只能手动重建多仓工作区并丢失当前对话上下文。
- **期望结果**：
  1. **安全完整的手动增删**：UI 提供清晰的移除服务入口与风险确认（含强删逃生舱），服务端补齐同 `repoRoot` 去重、完整 Git 安全校验、活跃会话/终端阻断及至少保留 1 个服务边界。
  2. **可控的代理自动编排**：Lead Agent 可自主发现已注册项目并按需求增删服务（强制带 `reason` 审计），运行中工具与目录实时生效不中断当前回合，删除严格 fail-closed 绝不误删未提交或未推送代码。
  3. **不断流的单仓演进**：新建隔离 worktree 单仓默认走 1-repo 容器、UI 保持单仓简洁视图并支持 Lead 原地扩容；存量原生单仓支持人工一键升级为新多仓并可选移交活跃会话上下文。

| 目标 ID | 成功指标与口径 | 当前基线 | 目标值 | 观察方式 | 关联 AC |
| --- | --- | --- | --- | --- | --- |
| `GOAL-01` | 多仓工作区手动移除闲置服务操作闭环率 | 0%（前端无入口） | **100%**（支持安全移除、风险拦截与强删逃生舱） | 浏览器 E2E + 服务端单测 | `AC-MRS001-01..03` |
| `GOAL-02` | Lead Agent 自动新增/排除服务无需人工介入率（满足前置安全条件时） | 0%（无工具） | **100%**（单回合内完成且不触发 `reload()` 中断） | 集成测试 + Agent 工具单测 | `AC-MRS001-04..06` |
| `GOAL-03` | 新建单仓原地扩容与存量单仓升级上下文保留 | 需手动重建并丢上下文 | 新建单仓 **0 次重建**原地扩容；存量升级 **1 次确认**完成建仓与可选 Handoff | 浏览器 E2E + 服务端测试 | `AC-MRS001-07..10` |

### 1.2 范围与明确不做

| 范围项 | 本期包含 | 本期不包含 | 对外可见变化 / 兼容约束 | 关联 REQ |
| --- | --- | --- | --- | --- |
| 手动增删服务 | 服务端同 `repoRoot` 去重；UI 成员服务移除入口与确认弹窗；`Has Changes` 完整判定；活跃子会话/终端阻断；强删输入别名确认逃生舱；至少保留 1 个服务边界；前端局部缓存清理 | 自动 `git stash` / `git push` 后再删除；跨工作区批量迁移服务 | 保留既有「挂载兄弟仓」交互；移除失败不破坏现有 `.multi-repo.json` 与其他服务 | `REQ-MRS001-01..03` |
| 代理自动编排 | 新增只读 `multi_repo_list_projects` 及写工具 `multi_repo_attach_service` / `multi_repo_detach_service`（仅 Lead）；`reason` 必填审计；分支自动对齐与防冲突；热更新内存索引与 Git watcher | 向 Service Worker 开放增删工具；代理侧 `force=true` 强删；自动注册任意未入库本地路径；调用 `reload()` 刷新提示词 | 现有 `multi_repo_*` 4 个工具行为保持向后兼容 | `REQ-MRS001-04..06` |
| 单仓升级多仓 | 新建隔离 worktree 单仓默认走 1-repo 容器；1-repo 容器侧栏单仓分组呈现与菜单「新增服务」；1-repo Lead 原地扩容后自动切多仓视图；存量原生单仓 UI 菜单升级弹窗（预检+提交两阶段校验）、源分支 `<原分支>-multi` 与自包含跨工作区 Handoff | 「直接打开本地目录」套容器；原地修改已有单仓 `workspaceDirectory`/`agent.workspaceId`；跨 worktree 自动搬运未提交改动（dirty 拦截）；原生单仓向代理注入升级工具；强依赖 `context-handoff` 插件；给原单仓加应用级写锁 | 原单仓工作区与全部历史会话默认「只读保留」（指升级动作本身不修改、不归档、不写入原单仓及其历史会话，不加应用级写锁）；写入兼容 `context-handoff` 溯源标签；**与 `MRW-001` 兼容演进**：`REQ-MRS001-07` 取代 `MRW-001` 中“隔离 worktree 单仓走原生单仓 worktree”的底层落地形态，保留 `MRW-001` 极简表单交互与 Direct/Open（`local`）原生单仓直开不变 | `REQ-MRS001-07..10` |

## 2. 用户、角色、权限与术语

### 2.1 角色及权限边界

| 角色 / 入口 | 允许操作 | 禁止操作 | 越权 / 失效行为 | AC |
| --- | --- | --- | --- | --- |
| 开发者（UI 人工操作） | 手动新增服务；移除非最后一个服务（干净时直接移除，有 `Has Changes` 时需输入服务别名二次确认强删）；触发存量原生单仓升级多仓并可选 Handoff | 删除最后 1 个服务；在目标服务存在 `running`/`initializing` 子会话或活跃终端时强制删除；对存在未提交改动的原生单仓直接升级 | 明确阻断并展示原因与引导文案（如引导改用「安全归档工作区」或先处理活跃会话/未提交改动） | `AC-MRS001-01..03`, `AC-MRS001-08..10` |
| Lead Agent（含 1-repo 容器 Lead） | 统一获取 `multi_repo_list_projects`、`multi_repo_attach_service(reason)` 与 `multi_repo_detach_service(reason)`（含 1-repo 容器 Lead）；发现已注册项目、按需扩容，并在 `repos.length >= 2` 时安全移除无需改动的服务 | 传 `force=true` 绕过安全检查；删除最后 1 个服务（`multi_repo_detach_service` 调用时实时校验 `repos.length <= 1` 强制 fail-closed 拒绝）；删除有 `Has Changes`/敏感忽略文件/submodule/活跃进程的服务；在原生单仓调用任何 `multi_repo_*` 工具；注册未入库本地路径 | 工具返回结构化拒绝原因（fail-closed），由 Lead 向用户说明并请人工决策 | `AC-MRS001-04..07` |
| Service Worker Agent | 仅保留既有只读 `multi_repo_list` | 严禁注入或调用 `multi_repo_list_projects`、`multi_repo_attach_service`、`multi_repo_detach_service` | 不向 Worker 暴露工具；即使异常调用也应在服务端拒绝 | `AC-MRS001-04` |

### 2.2 统一业务语言

| 中文术语 | 统一标识 | 定义 / 取值域 / 业务归属 |
| --- | --- | --- |
| 成员服务 | `Member Repo` | 多仓库工作区 `.multi-repo.json` 中 `repos[]` 的单个 Git worktree 成员，由 `repoId`、`alias`、`repoRoot`、`worktreePath`、`branch`、`baseBranch` 标识 |
| 服务有改动 | `Has Changes` | 成员服务满足以下任一状态：① 存在 staged / unstaged / untracked 未提交变更；② 存在未推送提交（`unpushedCount > 0` 或 `unpushedUnknown`）或相对 `baseBranch` 存在本地提交；③ detached HEAD 存在不可达提交 |
| 1-repo 容器 | `Single-Repo Container` | 通过「新建工作区」向导创建的隔离 worktree 单仓工作区，物理落盘于 `~/.paseo/multi-workspaces/<slug>/<alias>` 并含 `.multi-repo.json`（`repos.length === 1`），侧栏按单仓项目分组简洁展示 |
| 原地扩容 | `In-Place Expand` | 1-repo 容器在不新建工作区、不中断当前 Lead 会话的前提下，由人工或 Lead 挂载第 2 个及以上成员服务并自动切换为多仓视图的过程 |
| 存量升级 | `Legacy Upgrade` | 从既有 Paseo 原生单仓工作区菜单触发，经打开预检与提交锁内复验确认工作区干净（`git add` 仍属 staged 未提交改动继续拦截，须先提交或 `git stash`）后，基于当前 `HEAD` 新建聚合多仓工作区；「只读保留」指升级动作本身不修改、不归档、不写入原单仓工作区及其历史会话（不给原工作区加应用级写锁），并可选执行跨工作区上下文 Handoff |

## 3. 业务旅程与可观察状态

### 3.1 代理自动编排与人工服务生命周期流程

```mermaid
flowchart LR
    U["用户或 Lead 发起服务调整"] --> T{"操作类型"}
    T -->|新增服务| A1["发现/选择 Host 已注册 Git 项目"]
    A1 --> A2{"同 repoRoot 未挂载且分支合法?"}
    A2 -->|否| AR["拒绝并提示重复或分支冲突"]
    A2 -->|是| A3["创建 worktree + 更新元数据/索引/Watcher"]
    A3 --> A4["不中断当前回合，工具与磁盘即时生效"]
    T -->|删除服务| D1{"是否为最后 1 个服务?"}
    D1 -->|是| DR1["一律拒绝：引导安全归档工作区"]
    D1 -->|否| D2{"存在 running/initializing 子会话或活跃终端?"}
    D2 -->|是| DR2["一律拒绝：列出占用项，不隐式终止"]
    D2 -->|否| D3{"存在 Has Changes 或敏感风险?"}
    D3 -->|否| D4["移除 worktree + 清理索引/Watcher/UI 缓存"]
    D3 -->|是 - 代理| DR3["fail-closed 硬拒绝并回报用户"]
    D3 -->|是 - 人工UI| D5["拦截并提示风险；可选输入别名二次确认强删"]
```

### 3.2 单仓演进与存量升级流程

```mermaid
flowchart LR
    S["单仓工作区"] --> K{"工作区形态"}
    K -->|新建向导隔离 worktree| C1["1-repo 容器（侧栏单仓分组）"]
    C1 --> C2["人工菜单或 Lead 挂载第 2 个服务（原地扩容）"]
    C2 --> M["自动切换为多仓工作区视图，Lead 不断流"]
    K -->|Direct/Open 原生单仓| L1["保持原生单仓，菜单提供「升级为多仓工作区」"]
    L1 --> L2{"预检/提交复验源仓是否干净?"}
    L2 -->|有未提交改动| LR["拦截并提示先提交或 git stash 暂存"]
    L2 -->|干净| L3["基于当前 HEAD 切新分支建多仓（不改写原单仓）"]
    L3 --> L4{"勾选移交活跃会话?"}
    L4 -->|否| L5["跳转新多仓工作区"]
    L4 -->|是| L6["自包含抽取上下文并在新多仓创建 Lead"]
    L6 -->|成功| L5
    L6 -->|失败| L7["保留新多仓，提示失败并提供重试 Handoff"]
```

### 3.3 成员服务与工作区形态状态变化

```mermaid
stateDiagram-v2
    state "1-repo 容器（单仓分组）" as OneRepo
    state "多仓运行态（>=2 服务）" as MultiRepo
    state "移除受阻（Has Changes / 占用 / 末仓）" as DetachBlocked
    state "原生单仓（Direct/Open）" as NativeSingle
    state "新建多仓已建 · Handoff 待重试" as UpgradePartial

    [*] --> OneRepo: 新建向导选 1 仓 worktree
    OneRepo --> MultiRepo: 人工或 Lead 挂载第 2 个服务（原地扩容）
    MultiRepo --> MultiRepo: 挂载或安全移除服务（剩余 >=2）
    MultiRepo --> OneRepo: 安全移除至仅剩 1 个服务
    MultiRepo --> DetachBlocked: 触发移除但命中安全/占用/末仓边界
    OneRepo --> DetachBlocked: 尝试移除最后 1 个服务
    DetachBlocked --> MultiRepo: 解除占用或人工输入别名强删
    DetachBlocked --> OneRepo: 保留末仓并改用归档

    [*] --> NativeSingle: Direct/Open 或存量原生单仓
    NativeSingle --> MultiRepo: 存量升级成功且 Handoff 完成/未勾选
    NativeSingle --> UpgradePartial: 新多仓创建成功但 Handoff 失败
    UpgradePartial --> MultiRepo: 重试 Handoff 成功或跳过
```

## 4. 功能需求与业务规则

### 4.1 需求条目

| REQ ID | 场景 | 必须满足的业务行为 | 优先级 | 来源 | AC |
| --- | --- | --- | --- | --- | --- |
| `REQ-MRS001-01` | 手动新增服务去重 | 服务端 `attachRepo` 对归一化 `repoRoot` 去重，同工作区禁止以不同 `alias` 重复挂载同一仓库；保留别名合法性、分支占用校验与失败回滚 | P0 | `SRC-01/02` | `AC-MRS001-01` |
| `REQ-MRS001-02` | 手动移除服务 UI | 侧边栏服务行及工作区菜单提供「移除服务」入口；点击先预检安全状态与占用项；无风险时确认移除并清理 `focusedRepoByWorkspace`、`collapsedMultiRepos` 等局部 UI 状态 | P0 | `SRC-01/02/03` | `AC-MRS001-02` |
| `REQ-MRS001-03` | 移除安全护栏与逃生舱 | `detachRepo` 强制执行三层护栏：① `repos.length <= 1` 一律拒绝并引导「安全归档工作区」（Q2）；② 存在 `running`/`initializing`/`activeTurn` 子会话（含会话枚举失败 fail-closed）或终端启动 `cwd` 等于/位于 `realpath(target.worktreePath)` 子目录内的活跃终端一律硬阻断并列出占用项（Q7）；受限于 `TerminalSchema` 仅记录启动 `cwd`，位于聚合根目录 `meta.rootDir` 的终端在 UI 弹窗展示非阻断提示（提醒用户确认未 `cd` 入待删子仓），避免常规根终端锁死全部删服务操作；宿主不支持 `workspaceTerminals` 能力或终端查询异常时，明确区分“终端已验证”与“允许人工带告警确认”，人工 UI 展示显式能力告警后才允许人工二次确认；③ 非强删复用完整 `Has Changes` 与敏感忽略文件/submodule 校验（Q1）。人工 UI 遇「有改动」或敏感风险时，提供「放弃本地改动并强制移除（输入服务别名确认）」独立二次确认逃生舱（Q1/Q7） | P0 | `SRC-02/03` | `AC-MRS001-02`, `AC-MRS001-03` |
| `REQ-MRS001-04` | 代理权限隔离与发现 | 仅向容器 Lead（含 1-repo 容器 Lead）统一注入 3 个新工具：`multi_repo_list_projects`、`multi_repo_attach_service` 与 `multi_repo_detach_service`；`multi_repo_detach_service` 在**调用时实时检查 `repos.length <= 1` 强制 fail-closed 拒绝**（确保 1-repo Lead 不调用 `reload()` 原地扩容至 2 仓后，同回合仍可安全缩容回 1 仓）；Service Worker 严禁获取或调用上述工具（Q3/Q4/Q8） | P0 | `SRC-02/03` | `AC-MRS001-04` |
| `REQ-MRS001-05` | 代理自动新增服务 | Lead 调用 `multi_repo_attach_service` 仅限 Host 已注册 `projectId`（禁止任意本地路径自动注册）且必填 `reason`；基于 `baseBranch` 创建新特性分支（默认对齐当前工作区需求分支名，冲突自动追加后缀，禁检出受保护主干或已占用分支），落审计/通知；磁盘、`.multi-repo.json`、`MultiRepoIndex`、`multi_repo_list` 与 watcher 实时生效，严禁 `reload()` 中断回合（Q3/Q4） | P0 | `SRC-01/03` | `AC-MRS001-05` |
| `REQ-MRS001-06` | 代理自动移除服务 | Lead 确认需求无需涉及某服务时调用 `multi_repo_detach_service`，必填 `reason`；严格 fail-closed，Tool 入口采用严格 `.strict()` Schema 直接拒收多余 `force` 字段（不静默剥离后继续执行，handler 层保留双保险拒绝）；调用时实时拦截 `repos.length <= 1`、命中 `Has Changes`、敏感忽略文件、submodule、活跃子会话（含会话枚举失败）或终端启动 `cwd` 等于/位于 `realpath(target.worktreePath)` 子目录内的活跃终端，且当宿主不支持 `workspaceTerminals` 能力或终端列表查询异常时一律 fail-closed 拒绝并返回结构化原因由代理回报用户；成功实时生效且禁 `reload()`，并落审计/通知（Q1/Q2/Q4/Q7） | P0 | `SRC-01/03` | `AC-MRS001-06` |
| `REQ-MRS001-07` | 新建 1-repo 与原地扩容 | 「新建工作区」向导创建的隔离 worktree 单仓默认走 1-repo 容器（`~/.paseo/multi-workspaces/<slug>/<alias>` + `.multi-repo.json`），取代 `MRW-001` 中“隔离 worktree 单仓走原生单仓 worktree”的底层形态并保留其极简表单与 Direct/Open 原生单仓不变（Q5）。1-repo 容器侧栏归入单仓项目分组简洁呈现并在菜单提供「新增服务」；其 Lead 统一拥有 `multi_repo_list_projects`、`multi_repo_attach_service` 与 `multi_repo_detach_service`（1 仓时调用卸载实时 fail-closed 拒绝），挂入第 2 仓后原地扩容不断流、同回合即可按需安全缩容，且侧栏自动切多仓视图（Q8） | P0 | `SRC-01/03` | `AC-MRS001-07` |
| `REQ-MRS001-08` | 存量原生单仓升级前置 | 仅在原生单仓 UI 菜单提供「升级为多仓工作区」（不向原生单仓注入代理工具）；打开弹窗先调只读服务端预检返回可升级性、`repoRoot`、`HEAD`、实时脏状态与候选活跃会话，提交时在服务端锁内**重新校验** `git status`、分支占用与 `HEAD`（若传入 `expectedHeadSha` 且已漂移则拒并要求刷新弹窗）；有未提交改动（staged/unstaged/untracked）则拦截并提示先提交或 `git stash` 暂存（`git add` 仍属 staged 未提交改动继续拦截）；干净时基于源仓当前 `HEAD`（保留已提交未推送 commit）切新特性分支建新多仓，原单仓与全部历史会话「只读保留」（指升级动作本身不修改、不归档、不写入原单仓及其历史会话，不加应用级写锁），新多仓元数据记录来源工作区/会话 ID（Q6/Q9） | P0 | `SRC-02/03` | `AC-MRS001-08` |
| `REQ-MRS001-09` | 存量升级源分支命名 | 服务端预检根据源分支计算建议名：原单仓在非主干分支 `<branch>` 时默认 `<branch>-multi`（可编辑，已存在冲突自动追加 `-2`..）；在受保护主干（`main`/`master`）或 detached HEAD 时默认 `feat/<slug>`（可编辑，随 `slug` 刷新且冲突自动避让）；提交时锁内复验目标分支占用（Q10） | P0 | `SRC-03` | `AC-MRS001-09` |
| `REQ-MRS001-10` | 存量升级自包含 Handoff | 预检按 `sourceWorkspaceId && !archivedAt && !background && !internal` 筛选候选活跃会话，按无 `parentAgentId` 主会话优先、其次 `updatedAt` 降序排列并默认选中首项（无候选时默认跳过）；存在候选时弹窗默认勾选「将当前活跃会话上下文移交为新多仓 Lead」；服务端自包含复用 `timeline.refetch` 抽取摘要并在新多仓创建 Lead，持久化 Handoff 状态并写入兼容 `context-handoff` 的溯源标签（不强依赖 `context-handoff` 运行时）；建仓成功但 Handoff 失败时不回滚新多仓，明确提示原因并提供归属受验、跨调用幂等的重试入口，原单仓与旧会话不受影响（Q9） | P0 | `SRC-02/03` | `AC-MRS001-10` |

### 4.2 关键业务规则与决策矩阵

| 规则维度 | 人工 UI 移除（`detach`） | 代理自动移除（`multi_repo_detach_service`） | 备注 |
| --- | --- | --- | --- |
| 仅剩最后 1 个服务 | 一律拒绝 | 一律拒绝 | 引导使用「安全归档工作区」（Q2） |
| 存在活跃子会话（含会话枚举失败）或终端启动 `cwd` 等于/位于 `realpath(target.worktreePath)` 子目录内 | 一律硬阻断（列出占用项或查询失败原因） | 一律硬阻断（列出占用项或 fail-closed 拒绝） | 不隐式终止任何进程（Q7）；`TerminalSchema` 仅记录启动 `cwd` |
| 位于聚合根 `meta.rootDir` 的活跃终端 / 宿主无 `workspaceTerminals` 能力 | 聚合根终端仅展示非阻断提示（提醒确认未 `cd` 入待删子仓）；能力缺失/查询异常时将“已验证无终端”与“允许人工带告警确认”分离，展示显式能力告警后允许人工二次确认 | 聚合根终端不锁死常规操作，但宿主不支持 `workspaceTerminals` 或查询异常一律 fail-closed 拒绝 | U1 实证边界：避免根终端锁死全部删服务，同时保住代理删除 fail-closed |
| 存在 `Has Changes` 或敏感忽略文件/submodule | 默认拦截；提供独立输入服务别名二次确认强删逃生舱 | 一律 fail-closed 拒绝（Tool 入口 `.strict()` Schema 直接拒收多余 `force`） | 代理须向用户汇报阻塞原因（Q1） |
| `reason` 审计参数 | 可选备注 | 必填（非空字符串） | 写入操作审计/通知提示（Q4） |

## 5. 异常与恢复口径

| 异常场景 | 触发条件 | 结果判定 | 用户 / 代理反馈 | 恢复与保留规则 | AC |
| --- | --- | --- | --- | --- | --- |
| 同仓库重复挂载 | `attachRepo` 或代理传入已挂载的 `repoRoot`（含软链与同源 linked worktree） | 明确拒绝 | 提示「该仓库已在当前工作区中（别名：`<alias>`）」 | 不创建冗余 worktree 与元数据 | `AC-MRS001-01`, `AC-MRS001-05` |
| 代理删除命中 `Has Changes` 或非法 `force` | 目标服务存在未提交、未推送、`baseBranch` 超前、不可达提交、`.env*`/submodule，或调用传入多余 `force` | 明确拒绝 | 多余 `force` 在 Tool 入口即被严格 Schema 拒收；安全风险返回结构化摘要（各维度计数与原因） | 引导 Lead 汇报用户手工处理或到 UI 使用强删逃生舱 | `AC-MRS001-06` |
| 活跃子会话/终端占用与能力/查询异常 | 目标服务关联 `running`/`initializing`/`activeTurn` Agent、会话枚举失败，或启动 `cwd` 等于/位于 `realpath(target.worktreePath)` 子目录内的活跃终端；或宿主缺 `workspaceTerminals` / 终端查询异常 | 子仓会话、会话查询失败与子仓/子目录终端一律硬拒绝；终端能力缺失/异常时代理 fail-closed 拒绝、UI 显式告警后允许人工确认 | 列出占用 Agent 标题/ID、查询错误或终端名；聚合根 `meta.rootDir` 终端在 UI 弹窗附非阻断提醒（请确认未 `cd` 入待删子仓） | 不终止占用进程，待完成后重试；能力缺失场景由人工核查后在 UI 决策 | `AC-MRS001-03`, `AC-MRS001-06` |
| 升级时源仓有未提交改动或 `HEAD` 漂移 | 预检或提交锁内复验存在 staged/unstaged/untracked 文件（含仅 `git add` 未提交）；或提交时 `HEAD` 相对预检 `expectedHeadSha` 已变化 | 升级前/提交锁内拦截 | 脏仓提示「源工作区存在未提交改动，请先提交或使用 `git stash` 暂存后再升级」；`HEAD` 漂移提示刷新弹窗预览再确认 | 不创建新多仓目录，保留弹窗供用户处理或刷新后重试 | `AC-MRS001-08` |
| 新多仓已建但 Handoff 失败 | 建仓成功但 `timeline.refetch` 或新 Lead 创建/投递失败 | 部分成功 | 提示新多仓已创建及 Handoff 失败具体原因 | **不回滚新多仓**；原单仓与旧会话保持只读不受影响，提供归属校验+持久化幂等的「重试移交」与「直接进入新多仓」按钮 | `AC-MRS001-10` |

## 6. 可量化非功能需求

| 类别 | 场景 | 指标与目标 | 测量方法 | AC |
| --- | --- | --- | --- | --- |
| 运行时稳定性 | 代理或人工动态增删服务后 | `0` 次触发活跃会话 `reload()`；磁盘、内存索引与 Git watcher 在单次 RPC/Tool 返回前同步完成（`< 2s`，口径为本地 SSD 预热后单次 RPC/Tool Git 入口至返回耗时，不含 UI 推送；实测需记录盘/Git/夹具规格与样本数，UI 推送耗时单列） | 服务端单测断言无 `reload` 调用 + 实时查询 `multi_repo_list` + 基准记录 | `AC-MRS001-05`, `AC-MRS001-06` |
| 数据安全与防误删 | 代理自动删除与末仓删除 | `100%` 拦截未提交/未推送/不可达提交/敏感忽略文件/末仓删除；`multi_repo_detach_service` 采用严格 `.strict()` Schema，多余 `force` 在 Tool 入口即被拒收 | 服务端单测 + Schema 静态/运行时校验 | `AC-MRS001-03`, `AC-MRS001-06` |
| 兼容性与零耦合 | 既有工作区与无 `context-handoff` 环境 | 禁用 `context-handoff` 插件时跨工作区 Handoff 仍 `100%` 可用；Direct/Open 原生单仓与既有 1-repo/多仓历史数据正常渲染 | 集成测试 + 真实浏览器 E2E + `npm run typecheck && npm test` | `AC-MRS001-07`, `AC-MRS001-10` |

## 7. 验收标准与追溯

| AC ID / REQ | Given（前置条件） | When（精确动作） | Then（可观察结果与禁止结果） | 观察入口 |
| --- | --- | --- | --- | --- |
| `AC-MRS001-01` / `REQ-MRS001-01` | 多仓工作区已挂载 `api`（`/path/api`），另准备指向该仓的软链路径与同源 linked worktree | 分别以新 `alias` 调用 `attachRepo` 提交主仓路径、软链路径与同源 linked worktree | 3 组均被服务端明确拒绝并返回已挂载 `alias`；`meta.repos`、`.multi-repo.json`、Git worktree 列表与磁盘均无变化 | 服务端单测 |
| `AC-MRS001-02` / `REQ-MRS001-02,03` | 多仓工作区含干净服务 `api`、`web`，UI 聚焦 `api` | 分别从侧栏服务行和工作区菜单点击移除 `api` 并确认 | 经预检确认后移除 `api` worktree 与元数据；`focusedRepoByWorkspace` 自动清理/回退至 `web` 且旧文件选区清除，不误清无关缓存键 | 真实浏览器 E2E + 单测 |
| `AC-MRS001-03` / `REQ-MRS001-03` | 服务分别独立造数：① `Has Changes` 与 `.env*`/submodule；② `running`/`initializing`/`activeTurn` 子会话、会话查询异常，以及启用终端且启动 `cwd` 分别为「子仓目录 / 子仓子目录 / 聚合根 `meta.rootDir`」、宿主终端能力缺失（`unsupported`）与查询异常（`error`）；③ 仅剩末仓 | UI 触发移除；对「有改动」输入错/对别名尝试强删；对占用、终端能力异常与末仓尝试移除 | ①「有改动」默认拦截，输错别名仍禁删、输对别名强删成功；② 子会话、会话查询异常及启动 `cwd` 等于/位于子仓目录树内的终端一律硬阻断并列占用项，聚合根终端仅展示非阻断提示，终端能力缺失/异常时将“已验证”与“可带告警确认”分离、展示显式能力告警后允许人工确认；③ 末仓一律拒绝并引导「安全归档工作区」 | 真实浏览器 E2E + 服务端单测 |
| `AC-MRS001-04` / `REQ-MRS001-04` | 1-repo 容器与多仓工作区分别打开 Lead 与 Service Worker（另含原生单仓对照） | 检查 `agent.open.before` 注入的工具清单，并在 1-repo 容器直接调用 `multi_repo_detach_service`、从 Worker 侧直调写工具 | 全部容器 Lead（含 1-repo 容器）均统一注入 `multi_repo_list_projects`、`multi_repo_attach_service` 与 `multi_repo_detach_service`；1-repo 时调用卸载实时触发 `repos.length <= 1` fail-closed 拒绝；Worker 仅获 `multi_repo_list` 且直调写工具被服务端拒；原生单仓零注入 | 服务端单测 |
| `AC-MRS001-05` / `REQ-MRS001-05` | Lead 运行中，Host 已注册另一项目 `billing`（分别造数默认分支已占用、显式传入已存在分支、主干分支与未注册路径） | Lead 调 `multi_repo_list_projects` 后传 `projectId` 与 `reason` 调 `multi_repo_attach_service` | 默认对齐分支冲突时自动追加后缀；显式传已存在分支、主干或未注册路径均拒绝；成功时基于 `baseBranch` 建 worktree 且不调 `reload()`，同回合 `multi_repo_list` 立即可见且可读目录，落审计/通知 | 服务端集成测试 + 单测 |
| `AC-MRS001-06` / `REQ-MRS001-06` | Lead 运行中，含 2 个服务，独立造数：干净、`Has Changes`、含 `.env`、活跃子会话、会话枚举失败、子仓/子目录终端、终端能力缺失（`unsupported`）/异常（`error`）、末仓，及传入多余 `force: true` | Lead 传 `reason`（及多余 `force: true` 负例）调用 `multi_repo_detach_service` | 干净无占用且终端已验证时成功移除并记 `reason`、不中断回合；多余 `force: true` 在真实 Tool 入口即被 `.strict()` Schema 直接拒收（不静默剥离继续执行）；命中安全/占用/末仓/终端不可用/会话枚举失败一律 fail-closed 拒绝并返回结构化原因且无副作用 | 服务端集成测试 + 单测 |
| `AC-MRS001-07` / `REQ-MRS001-07` | 向导建 1 仓隔离 worktree；另 Direct/Open 打开本地单仓 | 核查目录、侧栏、Lead 工具，并在 1-repo 容器原地扩容至第 2 仓后再于同会话缩容回 1 仓 | 向导单仓落 1-repo 容器（取代 `MRW-001` 原生单仓 worktree 底层形态，保留极简表单）、归入单仓分组且菜单含「新增服务」，Lead 统一含 3 个新工具（1 仓时卸载实时拒）；挂第 2 仓后原地不断流切多仓视图且保持工作区/会话与可用成员焦点，同回合可安全缩容；Direct/Open 保持原生单仓 | 真实浏览器 E2E + 服务端测试 |
| `AC-MRS001-08` / `REQ-MRS001-08` | 原生单仓（含 linked worktree 夹具）分别造数：① 预检时存在 staged（仅 `git add`）/unstaged/untracked；② 预检干净但提交前变脏或 `HEAD` 漂移；③ 全程干净且含 1 个未推送 commit | 从原生单仓菜单点「升级为多仓工作区」（触发预检）并提交升级 | ① 预检拦截脏仓并提示先提交或 `git stash` 暂存；② 预检后变脏或 `HEAD` 漂移在提交锁内被拦截（`[SOURCE_WORKSPACE_DIRTY]`/`[SOURCE_HEAD_CHANGED]`），不建新目录；③ 干净时基于当前 `HEAD` 保留未推送 commit 与真实主仓 `common-dir` 建新多仓，原单仓与旧会话只读保留（升级动作不修改/归档/写入原对象，不加应用级写锁），新多仓记来源 ID；原生单仓无代理升级工具 | 真实浏览器 E2E + 服务端测试 |
| `AC-MRS001-09` / `REQ-MRS001-09` | 原生单仓分别在 `feat/pay`（含预占 `feat/pay-multi`）、`main`/`master`、detached HEAD | 打开升级弹窗观察预检默认分支、修改 `slug` 与手动编辑自定义分支并提交 | 预检返回权威建议：`feat/pay` 默认 `feat/pay-multi`（已占自动 `-2`..）；`main`/`master`/detached 默认 `feat/<slug>`（随 `slug` 刷新）；均支持手动编辑，提交时锁内校验占用并准确创建目标分支 | 真实浏览器 E2E + 单测 |
| `AC-MRS001-10` / `REQ-MRS001-10` | 原生单仓含多个候选活跃会话（主会话与子会话、不同 `updatedAt`）及无候选对照，且禁用 `context-handoff` 插件 | 打开弹窗核查默认候选排序并升级；另注入 Handoff 失败、`create` 成功但 `send` 失败/响应丢失、重复点击与并发重试 | 候选按 `sourceWorkspaceId && !archivedAt && !background && !internal` 过滤、主会话优先且 `updatedAt` 降序默认选首项（无候选跳过）；成功时创建单个带摘要与兼容标签的 Lead；失败不回滚新多仓并展示重试；重试强制校验来源归属且持久化幂等（最终仅 1 个目标 Lead、1 条摘要、0 重复建仓、0 写入原旧会话） | 服务端集成测试 + 真实浏览器 E2E |

## 8. Gate 1 与评审记录

- [x] 业务来源、范围、非目标、角色与边界已明确，Q1–Q10 均获用户确认。
- [x] 术语表、业务流程与状态图、规则矩阵、异常口径与可量化 NFR 均映射到 `AC-MRS001-01..10`。
- [x] `qa` 可测性审阅完成（`/tmp/opencode/mrs001-qa-input.md`；B1–B3 及建议项已全部闭环至 `v1.1`）。
- [ ] 独立只读 CR 评审通过。

| 评审版本 | 作者 | 评审人/独立性 | 用户确认记录 | 日期 | 结论与问题处置 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` | `led`（`easy` 起草） | 待独立只读 CR | 用户已确认 Q1–Q10 锁定决策（`2026-11-30`） | `2026-11-30` | `Draft`（初稿待审） | 待审批 |
| `v1.1` | `fe`（按 QA 审阅意见收口） | `qa-codex-sol` 可测性审阅已闭环，待独立只读 CR | 沿用 Q1–Q10 锁定决策 | `2026-11-30` | `InReview`：按 `/tmp/opencode/mrs001-qa-input.md` 闭环 B1（`git stash` 与只读保留澄清、两阶段脏检、`AC-01/08/09/10` 补齐）、B2（终端子目录口径统一、UI 能力告警分离、`.strict()` 拒 `force`、`AC-03/06` 补齐）、B3（重试归属与幂等）及 §6 NFR 口径 | 待独立 CR 审批 |
