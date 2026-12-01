# 03 · 技术方案与服务契约：`paseo-multi-repo` Phase 2（多仓 Git 写操作、已阅追踪与 Fix comments）

> 先读 [使用与来源索引](README.md)、[01 PRD](01-prd.md) 与 [02 影响分析](02-impact-analysis.md)。本文在 `led` 拍板的 5 项核心架构决策（`DEC-MRP2001-01`~`05`）基础上，锁定 `paseo-multi-repo` Phase 2 的组件架构、关键运行时时序、全部新增与扩展 Zod/RPC 契约（`CONTRACT-MRP2001-01`~`06`）、前端模块拆分与宽窄屏布局、经本机 Paseo 0.18.1 核实的图标白名单，以及兼容与回滚策略（参考 S05 C4 与 S06 arc42 裁剪适配）。

---

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `MRP2-001`（本地插件迭代，无外部 Tracker 链接） |
| 文档视角 / 归属服务 | 单仓单插件：`paseo-multi-repo`（Client UI + Plugin Server RPC） |
| 文档 ID / 模板修订 | `DOC-MRP2001-03` / `v2.0` |
| 文档版本 / 内容指纹 | `v1.3` / `Draft（按 CR R2 收口 P1-01/02/04/06/10；最终指纹由外部 CR 报告绑定，正文不自引用）` |
| 文档状态 | `Draft` |
| 作者 / 责任人 | `fe`（FE/TS BFF 技术方案起草） / `led`（总架构拍板与核验责任人） |
| 贡献人 / 各服务设计人 | `fe`（`paseo-multi-repo` Client + Server 契约设计）、`qa`（`qa-codex-sol` 已于 `04-test-plan.md` §6 提交可测性复核） |
| 独立评审人 / led 核验人 | `reviewer-codex-astra`（独立只读 CR，R1/R2 为 `ChangesRequested`，待增量复审） / `led` |
| 更新日期 / 来源核查日期 | `2026-11-30` / `2026-11-30` |
| 关联文档与精确版本 | [索引](README.md)（`v1.2`）、[01 PRD](01-prd.md)（`v1.3` / `Draft`）、[02 影响分析](02-impact-analysis.md)（`v1.2` / `Draft`）、[04 测试方案](04-test-plan.md)（`v1.2` / `Draft`） |
| 共享总纲 / 共享契约 | `N/A`（单仓单插件，Client/Server 共享同仓 `shared/schema.ts` 与 `shared/rpc.ts`） |
| 本服务切片 / 实际工作区 | `/Users/didi/paseo-plugins/paseo-multi-repo`（主仓 `main @ 2872701` + `MSG-001`/`MRW-001` 未提交基线；编码阶段须隔离在干净基线或独立 `git worktree`） |
| 适用 / 裁剪 | 适用全部前后端架构、契约、时序、兼容、安全与布局章节；独立 HTTP OpenAPI（S07）与关系型 DDL 记 `N/A`（本插件采用 Paseo `defineRpc` + Zod 及 `metadata`/`.multi-repo.json`/`localStorage` 存储） |
| Gate / 审批对应版本 | `Gate 3` / `待审批` |

---

## 1. 目标、边界与设计决策

| REQ/AC / IMP/RISK | 必须保持的业务/技术不变量 | 方案响应 / 验证方式 | 约束来源与版本 | 未决项及处置 |
| --- | --- | --- | --- | --- |
| `REQ-01,02` / `AC-01`~`03` / `IMP-02,03` / `RISK-02,03` | 路径严禁逃逸受管 worktree；单文件动作仅影响变更集中精确匹配的单一非目录条目且不误拒合法叶子符号链接；Hunk 资格前置判定且不损坏 CRLF / 无尾换行；同仓串行不触发 `.git/index.lock` 内部竞态；Discard 禁整仓一键清空且必经二次确认 | `DEC-MRP2001-03` + `CONTRACT-MRP2001-01`（`runGitWithStdin`、`withRepoLock`、`resolveSafeLeafInWorktree`、仓锁单条目精确匹配与祖先/后代路径冲突拦截、全局 `git --literal-pathspecs`、Hunk 资格前置校验 + 原始字节切分 + `--check`、Untracked 叶子 symlink 仅 `unlink` 自身）；04 临时 Git 仓集成测试 | `01-prd.md v1.3`、`02-impact-analysis.md v1.2`（`EVID-04`） | 无 |
| `REQ-03,04` / `AC-04`~`06` / `IMP-03` / `RISK-04,08` | 严禁 Amend 已推送公共历史；禁止无参数 `git push`，仅对经校验非 mirror 唯一远端与单一目标分支普通快进更新（禁 `--force`/`--mirror`/`--all`）；`Commit & Push` 与 `BatchCommit` 分步/逐仓独立回报、不跨仓回滚；Git stderr 零凭据明文泄漏 | `DEC-MRP2001-01,03` + `CONTRACT-MRP2001-01,02,05`（精准 `canAmend` 异常 fail-closed、显式 `git push --no-follow-tags [--set-upstream] -- <remote> refs/heads/<cur>:refs/heads/<target>`、`PUSH_CONFIG_UNSUPPORTED` 拦截、`sanitizeGitErrorMessage`）；04 8 种 Amend 状态、非默认 push 配置与 bare remote / pre-commit hook 集成测试 | `01-prd.md v1.3`、`02-impact-analysis.md v1.2`（`EVID-05`） | 无 |
| `REQ-05,06` / `AC-07`~`09` / `IMP-03,04` / `RISK-05` | 切 `baseBranch` 仅改元数据不动工作树且读写端统一仅认严格分支引用（拒绝 tag/裸 SHA）；仅 Stage/Unstage 不误失效已阅态；任意大小常规文件代码改动均 0 漏失自动变 `stale`；跨客户端已阅/Base 变更自动刷新；Commit/Discard 后自动回收无改动文件 key；并发写元数据不互相覆盖 | `DEC-MRP2001-01,02,04` + `CONTRACT-MRP2001-03,04,05`（`withWorkspaceLock` 双写补偿、全文件流式 SHA-256 `worktreeHash`、读端 `resolveOptionalBaseRef` 对齐、`WorkspaceSummary.metaFingerprint` + `notifyWorkspace` 跨端失效缓存 + 自动清理）；04 7 类已阅边界、大文件与双端同步测试 | `01-prd.md v1.3`、`02-impact-analysis.md v1.2`（`EVID-03`） | 无 |
| `REQ-07,08` / `AC-10`~`12` / `IMP-05,06,07,08` / `RISK-01,06` | 人类消息严禁传 `activeTurnBehavior: "queue"`；运行中零静默打断；确认瞬间二次复核运行态；新建会话统一走工作区句柄 `workspaces.ref(ws).agents.create({ ...options, prompt })` 并严格隔离 Worker 与 Lead 角色标签；最终 Prompt 正文与上下文凭据脱敏并支持弹窗预览；`localStorage` 配额异常透出降级提示且旧 v1 快照零破坏 | `DEC-MRP2001-05` + `CONTRACT-MRP2001-06`（纯逻辑拆分 + 运行态二次复核 + `steer` 异常捕获保 `draft` 降级 + Worker/Lead 构造器隔离 + `sanitizePromptSensitiveText` 与预览 + `writeLocalJson(): boolean`）；04 Mock SDK 单测 + E2E | `01-prd.md v1.3`、`02-impact-analysis.md v1.2`（`EVID-02,06`） | 旧版 daemon (`<0.17.2`) 拒绝人类 `steer` 的精确文案仍以通用异常捕获兜底，不阻塞 |
| `REQ-09` / `AC-13` / `IMP-01,04,05,08` / `RISK-06,07,09` | `multiRepoContracts` 保持 10 项兼容一期测试；`client/`（除 `web.ts`）零 HTML/DOM 泄漏；图标全部命中 Paseo 0.18.1 白名单；写后刷新 `<=300ms`；移除 Phase 1 只读文案 | `DEC-MRP2001-01,04,05` + `CONTRACT-MRP2001-05`（独立具名导出、`WorkspaceSummary.metaFingerprint`、`notifyWorkspace` `urgentRerun`、前端缓存刷新矩阵、实测白名单图标）；04 静态审计 + 宽窄屏 E2E | `01-prd.md v1.3`、`02-impact-analysis.md v1.2`（`EVID-01,06`） | 编码开工前由 `led` 确认前序 WIP 处置或独立 worktree 隔离 |

### 1.1 决策记录（`DEC-MRP2001-01`~`05`）

| DEC ID / 关联项 | 候选方案 | 收益、成本与适用前提 | 兼容/运维/测试影响 | 选择与有证据的理由 | 已接受代价 / 责任人 | 决策权限与记录 |
| --- | --- | --- | --- | --- | --- | --- |
| `DEC-MRP2001-01` / `REQ-01`~`06`, `IMP-01`, `RISK-06` | A. 新增 4 个独立具名 RPC，保持 `multiRepoContracts` 10 项不变，同时向 `RepoChangesItemSchema` 追加 6 个可选字段、向 `WorkspaceSummarySchema` 追加可选 `metaFingerprint?: string`；B. 直接扩充 `multiRepoContracts` 为 14 项并另开 `getRepoMeta` RPC | A 零破坏既有 `tests/schema.test.ts:253,290` 契约锁定，复用单次 `getRepoChanges` 携带 `canAmend`/`worktreeHashes`，且借 `WorkspaceSummary.metaFingerprint` 零新增订阅通道即闭环跨端元数据刷新；B 会打破一期测试且增加每仓额外 RPC | 旧消费方忽略可选新字段，完全向后兼容；新消费方在缺失可选字段时按保守默认值降级（`canAmend=false`、`worktreeHashes={}`） | **选 A**（沿用 `resolveGitProjectsRpc` 与 MRW-001 独立具名导出先例，依据 `EVID-MRP2001-01`） | `getRepoChanges` 单仓快照增加少量轻量计算（有 upstream 且 `unpushedVsUpstream === 0` 时短路跳过，否则跑 `git branch -r --contains HEAD`）；`fe` 落实 | `led` 已拍板锁定（2026-11-30） |
| `DEC-MRP2001-02` / `REQ-06`, `IMP-03,04`, `RISK-05` | A. 组合 `worktreeHash = sha256("v1\0"+headOid+"\0"+wtKind+"\0"+wtMode+"\0"+wtHash).slice(0,16)`，**所有常规文件统一使用 Node `fs.createReadStream` 流式 SHA-256 计算内容哈希**（64KB 恒定内存，不设 `>10MB` `size:mtimeMs` 降级分支），叶子 symlink 经 `resolveSafeLeafInWorktree` + `readlink`，写操作后在 `withWorkspaceLock` 下回收无改动 key；B. 对 `git diff` 文本直接哈希或大文件回退 `size:mtimeMs` | A 经 `EVID-MRP2001-03` 实跑 7/7 边界全过，仅 Stage/Unstage 0 误失效且任意大小常规文件改动 0 漏失效，100% 对齐 PRD `GOAL-MRP2001-02`；B 在 Untracked/Renamed Stage 必误失效或大文件同尺寸同 mtime 漏报 | 直接复用于 `MultiRepoMeta.reviewedHashes`（`shared/schema.ts:80` 既有字段），历史工作区默认 `{}` 无需迁移 | **选 A**（实跑证据 `EVID-MRP2001-03` + CR R1 `P1-07` 收口） | 超百 MB 巨型文件首次计算流式 SHA-256 存在短暂顺序磁盘读耗时（内存恒定 ~64KB 不溢出）；`fe` 落实 | `led` 已拍板锁定（2026-11-30） |
| `DEC-MRP2001-03` / `REQ-01`~`04`, `IMP-02,03`, `RISK-02,03,04,08,09` | A. `git-exec.ts` 新增 `runGitWithStdin`、`withRepoLock(repoRoot)` 与统一 `sanitizeGitErrorMessage`；独立拆分 `server/git-actions.ts`；新增 `resolveSafeLeafInWorktree`（仅校父目录 `realpath` + `lstat` 拒目录）、仓锁内精确匹配单一条目且所有单文件 Git 命令全局启用 `--literal-pathspecs`；Hunk 动作先判文件资格/完整可见性（双路径纯 rename、纯 chmod、二进制、512KB 字节截断、行数截断 → `BINARY_OR_TRUNCATED`）再校 `expectedDiffHash`/`hunkIndex`（→ `HUNK_STALE`）并原始 `Buffer` 切分 + `--check`；Push 禁止无参数 `git push`，显式校验非 mirror 单一目标远端/分支执行 `git push [--set-upstream] -- <remote> refs/heads/<cur>:refs/heads/<target>`；严格 `canAmend` 判定（异常 fail-closed 为 `false`）；B. 客户端重建 patch + 无参数 `git push` | A 彻底规避 `diff-parser` 丢弃 CRLF/`\ No newline`、通配符/目录误伤多文件、叶子 symlink 误拒、mirror/多 refspec 越界推送与 Hunk 错误码颠倒，独立模块缩小与 WIP 6 热点文件冲突面；B 存在多重高危漏洞 | 服务端单次操作保持毫秒级开销，换取 100% 字节保真、单文件精确边界与单分支快进安全；新增模块易于独立单测 | **选 A**（依据 `EVID-MRP2001-04`, `05`, `06` + CR R1 `P1-01/02/05/06` 收口） | 极端长耗时外部终端占用 `.git/index.lock` 仍需提示用户稍后重试（严禁插件删锁）；未 fetch 时 `branch -r --contains` 依赖本地跟踪引用；`fe` 落实 | `led` 已拍板锁定（2026-11-30） |
| `DEC-MRP2001-04` / `REQ-09`, `IMP-04,05`, `RISK-05,07` | A. `WorkspaceSummarySchema` 追加可选 `metaFingerprint?: string`（基于 `repos[].baseBranch` 与排序后 `reviewedHashes` 的 SHA-256 前 16 位）；`setBaseBranch` 与 `setFileReviewed` 双写完成后均调用 `MultiRepoWatcherRegistry.notifyWorkspace(workspaceId)` 经 `urgentRerun` 绕过 350ms 在 `<300ms` 内向全部订阅端推送最新 summary；前端 `MultiRepoChangesPanel` 订阅回调同步比对 `prev.metaFingerprint !== next.metaFingerprint` 立即失效 `MULTI_REPO_WORKSPACES_QUERY_KEY`；B. 依赖 `fs.watch` 350ms 防抖或仅在发起端乐观刷新 | A 彻底闭环 `QA-06` 跨客户端一致性与 `NFR-MRP2001-01`（`<300ms`），仓集合与 Git 状态不变时第二客户端无需任何本地操作即可刷新已阅与 Base 徽标，也不牵连无关兄弟仓重复 IO；B 会导致远端客户端永久保留旧徽标 | 向后兼容扩展 `WorkspaceSummary` 可选字段，旧客户端自动忽略 | **选 A**（依据 `git-watcher.ts:197-235`、`MultiRepoChangesPanel.tsx:652-664` + CR R1 `P1-04` 收口） | 前端需维护 `prevMetaFingerprintRef` 与显式操作→QueryKey 失效矩阵；`fe` 落实 | `led` 已拍板锁定（2026-11-30） |
| `DEC-MRP2001-05` / `REQ-05,07,08,09`, `IMP-05,06,07`, `RISK-01,06,09` | A. 拆分纯逻辑 `review-comments-model.ts` 与 3 个独立弹窗组件（`ConfirmDiscardModal` / `BatchCommitModal` / `FixCommentsModal`），复用 `BranchPicker(mode="base")` 与 `sidebar-model.ts`；新建会话统一调用 `paseo.workspaces.ref(workspaceRef).agents.create({ ...options, prompt })` 并严格区分 Worker（`buildRepoSessionCreateOptions`）与 Lead（`buildWorkspaceRootSessionCreateOptions`，禁写子仓标签）；统一 Prompt 出口执行 `sanitizePromptSensitiveText` 并在确认弹窗提供可展开预览；`client/web.ts:57-68` `writeLocalJson` 向后兼容返回 `boolean` 供 `ui-store.ts` 感知配额失败置 `storageDegraded`；确认瞬间二次复核运行态且严禁传 `"queue"`；B. 全堆进主面板或直接调顶层 `agents.create` | A 控制主面板体积、严格匹配 `@getpaseo/client@0.18.1` 公开类型（`index.d.ts:115-117,192-220`）、避免根会话被误归子仓、阻断 Prompt 凭据明文外泄并真实暴露 Web 存储配额异常；B 存在 SDK 契约错位、角色混淆与静默丢稿风险 | 零修改 `BranchPicker` / `sidebar-model` 既有签名；`writeLocalJson(): boolean` 对忽略返回值的既有调用方零破坏；旧 `ui-store` v1 快照向后兼容 | **选 A**（依据 `EVID-MRP2001-02`, `06` + CR R1 `P1-03/08/09` 收口） | 仅本机设备保存批注草稿，不跨设备云同步（01 PRD 已确认为非目标）；`fe` 落实 | `led` 已拍板锁定（2026-11-30） |

