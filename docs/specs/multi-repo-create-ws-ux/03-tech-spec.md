# 03 · 技术方案与服务契约：`paseo-multi-repo` 新建工作区重构与现场新增 Project

> 先读 [使用与来源索引](README.md)、[01 PRD](01-prd.md) 与 [02 影响分析](02-impact-analysis.md)。本文锁定架构边界、全部新增 RPC 契约、单/多仓自动命名与提交流程、组件设计与回滚方案。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 | `MRW-001` |
| 文档 ID / 模板修订 | `DOC-MRW001-03` / `v2.0` |
| 文档版本 / 状态 | `v1.1` / `InReview` |
| 作者 / 责任人 | `led`（总方案架构）+ `fe`（前端与 Plugin Server 细节核实） |
| 独立评审人 | `reviewer-codex-astra`（首轮 `v1.0` 已评，待 `v1.1` 增量复审） |
| 更新日期 | `2026-11-30` |
| 关联基线 | [01 PRD](01-prd.md) `v1.1`、[02 影响分析](02-impact-analysis.md) `v1.1`、[04 测试方案](04-test-plan.md) `v1.1` |

## 1. 系统构建块与运行时交互

### 1.1 组件近似架构图（Client + Plugin Server）

```mermaid
flowchart TB
    subgraph Client["paseo-multi-repo Client (React Native / Web)"]
        CWS["CreateWorkspaceScreen<br/>选仓置顶 · 自动单/多仓 · 折叠高级项"]
        ARM["AttachRepoModal"]
        RSS["RepoSetsScreen"]
        APM["AddProjectModal (公共组件)<br/>目录浏览 · 路径输入 · Git探测 · 注册"]
        BP["BranchPicker (公共组件)<br/>可搜索分支下拉 · 占用态标灰"]
        RU["repo-utils.ts<br/>自动命名 · 无冲突slug · 单/多仓入参"]
        US["ui-store.ts<br/>持久化 singleRepoIsolationMode"]
    end

    subgraph Shared["shared/ (零宿主依赖)"]
        SC["schema.ts (Zod 校验)"]
        RPC["rpc.ts (3 个新具名 RPC)"]
    end

    subgraph Server["paseo-multi-repo Server (运行于目标 Paseo Daemon 进程)"]
        IDX["index.server.ts"]
        PB["server/project-browser.ts (新增)<br/>browseDirectory / probeGitRepo / registerProject"]
        PRV["server/provisioner.ts (沿用)"]
    end

    CWS --> APM
    ARM --> APM
    RSS --> APM
    CWS --> BP
    CWS --> RU
    CWS --> US
    APM --> RPC
    RPC --> IDX
    IDX --> PB
    IDX --> PRV
```

### 1.2 「现场新增 Project → 单仓直开 / 建 Worktree」运行时时序

```mermaid
sequenceDiagram
    participant U as 开发者
    participant APM as AddProjectModal
    participant SRV as server/project-browser.ts
    participant CLI as 目标主机 Paseo CLI / Daemon
    participant CWS as CreateWorkspaceScreen

    U->>APM: 打开「新增本地项目」
    APM->>SRV: multi_repo.browse_directory({})
    SRV-->>APM: currentPath, quickRoots, entries(isGitRepo), truncated
    U->>APM: 浏览或粘贴目录路径（含子目录）
    APM->>SRV: multi_repo.probe_git_repo({ path }) (250ms 防抖)
    SRV-->>APM: isGitRepo, isSubdirectory, gitRoot, defaultBranch, alreadyRegistered
    U->>APM: 确认添加（若为子目录则确认注册 gitRoot）
    APM->>SRV: multi_repo.register_project({ path: targetPath, useGitRoot: true })
    SRV->>CLI: 先查 paseo.projects.list() 幂等命中；未命中则 execFile(paseo, [--home, ..., project, create, gitRoot, --json])
    CLI-->>SRV: { projectId, name, path }
    SRV-->>APM: { projectId, displayName, rootPath, alreadyRegistered }
    APM-->>CWS: onProjectAdded(...) 自动勾选新项目并关闭弹窗
    U->>CWS: 直接点击「创建并打开工作区」或「打开本地工作区」
    alt 单仓 local
        CWS->>CLI: paseo.workspaces.open(repoRoot) -> navigation.openWorkspace
    else 单仓 branch-off / checkout-branch
        CWS->>CLI: projects.ref?.createWorkspace(...) 或降级 workspaces.create(...)
    else 多仓 (>=2 仓或模板)
        CWS->>SRV: multi_repo.create_workspace(...)
    end
```

