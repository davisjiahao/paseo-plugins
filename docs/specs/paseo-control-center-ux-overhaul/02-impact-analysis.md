# 02 · 影响范围与风险分析：PCC 体验重构与 Magpie 路由迁移

> 先读 [使用与来源索引](README.md)。依据已通过 Gate 1 的 [01 PRD](01-prd.md)（`v1.0.1` Approved，业务范围锁定于原 `v1.0`），分析**当前基线 `3b71370`** 的直接变更、只回归调用方和未知边界。参考 S04（IEC 60812:2018）失效分析思路，工具或指数不能替代实测证据。本版 `v1.3` 已由主控 `[led]` 核验 R1/R2/R3 全部 P0/P1 闭环并批准（`Approved`）。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `PCCUX`（无外部 issue tracker，N/A） |
| 文档视角 / 归属服务 | 单仓（`paseo-control-center` 插件 + T06 授权本机运行态配置迁移） |
| 文档 ID / 模板修订 | `SPEC-PCCUX-02` / `v2.0` |
| 文档版本 / 内容指纹 | `v1.3` / 基线 `3b71370` |
| 文档状态 | `Approved`（R1/R2/R3 全部 P0/P1 逐条闭环，主控 `[led]` Gate 2 放行） |
| 作者 / 责任人 | `[rd]` / 主控 `[led]` |
| 贡献人 / 各服务设计人 | `[rd]`（源码与运行态核查、基线测试实测）；前置审查报告提供现状核查（`SRC-02`..`04`） |
| 独立评审人 / led 核验人 | `[cr]`（`v1.0` `/tmp/opencode/pcc-ux-overhaul/specs-cr.md`；`v1.1` `/tmp/opencode/pcc-ux-overhaul/specs-cr-r2.md`；`v1.2`/`v1.3` `/tmp/opencode/pcc-ux-overhaul/specs-cr-r3.md`）/ 主控 `[led]` 核验通过 |
| 更新日期 / 来源核查日期 | `2026-12-02` / `2026-12-02` |
| 关联文档与精确版本 | [01 PRD](01-prd.md)（`v1.0.1` Approved）、[03 技术方案](03-tech-spec.md)（`v1.3` Approved）、[04 测试方案](04-test-plan.md)（`v1.3` Approved） |
| 共享总纲 / 共享契约 | N/A（单仓独立插件，共享契约归属 `paseo-control-center/shared/`） |
| 本服务切片 / 实际工作区 | `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul`（分支 `feat/pcc-ux-overhaul-and-routing`） |
| 适用 / 裁剪 | 数据表/MQ 维度标记 N/A（PCC 采用本地 JSON 文件 `ConfigStore` + `SecretsVault`，无 SQL DB 或 MQ） |
| Gate / 审批对应版本 | `Gate 2` / `Approved`（绑定 `v1.3`，基线 `3b71370`） |

---

## 1. 分析输入、工作区与版本

### 1.1 需求到变更假设

