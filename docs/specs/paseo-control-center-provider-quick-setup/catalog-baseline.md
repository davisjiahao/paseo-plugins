# CC Switch 预设覆盖基线

参考 CC Switch `v4.0.46`，上游提交 `5d7c941641df46edb66bde2e63a9305fe830a890`。18 个源目录文件提供了 1,697 条客户端模板观察值。供应商归并后有 132 个候选分组。实现与 QA 按实际可用变体计算覆盖，不按原模板数计数。[预设源文件](https://github.com/farion1231/cc-switch/tree/5d7c941641df46edb66bde2e63a9305fe830a890/src/config) · [归并目录](/tmp/opencode/pcc-cc-switch-catalog/catalog.json) · [逐变体明细](/tmp/opencode/pcc-cc-switch-catalog/variants.tsv) · [协议差异](/tmp/opencode/pcc-cc-switch-catalog/exceptions.json)

## 纳入口径

- 用户可以搜索清单中的厂商与常用别名。应优先涵盖 OpenAI、Anthropic、Google Gemini、DeepSeek、OpenRouter、通义千问、Kimi、智谱 GLM、MiniMax、火山方舟、腾讯混元、百度千帆、硅基流动、xAI Grok、Mistral、Groq、Together AI、Fireworks AI、NVIDIA、Vercel AI Gateway、Ollama 和 LM Studio。其余可映射厂商与聚合项也纳入目录。
- 用规范供应商 ID、API 根、协议和鉴权方式核对变体。相同配置在各工具的重复项合并，确实有不同 Base URL、Model ID、账号计划或地区配置的变体保留。预填采用公开、静态、无凭据的默认值，不收录名为预设但需要动态客户端注入的字段。
- 每个来源变体记录为「可快配」「使用已有登录」或「待适配」。可快配须上游公开端点与现有或本票落地的协议、路径、鉴权能配对，默认模型若无明确资料允许为空。其余说明缺口。需要额外云签名或专有登录的条目放在独立组，不计作 API Key 快配。局域或自托管变体保留可编辑地址；现有客户端不能直接处理的鉴权必须显式区分。
- 候选清单逐条经过分类后进入可复跑覆盖断言。断言所有可映射的来源条目能匹配到一个有效预设，合理合并的重复项指向该预设，其余均有原因。验证选用 presets 的预填与路径在确定性的本地服务中可用，实际厂商联网结果另行记录。

源文件可包含宣传链接、Logo、内置脚本和整段客户端配置。实现使用实际需要的配置事实、来源引用与可授权的整理格式；PCC 的表单沿用已确认的本地设计。

## v4.0.47 候选目录

整合候选包含 132 个供应商组、596 个可快配变体与 54 个受限条目。离线固定期望核对 1,706 条来源记录。51 个默认模型差异保留为独立变体。Google Gemini 增加 OpenAI Chat 兼容项，PCC 采用 Google 文档中的 `/v1beta/openai` 根地址，并验证列表及对话动作。XingChenAGI 可通过旧名 TeleAI 搜索。 [CC Switch v4.0.47](https://github.com/farion1231/cc-switch/releases/tag/v4.0.47) · [Gemini OpenAI 兼容文档](https://aistudio.google.com/docs/openai) · [目录差异](/tmp/opencode/pcc-provider-final/fixes/c-catalog/catalog-diff.json)
