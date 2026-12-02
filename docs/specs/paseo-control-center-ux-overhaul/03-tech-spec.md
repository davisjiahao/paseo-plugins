# 03 · 技术方案与服务契约：PCC 体验重构与 Magpie 路由迁移

> 先读 [使用与来源索引](README.md)。输入为 [01 PRD](01-prd.md)（`v1.0.1` Approved，业务范围锁定于原 `v1.0`）与 [02 影响分析](02-impact-analysis.md)（`v1.3` Approved）。参考 S05 C4、S06 arc42 和 S07 OpenAPI 3.1.1 作适配；下方 Mermaid 为**近似 C4 视图**与运行时交互图。本版 `v1.3` 按 R3 独立复核报告 `/tmp/opencode/pcc-ux-overhaul/specs-cr-r3.md` 剩余阻塞项（P0-02、P1-03、P1-07）及 P2-03 关闭条件修订，并经主控 `[led]` 核验闭环批准（`Approved`）。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `PCCUX`（无外部 issue tracker，N/A） |
| 文档视角 / 归属服务 | 单仓（`paseo-control-center` 插件 + T06 本机运行态配置迁移） |
| 文档 ID / 模板修订 | `SPEC-PCCUX-03` / `v2.0` |
| 文档版本 / 内容指纹 | `v1.3` / 基线 `3b71370` |
| 文档状态 | `Approved`（R1/R2/R3 全部 P0/P1 含 `v1.3` 最后 3 项已逐条闭环，主控 `[led]` Gate 3 放行） |
| 作者 / 责任人 | `[rd]` / 主控 `[led]` |
| 贡献人 / 各服务设计人 | `[rd]`（架构、前后端契约、算法、适配器与 T06 迁移方案） |
| 独立评审人 / led 核验人 | `[cr]`（`v1.0` `/tmp/opencode/pcc-ux-overhaul/specs-cr.md`；`v1.1` `/tmp/opencode/pcc-ux-overhaul/specs-cr-r2.md`；`v1.2` `/tmp/opencode/pcc-ux-overhaul/specs-cr-r3.md`；`v1.3` 闭环核验）/ 主控 `[led]` 核验通过 |
| 更新日期 / 来源核查日期 | `2026-12-02` / `2026-12-02` |
| 关联文档与精确版本 | [01 PRD](01-prd.md)（`v1.0.1` Approved）、[02 影响分析](02-impact-analysis.md)（`v1.3` Approved）、[04 测试方案](04-test-plan.md)（`v1.3` Approved） |
| 共享总纲 / 共享契约 | N/A（单仓独立插件，共享契约统一置于 `paseo-control-center/shared/`） |
| 本服务切片 / 实际工作区 | `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul`（分支 `feat/pcc-ux-overhaul-and-routing`） |
| 适用 / 裁剪 | 无外部 SQL DB / MQ，§5 数据设计聚焦本地 `ConfigStore`、`SecretsVault` 增量兼容性与状态迁移 |
| Gate / 审批对应版本 | `Gate 3` / `Approved`（绑定 `v1.3`，基线 `3b71370`） |

---

## 1. 目标、边界与设计决策

| REQ/AC / IMP/RISK | 必须保持的业务/技术不变量 | 方案响应 / 验证方式 | 约束来源与版本 | 未决项及处置 |
| --- | --- | --- | --- | --- |
| `REQ-004`/`005` / `IMP-002`, `RISK-001`, `002` | 路由组 `name`（`DUPLICATE_ROUTING_GROUP`）与 `modelAlias`（`GROUP_ALIAS_CONFLICT`）均唯一；成员/凭据/非空校验在升序 `AccountCommitMutex` + `store.mutate` 内完成；`gateway` 与 `test_group` 共用 `resolveRoutingGroupPlan`；原名命中不可用直接 503 不剥 `pcc/`；`test_group(probe)` 仅测首候选 | `DEC-002` + `CONTRACT-001`..`003` / 并发屏障+别名冲突+404/503+四协议单测 | `01 v1.0.1`, `02 v1.2` | 无 |
| `REQ-006` / `IMP-003`, `RISK-003` | 唯一导入引擎 `QuickImportService`（`pcc.import.*`）；`root = fs.realpathSync(PathResolver.magpieDir())` 三文件经 `O_RDONLY \| O_NOFOLLOW` 句柄打开、`fh.stat()` 与 `(dev, ino)` 绑定后仅从同一 `fh.readFile("utf8")` 读取；`zcode` 仅 `on === true` 静态 Key 入选；锁定 `{ protocol: "anthropic_messages", pathMode: "base-relative", credentialMode: "protocol-default", trustedHttpsBaseUrl, models }`；复用 PQS-01 防重配；L2 零公网边界 | `CONTRACT-004` / 句柄绑定/`on`三态/漂移/依赖/补偿重试/幂等单测 | `01 v1.0.1`, `02 v1.2` | 导入口径已明确（仅实网连通性留 T06） |
| `REQ-007`..`009` / `IMP-004`, `RISK-006`, `007`, `009` | 唯一有界 Diff（含 `diffMode` 空态/安全摘要规则）；TOML 复用 `Redactor`（不含普通 `keys`），before/after 两侧共享收集，任一侧不安全即全文件省略；`cliTakeover` `planFingerprint` 覆盖 `useEnvRef` 等全输入并复用同一冻结 `ctx`；Hooks 绑定 `previewDigest` 并与 `TakeoverTx` 共用 `FileWriteLockRegistry` | `DEC-003` + `CONTRACT-005`, `006` / TOML 双侧+空态+载荷+跨模块锁测试 | `01 v1.0.1`, `02 v1.2` | 无 |
| `REQ-010`..`013` / `IMP-005`, `RISK-008` | 仅迁移有真实有效映射的 `magpie/*`；无映射或目标组停用时保留原引用、保留旧 provider 并输出 `warnings`；`pi.ts` `pcc.models` 仅取只读已启用目录；T06 共享写冻结窗口同代际取像、半途恢复保持停驻可重入、解除前实测 Vault 与 `3460` 网关鉴权路由 | `DEC-004` + §7.3 本机迁移协议 / 适配器+T06 演练与实测 | `01 v1.0.1`, `02 v1.2` | 无 |
| `REQ-001`..`003`, `014`..`020` / `IMP-001`, `006`, `RISK-004`, `005` | 顶栏唯一刷新分发激活 Tab 且护草稿与序号；OAuth 注入统一 `clock`、独立 90s 硬截止与 `10s` 单次超时、`AbortController` + `currentPollToken` 同代单在途与跨代立即释放槽位（零写零提示）；`McpServerViewSchema.toolNames` 仅读现存缓存；全站 `theme.colors.*`、中文徽标与二次确认 | `DEC-001`, `DEC-005`, `CONTRACT-007`, `008` / 真浏览器 E2E + 独立截止/挂起槽位单测 | `01 v1.0.1`, `02 v1.2` | `UNK-001` 已静态关闭 |

### 1.1 决策记录（DEC）

| DEC ID / 关联项 | 候选方案 | 收益、成本与适用前提 | 兼容/运维/测试影响 | 选择与理由 | 已接受代价 / 责任人 | 决策权限与记录 |
| --- | --- | --- | --- | --- | --- | --- |
| `DEC-PCCUX-pcc-001` / `REQ-001`..`003` | **方案 A**（高保真参考 `/tmp/opencode/pcc-ux-audit/mockups/`）：5-Tab（`模型与路由`/`工具接管`/`MCP 服务`/`Skills`/`Hooks`）+ `模型与路由` 内 3 子分段 + 弹窗表单 + 顶栏统一刷新分发 | 消除跨 Tab 底部负担与重复刷新；保留未保存草稿 | 需同步更新 `TabIdSchema` 全消费者（含 `ControlCenterScreen.tsx:106-112` 与 `tests/e2e/pcc.e2e.mjs:1998-2005`） | **采纳方案 A**（用户 `2026-12-02 17:45` 正式批准） | 需同步更新 E2E 脚本 Tab 选择器与深链入口 / `[fe]` | 用户已批准 |
| `DEC-PCCUX-pcc-002` / `REQ-004` | 在 `StoredRoutingGroup`、`RoutingGroupViewSchema` 与 `providersUpsertGroupRpc` 增 `disabled?: boolean`；`name` 冲突保持 `DUPLICATE_ROUTING_GROUP`、`modelAlias` 冲突返回 `GROUP_ALIAS_CONFLICT`；按升序 `AccountCommitMutex` + `store.mutate` 校验；抽取共享 `resolveRoutingGroupPlan` | 消除并发幽灵成员竞态与别名抢占歧义，保证 `gateway.ts` 与 `test_group` 候选判定同源 | 新建省略 `disabled` 默认 `false`，编辑省略保留原值；`gateway.test.ts:891-900` 历史空组改走存储预置 | **锁序对齐 + 共用纯函数 + 独立别名冲突码** | 复杂权重调度留待后续独立需求 / `[rd]` | 用户确认范围内常规技术取舍 |
| `DEC-PCCUX-pcc-003` / `REQ-007` | **唯一有界差分 + 双侧共享 TOML 脱敏**：前缀/后缀裁剪 + `<=4000×4000` LCS（超界 `truncated: true`）；`diffMode` 区分 `unified`/`empty`/`safe_summary`；`toml-redactor.ts` 复用 `Redactor` 两侧共享收集，任一侧不安全即整文件安全摘要 | 零新增第三方依赖；消除短值遗漏与空预览误走 hunk 解析风险 | 纯函数可在 Node.js 单测精确校验外层 DTO 序列化、5000 行上限与 `m*n` 边界 | **固定唯一有界 LCS 与 Fail-Closed TOML 策略** | 超界与复杂多行含密 TOML 展示受控安全摘要 / `[rd]` | 常规工程选型 |
| `DEC-PCCUX-pcc-004` / `REQ-011` | `pi.ts`/`opencode.ts`/`claude.ts` 仅迁移有真实有效映射的 `magpie/*`；无映射或目标组停用时保留原引用并输出 `warnings`，仅在零剩余未迁移 `magpie/*` 引用时移除 `providers.magpie`/`provider.magpie`；`pi.ts` `pcc.models` 仅取只读已启用目录 | 彻底消灭死链 `pcc/<custom>` 与断链删除，保持 `providers`/`mcp` 维度严格独立 | `TakeoverTx` 在锁内构建唯一冻结 `ctx` 并校 `planFingerprint`（含 `useEnvRef`），消除二次求值漂移 | **真实映射才迁 + 零剩余才删 + 单次冻结上下文** | 空目录或无映射场景保留旧指针并告警 / `[rd]` | 常规工程选型 |
| `DEC-PCCUX-pcc-005` / `REQ-015`, `019` | 抽取共享 `tokens.ts` + `ConfirmModal.tsx`；OAuth 保持冻结 `shared/rpc.ts:206-258`，注入统一 `clock` + 独立 90s 硬截止 + 单次 `10_000ms` 超时、`AbortController` + `currentPollToken` 同代单在途与跨代立即释放槽位；`McpServerViewSchema` 仅增 `toolNames?: string[]` | 复用既有通信与权限边界，确保挂起请求 90s 必超时、手动/切会话立即释放槽位且跨代零污染 | 全站遵循 `theme.colors.*` 与中文状态徽标；假时钟与真实时钟同源 | **复用冻结边界 + 独立截止时钟 + 代际仲裁释放** | 本期 5 个 Tab 样式与弹窗容器统一迁移至 `tokens.ts` / `[fe]` | 用户批准范围 |

