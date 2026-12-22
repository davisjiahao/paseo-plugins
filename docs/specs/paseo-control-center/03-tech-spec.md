# 03 · 技术方案与服务契约：paseo-control-center

> 先读 [使用与来源索引](README.md)。本文依据已通过 Gate 1/2 的 [01-prd.md](01-prd.md)（`v1.2 Approved`，审定正文指纹 `a13d58fd9f9ccacca427e7db7e04182af583391363bc171ed183eed2d7ae8eb2`）与 [02-impact-analysis.md](02-impact-analysis.md)（`v1.1 Approved`，审定正文指纹 `7843e5980ac68e5322c0a25fdef96fa5b019583f0261c1a3551c33165af35812`），冻结 **T0 共享契约底座**、`127.0.0.1:3460` 单端口数据面路由、`secrets.json` `0600` 凭据与快照事务机制、M1–M4 零冲突并行目录边界及全部核心协议/RPC 契约（参考 S05 C4、S06 arc42、S07 OAS 3.1.1 适配）。下述 Mermaid 图均为近似视图，不混层命名为正式 C4 图。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `PCC`（`paseo-control-center`，标准档本地 Spec） |
| 文档视角 / 归属服务 | 单仓插件 / `pcc`（`/Users/didi/paseo-plugins/paseo-control-center/`） |
| 文档 ID / 模板修订 | `DOC-PCC-03-TECH` / `v2.0` |
| 文档版本 / 内容指纹 | `v1.3` / `54ef5ddc062b4db11afd37fb6c65c2c06735ed834b7b0081aef92efed1d99a71`（批准正文版本指纹） |
| 文档状态 | `Approved`（Gate 3 独立 CR 已全部通过并签核） |
| 作者 / 责任人 | `led`（总方案架构与 T0 契约冻结） |
| 贡献人 / 各服务设计人 | `led`（架构）；`fast-agy-hydrogen-medium`（Gate 2 四路实证）；`qa-codex-sol`（Gate 1 测试接缝输入 `/tmp/opencode/pcc-gate1-qa.md`） |
| 独立评审人 / led 核验人 | `reviewer-codex-astra`（`v1.0` `/tmp/opencode/pcc-gate3-cr.md`、`v1.1` `/tmp/opencode/pcc-gate3-cr-r2.md`、`v1.2` `/tmp/opencode/pcc-gate3-cr-r3.md`、`v1.3` `APPROVED` `/tmp/opencode/pcc-gate3-cr-r4.md`） / `led` |
| 更新日期 / 来源核查日期 | `2026-12-01` / `2026-12-01` |
| 关联文档与精确版本 | [README](README.md)（v2.0）、[01](01-prd.md)（`v1.2 Approved`）、[02](02-impact-analysis.md)（`v1.1 Approved`）、[GLOSSARY](../../../paseo-control-center/GLOSSARY.md)（v1.1）、[ADR-001](adr/0001-embedded-ts-llm-gateway.md)、[ADR-002](adr/0002-embedded-ts-mcp-hub.md)、[ADR-003](adr/0003-t0-foundation-and-parallel-delivery.md)；`04-test-plan.md`（Gate 4 产出后补链） |
| 共享总纲 / 共享契约 | `N/A`：单仓插件，所有模块共享契约冻结于本插件 `shared/` 与本文 §4 |
| 本服务切片 / 实际工作区 | `/Users/didi/paseo-plugins/paseo-control-center/`（基于 `main` `536266f` 隔离 worktree 实施 T0 与 M1–M4） |
| 适用 / 裁剪 | 无独立关系型 DB 与外部 MQ（§5.1 按本地 JSON/TOML 实体关系视图表达）；全部协议、快照事务、安全与测试接缝章节完整适用 |
| Gate / 审批对应版本 | `Gate 3` / `Approved · v1.3 · 正文送审指纹 54ef5ddc062b4db11afd37fb6c65c2c06735ed834b7b0081aef92efed1d99a71` |

## 1. 目标、边界与设计决策

> 编号约定：本文件内 `DEC-PCC-pcc-001..009` 与 `CONTRACT-PCC-pcc-001..009` 为完整可追溯 ID。

| REQ/AC / IMP/RISK | 必须保持的业务/技术不变量 | 方案响应 / 验证方式 | 约束来源与版本 | 未决项及处置 |
| --- | --- | --- | --- | --- |
| `REQ-001`, `NFR-05` / `IMP-001`, `RISK-009` | 单一侧边栏入口 + 4 Tab + 轻量 Settings；React Native 无 DOM lib；PascalCase 图标；`PluginCleanup` 100% 释放端口/定时器/子进程 | `DEC-PCC-pcc-001`, `002`, `CONTRACT-PCC-pcc-001/002`；`tsc --noEmit` + 隔离 Paseo 真浏览器 E2E | `@getpaseo/plugin@0.18.1` (`EVID-PCC-002`) | `UNK-PCC-005`：声明 `requirements.paseo: ">=0.18.1"` |
| `REQ-002`, `003`, `014`, `NFR-03` / `IMP-002`, `RISK-001`, `007` | 零静默覆写；有效配置接管（含 Codex 切活动 `model_provider` 与停用旧 `3425` MCP、Pi 活跃+回退模型、Paseo `metadataGeneration`）；预览版本校验防漂移；接管与还原各自隔离前像快照；退场自检绑定有效配置指纹+端口+Token 纪元+M2 动态依赖 | `DEC-PCC-pcc-004`, `009`, `CONTRACT-PCC-pcc-005`；6 目标沙箱事务/漂移/还原故障注入/4 退场反例测试 | `01-prd.md` `AC-002..004, 020`；`02` §1.2 (`EVID-PCC-001, 006`) | `UNK-PCC-002`：Codex `[hooks.state]` 保持原样并提示用户信任，M5 实测确认 |
| `REQ-004`..`006`, `NFR-01` / `IMP-003`, `RISK-003`..`006` | 纯 TS 零外部二进制；9 跨协议 + 4 透传；零全流缓冲 + 内存缓存保证 `NFR-01` `P95 <= 40 ms`；互斥错误分类（首语义输出后、已发读超时、模糊 `504` 优先终止禁重放）；OAuth 按账号串行提交边界 + `credentialEpoch` 约束成功与失败双分支 | `DEC-PCC-pcc-005`, `006`, `CONTRACT-PCC-pcc-003`；13 路径 SSE 半包/合包、10 并发延迟基准、`503`/`504`/首片段 EOF 及 OAuth 迟到成功/失败测试 | `ADR-001`, `EVID-PCC-003`, `01-prd.md` `AC-005..008` | `UNK-PCC-003`：确定性 OAuth Mock 覆盖全状态机，M5 可选隔离实厂冒烟 |
| `REQ-007`..`009`, `NFR-02`, `NFR-04` / `IMP-004`, `RISK-008`, `011` | 纯 TS `@modelcontextprotocol/sdk` 本地 Hub；透明模式直接 `tools/call` 与元工具 `find_tools`/`call_tool` 统一经 `EndpointAuthorizer` 实时复核；同 `serverId` 替换/删除/重启强制淘汰连接、清缓存并丢弃旧 `configRevision` 迟到列表；`Meta-Tool Mode` `<= 5` 工具 & `<= 6144 B`；24 就绪上游 30 次 `tools/list` `P95 <= 100 ms` | `DEC-PCC-pcc-007`, `CONTRACT-PCC-pcc-004`, `007`；双端点+未知端点隔离、已初始化会话改权/改模式即生效、同 ID 覆盖与 24 上游延迟测试 | `ADR-002`, `EVID-PCC-001, 003`, `01-prd.md` `AC-009..012` | `UNK-PCC-004`：插件门禁 `<= 6144 B` 留足 >13KB 余量给 AGY 宿主 |
| `REQ-010`, `011`, `012`, `013`, `NFR-04` / `IMP-005`..`007`, `RISK-002`, `010`, `012` | 仅 `127.0.0.1:<port>` + 数据面 Bearer（管理面仅走 Paseo RPC）；`secrets.json` `0600`（`chmod` 失败拒绝、坏 JSON 保护）；`herdr`/未知外部 hooks UI+RPC 硬锁；Skills 排他 `symlink` 零覆写；测试沙箱强制可写根与子进程环境白名单 | `DEC-PCC-pcc-003`, `008`, `CONTRACT-PCC-pcc-006`, `008`, `009`；权限/坏文件注入、全量合成特征串泄露扫描、沙箱逃逸与哨兵测试 | `01-prd.md` `AC-013..019`, `EVID-PCC-001, 006` | 无阻塞未决项 |

### 1.1 决策记录（`DEC-PCC-pcc-001`..`009`）