---

## 2. 架构视图

### 2.1 系统上下文

视角：本机多仓工作区插件 `paseo-multi-repo` 与开发者、Paseo 0.18.1 宿主、本地 Git 工作树及远端 Git 仓库的边界（单机单 Host，无外部业务微服务）。

```mermaid
flowchart LR
    DEV["开发者 (Paseo Web / Electron / Mobile Client)"] -->|"审阅 Diff · Git 写操作 · 标已阅 · Fix comments"| PLUGIN["paseo-multi-repo 插件 (Client UI + Plugin Server)"]
    PLUGIN -->|"Paseo Client/Server SDK 0.18.1 (RPC / Subscription / agents / workspaces)"| HOST["Paseo Daemon 与宿主运行时 (v0.18.1)"]
    PLUGIN -->|"git CLI 子进程与 worktree 文件读写 (受控路径边界)"| GIT["受管多仓本地 Git Worktrees 与 .multi-repo.json"]
    GIT -->|"git push (复用宿主凭据，禁 --force)"| REMOTE["远端 Git 仓库 (origin / bare remote)"]
    HOST -->|"agent.open.before 注入角色边界与派修 Prompt"| AGENT["受派修复 Agent (子仓 Worker / 聚合 Lead)"]
```

### 2.2 容器视图

本插件运行在两个逻辑容器中：运行于 Paseo 渲染端的 **Client 插件容器**（React Native / Web 组件 + React Query + 设备 `localStorage`）与运行于 Paseo Daemon 进程内的 **Plugin Server 容器**（Node.js + Zod RPC + Git 子进程 + `FSWatcher`）。

```mermaid
flowchart LR
    DEV["开发者"] --> CLIENT["Client 插件容器 (React Native / Web)\nMultiRepoChangesPanel · DiffViewer · Modals\nReact Query Cache + ui-store"]

    subgraph PASEO["Paseo Host 进程边界"]
        CLIENT -->|"Paseo Plugin RPC (Zod) + watchSummary Subscription"| SERVER["Plugin Server 容器 (Node.js / TypeScript)\nindex.server.ts · git-actions · git-engine\ngit-exec · provisioner · git-watcher"]
        CLIENT -->|"paseo.agents.ref(id).send / workspaces.ref(ws).agents.create (禁 queue)"| DAEMON["Paseo Daemon Agent & Workspace 服务"]
        SERVER -->|"paseo.workspaces.get / setMetadata"| DAEMON
    end

    CLIENT -->|"readLocalJson / writeLocalJson"| LS[("设备 localStorage\npaseo-multi-repo.ui-state.v1")]
    SERVER -->|"spawn / execFile git (受 repoLock 保护)"| WT[("受管多仓 Worktrees\n与 rootDir/.multi-repo.json")]
    WT -->|"git push (无 --force)"| REMOTE["远端 Git 仓库"]
```

### 2.3 组件视图（本次核心改造容器：`paseo-multi-repo`）

必要性：Phase 2 新增 4 个写 RPC、独立写操作引擎、实时推送通道与 4 个前端子模块，须明确调用方向、复用边界与隔离接缝。

```mermaid
flowchart LR
    subgraph CLIENT_C["Client 模块 (client/)"]
        PANEL["MultiRepoChangesPanel.tsx\n主布局 · 操作调度 · 缓存刷新矩阵"]
        DIFF["DiffViewer.tsx + diff-model.ts\nHunk 写按钮 · 行级内联批注"]
        RCM["changes/review-comments-model.ts (新增)\n上下文截取 · 路由推导 · Prompt 脱敏与构造"]
        MODALS["ConfirmDiscardModal / BatchCommitModal\nFixCommentsModal (含 Prompt 预览)"]
        STORE["store/ui-store.ts + client/web.ts\nreviewCommentsByWorkspace · writeLocalJson(): boolean"]
        REUSE["复用只回归模块\nBranchPicker(mode=base)\nsidebar-model.ts"]
    end

    subgraph SHARED_C["Shared 契约 (shared/，零宿主依赖)"]
        SCHEMA["schema.ts (扩展)\n写操作/已阅/切Base/canAmend/worktreeHashes/metaFingerprint"]
        RPC["rpc.ts (扩展)\n保 10 项基线 + 4 个独立具名 RPC"]
    end

    subgraph SERVER_C["Server 模块 (server/ + index.server.ts)"]
        ENTRY["index.server.ts\n注册 4 个新 RPC 并触发 notifyWorkspace"]
        ACTIONS["git-actions.ts (新增)\n单条目写操作(--literal-pathspecs) · 非mirror显式Push\nHunk资格前置+原始切分 · 流式worktreeHash · canAmend"]
        ENGINE["git-engine.ts\ncollectRepoSnapshot · resolveSafeLeafInWorktree\n严格分支 resolveOptionalBaseRef"]
        EXEC["git-exec.ts\nrunGitWithStdin · withRepoLock · sanitizeGitErrorMessage"]
        PROV["provisioner.ts\nwithWorkspaceLock 双写 baseBranch / reviewedHashes / prune"]
        WATCH["git-watcher.ts\nMultiRepoWatcherRegistry.notifyWorkspace (urgentRerun)"]
    end

    PANEL --> DIFF
    PANEL --> RCM
    PANEL --> MODALS
    PANEL --> STORE
    PANEL --> REUSE
    MODALS --> RCM
    MODALS --> REUSE
    PANEL --> RPC
    RPC --> SCHEMA
    RPC --> ENTRY
    ENTRY --> ACTIONS
    ENTRY --> PROV
    ENTRY --> WATCH
    ACTIONS --> EXEC
    ACTIONS --> ENGINE
    ACTIONS --> PROV
    ENGINE --> ACTIONS
    ENGINE --> EXEC
    PROV --> WATCH
```

### 2.4 服务职责与最小修改边界

| 模块 / 角色 | 性质 | 入口与职责 / 权威数据归属 | 精确文件与必要变化 | 不承担的相邻职责 / 复用机制 | IMP / DEC / 验收入口 |
| --- | --- | --- | --- | --- | --- |
| `shared/` 契约层 | 直接修改 | Client/Server 唯一静态类型与运行时 Zod 权威 | `shared/schema.ts`（末尾追加 Phase 2 Schema，`RepoChangesItemSchema` 追加 6 个可选字段，`WorkspaceSummarySchema` 追加可选 `metaFingerprint?: string`）；`shared/rpc.ts`（独立具名导出 `gitActionRpc`、`batchCommitRpc`、`setBaseBranchRpc`、`setFileReviewedRpc`） | **严禁改动 `multiRepoContracts`（保持 10 项）**；严禁引入 `node:*`/`react`/`../server`/`../client` | `IMP-01` / `DEC-01` / `tests/schema.test.ts` |
| `server/git-exec.ts` | 直接修改 | 底层 Git 进程执行、仓级串行锁与统一错误脱敏 | 新增 `runGitWithStdin`、`withRepoLock(repoRoot, fn)`、`sanitizeGitErrorMessage(raw)` 并在 `runGit`/`runGitBounded`/`runGitWithStdin` 统一脱敏 | 不承载业务逻辑；保持 `runGit`/`runGitBounded`/`isPathInside` 原签名 | `IMP-02` / `DEC-03` / 临时 Git 仓单测 |
| `server/git-actions.ts` | 新增文件 | 全部单仓 Git 写操作、跨仓批量提交、单条目精确匹配与 `--literal-pathspecs`、非 mirror 显式单分支 Push、Hunk 资格前置判定与原始字节切分、全文件流式 `worktreeHash`、`canAmend` 判定 | 新建 `server/git-actions.ts`（拆分自 `git-engine.ts` 以降低与 WIP 冲突） | 不负责元数据锁持久化（委托 `provisioner.ts`）；不直接操作 `FSWatcher` | `IMP-03` / `DEC-02,03` / 临时 Git 仓集成测试 |
| `server/git-engine.ts` | 直接修改 | 只读快照采集、严格基准分支解析、安全路径校验与 Diff 查询 | `collectRepoSnapshot` 集成 `canAmend`/`amendDisabledReason`/`hasHead`/`detachedHead`/`lastCommitMessage`/`worktreeHashes`；`getWorkspaceSummary` 计算可选 `metaFingerprint`；导出 `resolveSafeFileInWorktree` 与新增 `resolveSafeLeafInWorktree`；**收紧 `resolveOptionalBaseRef`（`L282-296`）去掉裸名回退，仅解析严格分支引用**；`getFileDiff` 启用 `--literal-pathspecs -c diff.noprefix=false --no-ext-diff` | 不承载 Git 写逻辑；不改 `diff-parser.ts` 既有一期渲染语义 | `IMP-03` / `DEC-01,02,03` / `tests/git-engine.test.ts` + 新增单测 |
| `server/provisioner.ts` | 直接修改 | 多仓元数据权威持久化（`workspace.metadata.multiRepo` + `.multi-repo.json` 双写与补偿） | 复用 `withWorkspaceLock` 与双写回滚新增 `setRepoBaseBranch`、`setFileReviewed`、`pruneRepoReviewedHashes` | 不执行 worktree checkout/rebase；不改既有 `create/attach/detach/archive` 契约 | `IMP-04` / `DEC-01,02` / 临时工作区单测 |
| `server/git-watcher.ts` & `index.server.ts` | 直接修改 | 服务端 RPC 接线与主动实时广播 | `git-watcher.ts` 增加按 `workspaceId` 索引订阅的 `notifyWorkspace(workspaceId)` 及 `urgentRerun`，`computeSummarySignature` 纳入 `metaFingerprint`；`index.server.ts` 注册 4 个新 RPC 并在全部写操作（含 `setBaseBranch` / `setFileReviewed`）后统一调用 `watcherRegistry.notifyWorkspace` | 不引入客户端轮询；`WorkspaceSummary` 仅向后兼容追加可选 `metaFingerprint` | `IMP-04` / `DEC-04` / `tests/git-watcher.test.ts` + 延迟实测 |
| `client/changes/*`、`client/store/ui-store.ts` & `client/web.ts` | 直接修改 + 新增文件 | Changes 树写操作、提交区、批量提交、切 Base、已阅态、跨端 `metaFingerprint` 订阅失效、行级批注、Fix comments 路由/脱敏/预览弹窗、本地草稿与 Web 配额错误透出 | 修改 `MultiRepoChangesPanel.tsx`（移除 `L1329` Phase 1 只读文案、订阅检测 `metaFingerprint` 失效 `MULTI_REPO_WORKSPACES_QUERY_KEY`）、`DiffViewer.tsx`、`diff-model.ts`、`ui-store.ts`、`client/web.ts`（`writeLocalJson` 向后兼容返回 `boolean`）；新增 `review-comments-model.ts`、`ConfirmDiscardModal.tsx`、`BatchCommitModal.tsx`、`FixCommentsModal.tsx` | 严禁 HTML/DOM（`client/web.ts` 除外，纯 RN 组件 + `theme.colors.*`）；零破坏 `BranchPicker` 与 `sidebar-model`；新增图标必过 `tests/client-icons.test.ts` | `IMP-05,06` / `DEC-04,05` / 单测 + 宽窄屏真浏览器 E2E |
| `BranchPicker.tsx`、`sidebar-model.ts`、`MultiRepoSidebar.tsx`、`agent-bridge.ts`、`index.client.tsx` | 只回归 | 供 Phase 2 直接复用（分支选取、Agent 归属路由、新建会话选项构建、`agent.open.before` 角色防护） | 不修改生产源码（仅验证复用兼容与全量回归） | 保持一期 + `MSG-001` + `MRW-001` 零回退 | `IMP-07,08` / `DEC-05` / 全量 `npm test` + E2E |

---

## 3. 运行时、失败与补偿

### 3.1 时序图 1：Hunk 写操作（Stage / Unstage / Discard）+ 防过期 + 即时刷新

覆盖 `REQ-MRP2001-01`, `02`, `09`、`DEC-MRP2001-03`, `04` 与 `CONTRACT-MRP2001-01`。Discard 在发起 RPC 前先经 `ConfirmDiscardModal` 二次确认。

```mermaid
sequenceDiagram
    autonumber
    actor U as 开发者
    participant UI as MultiRepoChangesPanel / DiffViewer
    participant RPC as index.server.ts (gitActionRpc)
    participant ACT as server/git-actions.ts
    participant LOCK as withRepoLock + runGitWithStdin
    participant PROV as provisioner.ts (pruneReviewedHashes)
    participant WATCH as MultiRepoWatcherRegistry

    U->>UI: 点击 Hunk Stage / Unstage / Discard
    opt action == discardHunk
        UI-->>U: 打开 ConfirmDiscardModal（明确仓名/文件/Hunk，默认焦点不在危险确认）
        U->>UI: 点击「确认还原」
    end
    UI->>UI: 禁用当前仓操作按钮（防连点）
    UI->>RPC: multi_repo.git_action({ workspaceId, repoId, action, path, hunkIndex, expectedDiffHash })
    RPC->>ACT: executeGitAction(...)
    ACT->>ACT: 校验 workspace/repo 归属 + resolveSafeLeafInWorktree（拒目录与越界祖先）
    ACT->>LOCK: withRepoLock(repo.repoRoot) 排队进入
    LOCK->>LOCK: 读完整 git status --porcelain=v1 -z -uall，核对 path 精确命中目标作用域单一条目
    LOCK->>LOCK: 第一步：前置判资格（双路径纯 rename / 纯 chmod / 二进制 / 512KB 字节截断 / 行数截断）
    alt 不满足 Hunk 资格或被截断
        ACT-->>RPC: 优先返回 { ok: false, code: "BINARY_OR_TRUNCATED", message }
        RPC-->>UI: 返回 BINARY_OR_TRUNCATED（零写入）
    else 资格通过，执行第二步新鲜度与索引校验
        LOCK->>LOCK: git --literal-pathspecs -c diff.noprefix=false diff --no-ext-diff -M [--cached] -- path（原始 Buffer）
        LOCK->>ACT: 计算原始 diffHash 并与 expectedDiffHash 比对，切分 hunks 校 hunkIndex
        alt diffHash 失配或 hunkIndex 越界
            ACT-->>RPC: 返回 { ok: false, code: "HUNK_STALE", message }
            RPC-->>UI: 返回 HUNK_STALE
            UI->>UI: 提示“文件内容已更新，已自动刷新 Diff”并 invalidate fileDiff + repoChanges
        else 校验通过
            ACT->>ACT: 按原始字节切分 fileHeader + 第 hunkIndex 个 Hunk（保留 CRLF 与 noeol）
            ACT->>LOCK: runGitWithStdin("apply --check [flags]", patchBuf)
            alt --check 失败
                ACT-->>RPC: 返回 { ok: false, code: "HUNK_STALE", message }
            else --check 通过
                ACT->>LOCK: runGitWithStdin("apply [flags]", patchBuf)
                opt action == discardHunk
                    ACT->>PROV: withWorkspaceLock 清理已无工作区改动文件的 reviewedHashes key
                end
                ACT-->>RPC: 返回 { ok: true, action, repoId }
                RPC->>WATCH: watcherRegistry.notifyWorkspace(workspaceId)（urgentRerun 绕过 350ms）
                WATCH-->>UI: watchSummarySubscription 推送新 WorkspaceSummary（<300ms）
                RPC-->>UI: 返回成功结果
                UI->>UI: 按刷新矩阵 invalidate 当前 repoChanges 与 fileDiff
            end
        end
    end
    UI->>UI: 解除按钮禁用态
```

