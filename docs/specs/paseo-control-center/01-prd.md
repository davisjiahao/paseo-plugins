# 01 · 产品需求文档：paseo-control-center（一站式多 CLI 控制中心插件）

> 先读 [使用与来源索引](README.md) 的落点、状态、ID 和门禁约定。本文回答业务“为什么、为谁、做到什么”，实现边界、协议细节和部署设计分别进入 [02-impact-analysis.md](02-impact-analysis.md) 与 `03-tech-spec.md`（待 Gate 3 产出后补链）。参考 S01（ISO/IEC/IEEE 29148:2018）公开需求工程范围作团队适配，不宣称为官方 PRD 模板或全面符合标准。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `PCC`（`paseo-control-center`，本地标准档 Spec，待 Gate 4 后通过 `to-tickets` 生成工单） |
| 文档视角 / 归属服务 | 单仓插件 / `pcc`（`paseo-control-center`，位于 `/Users/didi/paseo-plugins/paseo-control-center/`） |
| 文档 ID / 模板修订 | `DOC-PCC-01-PRD` / `v2.0` |
| 文档版本 / 内容指纹 | `v1.2` / `a13d58fd9f9ccacca427e7db7e04182af583391363bc171ed183eed2d7ae8eb2`（批准正文版本指纹） |
| 文档状态 | `Approved`（Gate 1 独立 CR + 独立 QA 已全部通过并签核） |
| 作者 / 责任人 | `led`（AGY 主控） |
| 贡献人 / 各服务设计人 | `led`（PRD/架构）；`qa-codex-sol`（已完成 `v1.0` 可测性评审，报告 `/tmp/opencode/pcc-gate1-qa.md`）；`fast-agy-hydrogen-medium`（Gate 2 只读取证） |
| 独立评审人 / led 核验人 | `reviewer-codex-astra`（`v1.0` `/tmp/opencode/pcc-gate1-cr.md`、`v1.1` `/tmp/opencode/pcc-gate1-cr-r2.md`、`v1.2` 定向复核 `APPROVED` `/tmp/opencode/pcc-gate1-cr-r3.md`） / `led` |
| 更新日期 / 来源核查日期 | `2026-12-01` / `2026-12-01` |
| 关联文档与精确版本 | [README](README.md)（v2.0）、[HANDOFF](HANDOFF.md)（已锁定）、[GLOSSARY](../../../paseo-control-center/GLOSSARY.md)（v1.1）、[ADR-001](adr/0001-embedded-ts-llm-gateway.md)、[ADR-002](adr/0002-embedded-ts-mcp-hub.md)、[ADR-003](adr/0003-t0-foundation-and-parallel-delivery.md)、[02](02-impact-analysis.md)（v1.0 InReview）；后续文档 `03-tech-spec.md` / `04-test-plan.md` 待对应 Gate 产出后补链 |
| 共享总纲 / 共享契约 | `N/A`：本项目为单仓 Paseo 插件，所有需求、设计、工单与证据均归属本仓库 `docs/specs/paseo-control-center/` 与 `paseo-control-center/` |
| 本服务切片 / 实际工作区 | `/Users/didi/paseo-plugins`（新建 `paseo-control-center/`，严禁触碰当前 `main` 上其他插件的既有未提交改动） |
| 适用 / 裁剪 | 全部章节适用；无跨租户/外部多组织概念，2.1 按本机开发者与本地受管目标角色裁剪 |
| Gate / 审批对应版本 | `Gate 1` / `Approved · v1.2 · 正文送审指纹 a13d58fd9f9ccacca427e7db7e04182af583391363bc171ed183eed2d7ae8eb2` |

### 0.1 来源、假设与待决问题

| 来源 ID | 来源链接/文件及版本 | 可核实的业务事实 / 置信依据 | 关联 REQ/AC | 假设或未确认项 | 适用/裁剪理由 | 责任人/解决条件 |
| --- | --- | --- | --- | --- | --- | --- |
| `SRC-01` | [HANDOFF.md](HANDOFF.md)（2026-12-01） | 用户已完成三轮 `grill-with-docs` 边界拍板（Q1–Q11 + 收口 1–2）：单一侧边栏 4 Tab 形态、5 CLI + Paseo 受管范围、纯 TS 内嵌 LLM Gateway 与 MCP Hub、Skills/Hooks 双层边界、`127.0.0.1:3460` 安全共存、`secrets.json` `0600` 凭据策略、T0→M1–M4 并行交付 | 全部功能 `REQ-PCC-pcc-001`..`014` 及 `NFR-03`..`05` | 无阻塞业务待决（已锁定，严禁重问用户） | 作为本期 PRD 权威业务输入 | `led`（已锁定） |
| `SRC-02` | 本机环境核查（载于 `HANDOFF.md` §2，2026-12-01） | macOS arm64，Paseo `0.18.1`（已装 26 插件）；`/Users/didi/.local/bin/magpie` 监听 `3425` 托管 24 MCP（7 活跃经 `/mcp/magpie/hub/<agent>` 注入 5 CLI）及跨协议路由；存在 `~/.paseo/config.json`、`~/.codex/config.toml`、`~/.claude/settings.json`、`~/.claude.json`、`~/.gemini/config`、`~/.gemini/settings.json`、`~/.agents/skills`、`~/.pi/agent`、`~/.config/magpie/` | `REQ-PCC-pcc-002`, `003`, `008`, `009`, `010`, `011`, `012`, `014` | 各 CLI 配置文件精确字段结构、原生 Bearer 注入能力（环境变量引用 vs 配置字段）、`herdr` 归属标识与混存格式保留能力、AGY ~20KB 宿主精确累计口径待 Gate 2 只读取证 | 业务目标与范围不受实现字段细节阻塞；实现前于 Gate 2 核实 | `fast-agy-hydrogen-medium`（Gate 2 完成） |
| `SRC-03` | 开源参考范围（`yetone/magpie` MIT 与 `cheaper-inference/OmniRoute` MIT） | 两项目均为 MIT 协议，分别覆盖 OpenAI/Anthropic/Gemini 协议转换、多账号 OAuth 与本地 MCP Hub 能力 | `REQ-PCC-pcc-004`, `005`, `006`, `007`, `008` | 具体可移植模块边界、流式事件字段映射与三家 OAuth 回调参数待 Gate 2 取证并在 `03-tech-spec.md` 冻结 | 仅借鉴协议转换/OAuth/MCP 核心边界，不引入外部二进制或非必要功能 | `fast-agy-hydrogen-medium`（Gate 2 完成） |
| `SRC-04` | 工程基准与 Gate 1 评审收敛（`/tmp/opencode/pcc-gate1-cr.md`、`/tmp/opencode/pcc-gate1-qa.md`，2026-12-01） | 明确 `NFR-01`（本地网关附加延迟 `<= 40 ms`）与 `NFR-02`（24 上游 `tools/list` `<= 100 ms`、`Meta-Tool Mode` `<= 6144 B`）为工程内测基准，不构成外部未确认 SLA，并与 AC 使用同一判据 | `REQ-PCC-pcc-NFR-01`, `NFR-02`, `AC-PCC-pcc-005`, `009`, `011` | 真实宿主机负载差异下的基准基线由 `04-test-plan.md` 固化测量方法 | 避免“高性能/精简”等不可判表述，同时保持 REQ 与 AC 单一判据一致 | `led` / `qa-codex-sol`（03/04 固化） |

## 1. 业务问题、目标与范围

### 1.1 现状与目标

- **当前行为**：开发者本机同时使用 5 个 AI 编码 CLI（`Antigravity`、`Codex`、`Claude Code`、`Pi`、`OpenCode`）与 `Paseo`（`0.18.1`）。当前依赖外部独立二进制 `Magpie`（`127.0.0.1:3425`）托管 24 个 MCP（7 个活跃注入 5 CLI）并代理跨协议模型路由，同时手动分散维护 `~/.paseo/config.json`、`~/.codex/config.toml`、`~/.claude/settings.json`、`~/.claude.json`、`~/.gemini/*`、`~/.pi/agent`、`~/.agents/skills/` 软链及本地 hooks。
- **业务问题**：
  1. **控制面割裂与外部依赖重**：模型路由、多账号、MCP、Skills、Hooks 分散在 Magpie 与 6 处本地配置文件中，缺少 Paseo 原生统一可视化入口；额外维护外部二进制进程增加启停、升级与排障成本。
  2. **配置接管风险高**：手工编辑多个 CLI 配置文件容易写坏格式或遗漏备份，一旦出错难以一键恢复原状。
  3. **AGY MCP 预算瓶颈**：Antigravity 对动态注入的 Eager MCP 存在约 `20KB` 累计体积上限，直接全量透传过多 MCP 工具会静默挤出关键编排工具（如 `create_agent`）。
  4. **凭据与 Hooks 安全隐患**：上游 API Key / OAuth Token 散落在多个明文配置文件中；本地 hooks 与 `herdr` 等外部工具管理的 hook 混杂，人工编辑极易误改受保护配置。
- **期望结果**：通过单一 Paseo 插件 `paseo-control-center` 提供零外部二进制、原生内置的一站式控制中心（`Providers` / `MCP` / `Skills` / `Hooks`），与现有 Magpie（`3425`）在独立端口（默认 `127.0.0.1:3460`，可配置）安全并行共存，支持按单个受管目标显式接管、写前自动快照与一键回滚，并可一键只读导入 Magpie 现有 24 MCP，最终实现安全平滑替代 Magpie。

| 目标 ID | 成功指标与计算口径 | 当前基线 / 来源 | 目标值与单位 | 观察窗口与样本条件 | 关联 REQ/AC / 责任人 |
| --- | --- | --- | --- | --- | --- |
| `OBJ-01` | 受管目标覆盖率与零静默覆写率（未触发显式接管或保存动作时，6 个受管目标配置文件集合无新增/删除/内容变更） | 0 统一管理（`SRC-02`） | 覆盖全部 5 CLI + Paseo `config.json`（6/6）；未显式操作时目标文件写入次数 = `0` | 安装启用插件并浏览全部 Tab 过程 | `REQ-PCC-pcc-002`, `003` / `AC-PCC-pcc-002`, `003` (`led`) |
| `OBJ-02` | 接管回滚字节保真度（一键还原后目标文件集合存在性与字节 SHA-256 与改前 `Takeover Snapshot` 一致率） | 无自动化快照（`SRC-01`） | `100%`（含本次新建文件的反向删除与既有文件字节级还原） | 6 个受管目标接管 → 还原闭环验证 | `REQ-PCC-pcc-003` / `AC-PCC-pcc-003`, `004` (`led`) |
| `OBJ-03` | Magpie 24 MCP 只读导入完整率与零污染率 | Magpie 托管 24 MCP（`SRC-02`） | 24/24 逐条分类呈现（可导入/冲突/不兼容）；源 `~/.config/magpie/` 文件清单与 SHA-256 变更数 = `0` | 基于隔离 Magpie 24-MCP fixture 执行导入与重入 | `REQ-PCC-pcc-009` / `AC-PCC-pcc-012` (`led`) |
| `OBJ-04` | AGY 精简元工具模式预算控制（`Meta-Tool Mode` 下 `/mcp/agy` 返回的紧凑序列化 `tools` 数组 UTF-8 字节数与工具数；候选工程基准，见 `SRC-04`） | 透明全量暴露易超 ~20KB 挤出编排工具（`SRC-01`） | 工具数 `<= 5` 且 `tools` 数组紧凑 JSON UTF-8 字节数 `<= 6144 B`（`6 KiB`）；透明模式 `> 16384 B`（`16 KiB`）触发告警 | 挂载 `24` 个就绪上游 MCP fixture 场景 | `REQ-PCC-pcc-008` / `AC-PCC-pcc-011` (`led`) |
| `OBJ-05` | 安全隔离合规率（仅 `127.0.0.1` 绑定、未鉴权拦截、`secrets.json` `0600` 权限、Control Center 自有输出/日志/UI 上游凭据明文泄露、`herdr` 保护组误改） | 凭据散落、无统一保护（`SRC-01`） | loopback = `100%`；未鉴权拒绝 = `100%`；`0600` = `100%`；上游凭据明文泄露 = `0`；`herdr` 误改 = `0` | 自动化安全测试 + E2E 核验 | `REQ-PCC-pcc-011`, `012`, `013` / `AC-PCC-pcc-015`..`019` (`led`) |

