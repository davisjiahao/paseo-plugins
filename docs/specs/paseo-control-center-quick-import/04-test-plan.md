# 04 · 独立测试方案与用例设计：控制中心界面与快速导入

> 本文是**代码前的独立测试设计（Gate 4）**，依据增量 [01 PRD](01-prd.md)、[02 影响分析](02-impact-analysis.md) 与 [03 技术方案](03-tech-spec.md) 编写，沿用 [控制中心基线测试方案](../paseo-control-center/04-test-plan.md) 的隔离沙箱与零泄露审计体系。本文不填写虚构执行结果，编码后在 §7 关联真实证据与 `/tmp/pcc-quick-import-qa/` 实拍产物。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `paseo-control-center-quick-import`（增量需求，Gate 1–4 批准后拆票） |
| 文档视角 / 归属服务 | 单仓插件切片 / `paseo-control-center`（Client UI + Plugin Server） |
| 文档 ID / 模板修订 | `DOC-PCC-QI-04-TEST-PLAN` / `v2.0` |
| 文档版本 | `v0.1`（Gate 4 送审稿） |
| 文档状态 | `Approved`（独立测试设计、复审与主控验收边界核验） |
| 作者 / 责任人 | `qa`（独立测试设计，不承担业务源码实现） |
| 贡献人 / 基线来源 | `led`（01/02/03 增量草案）、既有 `tests/e2e/pcc.e2e.mjs` 与 `http-audit.mjs` |
| 独立评审人 / led 核验人 | `reviewer` / `led`，证据见 [规格索引](SPEC.md) |
| 更新日期 / 来源核查日期 | `2026-12-01` / `2026-12-01` |
| 关联文档与版本 | [01 PRD](01-prd.md) (`v0.2`)、[02 影响分析](02-impact-analysis.md) (`v0.1`)、[03 技术方案](03-tech-spec.md) (`v0.1`) |
| 共享总纲 / 共享契约 | 单仓插件；沿用 `paseo-control-center/shared/` 与基线 [03 技术方案](../paseo-control-center/03-tech-spec.md) |
| 本服务切片 / 实际工作区 | `/Users/didi/paseo-plugins/paseo-control-center`（分支 `main`，基线 `9beb913`） |
| 适用 / 裁剪 | 适用：Server 单元/集成测试（导入解析、映射、脱敏、只读 DB、并发判重）、真实隔离宿主浏览器 E2E（宽/窄、深/浅、交互闭环、旧入口回归、零泄露审计）。裁剪：独立 BFF、远程生产 DB、跨仓切片不适用（N/A：本地 daemon 插件架构）。 |
| Gate / 审批对应版本 | `Gate 4` / `v0.1`（详细执行证据待实现后生成） |

### 设计复审补充断言

- 适配正例使用 [03 技术设计](03-tech-spec.md) 的构造字段。CC Switch 夹具用 `providers(id,app_type,name,settings_config,meta)`，含主数据库未 checkpoint 的已提交 WAL 行。来源目录只读，比较全目录相对路径、摘要及元数据，包括已有 WAL/SHM，无写权限期间仍能读出提交记录。Magpie 独立写入 `library.json` 与 `providers.json`，损坏其中一份时另一类仍可导入。
- 同时选择两个来源后修改其中一个选中的配置，断言只改动项为 `stale`，另一个成功。未选条目漂移不阻塞。测试并行双提交和旧 Magpie 导入/手动保存交错，断言仅一个配置生效且赢家引用不变。通过既有存储故障注入或隔离的可控 store 替身，在 Vault 成功后制造保存失败，断言只清理失败尝试的新引用，其他条目按结果刷新。UI RPC 旧回包测试用 Playwright 在隔离宿主入口受控延迟释放响应，和服务端真实落盘失败分别记录。
- 用本地假命令和假 HTTP 端点核对导入、待补 Key 的手动启用及加入模型路由均无调用。健康 MCP 手动启用后才产生调用。在原有脱敏列表、详情、失败日志及页面请求中验证 query/args/header/env 哨兵均无明文泄漏。
- AC2 覆盖宽窄×深浅四组合与键盘确认；AC6 从旧深链及 MCP 页原有 Magpie 入口验证真实 UI。TC-QI-12 指 MCP 手动启用，待补 Provider 启用与加入路由断言归 TC-QI-07。宿主隔离仅核对访问边界及路径元数据，禁止解析实际用户资料和凭据。
- 待补凭据 MCP 从已有手动启用入口返回待补配，假进程和假端点均零调用。加入可写源数据库且缺少或不可安全访问必要 sidecar 的夹具，用受控文件边界证明源目录全过程无写入，取得 WAL 视图或明确返回来源失败。验证 Magpie `off` 保留禁用且不同 Key 在同协议下不会错误合并。

