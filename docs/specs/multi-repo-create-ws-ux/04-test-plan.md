# 04 · 独立测试方案与用例设计

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / 文档 ID | `MRW-001` / `DOC-MRW001-04` |
| 版本 / 状态 / 作者 | `v1.1` / `InReview` / `qa-codex-sol`（独立 QA 起草 `v1.0`；`led` 按 CR `P1-01..04` 同步修订 `v1.1` 待增量复审） |
| 关联基线 | [01 PRD](01-prd.md)、[02 影响分析](02-impact-analysis.md)、[03 技术方案](03-tech-spec.md) 均为 `v1.1`，源码基线 `e6d6a08` |
| 本次入口核查 | 当前 checkout `e6d6a08`，`0bcd924..e6d6a08` 在 `paseo-multi-repo/` 下无文件差异 |
| 评审门禁 | Gate 4，`v1.0` 已由 `reviewer-codex-astra` 评审，待 `v1.1` 增量只读复审及 `led` 核验 |

### 0.1 独立可测性审视

| AC | 可测性结论与判据 |
| --- | --- |
| `AC-MRW001-01` | 仓库数量、搜索、清空、双仓模板、1 仓模板和旧参数均可判定。01 与 03 已明确手选 1 仓走 `single`，套用 1 仓或双仓模板走 `multi` 并保留 `setId`，退出模板后重新按实际勾选数推导（见 `TC-MRW001-01/13`）。 |
| `AC-MRW001-02` | 从已打开的空向导起，只勾选仓库并点击主按钮。以控件可用、工作区 ID、实际标题和 Git 分支判定。 |
| `AC-MRW001-03` | 01 与 03 已明确自动生成候选严格保持 `ws-MMDD-<4位小写字母数字>` 格式，前端按 `takenBranches`/`takenSlugs` 有限次重试，多仓提交仅对自动生成 slug 遇零副作用目录 `EEXIST` 或分支占用自动换后缀重试（最多 3 次），耗尽则保留输入并报错（见 `TC-MRW001-01/15`）。 |
| `AC-MRW001-04` | 以真实工作区 ID 和 Git 状态判定复用及检出。分支查询未完成的场景由可控 Promise 验证，防止自然响应速度掩盖阻塞。 |
| `AC-MRW001-05` | 用超过 4 个可搜索的分支，实际选中本地/远端结果并验证 worktree 起点。其中远端分支在本地无同名分支。 |
| `AC-MRW001-06` | 以浏览器勾选状态、目标 daemon Project ID 和立即创建结果判定。推送竞态和失败重试用可控替身复现。 |
| `AC-MRW001-07` | 判定错误类别、按钮状态、规范化根路径和 Project ID 复用。非 Git 提示文案在 01 各处有差异，断言语义和阻止提交。 |
| `AC-MRW001-08` | 三处可分别通过真实浏览器验证自动选中。复用同一组件由源码核查确认。 |
| `AC-MRW001-09` | 551 个子目录兼顾 AC 的 `>250` 与 PRD NFR 的 `>500`。`<500ms` 在本地 SSD 单独计时，权限拒绝通过注入稳定复现。 |
| `AC-MRW001-10` | 命令退出码、逐用例报告与清理结果可判定。现有 E2E 为一期 Case 1–5，入口结果部分仅记详情，需补齐本矩阵断言后再作为 MRW-001 验收。 |

## 1. 测试分层与边界

```mermaid
flowchart TB
    subgraph A[单测]
        U[真实命名函数、store、提交逻辑和输入校验]
        U --> M[受控时钟与随机、内存存储、Paseo Client 与分支请求替身]
        S[真实项目浏览与注册逻辑] --> F[真实临时目录或注入权限错误]
        S --> D[execFile 与 Paseo API DI 替身]
    end
    subgraph B[服务端集成]
        W[真实 RPC schema 与已注册 handler] --> P[真实项目浏览和注册模块]
        P --> G[真实临时文件系统与 Git]
        P --> T[Paseo API 与注册 CLI 结果替身]
    end
    subgraph C[真实浏览器 E2E]
        C1[真实 Chrome 由 Playwright 驱动] --> C2[Paseo Web 与插件 UI]
        C2 --> C3[回环 isolated daemon 和真实插件进程]
        C3 --> C4[真实 Git、Paseo CLI、临时 home 和测试仓]
    end
```

