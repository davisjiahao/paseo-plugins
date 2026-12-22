# 04 · 独立测试方案与用例设计：Provider 快速配置与逐模型元数据

> 本文是**代码实现前的独立 Gate 4 测试设计**，依据 [01-prd.md](01-prd.md)（v0.2）、[02-impact-analysis.md](02-impact-analysis.md)（v0.1）与 [03-tech-spec.md](03-tech-spec.md)（v0.1）起草。本文**状态为 `Draft`，尚待独立评审**，不宣称 Gate 4 已通过，亦不包含任何虚构执行结果。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `N/A`（本仓本地规格流程 `paseo-control-center-provider-quick-setup`） |
| 文档视角 / 归属服务 | 单仓 / `paseo-control-center` |
| 文档 ID / 模板修订 | `PCC-PQS-04` / `v2.0` |
| 文档版本 / 内容指纹 | `v0.1` / `Draft`（未送审） |
| 文档状态 | `Draft`（**待独立评审，未通过，未执行**） |
| 作者 / 责任人 | `[qa]`（独立测试设计角色，与实现作者分离） |
| 贡献人 / 接口事实来源 | `[fe]` / `[rd]`（来自 `01`–`03` 草案及 `/tmp/opencode/pcc-provider-contract/snapshot.md`、`paseo-control-center/shared/rpc.ts`） |
| 独立评审人 / led 核验人 | `待指派（非本文作者、非实现作者）` / `[led]`（待核验） |
| 更新日期 / 来源核查日期 | `2026-12-02` / `2026-12-02` |
| 关联文档与精确版本 | [01-prd.md](01-prd.md)（v0.2 · `InReview`）、[02-impact-analysis.md](02-impact-analysis.md)（v0.1 · `Draft`）、[03-tech-spec.md](03-tech-spec.md)（v0.1 · `Draft`） |
| 预设目录基准标签 | `cc-switch@v4.0.46` / `5d7c941641df46edb66bde2e63a9305fe830a890`，见 [覆盖基线](catalog-baseline.md) 与下方补充验收 |
| 基线与工作区说明 | 快速导入发布提交 `8b8f3747`。本轮开发及验证在独立工作区 `feat/pcc-provider-quick-setup` 执行 |
| 适用 / 裁剪 | 适用：FE 真浏览器 E2E（依 `e2e` 技能）、Server RPC/Gateway 集成测试（`node --import tsx --test`）、本地受控 HTTP 上游桩、旧 RPC 兼容回归。裁剪：无独立 BFF 服务，已裁剪 BFF 行并保留旧调用方兼容行 |
| Gate / 审批对应版本 | `Gate 4` / `待独立评审（v0.1 Draft）` |

## 1. 策略、入口与覆盖

### 1.1 各服务独立入口与真浏览器/Mock 边界

| 服务 / 变更性质 | 自身验收入口与环境 | 层级与工具版本 / runner | 真实依赖 vs MOCK 边界 | 可得结论 / 不覆盖范围 | 脚本与证据计划位置 |
| --- | --- | --- | --- | --- | --- |
| **FE + 全栈闭环**（`client/tabs/providers/ProvidersTab.tsx`、统一导入弹窗） | 隔离 Paseo Daemon + 真实 Google Chrome 打开 `https://app.paseo.sh` 进入 `Control Center -> Providers` 与导入入口 | 真实浏览器 E2E（遵循 `e2e` 技能规范，扩展隔离 Playwright runner `tests/e2e/pcc.e2e.mjs` 模式；Playwright `/opt/homebrew/lib/node_modules/playwright`） | **真实部分**：真实 Chrome 渲染、真实用户点击/键盘输入、真实 WS RPC、真实 PCC Server、真实本地文件/Vault 读写。<br>**Mock 部分**：上游 LLM 模型列表端点使用本地回环 `node:http` 模拟上游（`127.0.0.1:<port>`）；仅极端前端断连补充用例可选 Playwright `context.route` | **可得结论**：真实宽窄视口与深浅主题渲染、键盘可访问性、预设搜索/填表零自动请求、真实 RPC 调用、服务端 HTTP 客户端行为、Vault 凭据隔离与全链路零泄露。<br>**不覆盖**：真实公网厂商线上服务可用性与公网 TLS 证书链 | 实施 worktree：`paseo-control-center/tests/e2e/provider-quick-setup.e2e.mjs`（或并入 `pcc.e2e.mjs`）；产物：`/tmp/pcc-pqs-qa/<runId>/` |
| **Server RPC & 持久化**（`server/modules/providers/`、`server/modules/imports/`、`shared/rpc.ts`） | 进程内测试宿主调用真实 `pcc.providers.*`、`pcc.imports.*`、网关 `GET /v1/models`、`GET /v1beta/models` | Node 集成/契约测试（`node --import tsx --test --test-concurrency=1`） | **真实部分**：真实 Zod Schema、真实 `ConfigStore` 原子写、真实 `SecretsVault`、真实 `AccountCommitMutex`。<br>**Mock 部分**：本地 `node:http` 模拟上游 `/models`（含延迟、302 重定向、分页、错误码） | **可得结论**：Schema 校验、协议 GET 映射、Vault 借用判定、不跟重定向、超时/分页/大小上限、重启一致性、导入幂等与并发锁。<br>**不覆盖**：RN Web UI 样式、DOM 竞态与真实浏览器主题渲染 | 实施 worktree：`paseo-control-center/tests/providers/discovery.test.ts`、`tests/integration/provider-quick-setup.test.ts` |
| **旧调用方 / 兼容回归**（既有账号、路由组、`test_account`、网关） | 既有 `pcc.providers.upsert_account`（无 `modelMetadata`）、`pcc.providers.test_account`（POST）、`pcc.providers.upsert_group`、网关路由 | Node 兼容回归测试（`tests/integration/compat.test.ts`、`tests/providers/gateway.test.ts`） | 真实本地沙箱配置 + 本地 `node:http` 上游 | **可得结论**：仅含 `models: string[]` 的旧账号与旧 RPC 行为不破坏；同端点省略 `modelMetadata` 时保留未删除模型元数据。<br>**不覆盖**：新 UI 交互 | 实施 worktree：`paseo-control-center/tests/integration/compat.test.ts`、`tests/providers/gateway.test.ts` |