### 改版前实拍基线

基线 `9beb913` 的默认 `1440×900` 视口隔离 Chrome 回归通过。报告在 `/tmp/pcc-quick-import-qa/baseline/default-1440x900/e2e-summary.json`，旧首页实拍为同目录的 `01-control-center-providers.png`。较矮视口的临时 checkout 两次在宿主启动阶段等待超时，窄深基线未采集。此记录仅验证旧版。

## 1. 策略、入口与覆盖

### 1.1 各服务独立入口

| 变更面 / 调用方 | 自身验收入口与环境 | 层级与工具版本 / runner | 真实依赖与 MOCK 边界 | 可得结论 / 不覆盖范围 | 脚本与证据计划位置 |
| --- | --- | --- | --- | --- | --- |
| **Client UI（方案 A 概览 + 快速导入弹窗 + 4 Tab）** | 隔离 Paseo Daemon 托管的 `https://app.paseo.sh` 插件侧边栏入口 | `e2e` 技能 + Playwright + 独立 `Google Chrome`（`tests/e2e/pcc.e2e.mjs --isolated`） | 真实宿主 WebSocket RPC/订阅 + 隔离 `SANDBOX_HOME` 文件/SQLite；仅 RPC 写入失败/过期竞态注入使用受控 Playwright/Server 桩 | 可证明真实浏览器渲染、宽/窄响应式、深/浅主题、键盘焦点、交互流程与 DOM/WS/HTTP 零泄露；不自动证明真实用户本机未脱敏生产配置 | `paseo-control-center/tests/e2e/pcc.e2e.mjs`；实拍 `/tmp/pcc-quick-import-qa/` |
| **Plugin Server（导入发现、映射、Apply、SecretsVault）** | `pcc.import.preview` / `pcc.import.apply` RPC + `ConfigStore` / `SecretsVault` | Node `tsx --test`（`tests/integration/`、`tests/providers/`、`tests/mcp/`） | 真实 `sqlite`/文件解析器 + 隔离 `SANDBOX_HOME` 匿名夹具（含只读 `cc-switch.db`、Magpie 库、6 CLI 合成配置） | 可证明解析映射、判重冲突、只读不改源、禁用态落盘、部分失败清理与并发幂等；不替代真实浏览器 UI 交互 | `paseo-control-center/tests/integration/`、`tests/providers/`、`tests/mcp/` |
| **只回归调用方（旧入口与既有流程）** | 4 个 Tab（Providers/MCP/Skills/Hooks）、折叠详情、首屏告警条、Takeover 矩阵、既有 Magpie MCP 入口 | `tests/e2e/pcc.e2e.mjs --isolated` + `npm test` | 真实隔离 Daemon + 既有 M1/M2 本地回环桩 + 合成 Codex/Magpie 夹具 | 可证明方案 A 改版未破坏原 Tab 导航、接管/还原、端口冲突告警与既有 Magpie MCP RPC | `paseo-control-center/tests/e2e/pcc.e2e.mjs`、`tests/mcp/` |

```mermaid
flowchart LR
    subgraph SANDBOX["隔离沙箱 SANDBOX_ROOT（严禁触碰真实 ~/.paseo / ~/.cc-switch / ~/.config）"]
      B["独立 Chrome Profile (Playwright)"] -->|"真实宿主 WS RPC / 订阅"| D["隔离 Paseo Daemon"]
      D --> S["PCC Plugin Server (pcc.import.*)"]
      S -->|"只读解析 + SHA-256 校验"| SRC["匿名多工具夹具 (~/.cc-switch/cc-switch.db, Magpie, 6 CLI)"]
      S -->|"写入禁用态 / SecretRef"| PCC["隔离 PCC ConfigStore & SecretsVault"]
      B -->|"http-audit.mjs + DOM/WS 审计"| AUD["零明文泄露断言"]
    end
    B -.->|"仅异常/竞态用例注入"| M["受控故障桩 (写入失败 / 延迟旧回包)"]
```

### 1.2 需求、风险与用例追溯