| IMP ID | REQ/AC | 当前行为与来源 | 期望变化 / 拟修改范围 | 可能受波及入口（全消费者清单） | 尚未证实的假设 / 冻结口径 |
| --- | --- | --- | --- | --- | --- |
| `IMP-PCCUX-pcc-001` | `REQ-PCCUX-pcc-001`..`003` / `AC-001`..`003` | `ControlCenterScreen.tsx:94-678` 单长条堆叠 4-Tab + 底部常驻 6 卡接管矩阵 + 折叠诊断栏；`ControlCenterScreen.tsx:106-112` 手写初始深链判断仅含 4 个 Tab；`ControlCenterScreen.tsx:130-154` 全局刷新仅拉 `runtime`/`cli.scan`/`snapshots`；`ProvidersTab.tsx` 表单常驻且各 Tab 重复刷新 | 升级为方案 A（顶栏精简 + 诊断抽屉 + 5-Tab + 顶栏唯一刷新分发当前激活 Tab 自身加载器且保留未保存草稿、带操作序号防旧回包；`ProvidersTab` 三胶囊子分段 + 弹窗表单） | `shared/types.ts:13-14,187-192`（`TabIdSchema`、`ClientTabDefinition.icon`）、`ControlCenterScreen.tsx:106-154`、`ProvidersTab.tsx`、`tests/e2e/pcc.e2e.mjs:1991-2006` | `TabIdSchema` 全消费者已静态盘点完毕（含深链 `initialTab` 与 E2E `tabOrder`）；宿主 `openScreen` `params` 为透传对象 |
| `IMP-PCCUX-pcc-002` | `REQ-PCCUX-pcc-004`, `005` / `AC-004`, `005` | `shared/rpc.ts:430-442` 与 `providers/rpc.ts:128-139,639-675` 无 `disabled` 入/出参映射且在 `store.mutate` 外校验成员与重名（未按 `AccountCommitMutex` 与 `delete_account` `545-573` 对齐，并发可重插幽灵成员）；`gateway.ts:66-72,124-147,169-183` 无 `pcc/` 剥离且无组 `disabled` 过滤 | `providersUpsertGroupRpc` 新增可选 `disabled?: boolean`（新建省略默认 `false`，原地编辑省略保留原值）并补 `list` 映射；`name` 冲突沿用 `DUPLICATE_ROUTING_GROUP`、`modelAlias` 冲突新增 `GROUP_ALIAS_CONFLICT`；`upsert_group` 按升序 `member.accountId` 获取 `AccountCommitMutex` 后在 `store.mutate` 锁内原子校验成员/凭据/重名/非空；拒绝新保存空成员（同步更新 `gateway.test.ts:891-900` 历史空组夹具改走存储预置）；`gateway.ts` 与 `test_group` 共用 `resolveRoutingGroupPlan`，原名命中不可用直接 503 不剥 `pcc/`，未命中再剥单层 `pcc/`，跳过 `disabled` 组、Gemini 单次 `%2F` 编码；`test_group(probe)` 仅探测首条可用候选（上限 `10_000ms`） | `shared/rpc.ts:330-335,430-442`、`providers/types.ts:42-47`、`providers/rpc.ts:128-139,639-675`、`gateway.ts:66-72,124-205`、`ProvidersTab.tsx`、`tests/providers/gateway.test.ts` | 无未决假设；`test_group` 双层 `ok` 与共用纯函数见 `03` `CONTRACT-002`/`003` |
| `IMP-PCCUX-pcc-003` | `REQ-PCCUX-pcc-006`, `013` / `AC-006`, `013` | `imports/provider-readers.ts:372-410` 仅读 `providers.json`，跳过 `logins.json` 与 `plugin-providers.json`，不支持导入 Magpie `groups`；`imports/service.ts:430-700` 已实现 `pcc.import.preview`/`pcc.import.apply`（`ImportItemKindSchema` 仅 `"mcp" \| "provider"`） | **复用唯一 `QuickImportService`（`pcc.import.preview` / `pcc.import.apply`）**扩展支持 Magpie `routing_group` 与受信 `plugin:zcode` 静态 API Key；线上固定 `root = fs.realpathSync(PathResolver.magpieDir())`，对三文件逐一 `lstat`+`realpath` 拒绝对外逃逸符号链接（`INVALID_SOURCE_PATH`）；按 `EVID-003` 固化 `on === true && !hidden && !off && !disabled` 显式静态 Key 筛选（`on === false` 或缺失 `on` 记 `SKIP_DISABLED_OR_UNENABLED` 跳过，重复 `loginId` 标 `DUPLICATE_LOGIN_ID`），按 `order` 升序 + `loginId` 字典序生成 `magpie-login:zcode:<loginId>`；锁内绑定 `{ protocol: "anthropic_messages", pathMode: "base-relative", credentialMode: "protocol-default", trustedHttpsBaseUrl, models }`，复用 PQS-01 防重配防线（`hasTargetChanged`）；L2 E2E 导入后仅走 `dry_run` 或受控测试传输接缝 | `shared/rpc.ts:818,862-930`、`imports/service.ts:430-750`、`imports/provider-readers.ts:372-410`、`imports/types.ts`、`QuickImportModal.tsx`、`ProvidersTab.tsx` | 按 `on === true` 规则，`EVID-003` 中仅 `API key …O0At`（`order: 2, on: true`）入选，`API key …3WH6`（缺失 `on`）按 `SKIP_DISABLED_OR_UNENABLED` 跳过；真实公网连通性留 T06 实测 |
| `IMP-PCCUX-pcc-004` | `REQ-PCCUX-pcc-007`..`009` / `AC-007`..`009` | `adapters/types.ts:181-232` 行号硬对齐、`toml` 强转 `JSON.stringify`、无 `summaryItems`；`redactor.ts:13,290-292` 对自定义 HTTP 头保守全掩码；`takeover-tx.ts:230-241,361-431` 未覆盖 `useEnvRef` 且与 `hooks/cli-hooks.ts` 缺共享物理文件锁；`hooks/cli-hooks.ts` 与 `hooks/rpc.ts` 缺预览载荷摘要锚点；`TakeoverModal.tsx` 单色文本且 `PREVIEW_STALE` 无原地重试 | 固定唯一有界 LCS（`<=4000×4000`）与 `diffMode`（`unified`/`empty`/`safe_summary`）；`toml-redactor.ts` 复用 `Redactor` 敏感键/容器规则（不含普通 `keys`），先对 before/after 两侧收集敏感值入同一 `Redactor` 再替换确定单行字面量，任一侧不安全/跨度不确定/语法损坏时两侧全文、`hunks` 与 `summaryItems` 路径均省略直走 `adapters/types.ts:209-217` 安全摘要（禁回落 KV）；`cliTakeover` `planFingerprint` 覆盖 `targetId/dimensions/expectedFiles/catalogDigest/activePort/gatewayTokenHash/useEnvRef` 并复用同一冻结上下文 `ctx`；新增 `FileWriteLockRegistry`（按 `realpath` 索引）跨 `TakeoverTx` 与 `CliHooksService` 串行互斥；Hooks 提交校验 `expectedFileSha256` 与 `expectedPreviewDigest`（`PREVIEW_PAYLOAD_MISMATCH`） | `shared/types.ts:68-90`、`shared/rpc.ts:86-95`、`core/diff.ts`（新增）、`core/toml-redactor.ts`（新增）、`core/file-lock.ts`（新增）、`adapters/types.ts`、`takeover-tx.ts`、`hooks/{cli-hooks,rpc}.ts`、`TakeoverModal.tsx` | `PreviewFileDiffSchema` 保留 4 必填字段；旧客户端省略可选指纹/摘要与新 UI 对旧服务均保持兼容降级 |
| `IMP-PCCUX-pcc-005` | `REQ-PCCUX-pcc-010`..`013` / `AC-010`..`013` | `claude.ts:42-54` 漏清 `modelPicker`/能力清单；`pi.ts:105-143` 误截 `openai/gpt-6.2-sol`、克隆 `magpie.models` 并硬编码兜底 `group/normal`、漏改 `jevRouter`/`compaction`；`opencode.ts:68-118` 留 `provider.magpie` 且强改非 Magpie 模型；T06 缺共享停驻窗与恢复后数据面核验 | 仅迁移授权 `magpie/*` 且在 PCC 目录有真实有效映射的引用，无映射或目标组停用时原样保留引用并输出 `warnings`（且仅在零剩余未迁移 `magpie/*` 引用时移除 `providers.magpie`/`provider.magpie`）；`pi.ts` `pcc.models` 仅由同一只读已启用 PCC 目录生成，保持 `providers`/`mcp` 维度独立；T06 预锁唯一 `manifest.json`（共享写冻结窗口同代际取像）、半途恢复失败保持停驻并可重入、解除停驻前实测 Vault 解析与 `3460` 网关 Bearer 鉴权与路由命中、统一受限备份权限（`0700`/`0600`）与 24h 内销毁口径 | `server/core/adapters/{claude,pi,opencode}.ts`、`takeover-tx.ts`、`tests/core/*.test.ts`、T06 本机配置清单（仅 T06 执行） | `TakeoverTx` 两次求值目录通过同一冻结 `ctx` 与 `planFingerprint`（`IMP-004`）一致；文档阶段严禁改本机文件 |
| `IMP-PCCUX-pcc-006` | `REQ-PCCUX-pcc-014`..`020` / `AC-014`..`020` | 删除无确认；OAuth 缺聚焦与有界轮询（`shared/rpc.ts:206-258` 已支持 `local`/`paste` 且 `status` 仅收 `sessionId`、含 `expired`）；`McpTab` 无可选工具名列表（`mcp/rpc.ts:48-65` 已有 `configRevision` 缓存读取、`shared/rpc.ts:479-517` 缺字段）；`SkillsTab` 无搜索/折叠；`HooksTab` 裸 JSON；10 份独立 `StyleSheet` | 删除接入 `ConfirmModal`；OAuth 轮询严格对齐既有 `shared/rpc.ts:206-258`（`pollToken` 仅前端本地守卫，2s/90s、单在途、全终态即停、新会话失效旧会话）；`McpServerViewSchema` 最小增可选 `toolNames?: string[]`（仅读当前 `configRevision` 缓存，无 description/不联网，缺省/变更保留手输与已存项）；`SkillsTab`/`HooksTab`/`tokens.ts` 按方案 A（`/tmp/opencode/pcc-ux-audit/mockups/`）收口 | `shared/rpc.ts:479-493`、`mcp/rpc.ts:48-65`、`client/shell/{tokens.ts,ConfirmModal.tsx,QuickImportModal.tsx}`、`client/tabs/{providers,mcp,skills,hooks}/*`、`tests/e2e/pcc.e2e.mjs` | `UNK-PCCUX-001` 已静态关闭；不改 MCP transport，不额外造平行 OAuth 机制 |

### 1.2 仓库与实际工作区映射

