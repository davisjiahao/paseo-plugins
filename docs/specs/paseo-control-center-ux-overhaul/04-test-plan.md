# 04 · 独立测试方案与用例设计：PCC 体验重构与 Magpie 路由迁移

> 本文是**代码前的独立测试设计**。由 `[qa]` 依据通过 Gate 1 的 [01 PRD](01-prd.md)（`v1.0.1` Approved，业务范围锁定于原 `v1.0`）、[02 影响分析](02-impact-analysis.md)（`v1.3` Approved）与 [03 技术方案](03-tech-spec.md)（`v1.3` Approved）独立编写；作者不充当自己的独立 reviewer。先读 [使用与来源索引](README.md)（参考 S02/S03/S08/S09/S10/S14 作团队适配，不宣称全面符合标准）。本版 `v1.3` 依据 R3 独立复审报告 `/tmp/opencode/pcc-ux-overhaul/specs-cr-r3.md` 剩余阻塞关闭条件（`P0-02`、`P1-03`、`P1-07`）与 `P2-03` / 4 项实施期 P2 夹具对齐要求，并与 `01 v1.0.1` / `02 v1.3` / `03 v1.3` 同步修订，经主控 `[led]` 核验闭环及 `code` 字段对齐后批准（`Approved`）。本文不填写虚构执行结果，编码后在执行记录中关联真实证据。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `PCCUX`（[工作区 specs 目录](README.md)；无外部 issue tracker，N/A） |
| 文档视角 / 归属服务 | 单仓（`paseo-control-center` 插件 + T06 用户授权本机运行态配置迁移与回滚） |
| 文档 ID / 模板修订 | `SPEC-PCCUX-04` / `v2.0` |
| 文档版本 / 内容指纹 | `v1.3` / 基线 commit `3b71370`（`feat/pcc-ux-overhaul-and-routing`） |
| 文档状态 | `Approved`（R1/R2/R3 全部 P0/P1 含 `v1.3` 最后 3 项与 `code` 字段对齐已逐条闭环，主控 `[led]` Gate 4 放行） |
| 作者 / 责任人 | `[qa]`（独立测试设计，与 `01`/`02`/`03` 实现设计作者 `[rd]` 职责分离） |
| 贡献人 / 各服务设计人 | `[rd]` 提供接口、算法边界、沙箱接缝与 T06 迁移清单（`02`/`03 v1.3`）；`[qa]` 独立设计验证矩阵与用例 |
| 独立评审人 / led 核验人 | `[cr]`（`v1.0` `/tmp/opencode/pcc-ux-overhaul/specs-cr.md`；`v1.1` `/tmp/opencode/pcc-ux-overhaul/specs-cr-r2.md`；`v1.2` `/tmp/opencode/pcc-ux-overhaul/specs-cr-r3.md`；`v1.3` 闭环核验）/ 主控 `[led]` 核验通过 |
| 更新日期 / 来源核查日期 | `2026-12-02` / `2026-12-02` |
| 关联文档与精确版本 | [01 PRD](01-prd.md)（`v1.0.1` Approved）、[02 影响分析](02-impact-analysis.md)（`v1.3` Approved）、[03 技术方案](03-tech-spec.md)（`v1.3` Approved） |
| 共享总纲 / 共享契约 | N/A（单仓独立插件，前后端共享契约均位于 `paseo-control-center/shared/`） |
| 本服务切片 / 实际工作区 | `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul`（分支 `feat/pcc-ux-overhaul-and-routing`） |
| 适用 / 裁剪 | 分层覆盖 L1（Node.js 单元/集成 TDD）、L2（Playwright 真浏览器 E2E）、L3（T06 本机运行态迁移与回滚）；无 SQL DB / MQ 裁剪为本地 `ConfigStore` + `SecretsVault` 验证 |
| Gate / 审批对应版本 | `Gate 4` / `Approved`（绑定 `04 v1.3`，对应 `01 v1.0.1`、`02 v1.3`、`03 v1.3`、基线 `3b71370`） |

---

## 1. 策略、入口与覆盖

### 1.1 各服务独立入口

| 服务 / 变更性质 | 自身验收入口与环境 | 层级与工具版本 / runner | 使用真实依赖还是哪些 MOCK | 可得结论 / 不覆盖范围 | 脚本与证据计划位置 |
| --- | --- | --- | --- | --- | --- |
| `paseo-control-center` 服务端与共享契约（L1 直接修改 + 回归） | `shared/`、`server/core/`、`server/modules/{providers,imports,hooks,mcp}/`（`in-process` 模块与隔离沙箱 HTTP 网关） | L1 单元与集成：`Node.js` + `tsx ^4.21.0` + `node --import tsx --test --test-concurrency=1`；静态类型 `tsc --noEmit`（TypeScript `^5.9.3`） | 使用隔离沙箱工厂 `tests/core/helpers/sandbox.ts`（`createMemoryPluginServer`、`FrozenClock`、`PathResolver`）、本地回环 `mock-upstream.ts` 与 `node:test` 假时钟 `mock.timers`；无真实公网 LLM 调用 | 精确验证算法（有界 LCS/原生 TOML 脱敏）、并发幽灵成员拦截、网关精确匹配/单层 `pcc/` 剥离/Gemini `%2F`、适配器边界、Hooks 共用锁与 OAuth/MCP 状态机；不能替代真实浏览器渲染与本机 T06 配置实测 | `paseo-control-center/tests/{core,providers,hooks,mcp,skills,integration}/*.test.ts`；证据按 `runId` 隔离落 `/tmp/opencode/pcc-ux-qa/<runId>/l1/` |
| `paseo-control-center` 前端 UI 与真浏览器 E2E（L2 直接修改） | 运行态隔离 Paseo Daemon + 真实 Google Chrome 加载 `https://app.paseo.sh`（或授权测试基址）挂载 PCC 5-Tab UI | L2 真浏览器 E2E：Playwright（`/opt/homebrew/lib/node_modules/playwright`）+ 真实 Chrome，严格遵循 `e2e` 技能规范；`1280×800` 与 `390×844` 双视口 + 浅/深主题 | 真实隔离 Paseo Daemon + 真实插件服务端、本地回环 `http.createServer` 上游桩（`provider-quick-setup.e2e.mjs` / `http-audit.mjs`）及本地可注入回环 OAuth 桩；`PREVIEW_STALE` 由测试在弹窗打开后直接改写沙箱目标文件触发，不用假响应伪造 | 验证真实浏览器 DOM 交互、5-Tab 方案 A 布局与全深链、弹窗表单 0 占位、着色 Diff、几何零重叠/零溢出、0 `consoleErrors`、普通产物零明文泄露及实景对比截图（对照 `/tmp/opencode/pcc-ux-audit/mockups/` 方案 A）；不替代公网 `zcode` 真实密钥鉴权 | `paseo-control-center/tests/e2e/pcc.e2e.mjs`、`provider-quick-setup.e2e.mjs`；截图与报告按 `runId` 隔离落 `/tmp/opencode/pcc-ux-qa/<runId>/l2/` |
| 本机运行态配置与外部调用方迁移（L3 T06 阶段专属） | 本机 PCC 数据面 `127.0.0.1:3460`、6 大 CLI 配置与 4 个 Pi 关联调用方、`~/.paseo/config.json`、`~/.zshrc`、`~/.zprofile` | L3 运行态迁移与回滚验收：受控 Shell 校验 + 带 Bearer Token `curl` `/v1/models` & `/v1/chat/completions` + `pcc.providers.test_group(probe)` + `test_account(GLM-5.4)` + `zsh -n`/AST 校验 | **全真实依赖**（真实 `~/.config/magpie/` 入 Vault、真实 `127.0.0.1:3460` 网关、真实上游双成员探测与唯一 `manifest.json` 受限备份） | 验证本机 `zcode` + `normal`（含第 2 成员 `GLM-5.4`）/`simple`（`GLM-5.3-Flash`）迁移后实际带鉴权可路由、全调用方非破坏性有效配置、零明文泄露及停驻/重载热缓存一致回滚；**严禁在 T06 前执行** | `/tmp/pcc-overhaul-backup-<runId>/`（`0700` 备份 + `manifest.json`）与 `/tmp/opencode/pcc-ux-qa/<runId>/l3/` |

> 说明：L1 单测与 `tsc` 通过不替代 L2 真浏览器 E2E；L2 沙箱 E2E 通过不替代 L3 T06 本机迁移实测。前端改动严禁以 `agent-browser` / DevTools 手工点击或编译代替 Playwright E2E。

```mermaid
flowchart TB
    subgraph L1["L1 单元与集成层 (Node.js + tsx --test)"]
        U1["core/diff & toml-redactor & adapters 单测"] --> SB["sandbox.ts 内存宿主 + 临时根"]
        U2["providers/gateway & QuickImportService & hooks 单测"] --> MK["mock-upstream.ts 本地回环桩"]
        U3["OAuth 轮询 & McpTab 并发状态机假时钟单测"] --> CLK["node:test mock.timers"]
    end
    subgraph L2["L2 真浏览器 E2E 层 (Playwright + Chrome 1280×800 & 390×844)"]
        PW["pcc.e2e.mjs + http-audit.mjs"] --> PD["隔离 Paseo Daemon (SANDBOX_HOME)"]
        PD --> MK2["本地回环 MCP/LLM/OAuth 桩"]
        PW --> SHOT["实景前后对比截图 + 几何零重叠/零泄露报告"]
    end
    subgraph L3["L3 本机运行态迁移验收 (仅 T06 授权阶段)"]
        BK["先锁唯一 manifest.json + 0700 备份"] --> MIG["zcode 入 Vault + normal/simple 建组 + 清理清单"]
        MIG --> GW["带 Bearer Token 实测 3460 + 双成员探测 + 外部调用方凭证"]
        MIG -.->|异常| RB["停驻热缓存 -> manifest 恢复 -> 重载服务 -> 核验"]
    end
    L1 -->|"Gate: 全部 TDD 转绿"| L2
    L2 -->|"Gate: 双视口 E2E + CR 通过"| L3
```

### 1.2 需求、风险与用例追溯（双向完整覆盖）

| REQ / AC | IMP / RISK | CONTRACT / DEC（`03 v1.3`） | 服务入口 | TC 清单及优先级依据 | DATA / MOCK / 真实依赖 | 遗漏或裁剪理由 / 责任人 |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-PCCUX-pcc-001` / `AC-001` | `IMP-001` / `RISK-004` | `DEC-001`, `DEC-005` / `CONTRACT-007` | FE `ControlCenterScreen` | `TC-PCCUX-pcc-009`（P1：顶栏精简、统一刷新重读全资源+护草稿+`refreshOpId`、跨 Tab 修改回读、诊断抽屉、双视口） | `DATA-004` / 隔离 Daemon 真实渲染 | 无遗漏 / `[qa]` |
| `REQ-PCCUX-pcc-002` / `AC-002` | `IMP-001` / `RISK-004` | `DEC-001` / `CONTRACT-007` | FE 5-Tab 壳层 & `TakeoverTab` | `TC-PCCUX-pcc-009`（P1：5-Tab 独立渲染与全部 5 个深链 `providers`/`takeover`/`mcp`/`skills`/`hooks` 兼容） | `DATA-004` / 隔离 Daemon 真实渲染 | 无遗漏 / `[qa]` |
| `REQ-PCCUX-pcc-003` / `AC-003` | `IMP-001` / `RISK-005` | `DEC-001`, `DEC-005` | FE `ProvidersTab` | `TC-PCCUX-pcc-009`（P1：3 分段胶囊、账号新增/编辑弹窗表单 0 占位） | `DATA-004` / 隔离 Daemon 真实渲染 | 无遗漏 / `[qa]` |
| `REQ-PCCUX-pcc-004` / `AC-004` | `IMP-002` / `RISK-001` | `DEC-002` / `CONTRACT-001`, `002` | `providers/rpc.ts` & FE `ProvidersTab` | `TC-PCCUX-pcc-001`（P0 后端锁内校验/并发/旧编辑/`disabled`/试跑两层 `ok`）、`TC-PCCUX-pcc-010`（P1 前端） | `DATA-001`, `DATA-002` / `MOCK-001` | 无遗漏 / `[qa]` |
| `REQ-PCCUX-pcc-005` / `AC-005` | `IMP-002` / `RISK-002` | `DEC-002` / `CONTRACT-003` | `router/gateway.ts` | `TC-PCCUX-pcc-002`（P0：精确优先、单层 `pcc/` 剥离、禁用组同名冲突、Gemini `%2F`、四协议、`disabled` 过滤） | `DATA-001`, `DATA-002` / `MOCK-001` | 无遗漏 / `[qa]` |
| `REQ-PCCUX-pcc-006` / `AC-006` | `IMP-003` / `RISK-003` | `CONTRACT-004` | `imports/`（`pcc.import.*`）& `QuickImportModal` | `TC-PCCUX-pcc-003`（P0 零泄露/漂移/依赖/补偿/幂等）、`TC-PCCUX-pcc-010`（P1 UI） | `DATA-003` / `MOCK-002`（`PathResolver` 沙箱） | 无遗漏 / `[qa]` |
| `REQ-PCCUX-pcc-007` / `AC-007` | `IMP-004` / `RISK-006`, `007` | `DEC-003` / `CONTRACT-005`, `006` | `core/diff.ts`, `toml-redactor.ts`, `hooks/rpc.ts` | `TC-PCCUX-pcc-004`, `005`, `007`（P0：有界 LCS、TOML 边界反例与降级、Hooks 共用计划与零写盘） | `DATA-005`, `DATA-006` / 纯函数与内存宿主 | 无遗漏 / `[qa]` |
| `REQ-PCCUX-pcc-008` / `AC-008` | `IMP-004` / `RISK-006` | `DEC-005` / `CONTRACT-005` | FE `TakeoverModal` & `HooksTab` | `TC-PCCUX-pcc-011`, `012`（P1：三视图、双栏行号红绿 Diff、旧服务端降级、折叠） | `DATA-004`, `DATA-005` / 隔离 Daemon | 无遗漏 / `[qa]` |
| `REQ-PCCUX-pcc-009` / `AC-009` | `IMP-004` / `RISK-006` | `CONTRACT-005` | `takeover-tx.ts` & `TakeoverModal` | `TC-PCCUX-pcc-011`（P0：`PREVIEW_STALE` 含目录漂移与全产物零写入、弹窗内重预览闭环） | `DATA-004` / `sandbox.ts` + 真改沙箱文件 | 无遗漏 / `[qa]` |
| `REQ-PCCUX-pcc-010` / `AC-010` | `IMP-005` / `RISK-008` | `DEC-004` | `adapters/claude.ts` | `TC-PCCUX-pcc-006`（P1：`modelPicker` 与 capabilities 清理、维度独立、公开入口） | `DATA-005` / `sandbox.ts` | 无遗漏 / `[qa]` |
| `REQ-PCCUX-pcc-011` / `AC-011` | `IMP-005` / `RISK-008` | `DEC-004` | `adapters/pi.ts` | `TC-PCCUX-pcc-006`（P0：自定义保留、无目录空模型、`pcc.models` 网关路由命中、公开入口） | `DATA-005` / `sandbox.ts` | 无遗漏 / `[qa]` |
| `REQ-PCCUX-pcc-012` / `AC-012` | `IMP-005` / `RISK-008` | `DEC-004` | `adapters/opencode.ts` | `TC-PCCUX-pcc-006`（P1：清理 `magpie`、保留自定义模型与自定义 agent、维度独立） | `DATA-005` / `sandbox.ts` | 无遗漏 / `[qa]` |
| `REQ-PCCUX-pcc-013` / `AC-013` | `IMP-003`, `005` / `RISK-008` | `03 §7.3` | 本机运行态（T06 专属） | `TC-PCCUX-pcc-013`（P0：`manifest.json`、停驻/重载热缓存回滚、双成员与带鉴权实测、调用方凭证） | `DATA-007` / 全真实依赖 + 临时根注入演练 | 编码前禁测，仅 T06 执行 / `[qa]` |
| `REQ-PCCUX-pcc-014` / `AC-014` | `IMP-006` / `RISK-005` | `DEC-005` | FE `ConfirmModal` 全站入口 | `TC-PCCUX-pcc-010`, `012`（P1：4 类破坏性删除均测“取消零写入 + 确认真实 RPC 回读”） | `DATA-004` / 隔离 Daemon | 无遗漏 / `[qa]` |
| `REQ-PCCUX-pcc-015` / `AC-015` | `IMP-006` / `RISK-005` | `DEC-005` | FE `ProvidersTab` OAuth 分段 | `TC-PCCUX-pcc-008`（P1 假时钟全终态/慢响应/替换会话）、`TC-PCCUX-pcc-012`（E2E 本地 OAuth 桩聚焦） | `DATA-004` / `MOCK-003`（假时钟 + 本地回环桩） | 无遗漏 / `[qa]` |
| `REQ-PCCUX-pcc-016` / `AC-016` | `IMP-006` / `RISK-005` | `DEC-005` / `CONTRACT-008` | `mcp/rpc.ts` & FE `McpTab` | `TC-PCCUX-pcc-012`（P1：现有并发状态机单测 + `toolNames` 勾选/手输持久化回读 + 缓存缺失降级） | `DATA-004` / `MOCK-004` + 并发状态机单测 | 无遗漏 / `[qa]` |
| `REQ-PCCUX-pcc-017` / `AC-017` | `IMP-006` | `DEC-005` | FE `SkillsTab` | `TC-PCCUX-pcc-012`（P1：搜索、状态筛选、5-CLI 折叠） | `DATA-004` / 沙箱 Skill 文件 | 无遗漏 / `[qa]` |
| `REQ-PCCUX-pcc-018` / `AC-018` | `IMP-004`, `006` / `RISK-009` | `CONTRACT-006`, `DEC-005` | `hooks/rpc.ts` & FE `HooksTab` | `TC-PCCUX-pcc-007`（P0 后端三入口共用/夹带保护/漂移/零写盘）、`TC-PCCUX-pcc-012`（P1 表单+预览+清空确认） | `DATA-004`, `DATA-006` / 沙箱 Hooks 文件 | 无遗漏 / `[qa]` |
| `REQ-PCCUX-pcc-019` / `AC-019` | `IMP-006` | `DEC-005` | FE `tokens.ts` & 全 5 Tab | `TC-PCCUX-pcc-009`, `012`（P2：中文徽标、双视口零溢出/零重叠、对比方案 A 实景截图） | `DATA-004` / Chrome 双视口 + 浅深主题 | 无遗漏 / `[qa]` |
| `REQ-PCCUX-pcc-020` / `AC-020` | `IMP-007` | 全局工程红线 | 全仓 `git diff` | CR 只读门禁核查（逐行中文注释、最小改动、复用既有组件） | N/A（静态代码评审门禁，非运行时 TC） | 由独立 `[cr]` 核验 / `[cr]` |

---

## 2. 环境、版本与可复跑执行设计

| ENV ID / 服务 | actual worktree / 需求分支 | 计划环境、入口与访问前提 | 部署版本/包/build/前端资产指纹取证方法 | 客户端/浏览器/时区/依赖版本 | 授权范围与隔离限制 |
| --- | --- | --- | --- | --- | --- |
| `ENV-PCCUX-L1` / `paseo-control-center` 单元集成 | `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul` / `feat/pcc-ux-overhaul-and-routing` | Node.js `in-process` 内存宿主 + `os.tmpdir()` 临时沙箱根；若 worktree 缺 `node_modules`，按 `MEMORY.md` 使用 `NODE_PATH` 或临时只读软链借用主仓 `/Users/didi/paseo-plugins/paseo-control-center/node_modules`（跑完即删软链） | `git rev-parse --short HEAD` + `npm run typecheck` | Node.js `>=22`、`tsx ^4.21.0`、`smol-toml ^1.3.4`、`zod ^4.4.3`、`Asia/Shanghai` | 仅可写 `os.tmpdir()/pcc-test-<runId>`，严禁写入真实 `~/.paseo`、`~/.claude`、`~/.pi`、`~/.codex`、`~/.config` |
| `ENV-PCCUX-L2` / `paseo-control-center` 真浏览器 E2E | `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul` / `feat/pcc-ux-overhaul-and-routing` | 隔离 Paseo Daemon（`PASEO_HOME=/tmp/pcc-e2e-<runId>/home/.paseo`、随机空闲回环端口）+ 真实 Chrome 连接 `https://app.paseo.sh` | `git rev-parse --short HEAD` + `paseo-plugin.json` 版本 + Chrome UA 与 Playwright 版本 | Playwright (`/opt/homebrew/lib/node_modules/playwright`) + Google Chrome + `CHROME_USER_DATA_DIR` 隔离配置 | `ISOLATED_ENV` 白名单环境，注入 `PCC_E2E_HOST_SENTINEL` 验证不继承宿主环境；严禁污染日常 Chrome 与宿主机目录 |
| `ENV-PCCUX-L3` / 本机 T06 运行态迁移 | `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul` + 本机运行态 | 本机 Paseo `127.0.0.1:3460` + `03 v1.3 §7.3` 清单内本机配置文件（**仅 T06 阶段授权执行**） | `git rev-parse --short HEAD` + `paseo plugin ls` + `/tmp/pcc-overhaul-backup-<runId>/manifest.json` | 本机 `zsh`、`node`、`python3`、`curl`、`paseo` CLI | 仅允许修改 `03 §7.3` 显式授权的 7 类目标；写入前必须先在共享写冻结/停驻窗口锁定唯一 `manifest.json` 与 `0700`/`0600` 备份；严禁打印或保留超期明文凭据 |

