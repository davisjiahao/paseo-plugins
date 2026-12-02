# 01 · 产品需求文档：PCC 体验重构与 Magpie 路由迁移

> 先读 [使用与来源索引](README.md) 的落点、状态、ID 和门禁约定。本文回答业务“为什么、为谁、做到什么”，实现边界、协议和部署设计分别进入 [02](02-impact-analysis.md) 和 [03](03-tech-spec.md)。参考 S01（ISO/IEC/IEEE 29148:2018）的公开需求工程范围作团队适配，不宣称为官方 PRD 模板或全面符合标准。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `PCCUX`（[工作区 specs 目录](README.md)；无外部 issue tracker，N/A） |
| 文档视角 / 归属服务 | 单仓（`paseo-control-center` 插件 + 用户确认授权的本机运行态配置迁移） |
| 文档 ID / 模板修订 | `SPEC-PCCUX-01` / `v2.0` |
| 文档版本 / 内容指纹 | `v1.0.1` / 基线 commit `3b71370`（`release/pcc-provider-quick-setup`；`v1.0` 原批准快照 SHA-256 `8fa465fff6b2ef4b9f247662f49b7da89dee3cccb1c570ba7369608cbf25dda4`） |
| 文档状态 | `Approved`（Gate 1 业务范围锁定于 `2026-12-02 17:45 +08:00` 原批准 `v1.0`；`v1.0.1` 仅作两处非业务口径同步） |
| 作者 / 责任人 | `[rd]` 架构设计子 Agent / 主控 `[led]` |
| 贡献人 / 各服务设计人 | `[rd]`（前端架构、后端契约、适配器与本机迁移方案）；前期只读审计（`code-and-ux-review.md`、`magpie-and-hardcoded-models-audit.md`、`backend-facts.md`） |
| 独立评审人 / led 核验人 | 待 Gate 3/4 统一随 `[cr]` 只读评审复核 / 主控 `[led]` 核验 |
| 更新日期 / 来源核查日期 | `2026-12-02` / `2026-12-02` |
| 关联文档与精确版本 | [02 影响分析](02-impact-analysis.md)（`v1.2` InReview）、[03 技术方案](03-tech-spec.md)（`v1.2` InReview）、`04-test-plan.md`（待 `[qa]` 同步修订） |
| 共享总纲 / 共享契约 | N/A（单仓独立插件需求，全部前后端共享契约均位于 `paseo-control-center/shared/`） |
| 本服务切片 / 实际工作区 | `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul`（分支 `feat/pcc-ux-overhaul-and-routing`） |
| 适用 / 裁剪 | 全部章节适用；用户角色单机单用户，权限聚焦本地网关与受保护 Hook 防误改边界 |
| Gate / 审批对应版本 | `Gate 1` / `Approved`（业务范围绑定原 `v1.0` 快照 `8fa465fff6b2ef4b9f247662f49b7da89dee3cccb1c570ba7369608cbf25dda4`；`v1.0.1` 保持同范围） |

### 0.1 来源、假设与待决问题

| 来源 ID | 来源链接/文件及版本 | 可核实的业务事实 / 置信依据 | 关联 REQ/AC | 假设或未确认项 | 适用/裁剪理由 | 责任人/解决条件 |
| --- | --- | --- | --- | --- | --- | --- |
| `SRC-01` | 用户主会话正式确认（`2026-12-02 17:45 +08:00`） | 用户明确批准方案 A（5-Tab + Tab 内子分段 + 弹窗表单）、路由组增强与 Magpie `normal`/`simple` + `zcode` 迁移、Unified Diff + 原生 TOML 脱敏预览、全套硬编码 Magpie 模型代码/本机清理及 P0/P1/P2 优化 | `REQ-PCCUX-pcc-001`..`020` | 无阻塞待决；`zcode` API Key 默认从 `~/.config/magpie/logins.json` 读取入 Vault | 最高业务权威，直接冻结本期范围 | `[led]` / `[rd]` 已锁定 |
| `SRC-02` | `/tmp/opencode/pcc-ux-audit/code-and-ux-review.md`（`2026-12-02` 只读审查） | 实测确认：`ControlCenterScreen` 底部常驻 6 卡接管矩阵与折叠诊断栏；`ProvidersTab` 表单常驻且无 `groupId` 编辑/排序/试跑；`buildRedactedDiff` 为下标行对齐且 TOML 转 JSON；全站删除无二次确认；10 份独立 `StyleSheet` 圆角字号混用 | `REQ-PCCUX-pcc-001`..`009`, `014`..`020` | 无（代码现状已在 worktree 复核） | 作为现状痛点与 P0/P1/P2 清单事实源 | `[rd]` 已核对 |
| `SRC-03` | `/tmp/opencode/pcc-ux-audit/magpie-and-hardcoded-models-audit.md`（`2026-12-02` 只读审计） | 实测确认：Magpie `3425` 含 `normal` (`kimi-code/k3.1-pro` → `zcode/GLM-5.4`) 与 `simple` (`zcode/GLM-5.3-Flash`)；PCC `3460` 有 13 个账号但 0 个路由组、缺 `zcode`；本机 6 工具与 `~/.paseo/config.json:310`、`~/.zshrc:314-316`、`~/.zprofile:29-30` 等仍残留 `magpie` 模型或 `3425` 引用 | `REQ-PCCUX-pcc-004`, `006`, `010`..`013` | `zcode` 实网调用连通性待 T06 迁移后验证；`logins.json` 中存在 2 个有效 `API key`（Pro/Max）需确认导入顺序或主用 Key | 作为路由组迁移与硬编码清理范围事实源 | `[rd]`/`[qa]` 在 T06 核实 |
| `SRC-04` | `/tmp/opencode/pcc-ux-audit/backend-facts.md`（`2026-12-02` 只读核查） | 实测确认：`gateway.ts:169` 仅精确匹配 `modelAlias`/`name`，直连 `pcc/group/normal` 返回 404；`claude.ts` 未清理 `modelPicker`；`pi.ts:130-131` 将 `openai/gpt-6.2-sol` 误截成 `pcc/gpt-6.2-sol` 且漏改 `jevRouter`/`compaction` | `REQ-PCCUX-pcc-005`, `010`, `011`, `012` | 无 | 作为网关兼容与适配器修复事实源 | `[rd]` 已核对 |
| `SRC-05` | `paseo-control-center/GLOSSARY.md`（基线 `3b71370`） | 定义核心术语：Managed CLI、Client Adapter、Takeover Snapshot、Credential Vault、Upstream Account、Routing Group、Protocol Bridge、MCP Hub Endpoint、Skill Link、Managed Hook、Protected Hook Group | 全文 | 英文术语作为代码/内部标识保留，UI 文案按 P2 统一为中文 | 遵循仓内语言规范 | 全员 |

### 0.2 用户正式确认记录（Gate 1 批准凭证）