| 服务 / 角色 | 仓库标识 | actual worktree 绝对路径 | branch / commit / 未提交状态 | 主干基点 | 变更性质 / 入口 | 文档与证据位置 |
| --- | --- | --- | --- | --- | --- | --- |
| `paseo-control-center`（FE + Server + Shared） | `paseo-plugins` | `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul` | `feat/pcc-ux-overhaul-and-routing` / `3b71370` / 仅 `docs/specs/paseo-control-center-ux-overhaul/`（零源码/04 修改） | `3b71370` (`release/pcc-provider-quick-setup`) | 直接修改 / `paseo-control-center/` 全模块 | `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul/docs/specs/paseo-control-center-ux-overhaul/` |
| 主 checkout（只读参照） | `paseo-plugins` | `/Users/didi/paseo-plugins` | 严禁改动主 checkout | — | 仅借用 `node_modules` 依赖只读运行基线 `tsc` 与 `npm test` | `/tmp/opencode/pcc-ux-audit/baseline-check.log` |
| 本机运行态与外部调用方（T06） | 本机配置（非 Git 仓） | `~/.paseo/control-center/`、`~/.claude/`、`~/.pi/agent/`、`~/.config/opencode/`、`~/.paseo/config.json`、`~/.agents/`、`~/.zshrc`、`~/.zprofile` | 文档阶段严禁修改；T06 授权阶段按 `manifest.json` 备份后迁移 | — | T06 实施修改（修改前锁定唯一 `manifest.json` 与全量前像） | T06 执行后落盘 `manifest.json` 与脱敏校验报告 |

| 服务 / 分析时间 | 物理源码版本与 dirty 状态 | 索引工具 / 检索方法 | 与物理工作区同源性核对 | 缺失/限制说明 |
| --- | --- | --- | --- | --- |
| `paseo-control-center`（`2026-12-02` 复核） | `3b71370`，worktree 干净（无源码改动） | `read_file` 定点分段核对全部目标文件 | 已核对 `redactor.ts`、`adapters/types.ts`、`config-store.ts`、`secrets-vault.ts`、`takeover-tx.ts`、`adapters/{claude,pi,opencode}.ts`、`imports/{provider-readers,service}.ts`、`providers/{rpc,gateway,upstream-request,types}.ts`、`hooks/{cli-hooks,rpc}.ts`、`mcp/rpc.ts`、`shared/{types,rpc}.ts`、`ControlCenterScreen.tsx`、`tests/e2e/pcc.e2e.mjs` | CodeGraph 在当前隔离 worktree 无索引，以分段 `read_file` 实读为事实源；worktree 无 `node_modules`（基线跑测通过临时软链借用主仓依赖后立即清理） |

---

## 2. 影响依赖视图

### 2.1 插件内跨层影响拓扑

```mermaid
flowchart LR
    SH["shared/ (types.ts, rpc.ts)<br/>直接修改：IMP-001..004,006"] --> FE["client/shell & client/tabs/*<br/>直接修改：IMP-001,002,004,006"]
    SH --> PV["server/modules/providers/ (rpc.ts, gateway.ts, types.ts)<br/>直接修改：IMP-002"]
    SH --> IM["server/modules/imports/ (service.ts, provider-readers.ts)<br/>唯一导入引擎：IMP-003"]
    SH --> MP["server/modules/mcp/rpc.ts<br/>最小只读扩展 toolNames：IMP-006"]
    SH --> HK["server/modules/hooks/ (rpc.ts, cli-hooks.ts)<br/>共用计划与版本锚点：IMP-004"]
    SH --> AD["server/core/adapters/ (types.ts, claude.ts, pi.ts, opencode.ts)<br/>直接修改：IMP-004,005"]
    PV -->|只读启用目录 + planFingerprint| TX["server/core/takeover-tx.ts<br/>锁内锚点+指纹先于快照/journal"]
    AD --> TX
    TX --> RT["server/modules/hooks/retirement.ts<br/>只回归：M4 退场自检"]
    FE -.->|T06 停驻/重载与 manifest| LOC["本机 CLI & Shell & Vault<br/>T06 执行：IMP-003,005"]
```

### 2.2 影响清单与边界

