# 02 · 影响范围与风险分析：paseo-control-center

> 先读 [使用与来源索引](README.md)。本文依据已通过 Gate 1 的 [01-prd.md](01-prd.md)（`v1.2`，审定正文指纹 `a13d58fd9f9ccacca427e7db7e04182af583391363bc171ed183eed2d7ae8eb2`），汇总当前本机 6 个受管目标配置基线、原生 Bearer 认证字段实证、`@getpaseo/plugin@0.18.1` SDK 约定及 `yetone/magpie` / `cheaper-inference/OmniRoute` 开源参考边界，分析直接修改面、只回归/排除边界、未知项与失效模式（参考 S04 IEC 60812:2018 定性失效分析思路）。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `PCC`（`paseo-control-center`，标准档本地 Spec） |
| 文档视角 / 归属服务 | 单仓插件 / `pcc`（`/Users/didi/paseo-plugins/paseo-control-center/`） |
| 文档 ID / 模板修订 | `DOC-PCC-02-IMPACT` / `v2.0` |
| 文档版本 / 内容指纹 | `v1.1` / `7843e5980ac68e5322c0a25fdef96fa5b019583f0261c1a3551c33165af35812`（批准正文版本指纹） |
| 文档状态 | `Approved`（Gate 2 独立 CR 增量复审已全部通过并签核） |
| 作者 / 责任人 | `led`（总影响面汇总与核验） |
| 贡献人 / 各服务设计人 | `fast-agy-hydrogen-medium`（四路只读取证：`/tmp/opencode/pcc-research-local-schemas.md`、`/tmp/opencode/pcc-research-paseo-sdk.md`、`/tmp/opencode/pcc-research-oss-refs.md`、`/tmp/opencode/pcc-research-cli-bearer.md`）；`qa-codex-sol`（Gate 1 风险覆盖前置输入 `/tmp/opencode/pcc-gate1-qa.md`） |
| 独立评审人 / led 核验人 | `reviewer-codex-astra`（`v1.0` `/tmp/opencode/pcc-gate2-cr.md`、`v1.1` 增量复审 `APPROVED` `/tmp/opencode/pcc-gate2-cr-r2.md`） / `led` |
| 更新日期 / 来源核查日期 | `2026-12-01` / `2026-12-01` |
| 关联文档与精确版本 | [README](README.md)（v2.0）、[01](01-prd.md)（`v1.2` Gate 1 `Approved`，`/tmp/opencode/pcc-gate1-cr-r3.md`）、[GLOSSARY](../../../paseo-control-center/GLOSSARY.md)（v1.1）、[ADR-001](adr/0001-embedded-ts-llm-gateway.md)、[ADR-002](adr/0002-embedded-ts-mcp-hub.md)、[ADR-003](adr/0003-t0-foundation-and-parallel-delivery.md)、[03](03-tech-spec.md)（v1.0 InReview）；`04-test-plan.md`（Gate 4 产出后补链） |
| 共享总纲 / 共享契约 | `N/A`：单仓独立 Paseo 插件，无跨仓微服务共享契约 |
| 本服务切片 / 实际工作区 | `/Users/didi/paseo-plugins`（新建 `paseo-control-center/`，与 `main` 上既有未提交插件目录完全物理隔离） |
| 适用 / 裁剪 | 无独立关系型 DB 与外部 MQ（标记 N/A 并附依据）；本地 JSON/TOML 配置文件、原生 Bearer 认证字段、凭证库、缓存文件、开源协议映射、Paseo SDK 扩展面全部完整适用 |
| Gate / 审批对应版本 | `Gate 2` / `Approved · v1.1 · 正文送审指纹 7843e5980ac68e5322c0a25fdef96fa5b019583f0261c1a3551c33165af35812` |

## 1. 分析输入、工作区与版本

### 1.1 需求到变更假设（全量 14 REQ + 5 NFR + 20 AC 映射）

| IMP ID | REQ / NFR / AC | 当前行为与来源 | 期望变化 / 拟修改范围 | 可能受波及入口 | 尚未证实的假设 |
| --- | --- | --- | --- | --- | --- |
| `IMP-PCC-pcc-001` | `REQ-001`, `NFR-05` / `AC-001` | 本仓已有 5 个独立插件，`paseo-control-center/` 仅含新建 `GLOSSARY.md`（`EVID-PCC-002`） | 新建 `paseo-control-center/` 完整插件（`paseo-plugin.json`、`package.json`、`index.server.ts`、`index.client.tsx`、`shared/`、`server/`、`client/`），单侧边栏入口 + 4 Tab Screen + Settings Screen | Paseo Desktop/Web 侧边栏头部、Screen 路由、Settings 页 | Paseo `0.17.5` 旧宿主兼容行为（本机为 `0.18.2` / SDK `0.18.1`，`UNK-PCC-005`） |
| `IMP-PCC-pcc-002` | `REQ-002`, `003`, `014`, `NFR-03`, `NFR-05` / `AC-002`..`004`, `020` | 6 目标真实配置文件均存在且 5 CLI MCP、4 CLI LLM（Codex 可选）+ `Pi settings.json` 回退模型（`magpie/group/complex`）+ `Paseo config.json` `agents.metadataGeneration`（`magpie/group/normal`）指向 Magpie `3425`；AGY `1.5.20` 本机 LLM 走 `oauth-personal` 无本地 `baseUrl`；6 目标原生 Bearer 字段已逐一取证（`EVID-PCC-001`, `006`） | 新增 6 个 `ClientAdapter`（只读探测、写前自动 `Takeover Snapshot` 覆盖所有待写文件含 `~/.pi/agent/settings.json`、原子写、读回校验、回滚与退场扫描）；AGY 一期接管 MCP/Skills/Hooks 保留 `oauth-personal`；Codex MCP 禁止写 `bearer_token` 而采用 `http_headers`/`bearer_token_env_var` | 6 目标原生配置文件（含 `~/.pi/agent/settings.json`、仅用户显式接管/还原时写入）、`~/.paseo/control-center/snapshots/` | Codex 修改 `~/.codex/hooks.json` 后与 `[hooks.state]` 哈希交互（`UNK-PCC-002`） |
| `IMP-PCC-pcc-003` | `REQ-004`..`006`, `NFR-01` / `AC-005`..`008` | Magpie（Go 二进制 `3425`）承担本地跨协议路由与多号转发；`PluginServerContext` 无自定义 HTTP Route（`EVID-PCC-002`, `003`） | 在 `contribute(server)` 内自建纯 TS Node HTTP Server（`127.0.0.1:<port>`，默认 `3460`，`PluginCleanup` 释放），采用 Canonical IR（`4+4` 编解码器）+ OmniRoute 边缘清洗 helper，实现 9 组有向跨协议 + 4 组透传、路由组 Failover/冷却及全协议 API Key + Codex/Claude/AGY OAuth 多账号；**为满足 `NFR-01`（透传与跨协议首有效语义事件附加延迟 P95 各自 `<= 40 ms`，10 并发 × 50 样本扣同轮直连 Mock 基线），强制流式逐 chunk 零全流缓冲编解码且热路径内存缓存凭据/路由（禁每请求读盘 `secrets.json`）** | `127.0.0.1:<port>` 的 `/v1/chat/completions`、`/v1/responses`、`/v1/messages`、`/v1beta/models/*` 及插件 RPC 管理面 | 真实厂商（OpenAI/Anthropic/Google）线上 OAuth 策略变动仅能在隔离人工冒烟验证（`UNK-PCC-003`） |
| `IMP-PCC-pcc-004` | `REQ-007`..`009`, `NFR-02`, `NFR-03`, `NFR-04`, `NFR-05` / `AC-009`..`012`, `017`, `020` | `~/.config/magpie/library.json` 含 24 个 MCP（13 HTTP、11 stdio；其中 7 个活跃且 1 个内置 `minimax` 指回 `http://127.0.0.1:3425/mcp/magpie/tools/minimax`），`mcp-hub-servers.json` 缓存 19 个服务元数据（`EVID-PCC-001`, `003`） | 同端口内嵌 `@modelcontextprotocol/sdk` 纯 TS MCP Hub（`/mcp/<agent>`）：① 共享上游连接池与工具元数据缓存，但 **`tools/list`、`find_tools`、`call_tool` 三项操作均严格绑定当前 `<agent>` 端点允许且启用的 `(server, tool)` 权限集**，未注册 `/mcp/<unknown>` 持有效 Bearer 亦硬拒绝；② 支持 `Transparent Proxy Mode` 与 `Meta-Tool Mode`（`find_tools`+`call_tool`，`<= 5` 工具 & `<= 6144 B`），保障 `NFR-02`（24 个已就绪上游、已初始化会话连续 30 次 `tools/list` `P95 <= 100 ms`，区别于冷启动）；③ Magpie 只读导入对指回 `3425` 的候选项（如 `minimax`）标明“依赖 Magpie 3425”原因，若启用则纳入退场阻断（隐藏/禁用项不阻断） | `127.0.0.1:<port>/mcp/<agent>`、托管 stdio 子进程（11 stdio 上游按需拉起）、`~/.config/magpie/`（严格只读） | 真实 AGY 宿主累计 ~20KB 精确序列化口径（`UNK-PCC-004`）；`library.json` 中除 5 CLI 外未核查的外部 agent 名称（`UNK-PCC-006`） |
| `IMP-PCC-pcc-005` | `REQ-010` / `AC-013`, `014` | `~/.agents/skills/` 含 70 项（含 `autoskill/` 17 项）；5 CLI 技能目录中软链与实体目录/文件混存（如 Claude 32 目录、AGY 多路径 + `skills.json`、OpenCode `skills.paths`）（`EVID-PCC-001`） | 以 `~/.agents/skills/` 为权威源管理 5-CLI `Skill Link` 矩阵、基于 `lstat` 与原子排他创建防止覆盖实体目录/普通文件，支持 `SKILL.md` 编辑保存 | `~/.agents/skills/*`（仅编辑 `SKILL.md` 时写）、5 CLI skills 目录（仅显式启停软链时操作） | AGY 存在 3 个物理目录与声明式 `skills.json`，03 需冻结规范软链目录与多路径只读展示规则 |
| `IMP-PCC-pcc-006` | `REQ-011`, `NFR-04` / `AC-015` | 实证确认 `herdr` 已注入 4 个 CLI：`~/.gemini/config/hooks.json`（`"herdr"` 键）、`~/.codex/hooks.json`（`herdr-agent-state.sh`）、`~/.pi/agent/extensions/herdr-agent-state.ts`、`~/.config/opencode/cli.json`（`"./herdr-opencode"`）；Claude Code 当前 0 命中；Paseo SDK 提供 `server.addHook` 16 类生命周期钩子（`EVID-PCC-001`, `002`） | 双层 Hooks 管理：① CLI 层识别 `herdr` 及未知外部组并强制只读锁定（UI 禁用 + RPC 硬拒绝），编辑混存文件用户组前先自动 `Takeover Snapshot` 并结构保真保留受保护条目；② Paseo 生命周期层通过 `server.addHook` 注册可启停规则并记录脱敏执行日志 | 5 CLI 本地 hook 配置文件（仅编辑非受保护用户组时写）、Paseo Plugin Server `addHook` 管道 | Codex 修改 `~/.codex/hooks.json` 后与 `[hooks.state]` 哈希交互（`UNK-PCC-002`） |
| `IMP-PCC-pcc-007` | `REQ-012`, `013`, `NFR-03`, `NFR-04` / `AC-016`..`019` | 凭据库锁定 `~/.paseo/control-center/secrets.json`（`0600`，目录 `0700`），与 Magpie `3425` 错开使用 `127.0.0.1:3460`（`01-prd.md`、`EVID-PCC-002`, `006`） | 独立 `SecretsVault`（`0700`/`0600` 强校验、`chmod` 失败拒绝、坏 JSON 不覆写）+ 统一脱敏器 + `127.0.0.1` loopback 强绑定 + 数据面 Bearer Token 鉴权中间件 + 端口冲突 `<2s` fail-fast + `PluginCleanup` 全资源释放 | `~/.paseo/control-center/`、`127.0.0.1:<port>`、全部 RPC 响应与日志 | 无阻塞未知项（5 CLI + Paseo 原生 Bearer 交付字段已在 `EVID-PCC-006` 核实完毕） |