## 2. 关键技术决策（DEC）

| DEC ID | 决策项 | 选定方案 | 理由与取舍 | 关联 REQ / RISK |
| --- | --- | --- | --- | --- |
| `DEC-MRW001-01` | 新增 3 个 RPC 采用独立具名导出，不改动 `multiRepoContracts` | 在 `shared/rpc.ts` 独立导出 `browseDirectoryRpc`、`probeGitRepoRpc`、`registerProjectRpc`，命名严格遵循 `multi_repo.<snake_case>` | 沿用 `resolveGitProjectsRpc` 先例，完全兼容 `tests/schema.test.ts` 对 `multiRepoContracts` 10 项的契约断言 | `IMP-MRW001-02` |
| `DEC-MRW001-02` | 服务端 `registerProject` 先 `paseo.projects.list()` 幂等查重，未命中再 `execFile` 调 `paseo project create`（缺 `PASEO_HOME` fail-closed） | 先比对 `realpathSafe(projectRootPath)`；未注册时**必须先校验 `process.env.PASEO_HOME?.trim()` 非空**（缺失/空白立即返回可识别错误且 CLI 调用数为 0），已知时调用 `process.env.PASEO_CLI \|\| "paseo"` 显式传 `--home <PASEO_HOME>` 且仅在环境副本中 `delete env.PASEO_HOST` | 避免重复起子进程，彻底阻断缺 home 回落默认实例误写，同时规避 `TARGET_AMBIGUOUS` 与 isolated E2E 串写 `~/.paseo` 风险 | `REQ-MRW001-04,05`, `RISK-MRW001-01` |
| `DEC-MRW001-03` | 目录浏览仅用并发受限 `fs.access(".git")` 标记 Git 仓，不做全列表 `git rev-parse` | `browseDirectory` 最多返回 200 项，并发度 16 探测 `.git`；仅当前目标路径走 `probeGitRepo`（250ms 防抖 + 3s 超时） | 兼顾列表直观标识与 `<500ms` 响应体验，避免大目录拉起 200 个 git 进程 | `REQ-MRW001-04`, `RISK-MRW001-02` |
| `DEC-MRW001-04` | 单仓 `branch-off` 与 `checkout-branch` 补齐 `refName` 且 `checkout` 映射准确枚举 | `branch-off` 传 `action: "branch-off", refName: baseBranch, baseBranch, branchName`；`checkout-branch` 传 `action: "checkout", refName: branch`；`projectRef` 未就绪时回退 `paseo.workspaces.create` | 修复宿主实际读 `refName` 的契约差异，消除新注册项目异步推送竞态 | `REQ-MRW001-03`, `RISK-MRW001-03,04` |
| `DEC-MRW001-05` | 保留 `slugifyTitle` 原语义，新增无冲突自动标识函数 | 新增 `generateAutoSlug(now?, rand?)` 生成 `ws-MMDD-<4位[a-z0-9]>`，`resolveWorkspaceSlug(title, autoSlug)` 仅在标题含有效 ASCII 段时用 slugified 标题，空串/纯中文回退 `autoSlug` | 不破坏已有 `slugifyTitle` 导出契约，彻底解决纯中文标题撞固定 `multi-ws` 问题 | `REQ-MRW001-02`, `IMP-MRW001-05` |
| `DEC-MRW001-06` | 单仓隔离模式记忆写入 `client/store/ui-store.ts` | 新增 `singleRepoIsolationMode: "branch-off" \| "local" \| "checkout-branch"`（默认 `"branch-off"`）及 `setSingleRepoIsolationMode` | 复用既有跨平台安全持久化机制，不污染 host 级 `pluginSettings` | `REQ-MRW001-03`, `IMP-MRW001-04` |

## 3. 服务与数据契约（CONTRACT）

