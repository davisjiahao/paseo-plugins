# 余光个人助理

余光核心在 [server/core/](server/core/README.md)。把这个目录单独复制到有 Node.js 23.10 或更新版本的机器，就可以管理本地事项、记录备注和检查到期提醒。运行时无需安装 npm 依赖或启动 Paseo。

```bash
node server/core/standalone.ts list
node server/core/standalone.ts report
node server/core/standalone.ts serve
```

最后一个命令在前台持续检查本地到期事项，按 Ctrl+C 退出。关闭进程期间不会弹出提醒，下次检查时处理到期项。

## Paseo 接入

`paseo-yuguang` 是唯一需要加载的余光插件。它提供会话事件、权限、原会话队列和侧栏接口。查询接口保持只读。仅在完成[数据与授权迁移](docs/migration-and-contracts.md#cutover)后，才允许处理已授权的日常会话。请勿与仍启用日常办理的旧版本同时运行。

用户如需一次只读续办，在本人消息的首行单独写 `【余光续办一次】`，下一行写明本地只读目标。执行前会复核身份、未完成事项、冲突、待确认状态与证据。没有授权时不会排队。原会话仍受宿主的工具权限控制。

- **单一身份与一致作用域**：仅从显式绑定或唯一合规的个人助理主会话协议信号（要求显式 `personal-assistant` 归属，拒绝无主或外部所有者信号）解析身份，宿主身份强制以 `paseo.hosts.list().self.serverId` 为可信来源（缺可信接口即 fail-closed 拒绝自证），作用域固定为 `(hostId, userScope, assistantId, engineId, authGeneration)`；无绑定绝不盲猜，绝不接管项目主控、研发工作区、旧 Bot（按 `workspaceDirectory`/元数据识别）或子会话，绝不新建平行 Bot。
- **可替换引擎与正式入口可扩展**：自用默认注册 `hermes-acp`（兼容 `hermes` / `hermes-acp` / `hermes/<model>`），正式入口支持通过宿主可信设置声明兼容引擎（`engines`）与版本化只读可选来源（`optionalSources`，纯结构化声明，不开放任意脚本/路径/外联），并通过 `yuguang.switch-engine` 无缝切换。
- **版本化来源适配与单一事项投影**：内置真实可读宿主来源 `paseo-session-watch`（经锁定 SDK `paseo.hosts.list`、`paseo.agents.list` 完整分页防截断、`paseo.workspaces.list` 与生命周期 Hook 只读采集），支持按请求 ID 独立管理多笔并发审批、跨次读取已办重开计数及卸载/重装/错版/过期/跨授权域交付前复核。
- **多入口共用同一份决策真值与作用域绑定工具**：当前会话查询（`yuguang.query-matters` 与仅挂载到完整校验通过的已绑定个人助理的作用域绑定只读工具 `yuguang_query_matters`）与主动提醒/侧栏只读摘要（`yuguang.get-readonly-summary`、`yuguang.summary-stream` 长连接持续订阅）共享同一条 `projectUnifiedMatters -> deriveReadOnlySummary` 决策链路，不另建第二份待办存储；绑定后 RPC 查询与只读摘要立即可用，已打开会话首次绑定维持 `toolAttachmentStatus: "pending_reopen"`（不改 Paseo 本体方案 A），仅需用户在会话空闲时手动刷新一次当前 Agent（忙碌时待任务结束后再刷新，绝不自动中断或伪造打开事件），挂载生效后的日常聊天、待办新增/变更与查询均无需再次刷新。
- **严格状态区分与撤权隔离**：区分 `ready`、`empty`、`disabled`、`unbound`、`invalid_binding`、`ambiguous`、`host_mismatch`、`not_installed`、`unavailable`、`stale`、`version_mismatch`、`unauthorized`，**未知或降级状态绝不伪装为可信零值**（`trustworthyZero: false`）。撤权或切换助手/引擎立即递增 `authGeneration`、清空缓存、零宿主读取、丢弃在途迟到回包，且冷启动不自动恢复读授权。

## 目录结构

```text
paseo-yuguang/
  paseo-plugin.json                  # 真实 Paseo 插件清单（id: paseo-yuguang, >=0.19.1）
  package.json                       # 独立依赖清单（零公司域名、零兄弟目录依赖）
  tsconfig.json                      # 严格 TypeScript 配置
  index.server.ts                    # Paseo 服务端入口（Settings / Hooks / AgentTool / RPC / Subscription）
  shared/
    identity.ts                      # 身份、作用域键、引擎描述符与公共文本脱敏
    source-contract.ts               # 版本化来源适配契约（v1）与去重/动作轨键
    projection.ts                    # 唯一事项投影与只读摘要消费契约（v1）
    contracts.ts                     # Paseo RPC / Subscription / Settings 契约
  server/
    core/                            # 零宿主依赖、可单独运行的本地核心、提醒、会话办理和迁移命令
    engine-registry.ts               # 可替换引擎适配器与 Hermes ACP 默认实现
    identity-resolver.ts             # Fail-closed 身份解析与准入守卫
    paseo-session-source.ts          # 内置 Paseo 会话只读看护来源（v1）
    source-registry.ts               # 可选来源注册表、版本校验、TTL 与迟到丢弃守卫
    projection-engine.ts             # 单一事项去重/乱序/已办/重开/降级投影决策引擎
    yuguang-service.ts               # 统一只读服务协调器
  docs/
    migration-and-contracts.md       # 中文使用、出处增量、契约、迁移回退与未接线清单
    contracts/
      readonly-summary-v1.sample.json
      optional-source-v1.sample.json
  tests/
    01-identity-engine.test.ts
    02-projection-sources.test.ts
    03-plugin-vertical-slice.test.ts
    04-rd02-lifecycle-auth-isolation.test.ts
    05-rd02-sources-matters-extensibility.test.ts
    06-rd03-b1-auth-races.test.ts
    07-rd03-b2-concurrency-diag-ownership.test.ts
    08-rd03-b3-source-reinstall-approval-idempotency.test.ts
```

## 快速校验与依赖边界

- **Paseo 宿主内加载**：宿主运行时注入 `@getpaseo/plugin`、`@getpaseo/plugin/server` 与 `zod`，因此本插件在 Paseo 宿主内**无需包内 `node_modules`** 即可编译与启动。
- **脱离宿主的本地开发 / 离线 CI 校验**：运行 `npm run typecheck` 与 `npm test` 需先安装 `package.json` 声明的依赖（`zod` 及 `devDependencies` 中的 `@getpaseo/plugin`、`@getpaseo/client`、`typescript`、`@types/node`）；纯断网无依赖目录运行裸 Node / `tsc` 会因缺包而阻塞（属正常依赖边界）。

```bash
cd paseo-yuguang
npm run typecheck
npm test
```

完整使用说明、只读摘要契约、迁移与回退步骤，请阅读 [docs/migration-and-contracts.md](./docs/migration-and-contracts.md)。