| DEC ID / 关联项 | 候选方案 | 收益与取舍 | 兼容/运维/测试影响 | 选择与依据 | 已接受代价 / 责任人 |
| --- | --- | --- | --- | --- | --- |
| `DEC-PCC-pcc-001` / `ADR-003`, `IMP-001` | **A（选）**：T0 冻结 `ModuleContext`、4 个强类型空壳模块导出与共享只读视图，M1–M4 仅替换各自独占目录；B：M1–M4 各自修改入口文件 | A 彻底消灭 4-worktree 合并冲突且模块间消费契约明确；B 必产生入口与契约冲突 | M1–M4 零交叉文件修改，M5 顺序合入即集成 | 选 **A**：§4.2.1 冻结全部导出签名与 M2→M4 共享查询 | 需在 T0 一次审定稳定接口 / `led` |
| `DEC-PCC-pcc-002` / `IMP-001`, `UNK-PCC-005` | **A（选）**：声明 `requirements.paseo: ">=0.18.1"` 匹配已实测 SDK；B：声明 `">=0.17.5"` 但缺旧宿主验证 | A 诚实可验证无虚标 | 对齐当前本机 Paseo `0.18.2` / SDK `0.18.1` | 选 **A** | 下探旧版本需另补兼容测试 / `led` |
| `DEC-PCC-pcc-003` / `REQ-012`, `013`, `IMP-007` | **A（选）**：管理面 100% 走 Paseo `defineRpc`/`defineSubscription`，数据面 HTTP（`127.0.0.1:<port>`）物理不注册任何管理路由；B：同端口混挂管理 REST | A 物理杜绝数据面 Bearer 越权管理操作 | 数据面对非白名单路径一律 `404` | 选 **A**（契合 `EVID-PCC-002` 无 HTTP Route 特性） | CLI 不提供 curl 管理端点（非目标） / `led` |
| `DEC-PCC-pcc-004` / `REQ-003`, `IMP-002`, `RISK-001` | **A（选）**：按 `02` §1.2 冻结 6 目标有效接管变更集（含 Codex 节级保注释 TOML 补丁 + 切换活动 `model_provider = "pcc"` + 停用旧 `3425` MCP 且禁写 `bearer_token`，Pi 同步 `models.json`+`settings.json` 活跃/回退，Paseo 切换 `metadataGeneration`，AGY 原生 LLM 与 Paseo MCP 单列 `not_applicable`）；B：只追加定义节不切活动配置 | A 确保接管后有效生效且读回语义可验；B 会导致旧 `3425` 仍生效 | 读回校验同时断言“语法合法”与“所选维度实际生效且无活动 3425 残留” | 选 **A**（关闭 Gate 3 P1-1） | 接管后若用户手动改回旧配置即被检测为 `Drifted` / `worker-agy-neon` |
| `DEC-PCC-pcc-005` / `REQ-004`, `005`, `NFR-01`, `IMP-003` | **A（选）**：纯 TS Canonical IR（`4+4` 编解码器）+ OmniRoute 边缘清洗 helper + 逐 chunk 零全流缓冲 + 内存热缓存；**互斥错误分类顺序**：已吐出不可撤回语义输出 > 已发读超时/模糊 `504`（禁重放） > 客户端 `400`/AGY 假性 `429` > `401`/刷新失败 > 明确可重试前置失败（连接失败/`429`/`500`/`502`/`503`）；B：5xx 含 `504` 一律切号 | A 消除 `504` 冲突、保护 `NFR-01` `<= 40ms` 且严防重复副作用 | 04 可对 `503`（B=1）、模糊 `504`（B=0）、首片段后 EOF（B=0）给出确定性断言 | 选 **A**（关闭 Gate 3 P1-4，符合 ADR-001） | 跨进程重启清空内存签名缓存时降级普通文本推理 / `led` |
| `DEC-PCC-pcc-006` / `REQ-006`, `IMP-003`, `RISK-004`, `005` | **A（选）**：所有账号写操作与 OAuth 刷新结果（**成功与失败双分支**）共用按 `accountId` 串行的 `AccountCommitMutex`，并受单调 `credentialEpoch` 守卫；Singleflight 键为 `${accountId}:${startEpoch}`（重授权后新请求绝不复用旧刷新）；Codex 刷新省略 `scope`、登录带 `prompt=login`、回调端口 `1455` 占用降级粘贴 URL；AGY 排除 `openid` | 彻底消灭旧刷新成功或失败（如 `invalid_grant`）污染新授权或复活禁用账号的竞态 | 配合可注入 `Clock` 与延迟释放 Mock 100% 确定性验证全部竞态 | 选 **A**（关闭 Gate 3 P1-5） | 外部进程消耗同一 refresh_token 仍可能触发 `invalid_grant` → 仅当 epoch 匹配时标 `AuthExpired` 并切备号 / `led` |
| `DEC-PCC-pcc-007` / `REQ-007`, `008`, `NFR-02`, `IMP-004` | **A（选）**：共享 `UpstreamPool` + 持久化工具元数据缓存（`mcp-cache.json`）+ 统一 `EndpointAuthorizer`（同时拦截**透明模式直接 `tools/call`** 与 **元工具模式 `find_tools`/`call_tool`**）；同 `serverId` 替换/删除/重启递增 `configRevision`，立刻关闭旧连接、清该服务缓存并丢弃 `fetchRevision !== configRevision` 的迟到列表；`Meta-Tool Mode` 暴露 `find_tools` + `call_tool`（`<= 5` 工具 & `<= 6144 B`） | 杜绝跨端点越权、禁止已禁用工具继续被调、消除同 ID 覆盖后残留旧连接/旧 schema | 已初始化会话改模式或禁工具后，下一次 `list`/`call` 立即生效且被禁工具上游调用数 = `0` | 选 **A**（关闭 Gate 3 P1-6，符合 ADR-002） | 上游变更后首次刷新需重连一次 / `led` |
| `DEC-PCC-pcc-008` / `REQ-010`, `011`, `IMP-005`, `006` | **A（选）**：① Skills 对 AGY 冻结主软链目标 `~/.gemini/skills/`，其余路径与 `skills.json` 只读展示冲突；写入采用 `lstat` 预检 + 排他 `fs.symlink`（遇 `EEXIST` 直接拒绝，绝不删除实体目录/普通文件）；② Hooks 通过 `HookOwnershipClassifier` 匹配 `EVID-PCC-001` 4 处 `herdr` 特征与 `external-unknown`，在 UI 与 RPC 双层硬锁 | 杜绝 TOCTOU 覆写与绕过 UI 修改受保护 hook | 纯文件系统 + RPC 负面测试 100% 可验 | 选 **A** | AGY 历史实体目录由用户按路径引导手动整理 / `led` |
| `DEC-PCC-pcc-009` / `REQ-003`, `012`, `013`, `014`, `IMP-002`, `004`, `007` | **A（选）**：① 预览返回 `files[].sha256`（缺失为 `null`），接管在锁内复核版本防预览漂移；② 接管与还原均分配唯一 `opId`，**还原前先校验目标 `sourceSnapshotId` 完整哈希，再拍独立 `preRestoreImageId`**，中途失败回滚至 `preRestoreImageId`；③ 全局 journal 锁串行原子更新共享 `tx-journal.json` 并保留终态供 UI `Unknown` 对账；④ 退场自检绑定 `{ targetId, checkedPort, applicableDimensions, effectiveConfigFingerprint, gatewayTokenEpoch }`，且通过 T0 共享查询 `config.getEnabledMcpUpstreams()` + `isMagpieUrl()` 动态读取 M2 当前启用上游 | 闭合预览漂移、还原中途失败基准、并发 journal、同端口漂移自检失效与 M2→M4 数据一致性 | 100% 覆盖 `AC-003/004/018/020` 与 Gate 3 P1-2/P1-3/P1-8 | 选 **A** | 改端口、轮换本地 Token 或任意目标文件改动均自动使旧自检失效需重检 / `led` |

## 2. 架构视图

### 2.1 系统上下文视图（近似 C4 Level 1）

```mermaid
flowchart LR
    Dev["使用者：本机开发者<br/>(Paseo Desktop / Web)"] -->|"管理配置、接管/还原、导入、退场核查"| PCC["paseo-control-center 插件<br/>(Paseo 内嵌控制面 + 本地网关/MCP Hub)"]
    CLIs["本地受管客户端<br/>(agy/codex/claude/pi/opencode/paseo)"] -->|"LLM HTTP/SSE & MCP HTTP<br/>(127.0.0.1:&lt;port&gt; + Bearer)"| PCC
    PCC -->|"仅显式接管/还原/用户组编辑写入<br/>(写前 Takeover Snapshot)"| FS["本机配置文件系统<br/>(6 目标有效配置 + ~/.agents/skills)"]
    PCC -.->|"严格只读扫描导入"| MAG["并存外部工具：Magpie 3425<br/>(~/.config/magpie/)"]
    PCC -.->|"严格只读保护锁"| HERDR["外部受保护组：herdr Hooks<br/>(4 处 CLI 钩子)"]
    PCC -->|"HTTPS / OAuth2"| LLMUP["外部上游 LLM 提供方<br/>(OpenAI / Anthropic / Gemini / 中转)"]
    PCC -->|"stdio / Streamable HTTP / SSE"| MCPUP["本地与远程上游 MCP Servers"]
```

### 2.2 容器视图（近似 C4 Level 2）

```mermaid
flowchart LR
    Dev["开发者"] --> UI["容器：Paseo Plugin Client UI<br/>技术：React 19 + React Native 0.81 + @getpaseo/plugin/client/ui<br/>职责：单侧边栏入口、4 Tab、Settings、预览与脱敏展示"]
    subgraph PASEO["进程边界：Paseo Plugin Server (Node.js / TS ESM)"]
        UI -->|"Paseo Plugin RPC / Subscription<br/>(Zod 强类型契约，无外部 HTTP 暴露)"| CTRL["容器：Control Center Core & Modules<br/>职责：T0 底座 + M1–M4 业务编排 + Paseo addHook"]
        CTRL <-->|"进程内内存缓存 + 路由注册"| DATAHTTP["容器：本地数据面 HTTP Server<br/>技术：Node http.createServer (仅 127.0.0.1:&lt;port&gt;)<br/>职责：Bearer 鉴权 + LLM 网关 + /mcp/:agent"]
    end
    CTRL -->|"原子写 + 0700/0600 强制权限"| STORE[("本地自有存储<br/>~/.paseo/control-center/<br/>config.json / secrets.json(0600)<br/>snapshots/(0700) / tx-journal.json / mcp-cache.json")]
    CTRL -->|"ClientAdapter 受控写 / 排他 symlink"| NATIVE[("受管 6 目标原生配置<br/>与 ~/.agents/skills/")]
    DATAHTTP -->|"HTTPS Fetch (逐 chunk 零缓冲流式)"| LLMUP["上游 LLM / OAuth 端点"]
    DATAHTTP -->|"spawnProcess / MCP SDK Client"| MCPUP["托管 stdio / HTTP / SSE MCP"]
```

### 2.3 组件视图：Paseo Plugin Server 内部边界（近似 C4 Level 3）

