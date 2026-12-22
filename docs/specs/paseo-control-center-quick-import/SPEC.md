# 控制中心快速导入规格索引

状态为可实施。代码基线 `9beb913`。用户已确认方案 A、导入范围与新增 Provider 来源。独立评审和一次增量复审分别见 `/tmp/pcc-quick-design-cr.md`、`/tmp/pcc-quick-design-r2.md`。复审要求的来源范围、SQLite 零源写入边界和待补凭据 MCP 在 03/04 中已逐项补齐；实现必须按对应测试验证。

- [01 PRD](01-prd.md) `v0.2`，方案 A 与七条验收条件。
- [02 影响分析](02-impact-analysis.md) `v0.1`，IMP1–IMP5。
- [03 技术设计](03-tech-spec.md) `v0.1`，CONTRACT1–4。
- [04 测试设计](04-test-plan.md) `v0.1`，TC-QI-01–12。

用户打开控制中心，从统一入口浏览当前主机上的配置来源，选中多项后一次写入控制中心。首先交付方案 A 和 MCP 导入闭环，再将可明确映射的自定义 Provider 纳入同一流程。验收以正常入口和匿名隔离夹具为准。既有接管、还原、OAuth 与 Magpie MCP 入口继续使用原路径。