---

## 2. 架构视图（近似 C4 视图）

### 2.1 容器视图：Control Center 插件与本机边界

```mermaid
flowchart LR
    U["本机开发者"] --> FE["客户端壳层与 5-Tab UI (React Native Web)<br/>ControlCenterScreen / 5 Tabs / Modals<br/>职责：统一刷新分发、草稿保护、OAuth本地pollToken有界轮询"]
    subgraph PCC["Paseo Control Center 服务端 (Node.js)"]
        FE -->|"Paseo RPC (shared/rpc.ts)"| RPC["管理面 RPC 路由器<br/>providers / imports(唯一) / hooks / mcp / core"]
        RPC --> CFG[("ConfigStore<br/>config.json · 内存热缓存")]
        RPC --> VLT[("SecretsVault 0600<br/>secrets.json · 内存热缓存")]
        RPC --> ADP["ClientAdapter & Diff/TOML引擎<br/>claude / pi / opencode / codex / agy / paseo"]
        GW["本地数据面 HTTP 网关 (127.0.0.1:3460)<br/>gateway.ts & mcp/http-handler.ts"] -->|"0 磁盘 I/O 热读"| CFG
        GW -->|"Bearer & 凭据读取"| VLT
    end
    ADP -->|"Snapshot 先行 + 原子写"| CLI["本机 6 大 CLI 配置与 T06 外部调用方"]
    GW -->|"协议桥接转发"| UP["上游 LLM API (Kimi / ZCode / OpenAI 等)"]
```

### 2.2 组件视图：本次重点改造的服务端内部模块

容器：`paseo-control-center/server`；聚焦新增/增强组件边界。

```mermaid
flowchart LR
    RPC_P["providers/rpc.ts<br/>store.mutate内校验 + test_group"] --> ST["ProvidersStore<br/>accounts + groups (含 disabled)"]
    RPC_P --> GW["router/gateway.ts<br/>精确优先→单层pcc/→disabled过滤"]
    IMP["imports/service.ts & provider-readers.ts<br/>唯一QuickImportService: Magpie groups + plugin:zcode"] --> ST
    IMP --> VLT[("SecretsVault")]
    MCP["mcp/rpc.ts<br/>仅读 configRevision 缓存 toolNames"] --> CFG_M["McpMetadataCache"]
    TX["takeover-tx.ts & hooks/cli-hooks.ts"] --> DIFF["core/diff.ts & core/toml-redactor.ts<br/>有界LCS + 确定跨度TOML脱敏 + 安全摘要"]
    DIFF --> RED["core/redactor.ts<br/>敏感键/自定义头/全变体零明文兜底"]
    TX --> ADP["adapters/{claude,pi,opencode}.ts<br/>仅迁magpie/托管项 · 保留自定义"]
```

### 2.3 服务职责与最小修改边界

| 模块 / actual worktree 路径 | 性质 | 职责与核心文件/符号变化 | 复用现有机制（禁造轮子） | 关联 IMP / DEC |
| --- | --- | --- | --- | --- |
| `shared/` | 直接修改 | `types.ts`（`TabIdSchema`、`ClientTabDefinition.icon`、`PreviewFileDiffSchema` 可选扩展含 `truncated`/`diffMode`/`hasChanges`、`PreviewSummaryItemSchema`、`PreviewTakeoverResultSchema` 可选 `planFingerprint`/`warnings`）；`rpc.ts`（`RoutingGroupViewSchema` & `providersUpsertGroupRpc` 增 `disabled?`、`providersTestGroupRpc`、`cliTakeoverRpc` 增 `planFingerprint?`、`ImportItemKindSchema` 增 `"routing_group"`、`ImportPreviewItemSchema` 增 `dependencyIds?`/`secretStatus?`/`skipCode?`、`importApplyRpc` 增 `code?`/`rollbackWarnings?`/`SOURCE_DRIFT`、`McpServerViewSchema` 增 `toolNames?`、`hooksPreviewCliGroupRpc`、`hooksUpdateCliGroupRpc`/`save_cli` 增 `expectedFileSha256?`/`expectedPreviewDigest?`） | 复用 `zod` 与 `defineRpc`；OAuth `shared/rpc.ts:206-258` 零修改 | `IMP-001`..`004`, `006` / `DEC-001`..`005` |
| `server/core/` | 直接修改 | 新增 `diff.ts`（唯一有界 LCS）、`toml-redactor.ts`（两侧共享收集+确定跨度替换为安全摘要）、`file-lock.ts`（`FileWriteLockRegistry` 按 `fs.realpathSync(filePath)` 索引）；更新 `adapters/types.ts`、`adapters/{claude,pi,opencode}.ts`、`takeover-tx.ts`（获取物理文件锁并复用同一冻结 `ctx` 校验 `expectedFiles` + `planFingerprint`） | 复用 `Redactor`、`smol-toml`、`SnapshotService`、`writeFileAtomic` | `IMP-004`, `005` / `DEC-003`, `004` |
| `server/modules/providers/` | 直接修改 | `types.ts`（`StoredRoutingGroup.disabled`）；`rpc.ts`（`list` 映射 `disabled`、`upsert_group` 按升序成员 `AccountCommitMutex` + `store.mutate` 校验、`name`/`modelAlias` 冲突码、新增 `test_group`）；抽共享纯函数 `resolveRoutingGroupPlan` 供 `rpc.ts` 与 `router/gateway.ts` 共用（原名命中不可用直接 503，未命中再剥单层 `pcc/`，跳过 `disabled` 组，Gemini 单次 `%2F` 解码） | 复用 `accountHasUsableCredential`、`probeUpstreamAccount`、`AccountCommitMutex` | `IMP-002` / `DEC-002` |
| `server/modules/imports/` | 直接修改 | 在既有 `QuickImportService`（`pcc.import.preview`/`apply`）扩展读取 `PathResolver.magpieDir()` 下三文件（严禁二次按路径 `readFile`，固定 `O_RDONLY \| O_NOFOLLOW` 打开句柄、`fh.stat()` 与 `(dev, ino)` 绑定后同句柄读取），支持 `routing_group` 与 `plugin:zcode`（`on === true` 静态 Key） | 复用 `QuickImportService` 写锁、5 分钟 TTL/32 LRU、`PREVIEW_NOT_FOUND`/`PREVIEW_EXPIRED`、Vault 补偿与确定性重试收敛、PQS-01 `hasTargetChanged` | `IMP-003` |
| `server/modules/mcp/` | 最小扩展 | `rpc.ts:48-65` 将已读取的 `cache.getTools(server.serverId, server.configRevision)` 工具名数组映射至 `toolNames`（不带 `description`、不联网扫描） | 复用 `McpMetadataCache` | `IMP-006` / `DEC-005` |
| `server/modules/hooks/` | 直接修改 | `cli-hooks.ts` 抽出只读 `planCliGroupUpdate`，供 `preview_cli_group`、`update_cli_group` 与兼容别名 `save_cli` 共用；新增 `previewDigest` 载荷摘要与 `expectedFileSha256`/`expectedPreviewDigest` 锁内复核，并接入 `FileWriteLockRegistry` 与 `TakeoverTx` 互斥 | 复用 `HookOwnershipClassifier`、`writeFileAtomic`、统一 `diff.ts` 与 `FileWriteLockRegistry` | `IMP-004` |
| `client/shell/` & `client/tabs/*` | 直接修改 | `tokens.ts`、`ConfirmModal.tsx`、`DiagnosticsDrawerModal.tsx`、`ControlCenterScreen.tsx`（含 `initialTab` 纳入 `"takeover"`、顶栏唯一刷新分发激活 Tab 加载器与草稿保护）、`TakeoverModal.tsx`（`previewOpId` 守卫 + `PREVIEW_STALE` 重预览）、`ProvidersTab`、`TakeoverTab`、`McpTab`、`SkillsTab`、`HooksTab`、`QuickImportModal.tsx` | 复用 `mcp-tab-state.ts` 竞态防线、`ProviderPresetPicker`、`ProviderModelsSection` | `IMP-001`..`006` / `DEC-001`, `005` |

---

## 3. 运行时交互与失败恢复

### 3.1 接管预览 `PREVIEW_STALE` 原地重预览与原子写入时序

```mermaid
sequenceDiagram
    autonumber
    actor U as 操作者
    participant UI as TakeoverModal (previewOpId守卫)
    participant TX as TakeoverTx & Adapters (宿主进程内target锁)
    participant FS as 目标配置文件 & 目录/网关摘要
    U->>UI: 点击预览接管 (previewOpId++)
    UI->>TX: pcc.cli.preview_takeover(targetId, dimensions)
    TX->>FS: 构造单份冻结ctx(activePort,gatewayTokenHash,useEnvRef,catalogDigest) + 读文件SHA-256
    TX->>TX: 原生脱敏(两侧共享TOML/JSON/KV/安全摘要) + 有界LCS Diff + summaryItems + warnings
    TX-->>UI: 返回 expectedFiles + planFingerprint + files (旧服务端缺planFingerprint时UI省略提交)
    UI-->>U: 校验最新previewOpId后展示摘要头、三视图、着色Diff
    Note over FS: 外部修改目标文件，或内部变更Providers目录/网关端口/Token/useEnvRef
    U->>UI: 点击确认接管并创建快照
    UI->>TX: pcc.cli.takeover(opId, targetId, dimensions, expectedFiles, planFingerprint?)
    TX->>FS: 目标锁 + FileWriteLockRegistry(realpath)内构造单份冻结ctx，比对liveAnchors与livePlanFingerprint
    TX-->>UI: 任一不一致即在创建Snapshot/写journal/改配置/改Vault前终止，返回 PREVIEW_STALE(零副产物)
    UI-->>U: 禁用确认按钮 + 错误栏显示「重新预览」
    U->>UI: 点击「重新预览」(previewOpId++; 确认按钮保持禁用直至最新请求成功)
    UI->>TX: 原地重调 pcc.cli.preview_takeover(targetId, dimensions)
    TX-->>UI: 返回最新 expectedFiles + planFingerprint + files (旧previewOpId晚回包被丢弃)
    U->>UI: 再次点击确认接管
    TX->>FS: 复用同一冻结ctx创建Snapshot -> 写journal(in_progress) -> 原子写盘 -> 记committed
    TX-->>UI: 返回成功并刷新状态
```

### 3.2 OAuth 有界轮询与竞态防线时序（严格对齐冻结 `shared/rpc.ts:206-258`）