| IMP ID / REQ/AC | 服务 / 模块 / 调用方 | 精确文件:行或符号 | 影响类型 | 行为/契约变化及处置 | 证据 ID / 级别 | 关联 RISK / 03设计 / 04接缝 |
| --- | --- | --- | --- | --- | --- | --- |
| `IMP-PCCUX-pcc-001` / `REQ-001`..`003` | `shared` & `client/shell` | `shared/types.ts:13-14,187-192`, `client/shell/ControlCenterScreen.tsx:36-41,94-678`（含 `:106-112` `initialTab`、`:130-154` `refreshAll`）, `client/shell/styles.tsx`, `client/shell/tokens.ts`（新增）, `tests/e2e/pcc.e2e.mjs:1991-2006` | 直接修改 | `TabIdSchema` 新增 `"takeover"`（兼容旧值）；`ClientTabDefinition.icon` 增 `"ShieldCheck"`；`initialTab` 与 E2E `tabOrder` 同步纳入 `"takeover"`；顶栏唯一刷新通过共享回调触发壳层 + 当前激活 Tab 自身刷新并保护弹窗草稿与操作序号；移除底部常驻折叠诊断栏与各 Tab 重复刷新 | `EVID-001`（静态核查） | `RISK-PCCUX-pcc-004` / `DEC-001`, `CONTRACT-007` / E2E 5-Tab & 刷新与草稿用例 |
| `IMP-PCCUX-pcc-001` / `REQ-003` | `client/tabs/providers` | `client/tabs/providers/ProvidersTab.tsx:708-1406`, `ProviderPresetPicker.tsx`, `ProviderModelsSection.tsx` | 直接修改 | 拆分为 3 个胶囊子分段（`上游账号`/`路由组`/`OAuth 授权`）；新增/编辑账号与路由组表单移入弹窗 Modal；复用自身刷新入口供顶栏调用 | `EVID-001`（静态核查） | `RISK-PCCUX-pcc-005` / `DEC-001` / 待 `04` |
| `IMP-PCCUX-pcc-002` / `REQ-004` | `providers` 后端 & 共享 RPC | `shared/rpc.ts:330-335,430-442`, `server/modules/providers/types.ts:42-47`, `server/modules/providers/rpc.ts:128-139,545-573,639-675` | 直接修改 | `StoredRoutingGroup` / `RoutingGroupViewSchema` / `providersUpsertGroupRpc.input` 新增 `disabled?: boolean`（新建默认 `false`，编辑省略保原值）并补 `list` 映射；`name` 唯一兼容保持 `DUPLICATE_ROUTING_GROUP`、`modelAlias` 唯一新增 `GROUP_ALIAS_CONFLICT`；`upsert_group` 先按升序成员 `accountId` 获取 `AccountCommitMutex` 再入 `store.mutate` 原子校验成员/凭据/重名/非空（与 `delete_account`/`save_account` 共享互斥序）；历史空组只读展示可修复或删除；新增 `pcc.providers.test_group`（共用 `resolveRoutingGroupPlan`，`probe` 仅测第 1 候选且上限 `10_000ms`） | `EVID-001`, `EVID-002`（静态核查） | `RISK-PCCUX-pcc-001` / `CONTRACT-001`, `002` / 并发屏障/重名与别名冲突单测 |
| `IMP-PCCUX-pcc-002` / `REQ-005` | `providers` 网关路由 | `server/modules/providers/router/gateway.ts:66-72,116-205,238-285` | 直接修改 | 共用 `resolveRoutingGroupPlan`：先按原 `requestedModel` 精确查启用组与声明模型（若原名命中且全不可用直接返 503，绝不剥 `pcc/` 改投别模）；未命中且带 `pcc/` 再剥单层 `pcc/` 重走同一查找；跳过 `g.disabled === true` 组（不在 `/v1/models` 与 `/v1beta/models` 暴露，不阻断独立同名声明模型）；Gemini 单次 `%2F` 编码；空候选 503 且 0 上游请求 | `EVID-002`（静态核查） | `RISK-PCCUX-pcc-002` / `CONTRACT-003` / 四协议+冲突+503不剥离+编码单测 |
| `IMP-PCCUX-pcc-003` / `REQ-006` | `imports` 模块 & UI | `shared/rpc.ts:818,862-930`, `imports/service.ts:430-750`, `imports/provider-readers.ts:372-410`, `imports/types.ts`, `QuickImportModal.tsx` | 直接修改 | **复用 `QuickImportService`（`pcc.import.preview` / `pcc.import.apply`）**：`ImportItemKindSchema` 增 `"routing_group"`、`ImportPreviewItemSchema` 增 `dependencyIds?`/`secretStatus?`/`skipCode?`（禁增 `maskedSecret`）、`results` 增 `code?`、`output` 增 `rollbackWarnings?` 与批级 `SOURCE_DRIFT`；线上 `root = fs.realpathSync(PathResolver.magpieDir())` 对三文件逐一 `lstat`+`realpath` 校验（`INVALID_SOURCE_PATH`）；`zcode` 仅 `on === true && !hidden && !off && !disabled` 显式静态 Key 入选（`on === false` 或缺 `on` 记 `SKIP_DISABLED_OR_UNENABLED`，重复 `loginId` 记 `DUPLICATE_LOGIN_ID`），锁定 `{ protocol: "anthropic_messages", pathMode: "base-relative", credentialMode: "protocol-default", trustedHttpsBaseUrl, models }`，复用 `hasTargetChanged` 防重配 | `EVID-001`, `EVID-003`（静态核查） | `RISK-PCCUX-pcc-003` / `CONTRACT-004` / 物理边界/`on`三态/漂移/补偿/幂等单测 |
| `IMP-PCCUX-pcc-004` / `REQ-007`..`009` | `core/adapters` & `hooks` & `TakeoverModal` | `shared/types.ts:68-90`, `shared/rpc.ts:86-95`, `core/redactor.ts:10-310`, `adapters/types.ts:181-232`, `takeover-tx.ts:230-445`, `hooks/{cli-hooks,rpc}.ts`, `TakeoverModal.tsx` | 直接修改 | 唯一有界 LCS（<=4000×4000，超界 `truncated: true`）与 `diffMode`（`unified`/`empty`/`safe_summary`）；TOML 复用 `Redactor`（不含普通 `keys`），先收集 before/after 敏感值入同一 `Redactor` 再替换单行字面量，任一侧不安全/跨度不确定即全文件省略直走安全摘要（禁回落 KV）；`cliTakeover` `planFingerprint` 覆盖 `targetId/dimensions/expectedFiles/catalogDigest/activePort/gatewayTokenHash/useEnvRef` 并复用同一冻结 `ctx`；新增 `FileWriteLockRegistry` 跨 `TakeoverTx` 与 `CliHooksService` 物理文件互斥；Hooks 预览绑定 `previewDigest`（`PREVIEW_PAYLOAD_MISMATCH`） | `EVID-001`, `EVID-004`（静态核查） | `RISK-PCCUX-pcc-006`, `007`, `009` / `CONTRACT-005`, `006` / 零写入/TOML双侧/Hook载荷与跨模块锁单测 |
| `IMP-PCCUX-pcc-005` / `REQ-010`..`012` | 客户端适配器 | `server/core/adapters/{claude,pi,opencode}.ts`, `takeover-tx.ts` | 直接修改 | 仅迁移授权 `magpie/*` 且在 PCC 目录有真实有效映射的引用；无映射或目标组停用时原样保留引用并记入预览 `warnings`，且仅在无剩余未迁移 `magpie/*` 引用时移除 `providers.magpie`/`provider.magpie`；`pi.ts` `pcc.models` 仅由同一只读已启用 PCC 目录生成；保持 `providers` 与 `mcp` 维度独立 | `EVID-002`, `EVID-004`（静态核查） | `RISK-PCCUX-pcc-008` / `DEC-004` / 公开入口+无映射保留+维隔离单测 |
| `IMP-PCCUX-pcc-006` / `REQ-014`..`019` | `McpTab` / `SkillsTab` / `HooksTab` / `ProvidersTab` / `mcp/rpc.ts` | `shared/rpc.ts:206-258,479-517`, `mcp/rpc.ts:48-65`, `client/tabs/{mcp,skills,hooks,providers}/*`, `client/shell/{tokens,ConfirmModal,QuickImportModal}.tsx` | 直接修改 | OAuth 保持冻结 RPC 契约（注入统一 `clock`、独立 90s 硬截止定时器、`pollToken` 全局单在途、会话切换立即失效旧会话且零写零提示）；`McpServerViewSchema` 最小增可选 `toolNames?: string[]`（仅读当前 `configRevision` 缓存）；删除全二次确认；统一 Token（方案 A 图 `/tmp/opencode/pcc-ux-audit/mockups/`）与中文徽标 | `EVID-001`, `EVID-002`（静态核查） | `RISK-PCCUX-pcc-005`, `009` / `DEC-001`, `005` / OAuth独立硬截止+MCP缓存降级单测 |
| `IMP-PCCUX-pcc-007` / `REQ-001`..`020` | 既有测试与 `retirement.ts` | `tests/{core,providers,mcp,skills,hooks,integration}/*.test.ts`, `tests/e2e/{pcc,provider-quick-setup}.e2e.mjs` | 只回归/同步用例 | 核对旧契约兼容、沙箱零泄露与状态机无回退；同步更新 `gateway.test.ts:891-900` 历史空组预置、`pcc.e2e.mjs:1998-2005` `tabOrder` 与中文徽标；`tests/e2e/pcc.e2e.mjs:476-480` 允许 `0600`/`0700` 受限前像备份，普通产物零明文 | `EVID-005`（基线实跑） | 全量回归验证 |