### 1.2 范围与明确不做

| 范围项 | 本期包含 | 本期不包含（明确不做） | 对外可见变化 / 兼容约束 | 关联 REQ / 决策来源 |
| --- | --- | --- | --- | --- |
| 插件形态与导航 | 单一插件 `paseo-control-center`；单一侧边栏入口 + 4 Tab（`Providers`、`MCP`、`Skills`、`Hooks`）；Settings 仅放监听端口、快照备份保留与同步策略 | 不拆分为多个独立插件；不在 Settings 堆砌业务配置；不做 Token 费用账单统计（已有 `token-ledger`） | 需兼容 Paseo `>= 0.17.5`（当前本机基线 `0.18.1`）Desktop 与 Web 视图 | `REQ-PCC-pcc-001` / `SRC-01(Q1)` |
| 受管 CLI 与接管安全 | `Antigravity`、`Codex`、`Claude Code`、`Pi`、`OpenCode` + `Paseo config.json`（共 6 个受管目标），经 `ClientAdapter` 扩展；只读状态探测、单目标显式接管、写前自动 `Takeover Snapshot` 与一键还原 | 不做安装即静默改写任何配置文件；不做跨主机/远端机器文件接管；不强行停止或卸载本机 Magpie | 未接管目标继续按原配置（含 Magpie `3425`）运行，零破坏 | `REQ-PCC-pcc-002`, `003`, `014` / `SRC-01(Q2, 收口1)` |
| Providers & LLM Gateway | 纯 TS 内嵌精简 LLM 网关（零外部二进制，随 Plugin Server 启停）；OpenAI（Chat Completions + Responses API）/ Anthropic Messages / Gemini 双向流式与非流式基础转换；路由组 Failover 与冷却；全协议 API Key/中转多号池 + 一期 **Codex / Claude / Antigravity** OAuth 多账号登录、自动刷新与限流切号 | 不内嵌外部 Go/Rust 二进制；一期不做其他厂商 OAuth（其余走 API Key/中转）；不做公网/局域网暴露；不做计费/配额账单系统 | 默认监听 `127.0.0.1:3460`（可改端口，错开 Magpie `3425`）+ Bearer Token | `REQ-PCC-pcc-004`, `005`, `006`, `012` / `SRC-01(Q3, Q6, Q7, Q8)` |
| MCP Hub | V1 纯 TS 内嵌本地 HTTP MCP Hub（`/mcp/<agent>`，与网关共用同一本地监听端口）；托管 stdio / Streamable HTTP / SSE 保活与故障隔离；透明聚合与精简元工具双模式；只读一键导入 `~/.config/magpie/` 现有 24 MCP | 不做独立外部 MCP 代理二进制；不向 `~/.config/magpie/` 写回或删除任何数据；不做远程 MCP 市场安装器 | 导入与接管完全解耦：先导入并在 Control Center 验活，再逐目标显式切换 | `REQ-PCC-pcc-007`, `008`, `009` / `SRC-01(Q4, Q9)` |
| Skills | 以 `~/.agents/skills/` 为权威源，管理 5-CLI 软链启停、断链/漂移/实体路径冲突检测，以及 `SKILL.md` 在线查看与编辑 | 不做远程 Skills 市场搜索下载/升级（由 `d-skills`/`npx skills` 负责）；发现目标路径为非软链实体目录或普通文件时绝不静默删除覆盖 | 保留权威目录 `~/.agents/skills/` 为唯一源，仅管理 CLI 目录内软链与用户确认的 `SKILL.md` 改动 | `REQ-PCC-pcc-010` / `SRC-01(Q5, Q10)` |
| Hooks | 双层管理：① 5 CLI 本地 hooks（含 AGY `personal-core/hooks.json` 及 Claude/Codex/OpenCode/Pi），展示来源归属且对 `herdr` 及未知外部组强制只读锁（一期不提供解锁写改），编辑非受保护用户组前强制生成 `Takeover Snapshot`；② Paseo 生命周期规则启停与执行日志查看 | 一期不提供对 `herdr` 或未知外部组的解锁编辑；不替代 `herdr` 自身 CLI；不编辑仓库内其他插件文件 | 外部托管组严格只读保护，混存文件中修改用户组时保持受保护组完整不变 | `REQ-PCC-pcc-011` / `SRC-01(Q5, Q10)` |
| 凭据与安全 | Control Center 管理的全部上游 API Key、OAuth Token、MCP 敏感 env/header 与本机网关 Bearer Token 统一存于 `~/.paseo/control-center/secrets.json`（目录 `0700`、文件 `0600` 权限隔离，本期不引入静态口令加密）；前端与日志脱敏；仅 `127.0.0.1` loopback + Bearer Token；端口冲突 fail-fast | 不使用 macOS Keychain 存主凭据（防后台弹窗阻塞）；不监听 `0.0.0.0` 或非 loopback IP；不静默切换随机端口；不篡改用户未接管的原 CLI 或只读 Magpie 文件 | 严禁把上游 API Key / OAuth Token / MCP 敏感值明文写入主配置、接管后的 CLI 配置、前端响应或日志；快照目录同受 `0700`/`0600` 保护且预览脱敏 | `REQ-PCC-pcc-012`, `013` / `SRC-01(收口1, 收口2)` |
| 仓库隔离 | 仅在 `paseo-control-center/` 与 `docs/specs/paseo-control-center/` 下新增与维护 | 严禁修改 `/Users/didi/paseo-plugins` 当前 `main` 上其他插件的既有未提交改动 | 相对开工前基线快照，其他插件新增 diff = `0` | `SRC-01`, 用户硬约束 |

涉及端与服务归属：`paseo-control-center` 单一插件内部包含 **Paseo Plugin Client UI（React Native / TSX，通过 `@getpaseo/plugin` RPC 与 Subscription 通信）** 与 **Paseo Plugin Server（Node/TS 后端 + 内嵌 `127.0.0.1:<port>` 本地数据面 HTTP 服务承载 LLM Gateway 与 MCP Hub）**；无外部独立微服务或数据库。

## 2. 用户、角色、权限与术语

### 2.1 角色及权限边界

| 角色 / 范围 | 允许入口与操作 | 资源可见范围 | 条件与禁止操作 | 失效/越权后的业务行为 | AC |
| --- | --- | --- | --- | --- | --- |
| 本机开发者（Paseo Desktop/Web 用户） | 通过 Paseo Plugin RPC 访问 Control Center 侧边栏 4 Tab 与 Settings：查看体检状态、增删改查上游账号/路由组/MCP/Skills/Hooks、执行单目标显式接管与快照还原、触发 Magpie 只读导入 | 本机 6 个受管目标配置状态、Control Center 自有配置、脱敏后的凭据元信息（掩码/健康态/过期时间）与脱敏快照预览 | 禁止编辑/删除任何 `Protected Hook Group`（`herdr` 及未知外部组，一期无解锁入口）；禁止通过前端或管理 RPC 读取已保存凭据完整明文；禁止隐式覆写非软链实体 Skill 目录/文件 | 前端禁用且后端管理 RPC 明确拒绝并返回中文原因提示；受保护文件保持字节不变；不产生部分写入 | `AC-PCC-pcc-003`, `014`, `015`, `018` |
| 本地受管目标客户端（5 CLI & Paseo Daemon） | 仅通过本机 `127.0.0.1:<port>` 数据面 HTTP 端口访问 LLM Gateway 路由与已注册的 `/mcp/<agent>` 端点 | 仅限全局或已配置的本地路由组及对应 `<agent>` 端点分配的工具集合（管理面仅走 Paseo Plugin RPC，不暴露在本地 HTTP 端口） | 必须来自本机 loopback 并携带有效本机网关 Bearer Token（一期为统一本机网关数据面凭据，支持 Settings 轮换并同步接管配置）；禁止访问未注册 `/mcp/<unknown>` 端点或通过数据面 HTTP 触发任何管理操作 | 无 Token、错误 Token 或访问未注册路径/管理路径一律明确拒绝（401/404），不返回任何工具清单、路由表或上游凭据，记录脱敏安全日志 | `AC-PCC-pcc-017` |
| 外部并存工具（Magpie / `herdr`） | 不直接调用 Control Center；仅被 Control Center 作为只读导入来源（Magpie）或只读保护对象（`herdr`）识别 | N/A（被动识别对象） | Control Center 严禁修改/删除 `~/.config/magpie/` 任何文件；严禁强杀或卸载 Magpie 进程；严禁修改 `herdr` hook 组 | 若检测到外部进程占用配置端口（默认 `3460`），Control Center 启动 fail-fast 报错提示，不杀外部进程 | `AC-PCC-pcc-012`, `015`, `016`, `020` |

### 2.2 统一业务语言

权威词表见 [GLOSSARY.md](../../../paseo-control-center/GLOSSARY.md)（v1.1）。下表汇总本 PRD 引用的核心术语：