- 服务端集成从注册过的 RPC handler 进入并校验输入、输出 schema。Paseo 注册 CLI 的真实路由、数据落点与浏览器导航由 E2E 证明。
- 真实浏览器验收沿用仓库的 Chrome + Playwright 脚本。以界面可访问角色和名称定位，关键操作后同时校验界面与目标 daemon 的 ID 或 Git 状态。以状态条件等待响应。

## 2. 数据、替身与清理

| ID | 构造与用途 |
| --- | --- |
| `DATA-MRW001-01` | 单测／集成每例 `mkdtemp`。用本地 Git 身份在 `main` 建初始提交，创建 `src/nested`、非 Git 目录、普通文件和缺失路径。以软链接指向仓根验证 `realpath` 幂等，并建指向文件系统卷根 `/` 的符号链接（或等价 `realpath` 替身）验证 `root_forbidden`。为默认分支优先级准备本地 bare `origin`、不同于当前 `HEAD` 的 `origin/HEAD`。 |
| `DATA-MRW001-02` | 在本地 SSD 临时父目录下创建 `d000`–`d550` 共 551 个可见子目录，另放隐藏目录、`.git`、`node_modules`、普通文件和坏软链接。在一条可见子目录放置 `.git` 标记。目录大小与权限用例独立运行。 |
| `DATA-MRW001-03` | E2E 每次运行分配唯一 `RUN_ID`、空闲 `127.0.0.1` 端口、`TMP_PASEO_HOME` 和 `TEMP_REPO_ROOT`。设置 `workspaceBaseDir` 到临时 home 内，禁用 relay，仅加载当前 checkout 的插件。使用新 Chrome context。将 `svc-a`、`svc-b`、`single-svc` 预注册至临时实例，准备 `svc-a` + `svc-b` 的双仓模板及仅含 `svc-a` 的单仓模板。各仓使用本地 bare remote。 |
| `DATA-MRW001-04` | 在 `DATA-MRW001-03` 中另建带提交的 `new-${RUN_ID}`、`attach-${RUN_ID}`、`set-${RUN_ID}` 三个未注册 Git 仓，包含 `new-${RUN_ID}/src/nested`，并建外部 `not-a-repo/` 与普通文件。登记各路径的 `realpath`，在开始用例前通过临时实例项目列表确认均未注册。 |
| `DATA-MRW001-05` | 在 `single-svc` 准备 `main`、`base/custom`、`feat/local-only`、`feat/occupied` 和至少两个其他本地分支，使 `base/custom` 的提交与 `main` 不同。创建仅在 `origin` 存在的 `feat/remote-only`，更新 remote-tracking ref 并确认本地无同名分支。用临时 worktree 占用 `feat/occupied`。在 `svc-a`、`svc-b` 分别准备区别于 `main` 的基准分支和一条已占用的目标分支。另建并预注册两个路径不同、basename 相同的临时 Git 仓验证默认别名。 |
| `MOCK-MRW001-01` | `execFile` 记录 executable、独立 argv、`timeout`、`shell` 和筛选后的 env；按用例返回成功输出、无效 JSON、非零退出或超时。集成测只将 Paseo 注册 CLI 分支替换为假响应，其余 Git 调用委托真实 `execFile`。 |
| `MOCK-MRW001-02` | `paseoApi.projects.list` 返回空列表、相同根目录的 Project 或既有 Project；`workspaces.create` 可记录工作区状态或注入失败。模拟清单状态按用例重置。 |
| `MOCK-MRW001-03` | 以内存替代浏览器存储，固定日期及后缀。Client SDK 替身记录 `projectRef.createWorkspace`、`workspaces.create/open`、导航等调用；可保持项目快照不更新和分支 Promise 未完成。 |
| `MOCK-MRW001-04` | 仅对目标路径注入 `EACCES`／`EPERM` 或对单条目注入 `stat` 失败。用可释放的 `fs.access` 调用屏障记录 `.git` 探测峰值。 |

单测与集成在 `afterEach` 释放挂起 Promise，恢复时钟、存储、DI 和修改过的进程环境，关闭服务句柄，删除各例持有的 `mkdtemp` 目录并验证不存在。涉及环境变量的用例用 DI 或同进程串行隔离。