```mermaid
flowchart LR
    RPC["index.server.ts<br/>(薄入口：装配 T0 与 4 模块槽)"] --> T0
    subgraph T0["T0 冻结共享底座 (server/core/)"]
        CORE["PathResolver / Clock / FaultInjector / DisposableRegistry<br/>ConfigStore(含 M2→M4 共享查询) / SecretsVault / Redactor"]
        SNAP["SnapshotService & TakeoverTransaction<br/>(全局锁 tx-journal + 双前像快照 + 原子写 + 读回语义校验)"]
        ADP["6× ClientAdapter<br/>(agy/codex/claude/pi/opencode/paseo)"]
        HTTP["LocalHttpServer (127.0.0.1:&lt;port&gt;)<br/>BearerAuthGuard + RouteRegistry"]
    end
    T0 --> M1["M1: server/modules/providers/<br/>Canonical IR (4+4) · 互斥错误路由<br/>OAuth AccountCommitMutex+Epoch · ThinkingSigCache"]
    T0 --> M2["M2: server/modules/mcp/<br/>UpstreamPool(configRevision淘汰) · EndpointAuthorizer<br/>MetaTool(find_tools/call_tool) · MagpieImporter"]
    T0 --> M3["M3: server/modules/skills/<br/>SkillScanner · ExclusiveSymlinkMgr · SkillDocEditor"]
    T0 --> M4["M4: server/modules/hooks/<br/>HookOwnershipClassifier(herdr锁)<br/>PaseoHookRules · MagpieRetirementScanner"]
    M1 --> HTTP
    M2 --> HTTP
    M4 --> CORE
    M4 --> ADP
```

### 2.4 模块职责与 T0 / M1–M4 零冲突目录边界表

| 交付阶段 / Worktree | 独占可写目录（严禁越界） | 核心职责与消费边界 | 独立验收入口 |
| --- | --- | --- | --- |
| **T0 底座**（先行合并基线，`worker-agy-neon`） | `paseo-control-center/{paseo-plugin.json,package.json,tsconfig.json,index.server.ts,index.client.tsx}`, `shared/**`, `server/core/**`, `client/shell/**`, `tests/core/**` + 4 组类型化空壳槽 `server/modules/{providers,mcp,skills,hooks}/index.ts` & `client/tabs/{providers,mcp,skills,hooks}/index.tsx` | 冻结全部 Zod RPC/Settings 契约、`shared/magpie-detect.ts`、`shared/budget.ts`、`ModuleContext`、`ConfigStore`（含 `getEnabledMcpUpstreams`）、`SecretsVault`(`0600`)、`Redactor`、`SnapshotService`、`TakeoverTransaction`（含全局锁 `tx-journal` 与双前像还原）、6×`ClientAdapter`（含有效接管与语义读回）、`LocalHttpServer` 及 4-Tab RN 壳层 + Settings 页 | `npm run typecheck && node --import tsx --test tests/core/*.test.ts` |
| **M1 · Providers + LLM Gateway**（worktree-1） | `server/modules/providers/**`, `client/tabs/providers/**`, `tests/providers/**` | Canonical IR（`4+4` 零缓冲流式 + OmniRoute 清洗 helper + Thinking 签名 TTL 缓存）、互斥错误路由与禁重放闸门、全协议 API Key/中转池、Codex/Claude/AGY OAuth `AccountCommitMutex`+`credentialEpoch` 单飞刷新与回调/粘贴兜底、`Providers` Tab UI | `npm run typecheck && node --import tsx --test tests/providers/*.test.ts` |
| **M2 · MCP Hub + Magpie Import**（worktree-2） | `server/modules/mcp/**`, `client/tabs/mcp/**`, `tests/mcp/**` | `/mcp/:agent` Streamable HTTP/SSE、`UpstreamPool`（按 `configRevision` 淘汰与单故障隔离）、`McpMetadataCache`（丢弃旧 `fetchRevision`）、`EndpointAuthorizer`（透明 `tools/call` + 元工具 `find_tools`/`call_tool` 统一复核）、双模式与 UTF-8 预算、`MagpieImporter`（只读 24 MCP、敏感值入 vault、`3425` 警示并写入 `ConfigStore` 供 M4 动态读取）、`MCP` Tab UI | `npm run typecheck && node --import tsx --test tests/mcp/*.test.ts` |
| **M3 · Skills Governance**（worktree-3） | `server/modules/skills/**`, `client/tabs/skills/**`, `tests/skills/**` | 权威源 `~/.agents/skills/` 扫描、5-CLI `Skill Link` 矩阵（AGY 主目标 `~/.gemini/skills/` + 多路径只读冲突展示）、`lstat`+排他 `symlink` 冲突保护、断链修复、`SKILL.md` 校验保存与前置元数据保留、`Skills` Tab UI | `npm run typecheck && node --import tsx --test tests/skills/*.test.ts` |
| **M4 · Hooks + Magpie Retirement**（worktree-4） | `server/modules/hooks/**`, `client/tabs/hooks/**`, `tests/hooks/**` | `HookOwnershipClassifier`（4 处 `herdr` + `external-unknown` UI/RPC 硬锁）、混存 JSON 写前快照与结构保真编辑、Paseo `server.addHook` 规则与脱敏日志、`MagpieRetirementScanner`（消费 T0 `adapters` + `config.getEnabledMcpUpstreams()` + `isMagpieUrl()` + 绑定配置指纹/端口/Token 纪元的自检）、`Hooks` Tab + 退场清单 UI | `npm run typecheck && node --import tsx --test tests/hooks/*.test.ts` |
| **M5 · Integration, E2E & CR** | `tests/e2e/**`, `tests/integration/**` | 合入 M1–M4 → 全量单测/集成 → 隔离 Paseo Daemon (`0.18.2`) + 沙箱边界强化 + Playwright 真浏览器 E2E → 独立 CR | `npm run typecheck && npm test && node tests/e2e/pcc.e2e.mjs --isolated` |

### 2.5 6 目标有效配置接管与读回语义矩阵（关闭 P1-1，对应 `02` §1.2）

> **读回语义校验定义**：每次写盘后的 `verifyEffectiveConfig` 必须同时通过 **(1) 文件语法解析合法** 与 **(2) 所选维度目标生效点位指向当前 `<port>` 且无旧活动 `3425` 残留**；仅“文件可解析”不得判定为 `TakenOver`。

| 目标 (`targetId`) | 适用维度 | 接管最小有效写入集（`Missing` 显式确认时允许创建最小合法文件） | 读回有效语义断言 | 退场扫描与不适用处理 |
| --- | --- | --- | --- | --- |
| **Antigravity (`agy` `1.5.20`)** | `mcp`（**`providers` 不适用**，保留原生 `oauth-personal`） | `~/.gemini/config/mcp_config.json`：写入 `mcpServers.pcc = { url: "http://127.0.0.1:<port>/mcp/agy", headers: { Authorization: "Bearer <LOCAL_TOKEN>" } }`，并移除 `mcpServers.magpie`（原样存于快照） | `mcpServers.pcc.url` 指向当前 `<port>` 且 `headers.Authorization` 匹配当前局部 Token；无任何活跃条目指向 `3425` | 申请接管 `providers` 返回 `DIMENSION_NOT_APPLICABLE`；退场清单 `providers` 标 `not_applicable` 不阻断 |
| **Codex (`codex` `0.172.0`)** | `providers`, `mcp` | `~/.codex/config.toml`（节级保注释补丁，保留注释与无关节）：① `providers`：写入/替换 `[model_providers.pcc]`（`base_url = "http://127.0.0.1:<port>/v1"`, `wire_api = "responses"`, 优先 `env_key` 否则 `experimental_bearer_token`）**并切换顶层 `model_provider = "pcc"`**；② `mcp`：写入/替换 `[mcp_servers.pcc]`（`url = "http://127.0.0.1:<port>/mcp/codex"`, 优先 `bearer_token_env_var` 否则 `http_headers = { Authorization = "Bearer <LOCAL_TOKEN>" }`，**严禁 `bearer_token`**）**并设 `[mcp_servers.magpie]` `enabled = false`（或移除，原样存于快照）** | 全量 TOML 解析通过；若选 `providers` 则顶层 `model_provider === "pcc"` 且 `model_providers.pcc.base_url` 指向 `<port>`；若选 `mcp` 则 `mcp_servers.pcc.url` 指向 `<port>`、无 `bearer_token` 键、且无启用中 `mcp_servers.*` 指向 `3425` | 退场同时检查活动 `model_provider` 与所有启用 `mcp_servers.*` 是否引用 `3425` |
| **Claude Code (`claude` `2.1.332`)** | `providers`, `mcp` | ① `providers`：`~/.claude/settings.json` 设 `env.ANTHROPIC_BASE_URL = "http://127.0.0.1:<port>"` + `env.ANTHROPIC_AUTH_TOKEN`；② `mcp`：`~/.claude.json` 写入 `mcpServers.pcc = { type: "http", url: "http://127.0.0.1:<port>/mcp/claude", headers: { Authorization: ... } }`（优先 `${PASEO_CC_GATEWAY_TOKEN}` 否则局部 Token）并移除 `mcpServers.magpie` | 两 JSON 合法且对应维度生效键指向 `<port>`，无活动 `3425` | 退场扫描 `settings.json` `env.ANTHROPIC_BASE_URL` 与 `~/.claude.json` `mcpServers.*` |
| **Pi (`pi` `1.6.0`)** | `providers`, `mcp` | ① `providers`：同事务写入 `~/.pi/agent/models.json`（`providers.pcc` `baseUrl: "http://127.0.0.1:<port>/v1"`, `authHeader: true`, `apiKey`）**与 `~/.pi/agent/settings.json`**（将活跃 `defaultProvider`/`defaultModel` 及 `fallback` 中 `magpie/...` 切换为 `pcc/...`，两文件同入快照）；② `mcp`：`~/.pi/agent/mcp.json` 写入 `mcpServers.pcc`（`url` + `headers`）并移除 `mcpServers.magpie` | JSON 合法；`providers.pcc.baseUrl` 指向 `<port>` 且 `settings.json` 活跃与回退模型均无 `magpie/...` 引用；`mcp.json` 无 `3425` | 退场同时解析 `models.json`、`mcp.json` 及 **`settings.json` 活跃与回退模型引用** |
| **OpenCode (`opencode` `1.19.6`)** | `providers`, `mcp` | `~/.config/opencode/opencode.json`：① `providers`：写入 `provider.pcc.options = { baseURL: "http://127.0.0.1:<port>/v1", apiKey }`（优先 `{env:PASEO_CC_GATEWAY_TOKEN}` 否则局部 Token），并将顶层 `model` 及 `agents.*.model` 中 `magpie/...` 改指向 `pcc/...`；② `mcp`：写入 `mcp.pcc = { type: "remote", url: "http://127.0.0.1:<port>/mcp/opencode", headers, enabled: true }` 并停用/移除 `mcp.magpie` | JSON 合法；`provider.pcc.options.baseURL` 指向 `<port>`、有效 `model`/`agents.*.model` 无 `magpie/...`；`mcp.pcc` 启用指向 `<port>` 且无启用中 `3425` MCP | 退场扫描有效模型引用、`provider.*` 与启用中 `mcp.*` |
| **Paseo (`paseo` `0.18.2`)** | `providers`（**`mcp` 不适用**，宿主模式） | `~/.paseo/config.json`：更新 `agents.metadataGeneration.providers[]`，将 `model: "magpie/..."` 切换为已接管子 CLI（如 `pi`）下的 `pcc/...` 模型别名（保留 Zod 合法结构 `{ provider, model?, thinkingOptionId? }`） | JSON 合法且通过 Paseo `metadataGeneration` 结构校验；所有项均不含 `magpie/...` | 申请接管 `mcp` 返回 `DIMENSION_NOT_APPLICABLE`；退场扫描 `agents.metadataGeneration.providers[]` |

