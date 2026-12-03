# 05 · 实施工单（Vertical-Slice Tickets）· MOB-001 移动端兼容

先读[规格导航与来源索引](README.md)。本文依据已批准的四份前置基线按**「服务归属 + 垂直切片 + 依赖拓扑」**拆分为 10 张工单（Batch 1：`MOB001-T01..T04`；Batch 2：`MOB001-T05..T10`）。每张开发票严格控制在约 `<=100K` 上下文内可独立完成 `writing-plans` → TDD（先红后绿、每行改动加中文注释）→ 单包提交。

## 0. 基线与拆票总纲

- **需求号 / 实际工作区**：`MOB-001` / `/Users/didi/.paseo/worktrees/3bg7ykgs/mobile-compat-mr-sd`（分支 `feat/mobile-compat-mr-sd`，源码基线 `9beb913d864e62d2b71ded1f98b29e5d3a367a60`）
- **四份已批准基线**：
  - [01 PRD](01-prd.md)（`v0.4`，Gate 1 `Approved`，已含用户确认方案 A 与 `S1-A`）
  - [02 影响分析](02-impact-analysis.md)（`v0.4`，Gate 2 `Approved`）
  - [03 技术方案](03-tech-spec.md)（`v0.4`，Gate 3 `Approved`）
  - [04 测试方案](04-test-plan.md)（`v0.2`，Gate 4 `Approved`，CR `/tmp/opencode/mob001-gate4-cr-v0.2.md`）
- **强制两批隔离与门禁铁律（`DEC-MOB001-shared-02` / `TC-MOB001-SH-03`）**：
  1. **Batch 1（`paseo-multi-repo`）** 无任何对 Batch 2 的依赖，必须先完成开发、QA 验收、独立 Codex CR 评审与 `EVID-MOB001-24` Batch 1 关门 UTC 时间戳登记。
  2. **Batch 2（`session-dock`）** 全部工单（`MOB001-T05..T10`）显式声明 `Blocked-By: MOB001-T04`，**严禁在 `MOB001-T04` 关门前提前编码**。
  3. 仅修改所属批次插件内文件，严禁跨批或修改 `context-handoff`、`paseo-control-center` 源码。

## 1. 票据依赖拓扑图

```mermaid
flowchart TD
    G4["前置门禁：Gate 1-4 Approved 与图审确认"] --> T01["MOB001-T01：MR 跨端布局分流与头部去重"]
    T01 --> T02["MOB001-T02：MR 全导航 dismiss 守卫与三类失败防重送"]
    T02 --> T03["MOB001-T03：MR 方案 A 行尾常显与会话菜单"]
    T01 --> T04["MOB001-T04：Batch 1 关门验收（QA + E2E + Electron + CR）"]
    T02 --> T04
    T03 --> T04

    T04 -->|"Batch 1 关门放行（SH-03 硬门禁）"| T05["MOB001-T05：SD 首帧竞态消除与纯载体清理"]
    T04 -->|"Batch 1 关门放行（SH-03 硬门禁）"| T06["MOB001-T06：SD 服务端 trigger-steer 原子账本与回查"]
    T05 --> T07["MOB001-T07：SD 客户端 Steer/归档锁与 SubagentOpenScreen"]
    T06 --> T07
    T05 --> T08["MOB001-T08：SD Q5 设备级持久化状态机"]
    T07 --> T09["MOB001-T09：SD S1-A 一体化 Sheet 与跨端胶囊接入"]
    T08 --> T09
    T05 --> T10["MOB001-T10：Batch 2 关门验收（QA + PyGuard + E2E + CR）"]
    T06 --> T10
    T07 --> T10
    T08 --> T10
    T09 --> T10
```

## 2. Batch 1 工单（`paseo-multi-repo`）

---

### `MOB001-T01`：跨端布局分流与头部去重

- **所属批次 / 插件**：Batch 1 / `paseo-multi-repo`
- **依赖边（`Blocked-By`）**：`None (can start immediately)`
- **状态**：`ready-for-agent`
- **追溯引用**：
  - 四文档基线：`01-prd.md v0.4`（§1.1、§4.1、§7）、`02-impact-analysis.md v0.4`（§2.3 `IMP-MOB001-shared-01` / `IMP-MOB001-multi-repo-02` / A.3）、`03-tech-spec.md v0.4`（§1.1 `DEC-MOB001-shared-01` / `DEC-MOB001-multi-repo-03`、§2.3.1、§4.2.1）、`04-test-plan.md v0.2`（§5.2 `TC-MOB001-MR-04`、`TC-MOB001-SH-01`、`TC-MOB001-SH-04`）
  - ID 映射：`REQ-MOB001-shared-01`、`REQ-MOB001-multi-repo-02` / `AC-MOB001-shared-01`、`AC-MOB001-multi-repo-02` / `RISK-MOB001-shared-01`、`RISK-MOB001-multi-repo-03` / `CONTRACT-MOB001-shared-01`、`CONTRACT-MOB001-multi-repo-03` / `EVID-MOB001-04`、`EVID-MOB001-22`
- **精确目标文件与行号区间（基线 `9beb913`）**：
  - 新增 `paseo-multi-repo/shared/layout.ts`（新建模块，供客户端各视图复用）
  - 修改 `paseo-multi-repo/index.client.tsx:21-49,95-105`（`CreateMultiRepoSidebarHeaderItem`、`AiCreateMultiRepoSidebarHeaderItem` 及注册签名）
  - 只回归核对（不修改）：`paseo-multi-repo/client/sidebar/host-nav-collapse.ts:3-9,62-64,76-79,107-121`、`paseo-multi-repo/client/store/ui-store.ts:136,341`
  - 新增单测：`paseo-multi-repo/tests/layout-and-header.test.ts`
