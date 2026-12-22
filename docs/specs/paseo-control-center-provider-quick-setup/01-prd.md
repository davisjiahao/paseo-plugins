# Provider 快速配置与模型信息

版本 `v0.2`，状态 `InReview`，日期 `2026-12-02`。用户已确认快配样例和模型信息范围，随后将预设覆盖扩大到 CC Switch 最新稳定版的常用供应商。独立评审与版本化覆盖清单待补。基线为 [控制中心快速导入 PRD v0.2](../paseo-control-center-quick-import/01-prd.md) 及对应实现。

## 使用场景

从 Providers 新增账号时，可选择常用供应商预设并立即看到基础配置。技术用户仍可输入自己的服务地址和 Model ID。用户可以主动拉取模型列表并选择要保存的模型。通过统一导入迁移模型配置时，也应保留来源明确提供的模型信息。

现有控制中心已支持手填协议、Base URL 和模型 ID，账号的模型列表存储为 `string[]`。CC Switch 的预设会提供默认配置供用户补充。新界面复用控制中心现有表单，在同一页选择预设、填写和保存。[CC Switch 新增 Provider 说明](https://github.com/farion1231/cc-switch/blob/main/docs/user-manual/en/2-providers/2.1-add.md)

```mermaid
flowchart LR
  A[新增 Provider] --> B[选择预设或自定义]
  B --> C[填写或编辑 URL 和凭据]
  C --> D[拉取并选择模型或手填 Model ID]
  D --> E[确认并保存]
  I[统一导入已选配置] --> E
  E --> F[重新打开后可查看保存的模型信息]
```

## 验收条件

- **AC-PQS-01**　从 Providers 的现有新增入口可按名称、别名或地址搜索 [CC Switch v4.0.46 覆盖基线](catalog-baseline.md) 中有明确配置资料的供应商。覆盖模型厂商、兼容 API 桥接、第三方聚合及可直接使用 API Key 的云端点。对同厂商提供协议、地区或套餐选择，保留有实际配置差异的变体。选中后预填协议、Base URL 及已确认的 Model ID，所有值均可编辑。选择预设本身不会发起上游请求，用户也可直接选自定义。
- **AC-PQS-02**　主动拉取后按 Model ID 选择模型。返回成功时显示来源提供的名称和适用的 Token 限制；失败时显示可操作的错误并保留现有输入，用户可重试或直接手填。关闭、切换端点或开始新请求后，迟到的旧结果不可覆盖当前表单。
- **AC-PQS-03**　按账号和 Model ID 保存已知的上下文窗口、最大输入、最大输出及明确可映射的能力。来源只提供某部分时，其余字段显示「未提供」并可手动补全。输入限制与总上下文窗口分别保留，刷新和重新打开表单后可核对。仅含 Model ID 的既有账号、路由与调用仍可使用。
- **AC-PQS-04**　统一导入保留 CC Switch、Magpie 等现有来源中能验证其语义的逐模型元数据。导入预览、重复提交和已存在配置沿用基线约定。输入凭据通过既有安全路径使用，回包、显示和诊断信息不可出现凭据明文。
- **AC-PQS-05**　真实浏览器覆盖宽窄视口、键盘操作、预设填写、拉取模型、失败后手填、保存重开和导入后查看。上游列表响应可用隔离夹具验证，证据注明实际交互覆盖和替身边界。

## 字段口径

- 上下文窗口指来源明确标识为总上下文容量的 Token 数。
- 最大输入与最大输出分别表示可接收与可生成的 Token 上限。供应商只返回输入与输出上限时分别保存。来源缺失的值允许用户补充。实际字段映射与消费端由后续影响分析确认。[Claude 模型列表](https://platform.claude.com/docs/en/api/models/list) · [Gemini 模型字段](https://aistudio.google.com/api-reference/models) · [OpenRouter 模型列表](https://openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-properties)

## 范围依据

- 用户同意 [宽屏 @2x](/tmp/opencode/pcc-provider-quick-setup/compare-wide@2x.png) 和 [窄屏 @2x](/tmp/opencode/pcc-provider-quick-setup/compare-narrow@2x.png) 的同页方案。宽屏使用现状实拍，窄屏现状按代码还原。右侧为拟议界面，示例供应商和模型数值用于展示交互。实际供应商覆盖以版本化清单为准。
- 预设基线来自 [CC Switch 最新稳定发布](https://github.com/farion1231/cc-switch/releases/latest) 的固定版本目录。已存在的官方登录从既有 OAuth 入口使用。目录中需要单独的签名、账号绑定或协议能力的条目逐项记录差异及待补能力。
- 用户授权先将已验收的快速导入改版推送到 `origin/main`，再重载本机插件，随后实现本需求。当前授权的发布范围为旧版快速导入。

[现有表单证据](/tmp/opencode/pcc-provider-quick-setup/snapshot.md) · [现有模型链路取证](/tmp/opencode/pcc-provider-contract/snapshot.md)