### 3.2 时序图 2：文件已阅双写 + Commit / BatchCommit 自动回收

覆盖 `REQ-MRP2001-03`, `04`, `06`、`DEC-MRP2001-02`, `04` 与 `CONTRACT-MRP2001-01`, `02`, `04`, `05`。

```mermaid
sequenceDiagram
    autonumber
    actor U as 开发者
    participant UI as MultiRepoChangesPanel
    participant RPC as index.server.ts
    participant ACT as server/git-actions.ts
    participant PROV as server/provisioner.ts
    participant META as Paseo Workspace Metadata + .multi-repo.json
    participant WATCH as MultiRepoWatcherRegistry

    Note over U,META: 场景 A：用户切换文件「已阅」
    U->>UI: 点击文件行或 Diff 头「已阅」开关
    UI->>RPC: multi_repo.set_file_reviewed({ workspaceId, repoId, path, reviewed: true })
    RPC->>PROV: setFileReviewed(...)
    PROV->>PROV: withWorkspaceLock(workspaceId)
    PROV->>ACT: resolveSafeLeafInWorktree 校验存在工作区变更并计算组合 worktreeHash（全常规文件流式 SHA-256；叶子 symlink 读 readlink）
    PROV->>META: setMetadata(更新 reviewedHashes["repoId:path"] = hash)
    PROV->>META: writeMetaMirrorFile(.multi-repo.json)
    alt 镜像文件写失败
        PROV->>META: 补偿回滚 metadata 至旧 reviewedHashes 并抛错
    end
    PROV-->>RPC: 返回 { workspaceId, repoId, path, reviewed: true, worktreeHash, reviewedHashes }
    RPC->>WATCH: watcherRegistry.notifyWorkspace(workspaceId)（经 urgentRerun 在 <300ms 内推送含最新 metaFingerprint 的 WorkspaceSummary）
    WATCH-->>UI: 发起端与远端订阅客户端检测 prev.metaFingerprint !== next.metaFingerprint，立即 invalidate MULTI_REPO_WORKSPACES_QUERY_KEY
    RPC-->>UI: 返回成功与最新 reviewedHashes
    UI->>UI: 发起端同步回写/invalidate MULTI_REPO_WORKSPACES_QUERY_KEY（自 RPC 返回至 UI 更新 <=300ms）

    Note over U,META: 场景 B：单仓 Commit（或 BatchCommit / Discard）自动回收已无改动文件
    U->>UI: 提交单仓 Commit（或 BatchCommit）
    UI->>RPC: multi_repo.git_action(commit) / multi_repo.batch_commit
    RPC->>ACT: withRepoLock(repoRoot) 执行 git commit
    ACT->>ACT: 扫描该仓剩余工作区变更文件集合 activePaths
    ACT->>PROV: pruneRepoReviewedHashes(workspaceId, repoId, activePaths)
    PROV->>PROV: withWorkspaceLock(workspaceId) 删除不在 activePaths 中的 "${repoId}:*" key
    PROV->>META: 双写 setMetadata + .multi-repo.json（回收失败仅记录告警不回滚已成功 Commit）
    RPC->>WATCH: notifyWorkspace(workspaceId)
    RPC-->>UI: 返回 commit SHA（及可选 push 分步结果）
    UI->>UI: 刷新 summary、repoChanges、fileDiff 及 MULTI_REPO_WORKSPACES_QUERY_KEY
```

### 3.3 时序图 3：Fix comments 路由解析 + 运行态二次复核 + Paseo 0.18.1 SDK 投递

覆盖 `REQ-MRP2001-07`, `08`、`DEC-MRP2001-05`、`RISK-MRP2001-01` 与 `CONTRACT-MRP2001-06`。

```mermaid
sequenceDiagram
    autonumber
    actor U as 开发者
    participant UI as MultiRepoChangesPanel
    participant MOD as FixCommentsModal + review-comments-model
    participant STORE as ui-store (reviewCommentsByWorkspace)
    participant SDK as Paseo 0.18.1 Client SDK (usePaseo)
    participant BRIDGE as server/agent-bridge.ts (agent.open.before)

    U->>UI: 在 Diff 行写完批注并点击「Fix comments (N)」
    UI->>MOD: 打开确认弹窗，传入 draft 批注、meta.repos、当前工作区 agents 快照
    MOD->>MOD: 按 repoId 分组；复用 sidebar-model (matchAgentRepoAlias / partitionMultiRepoAgents) 推导默认目标
    Note over MOD: 优先级：1.子仓最近会话 -> 2.聚合 Lead 会话 -> 3.新建子仓会话
    MOD-->>U: 展示每组批注条数、目标会话、实时运行态、投递模式（绝无 queue）及可展开的脱敏后最终 Prompt 预览

    alt 用户点击取消
        U->>MOD: 取消
        MOD-->>UI: 关闭弹窗（零 SDK 调用，draft 原样保留）
    else 用户点击「确认发送」
        U->>MOD: 确认发送（可覆盖任意组的目标会话或投递方式）
        loop 逐仓独立投递（一仓失败不影响其他仓）
            MOD->>MOD: 经唯一出口 buildFixCommentsPrompt 执行 sanitizePromptSensitiveText 脱敏正文与上下文
            MOD->>MOD: 二次实时复核目标 Agent 最新状态 (running / initializing / backgroundWork.count > 0)
            alt 弹窗展示 idle，但确认瞬间目标已变为运行中/忙碌
                MOD-->>U: 阻断该仓发送，标记“目标会话刚转为运行中，请选择 steer / interrupt / 新建会话”并保持 draft
            else 动作 = 新建子仓 Worker 会话
                MOD->>MOD: 复用 buildRepoSessionCreateOptions（带 multiRepoRole="service-worker" + 子仓 labels/metadata）
                MOD->>SDK: paseo.workspaces.ref(workspaceRef).agents.create({ config, title, metadata, labels, prompt })
                SDK->>BRIDGE: 触发 agent.open.before（校验 Worker 角色与子仓写边界）
                SDK-->>MOD: 返回 PaseoAgentHandle，读取 handle.id
                MOD->>STORE: 仅将该仓批注标为 sent 并记录 sentToAgentId = handle.id
            else 动作 = 新建聚合 Lead 会话
                MOD->>MOD: 复用 buildWorkspaceRootSessionCreateOptions（严禁写 service-worker 或任何子仓 repo-alias 标签）
                MOD->>SDK: paseo.workspaces.ref(workspaceRef).agents.create({ config, title, prompt })
                SDK-->>MOD: 返回 PaseoAgentHandle，读取 handle.id
                MOD->>STORE: 仅将该仓批注标为 sent 并记录 sentToAgentId = handle.id
            else 动作 = 向已有会话发送（idle 直发 / running 选 steer 或 interrupt）
                Note over MOD,SDK: 严禁对人类消息传 activeTurnBehavior: "queue"
                alt idle 直发
                    MOD->>SDK: paseo.agents.ref(agentId).send(prompt)
                else running 选 steer 或 interrupt
                    MOD->>SDK: paseo.agents.ref(agentId).send(prompt, { activeTurnBehavior: "steer" | "interrupt" })
                end
                alt 发送成功
                    SDK-->>MOD: resolve
                    MOD->>STORE: 将该仓批注标为 sent 并记录 sentToAgentId
                else steer 被旧宿主拒绝或任意异常
                    SDK--xMOD: reject(err)
                    MOD-->>U: 保留该仓批注为 draft，展示错误并高亮提供「改用新建子仓会话」与「强制打断 (interrupt)」降级按钮
                end
            end
        end
    end
```

### 3.4 本地事务、并发锁与异常恢复边界

| DEC / RISK | 原子/锁保护范围 | 事务外不可逆副作用 | 结果未知或部分失败处置 | 重试与幂等语义 | 崩溃/告警与人工兜底 |
| --- | --- | --- | --- | --- | --- |
| `DEC-03` / `RISK-02,03` | `withRepoLock(repoRoot)` 串行化插件内同仓 Git 写操作；`git apply --check` 先验后写 | `discardFile` / `discardHunk` 覆盖工作区或 `fs.unlink` Untracked 文件（不可逆） | 外部进程持有 `.git/index.lock` 时返回 `GIT_LOCKED`；`--check` 失败返回 `HUNK_STALE` 且零落盘 | `stageFile`/`unstageFile` 幂等；`discard`/`commit` 非幂等，前端执行中禁按钮防连点 | 严禁自动删 `.git/index.lock`；展示脱敏 stderr 引导终端处理 |
| `DEC-01,03` / `RISK-04` | 单仓 `commit` 仅提交已 Staged 变更；`Commit & Push` 分步执行；`BatchCommit` 逐仓顺序执行 | `git commit` 已写本地对象库；`git push` 已推送远端引用 | `Commit & Push` 中 Commit 成功而 Push 失败返回 `{ ok: false, code: "PUSH_REJECTED" \| "GIT_ERROR", commit: { ok: true, sha }, push: { ok: false, error, code } }`；`BatchCommit` 逐仓返回独立结果，绝不回滚已成功仓 | 前端收到 `commit.ok === true && push.ok === false` 后清空 Commit 输入框并允许单独点「Push」重试；`BatchCommit` 保留失败仓勾选供重试 | `non-fast-forward` 提示先到终端 `pull/rebase`，绝不自动 `--force` |
| `DEC-02` / `RISK-05` | `withWorkspaceLock(workspaceId)` 串行化 `setBaseBranch`、`setFileReviewed`、`pruneRepoReviewedHashes` 的 `setMetadata` + `.multi-repo.json` 双写 | 镜像写失败时执行 `setMetadata` 补偿回滚至旧快照 | Commit/Discard 已成功但 `pruneRepoReviewedHashes` 失败时：仅 `console.warn` 告警不回滚已成功 Git 操作，残余旧 key 在下次刷新或重标时自然被覆盖/清理 | `setBaseBranch` 相同值幂等；`setFileReviewed` 幂等覆盖或删除 | 补偿回滚失败记录明确错误，客户端下次打开可从有效快照恢复 |
| `DEC-05` / `RISK-01` | Fix comments 逐仓独立发送，单仓成功才把该仓批注转 `sent` | 已投递给 Agent 的消息无法从远端撤回 | 网络中断/超时后目标会话状态未知时：批注保留 `draft` 并在弹窗提示「请核对目标会话聊天记录后决定是否重发」，防盲目重复派修 | 发送期间锁定目标仓按钮；失败仓允许改选目标或降级方式重发 | `localStorage` 溢出降级内存态并顶部提示用户清理旧已发批注 |

---

## 4. 接口、DTO 与事件契约

### 4.1 契约清单

| CONTRACT ID / REQ/IMP | 提供方 / 消费方 | 协议 / 注册名 | 版本与兼容语义 | 权威定义位置 | 安全校验与脱敏 | DEC / 关联验证 |
| --- | --- | --- | --- | --- | --- | --- |
| `CONTRACT-MRP2001-01` / `REQ-01,02,03` / `IMP-01,02,03` | Plugin Server (`git-actions.ts`) / Client (`MultiRepoChangesPanel`, `DiffViewer`) | Paseo RPC `multi_repo.git_action`（独立导出 `gitActionRpc`） | 新增 v1，不修改 `multiRepoContracts` 10 项基线 | `shared/schema.ts` + `shared/rpc.ts` | `verifyWorkspaceOwnership` + `resolveSafeLeafInWorktree` + 仓锁单条目精确校验 + 全局 `--literal-pathspecs` + 非 mirror 显式单分支 Push + `canAmend` 二次校验 + `sanitizeGitErrorMessage` | `DEC-01,03` / 临时仓单测 + E2E |
| `CONTRACT-MRP2001-02` / `REQ-04` / `IMP-01,03` | Plugin Server (`git-actions.ts`) / Client (`BatchCommitModal`) | Paseo RPC `multi_repo.batch_commit`（独立导出 `batchCommitRpc`） | 新增 v1，逐仓独立执行、部分成功不抛整包异常 | `shared/schema.ts` + `shared/rpc.ts` | 校验 `workspaceId` 与所有 `repoIds` 均属本工作区；`sanitizeGitErrorMessage` | `DEC-01,03` / 双仓 hook 集成测试 + E2E |
| `CONTRACT-MRP2001-03` / `REQ-05` / `IMP-01,04` | Plugin Server (`provisioner.ts`, `git-engine.ts`) / Client (`MultiRepoChangesPanel` + `BranchPicker`) | Paseo RPC `multi_repo.set_base_branch`（独立导出 `setBaseBranchRpc`） | 新增 v1，仅修改 `RepoBinding.baseBranch` 元数据与镜像并广播 `metaFingerprint` | `shared/schema.ts` + `shared/rpc.ts` | `SafeBranchNameSchema` + 严格分支 ref 校验（仅 `refs/heads/${base}^{commit}` → `refs/remotes/${base}^{commit}` → `refs/remotes/origin/${base}^{commit}`，拒绝 tag/裸 SHA）；读端 `resolveOptionalBaseRef` 同步对齐；绝不改工作树 | `DEC-01,04` / 临时仓单测 + E2E |
| `CONTRACT-MRP2001-04` / `REQ-06` / `IMP-01,04` | Plugin Server (`provisioner.ts` + `git-actions.ts`) / Client (`MultiRepoChangesPanel`) | Paseo RPC `multi_repo.set_file_reviewed`（独立导出 `setFileReviewedRpc`） | 新增 v1，双写/删除 `MultiRepoMeta.reviewedHashes["${repoId}:${path}"]` 并经 `notifyWorkspace` 广播 | `shared/schema.ts` + `shared/rpc.ts` | `resolveSafeLeafInWorktree`；仅允许对存在工作区改动的文件写已阅；全常规文件流式 SHA-256；`withWorkspaceLock` 串行 | `DEC-01,02,04` / 7 类已阅边界、大文件与跨端测试 + E2E |
| `CONTRACT-MRP2001-05` / `REQ-03,06,09` / `IMP-01,03,04,05` | Plugin Server (`git-engine.ts`, `git-watcher.ts`) / Client (`MultiRepoChangesPanel`, `MultiRepoSidebar`) | 扩展既有 `multi_repo.get_repo_changes`（`RepoChangesItemSchema` 可选字段）与 `WorkspaceSummarySchema`（可选 `metaFingerprint`）+ `notifyWorkspace` + 客户端缓存刷新矩阵 | 向后兼容扩展（全部新增字段 `.optional()`） | `shared/schema.ts` + `server/git-watcher.ts` | `canAmend` 异常 fail-closed 为 `false`；`lastCommitMessage` 仅 `canAmend=true` 时提供；`metaFingerprint` 仅含 `repoId:baseBranch` 与已阅哈希摘要，不含代码全文 | `DEC-01,02,04` / 8 状态单测 + 双端同步与延迟实测 |
| `CONTRACT-MRP2001-06` / `REQ-07,08` / `IMP-05,06,07` | Client 本地存储 (`ui-store.ts`, `client/web.ts`) + `review-comments-model.ts` → Paseo 0.18.1 Client SDK | `localStorage` (`paseo-multi-repo.ui-state.v1`) + `paseo.agents.ref(id).send` / `paseo.workspaces.ref(ws).agents.create` | 向后兼容扩展 `UiStoreState`（缺失回退 `{}`）与 `writeLocalJson(): boolean`；严禁传 `"queue"` 或 `initialPrompt` | `client/store/ui-store.ts` + `client/web.ts` + `client/changes/review-comments-model.ts` | 禁传 `"queue"`；确认前二次复核运行态；严格隔离 Worker 与 Lead 构造器；最终 Prompt 统一经 `sanitizePromptSensitiveText` 脱敏并在弹窗预览 | `DEC-05` / Mock SDK 单测 + 配额注入单测 + E2E |

