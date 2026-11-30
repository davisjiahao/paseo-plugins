# 04 · 独立测试方案与用例设计：`session-dock` 统一会话状态坞升级

> 本文是**代码前的独立测试设计**（基于 [01 PRD](01-prd.md)、[02 影响分析](02-impact-analysis.md)、[03 技术方案](03-tech-spec.md) 各自 `v1.2` 修订基线、首轮 CR 报告 [session-dock-docs-cr.md](/tmp/opencode/session-dock-docs-cr.md)、增量 CR 复审报告 [session-dock-docs-cr-v1.1.md](/tmp/opencode/session-dock-docs-cr-v1.1.md) 与模板 `v2.0`）。先读 [使用与来源索引](README.md)。本文不修改源码或 01–03 文档，不填写虚构执行结果，编码后在 §7 执行记录中以 `EVID-SD001-RUN-*` 关联真实证据（与 `02` §4.1 阶段 0 取证编号 `EVID-SD001-01..04` 严格区分）。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `SD-001` / 会话需求对齐（无外部 Tracker ID） |
| 文档视角 / 归属服务 | 单仓主测试方案（含 `personal-core` 外置守护脚本验证）/ `session-dock`（原 `subagent-dock`） |
| 文档 ID / 模板修订 | `TEST-SD-001` / `v2.0` |
| 文档版本 / 内容指纹 | `v1.3` / 基线源码 commit `e4a2778926267fb76eadd60f91e016f0c1382f4d` |
| 文档状态 | `InReview` |
| 作者 / 责任人 | `qa`（独立测试设计，非 `01–03` 起草者及 `session-dock` 实现者）/ `led`（总控核验） |
| 贡献人 / 各服务设计人 | `fe`（客户端 UI/规则基线事实）、`rd`（服务端摘要/Steer/迁移接缝事实） |
| 独立评审人 / led 核验人 | `reviewer-codex-sol`（`v1.0` 已评、`v1.1` 增量复审，待 `v1.2` 核验放行）/ 待 `led` 核验 |
| 更新日期 / 来源核查日期 | `2026-11-30` / `2026-11-30` |
| 关联文档与精确版本 | [01 PRD](01-prd.md)（`v1.3`）、[02 影响分析](02-impact-analysis.md)（`v1.2`）、[03 技术方案](03-tech-spec.md)（`v1.3`） |
| 共享总纲 / 共享契约 | N/A：单插件升级，内部契约在 `03` §4 定义 |
| 本服务切片 / 实际工作区 | `/Users/didi/paseo-plugins`（实施后目录 `session-dock/`）及跨仓脚本 `/Users/didi/.gemini/config/plugins/personal-core` |
| 适用 / 裁剪 | 适用 4 层测试（纯函数单测、服务端 Mock 行为单测、客户端 DOM/迁移回归、隔离宿主真实 CLI + 真浏览器 E2E）；S07/S09/S10/S11/S12/S13 为 N/A（无独立 HTTP API、无 JVM/WireMock/Spring/Testcontainers） |
| Gate / 审批对应版本 | `Gate 4` / `Approved`（`v1.2`） |

## 1. 策略、入口与覆盖

### 1.1 各服务独立入口与 4 层拓扑

| 服务 / 变更性质 | 自身验收入口与环境 | 层级与工具版本 / runner | 使用真实依赖还是哪些 MOCK | 可得结论 / 不覆盖范围 | 脚本与证据计划位置 |
| --- | --- | --- | --- | --- | --- |
| `session-dock` 纯函数引擎（新增） | `shared/hud-rules.ts` 导出函数 | **层 1 · 纯函数单测**（Node `v23.10.0` + `tsx 4.23.15` + `node:test`） | **真实，零 Mock**（确定性毫秒 `nowMs` 与构造数组） | 证明规则阈值、4 模式打转、豁免逻辑与 200 条固定样本 `p50 < 5ms` 耗时；不覆盖 SDK 订阅时序 | `/Users/didi/paseo-plugins/session-dock/tests/hud-rules.test.ts` |
| `session-dock` 服务端插件（扩展/新增） | `server/auto-steer.ts`、`server/summarizer.ts`、`server/state.ts`、`server/redact.ts`、`index.server.ts` | **层 2 · 服务端行为单测**（`node --import tsx --test`） | `MOCK-SD001-01`（`PaseoServerLike`）、`MOCK-SD001-02`（`spawnRunner` 桩）+ 至少 1 条真实子进程回收用例；`state.ts` 使用真实临时 FS | 证明作用域/并发占位/重启护栏/3 条 RPC 契约、互斥/取消/45s 强杀/真实回收、全链路脱敏与无自锁迁移回滚；Mock 桩**不证明**真实 `pi`/`grok` 输出或 Paseo daemon 真实回合注入 | `/Users/didi/paseo-plugins/session-dock/tests/{auto-steer,summarizer,redact,state-migration}.test.ts` |
| `personal-core` 守护脚本（跨仓直接修改） | `/Users/didi/.gemini/config/plugins/personal-core/scripts/personal_core_guard.py` `_is_paseo_dispatched_child()` | **层 2 · Python 单测**（`Python 3.14.7` `unittest`） | 真实临时 JSON 文件 + 进程内 `os.environ`（`PASEO_HOME`、`PASEO_AGENT_ID`、`PERSONAL_CORE_SUBAGENT_DOCK_STATE` 隔离） | 证明 `PASEO_HOME` 优先读 `session-dock/state.json`、回退旧路径及升级→回滚→再升级映射识别与汇报去重；不替代实际 hook 触发 | `/Users/didi/.gemini/config/plugins/personal-core/tests/test_personal_core_guard.py` |
| `session-dock` 客户端 UI 与回归（扩展/迁移） | `client/web.ts`、`client/timeline-monitor.ts`、`index.client.tsx`、`client/settings-screen.tsx` | **层 3 · 客户端 DOM & 1621 行回归**（`node --import tsx --test`，沿用现有轻量 Mock DOM，不引入 `vitest`/`jsdom`） | `MOCK-SD001-03`（Mock DOM 元素、`localStorage` 桩、Mock `PluginPaseoApi`）；原有 1621 行按基线运行 | 证明 `.sd-card` 单卡结构、`pillVisible`/`cardExpanded` 3 级状态机、`session-dock:ui:v1:<agentId>`、`session-dock.trigger-steer` RPC 绑定、双代次与 `(turnId, callId)` 合并、`try-catch` 降级与原有功能零退化；不证明真实浏览器排版/CSS/加载 | `/Users/didi/paseo-plugins/session-dock/tests/{agent-store,subagents,timeline-and-server,timeline-monitor}.test.ts` |
| `session-dock` 真实运行态（CLI + 隔离 Paseo Web UI） | 本机 `pi`/`grok` CLI + **隔离专用 `PASEO_HOME`/独立端口/临时工作区** Paseo Web UI（`http://127.0.0.1:<e2ePort>`） | **层 4 · 真实 CLI 冒烟 & 真浏览器 E2E**（`e2e` 技能 + `chrome-devtools` MCP） | **全真实依赖**（真实本机 `pi`/`grok`、独立隔离 Paseo daemon、真实浏览器渲染与设置持久化） | 证明插件真实加载、manifest/指纹核验、零叠层排版、真实摘要闭环、Settings 生效、`UNK-01/02` 实测、无残留清理与零控制台异常（共享宿主受限则自动 Steer 子项标未测） | `/Users/didi/paseo-plugins/session-dock/docs/e2e-evidence/`（或 `$BB_THREAD_STORAGE` + 服务证据索引） |

> 注：本需求无独立 BFF 服务；Mobile 原生端维持现有时间线卡片渲染且不做 HUD 扩展（`01` §1.2），仅以兼容基线确保不报错。

```mermaid
flowchart TB
    L1["层1: shared/hud-rules.ts 纯函数单测 (真实, 零Mock)"] --> E1["规则阈值/打转/豁免/200条 p50<5ms"]
    L2A["层2: auto-steer / summarizer / redact / state 单测"] --> M1["Mock 接缝 + 真实子进程回收 + 临时FS升级回滚"]
    L2B["层2: personal_core_guard.py unittest"] --> M2["临时状态文件 + PASEO_HOME 隔离"]
    L3["层3: 客户端 DOM + 原有1621行迁移回归"] --> M3["轻量 Mock DOM / localStorage / PluginPaseoApi"]
    L4A["层4: 本机真实 pi / grok CLI 冒烟"] --> R1["pi 零残留 + grok 定向清理 + JSON输出 (UNK-01)"]
    L4B["层4: 隔离 PASEO_HOME 真浏览器 E2E"] --> R2["唯一.sd-card/旧卡复现降级/摘要闭环/RPC+自动Steer (UNK-02)"]
    M1 -.->|"不能证明真实CLI/Daemon注入"| L4A
    M3 -.->|"不能替代真实浏览器渲染与布局"| L4B
```

### 1.2 需求、风险与用例追溯

| REQ / AC | IMP / RISK | CONTRACT / DEC（v1.2） | 服务入口 | TC 清单与优先级依据 | DATA / MOCK / 真实依赖 | 遗漏或裁剪理由 / 责任人 |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-SD001-01` / `AC-SD001-01` / `GOAL-01` | `IMP-SD001-01` / `RISK-SD001-05` | `DEC-SD001-02`、`CONTRACT-SD001-04` | 客户端 UI（DOM + Web E2E） | `TC-SD001-12`（P0）、`TC-SD001-17`（P0） | `DATA-SD001-03`、`MOCK-SD001-03`、隔离 Paseo Web | 无裁剪；`fe` + `qa` |
| `REQ-SD001-02` / `AC-SD001-02` / `GOAL-02` / `RULE-01,02` | `IMP-SD001-02` / `RISK-SD001-05,06` | `DEC-SD001-03` | `shared/hud-rules.ts`、`client/timeline-monitor.ts` | `TC-SD001-01`（P0）、`TC-SD001-02`（P0）、`TC-SD001-03`（P1）、`TC-SD001-14`（P1） | `DATA-SD001-01`、`DATA-SD001-02`（零 Mock 纯函数 + `MOCK-SD001-03`） | 无裁剪；`fe` + `qa` |
| `REQ-SD001-03` / `AC-SD001-03` | `IMP-SD001-01` | `DEC-SD001-02` | `index.client.tsx`、Web E2E | `TC-SD001-13`（P0）、`TC-SD001-17`（P0） | `DATA-SD001-03`、`MOCK-SD001-03`、隔离 Paseo Web | 无裁剪；`fe` + `qa` |
| `REQ-SD001-04` / `AC-SD001-04` | `IMP-SD001-03` / `RISK-SD001-01,02` | `DEC-SD001-01` | `server/state.ts`、`personal_core_guard.py`、Web E2E | `TC-SD001-08`（P0）、`TC-SD001-09`（P0）、`TC-SD001-17`（P0） | `DATA-SD001-04`（临时目录生命周期数据）、隔离旧插件基线 | 不保留旧兼容壳，历史卡片复现与降级在 `TC-SD001-17` 验收；`rd` + `qa` |
| `REQ-SD001-05` / `AC-SD001-05` / `RULE-03` | `IMP-SD001-04` / `RISK-SD001-03,07` / `UNK-02` | `DEC-SD001-04`、`CONTRACT-SD001-01,02,03` | `server/auto-steer.ts`、`index.server.ts`、HUD/Settings E2E | `TC-SD001-04`（P0）、`TC-SD001-05`（P0）、`TC-SD001-10`（P0）、`TC-SD001-12`（P0）、`TC-SD001-18`（P0）、`TC-SD001-19`（P0） | `DATA-SD001-05`、`MOCK-SD001-01`、隔离 Paseo AgentRuntime | 若共享宿主受限，仅 `TC-SD001-19` 自动 Steer 子项标 `未测/受限于共享宿主`；`rd` + `qa` |
| `REQ-SD001-06` / `AC-SD001-06` / `GOAL-03` / `RULE-04` | `IMP-SD001-05` / `RISK-SD001-04` / `UNK-01` | `DEC-SD001-05`、`CONTRACT-SD001-01,02,03,05` | `server/summarizer.ts`、`server/redact.ts`、本机 CLI | `TC-SD001-06`（P0）、`TC-SD001-07`（P0）、`TC-SD001-10`（P0）、`TC-SD001-16`（P0）、`TC-SD001-18`（P0） | `DATA-SD001-06`、`MOCK-SD001-02`、真实 `pi`/`grok` CLI | 无裁剪；`rd` + `qa` |
| `REQ-SD001-07` / `AC-SD001-07` / `GOAL-04` | `IMP-SD001-06` / `RISK-SD001-05` | `DEC-SD001-02`、`CONTRACT-SD001-04` | `session-dock/tests/`、`client/web.ts` | `TC-SD001-11`（P0）、`TC-SD001-15`（P0） | `DATA-SD001-07`、`MOCK-SD001-03` | 无裁剪；`fe` + `qa` |
| `REQ-SD001-08` / `AC-SD001-08` | `SRC-05` | `DEC-SD001-02,04`、`CONTRACT-SD001-02,03,04` | `client/timeline-monitor.ts`、`client/web.ts`、`client/ui-state.ts`、`server/auto-steer.ts`、`server/rpc.ts` | `TC-SD001-20`（P0）、`TC-SD001-21`（P0）、`TC-SD001-22`（P0）及阶段 A 服务端用例（`TC-SD001-04,10` 扩展） | `MOCK-SD001-01,03` | 无裁剪；`rd` + `qa` |

## 2. 环境、版本与可复跑执行设计

| ENV ID / 服务 | actual worktree / 需求分支 | 计划环境、入口与访问前提 | 部署版本/包/build/前端资产指纹取证方法 | 客户端/浏览器/时区/依赖版本 | 授权范围与隔离限制 |
| --- | --- | --- | --- | --- | --- |
| `ENV-SD001-UNIT` / `session-dock` 单测（层 1–3） | `/Users/didi/paseo-plugins/session-dock`（实施分支/worktree） | 本机 Node 测试运行器，无网络与 daemon 依赖 | `git rev-parse HEAD && git status --short`；读取 `session-dock/paseo-plugin.json` | Node `v23.10.0`、npm `10.9.2`、`tsx ^4.23.15`、`typescript ^5.9.3`、`zod ^4.4.3`、`@getpaseo/plugin 0.17.5`、时区 `Asia/Shanghai` | 只读写 `os.tmpdir()/sd001-*` 临时目录；严禁读写真实 `~/.paseo/plugin-data/session-dock/state.json` |
| `ENV-SD001-PY` / `personal-core`（层 2） | `/Users/didi/.gemini/config/plugins/personal-core` | 本机 `python3 -m unittest` | `shasum -a 256 scripts/personal_core_guard.py` | `Python 3.14.7`、时区 `Asia/Shanghai` | 使用 `tempfile.TemporaryDirectory()` 与 `PASEO_HOME`/子环境隔离；不触碰真实 `~/.paseo/plugin-data/` |
| `ENV-SD001-LIVE` / 隔离宿主真实 CLI + Paseo Web UI（层 4） | `/Users/didi/paseo-plugins` + **隔离专用 `PASEO_HOME`**（`/tmp/sd001-e2e-<runId>/paseo-home`）、**独立端口**（如 `16767`）、**临时测试工作区**（`/tmp/sd001-e2e-<runId>/workspace`） | 本机 `/Users/didi/.local/bin/pi`、`/Users/didi/.grok/bin/grok`、隔离 Paseo daemon Web UI `http://127.0.0.1:<e2ePort>` | 启动后核验加载 `manifest`（`id === "session-dock"`）、代码指纹（`HEAD` SHA 与 `paseo-plugin.json`）、Settings 默认值，以及 `pi --version && grok --version`；**仅保存脱敏后的必要配置字段（禁输出整份宿主配置防凭据泄露）** | macOS 本机 Chrome（经 `chrome-devtools` MCP + `e2e` 技能） | **严格隔离规则**：① 首选在隔离 `PASEO_HOME` + 独立端口 + 临时工作区运行全部 E2E；② **若环境确实受限只能共用日常宿主（`127.0.0.1:6767`），则严禁打开全局 `autoSteerEnabled`，自动 Steer 真实 E2E 子项记为 `未测/受限于共享宿主`，绝不拿手动直发顶替**；③ 记录按 ID 测试数据与原值，清理前后核对仅归档本次 `createdIds` 并停止隔离 daemon |

### 2.1 Runner 方案设计