- **具体改动点（严格 TDD 先红后绿、每行改动中文注释）**：
  1. **RED**：先在 `paseo-multi-repo/tests/layout-and-header.test.ts` 编写失败单测：
     - 验证 `isMobileOrCompact(layout)` 与 `hasWebDom(layout)` 正交矩阵（`platform: "web"|"android"|"ios"` × `compact: true|false` × 缺失 `document`/`window` 兜底，含 Android/iOS 即使存在 DOM polyfill 也返回 `hasWebDom === false`）。
     - 直接渲染 `CreateMultiRepoSidebarHeaderItem` 与 `AiCreateMultiRepoSidebarHeaderItem`：传入 `layout: { platform: "android", compact: true/false }`、`{ platform: "ios", compact: true/false }` 与 `{ platform: "web", compact: true }` 时返回 `null`；传入 `{ platform: "web", compact: false }` 时正常返回 `SidebarRow` 且保持既有 `hostHeaderNavCollapsed` 行为。
  2. **GREEN**：
     - 在 `paseo-multi-repo/shared/layout.ts` 实现 `isMobileOrCompact(layout)`（`layout?.platform !== "web" || layout?.compact === true`）与 `hasWebDom(layout)`（`layout?.platform === "web" && typeof document !== "undefined" && typeof window !== "undefined"`），每行附中文注释。
     - 在 `paseo-multi-repo/index.client.tsx:21-49` 为 `CreateMultiRepoSidebarHeaderItem` 与 `AiCreateMultiRepoSidebarHeaderItem` 接收 `layout`（遵循 `PluginSidebarItemProps`）并在 `isMobileOrCompact(layout)` 时提前 `return null`，确保非 Web 与 `web + compact` 四场景（初次进入、历史偏好 `true`/`false`、宿主锚点缺失、宽窄切换）均仅保留单一可见主建区入口，同时保持 `web + !compact` 与 `host-nav-collapse.ts` / `ui-store.ts` 零改动。
- **验收命令**：
  - `(cd paseo-multi-repo && npm run typecheck && npm test)`
  - 独立定向验证：`node --import tsx --test paseo-multi-repo/tests/layout-and-header.test.ts`
- **预期产物路径**：
  - `paseo-multi-repo/shared/layout.ts`
  - `paseo-multi-repo/index.client.tsx`
  - `paseo-multi-repo/tests/layout-and-header.test.ts`

---

### `MOB001-T02`：`MultiRepoSidebar` 全导航 `dismiss?.()` 守卫与三类创建后置失败防重送

- **所属批次 / 插件**：Batch 1 / `paseo-multi-repo`
- **依赖边（`Blocked-By`）**：`MOB001-T01`（复用 `shared/layout.ts` 且避免与 `T01` 并发修改 `index.client.tsx`）
- **状态**：`blocked`
- **追溯引用**：
  - 四文档基线：`01-prd.md v0.4`（§4.1、§5、§7）、`02-impact-analysis.md v0.4`（§2.3 `IMP-MOB001-multi-repo-01` / A.1 / A.2）、`03-tech-spec.md v0.4`（§1.1 `DEC-MOB001-multi-repo-01` / `DEC-MOB001-multi-repo-02`、§3.1.1、§3.2.1）、`04-test-plan.md v0.2`（§5.2 `TC-MOB001-MR-01`、`TC-MOB001-MR-02`、`TC-MOB001-MR-03`）
  - ID 映射：`REQ-MOB001-multi-repo-01` / `AC-MOB001-multi-repo-01` / `RISK-MOB001-multi-repo-01`、`RISK-MOB001-multi-repo-02` / `CONTRACT-MOB001-multi-repo-01`、`CONTRACT-MOB001-multi-repo-02` / `EVID-MOB001-01..03`
- **精确目标文件与行号区间（基线 `9beb913`）**：
  - `paseo-multi-repo/index.client.tsx:70-86`（`MultiRepoSidebarView` 作为 #1/#2 单一 `dismiss` 所有者，包装 `onOpenCreateScreen` / `onOpenAiCreateScreen`）
  - `paseo-multi-repo/client/sidebar/MultiRepoSidebar.tsx:1674-1682`（解构 `dismiss`、`layout`）、`L2086-2147`（#3/#4）、`L2158-2238`（#6/#7 弹窗）、`L2257-2350`（#8 双快捷落点 `L2257` & `L2307`）、`L2399-2413`（#5）、`L2435-2500`（装配）、`L2533-2629`（#1/#2 调用）、`L2915-2937`（#11 Diff 菜单，仅原生 `!compact` 可达）、`L3338-3356`（#12 升级进入双分支 `openAgent`/`openWorkspace`）、行点击（#9 `L673/842/1482`、#10 `L386/1080/1310`）
  - `paseo-multi-repo/client/sidebar/CreateSessionModal.tsx:141-154`
  - `paseo-multi-repo/client/sidebar/UpgradeToMultiRepoModal.tsx:345-351` & `paseo-multi-repo/client/sidebar/upgrade-to-multi-repo-model.ts:943-1020`
  - 新增单测：`paseo-multi-repo/tests/sidebar-dismiss-and-create-guard.test.ts`
- **具体改动点（严格 TDD 先红后绿、每行改动中文注释）**：
  1. **RED**：先在 `paseo-multi-repo/tests/sidebar-dismiss-and-create-guard.test.ts` 编写失败单测：
     - 覆盖 `compact === true` **11 类操作点 / 10 条独立执行路径**与原生 `!compact` **12 类操作点 / 11 条独立执行路径**（#7 复用 #6 弹窗）：抽屉态且同步导航未抛错时 `dismiss` 调用恰 `1` 次；`web + !compact` 为 `0` 次；`dismiss === undefined` 不抛错；#1/#2 不双重调用；打开/取消弹窗、无目标仅 toast 或导航抛错时 `dismiss` `0` 次且正常打开/取消无错误提示。
     - 覆盖三类创建后置失败防重送：① #6/#7 `agents.create` 成功但 `openAgent` 抛错 → 关窗、刷新列表、toast 提示跳转失败、重提次数 `=== 0`、`dismiss` `0` 次；② #8 双落点（`L2257` 与 `L2307`）创建成功但 `openAgent` 抛错 → 清 `creatingRepoKey`、触发 `3000ms` 同 key 防重送锁（再点不发创建 RPC）、立即刷新列表、toast 提示、`dismiss` `0` 次；③ #12 升级成功后 `openAgent` 与 `openWorkspace` 双分支抛错 + 保留 `handoff.status === "failed"` 部分成功与双代次守卫 → 关窗、失效缓存刷新列表、提示进入失败、禁重提升级、`dismiss` `0` 次。
  2. **GREEN**：
     - 抽象 `navigateAndDismiss` 统一包装导航调用，在 `isMobileOrCompact(layout) || (layout.platform !== "web" && !layout.compact)` 且导航未抛错后调用 `dismiss?.()` 恰 1 次；#1/#2 由 `index.client.tsx` `MultiRepoSidebarView` 统一托管 `dismiss`。
     - 拆离三类创建路径的「创建落盘」与「后置跳转」异常边界，落盘后立即关窗/解锁/刷新列表并阻断重提，仅把跳转异常交由独立 `try/catch` 弹 toast 提示。