### 1.2 5 CLI + Paseo 原生 LLM & MCP Bearer 认证字段实证矩阵（关闭 P1-1）

依据 `EVID-PCC-006`（`/tmp/opencode/pcc-research-cli-bearer.md`，本机实际安装版本与源码/二进制静态核查）：

| 受管目标 | 本机实测版本 | LLM 维度原生字段与 env 引用 | MCP HTTP 维度原生字段与 env 引用 | 接管交付策略（03 冻结） | 依据级别与来源 |
| --- | --- | --- | --- | --- | --- |
| **Antigravity (`agy`)** | `1.5.20` | **默认 `oauth-personal`（无本地 `baseUrl`）**；直连 Gemini API 需设 `modelProvider: "gemini"` + 环境变量 `GEMINI_API_KEY` / `GOOGLE_GEMINI_BASE_URL`（走 `x-goog-api-key`）→ **一期不接管 AGY 自身出站 LLM，单列保留原生 `oauth-personal`** | `~/.gemini/config/mcp_config.json` `mcpServers.<name>`: `url`（兼容 `serverUrl`）+ `headers: { "Authorization": "Bearer <LOCAL_TOKEN>" }`；**不支持**通用 OS `${ENV}` 插值（`refNone`，写 `${NAME}` 会按字面发送） | LLM：不适用（保留 `oauth-personal`）；MCP：直接写入 `headers.Authorization` 仅含本机 `127.0.0.1:<port>` 局部轮换 Token（绝不写入任何上游 API Key/OAuth Token） | `本地 CLI 文档/二进制核查` + `magpie/internal/agent/agy.go`、`envref.go:178-179` |
| **Codex (`codex`)** | `codex-cli 0.172.0` | `~/.codex/config.toml` `[model_providers.<name>]`: `base_url`、`env_key`（读环境变量）、`experimental_bearer_token`（直写）、`http_headers`、`env_http_headers` | `~/.codex/config.toml` `[mcp_servers.<name>]`: `url`、`bearer_token_env_var`（仅环境变量名，**二进制明确拒绝 `bearer_token`**）、`http_headers`（静态表）、`env_http_headers`（头名→环境变量名） | LLM：支持 `env_key`（当环境变量已配置时优先）或 `experimental_bearer_token` 局部网关 Token；MCP：**严禁写 `bearer_token`**，支持 `bearer_token_env_var`（若宿主注入 env）或 `http_headers = { Authorization = "Bearer <LOCAL_TOKEN>" }` | `本地 CLI 文档/二进制核查` + `magpie/internal/agent/codex.go`、`mcp.go:609-620` |
| **Claude Code (`claude`)** | `2.1.332` | `~/.claude/settings.json` `env.ANTHROPIC_BASE_URL` + `env.ANTHROPIC_AUTH_TOKEN`（自动发 `Authorization: Bearer`） | `~/.claude.json` `mcpServers.<name>`: `type: "http"`、`url`、`headers: { "Authorization": "Bearer ..." }`；**原生支持** `$VAR` / `${VAR}` / `${VAR:-default}` | LLM：写入 `env.ANTHROPIC_BASE_URL` + `env.ANTHROPIC_AUTH_TOKEN`（局部网关 Token）；MCP：优先 `${PASEO_CC_GATEWAY_TOKEN}`（当 env 可用）或内联局部网关 Token 到 `headers.Authorization` | `本地 CLI 文档/二进制核查` + `magpie/internal/agent/claude.go`、`envref.go:59-75` |
| **Pi (`pi`)** | `1.6.0` | `~/.pi/agent/models.json` `providers.<name>`: `baseUrl`、`apiKey`（配合 `authHeader: true` 发 Bearer）、`headers`；**原生支持** `$NAME`、`${NAME}`、`!command`；**另须纳入 `~/.pi/agent/settings.json` 活跃/回退模型引用扫描** | `~/.pi/agent/mcp.json` `mcpServers.<name>`: `url` + `headers: { "Authorization": "Bearer ..." }`；**原生支持** `$NAME`、`${NAME}`、`!command` | LLM & MCP：优先 `${PASEO_CC_GATEWAY_TOKEN}`（当 env 可用）或内联局部网关 Token；`settings.json` 与 `models.json` 同属 Pi 接管快照文件集 | `本地源码/Schema 静态核查`（`@earendil-works/pi-coding-agent/dist/core/model-config.js:65-82`, `resolve-config-value.js`, `extensions/mcp/runtime.js:56-60`） |
| **OpenCode (`opencode`)** | `1.19.6` | `~/.config/opencode/opencode.json` `provider.<name>.options`: `baseURL`、`apiKey`、`headers`；**全局支持** `{env:NAME}` 插值 | `opencode.json` `mcp.<name>`: `type: "remote"`、`url`、`headers: { "Authorization": "Bearer ..." }`、`enabled: true`；**全局支持** `{env:NAME}` 插值 | LLM & MCP：优先 `{env:PASEO_CC_GATEWAY_TOKEN}`（当 env 可用）或内联局部网关 Token | `本地二进制源码/Schema 核查`（`NT` `{env:NAME}` 解析与 `ConfigV2.MCP.Remote`）+ `magpie/internal/library/envref.go:88-92` |
| **Paseo (`paseo`)** | `0.18.2` | 宿主 Daemon 不直配外部 LLM Bearer；`~/.paseo/config.json` `agents.metadataGeneration` 合法结构仅含 `{ providers: [{ provider, model?, thinkingOptionId? }], instructions? }`（当前 `provider: "pi", model: "magpie/group/normal"`） | **不适用（宿主模式）**：通过 `daemon.mcp` 注入内置 MCP，不经外部 Bearer 调 MCP | 退场与接管检查覆盖 `agents.metadataGeneration.providers`（确保不残留 `magpie/...`，迁移时切换为对应已接管 provider 的 Control Center 模型别名） | `本地配置 + app.asar Zod Schema 静态核查` |

