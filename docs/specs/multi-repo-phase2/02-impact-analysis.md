# 02 · 影响范围与风险分析：`paseo-multi-repo` Phase 2（多仓 Git 写操作、已阅追踪与 Fix comments）

> 先读 [使用与来源索引](README.md) 与 [01 PRD](01-prd.md)。本文依据 01 PRD 对当前代码库与 `@getpaseo/client@0.18.1` / `@getpaseo/plugin@0.18.1` 开展现状影响取证、五大关键未知项（`U1`–`U5`）实证分析与 FMEA 风险建模（参考 S04 / IEC 60812:2018 失效分析思路）。所有行号均核对自当前物理工作区，严格区分 `静态核查` / `实跑观测` / `未验证`。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `MRP2-001`（本地插件迭代，无外部 Tracker 链接） |
| 文档视角 / 归属服务 | 单仓单插件：`paseo-multi-repo`（Client UI + Plugin Server RPC） |
| 文档 ID / 模板修订 | `DOC-MRP2001-02` / `v2.0` |
| 文档版本 / 内容指纹 | `v1.2` / `Draft（按 CR R2 收口 P1-01/02/06/10；最终指纹由外部 CR 报告绑定，正文不自引用）` |
| 文档状态 | `Draft` |
| 作者 / 责任人 | `fe`（FE/TS BFF 架构取证） / `led`（总影响面核验责任人） |
| 贡献人 / 各服务设计人 | `fe`（`paseo-multi-repo` Client + Server 取证）、`qa`（`qa-codex-sol` 已在 `04-test-plan.md` §6 提供风险与可测性复核） |
| 独立评审人 / led 核验人 | `reviewer-codex-astra`（独立只读 CR，R1/R2 为 `ChangesRequested`，待增量复审） / `led` |
| 更新日期 / 来源核查日期 | `2026-11-30` / `2026-11-30` |
| 关联文档与精确版本 | [索引](README.md)（`v1.2`）、[01 PRD](01-prd.md)（`v1.3` / `Draft`）、[03 技术方案](03-tech-spec.md)（`v1.3` / `Draft`）、[04 测试方案](04-test-plan.md)（`v1.2` / `Draft`） |
| 共享总纲 / 共享契约 | `N/A`（单仓单插件，Client/Server 共享同仓 `shared/schema.ts` 与 `shared/rpc.ts`） |
| 本服务切片 / 实际工作区 | `/Users/didi/paseo-plugins/paseo-multi-repo`（主仓 `main @ 2872701`，当前含 `MSG-001`/`MRW-001` 未提交改动） |
| 适用 / 裁剪 | 适用全部技术与 FMEA 维度；数据表/DDL/MQ/多租户鉴权记 `N/A` 并说明本机插件存储依据 |
| Gate / 审批对应版本 | `Gate 2` / `待审批` |

---

## 1. 分析输入、工作区与版本

### 1.1 需求到变更假设

| IMP ID | REQ / AC | 当前行为与来源 | 期望变化 / 拟修改范围 | 可能受波及入口 | 尚未证实的假设 |
| --- | --- | --- | --- | --- | --- |
| `IMP-MRP2001-01` | `REQ-MRP2001-01`~`06` / `AC-01`~`09` | `shared/schema.ts`（507 行）仅有只读 Diff/Changes/Summary 及 MRW-001 Schema；`shared/rpc.ts`（170 行）含一期 10 项 `multiRepoContracts` + 4 个独立具名 RPC（`tests/schema.test.ts:253,290` 锁定 `multiRepoContracts` 为 10 项） | 末尾追加 Phase 2 写操作/批量提交/切 Base/已阅 Zod Schema，并以独立具名 RPC 导出（不改动 `multiRepoContracts` 集合）；`RepoChangesItem`/`RepoSummary` 视 03 决策补 `canAmend`/`hasHead`/`detachedHead`/`fileHashes` | 全部引用 `shared/schema.ts` 与 `shared/rpc.ts` 的 Client/Server/Tests | 新增字段是否扩展既有只读响应或拆分独立接口（交 03 `DEC` 拍板） |
| `IMP-MRP2001-02` | `REQ-MRP2001-01`~`05` / `AC-01`~`07` | `server/git-exec.ts` 仅有 `runGit`（`execFile`，无 stdin，`L183-215`）与 `runGitBounded`（`stdio: ["ignore","pipe","pipe"]`，`L46-176`），无 stdin 执行器与仓级互斥锁 | 新增 `runGitWithStdin`（`spawn` 写 `Buffer` stdin + 超时/错误兜底）及按 `repoRoot` 串行排队的 `withRepoLock` 防止 `.git/index.lock` 并发冲突 | `server/git-engine.ts`、新建写操作执行模块、`index.server.ts` | 外部 CLI/IDE 占用 `.git/index.lock` 时仍会失败，仅靠报错提示（见 `RISK-MRP2001-02`） |
| `IMP-MRP2001-03` | `REQ-MRP2001-01`~`05`, `06` / `AC-01`~`09` | `server/git-engine.ts`（759 行）与 `server/diff-parser.ts`（257 行）仅提供只读扫描；`resolveSafeFileInWorktree`（`L39-61`）对存在目标先 `realpath` 会误拒合法叶子符号链接；`resolveOptionalBaseRef`（`L282-296`）末项回退裸名可能接受 tag；`diff-parser.ts:125,195-197` 归一化 CRLF 并丢弃 `\ No newline at end of file`；`countRepoUnpushed`（`L335-350`）在无 upstream 时回退 `baseRef..HEAD` | 新增单仓写操作（仓锁单条目精确匹配 + `--literal-pathspecs` + `resolveSafeLeafInWorktree`、非 mirror 显式单分支 Push、Hunk 资格前置判定与原始字节切分）、跨仓逐仓批量 Commit、全常规文件流式 SHA-256 `worktreeHash`（`U2`）、严格 `canAmend` 判定（`U4`），并同步收紧读端 `resolveOptionalBaseRef` 仅解析严格分支 ref | `index.server.ts`、`server/git-watcher.ts`、`client/changes/MultiRepoChangesPanel.tsx` | 无（`U2` 已统一为全常规文件 `fs.createReadStream` 流式 SHA-256，不再设 10MB 降级分支） |
| `IMP-MRP2001-04` | `REQ-MRP2001-05`, `06`, `09` / `AC-07`, `08`, `09`, `13` | `server/provisioner.ts`（1790 行）具备 `withWorkspaceLock`（`L145-169`）与 `setMetadata` + `writeMetaMirrorFile` 双写回滚模式（`L1386-1408, 1455-1467`）；`server/git-watcher.ts`（517 行）无外部主动推送刷新入口，依赖 350ms 防抖 | 复用 `withWorkspaceLock` 与双写补偿实现「切换 `baseBranch`」与「更新/回收 `reviewedHashes`」；为 `MultiRepoWatcherRegistry` 新增 `notifyWorkspace(workspaceId)` 主动推送接口并在 `index.server.ts` 接线 | `index.server.ts`、`watchSummarySubscription` 订阅端（侧边栏 + Changes 面板） | 无（架构机制已静态核实） |
| `IMP-MRP2001-05` | `REQ-MRP2001-01`~`09` / `AC-01`~`13` | `client/changes/MultiRepoChangesPanel.tsx`（2074 行）与 `DiffViewer.tsx`（902 行）仅只读渲染，`L1329` 写死 `只读 Diff 预览（Phase 1）`；`diff-model.ts`（461 行）仅含拍平/汇总/分页纯函数 | 接入文件/Hunk 级 Stage/Unstage/Discard、二次确认弹窗、单仓 Commit/Amend/Push 区、跨仓批量 Commit 弹窗、复用 `BranchPicker`（`mode="base"`）切 Base、文件已阅切换与「已变更」徽标、行级批注编辑器与 Fix comments 路由确认弹窗；移除 Phase 1 只读静态文案 | `index.client.tsx`（只回归）、`client/changes/*`、`client/store/ui-store.ts`、`client/wizard/BranchPicker.tsx`、`client/sidebar/sidebar-model.ts` | 新增图标须符合 `tests/client-icons.test.ts` Paseo 0.18.1 PascalCase 白名单；移动端 `<680px` 窄屏下按钮密度与 `>=44px` 热区需 E2E 实测 |
| `IMP-MRP2001-06` | `REQ-MRP2001-07`, `08` / `AC-10`~`12` | `client/store/ui-store.ts`（495 行）存设备级 `localStorage` 偏好；`sidebar-model.ts` 已具 `matchAgentRepoAlias`（`L590-610`）、`partitionMultiRepoAgents`（`L618-740`）、`buildRepoSessionCreateOptions`（`L1454-1493`）；SDK 禁人类 `queue` 且不暴露 `serverInfo.features`（`U1`） | `ui-store.ts` 新增按 `workspaceKey` 隔离的 `reviewCommentsByWorkspace` 草稿持久态（兼容旧 v1 快照）；Fix comments 复用 `sidebar-model.ts` 路由与新建会话构造，对 `running` 态捕获宿主拒绝 `steer` 异常并引导降级 | `MultiRepoSidebar.tsx`（共享 `ui-store` 与 `sidebar-model`，只回归）、`server/agent-bridge.ts`（新建子仓会话触发 `agent.open.before`，只回归） | 不同 Paseo 宿主版本（`<0.17.2` vs `0.18.1`）收到人类 `steer` 时的实际服务端报错文案需在 04 实测或模拟覆盖 |