E2E 将清理覆盖到 daemon 启动开始及浏览器初始化之前。任何失败都进入 `finally`，包括 daemon 已启动但插件就绪检查失败。关闭浏览器，停止本次 `--home` 的 daemon，确认对应 PID 退出且端口可重新绑定，再通过路径守卫清理本次 `TMP_PASEO_HOME`、`TEMP_REPO_ROOT` 及其他实际创建的临时路径。证据目录保留报告、截图和 trace。关闭、端口与临时目录删除均须在报告中单独断言。

### 2.1 `U4` 的实测证据

1. 启动前，对真实 `~/.paseo` 只读记录存在状态、项目/工作区持久化文件及配置的内容摘要、`multi-workspaces` 目录清单。执行 `TC-MRW001-23` 时确认这些状态在对照窗口无外部更新。验收命令仅连接临时 daemon，真实目录取证使用本地只读文件操作。
2. **首次触发任何注册前的硬门槛**：插件处于 `running` 后，先确认监听临时端口的 daemon PID 与它启动的 `paseo-multi-repo` 插件进程 PID，读取插件进程环境中的 `PASEO_HOME` 并以 `realpath` 核对与 `TMP_PASEO_HOME` 严格相等；**若取证失败或路径不相等，立即中止测试、记录失败/阻塞并走 `finally` 清理，严禁继续触发注册**。报告仅留 PID、路径和相等结果。
3. `TC-MRW001-23` 复用 `TC-MRW001-18` 对唯一未注册仓 `new-${RUN_ID}` 的同一次真实浏览器注册作为被测事件（按序先过硬门槛再执行 `TC-MRW001-18` 并复核 `TC-MRW001-23`）。用带显式 `--home <TMP_PASEO_HOME>` 的 `paseo project ls --json` 核对 Project ID、根路径及唯一性。在清理前后分别复核真实 `~/.paseo` 的记录，确认配置和项目/工作区数据无测试引入的变化，且真实目录未出现本次唯一的 Project 标识、根路径或工作区。真实 home 在运行前不存在时，运行后须仍不存在。
4. 报告记录插件环境取证、临时实例注册结果、真实 home 前后摘要和清理结果。任一证据缺失或宿主并发写入使差异无法归因时记 `阻塞`。确认错写或路径不匹配时记 `失败`。

## 3. 可追溯用例矩阵

追溯列中的 `AC`、`RISK`、`CONTRACT` 与编号分别对应 `AC-MRW001-*`、`RISK-MRW001-*`、`CONTRACT-MRW001-*`。数据列中的 `D`、`M` 对应 `DATA-MRW001-*`、`MOCK-MRW001-*`。每个证据槽保存本次命令或浏览器报告位置、实际结果及必要的可判定取值。