```mermaid
sequenceDiagram
    autonumber
    actor U as 操作者
    participant P as ProvidersTab (OAuth分段 · 统一clock · currentPollToken · AbortController)
    participant S as OAuth Service (local回调 / paste手动回调)
    U->>P: 在预设/面板发起 OAuth 登录（或切换新会话/手动点击检查状态）
    P->>P: 立即调用旧 AbortController.abort()、递增 currentPollToken 立即释放旧槽位、清2s与90s timer，切至 OAuth 分段聚焦
    P->>S: pcc.oauth.start(provider, accountLabel)
    S-->>P: sessionId, authorizeUrl, callbackMode("local"|"paste"), expiresAt
    Note over P: 注入统一 clock:{now,setTimeout,clearTimeout}；立即注册独立90_000ms绝对截止timer（不依赖status返回）
    par 独立 90s 硬截止定时器
        P->>P: 90s到期立即调用旧 AbortController.abort() 并递增 currentPollToken 释放槽位、清2s timer，主动跃迁 timeout 态并立即可见「检查状态」按钮
    and 同代单在途轮询 (每 2s 且 inFlightToken !== currentPollToken、未达 90s、未卸载)
        P->>P: 分配本代 AbortController + 置 inFlightToken = currentPollToken + 注册 REQUEST_TIMEOUT_MS(10_000)
        P->>S: pcc.oauth.status({ sessionId }) [绑定本代 AbortSignal]
        alt 晚回包或异常到达时 requestToken !== currentPollToken 或已卸载
            P->>P: 零写状态、零错误/成功提示、零重调度、不动新代际 inFlightToken（直接丢弃）
        else 单次请求达 REQUEST_TIMEOUT_MS(10_000) 超时 abort
            P->>P: 触发当前 AbortController.abort()，释放当前代际 inFlightToken，按 2s 周期继续待下次检查（未超 90s 时）
        else status 为 completed
            S-->>P: { sessionId, status: "completed", accountId }
            P->>P: 清理2s与90s timer + 立即停轮询 + 自动刷新账号列表
        else status 为 failed / cancelled / expired
            S-->>P: { sessionId, status, error? }
            P->>P: 清理2s与90s timer + 立即停轮询 + 展示脱敏终态提示
        end
    end
```

- **同代单在途与跨代立即释放仲裁契约**：
  1. **同代单在途**：维护单调递增 `currentPollToken`、当前在途代数 `inFlightToken` 与当前代际的 `AbortController`。在同一 `pollToken` 代际内最多允许 1 个在途 `status()` 请求（`inFlightToken === currentPollToken` 阻止同代并发重叠）。
  2. **单次请求独立 Abort 与超时**：每轮单次 `status()` 请求受当前代际 `AbortController` 与独立单次超时（`REQUEST_TIMEOUT_MS = 10_000`，由同一注入 `clock` 驱动）约束；单次超时触发当前 `AbortController.abort()` 并释放本轮占用（若仍未到 90s 硬截止且 `currentPollToken` 未变，待下一个 2s 周期继续或等待手动检查）。
  3. **跨代立即释放（绝不被永不返回的旧 Promise 锁死）**：当触发 **90s 独立硬截止**、**用户点击「手动检查状态」** 或 **启动/切换至新 OAuth 会话**（以及组件卸载）时，立即调用旧 `AbortController.abort()`、立即递增 `currentPollToken` 脱离旧挂起 Promise 的槽位占用；新代际立即允许发起新一次 `status()` 请求（仍保持新代际内 `inFlightToken === currentPollToken` 最多 1 个在途）。
  4. **迟到回包/异常零污染**：任何旧代际 `requestToken !== currentPollToken` 的迟到回包或异常一律丢弃：零写状态、零弹任何提示、零重调度定时器，且绝不覆写或提前释放新代际的 `inFlightToken`。

---

## 4. 接口、DTO 与算法契约

### 4.1 契约清单

| CONTRACT ID / REQ/IMP | 提供方 / 消费方 | 协议 / 名称 | 当前→候选版本与兼容语义 | 关键字段与校验 | 安全与脱敏边界 |
| --- | --- | --- | --- | --- | --- |
| `CONTRACT-PCCUX-pcc-001` / `REQ-004`, `IMP-002` | `providers/rpc.ts` / `ProvidersTab` & `gateway.ts` | `pcc.providers.upsert_group`、`pcc.providers.list` & `RoutingGroupViewSchema` | `v1 -> v1.2`（向后兼容扩展可选 `disabled?: boolean`） | 入参增 `disabled?: boolean`（新建省略默认 `false`；原地编辑省略保留已存 `disabled`；显式 `false` 才恢复启用）；`list` 与 `upsert_group` 出参均显式映射 `disabled: Boolean(g.disabled)`；**重名与别名唯一性**：`name` 唯一（兼容 `rpc.ts:653-659` / `gateway.test.ts:888` 返回既有错误码 `DUPLICATE_ROUTING_GROUP`），`modelAlias` 同样唯一（与已有其他组 `modelAlias` 冲突返回独立错误码 `GROUP_ALIAS_CONFLICT`，防双组抢占别名）；**锁序对齐**：`upsert_group` 先按升序去重 `member.accountId` 依次获取 `AccountCommitMutex`（与 `delete_account` `545-573` 及 `save_account` 共享同一账号互斥边界），再在 `store.mutate` 锁内基于最新快照与最新 Vault 就绪态完成成员存在性（`INVALID_MEMBER_ACCOUNT`）、凭据就绪（`API_KEY_REQUIRED`）、重名/别名与非空保存（`EMPTY_GROUP_MEMBERS`）校验，杜绝删除清 Vault 后到 `store.mutate` 前的窗口被重插已删账号；历史删账号遗留空组只读展示并可补全或删除 | 校验失败在写盘前中止，零落盘、零 `providers_changed` 事件；零凭据返回 |
| `CONTRACT-PCCUX-pcc-002` / `REQ-004`, `IMP-002` | `providers/rpc.ts` / `ProvidersTab` | `pcc.providers.test_group`（**新增 RPC**） & `pcc.providers.test_account` | `v1`（全新） | 见 §4.2 B。抽取共享纯函数 **`resolveRoutingGroupPlan(section, requestedModel, nowMs, vaultChecker)`** 供 `gateway.ts` 与 `test_group` **共同调用**；严格区分外层 `ok`（不存在返 `{ ok: false, code: "GROUP_NOT_FOUND" }`）与内层 `probe?.ok`；`dry_run` 严格零发网；`probe` 在 `disabled === false && candidates.length > 0` 时**仅按顺序探测第 1 位首选可用候选**（不自动串联探测次选、不推进账号 `cooldown`/`auth_expired`/`disabled` 状态，单次探测超时上限 `10_000ms`，返回 `attemptedAccountId`、`upstreamModel` 与 `probe: { ok, latencyMs, statusCode?, message }`）；无可用候选时 `probe` 省略/`undefined` 且零发网；验证备选成员（如 T06 验证 `normal` 第 2 成员 `GLM-5.4`）须显式调 `pcc.providers.test_account({ accountId, model })`（返回平铺 `{ ok, latencyMs, statusCode?, message }`，无 `probe` 嵌套包装） | 响应经 `Redactor.redactString` 脱敏 |
| `CONTRACT-PCCUX-pcc-003` / `REQ-005`, `IMP-002` | `router/gateway.ts` / LLM CLI 客户端 | HTTP `POST /v1/chat/completions`, `/v1/responses`, `/v1/messages`, `/v1beta/models/*`, `GET /v1/models`, `GET /v1beta/models` | `v1 -> v1.2`（路由解析兼容扩展） | **共用 `resolveRoutingGroupPlan` 与 `404`/`503` 精确分界**：1) 先按原 `requestedModel` 精确查已启用路由组（`g.disabled !== true` 且 `modelAlias`/`name` 匹配）→ 否则查可用账号声明模型；**若原名命中已存在但全不可用的声明模型或路由组，直接按现有语义返回 `503 ALL_CANDIDATES_UNAVAILABLE`，绝不剥离 `pcc/` 前缀改投另一个完全不同的模型**；2) **仅当原名完全未命中任何启用组或声明模型**且 `requestedModel.startsWith("pcc/")` 时，才剥离**一层**前导 `pcc/` 重走同一查找（**严禁新造 `accountId/model` 路由**）；仍未命中返回 `404 MODEL_NOT_ROUTABLE`。**停用组**：`disabled === true` 时路由组层跳过，不暴露于 `/v1/models` 与 `/v1beta/models`；若同名声明模型独立存在，按账号声明模型规则正常处理。**Gemini 编码**：`parseGeminiPath` 单次 `decodeURIComponent`（路径 `/` 须单次编码如 `pcc%2Fgroup%2Fnormal`）。保持 0 磁盘 I/O | 延续全路径回环 Bearer 鉴权 |
| `CONTRACT-PCCUX-pcc-004` / `REQ-006`, `IMP-003` | `imports/` / `QuickImportModal` & `ProvidersTab` 路由组导入 | **复用唯一入口** `pcc.import.preview` & `pcc.import.apply` | `v1 -> v1.3`（精确 Zod 扩展） | 见 §4.2 C。固定 `root = fs.realpathSync(PathResolver.magpieDir())`，对 `providers.json`/`plugin-providers.json`/`logins.json` 严禁“先 `lstat/realpath` 再按路径二次 `readFile`”，必须以 `O_RDONLY \| O_NOFOLLOW` 打开句柄 `fh`、核验 `fh.stat().isFile()`、父目录 `realpath === root` 与目标 `realpath`/`lstat` `(dev, ino)` 一致后仅从同一 `fh.readFile("utf8")` 读取（遇 `ELOOP`/非常规文件/逃逸/`(dev, ino)` 不一致立即关句柄返 `INVALID_SOURCE_PATH`）；`zcode` 仅 `on === true && !hidden && !off && !disabled` 显式静态 Key 入选（`on === false` 或缺失 `on` 跳过并记 `SKIP_DISABLED_OR_UNENABLED`；重复 `loginId` 标 `DUPLICATE_LOGIN_ID`），按 `order` 升序 + `loginId` 字典序生成 `magpie-login:zcode:<loginId>`；确定性 `accountId` 映射与未引用残留键清理保障 Vault 补偿失败重试收敛；绑定 `{ protocol: "anthropic_messages", pathMode: "base-relative", credentialMode: "protocol-default", trustedHttpsBaseUrl, models }` 并复用 `hasTargetChanged` 防重配；L2 零公网边界 | 预览/报错/名称零明文 Key（禁 `maskedSecret`）；疑义/漂移拒写零发网 |
| `CONTRACT-PCCUX-pcc-005` / `REQ-007`..`009`, `IMP-004` | `core/` & `takeover-tx.ts` / `TakeoverModal` | `PreviewFileDiffSchema`、`pcc.cli.preview_takeover` & `pcc.cli.takeover` | `v1 -> v1.2`（保留必填字段，新增全可选） | `PreviewFileDiffSchema` 增可选 `diffMode`（`"unified" \| "empty" \| "safe_summary"`）、`hasChanges`、`dimension`、`format`、`addedLines`、`removedLines`、`redactedCount`、`truncated`、`beforeRedacted`、`afterRedacted`、`hunks`、`summaryItems`；`PreviewTakeoverResult` 增 `planFingerprint?` 与 `warnings?`；`planFingerprint` 覆盖 `(targetId, sortedDimensions, expectedFiles, enabledProvidersCatalogDigest, activePort, gatewayTokenHash, useEnvRef)`；`TakeoverTx.takeover` 在目标锁 + `FileWriteLockRegistry` 物理路径锁内构建**唯一冻结 `ctx`**，先校验 `expectedFiles` 与 `planFingerprint` 后**复用同一 `ctx`** 执行快照与落盘，不一致则零副产物返 `PREVIEW_STALE` | 未知/不确定/空态规则见 §4.2 A 与 §5.2，任一侧不安全全省略、零原文与异常泄露 |
| `CONTRACT-PCCUX-pcc-006` / `REQ-007`, `018`, `IMP-004` | `hooks/rpc.ts` & `cli-hooks.ts` / `HooksTab` | `pcc.hooks.preview_cli_group`（**新增**） & `pcc.hooks.update_cli_group` / `pcc.hooks.save_cli` | `v1 -> v1.2` | 预览与双写入口共用 `planCliGroupUpdate`；`preview_cli_group` 返回 `{ previewDigest, expectedFileSha256, ... }`（`previewDigest` 为 `(targetId, groupId, action, canonicalEntries, expectedFileSha256)` 之 SHA-256）；新 UI 提交必传 `{ expectedFileSha256, expectedPreviewDigest }`（旧调用省略兼容），写前校验载荷摘要不一致返 `PREVIEW_PAYLOAD_MISMATCH`（文件漂移返 `PREVIEW_STALE`）；**跨 Hooks 与 `TakeoverTx` 共享 `FileWriteLockRegistry`（按 `fs.realpathSync(filePath)` 索引）**在读校验与原子写期间互斥，消除并发覆写 `~/.claude/settings.json` 等共享文件；预览与拒绝分支严格零写盘 | 对 `herdr`/`external-unknown`/Pi 均返 `PROTECTED_HOOK_LOCKED`，零写盘 |
| `CONTRACT-PCCUX-pcc-007` / `REQ-001`, `002`, `019` | `shared/types.ts` / `ControlCenterScreen` & E2E | `TabIdSchema` & `ClientTabDefinition` | `v1 -> v1.1` | `TabId = "providers" \| "takeover" \| "mcp" \| "skills" \| "hooks"`；`icon` 联合增 `"ShieldCheck"`；全消费者同步覆盖 `ControlCenterScreen.tsx:106-112` 初始深链与 `tests/e2e/pcc.e2e.mjs:1998-2005` | 纯客户端路由视图 |
| `CONTRACT-PCCUX-pcc-008` / `REQ-016`, `IMP-006` | `mcp/rpc.ts` / `McpTab` | `pcc.mcp.list` (`McpServerViewSchema`) | `v1 -> v1.1`（向后兼容最小扩展） | `McpServerViewSchema` 仅增可选 `toolNames?: string[]`（仅从 `server/modules/mcp/rpc.ts:48-65` 既有 `cache.getTools(server.serverId, server.configRevision)` 读取工具名字符串，无 `description`、不联网扫描、不改 MCP transport） | 仅暴露已缓存工具名，零凭据 |

