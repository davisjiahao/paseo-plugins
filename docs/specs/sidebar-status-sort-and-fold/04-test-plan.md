# 04 · 独立测试方案与用例设计：侧边栏按状态排序与未活跃会话默认折叠（SSF-001）

> 本文是**代码前的独立测试设计**。依据处于 `InReview` 的 [01 PRD](01-prd.md)（`v1.3`）、[02 影响分析](02-impact-analysis.md)（`v1.3`）与 [03 技术方案](03-tech-spec.md)（`v1.3`）编写，详见 [使用与来源索引](README.md)。参考 S02（ISO/IEC/IEEE 29119-3:2021）、S03（ISO/IEC/IEEE 29119-2:2021）及 S08（Playwright）资料作团队适配，不宣称全面符合标准。本文不填写虚构执行结果，编码后在各服务执行记录中关联真实证据。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `SSF-001`（本地 Markdown 规格驱动；无外部 Issue Tracker） |
| 文档视角 / 归属服务 | 单仓 · `paseo-multi-repo` |
| 文档 ID / 模板修订 | `DOC-SSF001-04` / `v2.0` |
| 文档版本 / 源码基线 | `v1.3`（依据 Gate 1–4 定向复核 R3 `cr-spec-gate1-4-r3-verify.md` 收口 P0-01/02、P1-02/03/07/08/09）/ 源码基线 `397fe0c2967859b3940b0903b02be72375447583`（分支 `feat/sidebar-status-sort-fold`） |
| 文档状态 | `Approved`（`led` 核验 R1/R2/R3 与 QA 复核全部闭环，绑定 `v1.3` 指纹 `6105d0bdb7fd0f3be7493e773cc5073810202589c7cf382678d23f0988bba2f1`） |
| 作者 / 责任人 | `qa`（独立测试设计 Agent，未参与 01/02/03 编写与生产源码实现） |
| 贡献人 / 各服务设计人 | `fe`（`paseo-multi-repo` 现状与技术接缝提供方）、`led`（总需求与门禁协调） |
| 独立评审人 / led 核验人 | `cr`（独立 `reviewer` Agent，R1 `cr-spec-gate1-4.md`、R2 `cr-spec-gate1-4-r2.md`、R3 `cr-spec-gate1-4-r3-verify.md`，待 R4 定向复核） / `led` |
| 更新日期 / 来源核查日期 | `2026-12-02` / `2026-12-02` |
| 关联文档与规格指纹（`v1.3`） | [01 PRD](01-prd.md)（`v1.3` · `6fd6c51ef9745cb44741d511c4aaae59dc87e2559ea74bfda185480432bf317c`）、[02 影响分析](02-impact-analysis.md)（`v1.3` · `4243ce75731207c3138496df0fd30b83b2b728aef66b9354965262ba9ef4daf1`）、[03 技术方案](03-tech-spec.md)（`v1.3` · `508b71e1b326da719c40c8f6033a77fd708e9ed1d1173f9c1abd3fafece8c68c`）；全部 5 份 `v1.3` 独立审阅指纹绑定见 `/tmp/opencode/paseo-sidebar-status-sort/qa-design-review.md` |
| 共享总纲 / 共享契约 | `N/A`（单仓单插件 `paseo-multi-repo` 变更，无跨仓共享总纲） |
| 本服务切片 / 实际工作区 | `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold`（分支 `feat/sidebar-status-sort-fold`） |
| 适用 / 裁剪 | 适用：`paseo-multi-repo` 单元/AST/独立微基准单测与真实 Google Chrome E2E；裁剪：BFF 与独立后端 API/DB/MQ 章节 `N/A`（本需求纯前端视图模型、本地存储与设置页，无服务端 RPC/DB 变更） |
| Gate / 审批对应版本 | `Gate 4` / 待独立 `cr` R4 定向复核关闭并经 `led` 核验后绑定 `v1.3` 及文件 SHA-256（源码基线与规格指纹分离登记） |

## 1. 策略、入口与覆盖

### 1.1 各服务独立入口

| 服务 / 变更性质 | 自身验收入口与环境 | 层级与工具版本 / runner | 使用真实依赖还是哪些 MOCK | 可得结论 / 不覆盖范围 | 脚本与证据计划位置 |
| --- | --- | --- | --- | --- | --- |
| `paseo-multi-repo` · 纯模型、Store、AST 守卫与独立微基准（直接修改） | `paseo-multi-repo` 包目录（Node `v23.10.0` + `tsx 4.21.0`） | 单元/集成/AST 单测：`npm run check`（`tsc --noEmit` + `tests/e2e/*.mjs` 语法检查 + `node --import tsx --test --test-concurrency=2 tests/*.test.ts`）；唯一微基准：`node --import tsx scripts/bench-sidebar-model.ts` | Web `localStorage` 使用 `installFakeWindow()` + `try/finally` 恢复及 storage 订阅接缝（`MOCK-SSF001-01`）；Native `SettingsState` 使用共享可变 `save(): Promise<boolean>` / 抛错与 `reload()` 桩（`MOCK-SSF001-02`）；纯模型、纯 helper、静态 JSX/AST 守卫无 Mock | 验证 `sidebar-status.ts`、`sidebar-model.ts`、`ui-store.ts`、`sidebar-sort-submit.ts`、`InactiveFoldRow.tsx` 纯 helper/静态契约、AST 守卫与 `<20ms` 性能；Node 单测不替代真实浏览器组件点击、`stopPropagation`、键盘与树线 DOM 几何渲染 | `paseo-multi-repo/tests/*.test.ts`、`scripts/bench-sidebar-model.ts`；证据日志 `/tmp/opencode/paseo-sidebar-status-sort/` |
| `paseo-multi-repo` · 真实浏览器端到端 UI（直接修改） | 隔离临时 Paseo Daemon（回环端口 `16767–16899`）+ `https://app.paseo.sh` + `/Applications/Google Chrome.app`（`158.0.8127.88`，隔离 `userDataDir`） | 真浏览器 E2E；Playwright `1.58.2`（`tests/e2e/paseo-multi-repo.e2e.mjs --isolated --ssf001` 专项，**编码票待实现**；拒绝无 `--isolated` 运行，且与默认 `MRW-001` 互斥） | 真实隔离 Paseo Daemon + 真实 Git 仓库与真实工作区/Agent 快照（无 `page.route` 网络伪造，非 Mock）；活体状态触发器在 `preflight` 探测受控 provider 能力并记录 readiness/hold/release 证据，缺失能力子项如实标 `BLOCKED(env)` | 验证 `1280×800` 与 `390×844` 亮/暗色主题真实渲染、方案 A 样式与 `TreeConnectors` 端点、双入口同步、坐标禁用防抖、几何零交叠、零控制台报错与 `page.reload()` 持久化；不覆盖 React Native iOS/Android 真机手势 | `paseo-multi-repo/tests/e2e/`；实拍图与报告 `paseo-multi-repo/test-results/ssf001/` |
| `paseo-multi-repo` · 既有 E2E 安全隔离回归（只回归适配） | 同上隔离 Daemon + 真实 Chrome（严禁直连主 daemon `6767`） | 真浏览器 E2E（隔离分路：`--isolated`、`--isolated --mrs001`、以及编码票补齐的隔离 MSG 入口 `--isolated --mra001 --msg001` 或显式接入隔离 `verifyMsg001` 分支） | 同上真实隔离环境 | 验证既有自由对话/Bots/多仓/消息流用例在默认折叠启用后先展开或按新默认正常工作；严禁裸跑 `--msg001` 直连 `6767` 或未接线的 `--isolated --msg001` 漏跑 | `paseo-multi-repo/tests/e2e/`；报告 `paseo-multi-repo/test-results/ssf001/` |
| BFF / 后端服务 / `session-dock` | `N/A` | `N/A` | `N/A`（`02` §2.3.C 已核实排除：`session-dock` 已于 `397fe0c` 完成，`server/` 无改动） | 不涉及 | `N/A` |

```mermaid
flowchart TB
    U["paseo-multi-repo 单元/AST/独立微基准<br/>(node --import tsx)"] --> A["纯模型排序/折叠/迁移/8箭头守卫/<20ms P95证据"]
    B["真实 Google Chrome 158 (隔离 userDataDir) + Playwright 1.58.2"] --> F["https://app.paseo.sh 连接隔离 Paseo Daemon"]
    F --> T["真实插件加载 (PASEO_E2E_PLUGIN_DIR) + 真实 Git 仓与 Agent 快照"]
    T --> E["双视口(1280×800 / 390×844) + 亮暗主题 + 实拍对比图证据"]
```

### 1.2 需求、风险与用例追溯

| REQ / AC | IMP / RISK | CONTRACT / DEC 及版本 | 服务入口 | TC 清单及优先级依据 | DATA / MOCK / 真实依赖 | 遗漏或裁剪理由 / 责任人 |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-01` / `AC-01` | `IMP-01` / `RISK-01,02,07` | `CONTRACT-01,02` / `DEC-01` (`v1.3`) | `shared/schema.ts`, `ui-store.ts`, `sidebar-sort-submit.ts`, `RepoSetsScreen.tsx`, `MultiRepoSidebar.tsx` | `TC-01` (P0), `TC-02` (P0), `TC-03` (P0), `TC-12` (P0) | `DATA-04,06` / `MOCK-01,02` / 隔离真实 Daemon | 无遗漏；Native 真机手势按本机 Web/Node 边界裁剪 |
| `REQ-02` / `AC-02` | `IMP-02` | `CONTRACT-03` / `DEC-02,03` (`v1.3`) | `sidebar-model.ts`, `MultiRepoSidebar.tsx`, `review-comments-model.ts` | `TC-04` (P0), `TC-12` (P0) | `DATA-01,06` / 真实隔离 Daemon | 无遗漏 |
| `REQ-03` / `AC-03` | `IMP-02` | `CONTRACT-03` / `DEC-02,03` (`v1.3`) | `sidebar-status.ts`, `sidebar-model.ts` | `TC-04` (P0), `TC-12` (P0) | `DATA-01,06` / 真实隔离 Daemon | 无遗漏 |
| `REQ-03,04` / `AC-04` | `IMP-02,03` / `RISK-03` | `CONTRACT-03,04` (`v1.3`) | `sidebar-status.ts`, `sidebar-model.ts`, `MultiRepoSidebar.tsx` | `TC-05` (P0), `TC-13` (P0) | `DATA-02,06` / 真实隔离 Daemon | 无遗漏 |
| `REQ-04` / `AC-05` | `IMP-03` | `CONTRACT-04` (`v1.3`) | `sidebar-model.ts`, `MultiRepoSidebar.tsx` | `TC-06` (P0), `TC-13` (P0) | `DATA-01,03,06` / 真实隔离 Daemon | 无遗漏 |
| `REQ-05` / `AC-06` | `IMP-03` | `CONTRACT-04,05` (`v1.3`) | `MultiRepoSidebar.tsx`, `InactiveFoldRow.tsx` | `TC-07` (P0), `TC-09` (P0), `TC-13` (P0), `TC-18` (P1) | `DATA-03,06` / 真实隔离 Daemon | 无遗漏 |
| `REQ-06` / `AC-07` | `IMP-03` | `CONTRACT-04` (`v1.3`) | `sidebar-model.ts`, `MultiRepoSidebar.tsx` | `TC-07` (P0), `TC-13` (P0) | `DATA-03,06` / 真实隔离 Daemon | 无遗漏 |
| `REQ-07` / `AC-08` | `IMP-03` / `RISK-04` | `CONTRACT-04` / `DEC-04` (`v1.3`) | `sidebar-model.ts`, `MultiRepoSidebar.tsx` | `TC-07` (P0), `TC-14` (P0) | `DATA-03,06` / 真实隔离 Daemon | 无遗漏 |
| `REQ-07` / `AC-09` | `IMP-03,04` / `RISK-05` | `CONTRACT-04,05` / `DEC-04` (`v1.3`) | `MultiRepoSidebar.tsx`, `InactiveFoldRow.tsx` | `TC-08` (P0), `TC-15` (P0) | `DATA-03,06` / 真实隔离 Daemon | 无遗漏 |
| `REQ-02,04` / `AC-10` | `IMP-02,03` | `CONTRACT-03,04` (`v1.3`) | `sidebar-model.ts`, `MultiRepoSidebar.tsx` | `TC-05` (P0), `TC-16` (P0) | `DATA-02,06` / 真实隔离 Daemon | 无遗漏 |
| `REQ-01,08` / `AC-11` | `IMP-01,04` / `RISK-01,02,06,07` | `CONTRACT-01,02,05` / `DEC-01,05,06` (`v1.3`) | `ui-store.ts`, `tests/sidebar-icon-chevron-order.test.ts`, `tests/client-icons.test.ts`, `tests/device-ui-store-sync.test.ts` | `TC-02` (P0), `TC-10` (P0), `TC-18` (P1), `TC-19` (P1) | `DATA-04,06` / `MOCK-01` / 真实隔离 Daemon | `tests/provisioner.test.ts` 3 叶 2 父精确基线失败树显式隔离（见 §2） |
| `REQ-08` / `AC-12` | `IMP-02,04` / `RISK-06` | `CONTRACT-03,05` / `DEC-05` (`v1.3`) | `sidebar-model.ts`, `InactiveFoldRow.tsx`, `MultiRepoSidebar.tsx` | `TC-09` (P0), `TC-11` (P1), `TC-17` (P0) | `DATA-05,06` / 真实隔离 Daemon | 无遗漏 |

> 注：表中简写 `TC-01`..`TC-19` 均指 `TC-SSF001-paseo-multi-repo-01`..`19`；`DATA-01`..`06` 指 `DATA-SSF001-01`..`06`；`MOCK-01`..`02` 指 `MOCK-SSF001-01`..`02`（`TC-12..19` 使用真实隔离 Daemon，不列入 Mock）。网络异常/连接超时/HTTP 504 类用例 `N/A`（本需求无新增 HTTP/RPC 调用）。

## 2. 环境、版本与可复跑执行设计

| ENV ID / 服务 | actual worktree / 需求分支 | 计划环境、入口与访问前提 | 部署版本/包/build/前端资产指纹取证方法 | 客户端/浏览器/时区/依赖版本 | 授权范围与隔离限制 |
| --- | --- | --- | --- | --- | --- |
| `ENV-SSF001-UNIT` / `paseo-multi-repo` | `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` / `feat/sidebar-status-sort-fold` | 本机 Node 进程，工作目录为 `<worktree>/paseo-multi-repo` | `git rev-parse HEAD`、`git status --short`、`shasum -a 256` 变更源码清单；**同环境指纹**（`node -v`、`uname -m`、`readlink -f node_modules`） | Node `v23.10.0`、`tsx 4.21.0`、`typescript 5.9.3`、`zod 4.4.3`、`@getpaseo/plugin 0.18.1` | 只读或写 `/tmp/opencode/paseo-sidebar-status-sort/`；严禁修改 `~/.paseo/`；收口前清理临时 `node_modules` 软链（如存在） |
| `ENV-SSF001-E2E` / `paseo-multi-repo` | `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` / `feat/sidebar-status-sort-fold` | 隔离临时 Paseo Daemon（`127.0.0.1:16767–16899` 空闲端口）+ `https://app.paseo.sh` | 隔离 daemon 加载 `<worktree>/paseo-multi-repo`；记录 `git rev-parse HEAD`、Playwright `1.58.2`、Chrome `158.0.8127.88`（隔离 `userDataDir`）、`preflight` 报告、基线/候选资产指纹及 `~/.paseo/config.json` 前后 `sha256` + `~/.paseo` 顶层目录列表快照 | `/Applications/Google Chrome.app`（`158.0.8127.88`）、Playwright `/opt/homebrew/lib/node_modules/playwright`（`1.58.2`）、时区 `Asia/Shanghai` | 使用 `/private/tmp/paseo-e2e-home-<ts>`、`/private/tmp/paseo-e2e-chrome-<ts>` 与 `/tmp/paseo-e2e-repos-<ts>` 隔离目录；**严禁**连接主 daemon `6767` 或写入 `~/.paseo/config.json`；**禁止** E2E 依赖不透传的 `aria-expanded` |

