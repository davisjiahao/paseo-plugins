# 快速导入技术设计

版本 `v0.1`，状态 `Approved`。对应 [01 PRD](01-prd.md) 和 [02 影响分析](02-impact-analysis.md)。独立复审、补证与核验记录见 [规格索引](SPEC.md)。

## CONTRACT1 · 发现、预览与提交

入口自动调用只读的 `pcc.import.preview`。来源由服务端固定目录清单控制，从当前 daemon 的用户配置根中解析，无用户可传文件路径。来源可标记未检测到、读取失败、可预览。条目区分 MCP / Provider、来源、脱敏名、传输或协议及新增、重复、冲突、待补凭据、不支持。客户端按来源及条目选择，可跳过单个来源错误。

`pcc.import.apply` 只接收预览标识和条目 ID。服务端重验源数据和目标状态，执行前发现重大差异时要求重新预览。源内容和原始凭据留在服务端，客户端 token 只作关联。在同一写入边界判重，避免并发覆盖。成功后返回每个所选条目的实际状态与安全错误，结合既有 `providers_changed` / `mcp_changed` 刷新页面。

预览标识由 daemon 插件生成，限定于当前插件进程、当前已授权宿主和该预览的条目集合，保持五分钟，按容量上限淘汰。每个条目的服务端摘要覆盖源 ID、协议/传输、配置字段和凭据内容，不将摘要返给客户端。提交从同一次重读得到摘要与待写结构，选中项变化或消失时该项返回 `stale`，其他未变化项继续；未选项变化不阻塞。Magpie 的 MCP 与 Providers 各自读取与报错。重试时在持久化锁内判定已新增项为 `existing`，并发新增同键异值为 `conflict`。

## CONTRACT2 · 来源及映射

- MCP 仅读取工具用户级配置。Claude Code、Codex、OpenCode、Pi、Antigravity 复用已有路径与解析能力。Magpie 保持支持现有库文件。连接协议仅接受可映射的 stdio、HTTP 和 SSE 配置，网关自引用、需运行登录流程或未知解析语义的项降为提示。应用阶段保留来源的禁用状态，新条目保存为禁用，启用从现有 MCP 管理入口进行。
- Provider 只构建现有账号路由可消费的协议、端点和模型信息。来源包括 Claude Code、Codex、OpenCode、Pi、Paseo、CC Switch 和 Magpie。实际文件、字段和版本兼容以追加的映射证据为准。单个类型未能确定协议、URL 或安全凭据时，显示清晰的补配或跳过原因。传输仅接受可解析的 HTTP(S) URL，包含用户信息的 URL 拒绝持久化。
- 已存在的账号和 MCP 保留原配置。来源之间有同名不同配置时明确标记冲突，使用稳定的来源及条目标识。Provider 的冲突键包含协议和名称，端点相同且名称不同的多个账号可以并存。当前工作流只新增，不包含批量覆盖。

MCP 键为规范化 server ID，Provider 键为协议和规范化 label。首尾去空白及不区分大小写用于比较，显示名保留。批内同键同内容只保存一次，异值全部标冲突。已存在条目的语义比较忽略不相关运行状态，遵循现有持久化配置和凭据引用。源字段不可安全映射时跳过该项。下列是实现及正例夹具的字段基线。