### 4.2 核心 DTO Schema 与接口定义示例

#### A. `PreviewFileDiffSchema` 与 `cliTakeoverRpc` 扩展（`shared/types.ts` & `shared/rpc.ts`）

```ts
export const DiffLineSchema = z.object({ // 分离的双栏行号与单字符前缀 DTO（供前端直接着色，无需二次猜前缀）
  type: z.enum(["context", "add", "remove"]), // 行类型：对应前缀 ' ' / '+' / '-'
  oldLine: z.number().int().positive().nullable(), // 旧文件 1-based 行号（add 时为 null）
  newLine: z.number().int().positive().nullable(), // 新文件 1-based 行号（remove 时为 null）
  text: z.string(), // 已脱敏的单行纯文本（不含前导前缀）
});

export const DiffHunkSchema = z.object({
  header: z.string(), // 标准 @@ -oldStart,oldCount +newStart,newCount @@
  lines: z.array(DiffLineSchema),
});

export const PreviewSummaryItemSchema = z.object({
  action: z.enum(["add", "modify", "remove"]),
  path: z.string().min(1), // 已经 Redactor 口径过滤的结构化路径（不安全/未知格式下不输出）
  dimension: TakeoverDimensionSchema.optional(),
  beforePreview: z.string().optional(),
  afterPreview: z.string().optional(),
});

export const PreviewFileDiffSchema = z.object({
  path: z.string().min(1), // 必填兼容字段
  existed: z.boolean(), // 必填兼容字段
  willCreate: z.boolean(), // 必填兼容字段
  redactedDiff: z.string(), // 必填兼容字段（单字符前缀 '+'/'-'/' ' 的标准 Unified Diff 或安全摘要）
  dimension: TakeoverDimensionSchema.optional(),
  format: z.enum(["json", "toml", "kv", "unknown"]).optional(),
  diffMode: z.enum(["unified", "empty", "safe_summary"]).optional(), // 明确区分标准 Diff、无实质变化/空文件、安全摘要分支
  hasChanges: z.boolean().optional(), // before === after 或空文件创建/删除无实质变更时为 false
  addedLines: z.number().int().nonnegative().optional(),
  removedLines: z.number().int().nonnegative().optional(),
  redactedCount: z.number().int().nonnegative().optional(),
  truncated: z.boolean().optional(), // 超出 4000x4000 有界 LCS 上限时显式标记为 true，表示退化为受控摘要
  hunks: z.array(DiffHunkSchema).optional(), // 结构化双栏行号 hunk 列表（empty 为 []，safe_summary 省略）
  beforeRedacted: z.string().optional(), // empty 与 safe_summary 时双方全文均省略
  afterRedacted: z.string().optional(), // empty 与 safe_summary 时双方全文均省略
  summaryItems: z.array(PreviewSummaryItemSchema).optional(), // safe_summary 时路径省略
});
// PreviewTakeoverResultSchema (allowed: true) 增可选 planFingerprint?: string 与 warnings?: string[]
// cliTakeoverRpc.input 增可选 planFingerprint?: string；cliPreviewTakeover 输出须先经外层 DTO safeParse 序列化校验
// 空态与降级规则：当 before === after 或为空文件创建/删除时，hasChanges=false、hunks=[]、diffMode="empty" 且同时省略 beforeRedacted 与 afterRedacted（与 safe_summary 一致），新旧 UI 展示「无实质内容变更」且不走标准 hunk 解析；
// 当安全摘要分支触发时，diffMode="safe_summary"、omit hunks/beforeRedacted/afterRedacted/summaryItems 路径，前端直接渲染安全摘要横幅而不解析 hunk。
```

#### B. 路由组停用字段与试跑 RPC（`shared/rpc.ts`）

```ts
export const RoutingGroupViewSchema = z.object({
  groupId: z.string().min(1),
  name: z.string().min(1),
  modelAlias: z.string().min(1),
  disabled: z.boolean().optional().default(false),
  members: z.array(z.object({ accountId: z.string().min(1), upstreamModel: z.string().min(1) })),
});

export const providersUpsertGroupInputSchema = z.object({
  groupId: z.string().min(1).optional(),
  name: z.string().trim().min(1),
  modelAlias: z.string().trim().min(1),
  disabled: z.boolean().optional(), // 新建省略默认 false；原地编辑省略保留已存 disabled，显式 false 才恢复启用
  members: z.array(z.object({ accountId: z.string().min(1), upstreamModel: z.string().min(1) })), // 新保存 members=[] 在 store.mutate 内返回 EMPTY_GROUP_MEMBERS
});

export const providersTestGroupRpc = defineRpc({
  name: "pcc.providers.test_group",
  input: z.object({
    groupId: z.string().min(1),
    mode: z.enum(["dry_run", "probe"]).default("dry_run"),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true), // 外层 ok 仅表示 RPC 查组与校验执行成功
      groupId: z.string(),
      modelAlias: z.string(),
      disabled: z.boolean(),
      statusReason: z.enum(["ready", "group_disabled", "empty_group", "no_available_candidates"]),
      candidates: z.array(z.object({
        accountId: z.string(),
        label: z.string(),
        protocol: ProviderProtocolSchema,
        upstreamModel: z.string(),
      })),
      skipped: z.array(z.object({
        accountId: z.string(),
        label: z.string().optional(),
        reason: z.string(), // "missing_account" | "cooldown" | "auth_expired" | "disabled" | "invalid_target" | "api_key_required"
      })),
      probe: z.object({ // 仅当 mode === "probe" 且 statusReason === "ready" 时存在
        attemptedAccountId: z.string(),
        upstreamModel: z.string(),
        ok: z.boolean(), // 内层 probe.ok 表示真实上游探测成功与否
        latencyMs: z.number().nonnegative(),
        statusCode: z.number().int().optional(),
        message: z.string(),
      }).optional(),
    }),
    z.object({ ok: z.literal(false), code: z.enum(["GROUP_NOT_FOUND"]), message: z.string() }),
  ]),
});
```

#### C. 统一 Magpie 路由组与 `zcode` 静态 Key 导入契约（复用 `QuickImportService` · `shared/rpc.ts:818-930`）

- **唯一入口与精确 Zod Schema 增量扩展**：继续使用 `pcc.import.preview` 与 `pcc.import.apply`，**不新增**平行的 `pcc.providers.import_magpie_*` RPC。精确增量 Schema 如下（严格禁止添加 `maskedSecret` 泄露掩码或凭据片段，与 `shared/rpc.ts:833-849` 一致）：
  ```ts
  export const ImportItemKindSchema = z.enum(["mcp", "provider", "routing_group"]);
  // ImportPreviewItemSchema 增量可选字段：
  //   dependencyIds: z.array(z.string().min(1)).optional(),
  //   secretStatus: z.enum(["present", "missing"]).optional(),
  //   skipCode: z.enum(["SKIP_DISABLED_OR_UNENABLED", "DUPLICATE_LOGIN_ID", "INVALID_SOURCE_PATH", "UNTRUSTED_TARGET", "NON_STATIC_CREDENTIAL"]).optional(),
  // ImportApplyItemResultSchema (importApplyRpc.output[ok=true].results[]) 增量可选字段：
  //   code: z.enum(["CONFLICT_SKIPPED", "DEPENDENCY_MISSING", "SOURCE_DRIFT", "VAULT_WRITE_FAILED", "CONFIG_WRITE_FAILED"]).optional(),
  // importApplyRpc.output[ok=true] 增量可选字段：rollbackWarnings: z.array(z.string()).optional()
  // importApplyRpc.output[ok=false]（批级失败响应，沿用 shared/rpc.ts:928 既有错误码字段 `code`，不另造平行 `errorCode` 破坏已有调用方）：
  //   code: z.enum(["PREVIEW_EXPIRED", "PREVIEW_NOT_FOUND", "SOURCE_DRIFT", "INVALID_SELECTION", "UNKNOWN_ITEM_ID", "APPLY_WRITE_FAILED"]),
  //   invalidItemIds: z.array(z.string().min(1)).optional(), // 当 code === "UNKNOWN_ITEM_ID" 时附带未知/篡改 itemId 列表
  //   rollbackWarnings: z.array(z.string()).optional(), // Config 写失败时：分支 A 为 []；分支 B 为 ["vault_cleanup_failed:provider:<accountId>", ...]
  ```