---

### 4.2 共享错误码枚举与路径安全校验（`shared/schema.ts`）

```ts
/** Phase 2 统一受控业务错误码枚举（用于前端精确分支处置，而非脆弱字符串匹配）。 */
export const GitActionErrorCodeSchema = z.enum([
  "WORKSPACE_NOT_FOUND",     // 工作区不存在或非受管多仓工作区
  "REPO_NOT_FOUND",          // repoId 不属于该多仓工作区
  "INVALID_PATH",            // 路径为空、含 NUL、绝对路径、目录路径、不在变更集单一条目或祖先越界
  "HUNK_STALE",              // diffHash 失配、hunkIndex 越界或 git apply --check 失败
  "BINARY_OR_TRUNCATED",     // 二进制文件、字节截断(>512KB)/行数截断(>maxLines)大文件，或纯 rename/纯 chmod 无内容 Hunk
  "NOTHING_TO_COMMIT",       // 暂存区无改动（非 amend 空提交）或提交说明空白
  "AMEND_FORBIDDEN",         // 无 HEAD、detached HEAD、HEAD 已推送至 upstream 或已存在于任意远端分支
  "PUSH_CONFIG_UNSUPPORTED", // detached HEAD、remote.<r>.mirror=true 或无法唯一解析受支持的目标远端/分支配置
  "PUSH_REJECTED",           // non-fast-forward 或远端拒绝推送（严禁自动 --force）
  "NO_UPSTREAM",             // 仓库未配置任何可用远端（git remote 为空）
  "BRANCH_NOT_FOUND",        // 切换 baseBranch 时无法解析为真实本地/远端分支（拒绝纯 tag 与裸 SHA）
  "FILE_NOT_CHANGED",        // 尝试对无工作区改动的文件写入 reviewedHashes
  "GIT_LOCKED",              // 外部进程占用 .git/index.lock
  "GIT_TIMEOUT",             // Git 子进程执行超时
  "GIT_ERROR",               // 其余脱敏后的 Git 执行错误（如 pre-commit hook 失败、认证失败）
]);
export type GitActionErrorCode = z.output<typeof GitActionErrorCodeSchema>;

/** 相对工作树路径校验（shared 层无 Node 依赖；服务端叠加 resolveSafeLeafInWorktree 真实路径校验）。 */
export const SafeRelativeRepoPathSchema = z
  .string()
  .min(1, "文件路径不能为空")
  .max(4096, "文件路径过长")
  .refine(
    (v) => !v.includes("\0") && !v.startsWith("/") && !v.startsWith("\\") && !/^[a-zA-Z]:[\\/]/.test(v),
    "必须为仓库内相对路径",
  );

export const CommitMessageSchema = z
  .string()
  .refine((v) => v.trim().length >= 1, "提交说明不能为空")
  .refine((v) => v.length <= 16_384, "提交说明不能超过 16384 字符");
```

- **叶子路径边界与字面 Git 路径规范（`P1-01`，`server/git-engine.ts` + `server/git-actions.ts`）**：
  - **新增 `resolveSafeLeafInWorktree(worktreePath, relPath)`**（与既有读文件用的 `resolveSafeFileInWorktree` 区分，解决后者对存在目标先 `realpath` 导致合法外指叶子符号链接被提前拒绝的缺陷）：
    1. 词法校验：`relPath` 非空、无 `\0`、非绝对路径，且 `resolved = path.resolve(base, relPath)` 严格满足 `isPathInside(base, resolved)`；
    2. **仅校验父目录真路径**：求 `realBase = await fs.realpath(base)` 与 `realParent = await fs.realpath(path.dirname(resolved))`（若父目录因已删除不存在则向上逐级找最近存在的祖先目录），必须满足 `realParent === realBase || isPathInside(realBase, realParent)`，彻底拦截任何穿越工作树的符号链接祖先目录；
    3. **目标自身经 `fs.lstat(resolved)` 检查（不跟随叶子符号链接）**：若目标存在且 `lstat.isDirectory()` 立即抛 `INVALID_PATH` 拒绝目录；若 `lstat.isSymbolicLink()` 则放行返回 `{ absPath: resolved, kind: "symlink" }`（供 `discardFile(untracked)` 仅 `fs.unlink(absPath)` 删链接本身、供 `worktreeHash` 仅 `fs.readlink(absPath)` 读链接目标文本，**绝不调用 `realpath(resolved)` 误拒，亦绝不跟随删除或读取工作树外部目标**）；若为常规文件再校验 `isPathInside(realBase, await fs.realpath(resolved))`。
  - **全局 `--literal-pathspecs` 字面路径与祖先/后代冲突拦截**：经本机 Git 2.48.1 实测确认，将 `["--literal-pathspecs", ...]` 置于 `git` 全局选项位置（子命令之前）并配合 `-- <path>`，可在 `status`/`add`/`restore`/`checkout`/`rm`/`diff`/`ls-tree` 中全部关闭通配符（`*`/`?`/`[`）与 pathspec magic（`:(...)`）解析，既兼容含 `*`/`?`/`[`/`(` 等合法字符的文件名，又彻底杜绝单文件动作误触兄弟文件。同时，在仓锁内执行单文件写操作前除校验单条目精确匹配与非目录外，**还须检查当前索引/status 中是否存在 `path` 的祖先路径或后代路径冲突**；存在目录/文件类型替换引起的祖先/后代冲突会连带改写其他条目时，一律拒绝该单文件写操作（返回 `INVALID_PATH`）且索引原样不动。

- **统一错误脱敏规则（`sanitizeGitErrorMessage(raw)`，`server/git-exec.ts`）**：
  - 将 URL 内嵌凭据（`://[^/\s:@]+:[^/\s@]+@` 与含敏感令牌形态的 `://[^/\s:@]+@`）替换为 `***`；
  - 将 HTTP 认证头 `/Authorization\s*:\s*[^\r\n]+/gi` **整值替换**为 `Authorization: [REDACTED]`（确保 `Bearer <token>`、`Basic <base64>` 等完整凭据均不泄漏）；
  - 统一覆盖 **RPC 返回**（`gitActionRpc` / `batchCommitRpc` 的 `error` 字段与抛出异常）、**前端展示**与**服务端日志**三端出口。

---

### 4.3 `CONTRACT-MRP2001-01`：`multi_repo.git_action`（`gitActionRpc`）

- **传输名**：`"multi_repo.git_action"`（独立具名导出 `gitActionRpc`，不修改 `multiRepoContracts`）。
- **Input Schema (`GitActionInputSchema`)**：采用 `z.discriminatedUnion("action", [...])` 精确约束 8 种动作参数，消除非法参数组合：

```ts
const GitActionBaseSchema = z.object({
  workspaceId: z.string().min(1),
  repoId: z.string().min(1),
});

export const GitActionInputSchema = z.discriminatedUnion("action", [
  GitActionBaseSchema.extend({
    action: z.literal("stageFile"),
    path: SafeRelativeRepoPathSchema,
  }),
  GitActionBaseSchema.extend({
    action: z.literal("unstageFile"),
    path: SafeRelativeRepoPathSchema,
  }),
  GitActionBaseSchema.extend({
    action: z.literal("discardFile"),
    path: SafeRelativeRepoPathSchema,
    /** 前端明确标示当前文件类型用于日志与防误判；服务端仍以真实 git status / lstat 为准。 */
    isUntracked: z.boolean().optional(),
  }),
  GitActionBaseSchema.extend({
    action: z.literal("stageHunk"),
    path: SafeRelativeRepoPathSchema,
    hunkIndex: z.number().int().nonnegative(),
    expectedDiffHash: z.string().min(1).max(64),
  }),
  GitActionBaseSchema.extend({
    action: z.literal("unstageHunk"),
    path: SafeRelativeRepoPathSchema,
    hunkIndex: z.number().int().nonnegative(),
    expectedDiffHash: z.string().min(1).max(64),
  }),
  GitActionBaseSchema.extend({
    action: z.literal("discardHunk"),
    path: SafeRelativeRepoPathSchema,
    hunkIndex: z.number().int().nonnegative(),
    expectedDiffHash: z.string().min(1).max(64),
  }),
  GitActionBaseSchema.extend({
    action: z.literal("commit"),
    message: CommitMessageSchema,
    amend: z.boolean().optional().default(false),
    push: z.boolean().optional().default(false),
  }),
  GitActionBaseSchema.extend({
    action: z.literal("push"),
  }),
]);
```

- **Output Schema (`GitActionOutputSchema`)**：结构化结果（覆盖成功、业务拒绝与 `Commit & Push` 分步半成功），避免前端依赖解析异常文本：

```ts
export const CommitStepResultSchema = z.object({
  ok: z.boolean(),
  sha: z.string().min(1).optional(),
  shortSha: z.string().min(1).optional(),
  error: z.string().optional(),
  code: GitActionErrorCodeSchema.optional(),
});

export const PushStepResultSchema = z.object({
  ok: z.boolean(),
  remote: z.string().optional(),
  branch: z.string().optional(),
  error: z.string().optional(),
  code: GitActionErrorCodeSchema.optional(),
});

export const GitActionOutputSchema = z.object({
  ok: z.boolean(),
  action: z.enum([
    "stageFile", "unstageFile", "discardFile",
    "stageHunk", "unstageHunk", "discardHunk",
    "commit", "push",
  ]),
  repoId: z.string().min(1),
  /** action === "commit" 时返回（含 push: true 场景的分步提交结果）。 */
  commit: CommitStepResultSchema.optional(),
  /** action === "push" 或 (action === "commit" && input.push === true 且 commit 成功) 时返回。 */
  push: PushStepResultSchema.optional(),
  /** 自动清理的 reviewedHashes key 数量（仅 commit/discard 时出现）。 */
  prunedReviewedCount: z.number().int().nonnegative().optional(),
  code: GitActionErrorCodeSchema.optional(),
  error: z.string().optional(),
});
```