- Claude Code 读 `~/.claude.json` 顶层 `mcpServers`，模型读 `~/.claude/settings.json` 的 `env.ANTHROPIC_BASE_URL`、`ANTHROPIC_MODEL` 和 `ANTHROPIC_API_KEY`。
- Codex 读 `~/.codex/config.toml` 的 `mcp_servers`，模型读 `model_providers[model_provider]` 的 `base_url`、`wire_api` 与顶层 `model`。支持明确的 Chat/Responses 形态、静态可验证的 Header/Key，环境引用单独标缺凭据。
- OpenCode 读 `~/.config/opencode/opencode.json`（显式支持同级 JSONC 时按官方优先级），MCP 兼容 V1 `mcp[name]` 与 V2 `mcp.servers[name]` 的 local/remote。Provider 从已知协议的 `provider[name].npm`、`options.baseURL/apiKey`、`models` 获取。
- Pi 读 `~/.pi/agent/mcp.json` 的 `mcpServers` 及 `models.json` 的 `providers`，按 `baseUrl`、`api`、`apiKey` 和 `models[].id` 映射已知协议。Antigravity 仅 `~/.gemini/config/mcp_config.json` 的 `mcpServers`。Paseo 从 `~/.paseo/config.json` 的 `agents.metadataGeneration.providers` 提取可明确映射的自定义模型端点。
- CC Switch 默认 `~/.cc-switch/cc-switch.db`，只读 SQLite 查询 `providers` 的 `id,app_type,name,settings_config,meta`（`meta` 为老库可选列）。复合键 `(id,app_type)`。`settings_config` 和 `meta` 是 JSON，独立处理坏行。支持 Claude、Codex、Gemini、OpenCode 已明确类型。Claude 用 `env.ANTHROPIC_BASE_URL`、`ANTHROPIC_MODEL` 等、`ANTHROPIC_API_KEY`，协议按 `meta.apiFormat` 或旧 `api_format`。Codex 解析 `settings_config.config` TOML 的活动表和顶层模型，Key 从 `env/auth.OPENAI_API_KEY` 或活动表显式 Key。Gemini 用 `env.GOOGLE_GEMINI_BASE_URL/GEMINI_API_KEY/GEMINI_MODEL`。OpenCode 依同名适配器字段。只读 reader 必须读到已提交 WAL 数据，不得使用 immutable 跳过 WAL 或复制单个主文件来模拟读取。以只读权限和包含 WAL/SHM 的冻结夹具验证无源目录写入；缺失必要 sidecar 导致只读失败时给该来源的错误状态。[SQLite schema](https://github.com/farion1231/cc-switch/blob/64c9fb44/src-tauri/src/database/schema.rs#L55-L87) · [CC Switch 协议映射](https://github.com/farion1231/cc-switch/tree/64c9fb44/src-tauri/src/proxy/providers)
- Magpie 的 MCP 读 `library.json`，Provider 读 `providers.json`，默认 `~/.config/magpie/`。绝对 `XDG_CONFIG_HOME` 优先，在受支持的明确数据根读取。`providers[]` 以 `id` 为源标识，顶层 `chat/responses/anthropic/gemini` 为协议端点，`models` 取明确 ID，支持旧版单 `key` 和新版 `keys[].key`，按 `keyProtocol`、扩展 key 的 `protocol` 保留鉴权约束。多 Key 形成独立账号，稳定区分标签及 ID。Bearer-only Anthropic、自定义鉴权、OAuth 及需要代理特性的记录明确标不支持或待补，避免发送到错误上游。[Magpie 当前结构](https://github.com/yetone/magpie/blob/47f6c68b/internal/provider/provider.go#L38-L123) · [Magpie 旧版结构](https://github.com/yetone/magpie/blob/v0.1.0/internal/provider/provider.go#L20-L78)

CC Switch 首批读取默认 SQLite 库，旧 `config.json` 和覆盖目录超出当前范围。Magpie 首批覆盖默认与 XDG 根，便携 `data/` 超出当前范围。Magpie 的 `off` 保留为禁用，条目 ID 按来源 ID、协议、稳定 Key 标识区分，同一向导的 MCP 与旧入口读取同一已支持格式，旧入口语义保持原样。

CC Switch 的实际入口必须保障 DB、WAL、SHM 与源目录全过程零写入。仅当 SQLite 只读路径能满足上述条件才直接访问；否则使用权限受限的临时目录对 DB 和现有 WAL 制作一致的只读源副本，在副本读取并清理。如果检测到复制期间发生 checkpoint、文件轮转或内容变更，放弃本次来源并反馈重新扫描。缺少 SQLite 能力或无法取得一致 WAL 视图时只失败当前来源。

## CONTRACT3 · 敏感字段与失败恢复

复用 `SecretsVault`、`ConfigStore` 及各模块并发写入入口。可安全迁移的 API Key 仅在服务端写入 Vault，预览只显示是否需要补齐。Provider 缺少可迁移 Key 时可保存为禁用项，使用既有 `secretRef` 命名，首次填入有效 Key 之前禁止启用或加入路由。MCP 的未解析凭据引用保留为待补配，禁止误启动。现有 OAuth 账户和授权文件无调整。一个条目失败时，后续可安全执行的条目继续处理，失败需清理该条目新增的孤立引用，汇总精确反馈。

同类新增使用既有模块的 store 事务/锁，和手动保存、旧 Magpie 应用共用判重和提交的线性化边界。每次尝试用其独有的 Vault 引用，提交失败仅删除本次未被持久配置引用的新值。秘密环境变量和身份 Header 使用既有 Vault 引用，拒绝带认证信息的 URL userinfo/query 与可识别的内联命令参数密钥，不在预览、列表或错误输出传出 env/header/args 原文。未解析凭据不得自动启用或发送网络请求。以可受控进程/端点替身验证不发生调用。

## CONTRACT4 · 页面契约与回退

沿用 Paseo `theme.colors`、`layout.compact`、React Native Primitives 和现有 shell testID。顶部主按钮、四 Tab、收敛后的诊断状态、工具接管区使用同一信息层级。关闭或重开弹窗、切换来源后旧回包不更新当前展示。确认期间避免重复提交，失败后保留选择。上线沿用正常插件版本流程，回退无需改写第三方配置或已存在的控制中心数据。