- **物理路径边界与句柄绑定（消除 TOCTOU，严禁二次按路径读盘）**：线上固定 `root = fs.realpathSync(PathResolver.magpieDir())`（移除任何客户端 `sourceDir` 参数；单测仅经 `PathResolver` 注入）。对 `providers.json`、`plugin-providers.json`、`logins.json` 的安全读取**严禁“先 `lstat/realpath` 再按路径二次 `readFile`”**；扫描与提交重读时必须固定执行：① 先校验 `root = fs.realpathSync(PathResolver.magpieDir())`；② 通过 `fs.promises.open(candidatePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)` 打开受控文件句柄 `fh`；③ 在 `try/finally` 中对已打开的 `fh.stat()` 验证 `isFile()`，且对比父目录 `realpath === root` 与目标文件 `realpath` 对应 `lstat` 的 `(dev, ino)` 完全一致；④ **仅从同一个已验证的 `fh.readFile("utf8")` 读取内容**。遇到符号链接（`ELOOP`）、非常规文件、目录逃逸或 `(dev, ino)` 不一致立即关闭句柄（`await fh.close()`）并拒绝（`INVALID_SOURCE_PATH`），保证校验后发生替换时零越界密钥读取。
- **`plugin:zcode` `on` 三态筛选、稳定排序与 ID 冲突规则（依据 `EVID-003`）**：
  - 读取 `plugin-providers.json` + `logins.json` 中 `plugin:zcode` 条目：**仅 `on === true` 且非 `hidden`、非 `off`、非 `disabled`、且为显式静态 `api_key`（非空白/非占位符、非未知 OAuth）的记录入选**；`on === false` 或缺失 `on` 一律跳过（标 `unsupported` 并记录结构化跳过原因 `skipCode: "SKIP_DISABLED_OR_UNENABLED"`，与 `01:195` 及 `02:118` 完全一致）。
  - 合格条目按 `order` 升序 + `loginId` 字典序确定稳定展示顺序，生成稳定候选 ID **`magpie-login:zcode:<loginId>`**（不依赖数组下标）；若源中出现重复 `loginId`，拒绝该冲突条目并标记 `skipCode: "DUPLICATE_LOGIN_ID"`。
  - 彻底移除“自动跨 Key 回退”：存在多条合格 `on: true` 静态 Key 时全部独立列出由用户显式勾选，`groups` 绑定对应唯一选定账号或既有 PCC 账号。
- **完整受信元组确认、防重配与 L2 零公网边界**：
  - 受信 HTTPS 目标仅限 **`https://open.bigmodel.cn/api/anthropic/v1`**（首选，对齐 `GLM-5.4` / `GLM-5.3-Flash` 模型覆盖 URL）或 **`https://api.z.ai/api/anthropic/v1`**（仅当源模型显式声明且未覆盖时；由 `plugin-providers.json` 对应模型 `baseURL` 字段唯一映射，无覆盖取 provider 默认，均不在白名单则拒绝 `UNTRUSTED_TARGET`）。
  - 锁内与预览统一冻结完整元组：`{ selectedItemId, trustedHttpsBaseUrl, protocol: "anthropic_messages", pathMode: "base-relative", credentialMode: "protocol-default", models }`（对照 `shared/provider-presets.ts:6-7` 与 `upstream-request.ts:88-93,135`：`pathMode: "base-relative"` 将 `/v1/messages` 剥离 `/v1` 拼接为 `/api/anthropic/v1/messages` 不重复 `/v1`；`credentialMode: "protocol-default"` 发送 `x-api-key` 头）；任何疑义拒写且**零网络请求**。
  - **已入库同 Key 防重配**：复用既有 PQS-01 `hasTargetChanged` 防线（`providers/rpc.ts:287` & `upstream-request.ts:46-61`，跨目标编辑保存拒绝复用旧 Vault Key）。
  - **L2 E2E 零公网边界**：L2 导入后只走零网络 `dry_run` 试跑或仅在明确注册的测试传输接缝（`ProvidersModuleOptions` 测试句柄）下探测，**严禁将回环 URL 放宽进生产 `zcode` 目标白名单**。
- **`apply` 批级/条目错误码、提交顺序与确定性重试收敛矩阵**：
  - **批级区分**：缺必填 `previewToken` 或空 `itemIds` 走 Zod `VALIDATION_ERROR`（空选拦截至 `INVALID_SELECTION`）；非空未知或 LRU 淘汰 token 返 `PREVIEW_NOT_FOUND`；TTL（5 分钟）过期返 `PREVIEW_EXPIRED`；**入参存在未知或篡改 `itemId` 时，在任何 Vault/Config 写入前整批失败返回 `{ ok: false, code: "UNKNOWN_ITEM_ID", invalidItemIds, message }`（零写盘）**；锁内重读整源或三文件漂移导致批取消返 `{ ok: false, code: "SOURCE_DRIFT", message }`（单个非耦合条目漂移返回 `outcome: "stale", code: "SOURCE_DRIFT"`）。
  - **严格提交顺序、确定性派生与分支补偿**：
    1. **锁内前置校验**：校验全部所选 `itemId` 合法性（未知/篡改 `itemId` 立即整批返回 `{ ok: false, code: "UNKNOWN_ITEM_ID", invalidItemIds, message }`，零写入）、校验选定 `routing_group` 成员依赖完整性（缺少既有可用或同批有效账号标 `outcome: "failed", code: "DEPENDENCY_MISSING"` 跳过该组）、执行三文件句柄绑定与 `SOURCE_DRIFT` 校验；
    2. **确定性 `accountId` 派生与孤立键收敛**：所有导入生成的 `accountId` 对同一稳定候选 `itemId`（如 `magpie-login:zcode:<loginId>`）使用确定性派生映射，使同一候选条目在重复预览与重试提交间恒对应同一 Vault 键 `provider:<accountId>:api_key`；并在写盘前扫描并清理本次/前次未在 `config.json` 中被引用的 `provider:<accountId>` 残留导入键；
    3. **写 Vault 与原子提交 Config**：先将新增账号写入 Vault 并记录 `writtenVaultKeys`（单条失败清理自身 ref 记 `VAULT_WRITE_FAILED` 并级联 `DEPENDENCY_MISSING` 至依赖组），再在**单次 `store.mutate` 原子提交**写入账号 + 路由组；
    4. **配置提交失败（`CONFIG_WRITE_FAILED`）双分支持久化与重试收敛**：立即删除本批 `writtenVaultKeys`，按补偿结果拆分为两条确定性分支：
       - **分支 A（Config 写失败且 Vault 删除补偿成功）**：返回 `{ ok: false, code: "APPLY_WRITE_FAILED", rollbackWarnings: [], message }`，`config.json` 保持不变，`secrets.json` 零残留本批新增凭据；
       - **分支 B（Config 写失败且 Vault 删除补偿失败）**：返回 `{ ok: false, code: "APPLY_WRITE_FAILED", rollbackWarnings: ["vault_cleanup_failed:provider:<accountId>", ...], message }`，`config.json` 保持不变；故障恢复后用户重新执行 `pcc.import.preview` + `pcc.import.apply` 重试时，**原残留键会被确定性覆写绑定至新账号（若本次仍选中）或被显式清理（若本次未选）**，重试成功后 `secrets.json` 零未引用孤立凭据、零重复账号/组；
    5. **冲突与幂等**：已存在同名账号/路由组按 `outcome: "conflict", code: "CONFLICT_SKIPPED"` 跳过；重复 `apply` 已导入项幂等返 `outcome: "existing"` 零重复。

---

## 5. 核心算法与适配器详细设计

### 5.1 唯一有界 LCS Unified Diff 算法契约（`server/core/diff.ts`）

1. **输入**：`beforeText: string`（已脱敏文本）、`afterText: string`（已脱敏文本）、`contextLines = 3`、`maxMatrixCells = 16_000_000`（`4000 × 4000` 变更区间上限）。
2. **空态与无实质变更守卫（优先于 hunk 计算）**：若 `beforeText === afterText`，或为空文件创建/删除（双方有效正文均为空且无实质变更），立即返回 `hasChanges: false`、`hunks: []`、`addedLines: 0`、`removedLines: 0`、`truncated: false`、`diffMode: "empty"`、`redactedDiff: "(无文本变化)"`，**并同时省略 `beforeRedacted` 与 `afterRedacted`（与 `safe_summary` 一致）**；新旧 UI 展示「无实质内容变更」且不走标准 hunk 解析。
3. **预处理裁剪**：按 `\r?\n` 拆行，剥离公共前缀行 `prefixCount` 与公共后缀行 `suffixCount`，仅对变化区间 `[prefixCount, len - suffixCount)` 评估矩阵规模 `m * n`。
4. **唯一算法与超界受控退化**：
   - 若 `m * n <= maxMatrixCells`：执行标准基于前缀/后缀裁剪的 LCS DP 回溯（`equal` / `delete` / `insert`），返回 `truncated: false`、`hasChanges: true`、`diffMode: "unified"`；
   - 若 `m * n > maxMatrixCells`：**不再伪造全量精确 hunk**，显式设置 `truncated: true`、`hasChanges: true`、`diffMode: "safe_summary"`（或带截断头部 `[差异矩阵超界，已降级为受控摘要]` 的有界摘要，仅保留变更起止范围、前后统计及前 200 行样本摘要）。
5. **Hunk 与标准单字符前缀输出**：
   - 将相邻距离 `<= 2 * contextLines` 的改动合并为同一 hunk，输出标准 `@@ -<oldStart>,<oldCount> +<newStart>,<newCount> @@`；
   - 结构化 `hunks` 输出 `{ type: "context" | "add" | "remove", oldLine, newLine, text }` 分离双栏行号 DTO；
   - `redactedDiff` 文本严格采用标准单字符 Unified Diff 行前缀（`' '` / `'+'` / `'-'`，不附加多余空格），返回 `addedLines`、`removedLines`、`truncated`。

### 5.2 原生 TOML 保格式脱敏算法（`server/core/toml-redactor.ts`）

针对 Codex `config.toml`（含注释、空行、节头与行内表），严格遵循以下零明文闭环规则：
1. **严格复用 `Redactor` 敏感键/容器规则（`server/core/redactor.ts:10-23, 52-60, 280-324`，不另造隐式敏感键）**：
   - 命中 `isSensitiveConfigKey(key)`（`SENSITIVE_KEY_PATTERN` 含 `api_key`/`token`/`secret`/`authorization`/`bearer`/`password` 等，**不含普通 `keys`**）且非合法 `ENV_REF_POINTER_KEYS`（仅放行匹配 `/^[A-Z][A-Z0-9_]{1,63}$/` 的 `env_key` / `bearer_token_env_var`）；
   - `[...env]` / `env` 表中非 `isSafeEnvConfigKey(key)`（`SAFE_ENV_KEY_EXACT` / `SAFE_ENV_KEY_SUFFIXES`）的键；
   - `http_headers` / `headers` / `httpHeaders` 表中仅放行 `SAFE_HTTP_HEADER_NAMES` 白名单的 9 个标准非敏感头（`content-type`、`accept`、`accept-encoding`、`accept-language`、`user-agent`、`cache-control`、`origin`、`referer`、`host`，保留原值），**其余自定义头（如 `X-Custom`）按 `redactor.ts:13,291` 保守全脱敏**；
   - 命令行数组键（`command`/`args`/`argv`/`commandargs`/`cmd_args`）复用 `redactCommandArgs` 口径。