- **验收命令**：
  - `(cd paseo-multi-repo && npm run typecheck && npm test)`
  - 定向单测：`node --import tsx --test paseo-multi-repo/tests/sidebar-dismiss-and-create-guard.test.ts`
- **预期产物路径**：
  - `paseo-multi-repo/index.client.tsx`
  - `paseo-multi-repo/client/sidebar/MultiRepoSidebar.tsx`
  - `paseo-multi-repo/client/sidebar/CreateSessionModal.tsx`
  - `paseo-multi-repo/client/sidebar/UpgradeToMultiRepoModal.tsx`
  - `paseo-multi-repo/client/sidebar/upgrade-to-multi-repo-model.ts`
  - `paseo-multi-repo/tests/sidebar-dismiss-and-create-guard.test.ts`

---

### `MOB001-T03`：方案 A 移动端行尾常显操作条与会话/单仓菜单

- **所属批次 / 插件**：Batch 1 / `paseo-multi-repo`
- **依赖边（`Blocked-By`）**：`MOB001-T01, MOB001-T02`（共用 `shared/layout.ts` 与 `MultiRepoSidebar.tsx`）
- **状态**：`blocked`
- **追溯引用**：
  - 四文档基线：`01-prd.md v0.4`（§3.1、§4.1、§7）、`02-impact-analysis.md v0.4`（§2.3 `IMP-MOB001-multi-repo-03`）、`03-tech-spec.md v0.4`（§1.1 `DEC-MOB001-multi-repo-04`、§2.3.1）、`04-test-plan.md v0.2`（§5.2 `TC-MOB001-MR-05`）
  - ID 映射：`REQ-MOB001-multi-repo-03` / `AC-MOB001-multi-repo-03` / `RISK-MOB001-multi-repo-04` / `CONTRACT-MOB001-multi-repo-04` / `EVID-MOB001-05`
- **精确目标文件与行号区间（基线 `9beb913`）**：
  - `paseo-multi-repo/client/sidebar/MultiRepoSidebar.tsx:210-231`（`RowTrailingStatusOrActions`）
  - 4 个组件、5 处 `hovered` 调用点：`SubAgentBranch`（`L354,475`）、`MultiRepoWorkspaceSection`（`L761`）、`DirectWorkspaceAgentRow`（`L1051,1162`）、`SingleWorkspaceRow` 单主会话（`L1274,1382`）与多/空分支（`L1528`）
  - `paseo-multi-repo/client/sidebar/MultiRepoSidebar.tsx:2859-3208`（`ActionMenu` Modal 与菜单项装配）
  - 新增单测：`paseo-multi-repo/tests/sidebar-trailing-actions.test.ts`
- **具体改动点（严格 TDD 先红后绿、每行改动中文注释）**：
  1. **RED**：先在 `paseo-multi-repo/tests/sidebar-trailing-actions.test.ts` 编写失败单测：
     - 断言 `isMobileOrCompact(layout)` 下 4 组件 5 处无需 `hovered` 即常显方案 A 行尾操作（多仓顶行 `+`/`···`、单仓行 `+`/`···`、直属会话行 & 子会话行 `···`）；`web + !compact` 严格保持既有 `hovered` 替换状态点语义。
     - 断言单主会话 `···` 菜单同时区分「归档当前会话」与「安全归档工作区」；`DirectWorkspaceAgentRow` 与 `SubAgentBranch` 统一通过 `···` 打开含「归档会话」项的操作菜单。
     - 断言全行尾按钮具有清晰中文 `accessibilityLabel`、热区尺寸 `>=36`（CSS px/dp）且 `Web/compact` 关闭 `ActionMenu` 时焦点可回落到原触发按钮。
  2. **GREEN**：
     - 更新 `RowTrailingStatusOrActions` 及上述 4 组件 5 处调用点：在 `isMobileOrCompact` 分支常显方案 A 紧凑行尾条，标题文本保持 `numberOfLines={1}` 防溢出，热区 `minWidth: 36, minHeight: 36`。
     - 扩展 `ActionMenu` 接收直属会话与子会话「归档会话」动作，并在单主会话保留「归档当前会话」与「安全归档工作区」双项；在 `hasWebDom(layout) && layout.compact` 下记录触发按钮引用并在 `ActionMenu` 关闭后回落焦点。
- **验收命令**：
  - `(cd paseo-multi-repo && npm run typecheck && npm test)`
  - 定向单测：`node --import tsx --test paseo-multi-repo/tests/sidebar-trailing-actions.test.ts`
- **预期产物路径**：
  - `paseo-multi-repo/client/sidebar/MultiRepoSidebar.tsx`
  - `paseo-multi-repo/tests/sidebar-trailing-actions.test.ts`

---

### `MOB001-T04`：Batch 1 关门验收票（独立 QA + Web E2E + Electron + 真机 + 独立 CR）

- **所属批次 / 插件**：Batch 1 关门 / `paseo-multi-repo`
- **依赖边（`Blocked-By`）**：`MOB001-T01, MOB001-T02, MOB001-T03`
- **状态**：`blocked`
- **追溯引用**：
  - 四文档基线：`01-prd.md v0.4`（§1.2 Q6）、`02-impact-analysis.md v0.4`（`IMP-MOB001-shared-02`）、`03-tech-spec.md v0.4`（§7.1/§7.2 Batch 1）、`04-test-plan.md v0.2`（§2、§5.2 `TC-MOB001-MR-04..06`、`TC-MOB001-SH-01..04`、§7 `EVID-MOB001-01..06,18,20,22,24`）
  - ID 映射：`REQ-MOB001-shared-01`、`REQ-MOB001-shared-02` / `AC-MOB001-shared-01`、`AC-MOB001-shared-02` / `DEC-MOB001-shared-02`