### 1.2 仓库与实际工作区映射

| 服务 / 角色 | 仓库标识 / 脱敏 remote | Repo root / actual worktree 绝对路径 | branch / commit / 未提交差异指纹 | fetch 后主干基点 | 变更性质 / 入口 | 文档与证据位置 |
| --- | --- | --- | --- | --- | --- | --- |
| `paseo-multi-repo`（FE + Plugin Server BFF，单仓单插件） | `paseo-plugins`（本地多插件 monorepo） | Repo root: `/Users/didi/paseo-plugins`<br/>插件目录: `/Users/didi/paseo-plugins/paseo-multi-repo`<br/>另存独立 worktree: `~/.paseo/worktrees/3bg7ykgs/release-mrw001-push`（`release/mrw001-push @ 1ae4b60`） | `main @ 2872701`；工作区 dirty（`paseo-multi-repo/` 下 19 个已修改 tracked + 15 个 untracked，均为前序 `MSG-001` 与 `MRW-001` 未提交改动） | 编码阶段须在提交/清理前序改动或独立 `git worktree` 中切分支 | 直接修改 / Client Workspace Panel (`multi-repo-changes`) + Plugin Server RPC (`multi_repo.*`) | `/Users/didi/paseo-plugins/docs/specs/multi-repo-phase2/` |
| 同仓其他插件（`beautiful-chat`、`context-handoff`、`session-dock`、`token-ledger`） | 同上 | `/Users/didi/paseo-plugins/{beautiful-chat,context-handoff,session-dock,token-ledger}` | 同上 | N/A | 已核实排除（独立 `package.json`，无相互导入） | N/A |

| 服务 / 分析时间 | 物理源码版本与 dirty 状态 | 索引工具 / 实际可用 schema | 索引 projectPath / 版本或生成时间 | 与物理工作区同源性核对 | 缺失/过期/不可用处置 |
| --- | --- | --- | --- | --- | --- |
| `paseo-multi-repo` / `2026-11-30 20:57–21:02` | `main @ 2872701` + `MSG-001`/`MRW-001` 未提交改动；`@getpaseo/client@0.18.1`、`@getpaseo/plugin@0.18.1` | `codegraph__codegraph_explore`（Magpie）：**无索引**（返回 `no .codegraph/ directory found`） | N/A（未初始化 `.codegraph/`） | 直接以物理工作区文件 + `agy-fast` `quick_outline` / `batch_search` + 分段 `read_file` 100% 核对 | 降级为 `quick_outline` + `batch_search` 全量静态检索 + Node 临时 Git 仓实跑验证；**不因无 CodeGraph 索引得出“零影响”结论** |

---

## 2. 影响依赖视图

### 2.1 插件架构与模块影响图

```mermaid
flowchart LR
    UI_PANEL["client/changes/MultiRepoChangesPanel.tsx<br/>直接修改：IMP-MRP2001-05<br/>（树操作/提交区/批量提交/切Base/已阅/Fix弹窗）"]
    UI_DIFF["client/changes/DiffViewer.tsx + diff-model.ts<br/>直接修改：IMP-MRP2001-05<br/>（Hunk按钮/行级批注内联编辑）"]
    UI_STORE["client/store/ui-store.ts<br/>直接修改：IMP-MRP2001-06<br/>（reviewCommentsByWorkspace 本地草稿）"]
    UI_REUSE_BP["client/wizard/BranchPicker.tsx + model<br/>只回归/直接复用：U5 (mode=base)"]
    UI_REUSE_SB["client/sidebar/sidebar-model.ts<br/>只回归/直接复用：U5 (路由/建会话/活跃态)"]
    UI_SB["client/sidebar/MultiRepoSidebar.tsx + index.client.tsx<br/>只回归：共享 ui-store / watchSummary"]

    RPC["shared/schema.ts + shared/rpc.ts<br/>直接修改：IMP-MRP2001-01<br/>（独立具名导出新 RPC，保 10 项基线）"]
    SRV_ENTRY["index.server.ts<br/>直接修改：IMP-MRP2001-04<br/>（接线新 RPC + watcherRegistry.notify）"]
    SRV_EXEC["server/git-exec.ts<br/>直接修改：IMP-MRP2001-02<br/>（runGitWithStdin + withRepoLock）"]
    SRV_ENG["server/git-engine.ts + diff-parser.ts + 新增 git-actions<br/>直接修改：IMP-MRP2001-03<br/>（写操作/Hunk切分/组合Hash/canAmend）"]
    SRV_PROV["server/provisioner.ts<br/>直接修改：IMP-MRP2001-04<br/>（withWorkspaceLock 双写 baseBranch/reviewedHashes）"]
    SRV_WATCH["server/git-watcher.ts<br/>直接修改：IMP-MRP2001-04<br/>（notifyWorkspace 即时推送）"]
    SRV_BRIDGE["server/agent-bridge.ts<br/>只回归：新建子仓会话触发 agent.open.before"]
    SDK["@getpaseo/client & plugin 0.18.1<br/>外部边界：U1 (禁人类 queue / 无 serverInfo.features)"]
    UNK["未知边界：旧版 Paseo Daemon (<0.17.2)<br/>收到人类 steer 的服务端报错形态 (U1 残余)"]

    UI_PANEL --> UI_DIFF
    UI_PANEL --> UI_STORE
    UI_PANEL --> UI_REUSE_BP
    UI_PANEL --> UI_REUSE_SB
    UI_PANEL --> RPC
    UI_PANEL --> SDK
    UI_SB --> UI_STORE
    UI_SB --> UI_REUSE_SB
    RPC --> SRV_ENTRY
    SRV_ENTRY --> SRV_ENG
    SRV_ENTRY --> SRV_PROV
    SRV_ENTRY --> SRV_WATCH
    SRV_ENG --> SRV_EXEC
    SRV_ENG --> SRV_PROV
    SRV_PROV --> SRV_WATCH
    SDK --> SRV_BRIDGE
    SDK -.-> UNK
```

### 2.2 关键写入与投递调用链（现状与改造切入点）

适用性：适用于 Phase 2 三条核心主链路（Git 写操作刷新、元数据双写、Fix comments 路由投递）。

```mermaid
flowchart LR
    C1["MultiRepoChangesPanel<br/>client/changes/MultiRepoChangesPanel.tsx:595-805"] -->|"现有只读 RPC + Subscription"| R1["shared/rpc.ts:72-108<br/>watchSummary / getRepoChanges / getFileDiff"]
    R1 --> S1["index.server.ts:141-179<br/>server.handle(...)"]
    S1 --> E1["git-engine.ts:389-759<br/>collectRepoSnapshot / getFileDiff"]
    E1 --> X1["git-exec.ts:46-215<br/>runGit / runGitBounded (无stdin)"]
    S1 --> W1["git-watcher.ts:74-517<br/>MultiRepoWatcherRegistry (仅订阅 topology)"]
    P1["provisioner.ts:145-169,1388-1408<br/>withWorkspaceLock + setMetadata + writeMetaMirrorFile"] -->|"emitWorkspaceTopologyChanged"| W1
    C1 -.->|"新增 Fix comments 投递"| A1["usePaseo().agents.ref(id).send / workspaces.ref(ws).agents.create<br/>daemon-client.js:2696-2760 · index.d.ts:115-117"]
    A1 -.->|"无 serverInfo.features 暴露 (U1)"| U1N["运行时捕获 steer 拒绝异常并降级"]
```

### 2.3 影响清单与边界（`IMP-MRP2001-*`）