> **安全交付边界结论**：6 个目标的适用维度均已证实存在原生可行字段（无缺证阻塞维度；AGY 本机 LLM 明确单列保留 `oauth-personal`、Paseo 明确为宿主模式）。若用户未在 Shell 环境中预先配置全局 `PASEO_CC_GATEWAY_TOKEN`，`ClientAdapter` 仅写入绑定 `127.0.0.1:<port>` 的本地轮换数据面 Token（可在 Settings 轮换并同步），**严禁向任何 CLI 配置文件写入上游 API Key 或 OAuth Token**；若任一目标配置未来检测到不支持的格式或无法解析，适配器显式阻塞接管并保持原文件零改动。

### 1.3 仓库与实际工作区映射

| 服务 / 角色 | 仓库标识 / 脱敏 remote | Repo root / actual worktree 绝对路径 | branch / commit / 未提交差异指纹 | fetch 后主干基点（若涉及开发） | 变更性质 / 入口 | 文档与证据位置 |
| --- | --- | --- | --- | --- | --- | --- |
| `paseo-control-center`（FE + Server + Embedded Gateway/MCP Hub） | `davisjiahao/paseo-plugins` (`https://github.com/davisjiahao/paseo-plugins.git`) | `/Users/didi/paseo-plugins`（新建 `paseo-control-center/`；并行开发阶段经 `paseo workspace create --isolation worktree` 创建 T0 及 M1–M4 独立 worktree） | `main` / `536266fa406116fdb268e130db992aa6d26e1dd7`；主仓工作树含其他插件既有未提交项（实核 `paseo-multi-repo` `11 M + 5 ??`、`.gitignore` `M`、`context-handoff/docs/` `??`、`docs/specs/multi-repo-*` `??`），**开工前记录路径与内容 SHA-256 基线且严禁触碰** | 基于 `main` (`536266f`) 切出干净 worktree 分支开发 T0 与 M1–M4，物理隔离 `main` 脏改动 | 直接修改（新建目录） / Paseo Plugin Client + Server + `127.0.0.1:<port>` | `/Users/didi/paseo-plugins/docs/specs/paseo-control-center/` 与 `paseo-control-center/tests/` |
| 同仓其他插件（`paseo-multi-repo`、`session-dock`、`context-handoff`、`token-ledger`、`beautiful-chat`） | 同上 | `/Users/didi/paseo-plugins/<other-plugin>/` | 同上（保留既有未提交改动不动） | `N/A`（禁止修改） | 已核实排除（零源码依赖，仅只读借鉴 SDK 模式） | 开工前后路径 + SHA-256 增量基线核验 |
| 本机并存 `Magpie`（外部二进制与 `~/.config/magpie/`） | 外部只读数据源 | `~/.config/magpie/`（运行于 `127.0.0.1:3425`） | `version: 0.1.5239`（`gateway.json` 静态核查） | `N/A`（严禁写回或停用） | 只读导入源 / 并存回归对象 | 沙箱测试使用只读 fixture，核验源目录文件清单与 SHA-256 零变 |

| 服务 / 分析时间 | 物理源码版本与 dirty 状态 | 索引工具 / 实际可用 schema | 索引 projectPath / 版本或生成时间 | 与物理工作区同源性核对 | 缺失/过期/不可用处置 |
| --- | --- | --- | --- | --- | --- |
| `paseo-plugins` (`2026-12-01`) | `main` @ `536266fa406116fdb268e130db992aa6d26e1dd7`（其他插件目录 dirty，`paseo-control-center/` 仅含新 `GLOSSARY.md`） | `paseo-control-center/` 为全新待建插件目录，无既有业务代码符号；对既有插件、`@getpaseo/plugin@0.18.1` `.d.ts` 及 5 CLI + Paseo 实行只读物理文件/二进制直接核查 | `N/A`（全新目录未建 CodeGraph 索引） | 四路只读子 Agent 直接读取物理文件、CLI 二进制 schema 与 `node_modules/@getpaseo/plugin/dist/**/*.d.ts` 精确行号 | 不因无索引推论“零影响”；所有外部配置文件与开源参考均通过物理只读核查补证（见 §4.1） |

## 2. 影响依赖视图

### 2.1 系统与配置影响拓扑图

视角：模块与本地资源边界近似视图（非正式 C4 图）；节点显式标明影响性质，虚线标明只读/隔离/待验证边界。

```mermaid
flowchart LR
    UI["Paseo Plugin Client UI<br/>(4 Tab + Settings · RN/TSX)<br/>直接新建：IMP-PCC-pcc-001"] -->|defineRpc / defineSubscription| SRV["Paseo Plugin Server Core<br/>(T0 底座 · Node/TS)<br/>直接新建：IMP-PCC-pcc-001/007"]
    SRV --> HTTP["内嵌本地数据面 HTTP<br/>127.0.0.1:3460 + Bearer<br/>直接新建：IMP-PCC-pcc-003/004"]
    SRV --> VAULT["Credential Vault & Snapshots<br/>~/.paseo/control-center/ (0700/0600)<br/>直接新建：IMP-PCC-pcc-007"]
    SRV --> ADP["6× ClientAdapter<br/>(agy/codex/claude/pi/opencode/paseo)<br/>直接新建：IMP-PCC-pcc-002"]
    ADP -->|仅显式接管/编辑用户组写入<br/>写前强制 Takeover Snapshot| CLIS["本机 6 目标配置文件<br/>(含 Pi settings.json fallback)<br/>受控写入：IMP-PCC-pcc-002/006"]
    ADP -.->|严格只读锁<br/>禁止改写| HERDR["herdr 4 处外部 Hooks<br/>受保护只读：IMP-PCC-pcc-006"]
    SRV -.->|严格只读扫描导入<br/>零写零停| MAG["Magpie 3425 & ~/.config/magpie/<br/>只读并存：IMP-PCC-pcc-004"]
    SRV --> SKILL["~/.agents/skills/ & 5-CLI 软链<br/>受控软链/编辑：IMP-PCC-pcc-005"]
    SRV --> HOOKS["Paseo server.addHook<br/>生命周期规则与日志<br/>直接新建：IMP-PCC-pcc-006"]
    HTTP -->|Canonical IR 4+4 零缓冲流式 & OAuth| UP["上游 LLM API / OAuth<br/>待运行期冒烟：UNK-PCC-003"]
    HTTP -->|按 agent 授权过滤 + 共享连接池| MCPUP["上游 11 stdio / 13 HTTP / SSE MCP<br/>直接托管：IMP-PCC-pcc-004"]
    SRV -.->|零引用零修改| OTHER["已核实排除：本仓其他 5 插件<br/>证据：EVID-PCC-002"]
```

### 2.2 关键配置与 Magpie 退场依赖边界图

适用性：适用。表达本机已核实的现有 Magpie `3425` 直接与间接路由点位、受保护 `herdr` 点位及目标接管路径（全部基于 `EVID-PCC-001` 与 `EVID-PCC-006` 静态核查）。

```mermaid
flowchart TD
    M["当前基线：Magpie 127.0.0.1:3425<br/>library.json (24 MCP: 13 HTTP + 11 stdio)"]
    M -.->|MCP: serverUrl<br/>AGY 1.5.20 MCP 仅内联 headers| AGY["Antigravity 1.5.20<br/>~/.gemini/config/mcp_config.json<br/>LLM: oauth-personal (本期不接管)<br/>herdr: ~/.gemini/config/hooks.json"]
    M -.->|MCP + 可选 model_providers.magpie<br/>Codex 0.172.0 禁 bearer_token| CDX["Codex 0.172.0<br/>~/.codex/config.toml (23KB TOML)<br/>herdr: ~/.codex/hooks.json<br/>未知: hooks.state 哈希 UNK-PCC-002"]
    M -.->|LLM ANTHROPIC_BASE_URL + MCP| CLD["Claude Code 2.1.332<br/>~/.claude/settings.json + ~/.claude.json<br/>herdr: 未发现 (0 命中)"]
    M -.->|LLM models.json + MCP mcp.json<br/>+ 间接依赖 settings.json fallback| PI["Pi 1.6.0<br/>~/.pi/agent/{models,mcp,settings}.json<br/>fallback: magpie/group/complex<br/>herdr: extensions/herdr-agent-state.ts"]
    M -.->|LLM + MCP opencode.json| OC["OpenCode 1.19.6<br/>~/.config/opencode/opencode.json<br/>herdr: cli.json plugins ./herdr-opencode"]
    M -.->|metadataGeneration: magpie/group/normal| PAS["Paseo 0.18.2<br/>~/.paseo/config.json (11KB JSON)<br/>plugins / agentProfiles / agents"]
    M -.->|间接依赖：内置 HTTP MCP 指向 3425| MM["导入候选 minimax<br/>url: 127.0.0.1:3425/mcp/magpie/tools/minimax<br/>启用时阻断 Magpie 退场"]
```