> **真实浏览器 vs Mock 明确区分**：
> 1. 所有模型发现（`/models`、`/v1beta/models`）、Token 上限解析、鉴权失败、302 重定向与超时均通过**本地回环 `node:http` 模拟上游**驱动，避免依赖公网 API Key、避免费用与公网抖动，并确保可审计实际发出的 HTTP 方法、路径、请求头与重定向零跟随。
> 2. **不使用 Playwright `context.route` 替代后端 HTTP 验证**：`context.route` 仅作用于浏览器上下文，无法拦截 PCC Server 发出的上游请求；仅当需要模拟浏览器与本地 Daemon 之间的前端异常态时，才单独在专属 context 中使用 `context.route` 并明确标注其不证明后端。

### 1.2 需求、风险与用例追溯

| REQ / AC | IMP / RISK | CONTRACT / DEC | 服务入口 | TC 清单与优先级 | DATA / MOCK / 真实依赖 | 裁剪或待补说明 |
| --- | --- | --- | --- | --- | --- | --- |
| `AC-PQS-01` | `IMP-PQS-01`, `RISK-PQS-01` | `CONTRACT-PQS-01` | FE Providers 新增表单 + 上游 Spy | `TC-PQS-01`（P0） | `DATA-PQS-01` + `MOCK-PQS-SPY` | 目录全量条目以 `cc-switch@v4.0.46` 清单为准（暂缺条目待补） |
| `AC-PQS-02` | `IMP-PQS-01/02`, `RISK-PQS-03` | `CONTRACT-PQS-01/02` | FE 表单 + 只读发现 RPC + 本地 HTTP 上游 | `TC-PQS-02`（P0）, `TC-PQS-03`（P0）, `TC-PQS-04`（P0） | `DATA-PQS-02/05` + `MOCK-PQS-PROTO` / `REDIRECT` / `ERR-DELAY` | 涵盖 4 协议 GET 映射、auth/重定向、错误手填与迟到旧响应 |
| `AC-PQS-03` | `IMP-PQS-03/05`, `RISK-PQS-02/04` | `CONTRACT-PQS-03` | FE 编辑重开 + `ConfigStore` 重启 + 网关/旧 RPC | `TC-PQS-05`（P0）, `TC-PQS-06`（P0） | `DATA-PQS-02/04/05` + 隔离 Daemon 重启 | 核对 `contextWindow` / `maxInputTokens` / `maxOutputTokens` 分离与「未提供」 |
| `AC-PQS-04` | `IMP-PQS-04`, `RISK-PQS-02/03` | `CONTRACT-PQS-04` | FE 统一导入弹窗 + 导入服务 + 零泄露审计 | `TC-PQS-05`（P0）, `TC-PQS-03`（P0） | `DATA-PQS-03` + 真实 Chrome CDP/WS 审计 | 覆盖 OpenCode / CC Switch / Pi / Magpie 语义与幂等、源文件只读 |
| `AC-PQS-05` | `IMP-PQS-01`, `RISK-PQS-01` | `CONTRACT-PQS-01` | 真实 Chrome 宽窄视口 + 深浅主题 + 键盘导航 | `TC-PQS-07`（P0）, `TC-PQS-08`（P1） | `DATA-PQS-01/02/03` + 真 Chrome 1440/390 & Dark/Light | 真实 `@2x` 截图与 DOM 几何（零溢出/零重叠） |

## 2. 环境、版本与可复跑执行设计

| ENV ID / 服务 | actual worktree / 分支 | 计划环境、入口与访问前提 | 版本与资产指纹取证方法 | 客户端/浏览器/时区 | 授权范围与隔离限制 |
| --- | --- | --- | --- | --- | --- |
| `ENV-PQS-E2E` / `paseo-control-center` | 实施期独立隔离 worktree（从发布旧版快速导入后的 `main` 切出） | 隔离 Paseo Daemon（`--home /tmp/pcc-e2e-<runId>/home/.paseo`）+ 真 Chrome 访问 `https://app.paseo.sh` 连接隔离 Daemon | `git rev-parse HEAD`、`git status --short`、`paseo --home <TMP_PASEO_HOME> plugin ls`、Chrome/Playwright 版本写入 `e2e-summary.json` | Google Chrome + Playwright（`/opt/homebrew/lib/node_modules/playwright`）、`deviceScaleFactor: 2`、视口 `1440x900` 与 `390x844`、时区 `Asia/Shanghai` | 仅读写 `/tmp/pcc-e2e-<runId>/` 与 `/tmp/pcc-pqs-qa/<runId>/`；严禁读写宿主 `~/.paseo`、`~/.codex`、`~/.config/cc-switch` 等真实目录；注入 `PCC_E2E_HOST_SENTINEL` 反例校验零继承 |
| `ENV-PQS-INT` / `paseo-control-center` | 同上 | Node 进程内 `PluginSandbox` + 本地回环 `node:http` 模拟上游 | `npm run typecheck` + `node -v` + `git rev-parse HEAD` | Node.js（支持 `node:sqlite` 与 `--import tsx`） | 仅读写测试临时目录 `os.tmpdir()` 下专属沙箱，测试后销毁 |