| REQ / AC | IMP / RISK | CONTRACT | 服务入口 | TC 清单与优先级 | DATA / MOCK | 裁剪或备注 |
| --- | --- | --- | --- | --- | --- | --- |
| **AC1** 首屏入口、折叠详情、异常定位 | IMP1 | CONTRACT4 | Client UI | `TC-QI-01` (P0), `TC-QI-11` (P0) | `DATA-QI-01`, `MOCK-QI-03` | 覆盖方案 A 单栏、端口/连接折叠展开、故障横幅 |
| **AC2** 宽/窄窗、深/浅主题、键盘焦点 | IMP1 | CONTRACT4 | Client UI | `TC-QI-02` (P0) | `DATA-QI-01`, `DATA-QI-05` | `1280x800` & `390x844`，Light/Dark，长名称不截断不重叠 |
| **AC3** 多来源发现、多选、一次提交、即时刷新 | IMP2, IMP3 | CONTRACT1, CONTRACT2 | Client UI + Server | `TC-QI-03` (P0), `TC-QI-04` (P0) | `DATA-QI-01`, `DATA-QI-02` | 覆盖 >=2 来源多选提交及 `providers_changed`/`mcp_changed` |
| **AC4** 零写入副作用、重复幂等、冲突、来源失效、MCP 禁用态、源只读 | IMP2, IMP4 | CONTRACT1, CONTRACT2 | Server + Client UI | `TC-QI-05` (P0), `TC-QI-06` (P0), `TC-QI-07` (P0) | `DATA-QI-03`, `DATA-QI-04` | 校验源配置与 `cc-switch.db` SHA-256 零变化；stdio MCP 默认禁用 |
| **AC5** 空来源、坏配置、过期预览、写入失败重试、脱敏零泄露、竞态旧回包 | IMP4 | CONTRACT1, CONTRACT3, CONTRACT4 | Server + Client UI | `TC-QI-08` (P0), `TC-QI-09` (P0), `TC-QI-10` (P0) | `DATA-QI-05`, `DATA-QI-06`, `MOCK-QI-01`, `MOCK-QI-02` | 含关闭/重开/切来源旧回包丢弃、部分失败保留勾选与孤立引用清理 |
| **AC6** 原有 4 Tab 与接管/还原、既有 Magpie 入口回归 | IMP1, IMP2 | CONTRACT4 | Client UI + Server | `TC-QI-11` (P0) | `DATA-QI-01`, `DATA-QI-07` | 复用既有 `pcc.e2e.mjs` 接管/还原与 Magpie MCP 用例 |
| **AC7** CC Switch & Magpie Provider 映射、只读 DB、缺凭据/不支持状态 | IMP3, IMP5 | CONTRACT2, CONTRACT3 | Server + Client UI | `TC-QI-04` (P0), `TC-QI-07` (P0), `TC-QI-12` (P0) | `DATA-QI-02`, `DATA-QI-04` | 覆盖 4 协议、`HTTP(S)` 校验、userinfo URL 拒绝、待补凭据禁用态 |

## 2. 环境、版本与可复跑执行设计

| ENV ID / 服务 | actual worktree / 分支 | 计划环境、入口与访问前提 | 资产指纹与版本取证方法 | 客户端/浏览器/依赖版本 | 隔离限制 |
| --- | --- | --- | --- | --- | --- |
| `ENV-PCC-UNIT` / Plugin Server | `/Users/didi/paseo-plugins/paseo-control-center` (`main`) | 本地 Node 隔离进程，仅读写 `SANDBOX_ROOT` | `git rev-parse HEAD`、`node -v`、`package.json` | Node ESM (`tsx ^4.21.0`, `typescript ^5.9.3`, `zod ^4.4.3`) | 严禁读取或写入宿主机 `~/.paseo`、`~/.cc-switch`、`~/.config` |
| `ENV-PCC-E2E` / Client UI + Daemon | `/Users/didi/paseo-plugins/paseo-control-center` (`main`) | `pcc.e2e.mjs --isolated` 探测空闲回环端口拉起隔离 Paseo Daemon + 独立 Chrome 访问 `https://app.paseo.sh` | `git rev-parse HEAD`、Chrome 版本、Playwright 路径与 `e2e-summary.json` | `/opt/homebrew/lib/node_modules/playwright` + `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` | 白名单 `ISOLATED_ENV` / `BROWSER_ISOLATED_ENV`，`PCC_E2E_HOST_SENTINEL` 零继承，`verifyRealHostUnchanged()` 前后哈希一致 |

### 2.1 Runner 与可复跑命令设计

