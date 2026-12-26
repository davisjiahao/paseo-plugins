# ADR-0001：零运行时薄契约解耦与公开仓零内网 SPI 边界

- **状态**：已采纳（Accepted）
- **适用范围**：`paseo-plugins` 公开插件仓库（`contracts/`、`scripts/`、`paseo-yuguang/` 及后续接入的通用消费插件）

## 1. 背景

随着个人助理核心（`paseo-yuguang`）、多仓工作区、会话看板及各类外部/内部业务插件并行演进，仓库早期出现三类耦合风险：

1. **跨插件内部协议渗透**：公开通用插件曾直接引用特定内部业务系统的字段名、默认源文件名或私有目录约定，导致公开仓难以独立发布与长期维护。
2. **重复实现与语义漂移**：凭据脱敏、父会话解析、防符号链接原子信箱等安全基础逻辑在多个插件间复制粘贴，单点修补漏洞后容易遗漏其他插件。
3. **直装无依赖约束**：Paseo 宿主在运行时注入 `@getpaseo/plugin`、`@getpaseo/plugin/server` 与 `zod`，每个插件需保持**零兄弟目录 relative import、零私有共享运行时包、零 `node_modules` 目录直装**能力。

## 2. 方案权衡

### 2.1 共享契约与微工具：零运行时薄契约 + 校验同步 vs 共享 npm Workspace 包

| 维度 | 方案 A：零运行时薄契约 + SHA256 同步校验（采纳） | 方案 B：共享运行时 npm workspace 包 |
| :--- | :--- | :--- |
| 插件零 `node_modules` 直装 | 完全保留：每个插件目录完全自包含，可直接挂载到 Paseo 宿主 | 破坏直装：需构建打包或安装 workspace 依赖链接 |
| 跨插件解耦 | 零兄弟目录 relative import，单个插件可独立拆仓或发布 | 引入仓级构建与版本发布耦合 |
| 漂移治理 | 由 `contracts/sync-manifest.json` + `scripts/sync-shared-utils.mjs --check` 强制校验 SHA256 一致性 | 依赖包版本升级与锁文件同步 |
| 复杂度 | 极低：纯 TypeScript 类型/Zod/常量源 + 单文件零依赖微工具 | 需维护构建管线、发包流程与宿主 bundler 适配 |

**决策**：采用**方案 A**。`W/contracts/` 作为权威类型/Zod/常量源与单文件零外部依赖微工具模板；各插件仅持有按 manifest 登记的只读同步副本，CI/本地验证通过 `--check` 杜绝手工修改漂移。

### 2.2 公开仓零内网门禁：彻底去别名 vs 保留兼容别名

- 若在公开仓保留特定内部业务插件的兼容别名或默认源名，既会在公开代码与测试中持续泄漏内部命名，也会把私有业务逻辑固化为公开契约的技术债。
- **决策**：公开仓严守零内网门禁（由 `scripts/check-zero-intranet.mjs` 自动化守门），不保留任何内部业务系统命名别名。内部业务插件在私有仓库内作为标准 SPI 的提供方或消费方接入，仅实现/消费公开版本化契约。

## 3. 受控快照 SPI 与本机 Daemon RPC 边界

1. **受控快照文件 SPI（`snapshot_file`）**：
   - `paseo-yuguang` 仅从自身受控数据目录 `<yuguangDataDir>/source-feeds/<sourceId>.json` 读取在 `optionalSources` 白名单内声明的来源，**绝不接受**用户配置任意磁盘路径。
   - 读写全部走防符号链接（逐段 `lstat` + `O_NOFOLLOW`）、普通文件与体积上限（512 KiB）、`0o700`/`0o600` 权限、TOCTOU 复验与严格 `authDomain` 四元组校验（`hostId`/`userScope`/`assistantId`/`engineId`，可选 `authGeneration` 或基于 `observedAt >= boundAt` 的重绑防旧文件复用屏障）。
2. **内存推送与只读摘要 RPC 边界（`rpc_push` / LocalPluginRpcClient）**：
   - `yuguang.publish-source-snapshot` 仅允许已授权、已绑定且在白名单中的来源推送内存快照，不写盘；撤权、换助手、换引擎或移除来源配置时立即清空内存缓存并广播摘要流。
   - 消费方（如侧栏或主动提醒）通过 `yuguang.get-readonly-summary` / `yuguang.summary-stream` 等受控本机 RPC 只读消费单一投影真值，绝不跨插件直读内部状态文件。
3. **安全跳转边界（`OpenTarget`）**：
   - 所有外部导航目标经 `openTargetSchema` 白名单校验，仅允许受控 `plugin_screen`、`agent_session` 与安全 `https://` / 结构化 `paseo://` 链接，阻断脚本协议、路径穿越与凭据泄露。

## 4. 回退与风险控制

- **向后兼容**：`paseo-yuguang` v1.1 严格维持 `contractVersion = 1` 与 `feedMode = "inline"` 默认行为，新增 `contractMinor: 1`、`duty`、`openTarget`、`snapshot_file` 与 `rpc_push` 均为向后兼容增量，老消费方无需改动即可继续工作。
- **漂移与误用风险**：若某插件私自修改同步副本，执行 `node scripts/sync-shared-utils.mjs --check` 将立即报错阻断；若误引入内部业务词，执行 `node scripts/check-zero-intranet.mjs` 将输出精确 `file:line` 并返回非零退出码。
- **快速回退**：移除 `optionalSources` 中的 `snapshot_file`/`rpc_push` 声明或调用 `yuguang.revoke-authorization` 即可立即关闭外部源读取并清空内存快照，对宿主零持久化副作用。