### 3.1 `CONTRACT-MRW001-01`：`multi_repo.browse_directory`

- **注册名**：`browseDirectoryRpc`（`"multi_repo.browse_directory"`）
- **Input Schema (`BrowseDirectoryInputSchema`)**：
  ```ts
  z.object({
    path: z.string().max(4096).optional(), // 省略或空串默认进入 os.homedir()
    query: z.string().max(256).optional(), // 子目录名大小写不敏感子串过滤
    showHidden: z.boolean().optional().default(false),
    limit: z.number().int().min(1).max(200).optional().default(200),
  })
  ```
- **Output Schema (`BrowseDirectoryOutputSchema`)**：
  ```ts
  z.object({
    currentPath: z.string().min(1),
    parentPath: z.string().min(1).nullable(),
    sep: z.string().min(1),
    quickRoots: z.array(z.object({ label: z.string().min(1), path: z.string().min(1) })),
    entries: z.array(z.object({
      name: z.string().min(1),
      path: z.string().min(1),
      isGitRepo: z.boolean(),
    })),
    truncated: z.boolean(),
    errorCode: z.enum(["not_found", "not_directory", "permission_denied"]).nullable(),
    message: z.string().nullable(),
  })
  ```
- **规则**：
  - `quickRoots` 动态探测存在目录：优先 `~`（`主目录`），其次已有 Paseo Git 项目的去重父目录（最多前 4 个高频父目录），以及常见代码目录（`~/Desktop`, `~/Projects`, `~/projects`, `~/code`, `~/workspace`, `~/dev`, `~/src` 中实际存在者），总计去重后返回不超过 8 个；
  - 过滤 `\0` 控制字符；默认跳过 `.` 开头目录及 `node_modules`（`showHidden: true` 时仍跳过 `.git`）；
  - 单条目 `stat` 报错（坏 symlink / 无权限）静默跳过；目录本身 `ENOENT`/`ENOTDIR`/`EACCES`/`EPERM` 时返回结构化 `errorCode`（`EACCES`/`EPERM` 统一映射为 `permission_denied`）与中文 `message`（不抛 500 导致前端整页报错）。

### 3.2 `CONTRACT-MRW001-02`：`multi_repo.probe_git_repo`

- **注册名**：`probeGitRepoRpc`（`"multi_repo.probe_git_repo"`）
- **Input Schema (`ProbeGitRepoInputSchema`)**：`z.object({ path: z.string().trim().min(1).max(4096) })`
- **Output Schema (`ProbeGitRepoOutputSchema`)**：
  ```ts
  z.object({
    inputPath: z.string(),
    resolvedPath: z.string(),
    exists: z.boolean(),
    isDirectory: z.boolean(),
    isGitRepo: z.boolean(),
    isSubdirectory: z.boolean(),
    gitRoot: z.string().nullable(),
    repoName: z.string().nullable(),
    defaultBranch: z.string().nullable(),
    alreadyRegistered: z.boolean(),
    existingProjectId: z.string().nullable(),
    errorCode: z.enum(["not_found", "not_directory", "permission_denied", "not_git_repo", "root_forbidden"]).nullable(),
    message: z.string().nullable(),
  })
  ```
- **规则**：
  - 拒绝包含 `\0` 的路径；展开 `~` 并 `path.resolve`；先通过 `fs.stat` 校验存在且为目录（`ENOENT`→`not_found`、`!isDirectory`→`not_directory`、`EACCES`/`EPERM`→`permission_denied`）；
  - **先取 `realpath` 再做卷根校验（防符号链接绕过）**：对存在的目录调用 `fs.realpath(resolved)` 得到规范路径 `realPath`，校验 `path.parse(realPath).root === realPath` 时直接返回 `errorCode: "root_forbidden"`（零 Git 调用）；目录浏览的上级导航仍可正常浏览根目录本身；
  - 对规范路径 `realPath` 执行 `execFile("git", ["-C", realPath, "rev-parse", "--show-toplevel"])`（3s 超时）探测 Git 根目录；取得 `toplevel` 后同样经 `fs.realpath` 规范化为 `realGitRoot` 并再次校验 `path.parse(realGitRoot).root === realGitRoot`（若命中同样返回 `errorCode: "root_forbidden"`，禁止后续查重或注册）；
  - 对比 `realPath !== realGitRoot` 判定 `isSubdirectory`；
  - 若为合法 Git 仓，用轻量 git 命令获取 `defaultBranch`（优先 `symbolic-ref --short refs/remotes/origin/HEAD` 去掉 `origin/`，其次 `rev-parse --abbrev-ref HEAD`，失败回退 `null`）；同时比对 `context.paseo.projects.list()` 判断 `alreadyRegistered` 与 `existingProjectId`。