- **精确目标文件与行号区间（基线 `9beb913`）**：
  - 测试脚本与夹具：`paseo-multi-repo/tests/e2e/mob001-web.mjs`、`paseo-multi-repo/tests/e2e/mob001-electron.mjs`、`paseo-multi-repo/tests/e2e/mob001-native.md`、`paseo-multi-repo/tests/fixtures/mob001/data.mjs`、`paseo-multi-repo/tests/fixtures/mob001/host.mjs`
  - 只回归验证：`paseo-multi-repo/server/*`、`paseo-multi-repo/client/sidebar/diff-model.ts`、`paseo-multi-repo/tests/e2e/paseo-multi-repo.e2e.mjs`
- **具体改动点（仅写测试/证据与验收，不动生产源码除非阻塞返工）**：
  1. **独立 QA 单元与回归**：在隔离 worktree 运行 `(cd paseo-multi-repo && npm run typecheck && npm test)`，留存完整日志与退出码至 `paseo-multi-repo/test-results/mob001/<runId>/`。
  2. **真实浏览器 Playwright Web E2E（`ENV-WEB`）**：执行 `1280×800` ↔ `390×844` 往返 resize，实测 `MR-04` 4 场景单入口与宽屏偏好保留、`MR-05` 方案 A 行尾热区 `>=36px` / 零重叠 / 零横向溢出 / 焦点回落，输出**改造前后真实浏览器实拍对比图**并登记 `EVID-MOB001-04,05,18`。
  3. **Electron 独立核验（`ENV-ELECTRON`）**：于真实 Electron 宿主（或明确记录 `未测/受限` 依据）对照桌面行为，登记 `EVID-MOB001-20`。
  4. **Android 真机全分母抽检（`ENV-ANDROID`）**：逐项验证紧凑 #1–#10、#12 共 11/11 类适用点实际收起（原生非紧凑保留 #1–#12 全矩阵，缺平板时 #11 明记 `未测/受限` 并闭环），登记 `EVID-MOB001-06`。
  5. **独立 Codex CR 评审与 Batch 1 关门**：确认 `session-dock` 仍处基线 `9beb913` 零改动；获授权后执行 `paseo plugin reload paseo-multi-repo && paseo plugin ls`；归档独立 CR 报告、QA 报告与 **`EVID-MOB001-24` Batch 1 验收完成 UTC 时间戳**，正式解锁 Batch 2。
- **验收命令**：
  - `(cd paseo-multi-repo && npm run typecheck && npm test)`
  - `node paseo-multi-repo/tests/e2e/mob001-web.mjs`
  - `node paseo-multi-repo/tests/e2e/mob001-electron.mjs`（若受限则登记 `未测/受限`）
- **预期产物路径**：
  - `paseo-multi-repo/test-results/mob001/<runId>/EVID-MOB001-{01..06,18,20,22,24}/`
  - `paseo-multi-repo/tests/e2e/mob001-web.mjs`、`paseo-multi-repo/tests/e2e/mob001-electron.mjs`、`paseo-multi-repo/tests/e2e/mob001-native.md`

---

## 3. Batch 2 工单（`session-dock`）

> **硬门禁提醒（`DEC-MOB001-shared-02` / `TC-MOB001-SH-03`）**：以下 `MOB001-T05..T10` 均显式 `Blocked-By: MOB001-T04`。在 `MOB001-T04` 登记 `EVID-MOB001-24` Batch 1 关门 UTC 时间戳前，严禁开始任何 Batch 2 编码或提交！

---

### `MOB001-T05`：首帧 `activePlatform` 竞态消除与 `web.ts` 纯载体清理 `detachSubagentDockCarrier`

- **所属批次 / 插件**：Batch 2 / `session-dock`
- **依赖边（`Blocked-By`）**：`MOB001-T04`（Batch 1 关门后方可启动）
- **状态**：`blocked`
- **追溯引用**：
  - 四文档基线：`01-prd.md v0.4`（§4.1、§7）、`02-impact-analysis.md v0.4`（§2.3 `IMP-MOB001-session-dock-01`、§5.2 N01）、`03-tech-spec.md v0.4`（§1.1 `DEC-MOB001-shared-01` / `DEC-MOB001-session-dock-01`、§2.3.2）、`04-test-plan.md v0.2`（§5.2 `TC-MOB001-SD-01`、`TC-MOB001-SD-02`、`TC-MOB001-SH-04`）
  - ID 映射：`REQ-MOB001-shared-01`、`REQ-MOB001-session-dock-01` / `AC-MOB001-shared-01`、`AC-MOB001-session-dock-01` / `RISK-MOB001-shared-01`、`RISK-MOB001-session-dock-01` / `CONTRACT-MOB001-shared-01`、`CONTRACT-MOB001-session-dock-01` / `EVID-MOB001-07`、`EVID-MOB001-08`
- **精确目标文件与行号区间（基线 `9beb913`）**：
  - 新增 `session-dock/shared/layout.ts`（`isMobileOrCompact` 与 `hasWebDom`）
  - `session-dock/index.client.tsx:88`（`activePlatform = "web"`）、`L302-310`（`DockControllerIcon`）、`L626-723`（`startAgentSync` `L653,657,715`）、`L754`、`L769`
  - `session-dock/client/web.ts:196-225`、`L1428-1488`、`L1735-1768`（`unmountSubagentDock` & `syncSubagentDock`）、`L1829-1848`
  - 新增单测：`session-dock/tests/carrier-and-first-frame.test.ts`