> **确认时间**：`2026-12-02 17:45 +08:00`（用户主会话正式回复，Gate 1：`Approved`）
> **已确认范围与选型摘要**：
> 1. **页面布局选型（痛点一）**：采纳**方案 A（顶栏 5-Tab + Tab 内二级子分段 + 弹窗/抽屉表单）**，精简顶栏（标题 + 端口运行态徽章 + 单一统一刷新 + 诊断抽屉入口 + 导入配置，移除底部常驻折叠诊断栏与各 Tab 重复刷新按钮），将「工具接管」独立为第 2 个一级 Tab（`模型与路由` · `工具接管` · `MCP 服务` · `Skills` · `Hooks`），`模型与路由` 内设 `上游账号` | `路由组` | `OAuth 授权` 三段胶囊切换，新增/编辑账号与路由组全部收进弹窗/抽屉。
> 2. **路由组优化与 Magpie `normal`/`simple` + `zcode` 迁移（痛点二）**：前端补齐 `groupId` 原地编辑、成员上下重排、可视化成员编排器、实时健康/冷却态、试跑验证按钮、删除二次确认与「从 Magpie 导入路由组」入口；后端修复 `providersUpsertGroupRpc` 幽灵 `accountId` 放行漏洞、新增 `pcc.providers.test_group` 试跑/诊断 RPC、支持 `disabled` 可选开关、`gateway.ts` 兼容剥离请求侧 `pcc/` 前缀、扩展 `imports/` 支持读取 Magpie `groups` 与 `plugin-providers.json` + `logins.json`（如 `zcode` API Key）安全导入 Vault；T06 执行本机 `zcode` 入 Vault 与 `normal` / `simple` 路由组迁移。
> 3. **Agent 配置接管与修改预览升级（痛点三）**：后端以真正的 LCS/Myers Unified Diff 替代 `buildRedactedDiff` 行号硬对齐（`@@` hunk 头、3 行上下文、增删计数、脱敏计数、维度标签、结构化摘要 `summaryItems`），实现原生 TOML 保格式脱敏，新增 Hooks 编辑保存前预览 RPC，向后兼容 `PreviewFileDiffSchema.redactedDiff`；前端 `TakeoverModal` 升级为结构化摘要头 + 三模式切换（`结构化摘要 + Diff` | `仅 Diff` | `修改前后对比`）+ 可折叠文件手风琴 + 双栏行号红绿着色 Unified Diff + 有界滚动区 + `PREVIEW_STALE` 弹窗内「重新预览」按钮。
> 4. **写死 Magpie 模型排查与清理（全项授权）**：代码层增强 `claude.ts`、`pi.ts`、`opencode.ts`；本机运行态配置（T06 修改前全量备份）清理 Claude Code、Pi Agent、Pi 关联调用方（`title-generation.json`、`knowledge-capture.md`、`DESIGN.md`、`pi_runner.py`）、OpenCode（含归档/禁用 `magpie-models.js`）以及未接管项 `~/.paseo/config.json:310`、`~/.zshrc:314-316` & `~/.zprofile:29-30`（更新注释与指向 PCC `3460`，绝不泄露或删除有效凭据）。
> 5. **全插件 P0 / P1 / P2 全面优化**：全站破坏性删除/清空二次确认；预设触发 OAuth 自动切换聚焦与有界轮询（2s/最多 90s）；`McpTab` 工具禁用改为基于已发现工具的可搜索勾选矩阵（保留手输兜底）且策略行默认折叠；`SkillsTab` 增加搜索、状态筛选与默认折叠 5-CLI 明细；`HooksTab` 升级结构化表单 + Diff 预览 + 清空确认；抽取 `client/shell/tokens.ts` 统一设计 Token，全站状态徽标统一中文。

---

## 1. 业务问题、目标与范围

### 1.1 现状与目标

- **当前行为**：用户打开 Control Center 后，界面为单页纵向堆叠的长条结构——`ProvidersTab` 将账号池、超长预设/模型表单、OAuth 卡片、路由组列表与表单全部展开，且所有 Tab 底部常驻 6 张「工具接管」卡片与折叠诊断栏；路由组不支持编辑、排序、试跑或导入，且后端允许幽灵账号写入、网关遇到 `pcc/` 前缀直接 404；`TakeoverModal` 预览将 Codex TOML 强转为 JSON 且行号错位无着色；同时 Magpie `normal`/`simple`、`zcode` 及多处硬编码 `magpie/*` 仍残留在客户端配置与代码中，阻塞 Magpie 彻底退场。
- **业务问题**：
  1. 信息架构过重、表单常驻，用户定位“当前状态/常用操作”与跨 CLI 接管需要长距离滚动，窄窗体验差且视觉风格分裂；
  2. 路由组不可编辑、成员依赖手写 ID 且可能写入无效成员，无法平滑承接 Magpie 的 `normal`/`simple` 路由习惯；
  3. 接管/改写配置文件前无法看清精确改动与脱敏前后对照，`PREVIEW_STALE` 后需关窗重来，降低配置修改信心；
  4. 本机各 CLI 与插件仍硬编码 `magpie/group/*` 或缺失 `zcode` 账号，导致切到 PCC 后出现 `MODEL_NOT_ROUTABLE` 404 或错误模型引用。
- **期望结果**：Control Center 成为结构清晰、首屏紧凑、可安全预览与一键迁移的统一本地控制面；用户可从 Magpie 一键或无缝迁移 `zcode` 与 `normal`/`simple` 路由组并试跑验证，通过高精度着色 Diff 放心接管 6 大目标，本机所有调用方统一切换至 PCC `127.0.0.1:3460` 且无任何凭据泄露。

| 目标 ID | 成功指标与计算口径 | 当前基线 / 来源 | 目标值与单位 | 观察窗口与样本条件 | 关联 REQ/AC / 责任人 |
| --- | --- | --- | --- | --- | --- |
| `GOAL-01` | 首屏可交互可达性与Tab切换效率：主操作/账号/路由/接管均可在对应 Tab 独立完成，无常驻跨 Tab 底部矩阵拖累 | `ControlCenterScreen` 底部常驻 6 卡 + `ProvidersTab` 常驻大表单（`SRC-02`） | `5` 个独立一级 Tab + 表单全部弹窗化（非激活表单占用 `0` 高度） | 真浏览器 E2E（1280×800 与 390×844） | `REQ-PCCUX-pcc-001`..`003` / `[fe]` |
| `GOAL-02` | 路由组配置闭环与迁移可用性：支持增删改排试停与 `normal`/`simple` + `zcode` 迁移 | 0 个路由组、不支持编辑/排序/试跑、`zcode` 缺失（`SRC-03`） | `normal` / `simple` 在 PCC `100%` 可路由命中，幽灵成员拦截率 `100%` | 单元测试 + E2E + T06 本机迁移验收 | `REQ-PCCUX-pcc-004`..`006` / `[rd]`+`[fe]` |
| `GOAL-03` | 配置变更预览准确度：JSON/TOML/Hooks 预览格式保真、行级对齐、红绿着色与零明文泄露 | 下标行对齐、TOML 转 JSON、单色纯文本（`SRC-02`） | `0` TOML→JSON 强转、`0` 假性错位偏移、`0` 明文凭据回显 | 单元测试（LCS/TOML/Redactor）+ 真浏览器 E2E | `REQ-PCCUX-pcc-007`..`009` / `[rd]`+`[fe]` |
| `GOAL-04` | 硬编码 Magpie 残留清除率：代码适配器逻辑修复 + 授权本机配置清理 | 10+ 处本机配置与 3 个适配器残留（`SRC-03`/`04`） | 本期授权清单 `100%` 完成清理与全量备份，且不误删有效凭据 | 适配器单测 + T06 本机核验清单 | `REQ-PCCUX-pcc-010`..`013` / `[rd]` |
| `GOAL-05` | P0/P1/P2 全站体验一致性：高危操作确认、OAuth 自动轮询、Token 统一、全中文状态徽标 | 删除无确认、无轮询、10 份独立样式、中英文混杂（`SRC-02`） | 破坏性操作确认覆盖率 `100%`，状态徽标中文统一率 `100%` | 真浏览器 E2E（0 consoleErrors / 0 几何溢出） | `REQ-PCCUX-pcc-014`..`020` / `[fe]` |

### 1.2 范围与明确不做

