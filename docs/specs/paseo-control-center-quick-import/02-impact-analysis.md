# 快速导入影响分析

版本 `v0.1`，状态 `Approved`。范围见 [01 PRD](01-prd.md)，基线代码 `9beb913d864e62d2b71ded1f98b29e5d3a367a60`。独立复审、补证与核验记录见 [规格索引](SPEC.md)。

## 已核对的影响面

- **IMP1 · 首页与管理区**。`client/shell/ControlCenterScreen.tsx:274–546` 当前依次展示状态、四个 Tab、接管矩阵。方案 A 调整排布，沿用原 Tab、深链、预览接管与还原处理逻辑。`client/tabs/providers/ProvidersTab.tsx` 新增账号编辑状态与导入后的列表刷新仍由现行 Providers 入口承接。
- **IMP2 · 发现与读取**。`server/core/adapters/index.ts:14–30` 注册六个工具适配器，配置路径与解析可复用，接管事务与文件补丁没有导入职责。已有 `server/modules/mcp/magpie-importer.ts:84–439` 支持库文件预览、敏感值引用与批量应用。新入口共用解析/存储能力，保留既有 RPC 和 Magpie 入口。
- **IMP3 · 账号与 Hub**。`server/modules/providers/types.ts:5–39` 已有四种协议、凭据引用、禁用状态及模型列表。`server/modules/providers/rpc.ts:110–177` 是账号列举与编辑入口。新导入登记应复用 store 和 vault，继续按既有字段存储。支持符合既有协议的上游，原路由组、OAuth 会话与源工具文件均无数据迁移。
- **IMP4 · 凭据和副作用**。控制中心是可信 daemon 插件，发现需限制路径和查询范围。禁止将源命令、参数、敏感 URL 参数、数据库原文、密钥及解析器异常原文发到客户端。MCP 首次写入采用禁用态。接管继续用已有的锁、快照与还原流程。
- **IMP5 · CC Switch 与 Magpie**。CC Switch 当前配置库存储于默认 `~/.cc-switch/cc-switch.db`，以只读方式查询明确字段。Magpie Provider 与现有 MCP 库应按实际版本结构分别读取。预览和实施夹具仅使用匿名值。[CC Switch 配置文件说明](https://github.com/farion1231/cc-switch-website/blob/main/public/docs/en/5-faq/5.1-config-files.md) · [Magpie 参考文档](https://github.com/yetone/magpie/blob/main/docs/reference.md)

## 验证与待补证据

本机实际工具数据与凭据无需读取。现有 Magpie MCP、CLI 接管、模型网关、Hub 相关匿名夹具可复用。CC Switch 与 Magpie Provider 的精确字段和默认路径在 [03 技术设计](03-tech-spec.md) 冻结。端到端验证使用隔离配置根和真实浏览器。

本轮只读取证包括 [现有适配器与导入链](/tmp/pcc-ux-dec01-discovery.md) 与 [Provider 上游字段和版本](/tmp/pcc-quick-provider-discovery.md)。CC Switch 以 `64c9fb44`、Magpie 以 `47f6c68b` 与 `v0.1.0` 为证据锚点。运行入口使用 daemon 绑定的应用路径和现有模块环境，测试用沙箱用户配置根。应用自定义根和上游新增协议在来源报告中单列，基础支持范围按 CONTRACT2 的明确目录及协议执行。