### 2.1 Runner 方案字段

| 字段 | L1（单元与集成 Runner） | L2（真浏览器 E2E Runner） | L3（T06 运行态迁移核验 Runner） |
| --- | --- | --- | --- |
| runner 脚本 / 工作目录 | `paseo-control-center/package.json` (`scripts.test`) / `.../pcc-ux-overhaul/paseo-control-center` | `paseo-control-center/tests/e2e/pcc.e2e.mjs`（含 `provider-quick-setup.e2e.mjs`） / `.../pcc-ux-overhaul/paseo-control-center` | T06 受控核验脚本（临时落 `/tmp/opencode/pcc-ux-qa/<runId>/l3/verify-t06.sh`） / 本机受权目录 |
| 预检命令与判定 | `git rev-parse --show-toplevel && npm run typecheck`；`tsc --noEmit` 退出码非 0 即停止 | 校验 Chrome 与 Playwright 路径存在、隔离 `SANDBOX_ROOT` 可写、宿主只读哨兵基线 SHA-256 采集成功 | 确认 L1/L2 全绿；确认目录权限（`0700`/`0600`）、无 `PARSE_ERROR`、在共享写冻结/停驻窗口完成同代际原子取像并锁定唯一 `/tmp/pcc-overhaul-backup-<runId>/manifest.json`（含成对 `sha256Before`），任一失败即刻零修改中止 |
| seed 命令及输入 | `tests/core/helpers/sandbox.ts`（`createControlCenterSandbox`）按每用例唯一 `runId` 构造隔离目录与 `FrozenClock` | `pcc.e2e.mjs` 内按 `RUN_ID = Date.now()` 构造 `SANDBOX_HOME`、Vault 哨兵、沙箱 Magpie 目录（与 `DATA-003` 同构）、M1/M2 上游桩、本地回环 OAuth 桩与 CC Switch SQLite 源 | 正式迁移前先执行 `L3-DryRun`（临时沙箱根失败注入全链路回滚演练）；正式 T06 阶段通过 `pcc.import.preview`/`apply` 仅从 `PathResolver.magpieDir()` 导入选定 `on === true` `zcode` 静态 Key 并建 `normal`/`simple` 组 |
| stub 安装/验证命令 | `tests/providers/fixtures/mock-upstream.ts`（随机回环端口 `127.0.0.1:0`）+ `mock.timers` | `startProviderDiscoveryMockServer()` + 本地 MCP HTTP 上游桩 + 本地回环 OAuth 桩；端口由 `net.createServer` 动态分配并校验可用；导入后试跑仅走零网络 `dry_run` 或受控测试传输接缝（保持 L2 零公网） | N/A（L3 全部使用真实 `127.0.0.1:3460` 与真实本机配置；`L3-DryRun` 演练与 `L3-LiveRollback` 实际回滚分开记证） |
| 用例执行命令 | `npm test`（定向调试：`node --import tsx --test tests/providers/gateway.test.ts` 等） | `PASEO_E2E_ARTIFACTS_DIR=/tmp/opencode/pcc-ux-qa/<runId>/l2 node tests/e2e/pcc.e2e.mjs --isolated` | 携带网关 Bearer Token：`curl -sS -H "Authorization: Bearer <token>" http://127.0.0.1:3460/v1/models` & `POST /v1/chat/completions`（`normal`/`simple`）、`test_group(probe)`、`test_account(GLM-5.4)`、7 类目标逐项凭证校验与 `zsh -n` |
| 超时/并发/重试策略 | `--test-concurrency=1`，单文件超 `<= 45s`；不自动重跑掩盖失败 | 单步定位器超时 `10s`、整套 E2E 超 `180s`；禁用任意 `sleep`，仅用 `waitForResponse` / DOM 状态断言 | 单次探测 `<= 15s`，遇 `429`/`504` 至多重试 1 次；**连败 2 次或任一非重试性失败即熔断中止并触发停驻回滚** |
| cleanup 与恢复命令 | `finally` 块关闭 HTTP 桩、释放 `WritableRootGuard`、删除 `os.tmpdir()/pcc-test-*` | `finally` 块 `browser.close()`、杀停隔离 Daemon、校验端口释放与宿主只读基线 SHA-256 一致、删 `SANDBOX_ROOT` | 失败即：**停驻/冻结插件写入** → 核验前像权限/哈希 → 按 `manifest.json` 执行可重入幂等恢复（半途失败保持停驻并支持按同 `manifest` 重入直至全恢复）→ **重载插件/重启 daemon** → 核验文件哈希/`providers.list` + **Vault 引用解析 + `127.0.0.1:3460` Bearer 鉴权（401/200）与预期路由** 后才解除停驻；T06 验收签字后 24 小时内由用户确认或立即执行 `rm -rf /tmp/pcc-overhaul-backup-<runId>/` 销毁全部受限前像 |
| 输出 / 退出码 | 标准 TAP 输出，日志落 `/tmp/opencode/pcc-ux-qa/<runId>/l1/test.log`，`EXIT=0` 为通过 | `/tmp/opencode/pcc-ux-qa/<runId>/l2/e2e-summary.json` + 前后对比 `.png` + `http-audit` 结果，`EXIT=0` | `/tmp/opencode/pcc-ux-qa/<runId>/l3/t06-verify.json`（仅记录脱敏摘要、指纹、状态码与退出码，零明文） |
| 复跑判定 | 每次生成新 `runId` 隔离目录与证据子目录；同 `FrozenClock` 与 `seed` 产出确定性一致结果 | 每次独立 `RUN_ID`、`CHROME_USER_DATA_DIR` 与证据子目录，不覆盖历史报告 | 幂等核验：重复校验 `group/normal`、`group/simple` 不重复建组、不覆写备份目录 |

---

## 3. DATA：数据构造、隔离与精确清理

### 3.1 数据集矩阵

| DATA ID | 用途 / AC 或 RISK | 构造来源与方法 | 必须精确定义的特征值 | 归属服务 / 租户 / 读写边界 | TC / 清理方式 |
| --- | --- | --- | --- | --- | --- |
| `DATA-PCCUX-001` | 路由组正常/冷却/禁用/幽灵/重名并发数据（`AC-004`, `005` / `RISK-001`, `002`） | `sandbox.ts` 工厂 + `pcc.providers.*` RPC 写入隔离 `config.json`/`secrets.json` | ① 正例主夹具：账号 `acc_active`（`active`，含声明模型 `pcc/custom-model` 与 `conflict-alias`）、`acc_cooldown`（`cooldownUntil = now + 60_000`，不声明 `pcc/group/normal`）、`acc_expired`（`auth_expired`）、`acc_nokey`（无凭据）、`acc_missing`（不存在）；路由组：`group/normal`（enabled）、`group/off`（`disabled: true`，与 `conflict-alias` 同名场景）；② 独立 503 反例夹具（`DATA-PCCUX-001B`）：独立沙箱实例，由 `acc_cooldown` 声明精确模型 `"pcc/group/normal"` 且存在启用组 `"group/normal"` | `paseo-control-center` / 沙箱 `runId` / 仅写 `SANDBOX_ROOT` | `TC-001`, `TC-002` / `finally` 删沙箱目录 |
| `DATA-PCCUX-002` | 历史无 `disabled` 字段与遗留空组兼容数据（`AC-004` / `IMP-002`） | 直接向隔离 `config.json` 写入旧版 Schema JSON | ① 省略 `disabled`：`{ groupId: "legacy-g1", name: "Legacy Group", modelAlias: "group/legacy", members: [{ accountId: "acc_active", upstreamModel: "k3.1-pro" }] }`；② 历史删账号遗留空组：`{ groupId: "legacy-empty", name: "Empty Legacy", modelAlias: "group/empty", disabled: false, members: [] }` | `paseo-control-center` / 沙箱 `runId` / 仅写隔离 `config.json` | `TC-001`, `TC-002` / 随沙箱销毁 |
| `DATA-PCCUX-003` | Magpie 导入、物理路径边界、`on` 三态与零明文哨兵数据集（`AC-006` / `RISK-003`） | 在沙箱 `PathResolver.magpieDir()` 构造 `providers.json`、`plugin-providers.json`、`logins.json` | 含 `groups.normal`/`simple`、`plugin:zcode` 多条显式静态 Key（`on: true, order: 5` 与 `on: true, order: 2` 哨兵 `sk-qa-magpie-zcode-pro-<runId>`/`max`）、`on: false` 项、缺失 `on` 项、`hidden: true` 项、`off: true` 项、重复 `loginId` 项、占位符 Key、未知 OAuth token 结构、非法非 HTTPS 端点项、符号链接逃逸到 `realpath(magpieDir)` 之外的源文件、可注入文件系统钩子（预检后/`open(O_RDONLY \| O_NOFOLLOW)`+`fstat()` 前将 `logins.json` 替换为指向沙箱外哨兵的符号链接/硬替换文件）、可注入三文件漂移、Vault 删除补偿失败及未知损坏格式夹具 | `imports` 模块 / 沙箱 `runId` / 只读源目录，写入隔离 Vault | `TC-003` / 校验非 Vault 零命中后销毁 |
| `DATA-PCCUX-004` | L2 E2E 全站 UI 隔离数据集（`AC-001`..`003`, `008`, `009`, `014`..`019`） | `pcc.e2e.mjs` `RUN_ID` 初始化沙箱 `HOME`、Vault 哨兵、6 CLI 目标配置、**与 `DATA-003` 同构的沙箱 Magpie 种子**、2 个 MCP 上游（M1/M2）、2 个 Skill、用户 Hook 组与 `herdr` 受保护组 | 含 `LEGACY_CODEX_INLINE_SECRET`、TOML 注释与 inline table `{ Authorization = "Bearer ...", Accept = "application/json" }`、外部改写文件锚点触发 `PREVIEW_STALE`、本地回环 OAuth 桩凭证 | `paseo-control-center` / `RUN_ID` / 严格隔离 `SANDBOX_ROOT` | `TC-009`..`012` / `finally` 销毁并核对宿主 SHA-256 |
| `DATA-PCCUX-005` | LCS Diff、原生 TOML 反例与 3 适配器前置配置（`AC-007`, `010`..`012` / `RISK-006`..`008`） | 确定性文本夹具与 `sandbox.ts` | ① 合法单行 TOML（含 `# 注释`、`env_key`、白名单头 `Content-Type`/`Accept` 与非白名单自定义头 `X-Custom = "custom-hdr-secret"`、inline table `Authorization`）；② TOML 反例集（转义/续行、多行字符串 `"""`、`redactor.ts` 可识别敏感键/容器数组 `api_key = [\n "sk-arr-1",\n "sk-arr-2"\n]` 及 `[env]` 敏感数组、非字符串敏感值 `api_token = 987654`、未登记短值 `tk+9=a` 放 `before` `[env] MY_API_TOKEN` 与可区分编码变体 `dGsrOT1h`/`tk%2B9%3Da` 放 `after` `http_headers.X-Custom`/`api_key` 及额外一份放入普通字段 `note = "prefix-dGsrOT1h-suffix"`、坏 TOML 含 `sk-bad-toml-secret`）；③ 固定 5,000 行确定样本生成器（`250_000 ± 100` bytes、5 处局部改动集中于第 500–1500 行区间确保裁剪窗口 `<= 4000×4000` + 10 处敏感键）与 `m*n === 16_000_000`（`4000×4000`）及 `m*n > 16_000_000`（`4001×4001`）超界矩阵，外加 `empty`/`safe_summary` 外层 DTO 夹具；④ Claude/Pi/OpenCode 含自定义模型与自定义 agent 夹具 | `server/core/` / 内存与沙箱目录 / 仅写沙箱 | `TC-004`, `005`, `006` / 随沙箱销毁 |
| `DATA-PCCUX-006` | Hooks 编辑预览、混存与受保护组数据（`AC-007`, `018` / `RISK-009`） | 隔离 `cli-hooks` 配置目录 | 用户组 `user-custom-hooks`（含 `matcher`/`env`/未知字段 `customMeta: "keep"` 及同文件混存外部条目）、受保护组 `herdr`、`external-unknown` 与 Pi 目标文件；共享物理文件 `~/.claude/settings.json`（含符号链接别名） | `hooks` 模块 / 沙箱 `runId` / 仅写沙箱 | `TC-007` / 随沙箱销毁 |
| `DATA-PCCUX-007` | T06 本机运行态唯一 `manifest.json` 备份与迁移数据集（`AC-013` / `RISK-008`） | **仅在 T06 阶段**在共享写冻结/停驻窗口内读取真实 `PathResolver.magpieDir()` 与 `03 §7.3` 7 类本机配置，同代际原子取像建 `/tmp/pcc-overhaul-backup-<runId>/`（`0700`）与唯一 `manifest.json`（`0600`） | `manifest.json` 登记全部目标 `path`、`existed`、`mode`（`0600`）、`sha256Before`（含 `config.json`/`secrets.json` 成对代际哈希）、`backupFile`、`migrationStep`、`restoreMethod`（`0` 明文）；整个备份目录（含 `secrets.json.preimage` **及原本带凭据的 CLI 配置文件前像如 `~/.pi/agent/models.json`、`~/.zshrc`、`~/.zprofile`**）统一 `0700`/`0600`、`<= 24h` 保留、T06 验收签字后 24 小时内由用户确认或立即执行 `rm -rf` 销毁 | 本机授权配置 / 本机用户态 / 受控迁移与停驻回滚 | `TC-013` / 失败按 `manifest` 可重入停驻回滚；签字后销毁全部受限前像 |