### 2.3 影响清单与边界

| IMP ID / REQ/NFR/AC | 服务 / 调用方 / 消费方 | 文件:行或资源 / 符号 / 版本 | 影响类型 | 行为/契约变化及处置 | 证据 ID / 级别 | 关联 RISK / 03设计 / 04用例 |
| --- | --- | --- | --- | --- | --- | --- |
| `IMP-PCC-pcc-001` / `REQ-001`, `NFR-05`, `AC-001` | Paseo Desktop / Web 宿主 UI | `@getpaseo/plugin@0.18.1` (`addSidebarHeaderItem`、`addScreen`、`addSettingsScreen`、`defineRpc`、`defineSubscription`) | 直接新建 | 纯 React Native 控件（无 DOM lib），Lucide 图标严格 PascalCase，Web 专属逻辑用 `Platform.OS === "web"` 守卫 | `EVID-PCC-002` / 静态核查 | `RISK-PCC-009` / 03 T0 Shell / 04 E2E |
| `IMP-PCC-pcc-002` / `REQ-002`, `003`, `014`, `NFR-03`, `NFR-05`, `AC-002`..`004`, `020` | 6 个受管目标配置文件（含 Pi `settings.json` 与 Paseo `config.json`） | `~/.gemini/config/mcp_config.json`、`~/.codex/config.toml`、`~/.claude/settings.json`、`~/.claude.json`、`~/.pi/agent/{models,mcp,settings}.json`、`~/.config/opencode/opencode.json`、`~/.paseo/config.json` | 受控写入（仅显式接管/还原） | 启动只读；显式接管前强制生成覆盖全待写文件（含 Pi `settings.json`）的 `Takeover Snapshot`；按 §1.2 实证字段交付本机网关局部 Bearer；AGY 不动 `oauth-personal`；Codex 禁写 `bearer_token` 且 TOML 保注释；退场扫描纳入 Pi `settings.json` 活跃/回退模型引用与 Paseo `metadataGeneration` | `EVID-PCC-001`, `006` / 静态核查 | `RISK-PCC-001`, `002`, `007`, `010` / 03 ClientAdapter / 04 沙箱适配器与退场反例测试 |
| `IMP-PCC-pcc-003` / `REQ-004`..`006`, `NFR-01`, `AC-005`..`008` | 本地 LLM 网关与多账号 OAuth | 内嵌 `127.0.0.1:<port>` HTTP Server；参考 `magpie/internal/gateway/ir.go` & `OmniRoute/open-sse/` | 直接新建 | Canonical IR（`4+4` 编解码器）+ OmniRoute 清洗 helper；**流式逐 chunk 零全流缓冲编码 + 内存态热路径凭据/路由缓存**以支撑 `NFR-01`（透传与跨协议各自首有效语义事件附加延迟 P95 `<= 40 ms`，10 并发 × 50 样本扣同轮直连 Mock 基线）；Codex OAuth `prompt=login` + 省略 `scope` + 单飞锁；AGY 禁 `openid` + 假性 429 识别；Thinking 签名短期缓存 | `EVID-PCC-003` / 静态核查 | `RISK-PCC-003`, `004`, `005`, `006` / 03 M1 / 04 协议矩阵、状态机与 NFR-01 并发延迟测试 |
| `IMP-PCC-pcc-004` / `REQ-007`..`009`, `NFR-02`, `NFR-03`, `NFR-04`, `NFR-05`, `AC-009`..`012`, `017`, `020` | 本地 MCP Hub 与 Magpie 24 MCP 导入 | 内嵌 `/mcp/<agent>`；只读源 `~/.config/magpie/library.json`（24 MCP：13 HTTP + 11 stdio，含指回 `3425` 的 `minimax`）与 `mcp-hub-servers.json`（19 缓存） | 直接新建（源 Magpie 严格只读） | `@modelcontextprotocol/sdk` 共享连接池 + 单上游故障隔离；**按 `<agent>` 端点强制授权过滤 `tools/list`、`find_tools`、`call_tool`**（UI 禁用工具不可发现亦不可盲调，未注册端点硬拒绝）；`Meta-Tool Mode`（`<= 5` 工具 & `<= 6144 B`）与持久化元数据缓存保障 `NFR-02`（24 就绪上游、已初始化会话 30 次 `tools/list` `P95 <= 100 ms`，区别于冷启动）；导入标记指回 `3425` 的项且仅在启用时阻断 Magpie 退场 | `EVID-PCC-001`, `003` / 静态核查 | `RISK-PCC-008`, `011`, `007` / 03 M2 / 04 跨端点授权、24-MCP 性能、故障隔离与退场反例测试 |
| `IMP-PCC-pcc-005` / `REQ-010`, `AC-013`, `014` | Skills 权威源与 5 CLI 技能目录 | `~/.agents/skills/`（70 项）及 5 CLI skills 目录（含 AGY `skills.json`、OpenCode `skills.paths`） | 受控软链与 `SKILL.md` 编辑 | 软链在 CLI 目录内指向 `~/.agents/skills/<name>`；写操作以 `lstat` 预检并依赖排他 `symlink`（不先 `rm`）防竞态覆写实体目录/普通文件；03 固定 AGY 默认软链主目录并对其他目录/声明式 `skills.json` 只读展示冲突 | `EVID-PCC-001` / 静态核查 | `RISK-PCC-012` / 03 M3 / 04 沙箱软链与冲突测试 |
| `IMP-PCC-pcc-006` / `REQ-011`, `NFR-04`, `AC-015` | 5 CLI 本地 Hooks & Paseo 生命周期 Hooks | `~/.gemini/config/hooks.json`、`~/.gemini/config/plugins/personal-core/hooks.json`、`~/.codex/hooks.json`、`~/.claude/settings.json`、`~/.pi/agent/extensions/`、`~/.config/opencode/cli.json`；Paseo `server.addHook` | 双层受控管理（`herdr` 与未知外部组强制只读） | 4 处已证实 `herdr` 特征与未知外部组默认硬锁（UI + RPC 双拒绝）；混存 JSON 写前生成快照并结构保真保留受保护条目；Pi 独立扩展文件物理只读；Paseo `addHook` 注册可启停规则与脱敏日志 | `EVID-PCC-001`, `002` / 静态核查 | `RISK-PCC-002`, `007` / 03 M4 / 04 混存保真与 RPC 负面测试 |
| `IMP-PCC-pcc-007` / `REQ-012`, `013`, `NFR-03`, `NFR-04`, `AC-016`..`019` | 凭据库、端口与安全边界 | `~/.paseo/control-center/secrets.json`（`0600`，目录 `0700`）、`snapshots/`（`0700`/`0600`）、`127.0.0.1:<port>` | 直接新建 | `chmod` 失败硬拒绝；坏 JSON 保护现场；仅 `127.0.0.1` loopback + 数据面 Bearer 鉴权 + 严禁数据面暴露管理路由；端口冲突 `<2s` fail-fast；`PluginCleanup` 释放端口与托管 stdio 子进程 | `EVID-PCC-002`, `006` / 静态核查 | `RISK-PCC-009`, `010` / 03 T0 Core / 04 安全与权限测试 |

#### 已核实排除边界

| 排除边界 | 排除依据 / 可观察反证 | 源码与部署版本适用范围 | 未覆盖动态路径或消费方 | 结论与补查责任人 |
| --- | --- | --- | --- | --- |
| 本仓其他 5 个插件（`paseo-multi-repo`、`session-dock`、`context-handoff`、`token-ledger`、`beautiful-chat`）与 `.gitignore` | `paseo-control-center/` 独立目录与独立 `package.json`/`paseo-plugin.json`，无相互 import 或共享构建脚手架（`EVID-PCC-002`） | `main` @ `536266f` 及隔离开发 worktree | 仅在 Paseo 运行态共享宿主进程内存与事件总线（需保证 `addHook` 异常隔离） | **已核实源码排除**，开工前记录主仓脏文件内容 SHA-256 基线，运行态并存由 M5 E2E 核验（`qa-codex-sol`） |
| 外部二进制网关 / `moejs` Code Mode / OmniRoute 计费与 Next.js UI | ADR-001、ADR-002 与 `01-prd.md` §1.2 明确不纳入本期 | `paseo-control-center` V1 | 无 | **已核实范围排除**（`led`） |
| Magpie 运行进程与 `~/.config/magpie/` 写回 | 端口错开（`3460` vs `3425`），导入模块仅用只读 `fs.readFile`（`01-prd.md` §1.2） | 本机 Magpie `0.1.5239` | 无 | **已核实禁写边界**，04 以只读权限/SHA-256 核验（`qa-codex-sol`） |