| IMP ID / REQ/AC | 服务 / 调用方 | 文件:行 / 符号 | 影响类型 | 行为/契约变化及处置 | 证据 ID / 级别 | 关联 RISK / 03 / 04 |
| --- | --- | --- | --- | --- | --- | --- |
| `IMP-MRP2001-01` / `REQ-01`~`06` | Client + Server + `tests/schema.test.ts` | `shared/schema.ts:57-82, 266-400, 507`<br/>`shared/rpc.ts:72-108, 159-170` | 直接修改 | 末尾追加写操作/批量提交/切 Base/已阅 Schema；**独立具名导出新 RPC**（沿用 MRW-001 规则，保持 `multiRepoContracts` 为 10 项通过 `tests/schema.test.ts:253,290`，且零 `node:`/`react`/`../server`/`../client` 导入） | `EVID-MRP2001-01` / 静态核查 | `RISK-06` / 03 `CONTRACT` / 04 `TC` |
| `IMP-MRP2001-02` / `REQ-01`~`04` | `git-engine.ts`、新增写模块 | `server/git-exec.ts:46-215, 263-268` | 直接修改 | 新增 `runGitWithStdin(cwd, args, stdinBuffer, opts)` 与按 `repoRoot` 内存串行锁 `withRepoLock`；保留 `runGit`/`runGitBounded`/`isPathInside` 既有签名 | `EVID-MRP2001-01` / 静态核查 | `RISK-02`, `RISK-03` / 03 `DEC` / 04 `TC` |
| `IMP-MRP2001-03` / `REQ-01`~`06` | `index.server.ts`、`git-watcher.ts` | `server/git-engine.ts:39-61, 270-350, 389-759`<br/>`server/diff-parser.ts:92-257` | 直接修改 | ① **单文件与叶子符号链接边界（`P1-01`）**：现有 `resolveSafeFileInWorktree`（`L39-61`）对存在目标先 `realpath` 会误拒工作树内指向外部哨兵的合法叶子符号链接，且单文件命令传入目录或 `*`/`?`/`[` pathspec 通配符会误影响多文件；须新增 `resolveSafeLeafInWorktree`（仅校父目录 `realpath` + `lstat` 拒目录）、在 `withRepoLock` 内精确核对单一条目并全程启用全局 `git --literal-pathspecs`；② Hunk 写操作采用前置资格判定（双路径纯 rename、纯 chmod、二进制、512KB 字节截断、行数截断 → `BINARY_OR_TRUNCATED`）+ 原始字节切分与 `--check`（`U3`）；③ `collectRepoSnapshot` 补精准 `canAmend`（`U4`）与全常规文件流式 SHA-256 `worktreeHash`（`U2`），**`resolveOptionalBaseRef`（`L282-296`）同步去掉回退裸名分支仅认严格分支引用**；④ 拆分 `server/git-actions.ts` 承接写操作（含非 mirror 显式单分支 Push） | `EVID-MRP2001-03`, `04`, `05` / 静态核查 + 实跑观测 | `RISK-02`, `03`, `04`, `05` / 03 `DEC` / 04 `TC` |
| `IMP-MRP2001-04` / `REQ-05`, `06`, `09` | `index.server.ts`、`MultiRepoChangesPanel`、`MultiRepoSidebar` | `server/provisioner.ts:145-169, 540-543, 1386-1408`<br/>`server/git-watcher.ts:74-235, 478-489`<br/>`index.server.ts:61-212` | 直接修改 | ① `provisioner.ts` 复用 `withWorkspaceLock` + 双写补偿实现 `setBaseBranch`（校验 ref 存在，不改工作树）与 `setReviewedFile` / `pruneReviewedHashes`；② `git-watcher.ts` 暴露 `notifyWorkspace(workspaceId)` 立即调用活跃订阅的 `refreshAndMaybePush(true)` 绕过 350ms 防抖；③ `index.server.ts` 注册新 RPC 并在写操作成功后触发 `watcherRegistry.notifyWorkspace` | `EVID-MRP2001-01` / 静态核查 | `RISK-05`, `RISK-07` / 03 `DEC` / 04 `TC` |
| `IMP-MRP2001-05` / `REQ-01`~`09` | `index.client.tsx:97-116`（宿主工作区面板容器） | `client/changes/MultiRepoChangesPanel.tsx:142-228, 304-589, 595-837, 1260-1484`<br/>`client/changes/DiffViewer.tsx:31-220, 520-697`<br/>`client/changes/diff-model.ts:36-158, 280-303` | 直接修改 | ① 移除 `L1329` `只读 Diff 预览（Phase 1）`；② `ChangedFileRow` 加 Stage/Unstage/Discard 与已阅/已变更徽标；③ `RepoChangesSection` 加可点击 BaseBranch 触发 `BranchPicker`（`mode="base"`）与单仓 Commit/Amend/Push 表单；④ 顶部工具栏加「批量提交」与「Fix comments」入口；⑤ `DiffViewer` Hunk 头加 Stage/Unstage/Discard 按钮，Unified/Split 代码行加点击展开内联批注编辑器；⑥ 所有新增图标必入 `tests/client-icons.test.ts` 白名单且纯 RN 组件 | `EVID-MRP2001-01`, `06` / 静态核查 | `RISK-01`, `03`, `06`, `08` / 03 `DEC` / 04 `TC` |
| `IMP-MRP2001-06` / `REQ-07`, `08` | `MultiRepoChangesPanel`、`MultiRepoSidebar`（共享 store） | `client/store/ui-store.ts:19-65, 132-151, 488-495` | 直接修改 | `UiStoreState` 新增 `reviewCommentsByWorkspace` 及 `sanitize` 清洗与 CRUD 动作（兼容旧 v1 `localStorage` 快照，单条 body 上限 4000 字符、防 localStorage 膨胀） | `EVID-MRP2001-01`, `06` / 静态核查 | `RISK-06`, `RISK-08` / 03 `DEC` / 04 `TC` |
| `IMP-MRP2001-07` / `REQ-05`, `08` | `MultiRepoChangesPanel` 新调用方 | `client/wizard/BranchPicker.tsx:39-278`<br/>`client/wizard/branch-picker-model.ts:34-88`<br/>`client/sidebar/sidebar-model.ts:241-243, 590-740, 1454-1535, 1860-1961`<br/>`client/sidebar/create-session-model.ts:293-434` | 只回归（直接复用） | `BranchPicker(mode="base")`、`matchAgentRepoAlias`、`partitionMultiRepoAgents`、`isAgentActiveStatus`、`buildRepoSessionCreateOptions`、`buildWorkspaceRootSessionCreateOptions`、`resolveDefaultProviderModel` 直接复用零破坏；不修改其既有签名 | `EVID-MRP2001-06` / 静态核查 | `RISK-06`, `RISK-09` / 03 `DEC` / 04 回归 |
| `IMP-MRP2001-08` / `REQ-08`, `09` | 面板外层容器与 Agent 生命周期 | `index.client.tsx:97-121`<br/>`client/sidebar/MultiRepoSidebar.tsx`<br/>`server/agent-bridge.ts:515-560, 618-764` | 只回归 | ① `index.client.tsx` 注册不变；② `MultiRepoSidebar` 消费同 `watchSummary` 与 `ui-store`，验证不回退；③ Fix comments 一键新建子仓会话传入 `metadata.multiRepoRole="service-worker"` + `labels` 时将触发 `agent.open.before` 注入工作边界，须验证角色不被误判为 Lead | `EVID-MRP2001-01`, `06` / 静态核查 | `RISK-01`, `RISK-09` / 04 回归 |

#### 候选排除边界

| 候选排除边界 | 排除依据 / 可观察反证 | 源码与部署版本适用范围 | 未覆盖动态路径或消费方 | 结论与补查责任人 |
| --- | --- | --- | --- | --- |
| 同仓其他插件（`beautiful-chat`/`context-handoff`/`session-dock`/`token-ledger`） | 各自独立 `package.json` 与入口，静态检索无任何对 `paseo-multi-repo` 的相对路径导入 | `main @ 2872701` | 运行时同宿主共享 Paseo daemon 事件总线（仅通过标准工作区/Agent 事件交互） | 已核实排除 / `fe` |
| 单仓原生工作区（无 `workspace.metadata.multiRepo`） | `MultiRepoChangesPanel.tsx:1597-1637` 对 `!meta` 提前短路渲染引导页，不挂载 `MultiRepoChangesBody` 也不注册任何写操作 | `main @ 2872701` | 若单仓工作区被外部写入伪造 `metadata.multiRepo` 则走 Zod 校验 | 已核实排除 / `fe` |
| `client/wizard/CreateWorkspaceScreen.tsx` / `AddProjectModal.tsx` / `RepoSetsScreen.tsx` | 属于工作区创建/配置流，与 Changes/Diff 面板无耦合，仅共享 `BranchPicker`（只读复用） | `main @ 2872701` + `MRW-001` WIP | 无 | 已核实排除 / `fe` |

---

## 3. 契约、数据与基础设施影响