| 用例 / 分层 | 追溯 | 前置 | 步骤与通过断言 | 执行证据 |
| --- | --- | --- | --- | --- |
| `TC-MRW001-01` 单测 · 形态与自动命名及冲突耗尽 | AC 01–03、CONTRACT 04 | M03 | 用 0、1、2 个仓、1 仓 `setId` 及双仓 `setId` 调 `deriveWorkspaceKind`，依次得 `empty`、`single`、`multi`、`multi`、`multi`。固定日期 11 月 30 日与可控后缀序列，验证空白/纯中文标题返回 `ws-1130-<4位>`，ASCII 标题 `Fix API` 返回 `fix-api`；默认分支为 `feat/<slug>`，空前缀返回 `<slug>`；标题分别为仓库名、`仓库名 · 分支`、模板名、`仓1 + 仓2`、`仓1 等 3 仓`。固定后缀序列分别验证：① 分支已在 `takenBranches` 时换下一合法 4 位后缀成功；② 仅聚合目录 `EEXIST` 时自动生成值最多重试 3 次换合法 4 位后缀成功且既有目录无损；③ 有限次均耗尽返回 `{ ok: false, error }` 且绝不产生超长时间戳后缀。 | `EVID-MRW001-01` · 未执行 |
| `TC-MRW001-02` 单测 · 模式记忆 | AC 04、10 | M03 | 读取无新字段的旧存储快照和带非法枚举的快照，均回退 `branch-off` 并保留其他有效字段。写入 `local` 和 `checkout-branch` 后分别重建 store，期望读回最后值。 | `EVID-MRW001-02` · 未执行 |
| `TC-MRW001-03` 单测 · 单仓 SDK 入参 | AC 04–05、RISK 03、CONTRACT 04 | D01、M03 | 调用 `buildSingleRepoWorkspaceCreateInput`。省略模式时校验 `{ kind: "worktree", action: "branch-off", refName: "base/custom", baseBranch: "base/custom", branchName, cwd, projectId }`。对检出模式校验 `action: "checkout"`、`refName` 等于选中分支，且无新建分支参数。两个模式均检查传入的 `worktreeSlug` 被透传，省略时该字段缺席。 | `EVID-MRW001-03` · 未执行 |
| `TC-MRW001-04` 单测 · 项目推送竞态 | AC 06、RISK 04 | M03 | 模拟注册成功后冻结 `useProjects` 快照，将新 Project 交给向导并立即提交。新项保持勾选，`projectRef` 未就绪时调用一次 `workspaces.create`，沿用返回的 Project ID 和仓根，跳转到 SDK 返回的工作区。再发布同 ID 的项目列表，选项仅有一条且保持勾选。另测已有 `projectRef` 时只走引用创建入口。 | `EVID-MRW001-04` · 未执行 |
| `TC-MRW001-05` 单测 · 本地打开独立于分支查询 | AC 04、RISK 06 | D01、M03 | 让 `listBranchesRpc` Promise 保持 pending，进 `local` 后立即点击主按钮。断言在释放 Promise 之前已发起一次 `workspaces.open(repoRoot)` 并导航到返回的 ID，未调用 worktree 创建接口。 | `EVID-MRW001-05` · 未执行 |
| `TC-MRW001-06` 服务端集成 · RPC 接线与 schema | AC 06–07、09–10、CONTRACT 01–03 | D01、M01–02 | 启用 `index.server.ts` 注册入口，调用并校验 `multi_repo.browse_directory`、`multi_repo.probe_git_repo`、`multi_repo.register_project` 的输入与输出。验证目录 `limit` 的边界、`query` 的长度限制、probe/register 空白路径及超长路径被拒；验证 `limit=200`、`showHidden=false`、`useGitRoot=true` 的默认值，以及 `multiRepoContracts` 仍为既有 10 项。 | `EVID-MRW001-06` · 未执行 |
| `TC-MRW001-07` 服务端集成 · 浏览、筛选与错误 | AC 06–07、09、CONTRACT 01 | D01–02、M02、M04 | 省略 `path` 时确认默认进入当前测试用户的 home。浏览夹具目录和上级，校验 `currentPath`、`parentPath`、`sep`。用大小写不同的查询检索同一目录，断言文件、坏链、`node_modules`、自定义隐藏目录默认不出现。打开 `showHidden` 后自定义隐藏目录可见、`.git` 跳过。核对有效快捷根去重且最多 8 个、项目父目录最多 4 个、不存在的快捷目录缺席。缺失路径、文件和权限拒绝分别返回 `not_found`、`not_directory`、`permission_denied` 与可显示文案。 | `EVID-MRW001-07` · 未执行 |
| `TC-MRW001-08` 单测 · 大目录容量、并发与计时 | AC 09、RISK 02、CONTRACT 01 | D02、M01、M04 | 默认浏览 551 个子目录，断言最多 200 条、`truncated=true` 并有正确 Git 标记。再传 `limit=1` 检查截断，按名称过滤到 1 条时为 `truncated=false`。探测峰值 `<=16`，`execFile` 零调用。去掉探测屏障，在本地 SSD 记录该 551 目录默认浏览 RPC 单次请求耗时，验收 `<500ms`，证据注明机器与耗时。 | `EVID-MRW001-08` · 未执行 |
| `TC-MRW001-09` 服务端集成 · Git 探测与卷根双校验 | AC 06–07、09、CONTRACT 02 | D01、M01–02、M04 | 探测仓根、子目录、可解析的 `~` 路径及已注册仓的链接路径。核对 `resolvedPath`、`gitRoot`、`repoName`、`isSubdirectory`、`alreadyRegistered` 和 `existingProjectId`。分别用存在和缺少 `origin/HEAD` 的仓库校验远端优先与回退当前 HEAD。探测非 Git、缺失路径、文件、无权限、文件系统根及**指向文件系统根 `/` 的符号链接别名**，依次得到 `not_git_repo`、`not_found`、`not_directory`、`permission_denied`、`root_forbidden`、`root_forbidden`；卷根与符号链接卷根均**零次启动 Git**；另用探测替身模拟 `rev-parse` 返回卷根，断言同样返回 `root_forbidden`。`rev-parse` 探测限时 3 秒。 | `EVID-MRW001-09` · 未执行 |
| `TC-MRW001-10` 服务端集成 · 注册前置与幂等 | AC 06–07、RISK 01、CONTRACT 03 | D01、M01–02 | 依次注册非 Git、缺失路径、文件、文件系统根、指向卷根的符号链接别名、返回卷根的探测替身及 `useGitRoot=false` 的 Git 子目录，均返回可辨识错误且注册 CLI 零调用。默认注册子目录时仅向 CLI 传规范化 `gitRoot`，输出根路径、返回 ID 及 `resolvedFromSubdirectory=true`。更新清单后通过根目录或链接再次注册，返回原 ID、`alreadyRegistered=true`，CLI 调用总数仍为 1。 | `EVID-MRW001-10` · 未执行 |
| `TC-MRW001-11` 单测 · 注册路由、缺 Home 阻断与 CLI 失败 | AC 06–07、09、RISK 01、CONTRACT 03 | D01、M01–02 | 注入测试 RPC 进程的 `PASEO_HOME`、`PASEO_CLI` 和 `PASEO_HOST`，校验 `execFile` 用配置的二进制、独立的 `--home <TMP> project create <root> --json` 参数、15 秒超时及 `windowsHide=true`，子环境副本无 `PASEO_HOST` 且原进程 env 未变。**缺失或空白 `PASEO_HOME` 时断言直接 fail-closed 返回明确错误且 CLI 调用数为 0**；无 `PASEO_CLI` 时回退 `paseo`。分别模拟非零退出、超时、坏 JSON、缺 ID 或路径，要求明确失败。再模拟 CLI 已成功写入但回包超时，将清单置为已注册，重试返回原 ID，无第二次 CLI 调用。 | `EVID-MRW001-11` · 未执行 |
| `TC-MRW001-12` 单测 · 命令参数边界 | AC 09、RISK 02、CONTRACT 01–03 | D01、M01–02 | 对含空格、引号及 shell 元字符的合法字面路径执行探测与注册，同时检查分支参数调用点。断言规范路径、分支各占一个 argv 元素，调用使用 `execFile`，没有 shell 启动或字符串命令拼接。含 NUL 的路径在启动子进程前拒绝。以合成敏感标记检查异常及日志未输出该值。 | `EVID-MRW001-12` · 未执行 |
| `TC-MRW001-13` 真实浏览器 E2E · 四入口、搜索与单/双仓模板 | AC 01、10、CONTRACT 04 | D03 | 逐一点击侧栏头部、Multi-Repo 自定义侧栏、Command Center 与 Changes Panel 的创建入口，断言均打开同一向导。空态不可提交且无顶部单／多仓切换。按名及路径搜索，手选 1→2→1 仓观察 `single`→`multi`→`single`，点清空恢复空态。分别点击双仓模板与**1 仓模板**：断言 1 仓模板进入 `multi` 态并保留 `setId` 关联，退出模板后回到 `single` 态；双仓模板准确批量勾选且再点取消。经宿主打开带 `params.setId` 与旧 `params.mode` 的向导，预选与模板一致且无页面异常。 | `EVID-MRW001-13` · 未执行 |
| `TC-MRW001-14` 真实浏览器 E2E · 单仓两步创建 | AC 02、10、CONTRACT 04 | D03、新 Chrome context | 从空向导只选择 `single-svc` 并点击主按钮。点击前断言默认 Worktree 模式、高级设置折叠且可提交；另一个表单回合打开高级设置，核实无 alias 且目标分支只有一个可编辑输入。创建后核对导航工作区 ID、标题为仓库名、Git 实际分支为非占用的 `feat/ws-...`。 | `EVID-MRW001-14` · 未执行 |
| `TC-MRW001-15` 真实浏览器 E2E · 中文命名、目录撞名重试与折叠冲突 | AC 03、RISK 05、CONTRACT 04 | D03、D05 | 对单仓新 Worktree、双仓分别连续创建两次「支付联调」。读取工作区目录名和 Git 分支，核对严格符合 `ws-MMDD-<4位小写字母数字>`、`feat/<slug>`，同形态两次目录和分支均不同。另结合单测/E2E 预置同名聚合目录验证仅目录撞名时自动换 4 位后缀重试成功且既有目录不受影响，以及重试耗尽时保留表单并报错。单仓手填 `feat/occupied` 并折叠高级设置，断言主按钮禁用且能看见冲突；点击「一键避冲突」后生成新分支、按钮恢复可用。用双仓中某仓的占用分支复测对应覆写。 | `EVID-MRW001-15` · 未执行 |
| `TC-MRW001-16` 真实浏览器 E2E · 直开本地与恢复模式 | AC 04、10、RISK 06 | D03、D05 | 在三个单仓分段之间切换。选择「直接打开本地目录」时检查无分支、高级设置，主按钮为「打开本地工作区」。打开两次，URL 和临时 daemon 列表均指向同一 workspace ID、cwd 为仓根且 `git worktree list --porcelain` 无新增。重开向导并在同一 context 刷新页面，均恢复最近选中的单仓模式。 | `EVID-MRW001-16` · 未执行 |
| `TC-MRW001-17` 真实浏览器 E2E · 分支搜索及真实起点 | AC 04–05、10、RISK 03、CONTRACT 04 | D03、D05 | 用关键词在基准分支选择器选 `base/custom`，创建后核对新 worktree 的初始 `HEAD` 等于该分支提交。多仓分别搜索并实际应用各仓基准覆写，核对对应提交。单仓切检出模式，验证默认选中可用非默认分支，能搜索、选中并检出 `feat/local-only` 和 `origin/feat/remote-only`，用独立回合核对 `HEAD`。搜索 `feat/occupied` 时显示占用路径且不可选。 | `EVID-MRW001-17` · 未执行 |
| `TC-MRW001-18` 真实浏览器 E2E · 向导现场新增后立即创建 | AC 06–08、10、RISK 01、04、CONTRACT 01–03 | D03–04 | 打开「新增本地项目」，点可用快捷根，进入子目录再返回，用目录过滤找 `new-${RUN_ID}`，检查 Git 标记和 `main`。另以粘贴 `new-${RUN_ID}/src/nested` 探测子目录，确认界面展示实际仓根。点击确认，观察弹窗关闭、向导保持且新项唯一勾选。随即点创建，确认导航成功且临时 daemon 列表只注册一次真实仓根，工作区归属该 Project ID。 | `EVID-MRW001-18` · 未执行 |
| `TC-MRW001-19` 真实浏览器 E2E · 无效路径与已注册项目 | AC 07、CONTRACT 02–03 | D03–04 | 粘贴非 Git 目录、缺失路径和文件，各次均检查原路径仍在、对应提示可见、确认禁用。将已注册夹具路径表示为 `~/<从 daemon 用户 home 到夹具的相对路径>` 后提交，检查已注册态并确认。向导提示已选中，项目仍用原 ID。多次添加同一目录保持一条勾选，项目数量不增。 | `EVID-MRW001-19` · 未执行 |
| `TC-MRW001-20` 真实浏览器 E2E · 追加与仓库组入口 | AC 08、10、CONTRACT 03 | D03–04、已建临时多仓工作区 | 在追加仓库弹窗注册 `attach-${RUN_ID}`，确认返回追加界面并自动选中，提交后在工作区清单和 Git worktree 中可见。仓库组设置内注册 `set-${RUN_ID}`，确认自动加入草稿，保存再打开组仍含对应 ID。重复选入同一项目后草稿仅保留一条。与 TC 18 一起核对三个入口引用同一 `AddProjectModal`。 | `EVID-MRW001-20` · 未执行 |
| `TC-MRW001-21` 真实浏览器 E2E · 既有多仓生命周期 | AC 10 | D03–05 | 用双仓模板创建与保存仓库组，检查 daemon workspace ID、每仓 worktree 与独立 alias；设置相同默认 basename 的仓库时检查自动别名互异。追加后移除测试仓，核对工作区仓库清单和对应 worktree。用干净且已推送的聚合 workspace 验证归档，记录有未推送提交的工作区归档拦截并确认原状态保留。保留一期 Case 1–5 的侧栏、Diff、主题与清理断言。 | `EVID-MRW001-21` · 未执行 |
| `TC-MRW001-22` 服务端集成 · 多仓回滚 | AC 10 | D01、M01–02 | 沿用 `provisioner.test.ts` 故障入口，分别让第 2 仓因占用失败、让 daemon 创建 workspace 失败。验证本次聚合目录、新建分支与 worktree 无残留，已有 worktree 与清单保持原值。 | `EVID-MRW001-22` · 未执行 |
| `TC-MRW001-23` 真实浏览器 E2E · daemon 隔离与清理 | AC 06、10、RISK 01、`U4` | D03–04 | 按 §2.1 记录真实 home 前后摘要、隔离进程 `PASEO_HOME`、实际 Project ID 与路径。验证成功路径及启动后提前失败路径均停止临时 daemon、端口可重绑、测试目录移除，真实 home 无本次测试写入。 | `EVID-MRW001-23` · 未执行 |
| `TC-MRW001-24` 单测 · 前端失败后原地重试 | AC 06、09–10 | M03 | 先用未注册仓，在注册请求返回错误或超时后，检查弹窗保持打开、路径输入保留、错误可见。随后重新确认并返回成功，检查自动勾选。对已填写标题、选仓及高级配置的向导注入创建失败，检查原页面保留所有值并显示错误。恢复成功回包，再次提交后跳转。 | `EVID-MRW001-24` · 未执行 |

