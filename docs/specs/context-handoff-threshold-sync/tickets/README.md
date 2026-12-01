# 实施工单索引：`context-handoff` 阈值双向同步（`CHTS`）

> 本目录存放通过 Gate 1–4 审批后的垂直切片实施工单。每张工单控制在一轮独立子 Agent（`~100K` 上下文）内可完成并独立验收。

## 关联批准基线

| 文档 | 版本 | 状态 | 说明 |
| --- | --- | --- | --- |
| [01 PRD](../01-prd.md) | `v1.3` | `Approved` | 业务需求、`AC-1..8` |
| [02 影响分析](../02-impact-analysis.md) | `v1.1` | `Approved` | `IMP-CHTS-01..10`、`RISK-CHTS-01..06` |
| [03 技术方案](../03-tech-spec.md) | `v1.3` | `Approved` | `CONTRACT-CHTS-01..05`、`DEC-01..05` |
| [04 测试计划](../04-test-plan.md) | `v1.2` | `Approved` | `TC-CHTS-01..28` |

## 工单列表与依赖 DAG

```mermaid
flowchart LR
    T01["T01: 后端 RPC、原子回写与同步脚本 ([rd])"] --> T02["T02: 客户端设置页双向同步 UI ([fe])"]
```

| 工单 | 归属角色 | 前置阻塞 | 覆盖范围 |
| --- | --- | --- | --- |
| [T01-backend-script-rpc.md](T01-backend-script-rpc.md) | `[rd]` | 无 | 同步脚本 `--force-keys`、共享 RPC 定义、服务端原子回写与 `launchctl` 同步、服务端/脚本隔离单测 |
| [T02-client-settings-ui.md](T02-client-settings-ui.md) | `[fe]` | `T01` | 设置页 `useRpc` 接入、非受控输入、竞态/卸载守卫、强校验、按钮解耦、来源/漂移展示与前端单测 |