| 候选排除边界 | 排除依据 / 可观察反证 | 源码与部署版本适用范围 | 未覆盖动态路径 | 结论与补查责任人 |
| --- | --- | --- | --- | --- |
| `server/modules/providers/ir/codecs.ts`（协议编解码） | `backend-facts.md` 与 `gateway.ts:106-111` 确认 4+4 Canonical IR 双向转发已完整工作 | 基线 `3b71370` | 上游自定义 `:max` 后缀透传需 T06 实网验证 | 排除源码修改，归入只回归（`[rd]`） |
| `server/modules/mcp/` 传输/连接池/预算引擎 | `shared/rpc.ts:479-517` 与 `mcp/rpc.ts:48-65` 已核实仅缺 `toolNames` 字符串视图；传输、连接池与预算计算无需改动 | 基线 `3b71370` | 仅需在 `McpServerViewSchema` 最小扩展只读 `toolNames?: string[]` | 排除传输与扫描引擎修改，仅做视图最小扩展（`[rd]`） |
| `server/modules/skills/` 后端引擎 | `SkillsTab` 搜索、筛选、折叠均为纯前端状态与视图优化 | 基线 `3b71370` | 无 | 确定排除后端修改（`[rd]`） |
| 平行导入引擎（不另造 `pcc.providers.import_magpie_*`） | `imports/service.ts:430-750` 已具备互斥锁、5 分钟 TTL/32 LRU、`PREVIEW_NOT_FOUND`/`PREVIEW_EXPIRED` 及 SecretRef 回滚 | 基线 `3b71370` | 仅在既有 `QuickImportService` 扩展 Magpie `routing_group` 与 `plugin:zcode` | 排除平行导入 RPC 与引擎（`[rd]`） |

---

## 3. 契约、数据与基础设施影响

| 维度 | IMP / 归属资源 | 变化或 N/A 理由 | 消费方/存量/新老版本并存风险 | 必要核查与证据 | 03处置 / 04接缝 |
| --- | --- | --- | --- | --- | --- |
| UI/共享组件/状态/客户端 | `IMP-001`, `006` / `client/` | 新增 `tokens.ts`、`ConfirmModal.tsx`、3 个弹窗组件；`TabIdSchema` 增 `"takeover"`；顶栏统一刷新分发 | `ControlCenterScreen.tsx:106-112` `initialTab` 与 `tests/e2e/pcc.e2e.mjs:1998-2005` 必须同步支持 `"takeover"`；刷新不得覆盖弹窗草稿或被旧回包污染 | `ControlCenterScreen.tsx:106-154`、`shared/types.ts:13-14,187-192` | `DEC-001`, `DEC-005`, `CONTRACT-007` / 5-Tab+深链+草稿保护验证 |
| HTTP/RPC/SDK/IDL | `IMP-002`..`004`, `006` / `shared/rpc.ts`, `gateway.ts` | 新增 `pcc.providers.test_group`、`pcc.hooks.preview_cli_group`；扩展既有 `pcc.import.preview`/`apply`、`providersUpsertGroupRpc`（`disabled?`）、`hooksUpdateCliGroupRpc`/`save_cli`（`expectedFileSha256?`）、`cliTakeoverRpc`（`planFingerprint?`）、`McpServerViewSchema`（`toolNames?`）、`PreviewFileDiffSchema`（全可选扩展） | 旧消费方仅读 `redactedDiff` 或省略可选入参时完全兼容；旧服务端缺可选 `PreviewFileDiff` 字段时新 UI 优雅降级；`pcc.oauth.status` 严格保持 `{ sessionId }` 不改契约 | `shared/types.ts:68-90`, `shared/rpc.ts:86-95,206-258,430-517,818-930`, `hooks/rpc.ts:17-28,70-87` | `CONTRACT-001`..`008` / 兼容性降级矩阵与单测 |
| 数据表/索引/约束 | N/A | PCC 无 SQL 数据库，全部状态持久化在本地 `~/.paseo/control-center/config.json` 与 `secrets.json` | N/A | `server/core/config-store.ts`, `secrets-vault.ts` | N/A |
| 存量数据/历史版本 | `IMP-002`, `005` / `config.json`, 本机 CLI 配置 | 存量 `StoredRoutingGroup` 缺 `disabled` 按 `false` 处理；存量因删账号产生的空 `members` 组只读展示且支持编辑补齐或删除；T06 改本机配置前先锁 `manifest.json` | 并发 `delete_account` 与 `upsert_group` 若未在同锁校验将写入幽灵成员 | `providers/rpc.ts:545-573,639-675`, `magpie-and-hardcoded-models-audit.md` | `store.mutate` 锁内原子校验 + T06 `manifest.json` |
| MQ/事件/异步任务 | `IMP-002`, `006` / `eventsStreamSubscription` & OAuth 轮询 | OAuth 轮询保持 `shared/rpc.ts:206-258` 契约，由前端 2s/90s 单在途状态机驱动；`pcc.events.stream` 保持原 6 类事件不变 | 轮询超时、终态、新会话替换或卸载若未失效 `pollToken` 将写脏状态；拒绝保存/预览不得误发事件 | `shared/rpc.ts:206-258,936-944` | `DEC-005` / 假时钟/慢请求/替换会话单测 |
| 缓存/本地状态 | `IMP-002`, `003`, `005` / `ConfigStore` & `SecretsVault` 热缓存、`McpMetadataCache` | `ConfigStore` (`config-store.ts:99-135`) 与 `SecretsVault` (`secrets-vault.ts:271-286`) 启动后以内存热缓存为准；`McpMetadataCache` 按 `configRevision` 索引工具名；`TakeoverTx` `lockedTargets` 为宿主进程内锁 | **在活跃运行态下裸 `cp -p` 覆盖 `config.json`/`secrets.json` 会导致热缓存与磁盘分叉并在后续写盘时静默覆盖恢复内容**；`configRevision` 变更后缓存未重建时 `toolNames` 暂空 | `config-store.ts:99-156`, `secrets-vault.ts:271-300`, `mcp/rpc.ts:48-65`, `takeover-tx.ts:369-380` | §7.3 T06 停驻/重载原子协议 + `McpTab` 手输/已存项保留 |
| 配置/密钥引用/路由 | `IMP-003`..`005` / `SecretsVault` & `Redactor` & `toml-redactor` | `zcode` 静态 API Key 入 Vault（`provider:<accountId>:api_key`）；`toml-redactor` 复用 `Redactor` 敏感键与自定义头保守脱敏；T06 在 `/tmp/pcc-overhaul-backup-<ts>/` 统一按 `0700` 目录 + `0600` 文件权限存受限前像（含 `secrets.json.preimage` 及原本带凭据的 CLI 文件前像） | 明确区分「`0700`/`0600` 受限迁移备份前像（验收签字确认后 24 小时内受控销毁）」与「日志/预览/Diff/`manifest.json`/普通验收报告（严格零明文）」 | `redactor.ts:13,290-292`, `secrets-vault.ts:30-36`, `tests/e2e/pcc.e2e.mjs:476-480` | `CONTRACT-004`, `005` & §7.3 受限前像边界 |
| 鉴权/租户/审计/隐私 | `IMP-003`, `004` / `hooks/cli-hooks.ts`, `imports/` | `HooksTab` 预览与双写入口共用硬锁、`expectedFileSha256`、`expectedPreviewDigest` 与跨 `TakeoverTx` 物理文件锁 `FileWriteLockRegistry`；导入仅读 `realpath` 校验后的 `PathResolver.magpieDir()` | 禁止客户端传入任意 `sourceDir` 或符号链接逃逸；禁止 `toml-redactor` 或导入报错吐原文/路径/解析器异常 | `hooks/cli-hooks.ts:319-375`, `hooks/rpc.ts:17-28,70-87` | `CONTRACT-004`, `006` / 越权/载荷篡改/跨模块锁单测 |
| 其他入口与运维任务 | `IMP-005` / `retirement.ts`, T06 外部调用方 | T06 迁通 `zcode`、`normal`/`simple` 及全部授权本机/外部调用方后，须按逐项非破坏性可执行凭证核对（超越裸 `grep`/`zsh -n`） | 外部调用方配置文件格式破坏或仅靠 `normal` 第 1 成员掩盖第 2 成员 `zcode` 失效 | `magpie-and-hardcoded-models-audit.md` §3.1 | §7.3 T06 双成员+带鉴权网关+外部调用方核验 |

