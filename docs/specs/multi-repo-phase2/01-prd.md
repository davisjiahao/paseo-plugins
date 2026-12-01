# 01 · 产品需求文档：`paseo-multi-repo` Phase 2（多仓 Git 写操作、已阅追踪与 Fix comments）

> 先读 [使用与来源索引](README.md) 的落点、状态、ID 和门禁约定。本文回答业务“为什么、为谁、做到什么”，代码影响证据、协议设计与测试矩阵分别进入 02/03/04。参考 S01（ISO/IEC/IEEE 29148:2018）的公开需求工程范围作团队适配，不宣称为官方 PRD 模板或全面符合标准。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `MRP2-001`（本地插件迭代，无外部 Tracker 链接） |
| 文档视角 / 归属服务 | 单仓单插件：`paseo-multi-repo`（Client UI + Plugin Server RPC） |
| 文档 ID / 模板修订 | `DOC-MRP2001-01` / `v2.0` |
| 文档版本 / 内容指纹 | `v1.3` / `Draft（按 CR R2 收口 P1-03/10；最终指纹由外部 CR 报告绑定，正文不自引用）` |
| 文档状态 | `Draft` |
| 作者 / 责任人 | `led`（顶层主控） |
| 贡献人 / 各服务设计人 | `fe`（`worker-agy-neon`，负责 02/03）、`qa`（`qa-codex-sol`，负责可测性输入与 04） |
| 独立评审人 / led 核验人 | `reviewer-codex-astra`（独立只读 CR，R1/R2 为 `ChangesRequested`，待增量复审） / `led` |
| 更新日期 / 来源核查日期 | `2026-11-30` / `2026-11-30` |
| 关联文档与精确版本 | [索引](README.md)（`v1.2`）、[02 影响分析](02-impact-analysis.md)（`v1.2` / `Draft`）、[03 技术方案](03-tech-spec.md)（`v1.3` / `Draft`）、[04 测试方案](04-test-plan.md)（`v1.2` / `Draft`） |
| 共享总纲 / 共享契约 | `N/A`（单仓单插件，无跨仓共享总纲） |
| 本服务切片 / 实际工作区 | `/Users/didi/paseo-plugins/paseo-multi-repo`（主仓 HEAD `2872701`；当前工作区含未提交的 `MSG-001`/`MRW-001`，编码须隔离在干净基线或独立 worktree） |
| 适用 / 裁剪 | 全部章节适用；权限多租户不适用（单机/单 Host 本机开发者插件，2.1 聚焦工作区与仓库作用域边界） |
| Gate / 审批对应版本 | `Gate 1` / `待审批` |

### 0.1 来源、假设与待决问题