## 4. 验收命令与退出判据

在仓库根目录执行：

```bash
cd paseo-multi-repo
npm run typecheck
npm test
node tests/e2e/paseo-multi-repo.e2e.mjs --isolated
```

| 检查 | 通过标准与证据 |
| --- | --- |
| `npm run typecheck` | 退出码 `0`，TypeScript 零错误，记录 `typecheck.log`。 |
| `npm test` | 退出码 `0`，失败和跳过均为 0。01 记载的 89 项核心回归全部通过，新增单测与服务端集成覆盖对应 TC。记录 TAP 原始日志、版本及每个 TC 的断言位置。 |
| 隔离浏览器 E2E | 退出码 `0`、报告 `mode=isolated`、`overallStatus=PASS`，一期 Case 1–5 及矩阵 E2E 用例均有实际 `PASS`，没有未执行、插件页面错误或清理失败。核查 `tests/e2e/artifacts/e2e-run-*.json`、`trace-post-login-*.zip` 和必要截图，将实际产物绝对路径写入证据槽。退出码 `1` 记录失败，`2` 记录环境阻塞，并结合报告定位。 |

Gate 4 放行条件为矩阵、基线差异和证据口径通过独立文档评审，评审人确认待决项的处置。实施验收同时要求所有必测 TC 有可核对的通过证据、`U4` 实测关闭、三条命令均达到表中标准，且无未关闭的阻塞缺陷。本文执行槽统一保留 `未执行`。

