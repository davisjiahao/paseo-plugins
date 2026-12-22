# 02: M1 Providers、纯 TS Canonical IR (4+4) LLM 网关、Failover 与三厂商 OAuth 多账号

**What to build:** 在 T0 底座上实现纯 TS 内嵌 LLM Gateway 与 `Providers` Tab：支持 OpenAI Chat Completions、OpenAI Responses API、Anthropic Messages、Gemini GenerateContent 四种入站线协议经 Canonical IR（`4+4`）零全流缓冲双向流式/非流式转换、路由组互斥错误分类与冷却 Failover、全协议 API Key/中转多账号池、以及 Codex / Claude / Antigravity 三厂商 OAuth 多账号登录、单飞 CAS 刷新与限流切号。

**Blocked by:** 01: T0 共享契约底座

**Status:** ready-for-agent

## 基线与追溯引用
- `01-prd.md` `v1.2 Approved`: `REQ-004..006`, `NFR-01`, `AC-005..008`
- `02-impact-analysis.md` `v1.1 Approved`: `IMP-003`, `RISK-003..006`, `EVID-PCC-003`（`magpie` IR + `OmniRoute` 边缘 helper 与 OAuth 避坑）
- `03-tech-spec.md` `v1.3 Approved`: `DEC-005, 006`, `CONTRACT-003`, §2.4, §3.2, §4.2.2, §4.5, §5.2, §8.2
- `04-test-plan.md` `v1.1 Approved`: `TC-PCC-pcc-010..015`；`DATA-005, 006`；`MOCK-001, 002`

## 独占文件与目录边界（严禁修改 T0 `shared/`、`server/core/`、`client/shell/` 及其他模块目录）
- `paseo-control-center/server/modules/providers/**`（替换 `index.ts` 空壳：`ir/`, `helpers/`, `router/`, `oauth/`, `rpc.ts`, `index.ts`）
- `paseo-control-center/client/tabs/providers/**`（替换 `index.tsx` 空壳：`ProvidersTab.tsx`, 账号/路由组/OAuth 表单组件，使用 `pcc-account-row-<id>` / `pcc-account-status-<id>` 等稳定标识）
- `paseo-control-center/tests/providers/gateway.test.ts`（及模块专属 Mock 桩 `tests/providers/fixtures/**`）

## Acceptance Criteria（TDD：先红后绿，逐行中文注释）
- [ ] `TC-010`..`TC-015` 在 `tests/providers/gateway.test.ts` 全绿：
  - 9 组有向跨协议 + 4 组同协议透传（非流式 + 半包/合包多字节 UTF-8 SSE 流式、拆分参数 tool_call 重组、usage/错误映射、Thinking 签名 LRU 缓存回填及不支持时安全降级）；
  - `NFR-01`（`TC-011`）：透传与跨协议各自 5 波 × 10 请求并发（50 样本）扣同轮直连 Mock 基线，第 48 项（nearest-rank P95）附加首有效语义事件延迟 `<= 40 ms`；
  - 互斥错误分类（`TC-012`）：首输出前 `503`/`429`/建连失败切号（B=1）；模糊 `504` / 已发送读超时返回 `UPSTREAM_RESULT_UNKNOWN`（B=0）；首个非空文本或 tool 片段后 EOF 发协议内错误帧中止（B=0，不伪造正常结束）；`400` 及 AGY 假性 `429` (`prompt_turned_away`) 透传不冷却；
  - 冷却跳过与可注入时钟到期恢复、并发 `429` 取 `max` 合并、重名路由组拒绝、在途旧请求不复活禁用账号；
  - 4 种线协议 API Key / 自定义 Base URL 双账号独立持久化（仅存 `secretRef`）与禁用不命中；
  - Codex（`prompt=login`、刷新省略 `scope`、回调占口降级粘贴）、Claude、Antigravity（排除 `openid` scope）三厂商各 2 个 OAuth 账号并存、`AccountCommitMutex` + `credentialEpoch` + Singleflight(`${accountId}:${startEpoch}`)，验证延迟释放旧刷新成功与旧 `invalid_grant` 跨禁用/重授权均被忽略且不覆盖新凭据或标误失效。

## 验收命令与产物路径
- 验收命令（工作区 `paseo-control-center/`）：`npm run typecheck && node --import tsx --test --test-concurrency=1 tests/providers/*.test.ts`
- 证据路径：`/tmp/opencode/pcc-m1-verify.log`