### 3.2 每个 DATA 的构造契约

| 字段 | `DATA-PCCUX-001`..`006`（L1/L2 隔离沙箱） | `DATA-PCCUX-007`（L3 T06 本机迁移专属） |
| --- | --- | --- |
| DATA ID / 版本 / 关联 TC | `DATA-PCCUX-001`..`006` / `v1.3` / `TC-001`..`012` | `DATA-PCCUX-007` / `v1.3` / `TC-013` |
| runId / namespace / tenant | `runId = <epoch>-<pid>-<seq>`；独立目录 `/tmp/pcc-test-<runId>` 或 `/tmp/pcc-e2e-<runId>`；单租户本地隔离 | `runId = t06-<YYYYMMDD-HHmmss>`；备份根目录 `/tmp/pcc-overhaul-backup-<runId>/`（`chmod 0700`，内文件 `chmod 0600`） |
| seed / 固定时钟 / 时区 | `FrozenClock("2026-12-02T10:00:00.000Z")`，时区 `Asia/Shanghai`；OAuth 轮询注入与 `mock.timers` 同源的 `clock` | 真实系统时钟（`Asia/Shanghai`） |
| 历史语义 / 边界与权限 | 涵盖省略 `disabled`、历史遗留空组、`api_key_required`、不存在 `accountId`、`herdr`/Pi 硬锁、5,000 行与 `4000×4000` 边界 Diff 矩阵、TOML 边界反例 | 涵盖 `03 §7.3` 7 类目标、共享写冻结窗口同代际取像、`ConfigStore`/`SecretsVault` 内存热缓存同步与全部受限前像边界 |
| 前置依赖与只读基线 | 采集宿主机只读基线目录（`~/.paseo`, `~/.claude`, `~/.codex`, `~/.pi`, `~/.config/opencode`, `~/.config/magpie`）SHA-256 列表，断言全流程零变动 | 前置核查 `127.0.0.1:3460` 可用、目录/文件权限合规、无 `PARSE_ERROR`；`~/.config/magpie/` 只读不改 |
| seed 脚本 / 入口与命令 | `tests/core/helpers/sandbox.ts` (`createControlCenterSandbox`) 与 `tests/e2e/pcc.e2e.mjs` | T06 阶段按 `03 §7.3` 在共享停驻窗口同代际取像并锁定唯一 `manifest.json` 后执行受控迁移 |
| 幂等 seed 行为 | 每个 `runId` 独占新目录，不复用、不覆盖宿主机或他人的目录 | 备份目录名含唯一时间戳且存在即中止（`mkdir` 非 `-p` 防覆盖已有备份） |
| 创建 ID 清单 | 沙箱 `accountIds`、`groupIds`、`snapshotIds`、`mockPort` 均记录于运行期内存与 `e2e-summary.json` | 唯一 `manifest.json` 记录全部原文件路径、存在性、权限、原 SHA-256、`restoreMethod` 与 Snapshot ID |
| 清理顺序及命令 | 1. 停止测试 `mock-upstream` 与浏览器 `context`；2. 停隔离 Paseo Daemon；3. 校验端口释放与宿主只读基线；4. `fs.rm(sandboxRoot, { recursive: true, force: true })` | 回滚时：1. **停驻/冻结插件写入**；2. 核验前像权限/哈希；3. `tx_restore` 走 `cliRestore`、`manifest_file_restore` 走原子恢复/`rm -f`（半途失败保持停驻并可按同 `manifest` 重入）；4. **重载插件/重启 daemon** 同步热缓存；5. 解除停驻前实测文件/Vault 解析/`3460` Bearer 鉴权路由；T06 签字后 24 小时内由用户确认或立即执行 `rm -rf` 销毁全部受限备份前像 |
| 失败 / 中断恢复 | 清理置于 `try { ... } finally { ... }` 中，即使断言失败亦必执行；残留进程按保存的 PID 精确 `SIGTERM` | 任一写入/校验失败（含 `429`/`504` 重试 1 次后连败 2 次）立即熔断停止并执行全量停驻→可重入恢复→重载→数据面验证回滚 |
| 恢复校验 | 确认 `sandboxRoot` 不存在、监听端口返回 `ECONNREFUSED`、宿主基线 SHA-256 100% 一致 | 确认还原后全部文件存在性、`mode`（`0700`/`0600`）与 `sha256Before` 一致、新建文件已删除、`pcc.providers.list` 读回一致、**Vault 引用解析成功、`127.0.0.1:3460` Bearer 401/200 鉴权与预期路由命中**、`zsh -n` 通过 |
| 脱敏与保留 | 所有哨兵密钥均通过 `Redactor` 脱敏，普通日志与报告严格零明文（允许受控 `0600` 快照前像 blob，不进入普通产物） | 整个 `/tmp/pcc-overhaul-backup-<runId>/`（含 `secrets.json.preimage` **及原本带凭据的 CLI 文件前像**）统一 `0700`/`0600` 受限留存，并在 T06 验收签字后 24 小时内销毁；`manifest.json`、日志、预览、Diff 与普通核验报告严格 100% 零明文 |

---

## 4. MOCK：优先复用接缝，区分源码与运行时影响

严禁在生产源码中暗加 `isTest` 分支、测试开关或硬编码桩路由。全部 Mock 仅通过既有可注入接缝（`ProvidersModuleOptions`、`PathResolver` DI、`http.createServer` 本地回环上游、`node:test` `mock.timers`）挂载。

### 4.1 推荐顺序与适用边界

| 顺位 / 方案 | 先决条件、版本与协议 | TLS / DNS / 客户端 / 运行时影响 | 可测 / 不可测 | 命中验证 | 恢复与桩版本 |
| --- | --- | --- | --- | --- | --- |
| 1 隔离进程内本地 HTTP 上游桩（`mock-upstream.ts` / `provider-quick-setup.e2e.mjs`） | 协议为 HTTP/1.1 JSON / SSE，地址配置为 `http://127.0.0.1:<ephemeralPort>`（生产 `zcode` 目标白名单仍锁定两公网 HTTPS，不放宽回环 URL） | 走真实 Node `fetch`/网关 `gateway.ts` 完整 HTTP 栈或受控 `ProvidersModuleOptions` 测试传输接缝，不涉及公网 DNS 与真实 TLS 证书链 | 可测四协议分发、精确匹配与单层 `pcc/` 剥离、Gemini `%2F`、`test_group` 探测、超时、HTTP 401/500/504、`zcode` 目标路径/鉴权头/模型（经受控测试传输接缝）与 `http-audit`；**L2 导入后仅走零网络 `dry_run` 或受控测试传输接缝**，不代表公网 `open.bigmodel.cn` 连通性 | `requests[]` 精确校验 `method`、`url`/`pathname`、`headers`（含 `x-api-key`）、`body.model` 与命中次数 | `finally` 调用 `server.close()` 并校验端口释放；版本随 `mock-upstream.ts` |
| 2 沙箱 `PathResolver` + `createMemoryPluginServer`（`sandbox.ts`） | 实现 `PluginServerContext` 契约与独立 `os.tmpdir()` 根目录 | 运行在单进程内存 RPC 通道，绕过 Paseo Daemon IPC 与 Electron/Web 渲染层 | 可测 Zod Schema、并发幽灵成员拦截、`QuickImportService` 三文件漂移/补偿、有界 LCS、TOML 边界脱敏、适配器公开入口、Hooks 共用锁；**不能替代前端 UI 与 Daemon 热重载** | `invokeRpc` 返回值、`WritableRootGuard` 写事件审计、磁盘文件内容与哈希断言 | 测试结束自动释放内存对象并 `fs.rm` 沙箱目录 |
| 3 `node:test` `mock.timers` 假时钟 | 仅用于 L1 测试 OAuth 2s 间隔 / 90s 绝对截止、单在途、全终态与卸载清理 | 替换测试进程内 `setInterval`/`setTimeout` 调度，不改变生产打包代码 | 可精确测单在途、45 次上限停止、全终态（含 `expired`）停止、慢回包越界零污染、新会话替换；**不能替代真实浏览器网络延迟** | `pollCalls.length` 与状态快照精确计数 | `afterEach` 调 `mock.timers.reset()` |
| 4 本地可注入回环 OAuth 桩 & 实文件触发 `PREVIEW_STALE` | L2 E2E 启动本地回环 OAuth 桩（不依赖公网与日常 Chrome）；`PREVIEW_STALE` 由测试直接改写沙箱目标文件触发 | 真实触发服务端 `cliTakeover` 互斥锁内 `expectedFiles` + `planFingerprint` 校验及前端 OAuth 聚焦状态更新 | 真实证明前后端 `PREVIEW_STALE` 重预览闭环与 OAuth 聚焦，零公网依赖、零日常 Chrome 依赖 | 拦截 `/pcc.cli.takeover` 返回 `PREVIEW_STALE` 后重预览；观测 OAuth 回环请求与分段聚焦 | 随沙箱销毁 |

### 4.2 故障分类与断言

| 故障类型 | 构造前提与注入位置 | 应观察的证据 | 与其他故障的区别 / 不能推出 |
| --- | --- | --- | --- |
| 连接失败 | `test_group` (`probe`) 指向已关闭的回环端口（`listen` 后立即 `close`） | 外层 `ok === true`，`probe.ok === false`，`statusCode` 为 `undefined`，`message` 含脱敏连接拒绝摘要 | 不等于读取超时或 HTTP 504；不可推断账号状态被改变 |
| 读取超时 | 上游桩 `hang_before_headers`（延迟 > `probeTimeoutMs`） | 外层 `ok === true`，`probe.ok === false` 与超时提示；`cooldownUntil`、`consecutiveFailures` 未被修改 | 不等于服务端返回 HTTP 504；不能推断远端未收到请求 |
| HTTP 504 / 401 / 500 | 上游桩显式返回 `status: 504` / `401` / `500` 及含敏感串 JSON 错误体 | 外层 `ok === true`，`probe.ok === false`，`probe.statusCode === 504`（或 `401`/`500`），`message` 经 `Redactor` 脱敏 | HTTP 504 是明确 HTTP 响应，不等同客户端读超时 |
| 业务拒绝 | ① `upsert_group` 传不存在 `accountId` / 无 Key / 空成员 / 重名；② `hooks.preview_cli_group` 或写入口传 `herdr`/Pi/夹带保护项；③ `cliTakeover` 文件或目录漂移；④ `import.apply` 三文件漂移/缺依赖 | ① `INVALID_MEMBER_ACCOUNT` / `API_KEY_REQUIRED` / `EMPTY_GROUP_MEMBERS` / `DUPLICATE_ROUTING_GROUP`；② `PROTECTED_HOOK_LOCKED`；③ `PREVIEW_STALE`；④ `SOURCE_DRIFT` / 依赖缺失 | 全部业务拒绝必须保持**目标/临时/快照/journal/config/Vault 零写入**与**零状态/事件污染** |

### 4.3 每个 MOCK 的桩契约

| 字段 | `MOCK-PCCUX-001`（`mock-upstream.ts` 网关与探测桩） | `MOCK-PCCUX-002`（沙箱 Magpie 配置目录桩） | `MOCK-PCCUX-003`（OAuth 轮询状态、假时钟与 L2 回环桩） | `MOCK-PCCUX-004`（本地 MCP HTTP 上游桩 M1/M2） |
| --- | --- | --- | --- | --- |
| `MOCK ID / 路径` | `MOCK-PCCUX-001` / `tests/providers/fixtures/mock-upstream.ts` | `MOCK-PCCUX-002` / `tests/core/helpers/sandbox.ts`（`PathResolver`） | `MOCK-PCCUX-003` / L1 `mock.timers` + 同源 `clock` + L2 `ProvidersModuleOptions` 本地回环 OAuth 桩 | `MOCK-PCCUX-004` / `tests/e2e/pcc.e2e.mjs`（M1/M2） |
| 关联 TC / CONTRACT | `TC-001`, `TC-002`, `TC-003` / `CONTRACT-002`, `003`, `004` | `TC-003`, `TC-010` / `CONTRACT-004` | `TC-008`, `TC-012` / `DEC-005` | `TC-012` / `CONTRACT-008`, `REQ-016` |
| 挂载方式与隔离 | `http.createServer` 绑定 `127.0.0.1:0`，`runId` 隔离账号端点；`TC-003` 经 `ProvidersModuleOptions` 测试传输接缝拦截发网并验实际目的地 | `PathResolver.magpieDir = () => sandboxMagpieDir`（无客户端 `sourceDir` 参数，校验 `lstat`+`realpath`） | L1 注入同源 `clock: { now, setTimeout, clearTimeout }`（`mock.timers` 驱动）与 `pollFn`；L2 通过 `ProvidersModuleOptions` 注入本地回环 OAuth 服务端点 `http://127.0.0.1:<port>` | `StreamableHTTPServerTransport` 绑定随机回环端口 |
| 精确匹配与响应 | 匹配 4 协议端点（含 Gemini 单次解码模型路径）、`Authorization`/`x-api-key` 头与真实请求 URL；同时用于 `TC-003` 断言零向非法/公网目标发网 | 提供 `providers.json`、`plugin-providers.json`、`logins.json`（含 `zcode` `on` 三态、多静态 Key 排序、重复 `loginId`、符号链接逃逸、坏目标及漂移钩子） | 返回 `local`/`paste` 模式、`pending`、全终态（`completed`/`failed`/`cancelled`/`expired`）、永不返回 pending promise 及可控慢延迟 | 暴露已发现工具列表（如 `echo_tool`, `sum_tool`, `danger_tool`）并更新 `configRevision` 缓存 |
| 命中验证与恢复 | 断言 `requests.length`、目标 URL、路径、鉴权头与 `requestedModel`（`0` 命中用于拒绝/跳过/公网隔离断言）；`finally` 关闭 | 断言仅读取物理边界内沙箱路径、漂移检测与 Vault 补偿；`finally` 删沙箱 | 断言独立 90s 截止、`<= 45` 次、全终态即停、替换慢回包零污染、卸载增量 `0`；L2 断言回环 OAuth 命中 `>= 1` 且公网 `0`；`mock.timers.reset()` | 断言 `pcc.mcp.list.toolNames`、`set_tool_policy` 持久回读与缺失降级；`finally` 关闭 |
| 限制与真实补测 | 不能证明真实 `open.bigmodel.cn` 可用性；由 `TC-013`（T06）补测 | 不能证明真实 `~/.config/magpie` 线上变更（已在 `EVID-003` 核对基线） | 不依赖公网登录与日常 Chrome；真实凭据验证留 T06 | 不替代真实外部远程 MCP 服务 |

---

## 5. TC：详细用例设计

### 5.1 用例索引