- **核心执行细则**：
  1. **工作区、路径安全与仓锁单条目精确匹配（`P1-01`、`P1-06`）**：
     - 先查 `readWorkspaceMultiRepoMeta` 并匹配 `repoId`，涉及 `path` 的 6 类操作必先经 `resolveSafeLeafInWorktree(repo.worktreePath, path)` 校验父目录真路径边界并拒绝目录（报错 `INVALID_PATH`）；全部 8 类操作在 `withRepoLock(repo.repoRoot)` 内执行。
     - 进入 `withRepoLock` 后，涉及 `path` 的 6 类操作必须先读取当前仓库完整 `git -c status.renames=true --literal-pathspecs status --porcelain=v1 -z -uall`（强制开启 rename 检测并保留重命名条目的 `(oldPath, newPath)` 配对），核对目标 `path` 与目标作用域变更集中的**唯一单一条目精确字面一致**（`entry.path === path`），拒绝目录路径、拒绝不在目标作用域的条目、拒绝多条目匹配（否则立即返回 `INVALID_PATH`，零写入）；**同时须检查当前索引/`status` 中是否存在 `path` 的祖先路径（如 `p` 为 `path` 的父前缀 `path.startsWith(p + "/")`）或后代路径（如 `p.startsWith(path + "/")`）**：存在目录/文件类型替换引起的祖先/后代冲突会连带改写其他条目时，一律拒绝该单文件写操作（返回 `INVALID_PATH`）且索引原样不动。
     - 所有传给 Git 的单文件命令均统一采用全局选项 `["--literal-pathspecs", ...]`（位于 `git` 子命令之前）+ `-- <path>`，确保关闭全部 pathspec 通配符与 magic 展开。
  2. **文件级动作（`P1-01`）**：
     - `stageFile`：校验 `path` 精确命中 `unstaged ∪ untracked` 单一条目且无索引/`status` 祖先/后代路径冲突后，执行 `git --literal-pathspecs add -- <path>`（支持已修改、已删除、叶子 symlink 与 Untracked 文件）。
     - `unstageFile`：校验 `path` 精确命中 `staged` 单一条目且无索引/`status` 祖先/后代路径冲突；若存在 `HEAD`（`hasHead=true`）则执行 `git --literal-pathspecs restore --staged -- <path>`（若该条目为 staged rename `R` 且含 `oldPath`，则按需传双字面路径 `[oldPath, path]` 同步恢复索引原条目）；若为 `unborn` 空仓则执行 `git --literal-pathspecs rm --cached -- <path>`。
     - `discardFile`：基于仓锁内已读完整 `git -c status.renames=true --literal-pathspecs status --porcelain=v1 -z -uall` 精确匹配结果分流（且无索引/`status` 祖先/后代路径冲突）：
       - 若为 Untracked（`??`）：经 `resolveSafeLeafInWorktree` 确认父目录 `realpath` 严格位于 `realBase` 内且 `fs.lstat(absPath)` 非目录；若为叶子 symlink 仅执行 `fs.unlink(absPath)` 删除链接自身**绝不跟随删除外部目标**；普通文件校验 `realpath` 位于 `realBase` 内后 `fs.unlink(absPath)`。
       - 若为已追踪工作树改动（精确命中 `unstaged` 单一条目）：执行 `git --literal-pathspecs checkout -- <path>`（等价 `git --literal-pathspecs restore --worktree -- <path>`，仅还原工作树不动暂存区）。
       - 执行后调用 `pruneRepoReviewedHashes`。
  3. **Hunk 级动作（`DEC-MRP2001-03` + `P1-01` + `P1-06`）**：
     - **第一步：前置文件资格与完整可见性判定（命中一律先返回 `BINARY_OR_TRUNCATED`，绝不被 `HUNK_STALE` 掩盖）**：
       1. 在 `withRepoLock` 内核对 `path` 精确命中目标作用域（`stageHunk`/`discardHunk` 限 `unstaged`；`unstageHunk` 限 `staged`）的非目录单一条目且无索引/`status` 祖先/后代路径冲突，否则返回 `INVALID_PATH`；
       2. **纯 rename 识别**：前置读取仓库状态必须显式传 `git -c status.renames=true --literal-pathspecs status --porcelain=v1 -z -uall`（杜绝用户 `status.renames=false` 配置绕过纯重命名检测）；当 `action === "unstageHunk"` 且该条目在完整 `status` 中为重命名 `R`（携带 `(oldPath, newPath)` 配对）时，执行双路径 `git --literal-pathspecs -c diff.noprefix=false diff --no-ext-diff --cached -M -- <oldPath> <newPath>` 检查内容变化——若输出不含 `@@ ` Hunk 头（纯 100% rename），立即返回 `BINARY_OR_TRUNCATED`（**严禁**仅凭单路径 `diff --cached -- <newPath>` 含 `@@` 误判）；
       3. 拉取原始 diff `Buffer`：`git --literal-pathspecs -c diff.noprefix=false diff --no-ext-diff -M [--cached] -- <path>`（字节上限与 `getFileDiff` 同为 `MAX_UNTRACKED_DIFF_BYTES = 512 * 1024`）；
       4. 逐项检查完整可见性与可操作性（任一命中即返回 `BINARY_OR_TRUNCATED`）：
          - 原始 `Buffer` 含 NUL 字节或 Git 输出二进制标记（`Binary files ... differ` / `GIT binary patch`）；
          - **字节截断**（`bounded.truncatedByBytes === true`，即原始 diff 超过 `512KB`）**或行数截断**（按 `parseUnifiedDiff` 同口径统计 diff 内容行数超过 `DiffViewer` 默认/当前渲染上限 `maxLines = 1500`，防止用户仅见部分行就按索引盲写未见 Hunk）；
          - 原始 diff 中解析出 `hunks.length === 0`（如纯 chmod `old mode`/`new mode` 变更等无 `@@ ` 块的变更）；
     - **第二步：新鲜度与下标校验（仅在第一步全部通过后执行，失败返回 `HUNK_STALE`）**：
       5. 对完整原始 `Buffer` 计算 `rawDiffHash = sha256(rawBuf).slice(0, 16)`（`getFileDiff` 亦统一改用 `--literal-pathspecs -c diff.noprefix=false --no-ext-diff` 原始 stdout `Buffer` 计算 `diffHash`，保证 100% 同源）；若 `rawDiffHash !== expectedDiffHash` 立即返回 `{ ok: false, code: "HUNK_STALE" }`；
       6. 按原始字节（`\n` 分割但不剥离 `\r`，完整保留 `\ No newline at end of file`）切分：`fileHeader` 为首个 `@@ ` 行之前的全部原始字节，每个 Hunk 块从 `@@ ` 行起到下一个 `@@ ` 行之前；若 `hunkIndex < 0 || hunkIndex >= hunks.length` 返回 `{ ok: false, code: "HUNK_STALE" }`；
     - **第三步：原子检查与应用**：
       7. 拼接 `patchBuf = Buffer.concat([fileHeader, hunks[hunkIndex]])`；根据动作确定 flags：`stageHunk -> ["--cached"]`、`unstageHunk -> ["--cached", "-R"]`、`discardHunk -> ["-R"]`；先 `runGitWithStdin(wt, ["apply", "--check", ...flags], patchBuf)`（失败返回 `HUNK_STALE`，零落盘），通过后再 `runGitWithStdin(wt, ["apply", ...flags], patchBuf)`；`discardHunk` 成功后调 `pruneRepoReviewedHashes`。
  4. **单仓 `commit`（含 `amend` / `push`）与独立 `push`（`P1-02` + `P1-05`）**：
     - `amend=true` 时服务端强制重算 `probeCanAmend(wt)`（严格采用 `hasHead && !detached && !(hasUpstream && unpushedVsUpstream === 0) && !remoteContainsHead`；只要 `HEAD` 已被任意远端跟踪分支 `git branch -r --contains HEAD` 包含——即使相对当前 upstream 有 ahead——或探测异常 fail-closed，均判定 `canAmend = false`；有 upstream 且 `unpushedVsUpstream === 0` 时可短路直接返回 `false` 省一次调用）；若 `!canAmend` 返回 `{ ok: false, code: "AMEND_FORBIDDEN", error: amendDisabledReason }`。
     - `amend=false` 时先查 `git diff --cached --quiet`（allowExit `[1]`），若返回 0（无暂存改动）直接返回 `{ ok: false, code: "NOTHING_TO_COMMIT" }`。
     - 执行 `runGitWithStdin(wt, ["commit", ...(amend ? ["--amend"] : []), "-F", "-"], Buffer.from(message, "utf8"))`（用 `-F -` 经 stdin 传提交说明，彻底避免特殊字符与超长参数问题），随后取 `git rev-parse HEAD` 与 `--short HEAD`；成功后调 `pruneRepoReviewedHashes`。
     - 若 `push=true`（或 `action === "push"`）：**严禁执行无参数 `git push`**，**严禁传 `--force`、`--force-with-lease`、`--mirror`、`--all`**，且 refspec **严禁带前导 `+`**：
       1. **解析当前分支**：执行 `git symbolic-ref --quiet --short HEAD` 获取 `curBranch`；若失败（detached HEAD）立即拒绝并返回 `PUSH_CONFIG_UNSUPPORTED`；
       2. **唯一解析目标 remote**：按确定优先级依次读取：
          - `git config --get branch.${curBranch}.pushRemote`；
          - 未配置则读取 `git config --get branch.${curBranch}.remote`；
          - 仍未配置则读取 `git remote` 列表：若无任何 remote 返回 `NO_UPSTREAM`；若存在 `origin` 则选用 `origin`，否则（仅存在非 `origin` 或多 remote 无法唯一确定）拒绝并返回 `PUSH_CONFIG_UNSUPPORTED`；
       3. **校验目标 remote 合法性、非 mirror 与唯一 push URL**：确认解析出的 `remote` 存在于 `git remote` 列表（阻断 URL/伪造远端名），读取 `git config --bool --get remote.${remote}.mirror`——若为 `"true"`，立即拒绝并返回 `PUSH_CONFIG_UNSUPPORTED`；并执行 `git remote get-url --push --all ${remote}` 校验解析出的有效 push URL 去重后**恰好为 1 个唯一目的地**，多 URL 或空 URL 一律拒绝返回 `PUSH_CONFIG_UNSUPPORTED`；
       4. **解析单一目标分支 `targetBranch` 与 `--set-upstream`**：读取当前分支 upstream 配置（`branch.${curBranch}.remote` 与 `branch.${curBranch}.merge`）；若已配置 upstream 且目标 `remote === branch.${curBranch}.remote` 且 `branch.${curBranch}.merge` 匹配 `refs/heads/<upstreamBranch>`，则 `targetBranch = upstreamBranch` 且不传 `--set-upstream`；否则 `targetBranch = curBranch`，且仅当当前分支尚无 upstream 且未走独立 `pushRemote` 时附加 `--set-upstream`；
       5. **显式单分支快进推送（禁随推标签）**：执行 `git push --no-follow-tags [...(needSetUpstream ? ["--set-upstream"] : []), "--", remote, "refs/heads/" + curBranch + ":refs/heads/" + targetBranch]`（超时 `60_000ms`）；显式 `--no-follow-tags` 防止用户全局 `push.followTags=true` 顺带推送 annotated tags，显式非强制 refspec 完全隔离 `remote.<r>.push` 自定义 refspec 与 `push.default` 影响，确保仅对单一目标远端的单一目标分支做普通快进更新。远端拒绝（non-fast-forward / 分叉目标 / hook 拒绝）返回 `PUSH_REJECTED`。若 `commit` 成功而 `push` 失败，整体返回 `{ ok: false, commit: { ok: true, sha, shortSha }, push: { ok: false, remote, branch: targetBranch, code, error }, code: push.code, error: push.error }`。

- **示例报文（`Commit & Push` 部分失败：Commit 成功、Push non-fast-forward 被拒）**：
  ```json
  {
    "ok": false,
    "action": "commit",
    "repoId": "repo-api",
    "commit": { "ok": true, "sha": "a1b2c3d4e5f6...", "shortSha": "a1b2c3d" },
    "push": {
      "ok": false,
      "remote": "origin",
      "branch": "feat/ws-1130-ab12",
      "code": "PUSH_REJECTED",
      "error": "远端分支已有新提交（non-fast-forward），本地提交 a1b2c3d 已保留；请先在终端拉取同步后再推送"
    },
    "prunedReviewedCount": 2,
    "code": "PUSH_REJECTED",
    "error": "远端分支已有新提交（non-fast-forward），本地提交 a1b2c3d 已保留；请先在终端拉取同步后再推送"
  }
  ```

---

### 4.4 `CONTRACT-MRP2001-02`：`multi_repo.batch_commit`（`batchCommitRpc`）

- **传输名**：`"multi_repo.batch_commit"`（独立具名导出 `batchCommitRpc`）。
- **Input Schema (`BatchCommitInputSchema`)**：
  ```ts
  export const BatchCommitInputSchema = z.object({
    workspaceId: z.string().min(1),
    message: CommitMessageSchema,
    repoIds: z.array(z.string().min(1)).min(1, "请至少选择一个仓库").max(50),
  });
  ```
- **Output Schema (`BatchCommitOutputSchema`)**：
  ```ts
  export const BatchCommitRepoResultSchema = z.object({
    repoId: z.string().min(1),
    alias: z.string().min(1),
    ok: z.boolean(),
    sha: z.string().min(1).optional(),
    shortSha: z.string().min(1).optional(),
    error: z.string().optional(),
    code: GitActionErrorCodeSchema.optional(),
  });

  export const BatchCommitOutputSchema = z.object({
    workspaceId: z.string().min(1),
    allSucceeded: z.boolean(),
    succeededCount: z.number().int().nonnegative(),
    failedCount: z.number().int().nonnegative(),
    results: z.array(BatchCommitRepoResultSchema),
  });
  ```
- **执行规则**：
  - 按去重后的 `repoIds` 顺序逐仓独立调用单仓非 amend、非 push 的 `commit` 逻辑（各仓独立拿 `withRepoLock(repo.repoRoot)`）；
  - 某仓因 `NOTHING_TO_COMMIT`、`pre-commit` hook 失败或 `GIT_LOCKED` 报错时，记录该仓 `{ ok: false, error, code }` 并**继续执行其余仓，绝不回滚已成功仓**；
  - 对每个成功仓立即回收其 `reviewedHashes`；整批结束后若 `succeededCount > 0` 触发一次 `watcherRegistry.notifyWorkspace(workspaceId)`。
- **示例报文（双仓部分成功：A 成功、B 被 `pre-commit` hook 拦截）**：
  ```json
  {
    "workspaceId": "ws-01",
    "allSucceeded": false,
    "succeededCount": 1,
    "failedCount": 1,
    "results": [
      { "repoId": "repo-a", "alias": "api", "ok": true, "sha": "9f8e7d6c...", "shortSha": "9f8e7d6" },
      { "repoId": "repo-b", "alias": "web", "ok": false, "code": "GIT_ERROR", "error": "pre-commit hook failed: eslint found 2 errors" }
    ]
  }
  ```

---

### 4.5 `CONTRACT-MRP2001-03`：`multi_repo.set_base_branch`（`setBaseBranchRpc`）

- **传输名**：`"multi_repo.set_base_branch"`（独立具名导出 `setBaseBranchRpc`）。
- **Input Schema (`SetBaseBranchInputSchema`)**：
  ```ts
  export const SetBaseBranchInputSchema = z.object({
    workspaceId: z.string().min(1),
    repoId: z.string().min(1),
    baseBranch: SafeBranchNameSchema,
  });
  ```
- **Output Schema (`SetBaseBranchOutputSchema`)**：
  ```ts
  export const SetBaseBranchOutputSchema = z.object({
    workspaceId: z.string().min(1),
    repoId: z.string().min(1),
    baseBranch: SafeBranchNameSchema,
    changed: z.boolean(),
    meta: MultiRepoMetaSchema,
  });
  ```
- **执行规则**：
  1. 在 `withWorkspaceLock(workspaceId)` 内读取最新 `MultiRepoMeta` 并定位 `repo`。
  2. 校验目标分支在 `repo.worktreePath` 可解析为真实分支 commit（`P1-05`）：**严禁**验证裸 `${baseBranch}^{commit}`（会误放行纯 tag 或裸 commit SHA）；改为依次仅校验 `refs/heads/${baseBranch}^{commit}`、`refs/remotes/${baseBranch}^{commit}`、`refs/remotes/origin/${baseBranch}^{commit}`（同名 tag 与 branch 共存时优先命中 branch），均失败（含仅存在 tag 或裸 SHA）则拒绝并抛出带 `[BRANCH_NOT_FOUND]` 标识的业务错误（对应 `QA-02` 语义即 `BASE_BRANCH_NOT_FOUND`），零副作用。**同步约束读端**：`server/git-engine.ts:282-296` 的 `resolveOptionalBaseRef` 必须同步收紧为完全相同的 3 项严格分支候选（`refs/heads/${baseBranch}` → `refs/remotes/${baseBranch}` → `refs/remotes/origin/${baseBranch}`），**删除原末项回退裸 `${baseBranch}` 的分支**，确保读写端对同名 tag/branch 与纯 tag/裸 SHA 的语义 100% 一致。
  3. 若 `repo.baseBranch === baseBranch` 直接幂等返回 `{ ..., changed: false, meta }`。
  4. 仅更新 `meta.repos[i].baseBranch = baseBranch`，双写 `paseo.workspaces.setMetadata` + `writeMetaMirrorFile`（镜像写失败补偿回滚 `setMetadata`），更新 `multiRepoIndex`，并**调用 `watcherRegistry.notifyWorkspace(workspaceId)`**（经 `urgentRerun` 路径 `<300ms` 推送含最新 `metaFingerprint` 的 `WorkspaceSummary` 至全部订阅客户端）。**全程严禁执行 `git checkout` / `git rebase` / `git merge`**。

---

### 4.6 `CONTRACT-MRP2001-04`：`multi_repo.set_file_reviewed`（`setFileReviewedRpc`）

- **传输名**：`"multi_repo.set_file_reviewed"`（独立具名导出 `setFileReviewedRpc`）。
- **Input Schema (`SetFileReviewedInputSchema`)**：
  ```ts
  export const SetFileReviewedInputSchema = z.object({
    workspaceId: z.string().min(1),
    repoId: z.string().min(1),
    path: SafeRelativeRepoPathSchema,
    reviewed: z.boolean(),
  });
  ```
- **Output Schema (`SetFileReviewedOutputSchema`)**：
  ```ts
  export const SetFileReviewedOutputSchema = z.object({
    workspaceId: z.string().min(1),
    repoId: z.string().min(1),
    path: z.string().min(1),
    reviewed: z.boolean(),
    worktreeHash: z.string().nullable(),
    reviewedHashes: z.record(z.string(), z.string()),
  });
  ```
- **组合 `worktreeHash` 精确算法（`DEC-MRP2001-02`）**：
  - 键名：`const key = "${repoId}:${path}"`。
  - 当 `reviewed === true`：
    1. 经 `resolveSafeLeafInWorktree` 校验路径（允许工作树内叶子符号链接本身，拒绝目录与越界祖先），并校验该 `path` 当前确实精确命中该仓工作区改动集合（`staged ∪ unstaged ∪ untracked`）的单一条目，否则拒绝返回 `FILE_NOT_CHANGED`（避免把历史 Commit 只读文件写入 `reviewedHashes`）。
    2. `headOid`：执行 `git rev-parse -q --verify "HEAD:${path}"`（先确认是否 `unborn`：无 HEAD 时记 `"UNBORN"`；有 HEAD 但该路径在 HEAD 不存在（新增/Untracked/重命名新路径）记 `"MISSING"`；否则取 40 位 blob OID）。
    3. 工作区侧三元组 `(wtKind, wtMode, wtHash)`（通过 `fs.lstat(absPath)` 读取，不跟随符号链接）：
       - 文件不存在（已删除）：`wtKind = "deleted"`, `wtMode = "0"`, `wtHash = "MISSING"`；
       - 符号链接（`lstat.isSymbolicLink()`）：`wtKind = "symlink"`, `wtMode = "120000"`, `wtHash = sha256(await fs.readlink(absPath))`（仅读取链接目标文本，绝不读取外部目标文件）；
       - 普通文件（`lstat.isFile()`）：`wtKind = "file"`，`wtMode = (lstat.mode & 0o111) ? "100755" : "100644"`；**所有常规文件（不设 `>10MB` 降级阈值，彻底消除同尺寸同 mtime 漏报，完全满足 PRD `GOAL-MRP2001-02` 零漏失目标）统一使用 Node `fs.createReadStream(absPath, { highWaterMark: 64 * 1024 })` 流式计算原始内容 SHA-256 hex**（64KB 恒定内存，天然兼容二进制含 NUL 字节，不做 UTF-8 解码）；
       - 其余（如 gitlink/子模块目录）：`wtKind = "other"`, `wtMode = "160000"`, `wtHash = await gitRevParseHeadOrMissing(absPath)`。
    4. 最终摘要：`worktreeHash = sha256("v1\0" + headOid + "\0" + wtKind + "\0" + wtMode + "\0" + wtHash).slice(0, 16)`。
    5. 在 `withWorkspaceLock(workspaceId)` 内写入 `nextReviewedHashes[key] = worktreeHash`，双写 `setMetadata` + `.multi-repo.json`（失败补偿回滚）。
  - 当 `reviewed === false`：在 `withWorkspaceLock(workspaceId)` 内删除 `nextReviewedHashes[key]`（若本不存在则幂等返回），双写 `setMetadata` + `.multi-repo.json`。
  - **跨客户端广播与双计时口径（`P1-04` / `QA-06`）**：`setFileReviewed` 双写完成后，服务端**统一调用 `watcherRegistry.notifyWorkspace(workspaceId)`**（经 `urgentRerun` 路径在 `<300ms` 内向所有订阅端推送含最新 `metaFingerprint` 的 `WorkspaceSummary`，不再依赖走普通在途分支的 `emitWorkspaceTopologyChanged`）。远端订阅端收到推送后检测到 `metaFingerprint` 变更即自动失效 `MULTI_REPO_WORKSPACES_QUERY_KEY` 刷新已阅态；计时口径分为两段：服务端 `notifyWorkspace` / `urgentRerun` 推送 `<300ms`，发起端自 RPC 返回至 UI 更新 `<=300ms`。