---

## 4. 证据分级与验证缺口

### 4.1 证据登记

| EVID ID | 要支持/推翻的判断 | 类型 | 基线 / 版本 / 环境 | 方法或命令、输入与观察时间 | 观察结果 / 证据绝对路径 | 能证明什么 / 不能证明什么 |
| --- | --- | --- | --- | --- | --- | --- |
| `EVID-001` | 痛点一/二/三、全消费者列表与 P0/P1/P2 前端/契约位置 | 静态核查 | 基线 `3b71370` | 只读审计与 `read_file` 复核（`2026-12-02`） | 复核 `shared/types.ts:13-14,68-90,187-192`、`shared/rpc.ts:86-95,206-258,430-517,818-930`、`ControlCenterScreen.tsx:95-165`、`tests/e2e/pcc.e2e.mjs:1985-2015`、`mcp/rpc.ts:1-90` | 精确证明当前基线消费者分布、OAuth 冻结契约与 `pcc.mcp.list` 缺 `toolNames`；不能证明新实现已工作 |
| `EVID-002` | 路由组并发漏洞、网关匹配/编码、适配器与 Hooks 双写入口现状 | 静态核查 | 基线 `3b71370` | `read_file` 核查 `providers/rpc.ts:110-165,535-690`、`gateway.ts:50-280`、`upstream-request.ts:1-144`、`hooks/{cli-hooks:300-390,rpc:1-100}`、`adapters/{claude,pi,opencode}.ts`、`takeover-tx.ts:220-450` | 逐行核对并发校验位置、Gemini 单次 `decodeURIComponent`、`test_account` 安全校验、Pi/OpenCode 误改写逻辑与 `TakeoverTx` 两次求值点 | 精确证明后端并发竞态、路由与适配器边界缺陷；未覆盖实际运行态并发行为 |
| `EVID-003` | Magpie `normal`/`simple`、`plugin:zcode` 登录记录结构与本机硬编码范围 | 静态核查 | 本机配置（`2026-12-02`）+ 基线 `3b71370` | `read_file` 核查 `imports/provider-readers.ts:350-450`、`imports/service.ts:1-60,400-700`、`upstream-request.ts:12-19,116-135` 与 `/tmp/opencode/pcc-ux-audit/magpie-and-hardcoded-models-audit.md:1-175` | 确认 `logins.json` 含 4 条 `plugin:zcode` 记录（`API key …O0At` `order:2, on:true` **入选**；`API key …3WH6` `order:3` 因缺失 `on:true` 按规则跳过并标 `SKIP_DISABLED_OR_UNENABLED`；`rmgcva33` OAuth 与 `ZCode` `hidden` 均跳过）及受信端点 `https://open.bigmodel.cn/api/anthropic/v1` / `https://api.z.ai/api/anthropic/v1`；确认 `QuickImportService` 已有 TTL/LRU 与补偿基建 | 精确证明 `zcode` `on === true` 筛选口径与复用 `QuickImportService` 可行性；实网 `zcode` API Key 有效性与连通性留 T06 实测 |
| `EVID-004` | `Redactor` 自定义头保守脱敏与 `ConfigStore`/`SecretsVault` 热缓存语义 | 静态核查 | 基线 `3b71370` | `read_file` 核查 `redactor.ts:1-310`、`adapters/types.ts:170-240`、`config-store.ts:80-160`、`secrets-vault.ts:1-60,250-300` | 确认 `redactor.ts:13,290-292` 对非白名单头保守脱敏、`adapters/types.ts:209-217` 为未知格式安全摘要、`config-store.ts:99-156` 与 `secrets-vault.ts:271-300` 持热缓存 | 精确证明 TOML 脱敏必须兼容自定义头保守规则且 T06 回滚必须停驻/重载热缓存 |
| `EVID-005` | 当前 worktree 基线编译与既有单元测试全部健康 | 实跑观测 | 基线 `3b71370`，worktree `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul` | `cd paseo-control-center && npm run typecheck && npm test`（`2026-12-02 17:50-17:52`） | `EXIT=0`；`tsc --noEmit` 0 错误；`tests 118, suites 8, pass 118, fail 0, skipped 0`；日志 `/tmp/opencode/pcc-ux-audit/baseline-check.log` | 证明基线全量静态类型与 118 条单测全绿；未执行 Playwright E2E |

### 4.2 未知项、阻塞与验证计划

