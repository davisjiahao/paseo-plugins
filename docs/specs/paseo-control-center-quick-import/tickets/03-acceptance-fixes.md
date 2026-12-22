# QI-03 快速导入验收问题修复

状态 `ready-for-agent`，前置 QI-01、QI-02。范围为 [规格索引](../SPEC.md) 已确认行为。独立评审证据 `/tmp/pcc-quick-code-review/review.md` 与 `/tmp/pcc-quick-import-qa/final/snapshot.md`，统一修复和复验。

## 修复范围

- **CR1 · 敏感字段**。`server/modules/imports/mcp-readers.ts:261–286`、`service.ts:698–714`、`server/modules/mcp/rpc.ts:47–52`。拒绝持久化可识别的认证 query 和内联 argv 密钥。预览、列表、日志与 JSON 均看不到源凭据，保留普通 query/argv 的合法行为。
- **CR2 · 并发与 Vault**。`imports/service.ts:432–461,638–728`、`mcp/rpc.ts:104–141`、`mcp/magpie-importer.ts:326–344,407–428`。新导入与已有保存入口共享锁或同等序列化边界，锁内判重并只新增。凭据引用由尝试独占且失败只回收未持久化值。旧 Magpie 的显式覆盖语义保留。
- **CR3 · 待补 MCP**。`imports/service.ts:698–714`、`mcp/rpc.ts:194–217`、`mcp/pool.ts:715–746`、MCP 配置类型与编辑入口。待补凭据持久化。手动启用与建连前以相同规则解析源凭据引用，无法解析的条目禁止建连。补齐后正常启用，不传出占位文本。
- **CR4 · Provider 纯空白 Key**。`shared/rpc.ts:311`、`providers/rpc.ts:132–136,215,260`、`providers/router/gateway.ts:209–211` 和 `providers/oauth/service.ts:166–180`。统一有效凭据判定，拒绝空白保存、启用和路由使用，覆盖已存在的空白值。
- **CR5 · 单项失败**。`imports/service.ts:631–675,752–761`。单项 MCP Vault 失败清理本项引用，仍可提交其他安全条目并返回准确状态。
- **CR6 · 弹窗提交竞态**。`client/shell/QuickImportModal.tsx:350–399,734–739`。每次打开、扫描、提交的状态更新必须属于当前会话，同步锁防双提交。旧回包可按需要刷新已提交的外部数据，但不得改写新弹窗勾选、结果或加载状态。
- **QA1 · 窄屏关闭与桌面可读性**。修复 `QuickImportModal.tsx` 窄窗 `Escape` 后抽屉未关闭，且宽窗内容面板透出背景文字。保留原生关闭回调，在 Web 上使用宿主支持的关闭方式并正确管理焦点。桌面、窄窗内容使用宿主主题中的不透明表面。
- **QA2 · 测试主题与端口隔离**。`tests/e2e/pcc.e2e.mjs:1813` 附近应切换 Paseo 实际主题并先断言当前主题，再执行四组合截图。`tests/core/core.test.ts` 的 `TC-PCC-pcc-008` 同时核对默认端口契约和模拟冲突，使用隔离动态端口实现冲突测试，禁止停用宿主插件。

## 验收与留证

- 用匿名夹具和可控屏障添加 RED，用例覆盖三入口写入交错、失败时 Vault 保真、单项失败后的剩余提交、占位符未解析的启动拒绝，以及过期提交回包。
- 执行 `cd paseo-control-center && npm run typecheck` 和 `node --import tsx --test tests/integration/quick-import.test.ts tests/mcp/*.test.ts tests/providers/gateway.test.ts`。记录退出码、原始日志和不超过 4KB 的快照到 `/tmp/pcc-qi-03/`。
- 一次性提交独立增量 CR 和隔离 Chrome QA 回归。使用既有 E2E、匿名配置、同尺寸真实截图对比。严禁触碰宿主配置、其他插件、发布和部署。

## Chrome 回归后续

独立回归记录 `/tmp/pcc-quick-import-qa/regression/snapshot.md`。返回入口焦点、稳定显示时内容是否可读、窄窗正文与确认操作是否可及，属于同一 QA1 的未关闭断言。以隔离 Chrome 观测实际弹窗节点、祖先透明度、动画完成及可交互状态、抽屉头/正文/确认按钮几何和焦点所有权，修复根因并为实拍等到明确稳定状态。不要以固定等待时间替代条件。复用一次完整脚本执行实施者自证，记录四种主题与视口、批量导入、旧入口及同尺寸实拍到 `/tmp/pcc-qi-03/browser-repair/`。

## 增量复审剩余项

独立复审 `/tmp/pcc-quick-code-review/incremental-review.md`。CR1 补齐内联凭据检测中的 shell 命令体和已知认证 query，验证正常参数继续保留。CR3 在 Vault 值和源引用之间保留类型边界，补配校验非空但保留字节，验证含字面占位符及首尾空白的合成 Key。CR2 原 P1 关闭，新增 P2 为锁持有期包含启动后的远端握手。若能在不改变导入和旧入口语义的情况下将网络刷新移到提交锁外，验证修订号防旧结果和无关服务互不阻塞。以匿名隔离夹具、定向运行和原始日志验证，两项 P1 验收前不可标已交付。