---

### 4.7 `CONTRACT-MRP2001-05`：只读快照扩展、`notifyWorkspace` 与缓存刷新矩阵

#### 1. `RepoChangesItemSchema` 向后兼容扩展（`shared/schema.ts`）

在既有 `RepoChangesItemSchema`（`RepoChangesSchema.shape.repos.element`，即 `getRepoChangesRpc` 返回的 `RepoChangesOutput` 各仓条目）末尾追加 6 个**可选字段**（保持一期既有消费方零破坏）：

| 字段路径（`repos[i].*`） | 类型 | 必填与默认语义 | 计算与规则 |
| --- | --- | --- | --- |
| `canAmend` | `z.boolean().optional()` | 可选，前端缺失时默认 `false` | `hasHead && !detachedHead && !(hasUpstream && unpushedVsUpstream === 0) && !remoteContainsHead`；有 upstream 且 `unpushedVsUpstream === 0` 时可短路直接返回 `false` 省一次调用，否则均执行 `git branch -r --contains HEAD`（只要 `HEAD` 已被任意远端跟踪分支包含，即使相对当前 upstream 有 ahead 也返回 `false`）；任意探测异常 **fail-closed 为 `false`** |
| `amendDisabledReason` | `z.string().optional()` | 可选，仅 `canAmend === false` 时提供 | 中文禁用原因：如 `"当前仓库尚无提交记录"` / `"处于 Detached HEAD 状态，禁止 Amend"` / `"最新提交已推送至远端，禁止 Amend"` / `"无法确认远端状态，已保守禁用 Amend"` |
| `hasHead` | `z.boolean().optional()` | 可选，缺失时保守按 `false` | `git rev-parse --verify HEAD` 是否成功 |
| `detachedHead` | `z.boolean().optional()` | 可选，缺失时按 `false` | `git symbolic-ref -q HEAD` 失败且 `hasHead === true` |
| `lastCommitMessage` | `z.string().optional()` | 可选，**仅 `canAmend === true` 时提供** | `git log -1 --format=%B HEAD`（截断至 `16384` 字符），供前端勾选 Amend 时预填输入框 |
| `worktreeHashes` | `z.record(z.string(), z.string()).optional()` | 可选，缺失时按 `{}` | 按当前工作区全部变更文件 `path`（`staged ∪ unstaged` 含 untracked，不含仅在历史 `commits` 的文件）索引的 16 位 `worktreeHash`；前端直接比对 `meta.reviewedHashes["${repoId}:${path}"]`：无 key → `unreviewed`；相等 → `reviewed`；存在且不等 → `stale` |

> 性能守卫：批量计算单仓 `worktreeHashes` 时，用一次 `git --literal-pathspecs ls-tree -z HEAD -- <paths...>` 批量提取全部 `headOid`（`unborn` 跳过），再并发（上限 8）读取磁盘 `lstat` + `fs.createReadStream` 流式哈希，避免每文件起一次 `git rev-parse` 子进程。

#### 2. `WorkspaceSummarySchema`（`MultiRepoSummaryOutput`）向后兼容扩展（`P1-04`，`shared/schema.ts:283-293`）

在既有 `WorkspaceSummarySchema`（`getWorkspaceSummaryRpc` 与 `watchSummarySubscription` 共用输出）末尾向后兼容追加 1 个**可选字段**：

- `metaFingerprint: z.string().optional()`：由最新 `MultiRepoMeta` 计算的 16 位 hex 摘要：
  ```ts
  // 对 repos 的 id:baseBranch 排序拼接，再与排序后的 reviewedHashes 键值对拼接求 SHA-256 前 16 位
  const basePart = meta.repos.map((r) => `${r.id}:${r.baseBranch}`).sort().join("\n");
  const reviewedPart = Object.entries(meta.reviewedHashes ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const metaFingerprint = sha256(`meta:v1\0${basePart}\0${reviewedPart}`).slice(0, 16);
  ```
- 当 `setBaseBranch` 或 `setFileReviewed` 仅更新工作区元数据（各子仓 Git 工作树状态与仓 ID 集合均未变）时，`metaFingerprint` 必然变化，驱动服务端推送并触发远端订阅客户端失效本地元数据缓存。

#### 3. `MultiRepoWatcherRegistry.notifyWorkspace(workspaceId)` 语义（`DEC-MRP2001-04` + `P1-04`）

- 在 `MultiRepoWatcherRegistry` 内新增 `private readonly sessionsByWorkspace = new Map<string, Set<() => void>>()`，每个订阅句柄注册一个 `triggerUrgentRefresh()` 回调（`cleanup` 时同步注销）。
- `triggerUrgentRefresh()` 行为：
  1. 若 `closed || context.signal.aborted`，直接返回；
  2. 若存在待触发的 `debounceTimer`，立即 `clearTimeout(debounceTimer); debounceTimer = null`；
  3. 若 `inFlight === true`，同时置 `rerunPending = true` 与 `urgentRerun = true`；`finally` 块判定 `if (urgentRerun) { urgentRerun = false; rerunPending = false; void refreshAndMaybePush(true); }`，**直接绕过 350ms 定时器二次等待**；
  4. 若 `inFlight === false`，立即执行 `void refreshAndMaybePush(true)`。
- `computeSummarySignature(summary)` 同步纳入 `summary.metaFingerprint ?? ""` 与各仓 `r.baseBranch`（`${summary.metaFingerprint ?? ""}|` + `${r.repoId}:${r.branch}:${r.baseBranch}:${r.fingerprint}`），确保仅修改 `reviewedHashes` 或 `baseBranch` 时签名必然变化并即时推送。
- **统一加急通道**：`gitAction`、`batchCommit`、`setBaseBranch` 与 `setFileReviewed` 写操作成功后**全部统一调用 `watcherRegistry.notifyWorkspace(workspaceId)`**（经 `urgentRerun` 在 `<300ms` 内完成推送）；既有 `subscribeWorkspaceTopologyChanged`（`git-watcher.ts:478-484`）在 `syncRepoWatchers()` 后亦改调 `triggerUrgentRefresh()`，消除普通在途分支阻塞。

#### 4. 前端写后缓存刷新与远端订阅消费矩阵（`MultiRepoChangesPanel.tsx`）

- **远端订阅消费规则（`P1-04`，`client/changes/MultiRepoChangesPanel.tsx:652-665`）**：在 `watchSummarySubscription` 回调中用 `prevMetaFingerprintRef` 记录上一次已接收的 `metaFingerprint`（初始化为 `summaryQuery.data?.metaFingerprint`），除既有 `hasRepoTopologyChanged(...)` 外，收到有效 `next.metaFingerprint !== undefined` 时：**当 `prevMetaFingerprintRef.current === undefined`（冷启动空 summary 缓存）首次收到有效 `next.metaFingerprint` 时，立即设置 `prevMetaFingerprintRef.current = next.metaFingerprint` 并触发一次 `queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY })` 同步可能过期的元数据；此后每次收到 `next.metaFingerprint` 若与 `prevMetaFingerprintRef.current` 不同则更新 ref 并立即失效 `MULTI_REPO_WORKSPACES_QUERY_KEY`**；因此即使子仓集合与 Git 状态完全未变，远端第二客户端无需任何本地操作即可立即重读元数据并刷新已阅与 Base 徽标（闭环 `QA-06`）。

| 触发操作 | 服务端 `notifyWorkspace` | 前端写成功后立即失效/更新的 Query Keys | 理由 |
| --- | --- | --- | --- |
| `stageFile` / `unstageFile` / `stageHunk` / `unstageHunk` | 触发 | `["multiRepo", "summary", host.id, workspaceId]`、`["multiRepo", "repoChanges", host.id, workspaceId, repoId]`、`["multiRepo", "fileDiff", host.id, workspaceId, repoId]` | 仅刷新目标仓（兄弟仓 fingerprint 未变零重复 IO） |
| `discardFile` / `discardHunk` / 单仓 `commit`（含 `Commit & Push`） | 触发 | 同上 + **`MULTI_REPO_WORKSPACES_QUERY_KEY`**（当 `prunedReviewedCount > 0` 或无条件轻量失效） | 同步服务端自动清理后的 `meta.reviewedHashes` 与新 Commits/未推计数 |
| 独立 `push` | 触发 | `["multiRepo", "summary", host.id, workspaceId]`、`["multiRepo", "repoChanges", host.id, workspaceId, repoId]` | 刷新 `unpushedCount` 与 `canAmend`（已推送后立即禁用 Amend） |
| `batchCommit`（`succeededCount > 0`） | 触发 | `["multiRepo", "summary", host.id, workspaceId]`、所有成功 `repoId` 的 `repoChanges` & `fileDiff` + **`MULTI_REPO_WORKSPACES_QUERY_KEY`** | 仅刷新成功提交的子仓与已阅回收元数据，保留失败仓状态 |
| `setBaseBranch` | 触发（更新 `metaFingerprint`） | 发起端立即失效 **`MULTI_REPO_WORKSPACES_QUERY_KEY`** + `summary` + 目标 `repoId` 的 `repoChanges`；远端订阅端经 `metaFingerprint` 变化自动失效 `MULTI_REPO_WORKSPACES_QUERY_KEY` | 仅改元数据不改工作树状态，靠 `metaFingerprint` 驱动双端同步刷新 `meta.repos[].baseBranch` 与 `<base>..HEAD` |
| `setFileReviewed` | 触发（更新 `metaFingerprint`，经 `urgentRerun` `<300ms` 广播） | 发起端立即乐观/回写更新并失效 **`MULTI_REPO_WORKSPACES_QUERY_KEY`**；远端订阅端经 `prev.metaFingerprint !== next.metaFingerprint` 自动失效 `MULTI_REPO_WORKSPACES_QUERY_KEY` | 保证跨客户端一致性（第二客户端无本地操作即显示新已阅态）；服务端推送 `<300ms`，发起端自 RPC 返回至 UI 更新 `<=300ms` |

---

### 4.8 `CONTRACT-MRP2001-06`：`ui-store.ts` 批注持久化与 Fix comments SDK 0.18.1 投递契约

#### 1. `DiffReviewComment` 与 `UiStoreState` 扩展（`client/store/ui-store.ts`）

```ts
export type DiffReviewCommentSide = "old" | "new";
export type DiffReviewCommentStatus = "draft" | "sent";

export interface DiffReviewComment {
  readonly id: string;                 // 唯一 ID（如 `rc_${Date.now()}_${rand4}`）
  readonly workspaceKey: string;       // Host-qualified key（toHostScopedKey(hostId, workspaceId)）
  readonly repoId: string;
  readonly repoAlias: string;
  readonly filePath: string;
  readonly scope: FileDiffScope;       // "staged" | "unstaged" | "untracked" | "commit"
  readonly commitSha?: string;         // scope === "commit" 时记录来源 commit
  readonly side: DiffReviewCommentSide;
  readonly lineNumber: number;         // 正整数 1-based 行号
  readonly contextLines: readonly string[]; // 目标行及前后最多各 3 行（总计 <= 7 行，单行截断 <= 300 字符）
  readonly body: string;               // trim 后 >= 1，上限 4000 字符
  readonly status: DiffReviewCommentStatus;
  readonly sentToAgentId?: string;
  readonly updatedAt: string;          // ISO-8601
}
```

- **容量与兼容边界**：
  - `UiStoreState` 新增 `readonly reviewCommentsByWorkspace: Readonly<Record<string, readonly DiffReviewComment[]>>`（默认 `{}`）。
  - **旧 v1 快照兼容与反序列化截断（`QA-05`）**：`sanitizeState` 对缺失或非对象 `raw.reviewCommentsByWorkspace` 安全回退 `{}`，不丢失既有折叠/视图/单仓模式偏好；单条记录缺必要字段、非法枚举或 `trim()` 后空白 `body` 静默剔除；反序列化异常或历史 `localStorage` 快照中若单条 `body.length > 4000`，**确定性截断至前 `4000` 字符**（`body.slice(0, 4000)`，不静默丢弃整条批注）。
  - **前台输入校验与 Web 存储配额异常透出（`QA-05` + `P1-08`）**：
    - 前台编辑输入 `> 4000` 字符时，`addReviewComment` / `updateReviewComment` **明确拒绝保存**并保留待编辑正文与超限提示；单工作区上限 `200` 条（超出时拒绝新增并提示用户先清空已发批注）；
    - **显式修改 `client/web.ts:57-68` 的 `writeLocalJson(key: string, value: unknown): boolean` 签名（向后兼容）**：非 Web 端无存储场景返回 `true`；Web 端 `window.localStorage.setItem` 写入成功返回 `true`，`catch` 捕获 `QuotaExceededError` 或隐私模式存储异常时返回 `false`（既有忽略返回值的调用方保持原语义零破坏）；
    - `client/store/ui-store.ts:183-189` 在 `updateState` 中依据 `const persisted = writeLocalJson(UI_STORE_STORAGE_KEY, currentState)` 实时维护内存态 `storageDegraded`：当 `persisted === false` 时保留内存草稿更新、置 `storageDegraded = true` 并通过 Hook 在面板展示可见持久化降级提示横幅，**绝不抛未捕获异常或丢弃当前批注**；当后续任意一次 `writeLocalJson(...)` 返回 `true` 时自动清零 `storageDegraded = false`。
  - 新增导出动作：`addReviewComment`、`updateReviewComment`、`deleteReviewComment`、`markReviewCommentsSent(workspaceKey, ids, agentId)`、`reopenReviewComment(workspaceKey, id)`、`clearSentReviewComments(workspaceKey)`。

#### 2. Fix comments 路由、状态二次复核与 SDK 0.18.1 投递规则（`client/changes/review-comments-model.ts`）

- **按仓默认路由（复用 `sidebar-model.ts`）**：
  1. 过滤掉 `status === "closed"` 或已归档的 Agent；
  2. 复用 `partitionMultiRepoAgents(agents, meta.repos)` 与 `matchAgentRepoAlias` 将工作区 Agent 分为「各子仓专属会话列表」与「聚合根 Lead 会话列表」；
  3. 对每个含选中 `draft` 批注的 `repoId`：
     - 优先选该子仓最近活跃/最新会话（`idle` 优先于 `running` 还是按最新活跃：按 `updatedAt` 降序选最近会话并在弹窗明确标出其运行态，若同仓有 `idle` 与 `running` 则在下拉列表同时可见供一键改选）；
     - 若该子仓无会话，回落至聚合 Lead 最近会话；
     - 若该子仓既无专属 Worker 又无聚合 Lead 会话（无论工作区是否存在其他兄弟仓 Worker），均落入第 3 层，默认动作设为 `create-repo-session`（「新建目标子仓会话」）。
  4. **严禁**将 A 仓批注默认路由给 B 仓专属 Worker。