> **既有基线失败隔离口径与同环境对照条款（`EVID-SSF001-05` & `MEMORY.md`）**：
> 基线 `397fe0c` 运行 `cd paseo-multi-repo && npm run check` 时，`tests/provisioner.test.ts` 中 `5` 项失败计数由 **3 个叶用例**（`tracked`、`untracked`、`unpushed`，均带精确签名 `AssertionError [ERR_ASSERTION]: Missing expected rejection.` + `expected: /ROLLBACK_INCOMPLETE/` + `operator: 'rejects'`）及其**导出的 2 个父汇总**（`创建失败补偿保留已改变的 worktree`、`provisioner 真实 Git 仓全链路集成测试`）构成（`402` 项中 `397` 通过、`5` 失败，原始退出码 `1`）。验收 `TC-SSF001-paseo-multi-repo-10` 时，须核对：1) **同环境指纹核对（P1-09）**：同时记录基线与候选的 `node -v`、macOS 架构 `uname -m`、`git rev-parse HEAD` 与依赖来源（`readlink -f paseo-multi-repo/node_modules` 或目录哈希）；**若候选与既有历史基线环境指纹不一致，须在同一环境下重跑基线 `397fe0c` 对照后再应用 3 叶 2 父失败树隔离**（严禁直接沿用异环境基线失败名单）；2) 侧栏/排序/store/AST 守卫/`InactiveFoldRow` 全部单测 100% 通过；3) 非 `provisioner.test.ts` 的其余单测 0 新增失败；4) **同一 `provisioner.test.ts`（含上述 2 个父汇总下）亦严禁任何新增或异质叶失败**（超出上述 3 个叶路径+精确签名的任何失败即直接阻断）；5) 如实记录 `npm run check` 原始退出码（不得以基线比较冒充 `exit 0` 全绿）。严禁顺手修改或跳过 `provisioner.test.ts`。

### 2.1 Runner 方案字段（`paseo-multi-repo`）

| 字段 | 单元/AST/独立微基准 Runner | 真实浏览器 E2E Runner（含待实现专项与安全隔离参数） |
| --- | --- | --- |
| runner 脚本 / 版本 / 工作目录 | `paseo-multi-repo/package.json` (`check` / `test`) 与唯一微基准 `scripts/bench-sidebar-model.ts`，工作目录 `<worktree>/paseo-multi-repo` | `paseo-multi-repo/tests/e2e/paseo-multi-repo.e2e.mjs`（配合 `isolated-daemon.mjs` 与 `capability-preflight.mjs`）。**现状与待实现声明**：当前 `paseo-multi-repo.e2e.mjs:40-76` **尚未实现** `--ssf001` 专项开关与 `PASEO_E2E_PLUGIN_DIR`（`PLUGIN_ROOT_DIR` 固定 `path.resolve(import.meta.dirname, "../..")`），且 `RUN_COMBINED_MSG001 = RUN_MRA001 && argv.includes("--msg001")`（L50,2092-2094）导致单传 `--isolated --msg001` 不会执行 `verifyMsg001`，裸 `--msg001` 则不在 `IS_ISOLATED`（L69-70）默认直连 `6767`；以上专项入口、`DATA-SSF001-06` 造数与隔离 MSG 入口均为**编码票待实现/修复产物** |
| 既有真实参数与预检条件 | `git rev-parse --show-toplevel && node -v && uname -m && test -e node_modules`；缺失 `node_modules` 或 Node 不可用则停止 | `--isolated --ssf001` **拒绝无 `--isolated` 运行**、**互斥于默认全量 `MRW-001` 套件**，开跑前强制核验 `PASEO_HOME` 为隔离临时目录且 `--plugin-dir`（`PASEO_E2E_PLUGIN_DIR`）已加载本 worktree 插件（`paseo plugin ls`）。**两层预检与阻塞口径（P1-07）**：① **全局环境预检失败（返回退出码 `2` 并中止整套 E2E）**：无 Chrome（`test -d "/Applications/Google Chrome.app"` 失败）、无 Playwright（`require('/opt/homebrew/lib/node_modules/playwright')` 失败）、无法启动隔离 Daemon、回环端口（`16767–16899`）耗尽或 `PASEO_E2E_PLUGIN_DIR` 插件未加载；② **局部活体能力缺失（不退 `2`，其余真实 E2E 照常执行）**：全局预检通过但隔离 Daemon 缺乏受控 provider 触发特定活体状态时，其余真实 E2E（默认排序菜单/持久化/四作用域折叠/全空闲兜底/选中豁免/搜索禁用/双视口几何/前后实拍）照常执行，仅受缺能力影响的活体子断言按 `DATA-06` 映射表精确标 `BLOCKED(env)` |
| seed 命令及输入 | 纯内存测试夹具（内联于 `tests/*.test.ts` & `scripts/bench-sidebar-model.ts`），无需外部 seed | **编码票待实现**：`--isolated --ssf001` 专项调用 `isolated-daemon.mjs` 在 `/tmp/paseo-e2e-repos-<ts>` 创建真实多仓、单仓 B/C 与各状态会话，记录真实 SDK 返回 scoped IDs，实时写入 `test-results/ssf001/<runId>/manifest.json`（含 `daemonOwner`、`chromeUserDataDir`、`chromePid`） |
| stub 安装/验证命令 | `installFakeWindow()`（`tests/ui-store.test.ts` + `try/finally` 恢复）与共享可变 `SettingsState` 桩 `MOCK-SSF001-02`（`tests/sidebar-sort.test.ts`）随单测进程加载与销毁 | `N/A`（E2E 使用隔离真实 Daemon + 真实 Chrome，不挂载 `page.route` 网络桩） |
| 用例执行命令 | `cd <worktree>/paseo-multi-repo && npm run check > /tmp/opencode/paseo-sidebar-status-sort/check.log 2>&1`<br/>定向：`node --import tsx --test tests/sidebar-sort.test.ts tests/ui-store.test.ts tests/sidebar-model.test.ts tests/sidebar-fold-row.test.ts tests/sidebar-icon-chevron-order.test.ts tests/client-icons.test.ts tests/device-ui-store-sync.test.ts`<br/>微基准：`cd <worktree>/paseo-multi-repo && node --import tsx scripts/bench-sidebar-model.ts > /tmp/opencode/paseo-sidebar-status-sort/unit-perf.log 2>&1` | 待实现专项：`node tests/e2e/paseo-multi-repo.e2e.mjs --isolated --ssf001`；<br/>安全隔离回归（**严禁**裸跑 `--msg001` 或未接线 `--isolated --msg001`）：1) `--isolated`（Case 1–5）；2) `--isolated --mrs001`（MRS-001）；3) 编码票补齐的 `--isolated --mra001 --msg001`（或显式接入隔离 `verifyMsg001` 分支）；改造前后实拍图存 `test-results/ssf001/{before,after}/` |
| 超时/并发/重试策略 | `--test-concurrency=2`；单测默认超时；微基准在**独立单进程**运行（10 预热 + 50 实测，nearest-rank P95 `sorted[Math.ceil(0.95 * n) - 1]`）；禁止自动重跑 | Chrome 启动与导航超时 30s，交互/快照断言超时 10s（禁止任意 `sleep`）；串行单浏览器实例执行，不自动重跑失败用例 |
| cleanup 与恢复命令 | 进程退出自动释放内存；如建过临时 `node_modules` 软链，收口时 `rm -f <worktree>/paseo-multi-repo/node_modules` | `try/finally` 自动执行：关闭 Chrome（硬中断兜底核验 `chromeUserDataDir` 与 PID 命令行归属后清理）→ 调用 `isolated-daemon.mjs` `stopOwnedIsolatedDaemon({ pid, home, owner })`（校验 `owner` 令牌 + PID + `ps eww` 命令行 + 隔离 home，**严禁盲 `kill` manifest PID**）→ 核验端口释放（`lsof -i :<port>` 无监听）→ 删除本轮 `e2eHomeDir`、`chromeUserDataDir` 与 `reposRootDir` → 校验 `~/.paseo/config.json` `sha256` 与 `~/.paseo` 目录列表快照前后一致 |
| 输出/退出码 | `/tmp/opencode/paseo-sidebar-status-sort/check.log` & `unit-perf.log`；`0` 通过 / `1` 失败（含既有 `provisioner.test.ts` 3 叶 2 父基线隔离） | `paseo-multi-repo/test-results/ssf001/<runId>/report.json`、Trace zip、改造前后 `@2x` PNG 实拍对比图；`0` 通过 / `1` 失败 / `2` 环境阻塞（或局部活体子项 `BLOCKED(env)`） |
| 复跑判定 | 相同夹具输入输出 100% 确定性一致 | 每次生成新 `runId` 与独立 `/tmp` 时间戳目录，互不覆盖；重复运行产生一致排序、折叠与几何零交叠结果 |

## 3. DATA：数据构造、隔离与精确清理

### 3.1 数据集矩阵

| DATA ID | 用途 / AC 或 RISK | 构造来源与方法 | 必须精确定义的特征值 | 归属服务 / 边界 | TC / 清理方式 |
| --- | --- | --- | --- | --- | --- |
| `DATA-SSF001-01` | 5 档状态排序全层级正常、时间边界、原型键防御与省参保护（`AC-02,03`） | 单元测试内存工厂（`makeWorkspace`, `makeAgent`） | 5 档权重 `needs_input(0)/failed(1)/running(2)/attention(3)/done(4)`；原型链键防御（`"constructor"`/`"toString"`/`"__proto__"` 归一为 `done`，区分真实 SDK 字段与独立坏输入夹具）；时间：`2026-12-02T10:05:00Z` vs `10:00:00Z`、反插序同档对、`lastActivityAt: undefined` 回退 `createdAt`、**非法 `lastActivityAt: "not-a-date"` + 有效 `createdAt` 回退**、双缺失 `null` 排同档末尾、完全相等下标稳定序；含自由对话/Bots 与非字典序 `repoGroups`（`["repo-z", "repo-a"]`）及 `review-comments-model` 平铺桶夹具 | `paseo-multi-repo` 内存夹具 | `TC-04,06` / 进程退出释放 |
| `DATA-SSF001-02` | 含活跃子孙的 `done` 父会话（含跨仓归位后代）继承夹具（`AC-04`, `RISK-03`） | 单元测试树形工厂（`buildAgentForest` & `partitionMultiRepoAgents` 输入） | 本地子树：`p1`（`done`）+ 子 `c1`（`running`）、`p2`（`done`）+ 子 `c2`（`needs_input`）、`p3`（纯 `done`）、>=3 层深链嵌套；**跨仓归位**：聚合区 `m1`（自身 `done`、本地 `children=[]`）含归位至子仓的 `running` 后代，**以及**归位至子仓的非 running 紧急后代（`needs_input` / `failed` / `attention`） | `paseo-multi-repo` 内存夹具 | `TC-05` / 进程退出释放 |
| `DATA-SSF001-03` | `partitionInactiveItems` 契约、单/多仓双路径深层选中穿透、三类切走恢复与搜索优先级矩阵（`AC-06..09`, `RISK-04,05`） | 单元测试边界矩阵夹具 | 对齐 `{ visibleItems, foldedItems, collapsibleCount, showFoldRow }`：全活跃(3/0)、混合(2/3)、全未活跃(0/3)、单条未活跃且选中豁免(`collapsibleCount=0, showFoldRow=false`)、3 条未活跃含第 2 条选中(折叠态 `visible=[2], folded=[1,3], count=2`；展开态 `visible=[1,2,3], folded=[], count=2`)；**两条平级深链**：1) 单仓深链（已折叠项目组 → 纯空闲多根工作区 `B` → 已折叠父会话 → `done` 孙会话）；2) 多仓深链（已折叠纯空闲多仓 `mr-idle` → 已折叠子仓 → 已折叠父会话 → `done` 孙会话）及**三类切走**：①切至共享祖先兄弟（仅撤旧独占、共享祖先保留）、②切至另一折叠项目深链（旧路径键全退出、新路径键加入且全局非空）、③切至无需临时展开目标（自由对话/未折叠顶层工作区，4 集合全局为空）；单根 `done` 工作区由项目组折叠；搜索态（混合命中/仅命中活跃/唯一选中空闲项/工作区名命中/原折叠 `ProjectGroupSection`/单仓深层命中/多仓未命中子仓保持原折叠态/非匹配搜索优先于非匹配选中/原折叠与原展开双态） | `paseo-multi-repo` 内存夹具 | `TC-07,08,09` / 进程退出释放 |
| `DATA-SSF001-04` | Web `ui-store` 迁移、`pendingSortPreference` 失败重试、可控读写交错 LWW/旧版整包写与 Native 读恢复/提交/11 字段联合反例（`AC-01,11`, `RISK-01,02,07`） | 单元测试 JSON 字符串注入 `localStorage` & Native 文档夹具 | Web：空 `{}`/`null`/非 JSON；损坏 `"sidebarSortMode":"unknown"`；历史未迁移 `{"sidebarSortMode":"default"}`；合法 `"recent_activity"`/`"newest"`/`"name"`；已迁移手选 `{"sidebarSortMode":"default","sidebarSortDefaultMigrated":true}`；`pendingSortPreference` 写失败（`QuotaExceededError`/`writeLocalJson=false`）保留与同值重试、降级期间 `storage` 事件与普通写保留；双标签序列（Tab A 提交 `default/true`，Tab B 未收事件执行项目折叠）；**可控读写交错 LWW**（`B` 读旧 `"status"` → `A` 写 `"name"` → `B` 最终写旧快照）与**旧版无标记整包覆盖写** `{"sidebarSortMode":"default"}`；11 字段 `UiDeviceSettingsSchema` 与 `applyDeviceUiState` 异步水合联合反例。Native：`{}`、显式 `"default"`、坏值 `"invalid"`、提交非法 `"invalid_mode"` | `paseo-multi-repo` 内存 `FakeWindow` & 内存夹具 | `TC-01,02,03,10` / 进程退出释放 |
| `DATA-SSF001-05` | **50 工作区合计 200 会话**性能基准（`AC-12`） | 确定性循环生成器（`seed=20261202`） | 50 个工作区（含 10 个多仓、40 个单仓归属 8 个项目组），**平均每工作区 4 个会话合计 200 个会话**（含嵌套子 Agent），状态按 `i % 5` 均匀覆盖 5 档，时间戳按确定性步长递增 | `paseo-multi-repo` 内存夹具 | `TC-11` / 进程退出释放 |
| `DATA-SSF001-06` | 真实浏览器 E2E 隔离造数与受控能力门禁（**编码票待实现造数脚本**，`AC-01..12`） | 待实现 `--isolated --ssf001` 造数函数调用 `isolated-daemon.mjs` 在 `/tmp/paseo-e2e-repos-<ts>` 建真实 Git 仓并经隔离 daemon SDK 创建工作区与会话，实时记录真实 scoped IDs；活体状态通过 `preflight` 探测受控 provider 能力与 readiness/hold/release 屏障（缺失按下方映射表精确标 `BLOCKED(env)`） | **全层级可辨别样本、同级四态参照与真实 scoped ID**：1) 单仓项目 `proj-ssf`：工作区 A（4 会话：`needs_input`、`running`、同档反插序 `done-older`/`done-newer` 与**深层同级反序对 `grand-older`/`grand-newer`**）、**纯空闲多根工作区 B**（同档反序 `b-done-older`/`b-done-newer` + 折叠父会话 `b-parent` 含单仓深层 `done` 孙会话，专用于单仓深链）、单根纯空闲工作区 C（1 条 `c-done-only`）；2) 全空闲项目 `proj-idle`（2 个纯 `done` 工作区）；3) 多仓 `mr-urgent`（非字典序 `["repo-z", "repo-a"]`；聚合根含 **`m1`**（自身 `done`、本地含可展开子分支、跨仓归位至 `repo-z` 后代 `m1-child` 用于四态对照）+**三个同级四态参照兄弟** `mr-ref-failed`、`mr-ref-running`、`mr-ref-attention`（时间戳设定使同档内 `m1` 稳定排在同档参照兄弟之后，从而 `m1` 在跨仓 `needs_input`/`failed`/`running`/`attention` 下产出 **4 个互不相同的有序列表**）+ `unassigned-done`；`repo-z` 含 `rz-attention` + 同档反序 `rz-done-older`/`rz-done-newer` + 归位后代 `m1-child`；`repo-a` 含同档反序 `ra-done-older`/`ra-done-newer`）；4) **纯空闲多仓 `mr-idle`**（含外层折叠、折叠子仓、折叠父会话与**多仓深层 `done` 孙会话**及同档反序对，专用于多仓深链）；5) 自由对话与 Bots 各 1 条 `done`。<br/>**局部活体能力 `BLOCKED(env)` 映射表**：`needs_input`（触发待输入动作 → 快照 `status==="needs_input"` → `TC-12` rank 0 / `TC-13` `m1`）；`failed`（触发失败终止 → 快照 `status==="failed"` → `TC-12` rank 1 / `TC-13` `m1`）；`running`（触发执行中 hold → 快照 `status==="running"` → `TC-12` rank 2 / `TC-13` `m1` / `TC-16` `A` 浮出）；`attention`（触发完成待查看提醒 → 快照 `status==="attention"` → `TC-12` rank 3 / `TC-13` `m1` / `TC-16` `B` 归折前态隔离） | 隔离 Daemon 专属 `/private/tmp/paseo-e2e-home-<ts>` | `TC-12..19` / `try/finally` 校验 `owner` 令牌与 Chrome PID/profile 归属清理 |