## 3. 运行时、失败与补偿

### 3.1 接管、还原双前像事务与 UI `Unknown` 对账（关闭 P1-2）

```mermaid
sequenceDiagram
    autonumber
    actor U as 开发者
    participant UI as Control Center UI
    participant TX as TakeoverTransaction (T0)
    participant J as TxJournal (全局锁原子写)
    participant SNAP as SnapshotService (0700/0600)
    participant ADP as ClientAdapter
    U->>UI: 预览接管
    UI->>TX: pcc.cli.preview_takeover(targetId, dims)
    TX->>ADP: 只读探测 + 算原文件 SHA-256（缺失记 null）+ 生成脱敏 Diff
    ADP-->>UI: 返回 expectedFiles[{path,existed,sha256}] + redactedDiff
    U->>UI: 确认接管（带 opId + expectedFiles）
    UI->>TX: pcc.cli.takeover(opId, targetId, dims, expectedFiles)
    TX->>TX: 1. 获取 targetId 互斥锁，重算全部目标文件 SHA-256
    alt 任一文件与 expectedFiles 不匹配（预览后漂移）
        TX-->>UI: Reject(PREVIEW_STALE)，0 字节写入
    else 匹配且服务就绪
        TX->>SNAP: 2. 落盘不可变 Takeover Snapshot (preOpSnapshotId)
        TX->>J: 3. 全局锁原子写入 tx-journal[opId] = {kind:"takeover", state:"in_progress", preOpSnapshotId}
        alt 快照或初始 journal 落盘失败
            TX-->>UI: Reject(SNAPSHOT_FAILED / JOURNAL_INIT_FAILED)，目标 0 字节写入
        else 开始写入目标文件
            TX->>ADP: 4. 逐文件原子写 + verifyEffectiveConfig(语法+有效生效语义)
            alt 任一文件写盘或语义读回失败
                TX->>SNAP: 5. 反向恢复 preOpSnapshotId（既有还原字节，existed=false 删除新建）
                alt 恢复成功
                    TX->>J: 写终态 rolled_back（失败重试 1 次）
                    alt 终态落盘成功
                        TX-->>UI: status="rolled_back"（明确失败已自动恢复）
                    else 重试仍失败
                        TX-->>UI: status="unknown_journal_persist_failed" (attemptedFinalState="rolled_back", snapshotId, snapshotPath)
                    end
                else 二次补偿失败
                    TX->>J: 写终态 rollback_failed（失败重试 1 次）
                    alt 终态落盘成功
                        TX-->>UI: status="rollback_failed"（展示 snapshotPath 人工处置，绝不标成功）
                    else 重试仍失败
                        TX-->>UI: status="unknown_journal_persist_failed" (attemptedFinalState="rollback_failed", snapshotId, snapshotPath)
                    end
                end
            else 全部通过
                TX->>J: 写终态 committed（失败重试 1 次）
                alt 终态落盘成功
                    TX-->>UI: status="committed" + snapshotId
                else 重试仍失败
                    TX-->>UI: status="unknown_journal_persist_failed" (attemptedFinalState="committed", snapshotId, snapshotPath)
                end
            end
        end
    end
```

- **一键还原 (`pcc.cli.restore({ opId, snapshotId })`) 双前像语义**：
  1. 在 `targetId` 互斥锁内先**全量校验** `sourceSnapshotId`（全部条目文件存在且字节 SHA-256 与 `manifest.json` 逐一匹配；任一异常立即 `Reject(SNAPSHOT_CORRUPT)`，0 字节写入）。
  2. 若当前磁盘文件集合已与 `sourceSnapshotId` 字节和存在性 100% 一致，直接返回 `status: "idempotent"`（不写盘）。
  3. 写盘前先对当前磁盘状态拍摄独立 **`preRestoreImageId`**（记录本次还原开始前所有文件的 `existed` + 字节 + SHA-256；失败返回 `Reject(PRE_IMAGE_FAILED)` 零写入），并在全局锁下写入 `tx-journal[opId] = { kind: "restore", sourceSnapshotId, preOpSnapshotId: preRestoreImageId, state: "in_progress" }`（初始 journal 写入失败返回 `Reject(JOURNAL_INIT_FAILED)` 零写入）。
  4. 按 `sourceSnapshotId` 逐文件原子恢复（`existed=false` 则删除文件）。若中途失败，反向回滚至 **`preRestoreImageId`**（保证还原失败时回到**还原操作开始前的状态**，闭合 `AC-004 ⑤`）；若二次回滚亦失败，journal 落 `rollback_failed` 并同时保留 `preRestoreImagePath` 与 `sourceSnapshotPath` 供人工恢复。
- **共享 `tx-journal.json` 并发、终态写失败与 UI `Unknown` 专用对账（分别覆盖 Takeover 与 Restore）**：
  - 所有并发目标的 `opId` 通过全局 `journalMutex` 串行原子读写同一 `tx-journal.json`（保留最近 100 条终态记录）；同时维护进程内活跃集合 `activeOps: Map<opId, { targetId, kind }>`。
  - **终态 journal 写失败处理**：不论本次尝试落盘的终态是 `committed`、`rolled_back` 还是 `rollback_failed`，写 journal 失败时重试 1 次；仍失败则返回 `status: "unknown_journal_persist_failed"`（携带 `attemptedFinalState` 及对应 `snapshotPath`/`preRestoreImagePath`/`sourceSnapshotPath` 定位凭证），供 UI 直接展示并触发下列对账。
  - **RPC 回包丢失（UI 进入 `Unknown`）统一对账规则**：UI 禁止盲目重试，调用 `pcc.tx.get({ opId })`（返回 `{ found, activeInProcess, tx? }`）+ `pcc.cli.scan({ targetId })`：
    1. `activeInProcess === true` → 该 `opId` 仍在当前进程锁内执行，UI 保持等待/待确认，禁止重提；
    2. `activeInProcess === false` 且 `tx.state ∈ {"committed", "rolled_back", "rollback_failed"}` → 直接按明确终态收敛（`Done` / `Ready` 可安全重试 / 展示 `preOpSnapshotPath` 及 `sourceSnapshotPath` 人工恢复入口）；
    3. `activeInProcess === false` 且 `tx.state === "in_progress"`（进程崩溃残留或终态 journal 两次写失败遗留）：
       - **Takeover 对账**：用 `scan` 结合 `verifyEffectiveConfig` 与 `tx.preOpSnapshotId` 完整哈希比对 → 满足目标有效配置则确认 `Done`；100% 字节与存在性匹配 `tx.preOpSnapshotId` 则确认已回滚（`Ready` 可安全重试）；其余半态进入人工恢复并展示 `tx.preOpSnapshotPath`；
       - **Restore 对账**：用 `scan` 分别比对 `sourceSnapshotId` 与 `tx.preOpSnapshotId`（即 `preRestoreImageId`）的完整存在性与 SHA-256 → 100% 匹配 `sourceSnapshotId` 则确认已满足还原（`Done`）；100% 匹配 `preRestoreImageId` 则确认已回到还原前像（`Ready` 可安全重试）；其余半态进入人工恢复并同时展示 `preRestoreImagePath` 与 `sourceSnapshotPath`；
    4. `found === false && activeInProcess === false`（未写入 journal：请求未达、前置拒绝或还原直接 `idempotent`）：
       - **Takeover 对账**：对比 `scan` 哈希与预览时的 `expectedFiles` → 未变则 `Ready` 可重试，已变则标 `Drifted` 要求重新预览；
       - **Restore 对账**：直接将 `scan` 当前磁盘存在性与 SHA-256 比对 `sourceSnapshotId` manifest → 100% 匹配则确认已满足还原（`Done`，兼容 `idempotent` 回包丢失场景）；不匹配则确认尚未还原（`Ready`，允许以新 `opId` 安全重试）。

### 3.2 LLM Gateway 互斥错误分类与 OAuth 串行提交边界（关闭 P1-4, P1-5）

#### A. 网关响应错误互斥分类顺序（严格自上而下，首个命中即裁决）

