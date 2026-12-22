# Provider 快速配置实施规格

可实施。源码基线 `8b8f3747`。用户在 2026-12-02 确认同页快配及逐模型信息，随后将覆盖范围扩大到 CC Switch `v4.0.46` 常用项。以固定候选目录与例外记录验收。[目录基线](catalog-baseline.md)

- [01 产品需求](01-prd.md) · `AC-PQS-01`–`05` · `204bf865`
- [02 影响分析](02-impact-analysis.md) · `IMP-PQS-01`–`05` · `804de91d`
- [03 技术设计](03-tech-spec.md) · `CONTRACT-PQS-01`–`04` · `9e73f5ba`
- [04 独立测试设计](04-test-plan.md) · `TC-PQS-01`–`08` · `274bd8c7`
- [目录](catalog-baseline.md) · `07db29d6`

Gate 1、2、4 独立复审结论绑定以上指纹。Gate 3 的最后一项要求已由主控在 03 增补 OpenCode 与 CC Switch OpenCode 的显式能力映射，并对照 OpenCode `v1.14.27` schema 核验。04 最末的锁定用例优先于前面的草稿描述。设计评审、来源取证和运行验收各自留证据。[独立复审收口](/tmp/opencode/pcc-provider-gate-review/closure.md)

用户从一张表单搜索供应商并配置实际 API 目标，可拉取或手填模型。账号按实际模型 ID 保存已知的输入、输出、上下文与明确能力，支持重开、重载和统一导入。原有账号和路由在缺省新增字段时继续使用原路径与鉴权。具备能映射的官方、第三方、聚合、云与本地变体可直接创建。账号登录、云签名和缺少参数的变体以各自入口或原因呈现。

工单为 [PQS-01 供应商预设与保存](tickets/01-presets.md)、[PQS-02 模型获取与保存](tickets/02-discovery.md)、[PQS-03 导入模型信息](tickets/03-import.md)。三票使用独立开发工作区，后续单独做浏览器验收和代码审查。

## 实施与验收结果

已完成实施与独立验收。集成工作区为 `feat/pcc-provider-quick-setup`，基线 `8b8f3747`。最终 31 个文件与验收清单逐项匹配。实现与复核按 [PQS-04](tickets/04-acceptance-fixes.md) 和 [PQS-05](tickets/05-final-acceptance-fixes.md) 关闭阻塞项。候选保留在本地工作区。 [最终指纹](/tmp/opencode/pcc-provider-final/closure/e-proof/final-sha256.json) · [独立复核](/tmp/opencode/pcc-provider-final/closure/e-proof/review/closure.md)

预设目录采用 [CC Switch v4.0.47 覆盖口径](catalog-baseline.md)。132 个供应商组提供 596 个可快配变体。54 个受限条目显示可用入口或具体限制。用户可在同一表单选择预设、调整端点、拉取或手填模型，并在统一导入预览中查看来源明确的逐模型信息。

- PQS-05D 的类型检查、117 项全量测试和完整隔离 Chrome 主入口通过。主入口实测键盘打开、四组合布局、Magpie 导入及读回、既有设置与 MCP 流程、15 个界面及 DOM、WebSocket、HTTP、磁盘凭据审计。所有隔离资源清理与宿主配置指纹校验通过。 [完整 QA](/tmp/opencode/pcc-provider-final/closure/d-vault/qa/snapshot.md)
- 最终 PQS-05E 相对 PQS-05D 仅变更 Vault 故障补偿的磁盘证明方法与对应测试。最终版本通过类型检查和 61 项相关定向测试。独立复核在 05D 复现缺文件反例，在 05E 验证修复，并复跑补偿与重启重试。全量测试和完整 Chrome 证据归属 PQS-05D。 [末次补丁验证](/tmp/opencode/pcc-provider-final/closure/e-proof/snapshot.md) · [独立复核](/tmp/opencode/pcc-provider-final/closure/e-proof/review/closure.md)
- Provider 专项 Chrome 和四种主题及视口实拍可用于最终前端，已核对前端、共享契约和 E2E 源码指纹。测试使用隔离宿主与受控合成上游。实际公网厂商 API、OAuth 实登及原生日常桌面实例未测。 [专项与主题验收](/tmp/opencode/pcc-provider-final/closure/qa/snapshot.md)