2. **语法与跨度安全前置守卫（严禁回落 KV）**：调用 `smol-toml` 分别解析 `before` 与 `after`。对于已知 TOML 路径，一旦任一侧解析抛出异常，或任一敏感键/容器的值为**数组、内联表、多行字符串（`"""`/`'''`）、含转义或续行 `\`、非字符串值（数字/布尔/对象/数组）**、或词法切片提取原文与 AST 解析值不精确一致（无法确定单行字面量跨度），立即判定**不安全**并整文件降级走 `adapters/types.ts:209-217` 安全摘要，**严禁回落 KV**。
3. **before/after 两侧共用敏感值收集与清洗策略**：
   - **第 1 步（两侧收集注册）**：先对 `before` 与 `after` 分别执行上述 AST 解析与受控敏感字段收集，将两侧全部非占位符（排除 `${VAR}`/`{env:VAR}`）敏感值（**含原先未登记的短值 `<8` 字符**）统一注册进**同一个共享 `Redactor` 实例**（自动生成 `collectSecretVariants` 覆盖的原始、JSON 转义、大小写 URL 编码、Base64/Base64URL 等全部可区分编码变体）；
   - **第 2 步（安全闸门与确定跨度替换）**：仅当 `before` 与 `after` **两侧均**语法有效且全部敏感字段均为确定单行字面量跨度时，分别对两侧执行精确单行原文跨度替换（`"****"` 或 `"Bearer ****"`，保留引号风格与行尾 `# comment`），再对替换后文本、`redactedDiff`、`summaryItems` 与错误消息统一调用该共享 `Redactor.redactString`；
   - **第 3 步（Fail-Closed 全省略）**：任一侧不安全、跨度不确定或语法损坏时，**两侧全文（`beforeRedacted`/`afterRedacted`）、`hunks` 与结构化 `summaryItems` 路径均省略**，仅返回 `diffMode: "safe_summary"` 的 `adapters/types.ts:209-217` 安全摘要（零原文、零解析器异常）。

### 5.3 客户端适配器增强规范

| 适配器 | 文件路径 | 具体修改规则（均需保留无关原有字段与逐行中文注释） |
| --- | --- | --- |
| `ClaudeClientAdapter` | `server/core/adapters/claude.ts:42-54` | 仅在 `dims.includes("providers")` 时清理 `next.modelPicker.options` 中的 `"via magpie"` / `magpie/*` 残留与 `env.CLAUDE_CODE_MODEL_CAPABILITIES` 中的失效 `magpie/` 映射（保留用户非 Magpie 项、`hooks`、`permissions`）；`dims.includes("mcp")` 仅改 `~/.claude.json` 的 `mcpServers`，保持两维度严格独立 |
| `PiClientAdapter` | `server/core/adapters/pi.ts:89-143` | 1. **收紧 `defaultModel` 与受控指针改写（`126-135`）**：移除 `slice(indexOf("/") + 1)` 截断逻辑；针对 `defaultModel`、`jevRouter.options`、`jevRouter.fallback`、`compaction.modelOverrides`、`fallback*`/`models`：<br/>   - **非 `magpie/*` 且非已托管旧前缀的自定义模型**（如 `"openai/gpt-6.2-sol"`）：**原样保留**；<br/>   - **授权 `magpie/<target>` 引用**（及 `defaultModel` 历史错拼 `pcc/<target>`）：若 `<target>` 在当前只读启用 PCC 目录（启用路由组 `modelAlias`/`name` 或启用账号声明模型）中存在**真实有效映射** → 改写为 `pcc/<target>`；若**无真实有效映射或目标组已停用** → **原样保留该引用不误改死链，同时不移除 `providers.magpie`，并在预览 `warnings` 中明确提示缺失映射的模型 ID**；<br/>2. **`buildNextModels` 同源目录生成**：`providers.pcc.models` **仅由注入的同一份只读已启用 PCC 目录（`ctx.getProvidersCatalog?.()`）生成**，无可用模型时输出 `[]`（严禁克隆 `prevMagpie.models` 或伪造 `group/normal`）；**只有当 Pi 配置中不再有任何未迁移的 `magpie/*` 引用且已启用 `"providers"` 维度时，才安全移除旧 `providers.magpie`**；`mcp` 维度严格独立 |
| `OpenCodeClientAdapter` | `server/core/adapters/opencode.ts:61-148` | 1. `dims.includes("providers")`：同 Pi 口径！顶层 `model` 及 `agent.*`/`agents.*` 中**仅迁移授权 `magpie/*` 且在 PCC 目录有真实有效映射的字段**；无映射或目标组停用时**原样保留并记入预览 `warnings`**，用户自定义非 `magpie` agent 模型原样保留；**仅在配置中无剩余未迁移 `magpie/*` 引用且已启用 `"providers"` 维度时，才安全移除 `provider.magpie`**；<br/>2. `dims.includes("mcp")`：仅更新 `mcp.pcc` 并移除 `mcp.magpie`；`providers` 与 `mcp` 维度严格独立（未选 `mcp` 时绝不动 `mcp.magpie`） |

> **单次冻结上下文与一致性锚点**：`TakeoverTx.previewTakeover`（`takeover-tx.ts:361-362`）与 `TakeoverTx.takeover`（`takeover-tx.ts:403-418`）通过 `planFingerprint`（覆盖 `targetId, sortedDimensions, expectedFiles, enabledProvidersCatalogDigest, activePort, gatewayTokenHash, useEnvRef`）锚定全部有效输入；`takeover()` 在目标互斥锁 + `FileWriteLockRegistry` 物理路径锁内构建**唯一一份冻结上下文 `ctx`**，校验 `expectedFiles` 与 `planFingerprint` 一致后**直接复用该同一 `ctx`** 执行预检、快照与落盘，彻底消除校验后二次求值漂移。

---

## 6. 前端架构改造设计（方案 A + P0/P1/P2）

### 6.1 共享设计 Token 与通用弹窗（`client/shell/tokens.ts` & `ConfirmModal.tsx`）

1. **`client/shell/tokens.ts`**：收敛 `radius`、`fontSize`、`spacing`、`isCompactViewport(layout, width)` 断点（`Boolean(layout?.compact) || width < 640`）与全站唯一中文状态映射字典（`ACCOUNT_STATE_LABELS`、`MCP_STATUS_LABELS`、`TARGET_STATUS_LABELS`、`SKILL_STATE_LABELS`）；颜色全部读取 `theme.colors.*`。
2. **`ConfirmModal.tsx`**：统一承载删除账号（展示受影响的路由组名称列表 `affectedGroups`）、删除路由组、删除 MCP 上游、清空整组 CLI Hooks 的二次确认交互（支持危险红色 CTA 与 `Escape` 取消，取消零副作用）。
3. **`QuickImportModal.tsx`**：Web 端 `<dialog>` 遮罩与窄窗容器对齐 `tokens.ts`，复用 `pcc.import.preview`/`pcc.import.apply` 展示 Magpie `zcode`（多条目显式独立勾选，无自动跨 Key 回退）与 `routing_group`，并对 `SOURCE_DRIFT` 提供清晰重新扫描引导。

### 6.2 壳层与 5-Tab 重构（`ControlCenterScreen.tsx` & `TakeoverTab`）

1. **精简顶栏与统一刷新分发**：
   - 顶栏仅保留：标题 + 端口运行态徽章 + 单一统一「刷新」按钮 + 「诊断与快照」抽屉按钮 + 「导入配置」主按钮；移除各 Tab 内部重复刷新按钮与底部常驻折叠诊断栏。
   - **统一刷新分发与草稿保护**：顶栏「刷新」通过共享刷新信号/回调触发**全局壳层（`runtime.status`、`cli.scan`、`cli.snapshots`）+ 当前激活 Tab 自身既有的列表刷新入口**（`providers.list` / `mcp.list` / `skills.list` / `hooks.list`）；刷新仅重读列表数据，**严禁重置或覆盖任何已打开弹窗的未保存表单草稿**，并通过单调递增的 `refreshOpId` 防止慢回包覆盖新态。
2. **5-Tab 一级导航与消费者对齐**：`TabIdSchema` 更新为 `["providers", "takeover", "mcp", "skills", "hooks"]`；同步更新 `ControlCenterScreen.tsx:106-112` `initialTab` 深链分支以放行 `"takeover"`，并同步更新 `tests/e2e/pcc.e2e.mjs:1998-2005`。
3. **`TakeoverTab` & `DiagnosticsDrawerModal.tsx`**：原底部 6 目标接管矩阵独立为第 2 Tab；运行态诊断、端口重启、Token 轮换、Magpie 退场状态与快照一键还原收纳于诊断抽屉。

### 6.3 各 Tab 改造清单

- **`ProvidersTab`（`模型与路由`）**：
  - 顶部三段胶囊：`上游账号` | `路由组` | `OAuth 授权`。
  - **上游账号分段**：列表卡片 + 中文健康徽标 + `AccountEditorModal`（内含 `ProviderPresetPicker`、`ProviderModelsSection`）；预设点击 OAuth 登录时切至 `OAuth 授权` 分段、聚焦活跃会话并启动 §3.2 有界轮询（注入统一 `clock: { now(); setTimeout(); clearTimeout() }` 与测试同源；维护单调 `currentPollToken`、同代 `inFlightToken` 与 `AbortController`，每轮单次 `status()` 受 `AbortController` 与 `REQUEST_TIMEOUT_MS = 10_000` 约束；启动轮询即注册独立 `90_000ms` 绝对截止定时器；90s 截止/手动点击「检查状态」/启动或切换新会话时立即调用旧 `AbortController.abort()` 并递增 `currentPollToken` 释放旧挂起槽位，新代际立即允许发起新一次 `status()` 且保持同代单在途，旧代际 `token !== currentPollToken` 迟到回包/异常零写状态零提示；`local`/`paste` 兼容、终态与卸载清理）。
  - **路由组分段**：卡片展示组名、别名、启停徽标、成员链中文健康态、若与独立声明模型重名则显示非阻塞命名冲突提醒、停用开关、「试跑验证」按钮（区分外层 `ok` 与 `probe.ok`；仅探测第 1 候选且不推进状态）、编辑按钮、删除二次确认；`RoutingGroupEditorModal` 支持原地编辑（传 `groupId` 并保留既有 `disabled` 值，显式切换才改）、可视化成员编排器（下拉账号+模型+上下重排，拒绝提交空成员；历史遗留空组只读展示提醒并可补全成员或删除）。
- **`TakeoverModal.tsx`（预览接管弹窗）**：
  - 摘要头 + 三视图切换（`结构化摘要 + Diff` | `仅 Diff` | `修改前后对比`）+ 可折叠手风琴（`providers`/`mcp` 标签、单字符 `+`/`-`/` ` 双栏行号着色、`truncated` 受控摘要提示、独立 `ScrollView` `maxHeight: 320`）+ 无映射引用 `warnings` 提醒。
  - 当 `diffMode === "empty"` / `hasChanges === false` 时直接展示「无实质内容变更」且不走标准 hunk 解析；当 `diffMode === "safe_summary"` 时直接渲染安全摘要横幅而不解析 hunk；当旧服务端响应缺可选扩展字段或缺少 `planFingerprint` 时，优雅降级仅展示 `redactedDiff` 并在提交时省略 `planFingerprint`；遇到 `PREVIEW_STALE` 时禁用确认按钮并展示弹窗内「重新预览」，点击递增 `previewOpId`，直至最新预览成功返回新 `expectedFiles` + 可选 `planFingerprint` 前确认按钮保持禁用（晚回包不可解锁）。