- **具体改动点（严格 TDD 先红后绿、每行改动中文注释）**：
  1. **RED**：先在 `session-dock/tests/carrier-and-first-frame.test.ts` 编写失败单测：
     - 构造 `typeof document === "undefined"` 且 `Platform.OS === "android"`（及含 DOM polyfill 变体）并发触发 `startAgentSync()`，断言首帧 `activePlatform` 不为 `"web"`、零 DOM 访问且不崩溃（`TC-MOB001-SD-01`）。
     - 构造宽屏已入队待挂载 rAF、定时器与插槽 `MutationObserver`，随即切入 `compact: true` 调用 `detachSubagentDockCarrier()` 后再让旧插槽 DOM 出现，断言载体代次 `carrierMountEpoch` 已递增并拒绝旧挂载（`0` 重建 `.sd-card`），同时多父会话 `blockedExpandedByParent` 与 Web `manualState` 完整留存；区分 `unmountSubagentDock(..., { purgeSessionState: true })` 真正销毁态（`TC-MOB001-SD-02`）。
  2. **GREEN**：
     - 创建 `session-dock/shared/layout.ts` 提供 `isMobileOrCompact` 与 `hasWebDom`。
     - 在 `session-dock/index.client.tsx` 用 `Platform.OS` 保守初始化 `activePlatform` 并引入 `activeCompact: boolean | null = null`，`DockControllerIcon` 首次渲染拿到真实 `layout` 前不挂 `.sd-card`；确保 `DockControllerIcon` 全平台活跃执行 `listeners` 与监控，仅 `hasWebDom(layout) && !layout.compact` 触发 `syncSubagentDock`。
     - 在 `session-dock/client/web.ts` 拆分 `detachSubagentDockCarrier()`（递增 `carrierMountEpoch`、同步取消待挂载 rAF/定时器/`MutationObserver`、拆 `.sd-card`、保留 `blockedExpandedByParent` 与 `manualState`）与 `unmountSubagentDock(..., { purgeSessionState: true })`，并在 `syncSubagentDock` 异步回调入口校验 `hasWebDom && !compact && epoch === carrierMountEpoch`。
- **验收命令**：
  - `(cd session-dock && npm run typecheck && npm test)`
  - 定向单测：`node --import tsx --test session-dock/tests/carrier-and-first-frame.test.ts`
- **预期产物路径**：
  - `session-dock/shared/layout.ts`
  - `session-dock/index.client.tsx`
  - `session-dock/client/web.ts`
  - `session-dock/tests/carrier-and-first-frame.test.ts`

---

### `MOB001-T06`：服务端 `trigger-steer` 原子幂等账本与权威回查

- **所属批次 / 插件**：Batch 2 / `session-dock`
- **依赖边（`Blocked-By`）**：`MOB001-T04`（Batch 1 关门后方可启动）
- **状态**：`blocked`
- **追溯引用**：
  - 四文档基线：`01-prd.md v0.4`（§4.1、§5、§7）、`02-impact-analysis.md v0.4`（§2.3 `IMP-MOB001-session-dock-03`）、`03-tech-spec.md v0.4`（§1.1 `DEC-MOB001-session-dock-04`、§3.2.4、§4.2.5–4.2.6、§5.1、§6 行 9–11）、`04-test-plan.md v0.2`（§1.1、§5.2 `TC-MOB001-SD-08`、`TC-MOB001-SD-12`、§6）
  - ID 映射：`REQ-MOB001-session-dock-03` / `AC-MOB001-session-dock-06` / `RISK-MOB001-session-dock-04` / `CONTRACT-MOB001-session-dock-04` / `EVID-MOB001-14`、`EVID-MOB001-25`、`EVID-MOB001-26`
- **精确目标文件与行号区间（基线 `9beb913`）**：
  - `session-dock/shared/rpc.ts:108-141`（`TriggerSteerInputSchema` 增可选结构化 `requestId`、`TriggerSteerResultSchema`、`GetHudStateResultSchema` 增 `supportsRequestLedger` 与 `autoSteerSnapshot`、新增 `GetSteerRequestStatusInput/Result`）
  - `session-dock/server/state.ts:18,42,49-50,298-305,497-547`（保持 `version: 1`；新增 `manualSteerRequests`、`ledgerEpoch`、`ledgerInitializedAtMs`、`oldestRetainedCreatedAtMs`、`lastCorruptPrunedAtMs` 与 `stateWriteQueue`/`updateState` 原子预占与终态落盘）
  - `session-dock/server/auto-steer.ts:529-539,841-958`（发前预占、退队列后最终资格复核至 `handle.send()` 零 `await` 窗口、仅发前失败写 `rejected_pre_send`、`handle.send()` 抛错或 `sent` 写盘失败一律归 `unknown_after_send`、`redactSecrets` 脱敏）
  - `session-dock/server/rpc.ts:90-139`（注册 `session-dock.get-steer-request-status`，经 Host 权威快照 `paseo.agents.ref`/`paseo.parent-agent-id` + `dispatchedChildren` 交叉验证归属，失败返回 `UNAUTHORIZED_OR_UNKNOWN`）
  - 新增/扩展测试：`session-dock/tests/steer-ledger-rpc.test.ts`、`session-dock/tests/test_personal_core_guard.py`（新增 `test_extended_v1_state_with_manual_steer_requests_and_ledger_epoch`）
- **具体改动点（严格 TDD 先红后绿、每行改动中文注释）**：
  1. **RED**：
     - 在 `session-dock/tests/steer-ledger-rpc.test.ts` 编写失败单测：覆盖结构化 `steer_<createdAtMs>_<hex>=8+` 校验与 UUIDv4 拒绝、`REQUEST_ID_EXPIRED_OR_UNKNOWN`（含已淘汰键重投 `handle.send()` 0 次二次调用、丢账本重建后旧代次 `0ms` 与 `+30s` 样本、`createdAtMs <= ledgerInitializedAtMs`、未来超前 `> serverNowMs + 5_000`、损坏剔除键）、`64` 条全 `reserved_pre_send` 返回 `LEDGER_FULL_IN_FLIGHT` 不淘汰在途槽、`REQUEST_ID_CONFLICT`、零 `await` 窗口发前失败写 `rejected_pre_send`、发送抛错/写盘失败归 `unknown_after_send`、旧客户端不传 `requestId` 兼容、`get-steer-request-status` 缺 Host 权威归属返回 `UNAUTHORIZED_OR_UNKNOWN`。
     - 在 `session-dock/tests/test_personal_core_guard.py` 扩展夹具用例，使真实 guard 读取旧 v1 与扩展 v1（含 `manualSteerRequests`、`ledgerEpoch`、`autoSteerRecords`）均通过主会话与直属子分类断言。
  2. **GREEN**：
     - 扩展 `shared/rpc.ts`、保留 `state.json version: 1` 的 `server/state.ts` 原子账本持久化（仅淘汰最旧终态记录、单调推进 `oldestRetainedCreatedAtMs`）、`server/auto-steer.ts` 零 `await` 安全窗口与 `server/rpc.ts` 权威归属回查。
