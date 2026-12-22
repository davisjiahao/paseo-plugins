# PQS-03 导入时保留逐模型信息

状态 `ready-for-agent`，实现依赖 PQS-02 的共享模型结构及保存行为。逐模型存储完成并验证后，可在后端隔离工作区开始，集成验收与模型页合流。对应 [规格](../SPEC.md) AC-PQS-03/04/05、IMP-PQS-03/04/05、CONTRACT-PQS-03/04、TC-PQS-03/05/06/08。

- [ ] `server/modules/imports/provider-readers.ts:35–281`、`types.ts:37–56`、`service.ts:513–588,712–720` 保留已明确的模型字段，通过 PQS-02 的同一模型结构写入账号。添加用例覆盖 OpenCode、其 CC Switch 结构、Pi、Magpie 的对应能力及输入/输出区别。
- [ ] 预览确认、漂移摘要、批内判重和最终账号写入使用同一语义表示。测试无字段老格式、空元数据、仅模型元数据不同、重复导入、并发写/预览变更和零源写入。实际从现有向导进入，导入后打开 Providers 查看。
- [ ] 验收 `npm run typecheck && node --import tsx --test tests/integration/quick-import.test.ts tests/providers/model-discovery.test.ts`。联验 `node tests/e2e/pcc.e2e.mjs --isolated`，保存到 `/tmp/opencode/pcc-provider-pqs-03/`。

沿用独立开发工作区，证据含原始输出、主要代码定位及不超过 4KB 的快照。无发布授权。