| 字段 | 设计内容 |
| --- | --- |
| Runner 脚本与工作目录 | `paseo-control-center/tests/e2e/pcc.e2e.mjs`（扩展快速导入验收步骤或 `--suite quick-import`）与 `paseo-control-center/tests/integration/*.test.ts`；工作目录 `/Users/didi/paseo-plugins/paseo-control-center` |
| 预检命令与判定 | `git status --short && npm --prefix /Users/didi/paseo-plugins/paseo-control-center run typecheck`（必须 exit 0；真实宿主快照 `captureRealHostSnapshot()` 成功） |
| 单元与集成复跑命令 | `npm --prefix /Users/didi/paseo-plugins/paseo-control-center run typecheck && npm --prefix /Users/didi/paseo-plugins/paseo-control-center test` |
| 真浏览器 E2E 复跑命令 | `node /Users/didi/paseo-plugins/paseo-control-center/tests/e2e/pcc.e2e.mjs --isolated`（以及单跑快速导入子集时 `PCC_E2E_FILTER=quick-import node /Users/didi/paseo-plugins/paseo-control-center/tests/e2e/pcc.e2e.mjs --isolated`） |
| 实拍证据输出目录 | `/tmp/pcc-quick-import-qa/`（按场景存 `before-*.png`、`after-*.png`、`wide-light.png`、`narrow-dark.png`、`quick-import-summary.json`，与 `tests/e2e/artifacts/e2e-summary.json` 互相引用） |
| 超时与重试策略 | 单个 E2E 用例操作超时 `15_000ms`（沿用 Playwright/页面等待条件，**禁止 `sleep`**）；**禁止自动重跑掩盖失败**，首次失败即保留现场截图与 `trace` |
| Cleanup 与端口释放 | `finally` 块强制：关闭浏览器 `browserContext.close()` 核验 `chromeMainPid` 退出 → 停止隔离 Daemon 核验 `daemonPid` / `workerPid` 退出及端口释放 → 关闭本地 Mock 桩释放端口 → 删除 `SANDBOX_ROOT` → `verifyRealHostUnchanged(hostBaselineBefore)` |

## 3. DATA：匿名夹具、只读基线与精确清理

所有夹具**仅使用匿名合成数据与高熵哨兵凭据**（如 `sk-qi-sentinel-${RUN_ID}-*`、`https://api.qi-fixture-${RUN_ID}.invalid/v1`、`http://user:pass-sentinel-${RUN_ID}@bad.invalid/v1`），**严禁读取本机真实工具数据或真实凭据**。

### 3.1 数据集矩阵

| DATA ID | 用途 / AC | 构造来源与方法 | 必须精确定义的特征值 | 归属与读写边界 | 关联 TC / 清理方式 |
| --- | --- | --- | --- | --- | --- |
| `DATA-QI-01` | 标准多工具 MCP 发现与旧入口回归 (AC1, AC2, AC3, AC6) | `seedIsolatedSandbox()` 在 `SANDBOX_HOME` 合成 Claude Code、OpenCode、Antigravity、Magpie MCP 库 | Claude (`stdio`: `npx -y @fixture/mcp-alpha`, env 含哨兵 `API_KEY`), OpenCode (`http` + `sse`, 含禁用项 `disabled: true`), Magpie (`mcp-library.json` 含 2 项) | `SANDBOX_HOME`；源目录**只读**，仅 PCC `ConfigStore`/`Vault` 可写 | `TC-QI-01`, `TC-QI-02`, `TC-QI-03`, `TC-QI-11`；随 `SANDBOX_ROOT` 销毁 |
| `DATA-QI-02` | CC Switch & Magpie Provider 映射全集 (AC3, AC7) | 确定性 SQLite 建库脚本生成 `SANDBOX_HOME/.cc-switch/cc-switch.db` + 合成 Magpie Provider JSON + Pi/Paseo/Codex/Claude | CC Switch 含：`openai_chat`、`anthropic_messages`、`gemini`、`openai_responses` 合法 HTTP(S) 项、缺凭据项、含 `userinfo` URL 非法项 (`https://u:sec@x.invalid`)、不支持协议项；Magpie 含自定义模型列表与端点 | `cc-switch.db` 置只读权限 (`0o444`) 并记录初始 SHA-256；仅 PCC `providers` 与 `Vault` 可写 | `TC-QI-04`, `TC-QI-07`, `TC-QI-12`；随 `SANDBOX_ROOT` 销毁 |
| `DATA-QI-03` | 重复与跨源冲突矩阵 (AC4) | 预置 PCC 已有账号 `acct-dup-1` 与 MCP `mcp-dup-1`，同时在 Claude 与 Codex 夹具中注入同名不同配置的 `conflict-srv` | `mcp-dup-1` 与 PCC 现有配置完全一致（标记 `已存在/跳过`）；`conflict-srv` 在 Claude 为 `stdio`、在 Codex 为 `http`（标记 `冲突`） | PCC 已有条目不可被覆盖；源目录只读 | `TC-QI-05`, `TC-QI-06`；按 `RUN_ID` 隔离 |
| `DATA-QI-04` | 空来源、坏配置与来源失效 (AC4, AC5) | 合成空目录（Pi 无配置）、语法损坏 JSON（Antigravity `mcp_config.json` 含非法尾逗号与哨兵堆栈串）、损坏 SQLite 头（仅单来源异常场景） | 坏配置含哨兵串 `RAW_PARSER_LEAK_SENTINEL_${RUN_ID}`；验证仅该来源标 `读取失败`，其它来源正常可勾选，且原报错不透传客户端 | 源目录只读 | `TC-QI-07`, `TC-QI-09`；随 `SANDBOX_ROOT` 销毁 |
| `DATA-QI-05` | 长名称、特殊字符与敏感字段脱敏 (AC2, AC4, AC5) | 生成超长名称（128 字符 `long-provider-name-${RUN_ID}-...`）与多类敏感字段 | 包含命令参数密钥 `--token=tok-arg-${RUN_ID}`、URL query `?api_key=q-sec-${RUN_ID}`、`sk-qi-body-${RUN_ID}`、数值型哨兵 `998877665` | 客户端 DOM/WS/HTTP 零明文命中 | `TC-QI-02`, `TC-QI-09`；随 `SANDBOX_ROOT` 销毁 |
| `DATA-QI-06` | 预览后来源变更（过期预览）(AC4, AC5) | 预览完成后由测试控制面修改 `SANDBOX_HOME` 内 OpenCode 配置文件内容并更新 mtime | 新增/变更 `opencode-drifted-${RUN_ID}`，使 `pcc.import.apply` 服务端重验哈希不一致 | 仅测试沙箱内修改，触发服务端要求重新扫描 | `TC-QI-08`；随 `SANDBOX_ROOT` 销毁 |
| `DATA-QI-07` | 既有 Takeover / 端口冲突基线 (AC1, AC6) | 复用 `pcc.e2e.mjs` 既有 `seedIsolatedSandbox()` 夹具 | 含 Codex `config.toml`（带保注释与数值哨兵）、M1/M2 本地回环 MCP 桩 | 复用基线清理契约 | `TC-QI-01`, `TC-QI-11`；随 `SANDBOX_ROOT` 销毁 |