- **验收命令**：
  - `(cd session-dock && npm run typecheck && npm test)`
  - `python3 -m unittest -v session-dock/tests/test_personal_core_guard.py`（若环境缺仓外 `personal_core_guard.py` 则如实记录 `未测/外部脚本缺失`）
- **预期产物路径**：
  - `session-dock/shared/rpc.ts`、`session-dock/server/state.ts`、`session-dock/server/auto-steer.ts`、`session-dock/server/rpc.ts`
  - `session-dock/tests/steer-ledger-rpc.test.ts`、`session-dock/tests/test_personal_core_guard.py`

---

### `MOB001-T07`：客户端 Steer 跨重挂 4 态模块锁 + Archive 跨重进保守锁存 + `SubagentOpenScreen` 5 态桥接与三入口打通

- **所属批次 / 插件**：Batch 2 / `session-dock`
- **依赖边（`Blocked-By`）**：`MOB001-T04, MOB001-T05, MOB001-T06`（依赖 `shared/layout.ts` 与服务端 `requestId`/`get-steer-request-status` 契约）
- **状态**：`blocked`
- **追溯引用**：
  - 四文档基线：`01-prd.md v0.4`（§3.1、§4.1、§5、§7）、`02-impact-analysis.md v0.4`（§2.3 `IMP-MOB001-session-dock-02` / `IMP-MOB001-session-dock-03`）、`03-tech-spec.md v0.4`（§1.1 `DEC-MOB001-session-dock-03` / `DEC-MOB001-session-dock-04` / `DEC-MOB001-session-dock-05`、§3.1.2、§3.2.2–3.2.5、§4.2.4）、`04-test-plan.md v0.2`（§5.2 `TC-MOB001-SD-05`、`TC-MOB001-SD-06`、`TC-MOB001-SD-07`、`TC-MOB001-SD-09`）
  - ID 映射：`REQ-MOB001-session-dock-02`、`REQ-MOB001-session-dock-03` / `AC-MOB001-session-dock-02,04,06` / `RISK-MOB001-session-dock-03..05` / `CONTRACT-MOB001-session-dock-03..05` / `EVID-MOB001-11..15`
- **精确目标文件与行号区间（基线 `9beb913`）**：
  - 新增 `session-dock/client/steer-lock-store.ts`（模块级 4 态 Steer 锁与 `pendingArchiveTargetsByKey` + `hasWebDom` 下 `sessionStorage` 隔离键 `session-dock:archive-lock:v1:<hostId>`，严禁写 Q5 `deviceUiSettings`）
  - 新增 `session-dock/client/SubagentOpenScreen.tsx`（参照 `context-handoff/client/timeline-notice.tsx:174-229`）
  - `session-dock/client/timeline-monitor.ts:194,1008-1060`（对接 `steer-lock-store.ts` 与 `get-steer-request-status` 回查、旧服务端 `supportsRequestLedger !== true` 降级保守锁存）
  - `session-dock/index.client.tsx:278-297`（`archiveSubagent` 保守锁存与 `handle.current()/refresh()` + `archivedAt` 核对）、`L736-752`（注册 `SubagentOpenScreen`）
  - `session-dock/client/timeline-cards.tsx:243-319`（`SubagentTaskCard` `L260,309`）与 `L325-450`（`SubagentResultCard` `L374,424`）
  - `session-dock/client/web.ts:228-238,280-309`（`web + !compact` 维持既有路由）
  - 新增单测：`session-dock/tests/client-locks-and-open-screen.test.ts`
- **具体改动点（严格 TDD 先红后绿、每行改动中文注释）**：
  1. **RED**：先在 `session-dock/tests/client-locks-and-open-screen.test.ts` 编写失败单测：
     - **Steer 4 态模块锁**：`in_flight` / `locked_unknown` / `sent` / `unlocked_failed` 跨组件卸载重挂与切换主会话保持锁定；超时/断连后自动回查 `get-steer-request-status`，仅 `rejected_pre_send` 解锁重发，`unknown_after_send`/`UNAUTHORIZED_OR_UNKNOWN`/查无命中/旧服务端保守维持锁定；Host 失联禁用写按钮。
     - **Archive 保守锁存**：归档超时/断连后锁存 `${hostId}:${subagentId}`，注入普通分页列表缺席、`refresh()` 返回 `null`、单次活跃快照、手动重载重进均不解锁；仅正向观测 `archivedAt != null` 转为 `confirmed_archived`；不触碰 Q5 `deviceUiSettings` 或 `localStorage`。
     - **`SubagentOpenScreen` 5 态与反序**：固定 5 态枚举（`missing_navigation` / `navigation_error` / `empty_agent_id` / `confirmed_archived_or_missing` / `status_query_unknown`）；`handle.current() === null` 先 `await handle.refresh()` 命中即正常跳转；点击「重试检查/跳转」递增 `querySeq` + 单飞去重，模拟首次 `Q1` 在 `Q2` 挂起时或 `Q2` 完成后迟到均被丢弃且不重复调 `navigation.openAgent`；跨 Host `getPaseoClient(serverId)`、`parentAgentId` 返回主会话、`accessibilityRole="header"`/`accessibilityLiveRegion="polite"` 与三入口统一传参桥接。
  2. **GREEN**：实现 `steer-lock-store.ts`、`SubagentOpenScreen.tsx`，并更新 `timeline-monitor.ts`、`index.client.tsx`、`timeline-cards.tsx`、`web.ts`。
- **验收命令**：
  - `(cd session-dock && npm run typecheck && npm test)`
  - 定向单测：`node --import tsx --test session-dock/tests/client-locks-and-open-screen.test.ts`
- **预期产物路径**：
  - `session-dock/client/steer-lock-store.ts`、`session-dock/client/SubagentOpenScreen.tsx`
  - `session-dock/client/timeline-monitor.ts`、`session-dock/index.client.tsx`、`session-dock/client/timeline-cards.tsx`、`session-dock/client/web.ts`
  - `session-dock/tests/client-locks-and-open-screen.test.ts`

---

### `MOB001-T08`：Q5 `scope: "device"` 设备级持久化状态机