## 3. 契约、数据与基础设施影响

| 维度 | IMP / 服务与归属资源 | 变化或 N/A 理由 | 消费方/存量/新老版本并存风险 | 必要核查与证据 | 03处置 / 04验证接缝 |
| --- | --- | --- | --- | --- | --- |
| UI / 共享组件 / 状态 / 客户端 | `IMP-PCC-pcc-001` / `paseo-control-center/client/` | 新建基于 `react-native` + `@getpaseo/plugin/client/ui` 的单侧边栏入口、4 Tab Screen 与 Settings Screen；`tsconfig` 无 DOM lib | 混用 HTML/DOM API 或小写 Lucide 图标名会导致 Paseo `0.18.1+` 渲染/加载失败；Mobile 与 Web 平台差异 | `EVID-PCC-002` | 03 锁定 RN 组件白名单、PascalCase 图标与 `data-testid` 规范；04 真浏览器 E2E 校验 |
| HTTP / RPC / SDK / IDL | `IMP-PCC-pcc-001`, `003`, `004` / Paseo RPC + 本地 HTTP 数据面 | 管理面走 `defineRpc`/`defineSubscription`（名匹配 `/^[a-z][a-z0-9._-]*$/`）；数据面自建 `127.0.0.1:<port>` HTTP Server 承载 4 种 LLM 线协议与 `/mcp/<agent>` Streamable HTTP/SSE | 客户端流式解析器对 SSE 分包、tool_call 参数转义、首事件延迟（`NFR-01`）与端点工具隔离极敏感；数据面不可暴露管理路由 | `EVID-PCC-002`, `003` | 03 冻结 Zod RPC Schema、零缓冲流式 IR 与按 `<agent>` 授权的 MCP 路由表；04 半包/合包 SSE、双端点隔离与 10 并发延迟测试 |
| 数据表 / 索引 / 约束 | `N/A`（无独立关系型数据库） | 纯本机文件系统状态与配置管理，按 ADR-001/002 不引入 SQLite/外部 DB（裁剪 OmniRoute `better-sqlite3`） | 多请求并发写同一 JSON 文件可能造成截断 | `EVID-PCC-002`, `003` | 03 设计文件级原子写（临时文件 + `fsync` + `rename`）与进程内写互斥锁 |
| 存量数据 / 历史版本 | `IMP-PCC-pcc-002`, `004`, `005`, `006` / 6 目标既有配置 & Magpie `library.json` | 23KB Codex TOML、11KB Paseo JSON、Pi `settings.json` fallback、24 个 Magpie MCP（含指回 `3425` 的 `minimax`）、70 个 Skills 与混存 `herdr` hooks | 重序列化 TOML 丢失注释/未知节；同名 MCP 重复导入覆写自定义项；漏检间接 Magpie 引用 | `EVID-PCC-001`, `006` | 03 定义 TOML 节级保注释补丁、JSON 未知字段透传、导入冲突默认跳过与间接依赖检查；04 沙箱回放真实脱敏结构 fixture |
| MQ / 事件 / 异步任务 | `IMP-PCC-pcc-003`, `004`, `006` / 进程内事件与定时器（无外部 MQ） | 无外部 MQ；含 Paseo `server.addHook` 事件订阅、OAuth Token 刷新任务、托管 stdio 子进程（24 MCP 中 11 个为 stdio）保活与空闲回收定时器 | `PluginCleanup` 遗漏关闭监听端口、定时器或 stdio 子进程会造成端口占用泄漏或孤儿进程 | `EVID-PCC-002` | 03 强制全部资源注册 `DisposableRegistry`；04 验证停止/重载后端口与子进程零残留 |
| 缓存 / 本地状态 | `IMP-PCC-pcc-003`, `004` / MCP 工具元数据缓存 + Thinking 签名短期缓存 + 热路径内存凭据缓存 | ① MCP Hub 持久化工具元数据缓存（参考 `magpie` `mcp-hub-servers.json`）支撑 24 上游 `tools/list` 低延迟，**按 `<agent>` 授权视图实时过滤输出**；② 进程内 TTL 缓存 Anthropic/Gemini thinking signature；③ 进程内热路径缓存解密/解析后的凭据与路由避免请求期重复读盘 | ① 缓存共享但若未按 `<agent>` 过滤会导致跨端点越权；② 缓存未响应 `tools/list_changed` 或模式切换会导致脏工具列表；③ 签名缓存缺失导致 thinking+tool 多轮报 400 | `EVID-PCC-003`（注：Magpie Hub 连接池与按需搜索机制综合核查自 `bfdf52dd` 官方设计文档 `mcp-router.md` 与 `hub_search.go` 源码） | 03 明确缓存键、按 `<agent>` 过滤闸门、TTL 与模式/配置变更失效；04 验证跨端点授权与 `NFR-01`/`NFR-02` |
| 配置 / 密钥引用 / 路由 | `IMP-PCC-pcc-002`, `007` / `~/.paseo/control-center/` 与接管后 CLI 配置 | 主配置与 `secrets.json` 分离；按 §1.2 实证字段向各 CLI 交付局部网关 Token（Codex MCP 禁 `bearer_token`、AGY MCP 仅内联 `headers`、Claude/Pi/OpenCode 支持 env 引用与内联） | 改端口或轮换本地 Token 后已接管目标配置漂移；Pi `settings.json` fallback 未同步 | `EVID-PCC-001`, `006` | 03 在 `ClientAdapter` 逐一冻结字段映射、漂移检测与轮换同步；04 逐适配器核验 |
| 鉴权 / 租户 / 审计 / 隐私 | `IMP-PCC-pcc-004`, `006`, `007` / 本机安全边界 | 单机开发者（无多租户）；`127.0.0.1` loopback + 数据面 Bearer + **按 `<agent>` 的 MCP 端点工具级授权隔离** + `secrets.json` `0600` + `snapshots/` `0700`/`0600` + `herdr` 硬只读锁 + 全链路脱敏 | 全局 Bearer 若缺少按 `<agent>` 授权隔离会造成跨端点越权调用或绕过 UI 禁用；日志误打上游凭据 | `EVID-PCC-001`, `006`, `01-prd.md` §4–6 | 03 冻结统一脱敏器、`EndpointAuthorizer` 与 `herdr` 守卫；04 双端点越权测试 + 合成特征串泄露扫描 |
| 其他入口与运维任务 | `IMP-PCC-pcc-002`, `004` / Magpie 退场清单与手动诊断 | 退场清单扫描全部 6 目标 × 双维度，**包含 Pi `settings.json` 活跃/回退模型、Paseo `metadataGeneration` 以及已启用的导入 MCP 上游 URL（如指回 `3425` 的 `minimax`）**，并绑定当前配置端口连通自检 | 漏检 Pi 回退模型、Paseo `metadataGeneration` 或启用中的 Magpie 依赖 MCP 会误报“可安全停用 Magpie” | `EVID-PCC-001`, `006` | 03 将直接+间接依赖统一纳入 `MagpieRetirementScanner`；04 覆盖仅剩 Paseo、仅剩 Pi 回退、已启用 3425 导入项、改端口未重检 4 个反例 |

## 4. 证据分级与验证缺口

### 4.1 证据登记