| 中文术语 | 统一标识 | 定义 / 取值域 / 语义边界 | 权威业务归属 | 既有词表与版本 / 差异 |
| --- | --- | --- | --- | --- |
| 受管 CLI | `Managed CLI` | 本机纳入控制面管理的 6 个受管目标：`antigravity`、`codex`、`claude`、`pi`、`opencode`、`paseo` | Core / Takeover | `GLOSSARY.md` v1.1，无冲突 |
| 客户端适配器 | `Client Adapter` | 封装单个 `Managed CLI` 原生配置读、校验、快照、写与还原边界的适配模块 | Core / Takeover | `GLOSSARY.md` v1.1，无冲突 |
| 接管快照 | `Takeover Snapshot` | 写入任一 `Managed CLI` 配置（含接管 Providers/MCP 或修改 CLI 本地 hooks）前自动生成的不可变时间戳备份，记录原文件存在性与字节内容，用于一键字节级还原 | Core / Takeover | `GLOSSARY.md` v1.1，无冲突 |
| 凭据保险库 | `Credential Vault` | Control Center 独占的本地权限隔离凭据存储（`~/.paseo/control-center/secrets.json`，目录 `0700`、文件 `0600`），保存上游 API Key、OAuth Token、MCP 敏感值与本地网关 Bearer Token | Core / Security | `GLOSSARY.md` v1.1，无冲突 |
| 上游账号 | `Upstream Account` | 单个具凭据的模型供应身份（API Key/中转或 OAuth 会话），独立追踪健康、限流冷却与鉴权状态 | Providers | `GLOSSARY.md` v1.1，无冲突 |
| 路由组 | `Routing Group` | 将客户端模型别名映射至一组有序 `Upstream Account` 的逻辑池，支持故障转移与限流切号 | Providers | `GLOSSARY.md` v1.1，无冲突 |
| 协议桥接 | `Protocol Bridge` | 在 OpenAI（Chat Completions 与 Responses API）、Anthropic Messages、Gemini 三族协议之间进行双向流式与非流式基础转换的进程内模块 | Providers | `GLOSSARY.md` v1.1，无冲突 |
| MCP Hub 端点 | `MCP Hub Endpoint` | 本地 `/mcp/<agent>` HTTP 接入点，为特定受管代理暴露已分配的上游 MCP 工具集合 | MCP Hub | `GLOSSARY.md` v1.1，无冲突 |
| 透明聚合模式 | `Transparent Proxy Mode` | 将已启用上游 MCP 的全部工具直接透传注册到 `MCP Hub Endpoint` 的暴露模式 | MCP Hub | `GLOSSARY.md` v1.1，无冲突 |
| 精简元工具模式 | `Meta-Tool Mode` | 将上游海量工具收敛为固定少量元工具（发现/查看 Schema/调用）以保护 AGY 约 `20KB` Eager 预算的暴露模式 | MCP Hub | `GLOSSARY.md` v1.1，无冲突 |
| 技能软链 | `Skill Link` | 位于各 `Managed CLI` 技能目录中、指向权威源 `~/.agents/skills/<skill>` 的符号链接 | Skills | `GLOSSARY.md` v1.1，无冲突 |
| 受管钩子 | `Managed Hook` | 跨双层管理的事件钩子：第 1 层为 5 CLI 本地 hook，第 2 层为 Paseo 生命周期 hook 规则 | Hooks | `GLOSSARY.md` v1.1，无冲突 |
| 受保护钩子组 | `Protected Hook Group` | 由外部工具（如 `herdr`）管理或来源无法验证的本地 hook 组，标记归属并只读锁定防误改 | Hooks | `GLOSSARY.md` v1.1，无冲突 |

## 3. 业务旅程与可观察状态

下图表达开发者在 Paseo 内通过 `paseo-control-center` 完成体检、配置、单目标显式接管、日常运维及安全回滚的业务协作（不含底层协议细节）：

```mermaid
flowchart LR
    Dev["发起角色：本机开发者"] --> Scan["只读体检：扫描 5 CLI、Paseo 与 Magpie 现状"]
    Scan --> Prep["配置准备：导入 Magpie 24 MCP / 配置路由组与账号 / 维护 Skills 与 Hooks"]
    Prep --> Decide{"显式选择单个 Managed CLI 发起接管？"}
    Decide -->|暂不接管| Coexist["保持现状：与 Magpie 3425 零干扰并存"]
    Decide -->|确认接管| Snap["自动生成 Takeover Snapshot（记录存在性与字节）"]
    Snap --> Check{"前置校验通过（本地服务就绪、目标配置可解析、无保护冲突）？"}
    Check -->|不满足| Reject["明确拒绝并展示原因，原文件零改动"]
    Check -->|满足| Apply["原子写入目标配置指向 Control Center 当前端口"]
    Apply --> Verify["目标通过 Control Center 正常路由 LLM 与调用 MCP"]
    Verify --> Rollback{"需回退或异常恢复？"}
    Rollback -->|是| Restore["一键从 Takeover Snapshot 字节级还原原状态"]
    Rollback -->|否| Retire["全部 6 目标迁移并通过当前端口连通自检后，按退场清单手动停用 Magpie"]
```

| 旅程步骤 | 角色 / 触发条件 | 输入与可见内容 | 系统业务动作 / 用户反馈 | 中断、重入或撤销规则 | REQ/AC |
| --- | --- | --- | --- | --- | --- |
| 1. 首次进入与只读体检 | 开发者打开 Control Center 侧边栏 | 展示 4 Tab 及 6 个目标的当前接管状态、当前监听端口健康态、Magpie `3425` 并存提示 | 只读扫描本机 6 个目标配置文件，标明每个目标状态（`Missing` / `Unmanaged` / `Magpie-Managed` / `TakenOver` / `Drifted` / `ParseError`）；绝不修改或新建任何文件 | 刷新页面可重复只读扫描，零写副作用 | `REQ-PCC-pcc-001`, `002` / `AC-PCC-pcc-001`, `002` |
| 2. Providers 配置与账号录入 | 开发者在 `Providers` Tab 新增全协议 API Key/中转账号或发起 Codex/Claude/AGY OAuth 授权，并编排 `Routing Group` | 供应商协议、Base URL、API Key（或 OAuth 授权完成）、模型别名与 Failover 顺序 | 上游凭据存入 `Credential Vault`（`0600`），UI 仅回显脱敏掩码与健康态；支持单账号连通测试与启停 | OAuth 中途取消/超时或迟到重复回调不覆盖已有有效账号，支持安全重试；表单校验失败保留非敏感字段输入 | `REQ-PCC-pcc-004`, `005`, `006`, `013` / `AC-PCC-pcc-005`..`008`, `018` |
| 3. MCP 导入与双模式配置 | 开发者在 `MCP` Tab 点击“从 Magpie 导入”或手动新增上游 MCP，并为各 `<agent>` 端点选定暴露模式 | `~/.config/magpie/` 扫描预览清单、同名处理选择（默认跳过或显式覆盖）、各端点模式 | 只读解析 Magpie 24 MCP 并逐条列出可导入/同名冲突/不兼容原因；确认后仅写入 Control Center 自有配置与 `secrets.json`；拉起/保活启用中的上游 MCP 并展示工具数与 UTF-8 字节预算 | 取消预览零写入；重复导入默认跳过已有同名项保留用户自定义值，仅用户显式选择覆盖才更新；源 `~/.config/magpie/` 始终零变动 | `REQ-PCC-pcc-007`, `008`, `009` / `AC-PCC-pcc-009`..`012` |
| 4. Skills 与 Hooks 日常治理 | 开发者在 `Skills` 或 `Hooks` Tab 启停软链、编辑 `SKILL.md`、查看/编辑非受保护 CLI Hook 或 Paseo 生命周期规则 | 目标 Skill/CLI 勾选状态、`SKILL.md` 文本、Hook 启停/编辑内容 | Skills 在各 CLI 技能目录创建/移除指向 `~/.agents/skills/` 的软链并拦截实体目录/文件冲突；Hooks 按来源分组，`herdr` 与未知外部组强制只读锁定，编辑用户组前先自动生成 `Takeover Snapshot`；Paseo 生命周期规则生效并记录脱敏日志 | 编辑失败保留非敏感输入并提示错误；受保护 Hook 经 UI 与后端 RPC 均拒绝写操作且原文件零变动 | `REQ-PCC-pcc-010`, `011` / `AC-PCC-pcc-013`..`015` |
| 5. 单目标显式接管 | 开发者对指定目标点击“接管”并确认变更预览（脱敏 Diff） | 选择单个目标、接管维度（Providers / MCP）、预览将改动或新建的文件路径与脱敏 Diff | 先创建不可变 `Takeover Snapshot`（记录文件存在性与原字节）并算 SHA-256，再原子写入并读回校验；失败则自动回滚至操作前状态 | 取消预览零写入；同目标并发接管串行或拒绝后一请求；通信超时转 `Unknown` 需刷新探测确认后再重试 | `REQ-PCC-pcc-003`, `012` / `AC-PCC-pcc-003`, `004` |
| 6. 快照还原与 Magpie 退场 | 开发者点击“还原快照”或查看“Magpie 退场清单” | 选择历史 `Takeover Snapshot` 并确认还原 | 校验快照完整性与 SHA-256 后字节级恢复目标文件（含删除接管时新建的文件）；退场清单覆盖全部 6 目标 × Providers/MCP 维度并绑定当前端口连通自检 | 损坏快照拒绝覆盖当前文件；还原失败保留还原前状态并提示处置；退场仅给人工指引，绝不自动杀进程或删 Magpie 数据 | `REQ-PCC-pcc-003`, `014` / `AC-PCC-pcc-004`, `020` |

### 3.1 有 UI 时的交互状态

适用性：适用（`paseo-control-center` 提供 Paseo Desktop/Web 侧边栏主界面与 Settings 面板）。核心交互表单支持键盘聚焦提交、校验错误定位及校验失败后保留非敏感字段输入（敏感输入框关闭后不明文回填），并严格区分“明确拒绝”与“结果待确认”。

```mermaid
stateDiagram-v2
    state "就绪（只读展示）" as Ready
    state "校验与预览变更" as Previewing
    state "执行中（写配置/授权/导入）" as Pending
    state "已生效" as Done
    state "明确拒绝（需修正）" as Rejected
    state "结果待确认（超时/中断）" as Unknown
    [*] --> Ready
    Ready --> Previewing: 发起接管/还原/导入
    Previewing --> Ready: 用户取消
    Previewing --> Pending: 用户确认提交
    Ready --> Pending: 保存配置/启停开关
    Pending --> Done: 操作确认完成并刷新状态
    Pending --> Rejected: 前置校验或安全规则拒绝
    Pending --> Unknown: 通信中断或等待超时
    Rejected --> Ready: 展示原因并保留非敏感输入供修正
    Unknown --> Done: 重新探测确认已提交生效
    Unknown --> Ready: 重新探测确认未生效或已回滚，可安全重试
    Done --> Ready: 继续其他操作
```

### 3.2 有业务生命周期时的状态图

适用性：适用。本期存在两类核心业务对象生命周期：`Managed CLI` 接管状态与 `Upstream Account` 健康/切号状态。

#### 3.2.1 `Managed CLI` 接管生命周期