- **所属批次 / 插件**：Batch 2 / `session-dock`
- **依赖边（`Blocked-By`）**：`MOB001-T04, MOB001-T05`（依赖 `shared/layout.ts` 的 `Platform.OS`/`hasWebDom` 守卫）
- **状态**：`blocked`
- **追溯引用**：
  - 四文档基线：`01-prd.md v0.4`（§4.1 Q5、§7）、`02-impact-analysis.md v0.4`（§2.3 `IMP-MOB001-session-dock-04`）、`03-tech-spec.md v0.4`（§1.1 `DEC-MOB001-session-dock-06`、§4.2.7、§5.2、§6 行 13、§8）、`04-test-plan.md v0.2`（§5.2 `TC-MOB001-SD-10`、`TC-MOB001-SD-11`）
  - ID 映射：`REQ-MOB001-session-dock-04` / `AC-MOB001-session-dock-05` / `RISK-MOB001-session-dock-06` / `CONTRACT-MOB001-session-dock-06` / `EVID-MOB001-16`、`EVID-MOB001-17`
- **精确目标文件与行号区间（基线 `9beb913`）**：
  - 新增 `session-dock/shared/device-ui-settings.ts`（`sessionDockDeviceUiSettings`，`scope: "device"`，键 `session-dock-device-ui`，仅含 `dismissedIssueKeysByKey` 与 `blockedExpandedByKey`，Zod `z.preprocess` 坏载荷归一化与全默认）
  - 新增 `session-dock/client/device-ui-store-sync.ts`（参照 `paseo-multi-repo/client/store/use-device-ui-store-sync.ts:37-90` 与 `ui-store.ts:1010-1290`）
  - 只回归核对（**严禁注册 `deviceUiSettings`**）：`session-dock/index.server.ts:87`、`session-dock/shared/settings.ts:22-27`、`session-dock/client/ui-state.ts:9-10,122-205`、`session-dock/client/web.ts:164,196-220,1749,1757`
  - 新增单测：`session-dock/tests/device-ui-settings-sync.test.ts`
- **具体改动点（严格 TDD 先红后绿、每行改动中文注释）**：
  1. **RED**：在 `session-dock/tests/device-ui-settings-sync.test.ts` 编写 11 类全覆盖失败单测：
     ① 防抖 `250ms` 成功落盘后冷重启保留；② 在途未完成强杀或 `save()` 返回 `false`；③ 首次读 `status === "error"`（`ErrorGuard`）禁覆写磁盘；④ `status === "ready"` 经 `z.preprocess` 归一化根 `null`/非数组/`false` 坏载荷保留有效字段并自愈；⑤ **`status === "invalid"`（无 `values`，仅 `error + revision`）空态渲染不自动覆写，仅显式用户变更以 `settings.revision` 写干净文档自愈**；⑥ **`reload(): Promise<void>` 置 `awaitingReload = true` 不消费旧闭包 `revision`，待 Hook/Store 响应式收到新 `SettingsState` 后合并补丁重试（最多 2 次）**；⑦ **卸载在途期间同设置域重挂共享同一模块级单写队列（`inFlightDeviceSave`/`pendingDevicePatch`/`pendingFlushAfterInFlight`）不并发双写**；⑧ `${hostId}:${parentAgentId}` 多 Host 隔离；⑨ 非活跃 `16` & **活跃高危告警键豁免 `128` 会话淘汰** & 阻塞 `64` LRU；⑩ `index.server.ts` 零注册 `sessionDockDeviceUiSettings` 静态/运行断言；⑪ Web 端（`Platform.OS === "web"`）直接短路不挂载 `useSettings`，沿用既有 `localStorage` 与 `blockedExpandedByParent`。
  2. **GREEN**：实现 `session-dock/shared/device-ui-settings.ts` 与 `session-dock/client/device-ui-store-sync.ts`，确保 Web 端零侵入且 `index.server.ts` 零注册。
- **验收命令**：
  - `(cd session-dock && npm run typecheck && npm test)`
  - 定向单测：`node --import tsx --test session-dock/tests/device-ui-settings-sync.test.ts`
- **预期产物路径**：
  - `session-dock/shared/device-ui-settings.ts`
  - `session-dock/client/device-ui-store-sync.ts`
  - `session-dock/tests/device-ui-settings-sync.test.ts`

---

### `MOB001-T09`：`NativeSessionDockSheet`（`S1-A` 一体化滚动 Sheet）与跨端 `addComposerPill` `popover` 接入

- **所属批次 / 插件**：Batch 2 / `session-dock`
- **依赖边（`Blocked-By`）**：`MOB001-T04, MOB001-T05, MOB001-T07, MOB001-T08`（集成首帧门控、Steer/归档锁、`SubagentOpenScreen` 与 `deviceUiSettings`）
- **状态**：`blocked`
- **追溯引用**：
  - 四文档基线：`01-prd.md v0.4`（§3.1、§4.1 `S1-A`、§7）、`02-impact-analysis.md v0.4`（§2.3 `IMP-MOB001-session-dock-01`）、`03-tech-spec.md v0.4`（§1.1 `DEC-MOB001-session-dock-02`、§2.3.2、§3.1.2）、`04-test-plan.md v0.2`（§5.2 `TC-MOB001-SD-03`、`TC-MOB001-SD-04`）
  - ID 映射：`REQ-MOB001-session-dock-01`、`REQ-MOB001-session-dock-03` / `AC-MOB001-session-dock-01,06` / `RISK-MOB001-session-dock-02` / `CONTRACT-MOB001-session-dock-02` / `EVID-MOB001-09`、`EVID-MOB001-10`
- **精确目标文件与行号区间（基线 `9beb913`）**：
  - 新增 `session-dock/client/NativeSessionDockSheet.tsx`（`S1-A` 一体化滚动 Sheet，复用 `T07` Steer/归档锁与 `SubagentOpenScreen` 桥接、`T08` `deviceUiSettings` 偏好）
  - `session-dock/index.client.tsx:510-624`（`reconcilePills`、`addComposerPill` `L596-612` 保留 `isMobileOrCompact` 胶囊并绑定 `behavior: { kind: "popover", Content: NativeSessionDockSheet }`）
  - 新增单测：`session-dock/tests/native-sheet-and-pill.test.ts`
