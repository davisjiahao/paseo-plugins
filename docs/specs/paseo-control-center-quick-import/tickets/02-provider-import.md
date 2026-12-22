# QI-02 在统一向导导入 Provider 配置

状态 `ready-for-agent`，前置工单 QI-01。引用 [规格索引](../SPEC.md) AC3/4/5/7、IMP2/3/4/5、CONTRACT1/2/3、TC-QI-04/05/06/07/08/09。

将 Claude Code、Codex、OpenCode、Pi、Paseo、CC Switch 和 Magpie 中可映射的自定义模型上游加入同一次导入流程。用户可同时选择多个来源及两类资产，结果在 Providers 中可见。支持原协议、安全端点和明确模型映射，以及通过 Vault 安全导入的 API key 和待补凭据的禁用态。

## 变更范围与步骤

- 延伸 QI-01 的 `server/modules/imports/` 读取逻辑，CC Switch SQLite 用只读字段查询，Magpie 按已核实的独立来源读配置。凭据引用保留在服务端，使用现有各模块写入序列和锁。
- 复用 `server/modules/providers/types.ts:5–45` 与 `server/modules/providers/rpc.ts:110–177` 的账号类型、编辑和存储。必要时共用账号写入逻辑，保持所有原 RPC 参数和行为。`client/shell/` 的向导支持 Provider 分类，`client/tabs/providers/ProvidersTab.tsx` 提供待补凭据回路。
- 先补失败测试覆盖 CC Switch、Magpie 各自格式、每个 CLI 映射、多个账号、缺凭据、安全拒绝、部分失败和新旧数据兼容，再跑验证。
- 在 `paseo-control-center/tests/e2e/pcc.e2e.mjs` 的隔离被测入口补方案 A 与混合批量导入，复用既有宿主、Playwright、夹具和防泄露审计，不引入生产 mock 配置。

## 验收与产物

- `cd paseo-control-center && npm run typecheck`
- `cd paseo-control-center && node --import tsx --test tests/integration/quick-import.test.ts tests/providers/gateway.test.ts`
- `cd paseo-control-center && node tests/e2e/pcc.e2e.mjs --isolated` 由 QA 独立运行，覆盖方案 A 的宽窄、深浅与多工具导入，报告及截图在 `/tmp/pcc-quick-import-qa/`。
- 改动保留在当前工作区。记录原始命令结果、退出码和子任务快照于 `/tmp/pcc-qi-02/`。