```mermaid
stateDiagram-v2
    state "未发现配置（Missing）" as Missing
    state "配置解析失败（ParseError）" as ParseError
    state "未接管（含原直连或 Magpie 托管）" as Unmanaged
    state "已接管（指向 Control Center 当前端口）" as TakenOver
    state "配置漂移（外部手工改动或端口变更未同步）" as Drifted
    [*] --> Missing: 扫描未发现配置
    [*] --> ParseError: 扫描发现语法损坏配置
    [*] --> Unmanaged: 扫描发现原生或 Magpie 合法配置
    Missing --> TakenOver: 显式确认新建并接管（快照记 existed=false）
    Unmanaged --> TakenOver: 显式接管（先自动生成 Takeover Snapshot）
    TakenOver --> Unmanaged: 一键还原 Takeover Snapshot（原存在）
    TakenOver --> Missing: 一键还原 Takeover Snapshot（原 existed=false）
    TakenOver --> Drifted: 外部手工改写目标文件或 Settings 修改监听端口未同步
    Drifted --> TakenOver: 用户预览 Diff 后确认重新接管（新快照）
    Drifted --> Unmanaged: 用户选择还原历史 Takeover Snapshot
    ParseError --> Unmanaged: 用户外部修复配置语法后重新扫描
```

#### 3.2.2 `Upstream Account` 健康与 Failover 生命周期

```mermaid
stateDiagram-v2
    state "活跃可用（Active）" as Active
    state "故障冷却中（Cooldown）" as Cooldown
    state "鉴权失效（AuthExpired）" as AuthExpired
    state "已手动禁用（Disabled）" as Disabled
    [*] --> Active: 录入并校验通过
    Active --> Cooldown: 触发上游 429 限流、5xx 或连接失败，自动切号
    Cooldown --> Active: 冷却窗口到期或手动清除冷却
    Active --> AuthExpired: 上游返回 401 或 OAuth Token 刷新失败，自动切号
    AuthExpired --> Active: 用户更新 Key 或重新完成 OAuth 授权
    Active --> Disabled: 用户手动禁用
    Cooldown --> Disabled: 用户手动禁用
    AuthExpired --> Disabled: 用户手动禁用
    Disabled --> Active: 用户重新启用且凭据有效
```

| 当前状态 → 目标状态 | 允许角色/条件 | 禁止迁移 | 并发冲突/重复操作的业务结果 | 可逆性与人工处置 | AC |
| --- | --- | --- | --- | --- | --- |
| `Unmanaged` / `Missing` → `TakenOver` | 开发者预览并显式确认，`Takeover Snapshot` 落盘成功，且本地服务就绪；`ParseError` 禁止接管 | 禁止无快照直接写入；禁止强行覆写语法损坏配置 | 同目标并发接管串行化或拒绝后一请求；进程重启后检测到未提交半态时进入待核/恢复提示 | 100% 可逆，一键还原（原不存在则删除新建文件） | `AC-PCC-pcc-003`, `004` |
| `TakenOver` / `Drifted` → `Unmanaged` / `Missing` | 开发者选定完整有效快照（文件齐全且 SHA-256 校验通过）并确认还原 | 禁止用缺失或哈希损坏快照覆盖当前配置 | 重复还原已恢复状态返回幂等提示；还原途中失败保持还原前状态并标明失败 | 可随时重新发起显式接管 | `AC-PCC-pcc-004` |
| `Active` → `Cooldown` / `AuthExpired` | 命中上游 `429`、`5xx`、连接失败进入 `Cooldown`；命中 `401` 或 OAuth 刷新失败进入 `AuthExpired` | 禁止因客户端 `400` 业务参数错触发冷却或失效；禁止在途旧请求完成后复活已被禁用或替换的账号 | 并发 `429` 合并冷却截止时间且**不得缩短**既有冷却；冷却期间新请求跳过该账号，到期后自动恢复候选 | 冷却到期自动恢复或手动清除；`AuthExpired` 需更新 Key 或重授 OAuth | `AC-PCC-pcc-006`, `008` |

## 4. 功能需求与业务规则

### 4.1 需求条目

