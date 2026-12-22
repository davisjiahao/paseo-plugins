# PQS-04 集中修复独立审查与验收阻塞

状态 `ready-for-agent`。复用已确认的行为规格，基线 `8b8f3747` 与 `/tmp/opencode/pcc-provider-final/integrated-sha256.json` 的 25 文件 WIP，唯一写入树为 `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-provider-quick-setup`。本票不开启新功能，不提交、不推送、不重载日常插件。[规格](../SPEC.md)

## 改动与验收

- **凭据随目标绑定。** `client/tabs/providers/ProvidersTab.tsx:965–968`、`providerPresetHelpers.ts:305–335,497–522,570–607`。改地址、协议或模式后清查目标派生状态，旧 Key 不进入发现/保存。换目标复用同名 ID 时不串元数据。新目标实际发现的字段可以保存及读回。同目标重新拉取保留用户明确编辑。
- **写入一致性与读隔离。** `server/modules/providers/rpc.ts:233–289,410–429`、`router/gateway.ts:301–308`、当前存储/Vault 边界。新 Key 用独立引用写入并在账号提交后切换绑定。配置错误或中断时旧目标保留旧 Key，清理仅针对未引用的引用。并发探测和网关读取只配合同版本目标和凭据。用故障注入和屏障验证，覆盖旧 RPC 提供/省略新 Key。
- **成功回包和持久化脱敏。** `helpers/model-discovery.ts:411–448`、`oauth/service.ts:181–191`、正常持久化入口。丢弃或安全处理含凭据的模型 ID、显示名等源字段，断言成功回包、账号视图和持久化普通字段没有合成凭据的明文及编码变体。
- **URL 契约一致。** `shared/rpc.ts:376`、`rpc.ts:247`、`helpers/upstream-request.ts:84`。保存和发现共用规范化校验，拒绝用户信息、可携凭据的查询串、片段及其他不安全配置。以 pathname 安全拼接路径并明确未支持的查询形态。断言 RPC 直调与正常页面行为一致，无错误写入。
- **目录按来源保留实际配置。** `shared/provider-presets-data.ts:2726–2732,5552–5561,8896–8915`、`ProviderPresetPicker.tsx:536–545`、`tests/providers/presets.test.ts:239,311–345`。DeepSeek Responses 必须命中官方 `/responses`，合并时保留实际不同的 Model ID、协议和根。纠正 xAI OAuth 错映到 Codex/Claude。逐条对照标签来源的目标字段，默认离线断言可执行，证明一个端点被改时门禁会失败。归并及分类总数以修复后的可复跑报告为准。
- **官方元数据与导入语义。** `helpers/model-discovery.ts:280–333` 支持 DeepSeek 已公开的限制和模态、Claude 的显式能力布尔值。`imports/provider-readers.ts:90–116`、`imports/service.ts:146–153,232–237,339–354` 将有效路径/鉴权模式纳入判重，缺省与默认等价，实际路由不同产生冲突。向导应能安全预览已知逐模型信息。`tests/e2e/pcc.e2e.mjs:710,1945` 合成 Magpie 夹具用准确的 `models` 字段并从正常 UI 验证读回。

先复现后修复，记录 `npm run typecheck`、确切的定向测试入口与 RED/GREEN，最后从真实 Chrome 跑受影响的独立场景和主 `node tests/e2e/pcc.e2e.mjs --isolated`。不得弱化断言来通过。原始日志、改后 SHA、逐项 close 映射和小于 4KB 的快照保存到 `/tmp/opencode/pcc-provider-final/fixes/`。正式增量复审由其他 Agent 独立执行。

输入证据位于 `/tmp/opencode/pcc-provider-final/` 的 `review/spec.md`、`review/standards.md` 和 `qa/snapshot.md`。

## CC Switch 目录增量

CC Switch v4.0.47 的常用项增量是 Gemini OpenAI Chat 兼容变体。PCC 以 Google 文档为准，将 `/v1beta/openai` 作为 `base-relative` API 根，Bearer 鉴权。受控上游同时断言 `/v1beta/openai/models` 与 `/v1beta/openai/chat/completions`。来源记录保留 CC Switch 的原始根与默认模型。TeleAI 保留原 ID 与搜索别名，可用当前品牌名 XingChenAGI。 [Google Gemini OpenAI 兼容接口](https://aistudio.google.com/docs/openai) · [CC Switch v4.0.47](https://github.com/farion1231/cc-switch/releases/tag/v4.0.47) · [增量证据](/tmp/opencode/pcc-provider-final/cc-switch-47/snapshot.md)

## 单写者执行切片

- **PQS-04A · 目标切换与凭据一致性。** 无新增依赖，实施上述「凭据随目标绑定」「写入一致性与读隔离」「URL 契约一致」三项。交付定向红绿与 typecheck，证据落 `fixes/a-target/`。
- **PQS-04B · 模型发现与导入语义。** 依赖 04A，实施「成功回包和持久化脱敏」「官方元数据与导入语义」，落 `fixes/b-models/`。
- **PQS-04C · 预设目录与集成验收。** 依赖 04B，核对 51 处明确不同的源默认模型、DeepSeek 路径、OAuth 分类及 v4.0.47 增量。保留不同默认模型的独立变体。实施者运行定向离线目录验证，证据落 `fixes/c-catalog/`。锁定整合指纹后由独立 QA 统一执行全量与真实浏览器回归。

目录切片可复用 `/tmp/opencode/pcc-provider-pqs-01/generate-catalog.mjs` 的生成逻辑。原脚本的输出路径直接指向集成工作区和首次验收证据，先复制到切片证据目录并改用临时输出，对照 `catalog-report.json` 的 `records` 检查差异后再落工作区。离线固定期望仍须独立于修改后的生产数据生成。
