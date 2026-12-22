# PQS-05 关闭增量审查的残留问题与浏览器验收

依赖 PQS-04A/B/C。改前候选以 `/tmp/opencode/pcc-provider-final/final-candidate-sha256.json` 锁定，整合基线 `8b8f3747`。对应原规格的凭据、路由、导入与可用性要求。单写者在原隔离工作区修复。目录离线证据在此次改动前已经通过。

## 05A Provider 凭据与请求边界

- **短 Key 编码及普通字段。** `server/modules/providers/helpers/model-discovery.ts:139–156`、`server/core/redactor.ts:114–119`、`shared/rpc.ts:390` 及 `server/modules/imports/{provider-readers,service}.ts` 的候选归一/预览/持久化边界。确保 RPC 接收的合成凭据及受支持的编码不会出现在发现、导入预览、账号视图和普通配置。导入名称或地址含凭据时安全处理，无凭据的同类输入继续正常使用。
- **环回免 Key 引用退役。** `server/modules/providers/rpc.ts:287–310,361,410–418`。从普通未版本化或版本化引用切为合法环回免 Key，成功提交后回收实际退役的 Vault Key。失败继续保有旧绑定。相关合成用例覆盖成功、失败和读取一致性。
- **存量目标保护。** `server/modules/providers/rpc.ts:75–86`、`router/gateway.ts:413–459`、`oauth/service.ts:189`。旧数据内不符合约定的目标不得用于探测或网关转发，账号读取允许定位并修正配置，普通视图不得回传凭据信息。已有合法目标的协议、根和老账号默认值保持兼容。
- **Gemini 流式请求。** `server/modules/providers/helpers/upstream-request.ts:71–94` 与 `router/gateway.ts:413–459`。基于 pathname 构建实际动作，流式选项 `alt=sse` 在 query，分别校验 legacy 与 base-relative。请求自带的协议选项和用户提供的目标 URL 校验分别处理。

用相应 provider 导入、网关、发现与现有 04A 的定向测试证明 RED/GREEN，运行 `npm run typecheck`，证据落 `/tmp/opencode/pcc-provider-final/closure/a-boundaries/`。仅使用本地合成夹具。

## 05B 目标草稿和导入键盘验收

依赖 05A。`client/tabs/providers/ProvidersTab.tsx:251–265,362–393` 经预设切换改变有效目标时清除未应用的手填模型草稿，保留同目标有效操作。实际回归未应用草稿的 32,000 与新目标同 ID 发现结果 128,000，保存读回须保留新目标值。`tests/e2e/pcc.e2e.mjs:1879–1886` 与 `client/shell/ControlCenterScreen.tsx:359–398` 定向辨别视口切换与键盘激活的时序，优先等到当前视口对应的唯一按钮就绪、持有焦点再按键。保留键盘、焦点恢复、四组合和真实预览断言。若稳定布局后仍可复现界面问题，再对实际按钮挂载做最小修复。不得用固定延时或鼠标点击绕过原断言。定向实测、改前后证据与快照落 `/tmp/opencode/pcc-provider-final/closure/b-ui/`。

## 关闭条件

锁定改后指纹。由独立 QA 补主入口 `node tests/e2e/pcc.e2e.mjs --isolated`、受影响的 Provider 浏览器用例与必要的回归，主题实拍沿用隔离配置和已有入口，公网入口不可用时使用已验证等价的本地宿主构建。保留输入、控制台、页面错误和关闭清理结果。原报告中的 `.codex/config.toml` 差异仅取时间和指纹用于归因，检查沙箱隔离路径，不读取或恢复真实宿主配置。本轮整合 QA 与增量复审的阻塞项全部关闭后才可更新 T08。

[规格](../SPEC.md) · [增量标准审查](/tmp/opencode/pcc-provider-final/recheck/review/standards.md) · [增量规格审查](/tmp/opencode/pcc-provider-final/recheck/review/spec.md) · [规格探针](/tmp/opencode/pcc-provider-final/recheck/review/spec-synthetic.tap) · [浏览器报告](/tmp/opencode/pcc-provider-final/recheck/qa/e2e/e2e-summary.json)

## 05C 最后两处边界