- **运行态判定与确认瞬间二次复核**：
  - 统一忙碌判定函数：`isAgentBusyForDispatch(agent) = agent.status === "running" || agent.status === "initializing" || (agent.backgroundWork?.count ?? 0) > 0`。
  - 用户点击弹窗「确认发送」的瞬间，从最新 `agents` 列表实时重新读取目标 `agentId`：
    - 若目标已消失或变为 `closed`：阻断该仓发送，提示“目标会话已关闭，请改选或新建会话”，保持 `draft`；
    - 若弹窗呈现时为 `idle`（模式为直发），但确认瞬间 `isAgentBusyForDispatch(latest)` 变为 `true`：**立即阻断该仓发送**，刷新该仓为运行态三选一选项并提示“目标会话刚变为运行中，请选择引导（steer）、打断（interrupt）或新建子仓会话”，保持 `draft`。
- **SDK 0.18.1 投递调用约束**：
  - **硬红线**：人类发起的 `paseo.agents.ref(id).send(...)` **绝对禁止传 `activeTurnBehavior: "queue"`**（`daemon-client.js:2747-2750` 会直接同步抛错）。
  - `idle` 直发：`await paseo.agents.ref(targetAgentId).send(prompt)`（不传 `activeTurnBehavior`）。
  - `running` 三选一：
    - `steer`（首次 `running` 态弹窗默认推荐；因宿主能力无法静态预探测，仅在实际调用失败后才改推「新建目标子仓会话」或 `interrupt`）：`await paseo.agents.ref(targetAgentId).send(prompt, { activeTurnBehavior: "steer" })`，全程包裹 `try/catch`；若宿主拒绝或抛出任意错误，**不标 `sent`**，保留 `draft`，在该仓结果卡展示脱敏错误并高亮提供「改用新建目标子仓会话」与「改用强制打断（`interrupt`）」快捷降级按钮；
    - `interrupt`：`await paseo.agents.ref(targetAgentId).send(prompt, { activeTurnBehavior: "interrupt" })`；
    - **新建会话（`P1-03`，严格对齐 `@getpaseo/client/dist/index.d.ts:115-117,192-220` 与 `sidebar-model.ts:1454-1535`）**：
      - 统一通过工作区句柄调用 **`const handle = await paseo.workspaces.ref(workspaceRef).agents.create({ ...createOptions, prompt })`**（使用公开字段 **`prompt`**，**严禁传内部 daemon 字段 `initialPrompt`**，且 `PaseoWorkspaceAgentCreateOptions` 不含 `cwd`），并从返回的 `PaseoAgentHandle` 读取 **`handle.id`** 写入 `sentToAgentId`。
      - **严格区分两类新建，严禁混写角色标签**：
        - **`create-repo-session`（新建子仓 Worker）**：调用 `buildRepoSessionCreateOptions({ workspaceId, repo, providerModel, ... })`（`sidebar-model.ts:1454-1493`），解构出 `{ config, title, metadata, labels }`（携带 `multiRepoRole: "service-worker"`、`multiRepoWorkspaceId`、`multiRepoRepoId`、`multiRepoRepoAlias`、`multiRepoWorktreePath` 与 `paseo.multi-repo.*` 标签，剔除外层 `cwd`/`workspaceId` 以匹配 `PaseoWorkspaceAgentCreateOptions`）连同脱敏后的 `prompt` 传入 `agents.create`；Prompt 顶部明确声明 `子仓别名`、`子仓绝对路径（repo.worktreePath）`、`分支名`（遵循 `SRC-MRP2001-04` 平台限制）。
        - **`create-workspace-session`（新建聚合 Lead）**：调用 `buildWorkspaceRootSessionCreateOptions({ providerModel, title, repos, ... })`（`sidebar-model.ts:1501-1535`），仅透传 `{ config, title }` 与脱敏后的 `prompt`，**严禁写入 `multiRepoRole: "service-worker"` 或任何 `paseo.multi-repo.repo-alias` / 子仓 `metadata`/`labels`**，确保聚合根会话不被错误归入子仓。
- **结构化修复 Prompt 模板、统一凭据脱敏与弹窗预览（`P1-09`，每仓一份）**：
  - 在 `client/changes/review-comments-model.ts` 的唯一最终 Prompt 构造出口 `buildFixCommentsPrompt(repo, comments)`（**同时覆盖既有会话 `send` 与新建会话 `create` 两条路径**）中，对每条批注的 `body` 及每行 `contextLines` 强制执行纯函数 **`sanitizePromptSensitiveText(text)`**：
    1. URL 内嵌凭据（`://[^/\s:@]+:[^/\s@]+@` 与含敏感令牌形态的 `://[^/\s:@]+@`）→ `://***@`；
    2. HTTP 认证头 `/Authorization\s*:\s*[^\r\n]+/gi` → `Authorization: [REDACTED]`；
    3. 独立认证令牌 `/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi` → `$1 [REDACTED]`；
    4. 常见高危密钥/令牌前缀（`ghp_`/`gho_`/`ghu_`/`ghs_`/`github_pat_`/`glpat-`/`sk-`/`xox[baprs]-`/`AKIA[0-9A-Z]{16}` 及后继令牌字符）→ `[REDACTED]`；
    仅遮盖凭据值，完整保留文件路径、行号、作用域与普通批注意见/代码上下文。
  - `FixCommentsModal.tsx` 确认弹窗为每个待发仓库组提供**可展开的「预览最终发送 Prompt」区块**，直接展示 `buildFixCommentsPrompt` 脱敏后的最终文本，用户在点击「确认发送」前可见确切投递内容。
  ````markdown
  请按以下 Code Review 批注修复子仓库 `<repo.alias>` 的问题：
  - 目标子仓路径：`<repo.worktreePath>`（分支：`<repo.branch>`）
  - 范围约束：仅修改上述子仓路径内的相关文件。

  ### 1. `<filePath>`（<scope>，<旧行|新行> L<lineNumber>）
  ```
  <经 sanitizePromptSensitiveText 脱敏后的 contextLines 拼接>
  ```
  > Review 意见：<经 sanitizePromptSensitiveText 脱敏后的 body>
  ````

---

### 4.9 错误与超时预算契约

| 调用边 / CONTRACT | 超时预算 | 错误分类与客户端行为 | 重试策略 |
| --- | --- | --- | --- |
| `multi_repo.git_action`（Stage/Unstage/Discard/Commit） | `15_000ms`（`runGitWithStdin` / `runGit` 默认） | `HUNK_STALE` 自动刷新文件 Diff 并提示；`AMEND_FORBIDDEN`/`NOTHING_TO_COMMIT`/`INVALID_PATH` 内联提示且保留输入；`GIT_LOCKED` 提示稍后重试 | 仅用户显式重试，不自动重放写操作 |
| `multi_repo.git_action`（`push` / `Commit & Push` 推送段） | `60_000ms`（远端网络操作独立长超时） | `Commit` 成功 + `Push` 失败/超时：明确标示本地 Commit SHA 已落盘，清空提交框，引导独立点「Push」重试或终端检查；`PUSH_CONFIG_UNSUPPORTED` 提示当前镜像/多远端/detached 配置不支持面板推送；`PUSH_REJECTED` 提示先拉取同步 | 不自动重试，严禁降级 `--force` / `--mirror` / `--all` |
| `multi_repo.batch_commit` | 单仓 `15_000ms`（逐仓独立） | 逐仓返回独立结果，失败仓保持勾选与提交说明 | 允许用户在弹窗直接点「重试失败仓」 |
| `multi_repo.set_base_branch` / `set_file_reviewed` | `15_000ms`（含 `withWorkspaceLock` 等待） | `BRANCH_NOT_FOUND` 保持原基准；`FILE_NOT_CHANGED` 提示文件已无改动 | 用户可手动重试 |
| `paseo.agents.ref(id).send` / `workspaces.ref(ws).agents.create` | 沿用 Paseo 0.18.1 Client SDK 默认超时 | 捕获 `steer` 拒绝/会话已关闭/网络错误：失败仓批注保持 `draft`，提示降级或核对会话后重发 | 绝不自动降级为 `interrupt`，须用户确认 |

---

## 5. 数据、状态、缓存与前端布局设计

### 5.1 持久化数据关系（ER 视图）

本插件无关系型数据库；权威状态分布在两处本机 JSON 存储，彼此通过 `workspaceId` / `workspaceKey` 与 `repoId` 逻辑关联：

```mermaid
erDiagram
    MULTI_REPO_META ||--|{ REPO_BINDING : "包含受管子仓"
    MULTI_REPO_META ||--o{ REVIEWED_HASH_ENTRY : "持久化于 metadata 与 .multi-repo.json"
    UI_STORE_V1 ||--o{ DIFF_REVIEW_COMMENT : "按 workspaceKey 隔离存于 localStorage"
    REPO_BINDING ||--o{ DIFF_REVIEW_COMMENT : "逻辑关联 repoId"

    MULTI_REPO_META {
        int version "固定 1"
        string slug "工作区目录名"
        string rootDir "聚合根目录绝对路径"
    }
    REPO_BINDING {
        string id PK "子仓 ID"
        string alias "子仓别名"
        string worktreePath "子仓工作树绝对路径"
        string baseBranch "可写对比基准分支 (CONTRACT-03)"
        string branch "当前工作树分支 (只读)"
    }
    REVIEWED_HASH_ENTRY {
        string key PK "格式 repoId:filePath"
        string worktreeHash "16位组合指纹 (DEC-02)"
    }
    UI_STORE_V1 {
        string storageKey PK "paseo-multi-repo.ui-state.v1"
        string diffViewMode "unified | split"
    }
    DIFF_REVIEW_COMMENT {
        string id PK "批注唯一 ID"
        string workspaceKey "hostId::workspaceId"
        string repoId "子仓 ID"
        string filePath "仓库内相对路径"
        int lineNumber "1-based 行号"
        string status "draft | sent"
    }
```

### 5.2 文件已阅与批注派修执行状态机

```mermaid
stateDiagram-v2
    state "unreviewed (无 reviewedHashes key)" as UR
    state "reviewed (metaHash == currentWorktreeHash)" as RV
    state "stale (metaHash != currentWorktreeHash)" as ST
    [*] --> UR
    UR --> RV: setFileReviewed(true) 写组合 worktreeHash
    RV --> RV: 仅 Stage / Unstage（组合指纹不变）
    RV --> ST: 文件内容或模式变更（指纹变化）
    RV --> UR: setFileReviewed(false) 或 Commit/Discard 回收
    ST --> RV: 用户重审后再次 setFileReviewed(true)
    ST --> UR: Commit/Discard 清空该文件改动自动回收
```

### 5.3 前端模块拆分与宽窄屏（`680px`）布局规格

遵循纯 React Native 组件白名单（`View`/`Text`/`Pressable`/`ScrollView`/`TextInput`/`Modal`，**零 HTML/DOM**）、`theme.colors.*` 语义色令牌与移动端 `>= 44px` 触控热区约束（`REQ-MRP2001-09`、`NFR-MRP2001-03`）。

#### 1. 前端新增与改造模块清单

| 文件路径 | 职责与核心 Props / 导出 |
| --- | --- |
| `client/changes/review-comments-model.ts`（新增，纯函数） | `extractContextLines(hunk, side, lineNumber)`（前后最多 3 行）；`groupDraftCommentsByRepo(comments, repos)`；`resolveDefaultFixRoute(repoId, agents, repos)`（复用 `sidebar-model.ts`）；`isAgentBusyForDispatch(agent)`；`sanitizePromptSensitiveText(text)`；`buildFixCommentsPrompt(repo, comments)`（统一脱敏出口） |
| `client/changes/ConfirmDiscardModal.tsx`（新增） | 文件级与 Hunk 级 Discard 二次确认弹窗；明示仓名、文件路径、类型（Untracked 高亮警示「永久删除，无法恢复」）；「取消」按钮默认主焦点/靠前，危险「确认还原/删除」采用 `theme.colors.destructive` |
| `client/changes/BatchCommitModal.tsx`（新增） | 跨仓批量提交弹窗；默认勾选全部 `staged.length > 0` 子仓（显示暂存文件数）；共用 `Commit Message` 输入框；提交后逐仓展示成功 `shortSha` 或失败脱敏 stderr，失败仓自动保持勾选并提供「重试失败仓」按钮 |
| `client/changes/FixCommentsModal.tsx`（新增） | 按子仓分组展示待发批注与数量、默认目标会话与实时运行态徽标；支持改选目标会话/新建子仓 Worker 会话/新建聚合 Lead 会话（严格区分两类构造器并通过 `workspaces.ref(ws).agents.create({ ...options, prompt })` 创建）；提供每仓可展开的**最终脱敏后 Prompt 预览**；目标运行中时提供 `steer`（默认推荐）/ `interrupt` / 新建会话三选一（**绝无 `queue`**）；发送瞬间执行运行态二次复核；多仓独立结果回报与 `steer` 失败降级引导 |
| `client/changes/MultiRepoChangesPanel.tsx`（改造） | ① **移除 `L1329` `只读 Diff 预览（Phase 1）`**，空选中时展示「选择左侧文件以审阅 Diff、暂存或添加批注」；② 顶部栏新增「批量提交」按钮与「Fix comments (N)」计数按钮；③ `RepoChangesSection` 头部 `baseBranch` 改为可点击胶囊，弹层挂载复用 `BranchPicker(mode="base")`；④ 每个子仓卡片底部新增可折叠/常驻提交区（Commit Message 输入框、Amend 复选框 + 禁用原因提示、`Commit` / `Commit & Push` / 独立 `Push` 按钮、分步结果与内联错误条）；⑤ `ChangedFileRow` 展示 Stage/Unstage、Discard 与已阅/已变更状态图标 |
| `client/changes/DiffViewer.tsx`（改造） | ① 每个 Hunk 头部增加 Hunk 级 Stage/Unstage 与 Discard 按钮（二进制、截断、`scope === "untracked" \| "commit"` 或无 hunk 时隐藏/禁用）；② Unified 与 Split 视图每条代码行支持点击展开纯 RN 内联批注编辑框及已有批注卡片（编辑/删除/重发/状态徽标）；③ 右栏 Diff 头部增加文件级「已阅 / 已变更」切换按钮 |

#### 2. 宽屏（`>= 680px`）与窄屏（`< 680px`）自适应布局

- **宽屏（`panelWidth >= 680`）**：保持左右双栏（左栏 300–340px 仓/文件树 + 顶部「批量提交」&「Fix comments」双紧凑按钮；右栏 Diff 头展示「仓标签 + 文件路径 + scope + 已阅切换按钮 + 视图切换」，下方渲染 `DiffViewer`）。文件行右侧操作按钮（Stage/Unstage、Discard、已阅）采用紧凑 `28x28` 图标按钮并带 `accessibilityLabel`；单仓提交区置于每个子仓卡片底部（仅当该仓有 Staged 改动、可 Amend 或 `unpushedCount > 0` 时默认展开，空变动仓折叠保持列表清爽）。
- **窄屏 / 移动端（`panelWidth < 680`）**：保持单栏文件树 + 抽屉/切换 Diff 预览模式；顶部工具栏主按钮自动折行（`flexWrap: "wrap"`）；文件行操作按钮与 Hunk 头部操作按钮、Diff 头「已阅」按钮均确保最小触控热区 **`minWidth: 44, minHeight: 44`**（利用 `hitSlop` 或容器最小高度，不遮挡文件名）；文件行在窄屏改为双行布局（首行：状态徽标 + 文件名 + 已阅/已变更标识；次行：增删统计 + Stage/Unstage + Discard 热区按钮），杜绝按钮挤压溢出。

### 5.4 经本机 Paseo 0.18.1 实测核验的图标白名单清单

> 实证来源：本机 `/Applications/Paseo.app/Contents/Resources/app-dist/_expo/static/js/web/index-3589b51598924fb6d64209cbd48da2fa.js`（共导出 6356 个成员，全部经 `node` 脚本于 `2026-11-30 21:08` 逐一核验为 `true`）。编码阶段须将**新增图标**同步加入 `paseo-multi-repo/tests/client-icons.test.ts` 的 `VERIFIED_PASEO_0_18_1_LUCIDE_ICONS` 集合，确保 CI / 无桌面包环境稳定通过。

