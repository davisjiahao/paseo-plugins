# 03: M2 纯 TS 内嵌 HTTP MCP Hub、双模式 AGY 预算保护、按 Endpoint 鉴权与 Magpie 24 MCP 只读导入

**What to build:** 在 T0 底座上基于 `@modelcontextprotocol/sdk` 实现纯 TS 本地 HTTP MCP Hub（`/mcp/:agent`）与 `MCP` Tab：统一托管 stdio / Streamable HTTP / SSE 上游连接池、故障隔离与持久化工具元数据缓存；支持透明聚合与 `Meta-Tool Mode`（`find_tools`+`call_tool`，保护 AGY ~20KB 预算）即时切换；在透明直接 `tools/call` 与元工具 `find_tools`/`call_tool` 上统一实施 `EndpointAuthorizer` 按端点授权与 `configRevision` 淘汰；实现 `~/.config/magpie/library.json` 24 MCP 严格只读预览/跳过/覆盖导入，并将有效配置写入 T0 `ConfigStore` 供 M4 动态读取。

**Blocked by:** 01: T0 共享契约底座

**Status:** ready-for-agent

## 基线与追溯引用
- `01-prd.md` `v1.2 Approved`: `REQ-007..009`, `NFR-02`, `NFR-03`, `NFR-04`, `NFR-05`, `AC-009..012, 017`
- `02-impact-analysis.md` `v1.1 Approved`: `IMP-004`, `RISK-008, 011`, `EVID-PCC-001, 003`
- `03-tech-spec.md` `v1.3 Approved`: `DEC-007`, `CONTRACT-004, 007`, §2.4, §4.2.1(M2→M4 视图), §4.3, §4.5, §8.2
- `04-test-plan.md` `v1.1 Approved`: `TC-PCC-pcc-016(协议层), 017..020`；`DATA-007, 008`；`MOCK-003..005`

## 独占文件与目录边界（严禁修改 T0 `shared/`、`server/core/`、`client/shell/` 及其他模块目录）
- `paseo-control-center/server/modules/mcp/**`（替换 `index.ts` 空壳：`pool.ts`, `cache.ts`, `authorizer.ts`, `meta-tools.ts`, `http-handler.ts`, `magpie-importer.ts`, `rpc.ts`, `index.ts`）
- `paseo-control-center/client/tabs/mcp/**`（替换 `index.tsx` 空壳：`McpTab.tsx`, Magpie 导入预览弹窗、故障重启按钮 `pcc-mcp-restart-btn-<serverId>`、预算徽标 `pcc-mcp-budget-badge`）
- `paseo-control-center/tests/mcp/mcp.test.ts`（及本地 stdio/HTTP/SSE 测试 MCP fixture `tests/mcp/fixtures/**`）

## Acceptance Criteria（TDD：先红后绿，逐行中文注释）
- [ ] `TC-016(协议层)`, `TC-017`..`TC-020` 在 `tests/mcp/mcp.test.ts` 全绿：
  - 三类上游（stdio / Streamable HTTP / SSE）均聚合可调且进程树零外部代理守护进程；
  - `TC-016` 协议层：分别注入 M2 stdio 崩溃与 HTTP 超时，故障前/中/后 M1 健康调用均 100%（15/15），重启 M2 后恢复就绪且调用成功；
  - `TC-017` (`NFR-02`)：24 个就绪上游在已初始化会话串行 30 次 `tools/list`，第 29 项（P95）`<= 100 ms`（与冷启动分离）；
  - `TC-018`：从真实 JSON-RPC 线响应独立算 `Buffer.byteLength(JSON.stringify(res.result.tools), 'utf8')` 并比对 UI 估算；`Meta-Tool Mode` `<= 5` 工具且 `<= 6144 B` 且元工具可精准发现并调用底层工具；透明模式 `16384 B` 临界 `-1/0/+1` 多字节 UTF-8 告警准确；2 个权限不同已注册端点 + 1 个未注册端点（`404`）+ 已有会话切换模式/禁用工具后下一次 `list` 与两种 `call` 即生效且被禁工具上游调用 = `0`；
  - `TC-019`：同 `serverId` 替换/导入覆盖/重启/删除递增 `configRevision`，立刻关闭旧连接、清缓存、丢弃旧 `fetchRevision` 迟到列表并下发 `notifications/tools/list_changed`；
  - `TC-020`：24 项只读导入预览全部分类，取消 0 写入；首次确认后 `pcc.mcp.list` 逐字段全量读回验证净增 21、保留 1、原 ID 覆盖 1、坏项入库 0、`minimax 3425` 标依赖且默认禁用、敏感 env/header 入 `SecretsVault`；重复导入集合与字段一致；源 Magpie 目录权限/清单/SHA-256 100% 不变。

## 验收命令与产物路径
- 验收命令（工作区 `paseo-control-center/`）：`npm run typecheck && node --import tsx --test --test-concurrency=1 tests/mcp/*.test.ts`
- 证据路径：`/tmp/opencode/pcc-m2-verify.log`
