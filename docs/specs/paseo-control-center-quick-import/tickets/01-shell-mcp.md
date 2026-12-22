# QI-01 控制中心首页与 MCP 快速导入

状态 `ready-for-agent`。无前置工单。引用 [规格索引](../SPEC.md) AC1–AC6、IMP1/2/4、CONTRACT1/2/4、TC-QI-01/02/03/05/06/08/09/10/11/12。

交付方案 A 和可交互的「导入配置」，自动发现 Claude Code、Codex、OpenCode、Antigravity、Pi 与 Magpie 的 MCP 配置，预览、勾选、提交、反馈、刷新。既有入口继续可用，stdio 等新配置先保存禁用态。应用时重新核验来源与目标，安全处理同名、重复、单源故障及旧回包。

## 变更范围与步骤

- 客户端 `paseo-control-center/client/shell/ControlCenterScreen.tsx:70–546`、`styles.tsx` 及同目录新增导入弹窗，沿用既有 theme、四 Tab、端口告警、接管逻辑与 testID。必要时收敛 `client/tabs/providers/ProvidersTab.tsx:91–170` 的首屏操作排布。
- 服务端 `index.server.ts` / `shared/rpc.ts` 的注册和契约接入，新增 `server/modules/imports/` 读取及批量入口。利用 `server/core/adapters/index.ts:14–30` 的现有路径与各解析器，复用 `server/modules/mcp/magpie-importer.ts:84–439` 的转换、并发及 Vault 写入能力。避免改原接管契约和旧 Magpie RPC。
- 先补匿名夹具的跨源预览、应用判重、禁用态、配置漂移和泄露哨兵失败测试。最小实现后用真实输出确认转绿。保留客户端 ID 与来源/类别扩展点供 QI-02。

## 验收与产物

- `cd paseo-control-center && npm run typecheck`
- `cd paseo-control-center && node --import tsx --test tests/integration/quick-import.test.ts tests/mcp/mcp.test.ts`
- 改动保留在当前工作区。记录原始命令结果、退出码和子任务快照于 `/tmp/pcc-qi-01/`。浏览器整体验收在 QI-02 后独立运行。