| EVID ID | 要支持/推翻的判断 | 类型 | 基线 / 版本 / 环境 | 方法或命令、输入与观察时间 | 观察结果 / 证据绝对路径 | 能证明什么 / 不能证明什么 |
| --- | --- | --- | --- | --- | --- | --- |
| `EVID-PCC-001` | 本机 5 CLI + Paseo `config.json` + Magpie 24 MCP + 4 处 `herdr` hooks + Pi `settings.json` fallback + `minimax` 3425 URL 实况 | `静态核查` | macOS arm64，Paseo `0.18.2`，Magpie `0.1.5239`（2026-12-01） | 只读子 Agent 脱敏检查全部目标配置与目录结构 | 证实 6 目标路径、24 MCP（13 HTTP 含 `minimax` 指回 `3425` + 11 stdio）、Pi `fallback: magpie/group/complex`、Paseo `metadataGeneration` 含 `magpie/group/normal`、4 处 `herdr` 标识；报告：`/tmp/opencode/pcc-research-local-schemas.md` | 证明当前本机文件布局与直接/间接依赖事实；不证明未来版本配置变动 |
| `EVID-PCC-002` | `@getpaseo/plugin@0.18.1` SDK 契约、无 HTTP Route、RN 无 DOM 限制、测试 runner 与主仓脏文件边界 | `静态核查` | `/Users/didi/paseo-plugins` `main` @ `536266fa406116fdb268e130db992aa6d26e1dd7`（2026-12-01） | 只读子 Agent 核对 `@getpaseo/plugin/dist/**/*.d.ts`、既有 5 插件与 `git status` | 证实 `defineRpc`/`defineSubscription`、`addHook`、`PluginCleanup`、RN `StyleSheet` + PascalCase 图标、`node:test` + 隔离 Playwright E2E、新建目录与既有脏文件隔离；报告：`/tmp/opencode/pcc-research-paseo-sdk.md` | 证明本机 SDK `0.18.1` 类型定义与仓库约定；不证明 `0.17.5` 旧宿主兼容行为，亦不证明未来实现已正确释放资源 |
| `EVID-PCC-003` | `yetone/magpie` (MIT) 与 `cheaper-inference/OmniRoute` (MIT) 协议桥接、OAuth 避坑与 MCP Meta-Tool 设计 | `静态核查` | `magpie` 本地 `1133ca0f` + 上游 `bfdf52dd`；`OmniRoute` `cc595e50`（2026-12-01） | 只读子 Agent 核查源码文件、LICENSE 与 `bfdf52dd` 官方设计文档 `mcp-router.md` | 证实两仓 MIT 许可、Canonical IR（`4+4`）优势、OmniRoute TS 边缘 helper、Codex omit-`scope`/单飞锁、AGY no-`openid`/假性 429、Magpie `find_tools`+`call_tool` 与元数据缓存设计；报告：`/tmp/opencode/pcc-research-oss-refs.md` | 证明开源参考边界与工程陷阱；Magpie Hub 池化细节部分基于上游设计文档与 `hub_search.go`，未运行两仓单测 |
| `EVID-PCC-004` | Gate 1 PRD 业务边界与可测性闭环 | `静态核查` | `01-prd.md` `v1.2`（审定正文 SHA-256 `a13d58fd9f9ccacca427e7db7e04182af583391363bc171ed183eed2d7ae8eb2`） | 独立 CR 三轮核验 + 独立 QA 前置审阅 | 全部 CR P1 与 QA G1-01..G1-07 关闭并获 `APPROVED`；报告：`/tmp/opencode/pcc-gate1-cr.md`、`/tmp/opencode/pcc-gate1-qa.md`、`/tmp/opencode/pcc-gate1-cr-r2.md`、`/tmp/opencode/pcc-gate1-cr-r3.md` | 证明需求基线与 AC 可判定；不代表任何功能已实现 |
| `EVID-PCC-005` | 候选实现运行期功能、性能、安全与真浏览器 E2E | `未验证` | 尚无生产代码 | 待 T0/M1–M5 实施后按 `04-test-plan.md` 执行 | `未执行` | 仅确立验证缺口与计划，不提前宣称通过 |
| `EVID-PCC-006` | 本机 5 CLI + Paseo 实际安装版本及 LLM / MCP HTTP 原生 Bearer 字段与 env 插值语法 | `静态核查` | `agy 1.5.20`、`codex-cli 0.172.0`、`claude 2.1.332`、`pi 1.6.0`、`opencode 1.19.6`、`paseo 0.18.2`（2026-12-01） | 只读子 Agent 核查本地 CLI 版本、`--help`、二进制内嵌 Schema、Pi JS 源码、Paseo `app.asar` Zod Schema 与 `magpie` 源码 | 逐一证实 6 目标原生字段（含 Codex 显式拒绝 `bearer_token`、AGY MCP 仅内联 `headers` 不支持 `${ENV}`、Claude `${VAR}`、Pi `$VAR`/`${VAR}`/`!cmd`、OpenCode `{env:NAME}`、Paseo `metadataGeneration` Zod 结构）；报告：`/tmp/opencode/pcc-research-cli-bearer.md` | 证明本机版本配置解析契约；真实客户端联调发送 Bearer 的运行态确认由 M5 沙箱冒烟补充 |

### 4.2 未知项、阻塞与验证计划

| 未知项 ID / IMP/RISK | 缺失证据及对设计的影响 | 是否阻碍方案正确性 / 理由 | 验证方法与所需环境/数据 | 责任人 / 完成节点 | 失败时最小处置 / 关闭依据 |
| --- | --- | --- | --- | --- | --- |
| `UNK-PCC-001` / `IMP-002`, `007`, `RISK-010` | **已关闭（静态契约已由 `EVID-PCC-006` 证实）**；仅剩真实 CLI 运行期发包联调归属正常 M5 测试 | **已关闭（非阻塞）**：§1.2 已逐目标核实原生字段与版本依据，无缺证阻塞维度 | T0/M1 适配器单测校验输出符合 §1.2 Schema；M5 隔离沙箱按需执行单 CLI 连通冒烟 | `worker-agy-neon`（T0）/ `qa-codex-sol`（M5） | 若某 CLI 未来版本变更字段导致校验失败，适配器拒绝写入并保持原配置不变 |
| `UNK-PCC-002` / `IMP-002`, `006`, `RISK-002` | 修改 `~/.codex/hooks.json` 用户组后，真实 Codex `0.172.0` 是否因 `~/.codex/config.toml` `[hooks.state]` 哈希不匹配拒绝加载新 hook | **非阻塞**：03 明确 Codex Hook 适配器保持 `[hooks.state]` 原样、记录提示；不猜测未公开哈希算法 | M4 沙箱单测验证 `hooks.json` 混存保真；M5 隔离 Codex 启动冒烟核查 `[hooks.state]` 行为 | `worker-agy-neon`（M4）/ `qa-codex-sol`（M5） | 如实测需要重新信任，UI 显式提示用户在 Codex 中确认信任，不猜测改写未知签名 |
| `UNK-PCC-003` / `IMP-003`, `RISK-004`, `005` | Codex / Claude / Antigravity 三家厂商真实云端 OAuth 授权页与 Token 端点随厂商发布可能变化 | **非阻塞**：03 依据 `EVID-PCC-003` 冻结 OAuth 参数、PKCE、单飞锁与本地回调/粘贴兜底；确定性集成测试以受控本地 OAuth Mock 覆盖全部状态机 | M1 本地 OAuth Mock 覆盖全部 3 家双号与竞态；M5 具备测试账号且获授权后执行可选真实厂商冒烟并单独记录 | `worker-agy-neon`（M1）/ `qa-codex-sol`（M5） | 回调端口（如 Codex `1455`）占用时自动降级“手动粘贴回调 URL”流程 |
| `UNK-PCC-004` / `IMP-004`, `RISK-008` | 真实 Antigravity `1.5.20` 宿主加载全部 Eager MCP（内置 + 插件 + Control Center）时的累计 ~20KB 精确序列化细节未在源码层核实 | **非阻塞**：`01-prd.md` 已将插件侧硬门禁冻结为紧凑 JSON `tools` 数组 UTF-8 字节 `<= 6144 B`（`<= 5` 工具），留足 >13KB 余量 | M2 集成测试以 24 上游 + 多字节 UTF-8 fixture 校验 `<= 6144 B` 与 `> 16384 B` 告警；M5 隔离 AGY 可选冒烟核对编排工具可见性 | `worker-agy-neon`（M2）/ `qa-codex-sol`（M5） | 若真实 AGY 实测仍偏紧，进一步精简 `find_tools`/`call_tool` 描述预算（`<= 2000` 字符） |
| `UNK-PCC-005` / `IMP-001`, `RISK-009` | 本机仅有 Paseo `0.18.2` / SDK `0.18.1` 运行环境，尚未在 `0.17.5` 旧宿主实测加载 | **非阻塞**：03 锁定最低声明版本策略——仅用 `0.17.5` 与 `0.18.1` 共有 API 或若依赖 `0.18.1+` 能力则直接声明 `requirements.paseo: ">=0.18.1"` | M5 在本机 `0.18.2` 隔离 Paseo Daemon 真浏览器 E2E 实测，报告诚实注明实测宿主版本与未测版本边界 | `led`（03 锁定声明版本）/ `qa-codex-sol`（M5 报告注明） | 不虚标未核实的旧版本兼容承诺 |
| `UNK-PCC-006` / `IMP-004` | 本机 `~/.config/magpie/library.json` 中除 5 CLI 外若存在其他外部客户端 agent 名称（未在 5-CLI 范围内核查其外部应用配置） | **非阻塞**：本期受管范围为 5 CLI + Paseo `config.json`（`SRC-01 Q2`）；导入解析与退场页对未纳管 agent 名单单列提示供用户知晓 | M2/M4 单元测试覆盖含未纳管 `agents` 键的 `library.json` fixture | `worker-agy-neon`（M2/M4） | 退场清单附带“存在其他未纳管 Magpie 客户端记录”提醒，不阻断 6 目标正常流程 |

