# Provider 快速配置技术设计

版本 `v0.1`，状态 `Draft`。对应 [PRD v0.2](01-prd.md) 和 [影响分析 v0.1](02-impact-analysis.md)。待独立评审、最终目录清单与独立测试方案。

## CONTRACT-PQS-01 · 预设目录与表单

将 CC Switch `v4.0.46` 的公开配置事实归一为可版本化的目录，按稳定供应商 ID 分组。每种地区、套餐或协议变体记录可编辑的默认名称、模型 ID、基础地址、协议、鉴权方式及源码依据。去重以供应商、可用端点、协议和鉴权含义为准。Pin 固定版本随插件发布，日常打开表单无需访问外部目录。目录上线前按参考清单逐项核对，并给协议或凭据边界受限的供应商明确入口和缺口说明。

新增页沿用现有纯 React Native 表单和主题。从一个供应商控件搜索中文名、英文名、别名和 URL。选择单一变体即预填字段，多变体按地区、套餐或协议下钻。自定义打开现有协议选择。切换填充值时保留或提示当前草稿，凭据仍绑定原配置。自动预填时不连网。应用模型目录结果时先检查发起请求时的协议、地址和表单版本。关闭、退出编辑或更改目标后弃用旧结果。手填路径独立可用。

## CONTRACT-PQS-02 · 只读模型发现

新增 `pcc.providers.discover_models` 管理 RPC，复用 Providers 的宿主授权和账号访问范围。输入为协议、Base URL、可选 API 路径约定、账号 ID 和临时 API Key。返回 `{ ok: true, models, truncated }` 或脱敏错误 `{ ok: false, code, message }`。错误码区分 `INVALID_TARGET`、`API_KEY_REQUIRED`、`UNSUPPORTED`、`UPSTREAM_AUTH`、`UPSTREAM_TIMEOUT`、`UPSTREAM_UNAVAILABLE`、`INVALID_RESPONSE`，空模型数组可正常返回。

发现及保存新增可选 `pathMode: "legacy" | "base-relative"` 和 `credentialMode: "protocol-default" | "bearer" | "loopback-none"`。旧账号缺省为 `legacy` 与 `protocol-default`。编辑既有账号时，省略模式继承当前值，明确传入则更新并纳入凭据绑定与结果失效。`bearer` 仅作为 Anthropic API Key 鉴权变体，`loopback-none` 仅接受 `localhost` 和字面环回地址。`base-relative` 适用于四种协议的完整 API 根，发现附加 `/models`，推理附加相对动作，如 `/messages`、`/models/{model}:generateContent`。Claude/Gemini 已给出 `/v1` 或 `/v1beta` 完整根时不再插入版本段。数据不同的模型、计划、地区用各自稳定变体 ID。

`models` 是有序数组，每项有非空 `id: string`，可选 `displayName: string` 和 `contextWindow/maxInputTokens/maxOutputTokens: number`。可选 `capabilities` 仅允 `imageInput/reasoning/toolCalling: boolean` 和 `inputModalities/outputModalities: string[]`，后者从明确支持的 text、image、audio、video、pdf 归一。忽略未知字段，保持短 ID 路径和元数据缺省。

临时凭据仅用于用户确认的本次目标。服务器按同一账号快照验证 scheme、host、有效 port、规范化完整路径、协议、路径约定、鉴权方式和凭据版本后方可读取 Vault。客户端改变端点、协议或 Key 时令旧响应失效，换目标清除输入的 Key。保存路径也拒绝将已有 Vault 凭据复用于新目标，包括旧客户端直接调用。请求不跟随重定向、不返回或记录凭据和上游原始错误体，发现过程无持久化写入。