| 来源 ID | 来源链接/文件及版本 | 可核实的业务事实 / 置信依据 | 关联 REQ/AC | 假设或未确认项 | 适用/裁剪理由 | 责任人/解决条件 |
| --- | --- | --- | --- | --- | --- | --- |
| `SRC-MRP2001-01` | 原始定稿 Spec [`paseo-multi-repo-spec.md`](file:///Users/didi/.gemini/antigravity-cli/brain/83b7273a-20da-4f7f-9e74-704c3131e56c/paseo-multi-repo-spec.md#L17-L114)（2026-11-29） | 明确 Phase 2 三大交付项：`multiRepo.gitAction`、`reviewedHashes` 已阅失效徽标、行级批注 `Fix comments`；`shared/schema.ts:79-80` 已预留 `reviewedHashes` | `REQ-MRP2001-01`~`09` | 无 | 完整采纳 Phase 2 范围，Phase 3（scripts 聚合与 PR/MR）保持延后 | `led`（已锁定） |
| `SRC-MRP2001-02` | 本会话用户确认记录（2026-11-30 20:51） | 用户明确认可 Phase 2 方案并授权起草四文档，拍板全部默认范围与安全护栏（文件+Hunk 级 Stage/Unstage/Discard、禁整仓 Discard、禁已推 Amend、切 Base 仅改基准、跨仓 Best-effort Commit、SDK 无 queue 适配） | `REQ-MRP2001-01`~`09` | 无 | 作为 Gate 1 业务范围与取舍权威依据 | `led`（已锁定） |
| `SRC-MRP2001-03` | 底座调研报告 [`phase2-codebase-baseline.md`](file:///tmp/opencode/phase2-codebase-baseline.md#L1-L54)（2026-11-30 20:22，静态核查） | `daemon-client.js:2748-2758` 强校验人类消息无 `sourceAgentId` 时禁传 `queue`（默认 `interrupt`，新宿主支持 `steer`）；`git-exec.ts` 当前关闭 stdin；`git-watcher.ts` 缺外部即时刷新接口 | `REQ-MRP2001-01`, `08`, `09` | 02 需实证不同版本宿主对 `steer` 的能力探测方式 | 决定 Fix comments 投递交互与后端执行器改造边界 | `fe`（在 02/03 核实） |
| `SRC-MRP2001-04` | 平台限制说明 [`investigation.md`](file:///Users/didi/paseo-plugins/paseo-multi-repo/docs/investigation.md#L54-L61)（2026-11-30） | Paseo 0.18.1 绑定 `workspaceId` 创建 Agent 时可能将进程 `cwd` 覆写为聚合根目录，新建子仓会话须写 `multiRepoRepoAlias` 等 `labels`/`metadata` 维系归属并在 Prompt 明示子仓路径 | `REQ-MRP2001-08` | 无 | 避免向用户承诺子仓进程 `cwd`，Prompt 中显式给出绝对子仓路径 | `fe`（在 03 契约落实） |

---

## 1. 业务问题、目标与范围

### 1.1 现状与目标

- **当前行为**：Phase 1 的 `MultiRepoChangesPanel` + `DiffViewer` 仅支持按仓只读浏览 Staged / Unstaged / Untracked / Commits Diff（面板底部写死 `只读 Diff 预览（Phase 1）`）。开发者审阅完多仓 Agent 改动后，仍须切出到终端逐个子仓敲 `git add` / `git checkout` / `git commit` / `git push`，手动记录哪些文件已看、哪些被 Agent 又改过，发现代码问题时还要手动复制文件名与行号回聊框给对应 Agent 派修。
- **业务问题**：
  1. 多仓联调通常涉及 2–5 个关联仓库，在终端与 Paseo 面板间来回切换完成暂存、提交、推送极易错仓或漏仓；
  2. 多仓并发开发期间 Agent 会反复修改文件，缺少文件级「已阅 + 变更失效」标记导致开发者反复重读未变文件或漏看刚被改过的文件；
  3. 在 Diff 中发现具体某行缺陷时，缺少就地批注并按子仓路由一键派给对应 Worker/Lead 修复的闭环，Review 反馈链路割裂。
- **期望结果**：开发者可在 Paseo 多仓工作区的右侧 Changes/Diff 面板内，一站式完成**审阅标记（已阅/变更失效）→ 行级批注派修（Fix comments）→ 精细暂存/还原（文件+Hunk）→ 单仓或跨仓提交推送**全链路，全过程不离开面板且满足防误删、防重写公共历史、防错误路由的安全红线。

| 目标 ID | 成功指标与计算口径 | 当前基线 / 来源 | 目标值与单位 | 观察窗口与样本条件 | 关联 REQ/AC / 责任人 |
| --- | --- | --- | --- | --- | --- |
| `GOAL-MRP2001-01` | 多仓常见 Git 写操作（Stage/Unstage/Discard/Commit/Push/切 Base）面板内闭环率 | 0%（当前仅只读，来源 `SRC-MRP2001-01`） | 100% 覆盖 8 类约定写操作（非目标除外） | Phase 2 独立 QA 与真实浏览器 E2E 验收 | `REQ-MRP2001-01`~`05` / `fe` |
| `GOAL-MRP2001-02` | 已阅态准确率（仅 Stage/Unstage 误失效数 & 内容变动漏失效数） | N/A（当前无已阅功能） | 误失效 0 次、漏失效 0 次 | 临时真实 Git 仓集成测试 + E2E 回归 | `REQ-MRP2001-06` / `fe` |
| `GOAL-MRP2001-03` | Fix comments 路由安全投递率（无 `queue` SDK 异常、运行中零静默打断） | N/A（当前无批注派修） | 100% 经确认弹窗投递，0 次未处理 `queue` 抛错 | 覆盖 idle/running/无会话 3 种场景单测与 E2E | `REQ-MRP2001-07`~`08` / `fe` |

### 1.2 范围与明确不做

| 范围项 | 本期包含 | 本期不包含（显式非目标） | 对外可见变化 / 兼容约束 | 关联 REQ / 决策来源 |
| --- | --- | --- | --- | --- |
| 适用工作区 | 多仓聚合工作区（存在 `workspace.metadata.multiRepo`）的 `MultiRepoChangesPanel` 与 `DiffViewer` | 普通单仓工作区（继续走 Paseo 原生面板） | 向后兼容既有 `MultiRepoMetaSchema v1`（`reviewedHashes` 默认 `{}`），不破坏历史多仓工作区 | `SRC-MRP2001-02` |
| Stage / Unstage | 文件级（含 Untracked 直接 Stage）+ Hunk 级 | 行级 partial stage（避免 patch 拆分过重） | Changes 树与 Diff Hunk 头新增操作按钮 | `REQ-MRP2001-01` / `SRC-MRP2001-02` |
| Discard | 文件级（含删除 Untracked 文件）+ Hunk 级，均须弹窗二次确认 | 整仓一键 Discard / `git reset --hard` | 防误删红线，与 Phase 1 归档不加 `--force` 保持一致 | `REQ-MRP2001-02` / `SRC-MRP2001-02` |
| Commit / Amend / Push | 单仓 Commit、Commit & Push、仅限未推送 HEAD 的 `--amend`；跨仓同主题逐仓独立批量 Commit（失败仓可重试） | 跨仓伪原子 Commit 回滚（`reset --soft`）；自动 `git push --force`；已推历史 `--amend`；远端认证弹窗 | Commit 与 Push 动作分离，复用宿主 Git 凭据配置 | `REQ-MRP2001-03`, `04` / `SRC-MRP2001-02` |
| 切换 Base Branch | 修改指定子仓 `RepoBinding.baseBranch` 元数据并刷新 `<base>..HEAD` | `git rebase`、`git merge`、切换当前工作树 `HEAD` 分支 | 仅改变对比基准，绝不动工作树代码 | `REQ-MRP2001-05` / `SRC-MRP2001-02` |
| 已阅追踪 | 文件级已阅切换、持久化至 `workspace.metadata.multiRepo.reviewedHashes` 与 `.multi-repo.json`、内容变动自动失效徽标、Commit 后回收 | Hunk 级/行级已阅；跨仓全局一键标已阅 | 仅 Stage/Unstage 不改代码内容时保持已阅 | `REQ-MRP2001-06` / `SRC-MRP2001-02` |
| Review 批注与 Fix comments | Diff 单行点击批注（自动附前后最多 3 行上下文）、本地草稿持久化、`draft→sent` 状态、按子仓路由与发送前确认弹窗（适配 idle/steer/interrupt/新建会话） | 多行拖拽框选批注；跨设备云端同步批注；GitHub/GitLab PR 行评双向同步（归 Phase 3） | 发送前始终透明确认目标会话与投递方式 | `REQ-MRP2001-07`, `08` / `SRC-MRP2001-02`, `03` |
| 联调与平台集成 | 无（移除 `只读 Diff 预览（Phase 1）` 静态文案） | 子仓 `paseo.json` scripts 聚合启停、PR/MR 创建与 CI 同步（归 Phase 3） | 面板不再展示过时的 Phase 1 只读提示 | `REQ-MRP2001-09` / `SRC-MRP2001-01` |

涉及端与服务归属：`paseo-multi-repo` 前端（`client/changes/*`、`client/store/*`）与插件服务端（`server/git-exec.ts`、`server/git-engine.ts`、`server/git-watcher.ts`、`server/provisioner.ts`、`shared/*`、`index.server.ts`）。

---

## 2. 用户、角色、权限与术语

### 2.1 角色及权限边界

| 角色 / 作用域 | 允许入口与操作 | 资源可见范围 | 条件与禁止操作 | 失效/越权后的业务行为 | AC |
| --- | --- | --- | --- | --- | --- |
| 本机开发者（Paseo Client 用户） | 在多仓工作区右侧 Changes/Diff 面板执行全部约定 Git 写操作、已阅标记、批注与 Fix comments 投递 | 当前已打开多仓工作区 `meta.repos[]` 内登记的子仓工作树 | 严禁操作 `meta.repos[]` 以外路径或穿越 worktree 根路径（如 `../` 绝对路径/符号链接逃逸）；严禁对已归档/不存在的工作区写入；严禁向子仓 Worker 暴露越权删除其他仓文件的入口 | 服务端拒绝请求并返回明确路径/仓归属校验错误，不修改任何磁盘文件或元数据，记录服务端告警日志 | `AC-MRP2001-01`, `03`, `07` |
| 受派修复 Agent（子仓 Worker / 聚合 Lead） | 接收由用户显式确认发送的 Fix comments 批注指令并按既有权限执行修改 | 遵循 Phase 1 `agent.open.before` 角色边界（子仓 Worker 限本仓写、兄弟仓只读；Lead 全仓可见） | 禁止插件未获用户点击确认即静默向运行中 Agent 发送打断消息 | 发送动作必须经用户点击确认弹窗的「确认发送」触发，取消则不调用任何 Agent 发送/创建 API | `AC-MRP2001-11`, `12` |

### 2.2 统一业务语言

| 中文术语 | 统一标识 | 定义 / 取值域 / 时间语义 | 权威业务归属 | 既有词表与差异 |
| --- | --- | --- | --- | --- |
| 单仓写动作 | `RepoGitAction` | 作用于多仓内单个受管子仓的 Git 写操作，取值：`stageFile`、`unstageFile`、`stageHunk`、`unstageHunk`、`discardFile`、`discardHunk`、`commit`、`push` | `paseo-multi-repo` | 新增术语（原 Spec 统称 `gitAction`） |
| 跨仓批量提交 | `BatchCommit` | 用户勾选 ≥1 个含暂存改动的子仓，使用同一提交说明逐仓独立执行 `git commit`；允许部分成功，不跨仓回滚 | `paseo-multi-repo` | 新增术语 |
| 对比基准分支 | `BaseBranch` | `RepoBinding.baseBranch`，定义 `<base>..HEAD` 提交列表与未推送数计算的参考起点；切换时不改变当前签出分支或工作树 | `paseo-multi-repo` | 沿用 `shared/schema.ts:63` 字段定义 |
| 文件已阅指纹 | `ReviewedFileHash` | `MultiRepoMeta.reviewedHashes[key]`，`key = "${repoId}:${path}"`，值为该文件当前工作区相对 `HEAD` 的组合内容摘要（staged + unstaged/untracked 合并视图）；内容不变则 Stage/Unstage 不导致失效，内容变动则视为失效 | `paseo-multi-repo` | 细化 Phase 1 预留字段 `reviewedHashes` 的键与失效口径 |
| 行级批注草稿 | `DiffReviewComment` | 挂载在 Diff 单行上的评审意见，含 `id`、`workspaceKey`、`repoId`、`repoAlias`、`filePath`、`scope`、`side`（`old`/`new`）、`lineNumber`、`contextLines`（前后最多 3 行）、`body`、`status`（`draft`/`sent`）、`sentToAgentId?`、`updatedAt` | `paseo-multi-repo` | 新增术语 |
| 批注派修 | `FixCommentsDispatch` | 按子仓分组组装选中批注为结构化修复提示词，经确认弹窗向目标 Agent 投递（`idle` 直发；`running` 可选 `steer`/`interrupt`/新建会话；无会话时一键新建）的流程 | `paseo-multi-repo` | 细化原 Spec `Fix comments`，并结合 Paseo 0.18.1 无 `queue` 约束明确投递语义 |

---

## 3. 业务旅程与可观察状态

```mermaid
flowchart LR
    Dev["开发者打开多仓 Changes/Diff 面板"] --> Review["逐仓审阅文件 Diff"]
    Review --> Mark{"代码是否满意?"}
    Mark -->|满意| Rev["标记文件「已阅」并持久化指纹"]
    Mark -->|需修改| Cmt["点击目标代码行写批注草稿"]
    Cmt --> Fix["点击 Fix comments 打开确认弹窗"]
    Fix --> Route{"目标会话状态?"}
    Route -->|idle| SendIdle["直接发送给对应子仓会话或 Lead"]
    Route -->|running| PickMode["用户选 steer / interrupt / 新建子仓会话"]
    Route -->|无会话| SpawnNew["一键新建子仓或聚合会话并附批注"]
    SendIdle --> AgentFix["Agent 修改代码 -> Diff 刷新且已阅态自动失效"]
    PickMode --> AgentFix
    SpawnNew --> AgentFix
    Rev --> Stage["文件或 Hunk 级 Stage / Unstage / Discard"]
    Stage --> Commit["单仓 Commit/Push 或 跨仓批量 Commit"]
    Commit --> Done["面板即时刷新并清理已提交文件的已阅记录"]
```

| 旅程步骤 | 角色 / 触发条件 | 输入与可见内容 | 系统业务动作 / 用户反馈 | 中断、重入或撤销规则 | REQ/AC |
| --- | --- | --- | --- | --- | --- |
| 1. 精细暂存/取消暂存 | 开发者点击文件行或 Hunk 头的 Stage/Unstage 按钮 | `repoId`、`filePath`（及 Hunk 索引/锚点） | 服务端串行执行对应 Git 暂存/取消暂存并立即广播刷新；文件或 Hunk 移入目标分组，保留该文件已阅态 | 按钮操作期间禁用防连点；失败时保留原状态并内联/Toast 展示 Git 原始原因 | `REQ-MRP2001-01` / `AC-MRP2001-01`, `02` |
| 2. 安全 Discard | 开发者点击文件行或 Hunk 头的 Discard 按钮 | 二次确认弹窗中明示仓名、文件路径、类型（修改还原或 Untracked 永久删除） | 用户点击确认后执行还原/删除并即时刷新；取消则零副作用 | 不可逆操作，二次确认默认焦点不在确认危险按钮；无整仓一键清空入口 | `REQ-MRP2001-02` / `AC-MRP2001-03` |
| 3. 单仓 Commit / Amend / Push | 开发者在某子仓提交区输入提交说明并选择操作 | Commit Message、`amend` 开关（仅未推 HEAD 可勾选）、操作按钮（`Commit` / `Commit & Push` / 独立 `Push`） | 校验非空与暂存区非空后执行；成功清空输入框、更新 Commits 列表与未推计数，并回收已无改动文件的 `reviewedHashes` | `Commit & Push` 若 Commit 成功而 Push 失败：明确回报“Commit 已成功，Push 失败（原因）”，允许单独点 Push 重试，不重复 Commit | `REQ-MRP2001-03` / `AC-MRP2001-04`, `05` |
| 4. 跨仓批量 Commit | 开发者点击面板顶部「批量提交」按钮 | 勾选 ≥1 个含 Staged 变更的子仓 + 共用 Commit Message | 逐仓独立执行 `git commit`，弹窗汇总每仓成功 SHA 或失败 stderr | 已成功仓不回滚；失败仓自动保持勾选供修正后单仓或再次批量重试 | `REQ-MRP2001-04` / `AC-MRP2001-06` |
| 5. 切换对比基准 Base Branch | 开发者点击子仓 Base Branch 标签选择新基准分支 | 从当前仓库本地/远端分支列表选取目标分支 | 校验分支真实存在后更新 `RepoBinding.baseBranch` 与 `.multi-repo.json` 并刷新 `<base>..HEAD` | 仅改元数据可随时切回；若分支已不存在则拒绝并保持原基准 | `REQ-MRP2001-05` / `AC-MRP2001-07` |
| 6. 标记与追踪已阅 | 开发者点击文件行或 Diff 头部「已阅」开关 | `repoId`、`filePath`、当前文件工作区组合 `diffHash` | 双写 `metadata.multiRepo.reviewedHashes` 与 `.multi-repo.json`；后续文件内容变动致指纹不匹配时，显示「已变更」徽标并取消已阅勾选 | 刷新或重开面板从 `metadata` 恢复；重复点击可手动取消已阅 | `REQ-MRP2001-06` / `AC-MRP2001-08`, `09` |
| 7. 行级批注与 Fix comments | 开发者在 Diff 行点击加批注，完成后点击「Fix comments」 | 批注正文、确认弹窗中核对目标会话与投递模式（`idle` 直发；`running` 选 `steer`/`interrupt`/新建；无会话一键新建） | 按仓组装结构化 Prompt 投递至目标 Agent，将对应批注状态置为 `sent` 并记录 `sentToAgentId` | 发送前刷新页面草稿不丢失；多仓派修部分失败时仅把成功仓批注标 `sent`，失败仓保留 `draft` 可重试 | `REQ-MRP2001-07`, `08` / `AC-MRP2001-10`~`12` |

### 3.1 UI 交互状态

适用性：适用于 `MultiRepoChangesPanel`（`>=680px` 双栏宽屏与 `<680px` 窄屏单栏）及 `DiffViewer`（Unified / Split）。

```mermaid
stateDiagram-v2
    state "空闲就绪" as Ready
    state "二次确认中" as Confirming
    state "执行中（同仓锁）" as Executing
    state "执行成功并即时刷新" as Done
    state "明确拒绝或部分失败" as PartialOrRejected
    [*] --> Ready
    Ready --> Confirming: 点击 Discard / 批量提交 / Fix comments
    Confirming --> Ready: 取消确认
    Confirming --> Executing: 确认提交
    Ready --> Executing: 点击 Stage / Unstage / 已阅 / 单仓 Commit / Push / 切 Base
    Executing --> Done: 全部成功且面板收到新快照
    Executing --> PartialOrRejected: Git 错误 / 校验拒绝 / 多仓部分失败
    PartialOrRejected --> Ready: 保留输入并允许修正或对失败仓重试
    Done --> Ready: 重置瞬态动作状态
```

### 3.2 核心业务对象生命周期

适用性：适用于「文件已阅状态」与「行级 Review 批注」。

```mermaid
stateDiagram-v2
    state "未审阅 (Unreviewed)" as U
    state "已阅 (Reviewed · 指纹匹配)" as R
    state "已变更待重审 (Stale · 指纹失配)" as S
    [*] --> U
    U --> R: 用户标已阅（写当前组合 diffHash）
    R --> U: 用户手动取消已阅 或 Commit 清空文件改动
    R --> S: 文件内容再次变更（当前 diffHash != 记录值）
    S --> R: 用户重审后再次标已阅（覆盖新 diffHash）
    S --> U: Commit 清空文件改动（自动回收记录）
```

```mermaid
stateDiagram-v2
    state "批注草稿 (draft)" as D
    state "已派发 (sent)" as Sent
    state "已移除 (deleted)" as Del
    [*] --> D: 点击代码行保存批注
    D --> D: 编辑批注内容（本地持久）
    D --> Sent: Fix comments 投递该仓成功
    Sent --> D: 用户选择重新编辑/重发
    D --> Del: 用户删除单条或清空
    Sent --> Del: 用户清空已发送批注
```

| 当前状态 → 目标状态 | 允许条件 | 禁止迁移 | 并发冲突/重复操作结果 | 可逆性与人工处置 | AC |
| --- | --- | --- | --- | --- | --- |
| `Unreviewed → Reviewed` | 文件当前存在工作区变更（staged/unstaged/untracked） | 对仅存在于历史 Commit 的无工作区改动文件写入 `reviewedHashes` | 幂等覆盖最新组合 `diffHash` | 可随时点击取消已阅 | `AC-MRP2001-08` |
| `Reviewed → Stale` | 服务端最新文件组合 `diffHash` 与持久化记录不一致 | 仅执行 Stage/Unstage 但工作区相对 `HEAD` 的内容未变化时误迁至 `Stale` | 以最新 Git 扫描结果为准 | 用户重审后可再次点「已阅」刷新指纹 | `AC-MRP2001-09` |
| `draft → sent` | 目标 Agent 投递/创建调用明确返回成功 | 发送失败或用户取消确认弹窗时提前改为 `sent` | 发送期间禁用重复点击，防重复发两条相同修复指令 | `sent` 状态允许再次点击「重发」或「清空已发」 | `AC-MRP2001-10`, `11` |

---

## 4. 功能需求与业务规则

### 4.1 需求条目

| REQ ID | 用户与业务场景 | 必须满足的业务行为 | 优先级及依据 | 约束 / 依赖 / 不做事项 | 来源 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-MRP2001-01` | 开发者在 Changes 树或 Diff Hunk 头暂存/取消暂存 | 支持文件级 Stage（含 Untracked）、文件级 Unstage、Hunk 级 Stage（`unstaged` Diff 中单个 hunk）与 Hunk 级 Unstage（`staged` Diff 中单个 hunk）；操作按子仓串行排队防 `.git/index.lock` 冲突 | `P0`（高频刚需） | 依赖 `runGitWithStdin`；不做行级 partial stage；二进制/截断大文件禁用 Hunk 级按钮（仅保留文件级） | `SRC-MRP2001-01`, `02`, `03` | `AC-MRP2001-01`, `02` |
| `REQ-MRP2001-02` | 开发者在 Changes 树或 Diff Hunk 头放弃局部改动 | 支持文件级 Discard（已追踪文件还原至索引，Untracked 文件删除）与 Hunk 级 Discard（仅 `unstaged` 非二进制/未截断文件）；执行前必须经二次确认弹窗，Untracked 文件明确警示“永久删除无法恢复” | `P0`（安全红线） | 严禁提供“一键 Discard 整仓”按钮；路径必须经受管 worktree 边界安全校验防目录穿越 | `SRC-MRP2001-01`, `02` | `AC-MRP2001-03` |
| `REQ-MRP2001-03` | 开发者对单个子仓提交与推送 | 提供单仓提交说明输入框、「Commit」、「Commit & Push」与独立「Push」按钮，以及「Amend 上一次提交」勾选框；`--amend` 仅当 `HEAD` 存在、非 detached HEAD、且未被当前 upstream 或任意远端跟踪分支（`refs/remotes/*`）包含时启用，已推送提交禁用并明示原因；Push 仅向经校验的单一目标远端单一分支执行普通快进更新，严禁使用 `--force`、`--mirror` 或 `--all` | `P0`（核心闭环） | 仅提交该仓 Staged 变更（不隐式 `git add -A`）；Commit 成功后若 Push 失败须保留 Commit 并明确回报分步结果 | `SRC-MRP2001-01`, `02` | `AC-MRP2001-04`, `05` |
| `REQ-MRP2001-04` | 开发者对多仓同主题改动执行批量提交 | 提供「批量提交」弹窗，默认列出所有含 Staged 变更的子仓供勾选，填写统一 Commit Message 后逐仓独立提交；某仓失败不影响其余仓继续执行，不回滚已成功仓，汇总展示每仓 Commit SHA 或失败原因，并允许直接对失败仓重试 | `P1`（多仓核心价值） | 不做批量 `--amend`；不做跨仓软回退；未勾选任何仓库或提交说明为空时禁用提交按钮 | `SRC-MRP2001-01`, `02` | `AC-MRP2001-06` |
| `REQ-MRP2001-05` | 开发者调整某子仓的对比基准分支 | 允许在子仓头部查看并切换 `baseBranch`（从该仓真实存在的本地/远端分支列表中选定）；服务端校验目标分支存在后仅更新 `RepoBinding.baseBranch` 元数据与 `.multi-repo.json` 镜像并即时刷新 `<base>..HEAD` 提交列表与未推计数 | `P1`（多仓分支对照） | 绝不执行 `git rebase`、`git merge` 或 `git checkout`；目标分支不存在时拒绝修改 | `SRC-MRP2001-01`, `02` | `AC-MRP2001-07` |
| `REQ-MRP2001-06` | 开发者逐文件审阅 Agent 改动并追踪变更失效 | 支持在文件行与 Diff 头部切换文件级「已阅」状态，双写持久化到 `workspace.metadata.multiRepo.reviewedHashes` 与 `.multi-repo.json`；以文件相对 `HEAD` 的工作区组合内容指纹判定有效性：仅 Stage/Unstage 不改代码时保持已阅，代码再次改动时自动变为「已变更」重审徽标；文件经 Commit 或 Discard 清空全部工作区改动后服务端自动清理其 `reviewedHashes` 条目 | `P1`（多仓审阅防遗漏） | 复用 `withWorkspaceLock` 防并发覆盖元数据；不对历史 Commit 只读文件写 `reviewedHashes` | `SRC-MRP2001-01`, `02`, `03` | `AC-MRP2001-08`, `09` |
| `REQ-MRP2001-07` | 开发者在 Diff 行内记录 Review 批注 | 在 Unified / Split 视图的代码行支持点击展开内联批注编辑框（纯 RN 组件），保存后自动附带 `repoAlias`、`filePath`、行号、`side` 及前后最多 3 行代码上下文；草稿持久化到设备 `ui-store`（按 `workspaceKey` 隔离），支持编辑、删除、查看待发总数、`draft→sent` 状态展示与清空已发 | `P1`（Review 入口） | 仅支持单行批注（不做多行框选）；历史 Commit 视图支持只读或标注来自指定 commitSha（默认聚焦当前工作区文件）；批注正文去首尾空白后非空方可保存 | `SRC-MRP2001-01`, `02` | `AC-MRP2001-10` |
| `REQ-MRP2001-08` | 开发者点击「Fix comments」一键派给 Agent 修复 | 汇总所选待发批注按所属子仓自动分组，发送前弹出确认弹窗展示每组批注条数、默认目标会话与实时运行态；默认路由复用 `MSG-001` 归属规则优先匹配对应子仓最近会话，未命中则回落聚合 Lead 会话（允许用户改选）；目标 `idle` 直接发送；目标 `running` 显式提供 `steer`（宿主支持时）/ `interrupt` / 新建子仓会话（严禁对人类消息调用 `queue`）；无会话时严格区分归属新建：新建子仓 Worker 会话时写入 `multiRepoRole: "service-worker"` / `multiRepoRepoAlias` 等子仓 `labels`/`metadata` 并在 Prompt 明示子仓绝对路径；新建聚合 Lead 会话时仅传聚合根构造器参数与 `prompt`（严禁写入任何子仓标签或 `service-worker` 元数据） | `P0`（Phase 2 核心差异化闭环） | 遵循 `SRC-MRP2001-03` & `04` SDK 边界；Prompt 禁止包含 token/敏感凭据；多仓发送部分失败时仅成功仓批注转 `sent` | `SRC-MRP2001-01`, `02`, `03`, `04` | `AC-MRP2001-11`, `12` |
| `REQ-MRP2001-09` | 跨端体验与写后即时刷新 | 新增 UI 严守 RN 跨端白名单与 `theme.colors.*`，保持 680px 宽窄屏自适应与移动端 ≥44px 触控热区；移除 `MultiRepoChangesPanel.tsx:1329` 写死的 `只读 Diff 预览（Phase 1）` 静态文案；所有 Git 写操作与元数据更新完成后服务端立即触发 `git-watcher` 广播，面板与侧边栏无需等待 350ms 抖动即可刷新 | `P1`（工程质量基线） | 不破坏既有单仓/多仓侧栏与移动端布局 | `SRC-MRP2001-03` | `AC-MRP2001-13` |

### 4.2 字段与组合规则

| 规则 ID / REQ | 业务字段/概念 | 必填条件 / 默认语义 | 合法域与边界 | 空、缺失、重复、历史值处理 | 违反时业务结果 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `RULE-MRP2001-01` / `REQ-MRP2001-01`, `02` | `filePath`（子仓相对路径） | 所有文件/Hunk 写操作必填 | 子仓工作树内规范相对路径，不含 `..` 穿越、NUL 字节或绝对路径前缀，且须与当前变更集中的单一条目精确字面匹配（拒绝目录与通配符展开）；普通文件须父目录与目标本身 `realpath` 均位于 `worktreePath` 内；工作树内叶子符号链接仅校验其父目录 `realpath` 位于 `worktreePath` 内且经 `lstat` 确认非目录（允许对链接本身执行删除或读取链接目标，绝不跟随删除或读取工作树外部目标） | 空串、缺失、目录或越界祖先直接拒绝 | 拒绝执行并返回明确校验错误，不调用 `git` 或破坏外部目标 | `AC-MRP2001-01`, `03` |
| `RULE-MRP2001-02` / `REQ-MRP2001-01`, `02` | Hunk 级操作目标（`hunkIndex` / `patch`） | Hunk 级 Stage/Unstage/Discard 必填 | 仅允许在非二进制、未截断文本 Diff 上触发；须核对当前文件 `diffHash` 或 patch 精确适用 | 文件已变动致 patch 无法干净应用（`git apply --check` 失败） | 拒绝部分应用，提示“文件已变化，请刷新 Diff 后重试”并自动刷新当前文件 Diff | `AC-MRP2001-02`, `03` |
| `RULE-MRP2001-03` / `REQ-MRP2001-03`, `04` | `commitMessage` | Commit / BatchCommit 必填（Amend 可预填上次提交信息并允许修改） | `trim().length >= 1`，上限 `16384` 字符 | 纯空白视为无效；禁用提交按钮且服务端再次校验 | 按钮禁用 / 服务端拒绝，保留用户输入不清空 | `AC-MRP2001-04`, `06` |
| `RULE-MRP2001-04` / `REQ-MRP2001-03` | `amend` 资格判定 | 默认 `false` | 仅当 `HEAD` 存在、非 detached HEAD，**且** 不被当前 upstream 或任意远端跟踪分支（`refs/remotes/*`）包含时允许 | 初次空仓（无 HEAD）、detached HEAD、或 HEAD 已被任意远端跟踪分支包含时均不允许；探测异常按 fail-closed 视为不允许 | 前端禁用勾选并展示提示文案，服务端二次校验拒绝返回明确错误 | `AC-MRP2001-04` |
| `RULE-MRP2001-05` / `REQ-MRP2001-05` | `baseBranch` | 切换 Base Branch 时必填 | 符合 `SafeBranchNameSchema` 且在当前子仓 `refs/heads/*` 或 `refs/remotes/*` 中可解析 | 与当前值相同时幂等返回成功 | 不存在的分支拒绝修改并保持原 `baseBranch` | `AC-MRP2001-07` |
| `RULE-MRP2001-06` / `REQ-MRP2001-06` | `reviewedHashes` 键值 | 切换已阅时必填 `repoId`、`filePath`、`reviewed`（布尔） | 键为 `${repoId}:${filePath}`；值为服务端计算的当前文件相对 `HEAD` 组合内容指纹（16 位 hex） | 历史工作区无该字段时默认 `{}`；文件在工作区已无任何改动时清理对应 key | 缺失文件或无效 `repoId` 拒绝写入；不破坏同工作区其他文件记录 | `AC-MRP2001-08`, `09` |
| `RULE-MRP2001-07` / `REQ-MRP2001-07`, `08` | `DiffReviewComment.body` | 保存批注必填 | `trim().length >= 1`，上限 `4000` 字符 | 纯空白或超 4000 字符前台拒绝保存并保留待编辑正文；`ui-store` 读取异常历史快照时确定性截断至 4000 字符；无待发批注时「Fix comments」禁用 | 保持编辑态并给出明确字数/非空提示 | `AC-MRP2001-10`, `11` |

| 决策行 / REQ | 条件组合 | 动作与优先顺序 | 不应发生的业务结果 | 冲突或未覆盖组合 | AC |
| --- | --- | --- | --- | --- | --- |
| `DM-MRP2001-01` / `REQ-MRP2001-06` | 文件已标「已阅」 + 仅执行 Stage 或 Unstage（未修改文件内容） | 服务端重新计算相对 `HEAD` 组合 `diffHash` 与记录一致 → 保持「已阅」 | 不应误弹出「已变更」失效徽标 | 若同时存在 staged 与 unstaged 且用户修改/丢弃了 unstaged 内容 → 组合指纹变化 → 正确迁至「已变更」 | `AC-MRP2001-09` |
| `DM-MRP2001-02` / `REQ-MRP2001-08` | Fix comments 目标仓路由匹配 | ① 该子仓最新活跃/最近会话（按 `MSG-001` 归属规则） → ② 聚合工作区 Lead 会话 → ③ 目标仓既无专属 Worker 又无聚合 Lead 时（无论是否存在其他兄弟仓 Worker）默认建议「新建目标子仓会话」 | 严禁把 A 仓批注默认路由给 B 仓专属 Worker；严禁跳过确认弹窗直接发送 | 用户在弹窗手动改选任意同工作区会话或新建会话时以用户选择为准 | `AC-MRP2001-11` |
| `DM-MRP2001-03` / `REQ-MRP2001-08` | Fix comments 投递时目标 Agent 运行态 | `idle` → 直接 `send`；`running` → 弹窗明示运行态，首次默认推荐 `steer` 并同时提供 `interrupt` 与「新建目标子仓会话」；因 Paseo 0.18.1 不暴露服务端能力位，仅当实际调用 `steer` 失败时保留草稿并改推「新建目标子仓会话」或 `interrupt` | 严禁对人类消息传 `activeTurnBehavior: "queue"`；严禁未告知用户即 `interrupt` 运行中 Agent | 弹窗打开期间会话从 `idle` 变为 `running`：服务端/客户端在点击确认瞬间复核状态，若非预期则阻断并提示刷新选项 | `AC-MRP2001-12` |

---

## 5. 异常与恢复口径

| 场景 / REQ | 业务触发条件 | 结果确定性 | 用户反馈与文案方向 | 输入/结果保留、重试与补救规则 | 安全/日志要求 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| 参数或安全校验失败 / `REQ-MRP2001-01`~`05` | 路径穿越、空 Commit Message、尝试 Amend 已推 HEAD、目标 Base Branch 不存在 | 明确拒绝（零副作用） | 内联明确指出违规项与原因（如“当前最新提交已推送至远端，禁止 Amend”） | 保留表单输入供修正后重提 | 服务端记录校验拦截日志 | `AC-MRP2001-03`, `04`, `07` |
| Hunk 过期冲突 / `REQ-MRP2001-01`, `02` | 查看 Diff 后外部/Agent 修改了该文件，再点 Hunk Stage/Unstage/Discard | 明确拒绝（零部分写入） | 提示“文件内容已更新，Hunk 补丁不再匹配，已自动刷新最新 Diff” | 自动刷新该文件 Diff，用户重新审阅后可再操作 | 仅 `git apply --check` 通过才落盘 | `AC-MRP2001-02` |
| Git Hook / 冲突 / Push 被拒 / `REQ-MRP2001-03`, `04` | `pre-commit` hook 报错、远端 non-fast-forward 或认证失败 | 明确失败（或 `Commit & Push` 中 Commit 已成功、Push 失败） | 展示脱敏后的 Git stderr 关键信息；`Commit & Push` 分步标明 Commit SHA 与 Push 失败原因；non-fast-forward 提示先拉取/到终端处理 | 单仓保留输入或允许单独重点 Push；批量 Commit 保留失败仓勾选与提交说明供一键重试失败仓 | 严禁日志或弹窗回显凭据/token | `AC-MRP2001-05`, `06` |
| 同仓并发写竞争 / `REQ-MRP2001-01`~`04` | 快速连点或多个客户端同时对同一 `repoRoot` 发起 Git 写操作 | 串行排队或返回锁超时 | 前端按钮执行期防连点；若遇外部进程占用 `.git/index.lock` 则提示“仓库 Git 索引被占用，请稍后重试” | 不删除 `.git/index.lock`，保留原状态供重试 | 按 `repoRoot` 内存串行队列隔离插件内并发 | `AC-MRP2001-01` |
| Fix comments 投递异常 / `REQ-MRP2001-08` | 旧宿主拒绝 `steer`、目标会话刚被归档或网络中断 | 明确失败或结果待确认 | 明确展示失败仓库与原因；不支持 `steer` 时引导改选新建会话或 `interrupt` | 失败仓批注保持 `draft` 不丢失；成功仓标 `sent` 防重复发送 | 不记录用户敏感代码全文到无关日志 | `AC-MRP2001-12` |

---

## 6. 可量化非功能需求

| REQ ID / 类别 | 场景与负载 | 指标 / 单位 | 目标与容差 | 测量环境与方法 | 来源/约束 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `NFR-MRP2001-01` / 性能与刷新延迟 | 本地 3 仓工作区执行单文件 Stage/Unstage/Discard/标记已阅 | 发起端自 RPC 返回至 UI 更新耗时；服务端 `git-watcher` 主动广播分发延迟 | 发起端 UI `<= 300ms`；服务端广播 `< 300ms`（绕过 350ms 防抖）；`setFileReviewed` / `setBaseBranch` 经 `setMetadata` 双写 + `notifyWorkspace` 推送含 `metaFingerprint` 的 summary 驱动远端订阅方自动失效元数据缓存 | 本机 macOS 临时 Git 仓集成测试与 Playwright E2E 计时 | `SRC-MRP2001-03` | `AC-MRP2001-13` |
| `NFR-MRP2001-02` / 数据安全与幂等 | 路径穿越、Hunk 过期、已推 Amend、无 `queue` 投递 | 越权/误删/静默覆盖发生次数 | `0` 次（全部拦截用例 100% 拒绝） | 临时 Git 仓集成测试 + 单测矩阵 | `SRC-MRP2001-02`, `03` | `AC-MRP2001-02`, `03`, `04`, `12` |
| `NFR-MRP2001-03` / 跨端兼容 | Web / Electron 桌面宽屏（`>=680px`）与窄屏/移动端（`<680px`） | `client/`（除 `web.ts`）HTML/DOM 违规数；核心交互按钮触控热区 | `0` 处 DOM 泄漏；窄屏按钮触控热区 `>= 44px` | 静态白名单审计 + Playwright 宽窄双视口实测 | 延续一期不变量 I6 | `AC-MRP2001-13` |
| `NFR-MRP2001-04` / 既有回归保护 | 全量既有 Phase 1 + `MSG-001` + `MRW-001` 单元测试与类型检查 | `npm run typecheck` 与 `npm test` 通过率 | `0` 类型错误、既有单测 `100%` 保持通过 | 本机 Node/tsx 测试套件 | 仓库质量基线 | `AC-MRP2001-13` |

---

## 7. 验收标准与追溯

| AC ID / REQ | Given：前置状态 | When：业务动作 | Then：可观察结果与禁止结果 | 观察入口 / 判定方式 | 来源 |
| --- | --- | --- | --- | --- | --- |
| `AC-MRP2001-01` / `REQ-MRP2001-01` | 多仓工作区子仓 A 存在 1 个已修改文件和 1 个 Untracked 文件 | 对两个文件执行文件级 Stage，随后对已暂存文件执行文件级 Unstage | 两个文件准确移入 Staged 分组，再准确退回 Unstaged/Untracked；真实 `git status --porcelain` 与面板一致；同仓并发触发 2 次写操作不报 `.git/index.lock` 错误；传入 `../outside` 路径被拒绝 | 临时 Git 仓集成测试 + 真浏览器 E2E | `SRC-MRP2001-02` |
| `AC-MRP2001-02` / `REQ-MRP2001-01` | 子仓 A 某文本文件含 2 个独立 Hunk（Hunk 0 与 Hunk 1），且另有一二进制文件 | 仅对文本文件 Hunk 0 执行 Hunk Stage，再对已暂存 Hunk 0 执行 Hunk Unstage；随后外部改写该文件并尝试提交旧 Hunk patch | 仅 Hunk 0 进入/退出暂存区，Hunk 1 原样留在 Unstaged；二进制文件不显示 Hunk 级按钮；过期 Hunk 补丁被干净拒绝并刷新 Diff（不破坏工作区与索引） | 临时 Git 仓集成测试 + 真浏览器 E2E | `SRC-MRP2001-02` |
| `AC-MRP2001-03` / `REQ-MRP2001-02` | 子仓 A 有 1 个已修改多 Hunk 文件和 1 个 Untracked 文件 | 分别触发 Hunk Discard、文件级 Discard 与 Untracked 文件 Discard，先点取消再点确认 | 弹窗必现且 Untracked 明确标示“永久删除”；点取消零变化；点确认后仅目标 Hunk/文件被还原或删除，其余改动完好；面板中不存在“整仓一键 Discard”入口 | 临时 Git 仓集成测试 + 真浏览器 E2E | `SRC-MRP2001-02` |
| `AC-MRP2001-04` / `REQ-MRP2001-03` | 子仓 A 有 Staged 改动；场景 1：HEAD 已推送至本地 bare 远端；场景 2：刚完成 1 次未推送 Commit | 场景 1 尝试勾选 Amend 并验证服务端直调；场景 2 勾选 Amend 修改提交说明并提交 | 场景 1 前端禁用 Amend 且服务端拒绝（`HEAD` 历史不变）；场景 2 Amend 成功更新最近一次 Commit 说明与内容，Commit 总数不变；空提交说明无法提交 | 临时 Git 仓（含本地 bare remote）集成测试 + E2E | `SRC-MRP2001-02` |
| `AC-MRP2001-05` / `REQ-MRP2001-03` | 子仓 A 配有本地 bare remote；场景 1：正常可快进推送；场景 2：远端已被另一克隆提前推进导致 non-fast-forward | 分别执行「Commit & Push」与独立「Push」 | 场景 1 Commit 与 Push 均成功，未推计数归 0；场景 2 Commit 成功保留本地提交，Push 明确报错并提示到终端同步，绝不自动 `--force` 覆写远端 | 临时 Git 仓（含本地 bare remote）集成测试 + E2E | `SRC-MRP2001-02` |
| `AC-MRP2001-06` / `REQ-MRP2001-04` | 多仓工作区含子仓 A、B 均有 Staged 改动，其中子仓 B 配置会失败的 `pre-commit` hook | 在「批量提交」勾选 A 与 B、填写统一提交说明并提交 | 子仓 A 提交成功生成新 Commit 且不被回滚；子仓 B 提交失败并在汇总中明示失败原因，保持勾选状态；移除/修复 hook 后可直接重试仅提交子仓 B 成功 | 临时双 Git 仓集成测试 + E2E | `SRC-MRP2001-02` |
| `AC-MRP2001-07` / `REQ-MRP2001-05` | 子仓 A 当前 `baseBranch` 为 `main`，另有真实分支 `develop` 与不存在分支 `no-such-branch` | 切换基准至 `develop`，再尝试非法调用切换至 `no-such-branch` | 切至 `develop` 后 `metadata.multiRepo` 与 `.multi-repo.json` 同步更新，Commits 列表改按 `develop..HEAD` 展示，且当前 `HEAD` 分支与工作区文件完全未变；不存在分支被拒绝 | 临时 Git 仓集成测试 + E2E | `SRC-MRP2001-02` |
| `AC-MRP2001-08` / `REQ-MRP2001-06` | 子仓 A 文件 `foo.ts` 有工作区改动 | 将 `foo.ts` 标记为「已阅」，刷新页面/重载插件，随后将其全部改动 Commit | 标记后 `workspace.metadata.multiRepo.reviewedHashes` 与 `.multi-repo.json` 均落盘对应指纹，刷新后仍显示已阅；Commit 后该文件不再有工作区改动，对应 key 从 `reviewedHashes` 自动清除 | 临时 Git 仓集成测试 + E2E | `SRC-MRP2001-02` |
| `AC-MRP2001-09` / `REQ-MRP2001-06` | 子仓 A 文件 `foo.ts` 已标「已阅」 | 先仅执行 Stage 与 Unstage（代码未变）；随后再往 `foo.ts` 追加一行代码 | 仅 Stage/Unstage 后仍保持「已阅」不误失效；追加代码后组合指纹变化，面板自动取消已阅并高亮显示「已变更」徽标，重标已阅后恢复最新指纹 | 临时 Git 仓集成测试 + E2E | `SRC-MRP2001-02` |
| `AC-MRP2001-10` / `REQ-MRP2001-07` | 在 Unified 与 Split 视图打开子仓 A 文本 Diff | 点击目标代码行输入批注并保存，刷新页面后再编辑与删除另一条批注 | 批注自动附带仓别名、路径、行号、`side` 与前后最多 3 行代码上下文；刷新后草稿从 `ui-store` 完整恢复；支持编辑、删除与统计待发总数 | 单测 + 真浏览器 E2E | `SRC-MRP2001-02` |
| `AC-MRP2001-11` / `REQ-MRP2001-08` | 多仓工作区含子仓 A（已有子仓 Worker 会话 `W_A`）与子仓 B（无专属会话，有聚合 Lead 会话 `L`），两仓各有 1 条 `draft` 批注 | 点击「Fix comments」打开确认弹窗，核对默认路由后确认发送 | 弹窗默认将 A 仓批注路由至 `W_A`、B 仓批注回落至 `L`（且允许改选）；发送 Prompt 含两仓结构化文件/行号/上下文/批注正文；投递成功后对应批注状态转为 `sent` 并记录目标 Agent ID | 单测 + 真浏览器 E2E | `SRC-MRP2001-02`, `04` |
| `AC-MRP2001-12` / `REQ-MRP2001-08` | 分别构造目标会话处于 `idle`、`running`（含支持/不支持 `steer` 两种场景）以及工作区无任何会话 3 种情况 | 点击「Fix comments」并在确认弹窗中完成发送或取消 | `idle` 直接调用 `send(prompt)`（不传 `queue`）；`running` 明示运行态供用户选择 `steer`/`interrupt`/新建子仓会话，全程零调用 `activeTurnBehavior: "queue"`；无会话可一键新建带 `multiRepoRepoAlias` 元数据/标签的会话并在 Prompt 明示子仓绝对路径；取消确认零外部调用 | 单测（含 Mock Paseo SDK 断言）+ E2E | `SRC-MRP2001-03`, `04` |
| `AC-MRP2001-13` / `REQ-MRP2001-09` | 宽屏（`>=680px`）与窄屏（`<680px`）打开多仓 Changes 面板 | 检查源码白名单、面板文案、写操作后刷新速度与全量既有回归 | `client/`（除 `web.ts`）零 HTML/DOM 泄漏；不再出现 `只读 Diff 预览（Phase 1）`；写操作完成后无需等待 350ms 节流即刷新；`npm run typecheck` 与 `npm test` 全部既有与新增用例通过 | 静态审计 + 集成测试 + 宽窄屏真浏览器 E2E | `SRC-MRP2001-03` |

---

## 8. Gate 1 与评审记录

- [x] 业务来源、范围、非目标、角色及权限已明确，无阻塞业务待决（已由用户于 2026-11-30 20:51 确认）。
- [x] 规则、异常、结果未知时的处置和可量化 NFR 均有可判定 AC。
- [x] `qa` 已审查需求可测性（见 [04 §6](04-test-plan.md#6-独立可测性评审01--03和-gate-4)，`QA-01`/`04`/`05`/`06` 口径已于 `v1.1` 对齐）；适用图已填写。
- [ ] 独立 `cr`（`reviewer-codex-astra`）已正式评审并批准 Gate 1。

| 评审版本 | 作者 | 评审人/独立性 | 用户确认记录 | 日期 | 结论与问题处置 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` | `led` | `qa-codex-sol`（可测性输入） | 本会话用户于 2026-11-30 20:51 认可 Phase 2 方案并授权起草四文档 | `2026-11-30` | `QA-01`/`04`/`05`/`06` 指出口径差异，升级至 `v1.1` 闭环 | 未审批（由 `v1.1` 替代） |
| `v1.1` | `led` | `reviewer-codex-astra`（独立只读 CR · R1） | 同上（未变更用户已确认范围） | `2026-11-30` | `ChangesRequested`（报告：[`/tmp/opencode/mrp2001-docs-cr-r1.md`](file:///tmp/opencode/mrp2001-docs-cr-r1.md)；涉 `P1-01`/`P1-05`/`P1-07`） | 未审批（R1 指纹 `1f1e2088`，由 `v1.2` 替代） |
| `v1.2` | `led` / `fe`（代修订） | `reviewer-codex-astra`（独立只读增量 CR · R2） | 同上（维持 `GOAL-MRP2001-02` 零漏失目标与全部既定范围） | `2026-11-30` | `ChangesRequested`（报告：[`/tmp/opencode/mrp2001-docs-cr-r2.md`](file:///tmp/opencode/mrp2001-docs-cr-r2.md)；`P1-05`/`07` 已关闭，残余 `P1-03`/`P1-10`） | 未审批（R2 指纹 `716e5431`，由 `v1.3` 替代） |
| `v1.3` | `led` / `easy`（代修订） | 待 `reviewer-codex-astra`（独立只读增量 CR）复审 | 同上（维持既有范围） | `2026-11-30` | `Draft`（已按 R2 闭环 `REQ-MRP2001-08` Worker/Lead 归属隔离与关联文档版本同步，待增量 CR 审批） | `待审批` |