| 分类 | 图标名（PascalCase） | 本机 Paseo 0.18.1 实测 | `tests/client-icons.test.ts` 现状 | Phase 2 使用场景 |
| --- | --- | --- | --- | --- |
| 直接复用 | `Plus` | `true` | 已在白名单 | 文件级 / Hunk 级 Stage |
| 直接复用 | `Trash2` | `true` | 已在白名单 | 删除批注 / Untracked 文件 Discard 警示 |
| 直接复用 | `GitBranch` | `true` | 已在白名单 | 子仓当前分支与可点击 Base Branch 胶囊 |
| 直接复用 | `CheckCircle2` / `CircleCheck` | `true` | 已在白名单 | 文件「已阅」完成态与提交成功态 |
| 直接复用 | `AlertTriangle` / `TriangleAlert` | `true` | 已在白名单 | 已阅「已变更（Stale）」徽标、Discard 风险警示、运行态提醒 |
| 直接复用 | `Bot` | `true` | 已在白名单 | Fix comments 目标 Agent 会话标识 |
| 直接复用 | `Pencil` / `SquareCheck` / `Square` | `true` | 已在白名单 | 编辑批注、Amend / 批量提交勾选框 |
| 直接复用 | `Layers` / `RefreshCw` / `X` | `true` | 已在白名单 | 批量提交入口、手动刷新、关闭弹窗 |
| **Phase 2 新增** | `Minus` | **`true`（已核实）** | **须追加至白名单** | 文件级 / Hunk 级 Unstage |
| **Phase 2 新增** | `Undo2` | **`true`（已核实）** | **须追加至白名单** | 文件级 / Hunk 级 Discard（已追踪改动还原） |
| **Phase 2 新增** | `GitCommitHorizontal` | **`true`（已核实）** | **须追加至白名单** | 单仓 Commit / Amend 动作按钮 |
| **Phase 2 新增** | `Upload` | **`true`（已核实）** | **须追加至白名单** | 独立 Push / Commit & Push 按钮 |
| **Phase 2 新增** | `Eye` | **`true`（已核实）** | **须追加至白名单** | 文件级「标为已阅」未阅态入口按钮 |
| **Phase 2 新增** | `MessageSquarePlus` | **`true`（已核实）** | **须追加至白名单** | Diff 代码行内新增 Review 批注按钮 |
| **Phase 2 新增** | `MessageSquareText` | **`true`（已核实）** | **须追加至白名单** | 顶部「Fix comments」入口按钮与已有批注标记 |
| **Phase 2 新增** | `Send` | **`true`（已核实）** | **须追加至白名单** | Fix comments 弹窗「确认发送」与单条批注重发 |
| **Phase 2 新增** | `Check` | **`true`（已核实）** | **须追加至白名单** | 保存内联批注草稿确认图标 |

---

## 6. 消费者 / 提供方兼容矩阵

| CONTRACT | 消费方 / 提供方组合 | 组合行为与兼容策略 | 必须保持的 AC | 验证方法 | 当前证据状态 | 不兼容处置 |
| --- | --- | --- | --- | --- | --- | --- |
| `CONTRACT-01`~`04`（4 个新 RPC） | 旧 Client / 新 Server | 旧 Client 不调用新 RPC，`multiRepoContracts` 仍为 10 项，一期功能 100% 不受影响 | 一期全部只读 AC + `AC-13` | `tests/schema.test.ts` + 既有全量 `npm test` | 未验证（待实现） | 不允许改动 10 项基线 |
| `CONTRACT-01`~`04` | 新 Client / 旧 Server | 若插件前后端短暂版本不一致（旧 Server 未注册新 RPC），调用方收到 RPC not found 错误并内联展示「请重启/重载插件服务端」，零崩溃 | `AC-13` | Client 异常边界单测 | 未验证（待实现） | 同仓单插件同包加载，重启即可对齐 |
| `CONTRACT-05`（`RepoChangesItemSchema` & `WorkspaceSummarySchema` 可选字段） | 旧 Client / 新 Server | 旧 Client Zod 解析默认剥离未知字段（含 `metaFingerprint`），行为零变化 | 一期只读回归 | `tests/schema.test.ts` | 静态核查（Zod 默认 strip） | 严禁把新增字段设为必填 |
| `CONTRACT-05` | 新 Client / 旧 Server | `canAmend` 缺失时默认 `false`（安全 fail-closed）；`worktreeHashes` 缺失时默认 `{}`；`metaFingerprint` 缺失时跳过该项比对不误触发失效 | `AC-04`, `08`, `09` | 前端纯函数缺省字段单测 | 未验证（待实现） | 缺省值保守降级 |
| `MultiRepoMeta.reviewedHashes` | 新旧插件交替读写历史工作区 | `shared/schema.ts:80` 在一期已预留 `reviewedHashes: z.record(z.string(), z.string()).default({})`，新写旧读、旧写新读均 100% 合法 | `AC-08`, `09` | 新旧元数据互读单测 | 静态核查（`shared/schema.ts:80`） | 保持键值为纯 `Record<string, string>` |
| `ui-store.v1`（`reviewCommentsByWorkspace`） | 旧快照 → 新代码 / 新快照 → 回滚旧代码 | 旧快照缺字段由 `sanitizeState` 回退 `{}`；回滚旧代码后旧 `sanitizeState` 忽略多余字段并保留其余所有 UI 偏好 | `AC-10`, `13` | 旧版 v1 JSON 反序列化单测 | 静态核查（`ui-store.ts:132-151`） | 不升级 storage key 版本号（保持 `.v1`） |
| `CONTRACT-06`（Paseo SDK 投递） | 新 Client / Paseo `0.18.1` vs 旧版 `<0.17.2` Daemon | `0.18.1` 正常支持人类 `steer`/`interrupt`；旧版 `<0.17.2` 若拒绝 `steer` 由 `try/catch` 捕获并保 `draft` 引导降级至新建会话或 `interrupt` | `AC-11`, `12` | Mock SDK 抛错降级单测 + 本机 `0.18.1` E2E | `0.18.1` 静态核查（`EVID-02`）；`<0.17.2` 待 Mock 验证 | 通用错误兜底，不依赖旧版特定错误码 |

---

## 7. 发布、回滚与向后兼容策略

### 7.1 依赖顺序与生效路径

```mermaid
flowchart LR
    P0["前置门禁：隔离前序 WIP / 独立 worktree 干净基线"] --> P1["T1：shared 契约 + git-exec 底座 + git-actions 引擎"]
    P1 --> P2["T2：provisioner 元数据双写 + git-watcher 即时广播 + index.server 接线"]
    P2 --> P3["T3：ui-store + review-comments-model + 3 弹窗 + Changes/Diff UI"]
    P3 --> P4["T4：全量 typecheck / 单测 / 临时仓集成测试 / 宽窄屏真浏览器 E2E"]
    P4 --> P5{"全部门禁与 CR 通过?"}
    P5 -->|否| R["阻断发布并定位修复"]
    P5 -->|是| P6["合并分支，Paseo 重载本地源码插件生效"]
```

### 7.2 回滚与零残留保障

- **生效机制**：`paseo-multi-repo` 以本地源码目录挂载于 Paseo（`~/.paseo/config.json`），无外部数据库迁移、无远端服务发布、无破坏性配置文件格式升级。
- **回滚路径**：若上线后发现阻断问题，直接 `git revert` / 切回合并前 commit 并重载 Paseo 插件即可完成回滚：
  - 已写入的 `workspace.metadata.multiRepo.reviewedHashes` 与 `.multi-repo.json` 符合一期 `MultiRepoMetaSchema v1`（`shared/schema.ts:80`），回滚后一期代码完全正常读取，无崩溃无脏数据；
  - 已写入的 `localStorage["paseo-multi-repo.ui-state.v1"].reviewCommentsByWorkspace` 会被旧版 `ui-store.ts` `sanitizeState` 静默忽略，不丢失折叠/视图偏好；
  - **不可逆外部副作用边界**：已执行的 `git commit`、`git push`、`discardFile`、`discardHunk` 及已发给 Agent 的消息属于开发者主动触发的本地 Git / 会话动作，插件代码回滚不会（也不应）撤回用户的 Git 历史或文件操作。

---

## 8. 测试接缝与可观测性

| 模块 / DEC/RISK | 既有与新增可控接缝 | 04 拟采用测试手段 | 可测 / 不可测边界 | 日志与脱敏规范 |
| --- | --- | --- | --- | --- |
| `server/git-exec.ts` & `git-actions.ts` / `DEC-03`, `RISK-02,03,04,08` | Node 临时目录真实 Git 仓 + 本地 `bare` remote + 自定义失败 `pre-commit` hook + 非默认 `pushRemote`/`remote.*.push`/`remote.*.mirror=true` 配置 + 含通配符文件名/目录/外指叶子 symlink 夹具 + 环境变量覆盖 `GIT_CONFIG_GLOBAL`（测试 `diff.noprefix=true`）+ 手工创建 `.git/index.lock` | `node --import tsx --test` 临时仓集成测试（每个用例独立 `mkdtemp` 并在 `after` 清理） | 可 100% 实测真实 Git 行为；无法在单测中模拟真实 GitHub/GitLab 网络鉴权（用含 token URL 的模拟 stderr 测脱敏） | 统一经 `sanitizeGitErrorMessage` 将 `://[^/\s:@]+:[^/\s@]+@`、`://[^/\s:@]+@`（仅当含敏感令牌形态如 `ghp_`/`oauth2` 等）与 `/Authorization\s*:\s*[^\r\n]+/gi` 替换为 `***` / `Authorization: [REDACTED]`（覆盖 RPC 返回、前端展示与服务端日志）；严禁打印完整代码 Diff 内容 |
| `server/provisioner.ts` & `git-watcher.ts` / `DEC-02,04`, `RISK-05,07` | 既有内存 Mock `ProvisionerPaseoApi` + `MultiRepoWatcherRegistry.watchWorkspace(..., { debounceMs, watchFs })` 注入点 | 并发 `Promise.all` 竞态单测 + `notifyWorkspace` 在 `inFlight=true` 时的加急耗时断言（验证 `<300ms` 而非等待 `>=350ms`）+ 双端 `metaFingerprint` 变更触发 `MULTI_REPO_WORKSPACES_QUERY_KEY` 失效验证 | 可精确测出 `urgentRerun` 绕过防抖与跨端已阅/Base 刷新；OS 级 `fs.watch` 极偶发内核事件延迟受宿主机负载影响 | 元数据双写回滚与 `pruneRepoReviewedHashes` 降级仅输出 `[paseo-multi-repo]` 结构化告警，含 `workspaceId`/`repoId` 不含文件内容 |
| `client/changes/review-comments-model.ts`、`ui-store.ts` & `client/web.ts` / `DEC-05`, `RISK-01,06` | 纯函数模块零宿主依赖；通过真实 `writeLocalJson` 进入并向底层 `window.localStorage.setItem` 注入 `QuotaExceededError`；Mock `workspaces.ref(ws).agents.create`（对齐 `PaseoWorkspaceAgentCreateOptions` / `PaseoAgentHandle`） | 覆盖路由 3 级优先级、运行态二次复核竞态、Mock Paseo SDK 断言零 `"queue"`/`initialPrompt` 调用、新建 Worker vs Lead 角色隔离、正文与上下文合成凭据脱敏与预览、`steer` 抛错保 `draft` 降级、旧 v1 快照升级、真实 `writeLocalJson` 配额溢出降级与下次恢复 | 纯逻辑与 SDK 边界 100% 断言覆盖；旧版 `<0.17.2` 真实 daemon 用 Mock 抛错替代 | 不向 `console` 输出用户批注全文与代码上下文 |
| `client/changes/*` 全链路 / `RISK-06,07` | `tests/client-icons.test.ts` AST 白名单扫描 + DOM 禁令静态检查 + Paseo isolated daemon Playwright 真浏览器 E2E | 宽屏（`1280x800`）与窄屏（`390x844`）双视口 E2E，实测全流程交互、`>=44px` 触控热区、无 Phase 1 只读文案 | 真实浏览器与真实 isolated daemon 端到端闭环 | E2E 产物与日志落独立临时目录，测试结束立即停止 daemon 并清理 |

---

## 9. Gate 3 与评审记录

- [x] `01-prd.md` 全部 `REQ-MRP2001-01`~`09`、`AC-MRP2001-01`~`13` 及 `02-impact-analysis.md` 全部 `IMP-MRP2001-01`~`08`、`RISK-MRP2001-01`~`09` 均已映射到 `DEC-MRP2001-01`~`05` 与 `CONTRACT-MRP2001-01`~`06`。
- [x] 架构图（系统上下文/容器/组件）分层清楚；三条核心时序图（Hunk 写操作+刷新、已阅双写+Commit 回收、Fix comments 路由+SDK 投递）覆盖正常、拒绝、竞态与部分失败边界。
- [x] 全部 DTO、错误码枚举、兼容矩阵、宽窄屏布局与经本机 Paseo 0.18.1 实测核实的图标白名单完整，无占位符。
- [x] 发布依赖顺序与零残留回滚边界明确，不作无证据的零停机或跨仓回滚承诺。
- [x] `qa`（`qa-codex-sol`）已复核可测性并据此独立定稿 `04-test-plan.md`。
- [ ] 独立 `cr`（`reviewer-codex-astra`）已正式只读评审并批准 Gate 3；`led` 已完成最终核验。

| 评审版本 / 01/02 基线 | 作者 | 评审人 / 独立性 | led 核验 / 必要用户决策 | 日期 | 结论及处置证据 | 审批对应版本 / 指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` / `01-prd.md v1.0`, `02-impact-analysis.md v1.0` | `fe` | 待 `reviewer-codex-astra`（独立只读 CR）评审；待 `qa-codex-sol` 可测性输入 | `DEC-MRP2001-01`~`05` 已由 `led` 拍板，业务范围已获用户确认（2026-11-30 20:51） | `2026-11-30` | `Draft`（初稿完成，待送审） | `待审批` |
| `v1.1` / `01-prd.md v1.1`, `02-impact-analysis.md v1.0` | `fe` | `qa-codex-sol`（可测性复核）；`reviewer-codex-astra`（独立只读 CR · R1） | `led` 依据 `04-test-plan.md` §6 收敛 `QA-01`~`QA-06` 后送审 R1 | `2026-11-30` | `ChangesRequested`（报告：[`/tmp/opencode/mrp2001-docs-cr-r1.md`](file:///tmp/opencode/mrp2001-docs-cr-r1.md)；涉 `P1-01`~`P1-09`） | 未审批（R1 指纹 `4372a7bf`，由 `v1.2` 替代） |
| `v1.2` / `01-prd.md v1.2`, `02-impact-analysis.md v1.1` | `fe` | `reviewer-codex-astra`（独立只读增量 CR · R2） | `led` 逐条拍板 `P1-01`~`P1-09` 后送审 R2 | `2026-11-30` | `ChangesRequested`（报告：[`/tmp/opencode/mrp2001-docs-cr-r2.md`](file:///tmp/opencode/mrp2001-docs-cr-r2.md)；`P1-05`/`07`/`08`/`09` 已关闭，残余 `P1-01`/`02`/`04`/`06`） | 未审批（R2 指纹 `07f04f17`，由 `v1.3` 替代） |
| `v1.3` / `01-prd.md v1.3`, `02-impact-analysis.md v1.2` | `fe` / `easy`（代修订） | 待 `reviewer-codex-astra`（独立只读增量 CR）复审 | 待 `led` 终核 | `2026-11-30` | `Draft`（已按 R2 闭环 `P1-01`/`02`/`04`/`06`/`10`，待 `qa-codex-sol` 同步 `04 v1.2` 后联审增量 CR） | `待审批` |