- OpenAI Chat/Responses 默认以 Bearer 查询 `/v1/models`。已知完整 API 根的变体相对该根拼接 `/models`，如 `/api/v3/models`，相关推理路径使用相同根。完整根约定独立保存在账号上，旧账号省略时按原有版本前缀行为处理。标准 OpenAI 仅返回明确字段。OpenRouter 可采纳其 `context_length`、适用于该上游的 `top_provider.max_completion_tokens` 和明确的模态及用途标记。
- Claude Models 以 `x-api-key` 和官方 `anthropic-version` 查询 `/v1/models`，按 `has_more` 与 `last_id` 翻页。`max_input_tokens` 与 `max_tokens` 分别存为输入和输出上限。Gemini 以 `x-goog-api-key` 查询 `/v1beta/models`，按 `nextPageToken` 同地址翻页，仅纳入支持对应生成方法的条目，模型 ID 去除 `models/` 前缀，输入、输出上限单独保存。只有源明确提供总窗口时才填写该字段。
- 发现读取设总时限、条数与响应大小上界，分页参数只用于同一 URL，不接受上游给出的跳转地址。账号网页登录沿用原入口，仅在兼容端点和鉴权均核实后启用对应目录能力。需签名、未支持认证或不同协议的目录项显示限制。失败后保持手填路径可用。[OpenAI Models](https://developers.openai.com/api/reference/resources/models/methods/list) · [Claude Models](https://platform.claude.com/docs/en/api/models/list) · [Gemini Models](https://aistudio.google.com/api-reference/models) · [OpenRouter Models](https://openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-properties)
- 账号鉴权默认沿用当前协议。对上游预设明确声明以 Bearer 传递 Anthropic 兼容 API 令牌的变体，支持显式选择 Bearer，仍采用 API Key 存储及目标绑定。Ollama、LM Studio 的本机直连变体可显式使用不带凭据的环回端点，发现及推理都不读取 Vault 或发送认证头。若改为非环回端点，须重新配置鉴权。旧账号省略模式时完全使用旧鉴权。 [LM Studio Authentication](https://lmstudio.ai/docs/developer/core/authentication)

## CONTRACT-PQS-03 · 保存与刷新

保留 `models: string[]`，增加可选的 `modelMetadata`，以实际模型 ID 匹配账号内已选模型。已知值可包括供应商显示名、`contextWindow`、`maxInputTokens`、`maxOutputTokens`，以及来源明确声明的图像输入、推理、工具调用和支持的输入输出模态。Token 限制采用正安全整数，缺省能力与 `false` 各自保留。同一目标下，省略 `modelMetadata` 时保留仍在列表中的元数据。显式传入时以该列表作为保存后的完整元数据，空列表会清空。当前表单在局部编辑与再次拉取时保留未改字段。删模型、新目标或新协议都清除不适用的旧元数据。沿用已有账号锁、原子写和 `providers_changed` 事件。管理页重开和进程重载都应读回。现有账号测试、路由及网关模型列表维持既有契约。

## CONTRACT-PQS-04 · 统一导入

沿用已支持的来源格式。OpenCode（含 CC Switch OpenCode）读取 `models` 下明确含义的 `name`、`limit.context/input/output` 与显式能力。CC Switch 已支持的 Claude、Codex、Gemini 配置在当前适配字段只含模型 ID 时仍按旧方式读取。Pi 在 `models[]` 读取 `name`、`contextWindow`、`maxTokens`、`reasoning` 及 `input`。Magpie 的 `contexts[模型 ID]` 优先于 `contexts["*"]`，以用户声明的请求输入预算保存于对应的已识别 ID。老版本或未明确映射的字段保持缺省。统一导入的预览、源重读校验、同批判重及最终写入用同一规范模型数据。空记录与省略字段语义一致。仅元数据不同仍按冲突处理，用户可在现有账号中显式补齐。来源文件保持只读。[Magpie Provider 结构](https://github.com/yetone/magpie/blob/main/internal/provider/provider.go) · [Pi 模型配置](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/model-config.ts)

判据为现有 reader 已接受的源结构和协议。OpenCode 及 CC Switch OpenCode 只从 `models[id]` 对象采集，字符串列表沿用 ID。`name` 到 `displayName`，`limit.context/input/output` 分别到 `contextWindow/maxInputTokens/maxOutputTokens`。能力只采纳布尔 `reasoning` → `reasoning`、布尔 `tool_call` → `toolCalling`、`modalities.input/output` → `inputModalities/outputModalities`。`imageInput` 在源明确给出输入模态列表时由该列表是否含 `image` 决定。`attachment` 不映射为图像能力。Pi `contextWindow/maxTokens` 到窗口和输出，`reasoning/input` 到对应能力。Magpie `contexts` 必须是映射且值为正安全整数，写入 `maxInputTokens`，缺少实际 ID 时保持缺省。确认时重读来源并重验摘要，最终账号比较在既有写队列内完成。[OpenCode v1.14.27 Provider 配置 schema](https://github.com/anomalyco/opencode/blob/v1.14.27/packages/opencode/src/config/provider.ts)

## 失败和回退

失败不丢未提交的账号或模型编辑。已有 ID 模型配置无需迁移。回退前保留受保护的 `config.json` 备份。用真实旧版 ConfigStore 回归加载、写入、重升版本的行为，记录额外字段是否保留。若旧写入移除了新字段，按账号及同端点模型从备份恢复；新路径或鉴权模式的账号以新版本验证为准。发布风险和验证以 [独立影响证据](/tmp/opencode/pcc-provider-contract/snapshot.md) 及后续真实浏览器记录为准。