### 2.1 Runner 方案字段（`paseo-control-center`）

| 字段 | 设计内容 |
| --- | --- |
| runner 脚本 / 工作目录 | `paseo-control-center/tests/e2e/provider-quick-setup.e2e.mjs`（复用 `paseo-control-center/tests/e2e/http-audit.mjs` 与 `pcc.e2e.mjs` 隔离底座），工作目录为实施 worktree 下 `paseo-control-center/` |
| 预检命令与判定 | 1) 检查 `IS_ISOLATED === true`；2) 验证 Chrome 与 Playwright 路径存在；3) `captureRealHostSnapshot()` 采集宿主机目录 stat 基线；4) `probeFreeLoopbackPort()` 分配空闲端口（`daemonPort`、`gatewayPort`、`mockUpstreamPort`）；任一失败立即中止 |
| seed 命令及输入 | runner 内置 `seedIsolatedSandbox({ daemonPort, gatewayPort, ... })` 与 `seedQuickSetupSources({ runId })`，生成隔离 `paseo.json`、0600 Vault 哨兵凭据、以及 CC Switch/OpenCode/Pi/Magpie 合成导入夹具并记录 SHA-256 基线 |
| stub 安装/验证命令 | runner 内置 `startLocalProviderMockServer()` 启动本地回环 `node:http` 服务（绑定 `127.0.0.1` 随机空闲端口），按路径/协议/查询参数分发预设响应并记录 `requests[]` 审计数组；端口监听就绪后方启动浏览器 |
| 用例执行命令 | 契约集成：`npm run typecheck && node --import tsx --test --test-concurrency=1 tests/providers/*.test.ts tests/integration/compat.test.ts tests/integration/provider-quick-setup.test.ts`<br>真浏览器 E2E：`PASEO_E2E_ARTIFACTS_DIR=/tmp/pcc-pqs-qa/<runId> node tests/e2e/provider-quick-setup.e2e.mjs --isolated` |
| 超时 / 并发 / 重试策略 | 串行执行（`--test-concurrency=1`），禁止自动重跑掩盖失败；Daemon 启动上限 45s，单个模型发现请求测试超时阈值依 `CONTRACT-PQS-02` 配置，模拟延迟用例设定 `delay > clientTimeoutMs` |
| cleanup 与恢复命令 | `finally` 块强制按序执行：1) 关闭 Chrome（超时未退发 `SIGKILL` 并标失败）；2) `mockServer.close()` 并 `isLoopbackPortFree()` 校验端口释放；3) `paseo --home <TMP_PASEO_HOME> daemon stop` 并校验 `daemonPid`/`workerPid` 退出与端口释放；4) `safeRemoveTmpDir(SANDBOX_ROOT)`；5) `verifyRealHostUnchanged(hostBaselineBefore)` |
| 输出 / 退出码 | 汇总落盘 `/tmp/pcc-pqs-qa/<runId>/e2e-summary.json`（脱敏）；截图落盘同目录 `*.png`；任一断言、零泄露审计或清理核验失败时 `process.exitCode = 1` |
| 复跑判定 | 每次执行使用新 `runId` 隔离目录与新端口；同一 `runId`/seed 下预期行为完全确定，清理校验失败时保留 `/tmp/pcc-pqs-qa/<runId>/` 诊断摘要供人工排查 |

## 3. DATA：数据构造、隔离与精确清理

### 3.1 数据集矩阵