```mermaid
flowchart TD
    E["上游异常 / 非 200 响应"] --> C1{"1. emittedSemantic == true？<br/>(已发首非空文本或首 tool_call 片段)"}
    C1 -->|是| A1["立即发协议内错误帧并中止流<br/>STREAM_ABORTED_AFTER_OUTPUT<br/>备号请求 = 0，不伪造正常结束"]
    C1 -->|否| C2{"2. requestSent == true 且<br/>上游读超时 或 模糊 HTTP 504？"}
    C2 -->|是| A2["立即返回 HTTP 504<br/>UPSTREAM_RESULT_UNKNOWN<br/>备号请求 = 0（结果未知禁重放）"]
    C2 -->|否| C3{"3. 业务/客户端错误？<br/>(400/403/404/422 或 AGY 假性 429)"}
    C3 -->|是| A3["直接透传 4xx 响应<br/>备号请求 = 0，账号保持 Active 不冷却"]
    C3 -->|否| C4{"4. 鉴权失败？<br/>(HTTP 401 或 OAuth 刷新失败)"}
    C4 -->|是| A4["经 AccountCommitMutex+Epoch 标 AuthExpired<br/>切下一 Active 备号（有则备号请求 = 1）"]
    C4 -->|否| C5{"5. 明确可安全重试前置失败？<br/>(发包前建连/DNS/TLS 失败、真实 429、500/502/503)"}
    C5 -->|是| A5["标 Cooldown(max 合并截止时间)<br/>切下一 Active 备号（有则备号请求 = 1）"]
    C5 -->|否| A6["按未知非重试错误返回，备号请求 = 0"]
```

- **不可撤回语义输出边界定义**：仅响应头、`ping`/keepalive、空增量或纯角色声明 frame **不触发** `emittedSemantic = true`；客户端一旦收到**首个非空正文增量**或**首个工具调用开始/名称/参数片段**，`emittedSemantic` 立即置 `true` 且不可逆。
- **协议内中止行为**：OpenAI Chat/Responses 发送带 `error` 字段的终结事件并关闭连接（不发 `[DONE]` / `response.completed`）；Anthropic 发送 `event: error` 后关闭（不发 `message_stop`）；Gemini 发送包含 `error` 对象的分片后关闭（不带 `finishReason: "STOP"`）。

#### B. OAuth 按账号串行提交边界与 `credentialEpoch` 守卫（成功与失败双分支）

- 每个账号维护单调递增 `credentialEpoch: number` 与独立串行锁 `AccountCommitMutex[accountId]`。
- **推进 `credentialEpoch` 的管理操作（均在 `AccountCommitMutex[accountId]` 内执行）**：`oauth_reauthorize_commit`（`epoch += 1`，写入新凭据并置 `state = "active"`）、`upsert_account` 更换凭据（`epoch += 1`）、`delete_account`（移除记录）；`toggle_account` 在同一锁内切换 `disabled`。
- **Singleflight 键**：`${accountId}:${startEpoch}`。当账号在旧刷新在途期间被重授权（`epoch` 变为 `startEpoch + 1`）时，新到达请求使用新 key，**绝不复用旧 epoch 的刷新 Promise**。
- **双分支提交守卫**：无论是刷新成功（写新 Access/Refresh Token）还是刷新失败（如 `invalid_grant` / `refresh_token_reused` 拟标 `AuthExpired`），均必须获取 `AccountCommitMutex[accountId]` 后先校验：
  ```ts
  if (!acct || acct.disabled || acct.credentialEpoch !== startEpoch) {
    return { applied: false, reason: "stale_epoch_or_disabled" };
  }
  ```
  仅当账号仍存在、未禁用且 `credentialEpoch === startEpoch` 时，才落盘新凭据或迁移为 `AuthExpired`！迟到成功不覆盖新凭据、不复活禁用账号；迟到失败不误把新授权账号标为 `AuthExpired`！

## 4. 接口、DTO 与事件契约

### 4.1 契约清单（`CONTRACT-PCC-pcc-001`..`009`）

| CONTRACT ID / REQ/IMP | 提供方 / 消费方 | 协议 / 入口路径或签名 | 版本与兼容 | 权威落点 | 安全与脱敏边界 | DEC |
| --- | --- | --- | --- | --- | --- | --- |
| `CONTRACT-PCC-pcc-001` / `REQ-001`, `012` | T0 Core / Settings UI & Server | `defineSettings({ id: "paseo_control_center", scope: "host", version: 1 })` | `v1`（`port`, `snapshotRetention`, `syncPolicy`） | `shared/settings.ts` | 无敏感凭据 | `DEC-PCC-pcc-002`, `003` |
| `CONTRACT-PCC-pcc-002` / `REQ-001`..`014` | T0 + M1–M4 / Client UI | Paseo `defineRpc` / `defineSubscription`（全名匹配 `/^[a-z][a-z0-9._-]*$/`） | `v1`（Zod 契约） | `shared/rpc.ts` | 仅宿主内认证 UI；全部经 `Redactor` 脱敏 | `DEC-PCC-pcc-001`, `003` |
| `CONTRACT-PCC-pcc-003` / `REQ-004`..`006`, `NFR-01` | M1 Gateway / 受管 CLI | `127.0.0.1:<port>`：`POST /v1/chat/completions`, `/v1/responses`, `/v1/messages`, `/v1beta/models/*`, `GET /v1/models`（兼容无 `/v1`） | `v1`（HTTP+SSE） | `server/modules/providers/ir/types.ts` | loopback + Bearer；禁止管理路由；互斥错误分类与零全流缓冲 | `DEC-PCC-pcc-005`, `006` |
| `CONTRACT-PCC-pcc-004` / `REQ-007`, `008`, `NFR-02` | M2 MCP Hub / 5 CLI MCP | `127.0.0.1:<port>/mcp/:agent`（Streamable HTTP `POST`/`GET`/`DELETE` + SSE） | `v1`（MCP JSON-RPC 2.0） | `server/modules/mcp/protocol.ts` | loopback + 每请求 Bearer + **`EndpointAuthorizer` 统一拦截透明 `tools/call` 与元工具 `find_tools`/`call_tool`**；未知 `:agent` `404`；同 `serverId` 按 `configRevision` 淘汰连接/缓存 | `DEC-PCC-pcc-007` |
| `CONTRACT-PCC-pcc-005` / `REQ-002`, `003`, `014` | T0 `SnapshotService` & `ClientAdapter` / M4 & UI | `snapshots/<id>/manifest.json` + `tx-journal.json` + `ClientAdapter` | `v1` | `shared/types.ts`, `server/core/adapters/types.ts` | `0700`/`0600`；预览返回 `expectedFiles` 哈希；还原双前像隔离 | `DEC-PCC-pcc-004`, `009` |
| `CONTRACT-PCC-pcc-006` / `REQ-013` | T0 `SecretsVault` / M1, M2, T0 | `~/.paseo/control-center/secrets.json` | `v1`（`0600` 原子写） | `server/core/secrets-vault.ts` | 目录 `0700`/文件 `0600`；`chmod` 失败硬拒绝；坏 JSON 零覆写 | `DEC-PCC-pcc-003`, `009` |
| `CONTRACT-PCC-pcc-007` / `REQ-009` | M2 `MagpieImporter` / `~/.config/magpie/library.json` | 只读导入 + 写入 `ConfigStore`（供 M4 共享视图动态读取） | 兼容 Magpie `0.1.x` | `server/modules/mcp/magpie-importer.ts` | 100% 只读源目录；敏感值入 `SecretsVault`；`3425` 项默认禁用警示 | `DEC-PCC-pcc-007`, `009` |
| `CONTRACT-PCC-pcc-008` / `REQ-010` | M3 `SkillsManager` / `~/.agents/skills/` & 5 CLI | RPC `pcc.skills.*` | `v1` | `server/modules/skills/types.ts` | 排他 `fs.symlink` 零删实体目录/普通文件；保留 front matter | `DEC-PCC-pcc-008` |
| `CONTRACT-PCC-pcc-009` / `REQ-011`, `014` | M4 `HooksManager` & `RetirementScanner` / 5 CLI & Paseo | RPC `pcc.hooks.*` & `pcc.retirement.*` | `v1` | `server/modules/hooks/types.ts` | `herdr`/`external-unknown` UI+RPC 硬锁；混存编辑写前快照+结构保真；退场绑定有效配置指纹/端口/Token 纪元及 M2 动态上游 | `DEC-PCC-pcc-008`, `009` |

### 4.2 T0 冻结共享接口与独立 RPC DTO（关闭 P1-7, P1-8）

#### 4.2.1 T0 冻结模块挂载与共享服务最小 TypeScript 签名（`shared/` & `server/core/`）