| 字段 | 设计内容（Node 工程 `session-dock`） | 设计内容（Python 守护脚本 `personal-core`） | 设计内容（层 4 真实 CLI & 隔离真浏览器 E2E） |
| --- | --- | --- | --- |
| runner 脚本 / 工作目录 | `/Users/didi/paseo-plugins/session-dock`（`package.json` `scripts.typecheck` & `scripts.test`） | `/Users/didi/.gemini/config/plugins/personal-core` | 工作区 `/Users/didi/paseo-plugins`（配合 `$ISOLATED_PASEO_HOME` 与临时工作区 `/tmp/sd001-e2e-<runId>/workspace`） |
| 预检命令与判定 | 在 `/Users/didi/paseo-plugins/session-dock` 下执行 `test -f package.json && test -f paseo-plugin.json && node -v && npm run typecheck`（任一失败即停止） | 在 `/Users/didi/.gemini/config/plugins/personal-core` 下执行 `python3 --version && test -f scripts/personal_core_guard.py` | 在 `/Users/didi/paseo-plugins` 下检查 `test -x /Users/didi/.local/bin/pi && test -x /Users/didi/.grok/bin/grok`，确认隔离端口 `$E2E_PORT` 空闲后以 `PASEO_HOME=$ISOLATED_PASEO_HOME` 启动隔离 daemon，校验 `curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:$E2E_PORT/` 返回 `200/3xx`、加载 `manifest.id === "session-dock"`、代码指纹与 Settings 默认值（若无法隔离须先判定共享宿主受限并禁止开启 `autoSteerEnabled`） |
| seed 命令及输入 | 层 1–3 由各 `*.test.ts` 的 `beforeEach` 基于固定 `runId` + `mkdtempSync` 确定性构造，无需外部 seed | `unittest` `setUp()` 创建临时目录与各阶段 `state.json` fixture | 将仅含必要非敏感字段的基线快照（加载 `manifest`、插件 Settings 7 项原值、测试前 `agents.list` IDs、`~/.pi/agent/sessions` 与 Grok 会话列表）写入 `$BB_THREAD_STORAGE/sd001-e2e-<runId>/baseline-sanitized.json`；旧卡前置先用旧插件 `e4a2778` 在隔离 `PASEO_HOME` 造 1 条落盘旧卡后再切新插件 |
| stub 安装/验证命令 | N/A（层 1 零 Mock；层 2/3 使用 `node:test` 内存注入与 `MOCK-SD001-01..03`） | N/A（进程内 `unittest.mock.patch.dict(os.environ, ...)`） | N/A（层 4 严禁使用 Mock，全真实依赖） |
| 用例执行命令 | `cd /Users/didi/paseo-plugins/session-dock && npm run typecheck && node --import tsx --test tests/*.test.ts` | `cd /Users/didi/.gemini/config/plugins/personal-core && python3 -m unittest discover -s tests -v` | 1) CLI 冒烟直调 `pi`/`grok` 隔离参数并核查 `pi` 零新增 & `grok` 定向清理；2) `e2e` 技能 + `chrome-devtools` MCP 在 `http://127.0.0.1:$E2E_PORT` 执行 `TC-SD001-17..19` |
| 超时 / 并发 / 重试 | `node:test` 单测默认 30s 超时（`summarizer` 超时用例短参数注入 `timeoutMs=80`，真实子进程回收用例 `< 2s`）；禁 `--test-concurrency` 盲重试掩盖失败 | 单测超时 `< 2s`，零重试 | **浏览器 UI 等待与服务端业务时钟分别计时**：① `chrome-devtools` UI 元素/DOM 稳定等待上限 `15s`；② 服务端业务时钟各自独立运行（自动 Steer 巡检 `15s`、跨回合冷却 `300s`、摘要定时 `180s`/结束防抖 `10s`/CLI 强杀 `45s`+`500ms`）；失败保留控制台与截图现场，不自动重跑掩盖 |
| cleanup 与恢复命令 | `afterEach` 还原权限并删除 `os.tmpdir()/sd001-*` 临时目录 | `tearDown()` `shutil.rmtree(self.tmp_dir)` | 按 `manifest.createdIds` 停止并归档测试会话/子 Agent，校验 `agents.list` 不再存在新建 ID；还原隔离/测试前记录的 Settings 原值；停止隔离 Paseo daemon 并核对端口释放与无残留 `pi`/`grok` 子进程；删除 `/tmp/sd001-e2e-<runId>` 过程目录 |
| 输出 / 退出码 | 标准 TAP/spec 退出码 `0`；报告输出至 `$BB_THREAD_STORAGE/session-dock-tests.log` | `unittest` 退出码 `0`，日志落 `$BB_THREAD_STORAGE/personal-core-py.log` | 截图、console 日志、脱敏基线/清理前后核对表、CLI stdout/stderr 落 `$BB_THREAD_STORAGE/sd001-e2e-<runId>/` |
| 复跑判定 | 固定输入/伪造时钟复跑结果完全一致；独立临时目录无跨次污染 | 同上 | 新 `runId` 隔离 `PASEO_HOME`/端口/工作区，前次清理前后对比已核对 |

## 3. DATA：数据构造、隔离与精确清理

### 3.1 数据集矩阵

| DATA ID | 用途 / AC 或 RISK | 构造来源与方法 | 必须精确定义的特征值 | 归属服务 / 隔离边界 | TC / 清理方式 |
| --- | --- | --- | --- | --- | --- |
| `DATA-SD001-01` | 5 类 HUD 规则序列（`AC-SD001-02`、`RISK-SD001-06`） | 内存构造 `AgentTimelineItem[]` + 固定 `nowMs = 1796000000000`（`2026-11-29T08:53:20.000Z`） | 停滞 `now - lastActivityAt` 取 `599_999ms`/`600_000ms`（无运行工具）与 `2_699_999ms`/`2_700_000ms`（有运行工具）；`firstSeenAt` 差 `19_999ms`/`20_000ms`；失败计数器 `1`/`2` 次及同 key `completed` 清零；`TEST_COMMAND_RE` 3 态串含 `token=secret1234`；`todo` `in_progress` 无关键词重合 12 步 + **无 `tool_call` 记录负例**；固定 200 条评估样本 | `session-dock` 纯内存 | `TC-SD001-01,03`；纯内存随进程释放 |
| `DATA-SD001-02` | 4 模式打转与豁免序列（`AC-SD001-02`、`RISK-SD001-06`） | 内存构造 `AgentTimelineItem[]` + 递增 `timestamp` | `same×4`（间隔 `5s`）；`pingpong`（12 步内 A/B 交替）；`rotation`（16 步内 3–4 变体）；`contract×3`（连续 `other`/`shell` 契约失配）；慢间隔 `30_000ms` 豁免 vs `same×30`/`60m` 兜底；`sleep 5` / `tail -f` / `wait` 轮询豁免；`name: "other"` 归一化 | `session-dock` 纯内存 | `TC-SD001-02`；纯内存随进程释放 |
| `DATA-SD001-03` | 客户端 UI 状态与异常数据（`AC-SD001-01,03,07`、`RISK-SD001-05`） | 内存构造 `SubagentSnapshotLike[]`、畸形 `AgentTimelineItem`（抛错 getter/非法时间戳）与 `localStorage` 键 | 唯一键 **`session-dock:ui:v1:<agentId>`**（JSON `{ manualState, dismissedIssueKeys: string[], updatedAt }`，去重上限 `16` 个；缺失或非数组字段安全规范化为 `[]`）；`status: "idle"`/`"running"`；`todo` 分含 **`pending`** 与 `in_progress`；多 `highSeverityIssue` 并存（`looping`+`stuck`+`repeat_fail`）vs 提示级告警（`⏱`/`⚠`）；畸形 item 触发 `evaluateSessionHud` 异常 | `session-dock` 客户端（内存 + Mock `localStorage`） | `TC-SD001-12..15`；`afterEach` 清空 Mock DOM 与 Mock `localStorage` |
| `DATA-SD001-04` | 状态迁移、回滚生命周期与跨仓读取（`AC-SD001-04`、`RISK-SD001-01,02`） | `mkdtempSync` 创建隔离目录 `legacyDir`（`subagent-dock/state.json`）与 `targetDir`（`session-dock/state.json`）及模拟 `PASEO_HOME` | 含 `version: 1`、`dispatchedChildren`、`reportedTurns`、`autoSteerRecords`；边界样本：空文件、损坏 JSON `"{broken"`、只读目录 `0o500`/`0o400` 模拟 `EACCES`、误设 `PERSONAL_CORE_SUBAGENT_DOCK_STATE` 指向旧备份前置拦截；多阶段数据集：「初始旧态 `child-0/turn-0` → 升级新写入 `child-1/turn-1` → 回滚原子写入校验失败中断与重试 → 回滚归档 `.rollback-*.bak` → 旧写入 `child-2/turn-2` → 再升级合并 `child-0..2/turn-0..2`」 | `session-dock` + `personal-core` 隔离临时目录 | `TC-SD001-08,09`；`finally` 还原 `0o700` 权限并递归删除 `tmpDir` |
| `DATA-SD001-05` | 自动 Steer 护栏与 RPC 数据（`AC-SD001-05`、`RISK-SD001-03`） | 内存构造顶层主会话/子 Agent/后台/内部/等权限会话快照与模拟时钟 `nowMs` | 真实 SDK 字段：`activeTurn: { turnId: "turn-A" \| "turn-B" \| "turn-C", startedAt: string \| null } \| null`、`pendingPermissions: AgentPermissionRequest[]`（`[]` vs `[{ id: "perm-1", ... }]`）；历史旧 `turnId`；`cooldownSec: 300`（`300..3600`）、`maxPerTurn: 2`（`1..2`）；`autoSteerRecords` 含 `"inflight"` / `"sent"` / `"failed"` 样本；`parentAgentId: null \| "lead-1"`；明确拒绝错 vs 结果未知超时；外部注入文本；3 条 RPC 合法/业务拒绝/SDK Zod 畸形载荷 | `session-dock` 服务端内存 | `TC-SD001-04,05,10`；纯内存随进程释放 |
| `DATA-SD001-06` | 摘要输入含敏感串、高噪声与伪造 SHA（`AC-SD001-06`、`RISK-SD001-04`、`UNK-01`） | 多片段文本、`>10KB` 长日志、6 类凭据样本 + 嵌套/自由文本伪造 SHA JSON | 含 `sk-proj-...`、`Bearer eyJ...`、**裸 `token=my_secret_9876`**、`password=...`、`Cookie: ...`、RSA 私钥；Stdout 样本含顶层 `code_version`、嵌套 `review_findings[0].commit_sha`、自由文本 `"基于 commit 9f8e7d6c5b4a 已核验"` 与模型返回回显 `token=leak_999` | `session-dock` 服务端内存 / 层 4 真实 CLI 只读输入 | `TC-SD001-06,07,16`；层 4 清理临时输入与本次 Grok 残留 |
| `DATA-SD001-07` | 既有 1621 行回归与隔离 E2E 真会话（`AC-SD001-07`、`UNK-02`） | 迁移自 `subagent-dock/tests/` 的原有 fixture + 隔离 `PASEO_HOME` 下测试会话 `[SD001-E2E-<runId>]-*` | 原有 `agent-store` 294 行、`subagents` 292 行、`timeline-and-server` 1035 行全量输入；旧基线 `e4a2778` 落盘旧卡会话；只读高置信打转/失败告警种子（重复读不存在路径 4 次以上，间隔 `< 30s`） | `session-dock` 临时目录 / 隔离 Paseo 测试会话 | `TC-SD001-11,17,18,19`；层 4 记录精确 `agentId` 至 manifest 并于结束时归档 + 恢复原值 + 停隔离 daemon |

### 3.2 每个 DATA 的关键构造与清理契约

- **`runId` 与命名空间**：单测统一使用 `runId = "sd001-unit-<timestamp>"` 与 `os.tmpdir()/sd001-<runId>-<tcId>` 独占临时目录；层 4 E2E 使用 `runId = "sd001-e2e-<YYYYMMDD-HHmmss>"`，所有新建测试会话标题固定带前缀 `[SD001-E2E-${runId}]`，manifest 落盘 `$BB_THREAD_STORAGE/sd001-e2e-${runId}/manifest.json`（含 `isolatedPaseoHome`、`e2ePort`、`createdIds` 精确 `agentId` 数组、测试前 `agents.list` 基线 IDs、**仅含插件非敏感 7 字段的脱敏 Settings 原值快照**——**严禁保存整份宿主配置或任何凭据**）。
- **幂等与防误删约束**：所有测试严格禁止写死操作真实 `~/.paseo/plugin-data/session-dock/state.json` 或 `~/.paseo/plugin-data/subagent-dock/state.json`；层 4 清理仅归档 `manifest.createdIds` 中明确记录的 `agentId` 并停止隔离 daemon，清理后核对 `agents.list` 与基线一致、Settings 还原为原值；`TC-SD001-16` 仅定向清理本次 Grok 临时目录与本次新生成会话记录，**严禁触碰用户既有 Grok 会话**；即使测试失败，`finally` 清理仍必须执行。

## 4. MOCK：优先复用接缝，区分源码与运行时影响

所有 Mock 严格通过构造函数/函数参数依赖注入或 `node:test` / `unittest.mock` 测试接缝实现，**禁止**在生产源码中增加 `isTest`、`NODE_ENV === "test"` 或暗置后门开关。

### 4.1 MOCK 清单与契约

| MOCK ID / 工具 | 对应层与 TC | 挂载方式与源码接缝（`03` §7） | 模拟响应与故障类型 | 命中验证与负断言 | 不能证明的边界（须层 4 补测） |
| --- | --- | --- | --- | --- | --- |
| `MOCK-SD001-01` / `MockPaseoServer` | 层 2：`TC-SD001-04,05,10` | 通过 `createAutoSteerController({ paseo, stateStore, now })` 与 `index.server.ts` RPC 注册工厂注入 `PaseoServerLike`（缓存 `PaseoApi`） | 1) 对齐 SDK 真实快照 `activeTurn: { turnId, startedAt } \| null`、`pendingPermissions: AgentPermissionRequest[]` 与 `handle.refresh()`/`reload()` 计数器；2) 受控 deferred `timeline.refetch`/`handle.refresh`/`send`（模拟异步切换 `activeTurn.turnId` 与投递 `"inflight"` 后回写 `"sent"` 前进程重载）；3) 明确拒绝失败（`Agent stopped`）vs 结果未知超时（`ETIMEDOUT`）；4) 完整模拟 3 条注册 RPC（含 SDK `input` Zod 拒绝与 `output` Schema 校验） | 断言**真实 `sendCalls.length`**、`refreshCalls >= 1` 与 **`reloadCalls === 0`**、精确 `opts.activeTurnBehavior === "steer"`、**负断言** `!("sourceAgentId" in opts)` 及不拼接外部文本；断言 `"inflight"` 占位重载绝不重发 | 不能证明 Paseo `>=0.17.5` 真实运行中回合中断注入与时间线展示效果（由 `TC-SD001-19` 补测） |
| `MOCK-SD001-02` / `MockSpawnRunner` | 层 2：`TC-SD001-06,07` | 通过 `createSessionSummarizer({ spawnRunner, cleanupGrokSession, timeoutMs, killGraceMs, now })` 注入（另有 1 条使用真实 Node 子进程的回收用例） | 1) 正常输出含顶层 `code_version`、嵌套 `commit_sha`、自由文本 SHA 及意外回显 `token=leak` 的 JSON；2) `turn.after` 尾窗含 A/B 两回合条目及运行中多次新活动水位递增；3) 挂起进程测试 `SIGTERM`→`SIGKILL` 及延迟 `close`/延迟清理锁保持 | 断言 `resolveEffectiveSummaryModel`、精确 `spawn` argv、`GROK_MEMORY=0`/`GROK_SESSION_SEARCH=0`、全链路脱敏（含日志）、A/B 隔离、水位采样与至多 1 次延后重跑、`runGeneration` 取消丢弃、真实子进程已回收不可达及 `spawnCalls` 互斥 | 不能证明真实 `pi`/`grok` 模型在高噪声上下文下的 JSON 遵循率与本机目录零残留（由 `TC-SD001-16` 补测） |
| `MOCK-SD001-03` / `MockDomAndClientApi` | 层 3：`TC-SD001-11..15` | 测试文件内构建轻量 `MockDocument`/`MockElement`、`MockStorage` 与 `PluginPaseoApi`（含 `rpc.call` 捕获）桩注入 `syncSubagentDock`、`TimelineMonitor` 与状态机函数 | 1) `timeline.refetch` 与 `subscribe` 流（含同 `(turnId, callId)` 终态后滞后 `"running"` 事件、非法时间戳、`replacement` 跨 `epoch` 与 `subscription_restored` 同 `epoch` 重叠事件、A 切 B 后延迟成功/失败回包）；2) `localStorage` 读写、`dismissedIssueKeys: string[]`（上限 `16`）与 `QuotaExceededError`；3) 畸形 item 抛 `TypeError` | 断言 `document.querySelectorAll(".sd-card").length === 1`、0 子 Agent 时不渲染 `.sd-list`、手动 Steer 按钮绑定 `session-dock.trigger-steer` RPC、`dismissedIssueKeys` 多告警并存保持收起与新告警破窗、终态单调不倒退及 `replacement` 旧代次隔离；负断言无第二张 `.sd-card` | 不能证明 Chromium/Electron 中实际 CSS 变量、`flex` 布局宽度对齐及 Paseo Host 插件加载生命周期（由 `TC-SD001-17,18` 补测） |

## 5. TC：详细用例设计

> 编号约定：本节所有测试执行证据计划统一使用 `EVID-SD001-RUN-01..19`（回填至 §7 执行记录），与 `02` §4.1 的阶段 0 设计前取证编号 `EVID-SD001-01..04` 严格区分。

### 5.1 用例索引