| DATA ID | 用途 / AC 或 RISK | 构造来源与方法 | 必须精确定义的特征值 | 归属 / 读写边界 | TC / 清理方式 |
| --- | --- | --- | --- | --- | --- |
| `DATA-PQS-01` | `AC-PQS-01`, `RISK-PQS-01` | 对照固定 tag `cc-switch@v4.0.46` 目录清单构造预设检索与差集校验夹具 | 涵盖：单变体预设（如 OpenAI、Anthropic、Gemini、OpenRouter、DeepSeek）、同厂商多变体（地区如国内/国际、套餐如标准/Coding Plan、协议如 OpenAI Chat vs Anthropic 兼容）、别名/域名检索词、**自定义**入口、以及目录中标注需要额外签名/OAuth 的受限项（固定目录见「Gate 4 复审后的锁定用例」） | 仅测试沙箱只读目录数据；不改插件内置目录源码 | `TC-PQS-01`, `TC-PQS-07` / 只读内存与沙箱清理 |
| `DATA-PQS-02` | `AC-PQS-02/03`, `RISK-PQS-02` | 本地模拟上游响应体夹具（按协议构造 JSON） | 1) **OpenAI Chat/Responses**：`{ data: [{ id: "gpt-4.1", owned_by: "openai" }] }`（无 Token 上限，验证显示「未提供」）；<br>2) **Anthropic**：`{ data: [{ id: "claude-sonnet-4-20250514", display_name: "Claude Sonnet 4", max_input_tokens: 200000, max_tokens: 64000 }] }`（验证 `maxInputTokens=200000`, `maxOutputTokens=64000`, `contextWindow=undefined`）；<br>3) **Gemini**：`{ models: [{ name: "models/gemini-2.5-pro", displayName: "Gemini 2.5 Pro", inputTokenLimit: 1048576, outputTokenLimit: 65536, supportedGenerationMethods: ["generateContent"] }] }`；<br>4) **OpenRouter**：`{ data: [{ id: "anthropic/claude-sonnet-4", name: "Claude Sonnet 4", context_length: 200000, top_provider: { max_completion_tokens: 64000 }, architecture: { input_modalities: ["text","image"] }, supported_parameters: ["tools","reasoning"] }] }`；<br>5) **分页夹具**：Claude 的 `has_more/last_id` 与请求 `after_id`、Gemini 的 `nextPageToken` 与请求 `pageToken`，另测页数与体积上限 | 仅存于模拟上游内存响应 | `TC-PQS-02`, `TC-PQS-05`, `TC-PQS-07` / 随 mock 进程销毁 |
| `DATA-PQS-03` | `AC-PQS-04`, `RISK-PQS-02` | 在隔离 `SANDBOX_HOME` 构造合成配置文件（遵循 `pcc.e2e.mjs` `seedQuickImportSources`） | 1) **OpenCode / CC Switch OpenCode**：带 `models` 对象及 `limit: { context: 200000, input: 180000, output: 16000 }`；<br>2) **Pi**：`models[]` 含 `contextWindow: 128000`, `maxTokens: 8192`, `reasoning: true`, `input: ["text","image"]`；<br>3) **Magpie**：`contexts` 同含模型 ID 与 `*` 输入预算，再加省略 `contexts` 的对照；<br>4) 合成哨兵密钥：`sk-pqs-import-<runId>-synthetic`、`sk-pqs-filled-<runId>-synthetic` | 写入 `SANDBOX_HOME`；导入过程对源文件严格只读（前后 SHA-256 必须一致） | `TC-PQS-05`, `TC-PQS-03` / `safeRemoveTmpDir(SANDBOX_ROOT)` |
| `DATA-PQS-04` | `AC-PQS-03`, `RISK-PQS-04` | 沙箱 `paseo-control-center/config.json` 预置既有账号 + RPC 构造新旧混合账号 | 1) `acct-legacy-01`：仅含 `models: ["legacy-m1", "legacy-m2"]`，无 `modelMetadata`；<br>2) `acct-meta-01`：含 `models: ["m-a", "m-b"]` 及对应 `modelMetadata`；用于验证旧 RPC 省略 `modelMetadata` 时同端点保留 `m-a` 元数据、删 `m-b` 时清除 `m-b` 元数据、换端点/协议时清空旧元数据 | 隔离沙箱 `TMP_PASEO_HOME` | `TC-PQS-06` / 随沙箱清理 |
| `DATA-PQS-05` | `AC-PQS-02/03`, `RISK-PQS-03` | 边界值、非法输入与竞态控制参数 | 非法 Token 数：`0`、`-100`、`12.5`、`9007199254740992`（超 `MAX_SAFE_INTEGER`）；旧密钥 `sk-pqs-old-<runId>`、临时新密钥 `sk-pqs-temp-<runId>`；可控延迟：`delayMs = clientTimeoutMs + 1500` 与竞态慢请求 `slowDelayMs = 1500` | 测试控制面输入 | `TC-PQS-03`, `TC-PQS-04`, `TC-PQS-06` / 随沙箱与 mock 清理 |

### 3.2 每个 DATA 的构造契约与 Manifest 模板

- **构造与隔离契约**：全部 `DATA-PQS-01`~`05` 仅在 `/tmp/pcc-e2e-<runId>/` 沙箱内生成；哨兵密钥仅允许存在于隔离 `secrets.json`（0600 权限）及明确授权的提交 RPC 请求帧中；DOM、WS 响应帧、HTTP 审计日志、`config.json`、诊断汇总均执行 `findLeakedSecrets` 四形态（raw / URL / Base64 / JSON 转义）零命中校验。
- **清理顺序**：停止测试中异步请求与浏览器上下文 → 关闭本地 HTTP 上游桩并校验端口释放 → 停止隔离 Paseo Daemon 并校验 Supervisor/Core/Worker PID 全部退出及端口释放 → 按 `SANDBOX_ROOT` 白名单物理路径递归删除 → 复核真实宿主机目录 stat 基线无变化。
- **Manifest 模板（执行时实例化）**：

```json
{
  "dataId": "DATA-PQS-SET",
  "catalogTag": "cc-switch@v4.0.46",
  "runId": "<timestamp-runId>",
  "sandboxRoot": "/tmp/pcc-e2e-<runId>",
  "ports": { "daemonPort": 0, "gatewayPort": 0, "mockUpstreamPort": 0 },
  "createdAccounts": [],
  "seededSourceHashes": {},
  "cleanupCheckpoint": "pending"
}
```

## 4. MOCK：模拟上游与真实浏览器边界

### 4.1 模拟上游矩阵（本地回环 `node:http`）