| 维度 | IMP / 归属资源 | 变化或 N/A 理由 | 消费方/存量/新老版本并存风险 | 必要核查与证据 | 03 处置 / 04 验证接缝 |
| --- | --- | --- | --- | --- | --- |
| UI/共享组件/状态/客户端 | `IMP-MRP2001-05`, `06`, `07` / `client/` | 扩展 `MultiRepoChangesPanel`、`DiffViewer`、`ui-store.ts`；只读复用 `BranchPicker` 与 `sidebar-model` | 严禁 HTML/DOM（`client/web.ts` 除外）；新增 `<Icon name="..." />` 若未在 `tests/client-icons.test.ts:18-57` 白名单中会触发单测与 Paseo 0.18.1 `parsePluginIcon` 报错；`680px` 宽/窄屏双布局下 Diff 头部与操作条易拥挤 | `tests/client-icons.test.ts`、`DiffViewer.tsx:532-696`、`MultiRepoChangesPanel.tsx:76,830` | 03 定宽窄屏布局与图标清单；04 跑静态白名单 + 宽窄屏 E2E |
| HTTP/RPC/SDK/IDL | `IMP-MRP2001-01` / `shared/rpc.ts`, `shared/schema.ts`, `@getpaseo/client@0.18.1` | 新增独立具名 `multi_repo.*` RPC（写操作、批量提交、切 Base、已阅）；`MultiRepoChangesPanel` 新增调 `paseo.agents.ref(id).send` / `paseo.workspaces.ref(ws).agents.create` | ① `multiRepoContracts` 必须保持 10 项兼容既有一期测试；② `paseo.agents.ref(id).send` 禁传人类 `queue`（`daemon-client.js:2748-2749`）且不暴露 `serverInfo.features`（`U1`）；③ 新建会话须走 `workspaces.ref(ws).agents.create({ ...options, prompt })`（公开字段 `prompt`，非 `initialPrompt`，返回 `PaseoAgentHandle`），并严格区分 Worker（写齐 `service-worker` 与子仓 `labels`/`metadata`）与 Lead（严禁写子仓标签） | `shared/rpc.ts:159-170`、`daemon-client.js:2745-2760`、`index.d.ts:115-117,192-220,366,496-506` | 03 定义 `CONTRACT-MRP2001-*`；04 契约与 Mock SDK 单测 |
| 数据表/索引/约束 | `N/A` | 本机 Paseo 插件无关系型数据库 | N/A | `paseo-multi-repo/package.json` 无 DB 依赖 | N/A |
| 存量数据/历史版本 | `IMP-MRP2001-01`, `04`, `06` / `workspace.metadata.multiRepo`, `.multi-repo.json`, `localStorage` | 激活 `MultiRepoMeta.reviewedHashes`（`shared/schema.ts:80` 已有 `.default({})`）；`UiStoreState` 新增 `reviewCommentsByWorkspace` | 历史多仓工作区缺 `reviewedHashes` 自动默认 `{}`；旧版 `paseo-multi-repo.ui-state.v1` 快照缺 `reviewCommentsByWorkspace` 须由 `sanitizeState` 回退 `{}`，不得清空已有折叠与视图偏好 | `shared/schema.ts:72-81`、`client/store/ui-store.ts:132-151` | 03 约定 Schema 向后兼容；04 构造旧版快照反序列化回归 |
| MQ/事件/异步任务 | `IMP-MRP2001-04` / `watchSummarySubscription`, `multi-repo-index` 进程内事件 | 无外部 MQ；新增 `watcherRegistry.notifyWorkspace(workspaceId)` 进程内即时推送，`WorkspaceSummary` 追加可选 `metaFingerprint?: string` | 连续写操作并发触发 `notifyWorkspace` 时依赖 `git-watcher.ts:197-224` 既有 `inFlight`/`rerunPending` 合并防乱序，须新增 `urgentRerun` 绕过 `350ms` 二次延迟；`setBaseBranch` 与 `setFileReviewed` 双写后统一走 `notifyWorkspace` 经 `urgentRerun` 推送 | `server/git-watcher.ts:197-235,478-484` | 03 明确 `notifyWorkspace` 与 `metaFingerprint` 广播语义；04 实测写后刷新延迟 `<300ms` |
| 缓存/本地状态 | `IMP-MRP2001-05`, `06` / React Query + `localStorage` | `repoChanges`/`fileDiff` 以 `repoFingerprint` 作为 queryKey（`MultiRepoChangesPanel.tsx:687,769`）；`reviewedHashes` 存于 `metaQuery`（`MULTI_REPO_WORKSPACES_QUERY_KEY`）；`client/web.ts:57-68` `writeLocalJson` 当前吞掉 `setItem` 异常返回 `void` | ① **跨端元数据刷新风险**：`setBaseBranch` / `setFileReviewed` 不改仓集合与 Git 状态，`MultiRepoChangesPanel.tsx:652-664` 仅判 `repoIds` 变化不会触发远端刷新，必须检测 `prev.metaFingerprint !== next.metaFingerprint` 失效 `MULTI_REPO_WORKSPACES_QUERY_KEY`；② `writeLocalJson` 须向后兼容返回 `boolean` 以向 `ui-store.ts` 透出 `QuotaExceededError` | `MultiRepoChangesPanel.tsx:641-692,759-804,1521-1531`、`client/web.ts:57-68`、`ui-store.ts:7,183-189` | 03 制定双端刷新矩阵与 `writeLocalJson(): boolean` 契约；04 验证跨端刷新与配额异常注入 |
| 配置/密钥引用/路由 | `IMP-MRP2001-03`, `04` / Git 凭据与配置 | Push 复用宿主 Git 凭据，不新增密钥配置；不触碰 `pluginSettings` | Git stderr 与 Fix comments 批注正文/代码上下文均可能含 `https://user:token@host`、`Authorization:`、`Bearer`/`Basic` 或令牌前缀，展示、日志与最终 Prompt 出口均须统一脱敏 | `server/git-exec.ts:209-211`、`01-prd.md §5` | 03 定义 `sanitizeGitErrorMessage` 与 `sanitizePromptSensitiveText` + 弹窗预览；04 校验双出口零明文泄漏 |
| 鉴权/租户/审计/隐私 | `IMP-MRP2001-03`, `08` / 单机工作区与路径边界 | 现有 `resolveSafeFileInWorktree`（`git-engine.ts:39-61`）对存在目标先 `realpath` 会误拒合法叶子符号链接；新增 `resolveSafeLeafInWorktree` + `verifyWorkspaceOwnership`（`provisioner.ts:636-681`） | 防止 `../` 路径穿越、绝对路径、越界祖先符号链接、**传入目录或 `*`/`?`/`[` pathspec 通配符误影响多文件**，以及误拒/跟随删除工作树内叶子符号链接；严禁将代码片段全文写入无关服务端日志 | `server/git-engine.ts:39-61`、`server/provisioner.ts:636-681` | 03 强制 `resolveSafeLeafInWorktree` + 仓锁单条目精确校验 + `--literal-pathspecs`；04 注入目录/通配符/外指叶子 symlink 集成用例 |
| 其他入口与运维任务 | `IMP-MRP2001-08` / `MultiRepoSidebar`、`header-button`、`agent-bridge` | 侧边栏共享 `watchSummary` 与 `ui-store`；`agent-bridge` 处理新建会话 Hook | 确保 `MultiRepoSidebar` 折叠、新建会话与单仓分组零回归；确保 Fix comments 新建子仓会话不被 `agent.open.before` 误判为 Lead | `client/sidebar/MultiRepoSidebar.tsx:2150,2228`、`server/agent-bridge.ts:164-254,618-764` | 04 执行既有全量单测与 E2E 回归 |

---

## 4. 证据分级与验证缺口

### 4.1 证据登记（含 `U1`–`U5` 核心实证）