### 3.3 `CONTRACT-MRW001-03`：`multi_repo.register_project`

- **注册名**：`registerProjectRpc`（`"multi_repo.register_project"`）
- **Input Schema (`RegisterProjectInputSchema`)**：
  ```ts
  z.object({
    path: z.string().trim().min(1).max(4096),
    useGitRoot: z.boolean().optional().default(true),
  })
  ```
- **Output Schema (`RegisterProjectOutputSchema`)**：
  ```ts
  z.object({
    projectId: z.string().min(1),
    displayName: z.string().min(1),
    rootPath: z.string().min(1),
    alreadyRegistered: z.boolean(),
    resolvedFromSubdirectory: z.boolean(),
  })
  ```
- **执行流程（Fail-Closed）**：
  1. 调用 `probeGitRepo` 校验：非存在目录 / `root_forbidden`（含符号链接指向卷根及探测返回卷根） / `not_git_repo` 一律抛明确业务错误且 CLI 调用为 0；若 `isSubdirectory && !useGitRoot` 抛错误要求显式切根；否则令 `targetRoot = probe.gitRoot`（已 `realpath` 规范化且再次确认非文件系统卷根）并置 `resolvedFromSubdirectory = probe.isSubdirectory`。
  2. 若 `probe.alreadyRegistered && probe.existingProjectId`，直接返回 `{ projectId: probe.existingProjectId, displayName: probe.repoName ?? basename(targetRoot), rootPath: targetRoot, alreadyRegistered: true, resolvedFromSubdirectory }`（不启动 CLI）。
  3. 校验当前实例 `const paseoHome = env.PASEO_HOME?.trim()`：**若缺失或空白，fail-closed 直接抛出明确错误（如「无法确定当前 Paseo Daemon home 目录（缺少 PASEO_HOME），已阻止注册」），CLI 调用数为 0**；仅当 `paseoHome` 非空时构造子进程环境副本（`const childEnv = { ...env }; delete childEnv.PASEO_HOST`）并执行 `execFile(paseoBin, ["--home", paseoHome, "project", "create", targetRoot, "--json"], { env: childEnv, timeout: 15_000, windowsHide: true })`，解析 JSON 返回并校验非空 `projectId` 与 `path`；非 0 退出或 JSON 解析异常抛出包含 stderr 摘要的明确错误。

### 3.4 `CONTRACT-MRW001-04`：前端自动命名与单仓提交工具（`client/wizard/repo-utils.ts`）

- `deriveWorkspaceKind(repoCount: number, selectedSetId?: string): "empty" | "single" | "multi"`
  - `repoCount === 0` → `"empty"`；`repoCount === 1 && !selectedSetId` → `"single"`；其余（`repoCount >= 2` 或套用了含 1 仓在内的仓库组模板 `Boolean(selectedSetId)`）→ `"multi"`。
- `generateAutoSlug(now = new Date(), randomSuffix?: string): string`
  - 返回严格匹配 `^ws-\d{4}-[a-z0-9]{4}$` 的 `ws-${MM}${DD}-${4位小写字母数字}`（字符集 `abcdefghijklmnopqrstuvwxyz0123456789`，满足 `SafeSlugSchema`）。