| MOCK ID | 模拟目标与协议 | 精确请求匹配条件 | 返回响应 / 故障注入 | 命中与负断言（必查） | 恢复与不可测边界 |
| --- | --- | --- | --- | --- | --- |
| `MOCK-PQS-SPY` | 预设选择零网络静默探针 | 任意 `GET`/`POST` 到 `127.0.0.1:<mockPort>` | `200 OK` | **负断言**：选择预设/搜索/切换地区套餐时，`requests.length === 0` | 随 mock 关闭；仅证明选择动作不发本地可控请求 |
| `MOCK-PQS-PROTO` | 四协议 + OpenRouter + 子路径映射 | 1) OpenAI Chat/Responses：`GET <subpath>/models` 含 `Authorization: Bearer <key>`；<br>2) Anthropic：`GET <subpath>/v1/models` 含 `x-api-key: <key>` & `anthropic-version`；<br>3) Gemini：`GET <subpath>/v1beta/models` 含 `x-goog-api-key` 或协议约定头（不含多余明文泄漏） | 按 `DATA-PQS-02` 返回各协议标准模型列表 JSON | 断言精确 HTTP Method 为 `GET`（非 `POST` 推理探活）、保留子路径、凭据头与当前输入/已存账号匹配、不写配置文件 | 关闭监听并 `isLoopbackPortFree`；不证明公网厂商实时响应 |
| `MOCK-PQS-REDIRECT` | 重定向安全桩（`CONTRACT-PQS-02`） | `GET /redirect-source/models` | `302 Found`，`Location: http://127.0.0.1:<targetPort>/evil-target` | **负断言**：`evil-target` 收到请求数 **必须为 `0`**；RPC 返回安全错误；不泄露原密钥 | 同上；证明客户端未跟随重定向 |
| `MOCK-PQS-ERR-DELAY` | 故障与竞态可控桩 | 按路径区分：`/err-401/models`、`/err-500/models`、`/slow-stale/models`（延迟 1500ms）、`/timeout/models`（延迟 > RPC 超时）、`/paginated/models` | 401 含脱敏测试体（带模拟上游敏感串验证不被原文透传）、500、延迟 200、分页 2 页或超限页 | 迟到 `/slow-stale/models` 响应返回后，UI 仍保持切换后的新表单状态/新列表，不被覆盖；超限分页在设定上限处截断并报错 | 清理挂起定时器后关闭 server；区分 500/超时/连接拒绝（未监听端口） |

> **前端 `context.route` 补充边界**：若补充验证浏览器到 Daemon 的极短断连提示，可在独立用例中对特定页面临时挂载 `context.route`，并在 `finally` 中 `context.unroute`；该桩**不用于**模拟 LLM 上游，也不替代真实服务端 RPC 测试。

## 5. TC：详细用例设计

### 5.1 用例索引

| TC ID | 归属服务 / 入口 | 场景与优先级依据 | AC / RISK / CONTRACT | DATA / MOCK | 计划 EVID 槽位 |
| --- | --- | --- | --- | --- | --- |
| `TC-PQS-01` | FE Providers 新增页 | CC Switch `v4.0.46` 预设搜索、差集/受限项、多变体下钻、默认值可编辑且无自动请求（P0） | `AC-PQS-01`, `RISK-PQS-01`, `CONTRACT-PQS-01` | `DATA-PQS-01` / `MOCK-PQS-SPY` | `EVID-PQS-01` |
| `TC-PQS-02` | FE + Server 只读发现 RPC | 四协议 + OpenRouter + 自定义子路径 GET 映射、Token 独立展示（含「未提供」）与分页/体积上限（P0） | `AC-PQS-02/03`, `RISK-PQS-02`, `CONTRACT-PQS-02` | `DATA-PQS-02` / `MOCK-PQS-PROTO` | `EVID-PQS-02` |
| `TC-PQS-03` | FE + Server Vault/HTTP + 审计 | Vault 凭据借用校验、改端点/协议防旧密钥误发、302 重定向不跟随、全链路零明文泄露（P0） | `AC-PQS-02/04`, `RISK-PQS-03`, `CONTRACT-PQS-02` | `DATA-PQS-05` / `MOCK-PQS-REDIRECT` | `EVID-PQS-03` |
| `TC-PQS-04` | FE + Server | 拉取失败（401/500/超时/连接拒绝）后保留草稿并手填、切换端点/关闭表单后迟到旧响应不覆盖当前表单（P0） | `AC-PQS-02`, `RISK-PQS-03`, `CONTRACT-PQS-01/02` | `DATA-PQS-05` / `MOCK-PQS-ERR-DELAY` | `EVID-PQS-04` |
| `TC-PQS-05` | FE + Server + Import + Daemon | 逐模型 Meta 持久化、手动补全、进程重启一致、统一导入（OpenCode/CC Switch/Pi/Magpie）保留语义与幂等（P0） | `AC-PQS-03/04`, `RISK-PQS-02`, `CONTRACT-PQS-03/04` | `DATA-PQS-02/03` / 本地沙箱重启 | `EVID-PQS-05` |
| `TC-PQS-06` | Server RPC & Gateway | 旧账号、旧 RPC 省略 `modelMetadata` 兼容规则、显式删模型/换端点清理、非法整数拒绝、`test_account` 保持 POST（P0） | `AC-PQS-03`, `RISK-PQS-04`, `CONTRACT-PQS-03` | `DATA-PQS-04/05` / `MOCK-PQS-PROTO` | `EVID-PQS-06` |
| `TC-PQS-07` | FE 真实浏览器 | 实际宽屏（1440×900）/ 窄屏（390×844）与深色/浅色真实主题切换、键盘操作、零溢出零重叠 `@2x` 实拍（P0） | `AC-PQS-05`, `CONTRACT-PQS-01` | `DATA-PQS-01/02/03` / `MOCK-PQS-PROTO` | `EVID-PQS-07` |
| `TC-PQS-08` | Runner 控制面 | 异常中断、端口/进程回收、沙箱清理与宿主机零变动核验（P1） | 基线安全与隔离规则 | 隔离沙箱基线 | `EVID-PQS-08` |

### 5.2 完整用例卡