```ts
// 1. 四个服务端模块的统一导出签名（T0 预置空壳，M1–M4 原地替换实现，零修改 index.server.ts）
export type ServerModuleRegistrar = (ctx: ModuleContext) => void | Promise<void>;
// server/modules/providers/index.ts -> export const registerProvidersModule: ServerModuleRegistrar
// server/modules/mcp/index.ts       -> export const registerMcpModule: ServerModuleRegistrar
// server/modules/skills/index.ts    -> export const registerSkillsModule: ServerModuleRegistrar
// server/modules/hooks/index.ts     -> export const registerHooksModule: ServerModuleRegistrar

// 2. 四个客户端 Tab 的统一导出签名（T0 预置空壳，M1–M4 原地替换实现，零修改 index.client.tsx）
export type TabId = "providers" | "mcp" | "skills" | "hooks";
export interface ClientTabProps {
  theme: PluginTheme;
  runtimeStatus: RuntimeStatusView;
  onRefreshRuntime: () => void;
}
export interface ClientTabDefinition {
  id: TabId;
  title: string;
  icon: "KeyRound" | "Plug" | "Sparkles" | "Webhook"; // PascalCase Lucide 图标
  Component: React.ComponentType<ClientTabProps>;
}
// client/tabs/{providers,mcp,skills,hooks}/index.tsx -> export const tabDefinition: ClientTabDefinition

// 3. T0 核心服务消费签名（冻结给 M1–M4）
export type ManagedTargetId = "agy" | "codex" | "claude" | "pi" | "opencode" | "paseo";
export type TakeoverDimension = "providers" | "mcp";

export interface FileVersionAnchor {
  path: string;
  existed: boolean;
  sha256: string | null; // existed === false 时为 null
}

export interface SecretsVault {
  get(ref: SecretRef): string | undefined;                // 读内存热缓存（0 热路径磁盘 I/O）
  set(ref: SecretRef, kind: SecretKind, value: string): Promise<void>; // 原子写 0600 + stat 校验
  delete(ref: SecretRef): Promise<void>;
  getGatewayToken(): { token: string; epoch: number; masked: string };
  rotateGatewayToken(): Promise<{ epoch: number; masked: string }>;
  verifyOrTightenPermissions(): Promise<{ ok: true; warned?: boolean } | { ok: false; code: "SECRETS_PERM_ERROR" | "SECRETS_CORRUPT"; message: string }>;
}

export interface SnapshotService {
  create(targetId: ManagedTargetId, files: string[], meta: { opId: string; kind: "takeover" | "restore_pre_image" | "hook_edit"; dimensions?: TakeoverDimension[]; port: number }): Promise<SnapshotManifest>;
  verifyIntegrity(snapshotId: string): Promise<{ ok: true; manifest: SnapshotManifest } | { ok: false; code: "SNAPSHOT_CORRUPT"; message: string }>;
  restoreFiles(snapshotId: string): Promise<void>;
  list(targetId?: ManagedTargetId): Promise<SnapshotSummary[]>;
}

export interface ClientAdapter {
  readonly targetId: ManagedTargetId;
  readonly applicableDimensions: readonly TakeoverDimension[]; // agy:["mcp"], paseo:["providers"], 其余:["providers","mcp"]
  inspect(activePort: number, gatewayTokenEpoch: number): Promise<TargetInspection>; // 含 effectiveConfigFingerprint & magpieRefs[]
  previewTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<PreviewTakeoverResult>;
  applyTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<void>;
  verifyEffectiveConfig(dims: TakeoverDimension[], activePort: number): Promise<{ ok: true } | { ok: false; reason: string }>;
}

export interface LocalHttpRouter {
  registerPrefix(prefix: string, handler: (req: IncomingMessage, res: ServerResponse, meta: { pathname: string }) => Promise<void>): void;
  // LocalHttpServer 在分发前统一强制校验 127.0.0.1 loopback + Bearer Token；未注册路径固定 404
}

// 4. M2 写、M4 读的共享退场依赖视图（冻结在 T0 ConfigStore + shared/magpie-detect.ts，关闭 P1-8）
export interface SharedMcpUpstreamView {
  serverId: string;
  name: string;
  transport: "stdio" | "http" | "sse";
  enabled: boolean;
  url?: string;
  configRevision: number; // M2 每次 upsert / overwrite / toggle / delete 均递增
}
export interface ConfigStore {
  read<T>(section: "providers" | "mcp" | "skills" | "hooks" | "runtime"): T;
  update<T>(section: "providers" | "mcp" | "skills" | "hooks" | "runtime", mutator: (prev: T) => T): Promise<{ configVersion: number; value: T }>;
  getEnabledMcpUpstreams(): ReadonlyArray<SharedMcpUpstreamView>; // M4 退场扫描只读消费，动态实时反映 M2 当前启用上游
  getConfigVersion(): number;
}
// shared/magpie-detect.ts -> export function isMagpieUrl(url?: string, magpiePort = 3425): boolean
// 规则：M4 严禁读取 M2 私有目录或静态导入标记，一律基于 ctx.config.getEnabledMcpUpstreams().filter(u => u.enabled && isMagpieUrl(u.url)) 实时判定！
```

#### 4.2.2 拆分后的关键 RPC 入口与 DTO 示例（含成功 / 拒绝 / 结果未知）

| RPC 名（`shared/rpc.ts`） | 输入 DTO | 输出 DTO（成功 / 拒绝 / 未知） |
| --- | --- | --- |
| `pcc.cli.preview_takeover` | `{ targetId: ManagedTargetId, dimensions: TakeoverDimension[] }` | `{ ok: true, allowed: true, expectedFiles: FileVersionAnchor[], files: [{ path, existed, redactedDiff }] }` \| `{ ok: true, allowed: false, code: "PARSE_ERROR" \| "DIMENSION_NOT_APPLICABLE" \| "GATEWAY_NOT_READY", message }` |
| `pcc.cli.takeover` | `{ opId: string, targetId: ManagedTargetId, dimensions: TakeoverDimension[], expectedFiles: FileVersionAnchor[] }` | `{ status: "committed", opId, snapshotId, targetStatus: "TakenOver" }` \| `{ status: "rejected", opId, code: "PREVIEW_STALE" \| "CONCURRENT_OP" \| "SNAPSHOT_FAILED" \| "JOURNAL_INIT_FAILED" \| "GATEWAY_NOT_READY" \| "PARSE_ERROR" \| "DIMENSION_NOT_APPLICABLE", message }` \| `{ status: "rolled_back", opId, snapshotId, error }` \| `{ status: "rollback_failed", opId, snapshotId, snapshotPath, error }` \| `{ status: "unknown_journal_persist_failed", opId, attemptedFinalState: "committed" \| "rolled_back" \| "rollback_failed", snapshotId, snapshotPath, error }` |
| `pcc.cli.restore` | `{ opId: string, snapshotId: string }` | `{ status: "restored", opId, sourceSnapshotId, preRestoreImageId }` \| `{ status: "idempotent", opId, sourceSnapshotId }` \| `{ status: "rejected", opId, code: "SNAPSHOT_CORRUPT" \| "CONCURRENT_OP" \| "PRE_IMAGE_FAILED" \| "JOURNAL_INIT_FAILED", message }` \| `{ status: "rolled_back_to_pre_restore", opId, sourceSnapshotId, preRestoreImageId, error }` \| `{ status: "rollback_failed", opId, sourceSnapshotId, sourceSnapshotPath, preRestoreImageId, preRestoreImagePath, error }` \| `{ status: "unknown_journal_persist_failed", opId, attemptedFinalState: "committed" \| "rolled_back" \| "rollback_failed", sourceSnapshotId, sourceSnapshotPath, preRestoreImageId, preRestoreImagePath, error }` |
| `pcc.tx.get` | `{ opId: string }` | `{ found: boolean, activeInProcess: boolean, tx?: { opId, kind: "takeover" \| "restore" \| "hook_edit", targetId, state, sourceSnapshotId?, sourceSnapshotPath?, preOpSnapshotId, preOpSnapshotPath, updatedAt, error? } }` |
| `pcc.oauth.start` | `{ provider: "codex" \| "claude" \| "antigravity", accountLabel: string }` | `{ ok: true, sessionId: string, state: string, authorizeUrl: string, callbackMode: "local" \| "paste", expiresAt: number }` \| `{ ok: false, code: "OAUTH_CONFIG_INVALID", message }` |
| `pcc.oauth.submit_callback` | `{ sessionId: string, callbackUrlOrCode: string, state?: string }` | `{ ok: true, accountId: string, credentialEpoch: number }` \| `{ ok: false, code: "STATE_MISMATCH" \| "SESSION_EXPIRED" \| "SESSION_ALREADY_CONSUMED" \| "EXCHANGE_FAILED", message }` |
| `pcc.oauth.status` | `{ sessionId: string }` | `{ sessionId, status: "pending" \| "completed" \| "cancelled" \| "expired" \| "failed", accountId?, error? }` |
| `pcc.oauth.cancel` | `{ sessionId: string }` | `{ ok: true, status: "cancelled" }` \| `{ ok: false, code: "SESSION_NOT_FOUND" \| "ALREADY_COMPLETED" }` |
| `pcc.mcp.upsert_server` / `delete_server` / `restart_server` | `McpServerInput` / `{ serverId }` | `{ ok: true, serverId, configRevision: number }`（同步淘汰旧连接/缓存，更新 `ConfigStore` 供 M4 实时可见） |
| `pcc.mcp.set_endpoint_mode` / `set_tool_policy` | `{ agentId, mode: "transparent" \| "meta-tool" }` / `{ agentId, serverId, enabled, disabledTools: string[] }` | `{ ok: true, agentId, toolCount, utf8Bytes, overBudget: boolean }`（实时下发 `notifications/tools/list_changed`） |
| `pcc.retirement.self_check` | `{ targetId?: ManagedTargetId }` | `{ checkedAt, activePort, gatewayTokenEpoch, results: [{ targetId, ok, effectiveConfigFingerprint, error? }] }` |
| `pcc.retirement.status` | `{}` | `{ safeToRetire: boolean, activePort, blockers: [{ kind: "target_magpie_ref" \| "target_drift_or_unverified" \| "target_parse_error" \| "enabled_magpie_mcp", targetOrServerId, detail }], targets, unmanagedMagpieClients: string[] }` |

*(其余 `pcc.runtime.*`、`pcc.providers.*`、`pcc.mcp.list`/`import_magpie_*`、`pcc.skills.*`、`pcc.hooks.*`、`pcc.events.stream` 沿用本节统一 `{ ok, data } | { ok: false, code, message }` 脱敏风格于 T0 `shared/rpc.ts` 完整落盘。)*

### 4.3 MCP 授权与缓存失效统一边界（关闭 P1-6）

- **两模式统一调用前鉴权**：无论是 `Transparent Proxy Mode` 的直接 `tools/call`，还是 `Meta-Tool Mode` 的 `find_tools` / `call_tool` 与 `tools/list`，均通过同一 `EndpointAuthorizer.resolveAllowed(agentId)` 与 `EndpointAuthorizer.assertToolAllowed(agentId, qualifiedName)`：
  1. 未注册 `agentId` → HTTP `404`（即使携带有效本机 Bearer）。
  2. 已注册 `agentId` 下，目标服务器未分配/已禁用，或该工具在 `disabledTools` 中（哪怕在当前已初始化会话前一次 `tools/list` 曾暴露过）→ 直接返回 MCP JSON-RPC 错误 `TOOL_NOT_AUTHORIZED`，**上游 `tools/call` 实际调用次数严格为 `0`**。