| EVID ID | 要支持/推翻的判断 | 类型 | 基线 / 版本 / 环境 | 方法或命令、输入与观察时间 | 观察结果 / 证据绝对路径 | 能证明什么 / 不能证明什么 |
| --- | --- | --- | --- | --- | --- | --- |
| `EVID-MRP2001-01` | 核清受影响源码文件结构、行区间、既有门禁约束与工作区 dirty 状态 | 静态核查 | `main @ 2872701` + WIP（macOS, Node v23.10.0） | `git status --short paseo-multi-repo`、`wc -l`、`quick_outline`、`batch_search` 与分段 `read_file`（2026-11-30 20:57–21:00） | 核实 19 个核心文件行区间；确认 `tests/schema.test.ts:253,290` 锁定 `multiRepoContracts` 为 10 项，`L268` 锁定 `shared/` 隔离；`tests/client-icons.test.ts:18-57` 强校 Paseo 0.18.1 PascalCase 图标白名单 | 证明所有现有代码切入点与门禁红线；不证明运行时 UI 表现 |
| `EVID-MRP2001-02` | **U1 实证**：Paseo 0.18.1 Agent 运行态字段、`steer`/`queue` 协议边界与能力探测可行性 | 静态核查 | `@getpaseo/client@0.18.1`, `@getpaseo/plugin@0.18.1`, `@getpaseo/protocol`, 本机 `/Applications/Paseo.app` Web bundle | 核读 `contracts.d.ts:59-88`、`daemon-client.js:2705-2760`、`index.d.ts:366,496-506`、`hosts.d.ts:16-40`、`agent-state-bucket.js:1-49`、`messages.js:1250-1265,3653-3655` 及本机 Paseo.app `useReviewFeedback`（`index-*.js:18970`）（2026-11-30 20:58–21:01） | ① `PluginAgentSnapshot.status` 为 `"initializing" \| "idle" \| "running" \| "error" \| "closed"`，另含 `backgroundWork.count` 与 `attentionReason`；② `daemon-client.js:2747-2750` 对 `!sourceAgentId` 传 `"queue"` 同步抛错，传 `"steer"` 直接透传（不走客户端 `features.agentActiveTurnBehaviors` 门禁，该门禁仅针对 `sourceAgentId` 存在时 `L2752-2758`）；③ **`PaseoApi` / `PluginPaseoApi` / `useHosts()` / `HostSummary` 均不暴露 `lastServerInfoMessage`、`features.agentActiveTurnBehaviors` 或 daemon 版本号**；④ Paseo.app 自身 `useReviewFeedback` 对人类评论直接发 `activeTurnBehavior: "steer" \| "interrupt"` | 证明运行态字段与 SDK 不可提前探测 `steer` 能力，必须采用「运行态识别 + 发送异常捕获降级」；**不能证明**旧版 daemon (`<0.17.2`) 收到人类 `steer` 的精确报错文案 |
| `EVID-MRP2001-03` | **U2 实证**：Stage/Unstage 不误失效的组合 `reviewedHashes` 算法在 7 类边界上的行为 | 实跑观测 | 本机 Git + Node v23.10.0，临时仓 `/tmp/mrp2-probe-*`（已清理） | 运行 Node 临时 Git 仓探针测试 `sha256("v1\0" + headOid + "\0" + wtKind + "\0" + wtMode + "\0" + wtHash).slice(0,16)`（2026-11-30 21:00） | **7/7 全部通过**：`unbornSameAcrossStageUnstage=true`、`unbornChangedOnEdit=true`、`trackedSameAcrossStageUnstage=true`、`trackedChangedOnEdit=true`、`bigBinSameAcrossStageUnstage=true`（600KB 含 NUL）、`deletedSameAcrossStageUnstage=true`、`renamedSameAcrossUnstage=true`（`git mv` 后 `restore --staged` 键 `${repoId}:newPath` 保持不变） | 证明直接哈希「HEAD blob OID + 工作区磁盘字节」彻底规避 `git diff --no-index` 与 `diff HEAD` 头部不一致导致的 Untracked/Renamed Stage 误失效；未测 >100MB 超大文件 IO 耗时 |
| `EVID-MRP2001-04` | **U3 实证**：现有 `DiffHunk` 重建 patch 的失效反证 & 服务端二次原始 Diff 切分 Hunk 方案验证 | 静态核查 + 实跑观测 | `server/diff-parser.ts:125,189-197` + 临时 Git 仓 `/tmp/mrp2-probe*`（Git 2.48.1） | 对比剥离 `\ No newline at end of file` / CRLF（`core.autocrlf=false`）后的 `git apply --cached --check`，并实跑服务端原始 Diff 切分单 Hunk 及纯 chmod / 纯 rename（单路径 vs 双路径）场景（2026-11-30 21:00–21:43） | ① **反证旧结构不可行**：缺 `\ No newline at end of file` 报 `exit 1 (patch does not apply)`；`core.autocrlf=false` 下剥离 CRLF 报 `exit 1 (patch does not apply)`；② **证实服务端原始切分可行**：多 Hunk + 空行上下文 `stageHunk0=0`（仅 Hunk 0 入暂存）、`unstageHunk0=0`、`discardHunk0=0`（Hunk 1 完好）；raw CRLF 与 raw noeol 均 `exit 0`；chmod-only 无 `@@` hunk（`rawModeHasHunk=false`）；③ **纯 rename 关键反例修正（`P1-06`）**：纯重命名后仅按新路径运行 `git diff --cached -M -- new.txt` 会将文件视作新增并输出 `@@`，且用户配置 `status.renames=false` 时 `status` 会退化为 `A new` + `D old` 绕过双路径检测；读取状态必须显式传 `git -c status.renames=true --literal-pathspecs status --porcelain=v1 -z -uall`，再按重命名原/新路径配对执行双路径 `git --literal-pathspecs -c diff.noprefix=false diff --no-ext-diff --cached -M -- old.txt new.txt`，实测确认纯 rename 双路径输出 `similarity index 100%` 且不含 `@@` | 证明必须由服务端先判文件资格/完整可见性（强制开启 `status.renames=true` 读取状态并用双路径识别纯 rename、纯 chmod、二进制、512KB 字节截断与行数截断 → `BINARY_OR_TRUNCATED`），再校 `expectedDiffHash`/`hunkIndex` 并按原始字节切分单 Hunk（加 `--literal-pathspecs -c diff.noprefix=false --no-ext-diff`） |
| `EVID-MRP2001-05` | **U4 实证**：`canAmend` 资格判定在 8 种 Git 状态下的行为与耗时 | 静态核查 + 实跑观测 | `server/git-engine.ts:270-350` + 临时 Git 仓（含本地 bare remote） | 实跑 8 种状态：`unborn`、纯本地无 remote 仓首次提交、有 upstream 已推/未推、`--no-track` 无 upstream 位于已推 base/已有本地新提交、detached HEAD（已推/未推），并记录耗时（2026-11-30 21:00–21:01） | ① 现有 `countRepoUnpushed` 在**纯本地无 remote 仓**（`s2`）返回 `vsBase=0` 会误禁 amend，而单纯「无 upstream 即放行」会在 `--no-track` 指向已推 `origin/main`（`noTrackAtPushedBase: remoteContainsHead=true`）时**误放行**改写公共历史！② `git branch -r --contains HEAD` 精准区分所有场景：`s2(false)`、`s3(true)`、`s4(false)`、`noTrackAtPushedBase(true)`、`noTrackWithLocalCommit(false)`、`s7_detachedPushed(true)`、`s8_detachedUnpushed(false)`；4 条串行命令 88–162ms（`Promise.all` 可压缩）；③ CR R1 进一步指出相对 `origin/main` 的 `ahead=1` 与另一远端跟踪分支（如 `backup/review`）包含 `HEAD` 可同时成立 | 保留原 8 状态实测记录，结论收敛至**最终唯一规则**：`canAmend = hasHead && !detached && !(hasUpstream && unpushedVsUpstream === 0) && !remoteContainsHead`（无论是否有 upstream，只要未因 `unpushedVsUpstream === 0` 短路即须查 `git branch -r --contains HEAD`，任意异常 fail-closed 为 `false`）；未测超大仓库（数万远端分支）下耗时 |
| `EVID-MRP2001-06` | **U5 实证**：与未提交 `MSG-001`/`MRW-001`/`CreateSessionModal` 的可复用组件与文件合并冲突面 | 静态核查 | `main @ 2872701` + 工作区未提交改动 | 核读 `BranchPicker.tsx:39-160`、`branch-picker-model.ts:34-88`、`CreateSessionModal.tsx:34-120`、`create-session-model.ts:175-295`、`sidebar-model.ts:570-740,1445-1540` 与 `git status --short`（2026-11-30 20:57–21:00） | ① `BranchPicker(mode="base")` 开箱即用（本地+远端全量搜索、默认置顶、不禁用已占用分支）；② `matchAgentRepoAlias` / `partitionMultiRepoAgents` / `buildRepoSessionCreateOptions` / `buildWorkspaceRootSessionCreateOptions` / `resolveDefaultProviderModel` 均为纯函数可直接复用；③ `CreateSessionModal` + `createSessionSubmitCoordinator` 强耦合侧边栏锁与无 `prompt` 字段，Fix comments 不建议直接嵌入重型 Modal；④ 与 WIP 共有 6 个热点修改文件：`shared/schema.ts`、`shared/rpc.ts`、`index.server.ts`、`server/provisioner.ts`、`client/store/ui-store.ts`、`tests/schema.test.ts` | 证明复用边界与合并冲突清单；需在编码前按 `README.md` 约定合入前序改动或独立 worktree 隔离 |

### 4.2 未知项、阻塞与验证计划（`U1`–`U5` 收口状态）