#### `TC-PQS-01`：CC Switch v4.0.46 预设搜索、变体下钻、默认值可编辑与无自动请求
- **归属服务 / 层级**：FE（`ProvidersTab.tsx`）+ 本地 Spy / 真实浏览器 E2E
- **前置与 DATA/MOCK**：`ENV-PQS-E2E`，`DATA-PQS-01`，`MOCK-PQS-SPY` 监听本地端口；预设 URL 指向 `http://127.0.0.1:<spyPort>`（或测试可编辑覆盖）。
- **执行步骤**：
  1. 打开 `Control Center -> Providers` 新增账号表单。
  2. 在唯一供应商搜索控件输入中文名、英文名、别名及 URL 片段。已确认项与受限项分别检索，数据来自固定目录清单。
  3. 选中带地区/套餐/协议变体的供应商，切换不同变体，核对协议、Base URL、默认 Model ID 同步更新；核对受限项的入口/缺口提示。
  4. 手动修改预填的 Label、Base URL、Model ID，并切换至「自定义」模式。
- **预期与负断言**：
  - 全部预填字段均可自由编辑，无只读锁死。
  - **负断言**：步骤 1–4 全程 `MOCK-PQS-SPY` 收到请求数 `=== 0`（选择预设与切换变体绝不自动发起上游网络请求）。
- **清理与证据**：关闭上下文，落盘 `EVID-PQS-01` 与请求计数 `0` 证据。

#### `TC-PQS-02`：四协议 GET 映射、Token 字段独立展示与分页上限
- **归属服务 / 层级**：FE + Server 只读发现 RPC / 真实浏览器 E2E + Server 集成
- **前置与 DATA/MOCK**：`DATA-PQS-02`，`MOCK-PQS-PROTO` 分别暴露 OpenAI（含自定义子路径 `/proxy/v1`）、Anthropic、Gemini、OpenRouter、2 页分页及超限分页端点。
- **执行步骤**：
  1. 依次选择/填写上述 5 类协议与 Base URL（含自定义子路径）及测试临时 Key，点击「拉取模型」。
  2. 分别观察 UI 模型列表渲染与 `MOCK-PQS-PROTO` 收到的 HTTP 请求记录。
  3. 触发超限分页/超大响应体端点。
- **预期与负断言**：
  - 请求均为 `GET`（OpenAI `<subpath>/models`、Anthropic `<subpath>/v1/models`、Gemini `<subpath>/v1beta/models`），携带对应协议鉴权头。
  - Anthropic 模型显示最大输入 `200K`、最大输出 `64K`，总上下文窗口显示「未提供」（不自动相加或推断）；OpenRouter 同时显示总上下文 `200K`、最大输出 `64K` 与能力标签；OpenAI 仅返回 ID 时上限均显示「未提供」。
  - 2 页分页完整合并；超限分页在上限处停止并返回可读短错误。
  - **负断言**：拉取操作本身不得写入 `config.json` 或 `secrets.json`（文件 mtime/内容均不变）。
- **清理与证据**：清空临时草稿，落盘 `EVID-PQS-02`（含请求日志与 UI 断言）。

#### `TC-PQS-03`：Auth 借用边界、改端点防漏密钥、302 重定向拦截与零明文泄露
- **归属服务 / 层级**：FE + Server RPC + HTTP 客户端 / 真实浏览器 E2E + Server 集成
- **前置与 DATA/MOCK**：`DATA-PQS-05`，预置已存账号 `acct-vault-1`（协议 `openai_chat`，Base URL `http://127.0.0.1:<p1>/v1`，Vault 存 `sk-pqs-old-<runId>`）；`MOCK-PQS-REDIRECT` 与未授权目标 `evilTarget`。
- **执行步骤**：
  1. 编辑 `acct-vault-1`，不重新输入 API Key，直接点击「拉取模型」（协议与 Base URL 与已存一致）。
  2. 保持 Key 输入框为空，将 Base URL 改为 `http://127.0.0.1:<evilPort>/v1` 或切换协议为 `anthropic_messages`，再次点击「拉取模型」。
  3. 将 Base URL 指向 `MOCK-PQS-REDIRECT`（返回 302 跳转至 `evilTarget`），传入临时 Key `sk-pqs-temp-<runId>` 点击「拉取模型」。
  4. 使用不同 mock 路径验证 API 根 `/api/v3` 的 `GET /api/v3/models` 与 `POST /api/v3/chat/completions`，以及显式 Bearer 的 Anthropic 变体。在同一受控上游重复旧模式的路径与认证断言。
  5. 选择 Ollama 或 LM Studio 环回变体，空凭据完成发现、保存和推理。再把配置改为非环回地址，验证无凭据模式被拒绝，且新目标没有收到请求。
- **预期与负断言**：
  - 步骤 1 成功借用 Vault 凭据发出请求。
  - 步骤 2 被拦截，UI 提示需重新输入凭据；**负断言**：`evilPort` 收到请求数 `=== 0`，`sk-pqs-old-<runId>` 绝不发往新端点或新协议。
  - 步骤 3 返回不跟随重定向的短错误；**负断言**：`evilTarget` 收到请求数 `=== 0`。
  - 步骤 4 按完整 API 根发请求，Bearer 变体以 `Authorization` 鉴权，旧 Anthropic 模式以 `x-api-key` 鉴权，两者均带版本头。步骤 5 无凭据目标只接受环回地址，确认无 Vault 访问、无认证头，非环回请求数为零。
  - 机密仅出现在主动提交的 RPC 请求与目标上游的授权请求字段。UI 展示、RPC 响应、脱敏审计与落盘日志经 `findLeakedSecrets` 扫描零命中，含上游错误体中的伪造敏感串。