### 3.2 只读校验与精确清理契约

- **只读基线证明**：在 `pcc.import.preview` 前与 `pcc.import.apply` 后，分别计算 `DATA-QI-01`~`DATA-QI-05` 所有源配置文件与 `SANDBOX_HOME/.cc-switch/cc-switch.db` 的 `SHA-256` 与 `mtimeMs`，断言 **100% 字节级一致**。
- **真实宿主零污染**：沿用 `captureRealHostSnapshot()` / `verifyRealHostUnchanged()`（覆盖 `~/.paseo`、`~/.codex`、`~/.gemini`、`~/.claude`、`~/.pi`、`~/.config/magpie`，并补充 `~/.cc-switch` 只读存在性/摘要核验）。
- **Manifest 记录**：每次 E2E 运行在 `/tmp/pcc-quick-import-qa/manifest-${RUN_ID}.json` 记录 `runId`、`sandboxRoot`、`ports`、`pids`、`sourceSha256Before`、`createdIds` 与 `cleanupState`，`finally` 逆序清理并核验。

## 4. MOCK：隔离桩与能力边界

### 4.1 桩清单与边界

| MOCK ID | 挂载方式与位置 | 精确匹配条件 | 注入行为 / 故障类型 | 命中验证与负断言 | 限制与真实依赖对照 |
| --- | --- | --- | --- | --- | --- |
| `MOCK-QI-01` | 浏览器 Playwright `page.route` / WS RPC 拦截（仅 `pcc.e2e.mjs` 测试上下文） | 精确匹配 `pcc.import.apply` RPC 请求 | 模拟单次写入失败 / 超时（或部分条目失败响应），用于验证失败保留勾选与安全重试 | 断言拦截命中次数 `hits === 1`；取消拦截后第二次点击“重试”走真实服务端成功 | 仅测前端错误态、勾选保留与重试按钮；不能证明服务端真实原子清理（由 `TC-QI-08` 集成测试补测） |
| `MOCK-QI-02` | 浏览器 Playwright 延迟注入（仅 `pcc.e2e.mjs`） | 首次 `pcc.import.preview` 响应延迟 `800ms` | 在首次回包到达前，用户关闭弹窗重开或切换来源触发第二次 `pcc.import.preview` | 断言旧回包（`operationId #1`）被丢弃，UI 仅展示最新 `operationId #2` 结果 | 仅测前端竞态守卫（CONTRACT4）；真实网络延迟另在正常链路观察 |
| `MOCK-QI-03` | 隔离端口占用占位（沿用 `pcc.e2e.mjs` `net.createServer`） | 占用隔离 `gatewayPort` | 触发首屏诊断/端口冲突横幅 `pcc-port-conflict-banner` | 断言首屏可见异常状态与 `pcc-retry-start-btn`；释放端口后点击重试恢复正常 | 仅在隔离测试端口占位，不触碰宿主机默认端口 |

## 5. TC：详细用例设计