| 未知项 ID / IMP / RISK | 核查结论与残余缺失证据 | 是否阻碍方案正确性 / 理由 | 03 设计锁定 / 04 验证方法 | 责任人 / 完成节点 | 失败时最小处置 / 关闭依据 |
| --- | --- | --- | --- | --- | --- |
| `U1` / `IMP-05,06` / `RISK-01` | **主结论已闭环**（`EVID-02`）：运行态按 `status === "running" \|\| status === "initializing" \|\| backgroundWork.count > 0` 判定；SDK **不暴露** `serverInfo.features`，无法提前探测 `steer` 支持度。**残余未验证**：旧版 daemon (`<0.17.2`) 拒绝人类 `steer` 时的精确错误文本 | **非阻塞**：统一采用「弹窗提供 `steer`（默认推荐）/ `interrupt` / 新建会话 + `try/catch` 捕获任意拒绝异常并保留 `draft` 引导降级」不依赖特定错误字面量 | 03 明确投递状态机与发送前即时状态复核；04 用 Mock SDK 覆盖 `idle` / `running(steer成功)` / `running(steer抛错降级)` / `running(interrupt)` / `error\|closed` / 无会话，E2E 验证本机 0.18.1 真实投递 | `fe`（03）/ `qa`（04） | `steer` 抛错时保留草稿并高亮提供「改用新建子仓会话」与「强制打断」按钮 |
| `U2` / `IMP-03,04` / `RISK-05` | **已关闭**（`EVID-03` 实跑全过 + `P1-07` 收口）：采用 `HEAD blob OID + 工作区磁盘字节/模式` 组合指纹，7 类场景 0 误失效 0 漏失效；**已移除 `>10MB` `size:mtimeMs` 降级分支**，所有常规文件统一使用 Node `fs.createReadStream` 流式 SHA-256（64KB 恒定内存），彻底消除同尺寸同 mtime 漏报 | **非阻塞**：完全对齐 01 PRD `GOAL-MRP2001-02`（0 误失效 0 漏失效）且保持恒定内存占用 | 03 固定全常规文件流式 SHA-256 指纹公式；04 在临时真实 Git 仓覆盖全 7 类场景及大文件同尺寸同 mtime 内容变更场景 | `fe`（03）/ `qa`（04） | 超百 MB 文件首次流式读取仅带来短暂顺序磁盘 IO，不牺牲零漏失准确性 |
| `U3` / `IMP-02,03` / `RISK-03` | **已关闭**（`EVID-04` + `P1-06` 实跑收口）：严禁由 `DiffHunk` 重建 patch，且**不得凭单路径 `diff --cached -- newPath` 无 `@@` 判纯 rename**；改由服务端先经双路径状态识别纯 rename、纯 chmod、二进制、512KB 字节截断与 `DiffViewer` 行数截断（优先返回 `BINARY_OR_TRUNCATED`），再校验 `expectedDiffHash`/`hunkIndex`（→ `HUNK_STALE`）并按原始字节切分单 Hunk + `--check` | **非阻塞**：资格前置顺序与错误码完全明确，消除错误码掩盖反例 | 03 定义两步判定顺序、全局 `--literal-pathspecs -c diff.noprefix=false --no-ext-diff` 与错误码；04 覆盖纯 rename、纯 chmod、行数截断、下标越界、CRLF、无尾换行与过期冲突 | `fe`（03）/ `qa`（04） | `BINARY_OR_TRUNCATED` 与 `git apply --check` 失败均零落盘，`HUNK_STALE` 驱动前端自动刷新文件 Diff |
| `U4` / `IMP-03` / `RISK-04` | **已关闭**（`EVID-05` + `P1-05` 收口）：**最终唯一规则**锁定为 `canAmend = hasHead && !detached && !(hasUpstream && unpushedVsUpstream === 0) && !remoteContainsHead`；`detached` 显式禁 Amend；`setBaseBranch` 与读端 `resolveOptionalBaseRef` 同步限定完整分支 ref（`refs/heads/*` / `refs/remotes/*`，拒绝 tag/裸 SHA） | **非阻塞**：同时规避纯本地仓误禁、`--no-track` 误放行与「相对 upstream ahead=1 但已被另一远端分支包含」的双条件漏洞 | 03 在 `collectRepoSnapshot` 与 `probeCanAmend` 统一上述公式（仅当有 upstream 且 `unpushedVsUpstream === 0` 时短路跳过，否则均跑 `git branch -r --contains HEAD`）；04 覆盖全 8 种状态 + 双条件 `AMEND_FORBIDDEN` | `fe`（03）/ `qa`（04） | 任何探测命令异常时 **fail-closed** 返回 `canAmend: false` 防止误改公共历史 |
| `U5` / `IMP-05,07` / `RISK-09` | **已关闭**（`EVID-06` 静态核清）：明确 `BranchPicker` / `sidebar-model` 可直接复用、`CreateSessionModal` 不硬耦合，并锁定 6 个 WIP 共有文件冲突面 | **非阻塞**（编码前置门禁）：四文档阶段零代码冲突，但进入 T1 编码前须合入前序改动或独立 worktree 隔离 | 03 明确复用边界与模块拆分；编码开工前核验 `git status` 基线干净或独立 worktree | `led`（开工门禁）/ `fe`（03） | 若前序未合入，基于前序最新 commit 建独立 worktree 并在合入时重点复核 6 个共有文件 |

---

## 5. 失效模式与风险处置

### 5.1 本次风险方法与量表

| 项目 | 本次约定 / 依据 |
| --- | --- |
| 定性优先级 | 采用三级定性口径：`High`（可能造成代码丢失、公共 Git 历史破坏、目录越权删除或静默打断运行中 Agent）、`Medium`（核心功能失败、状态误报、性能不达标或跨端回归）、`Low`（局部提示/展示降级，可手动恢复） |
| 是否使用数值 S/O/D | **否**（本插件为内部单机工具迭代，缺乏历史故障发生率 O 的统计分母，按模板规定不做无依据打分，聚焦清晰失效链与可执行控制） |
| 残余风险接受人 | 安全红线与业务取舍由用户拍板（已在 01 PRD 锁定）；常规工程残余风险由 `led` 在 Gate 2/3/4 核验接受 |

### 5.2 FMEA / 风险表（`RISK-MRP2001-*`）