> **Gate 2 阻塞评估结论**：当前 **0 项阻塞方案正确性的未知项**；`UNK-PCC-001` 已由 `EVID-PCC-006` 完成静态契约取证关闭，其余 5 项非阻塞未知项均有明确设计兜底、责任人与 M1–M5 验证路径，可直接进入 Gate 3 技术方案设计。

## 5. 失效模式与风险处置

### 5.1 本次风险方法与量表

| 项目 | 本次约定 / 依据 |
| --- | --- |
| 定性优先级 | 三档定性分级：**高（High）**（数据损坏/凭据泄露/`herdr` 破坏/跨端点越权/端口冲突拖垮服务或核心协议/延迟不可用）、**中（Medium）**（单路径降级、间接退场漏检或格式漂移）、**低（Low）**（局部 UX 或次要兼容提示） |
| 是否使用数值 S/O/D | **否**：尚无历史线上故障率分母数据，遵循模板规定不做无依据数值 RPN 评分 |
| 残余风险接受人 | 已锁定边界内常规技术残余风险由 `led` 核验并绑定 M5 验收；任何突破 `01-prd.md` 范围或安全底线的取舍必须上报用户决策 |

### 5.2 FMEA / 风险表

| RISK ID / REQ/NFR/AC/IMP | 服务/功能与失效模式 | 触发原因 | 局部影响 → 最终业务影响 | 现有预防/检测控制与证据 | 定性优先级及依据 | 设计处置（03）/ 验证用例（04） | 残余风险、责任人及接受依据 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `RISK-PCC-001` / `REQ-003`, `NFR-03`, `AC-003/004`, `IMP-002` | **Codex `config.toml`（23KB）写改损坏/丢失注释或写错 `bearer_token` 被拒** | 简易 TOML 重序列化丢失注释/未知节，或向 `[mcp_servers]` 误写 `bearer_token`（Codex `0.172.0` 显式拒绝），或多文件写入中途 I/O 失败 | Codex 无法启动或 MCP 配置全部报错 → 高危破坏既有开发环境 | `EVID-PCC-001`, `006` 实测 `config.toml` 23,435B 及二进制拒绝 `bearer_token` 规则 | **高**（直接破坏核心 CLI 可用性） | 03：定点节级保注释 TOML 补丁 + Codex MCP 严禁 `bearer_token`（改用 `http_headers`/`bearer_token_env_var`）+ 写前 `Takeover Snapshot`（含 SHA-256）+ 临时文件原子写 + 读回校验 + 失败自动回滚；04：含注释/多节 TOML 接管+注入失败回滚字节比对 | 残余：极端进程强杀可能留下待核态 → 启动自检未提交事务并提示一键还原（`led` / T0+M5） |
| `RISK-PCC-002` / `REQ-011`, `NFR-04`, `AC-015`, `IMP-006` | **`herdr` Hooks 被误改、误删或 Codex `[hooks.state]` 失信** | 混存 JSON 编辑用户组时误覆写 `herdr` 条目，或直接放行编辑请求 | 破坏 `herdr` 会话态追踪与终端联动 → 外部工具链静默失效 | `EVID-PCC-001` 实证 4 处精确识别特征（键名/脚本名/`HERDR_INTEGRATION_ID`/`./herdr-opencode`） | **高**（硬安全约束） | 03：`HookOwnershipClassifier` + UI 与 RPC 双层拦截受保护组；混存写前先拍快照并结构保真保留受保护条目及未知字段；Pi 独立扩展文件物理只读；04：整文件字节/结构比对 + RPC 负面测试 | 残余：Codex `[hooks.state]` 哈希行为（`UNK-PCC-002`）于 M5 隔离确认（`worker-agy-neon` / M4+M5） |
| `RISK-PCC-003` / `REQ-004/005`, `NFR-01`, `AC-005/006`, `IMP-003` | **跨协议流式损坏工具调用、丢 Thinking 签名、吐出后/读超时错重放，或全流缓冲致首事件延迟超 `NFR-01`（40ms）** | ① 跨协议丢失 `thinking.signature`/`thoughtSignature`；② Responses 流式 JSON 转义截断；③ 吐出语义块后或上游已接收读超时仍盲目重放；④ 全流缓冲或热路径每请求读盘 `secrets.json` 拖慢首事件 | 多轮 tool calling 报 400、重复工具副作用或高延迟阻塞编码流 | `EVID-PCC-003` 实证 `magpie` IR 与 `OmniRoute` helper；`01-prd.md` `NFR-01` 冻结 `P95 <= 40 ms` | **高**（核心网关正确性与性能） | 03：Canonical IR（`4+4`）逐 chunk 零全流缓冲编码 + 内存热路径凭据/路由缓存 + 移植 `fixToolUseOrdering`/`schemaBudget`/`JsonStringEscapeState` + 进程内 TTL 签名缓存；首个不可撤回语义输出及上游已接收读超时设禁重放闸门；04：半包/合包 SSE + 断流/读超时 + 10 并发 × 50 样本扣同轮直连 Mock 基线验证透传/转换各自 `P95 <= 40 ms` | 残余：进程重启清空内存签名缓存 → 安全降级纯文本推理不崩溃（`led` / M1） |
| `RISK-PCC-004` / `REQ-006`, `AC-008`, `IMP-003` | **Codex OAuth 一次性 `refresh_token` 并发竞争、误带 `scope` 或迟到旧刷新覆写新凭据** | ① 并发刷新触发 `refresh_token_reused`；② 刷新带 `scope` 吊销兄弟 token；③ 迟到旧刷新覆盖重授权凭据或复活禁用账号 | OAuth 多账号池集体失效或状态回退 | `EVID-PCC-003` 实证 `OmniRoute` 避坑法则 | **高**（直接破坏多账号 OAuth） | 03：Codex 刷新省略 `scope`、登录带 `prompt=login`；按 `accountId` 加单飞锁 + 凭据 CAS 版本号校验，版本变化或账号禁用时丢弃旧刷新；04：并发刷新 + 跨禁用/重授权迟到刷新测试 | 残余：外部进程并发刷新同一 token → 遇 `invalid_grant` 立即标 `AuthExpired` 停试切备号（`led` / M1） |
| `RISK-PCC-005` / `REQ-006`, `AC-008`, `IMP-003` | **Antigravity OAuth 请求 `openid` 卡死，或假性 429 误杀健康账号** | 误加 `openid` scope 卡死 Google 授权页；AGY 对 Claude 系统提示返回假性 429 被当限流 | AGY 登录失败或健康账号反复误冷却 | `EVID-PCC-003` 实证 `OmniRoute` 与 `magpie/codeassist.go` 根因 | **中**（影响 AGY 账号可用性） | 03：排除 `openid` scope + `loadCodeAssist`/`onboardUser`；识别假性 429（`prompt_turned_away`）映射为不可重试 `400` 不触发冷却；04：AGY OAuth Mock + 假性 429 测试 | 残余：上游错误文案变动 → 可配置匹配规则与诊断日志（`led` / M1） |
| `RISK-PCC-006` / `REQ-005`, `AC-006`, `IMP-003` | **429 风暴致冷却失控或冷却跳过/到期失效** | 缺退避封顶、并发 429 缩短既有冷却或时钟判断错 | 账号锁死数小时或击穿限流 | `EVID-PCC-003` 实证 `headers.ts`/`cooldownCap.ts` | **中**（影响多账号稳定性） | 03：解析 `Retry-After`/`x-ratelimit-*` + 封顶退避 + 并发取 `max(existing, next)` + 可注入时钟；04：时钟注入验证冷却全生命周期 | 残余低，04 确定性测试 100% 覆盖（`qa-codex-sol` / M1） |
| `RISK-PCC-007` / `REQ-014`, `NFR-05`, `AC-020`, `IMP-002`, `004` | **Magpie 退场漏检间接依赖（Paseo `metadataGeneration`、Pi `settings.json` fallback、已启用 `minimax` 3425 导入项）或改端口后伪安全提示** | 仅查 6 目标主入口，漏查 `~/.pi/agent/settings.json`（`magpie/group/complex`）、`~/.paseo/config.json`（`magpie/group/normal`）及已启用导入 MCP 指回 `3425`（`minimax`），或改端口未失效旧自检 | 提前停用 Magpie 致 Pi 回退、Paseo 元数据生成或已启用 MCP 报错 | `EVID-PCC-001`, `006` 实测检出上述全部 3 处真实间接依赖 | **中**（直接影响退场安全承诺） | 03：`MagpieRetirementScanner` 扫描全部 6 目标 × 双维度 + Pi `settings.json` 活跃/回退模型（纳入接管快照集）+ Paseo `metadataGeneration` + **已启用**导入 MCP 上游 URL（隐藏/禁用项不阻断），并绑定 `activePort` 使改端口即刻失效旧自检；04：覆盖 4 个必测退场反例（仅剩 Paseo、仅剩 Pi 回退、已启用指回 3425 导入项、改端口未重检） | 残余：未纳管外部客户端（`UNK-PCC-006`）→ 基于 `library.json` 附带提醒（`led` / M4） |
| `RISK-PCC-008` / `REQ-007/008`, `NFR-02`, `NFR-03`, `NFR-04`, `AC-009`..`011`, `017`, `IMP-004` | **共享 MCP 连接池跨 `<agent>` 越权发现/调用、冷启动 11 stdio 超时、单上游崩溃拖垮 Hub 或 AGY 预算超限** | ① 共享池与缓存未按 `<agent>` 过滤导致 A 端点可见或盲调 B 端点/UI 禁用工具；② 每次 `tools/list` 同步冷启动 stdio 超时；③ 单 stdio 崩溃未捕获拖垮 Server；④ 多字节 UTF-8 致 UI 与协议预算偏差 | 跨端点越权调用、工具列表超时（违反 `NFR-02` `<= 100ms`）或挤爆 AGY ~20KB 预算 | `EVID-PCC-003` 实证 Magpie 连接池/缓存设计文档与 `hub_search.go`；`01-prd.md` `AC-011/017` | **高**（安全隔离、核心可用性与 AGY 痛点） | 03：① 引入 `EndpointAuthorizer`，强制 `tools/list`、`find_tools`、`call_tool` 三操作均校验当前 `<agent>` 允许且启用的 `(server, tool)` 集合，未注册端点硬拒绝；② 按需拉起 11 stdio + 持久化元数据缓存 + 单上游异常隔离；③ UI 与协议共享同一 `Buffer.byteLength(JSON.stringify(tools), 'utf8')` 计算器；04：双权限已注册端点 + 未注册端点 + 会话内动态启停/模式切换测试 + 24 就绪上游 30 次 `tools/list` `P95 <= 100 ms` + stdio 崩溃隔离 | 残余：拒绝 DCR 的外部 OAuth MCP → 标记直连豁免提示（`led` / M2） |
| `RISK-PCC-009` / `REQ-001/012`, `NFR-03`, `NFR-05`, `AC-001/016`, `IMP-001/007` | **插件卸载/重载未释放监听端口或 stdio 子进程，或客户端误用 DOM API 崩溃** | `PluginCleanup` 遗漏 `httpServer.close()` 或 `terminateProcess`；前端无守卫用 `window`/`document` 或小写图标名 | 重载即报 `3460` 端口占用、孤儿进程泄漏或前端白屏 | `EVID-PCC-002` 实证 `PluginCleanup`、无 DOM `tsconfig` 与 PascalCase 图标约束 | **高**（宿主稳定性） | 03：`DisposableRegistry` 统一释放 HTTP Server（`closeAllConnections`）、托管 stdio 进程树与定时器；`tsconfig` `lib: ["ES2023"]` 编译期拦截 DOM 误用；04：重载端口/进程零残留测试 + `tsc --noEmit` + 真浏览器 E2E | 残余低，编译期与集成测试直接拦截（`led` / T0+M5） |
| `RISK-PCC-010` / `REQ-012/013`, `NFR-04`, `AC-017`..`019`, `IMP-002/007` | **上游凭据明文泄露至主配置/CLI 配置/日志/UI，或 `secrets.json` 权限放宽/损坏** | 日志打印 header/env、快照预览未脱敏、临时文件默认 `0644`、`chmod` 失败降级或损坏文件被空对象覆盖 | 上游 API Key/OAuth Token 泄露或用户凭据丢失 | `01-prd.md` `RULE-07`, `AC-018/019` + `EVID-PCC-006` 实证各 CLI 局部 Token 交付边界 | **高**（安全底线） | 03：写临时文件显式 `mode: 0o600`（目录 `0o700`）+ 写后 `stat` 校验；`chmod` 失败与坏 JSON 硬拒绝；全局 `Redactor` 脱敏所有 RPC/快照预览/日志；CLI 配置严禁写入上游凭据（按 §1.2 仅写局部 loopback 网关 Token 或 env 引用）；04：合成特征串全量泄露扫描 + 权限/坏文件注入 | 残余：不支持 `${ENV}` 的 CLI（如 AGY MCP）在接管配置中保存局部 loopback Token → 与上游凭据彻底隔离并支持一键轮换（`led` / T0） |
| `RISK-PCC-011` / `REQ-009`, `NFR-05`, `AC-012`, `IMP-004` | **Magpie 24 MCP 导入污染源目录、静默覆写自定义项或导入依赖 3425 的项未告警** | 误写 `~/.config/magpie/`；二次导入覆写自定义配置；未识别 `minimax` 指回 `3425` | 破坏并存 Magpie、丢失手调配置或退场后工具失效 | `EVID-PCC-001` 证实 12 HTTP MCP 含 `Authorization`、1 项 `minimax` 指回 `3425` | **中**（迁移可靠性） | 03：严格只读 `library.json`；敏感 `env`/`headers` 自动转入 `secrets.json` 存引用；同名默认跳过；指回 `3425` 项默认标记依赖 Magpie 并默认禁用/警示；04：源目录只读/SHA-256 + 跳过/覆盖双分支 + `minimax` 警示测试 | 残余低（`qa-codex-sol` / M2） |
| `RISK-PCC-012` / `REQ-010`, `AC-013/014`, `IMP-005` | **Skills 软链误删用户实体目录或竞态覆写** | 未先 `lstat` 区分或 `lstat` 后存在 TOCTOU 竞态强删目标路径；AGY 多技能目录冲突 | 丢失用户手工维护的本地 Skill 文件 | `EVID-PCC-001` 实测 Claude 32 实体目录、AGY 3 目录 + `skills.json` | **中**（本地文件安全） | 03：`lstat` 预检 + **直接原子排他 `fs.symlink`（遇 `EEXIST` 立即失败，绝不自动 `rm -rf` 实体目录/普通文件）**；冻结 AGY 主软链目录并只读展示其余路径冲突；04：实体目录+普通文件冲突保护测试 | 残余低（`led` / M3） |