| 范围项 | 本期包含 | 本期不包含 | 对外可见变化 / 兼容约束 | 关联 REQ / 决策来源 |
| --- | --- | --- | --- | --- |
| UI 信息架构与视觉规范 | 方案 A（5-Tab、精简顶栏、诊断抽屉、`模型与路由` 3 段胶囊、弹窗表单）、共享 `tokens.ts`、全中文状态标签 | 不新增第 6 个顶层路由或第二个侧边栏入口；不改动宿主主题色注入机制 | 保留既有 `PCC_SCREEN_ID` 深链入参 `params.tab`（兼容老值并新增 `"takeover"`） | `REQ-PCCUX-pcc-001`..`003`, `019`, `020`（`SRC-01`） |
| 路由组与网关路由 | 幽灵账号拦截、路由组编辑/重排/停用/试跑、Magpie 路由组与 `zcode` 导入、`gateway.ts` 兼容剥离 `pcc/` 前缀 | 暂不实现 `weighted`/`round-robin`/语义规则分类器 `smart-auto`（保持顺序 Failover 模型） | `RoutingGroupViewSchema` 新增 `disabled` 为可选字段（默认 `false`），向后兼容既有持久化数据 | `REQ-PCCUX-pcc-004`..`006`（`SRC-01`/`04`） |
| 预览与 Diff 体验 | LCS/Myers Unified Diff、原生 TOML 保格式脱敏、结构化 `summaryItems`、Hooks 保存前预览、`TakeoverModal` 多模式着色与弹窗内「重新预览」 | 不提供在预览弹窗内直接逐行手工编辑原始 JSON/TOML 文本；不支持按单行部分应用 | `PreviewFileDiffSchema` 保留既有 `redactedDiff` 字符串字段，新增字段全部为可选以保契约兼容 | `REQ-PCCUX-pcc-007`..`009`（`SRC-01`） |
| 适配器与本机迁移（T06） | 修复 `claude.ts`/`pi.ts`/`opencode.ts`；在 T06 执行 `zcode` 入 Vault、`normal`/`simple` 建组与授权清单内的本机配置清理 | **严禁在编码前的文档阶段触碰本机配置**；不强行停用或卸载 `magpie` 进程；不删改用户历史测试脚本或有效 API Key | T06 修改任意本机文件前必须先完整备份（Takeover Snapshot 或 `.bak-pcc-overhaul-*`） | `REQ-PCCUX-pcc-010`..`013`（`SRC-01`/`03`） |
| P0/P1/P2 模块增强 | 全站删除/清空二次确认、OAuth 聚焦与有界轮询、`McpTab` 工具矩阵勾选与策略折叠、`SkillsTab` 搜索筛选折叠、`HooksTab` 结构化编辑与预览 | 不更改 MCP Hub 底层传输协议、不改变 `herdr`/`external-unknown` 只读锁策略、不重构 `QuickImportModal` 后端扫描语义 | 保持现有 RPC 名称与兼容别名不变；增强项沿用 Paseo `theme.colors.*` 与双端容器规范 | `REQ-PCCUX-pcc-014`..`020`（`SRC-01`/`02`） |

涉及端与服务归属：`paseo-control-center` 客户端（`client/shell/`、`client/tabs/*`）、`paseo-control-center` 服务端（`server/core/adapters/`、`server/modules/providers/`、`server/modules/imports/`、`server/modules/hooks/`）、共享契约（`shared/`）以及 T06 授权的本机运行态配置文件（非代码仓库文件）。

---

## 2. 用户、角色、权限与术语

### 2.1 角色及权限边界

| 角色 / 范围 | 允许入口与操作 | 资源可见范围 | 条件与禁止操作 | 失效/越权后的业务行为 | AC |
| --- | --- | --- | --- | --- | --- |
| 本机开发者（Paseo 客户端操作者） | 通过 Paseo 侧边栏 `Control Center` 入口访问 5 个 Tab、弹窗表单、诊断抽屉、接管/还原、导入与退场自检 | 仅本机 `~/.paseo/control-center/` 状态与 6 个受管 CLI 配置；所有凭据仅见掩码 | 禁止查看或导出 Vault 明文凭据；禁止修改 `herdr`/`external-unknown` 受保护 Hook 组；禁止在未确认时直接覆盖存在语法错误的配置 | Vault 凭据永不回传前端；受保护 Hook 组在 UI 禁用编辑/清空，后端返回结构化拒绝码；语法错误阻断预览接管 | `AC-PCCUX-pcc-007`, `009`, `014`, `018` |
| 本地受管 CLI / 调用方（Gateway & MCP 客户端） | 通过 `127.0.0.1:<activePort>`（默认 `3460`）调用 LLM 网关（含 `group/*` 与 `pcc/group/*`）及 `/mcp/<agentId>` | 仅获授权启用的账号、路由组及对应端点策略放行的 MCP 工具 | 必须携带本地网关 Bearer Token；禁用或未就绪路由组/账号禁止路由转发 | 无效/缺失 Token 返回 401；路由组禁用或无可用成员返回明确错误（404 `MODEL_NOT_ROUTABLE` 或 503 `ALL_CANDIDATES_UNAVAILABLE`） | `AC-PCCUX-pcc-004`, `005` |

### 2.2 统一业务语言

| 中文术语 | 统一标识 | 定义 / 取值域 / 时间语义 | 权威业务归属 | 既有词表与差异 |
| --- | --- | --- | --- | --- |
| 上游账号 | `UpstreamAccount` | 含 `api_key` 或 `oauth` 凭据的单条上游模型身份，状态四态中文统一为：`正常` (`active`)、`冷却中` (`cooldown`)、`凭据过期` (`auth_expired`)、`已禁用` (`disabled`) | Providers 模块 | 对齐 `GLOSSARY.md`；将原英文 UI 状态文案统一中文化 |
| 路由组 | `RoutingGroup` | 将客户端请求别名（如 `group/normal`）映射到有序上游成员列表的逻辑池，含可选停用态 `disabled`（默认 `false`） | Providers 模块 | 对齐 `GLOSSARY.md` |
| 幽灵成员 | `MissingAccountMember` | 路由组成员中引用了不存在于当前账号列表的 `accountId`；保存时必须拦截，禁止写入配置 | Providers 模块 | 本期修复 P0 漏洞新增校验口径 |
| 统一差异预览 | `UnifiedRedactedDiff` | 基于 LCS/Myers 行比对算法生成的标准 `@@` hunk 格式（带 3 行上下文、行号与脱敏后语义），TOML 保持 TOML 原生语法 | Core Takeover / Hooks | 替代原下标行硬对齐伪 Diff |
| 结构化变更摘要 | `PreviewSummaryItem` | 面向人类可读的字段级变更条目列表（操作类型 `add`/`modify`/`remove`、目标路径/节、脱敏前后值摘要、所属维度） | Core Takeover / Hooks | 本期新建结构化预览语义 |
| 诊断抽屉 | `DiagnosticsDrawer` | 收纳运行态重启、Token 轮换、Magpie 退场状态概览与快照恢复入口的按需抽屉/弹窗 | Shell | 替代原页面底部常驻折叠诊断栏 |

---

## 3. 业务旅程与可观察状态

### 3.1 核心业务协作流程（路由组迁移、预览与接管闭环）