依赖 05A 与 05B，改前固定指纹 `/tmp/opencode/pcc-provider-final/closure/final-source-sha256.json`。逐项证据参见 [定向复核](/tmp/opencode/pcc-provider-final/closure/review/closure.md)。本切片覆盖报告第 1、2、5 项，对应两个实现位置。

- `server/core/redactor.ts:94–101` 覆盖 RPC 允许的单字符 Key 的有填充、无填充 Base64 与 Base64URL 形式。用正式定向测试覆盖模型发现、保存、账号列表和普通配置、导入预览及 apply。无匹配的模型和预览条目继续保留。不收紧现有 RPC 的 Key 最短长度。
- `server/modules/providers/rpc.ts:313–445` 和 `server/core/secrets-vault.ts:253–259,305–317` 保证免 Key 切换成功对应 Vault 已持久化退役旧引用。Vault 删除失败明确返回失败并保留可重试的原绑定，瞬态故障解除后正常重试可完成。现有及版本化引用均覆盖，ConfigStore 写失败与共享引用保护仍有效。避免扩大到无关账号操作。用隔离文件系统故障注入验证磁盘与热状态，无真实配置写入。

复用复核报告中的本地合成断言及项目测试入口，运行定向 RED/GREEN、`npm run typecheck`，保存切片 diff、改后指纹与不超过 4KB 的快照至 `/tmp/opencode/pcc-provider-final/closure/c-edge/`。独立核证限于这两处及受影响的全量和导入回归。05QA 的实拍仍对应同一前端字节版本。

## 05D Vault 补偿与可持久化重试

依赖 05C，改前候选 `/tmp/opencode/pcc-provider-final/closure/release-candidate-sha256.json`。只收口 [05C 核证](/tmp/opencode/pcc-provider-final/closure/c-edge/review/closure.md) 第 2 项的两个反例。

- `server/modules/providers/rpc.ts:123–142,465–502` 与 `server/core/secrets-vault.ts:103–128,242–268`。补偿必须复用 Vault 的权限与完整性校验，再确认旧引用有效。可解析 JSON 中缺少 `kind`、`updatedAt` 或无效顶层数据时保留故障状态，禁恢复无效旧绑定。移除重复的局部 JSON 校验。
- `server/modules/providers/rpc.ts:313–354,465–502` 与内部账号存储（如有必要）。在切免 Key 时把待退役引用和安全账号状态一起持久化，直到 Vault 确认退役或其仍被别的有效账号持有。删除失败并且 ConfigStore 补偿也失败时，普通重试和重启后重试都能找回待处理引用。退役及收口失败有明确错误，暂态免 Key 模式禁止发旧 Key，成功状态要求待处理引用已按共享规则处理。合法旧账号、单点提交失败、正常共用引用与原 RPC 契约一起验证。

先复用两个失败断言，再补正式的重启重试与无效记录回归。定向验证和 typecheck 的原始产物、改后指纹和不超过 4KB 的快照落 `/tmp/opencode/pcc-provider-final/closure/d-vault/`。只使用隔离合成数据，保持已通过的前端与目录验收范围。

## 05E 以磁盘记录作为恢复依据

依赖 05D，基线 `/tmp/opencode/pcc-provider-final/closure/d-vault/candidate-sha256.json`。`server/core/secrets-vault.ts:241–263` 的 `verifyRefExistsOnDisk` 必须用读取到且通过完整校验的活跃 Vault 文件判断旧引用。文件缺失或无法读取时拒绝恢复旧绑定，保留此前持久化的待退役引用。初始化时允许空 Vault 的既有行为与正常单点故障补偿继续适用。最小范围为该证明方法与对应正式回归。

复用 [独立失败断言](/tmp/opencode/pcc-provider-final/closure/d-vault/review/missing-vault-assertion.tap)，验证主文件缺失、缓存含旧记录时仍保留待退役状态，且同语义的损坏记录、普通瞬态失败和重启重试用例通过。隔离执行定向 RED/GREEN、typecheck，写 `/tmp/opencode/pcc-provider-final/closure/e-proof/`，锁修订后的源码并定向核证。完整 Chrome 验收记录已经覆盖正常流程，此补丁的故障分支以隔离故障注入作为补测入口。