| TC ID | 归属服务 / 自身入口 | 场景与优先级依据 | AC / RISK / CONTRACT / DEC | DATA / MOCK 或真实依赖 | 完整用例位置 / 计划 EVID 槽位 |
| --- | --- | --- | --- | --- | --- |
| `TC-PCCUX-pcc-001` | L1 `providers/rpc.ts` | `disabled` 默认/旧编辑保留/显式恢复/重启回读、并发删账号防幽灵、空组边界、重名零写零事件与 `test_group` 两层 `ok`/零发网（P0） | `AC-004` / `RISK-001` / `CONTRACT-001`, `002`, `DEC-002` | `DATA-001`, `DATA-002` / `MOCK-001` | §5.2 / `EVID-PCCUX-001` |
| `TC-PCCUX-pcc-002` | L1 `router/gateway.ts` | 精确优先、单层 `pcc/` 剥离、禁用组同名声明模型不阻断、Gemini 单次 `%2F` 编码生成路径、四协议分发与 0 磁盘 I/O（P0） | `AC-005` / `RISK-002` / `CONTRACT-003` | `DATA-001`, `DATA-002` / `MOCK-001` | §5.2 / `EVID-PCCUX-002` |
| `TC-PCCUX-pcc-003` | L1 `imports/` (`pcc.import.preview`/`apply`) | `PathResolver` 绑定、静态 `zcode` 导入与筛除原因、三文件漂移 `SOURCE_DRIFT`/`PREVIEW_NOT_FOUND`/`PREVIEW_EXPIRED`、依赖校验、Vault 失败补偿、幂等重试与零向非法目标发网（P0） | `AC-006` / `RISK-003` / `CONTRACT-004` | `DATA-003` / `MOCK-001`, `002` | §5.2 / `EVID-PCCUX-003` |
| `TC-PCCUX-pcc-004` | L1 `server/core/diff.ts` | 唯一有界 LCS：5,000 行端到端脱敏+Diff `<=100ms`、>4000×4000 触发 `truncated: true` 降级、外层 DTO 校验与单字符前缀 hunk 解析夹具（P0） | `AC-007` / `RISK-007` / `CONTRACT-005`, `DEC-003` | `DATA-005` / 纯函数 | §5.2 / `EVID-PCCUX-004` |
| `TC-PCCUX-pcc-005` | L1 `server/core/toml-redactor.ts` | 原生 TOML 白名单头保留与自定义头保守脱敏、转义/续行/多行/内联表/非字符串/短值编码变体、坏 TOML 不回落 KV、Diff/全文/`summaryItems`/错误零明文（P0） | `AC-007` / `RISK-006` / `CONTRACT-005` | `DATA-005` / 纯函数 + `Redactor` | §5.2 / `EVID-PCCUX-005` |
| `TC-PCCUX-pcc-006` | L1 `server/core/adapters/` & `takeover-tx.ts` | 经公开 `previewTakeover`/`takeover`/`restore` 复跑：无目录/停用组、保留自定义模型与自定义 agent、维度严格独立、`pcc.models` 网关真实路由命中（P0/P1） | `AC-010`..`012` / `RISK-008` / `DEC-004` | `DATA-005` / `sandbox.ts` + `gateway` | §5.2 / `EVID-PCCUX-006` |
| `TC-PCCUX-pcc-007` | L1 `hooks/rpc.ts` & `cli-hooks.ts` | `herdr`/`external-unknown`/Pi 硬锁、夹带保护项拦截、双既有写入口兼容、混存条目字节保留、`expectedFileSha256` 漂移拒绝与全预览/拒绝分支零写盘（P0） | `AC-007`, `018` / `RISK-009` / `CONTRACT-006` | `DATA-006` / `sandbox.ts` | §5.2 / `EVID-PCCUX-007` |
| `TC-PCCUX-pcc-008` | L1 前端状态 & 定时器 | OAuth（`local`/`paste`）：单在途、2s/90s 截止、全终态（含 `expired`）停止、新会话替换旧会话、慢回包越界零污染与卸载清理（P1） | `AC-015` / `RISK-005` / `DEC-005` | `MOCK-003`（`mock.timers`） | §5.2 / `EVID-PCCUX-008` |
| `TC-PCCUX-pcc-009` | L2 FE 壳层 `ControlCenterScreen` | 双视口 5-Tab 方案 A、顶栏唯一刷新重读各资源+护草稿+防旧回包、全部 5 个深链、账号编辑、`RISK-004` 跨 Tab 修改回读与弹窗 0 占位（P1） | `AC-001`..`003`, `019` / `RISK-004` / `DEC-001`, `CONTRACT-007` | `DATA-004` / 隔离 Daemon + Chrome | §5.2 / `EVID-PCCUX-009` |
| `TC-PCCUX-pcc-010` | L2 FE `ProvidersTab` & `ConfirmModal` | 路由组创建/编辑/重排/停用/试跑/Magpie 导入、删除账号（列受影响组）与删路由组“取消零写入 + 确认后真实 RPC 回读”（P1） | `AC-004`, `006`, `014` / `RISK-001`, `003` / `CONTRACT-001`, `002`, `004` | `DATA-004` / 隔离 Daemon + Chrome | §5.2 / `EVID-PCCUX-010` |
| `TC-PCCUX-pcc-011` | L1+L2 `TakeoverTx` & `TakeoverModal` | L1 `PREVIEW_STALE`（含仅目录变化）对目标/快照/journal/config/Vault 零新增写；L2 三视图、双栏 Diff、旧服务端降级、重预览新锚点/序号闭环与还原（P0） | `AC-008`, `009` / `RISK-006` / `CONTRACT-005` | `DATA-004` / `sandbox.ts` + Chrome | §5.2 / `EVID-PCCUX-011` |
| `TC-PCCUX-pcc-012` | L1+L2 `McpTab`/`SkillsTab`/`HooksTab`/OAuth/对比图 | `AC-016` 并发状态机单测 + `toolNames` 勾选/手输持久化回读；Skills 折叠筛选；Hooks 表单/预览/清空确认取消；本地 OAuth 桩聚焦；4 类删确认闭环；方案 A 对比图实拍（P1/P2） | `AC-014`..`019` / `RISK-005`, `009` / `DEC-005`, `CONTRACT-006`, `008` | `DATA-004` / `MOCK-003`, `004` + Chrome | §5.2 / `EVID-PCCUX-012` |
| `TC-PCCUX-pcc-013` | L3 本机运行态（仅 T06） | 唯一 `manifest.json`、临时根失败注入全链路、停驻/重载热缓存一致回滚、`0600` Vault 前像销毁、`test_group` (`simple`) + `test_account` (`normal` 第 2 成员 `GLM-5.4`)、带 Bearer 网关实测与外部调用方凭证（P0） | `AC-013` / `RISK-008` / `03 §7.3` | `DATA-007` / 全真实本机依赖 | §5.2 / `EVID-PCCUX-013` |

### 5.2 完整用例卡

#### `TC-PCCUX-pcc-001`：路由组 `disabled` 写读契约、并发幽灵成员拦截与 `test_group` 试跑

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-PCCUX-pcc-001` / `v1.3` / `disabled` 默认/旧编辑保留/显式恢复/重启回读、独立重名/别名冲突、显式屏障双序并发 `delete_account`、`test_group` 共用候选与单次探测 |
| 归属服务 / actual worktree | `paseo-control-center` (`server/modules/providers/rpc.ts`) / `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul` |
| 入口 / 测试层级 / 网络模式 | RPC `pcc.providers.upsert_group`、`list`、`delete_account`、`save_account`、`test_group` / L1 单元集成 / 本地回环桩 (`MOCK-001`) |
| 优先级及依据 | `P0`（阻塞 `RISK-PCCUX-pcc-001` 并发幽灵写入、停用误复活与试跑契约） |
| AC / RISK / CONTRACT / DEC | `AC-PCCUX-pcc-004` / `RISK-PCCUX-pcc-001` / `CONTRACT-PCCUX-pcc-001`, `002`, `DEC-002` |
| 环境与前置状态 | `ENV-PCCUX-L1`；隔离 `sandbox.ts` 内存宿主上下文已启动 |
| 时钟 / seed / 并发条件 | `FrozenClock("2026-12-02T10:00:00.000Z")`；使用显式屏障（`deferred promise / barrier`）精确控制 `delete_account`/`save_account` 与 `upsert_group` 的两种相反交错顺序 |
| DATA 构造 | `DATA-PCCUX-001`（`acc_active`, `acc_active_2`, `acc_cooldown`, `acc_expired`, `acc_nokey`, `acc_missing`）+ `DATA-PCCUX-002`（`legacy-g1` 省略 `disabled`、`legacy-empty` 空组） |
| MOCK 桩 | `MOCK-PCCUX-001`（正常回环端口、挂起超时端口、HTTP 504 端口、已关闭端口） |
| 精确请求或操作 | 1. 新建组省略 `disabled` → 断言 `disabled === false`；置 `disabled: true` 后以旧客户端载荷（**省略 `disabled` 仅改 `name`**）调用 `upsert_group` → 断言仍保持 `disabled === true`；再显式传 `disabled: false` → 恢复启用；重建 `ConfigStore` 模拟重启回读一致；<br/>2. 对 `legacy-empty` 调用 `list` 断言只读可读、可编辑补齐成员或删除；新建传 `members: []` 调用 `upsert_group`；<br/>3. **独立冲突用例**：(a) `upsert_group` 传 `acc_missing`；(b) 传 `acc_nokey`；(c) **仅 `name` 重复**（不同 `modelAlias`）；(d) **仅 `modelAlias` 重复**（不同 `name`）；<br/>4. **显式屏障并发双序交错**：通过 `deferred promise` 屏障分别控制：<br/>   - **交错 A（删先于写）**：`delete_account(acc_temp)` 先获取 `AccountCommitMutex` 并清 Vault 后，在 `store.mutate` 前触发 `upsert_group({ members: [{ accountId: acc_temp, ... }] })`，验证 `upsert_group` 阻塞于同一互斥锁并在 `store.mutate` 内读取最新态拒绝；<br/>   - **交错 B（写先于删）**：`upsert_group` 先拿到锁落盘后放行 `delete_account(acc_temp)`（或 `save_account` 删凭据），验证 `delete_account` 同步清理成员不留幽灵；<br/>5. **共用候选与单次探测**：分别对不存在组、`g_off`、`g_empty`、`g_no_cand`、`g_mix`（`[acc_cooldown, acc_expired, acc_active]`）、**同顺序双可用成员 `g_two_active`（`[acc_active, acc_active_2]`）** 及 **首成员失败 `g_first_fail`（`acc_active` 返 504/拒连、`acc_active_2` 正常）** 调用 `test_group({ mode: "dry_run" })` 与 `mode: "probe"`。 |
| 执行命令与步骤 | `node --import tsx --test tests/providers/gateway.test.ts` |
| 预期响应 | 1. 新建默认 `false`、旧编辑省略保 `true`、显式 `false` 恢复、重启回读一致；2. 新建空组返回 `{ ok: false, code: "EMPTY_GROUP_MEMBERS" }`，历史空组只读可读可修复；3. 幽灵/无凭据/**仅重名**/**仅别名重复**分别精确返回 `INVALID_MEMBER_ACCOUNT` / `API_KEY_REQUIRED` / **`DUPLICATE_ROUTING_GROUP`** / **`GROUP_ALIAS_CONFLICT`**；4. 交错 A 拒绝重插已删账号并返回 `INVALID_MEMBER_ACCOUNT`；交错 B 最终组内无幽灵残留；5. `test_group`：不存在组返 `{ ok: false, code: "GROUP_NOT_FOUND" }`；`g_off`/`g_empty`/`g_no_cand` 返外层 `ok: true` + `statusReason` + `probe: undefined`；`g_two_active` `probe` **必选第 1 位 `acc_active`**（非尾项 `acc_active_2`），断言 `probe.attemptedAccountId === acc_active`、`probe.upstreamModel` 与 `MOCK-001` 请求数 `=== 1`；`g_first_fail` `probe` 仅测 `acc_active` 返回 `probe.ok === false`（**不串联探测 `acc_active_2`**，`MOCK-001` 对 `acc_active_2` 命中数为 `0`，总请求数 `=== 1`）。 |
| 预期数据 / 副作用 / 负断言 | 全部单独拒绝分支后 `config.json` SHA-256 **零变更**且 `providers_changed` 事件数为 `0`；**并发交错 A 断言拒绝分支的零写/零事件时，显式扣除并发 `delete_account` 本身的合法删号副作用**（`upsert_group` 不新增组、不重插幽灵、不发建组/改组事件）；`dry_run` 与无候选组 `MOCK-001` 请求数为 **`0`**；`probe`（含首成员失败）后账号 `disabled`/`state`/`cooldownUntil`/`consecutiveFailures` **均不变** |
| 故障与恢复断言 | 超时/504/连接拒绝不写入配置、不推进账号冷却或错误计数 |
| 清理与恢复 | `finally` 关闭 `mock-upstream` 并删除临时沙箱目录 |
| 清理失败 / 中断处置 | 记录残留沙箱路径并由下次清理钩子删除 |
| 证据计划 / EVID ID | `paseo-control-center/tests/providers/gateway.test.ts`（输出落 `/tmp/opencode/pcc-ux-qa/<runId>/l1/`）；`EVID-PCCUX-001`（未执行） |
| 判定标准 / 结论边界 | 全部正反例、并发隔离、两层 `ok` 与零事件/零发网断言通过；`probe` 不代表公网真实密钥 |

#### `TC-PCCUX-pcc-002`：网关 `gateway.ts` 精确匹配优先、单层 `pcc/`、禁用组冲突与 Gemini `%2F`

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-PCCUX-pcc-002` / `v1.3` / 精确标识优先、原名不可用 503 不剥 `pcc/`（独立反例夹具）、单层 `pcc/` 剥离、禁用组同名冲突、Gemini 单次 `%2F` 与四协议分发 |
| 归属服务 / actual worktree | `paseo-control-center` (`server/modules/providers/router/gateway.ts`) / `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul` |
| 入口 / 测试层级 / 网络模式 | HTTP `GET /v1/models`、`GET /v1beta/models`、`POST /v1/chat/completions`、`/v1/responses`、`/v1/messages`、`POST /v1beta/models/<encoded>:generateContent` / L1 单元集成 / 本地回环桩 (`MOCK-001`) |
| 优先级及依据 | `P0`（阻塞跨工具 `pcc/group/normal` 直连、四协议路由与 404/503 分界，`RISK-PCCUX-pcc-002`） |
| AC / RISK / CONTRACT / DEC | `AC-PCCUX-pcc-005` / `RISK-PCCUX-pcc-002` / `CONTRACT-PCCUX-pcc-003` |
| 环境与前置状态 | `ENV-PCCUX-L1`；网关监听回环随机端口，Bearer Token 已注入 |
| 时钟 / seed / 并发条件 | `FrozenClock("2026-12-02T10:00:00.000Z")` |
| DATA 构造 | ① **正例主夹具 `DATA-PCCUX-001` + `DATA-PCCUX-002`**：`group/normal` 成员 `acc_active` 模型 `k3.1-pro:max`；`acc_active` 另声明精确模型 `pcc/custom-model` 与 `conflict-alias`；`group/off` `disabled: true` 别名亦为 `conflict-alias`；`group/legacy`（该夹具中 `acc_cooldown` **不声明** `"pcc/group/normal"`，保证前缀剥离 200 正例纯净）；<br/>② **独立 503 反例夹具 `DATA-PCCUX-001B`**：独立沙箱实例，由冷却中账号 `acc_cooldown` 声明精确模型 `"pcc/group/normal"` 且同时存在启用组 `"group/normal"`（不与正例前缀剥离夹具混在同一数据集）。 |
| MOCK 桩 | `MOCK-PCCUX-001`（校验上游收到的请求路径与 `model` 字段） |
| 精确请求或操作 | 1. **在正例主夹具中**：`GET /v1/models` 与 `GET /v1beta/models`；<br/>2. **四协议分发（正例主夹具）**：分别向 `/v1/chat/completions`、`/v1/responses`、`/v1/messages` 请求 `model: "pcc/group/normal"` 与 `"group/normal"`；<br/>3. **Gemini 单次 URL 编码生成路径（正例主夹具）**：`POST /v1beta/models/group%2Fnormal:generateContent`、`POST /v1beta/models/pcc%2Fgroup%2Fnormal:generateContent` 与 `POST /v1beta/models/pcc%2Fgroup%2Foff:generateContent`；<br/>4. **原名优先、停用冲突与 404 分界（正例主夹具）**：请求 `"pcc/custom-model"`（保护已有 `pcc/` 声明模型不被误剥）；请求 `"conflict-alias"`（`group/off` 停用但账号声明同名模型）；请求 `"pcc/group/off"`、`"pcc/"` 及空候选组 `g_no_cand`；<br/>5. **原名冷却声明 503 独立反例（独立夹具 `DATA-PCCUX-001B`）**：在启用组 `"group/normal"` 存在且 `acc_cooldown` 声明精确模型 `"pcc/group/normal"` 的独立夹具中，请求 `"pcc/group/normal"`。 |
| 执行命令与步骤 | `node --import tsx --test tests/providers/gateway.test.ts` |
| 预期响应 | 1. 正例主夹具 `/v1/models` 与 `/v1beta/models` 含 `group/normal`、`group/legacy`、`pcc/custom-model`、`conflict-alias`，**不含** `group/off`；2. 四协议请求 `"pcc/group/normal"`（经单层剥离）与 `"group/normal"` 均 HTTP 200 且上游收到 `k3.1-pro:max`（未误剥 `:max`）；3. Gemini `group%2Fnormal:generateContent` 与 `pcc%2Fgroup%2Fnormal:generateContent` 均 HTTP 200 命中 `group/normal`，`pcc%2Fgroup%2Foff:generateContent` 返 404；4. `"pcc/custom-model"` 精确命中账号声明模型（200）；`"conflict-alias"` 因 `group/off` 停用跳过而正常命中账号声明模型（200，不阻断）；`"pcc/group/off"` 与 `"pcc/"` 返 HTTP 404；空候选组 `g_no_cand` 返 HTTP 503；5. **独立反例夹具 `DATA-PCCUX-001B` 中**，当 `acc_cooldown` 声明 `"pcc/group/normal"` 且全不可用时，请求 `"pcc/group/normal"` 直接返回 HTTP `503 ALL_CANDIDATES_UNAVAILABLE`，绝不剥离 `pcc/` 改投 `"group/normal"`。 |
| 预期数据 / 副作用 / 负断言 | **不衍生任何未声明的 `accountId/model` 路由**（仅匹配既有精确 ID）；`resolveCandidates` 阶段 `fs` 读取计数为 `0`；`group/off`、`g_no_cand` 与原名命中全不可用 503 反例触发上游请求数为 `0` |
| 故障与恢复断言 | 上游桩 0 命中 `group/off` 与空候选组 |
| 清理与恢复 | `finally` 关闭网关与上游桩并删沙箱 |
| 清理失败 / 中断处置 | 同 `TC-PCCUX-pcc-001` |
| 证据计划 / EVID ID | `paseo-control-center/tests/providers/gateway.test.ts`；`EVID-PCCUX-002`（未执行） |
| 判定标准 / 结论边界 | 四协议、Gemini 单次 `%2F`、原名优先、停用冲突与 0 磁盘 I/O 全部精确通过 |