### 3.2 每个 DATA 的构造契约

| 字段 | `DATA-SSF001-01..05`（单测纯内存夹具） | `DATA-SSF001-06`（真实浏览器 E2E 隔离造数 · 编码票待实现） |
| --- | --- | --- |
| DATA ID / 版本 / 关联 TC | `DATA-SSF001-01..05` / `v1.3` / `TC-01..11` | `DATA-SSF001-06` / `v1.3` / `TC-12..19` |
| runId / namespace / tenant | 单测进程内存隔离；无多租户（单用户） | `runId = ssf001-<timestamp>-<pid>`；`PASEO_HOME=/private/tmp/paseo-e2e-home-<ts>`；单用户隔离实例 |
| seed / 固定时钟 / 时区 | 固定 ISO 时间戳常量（如 `2026-12-02T10:00:00.000Z`），不依赖系统 `Date.now()`；`DATA-05` 使用确定性 `i % 5` 分布 | `TZ=Asia/Shanghai`；真实创建顺序与显式反插序时间戳构造同档先后对，按真实 SDK 返回 scoped IDs 断言 |
| 历史语义 / 边界与权限 | `DATA-04` 覆盖无标记历史 `"default"`、带标记手选 `"default"`、`pendingSortPreference` 重试、双标签竞争及 Native 读恢复 vs 严格提交 | 无历史脏数据；每次均为全新隔离 home；仅读取目标插件 worktree 目录（`PASEO_E2E_PLUGIN_DIR`） |
| 前置依赖与只读基线 | 仅依赖 `tsx` 与 `node:test`；不读宿主 `~/.paseo` | 依赖本机 `paseo` CLI、Google Chrome 158、Playwright 1.58.2；活体状态依赖受控 provider 能力（preflight 探测并记录 readiness/hold/release 证据，缺失即标 `BLOCKED(env)`）；对 `~/.paseo/config.json` 与 `~/.paseo` 顶层目录列表只做前后快照只读校验 |
| seed 脚本/入口与命令 | 随 `tests/*.test.ts` 与 `scripts/bench-sidebar-model.ts` 执行 | 待实现 `--isolated --ssf001` E2E 夹具函数，将真实 SDK 返回的 `workspaceIds`、`agentIds`、`projectGroupKeys`、`repoPaths`、`daemonPid`、`daemonOwner`、`daemonPort`、`chromeUserDataDir`、`chromePid` 实时写入 `test-results/ssf001/<runId>/manifest.json` |
| 幂等 seed 行为 | 每次测试前重新构造全新不可变对象 | 每次使用独立 `<ts>` 目录与新空闲端口（`16767–16899`），不复用旧目录 |
| 创建 ID 清单 | 无持久化资源 | `manifest.json` 记录：`daemonPid`、`daemonOwner`、`daemonPort`、`e2eHomeDir`、`chromeUserDataDir`、`chromePid`、`reposRootDir`、`workspaceIds[]`、`agentIds[]`（真实 scoped IDs） |
| 清理顺序及命令 | 进程结束自动垃圾回收 | 1) 关闭 Playwright `browser`/`context`（若硬中断，校验 `chromePid` 命令行含 `--user-data-dir=<本轮路径>` 后关闭）；2) 调用 `isolated-daemon.mjs` `stopOwnedIsolatedDaemon({ pid, home, owner })`（校验 `owner` 令牌 + PID + `ps eww` 命令行 + home，禁止盲 `kill`）；3) `lsof -i :<port>` 核验端口释放；4) 仅在确认退出后 `rm -rf <e2eHomeDir> <chromeUserDataDir> <reposRootDir>` |
| 失败/中断恢复 | 无残留 | `try/finally` 兜底清理；若节点强杀或进程归属校验不匹配，保留目录现场并在 `manifest.json` 记录失败原因 |
| 恢复校验 | 无 | 断言 `lsof -i :<port>` 为空、`test ! -d <e2eHomeDir>`、`test ! -d <chromeUserDataDir>`、`sha256(~/.paseo/config.json)` 与 `~/.paseo` 目录列表前后快照一致 |
| 脱敏与保留 | 无凭据 | `manifest.json`、报告与实拍图存 `<worktree>/paseo-multi-repo/test-results/ssf001/`，无密码/token（`ps eww` 输出仅留内存不落盘） |

### 3.3 Manifest 格式示例（待实例化，非已创建数据）

```json
{
  "dataId": "DATA-SSF001-06",
  "fixtureVersion": "v1.3",
  "runId": "ssf001-20261202T194000-12345",
  "namespace": "/private/tmp/paseo-e2e-home-20261202T194000",
  "chromeUserDataDir": "/private/tmp/paseo-e2e-chrome-20261202T194000",
  "chromePid": 99998,
  "tenantId": "local-single-user",
  "seed": "deterministic-ssf001-v1.3",
  "clock": "2026-12-02T19:40:00+08:00",
  "timeZone": "Asia/Shanghai",
  "daemonPort": 16769,
  "daemonPid": 99999,
  "daemonOwner": "e2e-owner-token-placeholder",
  "sharedConfigSha256Before": "pending-preflight",
  "sharedConfigSha256After": "pending-cleanup",
  "createdIds": [
    {
      "service": "paseo-multi-repo",
      "resourceType": "workspace",
      "id": "wks_e2e_placeholder",
      "tenantId": "local-single-user",
      "creationEvidence": "isolated-daemon createWorkspace response",
      "operationId": "N/A",
      "cleanupState": "待清理"
    },
    {
      "service": "paseo-multi-repo",
      "resourceType": "agent",
      "id": "agt_e2e_placeholder",
      "workspaceId": "wks_e2e_placeholder",
      "parentAgentId": "agt_parent_placeholder",
      "status": "done",
      "lastActivityAt": "2026-12-02T10:00:00.000Z",
      "tenantId": "local-single-user",
      "creationEvidence": "isolated-daemon snapshot agent entry",
      "operationId": "N/A",
      "cleanupState": "待清理"
    }
  ],
  "stubIds": [],
  "cleanupCheckpoint": "尚未开始"
}
```

```mermaid
flowchart LR
    P["预检 Chrome / Playwright / 空闲端口 / 主配置 SHA256 与目录快照"] --> S["启动隔离 Paseo Daemon 并按 DATA-06 造数"]
    S --> M["即时写入 manifest.json (PID/owner/端口/真实 scoped IDs)"]
    M --> T["执行真浏览器 E2E 并采集双视口实拍图"]
    T --> C["try/finally: 关浏览器 → stopOwnedIsolatedDaemon(校验 owner/ps eww) → 删本轮 /tmp 临时根"]
    C --> V{"端口释放且主配置 SHA256/目录快照一致？"}
    V -->|是| E["归档 report.json 与实拍图"]
    V -->|否| R["保留失败检查点与现场，禁止盲删"]
```

## 4. MOCK：优先复用接缝，区分源码与运行时影响

本需求不涉及后端 HTTP 接口、外部三方 API 或网关故障（无超时/504/连接失败 Mock）。所有客户端存储与设置接缝均沿用既有测试桩；真实浏览器 E2E（`TC-12..19`）全部使用真实隔离 Paseo Daemon + 真实 Chrome，**不**列入 Mock。

### 4.1 桩清单与边界

| MOCK ID / 桩文件 / 版本 | 关联 TC / AC / CONTRACT | 流量边与挂载方式 | 精确匹配与响应 | 命中验证与负断言 | 恢复与限制 |
| --- | --- | --- | --- | --- | --- |
| `MOCK-SSF001-01` / `tests/ui-store.test.ts:30-60,300-325` (`installFakeWindow` + storage 订阅接缝) / `v1.3` | `TC-02`, `AC-01,11`, `CONTRACT-02` | Node 单测进程内挂载 `globalThis.window` 与内存 `Map` 模拟 `localStorage`，配合真实 `reloadUiStoreFromStorage()`（`ui-store.ts:2124-2129`）与跨标签 `storage` 订阅接缝（`:1255-1262`） | 精确匹配键 `"paseo-multi-repo.ui-state.v1"`；支持冷读、普通写盘（项目折叠）、`pendingSortPreference` 写失败（`QuotaExceededError`/`writeLocalJson=false`）保留与同值重试、降级期间 `storage` 事件与普通写保留、「Tab A 提交后 Tab B 未收事件执行非排序写」合并、可控读写交错 LWW 与旧版无标记整包写 | 断言 `localStorage.getItem` / `setItem` 调用次数与落盘原文；**负断言**：冷读不触发 `setItem`；普通写入不落 `status/false`；降级期间 `storage` 事件不覆盖 `pendingSortPreference`；Tab B 普通写不覆盖 Tab A `"default"`；`serializeDeviceUiState` 输出 11 字段不含排序字段 | `try/finally` 恢复 `globalThis.window` 与存储；不替代真实浏览器 `window.localStorage`（亚毫秒真读写交错遵循 LWW） |
| `MOCK-SSF001-02` / `tests/sidebar-sort.test.ts`（共享可变 `SettingsState` 桩） / `v1.3` | `TC-03`, `AC-01`, `CONTRACT-01` | Node 单测内向 `submitSidebarSort` 以及 `resolveNativeSortMode` / `syncNativeSortSettings` 驱动的 `NativeSidebarSortSection`（`RepoSetsScreen.tsx`）与 `NativeSidebarSortSync`（`MultiRepoSidebar.tsx`）双消费入口传入共享可变 `settings` 对象 | 对齐真实 SDK `save(values, revision): Promise<boolean>`（`contracts.d.ts:362-365`）及 `revision` 递增：1) 成功返回 `true` 并递增 `revision`；2) 同值短路不调用 `save`；3) 返回 `false`（乐观锁冲突）触发错误回调、`reload()` 与解锁；4) 抛异常作为额外防御负例 | 断言双入口消费同一 `sidebar_sort` 文档、`revision` 递增、`save` 调用参数 `{ sidebarSortMode }` 与次数、`reload()` 调用与 `busy`/`inFlight` 解锁，以及 `applyDeviceUiState` 11 字段水合绝不覆盖 `sidebar_sort` | 随测试函数作用域结束销毁；不替代真实 Daemon `settings.save` RPC |

## 5. TC：详细用例设计

### 5.1 用例索引（19 项）

| TC ID | 归属 / 入口 | 场景与优先级依据 | AC / RISK / CONTRACT / DEC | DATA / MOCK | 位置 / 计划 EVID |
| --- | --- | --- | --- | --- | --- |
| `TC-SSF001-paseo-multi-repo-01` | `shared/schema.ts`, `sidebar-sort-submit.ts`, `RepoSetsScreen.tsx` | P0 · 严格提交枚举 vs 读恢复 Schema、Native 历史 `"default"` 与可执行双路径回滚恢复 | `AC-01,11` / `RISK-07` / `CONTRACT-01` | `DATA-04` / 无 Mock | `tests/sidebar-sort.test.ts` / `EVID-SSF001-U01` |
| `TC-SSF001-paseo-multi-repo-02` | `client/store/ui-store.ts` | P0 · Web 冷读不写盘、普通折叠落盘 `status/true`、`pendingSortPreference` 失败保留/同值重试/事件与普通写保留、跨标签合并与 LWW 边界 | `AC-01,11` / `RISK-01,02` / `CONTRACT-02` / `DEC-01` | `DATA-04` / `MOCK-01` | `tests/ui-store.test.ts` / `EVID-SSF001-U02` |
| `TC-SSF001-paseo-multi-repo-03` | `client/settings/sidebar-sort-submit.ts`, `RepoSetsScreen.tsx`, `MultiRepoSidebar.tsx`, `use-device-ui-store-sync.ts` | P0 · Native `save=false`/抛错恢复解锁、`resolveNativeSortMode`/`syncNativeSortSettings` 双入口同步与 `ui_state` 11 字段联合反例 | `AC-01` / `RISK-02,07` / `CONTRACT-01` | `DATA-04` / `MOCK-02` | `tests/sidebar-sort.test.ts` / `EVID-SSF001-U03` |
| `TC-SSF001-paseo-multi-repo-04` | `client/sidebar/sidebar-status.ts`, `sidebar-model.ts`, `review-comments-model.ts` | P0 · 省参保 `"default"`、原型键防御、`"status"` 全层级自底向上构树再排、非法 `lastActivityAt` 回退与投递不变性 | `AC-02,03` / `CONTRACT-03` / `DEC-02,03` | `DATA-01` / 无 Mock | `tests/sidebar-model.test.ts` / `EVID-SSF001-U04` |
| `TC-SSF001-paseo-multi-repo-05` | `client/sidebar/sidebar-status.ts`, `sidebar-model.ts` | P0 · 纯模型 `effectiveBucket` 继承本地与跨仓归位四态（`running`/`needs_input`/`failed`/`attention`）防误折（圆点 UI 回归在 `TC-13`） | `AC-04,10` / `RISK-03` / `CONTRACT-03` | `DATA-02` / 无 Mock | `tests/sidebar-model.test.ts` / `EVID-SSF001-U05` |
| `TC-SSF001-paseo-multi-repo-06` | `client/sidebar/sidebar-model.ts` | P0 · 全部 5 档排序模式下仅 `done` 项默认折叠 | `AC-05` / `CONTRACT-04` | `DATA-01,03` / 无 Mock | `tests/sidebar-model.test.ts` / `EVID-SSF001-U06` |
| `TC-SSF001-paseo-multi-repo-07` | `client/sidebar/sidebar-model.ts` | P0 · `partitionInactiveItems` 新字段契约、单/多仓双路径深层孙会话穿透与共享祖先两类切走恢复 | `AC-06,07,08` / `RISK-04` / `CONTRACT-04` | `DATA-03` / 无 Mock | `tests/sidebar-model.test.ts` / `EVID-SSF001-U07` |
| `TC-SSF001-paseo-multi-repo-08` | `client/sidebar/InactiveFoldRow.tsx`, `sidebar-model.ts`（Node 纯逻辑/JSX 契约） | P0 · 搜索豁免一致性、原折叠 `ProjectGroupSection` 强制展开、单仓深层命中、未命中子仓保持原折叠态与双态恢复（真交互在 `TC-15`） | `AC-09` / `RISK-05` / `CONTRACT-04,05` / `DEC-04` | `DATA-03` / 无 Mock | `tests/sidebar-fold-row.test.ts` / `EVID-SSF001-U08` |
| `TC-SSF001-paseo-multi-repo-09` | `client/sidebar/InactiveFoldRow.tsx`（纯 helper 与静态 JSX/AST 守卫） | P0 · 方案 A 文案/计数/无障碍/端点计算纯 helper 与静态 JSX/AST 守卫（真实渲染点击、`stopPropagation`、键盘与几何归 `TC-13/15/17`） | `AC-06,12` / `CONTRACT-05` / `DEC-05` | `DATA-03` / 无 Mock | `tests/sidebar-fold-row.test.ts` / `EVID-SSF001-U09` |
| `TC-SSF001-paseo-multi-repo-10` | `tests/sidebar-icon-chevron-order.test.ts`, `client-icons.test.ts`, `device-ui-store-sync.test.ts`, `npm run check` | P0 · 8 箭头 AST 守卫、图标白名单、11 字段隔离、`isNonDefaultSort` 与 `provisioner.test.ts` 3 叶 2 父精确基线隔离 | `AC-11,12` / `RISK-06` / `DEC-05,06` | `DATA-04` / `MOCK-01` | `tests/*.test.ts` / `EVID-SSF001-U10` |
| `TC-SSF001-paseo-multi-repo-11` | `paseo-multi-repo/scripts/bench-sidebar-model.ts` | P1 · 唯一独立单进程微基准：50 工作区合计 200 会话（10 预热 + 50 实测，nearest-rank P95，中位数 `< 20ms`） | `AC-12` / `CONTRACT-03` | `DATA-05` / 无 Mock | `scripts/bench-sidebar-model.ts` / `EVID-SSF001-U11` |
| `TC-SSF001-paseo-multi-repo-12` | 真实 Chrome + 隔离 Daemon（`--isolated --ssf001` 待实现） | P0 · E2E：全层级完整有序 ID 对照、5 档菜单、工具栏与设置页双向修改读回、`"status"` 恢复常规色与 `page.reload()` | `AC-01,02,03` / `CONTRACT-01..03` | `DATA-06` / 真实隔离 Daemon | `tests/e2e/` / `EVID-SSF001-E01` |
| `TC-SSF001-paseo-multi-repo-13` | 真实 Chrome + 隔离 Daemon（`--isolated --ssf001` 待实现） | P0 · E2E：逐一选完 5 档、4 处作用域、同一聚合区父 ID 跨仓 `running` vs 非 running 紧急态对照与展开本地子分支圆点观测、B/C 两级展开与防误导航 | `AC-04,05,06,07` / `RISK-03` / `CONTRACT-04,05` | `DATA-06` / 真实隔离 Daemon | `tests/e2e/` / `EVID-SSF001-E02` |
| `TC-SSF001-paseo-multi-repo-14` | 真实 Chrome + 隔离 Daemon（`--isolated --ssf001` 待实现） | P0 · E2E：项目层豁免、单仓 B 与多仓 `mr-idle` 双平级深链直选与共享祖先/全离两类切走恢复、默认折叠态外部直选唯一空闲隐藏按钮 | `AC-08` / `RISK-04` / `CONTRACT-04` | `DATA-06` / 真实隔离 Daemon | `tests/e2e/` / `EVID-SSF001-E03` |
| `TC-SSF001-paseo-multi-repo-15` | 真实 Chrome + 隔离 Daemon（`--isolated --ssf001` 待实现） | P0 · E2E：搜索混合/仅活跃/唯一选中/工作区名/原折叠项目组/单仓深层/未命中子仓、真实鼠标坐标点击 + 键盘禁用、清空双态恢复 | `AC-09` / `RISK-05` / `CONTRACT-05` | `DATA-06` / 真实隔离 Daemon | `tests/e2e/` / `EVID-SSF001-E04` |
| `TC-SSF001-paseo-multi-repo-16` | 真实 Chrome + 隔离 Daemon（`--isolated --ssf001` 待实现） | P0 · E2E：双会话同区对照（空闲变活跃浮出 + 运行中变 `done` 归折）；缺受控 provider 能力精确标 `BLOCKED(env)` | `AC-10` / `CONTRACT-03,04` | `DATA-06` / 真实隔离 Daemon | `tests/e2e/` / `EVID-SSF001-E05` |
| `TC-SSF001-paseo-multi-repo-17` | 真实 Chrome + 隔离 Daemon（`--isolated --ssf001` 待实现） | P0 · E2E：`1280×800` & `390×844` × 亮/暗色、4 处挂载点真实 `TreeConnectors` DOM 几何端点/折角/零断悬 + 前后 `@2x` 实拍对比图 | `AC-12` / `CONTRACT-05` | `DATA-06` / 真实隔离 Daemon | `tests/e2e/` + `test-results/ssf001/` / `EVID-SSF001-E06` |
| `TC-SSF001-paseo-multi-repo-18` | 真实 Chrome + 隔离 Daemon（安全隔离分路入口） | P1 · E2E：`--isolated`、`--isolated --mrs001` 与编码票补齐的隔离 MSG 入口（`--isolated --mra001 --msg001` 或显式隔离 `verifyMsg001`）回归 | `AC-06,11` | `DATA-06` / 真实隔离 Daemon | `tests/e2e/` / `EVID-SSF001-E07` |
| `TC-SSF001-paseo-multi-repo-19` | 真实 Chrome + 隔离 Daemon | P1 · E2E：`stopOwnedIsolatedDaemon`（owner/PID/`ps eww`）与 Chrome `userDataDir`/PID 归属安全停服、硬中断兜底、端口释放与 `~/.paseo/config.json` SHA-256 + 目录快照校验 | `RISK-02` / 环境安全红线 | `DATA-06` / 真实隔离 Daemon | `tests/e2e/` / `EVID-SSF001-E08` |