### 5.1 用例索引

| TC ID | 归属 / 入口 | 场景与优先级 | 关联 AC / CONTRACT | DATA / MOCK | 实拍 / 证据槽位 |
| --- | --- | --- | --- | --- | --- |
| `TC-QI-01` | UI (`ControlCenterScreen`) | 方案 A 首屏概览、折叠详情与正常/故障状态切换 (P0) | AC1 / CONTRACT4 | `DATA-QI-01`, `DATA-QI-07`, `MOCK-QI-03` | `before-home.png`, `after-home-expanded.png` |
| `TC-QI-02` | UI (响应式 & 主题) | 宽窗(`1280x800`)/窄窗(`390x844`)、深/浅主题、长名称与键盘焦点 (P0) | AC2 / CONTRACT4 | `DATA-QI-01`, `DATA-QI-05` | `wide-light.png`, `narrow-dark.png` |
| `TC-QI-03` | UI + Server (MCP 闭环) | 打开导入自动发现、多来源多选、批量提交、列表即时刷新与禁用态落盘 (P0) | AC3, AC4 / CONTRACT1, CONTRACT2 | `DATA-QI-01` | `import-preview-mcp.png`, `after-mcp-disabled.png` |
| `TC-QI-04` | UI + Server (Provider 闭环) | CC Switch & Magpie 等多来源 Provider 预览、批量导入与 Providers Tab 刷新 (P0) | AC3, AC7 / CONTRACT1, CONTRACT2 | `DATA-QI-02` | `import-preview-providers.png`, `after-providers-tab.png` |
| `TC-QI-05` | UI + Server (幂等 & 零副作用) | 发现/预览/取消零写入；重复提交幂等跳过；源配置与 `cc-switch.db` 严格只读 (P0) | AC4 / CONTRACT1, CONTRACT2 | `DATA-QI-01`, `DATA-QI-02`, `DATA-QI-03` | `e2e-summary.json` (SHA-256 对比) |
| `TC-QI-06` | Server + UI (冲突处理) | 跨源同名不同配置与已有条目冲突标记、默认跳过与不覆盖 (P0) | AC4 / CONTRACT2 | `DATA-QI-03` | `import-conflicts.png` |
| `TC-QI-07` | Server (CC Switch & Magpie 映射边界) | CC Switch 只读 SQLite 查询、4 协议映射、userinfo URL 拒绝、待补凭据与不支持状态 (P0) | AC7 / CONTRACT2, CONTRACT3 | `DATA-QI-02`, `DATA-QI-04` | `tests/integration/` 报告 |
| `TC-QI-08` | Server + UI (过期预览 & 部分失败重试) | 预览后源变动提示重扫；部分条目失败保留勾选、清理孤立引用、安全重试成功 (P0) | AC5 / CONTRACT1, CONTRACT3 | `DATA-QI-06`, `MOCK-QI-01` | `import-stale-retry.png` |
| `TC-QI-09` | UI + Server (空来源/坏配置/单源失效/脱敏) | 空来源、单源读取失败不影响其他源、DOM/WS/HTTP 全链路零明文泄露 (P0) | AC4, AC5 / CONTRACT1, CONTRACT3 | `DATA-QI-04`, `DATA-QI-05` | `http-audit` 报告 & `import-partial-source-err.png` |
| `TC-QI-10` | UI (竞态与防重提交) | 关闭/重开弹窗、切换来源丢弃旧回包；提交中禁用确认按钮防重复提交 (P1) | AC5 / CONTRACT4 | `DATA-QI-01`, `MOCK-QI-02` | `e2e-summary.json` |
| `TC-QI-11` | UI + Server (旧入口回归) | 原 4 Tab 切换、Takeover 预览/接管/字节级还原、既有 Magpie MCP 入口回归 (P0) | AC6 / CONTRACT4 | `DATA-QI-01`, `DATA-QI-07` | `after-legacy-takeover.png` |
| `TC-QI-12` | UI + Server (启用联动) | 新导入禁用态 stdio MCP 从 MCP 管理 Tab 手动启用后才拉起，不自动执行命令 (P0) | AC4 / CONTRACT2 | `DATA-QI-01` | `after-mcp-manual-enable.png` |

### 5.2 重点用例详细契约（可执行级）