#### `TC-PCCUX-pcc-003`：Magpie 统一导入（`pcc.import.preview`/`apply`）、零明文、漂移与事务补偿

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-PCCUX-pcc-003` / `v1.3` / `QuickImportService`（`pcc.import.preview`/`apply`）同句柄物理绑定（防校验后替换）、`on` 三态/排序/冲突、批级 `UNKNOWN_ITEM_ID`、Vault 补偿成功/失败重试收敛与受控传输接缝验证 |
| 归属服务 / actual worktree | `paseo-control-center` (`server/modules/imports/{service,provider-readers}.ts`) / `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul` |
| 入口 / 测试层级 / 网络模式 | 唯一入口 RPC `pcc.import.preview` & `pcc.import.apply`（无 `sourceDir` 参数，单测注入 `PathResolver.magpieDir()`） / L1 单元集成 / `MOCK-001`（受控传输接缝） + `MOCK-002`（无公网） |
| 优先级及依据 | `P0`（安全红线：防明文泄露、符号链接逃逸、未启用凭据入库、错发网与半残凭据，`RISK-PCCUX-pcc-003`） |
| AC / RISK / CONTRACT / DEC | `AC-PCCUX-pcc-006` / `RISK-PCCUX-pcc-003` / `CONTRACT-004` |
| 环境与前置状态 | `ENV-PCCUX-L1`；`PathResolver.magpieDir` 注入沙箱目录 |
| 时钟 / seed / 并发条件 | `FrozenClock`（配合前进 6 分钟测过期） |
| DATA 构造 | `DATA-PCCUX-003`（含 `zcode` `on: true` 多静态 Key 排序、`on: false`、缺 `on`、`hidden`/`off`、重复 `loginId`、符号链接逃逸、非法非 HTTPS 端点、坏格式与三文件漂移能力） |
| MOCK 桩 | `MOCK-PCCUX-002` + `MOCK-PCCUX-001`（经 `ProvidersModuleOptions` 测试传输接缝拦截并记录发往上游的完整目的地/路径/鉴权头/模型） |
| 精确请求或操作 | 1. **物理路径边界与校验后替换（TOCTOU）确定性反例**：① 请求前将 `providers.json` / `plugin-providers.json` / `logins.json` 之一替换为指向 `realpath(magpieDir)` 之外的符号链接，调 `pcc.import.preview({})` 与 `apply`；② **同句柄绑定确定性反例**：利用可注入文件系统钩子，在预检（`lstat`/`realpath`）完成后、`open(O_RDONLY \| O_NOFOLLOW)` + `fstat()` `(dev, ino)` 绑定同句柄读取前（或路径重解析间），将 `logins.json` 替换为指向沙箱外哨兵文件的符号链接或硬替换文件；③ 验证传 `sourceDir` 被 Schema 拒绝；<br/>2. **`on` 三态、排序与 `DUPLICATE_LOGIN_ID`**：对含 `on: true`（`order: 5` 与 `order: 2`）、`on: false`、缺失 `on`、`hidden`/`off`、占位/未知 OAuth 与重复 `loginId` 的目录调 `preview`，扫描响应/日志/事件哨兵明文/编码变体；<br/>3. **分离的错误矩阵**：(a) 缺 `previewToken`（或空 `itemIds`）；(b) 非空未知/LRU 淘汰 `previewToken`；(c) 超过 5 分钟 TTL 过期 `previewToken`；(d) 未知或篡改 `itemId`；(e) 三文件各自真实内容漂移后 `apply`；(f) 仅选 `routing_group` 缺依赖账号；(g) 已存在同名冲突；(h) 非法非 HTTPS 目标与未知损坏文件；<br/>4. **Vault 写入失败、Config 提交失败两条补偿分支与重试收敛、幂等**：<br/>   - (0) 注入 Vault 写入失败；<br/>   - **(a) Config 提交失败且 Vault 补偿成功**：注入 `store.mutate` 失败，Vault 删除补偿正常执行；<br/>   - **(b) Config 提交失败且 Vault 补偿失败及其重试收敛**：注入 `store.mutate` 失败同时注入 Vault 删除补偿失败，核对首次返回与持久化状态；随后解除故障，分别验证两条重试收敛场景：(i) 重新 `preview` + `apply` 选中同项；(ii) 重新 `preview` + `apply` 取消选中该项（或触发孤立键清理）；<br/>   - (c) 正常勾选 `zcode`（`on: true`）与 `normal`/`simple` 执行 `apply` 后再以同选区重复 `apply`；<br/>5. **完整元组与受控接缝目的地验证**：对已导入 `zcode` 账号在受控 `ProvidersModuleOptions` 测试传输接缝下触发试跑（且测试同 Key 跨目标重配触发 `hasTargetChanged` 拒绝）。 |
| 执行命令与步骤 | `node --import tsx --test tests/integration/quick-import.test.ts` |
| 预期响应 | 1. 符号链接逃逸与**校验后替换（TOCTOU）确定性反例**均精确返回 `INVALID_SOURCE_PATH`，且**沙箱外哨兵文件内容零读取、零进入内存/返回值/日志**（`open(O_RDONLY \| O_NOFOLLOW)` + `fstat()` `(dev, ino)` 一致性拦截生效）；2. 仅 `on === true` 静态 Key 按 `order` 升序 + `loginId` 字典序入选为 `magpie-login:zcode:<loginId>`；`on: false` 与缺失 `on` 均跳过并报 `skipCode: "SKIP_DISABLED_OR_UNENABLED"`；重复 `loginId` 报 `skipCode: "DUPLICATE_LOGIN_ID"`；预览项按 `03 v1.3` 返回 `secretStatus: "present" \| "missing"`、`dependencyIds`（**严格无 `maskedSecret`**），哨兵命中为 `0`；3. 缺 `previewToken` 返 Zod `VALIDATION_ERROR`；未知/淘汰 token 返 `PREVIEW_NOT_FOUND`；TTL 过期返 `PREVIEW_EXPIRED`；**未知/篡改 `itemId` 断言批级响应 `{ ok: false, code: "UNKNOWN_ITEM_ID", invalidItemIds: [...] }` 且零写 Vault/Config**；三文件漂移返 `SOURCE_DRIFT`；缺依赖返 `outcome: "failed", code: "DEPENDENCY_MISSING"`；冲突返 `outcome: "conflict", code: "CONFLICT_SKIPPED"`；4. Vault 写入失败清理自身 ref 记 `VAULT_WRITE_FAILED` 并级联 `DEPENDENCY_MISSING`；**Config 提交失败两条独立断言**：<br/>   - **(a) Vault 补偿成功**：返回 `{ ok: false, code: "APPLY_WRITE_FAILED", rollbackWarnings: [] }`，`config.json` 未变且 `secrets.json` 零残留本批新增凭据；<br/>   - **(b) Vault 补偿失败及其重试收敛**：首次返回 `{ ok: false, code: "APPLY_WRITE_FAILED", rollbackWarnings: ["vault_cleanup_failed:provider:<accountId>"] }` 且 `config.json` 未变；解除故障后：(i) 重新 `preview` + `apply` 选中同项 → 复用确定性键覆写并绑定新账号，`config.json` 与 `secrets.json` 1:1 一致、零重复/零孤立键；(ii) 重新 `preview` + `apply` 取消选中该项（或触发孤立键清理）→ 残留未引用键被清理，`secrets.json` 零未引用孤立凭据；<br/>   - (c) 正常重复 `apply` 幂等返 `outcome: "existing"`；5. 锁定 `{ protocol: "anthropic_messages", pathMode: "base-relative", credentialMode: "protocol-default", trustedHttpsBaseUrl, models }`；受控传输接缝捕获实际请求 URL 为 `https://open.bigmodel.cn/api/anthropic/v1/messages`（不重复 `/v1`）、鉴权头为 `x-api-key`、模型匹配选定项，且公网实际发包数为 `0`。 |
| 预期数据 / 副作用 / 负断言 | 整个用例期间向公网与非法目标发出的网络请求数为 **`0`**；沙箱外哨兵读取字节数为 **`0`**；`config.json`/日志/预览/返回值中 `0` 明文哨兵且无 `maskedSecret` |
| 故障与恢复断言 | 漂移/过期/依赖缺失/配置失败（Vault 补偿成功）后 `config.json` 与 `secrets.json` 零残留半残数据；Vault 补偿失败首次保留可控 `rollbackWarnings` 后，经重试收敛场景 (i)/(ii) 达到 `config.json` 与 `secrets.json` 1:1 一致、零未引用孤立凭据 |
| 清理与恢复 | `finally` 删除沙箱目录 |
| 清理失败 / 中断处置 | 同 `TC-PCCUX-pcc-001` |
| 证据计划 / EVID ID | `paseo-control-center/tests/integration/quick-import.test.ts`；`EVID-PCCUX-003`（未执行） |
| 判定标准 / 结论边界 | 错误码分离、三文件漂移、零向非法目标发网、Vault 补偿与幂等重试全绿 |

#### `TC-PCCUX-pcc-004`：`server/core/diff.ts` 唯一有界 LCS 算法、5,000 行计时与超界降级

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-PCCUX-pcc-004` / `v1.3` / 唯一有界 LCS：固定 5,000 行（改动区间控制在矩阵上限内）端到端计时、`m*n === 4000×4000` 边界与 `4001×4001` 超界降级、完整外层 `PreviewFileDiff` DTO 校验与 `empty`（省略全文）/`safe_summary` 夹具 |
| 归属服务 / actual worktree | `paseo-control-center` (`server/core/diff.ts`, `adapters/types.ts`) / `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul` |
| 入口 / 测试层级 / 网络模式 | 纯函数单测 / L1 单元测试 / 无网络 |
| 优先级及依据 | `P0`（解决原下标对齐偏移与无界大文件卡顿，`RISK-PCCUX-pcc-007`） |
| AC / RISK / CONTRACT / DEC | `AC-PCCUX-pcc-007` / `RISK-PCCUX-pcc-007` / `CONTRACT-005`, `DEC-003` |
| 环境与前置状态 | `ENV-PCCUX-L1`（Darwin arm64, Node.js `>=22`） |
| 时钟 / seed / 并发条件 | 使用 `performance.now()` 采样**端到端（原生脱敏 + Diff）**耗时：预热 1 次消除 JIT 冷启动后连续采样 5 轮，校验 **P95 与最大值均 `<= 100 ms`** |
| DATA 构造 | `DATA-PCCUX-005`：① 100 行 JSON 第 10 行插 3 行、第 80 行删 2 行；② 空文件创建/删除及 `before === after` 相同文本；③ **固定 5,000 行确定样本生成器**（精确 `250_000 ± 100` bytes、精确改动 5 行集中在第 500–1500 行区间，如首改行 500、末改行 1500，确保前后缀剥离后裁剪窗口 `<= 4000×4000` 不触发降级 + 10 处敏感键）；④ **`m * n === 4000 * 4000`（`16_000_000`）边界矩阵**（剥离前后缀后精确 4,000 行改写为 4,000 行）；⑤ **`m * n > 4000 * 4000`（独立 `4001 * 4001` 超界降级用例）**；⑥ 安全摘要（`diffMode: "safe_summary"`）夹具。 |
| MOCK 桩 | N/A（纯函数） |
| 精确请求或操作 | 1. 对场景①②④⑤调用 `buildUnifiedDiff(before, after, { contextLines: 3 })`，对场景③执行**端到端「原生脱敏 + `buildUnifiedDiff`」**并按 5 轮规则计时，同时记录场景⑤单次耗时验证事件循环有界；<br/>2. **完整外层 DTO 校验**：基于场景①②⑤⑥分别构造包含完整外层文件元数据（`path`, `existed`, `willCreate`, `redactedDiff`, `diffMode`, `hasChanges`, `hunks` 等）的真实 `PreviewFileDiff` 对象，再调用 `PreviewFileDiffSchema.safeParse(dto)`（禁对裸 `buildUnifiedDiff` 返回值直接 `safeParse`）；<br/>3. **三类分类解析夹具**：(a) 标准变更（`diffMode: "unified"`）校验 `redactedDiff` 严格单字符前缀 `' '`/`'+'`/`'-'` 与 `hunks` 双栏 `oldLine`/`newLine`；(b) 空/无变更（`diffMode: "empty"`）；(c) 安全摘要（`diffMode: "safe_summary"`）。 |
| 执行命令与步骤 | `node --import tsx --test tests/core/core.test.ts` |
| 预期响应 | 1. 场景①：2 个独立 `@@` hunk，前后 3 行上下文，第 11–79 行零假性 diff，`addedLines === 3`、`removedLines === 2`、`truncated === false`、`diffMode === "unified"`、`hasChanges === true`；2. 场景②（空/无变更）：`diffMode === "empty"`、`hasChanges === false`、`hunks` 为 `[]`、`redactedDiff === "(无文本变化)"`、**`beforeRedacted === undefined && afterRedacted === undefined`**，新旧 UI 展示「无实质内容变更」且**不走标准 hunk 解析**；3. 场景③：**5,000 行端到端 5 轮 P95 与最大值均 `<= 100 ms`，且 `diffMode === "unified"`、`truncated === false`**（未误降级）；4. 场景④（`m*n === 4000*4000`）：**不降级**，`truncated === false`、`diffMode === "unified"`；5. 场景⑤（独立 `4001*4001` 超界矩阵）：不抛 OOM、单次调用有界耗时 `<= 50 ms`（不阻塞事件循环），显式返回 `truncated: true`、`diffMode === "safe_summary"` 与受控摘要头 `[差异矩阵超界，已降级为受控摘要]`；6. 场景⑥（`safe_summary`）：省略 `hunks`/`beforeRedacted`/`afterRedacted`/`summaryItems` 路径，**不输出原文且不走 hunk 解析**；7. 上述全部完整 `PreviewFileDiff` 外层 DTO 均通过 `PreviewFileDiffSchema.safeParse`。 |
| 预期数据 / 副作用 / 负断言 | 无文件 I/O，无 `NaN` 或负行号，超界时不伪造全量逐行 hunk |
| 故障与恢复断言 | 超界矩阵安全降级为 `truncated: true` 受控摘要 |
| 清理与恢复 | 纯内存无需清理 |
| 清理失败 / 中断处置 | N/A |
| 证据计划 / EVID ID | `paseo-control-center/tests/core/core.test.ts`；`EVID-PCCUX-004`（未执行） |
| 判定标准 / 结论边界 | 全部 4 场景、`truncated` 标记、5,000 行端到端 `<= 100ms` 与 DTO/hunk 夹具全绿 |

#### `TC-PCCUX-pcc-005`：`server/core/toml-redactor.ts` 原生 TOML 安全边界与反例矩阵

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-PCCUX-pcc-005` / `v1.3` / 原生 TOML 保格式脱敏（白名单头保留/自定义头保守脱敏）、双侧敏感收集与编码变体（含普通值/错误文本）、任一侧不安全全省略与禁回落 KV |
| 归属服务 / actual worktree | `paseo-control-center` (`server/core/toml-redactor.ts`, `adapters/types.ts`) / `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul` |
| 入口 / 测试层级 / 网络模式 | 纯函数单测 / L1 单元测试 / 无网络 |
| 优先级及依据 | `P0`（安全红线：防止转义/多行/自定义头/坏 TOML 泄露原文，`RISK-PCCUX-pcc-006`） |
| AC / RISK / CONTRACT / DEC | `AC-PCCUX-pcc-007` / `RISK-PCCUX-pcc-006` / `CONTRACT-PCCUX-pcc-005` |
| 环境与前置状态 | `ENV-PCCUX-L1` |
| 时钟 / seed / 并发条件 | 确定性输入 |
| DATA 构造 | `DATA-PCCUX-005`：① 合法单行 TOML（含 `# 顶部注释`、`env_key = "OPENAI_API_KEY"`、inline table `http_headers = { Authorization = "Bearer tok-qa-inline-secret", Content-Type = "application/json", X-Custom = "custom-hdr-secret" }`、`[model_providers.pcc]`）；② 转义与续行（`api_key = "sk-esc-\"val\""` / 续行）；③ 多行字符串（`"""..."""` / `'''...'''` 含敏感串）；④ **`redactor.ts` 可识别敏感键/容器数组**（`api_key = [\n "sk-arr-1",\n "sk-arr-2"\n]` 及 `[env]` 敏感数组，**明确不用 `redactor.ts` 不匹配的普通 `keys = [...]`**）；⑤ 非字符串敏感值（`api_token = 987654`、`secret_flag = true`）；⑥ **双侧短值与可区分编码变体**：`before` 侧 `[env]` 敏感字段 `MY_API_TOKEN = "tk+9=a"`（`<8` 字符未登记短值），`after` 侧 `http_headers = { X-Custom = "dGsrOT1h" }`（Base64 变体）、`api_key = "tk%2B9%3Da"`（URL 编码变体），**并额外在非敏感普通值或错误文本（如 `note = "prefix-dGsrOT1h-suffix"`）中放置一份短值编码变体**，以独立证明双侧共享 `Redactor` 收集在普通字段同样生效；⑦ 无效 TOML 语法文本（含 `sk-bad-toml-secret` 与 `key = val` 诱发 KV 样式），并测试**仅单侧不安全**（`before` 合法 + `after` 含多行敏感值/坏语法）场景。 |
| MOCK 桩 | N/A（注入独立共享 `Redactor` 实例） |
| 精确请求或操作 | 对上述 ①–⑦（含仅单侧不安全场景）分别调用原生 TOML 脱敏与结构化预览生成函数（`before`/`after` 两侧共享收集敏感值入同一 `Redactor`），**逐输出面**检查返回对象：`redactedDiff`、`beforeRedacted`、`afterRedacted`、`summaryItems`（含 `path`/`beforePreview`/`afterPreview`）及错误响应。 |
| 执行命令与步骤 | `node --import tsx --test tests/core/core.test.ts` |
| 预期响应 | 1. 场景①：`format === "toml"`，`diffMode === "unified"`，`afterRedacted` 非 JSON（保留 `# 顶部注释`、`[model_providers.pcc]` 与引号）；`env_key = "OPENAI_API_KEY"` 与 **`redactor.ts` 白名单头 `Content-Type = "application/json"` 保留**；`Authorization` 脱敏为 `"Bearer ****"`，**非白名单自定义头 `X-Custom` 按 `redactor.ts` 保守全脱敏为 `"****"`**；<br/>2. 场景②③④⑤与单侧不安全场景：均判定跨度/语法不安全并**强制降级为 `diffMode: "safe_summary"`（`adapters/types.ts:209-217` 安全摘要、`format: "unknown"`）**，**两侧全文（`beforeRedacted`/`afterRedacted`）均省略**、`hunks` 省略且结构化 `summaryItems` 路径省略；<br/>3. 场景⑥：两侧共享收集后，短值 `"tk+9=a"` 及其 Base64 变体 `"dGsrOT1h"` / URL 变体 `"tk%2B9%3Da"`（**包括普通字段 `note` 中的 `"dGsrOT1h"`**）在所有输出面均被统一脱敏；<br/>4. 场景⑦（坏 TOML）：**严禁回落至 KV 解析器**（`format !== "kv"`），直接走 `diffMode: "safe_summary"` 且零 `smol-toml` 原始异常回显。 |
| 预期数据 / 副作用 / 负断言 | 全部哨兵（`tok-qa-inline-secret`、`custom-hdr-secret`、`sk-esc-`、`sk-arr-1`、`sk-arr-2`、`987654`、`tk+9=a`、`dGsrOT1h`、`tk%2B9%3Da`、`sk-bad-toml-secret`）在**每一个独立输出面**（`redactedDiff`、`beforeRedacted`、`afterRedacted`、`summaryItems` 及错误响应）中命中数均为 **`0`** |
| 故障与恢复断言 | TOML 解析或跨度校验异常严格 Fail-Closed，绝不回落 KV |
| 清理与恢复 | 纯内存 |
| 清理失败 / 中断处置 | N/A |
| 证据计划 / EVID ID | `paseo-control-center/tests/core/core.test.ts`；`EVID-PCCUX-005`（未执行） |
| 判定标准 / 结论边界 | 白名单头保留、自定义头保守脱敏、7 类边界反例与零明文零命中全部通过 |