- **同 `serverId` 替换/删除/重启失效规则**：
  - 每次 `upsert_server`、`import_magpie_apply`（选择覆盖）、`restart_server` 或 `delete_server` 均递增该 `serverId` 的 `configRevision`；
  - 立即执行：① 断开并移除 `UpstreamPool[serverId]` 旧连接（stdio 调 `terminateProcess`）；② 清除 `McpMetadataCache[serverId]` 旧工具列表；③ 正在进行中的旧 `tools/list` 抓取回包时核对 `fetchRevision === current.configRevision`，不等则直接丢弃不写入缓存；④ 向订阅该 `serverId` 的活跃 MCP 会话发送 `notifications/tools/list_changed`。

### 4.4 退场自检绑定与 `safeToRetire` 判定公式（关闭 P1-3, P1-8）

每条自检记录结构为：
`SelfCheckRecord = { targetId, checkedPort, applicableDimensions, effectiveConfigFingerprint, gatewayTokenEpoch, checkedAt, ok }`。
计算 `safeToRetire` 时实时扫描并要求以下 5 条**全部成立**，缺一即为 `false`：
1. 全部 6 目标中，非 `Missing` 目标零 `ParseError`、零 `Drifted`；
2. 全部 6 目标的适用维度均无 Magpie `3425` 引用（明确覆盖 Pi `settings.json` 活跃与回退模型 `magpie/...`、Paseo `agents.metadataGeneration.providers[]`、`Codex` 活动 `model_provider` 与启用 `mcp_servers` 等）；
3. `ctx.config.getEnabledMcpUpstreams().filter(u => u.enabled && isMagpieUrl(u.url))` 为空（已启用且指回 `3425` 的导入项如 `minimax` 阻断退场；隐藏或已禁用项不阻断）；
4. 每个已接管目标均存在 `ok === true` 的自检记录，且**同时满足** `rec.checkedPort === activePort && rec.gatewayTokenEpoch === currentTokenEpoch && rec.effectiveConfigFingerprint === liveInspection.effectiveConfigFingerprint`（同端口下修改任一有效配置或轮换本地 Token 均立刻令旧自检失效！）；
5. `AGY providers`、`Paseo mcp`（标记 `not_applicable`）与未安装目标（标记 `Missing`）不阻断，但 `unmanagedMagpieClients`（来自只读 `library.json`）在页面单列提示。

### 4.5 错误、超时与并发预算契约

| 调用边 / CONTRACT | 超时与并发预算 | 错误映射与结果确定性 | 重试与副作用约束 |
| --- | --- | --- | --- |
| M1 Gateway → 上游 LLM (`CONTRACT-PCC-pcc-003`) | 建连 `10s`，读超时 `120s`（可注入）；热路径 0 磁盘 I/O，逐 chunk flush 满足 `NFR-01` `<= 40ms` | 严格遵循 §3.2 互斥 5 级决策树（`504`/读超时 → 结果未知 `UPSTREAM_RESULT_UNKNOWN`；吐出后断流 → 协议内错误帧） | 仅步骤 4/5 切备号；`504`/读超时/吐出后/400 备号请求数严格为 `0` |
| M2 MCP Hub → 上游 MCP (`CONTRACT-PCC-pcc-004`) | 初始化 `15s`，工具调用 `60s`（可注入），空闲回收 `10m` | 单上游崩溃/超时仅失败该上游，健康上游 100% 不受影响；`tools/call` 超时不自动盲重放 | stdio 退出有限重连 `3` 次（`1s/3s/9s`），超限离线待手动重启 |
| T0 `TakeoverTransaction` & `SecretsVault` (`CONTRACT-PCC-pcc-005/006`) | per-`targetId` 写锁 + 全局 `journalMutex` 串行写；端口监听启动 `< 2s` fail-fast | `EADDRINUSE` → `PORT_IN_USE`；`chmod` 失败 → `SECRETS_PERM_ERROR`；坏 JSON → `SECRETS_CORRUPT`；预览漂移 → `PREVIEW_STALE` | 绝不静默换端口/杀外部进程/覆写损坏文件/无快照写盘 |

## 5. 数据、状态与缓存设计

### 5.1 本地存储实体关系视图

```mermaid
erDiagram
    CONFIG_JSON ||--o{ UPSTREAM_ACCOUNT : "含 credentialEpoch"
    CONFIG_JSON ||--o{ ROUTING_GROUP : "有序成员"
    CONFIG_JSON ||--o{ MCP_SERVER_DEF : "含 configRevision (M2写/M4读)"
    CONFIG_JSON ||--o{ MCP_ENDPOINT_POLICY : "按 agent 隔离"
    CONFIG_JSON ||--o{ PASEO_HOOK_RULE : "含启停开关"
    UPSTREAM_ACCOUNT }o--|| SECRETS_JSON : "secretRef (0600)"
    MCP_SERVER_DEF }o--o{ SECRETS_JSON : "env/header secretRef"
    SNAPSHOT_MANIFEST ||--|{ SNAPSHOT_FILE_BLOB : "原字节 + existed + sha256"
    TX_JOURNAL ||--o{ TX_JOURNAL_ENTRY : "按 opId 索引 (全局锁原子写)"
    TX_JOURNAL_ENTRY }o--|| SNAPSHOT_MANIFEST : "绑定 preOpSnapshotId / sourceSnapshotId"
```

- **本地路径（全部经 `PathResolver` 注入重定向）**：`~/.paseo/control-center/{config.json, secrets.json, tx-journal.json, mcp-cache.json}`（文件 `0600`，目录 `0700`）与 `snapshots/<id>/`（目录 `0700`，文件 `0600`）。
- **内存态缓存**：① `SecretsVault` 与 `ConfigStore` 内存镜像（消除网关热路径读盘，保障 `NFR-01`）；② M1 Thinking 签名 LRU 缓存（上限 `1000`，TTL `30m`，进程重启安全降级）；③ M4 退场自检缓存（按 §4.4 校验指纹/端口/Token 纪元失效）。

## 6. 消费者 / 提供方兼容矩阵

| CONTRACT | 消费者 / 提供方 | 组合行为 | 保持 AC | 验证方法 | 当前证据状态 | 不兼容处置 |
| --- | --- | --- | --- | --- | --- | --- |
| `CONTRACT-PCC-pcc-002` | Paseo `0.18.2` / `pcc` `v1` | 同插件打包分发前后端，Zod `v1` 强一致 | `AC-001` | `tsc --noEmit` + 隔离 Paseo E2E | `未验证`（待 M5） | 声明 `requirements.paseo: ">=0.18.1"` |
| `CONTRACT-PCC-pcc-003` | 4 线协议 CLI / M1 Gateway `v1` | 9 跨协议 + 4 透传流式与非流式兼容 | `AC-005`..`008` | 协议矩阵 + 半包 SSE + 10 并发基线 | `未验证`（待 M1） | 未支持路径返回 `400/404` |
| `CONTRACT-PCC-pcc-004` | 5 CLI MCP / M2 Hub `v1` | 按 `02` §1.2 实证字段带 Bearer 访问 `/mcp/:agent` | `AC-009`..`011`, `017` | MCP SDK 客户端 + 双端点授权 + 同 ID 替换 | 静态字段 `EVID-PCC-006` 已证；运行态 `未验证` | 未知 `:agent` `404`；禁工具拒绝 |
| `CONTRACT-PCC-pcc-005` | 6 目标原生配置 / T0 `ClientAdapter` | 只读零修改；显式有效接管；双前像安全还原 | `AC-002`..`004`, `020` | 6 目标脱敏 fixture + 预览漂移/失败注入 | 静态结构 `EVID-PCC-001, 006` 已证；写盘 `未验证` | 坏语法/不支持格式拒绝写入 |
| `CONTRACT-PCC-pcc-007` | `~/.config/magpie/library.json` / M2 `MagpieImporter` | 严格只读解析 24 MCP，敏感值入 vault，冲突默认跳过 | `AC-012` | 24-MCP 含冲突/坏项/`3425` fixture + 源哈希 | 静态结构 `EVID-PCC-001, 003` 已证；执行 `未验证` | 不兼容项单列跳过不写回源目录 |

## 7. 发布、并行开发顺序与回滚方案

### 7.1 依赖拓扑（ADR-003）

```mermaid
flowchart LR
    G4["Gate 4 (04-test-plan) & to-tickets"] --> T0["T0 底座 worktree<br/>(冻结 shared/ + server/core/ + client/shell/ + 4 空壳槽)<br/>typecheck + core 单测全绿"]
    T0 --> M1["worktree-1: M1 Providers+LLM"]
    T0 --> M2["worktree-2: M2 MCP Hub+导入"]
    T0 --> M3["worktree-3: M3 Skills 软链"]
    T0 --> M4["worktree-4: M4 Hooks+退场"]
    M1 --> M5["M5 集成 worktree：合入 → 全量测试 → 隔离真浏览器 E2E → 独立 CR"]
    M2 --> M5
    M3 --> M5
    M4 --> M5
    M5 --> REL["用户授权安装并存 (3460) → 显式逐目标接管 → 满足 safeToRetire 后人工停用 Magpie"]
```

### 7.2 分阶段切流与回滚策略（Expand → Migrate → Retire）

| 阶段 | 操作 | 前置条件 | 观察判定 | 失败回滚 | 授权 |
| --- | --- | --- | --- | --- | --- |
| **Expand（并存安装）** | 安装启用 `paseo-control-center`（`127.0.0.1:3460`），只读体检、Magpie 导入、账号录入 | M5 全绿 + 独立 CR `APPROVED` | 6 目标原文件 SHA-256 变更 = `0`；Magpie `3425` 无干扰 | 禁用/卸载插件（`PluginCleanup` 释放端口与子进程） | 用户确认安装 |
| **Migrate（逐目标接管）** | 用户按单目标预览 → 确认接管（含快照与读回语义校验）→ 连通自检 | `Expand` 健康且本地端口就绪 | 目标通过当前端口自检，脱敏审计零明文泄露 | UI 一键还原 `Takeover Snapshot` 字节恢复原配置 | 每次接管由用户显式确认 |
| **Retire（人工退场）** | 仅当 §4.4 `safeToRetire === true`（6 目标适用维度 + Pi fallback + Paseo `metadataGeneration` + 0 启用 `3425` MCP + 当前指纹/端口自检全绿）时提示可手动停用 Magpie | `safeToRetire === true` | 零阻断项，未纳管外部客户端单列提醒 | 用户重启 Magpie 并一键还原目标快照 | 严禁插件自动停止/卸载 Magpie |