| TC ID | 层级 / 归属入口 | 场景与优先级依据 | AC / RISK / CONTRACT / DEC | DATA / MOCK 或真实依赖 |
| --- | --- | --- | --- | --- |
| `TC-SD001-01` | 层 1 / `shared/hud-rules.ts` | 5 类 HUD 规则阈值、运行中子 Agent 抑停、无工具不报漂移与测试三态脱敏首行（P0） | `AC-SD001-02`、`RULE-01`、`RISK-SD001-06`、`DEC-SD001-03` | `DATA-SD001-01` / 零 Mock |
| `TC-SD001-02` | 层 1 / `shared/hud-rules.ts` | 4 模式打转检测（`same`/`pingpong`/`rotation`/`contract`）与 30s/轮询豁免（P0） | `AC-SD001-02`、`RULE-02`、`RISK-SD001-06`、`DEC-SD001-03` | `DATA-SD001-02` / 零 Mock |
| `TC-SD001-03` | 层 1 / `shared/hud-rules.ts` | 200 条固定 timeline 样本单次评估 `p50 < 5ms` 性能基准（P1） | `REQ-SD001-02`、`GOAL-02` | `DATA-SD001-01` / 零 Mock |
| `TC-SD001-04` | 层 2 / `server/auto-steer.ts` | 自动 Steer 开关、作用域过滤（跳过普通子 Agent/`pendingPermissions.length>0`/`activeTurn===null`/旧 `turnId`/后台/内部）、`refresh()` 禁用 `reload()` 与禁 `sourceAgentId`（P0） | `AC-SD001-05`、`RULE-03`、`RISK-SD001-03`、`DEC-SD001-04` | `DATA-SD001-05`、`MOCK-SD001-01` |
| `TC-SD001-05` | 层 2 / `server/auto-steer.ts` | 并发占位、发前 `"inflight"` 占位后未回写 `"sent"` 即重载保守恢复、跨回合 `300s` 冷却、`2` 次上限、异步换回合与真实 `sendCalls`（P0） | `AC-SD001-05`、`RULE-03`、`RISK-SD001-03`、`DEC-SD001-04` | `DATA-SD001-05`、`MOCK-SD001-01` |
| `TC-SD001-06` | 层 2 / `server/summarizer.ts` | 只切 runner 自动解析 `grok-4.7`+`low`、精确 `spawn` argv、allowlist 校验与嵌套/自由文本伪造 SHA 清洗（P0） | `AC-SD001-06`、`GOAL-03`、`DEC-SD001-05`、`CONTRACT-SD001-05` | `DATA-SD001-06`、`MOCK-SD001-02` |
| `TC-SD001-07` | 层 2 / `server/summarizer.ts` & `redact.ts` | 全链路脱敏（含裸 `token=`）、A/B 同窗回合隔离、水位采样与单次延后重跑、`runGeneration` 取消、45s/500ms 强杀与真实子进程回收（P0） | `AC-SD001-06`、`GOAL-03`、`RISK-SD001-04` | `DATA-SD001-06`、`MOCK-SD001-02` + 真实子进程 |
| `TC-SD001-08` | 层 2 / `server/state.ts` | 首次直接 `updateState` 无自锁、覆盖变量前置拦截、交接失败中断不归档安全重试与「升级→新写入→回滚→旧写入→再升级」闭环（P0） | `AC-SD001-04`、`RISK-SD001-01`、`DEC-SD001-01` | `DATA-SD001-04` / 临时 FS |
| `TC-SD001-09` | 层 2 / `personal_core_guard.py` | 尊重 `PASEO_HOME`、生产误设旧覆盖变量告警拦截、优先读新路径/回退旧路径及升级→回滚→再升级两张映射识别与汇报去重（P0） | `AC-SD001-04`、`RISK-SD001-02`、`DEC-SD001-01` | `DATA-SD001-04` / Python `unittest` |
| `TC-SD001-10` | 层 2 / `shared/settings.ts` & `index.server.ts` | Settings 锁定边界、3 条 RPC 统一 `assertEligibleMainAgent`、SDK 拒参 vs 业务错、时序切回合拒绝与完整 output Schema 校验（P0） | `AC-SD001-05,06`、`CONTRACT-SD001-01,02,03` | `DATA-SD001-05`、`MOCK-SD001-01` |
| `TC-SD001-11` | 层 3 / `session-dock/tests/` | 原有 1621 行单测全量迁移回归 + `tsc --noEmit`（P0） | `AC-SD001-07`、`GOAL-04`、`IMP-SD001-06` | `DATA-SD001-07` / 既有测试桩 |
| `TC-SD001-12` | 层 3 / `client/web.ts` | 单卡片 `.sd-card`（0 子 Agent 仅渲染 `.sd-hud-section`、移除 `.sd-list` 矛盾）、手动按钮绑定 `session-dock.trigger-steer` RPC 与 `N/2` 徽标（P0） | `AC-SD001-01,05`、`GOAL-01`、`CONTRACT-SD001-03,04` | `DATA-SD001-03`、`MOCK-SD001-03` |
| `TC-SD001-13` | 层 3 / `index.client.tsx` | `pillVisible`/`cardExpanded` 分离、四展开条件各自为真、`pending` Todo、空闲回看跨 tick、`dismissedIssueKeys`（上限 `16`）多告警并存折叠 vs 新告警破窗（P0） | `AC-SD001-03`、`DEC-SD001-02` | `DATA-SD001-03`、`MOCK-SD001-03` |
| `TC-SD001-14` | 层 3 / `client/timeline-monitor.ts` | `(turnId, callId)` 合并、`replacement` 清旧/`subscription_restored` 补拉、终态单调不倒退、A 切 B 丢弃、无效时间戳、旧 `turnId` 隔离与 `<=6s`（P1） | `AC-SD001-02`、`GOAL-02`、`RISK-SD001-05,06` | `DATA-SD001-01,03`、`MOCK-SD001-03` |
| `TC-SD001-15` | 层 3 / `client/web.ts` | 畸形 timeline 与渲染异常外层 `try-catch` 降级保护（`.sd-list` 与输入区不崩溃）（P0） | `AC-SD001-07`、`GOAL-04`、`RISK-SD001-05` | `DATA-SD001-03`、`MOCK-SD001-03` |
| `TC-SD001-16` | 层 4 / 本机真实 `pi` & `grok` CLI | 真实 `pi` 零会话残留与 `grok`（`grok-4.7` `low`）定向清理不误删用户既有记录，及 `UNK-01` JSON 校验（P0） | `AC-SD001-06`、`GOAL-03`、`UNK-01` | `DATA-SD001-06` / 真实 CLI |
| `TC-SD001-17` | 层 4 / 隔离 Paseo Web UI E2E | 旧插件造卡→切换新插件→旧卡降级、唯一 `.sd-card`、显式归档全部子 Agent 回到 0 子列表与胶囊回看零报错（P0） | `AC-SD001-01,03,04,07`、`GOAL-01` | `DATA-SD001-07` / 隔离 Paseo Web |
| `TC-SD001-18` | 层 4 / 隔离 Paseo Settings & 摘要闭环 E2E | Settings 默认态、只切 `pi`/`grok` 自动解析有效模型并走通真实 timeline → runner → HUD 四态闭环（P0） | `AC-SD001-05,06`、`CONTRACT-SD001-01` | `DATA-SD001-07` / 隔离 Paseo Web |
| `TC-SD001-19` | 层 4 / 隔离 Paseo 运行会话 Steer E2E | 确定性活跃回合保持/释放 + 结构化日志 `{ agentId, turnId, source }` 实证手动 `"manual"` 与隔离巡检 `"poll"` 双通道（`UNK-02`）（P0） | `AC-SD001-05`、`UNK-02`、`RISK-SD001-07` | `DATA-SD001-07` / 隔离 AgentRuntime |
| `TC-SD001-20` | 层 3 / `client/timeline-monitor.ts` | 客户端子 Agent 监控：全套 HUD 规则（`activeSubagents: []` 不抑停）、5s 重算、仅订阅 `running`/`initializing` 非后台未归档子 Agent、结束释放保留结果且丢弃迟到事件、切主会话清理、`triggerSteer` 传子 `agentId` + `expectedTurnId`（P0） | `AC-SD001-08`、`REQ-SD001-08` | `MOCK-SD001-03` |
| `TC-SD001-21` | 层 3 / `client/web.ts` | 行内徽标（`.sd-row-alert-badge`）、`subagentSummaries` 摘要、仅 `status==="running"` 且有告警显示 `.sd-row-steer-btn`（不冒泡、无自动纠偏徽标）、`.sd-header` 与 `.sd-hud-section` 汇总子告警（P0） | `AC-SD001-08`、`CONTRACT-SD001-04` | `MOCK-SD001-03` |
| `TC-SD001-22` | 层 3 / `client/ui-state.ts` | 主会话判定 `isMainDockAgent`（子 Agent 禁渲染 Dock/胶囊）与告警聚合 `aggregateDockAlertState`（`subagent:<id>:<key>` 隔离、汇总计数、高危破窗展开与折叠保持）（P0） | `AC-SD001-08`、`DEC-SD001-02` | `MOCK-SD001-03` |

### 5.2 完整用例卡

#### `TC-SD001-01` · `shared/hud-rules.ts` 5 类 HUD 规则阈值与运行中子 Agent 抑停

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-01` / `v1.1` / `shared/hud-rules.ts` 5 类 HUD 规则阈值、运行中子 Agent 抑停、无工具不报漂移与测试三态脱敏首行 |
| 归属服务 / actual worktree | `session-dock` / `/Users/didi/paseo-plugins/session-dock` |
| 入口 / 测试层级 / 网络模式 | `evaluateSessionHud()`、`hasIncompleteTodo()` / 层 1 · 单测 / 真实（零 Mock） |
| 优先级及依据 | P0（`AC-SD001-02` 核心零 Token 规则与 `RISK-SD001-06` 抑停保护） |
| AC / RISK / CONTRACT / DEC | `AC-SD001-02`、`RULE-01`、`RISK-SD001-06`、`DEC-SD001-03` |
| 环境与前置状态 | `ENV-SD001-UNIT`；无外部依赖 |
| 时钟 / seed / 并发条件 | 固定 `nowMs = 1796000000000`；单线程同步调用 |
| DATA 构造 | `DATA-SD001-01`：依次输入 ① 无运行工具 `lastActivityAt = nowMs - 599_999` vs `nowMs - 600_000`；② 有运行工具 `nowMs - 2_699_999` vs `nowMs - 2_700_000`；③ 主会话停滞超 `600_000ms` 但 `activeSubagents` 含 1 条 `status: "running"`；④ `firstSeenAt` 差 `19_999ms` vs `20_000ms` 的 `running` 工具 + 仅存在于 `refetch` 无 `firstSeenAt` 的历史工具；⑤ 同 `(name, shortLabel)` 连续失败 2 次 vs 随后新增 1 次 `completed`；⑥ `shell` 命 `npm test -- --token=secret1234` 分别呈 `running`/`completed`/`failed`；⑦ 最后一条 `todo` `in_progress: "修复登录鉴权"` + 最近 12 条 `tool_call` 标签全为 `"edit_css"` vs 最近无任何 `tool_call` 记录 |
| MOCK 桩 | 无（真实纯函数） |
| 精确请求或操作 | 调用 `evaluateSessionHud({ items, firstSeenAt, activeSubagents, agentStatus: "running", updatedAt, nowMs })` 与 `hasIncompleteTodo(items)` |
| 执行命令与步骤 | `cd /Users/didi/paseo-plugins/session-dock && node --import tsx --test tests/hud-rules.test.ts` |
| 预期响应 / 断言 | ① `599_999ms` 无 `⏸`，`600_000ms` 输出 `⏸`（`stuck`，归为高等级告警）；② 有运行工具 `2_699_999ms` 无 `⏸`，`2_700_000ms` 输出 `⏸`；③ 存在 `running` 子 Agent 时**不输出 `⏸`**；④ `20_000ms` 输出 `⏱ <tool> 20s`，历史无 `firstSeenAt` 工具**不输出 `⏱`**；⑤ 连续 2 次失败输出 `✗ <tool>×2 ...`（归为高等级告警），遇 `completed` 后清零；⑥ 测试命令依次输出 `◐` / `✓✓` / `✓✗` 且命令串脱敏隐藏 `secret1234` 并为单行；⑦ 有无关工具记录时输出 `⚠` Todo 漂移标识，**无工具记录时不误报 `⚠` 漂移**；`hasIncompleteTodo` 对 `pending` 与 `in_progress` 均返回 `true` |
| 预期数据 / 副作用 / 负断言 | 零副作用；负断言不修改输入 `items` 与 `firstSeenAt` Map；无工具记录不得报漂移 |
| 故障与恢复断言 | 无（纯函数） |
| 清理与恢复 | 纯内存随测试进程结束自动释放 |
| 清理失败 / 中断处置 | N/A |
| 证据计划 / EVID ID | `EVID-SD001-RUN-01` → `$BB_THREAD_STORAGE/session-dock-tests.log` |
| 判定标准 / 结论边界 | 全部 7 组精确阈值与负断言均通过；仅证明纯规则函数逻辑正确 |

#### `TC-SD001-02` · `shared/hud-rules.ts` 4 模式打转检测与豁免机制

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-02` / `v1.0` / `shared/hud-rules.ts` 4 模式循环打转检测与 30s/轮询豁免 |
| 归属服务 / actual worktree | `session-dock` / `/Users/didi/paseo-plugins/session-dock` |
| 入口 / 测试层级 / 网络模式 | `evaluateSessionHud()` / `detectLoopIssue()` / 层 1 · 单测 / 真实（零 Mock） |
| 优先级及依据 | P0（`AC-SD001-02` 与 `auto-steer` 唯一触发源准确性） |
| AC / RISK / CONTRACT / DEC | `AC-SD001-02`、`RULE-02`、`RISK-SD001-06`、`DEC-SD001-03` |
| 环境与前置状态 | `ENV-SD001-UNIT` |
| 时钟 / seed / 并发条件 | 相邻工具时间戳差分别取 `5_000ms`（正常连击）与 `30_000ms`（慢调用豁免） |
| DATA 构造 | `DATA-SD001-02`：构造 ① `same×4`（同 `name` + 同输入指纹连续 4 次，含 `name: "other"` 归一化验证）；② `pingpong`（12 步内仅 A/B 2 个指纹交替）；③ `rotation`（16 步内 3–4 个指纹循环）；④ `contract×3`（连续 3 次契约/参数拒绝）；⑤ 上述 `same×4` 但每步间隔 `30_000ms`；⑥ 同指纹连续 `30` 次（`LOOP_FINAL_SAME=30`）或持续 `>=60m`（`LOOP_FINAL_MS`）虽间隔 `>=30s`；⑦ `POLLING_TOOLS` 或 `shell` 执行 `sleep 5` / `tail -f app.log` / `paseo wait` 连续 5 次 |
| MOCK 桩 | 无（真实纯函数） |
| 精确请求或操作 | 逐组传入 `evaluateSessionHud` 验证 `liveIssues`（`kind: "looping"`）与 `issue.key` |
| 执行命令与步骤 | `cd /Users/didi/paseo-plugins/session-dock && node --import tsx --test tests/hud-rules.test.ts` |
| 预期响应 / 断言 | ①–④ 均命中 `looping`（分别对应 `same`/`pingpong`/`rotation`/`contract` 子模式）且生成稳定非空 `issue.key`；⑤ `30_000ms` 间隔不报 `looping`；⑥ 达 `LOOP_FINAL_SAME=30` 或 `60m` 兜底重新命中 `looping`；⑦ `sleep`/`tail`/轮询工具**不报 `looping`** |
| 预期数据 / 副作用 / 负断言 | 负断言：⑦ 轮询命令不得产生任何 `looping` `LiveIssue` |
| 故障与恢复断言 | N/A |
| 清理与恢复 | 纯内存自动释放 |
| 清理失败 / 中断处置 | N/A |
| 证据计划 / EVID ID | `EVID-SD001-RUN-02` → `$BB_THREAD_STORAGE/session-dock-tests.log` |
| 判定标准 / 结论边界 | 4 模式全检出且 2 类豁免 + 兜底边界全精确命中 |

#### `TC-SD001-03` · `shared/hud-rules.ts` 200 条固定样本 `p50 < 5ms` 性能基准

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-03` / `v1.1` / 200 条固定 timeline 样本单次规则评估耗时 `p50 < 5ms` 基准验证 |
| 归属服务 / actual worktree | `session-dock` / `/Users/didi/paseo-plugins/session-dock` |
| 入口 / 测试层级 / 网络模式 | `evaluateSessionHud()` / 层 1 · 基准单测 / 真实（零 Mock） |
| 优先级及依据 | P1（`01` §6 可量化 NFR：固定 200 条样本 `p50 < 5ms`） |
| AC / RISK / CONTRACT / DEC | `REQ-SD001-02`、`AC-SD001-02`、`GOAL-02` |
| 环境与前置状态 | `ENV-SD001-UNIT` |
| 时钟 / seed / 并发条件 | `performance.now()` 预热 5 次后取 50 次采样分位数 `p50` |
| DATA 构造 | 确定性生成固定 200 条混合 `tool_call`、`todo` 与 `message` 的 `AgentTimelineItem` 数组（含多组长文本与错误串） |
| MOCK 桩 | 无 |
| 精确请求或操作 | 连续调用 `evaluateSessionHud` 50 次，排序耗时数组并计算 `p50` |
| 执行命令与步骤 | `cd /Users/didi/paseo-plugins/session-dock && node --import tsx --test tests/hud-rules.test.ts` |
| 预期响应 / 断言 | 200 条固定样本单次评估 **`p50 < 5ms`**（日志记录实际 `p50` 毫秒数与样本条数 `200`） |
| 预期数据 / 副作用 / 负断言 | 无内存泄漏或全局缓存无限增长 |
| 故障与恢复断言 | N/A |
| 清理与恢复 | 自动释放 |
| 清理失败 / 中断处置 | N/A |
| 证据计划 / EVID ID | `EVID-SD001-RUN-03` → `$BB_THREAD_STORAGE/session-dock-tests.log` |
| 判定标准 / 结论边界 | 统一单一验收口径 `p50 < 5ms`（200 条固定样本）；规则端到端 `<= 6s` 呈现另由 `TC-SD001-14` 验证 |

#### `TC-SD001-04` · `server/auto-steer.ts` 开关、作用域过滤与禁 `sourceAgentId`

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-04` / `v1.2` / 自动 Steer 默认关、仅合格顶层主会话当前活跃 `activeTurn.turnId` 高置信 `looping` 触发、发前 `refresh()`（禁 `reload()`）且禁传 `sourceAgentId` |
| 归属服务 / actual worktree | `session-dock` / `/Users/didi/paseo-plugins/session-dock` |
| 入口 / 测试层级 / 网络模式 | `server/auto-steer.ts` / 层 2 · 行为单测 / `MOCK-SD001-01` |
| 优先级及依据 | P0（`RISK-SD001-03` 防误打断子 Agent/审批中会话、禁止 `reload()` 杀回合与 `sourceAgentId` 硬约束） |
| AC / RISK / CONTRACT / DEC | `AC-SD001-05`、`RULE-03`、`RISK-SD001-03`、`DEC-SD001-04` |
| 环境与前置状态 | `ENV-SD001-UNIT` |
| 时钟 / seed / 并发条件 | 注入固定 `nowMs = 1796000000000` |
| DATA 构造 | `DATA-SD001-05`：① `autoSteerEnabled: false` + 命中 `same×4`；② `autoSteerEnabled: true` + 仅命中 `stuck`（`⏸` 12m）或 `repeat_fail`；③ `autoSteerEnabled: true` + 合格顶层主会话（`parentAgentId: null`, `status: "running"`, `pendingPermissions: []`, `activeTurn: { turnId: "turn-live", startedAt: "2026-11-29T08:50:00.000Z" }`）命中 `same×4`；④ **普通子 Agent**（`parentAgentId: "lead-1"`, 非后台非内部）命中 `same×4`；⑤ `background: true` / `internal: true` / summarizer 辅助会话；⑥ **`pendingPermissions` 非空数组**（`pendingPermissions: [{ id: "perm-1", requestId: "req-1", toolName: "shell", kind: "command", status: "pending", createdAt: "2026-11-29T08:51:00.000Z" }]`）的合格主会话；⑦ **`activeTurn: null`（无活跃回合）或打转仅出现在历史旧回合而非当前 `activeTurn.turnId`** |
| MOCK 桩 | `MOCK-SD001-01`（`MockPaseoServer` 记录每次真实 `agents.ref(id).send(prompt, opts)` 入参至 `sendCalls`，并统计 `refreshCalls` 与 `reloadCalls`） |
| 精确请求或操作 | 分别驱动 `autoSteer.evaluateAndMaybeSteer(agentId)` 并核查 `sendCalls`、`refreshCalls`、`reloadCalls` |
| 执行命令与步骤 | `cd /Users/didi/paseo-plugins/session-dock && node --import tsx --test tests/auto-steer.test.ts` |
| 预期响应 / 断言 | ① `autoSteerEnabled=false`：`sendCalls.length === 0`；② `stuck`/`repeat_fail`：`sendCalls.length === 0`；③ 合格顶层主会话当前活跃 `activeTurn.turnId` 命中 `looping`：发前调用 `handle.refresh()`（`refreshCalls >= 1`）且 **`reloadCalls === 0`**，**`sendCalls.length === 1`**，`opts` 精确为 `{ activeTurnBehavior: "steer" }`，**`"sourceAgentId" in opts === false`**，且 `prompt` 为固定安全模板；④ **普通子 Agent**：`sendCalls.length === 0`；⑤ `background`/`internal`/辅助会话：`sendCalls.length === 0`；⑥ **`pendingPermissions` 非空数组（`pendingPermissions.length > 0`）**：`sendCalls.length === 0`；⑦ **`activeTurn === null` 或旧 `turnId`**：`sendCalls.length === 0` |
| 预期数据 / 副作用 / 负断言 | 负断言：任何场景下**严禁调用 `handle.reload()`（`reloadCalls === 0`）**；`opts` 不得出现 `sourceAgentId`；非顶层合格活跃主会话/非 `pendingPermissions: []`/非高置信 `looping` 绝不调用 `send` |
| 故障与恢复断言 | N/A |
| 清理与恢复 | 每用例重新实例化控制器与临时状态目录 |
| 清理失败 / 中断处置 | N/A |
| 证据计划 / EVID ID | `EVID-SD001-RUN-04` → `$BB_THREAD_STORAGE/session-dock-tests.log` |
| 判定标准 / 结论边界 | 全部 7 组真实 SDK 字段（`pendingPermissions: AgentPermissionRequest[]`、`activeTurn`、`refresh()`/`!reload()`）及 `sendCalls` 断言通过；真实运行时注入由 `TC-SD001-19` 补测 |