### 5.2 完整用例卡

#### A. 单元测试、AST 守卫与性能基准（`TC-SSF001-paseo-multi-repo-01` .. `11`）

| 字段 | `TC-SSF001-paseo-multi-repo-01`：5 档严格提交枚举 vs 读恢复 Schema、历史 `"default"` 与真实 Native 回滚边界 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SSF001-paseo-multi-repo-01` / `v1.3` / 5 档严格提交枚举、持久化读恢复 Schema、Native 历史 `"default"` 与真实回滚边界核验 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` |
| 入口 / 测试层级 / 网络模式 | `shared/schema.ts`, `client/settings/sidebar-sort-submit.ts`, `client/settings/RepoSetsScreen.tsx` / Unit（in-process） / 无网络 |
| 优先级及依据 | `P0`（`AC-01,11`, `RISK-07` 防 Native 坏值进 `invalid` 锁死） |
| AC / RISK / CONTRACT / DEC | `AC-01,11` / `RISK-07` / `CONTRACT-01`（`v1.3`） |
| 环境与前置状态 | `ENV-SSF001-UNIT` |
| 时钟 / seed / 并发条件 | 不适用（纯静态 Schema 与常量校验） |
| DATA 构造 | `DATA-SSF001-04` 中的枚举与持久化读输入：`{}`、`{ sidebarSortMode: "default" }`、`{ sidebarSortMode: "invalid" }`、提交非法值 `"invalid"` |
| MOCK 桩 | 无 |
| 精确请求或操作 | 1) 调用 `SidebarSortModeSchema.safeParse("invalid")`（严格提交校验）；2) 调用 `SidebarSortSettingsSchema.parse({})`、`SidebarSortSettingsSchema.parse({ sidebarSortMode: "invalid" })` 与 `SidebarSortSettingsSchema.parse({ sidebarSortMode: "default" })`；3) 核对 `SIDEBAR_SORT_OPTIONS.map(o => o.value)` 与 `getSidebarSortLabel("unknown" as any)`；4) 检查 `RepoSetsScreen.tsx` `NativeSidebarSortSection` 兜底值；5) 核验 `03` `v1.3` §6/§7 **真实 Native 回滚边界**（已移除 `~/.paseo/` 伪恢复路径）：① **路径 A（唯一受支持无损回滚路径）**：事前切回旧合法值（`"default"`/`"recent_activity"`/`"newest"`/`"name"`），再用旧版 4 档 Schema 解析验证保持 `status === "ready"` 可操作；② **路径 B（意外回滚已知平台限制）**：用旧版 4 档 Schema 解析 `"status"` 复核进入 `invalid`（选择器禁用），登记为已确认平台限制（须向前升级新版或清理客户端设备本地存储恢复） |
| 执行命令与步骤 | `cd paseo-multi-repo && node --import tsx --test tests/sidebar-sort.test.ts` |
| 预期响应/UI | 1) `SidebarSortModeSchema.safeParse("invalid").success === false`；2) `SidebarSortSettingsSchema.parse({}).sidebarSortMode === "status"`；3) `SidebarSortSettingsSchema.parse({ sidebarSortMode: "invalid" }).sidebarSortMode === "status"`（读恢复不进 `invalid`）；4) `SidebarSortSettingsSchema.parse({ sidebarSortMode: "default" }).sidebarSortMode === "default"`（Native 历史显式 `"default"` 升级保持）；5) `SIDEBAR_SORT_OPTIONS` 为 5 项 `["status", "default", "recent_activity", "newest", "name"]`，首项 `"按状态"`，`getSidebarSortLabel("unknown") === "按状态"`，`RepoSetsScreen.tsx` 兜底 `"status"`；6) 路径 A 回滚保持旧 Schema 合法可操作，路径 B 旧 Schema 读 `"status"` 复现 `invalid` 平台限制 |
| 预期数据/副作用/负断言 | `UiDeviceSettingsSchema` 仍仅 11 字段，不含 `sidebarSortMode`；无任何文件写入 |
| 故障与恢复断言 | 旧版 Native 回滚须遵循路径 A 事前切回旧合法值；未事前切回而意外回滚旧端 `invalid` 须通过升级新版或清设备存储恢复（不宣称可改 `~/.paseo/` 恢复） |
| 清理与恢复 | 进程结束自动释放 |
| 清理失败/中断处置 | 无持久化副作用 |
| 证据计划 / EVID ID | `/tmp/opencode/paseo-sidebar-status-sort/unit-sidebar-sort.log` / `EVID-SSF001-U01`（当前：`未执行`） |
| 判定标准 / 结论边界 | 全部断言通过；仅证明 Schema 与选项定义正确，不代表真机 UI 交互 |

| 字段 | `TC-SSF001-paseo-multi-repo-02`：Web `ui-store` 迁移、`pendingSortPreference` 失败重试、可控交错 LWW 与旧版整包写 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SSF001-paseo-multi-repo-02` / `v1.3` / Web `ui-store` 冷读不写盘、普通折叠落盘、`pendingSortPreference` 失败保留/同值重试/事件与普通写保留、双标签合并、可控读写交错 LWW 与旧版整包写 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` |
| 入口 / 测试层级 / 网络模式 | `client/store/ui-store.ts`（`reloadUiStoreFromStorage` L2124-2129、L1252-1293, L1740-1745） / Unit（in-process） / `MOCK-SSF001-01` |
| 优先级及依据 | `P0`（`AC-01,11`, `RISK-01,02` 消除 `status/false`、写失败丢排序与双标签覆盖缺陷，并补齐 P1-02 两类并发边界单测） |
| AC / RISK / CONTRACT / DEC | `AC-01,11` / `RISK-01,02` / `CONTRACT-02` / `DEC-01`（`v1.3`） |
| 环境与前置状态 | `ENV-SSF001-UNIT` |
| 时钟 / seed / 并发条件 | 同步存储、双标签事件顺序模拟及受控读写交错/旧版整包写边界；明确 `localStorage` 无原子 CAS（交错写遵循 LWW） |
| DATA 构造 | `DATA-SSF001-04` 全部 Web 快照（空/坏值/未迁移 `"default"`/合法非 default/手选 `"default"`/`pendingSortPreference` 写失败/双标签竞争/可控交错写/旧版无标记整包写） |
| MOCK 桩 | `MOCK-SSF001-01`（`tests/ui-store.test.ts:30-58,300-325` `installFakeWindow()` + `try/finally` 恢复 + storage 订阅接缝） |
| 精确请求或操作 | 1) 预置未迁移 `{"sidebarSortMode":"default"}`，调用真实 `reloadUiStoreFromStorage()` 并统计 `setItem` 次数；2) 冷读后触发一次普通项目折叠写盘（`toggleProjectGroupCollapsed`），读取 `localStorage` 落盘原文；3) **`pendingSortPreference` 写失败与同值重试**：注入 `writeLocalJson` 抛错/返回 `false` 后调用 `setSidebarSortMode("recent_activity")`，恢复写盘权限后**再次以同值 `"recent_activity"` 调用 `setSidebarSortMode`**；4) **写失败期间收到 `storage` 事件或普通写**：写失败保留 `pendingSortPreference` 期间，分别触发外部 `storage` 事件（含旧值 `"default"`）与触发普通项目折叠写盘；5) **双标签页竞争**：Tab A 提交 `setSidebarSortMode("default")` 写入 `default/true`，在 Tab B 收到 `storage` 事件前由 Tab B 执行项目折叠写入；6) 再次 `reloadUiStoreFromStorage()` 验重启恢复与 `serializeDeviceUiState(snapshot)`；7) **P1-02 可控读写交错与旧版整包写可执行用例**：① **可控交错 LWW**：受控模拟 `B` 先读取旧 `"status"`（停在写前）→ `A` 写入 `"name"` → `B` 最终写旧快照，读取落盘原文并执行下一次 `reloadUiStoreFromStorage()`；② **旧版无标记整包写**：模拟旧版插件整包覆盖写入 `{"sidebarSortMode":"default"}`（无 `sidebarSortDefaultMigrated`），随后调用 `reloadUiStoreFromStorage()` |
| 执行命令与步骤 | `cd paseo-multi-repo && node --import tsx --test tests/ui-store.test.ts` |
| 预期响应/UI | 1) 冷读得 `sidebarSortMode === "status"`、`sidebarSortDefaultMigrated === true`，且 **`localStorage.setItem` 调用次数 `=== 0`**；2) 普通折叠写盘后，`localStorage` 落盘 JSON 原文精确包含 `"sidebarSortMode":"status"` 与 `"sidebarSortDefaultMigrated":true`；3) 显式 `setSidebarSortMode` 写失败后 `pendingSortPreference` 保留、`storageDegraded === true`，**同值再次调用绕开 `:1278` 早退重试落盘成功**并清零 `pendingSortPreference = null` & `storageDegraded = false`；4) 写失败期间收到 `storage` 事件或触发普通折叠写盘时，保留待提交 `pendingSortPreference` 绝不被旧盘/外部事件覆盖，并优先尝试落盘；5) Tab A 提交后 Tab B 未收事件执行非排序写时，写前合并保留 `"sidebarSortMode":"default"` 与 `"sidebarSortDefaultMigrated":true`；6) `reloadUiStoreFromStorage()` 重启恢复准确，`serializeDeviceUiState` 严格仅 11 字段；7) **P1-02 两条边界断言**：① 可控交错写后，落盘遵循 LWW 被 `B` 旧快照覆盖，下一次 `reloadUiStoreFromStorage()` 读回与落盘一致；② 旧版整包写入 `{"sidebarSortMode":"default"}` 后，下一次 `reloadUiStoreFromStorage()` **自动迁移回 `"status"`**（`sidebarSortDefaultMigrated === true`） |
| 预期数据/副作用/负断言 | 损坏 `"unknown"` 或非 JSON 文本安全回退 `"status"` 且不丢其余折叠字段；不夸大 `localStorage` 无原子 CAS 下的亚毫秒真交错 |
| 故障与恢复断言 | `QuotaExceededError`/`writeLocalJson=false` 后同值重试与普通写优先落盘成功，`storageDegraded` 准确恢复 `false` |
| 清理与恢复 | `try/finally` 恢复 `globalThis.window` 与订阅接缝 |
| 清理失败/中断处置 | 无 |
| 证据计划 / EVID ID | `/tmp/opencode/paseo-sidebar-status-sort/unit-ui-store.log` / `EVID-SSF001-U02`（当前：`未执行`） |
| 判定标准 / 结论边界 | 全部 7 组场景 + 11 字段负断言全通过 |

| 字段 | `TC-SSF001-paseo-multi-repo-03`：Native 双消费入口纯辅助接缝、`save=false`/抛错恢复与 `ui_state` 联合反例 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SSF001-paseo-multi-repo-03` / `v1.3` / Native `resolveNativeSortMode`/`syncNativeSortSettings` 双入口同步、`save=false`/抛错恢复与 `applyDeviceUiState` 11 字段联合反例 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` |
| 入口 / 测试层级 / 网络模式 | `client/settings/sidebar-sort-submit.ts`, `RepoSetsScreen.tsx`, `MultiRepoSidebar.tsx:1684-1707`, `client/store/use-device-ui-store-sync.ts` / Unit（in-process） / `MOCK-SSF001-02` |
| 优先级及依据 | `P0`（`AC-01`, `01-prd.md` §5 Native 双入口同步、保存冲突不吞错与 `ui_state` 严格隔离） |
| AC / RISK / CONTRACT / DEC | `AC-01` / `RISK-02,07` / `CONTRACT-01`（`v1.3`） |
| 环境与前置状态 | `ENV-SSF001-UNIT` |
| 时钟 / seed / 并发条件 | 不适用 |
| DATA 构造 | `DATA-SSF001-04` |
| MOCK 桩 | `MOCK-SSF001-02`（共享可变 `SettingsState` 桩：成功返回 `true` 并递增 `revision`、同值短路、`save()` 返回 `false`、`save()` 拒绝抛错） |
| 精确请求或操作 | 1) 使用共享可变 `SettingsState` 桩经纯辅助接缝 `resolveNativeSortMode(settings)` 与 `syncNativeSortSettings(settings, setMode)` 同时驱动 `NativeSidebarSortSection`（`RepoSetsScreen.tsx`）与 `NativeSidebarSortSync`（`MultiRepoSidebar.tsx`）两个消费入口；2) 验证同值提交 `"status"` 短路与异值切换 `"recent_activity"` 递增 `revision`；3) `settings.save()` 返回 `false`（乐观锁冲突）及 `settings.save()` 拒绝抛错（防御负例）；4) **联合反例**：执行 `applyDeviceUiState` / `use-device-ui-store-sync` 11 字段异步水合，验证绝不覆盖 `sidebar_sort` 与 `sidebarSortMode` |
| 执行命令与步骤 | `cd paseo-multi-repo && node --import tsx --test tests/sidebar-sort.test.ts` |
| 预期响应/UI | 1) 两消费入口读取并更新同一 `sidebar_sort` 文档，`revision` 准确递增；2) 同值短路 `save` 调用 `=== 0`；3) **`save` 返回 `false`（真实 SDK 语义）与抛错（防御负例）均触发错误提示、`await settings.reload()` 及 `finally` 解锁 `busy`/`inFlightRef`**；4) `applyDeviceUiState` 11 字段水合后，`sidebar_sort` 文档与 `sidebarSortMode` 保持原值零覆盖 |
| 预期数据/副作用/负断言 | 仅写 `sidebar_sort` 文档，绝不触碰 `ui_state`；11 字段水合绝不反向覆写 `sidebar_sort` |
| 故障与恢复断言 | `save=false` 或抛错后 `busy` 必须解锁，允许用户立即再次提交 |
| 清理与恢复 | 进程退出释放 |
| 清理失败/中断处置 | 无 |
| 证据计划 / EVID ID | `/tmp/opencode/paseo-sidebar-status-sort/unit-sidebar-sort.log` / `EVID-SSF001-U03`（当前：`未执行`） |
| 判定标准 / 结论边界 | 双入口纯辅助接缝、错误恢复与联合反例断言全通过 |

