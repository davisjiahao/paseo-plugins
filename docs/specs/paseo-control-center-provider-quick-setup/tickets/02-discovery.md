# PQS-02 模型拉取、手填与逐模型保存

状态 `ready-for-agent`。后端阶段依赖 PQS-01 的共享契约、上游请求与存储模式；UI 接入依赖 PQS-01 供应商表单。后端阶段可用已核对的 PQS-01 后端文件快照在单独 worktree 开始，只写服务端、共享契约和自身测试。集成前先验证复制时的后端基线指纹，前端交接后再统一回归。对应 [规格](../SPEC.md) AC-PQS-02/03/05、IMP-PQS-01/02/03/05、CONTRACT-PQS-02/03、TC-PQS-02/03/04/05/06/07。

- [ ] `shared/rpc.ts:271–339`、`server/modules/providers/types.ts:17–34`、`rpc.ts:24–101,124–178`、`oauth/service.ts:131–166` 及必要的注册路径接通只读发现和可选逐模型元数据。复用 PQS-01 目标与认证逻辑。协议分页、超时/限量、凭据绑定、拒绝跳转、上游错误脱敏和旧协议均先做 RED。
- [ ] 在 Providers 新增及编辑入口完成手动拉取、模型勾选与手填元数据。应用结果仅限当前表单、认证和目标。保存、事件刷新、重开和进程重载均可读回。不改网关外部模型列表或路由别名的数据契约。
- [ ] 验收 `npm run typecheck && node --import tsx --test tests/providers/model-discovery.test.ts tests/providers/gateway.test.ts`。覆盖四协议、兼容代理、旧调用方、重新发现、手填回路、错误与迟到回包。用 `node tests/e2e/pcc.e2e.mjs --isolated` 覆盖主交互。证据 `/tmp/opencode/pcc-provider-pqs-02/`。

沿用独立开发工作区，证据含原始输出、主要代码定位及不超过 4KB 的快照。无发布授权。