- `resolveUniqueAutoSlug(takenBranches: ReadonlySet<string>, options?: { prefix?: string; now?: Date; nextSuffix?: () => string; maxAttempts?: number; takenSlugs?: ReadonlySet<string> }): { ok: true; slug: string } | { ok: false; error: string }`
  - 每次候选均严格保持 `ws-MMDD-<4位小写字母数字>` 格式（**禁止超长追加时间戳片段**）；逐次校验 `candidate` 不命中 `takenSlugs` 且 `${prefix}${candidate}` 不命中 `takenBranches`（大小写不敏感），默认最多尝试 `maxAttempts = 10` 次；若有限次全部耗尽，返回 `{ ok: false, error: "自动生成无冲突分支名失败，请展开高级设置手动指定分支或目录名" }` 并保留用户全部已填/已选状态。
- **提交时仅目录撞名 / 并发分支占用自动换名重试（仅限自动生成值）**：
  - `server/provisioner.ts` 独占创建 `<baseDir>/<slug>` 遇 `EEXIST` 时（在创建任何 worktree 之前，零副作用），及 worktree 分支占用回滚后，错误文案带可辨识前缀/标识（如 `[SLUG_CONFLICT]` / `[BRANCH_CONFLICT]` 或已有明确目录已存在/分支已占用错误）；
  - 前端 `handleSubmit` 仅当本次 `slug` 与分支均为自动生成（用户未手动改写 slug 或 branch）且确认异常属于可重试的目录已存在或分支占用（零副作用/已回滚）时，自动调用 `resolveUniqueAutoSlug`（将失败的 `slug` 加入 `takenSlugs`）生成新的合法 `ws-MMDD-<4位>` 候选重新提交（最多重试 3 次）；若 3 次均耗尽，则停止重试、保留全部表单输入并展示明确失败提示。
- `resolveWorkspaceSlug(title: string, autoSlug: string): string`
  - 若 `title.trim()` 经 ASCII 规整后得到非空且满足 `SafeSlugSchema` 的字符串，返回该字符串；否则返回 `autoSlug`（彻底避免中文回退固定 `"multi-ws"`）。
- `resolveDefaultBranchName(slug: string, prefix = "feat/"): string`
  - 若 `prefix` 非空返回 `${prefix}${slug}`，否则返回 `slug`。
- `resolveDefaultWorkspaceTitle(...)`:
  - 单仓 `checkout-branch` 且已选分支 → `${repoName} · ${checkoutBranch}`；
  - 单仓 `branch-off` / `local` → `${repoName}`；
  - 多仓 → `selectedSetName?.trim()` 优先，其次 2 仓 `${r1} + ${r2}`，≥3 仓 `${r1} 等 ${count} 仓`。
- `buildSingleRepoWorkspaceCreateInput(...)`:
  - 扩展可选参数 `isolationMode?: "branch-off" | "checkout-branch"`（默认 `"branch-off"` 兼容旧调用）；
  - `branch-off`：`{ title, source: { kind: "worktree", cwd: repoRoot, projectId, action: "branch-off", refName: baseBranch, baseBranch, branchName: branch, ...(slug ? { worktreeSlug: slug } : {}) } }`；
  - `checkout-branch`：`{ title, source: { kind: "worktree", cwd: repoRoot, projectId, action: "checkout", refName: branch, ...(slug ? { worktreeSlug: slug } : {}) } }`。

## 4. 前端交互与组件布局规格

### 4.1 `CreateWorkspaceScreen.tsx` 重构布局（由上至下）

1. **顶部标题栏**：标题「新建工作区」，右侧根据 `derivedKind` 动态显示紧凑状态徽标（`未选仓库` / `单仓库工作区` / `多仓库聚合 · N 仓`）。
2. **第 1 区 · 选择仓库（置顶核心区）**：
   - 标题行右侧提供 **`+ 新增本地项目`** 按钮（弹出 `AddProjectModal`）与已选统计（`已选 N 个 · 清空`）。
   - 若存在 Repository Sets，一行横向紧凑 Chip 展示常用仓库组（点选即批量选中该组进入多仓态，再次点击取消）。
   - 实时搜索框（`搜索本地 Git 仓库名或路径...`）+ 仓库多选列表（勾选 1 仓即单仓态，勾选 ≥2 仓自动多仓态；若某仓库刚通过 `AddProjectModal` 新增但尚未同步进 `useProjects` 快照，也以临时置顶选中项正常渲染不闪烁）。