| 字段 | `TC-SSF001-paseo-multi-repo-04`：省参保 `"default"`、原型键防御、全层级自底向上构树再排与投递不变性 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SSF001-paseo-multi-repo-04` / `v1.3` / 省参保 `"default"`、原型键防御、`"status"` 全层级自底向上排序、非法时间回退与 `review-comments-model` 不变性 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` |
| 入口 / 测试层级 / 网络模式 | `client/sidebar/sidebar-status.ts`, `client/sidebar/sidebar-model.ts`, `client/changes/review-comments-model.ts` / Unit（in-process） / 无网络 |
| 优先级及依据 | `P0`（`AC-02,03`, `DEC-03` 最小影响面、原型键防御与深树正确性） |
| AC / RISK / CONTRACT / DEC | `AC-02,03` / `CONTRACT-03` / `DEC-02,03`（`v1.3`） |
| 环境与前置状态 | `ENV-SSF001-UNIT` |
| 时钟 / seed / 并发条件 | 固定 ISO 时间戳（`DATA-SSF001-01`） |
| DATA 构造 | `DATA-SSF001-01`（含省参回归夹具、`review-comments-model` 平铺桶夹具、原型链键 `"constructor"`/`"toString"`/`"__proto__"`、>=3 层深树、反插序同档时间、`lastActivityAt: "not-a-date"` + 有效 `createdAt`、双缺失 `null`、非字典序 `["repo-z", "repo-a"]`） |
| MOCK 桩 | 无 |
| 精确请求或操作 | 1) 省参调用 `buildUnifiedSidebarModel` / `buildAgentForest` / `partitionMultiRepoAgents`，对照显式 `"default"`；2) 调用 `resolveDefaultFixRoute`（`review-comments-model.ts:405-419`）验证平铺归属桶与 `updatedAt` recency 投递顺序；3) 调用 `normalizeBucket` / `getBucketRank` / `isInactiveBucket` 测试 `"constructor"`、`"toString"`、`"__proto__"` 等原型键；4) 显式传入 `sortMode: "status"` 测试顶层/项目内/多仓/子仓/单仓/深层子 Agent 树排序 |
| 执行命令与步骤 | `cd paseo-multi-repo && node --import tsx --test tests/sidebar-model.test.ts tests/sidebar-sort.test.ts` |
| 预期响应/UI | 1) **纯函数省参严格等价于显式 `"default"`**（`DEC-03` 方案 A，保护既有调用方）；2) `review-comments-model.ts` 归属桶与 recency 投递结果 100% 不变；3) 原型键经 `Object.prototype.hasOwnProperty.call` 安全归一为 `"done"`（rank `4`、`isInactiveBucket === true`）；4) 显式 `"status"` 下每一层级严格按 `needs_input → failed → running → attention → done` 排列；5) **`buildAgentForest` 先自底向上构树再排同级已构节点**，>=3 层嵌套树排序正确；6) 非法 `lastActivityAt: "not-a-date"` 回退有效 `createdAt`，双缺失排同档末尾，相等保原序；7) `chatEntries`/`botsEntries` 与 `repoGroups` `["repo-z", "repo-a"]` 原序不变 |
| 预期数据/副作用/负断言 | 不改变入参数组；无 `NaN` 比较异常；原型键绝不穿透 `STATUS_BUCKET_RANK` |
| 故障与恢复断言 | 未知 `status` 或原型键先统一归一为 `done` 再由单一 rank/谓词消费 |
| 清理与恢复 | 进程退出释放 |
| 清理失败/中断处置 | 无 |
| 证据计划 / EVID ID | `/tmp/opencode/paseo-sidebar-status-sort/unit-sidebar-model.log` / `EVID-SSF001-U04`（当前：`未执行`） |
| 判定标准 / 结论边界 | 全部层级顺序、原型键防御与省参/投递不变性断言 100% 通过 |

| 字段 | `TC-SSF001-paseo-multi-repo-05`：纯模型 `effectiveBucket` 继承本地与跨仓归位四态及防误折 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SSF001-paseo-multi-repo-05` / `v1.3` / 纯模型 `effectiveBucket` 继承本地与跨仓归位四态（`running`/`needs_input`/`failed`/`attention`）及防误折 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` |
| 入口 / 测试层级 / 网络模式 | `client/sidebar/sidebar-status.ts`, `client/sidebar/sidebar-model.ts` / Unit（in-process） / 无网络 |
| 优先级及依据 | `P0`（`AC-04,10`, `RISK-03` 收口 P0-01：纯模型 `effectiveBucket` 与防折叠断言；展开父行右侧圆点 UI 回归由真浏览器 `TC-13` 验收） |
| AC / RISK / CONTRACT / DEC | `AC-04,10` / `RISK-03` / `CONTRACT-03`（`v1.3`） |
| 环境与前置状态 | `ENV-SSF001-UNIT` |
| 时钟 / seed / 并发条件 | 固定 ISO 时间戳 |
| DATA 构造 | `DATA-SSF001-02`（本地子树 `p1`/`p2`/`p3` + >=3 层深链 + 跨仓归位聚合区 `m1` 本地 `children=[]` 但归位子仓的后代分别为 `running`、`needs_input`、`failed`、`attention`） |
| MOCK 桩 | 无 |
| 精确请求或操作 | 分别以初始快照、跨仓子仓后代处于 `running` / `needs_input` / `failed` / `attention` 四态快照及状态变更后快照调用 `partitionMultiRepoAgents(..., "status")`、`buildAgentForest`、`resolveAgentNodeEffectiveBucket` 与 `partitionInactiveItems` |
| 执行命令与步骤 | `cd paseo-multi-repo && node --import tsx --test tests/sidebar-model.test.ts` |
| 预期响应/UI | 1) `p2` 有效状态 `needs_input` 排第 1，`p1` 有效状态 `running` 排第 2，均**不**进入 `foldedItems`；2) **聚合区灰点父节点 `m1` 本地 `children=[]` 但存在归位子仓的 `running` 或 `needs_input`/`failed`/`attention` 后代时，`m1` 的 `effectiveBucket` 继承该最高紧急度（在分桶前沿全量父链计算），在聚合区按紧急度排前列且绝不进入 `foldedItems`**，同时保持归位唯一性（子仓后代不重复出现在聚合区）；3) 纯 `done` 兄弟 `p3` 进入 `foldedItems`；4) `c1`/归位后代转为 `done` 后父节点 `effectiveBucket` 回到 `done` 并自动进入 `foldedItems`（展开本地父分支右侧圆点 UI 回归明确归真浏览器 `TC-13` 验收） |
| 预期数据/副作用/负断言 | 含任意活跃子孙（本地或跨仓归位）的父会话绝不出现在折叠条内 |
| 故障与恢复断言 | 深层（>=3 层）嵌套子孙与循环父链（经 `buildAcyclicParentMap` 断环）安全继承不死循环 |
| 清理与恢复 | 进程退出释放 |
| 清理失败/中断处置 | 无 |
| 证据计划 / EVID ID | `/tmp/opencode/paseo-sidebar-status-sort/unit-sidebar-model.log` / `EVID-SSF001-U05`（当前：`未执行`） |
| 判定标准 / 结论边界 | 全部跨仓四态 `effectiveBucket`、防折叠与动态流转纯模型断言通过（父行圆点 UI 见 `TC-13`） |

| 字段 | `TC-SSF001-paseo-multi-repo-06`：全部 5 档排序模式下仅 `done` 折叠 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SSF001-paseo-multi-repo-06` / `v1.3` / 遍历 5 档排序模式验证仅 `done` 默认折叠 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` |
| 入口 / 测试层级 / 网络模式 | `client/sidebar/sidebar-model.ts` / Unit（in-process） / 无网络 |
| 优先级及依据 | `P0`（`AC-05` 所有排序模式一致折叠策略） |
| AC / RISK / CONTRACT / DEC | `AC-05` / `CONTRACT-04`（`v1.3`） |
| 环境与前置状态 | `ENV-SSF001-UNIT` |
| 时钟 / seed / 并发条件 | 固定 ISO 时间戳 |
| DATA 构造 | `DATA-SSF001-01` + `DATA-SSF001-03` 混合 5 档状态列表 |
| MOCK 桩 | 无 |
| 精确请求或操作 | 循环传入 `sortMode` ∈ `["status", "default", "recent_activity", "newest", "name"]`，执行模型排序后调用 `partitionInactiveItems(..., expanded: false)` |
| 执行命令与步骤 | `cd paseo-multi-repo && node --import tsx --test tests/sidebar-model.test.ts` |
| 预期响应/UI | 5 次循环中，`visibleItems` 均精确包含 `needs_input`/`failed`/`running`/`attention` 四类，且各自按对应 `sortMode` 排列；`foldedItems` 均精确仅包含 `done` 项 |
| 预期数据/副作用/负断言 | 任何排序模式下均不把前 4 档状态折进 `foldedItems` |
| 故障与恢复断言 | 无 |
| 清理与恢复 | 进程退出释放 |
| 清理失败/中断处置 | 无 |
| 证据计划 / EVID ID | `/tmp/opencode/paseo-sidebar-status-sort/unit-sidebar-model.log` / `EVID-SSF001-U06`（当前：`未执行`） |
| 判定标准 / 结论边界 | 5 档循环 100% 通过 |

| 字段 | `TC-SSF001-paseo-multi-repo-07`：`partitionInactiveItems` 契约、单/多仓双深链与三类切走恢复 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SSF001-paseo-multi-repo-07` / `v1.3` / `partitionInactiveItems` 新字段契约、单/多仓双平级深链穿透、三类切走恢复与非匹配搜索优先 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` |
| 入口 / 测试层级 / 网络模式 | `client/sidebar/sidebar-model.ts` / Unit（in-process） / 无网络 |
| 优先级及依据 | `P0`（`AC-06,07,08`, `RISK-04` 收口 P0-02/P1-05：区分「旧路径独占键全退出」与「四集合全局为空」） |
| AC / RISK / CONTRACT / DEC | `AC-06,07,08` / `RISK-04` / `CONTRACT-04`（`v1.3`） |
| 环境与前置状态 | `ENV-SSF001-UNIT` |
| 时钟 / seed / 并发条件 | 不适用 |
| DATA 构造 | `DATA-SSF001-03` 全量矩阵（含**单仓深链**：已折叠项目组 → 纯空闲多根工作区 B → 已折叠父会话 → `done` 孙会话；**多仓深链**：已折叠纯空闲多仓 `mr-idle` → 已折叠子仓 → 已折叠父会话 → `done` 孙会话） |
| MOCK 桩 | 无 |
| 精确请求或操作 | 1) 逐组调用 `partitionInactiveItems` 验证 `{ visibleItems, foldedItems, collapsibleCount, showFoldRow }`；2) 调用 `collectActiveSelectionExpandedKeys({ model, activeWorkspaceKey, activeAgentKey })` 分别命中**单仓深链**与**多仓深链**孙会话；3) **P0-02 三类切走恢复**：①切至共享祖先兄弟（同项目组另一工作区 / 同多仓另一子仓）复算；②切至**另一折叠项目的深链目标**（如从单仓 `B` 切至多仓 `mr-idle` 深链，或反之）复算；③切至**无需临时展开的目标**（自由对话、Bots 或未折叠顶层工作区）复算；4) 测试 `hasSearchQuery = true` 时非匹配当前选中不被拉入；5) 验证单根 `done` 单仓工作区由 `ProjectGroupSection` 折叠而无内层折叠 |
| 执行命令与步骤 | `cd paseo-multi-repo && node --import tsx --test tests/sidebar-model.test.ts` |
| 预期响应/UI | 1) 全活跃：`showFoldRow === false, collapsibleCount === 0`；2) 混合：`visibleItems` 为活跃项，`foldedItems` 为未活跃项，`collapsibleCount === foldedItems.length, showFoldRow === true`；3) 全未活跃兜底：`visibleItems === []`，`foldedItems` 含全部 3 项，`showFoldRow === true`；4) 单条未活跃且选中豁免：`visibleItems` 含该 1 项，**`collapsibleCount === 0, showFoldRow === false`**（无论 `expanded` 为 `false`/`true`）；5) 3 条未活跃 `[1,2,3]` 含 `2` 选中：折叠态 `visibleItems=[2], foldedItems=[1,3], collapsibleCount=2`；展开态 `visibleItems=[1,2,3]`（连续零重复）、`foldedItems=[]`、`collapsibleCount=2, showFoldRow=true`；6) **双深链与三类切走恢复**：分别命中单仓 B 与多仓 `mr-idle` 深层孙会话时精确返回对应全祖先键集合；①**切至共享祖先兄弟**：仅撤销旧目标独占键，共享祖先键保留在集合中；②**切至另一折叠项目深链**：**旧路径全部独占键退出**、新路径键加入（**全局非空**）；③**切至无需临时展开的目标**：**4 个集合（`projectGroupKeys`/`multiWorkspaceKeys`/`multiRepoKeys`/`parentAgentKeys`）全局均为空**；7) 单根 `done` 单仓工作区 `agentForest.length === 1` 不在工作区内触发内层折叠 |
| 预期数据/副作用/负断言 | 展开态同一元素 key 出现次数严格 `=== 1`；`collectActiveSelectionExpandedKeys` 纯函数零副作用 |
| 故障与恢复断言 | 无 |
| 清理与恢复 | 进程退出释放 |
| 清理失败/中断处置 | 无 |
| 证据计划 / EVID ID | `/tmp/opencode/paseo-sidebar-status-sort/unit-sidebar-model.log` / `EVID-SSF001-U07`（当前：`未执行`） |
| 判定标准 / 结论边界 | 全部边界矩阵、双深链穿透与两类切走恢复断言通过 |

| 字段 | `TC-SSF001-paseo-multi-repo-08`：搜索豁免一致性、折叠项目组/单仓深层/未命中子仓边界（Node 契约层） |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SSF001-paseo-multi-repo-08` / `v1.3` / 搜索豁免一致性、原折叠 `ProjectGroupSection`、单仓深层命中、未命中子仓保持与禁用契约（Node 契约层） |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` |
| 入口 / 测试层级 / 网络模式 | `client/sidebar/InactiveFoldRow.tsx`, `client/sidebar/sidebar-model.ts`, `client/sidebar/MultiRepoSidebar.tsx` / Unit（Node 纯函数 + JSX/AST 静态契约；**真实组件交互由 `TC-15` 在真浏览器执行**） / 无网络 |
| 优先级及依据 | `P0`（`AC-09`, `RISK-05` 收口 P1-05：搜索豁免一致与可见边界） |
| AC / RISK / CONTRACT / DEC | `AC-09` / `RISK-05` / `CONTRACT-04,05` / `DEC-04`（`v1.3`） |
| 环境与前置状态 | `ENV-SSF001-UNIT` |
| 时钟 / seed / 并发条件 | 不适用 |
| DATA 构造 | `DATA-SSF001-03` 搜索态子集（原折叠 `collapsedProjectGroups` / `collapsedMultiRepos` 与原手动展开双态；混合命中/仅活跃命中/唯一选中空闲项/工作区名命中/单仓深层父会话命中/多仓仅命中单子仓/非匹配当前选中） |
| MOCK 桩 | 无 |
| 精确请求或操作 | 1) 在 `hasSearchQuery = true` 下校验 `partitionInactiveItems(..., expanded: true)` 与 `isExempt` 在混合命中、仅活跃命中、唯一选中空闲项与工作区名命中下的 `visibleItems / foldedItems / collapsibleCount / showFoldRow`；2) 调用扩展后的 `collectSearchExpandedKeys` 验证**单仓工作区深层父会话命中**写入 `parentAgentKeys`，且**多仓未命中子仓与未命中分支保持原折叠态**；3) 核对 `MultiRepoSidebar.tsx` 中 `ProjectGroupSection` 在 `hasSearchQuery === true` 强制临时展开并禁用头折叠按钮的静态/渲染契约，以及 `<InactiveFoldRow disabled={true} />` props；4) 清空搜索后校验原折叠与原手动展开两态还原 |
| 执行命令与步骤 | `cd paseo-multi-repo && node --import tsx --test tests/sidebar-fold-row.test.ts tests/sidebar-model.test.ts` |
| 预期响应/UI | 1) `hasSearchQuery = true` 时 `foldedItems === []`、`visibleItems` 含工作区完整上下文，非匹配当前选中不被 `collectActiveSelectionExpandedKeys` 拉入；2) **`isExempt` 在搜索态与非搜索态完全一致**：命中且为唯一选中空闲项时 **`collapsibleCount === 0`、`showFoldRow === false`**（绝不渲染 `· 1` 或 `· 0` 禁用条）；3) 原本已折叠的 `ProjectGroupSection` 搜索态临时展开且头折叠按钮 `disabled` + `opacity: 0.45`；单仓深层命中进入 `parentAgentKeys`；未命中子仓不进入临时展开集合；4) 清空搜索后原折叠保持折叠、原手动展开保持展开 |
| 预期数据/副作用/负断言 | 搜索态绝不向 `expandedInactiveGroups`、`uiState.collapsedProjectGroups` 或 `localStorage` 写入任何键 |
| 故障与恢复断言 | 无 |
| 清理与恢复 | 进程退出释放 |
| 清理失败/中断处置 | 无 |
| 证据计划 / EVID ID | `/tmp/opencode/paseo-sidebar-status-sort/unit-fold-row.log` / `EVID-SSF001-U08`（当前：`未执行`） |
| 判定标准 / 结论边界 | Node 纯模型、搜索展开集合与静态契约断言全通过（真实鼠标/键盘由 `TC-15` 执行） |