- **具体改动点（严格 TDD 先红后绿、每行改动中文注释）**：
  1. **RED**：在 `session-dock/tests/native-sheet-and-pill.test.ts` 编写失败单测：
     - 断言 `isMobileOrCompact(layout)` 下胶囊文案精简与 `behavior: { kind: "popover", Content: NativeSessionDockSheet }` 挂载；`web + !compact` 不渲染该 `popover` Sheet。
     - 断言全生命周期 5 态（主 HUD 正常、待确认权限/高危告警、高危阻塞展开、纠偏/归档在途锁、Host 失联只读）均 **0 自动弹窗**，仅用户点击胶囊展开独立 `popover`。
     - 断言 `S1-A` 信息密度上限与滚动容器：顶栏 `<=10` 项、主 HUD `<=6` 项、排序子列表 `<=12` 项、子 Agent `>3` 时启用 `ScrollView` + 滚动引导提示。
     - 断言插件可控无障碍与键盘边界：`hasWebDom(layout)` 下容器 `role="dialog"`、打开时初始焦点入内、`Escape` 关闭并尽力回落焦点；原生端具备中文 `accessibilityLabel` 与读屏语义。
  2. **GREEN**：实现 `NativeSessionDockSheet.tsx`（`S1-A` 视觉布局对齐已确认 `@2x` 样例图），并接入 `index.client.tsx` `reconcilePills` / `addComposerPill`。
- **验收命令**：
  - `(cd session-dock && npm run typecheck && npm test)`
  - 定向单测：`node --import tsx --test session-dock/tests/native-sheet-and-pill.test.ts`
- **预期产物路径**：
  - `session-dock/client/NativeSessionDockSheet.tsx`
  - `session-dock/index.client.tsx`
  - `session-dock/tests/native-sheet-and-pill.test.ts`

---

### `MOB001-T10`：Batch 2 关门验收票（独立 QA + Python Guard + Web E2E + Electron + 真机 + 独立 CR）

- **所属批次 / 插件**：Batch 2 关门 / `session-dock`
- **依赖边（`Blocked-By`）**：`MOB001-T05, MOB001-T06, MOB001-T07, MOB001-T08, MOB001-T09`
- **状态**：`blocked`
- **追溯引用**：
  - 四文档基线：`01-prd.md v0.4`（§1.2 Q6）、`02-impact-analysis.md v0.4`（`IMP-MOB001-shared-02`）、`03-tech-spec.md v0.4`（§7.1/§7.2 Batch 2）、`04-test-plan.md v0.2`（§1.1、§2、§5.2 `TC-MOB001-SD-03..13`、`TC-MOB001-SH-01..04`、§7 `EVID-MOB001-07..17,19,21,23,25..28`）
  - ID 映射：`REQ-MOB001-shared-01`、`REQ-MOB001-shared-02` / `AC-MOB001-shared-01`、`AC-MOB001-shared-02` / `DEC-MOB001-shared-02`
- **精确目标文件与行号区间（基线 `9beb913`）**：
  - 测试脚本与夹具：`session-dock/tests/e2e/mob001-web.mjs`、`session-dock/tests/e2e/mob001-electron.mjs`、`session-dock/tests/e2e/mob001-native.md`、`session-dock/tests/fixtures/mob001/{data,host,carrier,settings}.mjs`
  - 只回归验证：`session-dock/server/hooks.ts`（`paseo.session-role=main` 仅主接力不入 `dispatchedChildren`）、`session-dock/server/summarizer.ts`、`context-handoff` 标签契约
- **具体改动点（仅写测试/证据与验收，不动生产源码除非阻塞返工）**：
  1. **前置顺序核验（`SH-03`）**：校验 `EVID-MOB001-24`（Batch 1 验收完成 UTC 时间戳）严格早于 Batch 2 票据解锁与首次编码提交 UTC 时间戳，记录早编码晚发布拒绝反例覆盖证明。
  2. **独立 QA 单元、回归与 Python Guard**：运行 `(cd session-dock && npm run typecheck && npm test)` 与独立命令 `python3 -m unittest -v session-dock/tests/test_personal_core_guard.py`（留存两份 v1 夹具文件 SHA-256、主会话/直属子断言与退出码 `0`，或如实记录 `未测/外部脚本缺失`）至 `EVID-MOB001-23,25,26`。
  3. **真实浏览器 Playwright Web E2E（`ENV-WEB` Paseo `0.18.1`）**：在 `390×844` 实测 `UNK-MOB001-01` Popover 焦点与 `Escape`、宽窄切换保留 `blockedExpandedByParent` 与 `manualState`、`1280×800` 桌面 `.sd-card` 零回归，输出**改造前后真实浏览器实拍对比图**并登记 `EVID-MOB001-10,19`。
  4. **Electron 独立核验（`ENV-ELECTRON`）与真机验收（`ENV-ANDROID`/`ENV-IOS`）**：对照桌面 `.sd-card`（`EVID-MOB001-21`）；真机实测 `S1-A` 0 自动弹窗、三入口 `SubagentOpenScreen` 5 态与返回、4 态 Steer/归档锁及 `deviceUiSettings` 冷重启保留与读屏（`EVID-MOB001-27`）。
  5. **独立 Codex CR 评审、停写回滚演练记录与双批收口**：确认 `paseo-multi-repo` 维持 Batch 1 已交付版本不变；获授权后执行 `paseo plugin reload session-dock && paseo plugin ls`；归档独立 CR 报告、QA 报告与 `EVID-MOB001-28`（Batch 2 交付验收 UTC 时间戳与停写/权威账本无残留 `reserved_pre_send` 回滚门禁核验）。
- **验收命令**：
  - `(cd session-dock && npm run typecheck && npm test)`
  - `python3 -m unittest -v session-dock/tests/test_personal_core_guard.py`
  - `node session-dock/tests/e2e/mob001-web.mjs`
  - `node session-dock/tests/e2e/mob001-electron.mjs`（若受限则登记 `未测/受限`）
- **预期产物路径**：
  - `session-dock/test-results/mob001/<runId>/EVID-MOB001-{07..17,19,21,23,25..28}/`
  - `session-dock/tests/e2e/mob001-web.mjs`、`session-dock/tests/e2e/mob001-electron.mjs`、`session-dock/tests/e2e/mob001-native.md`