- **`McpTab.tsx`**：端点策略行默认折叠，展开后读取 `McpServerViewSchema.toolNames`（仅缓存工具名数组，无 `description`）渲染可搜索勾选芯片矩阵；当 `toolNames` 缺失/为空或 `configRevision` 刷新缓存未重建时，优雅保留手输输入框并继续展示已保存的 `disabledTools` 名称不丢失。
- **`SkillsTab.tsx`**：顶部搜索框 + 状态筛选胶囊（`全部` / `已链接` / `异常或冲突`）；单卡默认折叠 5-CLI 状态网格。
- **`HooksTab.tsx`**：CLI 本地组支持结构化条目表单（合并保留未知字段）与「高级 JSON」切换；保存前调用 `pcc.hooks.preview_cli_group` 弹出通用 Diff 预览并携带 `{ expectedFileSha256, expectedPreviewDigest }` 确认调用 `update_cli_group`；清空接入 `ConfirmModal`；`herdr`/`external-unknown`/Pi 维持只读硬锁。

---

## 7. 兼容矩阵、实施顺序与本机配置迁移清单

### 7.1 消费者/提供方兼容与降级矩阵

| CONTRACT | 消费者 / 提供方版本 | 组合行为与降级规则 | 必须保持的 AC | 验证方法 | 当前状态 |
| --- | --- | --- | --- | --- | --- |
| `CONTRACT-001` | 旧配置/旧编辑调用 / 新服务端 | 缺 `disabled` 按 `false` 读回；编辑入参省略 `disabled` 保留原已存值；历史删账号空组只读可读可修复 | `AC-004` | 旧配置读回+旧客户端编辑+并发删除单测 | 计划中 |
| `CONTRACT-003` | 旧客户端 (`pcc/group/*`) / 新网关 | 先精确匹配原名，未命中再剥单层 `pcc/`；Gemini 路径单次 `%2F` 编码；停用组过滤不阻断同名声明模型 | `AC-005` | `gateway.test.ts` 四协议+冲突+编码单测 | 计划中 |
| `CONTRACT-005` | 旧消费方 / 新 `PreviewFileDiff` | 只读 `redactedDiff` 仍可得标准单字符前缀 Unified Diff、`"(无文本变化)"` 或安全摘要 | `AC-007` | `core.test.ts` 外层 DTO `safeParse` 序列化校验 | 计划中 |
| `CONTRACT-005` | 新 UI / 旧服务端（缺可选字段与 `planFingerprint`） | 缺 `format`/`diffMode`/`hasChanges`/`hunks`/`summaryItems`/`beforeRedacted`/`afterRedacted`/`truncated`/`planFingerprint` 时降级单视图展示 `redactedDiff`，提交与重预览省略 `planFingerprint` | `AC-008` | 前端/组件降级渲染与混合提交单测 | 计划中 |
| `CONTRACT-005` | 旧客户端 / 新 `cliTakeover` 服务端 | 旧客户端省略 `planFingerprint` 调用 `pcc.cli.takeover` 时，仅校验既有 `expectedFiles` 锚点保持向后兼容 | `AC-009` | `takeover-tx` 混合版本兼容单测 | 计划中 |
| `CONTRACT-005` | 任意消费方 / 空态或安全摘要分支 | `diffMode === "empty"`（`hasChanges: false`、`hunks: []`，同时省略 `beforeRedacted` 与 `afterRedacted`）展示「无实质内容变更」；`diffMode === "safe_summary"`（未知格式或 TOML 任一侧不安全/跨度不确定）直接渲染安全摘要横幅，省略双方全文/`hunks`/`summaryItems` 路径，禁走 hunk 解析与 KV 回落 | `AC-007` | TOML 两侧反例、空态与外层 DTO 单测 | 计划中 |
| `CONTRACT-006` | 旧调用方 / 新 `hooks` 双写入口 | `update_cli_group` 与 `save_cli` 省略 `expectedFileSha256` / `expectedPreviewDigest` 维持原写前硬锁行为；新 UI 必传两者并在跨模块 `FileWriteLockRegistry` 内校验防漂移/防篡改 | `AC-018` | `hooks.test.ts` 双入口+载荷摘要+跨模块锁回归 | 计划中 |
| `CONTRACT-007` | 外部深链/E2E / 新 5-Tab 壳层 | 旧 4-Tab 深链全部兼容，`ControlCenterScreen.tsx:106-112` 与 `pcc.e2e.mjs:1998-2005` 同步支持 `"takeover"` | `AC-002` | E2E 5-Tab 与深链遍历 | 计划中 |

### 7.2 分阶段实施顺序

1. **阶段 1（共享契约与核心引擎）**：更新 `shared/` 契约（保持 OAuth 不变）；实现 `diff.ts`、`toml-redactor.ts`、`file-lock.ts`（`FileWriteLockRegistry`）、更新 `adapters/types.ts`、`takeover-tx.ts`（唯一冻结 `ctx` + 含 `useEnvRef` 的 `planFingerprint`）与 `claude.ts`/`pi.ts`/`opencode.ts`。
2. **阶段 2（服务端模块）**：完成 `providers` 升序 `AccountCommitMutex` + `store.mutate` 校验/`disabled`/`GROUP_ALIAS_CONFLICT`/`resolveRoutingGroupPlan`/`test_group` 与 `gateway.ts`；在 `QuickImportService` 扩展 `O_RDONLY | O_NOFOLLOW` 句柄打开与 `fh.stat()` `(dev, ino)` 绑定校验、`on === true` 静态 Key、`routing_group`、批级 `UNKNOWN_ITEM_ID` 与 Vault 补偿失败确定性重试收敛；更新 `mcp/rpc.ts` `toolNames` 与 `hooks` 共用计划/`previewDigest`/跨模块锁。
3. **阶段 3（前端体验重构与 E2E 同步）**：落地 `tokens.ts`、`ConfirmModal`、`DiagnosticsDrawerModal`、5-Tab 与统一刷新分发、弹窗与 Diff（含 `empty`/`safe_summary`/旧服务降级）/OAuth（统一 `clock`+独立 90s 硬截止+单次 `10s` 超时+`AbortController` 跨代立即释放槽位）/MCP/Skills/Hooks 升级，同步更新单测与 `tests/e2e/pcc.e2e.mjs`。
4. **阶段 4（T06 本机运行态迁移与清理 — 仅在 T06 阶段执行）**：严格按 §7.3 协议执行。

### 7.3 本机配置迁移清单、热缓存同步与唯一回滚协议（T06 专属）

> **重要纪律**：本节**严禁在文档阶段或前置编码测试未通过前执行**。T06 仅在阶段 1–3 全量单测与 E2E 通过后执行。

#### A. 共享停驻窗取像、可重入回滚、解除停驻前数据面核验与受限备份边界

1. **共享停驻窗口与一致前像（`manifest.json`）**：
   - 备份目录 `/tmp/pcc-overhaul-backup-<timestamp>/` 设为 `0700`（归属当前用户），目录内全部文件统一设为 `0600`（含唯一 `manifest.json`、受限 Vault 前像以及**原本已带凭据的 CLI 配置文件如 `~/.pi/agent/models.json`、`~/.zshrc`、`~/.zprofile` 等前像**）。
   - **共享停驻点与同代际原子取像**：迁移前取像与基线校验必须在**同一写冻结/停驻窗口**内完成（停驻管理面与运行时写入，对 `~/.paseo/control-center/config.json` 与 `secrets.json` 同代际原子取像并写入唯一 `manifest.json` 的成对代际哈希），杜绝“分别正确的两个哈希来自不同代际”。
   - 对本次 T06 涉及的**每一个**目标文件在改动前预先登记：`path`（规范化 `realPath`）、`existed`、`mode`（如 `0600`）、`sha256Before`（不存在为 `null`）、`backupFile`（备份目录内相对路径）、`migrationStep`、`restoreMethod`（**唯一恢复归属**：`tx_restore` 或 `manifest_file_restore`，禁止双主覆盖）。
2. **明确停止条件**：执行前预检任一失败即刻停止且零修改——① `~/.paseo/control-center/` 目录权限非 `0700` 或 `secrets.json` 非 `0600`/JSON 损坏；② 任一受管配置文件存在预料外语法错误（`PARSE_ERROR`）；③ 备份目录 `manifest.json` 与成对前像 SHA-256 核对不一致；④ 任一步骤写入或重载后校验失败（立即触发全量按 `manifest.json` 幂等回滚）。
3. **热缓存一致性、半途恢复失败可重入与解除停驻前置验收**：
   - `ConfigStore`（`config-store.ts:99-156`）与 `SecretsVault`（`secrets-vault.ts:271-286`）启动后以内存热缓存为准，裸执行 `cp -p` 覆盖活跃态文件会导致热缓存分叉并在下次写入时反写覆盖。
   - **迁移规则**：第 1 步在停驻基线核验后启动受控迁移——通过 PCC `pcc.import.preview`/`apply` 与 `pcc.providers.upsert_group`（或停驻写入后重载）同步更新热缓存与磁盘。
   - **可重入回滚规则**：回滚时**先冻结全部写入/停驻服务** → 核验 `manifest.json` 成对前像权限与 `sha256Before` → 对 `manifest.json` 中全部目标（`config.json`、`secrets.json`、受管 CLI 配置、新增文件 `existed: false` 执行 `rm -f` 删除、已归档 `magpie-models.js.disabled` 移回 `magpie-models.js`、以及 `cliRestore` 归属文件）逐项执行幂等恢复；**若成对恢复任一步失败，保持停驻/写入冻结状态绝不开放服务，输出精确失败步骤与文件路径，并允许按同一 `manifest.json` 重复执行回滚直至全部恢复**。
   - **解除停驻的前置验收**：不仅核对全部恢复文件存在性、`mode`、`sha256` 与 `pcc.providers.list`，还必须在触发插件/服务重载（`paseo plugin reload paseo-control-center` 或重启 daemon）后，实测 **Vault 凭据引用解析成功 + 认证网关 `127.0.0.1:3460` Bearer 鉴权（无效 Token 401、有效 Token 200）与预期路由命中**，全部通过才解除停驻开放服务。
   - **演练与实回滚独立记证**：临时根失败注入演练（`L3-DryRun`）与正式环境实际回滚（`L3-LiveRollback`）分列独立记证；正式环境迁移全程成功未触发回滚时，显式标注 `L3-LiveRollback: 未执行实际回滚（仅完成临时根全链路演练）`。
4. **受限备份范围与统一销毁口径**：
   - 整个 `/tmp/pcc-overhaul-backup-<timestamp>/`（`0700` 目录 + 全部 `0600` 文件，覆盖 `secrets.json.preimage` 与原本带凭据的 CLI 配置文件前像）均属**受限迁移备份前像**；**严禁**将前像明文写入日志、预览、Diff、`manifest.json` 或普通验收报告（普通报告与清单严格零明文）。
   - 保留与销毁统一口径：仅在 T06 迁移与验收窗口内保留，**T06 验收签字确认后 24 小时内由用户确认或立即执行受控销毁**（`rm -rf /tmp/pcc-overhaul-backup-<timestamp>/` 并复核目录已删除）。

#### B. T06 目标清单、双成员实测与外部调用方验证依据