| REQ ID | 用户/调用方与业务场景 | 必须满足的业务行为 | 优先级及依据 | 约束 / 依赖 / 不做事项 | 来源 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-PCC-pcc-001` | 本机开发者在 Paseo 内打开控制中心 | 提供单一侧边栏入口 `paseo-control-center`，主区域仅包含 4 个顶级 Tab：`Providers`、`MCP`、`Skills`、`Hooks`；插件 Settings 仅包含监听端口、快照备份保留策略与同步策略 | P0（核心形态） | 不拆多插件；不把业务配置塞入 Settings；不增第 5 个顶级业务 Tab | `SRC-01(Q1)` | `AC-PCC-pcc-001` |
| `REQ-PCC-pcc-002` | 本机开发者进入控制中心查看本机 CLI 现状 | 通过可扩展的 `ClientAdapter` 覆盖 6 个受管目标（`Antigravity`、`Codex`、`Claude Code`、`Pi`、`OpenCode`、`Paseo config.json`），只读探测并展示每个目标的状态（`Missing` / `Unmanaged` / `Magpie-Managed` / `TakenOver` / `Drifted` / `ParseError`） | P0（安全前提） | 启动与探测阶段 100% 只读，严禁静默修改或新建任何目标配置文件 | `SRC-01(Q2, 收口1)`, `SRC-02` | `AC-PCC-pcc-002` |
| `REQ-PCC-pcc-003` | 开发者决定将某个目标切换至 Control Center 或恢复原状 | 支持按单个受管目标发起显式接管（预览文件路径与脱敏 Diff，按所选维度写入当前监听端口）；每次写入前强制生成带时间戳、存在性标记与 SHA-256 的 `Takeover Snapshot`；多文件写入失败自动回滚至操作前状态；支持按快照一键字节级还原 | P0（安全底线） | 严禁批量静默接管；快照失败则中止写入；坏快照拒绝覆写；自动回滚失败时展示快照定位与人工处置状态（绝不显示成功） | `SRC-01(收口1)` | `AC-PCC-pcc-003`, `004` |
| `REQ-PCC-pcc-004` | 已接管目标经本地网关发起跨协议 LLM 请求 | 内嵌纯 TS 精简 LLM 网关（零外部二进制，随 Plugin Server 启停），在 OpenAI（Chat Completions + Responses API）、Anthropic Messages、Gemini 三族协议间实现双向流式与非流式基础转换（覆盖 4.2 枚举的有向协议矩阵，支持文本、流式工具调用参数还原、usage 与结构化错误映射；思维链内容仅在双侧支持且允许披露时透传，否则安全降级） | P0（核心替代 Magpie） | 仅做核心协议桥接，不引入外部二进制，不构建计费平台 | `SRC-01(Q3, Q7)`, `ADR-001` | `AC-PCC-pcc-005` |
| `REQ-PCC-pcc-005` | 开发者为不同模型别名配置多上游容灾与切号 | 支持创建/编辑/删除 `Routing Group`（组名唯一），配置客户端模型别名到多个 `Upstream Account`（及目标上游模型）的有序映射；请求遇上游 429/5xx/连接失败自动入冷却并切换下一可用账号，遇 401/刷新失败标 `AuthExpired` 并切号；在客户端收到不可撤回语义输出（首个文本或工具调用片段）后中断时不得静默重放或伪造正常终止 | P0（核心路由） | 客户端 400 参数错直接返回不触发冷却；全部账号不可用返回明确分类汇总错误；流式已吐出语义块后中断只返回协议内可辨识失败 | `SRC-01(Q3, Q6, Q7)` | `AC-PCC-pcc-006` |
| `REQ-PCC-pcc-006` | 开发者在 `Providers` Tab 管理多协议 API Key 与 OAuth 多账号 | 支持录入覆盖全部受支持协议族（OpenAI Chat/Responses、Anthropic、Gemini）的 API Key / 自定义 Base URL 中转多账号；一期支持 **Codex、Claude、Antigravity** 三类 OAuth 账号本地授权、多号并存、临期自动刷新与 429/刷新失败自动切号，并支持单账号连通测试与手动启停 | P0（核心账号池） | 一期仅上述 3 家 OAuth；其余厂商走 API Key/中转模式；所有上游凭据仅落 `Credential Vault` | `SRC-01(Q6, Q8)` | `AC-PCC-pcc-007`, `008` |
| `REQ-PCC-pcc-007` | 受管目标经本地 HTTP 端点统一访问上游 MCP 服务 | V1 内嵌纯 TS 本地 HTTP MCP Hub（基于 `@modelcontextprotocol/sdk`），与 LLM 网关共用同一本地监听端口，按 `/mcp/<agent>` 提供端点；统一托管上游 stdio / Streamable HTTP / SSE MCP Server 启停、连接保活、健康探测、手动重启与单上游故障隔离 | P0（核心替代 Magpie） | 零外部二进制；单上游崩溃或超时不得拖垮 Hub 或影响其他健康 MCP | `SRC-01(Q4, Q9)`, `ADR-002` | `AC-PCC-pcc-009`, `010` |
| `REQ-PCC-pcc-008` | 开发者为 Antigravity 及其他 CLI 配置 MCP 工具暴露策略 | 每个 `/mcp/<agent>` 端点独立支持两种模式即时切换（下一次 `tools/list` 生效）：① `Transparent Proxy Mode`（支持按 Server/Tool 粒度启停）；② `Meta-Tool Mode`（仅暴露固定少量发现/查看 Schema/调用元工具，使紧凑序列化 `tools` 数组 UTF-8 字节 `<= 6144 B` 以留足 AGY ~20KB 预算余量）；UI 按同一 UTF-8 字节口径实时展示工具数、体积及超 `16384 B` 预算告警 | P0（解决 AGY 痛点） | AGY 端点默认 `Meta-Tool Mode`；未注册 `/mcp/<unknown>` 拒绝访问且零跨 `<agent>` 工具泄露 | `SRC-01(Q4, Q9)`, `SRC-04`, `ADR-002` | `AC-PCC-pcc-011` |
| `REQ-PCC-pcc-009` | 现有 Magpie 用户迁移 24 个既有 MCP 到 Control Center | 在 `MCP` Tab 提供“从 Magpie 导入”能力：只读扫描 `~/.config/magpie/`，预览全部发现条目（原始启停、端点归属、同名冲突、不兼容项原因）；同名冲突默认跳过以保护用户已有自定义项，仅用户显式勾选覆盖时才更新 Control Center 内记录 | P0（平滑迁移） | 严格只读 `~/.config/magpie/`，源目录文件清单与内容 SHA-256 100% 不变 | `SRC-01(Q4, Q9)`, `SRC-02` | `AC-PCC-pcc-012` |
| `REQ-PCC-pcc-010` | 开发者在 `Skills` Tab 统一治理 5-CLI Skills | 以 `~/.agents/skills/` 为权威源列出全部技能，按 5 CLI 矩阵展示位于各 CLI 目录中的 `Skill Link` 状态（已链接/未链接/断链/目标漂移/实体目录或普通文件冲突）；支持一键启停软链、修复断链及在线查看/编辑保存 `SKILL.md` | P1（四合一能力） | 遇到目标路径为非软链实体目录或普通文件时严禁静默覆盖或删除，必须拦截并展示冲突路径 | `SRC-01(Q5, Q10)` | `AC-PCC-pcc-013`, `014` |
| `REQ-PCC-pcc-011` | 开发者在 `Hooks` Tab 统一管理 CLI 本地钩子与 Paseo 生命周期钩子 | 双层管理：① 本地 CLI Hooks 层：读取并管理 5 CLI hooks（含 AGY `personal-core/hooks.json` 及 Claude/Codex/OpenCode/Pi），标明来源归属，对 `herdr` 及未知外部组强制只读锁定（一期不提供解锁）；编辑非受保护用户组前自动生成 `Takeover Snapshot` 并在混存文件中保持受保护组完整不变；② Paseo 生命周期层：管理插件生命周期规则启停并展示脱敏执行日志 | P1（四合一能力） | 受保护组在 UI 与后端 RPC 均拦截修改/删除且整文件字节不变；混存文件修改用户组时受保护条目结构/值/顺序/未知字段保持不变 | `SRC-01(Q5, Q10)` | `AC-PCC-pcc-015` |
| `REQ-PCC-pcc-012` | Control Center 与 Magpie 同机长期并存且防本机越权 | 统一在 `127.0.0.1:<port>`（默认 `3460`，可在 Settings 改端口，错开 Magpie `3425`）提供数据面 LLM Gateway 与 MCP Hub 服务；强制仅绑定 `127.0.0.1` loopback 并校验本机 Bearer Token；管理操作仅经 Paseo Plugin RPC 不暴露于该端口；启动时端口被占用立即 fail-fast 报错并在 UI 提供改端口入口 | P0（安全共存） | 严禁监听 `0.0.0.0` 或非 loopback；严禁静默改端口或杀外部进程；非法端口输入拒绝保存 | `SRC-01(收口1)` | `AC-PCC-pcc-016`, `017` |
| `REQ-PCC-pcc-013` | 开发者录入或查看各类敏感凭据 | Control Center 管理的全部上游 API Key、OAuth Token、MCP 敏感 env/header 与本机网关 Bearer Token 统一存于 `~/.paseo/control-center/secrets.json`（目录 `0700`、文件 `0600` 权限隔离）；主配置仅存 secret 引用 ID；前端响应、UI DOM、快照预览与运行日志全部脱敏（`< 8` 字符全掩码 `****`） | P0（安全底线） | 不使用 macOS Keychain 存主凭据；`Takeover Snapshot` 目录同受 `0700`/`0600` 保护；权限过宽尝试自动收紧并告警（失败则拒绝读写）；损坏 JSON 拒绝覆写 | `SRC-01(收口2)` | `AC-PCC-pcc-018`, `019` |
| `REQ-PCC-pcc-014` | 开发者逐步将各受管目标从 Magpie 迁至 Control Center 并准备停用 Magpie | 提供“Magpie 退场状态清单”，覆盖全部 6 个受管目标（5 CLI + `Paseo config.json`）的 Providers 与 MCP 双维度及当前配置端口连通自检；仅当零现存目标引用 Magpie、无解析异常/漂移、且全部已接管目标通过**当前配置端口**自检时，才展示“可安全手动停用 Magpie”人工指引 | P1（退场闭环） | 仅引导与状态核查，绝不自动停用/卸载 Magpie 进程或删除 `~/.config/magpie/`；改端口后旧自检立即失效需重检 | `SRC-01(收口1, Q11)` | `AC-PCC-pcc-020` |

### 4.2 字段与组合规则

| REQ / 规则 ID | 业务字段/概念 | 必填条件 / 默认语义 | 合法域与边界 / 单位 | 空、缺失、重复、历史值处理 | 违反时业务结果 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-PCC-pcc-012` / `RULE-01` | 监听地址与端口 | 地址固定 `127.0.0.1`（不可配置为非 loopback）；默认端口 `3460` | 端口为 `1024..65535` 整数（含两端点） | 清空输入框恢复默认 `3460`；改端口后已接管目标标为需同步（`Drifted`）并使旧退场自检失效 | 非整数、越界（`<1024` 或 `>65535`）或非 loopback 拒绝保存；端口占用启动 fail-fast | `AC-PCC-pcc-016`, `020` |
| `REQ-PCC-pcc-004` / `RULE-02` | V1 协议桥接必过有向矩阵 | 入站支持 4 种线协议：`OpenAI Chat`、`OpenAI Responses`、`Anthropic Messages`、`Gemini GenerateContent`；上游支持 3 族：`OpenAI(Chat/Responses)`、`Anthropic`、`Gemini` | 一期必过 9 组有向跨协议映射 + 4 组同协议透传：① `OpenAI Chat ↔ Anthropic`（2）；② `OpenAI Chat ↔ Gemini`（2）；③ `Anthropic ↔ Gemini`（2）；④ `OpenAI Responses → OpenAI Chat / Anthropic / Gemini`（3） | 未支持的入站路径返回明确拒绝；思维链内容仅在双侧支持且允许披露时映射，否则安全忽略不报错 | 不返回畸形 SSE 或丢失工具调用 ID/参数；提前断开与合法终止可区分 | `AC-PCC-pcc-005` |
| `REQ-PCC-pcc-005` / `RULE-03` | `Routing Group` 别名与成员 | 组名、模型匹配规则、至少 1 个有序 `Upstream Account` | 组名非空唯一（`1..64` 字符） | 重名拒绝创建；成员全被禁用时允许保存但标“不可路由”告警 | 重名创建直接拒绝；请求命中空/全禁用组返回明确配置错误 | `AC-PCC-pcc-006` |
| `REQ-PCC-pcc-008` / `RULE-04` | `MCP Hub Endpoint` 模式与 UTF-8 字节预算 | 默认：AGY 端点为 `Meta-Tool Mode`，其余 CLI 为 `Transparent Proxy Mode` | 暴露模式 `∈ {transparent, meta-tool}`；预算计量口径固定为 `tools/list` 返回的紧凑 JSON `tools` 数组 UTF-8 字节数（含 `name`/`description`/`inputSchema` 等全部暴露字段，不含 JSON-RPC 外壳/SSE framing/传输压缩）：元工具通过线 `<= 6144 B`（且工具数 `<= 5`），透明模式告警线 `> 16384 B` | 未注册 `/mcp/<unknown>` 拒绝访问，零暴露其他 `<agent>` 工具；切换模式后下一次 `tools/list` 生效 | 超 `16384 B` 时 UI 显示醒目告警与一键切元工具推荐；等于 `16384 B` 不告警 | `AC-PCC-pcc-011` |
| `REQ-PCC-pcc-010` / `RULE-05` | `Skill Link` 方向与冲突保护 | 权威源 `~/.agents/skills/<name>` 必须含 `SKILL.md`；软链创建在各 CLI 技能目录内并指向权威源 | CLI 目标路径仅允许：不存在、指向权威源的软链、或断链 | 指向其他位置的软链标“漂移”；目标为非软链实体目录或普通文件标“冲突” | 冲突状态严禁静默覆盖或删除，拒绝一键启用并展示冲突路径 | `AC-PCC-pcc-013`, `014` |
| `REQ-PCC-pcc-011` / `RULE-06` | `Protected Hook Group` 只读保护与混存保真 | 凡识别为 `herdr` 或无法判定来源（`external-unknown`）的本地 hook 组强制 `locked = true`（一期无解锁操作） | `owner ∈ {user, personal-core, herdr, external-unknown, paseo}` | 直接编辑/删除受保护组在 UI 与后端 RPC 均拒绝；混存文件编辑用户组前先生成 `Takeover Snapshot` | 受保护组直接修改请求整文件 0 字节变动；混存编辑保持受保护组命令/匹配范围/参数/顺序/未知字段及归属完全不变 | `AC-PCC-pcc-015` |
| `REQ-PCC-pcc-013` / `RULE-07` | `Credential Vault` 权限与凭据隔离 | 路径 `~/.paseo/control-center/secrets.json`（目录 `0700`、文件 `0600`）；`Takeover Snapshot` 目录同为 `0700`/`0600` | UI/响应/日志掩码展示（长度 `< 8` 全掩码 `****`，否则仅保留极少首尾提示符）；原生 CLI 接管仅按 Gate 2 核实的最小兼容方式注入**本机网关 Bearer 引用或本地 Token**，绝不向任何外部/业务配置写入上游 API Key/OAuth Token | 权限宽于 `0600` 时尝试自动收紧并记录安全告警，**收紧失败则拒绝读写并明确报错**；文件 JSON 损坏时拒绝清空覆盖并保留现场 | 严禁明文回显已保存凭据或降级写入主配置 | `AC-PCC-pcc-018`, `019` |

#### 核心业务决策表

| 决策行 / REQ | 条件组合 | 动作与优先顺序 | 不应发生的业务结果 | 冲突或未覆盖组合 | AC |
| --- | --- | --- | --- | --- | --- |
| `DEC-BIZ-01` / `REQ-PCC-pcc-003` | 单目标显式接管 × 本地服务就绪 × 原文件合法（或 `Missing` 确认新建） | ① 生成不可变快照（含存在性标记与 SHA-256）→ ② 原子写入所选维度全部目标文件 → ③ 读回校验语法 → ④ 更新接管状态 | 绝不无快照写盘；多文件中途失败或读回失败自动回滚（含删除新建文件）；自动回滚失败时展示快照定位与人工处置态，绝不标成功 | 快照生成失败立即中止，目标文件零变动；UI 通信超时转 `Unknown` 须刷新核对后再允许重试 | `AC-PCC-pcc-003`, `004` |
| `DEC-BIZ-02` / `REQ-PCC-pcc-005` | `Routing Group` 收到请求 × 账号 1 故障 × 是否已向客户端吐出不可撤回语义输出（首个文本/工具调用片段） | ① **吐出前**遇 `429`/`5xx`/连接失败 → 标 `Cooldown` 并无缝切账号 2；遇 `401`/刷新失败 → 标 `AuthExpired` 并切账号 2；遇 `400` → 直接返回不切号不冷却；② **吐出后**遇断流或超时 → 立即返回协议内可辨识中断/错误 | 吐出语义块后绝不静默重放第二上游、重复工具调用或伪造正常终止；冷却期账号绝不接新请求；并发 429 合并不得缩短已有冷却 | 上游读超时且状态未知按不安全重放/待确认处理；全池不可用返回明确汇总分类错误 | `AC-PCC-pcc-006`, `008` |
| `DEC-BIZ-03` / `REQ-PCC-pcc-009` | Magpie 只读导入 × Control Center 已存在同名 MCP | 预览明确标记全部 24 项（新增/同名冲突/不兼容）；同名冲突默认“跳过已有”，仅用户显式选择覆盖才更新 Control Center 内记录 | 绝不静默覆盖用户自定义配置；`~/.config/magpie/` 零写零删 | 坏格式条目单列原因跳过，不阻断其余健康条目导入 | `AC-PCC-pcc-012` |
| `DEC-BIZ-04` / `REQ-PCC-pcc-011` | Hooks 修改请求 × 目标归属（`herdr`/`external-unknown` vs 用户组） | 受保护组在 UI 禁用且后端 RPC 硬拒绝；混存文件修改用户组时先生成快照，再结构化更新用户组并原样保留受保护组 | 受保护组直接修改整文件零改动；混存编辑不丢受保护组任何字段/顺序 | 无法判定来源条目默认归 `external-unknown` 受保护只读 | `AC-PCC-pcc-015` |
| `DEC-BIZ-05` / `REQ-PCC-pcc-014` | Magpie 退场安全放行判定 × 6 个目标 × Providers & MCP 双维度 × 当前配置端口 | 仅当零现存目标引用 Magpie `3425`、无 `ParseError`/`Drifted` 目标，且全部已接管目标均已通过**当前端口**连通自检时，展示“可安全手动停用 Magpie”指引 | 任一目标（含 `Paseo config.json`）仍指 Magpie、自检失败/未测、或改端口后未重新自检时，绝不展示可安全停用提示 | 未安装目标（`Missing`）不阻塞退场判定，但单列提示 | `AC-PCC-pcc-020` |