3. **第 2 区 · 精简模式配置（仅当 `selectedRepos.length > 0` 显示）**：
   - **当 `derivedKind === "single"`（单仓极简流）**：
     - 三段式切换控件：`新建 Worktree 分支`（默认）｜`直接打开本地目录`｜`检出已有分支`（切换立即持久化到 `ui-store`）。
     - 若选 `直接打开本地目录`：仅展示目录路径提示「将直接复用或打开该本地目录工作区（不创建新分支）」，**无任何分支或高级表单**。
     - 若选 `检出已有分支`：展示 `BranchPicker`（支持搜索过滤本地/远端分支，已被 worktree 占用的分支标灰禁用并展示占用路径，自动预选首个可用非默认分支）+ 可折叠「高级设置（可选：标题 / 目录名）」。
     - 若选 `新建 Worktree 分支`：一行简洁摘要预览（`标题：<自动或自定义> · 分支：feat/... · 基于：<defaultBranch>`）+ 可折叠「高级设置（可选：标题 / 目标分支 / 基准分支 / 目录名）」（**彻底无 `alias`、无重复分支框**）。
   - **当 `derivedKind === "multi"`（多仓精简流）**：
     - 可选「工作区标题」输入框（placeholder 提示留空自动生成的标题，**不阻塞提交**）+ 一行简洁摘要预览（`目录：~/.paseo/multi-workspaces/<slug> · 统一分支：feat/<slug>`）。
     - 可折叠「高级设置（统一分支 / 目录名 / 各仓基准与别名覆写 / 保存为仓库组）」，默认折叠。
   - **隐藏冲突兜底提示**：若折叠高级区内发生任何分支占用冲突或校验错误，主提交栏上方直接展示醒目警告卡片，附带「一键避冲突（更换后缀）」与「展开高级设置」快捷按钮。
4. **底部主操作栏**：
   - 单仓 `local` 模式：主按钮文案「打开本地工作区」，无需等待 `listBranchesRpc`，点击直接调用 `paseo.workspaces.open(repoRoot)` + `navigation.openWorkspace`。
   - 其余模式：主按钮文案「创建并打开工作区」；提交失败保持全部状态并在原页提示错误。

### 4.2 三处复用 `AddProjectModal` 的回调约定

- `CreateWorkspaceScreen`：将新注册项目幂等加入 `selectedRepos`（已存在则保持选中，不误取消勾选），触发轻提示。
- `AttachRepoModal`：直接调用 `handleSelectProject({ projectId, repoRoot, displayName })` 自动选中该待追加仓库。
- `RepoSetsScreen`：幂等加入 `draftRepos`（若已在 `draftRepos` 中保持勾选，不反转取消）。

## 5. 发布与回滚策略

- **加载与生效**：本插件为目录源码直接挂载（`~/.paseo/config.json`），改动在 `npm run typecheck && npm test` 与真实浏览器 E2E 全绿后由 Paseo 热加载或重载生效，不修改任何数据库表或不可逆文件格式。
- **回滚**：无不可逆持久化迁移（`ui-store.ts` 仅新增可选字段 `singleRepoIsolationMode`，旧版本会安全忽略）；若需回滚仅需 `git checkout` / 回退对应提交即可零残留恢复。

## 6. Gate 3 评审记录

| 评审版本 | 关联基线 | 作者 | 评审人/独立性 | 日期 | 结论 | 问题/处置 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` | `01/02 v1.0` / `0bcd924` | `led` / `fe` | `reviewer-codex-astra`（独立只读 CR） | `2026-11-30` | `ChangesRequested` | [CR 报告](/tmp/opencode/mrw001-docs-cr.md) 提出 `P1-01`、`P1-02`、`P1-04`、`P2`（`2d46936a...`，已由 `v1.1` 替代） |
| `v1.1` | `01/02 v1.1` / `e6d6a08` | `led` / `fe` | 待 `reviewer-codex-astra` 增量只读复审 | `2026-11-30` | `InReview` | 已闭环 `P1-01`（缺 `PASEO_HOME` fail-closed）、`P1-02`（严格 4 位后缀 + 目录撞名有限重试 + 耗尽报错）、`P1-04`（输入与仓根双 `realpath` 卷根校验）、`P2`（`EPERM` 映射） |