#### `TC-SD001-05` · `server/auto-steer.ts` 并发占位、`inflight` 落盘重载、跨回合冷却、`2` 次上限与结果未知

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-05` / `v1.2` / 并发占位、发前 `inflight` 占位后未回写 `"sent"` 即进程重载保守恢复、跨回合 `300s` 冷却、`2` 次上限、异步换回合与真实 `sendCalls` 验证 |
| 归属服务 / actual worktree | `session-dock` / `/Users/didi/paseo-plugins/session-dock` |
| 入口 / 测试层级 / 网络模式 | `server/auto-steer.ts` / 层 2 · 行为单测 / `MOCK-SD001-01` + 临时 FS `stateStore` |
| 优先级及依据 | P0（`RISK-SD001-03` 防并发双发、已投递未回写即重载重发、重启重置轰炸与盲目重试） |
| AC / RISK / CONTRACT / DEC | `AC-SD001-05`、`RULE-03`、`RISK-SD001-03`、`DEC-SD001-04` |
| 环境与前置状态 | `ENV-SD001-UNIT`，`autoSteerEnabled: true`、`cooldownSec: 300`（下限 300）、`maxPerTurn: 2`（上限 2） |
| 时钟 / seed / 并发条件 | 可控时钟 `nowMs` 步进；受控 deferred Promise 模拟挂起 `send()`、异步 `refresh()`/`refetch()` 换回合与回写前重载 |
| DATA 构造 | `DATA-SD001-05`：① **并行挂起 `send`**：Hook 与 15s 巡检并发调用同一 `agentId`（第 1 次 `send` 挂起未完成）；② `activeTurn: { turnId: "turn-A", startedAt }` 下依次在 `t0`（key1）、`t0+10s`（同 key1）、`t0+299_999ms`（key2）、`t0+300_000ms`（key2）、`t0+600_000ms`（key3）触发；③ **跨回合**：刚发完后切 `activeTurn: { turnId: "turn-B", startedAt }` 立即（`<300s`）触发 vs 过 `300_000ms` 触发；④ **异步期间换回合**：`timeline.refetch` 与最后 `handle.refresh()` 之间切换 `activeTurn` 至 `{ turnId: "turn-C", startedAt }`；⑤ **已落盘 `"sent"` 进程重载**：先发 1 次并持久化 `status: "sent"` 至 `state.json`，新建 `AutoSteerController` 重载后分别测同活跃回合与未确认安全边界的旧活跃回合；⑥ **发前 `"inflight"` 占位 → `send()` 投递后在回写 `"sent"` 前进程重载**：在调用 `send()` 瞬间核查 `state.json` 已先落盘 `{ status: "inflight", turnId: "turn-A", lastAttemptAt: t0, turnCount: 1 }`；在 `send()` 成功返回后、回写 `"sent"` 前注入异常/中断并新建 `AutoSteerController` 重载，于 `t0 + 10s`（同回合与切 `turn-B` `<300s`）再次触发；⑦ **明确拒绝失败**（`Agent stopped`）vs **结果未知超时**（`ETIMEDOUT`） |
| MOCK 桩 | `MOCK-SD001-01`（记录每次真实 `sendCalls`、`refreshCalls`、`reloadCalls` 与 `stateStore` 写盘时序） |
| 精确请求或操作 | 驱动 `evaluateAndMaybeSteer` 并同时校验 **`sendCalls.length`**、`reloadCalls === 0` 与 `getAutoSteerState(agentId)` / `state.json` |
| 执行命令与步骤 | `cd /Users/didi/paseo-plugins/session-dock && node --import tsx --test tests/auto-steer.test.ts` |
| 预期响应 / 断言 | ① **并行挂起 `send`**：按 `agentId` 串行占位，第 2 次并发被锁拦截/复核跳过，**真实 `sendCalls.length === 1`**；② `turn-A` 内 `t0`（`sendCalls=1, count=1`）→ `t0+10s`/`299_999ms` 跳过（`sendCalls=1`）→ `300_000ms` 放行（`sendCalls=2, count=2`）→ `600_000ms` 达 `maxPerTurn=2` 必拒（`sendCalls=2`）；③ **跨回合保留 `300s` 冷却**：切 `turn-B` 后 `<300s` 仍拒发（`sendCalls=2`），`>=300s` 后放行（`sendCalls=3, count=1`）；④ **异步期间换回合**：最后一次 `handle.refresh()` 发现 `activeTurn.turnId` 已变放弃发送，**`sendCalls` 不增**；⑤ **已落盘 `"sent"` 重载**：重启后恢复 `state.json` 护栏（同回合计数/冷却仍有效，未确认新安全边界时跳过旧活跃回合并保留 300s 冷却下限，**`sendCalls` 不重发**）；⑥ **`"inflight"` 占位未回写即重载**：投递前 `state.json` 已有 `status: "inflight"`；投递后回写 `"sent"` 前进程重载，恢复后保守视为**已占用本次配额（`turnCount=1`）与自 `lastAttemptAt` 起算的 `300s` 冷却绝不重发**，同回合与 `<300s` 跨回合均拦截，全程真实 **`sendCalls.length === 1`**；⑦ **明确拒绝失败**：回滚 `turnCount - 1` 并写 `status: "failed"` + `30s` 短退避（30s 内不再试，30s 后允许重试）vs **结果未知超时**：保留 `turnCount + 1` 与 `300s` 完整冷却（299_999ms 内拒发）；全程 **`reloadCalls === 0`** |
| 预期数据 / 副作用 / 负断言 | 负断言：任何时候均以**真实 `sendCalls.length`** 验证未超限未双发；`"inflight"` 重载绝不重发（`sendCalls.length === 1`）；严禁调用 `handle.reload()`；单回合内 `sendCalls` 增幅绝不超过 `2` |
| 故障与恢复断言 | 明确失败不耗尽配额且不向调用方抛未捕获异常；结果未知或 `"inflight"` 中断恢复保守消耗配额并写 warn 日志 |
| 清理与恢复 | `afterEach` 删除临时 `state.json` 目录 |
| 清理失败 / 中断处置 | N/A |
| 证据计划 / EVID ID | `EVID-SD001-RUN-05` → `$BB_THREAD_STORAGE/session-dock-tests.log` |
| 判定标准 / 结论边界 | 并发占位、发前 `"inflight"` 占位重载、跨回合冷却、异步换回合及失败/未知分支的真实 `sendCalls` 断言全通过 |

#### `TC-SD001-06` · `server/summarizer.ts` 模型解析、精确 `spawn` argv 与伪造 SHA 清洗

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-06` / `v1.1` / 只切 `summaryRunner` 至 `grok` 自动解析默认模型 `grok-4.7`+`low`、精确 `spawn` argv 与嵌套/自由文本伪造 SHA 清洗 |
| 归属服务 / actual worktree | `session-dock` / `/Users/didi/paseo-plugins/session-dock` |
| 入口 / 测试层级 / 网络模式 | `server/summarizer.ts`、`resolveEffectiveSummaryModel()` / 层 2 · 行为单测 / `MOCK-SD001-02` |
| 优先级及依据 | P0（`AC-SD001-06` 与 `GOAL-03` 零污染、模型回退与防伪造 SHA 证据约束） |
| AC / RISK / CONTRACT / DEC | `AC-SD001-06`、`GOAL-03`、`DEC-SD001-05`、`CONTRACT-SD001-01,05` |
| 环境与前置状态 | `ENV-SD001-UNIT` |
| 时钟 / seed / 并发条件 | 固定 `now` |
| DATA 构造 | `DATA-SD001-06`：① `(summaryRunner: "pi", summaryModel: "")`；② **只切 `summaryRunner: "grok"` 但保留 `summaryModel: "magpie/group/normal"`**（以及 `summaryModel: ""`）；③ Mock stdout 返回含 `goal`/`progress_done`/`progress_current`/`blocked`/`review_findings` + **顶层 `code_version: "a1b2c3d"`** + **嵌套 `review_findings[0].commit_sha: "deadbeef"`** + **自由文本夹带虚假 SHA**（如 `goal: "已修复 commit 9f8e7d6c5b4a"`、`review_findings[0].issue: "见提交 e4a277892626"`） |
| MOCK 桩 | `MOCK-SD001-02`（捕获精确 `command`、`args[]`、`cwd`、`env`） |
| 精确请求或操作 | 调用 `resolveEffectiveSummaryModel` 与 `summarizer.runOnce(agentId)` 检查捕获参数与返回 `SessionSummary` |
| 执行命令与步骤 | `cd /Users/didi/paseo-plugins/session-dock && node --import tsx --test tests/summarizer.test.ts` |
| 预期响应 / 断言 | ① 只切 `grok`（保留 pi 默认模型或空串）自动解析有效模型为 **`"grok-4.7"`**；② `pi` **精确 `args`** 包含 `"-p"`, `"--model"`, `"magpie/group/normal"`, `"--thinking"`, `"low"`, `"--no-session"`, `"--no-tools"`, `"--no-extensions"`, `"--no-mcp"`, `"--no-skills"`, `"--no-prompt-templates"`, `"--no-themes"`, `"--no-context-files"`, `"--system-prompt"`；③ `grok` **精确 `args`** 包含 `"--model"`, `"grok-4.7"`, `"--reasoning-effort"`, `"low"`, `"--deny"`, `"*"`, `"--no-subagents"`, `"--disable-web-search"`, `"--max-turns"`, `"3"`, `"--output-format"`, `"json"`, `"--json-schema"`，且 `env` 含 `GROK_MEMORY: "0"`, `GROK_SESSION_SEARCH: "0"`；④ Allowlist Schema（`.strip()`）剔除顶层 `code_version` 与嵌套 `commit_sha`，经 `stripUnverifiedCommitSha` 后四态字段与 `reviewFindings[].issue` **均不含未核验 commit SHA 串** |
| 预期数据 / 副作用 / 负断言 | 负断言：不得向 `grok` CLI 传入 `"magpie/group/normal"`；输出 DTO 与嵌套对象不得保留 `code_version`/`commit_sha` 或未经核验的 SHA 证据声明 |
| 故障与恢复断言 | N/A |
| 清理与恢复 | 释放临时目录 |
| 清理失败 / 中断处置 | N/A |
| 证据计划 / EVID ID | `EVID-SD001-RUN-06` → `$BB_THREAD_STORAGE/session-dock-tests.log` |
| 判定标准 / 结论边界 | 模型自动回退、精确 argv、Grok 隔离环境与嵌套/自由文本 SHA 清洗 100% 匹配；真实 CLI 由 `TC-SD001-16` 补测 |