| 字段 | `TC-SSF001-paseo-multi-repo-09`：`InactiveFoldRow` 纯 helper 与静态 JSX/AST 守卫（Node 层） |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SSF001-paseo-multi-repo-09` / `v1.3` / `InactiveFoldRow` 文案/计数/无障碍/端点计算纯 helper 与静态 JSX/AST 守卫（真浏览器交互与几何归 `TC-13/15/17`） |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` |
| 入口 / 测试层级 / 网络模式 | `client/sidebar/InactiveFoldRow.tsx`, `client/sidebar/MultiRepoSidebar.tsx`（**仅覆盖纯 helper 与静态 JSX/AST 守卫**；真实渲染元素点击、`stopPropagation`、键盘与 `TreeConnectors` DOM 几何归 `TC-13`/`TC-15`/`TC-17` 真浏览器执行） / Unit（in-process） / 无网络 |
| 优先级及依据 | `P0`（`AC-06,12`, `CONTRACT-05` 收口 P1-08：明确拆分 Node 静态/纯 helper 与真浏览器 DOM 职责） |
| AC / RISK / CONTRACT / DEC | `AC-06,12` / `CONTRACT-05` / `DEC-05`（`v1.3`） |
| 环境与前置状态 | `ENV-SSF001-UNIT` |
| 时钟 / seed / 并发条件 | 不适用 |
| DATA 构造 | `DATA-SSF001-03`（`variant: "session" | "workspace"`、`expanded: false | true`、`count: 3`、`treeConnector={{ depth: 0, continues: [] }}` 与 `indentLeft: 10 | 18`） |
| MOCK 桩 | 无 |
| 精确请求或操作 | 1) 测试 `InactiveFoldRow` 导出的**纯 helper**（文案格式化 `未活跃会话 · N` / `未活跃工作区 · N`、无障碍属性生成 `accessibilityRole`/`accessibilityState`、图标名选择、`slotX(depth)` 与 `indentLeft` 端点计算）；2) 运行 **静态 JSX/AST 守卫**（`typescript` compiler API）扫描 `InactiveFoldRow.tsx` 与 `MultiRepoSidebar.tsx`：校验 `minHeight >= 36`、无重外边框、`onPress` 内含 `stopPropagation()` 守卫、单仓多根上一可见 `SubAgentBranch` 传 `last={index === visibleRoots.length - 1 && !showFoldRow}` 及 4 处挂载点 `<InactiveFoldRow />` 参数绑定 |
| 执行命令与步骤 | `cd paseo-multi-repo && node --import tsx --test tests/sidebar-fold-row.test.ts` |
| 预期响应/UI | 1) 纯 helper 准确返回 `未活跃会话 · 3` / `未活跃工作区 · 3`、`ChevronRight`/`ChevronDown`、`testID="inactive-fold-${groupKey}"`、`accessibilityState={{ expanded, disabled }}` 与 `slotX(0)`；2) 静态 JSX/AST 守卫确认 `InactiveFoldRow.tsx` 含 `e.stopPropagation()`、`minHeight` 与 `<TreeConnectors continues={...} last={true} />`，且 `MultiRepoSidebar.tsx` 4 处挂载点参数与 `last` 表达式合规 |
| 预期数据/副作用/负断言 | 明确不把 Node 静态/纯函数测试冒充真实 DOM 点击、`stopPropagation` 冒泡阻断或像素树线几何 |
| 故障与恢复断言 | 无 |
| 清理与恢复 | 进程退出释放 |
| 清理失败/中断处置 | 无 |
| 证据计划 / EVID ID | `/tmp/opencode/paseo-sidebar-status-sort/unit-fold-row.log` / `EVID-SSF001-U09`（当前：`未执行`） |
| 判定标准 / 结论边界 | 纯 helper 与静态 JSX/AST 守卫全通过；真实渲染点击与树线 DOM 几何由 `TC-13`/`TC-15`/`TC-17` 兜底 |

| 字段 | `TC-SSF001-paseo-multi-repo-10`：AST 守卫回归、11 字段隔离与 `npm run check` 同环境 3 叶 2 父基线隔离 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SSF001-paseo-multi-repo-10` / `v1.3` / 8 处箭头 AST 守卫、图标白名单、11 字段隔离、`isNonDefaultSort` 与同环境 `provisioner.test.ts` 3 叶 2 父基线隔离 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` |
| 入口 / 测试层级 / 网络模式 | `tests/sidebar-icon-chevron-order.test.ts`, `tests/client-icons.test.ts`, `tests/device-ui-store-sync.test.ts`, `npm run check` / Unit + AST / `MOCK-SSF001-01` |
| 优先级及依据 | `P0`（`AC-11,12`, `RISK-06` 收口 P1-09：同环境指纹核对 + 3 叶 2 父精确基线隔离与原始退出码） |
| AC / RISK / CONTRACT / DEC | `AC-11,12` / `RISK-06` / `DEC-05,06`（`v1.3`） |
| 环境与前置状态 | `ENV-SSF001-UNIT` |
| 时钟 / seed / 并发条件 | `--test-concurrency=2` |
| DATA 构造 | `DATA-SSF001-04` + 当前 worktree 源码树 |
| MOCK 桩 | `device-ui-store-sync.test.ts` 内部使用其自身 `ui_state` 11 字段同步接缝（非 `TC-02` 自造桩） |
| 精确请求或操作 | 1) **同环境指纹核对（P1-09）**：记录并比对候选与基线 `397fe0c` 的 `node -v`、`uname -m`、`git rev-parse HEAD`、依赖来源（`readlink -f paseo-multi-repo/node_modules` 或目录哈希）；**若环境指纹与既有历史基线不一致，先在当前同一环境下重跑基线 `397fe0c` 对照取证**；2) 运行 `npm run check`（含 `tsc --noEmit`、`tests/e2e/*.mjs` 语法检查、`tests/*.test.ts`），并核对 `MultiRepoSidebar.tsx` `isNonDefaultSort` 为 `sortMode !== "status"` |
| 执行命令与步骤 | `node -v && uname -m && readlink -f paseo-multi-repo/node_modules ; cd paseo-multi-repo && npm run check > /tmp/opencode/paseo-sidebar-status-sort/check.log 2>&1` |
| 预期响应/UI | 1) 基线与候选同环境指纹匹配（或已于同环境重跑基线对照）；2) `tsc --noEmit` 退出码 `0`；3) `tests/e2e/*.mjs` `node --check` 全部退出码 `0`；4) `tests/sidebar-icon-chevron-order.test.ts` 原样通过（`MultiRepoSidebar.tsx` 仍严格 `8` 处箭头，零修改该测试）；5) `tests/client-icons.test.ts` 原样通过（零非法图标）；6) `tests/device-ui-store-sync.test.ts` 原样通过（11 字段隔离）；7) **同环境 3 叶 2 父精确基线隔离门禁**：`tests/provisioner.test.ts` 仅允许同环境基线 `397fe0c` 既有的 **3 个叶用例**（`tracked`、`untracked`、`unpushed`，均带 `AssertionError [ERR_ASSERTION]: Missing expected rejection.` + `expected: /ROLLBACK_INCOMPLETE/` + `operator: 'rejects'`）及其**导出的 2 个父汇总**（`创建失败补偿保留已改变的 worktree`、`provisioner 真实 Git 仓全链路集成测试`，合计 5 失败），其余全部单测 **100% 通过、0 新增失败**，且如实记录 `npm run check` 原始退出码 |
| 预期数据/副作用/负断言 | `tests/sidebar-icon-chevron-order.test.ts`、`tests/client-icons.test.ts`、`tests/device-ui-store-sync.test.ts`、`tests/provisioner.test.ts` 的 `git diff` 必须为空 |
| 故障与恢复断言 | 若同父（`创建失败补偿保留已改变的 worktree` 或 `provisioner 真实 Git 仓全链路集成测试`）或其余任何单测下出现任何新增/异质叶失败，立即判定 `FAIL` 并阻断交付 |
| 清理与恢复 | 收口前移除临时 `node_modules` 软链（如存在） |
| 清理失败/中断处置 | 检查 `git status --short` |
| 证据计划 / EVID ID | `/tmp/opencode/paseo-sidebar-status-sort/check.log` / `EVID-SSF001-U10`（当前：`未执行`） |
| 判定标准 / 结论边界 | 编译、语法、AST 守卫与全部非基线隔离单测全绿；如实记录原始退出码，不以环境比较冒充 `exit 0` 全绿 |

| 字段 | `TC-SSF001-paseo-multi-repo-11`：唯一独立微基准（50 工作区合计 200 会话 + nearest-rank P95） |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SSF001-paseo-multi-repo-11` / `v1.3` / 独立单进程微基准 `scripts/bench-sidebar-model.ts`：50 工作区合计 200 会话（中位数 `< 20ms` + nearest-rank P95） |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` |
| 入口 / 测试层级 / 网络模式 | `paseo-multi-repo/scripts/bench-sidebar-model.ts` / Unit Perf（**唯一独立单进程** `node --import tsx`） / 无网络 |
| 优先级及依据 | `P1`（`AC-12` 大规模侧栏无卡顿 NFR，收口 P1-09 锁定唯一命令与 P95 公式） |
| AC / RISK / CONTRACT / DEC | `AC-12` / `CONTRACT-03,04`（`v1.3`） |
| 环境与前置状态 | `ENV-SSF001-UNIT`（非并行全量测试噪声环境） |
| 时钟 / seed / 并发条件 | 确定性 `seed=20261202`；**10 次预热 + 50 次实测**，nearest-rank P95 公式 `sorted[Math.ceil(0.95 * n) - 1]` |
| DATA 构造 | `DATA-SSF001-05`（50 个工作区、平均每工作区 4 会话合计 200 会话，含多仓与嵌套子 Agent） |
| MOCK 桩 | 无 |
| 精确请求或操作 | 在独立单进程内使用 `performance.now()` 测量 `buildUnifiedSidebarModel(..., sortMode: "status")` + 全作用域 `partitionInactiveItems` 耗时 |
| 执行命令与步骤 | `cd paseo-multi-repo && node --import tsx scripts/bench-sidebar-model.ts > /tmp/opencode/paseo-sidebar-status-sort/unit-perf.log 2>&1` |
| 预期响应/UI | **单次计算中位数 `< 20ms`**，按 `sorted[Math.ceil(0.95 * n) - 1]` 同步计算并记录 nearest-rank P95 |
| 预期数据/副作用/负断言 | 无额外内存泄漏或递归重算放大 |
| 故障与恢复断言 | 若中位数 `>= 20ms` 则失败，需检查自底向上构树与 Schwartzian 投影缓存 |
| 清理与恢复 | 进程退出释放 |
| 清理失败/中断处置 | 无 |
| 证据计划 / EVID ID | `/tmp/opencode/paseo-sidebar-status-sort/unit-perf.log` / `EVID-SSF001-U11`（当前：`未执行`） |
| 判定标准 / 结论边界 | 唯一独立微基准命令中位数 `< 20ms` 达标并记录 nearest-rank P95 |

#### B. 真实浏览器 E2E 用例（`TC-SSF001-paseo-multi-repo-12` .. `19`）

> **Web 插件桥 E2E 硬约束（`MEMORY.md` 2026-12-02 实测）**：Web 宿主下插件 UI 不透传 `aria-expanded` 属性，以下全部 E2E 用例**严禁**断言 `aria-expanded`；一律使用稳定 `testID`（`sidebar-sort-btn`、`inactive-fold-${groupKey}`）+ `role="button"` + 文本内容（`（当前）`、`未活跃会话 · N`、`未活跃工作区 · N`）+ SVG 图标/样式透明度 + 列表项实际 DOM 可见性与几何位置断言。

| 字段 | `TC-SSF001-paseo-multi-repo-12`：E2E 全层级完整 ID 排序、5 档菜单、双向同步与 `"status"` 恢复常规色 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SSF001-paseo-multi-repo-12` / `v1.3` / 真浏览器全层级完整有序 ID 对照、5 档菜单、工具栏与设置页双向修改读回及 `"status"` 恢复常规色 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` |
| 入口 / 测试层级 / 网络模式 | `https://app.paseo.sh` 连接隔离 Paseo Daemon / 真实 Google Chrome 158 E2E（`--isolated --ssf001` 编码票待实现） / 真实网络与隔离进程 |
| 优先级及依据 | `P0`（`AC-01,02,03` 用户首屏全层级排序与双向持久化体验） |
| AC / RISK / CONTRACT / DEC | `AC-01,02,03` / `CONTRACT-01..03`（`v1.3`） |
| 环境与前置状态 | `ENV-SSF001-E2E`；全局预检通过（核验隔离 `PASEO_HOME` 与 `PASEO_E2E_PLUGIN_DIR`；全局失败退 `2`） |
| 时钟 / seed / 并发条件 | 串行单浏览器；`Asia/Shanghai` |
| DATA 构造 | `DATA-SSF001-06`（含全层级可辨别状态/时间戳反序对与非字典序子仓 `["repo-z", "repo-a"]`） |
| MOCK 桩 | 无（真实隔离 Daemon；活体状态受控 provider 能力缺失按 `DATA-06` 映射表仅标对应活体子项 `BLOCKED(env)`） |
| 精确请求或操作 | 1) **独立期望队列来源（P1-08）**：从隔离 Daemon 返回的原始 SDK 快照（workspace/agent `status`、`lastActivityAt`/`createdAt`、`parentAgentId`）经测试内独立参考函数按 `(effectiveBucketRank, activityMs)` 算出每一层级的预期有序 ID 队列；2) 打开侧栏核对自由对话/Bots 置顶，并按真实 scoped ID 将浏览器实际 DOM 顺序与独立期望队列逐项比对（顶层统一列表、项目内工作区、`mr-urgent` 聚合区、`repo-z`/`repo-a` 各自会话、单仓 A/B/C 工作区会话与深层同级 `grand-newer`/`grand-older`）；3) 点击 `[data-testid="sidebar-sort-btn"]`，核对 5 档顺序且「按状态（当前）」置顶，按钮为常规色；4) 从工具栏切为「按名称」→ 核对高亮强调色、`page.reload()` 保持，打开设置页读回为「按名称」；5) **逆向**：在设置页切为「最近活跃」→ 回到侧栏工具栏读回为「最近活跃」并 `page.reload()` 保持；6) 切回「按状态」验证按钮恢复常规常态色（P2-02），并验证 Escape 与点击遮罩均可关闭菜单 |
| 执行命令与步骤 | `node tests/e2e/paseo-multi-repo.e2e.mjs --isolated --ssf001`（编码票待实现） |
| 预期响应/UI | 每一层级完整有序 ID 与期望 100% 匹配；工具栏与设置页双向修改读回及 `page.reload()` 一致；切回 `"status"` 按钮恢复常规色；未依赖 `aria-expanded` |
| 预期数据/副作用/负断言 | 自由对话与 Bots 置顶不变；`mr-urgent` 内 `["repo-z", "repo-a"]` 子仓顺序不变 |
| 故障与恢复断言 | 无报错弹窗；控制台错误 `= 0` |
| 清理与恢复 | `try/finally` 调用 `stopOwnedIsolatedDaemon` 与 Chrome `userDataDir`/PID 归属清理 |
| 清理失败/中断处置 | 按 `manifest.json` 核验归属后处置 |
| 证据计划 / EVID ID | `paseo-multi-repo/test-results/ssf001/<runId>/report.json` / `EVID-SSF001-E01`（当前：`未执行`） |
| 判定标准 / 结论边界 | 真 Chrome 端到端全 ID 排序与双向同步断言全通过 |