## 5. 异常与恢复口径

业务层定义用户可观察结果；传输状态与错误码在 `03-tech-spec.md`（Gate 3 产出后补链）映射。

| 场景 / REQ | 业务触发条件 | 已确定结果还是结果未知 | 用户/调用方反馈与文案 | 输入/结果保留、重试与补救规则 | 权限/审计要求 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| 端口冲突 / `REQ-PCC-pcc-012` | 启动本地监听时配置端口（默认 `3460`）已被占用 | 已确定失败（fail-fast） | UI 顶部横幅与服务状态卡提示：“本地网关端口 `<port>` 已被占用，服务未启动；请在 Settings 修改监听端口或释放占用进程后重试”并提供跳转 Settings 入口 | 保留全部配置；不静默换端口、不杀占用进程与 Magpie `3425`；改有效端口重启即恢复 | 记录端口冲突告警日志 | `AC-PCC-pcc-016` |
| 接管前配置损坏 / `REQ-PCC-pcc-003` | 目标原生配置存在语法错误无法解析 | 明确拒绝（原文件未动） | 提示：“无法解析 `<目标>` 配置文件（`<路径>`），已中止接管以保护原配置，请先修复语法” | 原文件字节零变动；修复后可重新扫描并接管 | 记录拒绝原因（不含文件内容明文） | `AC-PCC-pcc-003` |
| 接管写盘失败、自动回滚失败或通信超时 / `REQ-PCC-pcc-003` | ① 多文件写盘或读回失败触发自动回滚成功；② 自动回滚亦失败；③ UI 等待 RPC 超时或进程异常中断 | ① 明确失败已恢复；② 明确失败待人工恢复；③ 结果待确认（`Unknown`） | ① “接管失败，已自动恢复原配置”；② “接管与自动回滚均失败，快照位于 `<快照路径>`，请核对后手动还原”；③ “操作结果待确认，请刷新核对真实状态” | ①② 绝不标“已接管”，保留快照；③ 刷新重查真实状态（或重启后恢复探测）前禁止盲目重复写入 | 审计日志记录脱敏操作 ID、快照 ID 与失败阶段 | `AC-PCC-pcc-003`, `004` |
| 坏快照还原 / `REQ-PCC-pcc-003` | 所选 `Takeover Snapshot` 缺文件或 SHA-256 校验不匹配 | 明确拒绝 | 提示：“快照 `<id>` 校验失败（已缺失或损坏），已中止还原以保护当前配置” | 当前目标文件保持字节不变；可选其他健康快照还原 | 记录校验失败日志 | `AC-PCC-pcc-004` |
| 上游账号限流、鉴权失效或流中断 / `REQ-PCC-pcc-005`, `006` | 全池限流/鉴权失效/连接失败，或流式已吐出语义块后上游断开/读超时 | 吐出前全池失败为明确拒绝；吐出后中断或上游读超时为部分失败/结果待确认 | 调用方获清晰分类错误（不伪装成功、不静默拼接双响应）；UI 账号行标红并展示错误分类与冷却倒计时 | 保留路由组配置；冷却到期/更新 Key/重授 OAuth 后恢复 | 日志全脱敏，严禁打印凭据明文 | `AC-PCC-pcc-006`, `008` |
| OAuth 取消、超时或迟到/重复回调 / `REQ-PCC-pcc-006` | 用户取消授权、回调超时、state 不匹配或重复回调 | 明确未完成/忽略 | 提示：“`<Provider>` OAuth 授权未完成（取消或超时），原有账号未受影响，可安全重试” | 保留原有效账号与非敏感表单输入；迟到/重复/非法 state 回调拒绝落盘 | 不落盘半截无效 token | `AC-PCC-pcc-008` |
| 上游 MCP Server 崩溃/超时 / `REQ-PCC-pcc-007` | 托管 stdio 进程退出或 HTTP/SSE 上游超时 | 该上游明确不可用；其他健康上游不受影响 | `MCP` Tab 该项标红并展示脱敏错误摘要；健康上游工具持续正常；故障工具调用返回清晰错误 | 支持有限重连与 UI 一键重启；故障严格隔离 | 记录脱敏 stderr/错误摘要 | `AC-PCC-pcc-010` |
| 非法鉴权或越权访问数据面 / `REQ-PCC-pcc-012` | 访问 `127.0.0.1:<port>` 无 Token、错误 Token、未注册 `/mcp/<unknown>` 或尝试经数据面调用管理路径 | 明确拒绝 | 返回认证/路由拒绝错误，零泄露内部路由、工具列表或配置详情 | 合法客户端携当前有效 Bearer 访问已注册端点即恢复 | 记录安全拒绝事件（不记录提交的错误凭据明文） | `AC-PCC-pcc-017` |
| `secrets.json` 权限过宽或损坏 / `REQ-PCC-pcc-013` | 首次创建/重写后或读取时权限宽于 `0600`，或 JSON 损坏 | 权限可收紧时告警修复；收紧失败或 JSON 损坏为明确拒绝 | 可收紧时提示安全告警已修复为 `0600`；无法收紧或 JSON 损坏时拒绝读写且不覆写损坏文件 | 保护现场供人工修复，严禁旁路写入主配置 | 记录安全事件 | `AC-PCC-pcc-019` |

## 6. 可量化非功能需求

> 注：`NFR-01`、`NFR-02` 的延迟与元工具字节线为工程内测基准（`SRC-04`），不代表未确认的外部 SLA，且与 §7 AC 使用完全一致的单一通过线。

