# PQS-01 常用供应商预设、保存与使用

状态 `ready-for-agent`，无开发前置。对应 [规格](../SPEC.md) AC-PQS-01/05、IMP-PQS-01/02/03/05、CONTRACT-PQS-01/02、TC-PQS-01/03/07。

- [ ] 基于 [固定目录与边界](../catalog-baseline.md) 生成可版本化生产数据。覆盖能准确映射的常用供应商和变体，保留已确认公开端点、默认模型及搜索别名。用测试先锁差集和合并/受限项的归类。留一份机器报告以来源 ID 关联各自预设或例外。原始 `catalog.json` 仅是取证，生产目录应只含所需公开字段。
- [ ] 在 `client/tabs/providers/ProvidersTab.tsx:49–54,102–107,166–190,595–698` 及相邻 Providers 组件实现同页供应商搜索、变体选择、可编辑协议、URL 和 Model ID。保持原编辑、路由、OAuth 和自定义流程，选择预设时零上游请求。
- [ ] 在 `shared/rpc.ts:271–319`、`server/modules/providers/types.ts:17–34`、`rpc.ts:24–101,124–178`、`router/gateway.ts:57–84,390–429` 和必要的调用处加入明确模式，复用现有请求和账号入口。覆盖更多厂商的完整 API 根、明确的 Anthropic Bearer，以及 Ollama 和 LM Studio 环回无凭据。服务器拒绝旧 Key 被保存到不同目标。旧账号缺省值保留旧行为。
- [ ] 先写定向 RED，用 `npm run typecheck && node --import tsx --test tests/providers/presets.test.ts tests/providers/gateway.test.ts` 验证。核对保存后从正常网关上游入口使用。独立联验阶段执行 `node tests/e2e/pcc.e2e.mjs --isolated`。证据目录 `/tmp/opencode/pcc-provider-pqs-01/`，保存测试输出、目录差集、以及不超过 4KB 的快照。

实现工作区 `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-provider-quick-setup`，基线 `8b8f3747`。无本票提交、推送或日常插件重载授权。