| 字段 | `TC-SSF001-paseo-multi-repo-13`：E2E 5 档折叠、同一聚合区父 ID 跨仓四态可区分名次对照、展开圆点与 B/C 对照 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SSF001-paseo-multi-repo-13` / `v1.3` / 真浏览器逐一选完 5 档、同一聚合区父 ID `m1` 跨仓四态可区分名次对照、展开本地子分支圆点观测、B/C 两级展开与防误导航 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` |
| 入口 / 测试层级 / 网络模式 | `https://app.paseo.sh` 连接隔离 Paseo Daemon / 真实 Google Chrome 158 E2E（`--isolated --ssf001` 编码票待实现） / 真实隔离进程 |
| 优先级及依据 | `P0`（`AC-04,05,06,07`, `RISK-03` 收口 P0-01：同一聚合区父 ID `m1` 四态产出 4 个互不相同有序 DOM ID 列表，排除 `attention` 错接 `running` 假绿） |
| AC / RISK / CONTRACT / DEC | `AC-04,05,06,07` / `RISK-03` / `CONTRACT-04,05`（`v1.3`） |
| 环境与前置状态 | `ENV-SSF001-E2E`（活体状态触发器在 preflight 探测受控 provider 能力并记录 readiness/hold/release；缺失则按 `DATA-06` 映射表仅标对应活体子项 `BLOCKED(env)`） |
| 时钟 / seed / 并发条件 | 串行单浏览器 |
| DATA 构造 | `DATA-SSF001-06`（含 `mr-urgent` 同一聚合区父 ID `m1` + 同级参照兄弟 `mr-ref-failed`/`mr-ref-running`/`mr-ref-attention`、含本地子分支父节点、多根纯空闲 `B`、单根纯空闲 `C`） |
| MOCK 桩 | 无 |
| 精确请求或操作 | 1) 初始态断言 `proj-ssf` 下可见 `未活跃工作区 · 2`、工作区 A 下可见 `未活跃会话 · 2`、`repo-z` 下可见 `未活跃会话 · 2`、`repo-a` 全空闲可见 `未活跃会话 · 2`、`proj-idle` 全空闲可见 `未活跃工作区 · 2`；2) **P0-01 同一聚合区父 ID `m1` 跨仓四态可区分名次对照**：分别驱动跨仓归位后代 `m1-child` 进入 `needs_input`、`failed`、`running`、`attention` 四组快照，与同级参照兄弟比对可见区有序 DOM ID 列表（`[m1, mr-ref-failed, mr-ref-running, mr-ref-attention]`、`[mr-ref-failed, m1, mr-ref-running, mr-ref-attention]`、`[mr-ref-failed, mr-ref-running, m1, mr-ref-attention]`、`[mr-ref-failed, mr-ref-running, mr-ref-attention, m1]`），验证 **4 组快照产出 4 个互不相同的预期有序 DOM ID 列表**且 `m1` 均不进折叠条；3) **含本地子分支展开父行右侧圆点 UI 回归**：在含本地子分支场景中观察折叠态与点击展开父分支后的实际右侧圆点（确认展开父行时不把已展开本地子孙圆点叠进父行右侧圆点，聚合区灰点父行继续通过 `delegatedRepoRunning` 副文案提示）；4) **B/C 对照**：点击 `proj-ssf` 展开项目折叠条后，同时核对单根纯空闲 `C` 直接露出紧凑会话卡（无内层折叠条）可点进会话，以及多根纯空闲 `B` 露出工作区行与内层 `未活跃会话 · 2` 条、点内条后可进入 `B` 的历史会话；5) 独立点击其他作用域展开/收起（真实鼠标点击与 `stopPropagation` 实测），记录点击前后主内容区 URL/标题无误导航；6) **真浏览器逐一选完全部 5 档排序**，每档均断言前 4 态可见且仅 `done` 折叠 |
| 执行命令与步骤 | `node tests/e2e/paseo-multi-repo.e2e.mjs --isolated --ssf001`（编码票待实现） |
| 预期响应/UI | 全部 5 档下仅 `done` 折叠；同一聚合区父 ID `m1` 在跨仓 `needs_input`/`failed`/`running`/`attention` 四组快照下精确匹配 **4 个互不相同的有序 DOM ID 列表**且不进折叠条；展开本地子分支父行右侧圆点保持既有 UI 语义不回归；B/C 两级展开对照完全符合 `DM-04`；各组展开态互不干扰且主视图**未发生误导航跳转**；自由对话与 Bots 区无未活跃折叠条 |
| 预期数据/副作用/负断言 | 单根 `done` 工作区 C 内绝无嵌套「未活跃会话」折叠条；不得用纯模型结果冒充真浏览器圆点与四态 UI 接线 |
| 故障与恢复断言 | 若某活体状态触发能力在隔离环境不可用，精确标 `BLOCKED(env)` |
| 清理与恢复 | `try/finally` 自动清理 |
| 清理失败/中断处置 | 按 `manifest.json` 续清理 |
| 证据计划 / EVID ID | `paseo-multi-repo/test-results/ssf001/<runId>/report.json` / `EVID-SSF001-E02`（当前：`未执行`） |
| 判定标准 / 结论边界 | 真 Chrome 5 档遍历、同一父 ID 跨仓 `running`/非 running 紧急态对照、展开圆点、B/C 对照与防误导航全通过 |

| 字段 | `TC-SSF001-paseo-multi-repo-14`：E2E 单/多仓双深链直选、三类切走恢复与默认折叠直选唯一空闲 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SSF001-paseo-multi-repo-14` / `v1.3` / 真浏览器项目层豁免、纯空闲单仓 B 与多仓 `mr-idle` 双深链直选与三类切走恢复、默认折叠态直选唯一空闲隐藏按钮 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` |
| 入口 / 测试层级 / 网络模式 | `https://app.paseo.sh` 连接隔离 Paseo Daemon / 真实 Google Chrome 158 E2E（`--isolated --ssf001` 编码票待实现） / 真实隔离进程 |
| 优先级及依据 | `P0`（`AC-08`, `RISK-04` 收口 P0-02/P1-08：纯空闲单仓/多仓双深链、三类切走恢复与无矛盾唯一空闲选中） |
| AC / RISK / CONTRACT / DEC | `AC-08` / `RISK-04` / `CONTRACT-04`（`v1.3`） |
| 环境与前置状态 | `ENV-SSF001-E2E` |
| 时钟 / seed / 并发条件 | 串行单浏览器 |
| DATA 构造 | `DATA-SSF001-06`（**纯空闲多根工作区 B** 含单仓深链孙会话；**纯空闲多仓 `mr-idle`** 含多仓深链孙会话；`proj-idle` 含 2 纯空闲工作区；`mr-urgent` 聚合区含唯一空闲 `unassigned-done`） |
| MOCK 桩 | 无 |
| 精确请求或操作 | 1) **项目层豁免**：选中 `proj-idle` 下某纯空闲工作区，断言项目折叠条计数变为 `未活跃工作区 · 1` 且该工作区可见；2) **两条平级深链外部直接路由**：先确认原手动态（项目组、多仓 `mr-idle`、子仓、父会话及未活跃折叠条均处于折叠态），再分别通过外部路由直选**纯空闲多根工作区 B 的单仓深层 `done` 孙会话**与**纯空闲多仓 `mr-idle` 子仓的多仓深层 `done` 孙会话**，按真实 scoped Agent ID 核对实际行渲染与高亮；3) **P0-02 三类切走恢复**：①**切至共享祖先兄弟**（如 `proj-ssf` 下另一工作区或 `mr-idle` 下另一子仓），断言仅撤销旧目标独占键、共享祖先保持展开；②**切至另一折叠项目的深链目标**（如从单仓 `B` 深链切至折叠多仓 `mr-idle` 深链，或反之），断言**旧路径全部独占键退出、新路径键加入（全局非空）**、旧路径恢复原手动态；③**切至无需临时展开的目标**（如自由对话或未折叠顶层工作区），断言**4 集合全局均空且旧路径全部祖先恢复原手动态**；4) **展开连续序**：手动展开工作区 A 折叠条并选中其中 1 条空闲会话，断言列表呈连续有序无重复；5) **默认折叠态外部直选唯一空闲（消除逻辑矛盾）**：确认 `mr-urgent` 聚合区处于默认折叠态且可见 `未活跃会话 · 1`，通过外部路由/直链直接选中 `unassigned-done` scoped Agent ID，断言目标行高亮且折叠条完全隐藏（无 `· 0` 按钮），再切离焦点至无关会话断言 `未活跃会话 · 1` 重新出现 |
| 执行命令与步骤 | `node tests/e2e/paseo-multi-repo.e2e.mjs --isolated --ssf001`（编码票待实现） |
| 预期响应/UI | 项目层豁免、纯空闲单仓 B 与多仓 `mr-idle` 双平级深链直选高亮（同一 scoped Agent ID）、三类切走恢复（共享祖先保留 / 跨折叠项目旧键全退新键入 / 无临时展开目标四集合全空）、展开连续序零重复、默认折叠态直选唯一空闲隐藏折叠条并切走重现 100% 达成 |
| 预期数据/副作用/负断言 | 同一会话绝不渲染两次；渲染期穿透绝不写入 `ui_state` 或 `expandedInactiveGroups` |
| 故障与恢复断言 | 无 |
| 清理与恢复 | `try/finally` 自动清理 |
| 清理失败/中断处置 | 按 `manifest.json` 续清理 |
| 证据计划 / EVID ID | `paseo-multi-repo/test-results/ssf001/<runId>/report.json` / `EVID-SSF001-E03`（当前：`未执行`） |
| 判定标准 / 结论边界 | 真 Chrome 双平级深链、两类切走恢复与唯一空闲无矛盾验证全通过 |

| 字段 | `TC-SSF001-paseo-multi-repo-15`：E2E 搜索豁免/原折叠项目组/单仓深层/未命中子仓、坐标+键盘禁用与双态恢复 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SSF001-paseo-multi-repo-15` / `v1.3` / 真浏览器搜索混合/唯一选中/工作区名/原折叠项目组/单仓深层/未命中子仓、真实鼠标坐标+键盘禁用与双态恢复 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` |
| 入口 / 测试层级 / 网络模式 | `https://app.paseo.sh` 连接隔离 Paseo Daemon / 真实 Google Chrome 158 E2E（`--isolated --ssf001` 编码票待实现） / 真实隔离进程 |
| 优先级及依据 | `P0`（`AC-09`, `RISK-05` 收口 P1-05：搜索豁免一致性与折叠项目组/单仓深层/未命中子仓真浏览器验证） |
| AC / RISK / CONTRACT / DEC | `AC-09` / `RISK-05` / `CONTRACT-04,05`（`v1.3`） |
| 环境与前置状态 | `ENV-SSF001-E2E` |
| 时钟 / seed / 并发条件 | 串行单浏览器 |
| DATA 构造 | `DATA-SSF001-06`（预先将 `proj-idle` 项目组保持折叠、工作区 A 保持默认折叠、`mr-urgent` 内 `repo-a` 保持折叠、将 `repo-z` 手动点击展开作为原展开对照） |
| MOCK 桩 | 无 |
| 精确请求或操作 | 1) 分别输入混合命中（活跃+空闲）、仅活跃命中（所在工作区含空闲）、工作区名命中、唯一选中空闲项命中（验证搜索态与非搜索态 `isExempt` 一致：`collapsibleCount === 0` 隐藏折叠条）、**原折叠 `ProjectGroupSection`（`proj-idle`）命中强制临时展开且项目头折叠按钮禁用**、**单仓深层命中展开**、**多仓仅命中 `repo-z` 时未命中子仓 `repo-a` 保持原折叠态**及非匹配搜索（验证不因当前选中拉入无关项）；2) 对可见的禁用折叠条（`opacity: 0.45`）与禁用项目头按钮，**严禁使用 `locator.click()` 等待 enabled 超时**，必须获取 `boundingBox()` 后使用**真实鼠标坐标点击 `page.mouse.click(cx, cy)`** 与 **键盘聚焦 `Enter` / `Space`** 尝试触发，并采集操作前后 DOM 与状态断言；3) 清空搜索框 |
| 执行命令与步骤 | `node tests/e2e/paseo-multi-repo.e2e.mjs --isolated --ssf001`（编码票待实现） |
| 预期响应/UI | 搜索期间命中上下文临时展开（含原折叠项目组与单仓深层）、未命中子仓保持原折叠态、唯一选中空闲隐藏折叠条、坐标点击与键盘触发均无效；清空搜索后，**原折叠 `proj-idle` 与工作区 A 恢复折叠、原手动展开的 `repo-z` 保持展开**，零状态漂移 |
| 预期数据/副作用/负断言 | 绝不因搜索期间坐标点击或键盘操作而污染折叠态 |
| 故障与恢复断言 | 无 |
| 清理与恢复 | `try/finally` 自动清理 |
| 清理失败/中断处置 | 按 `manifest.json` 续清理 |
| 证据计划 / EVID ID | `paseo-multi-repo/test-results/ssf001/<runId>/report.json` / `EVID-SSF001-E04`（当前：`未执行`） |
| 判定标准 / 结论边界 | 真 Chrome 搜索全部边界场景、真实坐标/键盘禁用与双态恢复全通过 |

| 字段 | `TC-SSF001-paseo-multi-repo-16`：E2E 双会话同区动态流转对照（空闲浮出 + 运行中归折与精确成员集合） |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SSF001-paseo-multi-repo-16` / `v1.3` / 真浏览器实时快照下双会话对照：空闲变活跃浮出上移、运行中变 `done` 自动折叠及精确成员集合断言 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` |
| 入口 / 测试层级 / 网络模式 | `https://app.paseo.sh` 连接隔离 Paseo Daemon / 真实 Google Chrome 158 E2E（`--isolated --ssf001` 编码票待实现） / 真实隔离进程 |
| 优先级及依据 | `P0`（`AC-10` 动态协作场景双会话实时响应，诚实受控 provider 能力门禁与 P1-08 精确成员集合） |
| AC / RISK / CONTRACT / DEC | `AC-10` / `CONTRACT-03,04`（`v1.3`） |
| 环境与前置状态 | `ENV-SSF001-E2E`（preflight 探测受控 provider 能力并记录 readiness/hold/release 证据；缺失按 `DATA-06` 映射表仅标对应活体子项 `BLOCKED(env)`） |
| 时钟 / seed / 并发条件 | 串行单浏览器；等待真实快照推送 DOM 变化（<=10s） |
| DATA 构造 | `DATA-SSF001-06`（同一工作区 A 下准备空闲会话 `A`（折叠条内）与运行中会话 `B`（可见区顶部），当前选中在另一会话 `C`） |
| MOCK 桩 | 无（通过隔离 Daemon 对目标 Agent 发送真实轻量指令或受控 provider 驱动） |
| 精确请求或操作 | 1) 记录流转前工作区 A 的**精确可见成员 ID 集合**（含 `B`）与**精确折叠成员 ID 集合**（含 `A`）及计数；2) 通过隔离 Daemon API 唤醒 `A` 进入 `running`，同时结束/确认 `B`（含清理 `attention` 待查看提醒）回到 `done`（非选中）；3) 观察 DOM 实时变化（不刷新页面），记录流转后的精确可见成员 ID 集合、精确折叠成员 ID 集合及计数 |
| 执行命令与步骤 | `node tests/e2e/paseo-multi-repo.e2e.mjs --isolated --ssf001`（编码票待实现） |
| 预期响应/UI | 无需 `page.reload()`，`A` 立即浮出折叠条并按状态排到前列，`B` 自动收进折叠条；**流转前后精确可见成员 ID 集合**与**精确折叠成员 ID 集合**发生精确置换（`A` 离开折叠集合进入可见集合，`B` 离开可见集合进入折叠集合，绝不因一出一入净计数不变而假绿）且计数同步一致 |
| 预期数据/副作用/负断言 | 无僵尸折叠状态；区分 Agent 原始 `finished` 与 `done`（待查看提醒清除后才归折） |
| 故障与恢复断言 | 若隔离 Daemon 缺乏某活体状态触发能力，**必须精确标该子项为 `BLOCKED(env)`，严禁伪通过或以纯模型证据冒充真浏览器通过** |
| 清理与恢复 | `try/finally` 自动清理 |
| 清理失败/中断处置 | 按 `manifest.json` 续清理 |
| 证据计划 / EVID ID | `paseo-multi-repo/test-results/ssf001/<runId>/report.json` / `EVID-SSF001-E05`（当前：`未执行`） |
| 判定标准 / 结论边界 | 真 Chrome 双会话实时流转通过（能力受限则精确标 `BLOCKED(env)`） |