| REQ ID / 类别 | 场景与负载 | 指标 / 单位 / 分位或统计定义 | 目标与容差（单一通过线） | 测量环境/窗口/样本与方法 | 来源/约束 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-PCC-pcc-NFR-01` / 性能容量（工程基准） | 本地 LLM 网关透传及跨协议转换（10 并发请求、本地 Mock 上游，同轮记录直连 Mock 基线） | 网关自身附加延迟 P95（从请求到达网关至客户端解码出首个有效语义事件，减去同轮直连 Mock 基线） | `<= 40 ms`（透传与跨协议各自达标，无额外双门槛） | 本机 macOS arm64，本地 Mock 上游，每场景 10 并发累计 50 样本（详细采时由 04 固化） | `SRC-04` | `AC-PCC-pcc-005` |
| `REQ-PCC-pcc-NFR-02` / 性能容量（工程基准） | MCP Hub 挂载 24 个已就绪上游 fixture | ① `/mcp/<agent>` `tools/list` 响应耗时 P95；② `Meta-Tool Mode` 紧凑序列化 `tools` 数组 UTF-8 字节数与工具数 | ① `P95 <= 100 ms`；② 工具数 `<= 5` 且 UTF-8 字节数 `<= 6144 B`（透明模式 `> 16384 B` 告警） | 本机 macOS arm64，24 就绪 fixture 上游，已初始化会话连续 30 次调用统计 | `SRC-01(Q4, Q9)`, `SRC-04` | `AC-PCC-pcc-009`, `011` |
| `REQ-PCC-pcc-NFR-03` / 可用与恢复 | 6 个受管目标接管与快照还原；单 MCP 故障注入；端口占用启动 | ① 快照还原存在性与字节 SHA-256 一致率；② M2 故障窗口内健康上游 M1 工具调用成功率；③ 端口占用从启动监听到发出明确失败的 fail-fast 时长 | ① `100%`（6/6 目标全文件集）；② `100%`；③ `< 2 s`（工程快速失败线） | 自动化集成测试（6 目标沙箱 fixture + M2 崩溃/超时注入 + 占位端口测试） | `SRC-01(收口1)`, `SRC-04` | `AC-PCC-pcc-004`, `010`, `016` |
| `REQ-PCC-pcc-NFR-04` / 安全与隐私 | 本地服务绑定、鉴权、`secrets.json` 权限、凭据防泄露与 `herdr` 保护 | 非 `127.0.0.1` 监听数；未鉴权/越权放行率；`secrets.json` `0600`（目录 `0700`）合规率；CC 自有配置/响应/UI/日志中上游凭据明文泄露次数；`herdr`/未知组误改放行次数 | 零容忍：`0` 非 loopback、`0%` 越权放行、`100%` 权限合规、`0` 明文泄露、`0` 受保护组误改 | 自动化安全测试 + E2E 响应/DOM/日志审计 + `stat` 权限检查 | `SRC-01(Q10, 收口1, 收口2)` | `AC-PCC-pcc-015`..`019` |
| `REQ-PCC-pcc-NFR-05` / 兼容性与仓库边界 | Paseo `0.18.1`（SDK `>= 0.17.5`）Desktop/Web；与 Magpie（`3425`）并存；多插件仓库 | 页面控制台未捕获错误数；源 `~/.config/magpie/` 变更文件数；相对开工前基线快照本仓其他插件新增 diff 行数 | 未捕获错误 = `0`；Magpie 文件变更 = `0`；其他插件新增 diff = `0` | 隔离 Paseo 实例真浏览器 E2E + SHA-256 对比 + `git status`/基线增量 diff 核对 | `SRC-01`, `SRC-02`, 用户硬约束 | `AC-PCC-pcc-001`, `012`, `020` |

## 7. 验收标准与追溯

| AC ID / REQ | Given：角色、数据、状态与环境 | When：精确业务动作 | Then：可观察结果与禁止结果 | 度量与容差 / 观察入口 | 来源 / 待决 |
| --- | --- | --- | --- | --- | --- |
| `AC-PCC-pcc-001` / `REQ-PCC-pcc-001`, `NFR-05` | 隔离 Paseo 实例（基准 `0.18.1`）加载 `paseo-control-center` 插件；记录开工前主仓其他插件基线快照 | ① 点击单一侧边栏入口，依次切换 `Providers`/`MCP`/`Skills`/`Hooks` 及插件 Settings；② 使用键盘导航并在表单输入非法值触发校验失败；③ 核对仓库增量 diff | ① 仅 1 个侧边栏入口、主区准确呈现 4 个顶级 Tab，Settings 仅含端口/备份保留/同步策略，控制台未捕获错误 = `0`；② 键盘可达核心控件、错误焦点定位准确、非敏感已填输入保留；③ 相对开工基线，其他插件新增 diff = `0` | 真浏览器 E2E 断言与截图 + 基线增量 `git diff` 核对 | `SRC-01(Q1)` |
| `AC-PCC-pcc-002` / `REQ-PCC-pcc-002` | 沙箱预置 6 个受管目标覆盖全部状态：`Unmanaged`（原生）、`Magpie-Managed`（`3425`）、`TakenOver`（指向当前端口）、`Drifted`、`ParseError` 与 `Missing`；记录已有文件清单与 SHA-256 | 启用插件并打开 Control Center 完成初始化体检、手动刷新并浏览全部 4 Tab（不触发任何写入操作） | UI 准确识别全部 6 种目标状态；所有既有文件清单与 SHA-256 100% 不变，`Missing` 目标仍不存在（严禁静默写或新建任何文件） | 目录文件清单 + SHA-256 + 写入监测断言 | `SRC-01(Q2, 收口1)` |
| `AC-PCC-pcc-003` / `REQ-PCC-pcc-003` | 沙箱内分别准备：① 合法 `Unmanaged` 目标（含多文件目标）；② `Missing` 目标；③ 语法损坏 `ParseError` 目标；④ 配置端口已改为非默认端口（如 `3461`）的正常服务 | ① 打开预览后点击取消；② 对合法目标与 `Missing` 目标确认接管（含同目标并发第二次请求）；③ 模拟快照落盘失败时接管；④ 对 `ParseError` 目标尝试接管 | ① 取消预览 0 写入；② 先落盘带时间戳/存在性标记（`Missing` 记 `existed=false`）/SHA-256 的 `Takeover Snapshot`，再原子写入指向当前端口 `3461` 的配置，仅改动所选目标与维度，非目标文件零变化，并发二次请求串行化或拒绝；③ 快照失败中止写入，目标零变动；④ `ParseError` 明确拒绝，原文件字节不变 | 目标与非目标文件清单/SHA-256 + 快照校验 + UI 断言 | `SRC-01(收口1)` |
| `AC-PCC-pcc-004` / `REQ-PCC-pcc-003`, `NFR-03` | 沙箱内准备 6 个目标的接管与还原场景 | ① 接管多文件途中注入写盘/读回失败（分别覆盖自动回滚成功与自动回滚亦失败）；② 接管 RPC 模拟超时无回包后刷新重查；③ 接管成功后触发一键还原（含 `existed=false` 目标）及重复还原；④ 对缺失或篡改哈希的损坏快照尝试还原；⑤ 还原途中注入故障 | ① 自动回滚成功时全部文件恢复操作前存在性与 SHA-256（新建文件被删除）且不标“已接管”；自动回滚失败时展示快照路径与失败/待人工恢复状态（绝不显示成功）；② 通信超时进入 `Unknown`，刷新探测确认真实状态前不盲目重复写；③ 一键还原后 6/6 目标与快照 100% 字节一致（`existed=false` 恢复为不存在），重复还原幂等提示；④ 损坏快照拒绝覆写当前文件；⑤ 还原失败保持还原前状态 | 故障注入集成测试 + 6 目标全文件集 SHA-256 校验 | `SRC-01(收口1)` |
| `AC-PCC-pcc-005` / `REQ-PCC-pcc-004`, `NFR-01` | 本地网关在 `127.0.0.1:<port>` 运行，上游指向本地协议 Mock（模拟 OpenAI Chat/Responses、Anthropic、Gemini，支持半包/合包 SSE 与同轮直连基线） | 按 `RULE-02` 遍历全部 9 组有向跨协议映射与 4 组同协议透传（均覆盖非流式与 SSE 流式、含多段拆分参数的 tool call、usage 与错误响应），并跑 10 并发 × 50 样本延迟统计 | 全部 13 条路径返回合法目标协议响应与完整还原的 tool call（ID/参数/结束语义完整），提前断开与合法终止可区分；思维链仅在双侧支持时透传否则安全降级；透传与跨协议附加首包 P95 均 `<= 40 ms`；进程树无任何外部网关二进制 | 网关协议矩阵集成测试 + 并发延迟基线统计 + 进程树核查 | `SRC-01(Q3, Q7)`, `SRC-04`, `ADR-001` |
| `AC-PCC-pcc-006` / `REQ-PCC-pcc-005` | 路由组 `default-code` 绑定有序账号 A（优先）与 B（备选），支持注入时钟 | ① 账号 A 返回 `429`（含并发两请求同遇 `429`）、`503` 或连接失败；② 冷却期内再发新请求，随后推进时钟过冷却期再发请求；③ 客户端发 `400` 非法参数；④ 流式请求已向客户端吐出首个文本或工具调用片段后上游断流/超时；⑤ 账号 A 被禁用同时在途旧请求完成；⑥ A 与 B 均不可用；⑦ 尝试创建同名路由组；⑧ 账号 A 已接收请求、客户端尚未收到语义输出时触发上游读取超时（处理结果未知） | ① 吐出前可安全重试故障自动标 A 入 `Cooldown`（并发 429 合并且不缩短冷却）并切至 B 成功，观测脱敏 `accountId=B`；② 冷却期内跳过 A 仅走 B，冷却到期后 A 自动恢复候选；③ `400` 直接返回客户端且 A 保持 `Active`；④ 吐出语义块后中断仅返回协议内可辨识错误（严禁静默重放 B、重复工具调用或伪造正常结束）；⑤ 在途旧请求不复活已禁用账号 A；⑥ 全池不可用返回明确分类汇总错误；⑦ 重名组拒绝创建；⑧ 上游已接收后的读取超时向调用方返回结果待确认或可辨识超时失败，且备选账号 B 收到该请求的次数 = `0`（严禁盲目重放） | 网关 Failover 状态机 + 时钟注入 + 流断流与读超时集成测试 | `SRC-01(Q3, Q6, Q7)` |
| `AC-PCC-pcc-007` / `REQ-PCC-pcc-006` | 开发者在 `Providers` Tab | 分别对 4 种线协议（OpenAI Chat、OpenAI Responses、Anthropic、Gemini）各录入 2 个 API Key / 自定义 Base URL 中转账号，执行连通测试（含成功与失败地址）并禁用其一后发新请求 | 全部协议双账号独立持久化，主配置仅存 secret 引用 ID；连通测试准确反映成功/失败；被禁用账号不再承接后续新请求 | 多协议参数化集成测试 + UI E2E | `SRC-01(Q6, Q8)` |
| `AC-PCC-pcc-008` / `REQ-PCC-pcc-006` | 在受控 OAuth Mock 环境下，分别针对 **Codex、Claude、Antigravity** 三个厂商各配置 2 个 OAuth 账号（O1、O2） | ① 三家各自完成 2 个 OAuth 账号绑定；② 触发 O1 临期自动刷新成功（含同账号并发两请求同时触发刷新）；③ 触发 O1 刷新失败；④ 触发 O1 返回 `429` 限流；⑤ 模拟授权取消、回调超时、非法 state 或迟到重复回调；⑥ O1 在途旧刷新尚未返回期间用户执行手动禁用或重授权 O1 获得新凭据，随后旧刷新成功返回 | ① 三家均成功双号并存且 Token 仅落 `secrets.json`；② 自动刷新成功后后续请求使用新 Token，并发刷新保留最新有效凭据且不污染 O2；③ 刷新失败使 O1 转 `AuthExpired` 并自动切至 O2 返回成功；④ O1 遇 `429` 转 `Cooldown` 并切至 O2 返回成功；⑤ 取消/超时/非法或重复回调零落盘且原有有效账号不受影响；⑥ 跨越禁用或重授权的迟到旧刷新被忽略，最终保留最新有效凭据与管理状态（不覆盖新凭据、不复活已禁用账号） | 三厂商 OAuth 状态机与并发/跨状态刷新集成测试 + UI 核验 | `SRC-01(Q8)` |
| `AC-PCC-pcc-009` / `REQ-PCC-pcc-007`, `NFR-02` | ① 功能夹具：挂载 1 个 stdio、1 个 Streamable HTTP、1 个 SSE 上游测试 MCP Server；② 性能夹具：挂载 24 个已就绪上游 fixture 至 `/mcp/codex` | 携合法 Bearer 连接 `/mcp/codex` 执行 `initialize`、`tools/list`、`tools/call`（性能夹具在已初始化会话连续跑 30 次 `tools/list`） | 三类传输上游均聚合成功且工具调用准确区分来源返回正确输出；24 上游 `tools/list` P95 `<= 100 ms`；进程树无任何外部 MCP 代理守护进程（仅允许合法被托管 stdio 测试子进程） | MCP Hub 协议集成测试 + 24 上游延迟统计 | `SRC-01(Q4, Q9)`, `SRC-04`, `ADR-002` |
| `AC-PCC-pcc-010` / `REQ-PCC-pcc-007`, `NFR-03` | `/mcp/codex` 同时挂载健康上游 M1 与受控上游 M2 | 分别注入 M2 stdio 进程崩溃与 HTTP 上游超时；在 M2 故障窗口内持续调用 M1 工具并调用 M2 工具；随后在 UI 点击重启 M2 | M1 在故障前、故障窗口内及恢复后调用成功率 = `100%`；M2 调用返回清晰故障提示且 UI 标红显示脱敏错误摘要；点击重启后 M2 恢复就绪并可正常调用 | 崩溃/超时双故障注入集成测试 + UI 状态核验 | `SRC-01(Q4, Q9)` |
| `AC-PCC-pcc-011` / `REQ-PCC-pcc-008`, `NFR-02` | MCP Hub 挂载 24 个上游测试 MCP（含多字节 UTF-8 工具描述，透明模式紧凑 `tools` 数组总字节 `> 16384 B`），配置 `/mcp/agy` | ① 在 `Meta-Tool Mode` 下调用 `tools/list`，并通过元工具发现并调用底层指定上游工具；② 切换为 `Transparent Proxy Mode` 后在已初始化会话再次调用 `tools/list`，核对边界（`<= 16384 B` 无告警 vs `> 16384 B` 告警）并按 Server/Tool 禁用部分工具；③ 访问未注册 `/mcp/unknown` | ① `Meta-Tool Mode` 暴露工具数 `<= 5` 且紧凑序列化 `tools` 数组 UTF-8 字节 `<= 6144 B`（UI 估算与实测字节一致），元工具可准确发现并调用目标工具；② 切模式后下一次 `tools/list` 即刻反映新模式，超 `16384 B` UI 显示告警、等于或低于不告警，精细禁用生效；③ `/mcp/unknown` 明确拒绝且零暴露其他 `<agent>` 工具 | UTF-8 字节边界断言 + 元工具端到端调用 + UI 断言 | `SRC-01(Q4, Q9)`, `SRC-04`, `ADR-002` |
| `AC-PCC-pcc-012` / `REQ-PCC-pcc-009`, `NFR-05` | 沙箱 Magpie 配置目录含 24 个 MCP（涵盖 stdio/HTTP/SSE、敏感 env/header、2 条与 Control Center 已有自定义项同名、1 条格式损坏）；记录源目录文件清单与 SHA-256 | ① 点击“从 Magpie 导入”查看预览后取消；② 再次打开预览，对 1 条同名保持默认“跳过”、对另 1 条显式选“覆盖”后确认导入；③ 再次执行重复导入 | ① 取消零写入；② 预览逐条列出全部 24 项（新增/同名冲突/不兼容原因及原始启停归属），确认后健康项导入且敏感 env/header 入 `secrets.json`，默认跳过项保留原自定义值，显式覆盖项更新为导入值；③ 重复导入幂等；全程源 Magpie 目录文件清单与 SHA-256 100% 未变 | 导入结果断言 + 同名保留/覆盖断言 + 源目录 SHA-256 校验 | `SRC-01(Q4, Q9)`, `SRC-02` |
| `AC-PCC-pcc-013` / `REQ-PCC-pcc-010` | 沙箱权威目录 `~/.agents/skills/` 含技能 S1（含 front matter），5 个 CLI 技能目录初始状态覆盖未链接/已链接/断链/漂移软链 | 在 `Skills` Tab 逐一启停 5 CLI 到 S1 的软链、修复断链与漂移，并在线编辑保存 `SKILL.md` 正文（及取消编辑） | 开启在 CLI 技能目录创建指向 `~/.agents/skills/S1` 的软链、关闭仅删除软链不删权威源、断链成功修复；编辑保存后文件内容一致且保持原有前置元数据，取消编辑零修改 | `lstat`/`readlink`/内容断言 + UI 矩阵验证 | `SRC-01(Q5, Q10)` |
| `AC-PCC-pcc-014` / `REQ-PCC-pcc-010` | 某 CLI 技能目录目标路径分别存在与权威源同名的**非软链实体目录**和**普通文件** | 在 `Skills` Tab 查看状态并尝试一键启用该 Skill | UI 明确标记冲突类型与冲突路径；一键启用被拒绝，实体目录与普通文件内容 100% 原样保留（严禁静默覆盖或删除） | `lstat` + 内容完整性校验 + UI 拒绝反馈 | `SRC-01(Q5, Q10)` |
| `AC-PCC-pcc-015` / `REQ-PCC-pcc-011`, `NFR-04` | 本地 CLI hooks 混存文件同时包含用户自定义组、`herdr` 组与未知来源外部组（含未知字段）；Paseo 生命周期层配置受控探针规则 | ① 分别经 UI 与后端 RPC 尝试编辑/删除 `herdr` 组和未知外部组；② 编辑同文件中的用户自定义组；③ 关闭与开启 Paseo 生命周期规则分别触发一次事件并查看日志 | ① 无论 UI 还是后端 RPC，受保护组编辑/删除均被拒绝且整文件 SHA-256 0 字节变动；② 编辑用户组前自动生成 `Takeover Snapshot`，更新后受保护组（命令/匹配范围/参数/顺序/未知字段/归属）完全不变；③ 规则关闭时不触发、开启时仅执行一次且日志可见并脱敏 | 整文件字节/结构对比 + RPC 负面测试 + 生命周期探针日志断言 | `SRC-01(Q5, Q10)` |
| `AC-PCC-pcc-016` / `REQ-PCC-pcc-012`, `NFR-03` | 沙箱测试进程预先占用 `127.0.0.1:3460`（且占位进程运行于 `3425` 模拟 Magpie） | ① 启动 Control Center 本地服务；② 在 Settings 尝试保存非法端口（`80`、`70000`、非整数）及清空恢复默认；③ 改为合法空闲端口（如 `3461`）并重启本地服务 | ① 端口占用时 `< 2 s` 内 fail-fast 报错并在 UI 提供改端口入口，不静默换端口、不终止 `3460`/`3425` 占位进程；② 非法端口被拒绝、清空恢复 `3460`；③ 改端口后成功仅监听 `127.0.0.1:3461`（零 `0.0.0.0` 或非 loopback 监听） | 端口占位集成测试 + 监听地址核查 + Settings 表单校验 | `SRC-01(收口1)` |
| `AC-PCC-pcc-017` / `REQ-PCC-pcc-012`, `NFR-04` | 本地数据面服务运行于 `127.0.0.1:<port>` | 分别以无 Token、错误 Token、合法 Token 访问：① LLM 网关各协议路由；② 已注册 `/mcp/<agent>`（含 `initialize` 与后续会话请求）；③ 未注册 `/mcp/unknown`；④ 伪造管理操作路径 | ①② 无 Token 与错误 Token 100% 拒绝（无上游转发、零配置泄露），仅合法 Bearer 放行（MCP 会话 ID 不能替代鉴权）；③④ 即便携合法数据面 Bearer 亦一律拒绝（未注册端点不泄露其他工具，数据面端口无管理接口） | HTTP 全路由鉴权与负面隔离集成测试 | `SRC-01(收口1)` |
| `AC-PCC-pcc-018` / `REQ-PCC-pcc-013`, `NFR-04` | 沙箱内预置含唯一合成特征串的上游 API Key、OAuth Access/Refresh Token、短值凭据（`< 8` 字符）、MCP 敏感 env/header 与含旧秘钥的原始 CLI/只读 Magpie（如 `0644`）fixture | 执行账号录入、Magpie 导入、单 CLI 接管（预览→确认）及一键还原、故障日志触发及浏览全部 Tab，随后审计磁盘、权限、网络与 DOM | ① Control Center 主配置、接管后的 CLI 配置、全部 RPC/API 响应、UI DOM、快照预览与运行日志中，上游 API Key / OAuth Token / MCP 敏感值明文出现次数 = `0`（前端均显示脱敏掩码，短值全掩码 `****`）；② 只读源 Magpie 目录及文件保持原权限（如 `0644`）、文件清单与内容 SHA-256 100% 不变；Control Center 自建快照目录权限 `0700`、快照文件权限 `0600`，用同一含旧凭据 fixture 验证快照还原后原字节一致且预览脱敏；③ 仅本机网关本地 Token（优先 env 引用）按接管协议交付受管 CLI | 特征串全量正则扫描（磁盘/响应/DOM/日志）+ 权限与还原哈希核查 | `SRC-01(收口2)` |
| `AC-PCC-pcc-019` / `REQ-PCC-pcc-013`, `NFR-04` | 沙箱测试场景：① 首次写入与二次替换写入 `secrets.json`；② 将 `secrets.json` 改为 `0644`（可修复与模拟 `chmod` 失败两种）；③ 写入损坏 JSON | 分别触发凭据写入、服务重载与读取 | ① 首次与替换写入后父目录严格 `0700`、文件严格 `0600`；② `0644` 可修复时自动收紧至 `0600` 并记录安全告警，`chmod` 失败时明确拒绝读写且不旁路写主配置；③ 损坏 JSON 拒绝清空覆盖并保留原字节供恢复 | `stat` 权限断言 + 故障注入 + 坏文件字节比对 | `SRC-01(收口2)` |
| `AC-PCC-pcc-020` / `REQ-PCC-pcc-014`, `NFR-05` | 沙箱预置 6 个目标（5 CLI + `Paseo config.json`），其中部分引用 Magpie `3425`、部分已接管至 Control Center 当前端口（含改端口场景）、1 个未安装（`Missing`）；模拟 Magpie 占位进程存活 | ① 仅迁移 5 CLI 但保留 `Paseo config.json` 指向 `3425` 查看退场清单；② 全部现存目标均迁至当前端口但未通过连通自检（或改端口后未重检）查看清单；③ 全部现存目标迁至当前端口并通过连通自检后查看清单 | ①② 清单均准确标出未迁移/待自检项，**绝不显示**“可安全手动停用 Magpie”；③ 全部现存目标通过当前端口自检后展示“可安全手动停用 Magpie”指引（`Missing` 目标不阻塞）；全程 Magpie 占位进程存活且源配置目录零变动 | 6 目标混合矩阵 UI 与后端状态断言 + 进程/目录核查 | `SRC-01(收口1, Q11)` |

需求至测试追溯链：`REQ/AC（01）→ IMP/RISK（02）→ CONTRACT/DEC（03）→ TC/DATA/MOCK（04）→ 各模块执行证据 EVID`。

## 8. Gate 1 与评审记录

- [x] 业务来源、范围、非目标、角色及权限已明确，无阻塞业务待决。
- [x] 规则、异常、结果未知时的处置和可量化 NFR 均有 AC。
- [x] qa 已审查需求可测性；适用图已填写，N/A 有理由。
- [x] 用户已确认业务含义及 AC，审批绑定本次版本和关联基线。

| 评审版本 | 作者 | 评审人/独立性 | 用户确认记录 | 日期 | 结论与问题处置 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` | `led` | `reviewer-codex-astra`（独立只读 CR，`/tmp/opencode/pcc-gate1-cr.md`）；`qa-codex-sol`（独立可测性评审，`/tmp/opencode/pcc-gate1-qa.md`） | [HANDOFF.md](HANDOFF.md)（2026-12-01 三轮 `grill-with-docs` 用户锁定 Q1–Q11 + 收口 1–2） | `2026-12-01` | `ChangesRequested`：CR 0 P0 / 6 P1（P1-S1..S3, P1-T1..T3）；QA 7 项 Gate 1 可测性缺口（G1-01..G1-07）；已在 `v1.1` 逐条闭环修复 | `v1.0` SHA-256: `bd57e8425b4e332b0d5cfe75475a594e869bcc7d4939ceab98b00e9ba3f37fa8`（已由 `v1.1` 替代） |
| `v1.1` | `led` | `reviewer-codex-astra`（独立增量 CR，`/tmp/opencode/pcc-gate1-cr-r2.md`） | 同上 | `2026-12-01` | `ChangesRequested`：关闭 4/6 CR P1、5/7 QA 条件；剩余 3 处验收判据（AC-018 源权限区分、AC-006 上游接收后读超时不重放、AC-008 跨禁用/重授权迟到旧刷新忽略）已于 `v1.2` 补齐 | `v1.1` SHA-256: `b892996cd90d7b0172cdffd6bba9eb20a7ee311ff8768b7a1c773b6459536d9a`（已由 `v1.2` 替代） |
| `v1.2` | `led` | `reviewer-codex-astra`（独立只读定向复核，`/tmp/opencode/pcc-gate1-cr-r3.md`） | 同上 | `2026-12-01` | `Approved`：剩余 3 项阻塞全部关闭，7/7 文件 SHA-256 校验通过，11/11 相对链接可达（`broken=0`） | `v1.2` 审定正文 SHA-256: `a13d58fd9f9ccacca427e7db7e04182af583391363bc171ed183eed2d7ae8eb2` |