## 8. 测试接缝、沙箱强约束与可观测性（交接 `04-test-plan.md`，关闭 P1-9）

### 8.1 强制沙箱隔离边界（供 `04-test-plan.md` 落地执行）

1. **强制可写根约束（`SandboxPathGuard`）**：测试模式启动时锁定唯一临时沙箱根目录 `SANDBOX_ROOT`（含隔离 `HOME`、`XDG_*`、`PASEO_HOME`、`TMPDIR`）。所有生产写盘与软链辅助层（`atomic-fs.ts`、`ExclusiveSymlinkMgr`）均接受可选 `writableRootGuard` 接缝：写/创建/软链前对目标父目录及既有路径解析 `fs.realpath`，**强制校验真实目标位于 `SANDBOX_ROOT` 之内**（覆盖既有软链、软链目标及新建文件的父目录），任何企图逃逸至宿主机真实 `~/.codex`/`~/.claude`/`~/.gemini`/`~/.paseo`/`~/.config/magpie` 的操作立即抛 `SANDBOX_ESCAPE_BLOCKED` 终止测试。
2. **进程树与浏览器环境白名单**：所有测试拉起的子进程（托管 stdio MCP fixture、隔离 Paseo Daemon、Playwright Chrome 及可选 CLI 冒烟进程）均采用**显式环境变量白名单**启动（仅透传 `PATH`、`HOME=<sandbox>`、`XDG_CONFIG_HOME`/`XDG_DATA_HOME`/`XDG_CACHE_HOME`、`PASEO_HOME=<sandbox>/paseo`、`TMPDIR=<sandbox>/tmp` 及用例合成测试变量），彻底剥离宿主机真实 API Key、OAuth 凭据与代理变量；Playwright 强制绑定独立 `--user-data-dir=<sandbox>/chrome-profile`。
3. **根外哨兵、占位进程存活与资源回收证据**：
   - 在 `SANDBOX_ROOT` 之外放置只读合成哨兵文件（记录初始路径清单与 SHA-256），测试结束后断言哨兵 **0 字节变动**；
   - 端口占用用例中预先启动固定占位进程（模拟 `3460` 与 `3425`），测试结束后断言占位进程 **PID 仍存活**、Control Center 未静默换端口；
   - 每个测试集在 `finally` 释放全部端口、定时器和子进程，并断言本次测试创建的监听端口与子进程残留数 = `0`。

### 8.2 分模块可控接缝与 `data-testid` 规范

| 模块 / DEC/RISK | 预留可控接缝 | 04 必测场景与独立计算要求 | 脱敏可观测面 |
| --- | --- | --- | --- |
| **T0 Core & Adapters** (`DEC-004`, `009`) | `PathResolver`、`writableRootGuard`、`FaultInjector`（快照失败、多文件第 K 个写失败、读回失败、还原失败、二次回滚失败、写 journal 失败、`chmod` 失败）、动态端口 `0` 或指定占位端口 | 6 目标脱敏结构 fixture（含 23KB 带注释 TOML、Pi `settings.json` fallback、Paseo `metadataGeneration`）；预览漂移、并发同目标、双前像还原失败、UI `Unknown` 对账、特征串泄露扫描 | `opId`、`snapshotId`、`targetId`、`stage`、`activePort`、`Redactor` 全覆盖 |
| **M1 Providers & Gateway** (`DEC-005`, `006`) | `Clock` 注入、`OAuthProviderEndpoints` 与上游 `baseUrl` 重定向本地确定性 HTTP/SSE Mock（支持延迟释放与半包/合包 UTF-8） | 9+4 协议矩阵、10 并发 × 50 样本扣同轮直连 Mock 基线验证透传与跨协议各自 `P95 <= 40 ms`、`503`(B=1) / 模糊 `504`(B=0) / 首片段 EOF(B=0)、延迟释放旧刷新成功与旧 `invalid_grant` 跨禁用/重授权测试 | 仅记脱敏 `accountId`、`routeGroup`、`protocolPair`、`errorKind`、`ttftOverheadMs`、`cooldownUntil` |
| **M2 MCP Hub** (`DEC-007`, `009`) | stdio/HTTP/SSE 本地 fixture（可控崩溃/EOF/慢响应）、24 就绪上游性能 fixture（区分冷启动）、24-MCP 含冲突/坏项/`minimax 3425` 只读 Magpie fixture | 2 个权限不同已注册端点 + 1 个未注册端点 + 已初始化会话内改模式/禁工具（验证已禁工具上游调用 = `0`）+ 同 `serverId` 覆盖淘汰连接/缓存；**协议层直接对真实 JSON-RPC 线响应独立算 `Buffer.byteLength(JSON.stringify(res.result.tools), 'utf8')` 再与 UI 估算比对** | 脱敏 stderr、`serverId` 状态、`configRevision`、端点工具数与字节数 |
| **M3 Skills & M4 Hooks/Retirement** (`DEC-008`, `009`) | 沙箱真实软链/实体目录/普通文件 fixture、混存用户+`herdr`+未知组 fixture、确定性 Paseo `addHook` 哨兵探针、T0 `config.getEnabledMcpUpstreams()` 共享契约 fixture | M2→M4 共享契约验证导入后启用/禁用/覆盖 URL 三路径；4 个退场阻断反例（同端口漂移未重检、仅剩 Pi fallback、仅剩 Paseo `metadataGeneration`、仅剩启用中 `3425` 导入项）；UI + RPC 负面锁定测试 | 脱敏环状 Hook 日志（`ruleId`, `event`, `durationMs`, `status`）与退场 `blockers[]` |
| **M5 Client UI & E2E** (`IMP-001`, `NFR-05`) | 优先语义角色/label，并补充稳定 `data-testid`：`pcc-sidebar-entry`、`pcc-tab-{providers,mcp,skills,hooks}`、`pcc-port-conflict-banner`、`pcc-target-row-<id>`、`pcc-takeover-preview-modal`、`pcc-confirm-btn`、`pcc-restore-btn-<id>`、`pcc-restore-result`、`pcc-account-row-<accountId>`、`pcc-account-status-<accountId>`、`pcc-mcp-budget-badge`、`pcc-hook-lock-badge-<id>`、`pcc-retirement-safe-banner` | 隔离 Paseo Daemon (`0.18.2`) + 独立 Chrome Profile Playwright E2E，验证 4 Tab、键盘焦点/校验保留、接管→还原闭环、响应/DOM 零明文凭据与 console error = `0` | E2E 截屏与网络/控制台日志落 `tests/e2e/artifacts/` |

## 9. Gate 3 与评审记录

- [x] 01/02 全部 REQ/NFR/AC/IMP/RISK 均有明确 DEC/CONTRACT 响应，无阻塞架构未决项。
- [x] T0 共享契约底座、127.0.0.1:3460 单端口数据面、secrets.json 0600 策略与 M1–M4 零冲突目录边界及共享查询契约已冻结。
- [x] 有效接管校验、双前像还原、互斥错误分类、OAuth 双分支 epoch 守卫、MCP 统一鉴权/缓存淘汰及沙箱强约束已闭环。
- [x] 独立 CR 已评审技术方案并闭环所有阻塞项。

| 评审版本 / 基线 | 作者 | 评审人/独立性 | led 核验 | 日期 | 结论/问题/处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` / `01 v1.2`, `02 v1.1` | `led` | `reviewer-codex-astra`（独立只读 CR，`/tmp/opencode/pcc-gate3-cr.md`） | `led` | `2026-12-01` | `ChangesRequested`：0 P0 / 9 P1（P1-1..P1-9）；已于 `v1.1` 闭环 7 项 | `v1.0` SHA-256: `c92e7dc1adc3e9ea9d2310c763c02340777cec1b4d5b7bda486a5db26aa3ead9`（已由 `v1.1` 替代） |
| `v1.1` / `01 v1.2`, `02 v1.1` | `led` | `reviewer-codex-astra`（独立增量 CR，`/tmp/opencode/pcc-gate3-cr-r2.md`） | `led` | `2026-12-01` | `ChangesRequested`：关闭 7/9 P1；剩余 P1-2 与 P1-7 于 `v1.2` 补齐 | `v1.1` SHA-256: `c12222098151f458fa5e128b850ebd848b4dded3217fe01474f490d7d87f3a33`（已由 `v1.2` 替代） |
| `v1.2` / `01 v1.2`, `02 v1.1` | `led` | `reviewer-codex-astra`（定向复核，`/tmp/opencode/pcc-gate3-cr-r3.md`） | `led` | `2026-12-01` | `ChangesRequested`：P1-2 关闭；仅剩 P1-7 §3.1 图三处终态落盘失败重试分支待补画，已于 `v1.3` 补齐 | `v1.2` SHA-256: `9ab9987015ae9248f1f25a536bc70e3c2d1b71205f16028af775bf09da707c9c`（已由 `v1.3` 替代） |
| `v1.3` / `01 v1.2`, `02 v1.1` | `led` | `reviewer-codex-astra`（单项定向复核，`/tmp/opencode/pcc-gate3-cr-r4.md`） | `led` | `2026-12-01` | `Approved`：P1-7 关闭，全部 9/9 P1 闭环，实算 SHA-256 一致 | `v1.3` 审定正文 SHA-256: `54ef5ddc062b4db11afd37fb6c65c2c06735ed834b7b0081aef92efed1d99a71` |