| 序号 | 目标路径（T06 授权范围） | `restoreMethod` 与前像约束 | 目标迁移动作（脱敏说明） | 客观验收依据（含双成员与鉴权）与回滚 |
| --- | --- | --- | --- | --- |
| 1 | `~/.paseo/control-center/`（`config.json`, `secrets.json`） | `manifest_file_restore`（`0700`/`0600` 同代际受限前像 + 成对 SHA-256） | 通过 `pcc.import.preview`/`apply`（`PathResolver.magpieDir()`）将选定的 `on === true` `zcode` 静态 API Key 入 Vault（`protocol: "anthropic_messages"`, `pathMode: "base-relative"`, `credentialMode: "protocol-default"`, 受信 HTTPS `https://open.bigmodel.cn/api/anthropic/v1`, `models: ["GLM-5.4","GLM-5.3","GLM-5.3-Flash"]`）；通过 `upsert_group` 建 `normal` (`group/normal`: `Kimi Code/k3.1-pro` → `ZCode/GLM-5.4`) 与 `simple` (`group/simple`: `ZCode/GLM-5.3-Flash`) | **双成员实测**：① `test_group({ groupId: simple, mode: "probe" })` 核验 `GLM-5.3-Flash` `probe.ok`、`attemptedAccountId`、`upstreamModel` 与状态码；② `test_group({ groupId: normal, mode: "probe" })` 核验首成员 `k3.1-pro` + **`test_account({ accountId: zcodeId, model: "GLM-5.4" })`**（按平铺 `{ ok, latencyMs, statusCode?, message }` 判定）专门实测 `normal` 第 2 成员；③ **携带本地网关 Bearer Token** 实测 `POST /v1/chat/completions`（或 `/v1/messages`）调用 `pcc/group/normal` 与 `pcc/group/simple`，记录部署指纹、失败退出条件、脱敏结果与实际工作模式；异常时按 A.3 停驻→可重入恢复→重载+数据面验证 |
| 2 | `~/.claude/settings.json` | `tx_restore`（`Takeover Snapshot` + `manifest` 校验） | 通过升级后的 `ClaudeClientAdapter` 接管清理 `modelPicker.options` 中的 `"via magpie"` 与失效 `CLAUDE_CODE_MODEL_CAPABILITIES` | `claude` 适配器 `inspect` 为 `TakenOver` 且 `magpieRefs: []`；`cliRestore` 回滚 |
| 3 | `~/.pi/agent/{settings.json,models.json,mcp.json}` | `tx_restore`（`Takeover Snapshot` + `manifest` 校验 + `0600` 受限前像） | 通过升级后的 `PiClientAdapter` 修复 `defaultModel`、改写有映射的 `compaction.modelOverrides` 与 `jevRouter` 的 `magpie/group/*` → `pcc/group/*`；从启用 PCC 目录同步 `pcc.models` 并清理 `providers.magpie` | `pi` 适配器 `inspect` 为 `TakenOver` 且 `magpieRefs: []`；非破坏性调用 `pi` 配置校验或 `--help`/dry 检查无格式错；`cliRestore` 回滚 |
| 4 | `~/.paseo/plugin-settings/better-paseo/title-generation.json`、`~/.agents/workflow/references/knowledge-capture.md`、`~/.agents/knowledge-distill/{DESIGN.md,distill/pi_runner.py}` | `manifest_file_restore` | 将上述 4 个 Pi 调用方中 `magpie/group/simple` / `magpie` 切换为 `pcc/group/simple` / `pcc` | **逐项非破坏性凭证**：`title-generation.json` JSON 解析且 `provider="pcc"`、`model="pcc/group/simple"`；`knowledge-capture.md` 与 `DESIGN.md` 核对目标命令参数不含 `magpie` 含精确 `pcc/group/simple`；`pi_runner.py` Python AST/配置解析确认 `pi_provider="pcc"`、`pi_model="group/simple"` |
| 5 | `~/.config/opencode/opencode.json` & `~/.config/opencode/plugins/magpie-models.js` | `opencode.json` 用 `tx_restore`；插件文件用 `manifest_file_restore` | 清理 `opencode.json` 残留 `provider.magpie`/`mcp.magpie` 并对齐有映射 `magpie/*` 模型指针（保留非 Magpie 自定义项）；将 `magpie-models.js` 移出/重命名为 `magpie-models.js.disabled` | `opencode` 适配器 `inspect` 零 `magpieRefs` 且 JSON 合法；`plugins/` 目录不再存在活跃 `.js` 插件；异常时 `cliRestore` + 重命名还原 |
| 6 | `~/.paseo/config.json:310` | `tx_restore` / `manifest_file_restore`（按接管方式二选一锁定于 `manifest.json`） | 将 `agents.metadataGeneration.providers[0].model` 更新为 `"pcc/group/normal"` | `paseo` 适配器 `inspect` 为 `TakenOver`、JSON 校验通过且保留非相关配置键 |
| 7 | `~/.zshrc:314-316` & `~/.zprofile:29-30` | `manifest_file_restore`（`0600` 受限前像） | 仅更新相关注释与端点指向 PCC `3460`（**绝不删除或打印有效凭据**） | `zsh -n` 语法无错 + 子 shell 非破坏性加载检查相关端点变量已切至 `3460` 且**零凭据明文输出** |

---

## 8. 测试接缝与可观测性

| 模块 / DEC | 既有可控接缝与扩展点 | 04 拟采用的 DATA / MOCK | 能测 / 不能测边界 | 脱敏与可观测性 |
| --- | --- | --- | --- | --- |
| `core/diff.ts` & `toml-redactor.ts` | 纯函数输入前后文本与共享 `Redactor` | 敏感键/容器（不含普通 `keys`）、双侧短值与编码变体、单侧不安全/转义/续行/多行/非字符串全省略、空态/安全摘要与外层 DTO `safeParse`、5000 行与 `m*n` 边界/坏 TOML 不回落 KV | 可 100% 确定性测出算法正确性、耗时与零明文；不能替代 UI 渲染 | `addedLines`/`removedLines`/`redactedCount`/`truncated`/`diffMode`/`hasChanges`/hunk 全量可断言 |
| `providers` (`rpc.ts`, `gateway.ts`) | `ProvidersModuleOptions` 可注入 `Clock` 与测试传输接缝 | 升序 `AccountCommitMutex` + `store.mutate` 并发屏障交错、`GROUP_ALIAS_CONFLICT`/`DUPLICATE_ROUTING_GROUP`、共用 `resolveRoutingGroupPlan`、原名不可用 503 不剥 `pcc/`、`test_group(probe)` 仅测第 1 候选（`10_000ms` 超时）、Gemini `%2F`、4 协议转发 | 可测全部路由与状态机；真网 `zcode` 双成员留 T06 实测 | 探测不改账号状态，响应均过 `Redactor.redactString` |
| `imports/` (`QuickImportService`) | `PathResolver` DI（无客户端 `sourceDir`） | 构造 `providers.json` + `plugin-providers.json` + `logins.json`（含符号链接 `ELOOP`/校验后替换 `(dev, ino)` 不一致 `INVALID_SOURCE_PATH`、`on` 三态 `SKIP_DISABLED_OR_UNENABLED`、重复 `loginId`、`DUPLICATE_LOGIN_ID`、缺 `previewToken`/未知 token/过期 token/未知或篡改 `itemId` 批级 `UNKNOWN_ITEM_ID`/三文件漂移 `SOURCE_DRIFT`/依赖缺失 `DEPENDENCY_MISSING`/Vault 补偿成功 `rollbackWarnings: []` 与补偿失败确定性重试收敛） | 可测句柄绑定、筛选、元组绑定、依赖校验、漂移与补偿重试收敛；真实本机连通性留 T06；L2 仅走 `dry_run` 或测试传输接缝 | 哨兵扫描断言非 Vault 文件与 RPC 返回 0 命中（无 `maskedSecret`） |
| `takeover-tx.ts` & `hooks/` | `AtomicFsOptions.faults`、共享 `FileWriteLockRegistry` 与临时 HOME | `PREVIEW_STALE` 目录/网关/`useEnvRef`/文件漂移零副产物；混合版本省略 `planFingerprint`；Hooks `expectedPreviewDigest` 不一致（`PREVIEW_PAYLOAD_MISMATCH`）及 Hooks 与 `TakeoverTx` 并发碰同文件 | 可测并发锁、硬锁与零写入；跨外部进程协调非宿主锁职责 | 临时根失败注入演练（`L3-DryRun`）与实回滚分开记证 |
| `client/` UI | `tests/e2e/pcc.e2e.mjs` + 统一 `clock` 接缝/状态机单测 | 稳定 `data-testid`、统一 `clock` 验证 OAuth（独立 90s 截止对挂起请求必超时、单次 `10s` `AbortController` 超时、同代单在途与手动/换会话跨代立即释放槽位且旧回包零写零提示、`expired`/卸载）、逐 Tab 统一刷新慢请求与草稿保护、4 类删除零写/零事件、空态与旧服务降级 | E2E 实测 1280×800 与 390×844 真实渲染、几何零重叠与 0 `consoleErrors` | E2E 内置泄露审计；报告按 `runId` 隔离落盘 |

---

## 9. Gate 3 与评审记录

- [x] `01`/`02` 的全部 `REQ`/`AC`、`IMP`/`RISK` 均已映射至 `CONTRACT`/`DEC` 或给出有依据的 N/A。
- [x] 按 R3 复核关闭条件精准修补为 `v1.3`（闭环 P0-02、P1-03、P1-07 及 P2-03），状态更新为 `Approved`。
- [x] 经独立 `[cr]` R1/R2/R3 评审与主控 `[led]` Gate 3 核验批准，准予进入拆票与 TDD 编码。

| 评审版本 / 01/02基线 | 作者 | 评审人/独立性 | led核验 / 必要用户决策 | 日期 | 结论及处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` / `01 v1.0`, `02 v1.0` | `[rd]` | `[cr]` 独立只读评审（`/tmp/opencode/pcc-ux-overhaul/specs-cr.md`） | `[led]` 退回修订 | `2026-12-02` | `ChangesRequested`（BLOCKED：P0 3 项、P1 9 项、P2 3 项） | 未批准 |
| `v1.1` / `01 v1.0`, `02 v1.1` | `[rd]` | `[cr]` 独立只读复审 R2（`/tmp/opencode/pcc-ux-overhaul/specs-cr-r2.md`） | `[led]` 退回修订 | `2026-12-02` | `BLOCKED`（CLOSED 2 / PARTIAL 13 / STILL_OPEN 0） | 未批准 |
| `v1.2` / `01 v1.0.1`, `02 v1.2` | `[rd]` | `[cr]` 独立定向复核 R3（`/tmp/opencode/pcc-ux-overhaul/specs-cr-r3.md`） | `[led]` 退回精准修补 | `2026-12-02` | `BLOCKED`（12 CLOSED / 5 STILL_OPEN：阻塞 P0-02、P1-03、P1-07 及非阻塞 P2-03、注记 1） | 未批准 |
| `v1.3` / `01 v1.0.1`, `02 v1.3` | `[rd]` | `[cr]` R1/R2/R3 独立评审闭环 | 用户已于 `2026-12-02 17:45` 批准业务范围；主控 `[led]` 核验 | `2026-12-02` | `InReview`（按 R3 复核关闭条件精准修补 P0-02、P1-03、P1-07 与 P2-03 至 `v1.3`） | 待 `[led]` 最终签批 |
| `v1.3` / `01 v1.0.1`, `02 v1.3` | `[rd]` | `[cr]` R1/R2/R3 独立评审闭环 | 主控 `[led]` 核验通过 | `2026-12-02` | 主控 [led] 核验 R1/R2/R3 全部 P0/P1（含 v1.3 最后 3 项 P0-02/P1-03/P1-07 与 code 字段对齐）逐条闭环，Approved 放行进入拆票与 TDD 编码 | `v1.3` / 基线 `3b71370` |