```mermaid
flowchart LR
    U["用户"] --> T1["打开模型与路由 -> 路由组"]
    T1 --> IMP["触发从 Magpie 导入或新建编辑路由组"]
    IMP --> V{"校验成员存在且凭据就绪?"}
    V -->|不满足| ERR["提示具体缺失/未配置凭据成员并阻止保存"]
    V -->|满足| SAVE["保存路由组（支持禁用开关与顺序编排）"]
    SAVE --> TEST["点击试跑验证（干跑/探测）"]
    TEST --> OK{"候选链命中且健康?"}
    OK -->|否| ADJ["查看跳过原因并调整成员顺序/账号"]
    OK -->|是| TK["切至工具接管 Tab -> 预览接管"]
    TK --> PV["查看结构化摘要 + 着色 Unified Diff（TOML 保格式）"]
    PV --> ST{"文件被外部修改导致 PREVIEW_STALE?"}
    ST -->|是| RP["弹窗内点击重新预览刷新锚点"]
    RP --> PV
    ST -->|否| CF["确认接管写入（先快照后原子写）"]
    CF --> RET["Hooks/退场自检确认 Magpie 零残留"]
```

| 旅程步骤 | 角色 / 触发条件 | 输入与可见内容 | 系统业务动作 / 用户反馈 | 中断、重入或撤销规则 | REQ/AC |
| --- | --- | --- | --- | --- | --- |
| 1. 信息架构导航 | 用户打开 Control Center | 精简顶栏 + 5 个一级 Tab | 仅渲染当前激活 Tab，弹窗表单按需打开，不加载底部常驻 6 卡矩阵 | 切换 Tab 保留当前筛选或提示未保存弹窗；支持 `params.tab` 直达 | `REQ-PCCUX-pcc-001`..`003` / `AC-PCCUX-pcc-001`..`003` |
| 2. Magpie 导入与路由编排 | 用户点击「从 Magpie 导入」或编辑路由组 | 选择 `zcode` / `normal` / `simple`，在编排器下拉选账号与模型、上下排序 | 校验账号存在与凭据就绪；写入 Vault 与配置；展示成员实时中文健康徽标 | 关闭弹窗丢弃未提交草稿；导入按幂等键判重或提示冲突 | `REQ-PCCUX-pcc-004`, `006` / `AC-PCCUX-pcc-004`, `006` |
| 3. 路由组试跑验证 | 用户点击路由组「试跑验证」 | 选择干跑解析或实际探测首条可用成员 | 展示候选链命中账号、被跳过成员及原因（`冷却中`/`已禁用`/`凭据过期`/`缺少凭据`/`地址非法`） | 仅只读解析或发送单次轻量探测，不改变账号停用状态 | `REQ-PCCUX-pcc-004`, `005` / `AC-PCCUX-pcc-004`, `005` |
| 4. 预览与接管 / Hooks 编辑 | 用户点击「预览接管」或「预览并保存 Hooks」 | 摘要头（文件数/增删行/脱敏数）、三模式切换、折叠分文件着色 Diff | 后端生成带上下文的 LCS Diff 与原生 TOML 脱敏文本；`PREVIEW_STALE` 时弹窗内提供「重新预览」 | 取消弹窗零磁盘写入；确认后先写 Snapshot 再原子覆盖，支持一键还原 | `REQ-PCCUX-pcc-007`..`009`, `018` / `AC-PCCUX-pcc-007`..`009`, `018` |

### 3.2 有 UI 时的交互状态（弹窗表单 / 接管预览 / OAuth 轮询）

适用性：适用于所有弹窗表单（账号/路由组/导入）、`TakeoverModal` / Hooks Diff 预览弹窗及 OAuth 授权会话。

```mermaid
stateDiagram-v2
    state "就绪可编辑" as Ready
    state "预览或校验中" as Validating
    state "预览已过期(PREVIEW_STALE)" as Stale
    state "提交写入中" as Submitting
    state "已完成" as Done
    state "拒绝或失败(保留输入)" as Rejected
    [*] --> Ready
    Ready --> Validating: 点击保存/预览/试跑
    Validating --> Ready: 预览成功等待确认
    Validating --> Rejected: 校验/解析错误
    Ready --> Submitting: 确认执行
    Submitting --> Done: 成功落盘并刷新状态
    Submitting --> Stale: 锚点漂移 PREVIEW_STALE
    Stale --> Validating: 弹窗内点击重新预览
    Submitting --> Rejected: 写入或校验失败(保留现场)
    Rejected --> Ready: 用户修正输入
```

### 3.3 业务对象生命周期（路由组与 OAuth 授权轮询）

适用性：路由组启停态与 OAuth 授权有界轮询状态机。

```mermaid
stateDiagram-v2
    state "启用中(可路由)" as GroupEnabled
    state "已禁用(不暴露目录不路由)" as GroupDisabled
    [*] --> GroupEnabled: 新建(默认 disabled=false)
    GroupEnabled --> GroupDisabled: 用户停用路由组
    GroupDisabled --> GroupEnabled: 用户启用路由组
```

```mermaid
stateDiagram-v2
    state "授权进行中(每2s轮询)" as Polling
    state "授权成功(自动刷新账号)" as Success
    state "授权失败或取消" as Failed
    state "轮询超时(90s停止自动轮询)" as TimedOut
    [*] --> Polling: 预设/按钮发起 OAuth
    Polling --> Success: 轮询返回完成态(清理timer)
    Polling --> Failed: 轮询返回失败/取消(清理timer)
    Polling --> TimedOut: 达到90s上限(清理timer,保留手动检查)
    TimedOut --> Success: 用户手动点检查状态确认完成
```

---

## 4. 功能需求与业务规则

### 4.1 需求条目