| RISK ID / REQ/AC/IMP | 功能与失效模式 | 触发原因 | 局部影响 → 最终业务影响 | 现有控制与缺口 | 定性优先级及依据 | 03 设计处置 / 04 验证用例 | 残余风险与责任人 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `RISK-MRP2001-01` / `REQ-08`, `AC-11`, `12` / `IMP-05,06,08` | **Fix comments 误打断运行中 Agent、触发 `queue` 崩溃、错用 SDK 层混淆 Lead/Worker 或泄漏 Prompt 凭据** | ① 人类消息误传 `activeTurnBehavior: "queue"`；② 弹窗打开期间目标会话从 `idle` 变为 `running` 仍直发默认 `interrupt`；③ 旧宿主拒绝 `steer` 未捕获导致批注丢失；④ 误调顶层 `agents.create`/`initialPrompt` 或向新建聚合 Lead 误写 `service-worker`/子仓标签导致根会话被错归子仓；⑤ 批注正文或代码上下文直接拼接认证头/凭据 URL | 打断正在执行的开发任务、SDK 抛未捕获异常丢失批注、根会话归组错乱或明文凭据外发 | 现有 `sidebar-model.ts:590-740` 已有 7 级归属规则、`L1454-1535` 已有 Worker/Lead 两类构造器；**缺口**：无 Fix comments 确认流、无发送前二次运行态复核、无 Prompt 凭据脱敏与预览、SDK 无 `serverInfo.features` 暴露（`EVID-02`） | `High`（不可逆任务中断 + 跨仓越权与凭据泄漏风险） | 03：强禁传 `"queue"` 与 `initialPrompt`；发送点击瞬间实时复核目标 `status`；`steer` 异常 `try/catch` 保 `draft` 引导降级；统一经 `paseo.workspaces.ref(ws).agents.create({ ...options, prompt })` 创建并严格区分 Worker（`buildRepoSessionCreateOptions`）与 Lead（`buildWorkspaceRootSessionCreateOptions`，禁写子仓标签）；统一出口执行 `sanitizePromptSensitiveText` 并在弹窗展示最终 Prompt 预览。<br/>04：覆盖 `idle`/`running`/`steer` 失败/竞态切换/Worker vs Lead 归属/正文与上下文合成凭据脱敏单测 + E2E | 极端毫秒级竞态（复核后到 daemon 接收前变 running）仍可能触发宿主默认行为；`fe` 落实、`led` 核验 |
| `RISK-MRP2001-02` / `REQ-01`, `02`, `03` / `AC-01`, `03` / `IMP-02,03` | **路径穿越/目录与通配符误伤多文件、祖先/后代路径冲突连带改写索引、合法叶子符号链接被误拒或并发写触发 `.git/index.lock` 失败** | ① 恶意外参 `../`、绝对路径或越界祖先符号链接；② **单文件动作传入已跟踪目录、含 `*`/`?`/`[` 的 pathspec 通配符，或存在目录/文件类型替换引起的索引/status 祖先/后代路径冲突**导致 `git checkout`/`add`/`restore` 连带改写其他条目；③ **现有 `resolveSafeFileInWorktree`（`git-engine.ts:39-61`）对存在目标先 `realpath` 会误拒指向工作树外哨兵的合法叶子符号链接**；④ 快速连点或跨面板并发对同仓发写 RPC 争抢 `.git/index.lock` | 误删工作区外文件、误还原/连带改写未确认兄弟条目（不可逆）、合法叶子符号链接无法删除/标已阅，或频繁报 Git 锁错误 | `git-engine.ts:39-61` 仅有 `resolveSafeFileInWorktree`；**缺口**：无叶子符号链接专用父目录校验、无仓锁单条目精确校验与祖先/后代路径冲突拦截、未全局禁用 Git pathspec 通配符、无按 `repoRoot` 内存写锁 | `High`（数据安全红线） | 03：新增 `resolveSafeLeafInWorktree(worktreePath, relPath)`（仅校父目录 `realpath` + `lstat` 拒目录；允许对叶子 symlink 自身 `unlink` / `readlink` 绝不跟随外部目标）；在 `withRepoLock(repoRoot)` 内核对 `path` 与变更集单一条目精确字面一致、拒绝目录，**并检查当前索引/status 中是否存在 `path` 的祖先路径或后代路径冲突（存在连带改写其他条目的冲突时一律拒绝返回 `INVALID_PATH` 且索引原样不动）**；所有单文件 Git 命令全局启用 `--literal-pathspecs` 配合 `-- <path>`；遇外部 `.git/index.lock` 绝不删锁明确报错。<br/>04：注入 `../`、已跟踪目录、索引祖先/后代路径冲突夹具、含 `*`/`?`/`[` 合法文件名、外指叶子 symlink、同仓并发写与伪造 `.git/index.lock` 集成测试 | 外部终端同时执行长 Git 命令仍可能占用锁，交由明确提示重试；`fe` 落实、`qa` 验证 |
| `RISK-MRP2001-03` / `REQ-01`, `02` / `AC-02`, `03` / `IMP-02,03` | **Hunk 级补丁损坏文件换行、误判纯 rename/截断文件错误码或作用到错误行** | ① 从 `DiffHunk` 重建丢失 `\ No newline at end of file` / CRLF（`EVID-04`）；② 纯 rename 仅按单路径取 diff 含 `@@` 导致误放行，用户 `status.renames=false` 绕过纯重命名检测，或先判下标越界把纯 chmod/截断误报 `HUNK_STALE`；③ 用户全局 `diff.noprefix=true` 或 `diff.external` 污染补丁；④ 查看 Diff 后文件被改写致 Hunk 偏移 | Hunk Stage/Unstage/Discard 失败、错误码错乱或误还原非目标代码（Discard 不可逆） | `git-exec.ts` 当前无 stdin 执行器；`diff-parser.ts` 丢弃关键原始信息；`getFileDiff` 同时存在行数截断与字节截断 | `High`（Hunk Discard 不可逆 + 高频编辑失败） | 03：第一步先判文件资格与完整可见性（仓锁内使用 `git -c status.renames=true --literal-pathspecs status --porcelain=v1 -z -uall` 读取完整状态 + 双路径 `diff --cached -M -- <old> <new>` 识纯 rename、原始 diff 识纯 chmod/二进制/512KB 字节截断与 `DiffViewer` 行数截断 → 优先返回 `BINARY_OR_TRUNCATED`）；第二步再校 `expectedDiffHash` 与 `hunkIndex`（→ `HUNK_STALE`）；统一 `--literal-pathspecs -c diff.noprefix=false diff --no-ext-diff` 原始 `Buffer` 切分单 Hunk + `git apply --check`。<br/>04：覆盖 `status.renames=false` 下纯 rename、纯 chmod、行数截断、下标越界、CRLF、无尾换行、空行上下文与过期 `diffHash` 临时 Git 仓测试 | 极短毫秒级窗口内（`--check` 与正式 `apply` 之间）外部进程改写文件仍会由 `git apply` 原子失败拒写；`fe` 落实、`qa` 验证 |
| `RISK-MRP2001-04` / `REQ-03`, `04` / `AC-04`, `05`, `06` / `IMP-03,05` | **误 Amend 已推送公共历史、无参数 Push 触发非预期远端/强推/随推标签/多 URL/旁支修改或批量 Commit 部分失败致状态混乱** | ① 错用 `unpushedCount` 或忽略「相对 upstream ahead=1 但已被另一远端分支包含」的双条件导致改写公共历史（`EVID-05`、`P1-05`）；② **无参数 `git push` 受仓库 `branch.*.pushRemote` / `remote.*.push` refspec / `remote.*.mirror=true` / `push.default` 配置影响，且用户 `push.followTags=true` 会顺带推送 annotated tags、同一 remote 多 push URL 会一次推送多目的地（`P1-02`）**；③ `Commit & Push` 半失败引导不清或批量 Commit 误回滚 | 改写团队公共分支、误推镜像/旁支远端引用/多余标签/多目的地、丢失提交或重复空提交 | 现有 `countRepoUnpushed` 无法精准判 Amend；尚无 Commit/Push 写逻辑与远端配置校验 | `High`（公共 Git 历史不可逆破坏） | 03：`canAmend` 统一采用最终唯一规则（`hasHead && !detached && !(hasUpstream && unpushedVsUpstream === 0) && !remoteContainsHead`，异常 fail-closed 为 `false`）；**严禁无参数 `git push`**，推送前解析当前分支（detached HEAD 拒绝）与唯一目标 remote/branch（`branch.<cur>.pushRemote` → `branch.<cur>.remote` → 非 mirror `origin`，命中 `remote.<r>.mirror=true`、无法唯一解析、或经 `git remote get-url --push --all <remote>` 去重后有效 push URL 不恰好为 1 个时均拒绝并返回 `PUSH_CONFIG_UNSUPPORTED`），显式执行 `git push --no-follow-tags [--set-upstream] -- <remote> refs/heads/<curBranch>:refs/heads/<targetBranch>`（禁随推 tags、无前导 `+`、禁 `--force`/`--force-with-lease`/`--mirror`/`--all`）；`Commit & Push` 分步返回，批量 Commit 逐仓独立不回滚。<br/>04：8 种 Amend + 双条件 `AMEND_FORBIDDEN` + `push.followTags=true`/多 push URL/非默认 push 配置/mirror/分叉对照 + 失败 pre-commit hook 集成测试 | 若本地未 `git fetch` 远端最新 refs，`branch -r --contains HEAD` 仅基于本地跟踪引用判断（属 Git 本地操作固有语义）；`led` 核验接受 |
| `RISK-MRP2001-05` / `REQ-05`, `06` / `AC-07`, `08`, `09` / `IMP-03,04` | **已阅态误失效/漏失效、并发写元数据互相覆盖、切换 Base 接受非分支 ref 或远端未刷新** | ① 对 `git diff` 文本算哈希致 Stage 误失效，或大文件降级 `size:mtimeMs` 致同尺寸同 mtime 漏失效（`P1-07`）；② 并发标已阅 + `attachRepo`/切 Base 覆写 `workspace.metadata.multiRepo`；③ `setBaseBranch` 或读端 `resolveOptionalBaseRef`（`git-engine.ts:282-296`）回退裸名误放行纯 tag / 裸 SHA（`P1-05`）；④ 仅改 `reviewedHashes` 未触发远端 `metaQuery` 失效（`P1-04`） | 审阅标记误报或漏报、Base 错指 tag、元数据漂移或第二客户端永久保留旧徽标 | `provisioner.ts:145-169` 已有 `withWorkspaceLock` 与双写补偿；`git-engine.ts:282-296` 存在裸名回退且无组合工作区指纹 | `Medium`（核心审阅信任度受损） | 03：所有常规文件统一使用 Node `fs.createReadStream` 流式 SHA-256（64KB 恒定内存，移除 `>10MB` 降级分支，0 漏失）；`setBaseBranch` 与 `setFileReviewed` 经 `withWorkspaceLock` 双写回滚后统一调用 `watcherRegistry.notifyWorkspace(workspaceId)` 推送含 `metaFingerprint` 的 summary；`setBaseBranch` 与读端 `resolveOptionalBaseRef` 统一仅校验/解析完整分支 ref（`refs/heads/*` / `refs/remotes/*`，拒绝 tag 与裸 SHA）；Commit/Discard 后同锁清理无改动文件 key；远端面板比对 `metaFingerprint` 自动失效 `MULTI_REPO_WORKSPACES_QUERY_KEY`。<br/>04：7 类已阅 + 大文件同尺寸同 mtime 内容变更 + 并发竞态 + 同名 tag/branch 与纯 tag/裸 SHA 拒绝 + 双端同步测试 | 超百 MB 巨型文件首次流式计算存在短暂顺序磁盘读耗时（内存恒定 ~64KB，不牺牲零漏失）；`fe` 落实 |
| `RISK-MRP2001-06` / `REQ-07`, `09` / `AC-10`, `13` / `IMP-01,05,06` | **跨端 DOM/图标违规、`localStorage` 溢出异常被静默吞掉或旧快照升级崩溃** | ① 新增组件误用 HTML 标签或未入白名单的 Lucide 图标名（`tests/client-icons.test.ts`）；② `client/web.ts:57-68` 的 `writeLocalJson` 内部 `catch` 吞掉 `QuotaExceededError` 返回 `void`，导致 `ui-store.ts` 无法感知落盘失败（`P1-08`）；③ 修改 `multiRepoContracts` 触发 `tests/schema.test.ts:253` 失败 | 客户端插件在 Paseo 0.18.1 加载崩溃、窄屏不可点击，或用户重开页面后才发现批注静默丢失 | `tests/client-icons.test.ts`、`tests/schema.test.ts`、`ui-store.ts:132-151` 已有强门禁；`client/web.ts:57-68` 当前返回 `void` | `Medium`（阻断插件加载与静默丢稿风险） | 03：严守 RN 白名单与 `theme.colors.*`；新图标经 Paseo.app 模块核实并补入 `tests/client-icons.test.ts`；`client/web.ts:57-68` `writeLocalJson` 向后兼容返回 `boolean`，`ui-store.ts` 依据 `false` 置 `storageDegraded = true` 并展示降级提示、下次返回 `true` 清零；`reviewCommentsByWorkspace` 限单条 `<=4000` 字符、单工作区上限 200 条；新 RPC 全走独立具名导出。<br/>04：真实 `writeLocalJson` 注入 `QuotaExceededError` 单测 + 全量回归 + 宽窄双视口（`>=680px` & `<680px`）真浏览器 E2E | 仅本地设备保存草稿，换设备不同步（已在 01 PRD 显式列为非目标）；`led` 核验 |
| `RISK-MRP2001-07` / `REQ-09` / `AC-13` / `IMP-04` | **写操作完成后面板刷新延迟 > 300ms 或多客户端已阅/Base 订阅状态不同步** | 仅依赖 `fs.watch` 350ms 防抖；`git-watcher.ts:199-201` 在 `inFlight=true` 落入 `scheduleRefresh()` 再次等待 350ms；或仓集合与 Git 状态不变时第二客户端未触发 `MULTI_REPO_WORKSPACES_QUERY_KEY` 失效（`P1-04`） | 用户点 Stage/Commit/标已阅后看到旧列表，或第二客户端永久保留旧已阅/Base 徽标 | `git-watcher.ts` 无外部 `notifyWorkspace` 入口；`MultiRepoChangesPanel.tsx:652-664` 仅判 `repoIds` 变化 | `Medium`（体验与 NFR-01 / QA-06 不达标） | 03：`WorkspaceSummarySchema` 追加可选 `metaFingerprint?: string`；`MultiRepoWatcherRegistry.notifyWorkspace(workspaceId)` 经 `urgentRerun` 绕过 350ms 定时器，供全部 Git 写操作、`setBaseBranch` 与 `setFileReviewed` 统一调用；`MultiRepoChangesPanel.tsx` 订阅回调同步比对 `prev.metaFingerprint !== next.metaFingerprint` 立即失效 `MULTI_REPO_WORKSPACES_QUERY_KEY`。<br/>04：集成测试与双端 E2E 分别计时核验服务端推送 `<300ms`、发起端 `<=300ms` 及第二客户端无本地操作刷新 | 极大仓单次 `git status` 本身耗时受磁盘 I/O 制约；`fe` 优化单仓并发与最小命令集 |
| `RISK-MRP2001-08` / `REQ-03`, `04` / `AC-05`, `06` / `IMP-02,03` | **Git 报错信息或异常日志泄露远端凭据/Token** | 仓库 remote URL 含内嵌 token（`https://user:secret@host/repo.git`），`git push` 报错原样透传前端与服务端日志 | 敏感凭据暴露在 UI 弹窗、浏览器控制台或 daemon 日志中 | `git-exec.ts:209-211` 直接拼接原始 `stderr` | `High`（安全红线） | 03：在 `git-exec.ts` 统一错误格式化出口对 `://[^/\s:@]+:[^/\s@]+@` 与 `Authorization:` 模式执行脱敏替换 `://***:***@`。<br/>04：单测注入含 token URL 的模拟 `stderr`，断言返回值与 UI 零明文泄露 | 非标准自定义 hook 自行打印的未知格式密钥无法靠 URL 正则穷尽；`fe` 落实 |
| `RISK-MRP2001-09` / `REQ-05`, `08`, `09` / `AC-07`, `11`, `13` / `IMP-07,08` | **与未提交 `MSG-001` / `MRW-001` WIP 产生 6 文件合并冲突或引入侧边栏/向导回归** | 当前工作区在 `shared/schema.ts`、`shared/rpc.ts`、`index.server.ts`、`server/provisioner.ts`、`client/store/ui-store.ts`、`tests/schema.test.ts` 有大量未提交改动（`EVID-06`） | 三方合并冲突覆盖前序功能或破坏 `MSG-001`/`MRW-001` 单测与 E2E | `README.md` 已注明隔离开发纪律，但尚未合入前序改动 | `Medium`（集成与回归风险） | 03：Phase 2 新增后端 Git 写操作独立拆分为 `server/git-actions.ts`、新增前端弹窗独立拆文件，最小化对 6 个共享热点文件的侵入；编码前强制基线清理或独立 worktree。<br/>04：运行 `npm run typecheck` + 全量 `npm test`（含 `MSG-001` / `MRW-001` 既有套件） | 需 `led` 在编码开工前确认前序 WIP 处置策略 |