## 6. Gate 2 与交接

- [x] 每个 REQ/AC（含全部 5 条 NFR）有 IMP 或有依据的无变更说明，直接修改与只回归调用方均已登记。
- [x] 所有相关服务/数据/MQ/配置/缓存/存量维度有结论或显式未知项，源码和索引版本可追溯。
- [x] 静态、实跑和未验证证据区分清楚；无索引命中未被当成零影响。
- [x] 阻碍方案正确性的未知项、未决契约已解决；非阻塞残余风险有责任人、处置与验收计划。
- [x] led 已核验技术证据及已授权范围内的取舍；涉及新增需求/公共契约决策按既有授权处理。
- [x] 03/04 收到 IMP/RISK 与验证缺口，未将尚未实现代码写成已实跑通过。

| 评审版本 / 01基线 | 作者 | 评审人/独立性 | led核验 | 日期 | 结论/问题/处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` / `01-prd.md v1.2` (`a13d58fd9f9ccacca427e7db7e04182af583391363bc171ed183eed2d7ae8eb2`) | `led` | `reviewer-codex-astra`（独立只读 CR，`/tmp/opencode/pcc-gate2-cr.md`） | `led` | `2026-12-01` | `ChangesRequested`：0 P0 / 4 P1（P1-1 5 CLI 原生 Bearer 字段实证、P1-2 Magpie 间接依赖退场扫描、P1-3 共享 MCP 池按 agent 授权边界、P1-4 NFR-01/02 性能影响与验证交接）；已补齐专项取证 `EVID-PCC-006` 并在 `v1.1` 逐项闭环 | `v1.0` SHA-256: `cce954fc5fee0dda4f1c3701c32fb9a8c234c93bca442a4805a348ed5e812d69`（已由 `v1.1` 替代） |
| `v1.1` / `01-prd.md v1.2` | `led` | `reviewer-codex-astra`（独立增量 CR，`/tmp/opencode/pcc-gate2-cr-r2.md`） | `led`（已核验 `pcc-research-cli-bearer.md` 与全部 4 项关闭证据） | `2026-12-01` | `Approved`：P1-1..P1-4 全部关闭，0 阻塞未知项，全部 SHA-256 匹配 | `v1.1` 审定正文 SHA-256: `7843e5980ac68e5322c0a25fdef96fa5b019583f0261c1a3551c33165af35812` |