#### `TC-QI-01`：方案 A 首屏概览、折叠详情与异常定位
- **入口 / 层级**：`https://app.paseo.sh` PCC 侧边栏（`pcc.e2e.mjs --isolated` 真实浏览器）。
- **前置与数据**：`DATA-QI-01` + `DATA-QI-07`；先以 `MOCK-QI-03` 占用 `gatewayPort` 启动异常态，再释放恢复。
- **步骤与断言**：
  1. 正常态进入 `pcc-control-center-screen`，断言顶部可见统一标题与主按钮「导入配置」，可见 `pcc-tab-providers`、`pcc-tab-mcp`、`pcc-tab-skills`、`pcc-tab-hooks` 四个 Tab 及工具接管区；端口/连接详情默认折叠，点击展开后可见实际端口与连接状态（截图 `/tmp/pcc-quick-import-qa/after-home-expanded.png`）。
  2. 异常态（端口被占）进入首屏，断言首屏直接展示 `pcc-port-conflict-banner` 与 `pcc-retry-start-btn`；释放占位端口后点击重试，横幅消失且恢复正常态。

#### `TC-QI-02`：宽/窄视口、深/浅主题、长名称与键盘导航
- **入口 / 层级**：真实浏览器多视口矩阵（`1280x800` Light、`390x844` Dark）。
- **前置与数据**：`DATA-QI-01` + `DATA-QI-05`（含 128 字符长名称与错误反馈）。
- **步骤与断言**：
  1. 在 `1280x800` Light 下打开首屏与快速导入弹窗，采集 `wide-light.png`；切换至 `390x844` Dark（`page.emulateMedia({ colorScheme: 'dark' })` + `setViewportSize`），采集 `narrow-dark.png`。
  2. 通过 DOM 几何检测（`getBoundingClientRect`）断言：标题、操作按钮、状态 Badge、长名称与错误提示无水平溢出（`scrollWidth <= clientWidth`）、无文本重叠。
  3. 仅使用 `Tab` / `Enter` / `Space` / `Escape` 完成聚焦「导入配置」→ 打开弹窗 → 勾选来源 → 关闭弹窗，断言焦点可见且不丢失。

#### `TC-QI-03` & `TC-QI-04`：多来源发现、批量导入 MCP（禁用态）与 CC Switch / Magpie Provider
- **入口 / 层级**：真实浏览器端到端 + 真实 Daemon `pcc.import.preview` / `pcc.import.apply`。
- **前置与数据**：`DATA-QI-01`（Claude/OpenCode/Magpie MCP）与 `DATA-QI-02`（CC Switch 只读 SQLite、Magpie Provider、Pi/Codex）。
- **步骤与断言**：
  1. 点击「导入配置」自动触发只读 `pcc.import.preview`，断言至少展示 2 个可导入来源及条目脱敏名、类型（MCP/Provider）、传输/协议、状态（新增/待补凭据/不支持）。
  2. 勾选多个来源（含 CC Switch、Magpie、Claude、OpenCode），点击确认提交；断言按来源汇总返回导入结果，且收到 `providers_changed` / `mcp_changed` 刷新。
  3. 切到 `pcc-tab-mcp`：新导入 stdio MCP（如 `mcp-alpha`）可见且处于 **禁用态**（未自动启动进程）；切到 `pcc-tab-providers`：CC Switch 与 Magpie 的合法 Provider 立即可见，缺凭据项标记待补齐且禁用。
  4. 实拍 `/tmp/pcc-quick-import-qa/before-import.png`、`after-mcp-disabled.png`、`after-providers-tab.png`。

#### `TC-QI-05` & `TC-QI-06` & `TC-QI-07`：零副作用、幂等重复、冲突与只读 DB 边界
- **入口 / 层级**：Server 集成测试（`tests/integration/`）+ E2E 校验。
- **步骤与断言**：
  1. 打开导入完成 `pcc.import.preview` 后直接取消关闭，断言 PCC `ConfigStore`、`SecretsVault` 写入次数为 0。
  2. 对同一批夹具再次打开导入并提交，断言已导入项默认标记「已存在」且跳过，二次提交保持幂等，不产生重复账号/MCP。
  3. 针对 `DATA-QI-03` 同名异构 `conflict-srv`，断言明确标记「冲突」、默认跳过且不覆盖既有配置；针对 `DATA-QI-02` 中含 `userinfo` 的 URL（`https://u:sec@x.invalid`），断言被拒绝持久化并给出清晰原因。
  4. 核验 `DATA-QI-01`~`DATA-QI-05` 所有源配置文件与 `SANDBOX_HOME/.cc-switch/cc-switch.db` 的前后 `SHA-256` 完全一致（**只读零修改**）。