| 未知项 ID / IMP/RISK | 状态与核查结果 | 是否阻碍方案正确性 / 理由 | 验证方法与所需环境/数据 | 责任人 / 完成节点 | 失败时最小处置 / 关闭依据 |
| --- | --- | --- | --- | --- | --- |
| `UNK-PCCUX-001` / `IMP-006` | **已静态关闭（Resolved）**：`shared/rpc.ts:479-517` 确认 `pcc.mcp.list` 仅返回 `toolCount` 与 `disabledTools`；`server/modules/mcp/rpc.ts:48-65` 已调用 `cache.getTools(server.serverId, server.configRevision)` | 非阻塞：`03` 在 `McpServerViewSchema` 最小扩展可选 `toolNames?: string[]`（仅读现有 `configRevision` 缓存，不加 `description`、不联网扫描、不改传输） | 编码阶段单测验证 `toolNames` 读取及缓存空/变更时保留手输与已存禁用名 | `[rd]` / Gate 2 已闭环；编码落地 | 若 `toolNames` 缺失/为空/修订刷新前未就绪，`McpTab` 优雅展示手输框并保留已保存名称 |
| `UNK-PCCUX-002` / `IMP-003` | **导入口径已明确（仅实网连通性留 T06）**：依据 `EVID-003`，仅 `on === true && !hidden && !off && !disabled` 的显式静态 `API key` 记录入选（`on === false` 或缺失 `on` 一律跳过并记 `SKIP_DISABLED_OR_UNENABLED`，重复 `loginId` 记 `DUPLICATE_LOGIN_ID`），按 `order` 升序 + `loginId` 字典序生成 `magpie-login:zcode:<loginId>`；**彻底移除“自动跨 Key 回退”** | 非阻塞：`03` 严格绑定 `{ selectedItemId, trustedHttpsBaseUrl, protocol: "anthropic_messages", pathMode: "base-relative", credentialMode: "protocol-default", models }`，任何疑义/符号链接越界/漂移拒写零发网 | 单测覆盖 `lstat`+`realpath` 越界、`on` 三态、重复 `loginId`、三文件漂移与不可信目标；L2 导入后仅走 `dry_run` 或受控测试传输接缝；T06 以 `test_account`/`test_group(probe)` 实网验证 `GLM-5.4` 与 `GLM-5.3-Flash` | `[rd]` / 规格待 R2 复核确认；连通性留 T06 | 探测失败按明确错误停止并停用故障成员或调整顺序，严禁静默切未授权 Key |
| `UNK-PCCUX-003` / `IMP-001` | **已静态定位（待编码同步更新）**：`ControlCenterScreen.tsx:106-112` 与 `tests/e2e/pcc.e2e.mjs:1998-2005` 仍写死旧 4-Tab 集合 `["providers", "mcp", "skills", "hooks"]` | 非阻塞：已纳入 `TabIdSchema` 全消费者修改清单 | 实现后更新 `initialTab` 与 `pcc.e2e.mjs` `tabOrder` 并在真浏览器执行 | `[fe]` & `[qa]` / 编码与 Gate 4 | 按新 5-Tab `testID` 与中文状态徽标对齐 E2E 用例 |

---

## 5. 失效模式与风险处置

### 5.1 本次风险方法与量表

- 采用定性优先级（`P0 阻塞/数据安全/功能不可用`、`P1 严重体验或主流程受阻`、`P2 局部体验瑕疵`），结合本仓过往安全门禁（零明文泄露、防覆盖保护、不破坏现有回归）。不使用推测性 RPN 分数。

### 5.2 FMEA / 风险表

| RISK ID / 关联 | 服务/功能与失效模式 | 触发原因 | 局部影响 → 最终业务影响 | 现有预防/检测控制与证据 | 定性优先级及依据 | 设计处置 / 验证用例 | 残余风险与接受依据 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `RISK-PCCUX-pcc-001` / `IMP-002`, `REQ-004` | 幽灵 `accountId` 写入、`disabled` 静默反转、`modelAlias` 抢占或并发重插幽灵成员 | `providersUpsertGroupRpc` 在 `store.mutate` 与 `AccountCommitMutex` 外校验（与 `delete_account` 并发竞态），且缺少 `disabled` 与 `modelAlias` 判重 | 路由组写入已删成员、别名路由歧义、停用开关失效或旧编辑意外复活停用组 | `providers/rpc.ts:545-573,639-675`（`EVID-002`） | `P0`（数据一致性与配置失效） | `CONTRACT-001`：按升序 `member.accountId` 获取 `AccountCommitMutex` 后在 `store.mutate` 锁内校验全部成员/凭据/重名（`DUPLICATE_ROUTING_GROUP`）/别名（`GROUP_ALIAS_CONFLICT`）/非空；支持可选 `disabled`（新建默认 `false`，编辑省略保留原值） | 仅当存储文件被外部手工篡改时依赖网关跳过保护，可接受 |
| `RISK-PCCUX-pcc-002` / `IMP-002`, `REQ-005` | 请求体带 `pcc/` 报 404、原名命中不可用组误剥前缀，或停用组与同名声明模型/Gemini 路径冲突 | `gateway.ts:169` 未与 `test_group` 共用候选解析、未分级剥离 `pcc/`、未过滤 `disabled` 组 | 客户端直连 `pcc/group/*` 404、不可用组错投他模而非 503，或停用组阻断独立声明模型 | `gateway.ts:66-72,124-205`（`EVID-002`） | `P0`（网关兼容路由失效） | `CONTRACT-002`/`003`：共用 `resolveRoutingGroupPlan`；原名命中全不可用直接 503 不剥 `pcc/`；未命中且带前导 `pcc/` 再剥一层；停用组跳过且不阻断同名声明模型；明确 Gemini 单次 `%2F` URL 编码 | 无已知高危残余风险 |
| `RISK-PCCUX-pcc-003` / `IMP-003`, `REQ-006` | 导入 `zcode` 凭据泄露、符号链接逃逸、`on` 漏筛、重配旧 Key 或漂移/失败留孤立凭据 | 接受客户端 `sourceDir`、缺 `lstat`+`realpath`、未定义 `on` 三态与完整绑定元组、分步写 Vault 与 `ConfigStore` 缺补偿 | 明文 Key 泄露、越界读盘、未启用 Key 入库、凭据发往非受信上游、半残组或孤立 `SecretRef` | `QuickImportService` 已有 TTL/LRU 与补偿基建（`EVID-003`） | `P0`（安全红线） | `CONTRACT-004`：固定 `root = fs.realpathSync(PathResolver.magpieDir())` 逐文件 `lstat`+`realpath`（`INVALID_SOURCE_PATH`）；固化 `on === true` 静态 Key 筛选与 `DUPLICATE_LOGIN_ID`；锁内重读绑定 `{ protocol: "anthropic_messages", pathMode: "base-relative", credentialMode: "protocol-default", trustedHttpsBaseUrl, models }` 并复用 PQS-01 `hasTargetChanged` 防重配；Vault 与 `ConfigStore` 原子提交+失败清理（记入 `rollbackWarnings`） | 无已知高危残余风险，由零泄露/防漂移单测把关 |
| `RISK-PCCUX-pcc-004` / `IMP-001`, `REQ-001`..`003` | 顶栏刷新漏刷激活 Tab、冲掉弹窗草稿或旧请求回写污染界面 | `ControlCenterScreen.tsx:130-154` 仅刷壳层 3 接口，或各 Tab 各自刷新缺乏操作序号与草稿保护 | 用户切到「工具接管」或点顶栏刷新后数据陈旧，或编辑中的弹窗输入被覆盖 | `ControlCenterScreen.tsx:130-154`（`EVID-001`） | `P1` | `DEC-001`：顶栏唯一刷新按钮派发共享信号复用当前激活 Tab 自身加载器，保留未保存弹窗草稿并持单调 `refreshOpId` 守卫 | 极短窗口延迟可通过事件流或再次点刷新收敛 |
| `RISK-PCCUX-pcc-005` / `IMP-006`, `REQ-015` | OAuth 挂起请求无法在 90s 触发超时、并发叠发、新会话被旧响应覆盖或卸载后定时器泄漏 | 仅在轮询回调内判超时、无独立 90s 截止定时器、时钟不同源或无跨会话 `pollToken` 仲裁 | 请求挂起时 UI 卡死不显示手动按钮，或旧会话响应覆盖新会话状态 | `shared/rpc.ts:206-258` 契约与 `mcp-tab-state.ts` 守卫范式 | `P1` | `DEC-005` & `03` §3.2：注入统一 `clock`、独立 90s 绝对截止定时器、全局单在途 + `pollToken` 立即作废旧会话（零写零提示） | 由假时钟与永不返回请求时序单测验证 |
| `RISK-PCCUX-pcc-006` / `IMP-004`, `REQ-007` | TOML 转义/续行/多行/自定义头/非字符串敏感值、单侧注册遗漏或失败回落 KV 导致明文泄露 | 对跨度不确定的 TOML 做值替换、两侧未共享短值收集、放行自定义头 `X-Custom` 或失败回退 KV | Codex `config.toml` 预览或错误信息回显明文 Token/原文/解析器异常 | `redactor.ts:13,290-292` & `adapters/types.ts:209-217`（`EVID-004`） | `P0`（安全红线） | `CONTRACT-005`：复用 `Redactor`（不含普通 `keys`）；before/after 两侧共享收集注册后替换确定单行字面量，任一侧不安全/跨度不确定/语法损坏时两侧全文、`hunks` 与 `summaryItems` 路径均省略，直走安全摘要（`diffMode: "safe_summary"`，禁回落 KV） | 复杂多行含密 TOML 将展示受控安全摘要而非逐行 Diff，安全优先可接受 |
| `RISK-PCCUX-pcc-007` / `IMP-004`, `REQ-007` | 大文件 LCS 计算阻塞事件循环、空预览走 hunk 解析或超界降级误标 | 朴素 $O(N \times M)$ DP 未裁剪公共前后缀、空态未设 `diffMode: "empty"` 或超界未标记 `truncated` | 大文件预览卡顿/OOM，或 UI 把空态/降级摘要误当标准 hunk 解析 | 当前无保护（`adapters/types.ts:222-229`） | `P1` | `DEC-003`：固定唯一有界实现（前后缀剥离 + `<=4000×4000` LCS）；超界显式置 `truncated: true`；明确 `diffMode: "unified" \| "empty" \| "safe_summary"` 分流规则 | 仅超大文件（变化区间 >4000×4000）触发受控降级提示 |
| `RISK-PCCUX-pcc-008` / `IMP-005`, `REQ-011`, `013` | `pi.ts`/`opencode.ts` 误改自定义或无映射模型生成死链，或 T06 分代取像/半途失败恢复/热缓存回写风险 | 适配器强改无映射引用或提前删 `providers.magpie`；T06 非共享停驻窗口取像、半途失败提前放开服务或未测数据面鉴权 | 用户模型失效或出现死链；T06 双文件哈希分代、半途恢复破坏态或反写覆盖 | `pi.ts:105-143`, `opencode.ts:93-117`, `config-store.ts:99-156`, `secrets-vault.ts:271-286` | `P0`（数据完整与回滚可靠性） | `DEC-004` + `03` §7.3：无映射/停用 `magpie/*` 保留并记 `warnings`，零剩余未迁移引用才删旧 provider；T06 共享写冻结窗口同代际取像、半途恢复失败保持停驻并可重入、解除停驻前实测 Vault 与 `3460` Bearer 鉴权路由 | 宿主锁仅限进程内协调，T06 明确停驻操作规程 |
| `RISK-PCCUX-pcc-009` / `IMP-004`, `006`, `REQ-018` | `HooksTab` 预览与实际提交载荷不一致，或 Hooks 与 `TakeoverTx` 并发覆写同一物理文件 | `update_cli_group` 仅比 `expectedFileSha256` 未绑定 `previewDigest`，且与 `TakeoverTx` 缺共享物理路径锁 | 相同文件下错发不一致条目，或 Hooks 与 Takeover 并发改 `~/.claude/settings.json` 互相覆盖 | `hooks/cli-hooks.ts:310-379`, `takeover-tx.ts:369-380`（`EVID-002`） | `P1` | `CONTRACT-006`：`preview_cli_group` 返回 `previewDigest` 并校验 `expectedPreviewDigest`（`PREVIEW_PAYLOAD_MISMATCH`）；新增 `server/core/file-lock.ts` `FileWriteLockRegistry` 供 Hooks 与 `TakeoverTx` 跨模块互斥 | 保留现有 `herdr`/`external-unknown`/Pi 硬锁不变 |