| 字段 | `TC-SSF001-paseo-multi-repo-17`：E2E 双视口 × 亮/暗色、4 处挂载点真实树线 DOM 几何与前后实拍对比图 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SSF001-paseo-multi-repo-17` / `v1.3` / `1280×800` 与 `390×844` 亮/暗色几何零交叠、4 处挂载点真实 `TreeConnectors` DOM 几何端点/折角核验与前后实拍图 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` |
| 入口 / 测试层级 / 网络模式 | `https://app.paseo.sh` 连接隔离 Paseo Daemon / 真实 Google Chrome 158 E2E（`--isolated --ssf001` 编码票待实现） / 真实隔离进程 |
| 优先级及依据 | `P0`（`AC-12`, `CONTRACT-05` 收口 P1-06/P1-07/P1-08：4 处挂载点真实 DOM 树线几何与前后实拍） |
| AC / RISK / CONTRACT / DEC | `AC-12` / `CONTRACT-05`（`v1.3`） |
| 环境与前置状态 | `ENV-SSF001-E2E`（基线 `397fe0c` 仅采 `before/` 前图，无折叠条时跳过候选条热区断言；候选实现采 `after/` 后图；记录基线/候选资产指纹） |
| 时钟 / seed / 并发条件 | 串行单浏览器；`deviceScaleFactor: 2`（`@2x` 清晰度） |
| DATA 构造 | `DATA-SSF001-06` |
| MOCK 桩 | 无 |
| 精确请求或操作 | 分别在 `1280×800`（桌面）与 `390×844`（窄屏）× 亮色/暗色主题下：1) 测量侧栏容器 `scrollWidth <= clientWidth`（零水平溢出）；2) 测量所有折叠条 `getBoundingClientRect().height >= 32`（`390×844` `>= 36`）；3) 校验折叠条与相邻行、文本与图标矩形零交叠；4) **4 处挂载点真实 `TreeConnectors` DOM 几何与折角对齐核验**：在常规折叠、全未活跃仅剩折叠条、手动展开后尾行 3 种形态下，校验单仓多根 `TreeConnectors` 竖线连续至折角（`CONNECT.elbowY`）不悬垂、以及项目组/多仓聚合区/多仓子仓折叠条 `x` 坐标与同级行首对齐；5) 收集 `console` error 与 `pageerror` 计数；6) 截取 `@2x` PNG 存至 `test-results/ssf001/{before,after}/` |
| 执行命令与步骤 | `node tests/e2e/paseo-multi-repo.e2e.mjs --isolated --ssf001`（编码票待实现） |
| 预期响应/UI | `overflow = 0`、`overlap = 0`、桌面折叠条高度 `>= 32px`、窄屏 `>= 36px`、4 处挂载点树线 DOM 几何无断悬、`console/pageerror = 0`；输出改造前后 `@2x` 实拍对比图并记录指纹 |
| 预期数据/副作用/负断言 | 无水平滚动条、无文字截断叠字、无树线断裂或底部悬线 |
| 故障与恢复断言 | 无 |
| 清理与恢复 | `try/finally` 自动清理 |
| 清理失败/中断处置 | 按 `manifest.json` 续清理 |
| 证据计划 / EVID ID | `paseo-multi-repo/test-results/ssf001/before/*.png`、`paseo-multi-repo/test-results/ssf001/after/*.png`、`report.json` / `EVID-SSF001-E06`（当前：`未执行`） |
| 判定标准 / 结论边界 | 4 组视口×主题矩阵全部零几何缺陷、树线 DOM 几何连续且实拍图完整归档 |

| 字段 | `TC-SSF001-paseo-multi-repo-18`：既有 E2E 安全隔离分路回归（严禁裸 `--msg001` 直连 `6767` 或未接线 `--isolated --msg001`） |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SSF001-paseo-multi-repo-18` / `v1.3` / 隔离回归三入口：`--isolated`（Case 1–5）、`--isolated --mrs001` 与编码票补齐的隔离 MSG 入口 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` |
| 入口 / 测试层级 / 网络模式 | `tests/e2e/paseo-multi-repo.e2e.mjs`（**仅允许安全隔离入口**） / 真实 Google Chrome 158 E2E / 真实隔离进程 |
| 优先级及依据 | `P1`（收口 `R2-NEW-01` & `02-impact-analysis.md` §2.3.B：彻底杜绝裸 `--msg001` 直连主 daemon `6767` 及单传 `--isolated --msg001` 漏跑 `verifyMsg001`） |
| AC / RISK / CONTRACT / DEC | `AC-06,11`（`v1.3`） |
| 环境与前置状态 | `ENV-SSF001-E2E`（开跑前校验隔离 `PASEO_HOME` 非宿主 `~/.paseo`，端口非 `6767`） |
| 时钟 / seed / 并发条件 | 串行单浏览器；分路显式传参 |
| DATA 构造 | 既有 E2E 自带隔离夹具 |
| MOCK 桩 | 无 |
| 精确请求或操作 | 分别执行 3 条安全隔离回归入口：1) `node tests/e2e/paseo-multi-repo.e2e.mjs --isolated`（Case 1–5 / `MRW-001`）；2) `node tests/e2e/paseo-multi-repo.e2e.mjs --isolated --mrs001`（`MRS-001`）；3) **编码票补齐的隔离 MSG 入口**：`node tests/e2e/paseo-multi-repo.e2e.mjs --isolated --mra001 --msg001`（或将 `--isolated --msg001` 显式接入隔离 `verifyMsg001` 分支），**强制断言隔离归属（非 `6767`）与完整 MSG 用例执行记录**；对因默认折叠而处于折叠条内的 `done` 测试工作区/会话，先断言其收进 `InactiveFoldRow` 或点击对应 `InactiveFoldRow` 展开后再执行原定位断言 |
| 执行命令与步骤 | `node tests/e2e/paseo-multi-repo.e2e.mjs --isolated && node tests/e2e/paseo-multi-repo.e2e.mjs --isolated --mrs001 && node tests/e2e/paseo-multi-repo.e2e.mjs --isolated --mra001 --msg001`（其中隔离 MSG 入口以编码票最终接线为准并断言实际运行 `verifyMsg001`） |
| 预期响应/UI | 既有 MRW-001（Case 1–5）、MRS-001、MSG-001 全部在隔离 Daemon 上实际执行并通过，零退化、零漏跑 |
| 预期数据/副作用/负断言 | **严禁**裸跑 `--msg001`（直连主 daemon `6767`）或未接线的 `--isolated --msg001`；不删除或削弱既有 E2E 核心业务断言 |
| 故障与恢复断言 | 若 MSG 日志未记录实际 `verifyMsg001` 用例执行或端口命中 `6767`，立即判定 `FAIL` |
| 清理与恢复 | `try/finally` 自动清理 |
| 清理失败/中断处置 | 按 `manifest.json` 续清理 |
| 证据计划 / EVID ID | `paseo-multi-repo/test-results/ssf001/<runId>/legacy-e2e.log` / `EVID-SSF001-E07`（当前：`未执行`） |
| 判定标准 / 结论边界 | 全部 3 条安全隔离回归入口实测通过且留存隔离归属与 MSG 用例完整记录 |

| 字段 | `TC-SSF001-paseo-multi-repo-19`：隔离 Daemon + Chrome `userDataDir`/PID 归属清理与 `~/.paseo` 对照 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SSF001-paseo-multi-repo-19` / `v1.3` / `stopOwnedIsolatedDaemon`（owner/PID/`ps eww`）与 Chrome `userDataDir`/PID 归属安全停服、硬中断兜底及 `~/.paseo/config.json` SHA-256 + 目录快照对照 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` |
| 入口 / 测试层级 / 网络模式 | `tests/e2e/isolated-daemon.mjs:53-76` + `capability-preflight.mjs` / E2E 生命周期控制面 / 真实隔离进程 |
| 优先级及依据 | `P1`（收口 P1-08：工作区、Chrome 隔离 profile/PID 与用户宿主环境安全清理红线） |
| AC / RISK / CONTRACT / DEC | `RISK-02`（`v1.3`） |
| 环境与前置状态 | `ENV-SSF001-E2E` |
| 时钟 / seed / 并发条件 | 每次 E2E 结束（含硬中断兜底）自动触发 |
| DATA 构造 | `DATA-SSF001-06` `manifest.json`（含 `daemonPid`、`daemonOwner`、`daemonPort`、`e2eHomeDir`、`chromeUserDataDir`、`chromePid`、`reposRootDir`） |
| MOCK 桩 | 无 |
| 精确请求或操作 | 读取 `manifest.json`；1) 核验 Chrome 进程归属（`ps -p <chromePid> -o command=` 确认含 `--user-data-dir=<本轮 chromeUserDataDir>`）后关闭 Chrome；硬中断场景仅在核验归属匹配后终止本轮 Chrome 进程；2) 调用 `stopOwnedIsolatedDaemon({ pid, home, owner })`（校验 `PASEO_E2E_DAEMON_OWNER` + `PASEO_HOME` + `daemon run --home` 命令行，**严禁盲 `kill` manifest PID**）；3) 确认退出后仅删除本轮 `e2eHomeDir`、`chromeUserDataDir` 与 `reposRootDir`；4) 核对端口监听、`~/.paseo/config.json` SHA-256 及 `~/.paseo` 顶层目录列表前后快照 |
| 执行命令与步骤 | `lsof -i :<daemonPort> ; ps -p <daemonPid> ; ps -p <chromePid> ; test ! -d <e2eHomeDir> && test ! -d <chromeUserDataDir> && test ! -d <reposRootDir>`（`config.json` SHA-256 与 `~/.paseo` 目录快照对照由 runner 记录） |
| 预期响应/UI | 端口无监听、隔离 Daemon 与本轮 Chrome 进程均已确认退出、本轮临时目录已删除、`sharedConfigSha256Before === sharedConfigSha256After` 且 `~/.paseo` 顶层目录列表前后一致 |
| 预期数据/副作用/负断言 | 若 Daemon 或 Chrome PID 归属校验不匹配则保留现场并报错，绝不误杀用户日常 Chrome 进程或删除非本轮目录；准确收窄结论为 `config.json` SHA-256 与目录列表快照对照一致 |
| 故障与恢复断言 | 若清理失败，`manifest.json` 保留具体失败点并人工核验归属后处置 |
| 清理与恢复 | 本用例即清理校验 |
| 清理失败/中断处置 | 人工核验归属后处置 |
| 证据计划 / EVID ID | `paseo-multi-repo/test-results/ssf001/<runId>/manifest.json` / `EVID-SSF001-E08`（当前：`未执行`） |
| 判定标准 / 结论边界 | Daemon 与 Chrome 双进程归属安全停服、本轮目录回收与快照对照校验全部通过 |

## 6. Gate 4：设计可评审、可执行

- [x] `01`/`02`/`03`（`v1.3`）全部 `AC-01..12`、`RISK-01..07`、`CONTRACT-01..05`、`DEC-01..06` 均有对应 TC，裁剪维度（BFF/后端/DB/MQ/网络异常）均有依据。
- [x] 单元/AST/独立微基准（`scripts/bench-sidebar-model.ts` + nearest-rank P95）与真实 Google Chrome E2E 入口（`--isolated --ssf001` 互斥、隔离 `userDataDir`、双视口、亮/暗色、4 处挂载点真实 `TreeConnectors`、实拍对比图及 `aria-expanded` 禁令）已完整锁定。
- [x] `DATA-01..06`、`MOCK-01..02`、隔离 Daemon + Chrome 归属清理、安全隔离 MSG 入口（关闭 `R2-NEW-01`）与同环境 `provisioner.test.ts` 3 叶 2 父精确基线隔离口径完整；全局预检失败（退 `2`）与局部活体能力缺失（按 `DATA-06` 映射表标 `BLOCKED(env)`）已清晰分离。
- [x] `v1.3` 已逐条收口 CR R3 复核 `cr-spec-gate1-4-r3-verify.md` 全部 7 项 Gate 4 剩余阻塞（P0-01/02、P1-02/03/07/08/09），并同步更新 `/tmp/opencode/paseo-sidebar-status-sort/qa-design-review.md`（绑定 `01`–`04` 与 `README.md` `v1.3` 精确文件 SHA-256）。
- [ ] 待独立 `cr`（`reviewer`）R4 定向复核与 `led` 核验后绑定 `v1.3` 及文件 SHA-256 为 `Approved`；四门禁全通过后方可进入 `to-tickets → writing-plans → TDD`。

| 评审版本 / 01/02/03 基线 | 测试设计作者 | 独立评审人及独立性依据 | led 核验人 | 日期 | 结论与问题关闭依据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` / `01 v1.0, 02 v1.0, 03 v1.0` | `qa`（未参与 01/02/03 编写与编码） | `cr`（独立 `reviewer`，Codex `9f4b94c7`） | `led` 已复核问题清单 | `2026-12-02` | `CHANGES_REQUESTED`（Gate 4：P0-01/02、P1-02..09、P2-01..03；见 `/tmp/opencode/paseo-sidebar-status-sort/cr-spec-gate1-4.md`） | `e4e4c41d8a3a27157705440e8439348900e17b5e19e15af4ee2679ed2c8ffe84` |
| `v1.1` / `01 v1.1, 02 v1.1, 03 v1.1` | `qa`（未参与 01/02/03 编写与编码） | `cr`（独立 `reviewer`，Codex `0a98e8a1`） | `led` 已复核 R2 问题清单 | `2026-12-02` | `CHANGES_REQUESTED`（R2 报告 `cr-spec-gate1-4-r2.md`：P0-01/02、P1-02/03/05/07/08/09、P2-01/03 与 R2-NEW-01） | `c9d1a8a6df1cd5666af1159679542f0ac3ea12c64e3df9ae78ade4f1cd02cd18` |
| `v1.2` / `01 v1.2, 02 v1.2, 03 v1.2` | `qa`（未参与 01/02/03 编写与编码） | `cr`（独立 `reviewer`，R3 `cr-spec-gate1-4-r3-verify.md`） | `led` 已复核 R3 复核清单 | `2026-12-02` | `CHANGES_REQUESTED`（R3 复核：P1-05、R2-NEW-01、P2-01/03 已 CLOSED；余 P0-01/02、P1-02/03/07/08/09） | `5fcd313b943b21f4276dd7df788fd9dcb797949fbef78e8825953f4779fdea83` |
| `v1.3` / `01 v1.3, 02 v1.3, 03 v1.3` | `qa`（未参与 01/02/03 编写与编码） | 待独立 `cr` R4 定向复核 | 待 `led` 核验 | `2026-12-02` | `InReview`（已精准收口 R3 全部 7 项 Gate 4 剩余阻塞，待 R4 定向复核确认） | 待 R4 复核锁定 |

## 7. 编码后执行记录的接口（本文不代填执行报告）

| EVID ID / TC / DATA / MOCK 版本 | 服务 / runId / tenant | branch / commit / 环境 / 资产指纹 | 实际命令、参数文件与退出码 | 请求/响应、日志、trace、截图/报告路径 | Mock 命中 / 真实提供方范围 | 清理恢复证据 | 实际结论及限制 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `EVID-SSF001-U01..U11` / `TC-01..11` / `DATA-01..05 v1.3` / `MOCK-01,02 v1.3` | `paseo-multi-repo` / 待分配 / `local-single-user` | 待执行时记录（含同环境指纹 `node -v`/`uname -m`/依赖来源及基线对照） | 待执行时记录 | `/tmp/opencode/paseo-sidebar-status-sort/check.log`、`unit-perf.log` | `MOCK-01`（`FakeWindow` + 订阅接缝）、`MOCK-02`（共享可变 `SettingsState`） | 进程退出释放 | `未执行` |
| `EVID-SSF001-E01..E08` / `TC-12..19` / `DATA-06 v1.3` / 无网络 Mock | `paseo-multi-repo` / 待分配 / `local-single-user` | 待执行时记录 | 待执行时记录 | `paseo-multi-repo/test-results/ssf001/` | 真实隔离 Paseo Daemon + 真实 Chrome 158（受控 provider 缺失按 `DATA-06` 映射表标 `BLOCKED(env)`） | `manifest.json` + `stopOwnedIsolatedDaemon` + Chrome `userDataDir`/PID + SHA256/目录快照校验 | `未执行` |