- **清理与证据**：落盘 `EVID-PQS-03`。

#### `TC-PQS-04`：拉取失败后手填降级与迟到旧响应竞态保护
- **归属服务 / 层级**：FE + Server / 真实浏览器 E2E
- **前置与 DATA/MOCK**：`DATA-PQS-05`，`MOCK-PQS-ERR-DELAY`（`/err-401/models`、`/err-500/models`、`/timeout/models`、`/slow-stale/models` 延迟 1500ms、`/fast-new/models` 延迟 50ms）。
- **执行步骤**：
  1. 填写账号名「测试保留草稿」与 Base URL 指向 `/err-401/models`，点击「拉取模型」，确认报错后展开手填区，输入自定义 Model ID `manual-model-1` 并手填 `contextWindow=128000`、`maxOutputTokens=16384`，点击保存。
  2. 新建表单，指向 `/slow-stale/models` 点击「拉取模型」后，在 1500ms 内立即：(a) 切换端点至 `/fast-new/models` 并再次拉取；(b) 另一轮测试中直接关闭/取消表单。
- **预期与负断言**：
  - 步骤 1 失败时保留已填账号名、URL 与草稿，不清空表单；手填保存成功。
  - 步骤 2(a) 等待 1800ms 后，模型列表仅保留 `/fast-new/models` 的结果，`/slow-stale/models` 迟到响应被丢弃；2(b) 关闭后无未捕获异常、无残留弹窗状态。
- **清理与证据**：删除测试账号，落盘 `EVID-PQS-04`。

#### `TC-PQS-05`：逐模型 Meta 持久化、进程重启恢复与统一导入
- **归属服务 / 层级**：FE + Server + Imports + Daemon / 真实浏览器 E2E + Daemon 重启
- **前置与 DATA/MOCK**：`DATA-PQS-02` + `DATA-PQS-03`（OpenCode / CC Switch / Pi / Magpie 合成源，记录 `sha256` 基线）。
- **执行步骤**：
  1. 通过表单保存含已知元数据、手工补全 `maxInputTokens` 与缺省「未提供」能力的账号，检查 `pcc.providers.list` 返回及重开编辑表单回显。
  2. 执行 `paseo --home <TMP_PASEO_HOME> daemon stop` 后重新 `daemon start`，再次打开控制中心编辑该账号。
  3. 打开「统一导入」，预览 `DATA-PQS-03` 来源，确认逐模型元数据摘要展示，执行导入并再次点击导入（重复提交）。
- **预期与负断言**：
  - `contextWindow`、`maxInputTokens`、`maxOutputTokens` 与明确能力在保存、事件刷新、重开表单及 Daemon 重启后完全一致；缺省能力不误置为 `false`。
  - 统一导入保留 OpenCode `limit`、Pi `maxTokens` 等来源语义，重复导入幂等（零重复账号/零冲突错误）；**负断言**：所有导入源文件导入前后 SHA-256 零变化。
- **清理与证据**：落盘 `EVID-PQS-05`。

#### `TC-PQS-06`：旧账号、旧 RPC 省略元数据与非法输入兼容
- **归属服务 / 层级**：Server RPC & Gateway / Node 集成测试（`tests/integration/compat.test.ts`、`tests/providers/gateway.test.ts`）
- **前置与 DATA/MOCK**：`DATA-PQS-04`、`DATA-PQS-05`。
- **执行步骤**：
  1. 查询 `acct-legacy-01`（仅 `models: string[]`），调用 `pcc.providers.test_account` 与网关 `GET /v1/models`、`GET /v1beta/models`。
  2. 对 `acct-meta-01`（含 `m-a`, `m-b` 元数据）以旧版 `pcc.providers.upsert_account`（省略 `modelMetadata`）执行：
     - (a) 同端点+同协议，仅保留 `models: ["m-a"]`（删去 `m-b`）；
     - (b) 更换 `baseUrl` 或 `protocol`，提交 `models: ["m-a"]`，分别测试省略 Key 与提供新 Key。
  3. 提交非法 `modelMetadata`（`contextWindow: 0`、`-1`、`1.5`、`Number.MAX_SAFE_INTEGER + 1`）。
- **预期与负断言**：
  - 步骤 1 全部正常，`test_account` 保持 `POST` 推理探测语义。
  - 步骤 2(a) 保留 `m-a` 的既有 `modelMetadata` 并清除 `m-b` 元数据。2(b) 缺新 Key 的保存被服务端拒绝，旧配置与 Vault 引用保持原样，对新目标无请求。使用新 Key 保存时清空旧元数据，再验证测试和推理只向新目标发送新 Key。
  - 步骤 3 被 Zod Schema 拒绝，原配置不被破坏。
- **清理与证据**：随沙箱清理，落盘 `EVID-PQS-06`。

#### `TC-PQS-07`：实际宽窄视口、深浅主题切换与键盘可访问性
- **归属服务 / 层级**：FE / 真实浏览器 E2E（Real Chrome）
- **前置与 DATA/MOCK**：`ENV-PQS-E2E`，`DATA-PQS-01/02/03`，`MOCK-PQS-PROTO`。
- **执行步骤**：
  1. 在 `1440x900`（宽屏）与 `390x844`（窄屏）视口下，通过 Paseo 外观设置分别切换至 `dark` 与 `light` 主题，并用 `assertQuickImportTheme()` 测量 `pcc-control-center-screen` 实际背景亮度。
  2. 在 4 种组合（宽深、宽浅、窄深、窄浅）下打开 Providers 新增表单：使用 `Tab`/`Enter`/`Escape` 键盘操作搜索预设、选择变体、触发拉取模型、勾选模型、展开手填区，并检查 DOM 几何与 `@2x` 截图。
