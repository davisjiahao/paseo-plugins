# Provider 快速配置影响分析

版本 `v0.1`，状态 `Draft`。关联 [PRD v0.2](01-prd.md)。主控依据现有源码与独立静态取证起草。Gate 2 评审待完成。基线为快速导入发布提交 `8b8f3747`，已核对开发工作区从该提交建立。[发布证据](/tmp/opencode/pcc-qi-release/snapshot.md)

```mermaid
flowchart LR
  P[供应商目录] --> U[Providers 新增与编辑]
  U --> R[插件管理 RPC]
  R --> V[模型列表端点]
  R --> S[账号配置与 Vault]
  I[统一导入的来源解析] --> S
  S --> U
  S --> G[网关路由]
```

- **IMP-PQS-01 · 预设与表单**　`client/tabs/providers/ProvidersTab.tsx:49–54,595–698` 当前用协议按钮加手工输入。新增按供应商搜索的目录接口或共享数据、真实不同的地区和套餐选项、可编辑默认值。对晚到的拉取结果需要保留原表单状态。覆盖 AC-PQS-01/02/05。
- **IMP-PQS-02 · 模型发现**　`server/modules/providers/rpc.ts:24–101,236` 的账号连通性探测发送推理 POST 并丢弃响应体。独立的发现调用需要限时限量、按协议取凭据并解析 GET 列表，沿用 Vault 与脱敏边界。覆盖 AC-PQS-02/03。
- **IMP-PQS-03 · 账号与存储**　`shared/rpc.ts:271,304`、`server/modules/providers/types.ts:17–34`、`server/modules/providers/rpc.ts:127–178` 和 `server/modules/providers/oauth/service.ts:131–166` 传输或保存 `models: string[]`。`server/core/config-store.ts:110–132` 启动加载并串行原子写。独立元数据字段需通过写入、热缓存、脱敏列表及进程重启传递。覆盖 AC-PQS-03。
- **IMP-PQS-04 · 导入与幂等**　`server/modules/imports/provider-readers.ts:42,150,203,241,267` 将 OpenCode、Pi、CC Switch 和 Magpie 模型降为 ID。`server/modules/imports/types.ts:50` 与 `service.ts:542` 延续该结构。`service.ts:513–536,712–720` 已重读源和在最终事务前判重。元数据加入三处一致的语义比较。覆盖 AC-PQS-04。
- **IMP-PQS-05 · 既有消费端**　`server/modules/providers/router/gateway.ts:137–178` 给客户端提供按 ID 或别名的列表及路由。接管由 `server/core/adapters/opencode.ts:68`、`pi.ts:105` 基于各工具配置。元数据可在控制中心重开时核对。任何工具写入或别名合并规则需要显式业务需求，避免给不同账号同名模型错误设定请求预算。覆盖 AC-PQS-03/04。

## 待核实与验证

- **RISK-PQS-01 · 目录覆盖**　目录取证整理 CC Switch `v4.0.46` 的同名多变体、上游类型、Base URL、Model ID 和来源。实现者根据版本化清单处理路径、鉴权或协议差异，QA 对照目录夹具和可控端点覆盖。
- **RISK-PQS-02 · 字段语义**　实现者与 QA 按技术设计的字段白名单验证总窗口、最大输入与最大输出。来源只提供 ID 的夹具应继续省略未知值。
- **RISK-PQS-03 · 凭据和竞态**　发布版 `providers/rpc.ts:124–158` 在换端点时可继续保留原 Vault 引用。实现者需在服务端保存及发现路径绑定端点与凭据，QA 用本地受控服务审计实际请求头、次数与脱敏反馈，覆盖清空、超时、翻页、关闭表单、并发编辑和重启。
- **RISK-PQS-04 · 兼容**　实现者负责 `providersUpsertAccountRpc` 的旧写路径与 `gateway.ts:137–178` 的兼容。QA 用 TC-PQS-05/06 验证旧账号/调用者、同端点编辑、显式清除、删除模型及路由。旧客户端换目标的凭据校验见 TC-PQS-03/06。

风险关闭证据对应 TC-PQS-01（目录差集，QA 按固定 `catalog.json` 复验）、TC-PQS-02/05（语义映射与重启，QA）、TC-PQS-03/04/06（凭据与竞态，QA）和 TC-PQS-05/06（旧写路径，QA）。软件验收结果单独记录。静态影响定位在发布前收集，独立评审以已发布的 `8b8f3747` 核对。[原始取证](/tmp/opencode/pcc-provider-contract/snapshot.md) · [独立评审](/tmp/opencode/pcc-provider-gate-review/gates-1-3.md)