#### `TC-QI-08` & `TC-QI-09` & `TC-QI-10`：过期预览、部分失败重试、单源失效、全链路脱敏与竞态
- **入口 / 层级**：真实浏览器（含 `http-audit.mjs`、`MOCK-QI-01`、`MOCK-QI-02`）+ Server 集成测试。
- **步骤与断言**：
  1. **过期预览 (`DATA-QI-06`)**：预览后修改沙箱内 OpenCode 配置再点提交，断言服务端返回需重新扫描提示，用户点击「刷新/重新扫描」后可看到最新条目并成功提交。
  2. **部分失败与重试 (`MOCK-QI-01` + Server 集成)**：注入单条目/写入失败，断言失败后**保留用户当前勾选状态**，点击重试后成功；Server 集成测试验证单条目失败时其余安全条目继续成功，且失败条目新增的孤立 `SecretRef` 已被清理。
  3. **单源失效与脱敏 (`DATA-QI-04` + `DATA-QI-05`)**：Antigravity 损坏 JSON 仅使其自身显示「读取失败」，其他来源仍可正常导入；运行 `evaluateHttpZeroLeakAudit()` 与实时 DOM/WS 扫描，断言 `ALL_SENTINEL_SECRETS`、`RAW_PARSER_LEAK_SENTINEL`、命令参数密钥与 URL query 密钥 **0 命中**。
  4. **竞态 (`MOCK-QI-02`)**：在首次 `preview` 未返回前关闭重开或切换来源，断言旧回包被忽略；提交期间确认按钮处于禁用态，连点不触发第二次 `pcc.import.apply`。

#### `TC-QI-11` & `TC-QI-12`：旧入口回归与导入后手动启用联动
- **入口 / 层级**：`pcc.e2e.mjs --isolated` 真实浏览器。
- **步骤与断言**：
  1. 验证原有 4 个 Tab 切换、Settings 校验、Codex 显式接管预览/执行与字节级还原（SHA-256 一致）、既有 `pcc.mcp.magpie.*` RPC 兼容均通过。
  2. 在 `pcc-tab-mcp` 手动启用 `TC-QI-03` 导入的禁用态 MCP，断言此时才触发受控启动，停用/启用不丢失非敏感字段。

## 6. Gate 4：设计可评审、可执行

- [x] 01/02/03 增量草案基线明确；AC1–AC7 与 IMP1–IMP5、CONTRACT1–CONTRACT4 均有对应 TC，裁剪有依据。
- [x] FE 有真实浏览器 E2E 入口（`pcc.e2e.mjs --isolated`）及宽/窄、深/浅、键盘与实拍证据目录（`/tmp/pcc-quick-import-qa/`）。
- [x] Server 有独立集成测试入口（`npm test`），覆盖只读 SQLite、`userinfo` URL 拒绝、部分失败清理与并发判重。
- [x] 匿名夹具与只读基线（SHA-256 前后一致）、Mock 边界、零明文泄露审计（`http-audit.mjs`）均已定义。
- [x] 本文仅批准测试设计，未宣称编码前测试通过；待独立 reviewer 评审与 led 核验。

| 评审版本 / 基线 | 测试设计作者 | 独立评审人 | led 核验人 | 日期 | 状态 |
| --- | --- | --- | --- | --- | --- |
| `v0.1` (01 `v0.2` / 02 `v0.1` / 03 `v0.1`) | `qa`（独立测试设计） | `待评审` | `待核验` | `2026-12-01` | `InReview` |

## 7. 编码后执行记录接口（本文不代填执行结果）

| EVID ID / TC | 归属 | 实际命令与退出码 | 实拍与报告路径 | 清理与只读核验 | 实际结论 |
| --- | --- | --- | --- | --- | --- |
| `EVID-QI-UNIT` (`TC-QI-05..08`) | Server | `npm --prefix paseo-control-center run typecheck && npm --prefix paseo-control-center test` | `tests/` 测试输出 | `SANDBOX_ROOT` 清理 + `SHA-256` 一致 | `未执行` |
| `EVID-QI-E2E` (`TC-QI-01..12`) | Client + Daemon | `node paseo-control-center/tests/e2e/pcc.e2e.mjs --isolated` | `/tmp/pcc-quick-import-qa/` + `tests/e2e/artifacts/e2e-summary.json` | `verifyRealHostUnchanged()` + 端口/PID 释放 | `未执行` |

## 最终 Web 验证记录

`a7b5a73` 与当前工作区快速导入补丁。修复后的实施者以隔离 Chrome 完整跑通 E2E，四种视口与主题组合、焦点恢复、CC Switch 与 Magpie 混合导入、旧入口与脱敏审计通过。原始结构化报告为 `/tmp/pcc-qi-03/browser-repair/after/e2e-summary.json`，源码指纹为 `/tmp/pcc-qi-03/browser-repair/source-sha256.txt`。最终改动后的定向套件 37/37、类型检查、两项 P1 定向回归通过。全量 73/73 是这些末轮改动之前的独立结果。最后两项 P1 的源码与定向证据由主控核对，独立复审止于上一版本。已知 P2 为慢握手占锁，原生客户端未实测。
