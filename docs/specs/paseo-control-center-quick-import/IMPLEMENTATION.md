# 控制中心快速导入实施计划

> 实现者遵循 TDD，按工单顺序实施并保留测试证据。独立 QA 与 CR 在功能交付后执行。

**目标**　交付方案 A 和从常用工具一处预览、批量导入 MCP / Provider 的完整流程。

**架构**　React Native 插件使用宿主主题和既有管理区。查询和提交通过两个受校验的 RPC 处理，来源适配在 daemon 内读取，复用既有配置存储和 Vault。

**规格**　[规格索引](SPEC.md) 和 [独立测试方案](04-test-plan.md)。继续使用 Node、TypeScript、Paseo 插件 SDK 与 Playwright。

## QI-01 方案 A 与 MCP 导入闭环

- [ ] 在 `tests/integration/quick-import.test.ts` 以既有沙箱/注册入口添加 RED 用例。输入至少两种 MCP 来源，断言预览零写入、明确新增及冲突、应用后默认禁用、重复幂等，并保留日志。
- [ ] 以现有 zod/RPC 模式注册 `pcc.import.preview`、`pcc.import.apply`。统一条目对象至少包括稳定 ID、来源、类别、安全显示名、映射结果及状态；RPC 结构供 QI-02 扩展。依照 CONTRACT1–3 实现读取、重验、写入和错误汇总。
- [ ] 按方案 A 更新壳层并接入统一弹窗。沿用四 Tab、深链、诊断、接管和还原操作，在窄窗及深色模式保持一致。处理并发提交、旧回包、取消与再次打开。
- [ ] 跑 [QI-01](tickets/01-shell-mcp.md) 的 typecheck 和定向用例，记录 RED/GREEN 原始结果。

## QI-02 Provider 导入与验证

- [ ] 为 CC Switch SQLite/WAL、Magpie 旧/新格式与既有可映射 CLI 加入 RED 用例。验证来源独立、缺凭据与 Vault、模型/协议识别、冲突和提交失败清理。
- [ ] 实现 Provider 来源和账号写入，复用 QI-01 契约并按 CONTRACT2 的字段判定。兼容的缺凭据条目先保存为禁用，用户可回到 Providers 补配。
- [ ] 扩展既有隔离 E2E 运行器，验证选方案 A、统一预览和提交、CC Switch 与 Magpie 可在 Providers 看见结果、既有入口继续工作。确认原始报告、截图及 host/fixture 边界。
- [ ] 跑 [QI-02](tickets/02-provider-import.md) 的定向验证。独立 QA 执行真实浏览器和插件模块回归，独立 CR 审查 diff 和现有行为兼容性。

## 核验重点

跨来源同名及并发写入、预览后来源变化、WAL 中存在未 checkpoint 数据、缺凭据条目启用、秘密在 RPC/日志中出现。证据路径与失败处理见对应工单及测试方案。