## 5. Gate 4 评审记录

| 评审版本 | 关联版本 | 作者 | 评审人／独立性 | 日期 | 结论 | 问题／处置证据 | 批准版本／指纹 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `v1.0` | `01–03 v1.0` / `0bcd924` | `qa-codex-sol` | `reviewer-codex-astra`（独立只读 CR） | `2026-11-30` | `ChangesRequested` | [CR 报告](/tmp/opencode/mrw001-docs-cr.md) 提出 `P1-01..04`、`P2`（`06d5f459...`，已由 `v1.1` 替代） | 未审批 |
| `v1.1` | `01–03 v1.1` / `e6d6a08` | `qa-codex-sol` + `led`（按 CR 修订） | 待 `reviewer-codex-astra` 增量只读复审，`led` 核验 | `2026-11-30` | `InReview` | 已闭环 `P1-01..04` 及 `P2`（含 `U4` 注册前硬门槛、缺 `PASEO_HOME` 阻断、单仓模板、卷根符号链接双校验、目录撞名与耗尽） | 待审批 |

<!-- Gate 4 交接快照
完成：本文件 v1.0，24 个用例与证据槽，已静态核对 AC、RISK、CONTRACT、U4 覆盖。
路径：/Users/didi/paseo-plugins/docs/specs/multi-repo-create-ws-ux/04-test-plan.md
待办：独立评审、明确单仓模板与自动撞名口径。全部用例待实施后执行。
下一步：评审第 15–26 行和第 128–132 行。实施后按第 109–126 行验收，U4 依据第 71–76 行取证。
-->