---

## 6. Gate 2 与交接

- [x] 每个 REQ/AC 均有对应 IMP（`IMP-PCCUX-pcc-001`..`007`），直接修改与只回归模块已登记，`TabIdSchema` 与导入入口全消费者已盘点。
- [x] 按 R2/R3 复审关闭条件闭环（覆盖存储、契约、热缓存与共享停驻一致性、受限前像边界、跨模块文件锁及 `zcode` 物理路径与 `on` 三态），状态更新为 `Approved`。
- [x] 静态核查、实跑观测（118/118 单测与 `tsc --noEmit`）及未验证项（E2E、T06 实网双成员+带鉴权探测、L3 临时根演练与实际回滚分开记证）已严格区分。
- [x] 经独立 `[cr]` R1/R2/R3 评审与主控 `[led]` Gate 2 核验批准，准予进入拆票与 TDD 编码。

| 评审版本 / 01基线 | 作者 | 评审人/独立性 | led核验 | 日期 | 结论/问题/处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` / `01 v1.0` | `[rd]` | `[cr]` 独立评审（`/tmp/opencode/pcc-ux-overhaul/specs-cr.md`） | `[led]` 退回修订 | `2026-12-02` | `ChangesRequested`（P0-02/P0-03/P1-03/P2-01/P2-03 涉 Gate 2 需补充边界） | 未批准 |
| `v1.1` / `01 v1.0` | `[rd]` | `[cr]` 独立复审 R2（`/tmp/opencode/pcc-ux-overhaul/specs-cr-r2.md`） | `[led]` 退回修订 | `2026-12-02` | `BLOCKED`（`PARTIAL`：P0-02/03、P1-01/02/03/04/09 等仍需补充关闭条件） | 未批准 |
| `v1.2` / `01 v1.0.1` | `[rd]` | `[cr]` 独立复审 R3（`/tmp/opencode/pcc-ux-overhaul/specs-cr-r3.md`） | `[led]` 核验 | `2026-12-02` | `InReview`（按 R2 复审关闭条件修订为 `v1.2`） | 待 `[led]` 最终签批 |
| `v1.3` / `01 v1.0.1` | `[rd]` | `[cr]` R1/R2/R3 独立评审闭环 | 主控 `[led]` 核验通过 | `2026-12-02` | 主控 [led] 核验 R1/R2/R3 全部 P0/P1（含 v1.3 最后 3 项 P0-02/P1-03/P1-07 与 code 字段对齐）逐条闭环，Approved 放行进入拆票与 TDD 编码 | `v1.3` / 基线 `3b71370` |