---

## 6. Gate 2 与交接

- [x] 每个 `REQ-MRP2001-01`~`09` 与 `AC-MRP2001-01`~`13` 均有对应 `IMP-MRP2001-*` 或有依据的排除说明，直接修改与只回归调用方均已登记。
- [x] 全部技术维度（UI/RPC/DB/存量/事件/缓存/配置/安全/其他入口）均有核实结论或显式 `N/A` 依据，源码与索引状态可追溯。
- [x] `静态核查`、`实跑观测` 与 `未验证` 区分清楚；无 CodeGraph 索引未被当作零影响。
- [x] 五大未知项（`U1`–`U5`）全部完成实证，无阻碍方案正确性的未知项；残余风险均已落责任人与 03/04 验证计划。
- [ ] `led` 已核验技术证据及 03 待拍板边界。
- [ ] 独立 `cr`（`reviewer-codex-astra`）已正式评审并批准 Gate 2；03/04 接收本文件作为输入。

| 评审版本 / 01 基线 | 作者 | 评审人/独立性 | led 核验 | 日期 | 结论/问题/处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` / `01-prd.md v1.0` | `fe` | `reviewer-codex-astra`（独立只读 CR · R1） | `led` 核验后送审 R1 | `2026-11-30` | `ChangesRequested`（报告：[`/tmp/opencode/mrp2001-docs-cr-r1.md`](file:///tmp/opencode/mrp2001-docs-cr-r1.md)；涉 `P1-01`/`02`/`05`/`06`/`07`） | 未审批（R1 指纹 `a8c8b558`，由 `v1.1` 替代） |
| `v1.1` / `01-prd.md v1.2` | `fe` | `reviewer-codex-astra`（独立只读增量 CR · R2） | `led` 核验后送审 R2 | `2026-11-30` | `ChangesRequested`（报告：[`/tmp/opencode/mrp2001-docs-cr-r2.md`](file:///tmp/opencode/mrp2001-docs-cr-r2.md)；`P1-05`/`07` 已关闭，残余 `P1-01`/`02`/`06`/`10`） | 未审批（R2 指纹 `4824f34e`，由 `v1.2` 替代） |
| `v1.2` / `01-prd.md v1.3` | `fe` / `easy`（代修订） | 待 `reviewer-codex-astra`（独立只读增量 CR）复审 | 待 `led` 终核 | `2026-11-30` | `Draft`（已按 R2 闭环 `EVID-04`/`RISK-02`/`03`/`04` 与关联文档版本同步，待增量 CR 审批） | `待审批` |