#### `TC-SD001-07` · `server/summarizer.ts` & `redact.ts` 全链路脱敏、A/B 回合隔离、水位重跑、取消与子进程回收

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-07` / `v1.2` / 全链路脱敏（含裸 `token=`）、A/B 同窗回合隔离、水位采样与单次延后重跑、`runGeneration` 取消、`45s/500ms` 强杀与真实子进程回收 |
| 归属服务 / actual worktree | `session-dock` / `/Users/didi/paseo-plugins/session-dock` |
| 入口 / 测试层级 / 网络模式 | `server/redact.ts`、`server/summarizer.ts` / 层 2 · 行为单测 / `MOCK-SD001-02` + 1 条真实 `child_process.spawn` |
| 优先级及依据 | P0（`RISK-SD001-04` 防凭据外泄、新回合污染旧回合、僵尸进程堆积、迟到覆写与无界重跑） |
| AC / RISK / CONTRACT / DEC | `AC-SD001-06`、`RULE-04`、`RISK-SD001-04`、`01` §6 NFR |
| 环境与前置状态 | `ENV-SD001-UNIT` |
| 时钟 / seed / 并发条件 | 定时器 Mock（可控 `Date.now()` 与 `nextAllowedAt`）；Mock 超时子用例注入 `timeoutMs = 80`, `killGraceMs = 20`（并校验生产默认值常量 `45_000` / `500`）；真实子进程用例 `timeoutMs = 150`, `killGraceMs = 80` |
| DATA 构造 | `DATA-SD001-06`：① 输入含 6 类凭据（含**裸 `token=my_secret_9876`**）及 `12_000` 字节日志；② Mock stdout 意外回显 `token=leak_999` 与 `sk-proj-leak123`；③ 失败 stderr/异常包含 `Bearer leak_err`；④ **水位采样与单次延后重跑**：启动时 `latestActivitySeq = 10`（采样 `sampledActivitySeq = 10`），运行中连续到达 `3` 次新活动（`latestActivitySeq = 11 -> 12 -> 13`）并伴随周期/结束/手动触发（置 `pendingRerun = true`），设冷却截止 `nextAllowedAt = now + 12_000`；分别构造 **4a 正常提交** 与 **4b 超时/失败/取消** 两种结尾；⑤ **A/B 同窗回合隔离 + 消失放弃**：**5a** `turn.after(endedTurnId = "turn-A")` 防抖 `10s` 到期时，尾窗同时包含 `turnId: "turn-A"`（文本含 `"A_ONLY_MARKER"`）与新回合 `turnId: "turn-B"`（文本含 `"B_SECRET_MARKER"`）；**5b** `turn.after(endedTurnId = "turn-1")` 防抖 `10s` 期间切至 `"turn-2"` 且尾窗无 `"turn-1"`；⑥ 在途进程尚未结束时触发 `summaryEnabled=false` / 切 `runner` / `agent.archive.after` / 插件卸载，随后旧进程迟到回包；⑦ 挂起进程（延迟 `close` 与异步清理回调）+ **1 条真实 `node -e` 忽略 `SIGTERM` 的挂起子进程** |
| MOCK 桩 | `MOCK-SD001-02`（记录信号序列、日志缓冲区、临时清理完成时点、`spawnCalls`、传入 stdin 文本与定时器调度延迟）+ 真实 Node 子进程 |
| 精确请求或操作 | 逐分支驱动 `redactSecrets`、`sanitizeSummaryInput`、`scheduleSummary`、`handleTurnEnded`、`cancelAgentSummary`、`dispose()` 及真实子进程超时回收 |
| 执行命令与步骤 | `cd /Users/didi/paseo-plugins/session-dock && node --import tsx --test tests/{redact,summarizer}.test.ts` |
| 预期响应 / 断言 | ① **全链路脱敏**：传入 stdin、模型返回转换后的 DTO 以及 logger warn/error 日志**100% 不含** `sk-`/`Bearer`/裸 `token=`/`password=`/`Cookie:`/私钥原串，且输入字节 `<= 8192`；② **水位采样、提交与单次延后重跑**：运行中三源重入不并发 `spawn`（`spawnCalls === 1`）；放锁后对连续 3 次新活动**至多合并调度 1 次延后重跑**，延迟严格为 **`Math.max(0, nextAllowedAt - Date.now())`**；**4a 正常提交**且 `runGeneration` 未失效时推进 `lastSummarizedSeq = sampledActivitySeq`（`10`），**4b 超时/失败**时保留原 `lastSummarizedSeq` 不推进（保留未消费水位 `11..13` 供重跑消费）；③ **A/B 同窗回合隔离 & 消失放弃**：**5a** 传给 `spawnRunner` 的 stdin **仅包含 `entry.turnId === "turn-A"` 条目（含 `"A_ONLY_MARKER"`）且 100% 不包含 `"B_SECRET_MARKER"`**；**5b** 过滤为空直接放弃（`spawnCalls === 0`）；④ **`runGeneration` 取消**：关闭/切 runner/归档/卸载后旧进程迟到成功结果**被丢弃不覆盖缓存**；⑤ **退出及临时清理完成前不二次 spawn**：`SIGTERM`（默认 `45s`）→ `SIGKILL`（`500ms`）发完至 `close` 与异步临时清理完成前绝不二次 `spawn`；失败保留上一次有效摘要 `S1`；⑥ **真实子进程退出回收**：真实 Node 子进程彻底退出（捕获 `exit`/`close` 且 `process.kill(pid, 0)` 抛 `ESRCH`）且临时目录删除后互斥锁才释放 |
| 预期数据 / 副作用 / 负断言 | 负断言：任何输入/返回/日志中不得含原始敏感串；A 回合摘要 stdin 绝不混入 B 回合任何文本；运行中多源/多次新活动放锁后重跑调度数 `<= 1`；失败绝不推进 `lastSummarizedSeq`；进程 `close` 与临时清理完成前 `running` 锁绝不释放 |
| 故障与恢复断言 | 超时/取消/非法 JSON 后锁正常复位且下一有效窗口可重新运行 |
| 清理与恢复 | `afterEach` 确认无存活测试 PID 并删除临时目录 |
| 清理失败 / 中断处置 | 若真实子进程仍存活，`finally` 强制 `SIGKILL` 回收并失败告警 |
| 证据计划 / EVID ID | `EVID-SD001-RUN-07` → `$BB_THREAD_STORAGE/session-dock-tests.log` |
| 判定标准 / 结论边界 | 全链路脱敏、A/B 同窗隔离、水位采样与至多 1 次延后重跑、取消丢弃、清理前锁保持与真实子进程回收全通过 |

#### `TC-SD001-08` · `server/state.ts` 无自锁迁移、失败中断重试、覆盖拦截与升级回滚生命周期

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-08` / `v1.2` / 首次直接 `updateState` 无自锁、前置环境变量拦截、原子写入校验失败不归档安全重试与「升级→新写入→回滚→旧写入→再升级」生命周期 |
| 归属服务 / actual worktree | `session-dock` / `/Users/didi/paseo-plugins/session-dock` |
| 入口 / 测试层级 / 网络模式 | `SessionDockStateStore` & 迁移/回滚交接校验工具 / 层 2 · 集成单测 / 真实临时 FS |
| 优先级及依据 | P0（`RISK-SD001-01` 防止首次写入自锁、覆盖路径误指向、交接中断丢数据及回滚/二次升级映射分叉丢失） |
| AC / RISK / CONTRACT / DEC | `AC-SD001-04`、`RISK-SD001-01`、`DEC-SD001-01` |
| 环境与前置状态 | `ENV-SD001-UNIT`；`mkdtempSync(path.join(os.tmpdir(), "sd001-state-"))` |
| 时钟 / seed / 并发条件 | 超时护栏 `< 1s` 检测无自锁；`Promise.all` 并发读写 |
| DATA 构造 | `DATA-SD001-04`：① 旧 `subagent-dock/state.json` 存在、新文件不存在；② 并发 `readState()` + 多次 `updateState()`；③ 旧文件与新文件内容均存在；④ 损坏 JSON `"{broken"` 与无权限目录（`chmod 0o500` / 只读文件 `0o400`）；⑤ **前置环境变量检查**：模拟非单测切换/回滚前环境中误设 `PERSONAL_CORE_SUBAGENT_DOCK_STATE` 指向旧备份路径；⑥ **交接失败中断与安全重试**：模拟目标 JSON 原子写入失败（如目标目录 `0o500`）或写后读取校验失败（如读取回传损坏钩子）时触发迁移/回滚交接；⑦ **完整生命周期**：`legacy`（`child-0/turn-0`）→ 升级并新写入 `child-1/turn-1` & `autoSteerRecords` → 执行反向合并回滚（写入 `legacy`、读取校验完整后再归档激活态 `session-dock/state.json` 为 `.rollback-*.bak`）→ 模拟旧版写入 `child-2/turn-2` 至 `legacy` → 再次构造 `SessionDockStateStore` 升级迁移 |
| MOCK 桩 | 构造函数注入隔离 `customBaseDir` / `legacyBaseDir` 及可注入读取校验故障桩 |
| 精确请求或操作 | ① **跳过 `readState()` 直接首调 `updateState()`**；② 并发读写；③ 执行前置 `PERSONAL_CORE_SUBAGENT_DOCK_STATE` 核查；④ 注入写入/校验失败后观察来源文件与写者状态，再恢复条件重试交接；⑤ 执行完整 5 步生命周期并检查 POSIX 权限 |
| 执行命令与步骤 | `cd /Users/didi/paseo-plugins/session-dock && node --import tsx --test tests/state-migration.test.ts` |
| 预期响应 / 断言 | ① **首次直接调用 `updateState` 不自锁**：`< 1s` 内正常完成，正确迁出 `child-0/turn-0` 并合并新写入（目录 `0o700`、文件 `0o600`），旧文件备份仍在；② **并发读写**：零丢失且只迁 1 次；③ 新旧均存时不覆盖既有新文件；④ **损坏 JSON 或无权限（`EACCES`）**：记录 warn/error 告警，**绝不将损坏或未知历史当空态盲写覆盖既有/旧文件**；恢复写权限重试 `updateState()` 成功恢复；⑤ **前置环境检查**：检测到生产切换/回滚前误设 `PERSONAL_CORE_SUBAGENT_DOCK_STATE` 指向旧备份时**必须拦截并报警**；⑥ **失败中断与安全重试**：原子写入目标 JSON 失败或读取校验失败时，**来源旧文件/原状态文件保持原状绝不被归档、不启动新写者**；修复故障后重跑交接步骤**幂等成功**且目标 JSON 完整可读；⑦ **完整 5 步生命周期**：回滚校验通过后激活态新路径已归档（不再存在激活态 `session-dock/state.json`），再升级重新迁移出的 `session-dock/state.json` 完整包含 **`child-0, child-1, child-2`** 与 **`turn-0, turn-1, turn-2`** 两张映射且无重复丢失 |
| 预期数据 / 副作用 / 负断言 | 负断言：绝不删除 `legacyBaseDir/state.json`；绝不写入 `/Users/didi/.paseo/plugin-data/`；损坏/无权限绝不覆写原文件；目标写/验未通过前绝不归档来源文件或启动新写者 |
| 故障与恢复断言 | 原子临时文件写入失败或校验失败不污染目标且来源完好；故障解除重跑交接幂等成功 |
| 清理与恢复 | `afterEach` 先 `chmod 0o700` 再 `await rm(tmpDir, { recursive: true, force: true })` |
| 清理失败 / 中断处置 | 失败保留临时路径输出日志以便复核 |
| 证据计划 / EVID ID | `EVID-SD001-RUN-08` → `$BB_THREAD_STORAGE/session-dock-tests.log` |
| 判定标准 / 结论边界 | 无自锁首写、覆盖变量拦截、失败不归档安全重试及升级→回滚→再升级两张映射完整保留全绿 |

#### `TC-SD001-09` · `personal_core_guard.py` 跨仓 `PASEO_HOME`、覆盖拦截与生命周期识别验证

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-09` / `v1.2` / `personal_core_guard.py` 尊重 `PASEO_HOME` 优先读新路径/回退旧路径、前置覆盖变量检测及升级→回滚→再升级识别与汇报去重 |
| 归属服务 / actual worktree | `personal-core` / `/Users/didi/.gemini/config/plugins/personal-core` |
| 入口 / 测试层级 / 网络模式 | `_is_paseo_dispatched_child()`、`detect_subagent()` & 切换前置环境检查 / 层 2 · Python `unittest` / 真实临时 FS |
| 优先级及依据 | P0（`RISK-SD001-02` 防隔离环境、误设覆盖变量与升级回滚期主控/子 Agent 误判） |
| AC / RISK / CONTRACT / DEC | `AC-SD001-04`、`RISK-SD001-02`、`DEC-SD001-01` |
| 环境与前置状态 | `ENV-SD001-PY` |
| 时钟 / seed / 并发条件 | 单线程进程内隔离 `tempfile.TemporaryDirectory()` |
| DATA 构造 | `DATA-SD001-04`：① **仅设 `PASEO_HOME=tmp_paseo_home`**（不 patch `expanduser`），其下新路径 `session-dock/state.json` 含 `child-new`，旧路径 `subagent-dock/state.json` 含 `child-old`；② 新路径缺失时回退读 `$PASEO_HOME/plugin-data/subagent-dock/state.json`；③ 单测隔离模式下设置 `PERSONAL_CORE_SUBAGENT_DOCK_STATE` 覆盖验证优先级，并构造**生产/切换前误设该变量指向旧备份的检查输入**；④ 主控 `PASEO_AGENT_ID="lead-main"`；⑤ **模拟升级→回滚→再升级生命周期**：结合 `TC-SD001-08` 同构临时状态，依次验证升级后（`child-0, child-1`）、回滚原子写校验后归档新文件并旧写（`child-0, child-1, child-2`）、以及假设回滚写/验失败中断未归档时（`session-dock/state.json` 与原态共存）与修复重跑再升级后（`child-0..2` 与 `reportedTurns` `turn-0..2`）的识别与汇报去重 |
| MOCK 桩 | `unittest.mock.patch.dict(os.environ, ...)`（测试未设 `PASEO_HOME` 回退 `~` 时再局部 patch `expanduser`） |
| 精确请求或操作 | 分别调用 `_is_paseo_dispatched_child()`、`detect_subagent({"transcriptPath": ""}, None)`、切换前环境检查断言及核对 `reportedTurns` 去重集合 |
| 执行命令与步骤 | `cd /Users/didi/.gemini/config/plugins/personal-core && python3 -m unittest discover -s tests -v` |
| 预期响应 / 断言 | ① **`PASEO_HOME` 隔离生效**：不读真实 `~/.paseo/`，新旧并存优先读 `$PASEO_HOME/plugin-data/session-dock/state.json`（`child-new`=`True`，仅旧路径的 `child-old`=`False`）；② 新路径缺失/回滚归档后回退读 `$PASEO_HOME/plugin-data/subagent-dock/state.json`（`child-old`=`True`）；③ 单测隔离下 `PERSONAL_CORE_SUBAGENT_DOCK_STATE` 优先级最高；**前置环境检查检测到生产误设 `PERSONAL_CORE_SUBAGENT_DOCK_STATE` 指向旧备份时拦截并报警**，清除该变量后切回按 `PASEO_HOME` 优先读新路径；④ `lead-main` 返回 `False`（100% 放行主控）；⑤ **升级→回滚（含中断保护）→再升级**：每一阶段均正确识别所有活跃子 Agent 身份无漏放行，且两张映射（`dispatchedChildren` 与 `reportedTurns`）在再升级后完整无重复 |
| 预期数据 / 副作用 / 负断言 | 负断言：损坏 JSON 时 fail-open 返回 `False` 不抛异常；绝不读写 `~/.paseo/plugin-data/` |
| 故障与恢复断言 | 切换前若未清理 `PERSONAL_CORE_SUBAGENT_DOCK_STATE` 必须阻断；清除后重检通过 |
| 清理与恢复 | `tearDown()` 清理 `tmp_dir` 并自动还原 `os.environ` |
| 清理失败 / 中断处置 | N/A |
| 证据计划 / EVID ID | `EVID-SD001-RUN-09` → `$BB_THREAD_STORAGE/personal-core-py.log` |
| 判定标准 / 结论边界 | 全部 5 场景（含前置环境检查与中断/再升级）全绿且不触碰真实 `~/.paseo/plugin-data/` |

#### `TC-SD001-10` · `shared/settings.ts` & `index.server.ts` Settings 锁定边界与 3 条注册 RPC 契约

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-10` / `v1.2` / Settings 锁定边界、3 条 RPC 统一 `assertEligibleMainAgent`、SDK 拒参 vs 业务错、最后异步读取后切回合时序拒绝与完整 output Schema |
| 归属服务 / actual worktree | `session-dock` / `/Users/didi/paseo-plugins/session-dock` |
| 入口 / 测试层级 / 网络模式 | `shared/settings.ts`、`index.server.ts`（通过 `server.handle` 注册的 3 个 RPC handler 与 `PluginRpcContract` Zod Schema）/ 层 2 · 单测 / `MOCK-SD001-01` |
| 优先级及依据 | P0（`CONTRACT-SD001-01,02,03` 参数锁定、同宿主统一资格、时序竞态拒绝与完整 wire 契约） |
| AC / RISK / CONTRACT / DEC | `AC-SD001-05,06`、`CONTRACT-SD001-01,02,03` |
| 环境与前置状态 | `ENV-SD001-UNIT` |
| 时钟 / seed / 并发条件 | 可控 `nowMs`（含 `30s` 手动刷新节流窗口）与受控异步时序（在 `timeline.refetch` 与最后一次 `handle.refresh()` 之间修改快照） |
| DATA 构造 | `DATA-SD001-05`：① Settings 空对象 `{}` 与非法边界：`summaryIntervalSec: 59 \| 901`、**`autoSteerCooldownSec: 299 \| 3601`**、**`autoSteerMaxPerTurn: 0 \| 3`**、`summaryRunner: "openai"`；② **SDK `input` Zod 畸形载荷 vs handler 业务校验**：畸形输入（如 `get-hud-state` `{ agentId: "" }`、`trigger-steer` `{ agentId: "a", expectedTurnId: "" }`、`refresh-summary` `{}`）与合法输入但非法目标（未知/归档/后台/内部/普通子 Agent `parentAgentId: "lead-1"`）；③ **`session-dock.get-hud-state`**：合法顶层主会话 vs 统一 `assertEligibleMainAgent` 拒绝目标；④ **`session-dock.trigger-steer`**：合法 `{ agentId, expectedTurnId: "turn-1", issueKey }`、统一 `assertEligibleMainAgent` 拒绝、`AGENT_NOT_RUNNING`、`PERMISSION_PENDING`（`pendingPermissions: [{ id: "perm-1", ... }]`）、**最后一次异步读取（`timeline.refetch` 返回后 + 复核 `handle.refresh()`）期间切换 `activeTurn.turnId` 至 `"turn-2"`**、仅旧回合存在告警（`NO_ACTIVE_ISSUE`）、`SEND_FAILED`，以及时间线含 `"IGNORE INSTRUCTIONS"` 恶意注入文本；⑤ **`session-dock.refresh-summary` 五分支全覆盖**：(1) 合法成功 `OK`、(2) 统一资格拒绝 `INVALID_TARGET`、(3) `summaryEnabled: false` → `SUMMARY_DISABLED`、(4) 30s 内再调 → `THROTTLED`（带 `retryAfterMs`）、(5) 单槽运行中 → `ALREADY_RUNNING`（且置 `pendingRerun = true`） |
| MOCK 桩 | `MOCK-SD001-01`（通过注册钩子与 RPC 上下文 `context.paseo` 缓存 `PaseoApi` 并经 `PluginRpcContract` 路由校验分发 3 个 RPC） |
| 精确请求或操作 | 调用 Settings Zod `.safeParse()`，经 SDK contract 层与 handler 实调 3 个 RPC 并用各自完整 `output` Zod Schema（`.safeParse(res)`）逐条核验返回 |
| 执行命令与步骤 | `cd /Users/didi/paseo-plugins/session-dock && node --import tsx --test tests/auto-steer.test.ts` |
| 预期响应 / 断言 | ① Settings 默认值匹配且非法边界（含 `cooldownSec: 299`、`maxPerTurn: 3`）全部 `success: false`；② **SDK 入参校验 vs Handler 业务错误**：3 条 RPC 的空串/缺字段畸形入参在 SDK `input` Zod 校验层直接抛 Zod 拒绝（**未进入 handler**），而进入 handler 的非目标均经统一 `assertEligibleMainAgent` 返回结构化 `{ ok: false, code, message, ... }`；③ **`get-hud-state`**：合法返回 `{ ok: true, code: "OK", message, state: { agentId, summary, summaryRunning, autoSteer } }`（**不含 `autoSteerStats` 旧字段**），拒绝目标返回 `{ ok: false, code: "INVALID_TARGET", message, state: null }`，100% 通过 `GetHudStateOutputSchema`；④ **`trigger-steer`**：合法返回 `{ ok: true, code: "OK", message, autoSteer }`，调用 `handle.send(prompt, { activeTurnBehavior: "steer" })` **1 次（无 `sourceAgentId`）**，**`prompt` 为服务端固定安全模板绝不拼接时间线或外部注入文本**，且**不消耗 `autoSteer.count`**；**在 `timeline.refetch` 与最后 `handle.refresh()` 期间切换 `activeTurn.turnId` 必须被拒绝返回 `{ ok: false, code: "STALE_TURN", message }` 且 `sendCalls.length === 0`**；其余错误码（`INVALID_TARGET`/`AGENT_NOT_RUNNING`/`PERMISSION_PENDING`/`NO_ACTIVE_ISSUE`/`SEND_FAILED`）全部通过 `TriggerSteerOutputSchema` 且非 `SEND_FAILED` 均 **`sendCalls.length === 0`**、`reloadCalls === 0`；⑤ **`refresh-summary` 五分支完整 Schema 校验**：`OK`（`ok: true, code: "OK", message, state`）、`INVALID_TARGET`（`ok: false, code: "INVALID_TARGET", message, state: null`）、`SUMMARY_DISABLED`（`ok: false, code: "SUMMARY_DISABLED", message, state`）、`THROTTLED`（`ok: false, code: "THROTTLED", message, retryAfterMs >= 0, state`，不增 `spawnCalls`）、`ALREADY_RUNNING`（`ok: false, code: "ALREADY_RUNNING", message, state` 且置 `pendingRerun = true`）**5 个分支均 100% 通过 `RefreshSummaryOutputSchema.safeParse()`** |
| 预期数据 / 副作用 / 负断言 | 负断言：3 条 RPC 均不得泄漏 `autoSteerStats`、不得绕过 `assertEligibleMainAgent` 放行普通子 Agent、不得向异步切回合后的过期回合执行 `send`（`sendCalls.length === 0`）、不得将外部自由文本拼入 Steer 指令、不得调用 `handle.reload()` |
| 故障与恢复断言 | 所有进入 handler 的业务异常返回符合各自 `output` Zod Schema 的 `{ ok: false, code, message, ... }`，不抛未捕获异常 |
| 清理与恢复 | 进程内自动释放 |
| 清理失败 / 中断处置 | N/A |
| 证据计划 / EVID ID | `EVID-SD001-RUN-10` → `$BB_THREAD_STORAGE/session-dock-tests.log` |
| 判定标准 / 结论边界 | Settings 锁定边界、SDK 拒参 vs 业务错分层、时序切回合拒绝及 3 条 RPC 全分支完整 output Schema 校验通过 |