#### `TC-PCCUX-pcc-006`：`claude.ts`、`pi.ts`、`opencode.ts` 公开入口、自定义保留与网关路由命中

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-PCCUX-pcc-006` / `v1.3` / 经公开 `previewTakeover`/`takeover`/`restore` 复跑：无映射/停用组保留并告警、保留自定义模型与自定义 agent、维度严格独立及 `pcc.models` 网关路由命中 |
| 归属服务 / actual worktree | `paseo-control-center` (`server/core/adapters/{claude,pi,opencode}.ts`, `takeover-tx.ts`) / `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul` |
| 入口 / 测试层级 / 网络模式 | **公开入口** `TakeoverTx.previewTakeover` / `takeover` / `restore`（不直调私有 `build*` 方法）+ `gateway` 路由匹配 / L1 单元集成 / 沙箱文件系统 |
| 优先级及依据 | `P0`/`P1`（防止误改用户自定义模型造死链、提前删 `providers.magpie` 及虚构不存在组，`RISK-PCCUX-pcc-008`） |
| AC / RISK / CONTRACT / DEC | `AC-PCCUX-pcc-010`, `011`, `012` / `RISK-PCCUX-pcc-008` / `DEC-004` |
| 环境与前置状态 | `ENV-PCCUX-L1`；`sandbox.ts` 隔离目录 |
| 时钟 / seed / 并发条件 | 确定性输入 |
| DATA 构造 | `DATA-PCCUX-005`：① Claude 含 `modelPicker`（`"via magpie"`）、`CLAUDE_CODE_MODEL_CAPABILITIES`（`magpie/`）、用户 `hooks` 与已有 `mcpServers`；② Pi 含用户自定义 `defaultModel: "openai/gpt-6.2-sol"`、`jevRouter`（混有 `magpie/group/simple`、`magpie/group/off` 与自定义 `anthropic/claude-custom`）、`compaction`（`magpie/group/normal`）、`models.json`（含 `providers.magpie`）及 `mcp.json`；③ OpenCode 含 `provider.magpie`、`mcp.magpie`、`agents.coder.model: "magpie/group/normal"`、`agents.fast.model: "magpie/group/simple"`、`agents.paused.model: "magpie/group/off"`、自定义 `agent.reviewer.model: "custom/my-model"` 与 `provider.custom`。 |
| MOCK 桩 | 注入只读启用 PCC 目录：① 完整目录（`group/normal`、`group/simple` 启用 + `group/off` `disabled: true`）；② **留有其他可用条目但缺目标组**目录（仅含 `group/normal`，缺 `group/simple`）；③ 空目录（无可用组） |
| 精确请求或操作 | 1. **维度严格独立（分阶段）**：<br/>   - **阶段 A**：仅传 `dimensions: ["providers"]` 对 Claude/Pi/OpenCode 执行 `previewTakeover` → `takeover`（使用目录①/②/③分别覆盖）；<br/>   - **阶段 B**：仅传 `dimensions: ["mcp"]` 对 Claude/Pi/OpenCode 执行 `previewTakeover` → `takeover`；<br/>2. 将阶段 A（目录①）中 Pi 生成的 `providers.pcc.models` 与重写后的模型指针传入 `gateway` 路由解析验证可路由命中；<br/>3. 执行 `restore` 核对字节级还原。 |
| 执行命令与步骤 | `node --import tsx --test tests/core/core.test.ts` |
| 预期响应 | 1. **阶段 A（仅 `providers`）**：<br/>   - Claude：清理 `"via magpie"` 与 `magpie/` 能力，保留用户 `hooks` 与 `mcpServers`；<br/>   - **维度独立**：OpenCode `mcp.magpie` 与 Pi `mcp.json` **零修改**；<br/>   - **有映射与自定义保留（目录①）**：Pi `defaultModel: "openai/gpt-6.2-sol"` 与 `anthropic/claude-custom` 原样保留；`magpie/group/simple` 与 `magpie/group/normal` 切至 `pcc/...`；`providers.pcc.models` 仅含启用组且经 `gateway` 路由可真实命中；<br/>   - **无映射/停用组保留（目录②③与 `group/off`）**：在空目录、留有 `group/normal` 但缺 `group/simple`、以及 `group/off` 已停用三类场景下，未映射/停用的 `magpie/*` 旧引用**原样保留（绝不改写为死链 `pcc/...`）、不移除 `providers.magpie` / `provider.magpie`、并在预览 `warnings` 明确提示缺失映射的模型 ID**（空目录 `providers.pcc.models` 为 `[]`，绝不伪造 `group/normal`）；仅当配置中零剩余未迁移 `magpie/*` 引用时才安全移除旧 `providers.magpie`/`provider.magpie`；<br/>2. **阶段 B（仅 `mcp`）**：OpenCode 仅更新 `mcp.pcc` 并移除 `mcp.magpie`，全部 `providers` 维度模型引用与 `providers.magpie` **零修改**；<br/>3. `restore` 后 SHA-256 字节级一致。 |
| 预期数据 / 副作用 / 负断言 | 绝不生成死链 `pcc/<custom>` 或虚构 `group/normal`；不跨维度误改配置 |
| 故障与恢复断言 | `restore` 字节级恢复 |
| 清理与恢复 | `finally` 删沙箱 |
| 清理失败 / 中断处置 | 同 `TC-PCCUX-pcc-001` |
| 证据计划 / EVID ID | `paseo-control-center/tests/core/core.test.ts`；`EVID-PCCUX-006`（未执行） |
| 判定标准 / 结论边界 | 公开入口、自定义保留、空目录不伪造、维度独立与网关真实路由命中全绿 |

#### `TC-PCCUX-pcc-007`：Hooks 预览、双写入口统一锚点与全分支零写盘

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-PCCUX-pcc-007` / `v1.3` / `preview_cli_group` 与双既有写入口共用锁、完整载荷绑定（`PREVIEW_PAYLOAD_MISMATCH`）、跨 Hooks/`TakeoverTx` 共享物理文件锁（含先写者提交后旧锚点 `PREVIEW_STALE` 与重预览提交）与零写盘 |
| 归属服务 / actual worktree | `paseo-control-center` (`server/modules/hooks/{rpc,cli-hooks}.ts`, `server/core/file-lock.ts`) / `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul` |
| 入口 / 测试层级 / 网络模式 | RPC `pcc.hooks.preview_cli_group`、`pcc.hooks.update_cli_group`、`pcc.hooks.save_cli` & `TakeoverTx.takeover` / L1 单元测试 / 沙箱目录 |
| 优先级及依据 | `P0`（只读锁、载荷一致性与跨模块同文件并发安全边界，`CONTRACT-PCCUX-pcc-006`） |
| AC / RISK / CONTRACT / DEC | `AC-PCCUX-pcc-007`, `018` / `RISK-PCCUX-pcc-009` / `CONTRACT-006` |
| 环境与前置状态 | `ENV-PCCUX-L1`；`sandbox.ts` 内存宿主 |
| 时钟 / seed / 并发条件 | 确定性输入 + 并发碰同一物理文件 `~/.claude/settings.json` |
| DATA 构造 | `DATA-PCCUX-006`（用户组 `user-custom-hooks` 含 `customMeta: "keep"` 及同文件混存外部条目；受保护组 `herdr`、`external-unknown`；Pi Hook 目标；共享物理文件 `~/.claude/settings.json` 及其符号链接别名） |
| MOCK 桩 | N/A（沙箱文件） |
| 精确请求或操作 | 1. 对 `user-custom-hooks` 调 `preview_cli_group` 获取 LCS Diff、`expectedFileSha256` 与 `previewDigest`；<br/>2. 分别以 `herdr`、`external-unknown`、Pi 目标及**在用户组入参中夹带受保护特征条目**调用 `preview_cli_group` 与 `update_cli_group`/`save_cli`；<br/>3. **文件漂移与载荷不一致反例**：(a) 外部修改目标文件后携带旧 `expectedFileSha256` 调用 `update_cli_group`/`save_cli`；(b) **保持目标文件 SHA-256 不变**，但提交的 `entries`/`action`/`groupId` 与预览时的 `expectedPreviewDigest` 不一致；<br/>4. **跨模块共享物理文件锁与竞态重预览**：(a) 并发执行 Hooks `update_cli_group` 与 `TakeoverTx.takeover` 修改同一物理文件 `~/.claude/settings.json`（含符号链接指向同物理路径）；(b) **先写者提交后旧锚点重预览闭环**：双方先各自预览拿到旧锚点，先写者提交成功后，持旧锚点的后写者直接提交 → 随后后写者重新预览拿新锚点再提交；<br/>5. 分别通过 `update_cli_group`（带最新 `expectedFileSha256` + `expectedPreviewDigest`）与兼容别名 `save_cli`（省略可选锚点）写入用户组，并全程核对目标/临时/快照目录。 |
| 执行命令与步骤 | `node --import tsx --test tests/hooks/hooks-retirement.test.ts` |
| 预期响应 | 1. 预览返回 `{ ok: true, allowed: true, file: PreviewFileDiff, expectedFileSha256, previewDigest }`，含 `@@` hunk；2. `herdr`/`external-unknown`/Pi/入参夹带保护项在预览和双写入口均统一返回 `{ ok: false, code: "PROTECTED_HOOK_LOCKED" }`；3. (a) 文件漂移返回 `PREVIEW_STALE`；(b) **同文件 SHA-256 但载荷与 `expectedPreviewDigest` 不一致精确返回 `{ ok: false, code: "PREVIEW_PAYLOAD_MISMATCH" }`**；4. Hooks 与 `TakeoverTx` 经 `FileWriteLockRegistry`（按 `realpath` 索引）串行互斥，(a) 并发执行不丢改、不互相覆写；(b) 先写者提交后，持旧锚点的后写者精确返回 `PREVIEW_STALE`（零写盘），重新预览获取新锚点后再提交成功，核对 `~/.claude/settings.json` 中双方改动均完整保留；5. 两个既有写入口均正常兼容写入，且混存外部条目与未知字段 `customMeta: "keep"` 字节级保留。 |
| 预期数据 / 副作用 / 负断言 | `preview_cli_group` 与全部拒绝分支（`PROTECTED_HOOK_LOCKED` / `PREVIEW_STALE` / **`PREVIEW_PAYLOAD_MISMATCH`**）执行后，**目标文件、临时文件与快照目录均严格零写盘**（SHA-256 与文件数 100% 不变） |
| 故障与恢复断言 | 拒绝时不产生任何 `.tmp` 或残余文件 |
| 清理与恢复 | `finally` 删沙箱 |
| 清理失败 / 中断处置 | 同 `TC-PCCUX-pcc-001` |
| 证据计划 / EVID ID | `paseo-control-center/tests/hooks/hooks-retirement.test.ts`；`EVID-PCCUX-007`（未执行） |
| 判定标准 / 结论边界 | 三入口判定一致、混存保留、版本防漂移与严格零写盘全部通过 |

#### `TC-PCCUX-pcc-008`：OAuth（`local`/`paste`）有界轮询、全终态与慢回包竞态（假时钟）

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-PCCUX-pcc-008` / `v1.3` / 对齐既有 `shared/rpc.ts:206-258`（`local`/`paste`、`{ sessionId }`、`expired`）：同代单在途、`AbortController.abort()` + `currentPollToken` 代际释放挂起槽位与永不返回 `status()` 反例 |
| 归属服务 / actual worktree | `paseo-control-center` (`client/tabs/providers/` 轮询控制器) / `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul` |
| 入口 / 测试层级 / 网络模式 | 前端状态控制器单测 / L1 单元测试 / `mock.timers`（同源 `clock`） + `MOCK-003` |
| 优先级及依据 | `P1`（防定时器泄漏、挂起请求锁死槽位、并发叠发与旧回包污染，`RISK-PCCUX-pcc-005`） |
| AC / RISK / CONTRACT / DEC | `AC-PCCUX-pcc-015` / `RISK-PCCUX-pcc-005` / `DEC-005` |
| 环境与前置状态 | `ENV-PCCUX-L1`；启用 `node:test` `mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] })`，向控制器注入与 `mock.timers` 同源的 `clock: { now, setTimeout, clearTimeout }`；控制器采用 `AbortController` + `currentPollToken` 代际仲裁：**同代 `pollToken` 内最多 1 个在途请求；90s 独立硬截止 / 手动检查 / 换新会话时调用 `AbortController.abort()` 并递增 `currentPollToken`，立即释放新代际发请求能力，旧挂起 Promise 不锁死槽位** |
| 时钟 / seed / 并发条件 | 假时钟步进 `2_000 ms`，独立注册 `90_000 ms` 绝对截止定时器（与轮询同源时钟） |
| DATA 构造 | 会话 `sess_old`（`local`）与 `sess_new`（`paste`），对应本地代际守卫 `currentPollToken` 与每代 `AbortController`（`signal`） |
| MOCK 桩 | `MOCK-PCCUX-003`（`status({ sessionId }, { signal })` 支持永不 resolve 的 pending promise、捕获 `signal`、可控延迟与按代际/全局在途计数） |
| 精确请求或操作 | 1. **挂起槽位代际释放与永不 resolve 反例**：注入永不 resolve 的旧 `status()` Promise：<br/>   - **(a) 90s 截止 + 手动检查**：推进同源 `clock` 至 `90_000 ms` 再推进 `10_000 ms`，随后点击「手动检查状态」；<br/>   - **(b) 挂起态启动新会话**：在旧 `status()` Promise 仍处于挂起状态时，直接启动新 OAuth 会话 `sess_new`；<br/>   - **(c) 事后延迟兑现/拒绝**：在 (a)/(b) 新代际请求发出后，令旧挂起 `status()` Promise 事后延迟 resolve（如返回 `completed`）与 reject；<br/>2. **同代单在途与慢回包越界**：模拟同代内 `status()` 耗时 `3_000 ms` 持续 `pending`，校验第 2 次 2s tick 不叠发，到达 `90_000 ms` 后释放越界晚回包；<br/>3. **全终态停止**：分别测 `completed`、`failed`、`cancelled`、`expired` 任一返回后的轮询与 90s 定时器清理；<br/>4. **卸载清理**：第 2 次后触发 `unmount()`，释放挂起响应并推进时钟。 |
| 执行命令与步骤 | `node --import tsx --test tests/providers/provider-quick-setup-ui.test.ts` |
| 预期响应 | 1. **永不 resolve 反例**：<br/>   - **(a)** 90s 截止到达时，旧信号 `aborted === true`、UI 主动跃迁 `timeout`（`AbortController.abort()` + `currentPollToken` 递增立即释放槽位），随后点击「手动检查状态」**立即成功发出 1 次新 `status()` 请求**（仅传 `{ sessionId }`）且**新代际内在途数 `<= 1`**；<br/>   - **(b)** 旧 Promise 仍挂起时启动新 OAuth 会话 `sess_new`，`AbortController.abort()` 并递增 `currentPollToken`，**新会话立即发出 1 次新 `status()` 请求**（不被旧挂起槽位锁死）；<br/>   - **(c)** 事后令旧 Promise 延迟 resolve/reject，断言**零回写状态、零弹提示、零重调度**；<br/>2. 同代 `pollToken` 内任意时刻在途 `status()` 请求数 **`<= 1`**，越过截止到达的慢回包零写状态零提示；3. `completed`、`failed`、`cancelled`、`expired` 四终态均在收到后立即停表并清理 2s 与 90s 定时器（`completed` 触发 1 次刷新）；4. `unmount` 后增量调用 `0`。 |
| 预期数据 / 副作用 / 负断言 | `0` 残留 timer，`0` 同代并发叠发，旧挂起 Promise 对新代际 `0` 锁死，旧回包/延迟 reject 对状态与提示 `0` 污染 |
| 故障与恢复断言 | 点击「手动检查状态」或切换新会话均立即释放新代际单在途槽位并成功发请求 |
| 清理与恢复 | `afterEach` 调用 `mock.timers.reset()` |
| 清理失败 / 中断处置 | N/A |
| 证据计划 / EVID ID | `paseo-control-center/tests/providers/provider-quick-setup-ui.test.ts`；`EVID-PCCUX-008`（未执行） |
| 判定标准 / 结论边界 | 同源 `clock`、独立 90s 硬截止（含永不返回请求）、全终态与替换/卸载竞态 100% 精确 |

#### `TC-PCCUX-pcc-009`：L2 双视口方案 A 5-Tab 导航、统一刷新护草稿、全深链与跨 Tab 回读

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-PCCUX-pcc-009` / `v1.3` / 双视口 5-Tab 方案 A、逐 Tab 统一刷新（慢回包接缝+护草稿）、诊断抽屉、全部 5 深链、账号编辑与 `RISK-004` 跨 Tab 事件/手动回读 |
| 归属服务 / actual worktree | `paseo-control-center` (`client/shell/`, `client/tabs/providers/`) / `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul` |
| 入口 / 测试层级 / 网络模式 | 隔离 Paseo Chrome 真浏览器 UI / L2 E2E / 真实隔离 Daemon + 可控慢回包测试拦截接缝 |
| 优先级及依据 | `P1`（核心信息架构、逐 Tab 统一刷新分发、诊断抽屉与草稿防丢验收，`GOAL-01`, `RISK-004`） |
| AC / RISK / CONTRACT / DEC | `AC-PCCUX-pcc-001`, `002`, `003`, `019` / `RISK-PCCUX-pcc-004` / `DEC-001`, `CONTRACT-007` |
| 环境与前置状态 | `ENV-PCCUX-L2`；`pcc.e2e.mjs --isolated` 启动隔离 Daemon 与 Chrome |
| 时钟 / seed / 并发条件 | `RUN_ID` 隔离 |
| DATA 构造 | `DATA-PCCUX-004` |
| MOCK 桩 | 可控慢回包测试接缝（Playwright `page.route` 或 Daemon 测试句柄延迟首个 `providers.list` 请求，验证 `refreshOpId` 竞争） |
| 精确请求或操作 | 在 `1280×800` 与 `390×844` 双视口依次：<br/>1. 核查顶栏精简且各 Tab 内无重复「刷新」按钮、非 `工具接管` Tab 底部无 6 卡矩阵与折叠诊断栏；<br/>2. **诊断抽屉可判定点击**：点击顶栏「诊断与快照」按钮，核对抽屉打开并可见运行态端口/Token 轮换/Magpie 退场概览/快照恢复入口，随后关闭抽屉；<br/>3. **全深链遍历**：分别以 `params.tab` 为 `"providers"`、`"takeover"`、`"mcp"`、`"skills"`、`"hooks"` 直达对应 Tab；<br/>4. **逐 Tab 统一刷新与可控慢回包护草稿**：① 依次激活 5 个 Tab，在每个 Tab 下点击顶栏「刷新」并断言均触发对应资源真实 RPC 重读（`providers.list` / `cli.scan` / `mcp.list` / `skills.list` / `hooks.list`）；② 在 `ProvidersTab` 打开「+ 新增账号」弹窗并输入未保存名称后，通过可控慢回包接缝延迟第 1 次刷新 `providers.list` 并立即触发第 2 次刷新，验证迟到第 1 次回包不覆盖第 2 次新状态且弹窗未保存草稿 100% 保留；<br/>5. **账号编辑与 `RISK-004` 跨 Tab 事件/手动回读**：打开现有账号「编辑」弹窗修改标签并保存；随后在 `模型与路由` 禁用/启用账号（观察 `providers_changed` **事件自动刷新** vs 切至 `工具接管` **手动刷新或切回才更新** 两种路径独立判别）核对各 Tab 状态与服务端一致读回。 |
| 执行命令与步骤 | `PASEO_E2E_ARTIFACTS_DIR=/tmp/opencode/pcc-ux-qa/<runId>/l2 node tests/e2e/pcc.e2e.mjs --isolated` |
| 预期响应 / UI | 1. 全部 5 个深链直达对应 Tab 且无报错；诊断抽屉点击打开、内容要素完整且可关闭；2. 未打开弹窗时表单占位高度为 `0`，打开「+ 新增账号」/「编辑」才渲染 `ProviderPresetPicker`/`ProviderModelsSection`；3. 5 个 Tab 逐一激活后点击顶栏刷新均触发对应资源真实重读；可控慢回包被 `refreshOpId` 丢弃不覆盖新态，且弹窗未保存草稿 100% 保留；4. 账号编辑与跨 Tab 事件自动刷新/手动刷新回读一致；5. 双视口 `docOverflow === 0`、`overlaps === 0`、`consoleErrors === 0`。 |
| 预期数据 / 副作用 / 负断言 | 取消关闭弹窗无账号写入；慢旧刷新回包不覆盖新态 |
| 故障与恢复断言 | 报错自动保留失败截图与 `e2e-summary.json` |
| 清理与恢复 | `finally` 关闭浏览器、Daemon 与沙箱 |
| 清理失败 / 中断处置 | 按 `PID` 清理 |
| 证据计划 / EVID ID | `paseo-control-center/tests/e2e/pcc.e2e.mjs`；`EVID-PCCUX-009`（未执行） |
| 判定标准 / 结论边界 | 全深链、统一刷新+护草稿、账号编辑、跨 Tab 回读与双视口几何全绿 |

#### `TC-PCCUX-pcc-010`：L2 路由组编辑/重排/停用/试跑、Magpie 导入与删除确认回读

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-PCCUX-pcc-010` / `v1.3` / 路由组编辑/重排/停用/试跑、Magpie 导入（L2 零公网）及删账号/删组“取消零写零事件 + 确认真实 RPC 回读” |
| 归属服务 / actual worktree | `paseo-control-center` (`client/tabs/providers/`, `ConfirmModal.tsx`) / `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul` |
| 入口 / 测试层级 / 网络模式 | 真浏览器 UI / L2 E2E / 真实隔离 Daemon + 零网络 `dry_run` 或受控测试传输接缝 |
| 优先级及依据 | `P1`（路由组闭环与防误删安全交互） |
| AC / RISK / CONTRACT / DEC | `AC-PCCUX-pcc-004`, `006`, `014` / `RISK-PCCUX-pcc-001`, `003` / `CONTRACT-001`, `002`, `004` |
| 环境与前置状态 | `ENV-PCCUX-L2` |
| 时钟 / seed / 并发条件 | `RUN_ID` 隔离 |
| DATA 构造 | `DATA-PCCUX-004`（含与 `DATA-003` 同构的沙箱 Magpie `providers.json` + `plugin-providers.json` + `logins.json`） |
| MOCK 桩 | 本地回环 Discovery/Probe 桩（`provider-quick-setup.e2e.mjs`；导入后试跑仅走零网络 `dry_run` 或受控测试传输接缝，维持 L2 零公网） |
| 精确请求或操作 | 1. 切至 `模型与路由 -> 路由组`，点导入打开 `QuickImportModal`（走 `pcc.import.preview`/`apply`），确认预览零明文哨兵（无 `maskedSecret`）后勾选 `zcode` 与 `normal` 导入；<br/>2. 点 `normal`「编辑」，验证 `groupId` 原地回填、新增成员、上移/下移重排并保存；<br/>3. 点击「试跑验证」（L2 仅走 `dry_run` 或受控测试传输接缝，不连公网）观察两层状态与中文提示；切换停用/启用开关；<br/>4. **删除闭环（账号 & 路由组）**：点击删除被路由组引用的账号，验证 `ConfirmModal` 列出受影响路由组名，按 `Escape` 取消后**捕获并断言写/删 RPC 调用计数 `=== 0`、变更事件计数 `=== 0`** 且 `providers.list` 账号仍在；再点击确认删除并重调 `providers.list` 核对真实删除回读；对路由组同样先取消（写/删 RPC `=== 0` 且事件 `=== 0`）后确认删除并核对真实 RPC 回读。 |
| 执行命令与步骤 | `PASEO_E2E_ARTIFACTS_DIR=/tmp/opencode/pcc-ux-qa/<runId>/l2 node tests/e2e/pcc.e2e.mjs --isolated` |
| 预期响应 / UI | 导入与重排刷新持久保持；删除确认窗精确显示受影响组名；**取消操作时写/删 RPC 计数 `=== 0` 且 `providers_changed` 事件计数 `=== 0`**；确认操作后真实 RPC 回读不再存在被删项；`http-audit` 审计 DOM/WS/HTTP 零明文泄露且 L2 公网请求 `=== 0` |
| 预期数据 / 副作用 / 负断言 | 取消删除后写 RPC 计数 `0`、变更事件计数 `0`、`providers.list` 记录条数与哈希不变 |
| 故障与恢复断言 | 同 `TC-PCCUX-pcc-009` |
| 清理与恢复 | 随沙箱清理 |
| 清理失败 / 中断处置 | 同 `TC-PCCUX-pcc-009` |
| 证据计划 / EVID ID | `paseo-control-center/tests/e2e/pcc.e2e.mjs`；`EVID-PCCUX-010`（未执行） |
| 判定标准 / 结论边界 | 导入/编辑/重排/停用/试跑 + 账号/组删除取消与确认回读全绿 |

#### `TC-PCCUX-pcc-011`：L1+L2 `PREVIEW_STALE` 全产物零写入、目录漂移与 `TakeoverModal` 闭环

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-PCCUX-pcc-011` / `v1.3` / L1 `PREVIEW_STALE` 全产物零写（含目录/网关/`useEnvRef` 漂移）与混合版本兼容；L2 三视图、旧服务端降级、重预览新锚点/序号闭环与还原 |
| 归属服务 / actual worktree | `paseo-control-center` (`client/shell/TakeoverModal.tsx`, `server/core/takeover-tx.ts`) / `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul` |
| 入口 / 测试层级 / 网络模式 | L1 `TakeoverTx` 集成测试 + L2 真浏览器 E2E / 真实修改沙箱目标文件、目录、网关配置与 `useEnvRef` 环境变量 |
| 优先级及依据 | `P0`（直接验证接管锁、完整 `planFingerprint`、混合版本兼容与预览防漂移，`RISK-PCCUX-pcc-006`） |
| AC / RISK / CONTRACT / DEC | `AC-PCCUX-pcc-008`, `009` / `RISK-PCCUX-pcc-006` / `CONTRACT-005` |
| 环境与前置状态 | `ENV-PCCUX-L1`（`sandbox.ts`）+ `ENV-PCCUX-L2`（沙箱 Codex `config.toml` 含注释与 `LEGACY_CODEX_INLINE_SECRET`） |
| 时钟 / seed / 并发条件 | 串行；预览后确认前分别改写目标文件、启用 Providers 目录、网关端口/Token 与 `useEnvRef` |
| DATA 构造 | `DATA-PCCUX-004` + `DATA-PCCUX-005` |
| MOCK 桩 | **无 Mock 伪造**（真实改写沙箱文件、目录、网关端口/Token 与环境引用） |
| 精确请求或操作 | 1. **L1 零写入与完整 `planFingerprint` 漂移**：调用 `previewTakeover` 获取 `expectedFiles` 与 `planFingerprint`；保持目标文件不变，分别独立触发：① 新增/停用启用中路由组（仅目录变化）；② **仅网关端口或 `gatewayToken` 变化**；③ **仅 `useEnvRef` 状态变化**；④ 修改目标文件；分别调用 `takeover` 并核对所有产物状态；<br/>2. **L1 混合版本兼容矩阵**：① **旧请求省略 `planFingerprint`** 调用新 `takeover` 校验 `expectedFiles`；② **新 UI 收到旧服务端缺 `planFingerprint` 及可选 `PreviewFileDiff` 字段响应**（含重预览与提交路径）；<br/>3. **L2 视图与降级**：在 `TakeoverModal` 验证摘要头、折叠卡、三视图切换、双栏行号红绿 Diff 与 `ScrollView`；验证旧服务端缺可选字段时优雅降级仅展示 `redactedDiff` 且提交时省略 `planFingerprint`；<br/>4. **L2 真实文件漂移与重预览序号**：外部向沙箱 `config.toml` 追加注释后点「确认接管」；观察 `PREVIEW_STALE` 横幅与确认按钮禁用；点击「重新预览」递增 `previewOpId` 并验证在最新预览返回新 `expectedFiles`/`planFingerprint` 前确认按钮保持禁用（注入晚回包旧响应不解锁确认按钮）；刷新后再次确认并点击「一键还原」。 |
| 执行命令与步骤 | L1: `node --import tsx --test tests/core/core.test.ts`；L2: `PASEO_E2E_ARTIFACTS_DIR=/tmp/opencode/pcc-ux-qa/<runId>/l2 node tests/e2e/pcc.e2e.mjs --isolated` |
| 预期响应 / UI | 1. L1 仅目录变化、**仅网关端口/Token 变化**、**仅 `useEnvRef` 变化**与文件变化均精确返回 `PREVIEW_STALE`，**目标文件、快照目录、journal、`config.json`、`secrets.json` 均零新增写入**（文件数与 SHA-256 100% 不变）；2. 混合版本矩阵：① 旧请求省略 `planFingerprint` 兼容校验 `expectedFiles` 成功；② 新 UI 对缺 `planFingerprint` 旧服务降级单视图展示 `redactedDiff` 并在提交与重预览时省略 `planFingerprint` 正常闭环；3. L2 Diff 保留 TOML 原生格式与 `#` 注释；4. L2 重预览使用新 `previewOpId` 与新锚点，晚回包不解锁确认按钮；还原后 SHA-256 与改写后快照前基线字节级一致。 |
| 预期数据 / 副作用 / 负断言 | 清单、日志、DOM/WS 与普通产物 **0 明文哨兵**；原始快照前像 blob 仅核验 `0600` 权限与受控恢复（符合 `tests/e2e/pcc.e2e.mjs:476-480`） |
| 故障与恢复断言 | 重预览防连点，刷新后恢复就绪 |
| 清理与恢复 | 随沙箱清理 |
| 清理失败 / 中断处置 | 同 `TC-PCCUX-pcc-009` |
| 证据计划 / EVID ID | `tests/core/core.test.ts` & `tests/e2e/pcc.e2e.mjs`；`EVID-PCCUX-011`（未执行） |
| 判定标准 / 结论边界 | L1 全产物零写+仅目录漂移、L2 降级/新锚点重预览与字节级还原全绿 |

#### `TC-PCCUX-pcc-012`：L1+L2 `McpTab`/`SkillsTab`/`HooksTab`、OAuth 聚焦、4 类删除闭环与对比图

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-PCCUX-pcc-012` / `v1.3` / `AC-016` 并发状态机+`toolNames` 持久化、Skills、Hooks 表单/预览/清空取消零写零事件、L2 回环 OAuth 桩挂载/聚焦与方案 A 实景对比图 |
| 归属服务 / actual worktree | `paseo-control-center` (`client/tabs/{mcp,skills,hooks,providers}/`, `server/modules/mcp/rpc.ts`) / `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul` |
| 入口 / 测试层级 / 网络模式 | L1 状态机与 MCP 缓存单测 + L2 真浏览器 E2E / 隔离 Daemon + `MOCK-003`（`ProvidersModuleOptions` 本地回环 OAuth 桩） + `MOCK-004` |
| 优先级及依据 | `P1`/`P2`（全站 P1/P2 交互、并发状态机回归、4 类删除取消零写零事件与方案 A 对比图验收） |
| AC / RISK / CONTRACT / DEC | `AC-PCCUX-pcc-014`..`019` / `RISK-PCCUX-pcc-005`, `009` / `DEC-005`, `CONTRACT-006`, `008` |
| 环境与前置状态 | `ENV-PCCUX-L1` + `ENV-PCCUX-L2`（浅色与深色主题各跑一轮几何与截图） |
| 时钟 / seed / 并发条件 | `RUN_ID` 隔离 |
| DATA 构造 | `DATA-PCCUX-004` |
| MOCK 桩 | `MOCK-PCCUX-004`（MCP M1 暴露 3 个缓存工具名）+ `MOCK-PCCUX-003`（通过 `ProvidersModuleOptions` 注入本地回环 OAuth 服务端点 `http://127.0.0.1:<port>`，不依赖公网与日常 Chrome） |
| 精确请求或操作 | 1. **`McpTab` (`AC-016`)**：① 运行现有并发状态机单测（`mcp-tab-state` 竞态防线）与 `McpServerViewSchema.toolNames`（仅当前 `configRevision` 缓存，缺省/空时保留手输与已保存名称）单测；② L2 展开折叠策略行，勾选禁用 `danger_tool` + 手输补充禁用项保存，刷新页面核对持久化回读；③ 对 MCP 上游执行删除确认：**先取消并捕获写/删 RPC 计数 `=== 0` 与变更事件计数 `=== 0` → 再确认删除并真实 RPC `pcc.mcp.list` 回读消失**；<br/>2. **`SkillsTab`**：断言 5-CLI 明细默认折叠，搜索与切「异常或冲突」胶囊筛选后展开；<br/>3. **`HooksTab`**：`herdr` 禁用编辑/清空；用户组切「结构化表单」与「高级 JSON」，修改条目点「预览并保存」确认 Diff 弹窗（含 `expectedFileSha256` 与 `expectedPreviewDigest`）后保存；对清空整组点击后**先取消并捕获写/删 RPC 计数 `=== 0` 与变更事件计数 `=== 0` → 再确认清空并真实 RPC `pcc.hooks.list` 回读验证已清空**；<br/>4. **`ProvidersTab` OAuth（L2 回环桩聚焦）**：通过 `ProvidersModuleOptions` 挂载本地回环 OAuth 桩，在预设内点击 OAuth 登录，观察自动切换至 `OAuth 授权` 分段并聚焦对应活跃会话卡、记录回环桩请求命中数与零公网断言；<br/>5. **视觉与对比图**：核查全站中文状态徽标、`0 consoleErrors / 0 pageErrors`、浅/深主题与双视口实景截图，关联方案 A 确认凭证 `/tmp/opencode/pcc-ux-audit/mockups/` 输出前后对比图至 `/tmp/opencode/pcc-ux-qa/<runId>/l2/screenshots/`。 |
| 执行命令与步骤 | L1: `npm test`（含 MCP 状态机单测）；L2: `PASEO_E2E_ARTIFACTS_DIR=/tmp/opencode/pcc-ux-qa/<runId>/l2 node tests/e2e/pcc.e2e.mjs --isolated` |
| 预期响应 / UI | `AC-016` 状态机与 `toolNames` 持久化回读通过；MCP/Hooks 删除与清空取消时**写/删 RPC 计数 `=== 0` 且变更事件计数 `=== 0`**，确认后真实 RPC 回读生效；本地回环 OAuth 桩命中数 `>= 1`、公网 OAuth 请求 `=== 0`、自动切换至 `OAuth 授权` 分段并聚焦活跃会话卡；中文徽标、几何零重叠/零溢出与 0 错误通过；实景截图落盘 |
| 预期数据 / 副作用 / 负断言 | `herdr` 不可编辑；Hooks 结构化保存保留未知字段；取消删除/清空后写 RPC 计数 `0`、事件计数 `0`、列表条数不变 |
| 故障与恢复断言 | 同 `TC-PCCUX-pcc-009` |
| 清理与恢复 | 随沙箱清理 |
| 清理失败 / 中断处置 | 同 `TC-PCCUX-pcc-009` |
| 证据计划 / EVID ID | `paseo-control-center/tests/e2e/pcc.e2e.mjs` + 实景对比截图；`EVID-PCCUX-012`（未执行） |
| 判定标准 / 结论边界 | 全 5 Tab 交互、4 类删除闭环、OAuth 桩聚焦与对比图完整留证 |

#### `TC-PCCUX-pcc-013`：L3 本机 T06 运行态迁移、停驻热缓存回滚与双成员/调用方实测（仅 T06 执行）

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-PCCUX-pcc-013` / `v1.3` / 共享停驻窗取像、区分 `L3-DryRun` 与 `L3-LiveRollback`、可重入恢复与解除停驻前数据面核验、`test_account` 平铺响应与外部调用方精确值实测 |
| 归属服务 / actual worktree | 本机运行态配置（`03 v1.3 §7.3` 授权清单） + PCC `127.0.0.1:3460` / **仅 T06 阶段执行** |
| 入口 / 测试层级 / 网络模式 | 本机 `127.0.0.1:3460` HTTP（携带 Bearer Token）+ 受控核验脚本 / L3 运行态验收 / **全真实依赖 + `L3-DryRun` 临时根演练** |
| 优先级及依据 | `P0`（直接保障本机迁移可逆、热缓存不分叉、回滚解除停驻前数据面可用与 `zcode` 双成员真实可用，`RISK-PCCUX-pcc-008`） |
| AC / RISK / CONTRACT / DEC | `AC-PCCUX-pcc-013` / `RISK-PCCUX-pcc-008` / `03 v1.3 §7.3` |
| 环境与前置状态 | `ENV-PCCUX-L3`；L1/L2 已全绿且插件已重载；**严禁在编码与 L1/L2 前执行** |
| 时钟 / seed / 并发条件 | 真实系统时钟；串行分步执行（遇 `429`/`504` 至多重试 1 次，连败 2 次立即熔断中止并回滚） |
| DATA 构造 | `DATA-PCCUX-007`（`/tmp/pcc-overhaul-backup-<runId>/` `0700` + 唯一 `manifest.json` `0600` + 全部受限前像 `0600`，含 `secrets.json.preimage` 及原本带凭据的 CLI 文件前像） |
| MOCK 桩 | 迁移前先在临时沙箱根执行独立记证的 **`L3-DryRun` 全链路失败注入演练**（验证停驻→半途失败保持停驻并可重复恢复→原子还原→重载热缓存→`existed: false` 删除→Vault 解析与 `3460` 鉴权路由）；正式环境迁移全真实依赖（`L3-LiveRollback` 独立记证） |
| 精确请求或操作 | 1. **共享停驻窗取像与 `L3-DryRun`**：核查权限（`0700`/`0600`）、无 `PARSE_ERROR`，**在共享写冻结/停驻窗口内**对 `config.json`/`secrets.json` 与 7 类目标同代际原子取像，锁定 `/tmp/pcc-overhaul-backup-<runId>/`（`0700`）与唯一 `manifest.json`（`0600`，含成对 `sha256Before`、`existed`、`mode`、`restoreMethod`，`0` 明文）；先在临时根完成 `L3-DryRun` 失败注入与可重入恢复演练；<br/>2. **入 Vault 与建组**：经 `pcc.import.preview`/`apply` 将选定 `on === true` `zcode` 入 Vault，建 `normal`（`Kimi Code/k3.1-pro` → `ZCode/GLM-5.4`）与 `simple`（`ZCode/GLM-5.3-Flash`）；<br/>3. **双成员逐项绑定实测**：① 调 `pcc.providers.test_group({ groupId: simple, mode: "probe" })` 记录并校验 `attemptedAccountId === zcodeId`、`upstreamModel === "GLM-5.3-Flash"`、`probe.ok === true`、`statusCode: 200`；② 调 `pcc.providers.test_group({ groupId: normal, mode: "probe" })` 记录并校验首成员 `attemptedAccountId`（Kimi 账号）、`upstreamModel === "k3.1-pro"`、`probe.ok === true`；③ 专门调 **`pcc.providers.test_account({ accountId: zcodeId, model: "GLM-5.4" })`** 实测 `normal` 第 2 成员，按**实际平铺响应 `{ ok, latencyMs, statusCode?, message }`（严禁断言 `probe.ok`）** 校验 `ok === true`、`statusCode: 200`；<br/>4. **带网关 Bearer Token 实测**：`curl -sS -H "Authorization: Bearer <token>" http://127.0.0.1:3460/v1/models` 断言含 `group/normal` & `group/simple`；并带 Bearer Token 分别实测 `POST /v1/chat/completions`（或 `/v1/messages`）调用 `pcc/group/normal` 与 `pcc/group/simple`；<br/>5. **外部调用方逐项精确值核验**：`claude`/`pi`/`opencode` `inspect === TakenOver` 且 `magpieRefs: []`；非破坏性 `pi` 配置校验无格式错；`magpie-models.js.disabled`（无活跃 `.js`）；`title-generation.json`（JSON 解析 **`provider === "pcc"` 且 `model === "pcc/group/simple"`**）；`knowledge-capture.md`/`DESIGN.md`（CLI 参数不含 `magpie` 且**含精确 `"pcc/group/simple"`**）；`pi_runner.py`（Python AST 解析 **`pi_provider === "pcc"` 且 `pi_model === "group/simple"`**）；`~/.paseo/config.json:310`（JSON 解析 **`agents.metadataGeneration.providers[0].model === "pcc/group/normal"`** 且保留无关配置键）；`~/.zshrc` & `~/.zprofile`（`zsh -n` + 子 shell 端点变量指向 `127.0.0.1:3460` 且零凭据输出）；<br/>6. **演练/实际回滚记证 & 清理**：`L3-DryRun` 独立记证；若正式环境触发 `L3-LiveRollback`，按「停驻写入 → 核验前像权限/哈希 → 按 `manifest` 可重入恢复（半途失败保持停驻并可重复执行）→ 重载插件/重启 daemon → 核验文件存在性/权限/哈希/`providers.list` + **Vault 引用解析 + `127.0.0.1:3460` Bearer 鉴权（无效 401/有效 200）与预期路由** 后解除停驻」闭环；若正式迁移成功未触发回滚，显式记录 `L3-LiveRollback: 未执行实际回滚（仅完成临时根全链路演练）`；T06 验收签字后 24 小时内由用户确认或立即 `rm -rf` 销毁全部受限前像并复核不存在。 |
| 执行命令与步骤 | T06 阶段按 `/tmp/opencode/pcc-ux-qa/<runId>/l3/verify-t06.sh` 逐项执行，记录部署指纹、状态码、脱敏摘要与工作模式 |
| 预期响应 | 1. 共享停驻窗唯一 `manifest.json` 校验通过、`L3-DryRun` 演练通过；2. `test_group(simple)` 绑定 `zcodeId` + `"GLM-5.3-Flash"`、`test_group(normal)` 绑定 Kimi 首成员 + `"k3.1-pro"` 均 `probe.ok === true` & `statusCode: 200`，`test_account(zcodeId, "GLM-5.4")` 返回平铺 **`ok: true`、`statusCode: 200`**；3. 带 Bearer Token `/v1/models` 与 `normal`/`simple` 实际转发均 HTTP 200；4. 7 类目标与 4 个 Pi 调用方精确参数/模型值校验全部通过；5. 普通报告、`manifest.json` 与核验日志 `0` 明文，全部受限前像严格 `0700`/`0600` 并在签字后 24 小时内销毁。 |
| 预期数据 / 副作用 / 负断言 | 绝不删除用户有效 API Key，绝不卸载 `magpie` 进程，绝不在普通证据打印任何明文 Token |
| 故障与恢复断言 / **失败退出判据** | 任一停止条件触发、探测遇 `429`/`504` 重试 1 次后连败 2 次、非重试性失败（HTTP 非 2xx、`probe.ok !== true` 或 `test_account` `ok !== true`）、调用方格式/精确模型值不符或 `manifest` 哈希不一致，**立即熔断中止并标失败**，触发停驻→按 `manifest.json` 可重入恢复→重载+数据面验证回滚 |
| 清理与恢复 | T06 验收签字通过后 24 小时内由用户确认或立即执行 `rm -rf /tmp/pcc-overhaul-backup-<runId>/` 销毁全部受限前像并复核目录不存在 |
| 清理失败 / 中断处置 | 保持停驻状态，按同一 `manifest.json` 重复执行回滚直至全部恢复并重载核验通过 |
| 证据计划 / EVID ID | `/tmp/opencode/pcc-ux-qa/<runId>/l3/t06-verify.json`（含 `L3-DryRun` 与 `L3-LiveRollback` 独立字段）；`EVID-PCCUX-013`（未执行） |
| 判定标准 / 结论边界 | 共享停驻取像、`L3-DryRun`、`L3-LiveRollback`（或显式未执行标注）、平铺 `test_account`、逐项绑定 `test_group`、带鉴权转发、外部调用方精确值与受限前像清理全部通过 |

---

## 6. Gate 4：设计可评审、可执行

- [x] `01`（`v1.0.1` Approved，业务范围锁定原 `v1.0`）、`02`（`v1.3` Approved）、`03`（`v1.3` Approved）版本明确；全部 `REQ-PCCUX-pcc-001`..`020` / `AC-001`..`020`、`IMP-001`..`007` / `RISK-001`..`009`、`CONTRACT-001`..`008` / `DEC-001`..`005` 均有对应 `TC`（`REQ-020` 归属 CR 静态门禁）。
- [x] 按 R3 独立复审报告（`/tmp/opencode/pcc-ux-overhaul/specs-cr-r3.md`）关闭条件修订为 `v1.3`（覆盖 `P0-02`、`P1-03`、`P1-07` 与 `P2-03` / 4 项实施期 P2 夹具对齐），并完成第 261 行 `code:` 字段对齐，经主控 `[led]` 核验闭环批准（`Approved`）。
- [x] `DATA-PCCUX-001`..`007` 与 `MOCK-PCCUX-001`..`004` 已明确隔离沙箱工厂（`sandbox.ts`）、唯一 `runId` 与 `finally` 逆序清理；严禁在文档/编码前触碰本机配置。
- [x] `[qa]` 独立修订 `v1.3` 已完成并经主控 `[led]` Gate 4 核验批准，准予进入 `to-tickets → writing-plans → TDD`。

| 评审版本 / 01/02/03 基线 | 测试设计作者 | 独立评审人及独立性依据 | led 核验人 | 日期 | 结论与问题关闭依据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` / `01 v1.0`, `02 v1.0`, `03 v1.0` | `[qa]`（非 `[rd]`） | `[cr]` 独立评审（`/tmp/opencode/pcc-ux-overhaul/specs-cr.md`） | `[led]` 退回修订 | `2026-12-02` | `ChangesRequested`（Gate 4 待关闭项见 `specs-cr.md`） | 未批准 |
| `v1.1` / `01 v1.0`, `02 v1.1`, `03 v1.1` | `[qa]`（非 `[rd]`） | `[cr]` 独立复审 R2（`/tmp/opencode/pcc-ux-overhaul/specs-cr-r2.md`） | `[led]` 退回修订 | `2026-12-02` | `BLOCKED`（`PARTIAL`：R2 残留关闭条件见 `specs-cr-r2.md`） | 未批准 |
| `v1.2` / `01 v1.0.1`, `02 v1.2`, `03 v1.2` | `[qa]`（非 `[rd]`） | `[cr]` 独立复审 R3（`/tmp/opencode/pcc-ux-overhaul/specs-cr-r3.md`） | `[led]` 退回修订 | `2026-12-02` | `BLOCKED`（Gate 4 剩余 `P0-02`、`P1-03`、`P1-07` 与 `P2-03` 见 `specs-cr-r3.md`） | 未批准 |
| `v1.3` / `01 v1.0.1`, `02 v1.3`, `03 v1.3` | `[qa]`（非 `[rd]`） | `[cr]` R1/R2/R3 独立评审闭环 | 主控 `[led]` 核验 | `2026-12-02` | `InReview`（按 R3 复审关闭条件与 `02`/`03 v1.3` 修订为 `v1.3`） | 待 `[led]` 最终签批 |
| `v1.3` / `01 v1.0.1`, `02 v1.3`, `03 v1.3` | `[qa]`（非 `[rd]`） | `[cr]` R1/R2/R3 独立评审闭环 | 主控 `[led]` 核验 | `2026-12-02` | 主控 [led] 核验 R1/R2/R3 全部 P0/P1（含 v1.3 最后 3 项 P0-02/P1-03/P1-07 与 code 字段对齐）逐条闭环，Approved 放行进入拆票与 TDD 编码 | `v1.3` / 基线 `3b71370` |

---

## 7. 编码后执行记录的接口（本文不代填执行报告）

> 编码与 T06 阶段执行完成后，在对应测试运行产物中填入真实命令、退出码、日志/报告/截图路径与结论；当前全部初始化为 `未执行`。每次执行证据按 `<runId>` 隔离存放，不覆盖历史报告。

| EVID ID / TC / DATA / MOCK 版本 | 服务 / runId | branch / commit / 环境指纹 | 实际命令与退出码 | 请求/响应、日志、截图与报告路径 | Mock 命中 / 真实依赖范围 | 清理恢复证据 | 实际结论及限制 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `EVID-PCCUX-001`..`008` / `TC-001`..`008` | `paseo-control-center` (L1) / 待生成 | `feat/pcc-ux-overhaul-and-routing` / 待记录 | 待执行 `npm run typecheck && npm test` | `/tmp/opencode/pcc-ux-qa/<runId>/l1/test.log` | `MOCK-001`..`003` + `sandbox.ts` | 沙箱目录已删 & 端口释放 | `未执行` |
| `EVID-PCCUX-009`..`012` / `TC-009`..`012` | `paseo-control-center` (L2) / 待生成 | `feat/pcc-ux-overhaul-and-routing` / 待记录 | 待执行 `PASEO_E2E_ARTIFACTS_DIR=/tmp/opencode/pcc-ux-qa/<runId>/l2 node tests/e2e/pcc.e2e.mjs --isolated` | `/tmp/opencode/pcc-ux-qa/<runId>/l2/e2e-summary.json` + 对比截图 `.png` | 隔离 Daemon + Chrome + `MOCK-003`/`004` | 宿主 SHA-256 零污染 | `未执行` |
| `EVID-PCCUX-013` / `TC-013` | 本机运行态 (L3 T06) / 待生成 | 本机授权配置 / 待记录 | 待执行 T06 迁移与核验脚本 | `/tmp/opencode/pcc-ux-qa/<runId>/l3/t06-verify.json` | 全真实依赖 (`127.0.0.1:3460`) | `/tmp/pcc-overhaul-backup-<runId>/manifest.json`（签字后销毁前像） | `未执行` |