- **预期与负断言**：
  - 四种组合均通过主题背景亮度校验；`scrollWidth <= clientWidth + 1`（零横向溢出）、交互按钮 `elementFromPoint` 命中可达（零遮挡/零重叠）、控制台 `console.error` 与 `pageerror` 为 `0`。
- **清理与证据**：落盘 `wide-dark.png`、`wide-light.png`、`narrow-dark.png`、`narrow-light.png` 至 `/tmp/pcc-pqs-qa/<runId>/`，关联 `EVID-PQS-07`。

#### `TC-PQS-08`：隔离环境清理、进程与端口回收核验
- **归属服务 / 层级**：Runner 控制面 / E2E `finally` 阶段
- **执行步骤**：在用例正常结束与模拟中途异常中断两种路径下，执行 `finally` 清理并核验状态。
- **预期与负断言**：`browserPidExited === true`、`daemonPidExited === true`、全部端口 `isLoopbackPortFree === true`、`sandboxRemoved === true`、`realHostUnchanged === true`。
- **证据**：`e2e-summary.json` 中 `cleanup` 全绿，关联 `EVID-PQS-08`。

## 6. Gate 4：设计可评审、可执行

- [ ] `01`/`02`/`03` 关联版本明确；`AC-PQS-01`~`05` 与 `RISK-PQS-01`~`04` 均已映射至 `TC-PQS-01`~`08`（`cc-switch@v4.0.46` 全量参数化行标明待目录清单合入后补齐）。
- [ ] 已明确区分真实浏览器（真 Chrome + 真实服务端 RPC/HTTP）与 Mock（本地回环 `node:http` 模拟上游），未用 `context.route` 或单测替代部署态入口。
- [ ] 已覆盖预设搜索/别名/区域套餐协议、默认值可编辑且无自动请求、四协议 GET 映射、auth/重定向拦截、失败手填与迟到旧响应、Meta 持久化重启与导入、旧 RPC 兼容、实际宽窄深浅主题。
- [ ] DATA 隔离、哨兵脱敏、Mock 命中/负断言、清理顺序与端口/PID/宿主机零变动核验可实施。
- [ ] **独立评审状态**：本文为 `[qa]` 独立起草的 `Draft`，**尚待非作者独立 reviewer 评审与 `[led]` 核验**，当前不得标注 Gate 4 已通过。

| 评审版本 / 基线 | 测试设计作者 | 独立评审人 | led 核验人 | 日期 | 结论 |
| --- | --- | --- | --- | --- | --- |
| `v0.1 Draft` / `01(v0.2), 02(v0.1), 03(v0.1)` | `[qa]` | `待指派（非作者、非实现者）` | `[led]`（待核验） | `2026-12-02` | **待独立评审** |

## 7. 编码后执行记录接口（当前未执行）

| EVID ID / TC | 服务 / runId | branch / commit / 资产指纹 | 实际命令与退出码 | 产物与截图路径 | Mock 范围与真实边界 | 清理恢复证据 | 实际结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `EVID-PQS-01` ~ `08` / `TC-PQS-01` ~ `08` | `paseo-control-center` / `待执行` | `待执行取证` | `待执行` | `/tmp/pcc-pqs-qa/<runId>/` | 本地 `node:http` 模拟上游（不含真实公网厂商） | `cleanup` 全字段核验 | `未执行` |

## Gate 4 复审后的锁定用例

以下规则以 `8b8f3747` 和 `cc-switch@v4.0.46` 的固定提交 `5d7c941641df46edb66bde2e63a9305fe830a890` 为准，补齐前文待补字段。

- **TC-PQS-01**　从 `catalog-baseline.md` 引用的 `variants.tsv`、`catalog.json` 和 `exceptions.json` 生成只读对照夹具。按原始来源 ID 校对产品目录、重复项合并表及例外表的机器差集，可快配项缺失、无归类项或重复归类即失败。报告分开展示 OAuth、云签名、需要参数和其他待适配项。
- **TC-PQS-02/03**　夹具为每个协议显式声明表单 Base URL 和应收到的 HTTP path。Claude 第二页使用 `has_more/last_id` 对应 `after_id`，Gemini 使用 `nextPageToken` 对应 `pageToken`。完整 API 根保存、重开账号后，再调用发现及推理，断言均命中同一预期根。Bearer 不带 `x-api-key`。Ollama 和 LM Studio 分别以同一无凭据环回用例参数化执行。
- **TC-PQS-04/06**　通过本地 mock 承诺并单独释放两次同端点请求，先释放新请求再释放旧请求，分别验证连续拉取及更改 Key 或模式。并行保存于同账号时请求仅用快照所属目标凭据。提交 `modelMetadata: []` 后重开，断言该目标无旧元数据。按既有沙箱入口补测旧版 `8b8f3747` 对新增字段的加载、写入、再升级和备份恢复，证据不写真实用户配置。
- **TC-PQS-05**　Magpie 夹具包含 `contexts` 的逐 ID 与通配覆盖及无覆盖对照，分别核对最大输入和未提供的总窗口。构造仅元数据差异、预览后变更及同批重复选中，也以真实 RPC 并发提交相同条目，断言冲突、不覆盖和只写一次。检查来源文件哈希及最终账号元数据。

独立评审意见见 `/tmp/opencode/pcc-provider-gate-review/final-gates.md`，本节对应其四项补齐清单。这里记录设计覆盖，执行证据仍按各 EVID 条目登记。