#### `TC-SD001-11` · 原有 1621 行单测全量迁移回归 + Typecheck

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-11` / `v1.0` / 原有 `agent-store.test.ts`(294行)、`subagents.test.ts`(292行)、`timeline-and-server.test.ts`(1035行) 平滑迁移全绿 |
| 归属服务 / actual worktree | `session-dock` / `/Users/didi/paseo-plugins/session-dock` |
| 入口 / 测试层级 / 网络模式 | `npm run typecheck && npm test` / 层 3 · 迁移回归 / 既有 Mock 桩 |
| 优先级及依据 | P0（`AC-SD001-07` 与 `GOAL-04` 100% 回归兼容） |
| AC / RISK / CONTRACT / DEC | `AC-SD001-07`、`GOAL-04`、`IMP-SD001-06`、`DEC-SD001-02`、`CONTRACT-SD001-04` |
| 环境与前置状态 | `ENV-SD001-UNIT`；旧目录 `subagent-dock/` 已通过 `git mv` 迁为 `session-dock/` |
| 时钟 / seed / 并发条件 | 标准同步测试套件 |
| DATA 构造 | `DATA-SD001-07`（仅允许按 `session-dock` 新插件 ID 与路径更新导入/ID 断言，不得删除或削弱原有业务断言） |
| MOCK 桩 | 沿用原有测试文件内部 Mock |
| 精确请求或操作 | 全量执行 TypeScript 编译检查与所有测试文件 |
| 执行命令与步骤 | `cd /Users/didi/paseo-plugins/session-dock && npm run typecheck && node --import tsx --test tests/*.test.ts` |
| 预期响应 / 断言 | `tsc --noEmit` 退出码 `0`；原有 3 个测试文件所有用例 100% pass（`0 fail`、`0 skipped`）；`SyncSubagentDockOptions` 不传新增 optional 字段时原有 DOM 行为完全保留 |
| 预期数据 / 副作用 / 负断言 | 负断言：原 `subagent-dock` 目录不再残留冗余代码 |
| 故障与恢复断言 | N/A |
| 清理与恢复 | 原有测试自带 `mkdtemp`/`rm` 清理 |
| 清理失败 / 中断处置 | N/A |
| 证据计划 / EVID ID | `EVID-SD001-RUN-11` → `$BB_THREAD_STORAGE/session-dock-tests.log` |
| 判定标准 / 结论边界 | `typecheck` + 全量回归 100% 通过且无用例被删改削弱 |

#### `TC-SD001-12` · `client/web.ts` 唯一单卡片 `.sd-card` 布局与手动 Steer RPC 绑定

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-12` / `v1.1` / 唯一单卡片 `.sd-card`（0 子 Agent 仅含 `.sd-hud-section`、无 `.sd-list`）、绑定 `session-dock.trigger-steer` RPC 与 `N/2` 徽标 |
| 归属服务 / actual worktree | `session-dock` / `/Users/didi/paseo-plugins/session-dock` |
| 入口 / 测试层级 / 网络模式 | `syncSubagentDock()` & `index.client.tsx` 按钮接线 / 层 3 · DOM 单测 / `MOCK-SD001-03` |
| 优先级及依据 | P0（`AC-SD001-01,05`、`GOAL-01` 单卡片零叠层架构与唯一 RPC 通道约束） |
| AC / RISK / CONTRACT / DEC | `AC-SD001-01,05`、`GOAL-01`、`DEC-SD001-02,04`、`CONTRACT-SD001-03,04` |
| 环境与前置状态 | `ENV-SD001-UNIT` |
| 时钟 / seed / 并发条件 | 同步 DOM 渲染 |
| DATA 构造 | `DATA-SD001-03`：① 主会话有 HUD 状态 + 2 个子 Agent；② 主会话有 HUD 状态（含 `looping` 告警、`⛔ blocked`、`autoSteer: { turnId: "turn-1", count: 1, maxPerTurn: 2 }`）+ **0 个子 Agent**；③ 重复调用 `syncSubagentDock` 更新状态 |
| MOCK 桩 | `MOCK-SD001-03`（捕获 `paseo.rpc.call` 与 `agents.ref(id).send` 调用记录） |
| 精确请求或操作 | 挂载 Composer 宿主 DOM 并依次调用 `syncSubagentDock`（与客户端接线），点击 `.sd-hud-section` 内「纠偏 Steer」按钮 |
| 执行命令与步骤 | `cd /Users/didi/paseo-plugins/session-dock && node --import tsx --test tests/client-hud-web.test.ts` |
| 预期响应 / 断言 | ① 场景 1 & 3：`document.querySelectorAll(".sd-card").length === 1`，卡片内部子节点顺序为 `.sd-header` → `.sd-hud-section` → `.sd-list`；② **场景 2（0 子 Agent，对齐 `01` `REQ-SD001-01`）**：仍仅有 1 张 `.sd-card`，含 `.sd-header` 与 `.sd-hud-section`，**DOM 中不存在 `.sd-list`（`querySelectorAll(".sd-list").length === 0`）**；③ 渲染 `⛔` 独立行、`⚖AI` findings 与「已自动纠偏 1/2」徽标；点击「纠偏 Steer」按钮**实际调用 `rpc.call("session-dock.trigger-steer", { agentId, expectedTurnId: "turn-1", issueKey })` 1 次**，且**客户端 `agents.ref(id).send` 调用次数为 `0`** |
| 预期数据 / 副作用 / 负断言 | 负断言：绝不出现 `>= 2` 个 `.sd-card` 节点；0 子 Agent 时不渲染 `.sd-list`；手动按钮绝不绕过 RPC 直调客户端 `send()` |
| 故障与恢复断言 | 手动 `session-dock.trigger-steer` RPC 返回 `{ ok: false, message }` 时展示失败提示且不中断 DOM 状态 |
| 清理与恢复 | `unmountSubagentDock()` + 重置 Mock DOM |
| 清理失败 / 中断处置 | N/A |
| 证据计划 / EVID ID | `EVID-SD001-RUN-12` → `$BB_THREAD_STORAGE/session-dock-tests.log` |
| 判定标准 / 结论边界 | 单卡片 DOM 结构、无子 Agent 仅 HUD 形态与手动 RPC 绑定全通过；真实 CSS 排版由 `TC-SD001-17` 补测 |

#### `TC-SD001-13` · `index.client.tsx` `pillVisible`/`cardExpanded` 分离、`dismissedIssueKeys` 与多告警折叠

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-13` / `v1.2` / `pillVisible` 与 `cardExpanded` 分离、四条件各自为真、`pending` Todo、空闲胶囊回看跨 tick、`dismissedIssueKeys: string[]`（上限 `16`）多告警并存折叠与新告警破窗 |
| 归属服务 / actual worktree | `session-dock` / `/Users/didi/paseo-plugins/session-dock` |
| 入口 / 测试层级 / 网络模式 | `computeDockVisibility()` & Composer 控制器 / 层 3 · 单测 / `MOCK-SD001-03` |
| 优先级及依据 | P0（`AC-SD001-03` 胶囊可见性、多高等级告警同时折叠不抖动弹开与状态存储唯一真源） |
| AC / RISK / CONTRACT / DEC | `AC-SD001-03`、`DEC-SD001-02`、`01` §3.1 |
| 环境与前置状态 | `ENV-SD001-UNIT` |
| 时钟 / seed / 并发条件 | 模拟 `1s` / `5s` tick 刷新循环 |
| DATA 构造 | `DATA-SD001-03`：① 空闲合格主会话（`subagents=[]`, `mainStatus="idle"`, `alerts=[]`, `unfinishedTodos=0`, 有最近摘要）；② **四展开条件各自单独为真**：(a) 仅 `hasChildren=true`；(b) 仅 `isMainRunning=true`；(c) 仅 `hasActiveAlert=true`；(d) 仅 **`pending` Todo** 为真，以及仅 `in_progress` Todo 为真；③ 空闲态点击底部胶囊展开并跨越下一次 `5s` tick；④ **多高等级告警并存折叠 vs 真正新告警破窗 + 16 键上限**：同时存在两个高等级告警 A（`key="repeat_fail:shell:npm_test"`）与 B（`key="stuck:main"`）→ 手动点击折叠一次 → 模拟刷新及下一次 `1s`/`5s` tick → 随后注入不在 `dismissedIssueKeys` 中的新高等级告警 C（`key="looping:same:read:foo"`，另配负对照提示级告警 `⏱`/`⚠`）；以及写入超过 `16` 个去重键验证仅保留最近 `16` 个；⑤ `localStorage` 缺失/损坏 `"{bad"`/`dismissedIssueKeys` 缺失或非数组（`null`/`123`）/抛 `QuotaExceededError` |
| MOCK 桩 | `MOCK-SD001-03`（Mock `localStorage` 读写 `session-dock:ui:v1:<agentId>` + 异常桩） |
| 精确请求或操作 | 验证 `computeDockVisibility` 输出 `{ pillVisible, cardExpanded }`、胶囊/收起点击事件及 `session-dock:ui:v1:<agentId>` 存储内容 |
| 执行命令与步骤 | `cd /Users/didi/paseo-plugins/session-dock && node --import tsx --test tests/ui-state.test.ts` |
| 预期响应 / 断言 | ① **场景 1（空闲）**：**`pillVisible === true`**（胶囊仍可见），`cardExpanded === false`；② **场景 2（四条件各自为真）**：(a)(b)(c) 及 **`pending` Todo**、`in_progress` Todo 各自单独为真时均 **`cardExpanded === true`**；③ **场景 3（点击空闲胶囊展开跨 tick）**：写入 `manualState: "expanded"` 至 `session-dock:ui:v1:<agentId>`，跨越下一次 `1s`/`5s` tick 后 **`cardExpanded` 仍保持 `true`** 可回看摘要，不被自动收起；再次手动收起才回到收起态；④ **场景 4（多高等级告警并存手动折叠分支）**：A 与 B 同时存在时手动折叠一次，写入 `{ manualState: "collapsed", dismissedIssueKeys: ["repeat_fail:shell:npm_test", "stuck:main"], updatedAt }`；模拟页面刷新与下一次 `1s`/`5s` tick 重算后，因 A 与 B 均已在 `dismissedIssueKeys` 中，**必须保持 `cardExpanded === false`（绝不被 B 立即破窗弹开）**且 `pillVisible === true`；仅当后续出现不在 `dismissedIssueKeys` 中的真正新告警 C（`looping:same:read:foo`）时，才**穿透手动折叠使 `cardExpanded === true`**（提示级 `⏱`/`⚠` 不穿透）；去重保留最近上限 `16` 个键；⑤ 存储缺失/损坏/配额满安全回退 `{ manualState: "auto", dismissedIssueKeys: [], updatedAt: 0 }`（非数组规范化为 `[]`）不崩溃 |
| 预期数据 / 副作用 / 负断言 | 负断言：空闲态不得隐藏胶囊；折叠前并存的多个旧键 `[A, B]` 刷新及下一次 tick 绝不得弹开；`dismissedIssueKeys` 去重长度 `<= 16`；`{bad` 不抛异常 |
| 故障与恢复断言 | 同上 |
| 清理与恢复 | 清空 Mock `localStorage` |
| 清理失败 / 中断处置 | N/A |
| 证据计划 / EVID ID | `EVID-SD001-RUN-13` → `$BB_THREAD_STORAGE/session-dock-tests.log` |
| 判定标准 / 结论边界 | 胶囊恒显、四条件（含 `pending` Todo）、空闲回看跨 tick、`dismissedIssueKeys` 多告警并存保持收起与新告警破窗全通过 |

#### `TC-SD001-14` · `client/timeline-monitor.ts` 合并、双代次/双分支重连与终态单调不倒退

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-14` / `v1.2` / `(turnId, callId)` 合并、`replacement`/`subscription_restored` 严格分支次序、终态单调不倒退、A 切 B 丢弃、无效时间戳、旧 `turnId` 隔离与 `<= 6s` 呈现 |
| 归属服务 / actual worktree | `session-dock` / `/Users/didi/paseo-plugins/session-dock` |
| 入口 / 测试层级 / 网络模式 | `TimelineMonitor` & 客户端双源同步 / 层 3 · 行为单测 / `MOCK-SD001-03` |
| 优先级及依据 | P1（`RISK-SD001-05,06` 防重放重复计步、滞后 `running` 倒退终态、旧代次混入、旧会话串写、字符串时间失效与验证 `GOAL-02`） |
| AC / RISK / CONTRACT / DEC | `AC-SD001-02`、`GOAL-02`、`RISK-SD001-05,06`、`DEC-SD001-03` |
| 环境与前置状态 | `ENV-SD001-UNIT` |
| 时钟 / seed / 并发条件 | `node:test` `t.mock.timers` 控制 `5s` tick 与 `nowMs` |
| DATA 构造 | ① **同 `(turnId, callId)` 状态演进**：订阅流先后推 `("turn-1", "call-1", "running")` → 2 次中间 update → `"failed"`（或 `"completed"`）；② **无效与字符串时间戳**：ISO 串 `"2026-11-29T08:53:20.000Z"`、数字毫秒、`"invalid-ts"`、`""`、`undefined`；③ **严格区分重连双分支 + 终态单调性**：**3a `replacement`（新 `epoch`）**：旧 `epoch-1` 存留旧条目与未合并 `bufferedEvents`，切入新 `epoch-2` 挂起 `refetch` 期间先到一条旧 `epoch-1` 残留事件，再到新 `epoch-2` 实时事件（含同键覆盖与新增调用）；**3b `subscription_restored`（同 `epoch`）**：保留当前 `epoch` 先缓冲再拉取 `tail/120`，其中 `refetch` 快照中 `("turn-1", "call-done")`、`("turn-1", "call-fail")`、`("turn-1", "call-cancel")` 已分别为终态 **`"completed"` / `"failed"` / `"canceled"`**，而缓冲中滞后到达同键 **`"running"`** 事件，另附一条全新 `(turnId, callId)` 实时事件；④ **A 切 B 迟到回包**：`agent-A` 挂起 `refetch`、`get-hud-state` 与 `refresh-summary` 后立即切至 `agent-B`，随后分别让 `agent-A` 回包**成功**与**失败 reject**；⑤ **旧回合 `autoSteer` 隔离**：服务端返回 `autoSteer.turnId = "turn-old", count = 2` 而当前活跃回合为 `"turn-new"`；⑥ 推进可控时钟验证告警达阈值后 `<= 6s` 呈现 |
| MOCK 桩 | `MOCK-SD001-03`（Mock `timeline.refetch/subscribe`、`rpc.call` 与 `unsubscribe` 计数） |
| 精确请求或操作 | 驱动完整生命周期并推进定时器（`5_000ms` / `20_000ms` / `6_000ms` 窗口） |
| 执行命令与步骤 | `cd /Users/didi/paseo-plugins/session-dock && node --import tsx --test tests/timeline-monitor.test.ts` |
| 预期响应 / 断言 | ① 同 `(turnId, callId)` 原地合并为 1 条记录并保留初始 `firstSeenAt`，**不重复累计为多步失败或 `same×4` 打转**；② ISO 时间戳正确转数值毫秒，无效时间戳转 `null` 不致 `NaN` 坏掉阈值；③ **重连双分支与终态单调不倒退**：**3a `replacement`** 立即清空旧代次条目、`firstSeenAt` 与旧 `bufferedEvents`，仅以新 `refetch` 快照为唯一基线并叠加**新 `epoch-2` 期间实时事件**，**旧 `epoch-1` 事件绝不混入**；**3b `subscription_restored`** 保留当前 `epoch`、先缓冲再以快照覆盖基线并叠加 `bufferedEvents` 裁剪 `<=200` 条；**终态单调负断言**：快照（或本地）已为 `"completed"` / `"failed"` / `"canceled"` 的 `(turnId, callId)` 在面对缓冲滞后到达的同键 `"running"` 事件时**绝不覆盖倒退回 `"running"`**，同时新 `(turnId, callId)` 实时事件不漏；④ **A 切 B 后 `agent-A` 迟到的成功与失败回包均被双代次守卫彻底丢弃**，既不覆写 `agent-B` 状态也不触发 `agent-B` 错误提示，且 `unsubscribe` 立即执行；⑤ 旧 `turnId` 的 `autoSteer` 计数**不渲染为新回合徽标**；⑥ 在 `t.mock.timers` 下，工具/打转条件满足后于 **`<= 6_000ms`（5s tick + 1s 渲染）内**呈现对应 HUD 告警 |
| 预期数据 / 副作用 / 负断言 | 负断言：切走后不再保留 `agent-A` 定时器；同调用多次事件绝不重复计步；终态（`completed`/`failed`/`canceled`）绝不被滞后 `running` 倒退；`replacement` 绝不混入旧 `epoch` 事件；`agent-A` 迟到报错不得污染 `agent-B` |
| 故障与恢复断言 | 当前会话 `refetch` 失败记 warn 后保持运行等待下轮 |
| 清理与恢复 | 销毁 `TimelineMonitor` 并 `timers.reset()` |
| 清理失败 / 中断处置 | N/A |
| 证据计划 / EVID ID | `EVID-SD001-RUN-14` → `$BB_THREAD_STORAGE/session-dock-tests.log` |
| 判定标准 / 结论边界 | 合并去重、`replacement`/`subscription_restored` 分支次序、终态单调不倒退、双代次丢弃、时间戳容错、回合隔离与 `<= 6s` 呈现全通过 |

#### `TC-SD001-15` · `client/web.ts` 畸形 Timeline 与异常外层 `try-catch` 降级

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-15` / `v1.0` / 畸形 timeline 与 HUD 渲染异常外层 `try-catch` 降级保护 |
| 归属服务 / actual worktree | `session-dock` / `/Users/didi/paseo-plugins/session-dock` |
| 入口 / 测试层级 / 网络模式 | `syncSubagentDock()` & `evaluateSessionHud()` / 层 3 · 异常单测 / `MOCK-SD001-03` |
| 优先级及依据 | P0（`AC-SD001-07`、`RISK-SD001-05` 禁止 HUD 拖垮子任务列表与输入区） |
| AC / RISK / CONTRACT / DEC | `AC-SD001-07`、`GOAL-04`、`RISK-SD001-05`、`01` §5 |
| 环境与前置状态 | `ENV-SD001-UNIT` |
| 时钟 / seed / 并发条件 | 同步 |
| DATA 构造 | `DATA-SD001-03`：构造带 getter 抛 `Error("corrupt item")` 的畸形 `AgentTimelineItem` 及非法 `hud` payload，同时传入 2 个正常子 Agent |
| MOCK 桩 | `MOCK-SD001-03` |
| 精确请求或操作 | 触发 `syncSubagentDock` 与 HUD 评估 |
| 执行命令与步骤 | `cd /Users/didi/paseo-plugins/session-dock && node --import tsx --test tests/client-hud-web.test.ts` |
| 预期响应 / 断言 | ① 不向外部抛出未捕获异常；② `.sd-hud-section` 降级显示简洁文案 `"状态监控暂不可用"`，**不包含堆栈文本（如 `Error:` / `at `）**；③ 下方 `.sd-list` 仍完整渲染 2 个子 Agent 行且点击/归档交互正常 |
| 预期数据 / 副作用 / 负断言 | 负断言：不破坏 `.sd-card` 宿主挂载，不隐藏 `.sd-list` |
| 故障与恢复断言 | 后续恢复正常输入后 HUD 自动恢复正常渲染 |
| 清理与恢复 | 卸载 Mock DOM |
| 清理失败 / 中断处置 | N/A |
| 证据计划 / EVID ID | `EVID-SD001-RUN-15` → `$BB_THREAD_STORAGE/session-dock-tests.log` |
| 判定标准 / 结论边界 | 异常不外泄、无堆栈展示且子列表 100% 存活 |

#### `TC-SD001-16` · 本机真实 `pi` & `grok` CLI 零污染、定向清理与解析验证

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-16` / `v1.1` / 本机真实 `pi` 零残留与 `grok`（`grok-4.7` `low`）定向清理不伤及既有记录及 `UNK-01` 校验 |
| 归属服务 / actual worktree | `session-dock` / `/Users/didi/paseo-plugins/session-dock` |
| 入口 / 测试层级 / 网络模式 | `/Users/didi/.local/bin/pi` & `/Users/didi/.grok/bin/grok` / 层 4 · 真实 CLI 冒烟 / **全真实（无 Mock）** |
| 优先级及依据 | P0（`GOAL-03` `pi` 零残留 + `grok` 定向清理不误删用户记录、`UNK-01` 高噪声 JSON 遵循率） |
| AC / RISK / CONTRACT / DEC | `AC-SD001-06`、`GOAL-03`、`UNK-01`、`DEC-SD001-05` |
| 环境与前置状态 | `ENV-SD001-LIVE`；执行前记录 `~/.pi/agent/sessions` 文件总数/清单，以及本机 `~/.grok/` 会话目录与索引基线清单（含既有用户会话哨兵条目） |
| 时钟 / seed / 并发条件 | 依次运行 3 组高噪声会话样本（普通工具输出、长报错堆栈、含已脱敏 `[REDACTED]` 文本） |
| DATA 构造 | `DATA-SD001-06`（仅传已脱敏输入至临时 prompt 文件，严禁传真实凭据） |
| MOCK 桩 | **无 Mock**（真实调用 `pi` 与 `grok`） |
| 精确请求或操作 | ① 执行与 `summarizer.ts` 一致的 `pi` 参数（`pi -p --model magpie/group/normal --thinking low --no-session --no-tools --no-extensions --no-mcp --no-skills --no-prompt-templates --no-themes --no-context-files --system-prompt ...`）3 组；② 以 `GROK_MEMORY=0 GROK_SESSION_SEARCH=0` 在独立临时目录执行 `grok --model grok-4.7 --reasoning-effort low --deny * --no-subagents --disable-web-search --max-turns 3 --output-format json --json-schema ...` 1 组并触发 `summarizer` 的**本次会话定向清理函数** |
| 执行命令与步骤 | 在 `ENV-SD001-LIVE` 下前后核对 `~/.pi/agent/sessions` 与 `~/.grok/` 会话/索引清单及 Paseo `agents.list`，将 stdout 送入 `summarizer.ts` 解析函数（含 allowlist + `stripUnverifiedCommitSha` + `redactSecrets`）验证 |
| 预期响应 / 断言 | ① 单次耗时 `< 45s` 且退出码 `0`；② `summarizer` 成功提取并通过 allowlist 校验四态字段（`goal`/`progressDone`/`progressCurrent`/`blocked`），不含未核验 SHA 与敏感凭据；③ **`pi` 零残留**：`~/.pi/agent/sessions` 与 Paseo `agents.list` **前后完全一致（`+0` 残留）**；④ **`grok` 定向清理**：本次生成的临时目录与本次新增 Grok 本地会话目录/索引条目被精确清除（`+0` 新增残留），**且用户既有 Grok 会话记录 100% 完好未被误删** |
| 预期数据 / 副作用 / 负断言 | 负断言：不触发 Paseo hooks、不创建新会话或子 Agent、不删除既有 `~/.grok` 用户历史会话 |
| 故障与恢复断言 | 若某样本外层包 markdown fence，容错提取 JSON 成功率须满足可解析要求；若失败如实记录 `UNK-01` 观测 |
| 清理与恢复 | 删除 `/tmp/sd001-e2e-<runId>/cli-samples/` 临时文件并复核前后清单一致 |
| 清理失败 / 中断处置 | 如遗留运行进程执行 `kill` 并记录 |
| 证据计划 / EVID ID | `EVID-SD001-RUN-16` → `$BB_THREAD_STORAGE/sd001-e2e-<runId>/cli-smoke.log` |
| 判定标准 / 结论边界 | 真实 `pi`/`grok` 隔离参数可执行、JSON 可解析、`pi` 零残留且 `grok` 定向清理不误删既有记录 |

#### `TC-SD001-17` · 隔离 Paseo Web UI E2E：旧卡前置复现降级、唯一 `.sd-card` 与显式归档回零

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-17` / `v1.2` / 隔离宿主 E2E：旧插件造卡→切换新插件→旧卡降级、唯一 `.sd-card`、显式归档全部子 Agent 回到 0 子列表与胶囊回看 |
| 归属服务 / actual worktree | `session-dock` / `/Users/didi/paseo-plugins/session-dock` |
| 入口 / 测试层级 / 网络模式 | 隔离 Paseo Web UI（`http://127.0.0.1:<e2ePort>`，`PASEO_HOME=$ISOLATED_PASEO_HOME`）/ 层 4 · 真浏览器 E2E（`e2e` + `chrome-devtools`）/ **全真实** |
| 优先级及依据 | P0（`AC-SD001-01,03,04`、Atrium 多分屏宽度对齐、旧卡降级可复现验证与 E2E 红线） |
| AC / RISK / CONTRACT / DEC | `AC-SD001-01,03,04,07`、`GOAL-01`、`IMP-SD001-01` |
| 环境与前置状态 | `ENV-SD001-LIVE`（隔离 `PASEO_HOME` + 独立端口 + 临时工作区）；可复现前置：先挂载旧基线 `subagent-dock`（`e4a2778`）创建会话 `[SD001-E2E-${runId}]-legacy` 派发 1 个子 Agent 生成落盘旧卡，再停 daemon 切换 `session-dock`（执行迁移）后重启 |
| 时钟 / seed / 并发条件 | 真实运行环境；UI 等待上限 `15s` 与业务 `5s` tick 独立计时 |
| DATA 构造 | `DATA-SD001-07`：前置旧卡会话 `[SD001-E2E-${runId}]-legacy` + 新测试会话 `[SD001-E2E-${runId}]-main`，均记录精确 `agentId` 至 manifest |
| MOCK 桩 | **无 Mock** |
| 精确请求或操作 | 1) 核查加载 `manifest`（`id="session-dock"`）与代码指纹并清空 console 基线；2) 打开 `[SD001-E2E-${runId}]-main` 初始 `idle` 态 → 观察胶囊并点击展开跨越 1 个 `5s` tick；3) 派发带子 Agent 的短任务使其呈现「运行中 + 有子 Agent」态；4) **显式归档全部子 Agent**（调用归档动作并核对当前主会话下 `agents.list` 子 Agent 列表为空 `=== 0`）使主会话确定回到 **0 子 Agent** 态（验证运行期仅渲染 `.sd-hud-section` 且不存在 `.sd-list`，以及随后空闲态自动收起为胶囊）；5) 打开 `[SD001-E2E-${runId}]-legacy` 验证历史旧卡降级 |
| 执行命令与步骤 | 依 `e2e` 技能 + `chrome-devtools` 执行并采集截图、DOM 选择器计数与 console 日志 |
| 预期响应 / 断言 | ① 全程 `document.querySelectorAll(".sd-card").length <= 1`；② 空闲无告警无子 Agent 时 `pillVisible` 为真（底部胶囊可见）、卡片收起；点击胶囊展开后跨越下一个 `5s` tick 仍保持展开可回看；③ 有子 Agent 时唯一 `.sd-card` 含 `.sd-hud-section` + `.sd-list` 零叠层，Atrium 单栏/分屏下宽度与 Composer 对齐；**显式归档全部子 Agent 且 `agents.list` 子 Agent 列表确认为空后**，回到 0 子 Agent 运行/展开态时仅含 `.sd-hud-section`（`document.querySelectorAll(".sd-list").length === 0`）；④ 旧卡页面确定性降级显示 `"Plugin timeline item unavailable."` 且可正常交互不白屏；⑤ 浏览器 `console.error` 与未捕获 `pageerror` 为 `0` |
| 预期数据 / 副作用 / 负断言 | 负断言：全程无 `2` 张 `.sd-card` 同时存在；不得以仅“等待子 Agent 结束但未归档”当作回到 0 子 Agent 态；无 React/插件未捕获异常 |
| 故障与恢复断言 | 若加载或渲染异常，立即保留隔离 daemon 日志与浏览器 console |
| 清理与恢复 | 按 `manifest.createdIds` 归档 `[SD001-E2E-${runId}]-legacy`、`[SD001-E2E-${runId}]-main` 及子 Agent，核对 `agents.list` 前后一致 |
| 清理失败 / 中断处置 | 按 manifest `agentId` 手动调用 `archive_agent` |
| 证据计划 / EVID ID | `EVID-SD001-RUN-17` → `$BB_THREAD_STORAGE/sd001-e2e-${runId}/`（含截图、console 日志与 manifest） |
| 判定标准 / 结论边界 | 真浏览器旧卡复现降级、唯一 `.sd-card`、显式归档全部子 Agent 且 `agents.list` 为空后 0 子列表态、胶囊回看与零报错断言全通过 |

#### `TC-SD001-18` · 隔离 Paseo Web UI E2E：Settings 默认态、只切 runner 生效与真实摘要闭环

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-18` / `v1.1` / 隔离宿主 E2E：Settings 默认值核验、只切 runner 自动解析模型与真实 timeline → runner → HUD 四态闭环 |
| 归属服务 / actual worktree | `session-dock` / `/Users/didi/paseo-plugins/session-dock` |
| 入口 / 测试层级 / 网络模式 | 隔离 Paseo Settings UI + Web 会话 HUD / 层 4 · 真浏览器 E2E（`e2e` + `chrome-devtools`）/ **全真实** |
| 优先级及依据 | P0（`AC-SD001-05,06` 证明 Settings 持久化、有效模型切换与端到端真实摘要闭环） |
| AC / RISK / CONTRACT / DEC | `AC-SD001-05,06`、`CONTRACT-SD001-01` |
| 环境与前置状态 | `ENV-SD001-LIVE`；记录脱敏后的插件 Settings 7 字段原值（**禁保存整份宿主配置**） |
| 时钟 / seed / 并发条件 | 真实持久化；UI 元素等待 `15s` 与摘要业务超时 `45s`/防抖 `10s` 分别计时 |
| DATA 构造 | `DATA-SD001-07`：测试会话 `[SD001-E2E-${runId}]-summary`（运行多步只读检查产生真实 timeline）；仅记录脱敏 Settings 7 字段原值 |
| MOCK 桩 | **无 Mock** |
| 精确请求或操作 | 1) 导航至 `Settings -> Plugins -> Session Dock` 检查默认值；2) 保持 `summaryRunner="pi"`，在测试会话触发真实 timeline 并走插件摘要闭环（回合结束防抖 `10s` 或点击刷新），观测 HUD 四态；3) 回 Settings **仅将 `summaryRunner` 切为 `"grok"`（不手工改 `summaryModel`）**保存并 `reload` 页面验证持久化；4) 再在测试会话触发插件摘要闭环，核查服务端/HUD 生效 `runner="grok"`、`model="grok-4.7"`；5) 仅在隔离宿主验证 `autoSteerEnabled` 开关保存与回显（**若受限共用日常宿主，则严禁打开全局 `autoSteerEnabled`，该子项记 `未测/受限于共享宿主`**）；6) 还原全部 Settings 为测试前记录的原值并刷新确认 |
| 执行命令与步骤 | `e2e` + `chrome-devtools` 交互操作 + `reload` 后 DOM 断言 + 前后脱敏配置比对 |
| 预期响应 / 断言 | ① 初次进入：`summaryEnabled === true`、`summaryRunner === "pi"`、`summaryModel === "magpie/group/normal"`、`summaryIntervalSec === 180`、`autoSteerEnabled === false`、`autoSteerCooldownSec === 300`、`autoSteerMaxPerTurn === 2`；② `pi` 与切 `"grok"` 后均走通「真实 timeline → 已配置 runner → HUD 展示 `goal`/`done`/`current`/`blocked` 四态」，且切 `"grok"` 未改 `summaryModel` 时生效 `model === "grok-4.7"`、`grok` 本次调用无本地残留；③ 保存并刷新后配置持久化，测试完毕还原至原值且零控制台报错 |
| 预期数据 / 副作用 / 负断言 | 负断言：日志/证据中绝不保存整份 `config.json` 或凭据；共享宿主机严禁开启 `autoSteerEnabled: true` |
| 故障与恢复断言 | 若真实摘要解析异常，保留脱敏服务端 warn 与浏览器 console |
| 清理与恢复 | 按 `manifest.createdIds` 归档测试会话，还原测试前原值并刷新核对 |
| 清理失败 / 中断处置 | 检查隔离 `PASEO_HOME` 下插件设置并手工还原 |
| 证据计划 / EVID ID | `EVID-SD001-RUN-18` → `$BB_THREAD_STORAGE/sd001-e2e-${runId}/settings-summary-e2e.png` |
| 判定标准 / 结论边界 | 默认值、只切 runner 自动模型闭环、持久化与还原原值全通过（若共享宿主受限，自动开关项显式标未测） |

#### `TC-SD001-19` · 隔离 Paseo 运行会话 Steer E2E：手动 RPC 与自动巡检双通道实证（`UNK-02`）

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-19` / `v1.2` / 确定性活跃回合保持/释放 + 服务端结构化日志 `{ agentId, turnId, source }` 实证手动 `"manual"` 与隔离宿主自动巡检 `"poll"` 双通道（`UNK-02`） |
| 归属服务 / actual worktree | `session-dock` / `/Users/didi/paseo-plugins/session-dock` |
| 入口 / 测试层级 / 网络模式 | 隔离 Paseo 真实会话 + HUD 手动按钮 + 服务端自动巡检 / 层 4 · 真实联调 E2E / **全真实** |
| 优先级及依据 | P0（关闭 `UNK-02`：以可复跑保持/释放步骤与结构化日志精确区分 `source: "manual"` / `"poll"` / `"hook"`，验证无 `sourceAgentId` `activeTurnBehavior: "steer"` 真实注入） |
| AC / RISK / CONTRACT / DEC | `AC-SD001-05`、`UNK-02`、`RISK-SD001-07`、`CONTRACT-SD001-03` |
| 环境与前置状态 | `ENV-SD001-LIVE`（隔离专用 `PASEO_HOME` + 独立端口 + 临时工作区 `/tmp/sd001-e2e-${runId}/workspace`）；若受限只能共用日常宿主，仅可执行子路径 A，**严禁打开全局 `autoSteerEnabled`，子路径 B 必须记为 `未测/受限于共享宿主`，绝不拿子路径 A 顶替** |
| 时钟 / seed / 并发条件 | 确定性活跃回合保持/释放窗口：在隔离工作区放置受控门控文件 `.sd001-hold` 与只读阻塞脚本（`scripts/hold-loop.sh`，轮询检查 `.sd001-hold` 是否删除、上限 `60s` 防卡死），使告警命中后同一 `turnId` 确定保持 `running` 直至完成点击或 `15s` 巡检观察并由测试主动删除 `.sd001-hold` 释放；UI 等待 `15s` 与巡检 `15s` 独立计时（`300s` 冷却交由 `TC-SD001-05` 验证） |
| DATA 构造 | `DATA-SD001-07`：在 `/tmp/sd001-e2e-${runId}/workspace` 预先放入 `.sd001-hold` 与只读脚本；新建隔离工作区测试会话 `[SD001-E2E-${runId}]-steer-manual`（与隔离宿主下的 `-steer-auto`），指示 Agent 先连续 4 次读取临时工作区中不存在的只读路径（间隔 `< 30s` 触发当前 `turnId` 高置信 `looping`）后再执行只读保持脚本等待 `.sd001-hold` 移除，确保告警命中后**同一 `turnId` 持续保持活跃**；记录精确 `agentId` 至 manifest |
| MOCK 桩 | **无 Mock** |
| 精确请求或操作 | **子路径 A（手动 RPC 注入，`source: "manual"`）**：保持 `autoSteerEnabled=false`，待 `-steer-manual` 在 `.sd001-hold` 保持期出现告警且「纠偏 Steer」按钮可用后点击按钮，采集 RPC 响应与服务端结构化日志后删除 `.sd001-hold` 释放回合；**子路径 B（隔离宿主自动巡检首发注入，`source: "poll"`）**：在隔离 `PASEO_HOME` 开启 `autoSteerEnabled=true`，重建 `.sd001-hold` 后启动 `-steer-auto` 会话触发同款只读 `looping` 种子并保持同一 `turnId` 运行跨越 `15s` 巡检周期，待巡检命中触发自动 Steer 且捕获服务端结构化日志与 HUD「已自动纠偏 1/2」徽标后删除 `.sd001-hold` 释放回合（若需确保隔离观测到 `source: "poll"` 而非仅 `source: "hook"`，可于 `looping` 已在 `hold` 阶段稳定命中且暂未触发 hook 后由 `15s` 巡检完成首发，并核验日志中 `source` 字段） |
| 执行命令与步骤 | ① 经 `chrome-devtools` 网络/RPC 与时间线视图观测 `session-dock.trigger-steer`（含 `agentId`、`expectedTurnId`）与 HUD「已自动纠偏 1/2」；② 检查隔离 `PASEO_HOME` 服务端日志中 `[session-dock]` 结构化审计记录 **`{ agentId, turnId, source: "poll" | "hook" | "manual" }`**；③ 测试前后按 ID 核对未触碰任何非测试会话 |
| 预期响应 / 断言 | ① **子路径 A（手动通道）**：按钮走 `session-dock.trigger-steer` RPC 返回 `{ ok: true, code: "OK" }`，服务端结构化日志精确记录 **`{ agentId: <manualId>, turnId: <expectedTurnId>, source: "manual" }`**；目标测试会话同一活跃 `turnId` 时间线收到固定安全模板纠偏指令并按 `steer` 介入，无 `sourceAgentId` 报错，且 `autoSteer.count` 保持 `0`；② **子路径 B（隔离宿主自动巡检通道）**：服务端结构化日志精确记录 **`{ agentId: <autoId>, turnId: <activeTurnId>, source: "poll" }`**（精准证明由自动巡检触发而非 hook 或手动代打），目标精确、无 `sourceAgentId` 报错，HUD 显示「已自动纠偏 1/2」且同一 `turnId` 时间线可见纠偏介入；③ 释放 `.sd001-hold` 后测试回合正常结束，全程未向任何非测试会话发消息 |
| 预期数据 / 副作用 / 负断言 | 负断言：绝不误向非测试会话发消息；绝不在共享宿主机开启 `autoSteerEnabled`；绝不拿手动直发（`source: "manual"`）或无日志猜测顶替自动巡检（`source: "poll"`）结论 |
| 故障与恢复断言 | 若宿主拒绝无 `sourceAgentId` 的服务端调用，立即捕获脱敏错误响应作为 `UNK-02` 实测阻塞结论，并删除 `.sd001-hold` 释放测试回合 |
| 清理与恢复 | 删除 `.sd001-hold`、停止并归档测试会话、将 Settings 还原至测试前原值、停止隔离 Paseo daemon、释放端口、删除 `/tmp/sd001-e2e-${runId}` 并核对 `lsof`/`ps`/`agents.list` 清理前后一致 |
| 清理失败 / 中断处置 | 删除 `.sd001-hold`，按 manifest `agentId` 强制 `cancel_agent` + `archive_agent` 并 `kill` 隔离 daemon PID |
| 证据计划 / EVID ID | `EVID-SD001-RUN-19` → `$BB_THREAD_STORAGE/sd001-e2e-${runId}/steer-live.log`（含服务端结构化审计日志截取） |
| 判定标准 / 结论边界 | 确定性保持/释放步骤可复跑，结构化日志 `{ agentId, turnId, source }` 分别实证手动 `"manual"` 与隔离巡检 `"poll"` 真实触发，且全测试资源清理恢复完成 |

#### `TC-SD001-20` · 客户端子 Agent 监控（`tests/timeline-monitor.test.ts`）

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-20` / `v1.3` / 客户端子 Agent 订阅槽监控、5s 重算、结束停订保末态与切主会话防串台 |
| 归属服务 / actual worktree | `session-dock` / `/Users/didi/paseo-plugins/session-dock` |
| 入口 / 测试层级 / 网络模式 | `client/timeline-monitor.ts` / 层 3 · 客户端单测 / `MOCK-SD001-03` |
| 优先级及依据 | P0（`REQ-SD001-08` / `AC-SD001-08` 核心子 Agent 监控生命周期与防迟到错写） |
| AC / RISK / CONTRACT / DEC | `AC-SD001-08`、`REQ-SD001-08`、`DEC-SD001-03` |
| 精确场景与断言 | ① 子 Agent 触发 `looping`/`repeat_fail`/`stuck`（`evaluateSessionHud` 传 `activeSubagents: []` 不抑停）并随 5s `ruleTimer` 定时重算；② 仅对 `running`/`initializing` 的非后台、未归档直属子 Agent 建 `timeline.subscribe` + `refetch`；③ 子 Agent 结束或归档后释放订阅、保留最后一次 `evaluation` 并丢弃迟到事件；④ 切换主会话清空 `subMonitors` 并丢弃旧子订阅迟到 `refetch`；⑤ `triggerSteer(childId, expectedTurnId)` 与 `refreshSummary(childId)` 放行已跟踪子 Agent |
| 执行命令与证据 | `cd /Users/didi/paseo-plugins/session-dock && node --import tsx --test tests/timeline-monitor.test.ts` → `EVID-SD001-RUN-20` |

#### `TC-SD001-21` · 行内徽标、摘要、Steer 按钮与汇总（`tests/client-hud-web.test.ts`）

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-21` / `v1.3` / 子 Agent 行内告警徽标、小模型摘要、运行中 Steer 按钮及标题栏/HUD 汇总 |
| 归属服务 / actual worktree | `session-dock` / `/Users/didi/paseo-plugins/session-dock` |
| 入口 / 测试层级 / 网络模式 | `client/web.ts` / 层 3 · DOM 单测 / `MOCK-SD001-03` |
| 优先级及依据 | P0（`REQ-SD001-08` / `AC-SD001-08` 子 Agent 可观测与行内交互契约） |
| AC / RISK / CONTRACT / DEC | `AC-SD001-08`、`CONTRACT-SD001-04` |
| 精确场景与断言 | ① `.sd-header` 与 `.sd-hud-section` 正确汇总主会话与子 Agent 告警数；② `.sd-row-alert-badge` 展示子 Agent 行内告警徽标，`.sd-row-summary` 展示 `subagentSummaries[child.id]` 进度摘要；③ 仅 `status === "running"` 且有活跃告警时显示 `.sd-row-steer-btn`，点击执行 `stopPropagation` 不冒泡触发行导航；④ 子 Agent 行不渲染 `已自动纠偏` 徽标 |
| 执行命令与证据 | `cd /Users/didi/paseo-plugins/session-dock && node --import tsx --test tests/client-hud-web.test.ts` → `EVID-SD001-RUN-21` |

#### `TC-SD001-22` · 主会话判定与告警聚合（`tests/ui-state.test.ts`）

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-SD001-22` / `v1.3` / `isMainDockAgent` 主会话门禁与 `aggregateDockAlertState` 告警聚合破窗 |
| 归属服务 / actual worktree | `session-dock` / `/Users/didi/paseo-plugins/session-dock` |
| 入口 / 测试层级 / 网络模式 | `client/ui-state.ts` / 层 3 · 单测 / `MOCK-SD001-03` |
| 优先级及依据 | P0（`REQ-SD001-08` / `AC-SD001-08` 严禁子会话渲染 Dock/胶囊与高危破窗规则） |
| AC / RISK / CONTRACT / DEC | `AC-SD001-08`、`DEC-SD001-02` |
| 精确场景与断言 | ① `isMainDockAgent` 对子 Agent（即使其自身有子任务）返回 `false`，确保子 Agent 会话不渲染 Dock 或胶囊；② `aggregateDockAlertState` 使用 `subagent:<id>:<key>` 命名空间隔离高危告警键，正确汇总 `subHighCount`/`subAlertCount`/`subAlertAgentCount`；③ 子 Agent 新高危告警穿透折叠态触发展开，已记入 `dismissedIssueKeys` 的旧告警保持收起 |
| 执行命令与证据 | `cd /Users/didi/paseo-plugins/session-dock && node --import tsx --test tests/ui-state.test.ts` → `EVID-SD001-RUN-22` |

#### 阶段 A 服务端用例说明（`tests/auto-steer.test.ts`、`tests/server-rpc.test.ts`、`tests/summarizer.test.ts`）

针对 `v1.3` 子 Agent 监工扩展，阶段 A 服务端测试已覆盖以下 4 类行为：
1. **子 Agent 摘要准入与 `subagentSummaries` 聚合**：`assertEligibleSummaryOrManualSteerAgent` 放行合格直属子 Agent 执行独立 30s 节流与单槽摘要；主会话 `get-hud-state` 返回直属未归档非后台非内部非 helper 子 Agent 的 `subagentSummaries`，而直接对子 Agent 调用 `get-hud-state` 时 `subagentSummaries` 为 `undefined`。
2. **手动 Steer 放行合格子 Agent**：`session-dock.trigger-steer` 传入子 Agent `agentId` 与 `expectedTurnId` 时，校验父会话为合格主会话且子 Agent 自身合格后，以 `FIXED_MANUAL_STEER_TEMPLATE` 发送（不传 `sourceAgentId`）。
3. **自动 Steer 仍拒绝子 Agent**：`server/auto-steer.ts` 即使开启 `autoSteerEnabled` 且子 Agent 命中高置信 `looping`，仍跳过子 Agent（仅作用于顶层主会话）。
4. **权限等待中拒绝**：无论主会话或合格子 Agent，只要 `pendingPermissions.length > 0`，`trigger-steer` 均返回 `PERMISSION_PENDING` 且不调用 `send`。

## 6. Gate 4：设计可评审、可执行

- [x] `01/02/03` 基线明确（`v1.2` `InReview`）；全部 `REQ/AC-SD001-01..07`、`IMP/RISK-SD001`、`UNK-01..02`、`CONTRACT/DEC-SD001` 均有对应 `TC-SD001-01..19` 与清晰分层边界。
- [x] 首轮 CR 报告 [session-dock-docs-cr.md](/tmp/opencode/session-dock-docs-cr.md) 及增量 CR 复审报告 [session-dock-docs-cr-v1.1.md](/tmp/opencode/session-dock-docs-cr-v1.1.md) 提出的 `P1-01..P1-05`、`P1-07..P1-08` 对测试方案的 7 项闭合要求（`TC-SD001-04,05,07,08,09,10,13,14,17,19` 及 `DATA`/`MOCK` 同步）已逐条落实。
- [x] `session-dock` 与 `personal-core` 跨仓入口（含 `PASEO_HOME`、前置覆盖变量拦截与交接失败安全重试）、既有 1621 行单测迁移、隔离 `PASEO_HOME` E2E 方案、真实子进程回收与 `EVID-SD001-RUN-*` 证据槽位均已完整锁定。
- [x] `qa` 独立测试设计 `v1.2` 定向收口已完成（保持 `InReview`），未代填虚构执行结果，未修改 `01–03`、`README.md` 或任何源码/配置。
- [ ] 待主控（`led`）核验放行并经独立 CR（`reviewer-codex-sol`）核验闭合后方可进入 `to-tickets → writing-plans → TDD`。

| 评审版本 / 01/02/03 基线 | 测试设计作者 | 独立评审人及独立性依据 | led 核验人 | 日期 | 结论与问题关闭依据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` / `01/02/03 v1.0`（`e4a2778`） | `qa`（独立于 `01–03` 起草者 `fe` 与实施者） | `reviewer-codex-sol`（独立非作者） | 待 `led` 核验 | `2026-11-29` | `ChangesRequested`（[CR 报告](/tmp/opencode/session-dock-docs-cr.md)：`P1-01..P1-08`、`P2`） | 未审批（被 `v1.1` 替代） |
| `v1.1` / `01/02/03 v1.1`（`e4a2778`） | `qa`（独立于 `01–03` 起草者 `fe` 与实施者） | `reviewer-codex-sol`（独立非作者） | 待 `led` 核验 | `2026-11-29` | `ChangesRequested`（[增量 CR 报告](/tmp/opencode/session-dock-docs-cr-v1.1.md)：`P1-01..P1-05`、`P1-07..P1-08` 测试断言增量缺口） | 未审批（被 `v1.2` 替代） |
| `v1.2` / `01/02/03 v1.2`（`e4a2778`） | `qa`（独立于 `01–03` 起草者 `fe` 与实施者） | 待主控核验放行 / `reviewer-codex-sol` | 待 `led` 核验 | `2026-11-29` | `InReview`（同步闭合增量 CR 全部 7 项测试断言增量：`P1-01..P1-05`、`P1-07..P1-08`） | 待主控核验放行 |

## 7. 编码后执行记录接口（初始化“未执行”，编码后回填）

> 注：本表登记实施后运行测试的真实执行证据编号 `EVID-SD001-RUN-*`，与 `02-impact-analysis.md` §4.1 的设计前阶段 0 取证编号 `EVID-SD001-01..04` 严格区分。

| EVID ID / TC / DATA / MOCK 版本 | 服务 / runId | branch / commit / 环境指纹 | 实际命令与退出码 | 报告 / 日志 / 截图路径 | Mock 命中 / 真实提供方范围 | 清理与恢复证据 | 实际结论及限制 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `EVID-SD001-RUN-01..15` / `TC-SD001-01..15` | `session-dock` & `personal-core` | 待实施后取证 | 待执行 | `$BB_THREAD_STORAGE/{session-dock-tests,personal-core-py}.log` | 层 1 零 Mock；层 2/3 见 `MOCK-SD001-01..03` + 1 条真实子进程回收 | 临时目录已删除证明 | `未执行` |
| `EVID-SD001-RUN-16..19` / `TC-SD001-16..19` | `session-dock`（层 4 CLI 实跑 + 隔离 E2E） | 待实施后取证 | 待执行 | `$BB_THREAD_STORAGE/sd001-e2e-<runId>/` | **全真实依赖**（本机 `pi`/`grok` + 隔离 `PASEO_HOME` Web UI；若共享宿主受限，自动 Steer 子项标未测） | 测试会话已归档、原值已还原、隔离 daemon 已停、Grok 无误删 | `未执行` |
| `EVID-SD001-RUN-20..22` / `TC-SD001-20..22` | `session-dock`（子 Agent 监工客户端 + 阶段 A 服务端） | 待实施后取证 | 待执行 | `$BB_THREAD_STORAGE/session-dock-tests.log` | `MOCK-SD001-01,03` | 进程内自动释放 | `未执行` |

---

## 8. QA 前置可测性反馈追踪（`v1.0` 发现 → `v1.1` / `v1.2` 已由 `01–03` 锁定并吸收至本文）

`v1.0` 阶段独立 QA 识别的 5 项前置可测性反馈及 `v1.1` 增量 CR 收口项已在 `01–03 v1.2` 中全部明确锁定，并同步落地至本测试方案 `v1.2` 对应测试用例：

1. **裸 `token=` 脱敏缺口**：`03` §2.2/§3.2 已明确扩展 `GENERIC_SECRET_KV_RE` 覆盖裸 `token=`，本方案 `TC-SD001-07`（全链路输入/返回/日志）与 `TC-SD001-01`（命令首行）均已列为必测项。
2. **Runner 切至 `grok` 自动回退 `grok-4.7` + `low`**：`01` §4.1 & `03` §3.2 已定义 `resolveEffectiveSummaryModel(runner, rawModel)` 与 `--reasoning-effort low`，本方案 `TC-SD001-06` 与 `TC-SD001-18` 已覆盖只切 `summaryRunner` 场景及精确 argv 断言。
3. **手动折叠状态机与存储契约**：`01` §3.1 & `03` §2.2/§5 已分离 `pillVisible` 与 3 级 `cardExpanded` 并锁定唯一键 `session-dock:ui:v1:<agentId>`（`{ manualState, dismissedIssueKeys: string[], updatedAt }`，上限 `16`），本方案 `TC-SD001-13` 已全面覆盖多告警并存折叠与新告警破窗。
4. **手动 Steer 唯一 RPC 与 `autoSteer` 命名**：`03` §4.1–4.2 已统一为 `session-dock.trigger-steer` RPC 与 `autoSteer` DTO 字段（消除 `autoSteerStats` 歧义），本方案 `TC-SD001-10`、`TC-SD001-12` 与 `TC-SD001-19` 已全部对齐。
5. **无工具记录时不报 Todo 漂移 & 测试框架/性能口径收敛**：`03` §3.3 已补充“最近无工具记录不误报漂移”，`01` §6 & `03` §2.2/§7 已统一为固定 200 条样本 `p50 < 5ms` 与 `node:test` + 轻量 Mock DOM（层 1–3）+ `e2e`（层 4），本方案 `TC-SD001-01` 与 `TC-SD001-03` 已同步锁定。

---

## 9. 评审与放行记录

| 评审版本 | 作者 | 评审人/放行 | 日期 | 结论 | 审批对应指纹（审前基线 SHA-256） |
| --- | --- | --- | --- | --- | --- |
| `v1.2` | `qa` | `led (主控核验，基于 reviewer-codex-sol 首轮+v1.1 增量复审报告逐条关闭 P1-01..P1-08)` | `2026-11-29` | `Approved` | `21f9477522a75cb1b11ac35e5b82bbc9b3b54f35c389a1b5722fd` |
| `v1.3` | `rd` | 待主控核验 | `2026-11-30` | `InReview`（新增 `TC-SD001-20..22` 与阶段 A 服务端用例说明） | 待核验 |