| REQ ID | 用户/调用方与业务场景 | 必须满足的业务行为 | 优先级及依据 | 约束 / 依赖 / 不做事项 | 来源 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-PCCUX-pcc-001` | 操作者在主控台浏览顶栏 | 精简顶栏为「标题 + 端口运行态徽章 + 单一统一刷新 + 诊断抽屉入口 + 导入配置」，移除各 Tab 内重复刷新按钮，移除底部常驻折叠诊断栏 | P1（`SRC-01`/`02`） | 窄窗下诊断与导入入口保持可达不溢出；不增加第二个侧边栏入口 | `SRC-01`, `SRC-02` | `AC-PCCUX-pcc-001` |
| `REQ-PCCUX-pcc-002` | 操作者在主控台切换模块 | 一级导航升级为 5 个 Tab：`模型与路由` · `工具接管` · `MCP 服务` · `Skills` · `Hooks`；将原常驻底部的 6 目标接管矩阵独立迁入 `工具接管` Tab | P1（`SRC-01`/`02`） | 兼容 `params.tab`（`"providers" \| "takeover" \| "mcp" \| "skills" \| "hooks"`）；未激活 Tab 不在底部占位 | `SRC-01`, `SRC-02` | `AC-PCCUX-pcc-002` |
| `REQ-PCCUX-pcc-003` | 操作者在 `模型与路由` Tab 管理资源 | Tab 内设二级胶囊分段 `上游账号` \| `路由组` \| `OAuth 授权`；新增/编辑账号与路由组全部改为弹窗/抽屉，平时默认收起 | P1（`SRC-01`/`02`） | 关闭弹窗不破坏未提交态提示或安全重置；`ProviderPresetPicker` 与 `ProviderModelsSection` 在弹窗内保持完整功能 | `SRC-01`, `SRC-02` | `AC-PCCUX-pcc-003` |
| `REQ-PCCUX-pcc-004` | 操作者配置与维护路由组 | 前端支持原地编辑（传 `groupId`）、成员上下重排、可视化成员编排器（账号下拉 + 上游模型下拉，禁手写 `accountId:model`）、成员中文实时健康/冷却态展示、试跑验证按钮、启停开关、`删除` 二次确认及「从 Magpie 导入路由组」入口；后端修复幽灵 `accountId` 放行漏洞、新增 `pcc.providers.test_group`、支持 `disabled` 可选字段 | P0/P1（`SRC-01`/`02`） | 保持顺序 Failover 模型；成员缺失或无可用凭据时拒绝保存；`disabled` 默认 `false` 向后兼容 | `SRC-01`, `SRC-02` | `AC-PCCUX-pcc-004` |
| `REQ-PCCUX-pcc-005` | LLM 客户端直连网关调用路由组 | `gateway.ts` 兼容剥离请求侧 `pcc/` 前缀（如 `pcc/group/normal` → `group/normal`）后匹配路由组与账号模型；已禁用路由组（`disabled: true`）不暴露于 `/v1/models`、`/v1beta/models` 且不参与路由匹配 | P0（`SRC-01`/`04`） | 不自动剥离上游模型名内的 `:max` 变体后缀（以免误伤上游原生模型命名）；剥离仅作用于请求侧 `pcc/` 前缀 | `SRC-01`, `SRC-04` | `AC-PCCUX-pcc-005` |
| `REQ-PCCUX-pcc-006` | 操作者从 Magpie 迁移 `zcode` 与 `normal`/`simple` 路由组 | 扩展 `server/modules/imports/` 支持读取 Magpie `groups`（含 `normal`/`simple`）及 `plugin-providers.json` + `logins.json`（提取 `zcode` API Key 安全入 Vault 并在预览时全程脱敏）；提供向导式/一键导入能力 | P1（`SRC-01`/`03`） | 预览阶段绝不向前端返回明文 API Key；忽略未启用或未知格式 OAuth 凭据并清晰标示原因 | `SRC-01`, `SRC-03` | `AC-PCCUX-pcc-006` |
| `REQ-PCCUX-pcc-007` | 服务端生成配置预览 Diff | 后端以 LCS/Myers 算法替代下标行硬对齐（输出标准 `@@` hunk 头、3 行上下文、精确增删行数、脱敏计数、维度标签 `providers`/`mcp` 与结构化字段摘要 `summaryItems`）；实现原生 TOML 保格式脱敏（保留注释、节与原始语法，禁转 JSON）；为 Hooks 编辑新增保存前预览 RPC | P0/P1（`SRC-01`/`02`） | `PreviewFileDiffSchema` 保留既有 `redactedDiff` 向后兼容；未知格式仍严禁回显原文；脱敏必须经过 `Redactor` 兜底 | `SRC-01`, `SRC-02` | `AC-PCCUX-pcc-007` |
| `REQ-PCCUX-pcc-008` | 操作者在 `TakeoverModal` 或 Hooks 预览弹窗审查改动 | 展示结构化变更摘要头（文件数/增删行/脱敏数/快照路径提示）+ 三视图切换（`结构化摘要 + Diff` \| `仅 Diff` \| `修改前后对比`）+ 可折叠文件手风琴卡片 + 双栏行号红绿着色 Unified Diff + 独立有界滚动区 | P1（`SRC-01`/`02`） | 配色复用 `theme.colors.*`（`statusSuccess`/`statusDanger` 等），深浅主题自动适配 | `SRC-01`, `SRC-02` | `AC-PCCUX-pcc-008` |
| `REQ-PCCUX-pcc-009` | 预览后目标文件被外部进程改写 | `TakeoverModal` 收到 `PREVIEW_STALE` 错误时，弹窗内禁用「确认」并在错误横幅旁直接展示「重新预览」按钮，点击原地重新拉取最新锚点与 Diff | P0（`SRC-01`/`02`） | 无需关闭弹窗；重试期间防止并发重复点击 | `SRC-01`, `SRC-02` | `AC-PCCUX-pcc-009` |
| `REQ-PCCUX-pcc-010` | `claude.ts` 接管 Claude Code | `buildNextSettings` 接管时同步清理或更新 `modelPicker.options` 与 `env.CLAUDE_CODE_MODEL_CAPABILITIES` 中的旧 `via magpie` / 未纳管 Magpie 模型残留 | P1（`SRC-01`/`04`） | 保留用户已有 `hooks`、`permissions` 等无关字段；接管前快照确保可字节级还原 | `SRC-01`, `SRC-04` | `AC-PCCUX-pcc-010` |
| `REQ-PCCUX-pcc-011` | `pi.ts` 接管 Pi Agent | 修复 `buildNextSettings` 中 `defaultModel` 错拼 bug（不再把 `openai/gpt-6.2-sol` 误切为 `pcc/gpt-6.2-sol`）；同步改写 `jevRouter.options`、`jevRouter.fallback` 与 `compaction.modelOverrides` 中的 `magpie/group/*` → `pcc/group/*`；`buildNextModels` 优先从 PCC 实际路由组与账号同步 `pcc.models`（而非盲目克隆 `magpie.models`），并支持清理旧 `providers.magpie` | P0/P1（`SRC-01`/`04`） | `pcc.models` 不依赖未纳管 Magpie 文件存在；接管前完整备份 `models.json`/`settings.json`/`mcp.json` | `SRC-01`, `SRC-04` | `AC-PCCUX-pcc-011` |
| `REQ-PCCUX-pcc-012` | `opencode.ts` 接管 OpenCode | 同步清理/处理残留 `provider.magpie` / `mcp.magpie` 及模型指针（`model` 与 `agents.*.model`/`agent.*.model`）对齐 PCC 实际路由组或账号模型 | P1（`SRC-01`/`04`） | 保留用户其他自定义 `provider` 与 `agent` 字段；兼容 `agents` 与 `agent` 双键 | `SRC-01`, `SRC-04` | `AC-PCCUX-pcc-012` |
| `REQ-PCCUX-pcc-013` | T06 执行本机运行态配置迁移与清理（仅在 T06 执行） | 将 `~/.config/magpie/logins.json` 中有效 `zcode` API Key 脱敏入 PCC Vault，建 `zcode` 账号及 `normal` (`Kimi Code/k3.1-pro` → `ZCode/GLM-5.4`) 与 `simple` (`ZCode/GLM-5.3-Flash`) 路由组；备份后清理本机授权清单中 Claude/Pi/Pi 调用方/OpenCode（含归档或禁用 `magpie-models.js`）/`~/.paseo/config.json:310`/`~/.zshrc:314-316` & `~/.zprofile:29-30` | P1（`SRC-01`/`03`） | **严禁在文档阶段修改本机配置**；修改前全量备份；绝不泄露或删除有效凭据；Shell RC 仅更新注释与指向 PCC `3460` | `SRC-01`, `SRC-03` | `AC-PCCUX-pcc-013` |
| `REQ-PCCUX-pcc-014` | 全站破坏性删除/清空操作 | 删除账号、删除路由组、删除 MCP 上游、清空整组 CLI Hooks 统一接入二次确认弹窗；删除账号时弹窗显式列出受影响的路由组名称 | P1（`SRC-01`/`02`） | 取消确认零副作用；支持键盘 `Escape` 关闭确认弹窗 | `SRC-01`, `SRC-02` | `AC-PCCUX-pcc-014` |
| `REQ-PCCUX-pcc-015` | 预设内或 OAuth 面板发起 OAuth 授权 | 在预设选择器点击 OAuth 登录时自动切换至 `OAuth 授权` 子分段并聚焦活跃会话卡；授权进行中启用有界自动轮询（每 `2s`、最多 `90s`），终态或卸载立即清理定时器，成功后自动刷新账号列表 | P1（`SRC-01`/`02`） | 超时后停止自动轮询并保留「检查状态」手动按钮；严禁泄漏定时器 | `SRC-01`, `SRC-02` | `AC-PCCUX-pcc-015` |
| `REQ-PCCUX-pcc-016` | 操作者在 `McpTab` 管理端点工具权限 | 端点策略行默认折叠；禁用工具配置升级为基于上游已发现 `tools` 列表的可搜索勾选芯片矩阵，同时兼容保留手动输入兜底（防未连接上游或自定义工具名丢失） | P1（`SRC-01`/`02`） | 保持与后端 `pcc.mcp.set_tool_policy` 并发/编辑保护状态机兼容 | `SRC-01`, `SRC-02` | `AC-PCCUX-pcc-016` |
| `REQ-PCCUX-pcc-017` | 操作者在 `SkillsTab` 浏览 5-CLI 链接状态 | 新增关键词搜索输入框 + 状态筛选胶囊（`全部` / `已链接` / `异常或冲突`）；单个 Skill 卡片默认折叠 5-CLI 状态明细，点击展开 | P1（`SRC-01`/`02`） | 保留卡片主操作与文档编辑入口可达 | `SRC-01`, `SRC-02` | `AC-PCCUX-pcc-017` |
| `REQ-PCCUX-pcc-018` | 操作者在 `HooksTab` 编辑 CLI 本地 Hook 组 | 将 CLI 本地 Hook 编辑器升级为结构化条目表单（事件、matcher、命令/脚本等），保留「高级 JSON」切换模式；保存前统一弹出 Diff 预览确认框，清空整组接入二次确认 | P1（`SRC-01`/`02`） | `herdr` 与 `external-unknown` 组维持只读硬锁，禁止编辑与清空 | `SRC-01`, `SRC-02` | `AC-PCCUX-pcc-018` |
| `REQ-PCCUX-pcc-019` | 全插件视觉规范与弹窗统一（P2） | 抽取共享设计 Token（`client/shell/tokens.ts`），收敛 10 份独立 `StyleSheet` 的圆角/字号/间距/响应式断点（`compact \|\| width < 640`）；收敛 `QuickImportModal` 与通用弹窗容器；所有状态徽标统一中文 | P2（`SRC-01`/`02`） | 全部颜色值继续读取 `theme.colors.*`，不引入硬编码浅/深色 hex（Web `<dialog>` 遮罩统一规范） | `SRC-01`, `SRC-02` | `AC-PCCUX-pcc-019` |
| `REQ-PCCUX-pcc-020` | 工程可维护性与注释纪律 | 业务代码修改遵守最小必要范围、复用既有 HTTP/脱敏/存储组件、禁止过度设计，每一行新增或修改代码附清晰中文注释说明原因、背景与影响范围 | P1（项目红线） | 无额外重构 | 全局规则 | `AC-PCCUX-pcc-020` |

### 4.2 字段与组合规则

| REQ / 规则 ID | 业务字段/概念 | 必填条件 / 默认语义 | 合法域与边界 / 单位 | 空、缺失、重复、历史值处理 | 违反时业务结果 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-PCCUX-pcc-004` | `RoutingGroup.members` | 允许空数组仅用于草稿或提示（前端至少引导选 1 成员）；每项含 `accountId`、`upstreamModel` | `accountId` 必须存在于 `providers.accounts` 且具备可用凭据；`upstreamModel` 非空 | 不存在 `accountId` 严禁跳过校验；无凭据账号（非 `loopback-none`）拒绝加入 | 返回 `INVALID_MEMBER_ACCOUNT` 或 `API_KEY_REQUIRED` 并阻止落盘 | `AC-PCCUX-pcc-004` |
| `REQ-PCCUX-pcc-004` | `RoutingGroup.disabled` | 可选字段，省略或历史数据缺失视为 `false`（启用） | 布尔值 `true \| false` | 历史持久化无该字段自动视作 `false` 向后兼容 | 校验失败拒绝保存 | `AC-PCCUX-pcc-004` |
| `REQ-PCCUX-pcc-005` | Gateway `requestedModel` | 非空字符串 | 若以 `pcc/` 开头，仅剥离最前一层 `pcc/` 前缀 | 空串或剥离后为空返回 404 `MODEL_NOT_ROUTABLE`；内部 `:max` 后缀保持原样 | 未命中任何启用路由组或启用账号模型返回 404 | `AC-PCCUX-pcc-005` |
| `REQ-PCCUX-pcc-007` | `PreviewFileDiff` 扩展字段 | `path`/`existed`/`willCreate`/`redactedDiff` 必填；新增 `dimension`/`summaryItems`/`addedLines`/`removedLines`/`redactedCount`/`format` 可选 | `addedLines`/`removedLines`/`redactedCount` 为非负整数 | 旧消费方仅读 `redactedDiff` 时保持兼容 | Schema 校验保护，不输出明文凭据 | `AC-PCCUX-pcc-007` |
| `REQ-PCCUX-pcc-015` | OAuth 轮询参数 | 启动授权后自动激活 | 间隔 `2000ms`、总时长上限 `90000ms`（最多 `45` 次） | 达到终态或组件卸载立即 `clearTimeout`/`clearInterval` | 超时后转入手动检查态，不再发后台轮询 | `AC-PCCUX-pcc-015` |

---

## 5. 异常与恢复口径

| 场景 / REQ | 业务触发条件 | 已确定结果还是结果未知 | 用户/调用方反馈与文案 | 输入/结果保留、重试与补救规则 | 权限/审计要求 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| 路由组含幽灵账号或无凭据账号（`REQ-PCCUX-pcc-004`） | `upsert_group` 提交不存在的 `accountId` 或未配 API Key 的账号 | 明确拒绝 | 展示中文错误提示并指出具体成员/账号标签 | 弹窗保留用户输入，允许更换成员或补齐凭据后重提 | 不落盘、不发事件 | `AC-PCCUX-pcc-004` |
| 接管提交时目标文件被外部变更（`REQ-PCCUX-pcc-009`） | `cliTakeover` 锁内 SHA-256 与预期锚点不一致返回 `PREVIEW_STALE` | 明确拒绝（零磁盘修改） | 弹窗红色横幅提示文件已变化，展示弹窗内「重新预览」按钮，禁用「确认接管」 | 点击「重新预览」原地刷新预览并重新解锁确认按钮 | 不写入 snapshot/config | `AC-PCCUX-pcc-009` |
| 路由组试跑目标上游超时或不可达（`REQ-PCCUX-pcc-004`） | `test_group` 探测上游连接超时、HTTP 4xx/5xx | 仅读探测失败（无配置修改副作用） | 在路由组卡片或试跑结果区展示命中链路、跳过原因及脱敏错误摘要 | 允许用户调整成员优先级或停用故障成员后再次试跑 | 响应经 `Redactor` 脱敏 | `AC-PCCUX-pcc-004` |
| OAuth 轮询达 90s 上限仍未完成（`REQ-PCCUX-pcc-015`） | 用户未在 90s 内完成浏览器回调 | 结果未知（授权可能仍在进行） | 提示「自动轮询已暂停，完成浏览器登录后请点击检查状态」 | 保留活跃会话信息与手动「检查状态」按钮，不自动销毁 OAuth 会话 | 无明文 Token 回传 | `AC-PCCUX-pcc-015` |
| T06 本机配置迁移写入异常（`REQ-PCCUX-pcc-013`） | 某配置文件写盘失败或 JSON/TOML 异常 | 明确部分失败 | 停止后续同目标清理，报错定位至具体文件路径与原因 | 立即依据修改前已落盘的全量备份快照恢复原文件 | 备份目录/文件保持受限权限，日志零明文 Key | `AC-PCCUX-pcc-013` |

---

## 6. 可量化非功能需求

| REQ ID / 类别 | 场景与负载 | 指标 / 单位 / 分位或统计定义 | 目标与容差 | 测量环境/窗口/样本与方法 | 来源/约束 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-PCCUX-pcc-007` / 性能与交互响应 | `TakeoverModal` / Hooks Diff 预览单文件不超过 5,000 行 | LCS Diff + 脱敏计算耗时 | 单文件 `<= 100 ms`（超过行数阈值保护不卡死主线程） | Node.js 单元测试定时观测（本地 Darwin arm64） | `SRC-01`, `SRC-02` | `AC-PCCUX-pcc-007` |
| `REQ-PCCUX-pcc-005` / 网关热路径性能 | 网关转发匹配 `pcc/group/normal` | 路由解析阶段（`resolveCandidates`） | 保持 0 磁盘 I/O（纯内存 `getHotSection()` 查表） | 网关单测与现有热路径规范 | `SRC-04` | `AC-PCCUX-pcc-005` |
| `REQ-PCCUX-pcc-006`/`007` / 安全与隐私 | Magpie 导入与 Diff 预览含真实或哨兵 API Key | 预览响应、RPC 返回、日志及非 Vault 及非 `0600`/`0700` 受限迁移备份前像的普通产物（日志、Diff、预览、清单、报告）零明文命中次数 | `0` 次命中（包括短 Key Base64/URL 编码变体） | `Redactor` + 导入隔离 + E2E 审计测试 | `SRC-01`, `MEMORY.md` | `AC-PCCUX-pcc-006`, `007` |
| `REQ-PCCUX-pcc-001`..`003`/`019` / 可用性与响应式兼容 | 桌面宽屏（1280×800）与移动/窄窗（390×844）在浅色/暗色主题下浏览 5 个 Tab 与弹窗 | 水平溢出 `docOverflow`、按钮重叠 `overlaps`、控制台报错 `consoleErrors`/`pageErrors` | 均为 `0`；核心可点击控件尺寸符合可触达规范（`>= 32px` 高度） | Playwright 真浏览器 E2E 实测（Chrome） | `SRC-01`, `SRC-02` | `AC-PCCUX-pcc-001`..`003`, `019` |

---

## 7. 验收标准与追溯

| AC ID / REQ | Given：角色、数据、状态与环境 | When：精确业务动作 | Then：可观察结果与禁止结果 | 度量与容差 / 观察入口 | 来源 / 待决 |
| --- | --- | --- | --- | --- | --- |
| `AC-PCCUX-pcc-001` / `REQ-PCCUX-pcc-001` | Control Center 已加载，处于宽屏或窄屏 | 查看顶部概览卡片与页面底部 | 顶栏仅保留标题、运行态徽章、单一统一刷新、诊断抽屉按钮、「导入配置」；各 Tab 内无重复刷新按钮；页面底部无常驻折叠诊断栏；点击诊断抽屉按钮可打开运行态/退场/快照恢复 | 真浏览器 E2E DOM 断言 + 截图 | `SRC-01` |
| `AC-PCCUX-pcc-002` / `REQ-PCCUX-pcc-002` | Control Center 已加载 | 观察顶栏导航并依次点击 5 个 Tab | 一级导航精确展示 `模型与路由`、`工具接管`、`MCP 服务`、`Skills`、`Hooks`；仅在 `工具接管` Tab 内渲染 6 目标接管矩阵，其余 4 个 Tab 底部无接管矩阵 | 真浏览器 E2E 元素存在性断言 | `SRC-01` |
| `AC-PCCUX-pcc-003` / `REQ-PCCUX-pcc-003` | 位于 `模型与路由` Tab | 切换 `上游账号`/`路由组`/`OAuth 授权` 胶囊并触发新增/编辑账号或路由组 | 默认仅展示对应子分段内容，新增/编辑表单以弹窗/抽屉形式打开；关闭弹窗后表单不占位 | 真浏览器 E2E 几何与交互断言 | `SRC-01` |
| `AC-PCCUX-pcc-004` / `REQ-PCCUX-pcc-004` | 存在已配置账号（含正常/冷却/禁用等）及路由组 | 新建/编辑（传 `groupId`）路由组、上下重排成员、选下拉账号与模型、停用/启用、试跑验证、点击删除；另尝试提交不存在的 `accountId` | 合法操作保存并读回顺序与状态一致；成员卡展示账号中文健康/冷却态；试跑返回候选链与跳过原因；删除弹出二次确认；幽灵 `accountId` 被后端拒绝（非 `ok: true`） | 后端单测 + 真浏览器 E2E | `SRC-01`, `SRC-02` |
| `AC-PCCUX-pcc-005` / `REQ-PCCUX-pcc-005` | PCC 已建 `group/normal` 路由组；另有已停用组 `group/off` | 客户端分别以 `model: "pcc/group/normal"`、`model: "group/normal"`、`model: "pcc/group/off"` 请求 `/v1/chat/completions` 与 `/v1/models` | `pcc/group/normal` 与 `group/normal` 均正确命中组内候选并转发成功；`group/off` 不出现在 `/v1/models` 且请求返回 404 | `gateway.test.ts` 单测实测 | `SRC-01`, `SRC-04` |
| `AC-PCCUX-pcc-006` / `REQ-PCCUX-pcc-006` | Magpie 目录包含 `providers.json`（含 `groups`）、`plugin-providers.json`、`logins.json`（含 `zcode` API Key） | 执行 `pcc.import.preview` 与 `pcc.import.apply`（或从 Magpie 导入路由组） | 预览正确识别 `zcode` 与 `normal`/`simple` 路由组且零明文凭据泄露；确认导入后 `zcode` Key 安全写入 Vault，路由组正确绑定对应账号 | `imports` 单测 + E2E 哨兵零泄露检查 | `SRC-01`, `SRC-03` |
| `AC-PCCUX-pcc-007` / `REQ-PCCUX-pcc-007` | 准备 JSON、Codex TOML（含注释与无关节）及包含敏感凭据的变更前后文本 | 调用预览生成函数或 `cliPreviewTakeover` / Hooks 预览 RPC | 输出含 `@@` hunk 头与 3 行上下文；中间插行不引发下半段假性错位；TOML 保持原生 TOML 语法（非 JSON）且保留注释；敏感值全脱敏并统计 `redactedCount`；`redactedDiff` 旧字段仍可读 | `core` / `hooks` 单测 | `SRC-01`, `SRC-02` |
| `AC-PCCUX-pcc-008` / `REQ-PCCUX-pcc-008` | 打开 `TakeoverModal` 或 Hooks 保存前 Diff 预览弹窗 | 查看摘要头、切换 3 种视图、折叠/展开文件卡片 | 摘要头展示文件数/增删行/脱敏数；支持 `结构化摘要 + Diff`、`仅 Diff`、`修改前后对比`；Diff 逐行显示双栏行号及红/绿语义底色；单文件超出高度后在独立有界滚动区滚动 | 真浏览器 E2E 视图切换与样式断言 | `SRC-01`, `SRC-02` |
| `AC-PCCUX-pcc-009` / `REQ-PCCUX-pcc-009` | `TakeoverModal` 已打开预览 | 外部修改目标文件后点击「确认接管」触发 `PREVIEW_STALE`，再点击弹窗内「重新预览」 | 首次确认被阻断并在弹窗内出现「重新预览」按钮；点击「重新预览」拉取最新 Diff 与锚点后确认按钮恢复可用且再次确认成功 | 集成单测 + 真浏览器 E2E | `SRC-01`, `SRC-02` |
| `AC-PCCUX-pcc-010` / `REQ-PCCUX-pcc-010` | `~/.claude/settings.json` 含旧 `modelPicker.options`（含 `via magpie`）与 `CLAUDE_CODE_MODEL_CAPABILITIES` | 执行 Claude 接管预览与接管写入 | 清理/更新旧 `via magpie` 选单与失效能力映射，保留其他字段；还原快照可字节级复原 | `claude` 适配器单测 | `SRC-01`, `SRC-04` |
| `AC-PCCUX-pcc-011` / `REQ-PCCUX-pcc-011` | Pi `settings.json` 含无前缀 `defaultModel: "openai/gpt-6.2-sol"`、`jevRouter`、`compaction.modelOverrides` 与旧 `models.json` `providers.magpie` | 执行 Pi 接管预览与接管写入 | `defaultModel` 不被误切为 `pcc/gpt-6.2-sol`（保留正确模型指针或映射至 PCC 有效模型）；`jevRouter`/`compaction` 中的 `magpie/group/*` 改写为 `pcc/group/*`；`pcc.models` 从 PCC 实际路由组/账号同步并移除旧 `providers.magpie` | `pi` 适配器单测 | `SRC-01`, `SRC-04` |
| `AC-PCCUX-pcc-012` / `REQ-PCCUX-pcc-012` | OpenCode `opencode.json` 含残留 `provider.magpie` / `mcp.magpie` 及模型引用 | 执行 OpenCode 接管预览与接管写入 | 清理残留 `provider.magpie` 与 `mcp.magpie`，模型引用对齐 PCC 有效路由组/账号模型 | `opencode` 适配器单测 | `SRC-01`, `SRC-04` |
| `AC-PCCUX-pcc-013` / `REQ-PCCUX-pcc-013` | 处于 T06 实施与本机迁移阶段 | 备份本机文件后执行 `zcode` 入 Vault、`normal`/`simple` 建组及本机残留清理 | `~/.paseo/control-center/secrets.json` 含脱敏后隔离写入的 `zcode` Key；`group/normal` 与 `group/simple` 试跑通过；所有授权配置均已更新指向 PCC `3460` 且原文件已留存备份、无凭据泄露 | T06 实测验证记录与备份路径核验 | `SRC-01`, `SRC-03` |
| `AC-PCCUX-pcc-014` / `REQ-PCCUX-pcc-014` | 存在账号（已绑定路由组）、路由组、MCP 上游、用户 Hook 组 | 分别点击删除/清空按钮，先点取消，再点确认 | 首次点击均弹出二次确认弹窗；删账号确认窗列出受影响路由组名；点取消数据无变化；点确认才执行删除 | 真浏览器 E2E 交互断言 | `SRC-01`, `SRC-02` |
| `AC-PCCUX-pcc-015` / `REQ-PCCUX-pcc-015` | 打开预设选择器并选到 OAuth 受限预设，或位于 OAuth 分段 | 点击预设内 OAuth 按钮触发授权，模拟授权先进行中后完成（及超时分支） | 自动切到 `OAuth 授权` 分段并聚焦活跃会话；自动轮询每 2s 最多 90s；完成后自动停止轮询并刷新账号列表；卸载或超时后零残留 timer | 前端单测（假时钟）+ E2E | `SRC-01`, `SRC-02` |
| `AC-PCCUX-pcc-016` / `REQ-PCCUX-pcc-016` | `McpTab` 存在端点与已发现工具的 MCP 上游 | 打开 `McpTab` 展开某端点策略行，搜索并勾选禁用工具，保存后折叠 | 策略行默认折叠；展开后可通过搜索勾选工具芯片禁用（并保留手输兜底）；保存后与现有状态一致 | 真浏览器 E2E + 状态单测 | `SRC-01`, `SRC-02` |
| `AC-PCCUX-pcc-017` / `REQ-PCCUX-pcc-017` | `SkillsTab` 存在多条已链接与异常/冲突技能 | 输入搜索关键字、切换状态筛选胶囊、点击展开某技能卡片 | 列表默认每卡折叠 5-CLI 矩阵，点击展开才展示明细；搜索与状态筛选实时生效 | 真浏览器 E2E | `SRC-01`, `SRC-02` |
| `AC-PCCUX-pcc-018` / `REQ-PCCUX-pcc-018` | `HooksTab` 存在用户 Hook 组与 `herdr` 受保护组 | 编辑用户组添加/修改结构化条目，切换高级 JSON，点击「预览并保存」，另尝试操作 `herdr` 组 | 用户组支持结构化表单与 JSON 切换，保存前弹窗预览 Unified Diff，清空弹出二次确认；`herdr` 组保持锁定不可改 | 前端+后端单测 + E2E | `SRC-01`, `SRC-02` |
| `AC-PCCUX-pcc-019` / `REQ-PCCUX-pcc-019` | Control Center 全 5 Tab 与弹窗已渲染 | 检查共享 Token 引用与全站状态徽标文本及浅/暗主题几何 | 全部组件引用 `client/shell/tokens.ts` 统一圆角/字号/间距/断点；状态徽标全中文；宽窄屏与主题切换无重叠、无溢出、无 consoleError | 静态扫描 + 真浏览器 E2E | `SRC-01`, `SRC-02` |
| `AC-PCCUX-pcc-020` / `REQ-PCCUX-pcc-020` | 代码评审阶段 | 核查 `git diff` | 所有修改严格限定在授权范围内，复用现有组件无过度设计，每行变更均含清晰中文注释 | CR 只读评审 | 全局规则 |

---

## 8. Gate 1 与评审记录

- [x] 业务来源、范围、非目标、角色及权限已明确，无阻塞业务待决（用户 `2026-12-02 17:45 +08:00` 正式确认）。
- [x] 规则、异常、结果未知时的处置和可量化 NFR 均有 AC（`AC-PCCUX-pcc-001`..`020`）。
- [ ] qa 已审查需求可测性（待后续 `[qa]` 在 Gate 4 产出 `04-test-plan.md` 时联合复核）；适用图已填写，N/A 有理由。
- [x] 用户已确认业务含义及 AC，审批业务范围锁定于原 `v1.0` 快照 `8fa465fff6b2ef4b9f247662f49b7da89dee3cccb1c570ba7369608cbf25dda4`（基线 `3b71370`）；`v1.0.1` 仅作关联版本号与受限前像非业务口径同步。

| 评审版本 | 作者 | 评审人/独立性 | 用户确认记录 | 日期 | 结论与问题处置 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` | `[rd]`（依据主控 `[led]` 授权指令） | 主控 `[led]` 核验（后续随 Gate 3/4 交独立 `[cr]`/`[qa]` 复核） | 用户主会话正式确认全部 5 项范围、方案 A 选型与本机迁移授权（`2026-12-02 17:45 +08:00`） | `2026-12-02` | `Approved`（Gate 1 通过） | `v1.0` / SHA-256 `8fa465fff6b2ef4b9f247662f49b7da89dee3cccb1c570ba7369608cbf25dda4`（基线 `3b71370`） |
| `v1.0.1` | `[rd]` | 依 R2 独立复审关闭条件修订（`/tmp/opencode/pcc-ux-overhaul/specs-cr-r2.md`） | 保持原 `v1.0` Gate 1 批准业务范围不变 | `2026-12-02` | `Approved`（自原批准快照 `8fa465fff6b2ef4b9f247662f49b7da89dee3cccb1c570ba7369608cbf25dda4` 起**仅修订两处非业务口径**：(a) `01:18` 关联文档版本指针更新为 `v1.2`；(b) `01:241` 将“非 Vault 磁盘文件零明文”对齐为“非 Vault 及非 `0600`/`0700` 受限迁移备份前像的普通产物（日志、Diff、预览、清单、报告）零明文”，与 `01:231` 完全一致） | `v1.0.1` / 继承 `v1.0` 批准业务基线 `3b71370` |
