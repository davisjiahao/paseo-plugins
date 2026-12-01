# 05 · 实施工单索引（`MRP2-001` · `paseo-multi-repo` Phase 2）

> 关联已批准基线（**Gate 1–4 全部 `APPROVED`**，独立终审报告 [`/tmp/opencode/mrp2001-docs-cr-r4-p110.md`](file:///tmp/opencode/mrp2001-docs-cr-r4-p110.md)）：
> - [索引 README](README.md) `v1.2` (`23863c53`)
> - [01 PRD](01-prd.md) `v1.3` (`f3d36c3b`)
> - [02 影响分析](02-impact-analysis.md) `v1.2` (`47d32916`)
> - [03 技术方案](03-tech-spec.md) `v1.3` (`cd68d878`)
> - [04 测试方案](04-test-plan.md) `v1.2` (`d0782166`)
>
> **开工前置与执行约束**：
> 1. **基线隔离（硬门禁）**：当前主 checkout `/Users/didi/paseo-plugins` 仍保留前序 `MSG-001` / `MRW-001` 未提交改动；编码启动前必须先提交清理前序改动，或由主控 `create_workspace(isolation: "worktree", ...)` 切独立隔离 worktree，严禁把 Phase 2 混入脏工作区。
> 2. **单仓单写者与纪律**：全部工单归属 `paseo-multi-repo/`，按 `T1 → T2 → T3 → T4` 串行推进，每票先 `writing-plans` 再严格 TDD（RED → GREEN → REFACTOR），每票控制在约 100K 上下文内完成；每行代码改动必须带中文注释（说明原因、业务背景与影响范围）；严禁触碰同仓其他插件目录（`beautiful-chat/`、`context-handoff/`、`session-dock/`、`token-ledger/`）。
> 3. **未验证声明**：本索引仅确立设计与拆票基线，`TC-MRP2001-01`~`42` 均尚未执行。

## 依赖拓扑

```mermaid
flowchart LR
    P0["前置门禁：主仓基线清理或独立 worktree 隔离"] --> T1["T1: Shared 契约 + Git 写底座 + git-actions + Provisioner/Watcher"]
    T1 --> T2["T2: Changes/Diff 写操作 + 已阅追踪 + 切 Base + 跨端 metaFingerprint 刷新 UI"]
    T2 --> T3["T3: ui-store 草稿/配额透出 + 行级批注 + Fix comments 路由/脱敏/投递"]
    T3 --> T4["T4: QA-07 接缝实证 + mrp2001-cases.mjs 双视口真 Chrome E2E 编写"]
    T4 --> QA["独立 QA (qa-codex-sol): 全量单测/集成 + 双视口隔离 E2E 验收"]
    QA --> CR["独立 CR (reviewer-codex-astra): 代码双轴评审放行"]
```

---

## Ticket T1：Shared 契约 + 服务端 Git 写操作引擎、流式已阅指纹与 Watcher 即时广播

- **Blocked by**: 前置基线隔离（无前序功能票阻塞，隔离就绪即可启动）
- **角色**: `[fe]`（`worker-agy-neon`）
- **追溯锚点**: `REQ-MRP2001-01..06, 09` / `AC-MRP2001-01..09, 13` / `IMP-MRP2001-01..04` / `RISK-MRP2001-02..05, 07, 08` / `CONTRACT-MRP2001-01..05` / `DEC-MRP2001-01..04` / `TC-MRP2001-01..19, 27`
- **目标文件与关键改动**:
  - `paseo-multi-repo/shared/schema.ts`（末尾追加 Phase 2 错误码枚举与 4 个新 RPC Zod Schema；`RepoChangesItemSchema` 追加 6 个可选字段 `canAmend`/`amendDisabledReason`/`hasHead`/`detachedHead`/`lastCommitMessage`/`worktreeHashes`；`WorkspaceSummarySchema` 追加可选 `metaFingerprint?: string`；严禁引入 `node:*`/`react`/`../server`/`../client`）
  - `paseo-multi-repo/shared/rpc.ts`（独立具名导出 `gitActionRpc`、`batchCommitRpc`、`setBaseBranchRpc`、`setFileReviewedRpc`；**严禁改动 `multiRepoContracts` 原 10 项基线**）
  - `paseo-multi-repo/server/git-exec.ts`（新增 `runGitWithStdin`、`withRepoLock(repoRoot)` 与统一 `sanitizeGitErrorMessage`［覆盖 URL 凭据与 `/Authorization\s*:\s*[^\r\n]+/gi` 整值脱敏为 `Authorization: [REDACTED]`］）
  - `paseo-multi-repo/server/git-actions.ts`（**新增独立模块**：仓锁内 `git -c status.renames=true --literal-pathspecs status --porcelain=v1 -z -uall` 单条目精确匹配 + 目录/祖先/后代路径冲突拦截；全局 `git --literal-pathspecs`；Hunk 资格前置判定［纯 rename 双路径检查、纯 chmod、行/字节截断、二进制优先报 `BINARY_OR_TRUNCATED`，越界与过期报 `HUNK_STALE`］+ 原始字节单 Hunk 切分 + `git apply --check`；Untracked 叶子 symlink 校验父目录 `realpath` 后仅 `fs.unlink` 自身；全常规文件 `fs.createReadStream` 流式 SHA-256 `worktreeHash`；严格 `canAmend`［异常 fail-closed 为 `false`］；校验非 mirror 且 `git remote get-url --push --all` 去重恰 1 个 URL 的显式 `git push --no-follow-tags [--set-upstream] -- <remote> refs/heads/<cur>:refs/heads/<target>`；`Commit & Push` 分步返回与跨仓 Best-effort `batchCommit`）
  - `paseo-multi-repo/server/git-engine.ts`（导出 `resolveSafeLeafInWorktree`；收紧 `resolveOptionalBaseRef` 仅认 `refs/heads/*` / `refs/remotes/*` / `refs/remotes/origin/*` 去掉裸名/tag 回退；`collectRepoSnapshot` 挂载 `canAmend` 等 6 字段；`getWorkspaceSummary` 计算可选 `metaFingerprint`；`getFileDiff` 加 `--literal-pathspecs -c diff.noprefix=false --no-ext-diff`）
  - `paseo-multi-repo/server/provisioner.ts`（复用 `withWorkspaceLock` + 双写补偿实现 `setBaseBranch`［严格分支引用校验，不动工作树］、`setFileReviewed` 与 `pruneRepoReviewedHashes`）
  - `paseo-multi-repo/server/git-watcher.ts` & `index.server.ts`（`MultiRepoWatcherRegistry.notifyWorkspace(workspaceId)` 支持 `urgentRerun` 绕过 `inFlight` 350ms 延迟，`computeSummarySignature` 纳入 `metaFingerprint`；注册 4 个新 RPC 并在全部写操作含 `setBaseBranch`/`setFileReviewed` 后调用 `notifyWorkspace`）
  - 测试文件：新增 `paseo-multi-repo/tests/git-actions.test.ts`（临时真实 Git 仓 + 本地 bare remote + 失败 `pre-commit` hook + `push.followTags`/`pushurl`/`status.renames=false` + 祖先/后代路径冲突 + 大文件流式哈希，覆盖 `TC-MRP2001-01..19`），扩展 `tests/schema.test.ts`（覆盖 `TC-MRP2001-27`）
- **验收命令与产物路径**:
  - `cd <worktree>/paseo-multi-repo && npm run typecheck && npm test` 全绿（0 failed, 0 skipped）
  - 实测报告落盘 `/tmp/opencode/mrp2001-t1-report.md`（含 TDD 红绿证据、新增用例与 `TC-01..19, 27` 映射及 `<300ms` watcher 推送耗时实测）

---

## Ticket T2：前端 Changes/Diff 写操作、已阅追踪、切 Base 与跨端 `metaFingerprint` 刷新 UI

- **Blocked by**: T1
- **角色**: `[fe]`（`worker-agy-neon`）
- **追溯锚点**: `REQ-MRP2001-01..06, 09` / `AC-MRP2001-01..09, 13` / `IMP-MRP2001-05, 07, 08` / `RISK-MRP2001-04..07` / `CONTRACT-MRP2001-01..05` / `DEC-MRP2001-04, 05` / `TC-MRP2001-28, 29, 30`
- **目标文件与关键改动**:
  - `paseo-multi-repo/client/changes/ConfirmDiscardModal.tsx`（**新增**：纯 RN 二次确认弹窗，明示仓/路径/动作与 Untracked 永久删除警示，初始焦点在「取消」，绝不提供整仓一键 Discard）
  - `paseo-multi-repo/client/changes/BatchCommitModal.tsx`（**新增**：纯 RN 跨仓批量提交弹窗，仅列含 Staged 变更子仓、统一提交说明、分仓展示成功 SHA 或脱敏失败原因并支持勾选失败仓一键重试）
  - `paseo-multi-repo/client/changes/MultiRepoChangesPanel.tsx`、`DiffViewer.tsx`、`diff-model.ts`（移除 `L1329` `只读 Diff 预览（Phase 1）` 静态文案；文件行与 Diff Hunk 头接入 Stage/Unstage/Discard 按钮并在二进制/截断/无 Hunk 文件禁用 Hunk 写入口；接入单仓 Commit/未推 Amend/Commit & Push/独立 Push 表单与分步报错恢复；子仓头部接入复用 `BranchPicker(mode="base")` 切换对比基准；文件行与 Diff 头接入「已阅」勾选与「已变更（Stale）」徽标；`watchSummary` 订阅回调实现冷启动 `prevMetaFingerprintRef.current === undefined` 首次建立基线并失效 `MULTI_REPO_WORKSPACES_QUERY_KEY`，后续变化立即失效；宽屏 `>=680px` 与窄屏 `<680px` 自适应且窄屏主操作热区 `>=44px`；零 HTML/DOM、全走 `theme.colors.*`）
  - `paseo-multi-repo/tests/client-icons.test.ts`（追加 03 §5.4 经本机 Paseo 0.18.1 实测核验的 9 个新增图标：`Minus`、`Undo2`、`GitCommitHorizontal`、`Upload`、`Eye`、`MessageSquarePlus`、`MessageSquareText`、`Send`、`Check`）
  - 测试文件：新增 `paseo-multi-repo/tests/changes-panel-actions.test.ts`（覆盖 `TC-MRP2001-28` 缓存失效与冷启动 `metaFingerprint` 基线逻辑、`TC-MRP2001-29` 图标/DOM/无旧文案审计）
- **验收命令与产物路径**:
  - `cd <worktree>/paseo-multi-repo && npm run typecheck && npm test` 全绿（含 `TC-28/29/30` 与全部既有单测）
  - 实测报告落盘 `/tmp/opencode/mrp2001-t2-report.md`

---

## Ticket T3：行级 Review 批注草稿持久化、配额透出与 Fix comments 路由/脱敏/投递闭环

- **Blocked by**: T2
- **角色**: `[fe]`（`worker-agy-neon`）
- **追溯锚点**: `REQ-MRP2001-07, 08, 09` / `AC-MRP2001-10, 11, 12, 13` / `IMP-MRP2001-05..08` / `RISK-MRP2001-01, 06, 08` / `CONTRACT-MRP2001-06` / `DEC-MRP2001-05` / `TC-MRP2001-20..26, 29, 30`
- **目标文件与关键改动**:
  - `paseo-multi-repo/client/web.ts`（L57-68：`writeLocalJson` 向后兼容改为返回 `boolean`，成功 `true`、`catch` 异常 `false`）
  - `paseo-multi-repo/client/store/ui-store.ts`（新增按 `workspaceKey` 隔离的 `reviewCommentsByWorkspace` 与 `storageDegraded` 内存态；兼容旧 v1 快照；前台拒 `>4000` 字保留编辑正文、历史脏快照确定性截断取前 4000 字、单工作区上限 200 条；`writeLocalJson() === false` 置位 `storageDegraded=true` 并提示，下次成功写入自动清零）
  - `paseo-multi-repo/client/changes/review-comments-model.ts`（**新增纯逻辑模块**：前后最多 3 行上下文摘录；复用 `sidebar-model.ts` 3 级路由［子仓会话 → 聚合 Lead → 无目标仓 Worker 且无 Lead 时新建目标 Worker，绝不路由兄弟仓 Worker］；确认瞬间运行态二次复核；严禁人类消息传 `"queue"`；统一 `sanitizePromptSensitiveText` 脱敏批注正文与代码上下文中的 URL 凭据、`Authorization:` 整值与常见令牌为 `[REDACTED]`；新建会话统一经 `paseo.workspaces.ref(ws).agents.create({ ...options, prompt })` 取 `handle.id`，严格区分 Worker 构造器与 Lead 根构造器）
  - `paseo-multi-repo/client/changes/FixCommentsModal.tsx`（**新增**：纯 RN 确认弹窗，按子仓分组展示批注条数、默认目标会话与实时运行态、`running` 首次推荐 `steer` 且抛错保 `draft` 引导降级、可展开最终脱敏 Prompt 预览、多仓部分失败仅成功仓转 `sent`）
  - `paseo-multi-repo/client/changes/DiffViewer.tsx` & `MultiRepoChangesPanel.tsx`（接入 Unified/Split 单行内联批注编辑、保存/编辑/删除、待发徽标与「Fix comments」入口，以及 `storageDegraded` 提示横幅）
  - 测试文件：扩展 `paseo-multi-repo/tests/ui-store.test.ts`（覆盖 `TC-MRP2001-20..22`，含经真实 `writeLocalJson` 注入 `QuotaExceededError`），新增 `paseo-multi-repo/tests/review-comments-model.test.ts`（覆盖 `TC-MRP2001-23..26`）
- **验收命令与产物路径**:
  - `cd <worktree>/paseo-multi-repo && npm run typecheck && npm test` 全绿（覆盖 `TC-20..26, 29, 30`）
  - 实测报告落盘 `/tmp/opencode/mrp2001-t3-report.md`

---

## Ticket T4：`QA-07` 接缝前置实证 + 双视口真实 Chrome E2E 编写 + 独立 QA & 独立 CR 收口

- **Blocked by**: T1, T2, T3
- **角色**:
  - 阶段 4A（接缝验证与 E2E 脚本实现）：`[fe]`（`worker-agy-neon`）
  - 阶段 4B（独立全量测试与双视口真 Chrome E2E 终验）：`[qa]`（`qa-codex-sol`，严禁删除 worktree/清理未提交代码）
  - 阶段 4C（独立代码双轴审查）：`[cr]`（`reviewer-codex-astra`，`--mode auto-review` 只读）
- **追溯锚点**: `QA-07` / `TC-MRP2001-31..42` / `NFR-MRP2001-01..04` / `EVID-MRP2001-101..142`
- **关键改动与验收步骤**:
  1. **前置节点（`QA-07` 接缝核验，先验再跑 E2E）**：实测验证 Paseo 0.18.1 隔离本地 provider 忙闲/回执可控性、不改响应的被动 transport 观察/请求屏障与 watcher 首轮阻塞点；若任一接缝在 0.18.1 不可用，受影响 `TC-16/32/39/40` 保留 `BLOCKED` 状态并按 `04-test-plan.md` §6 记录真实 Git/SDK 替代证据，绝不降级标 PASS。
  2. 新增 `paseo-multi-repo/tests/e2e/mrp2001-cases.mjs`，并在 `paseo-multi-repo/tests/e2e/paseo-multi-repo.e2e.mjs` 增加 `--mrp2001` 独占隔离分支（复用隔离守卫与 `finally` 全清理，支持 `--case=TC-MRP2001-XX --viewport=1280x800|390x844` 单例复跑，覆盖 `TC-MRP2001-31..42`）。
  3. 独立 QA 执行 `npm run typecheck && npm test` 与 `node tests/e2e/paseo-multi-repo.e2e.mjs --isolated --mrp2001`，产物落 `paseo-multi-repo/tests/e2e/artifacts/mrp2001/<runId>/` 与 `/tmp/opencode/mrp2001-qa-report.md`，完成后确认临时 daemon/Chrome/端口/临时 home 100% 释放。
  4. 独立 CR 对照批准基线 `01–04` 与全量 diff 出具 `/tmp/opencode/mrp2001-code-cr-r1.md`，阻塞项清零后方可请求用户授权提交与合入。
