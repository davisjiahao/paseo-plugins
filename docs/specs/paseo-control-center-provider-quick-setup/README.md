# 控制中心 Provider 快速配置

本文档组沿用 [快速导入的本地规格与工单约定](../paseo-control-center-quick-import/README.md)。源码基线为快速导入发布提交 `8b8f3747`。本次变更的用户确认、独立评审和运行证据分别记录在对应文档中。

- [产品需求](01-prd.md) 记录供应商目录范围、交互以及逐模型信息的验收标准。
- [影响分析](02-impact-analysis.md) 记录当前调用链和已知风险。
- [技术设计](03-tech-spec.md) 记录预设、发现、持久化及导入契约。
- [独立测试设计](04-test-plan.md) 记录验收与夹具。
- [CC Switch 预设覆盖基线](catalog-baseline.md) 记录固定上游、筛选和去重口径。
- [实施规格与工单](SPEC.md) 记录封版指纹、实现顺序和验收入口。

目录的版本事实以 [CC Switch v4.0.46](https://github.com/farion1231/cc-switch/releases/tag/v4.0.46) 为准。模型元数据以对应供应商 API 和来源配置版本的字段语义为准。验收区分真实浏览器操作、受控上游 API 和实际外部账号。
