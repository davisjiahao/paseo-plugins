import fs from "node:fs/promises"; // 引入只读读取 ~/.config/magpie/library.json API
import http from "node:http"; // 引入原生 HTTP 客户端执行本地回环连通性自检
import path from "node:path"; // 引入路径拼接工具
import { InitializeResultSchema } from "@modelcontextprotocol/sdk/types.js"; // 使用 MCP SDK 校验 initialize 成功结果的协议结构
import { LOCALHOST_BIND_HOST, MANAGED_TARGET_IDS } from "../../../shared/constants"; // 引入回环主机与 6 受管目标固定顺序
import { isMagpieUrl } from "../../../shared/magpie-detect"; // 引入 T0 冻结共享 Magpie 3425 URL 检测纯函数
import type { ManagedTargetId, TargetInspection } from "../../../shared/types"; // 引入受管目标与探测类型
import type { EffectiveProbeDescriptor } from "../../core/adapters/types"; // 引入目标有效端点与凭据探测描述符（修复 S12）
import type { ModuleContext } from "../../core/module-context"; // 引入 T0 模块上下文
import type {
  HooksConfigSection,
  RetirementBlocker,
  RetirementSelfCheckResult,
  RetirementStatusResult,
  SelfCheckRecord,
} from "./types"; // 引入退场清单与自检记录类型

// 改动原因：实现 MagpieRetirementScanner（03 §4.4 全部 5 条 safeToRetire 判据、绑定有效配置指纹/端口/Token 纪元的自检、动态消费 T0 config.getEnabledMcpUpstreams() 与只读扫描 library.json 未纳管客户端）；业务背景：闭合 DEC-PCC-pcc-009 / RISK-007 / TC-PCC-pcc-024；影响范围：server/modules/hooks/

const MANAGED_MAGPIE_CLIENT_NAMES = new Set([ // 已纳入 Control Center 管理的客户端短名集合（用于从 library.json 剔除后得到 unmanagedMagpieClients）
  "agy",
  "antigravity",
  "codex",
  "claude",
  "claude-code",
  "pi",
  "opencode",
  "paseo",
]);

const MCP_PROBE_REQUEST_ID = "retire-probe"; // 请求与响应共用精确握手 ID
const MCP_PROBE_INITIALIZE_BODY = JSON.stringify({ // 标准 MCP Streamable HTTP 握手探测体（修复 S12：走完整回环鉴权与端点校验并获 2xx 响应）
  jsonrpc: "2.0",
  id: MCP_PROBE_REQUEST_ID, // 绑定本次 initialize 探针响应
  method: "initialize",
  params: {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "pcc-retire-probe", version: "0.1.0" },
  },
});

function closeMcpProbeSession(port: number, endpointPath: string, bearerToken: string, sessionId: string): Promise<void> { // 主动关闭退场自检建立的临时 MCP 会话防句柄残留
  return new Promise((resolve) => {
    const req = http.request( // 向对应 /mcp/:agent 发 DELETE 销毁临时探针会话
      {
        host: LOCALHOST_BIND_HOST,
        port,
        path: endpointPath,
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${bearerToken}`,
          "Mcp-Session-Id": sessionId,
        },
        timeout: 1000,
      },
      (res) => {
        res.resume(); // 排空响应体
        resolve(); // 无论状态码均收敛完成
      },
    );
    req.on("timeout", () => { // 清理超时销毁连接不阻塞自检返回
      req.destroy();
      resolve();
    });
    req.on("error", () => { // 忽略清理阶段连接错误
      resolve();
    });
    req.end(); // 发送请求
  });
}

const MAX_MCP_PROBE_BODY_BYTES = 64 * 1024; // MCP initialize 响应体有界读取上限（64KB，防恶意流打爆内存，修复 S12）
const MCP_PROBE_BODY_TIMEOUT_MS = 1_500; // MCP initialize 响应体/首帧有界等待上限（1.5s，修复 S12）

function isJsonObject(value: unknown): value is Record<string, unknown> { // 仅接受有键值结构的 JSON 对象
  return value !== null && typeof value === "object" && !Array.isArray(value); // 排除 null、数组及原始类型
} // JSON 与 SSE 共用对象类型收窄

function validateMcpJsonRpcInitObject(parsed: unknown): { ok: true } | { ok: false; error: string } { // 校验本次 initialize 的 RPC 信封与必需握手字段
  const items = Array.isArray(parsed) ? parsed : [parsed]; // 兼容单对象与 JSON-RPC 批量数组
  for (const item of items) {
    if (!isJsonObject(item) || item.jsonrpc !== "2.0" || item.id !== MCP_PROBE_REQUEST_ID) continue; // 只核验与本次探针匹配的 JSON-RPC 2.0 响应
    const rec = item; // 使用已通过信封校验的对象
    if (rec.error !== undefined && rec.error !== null) { // 存在 JSON-RPC error 立即判定协议失败
      const errRec = typeof rec.error === "object" ? (rec.error as Record<string, unknown>) : null; // 提取错误对象
      const errCode = errRec?.code !== undefined ? String(errRec.code) : "UNKNOWN"; // 提取错误码
      const errMsg = typeof errRec?.message === "string" ? errRec.message : String(rec.error); // 提取错误消息
      return { ok: false, error: `MCP initialize 返回 JSON-RPC 错误 (${errCode}): ${errMsg}` }; // 阻断误放行
    }
    const result = InitializeResultSchema.safeParse(rec.result); // JSON 与 SSE 复用 SDK 的完整握手校验
    if (!result.success) continue; // 拒绝缺失或类型错误的协议字段
    const { protocolVersion, serverInfo } = result.data; // 读取已校验的协议版本与服务身份
    if (!protocolVersion.trim() || !serverInfo.name.trim() || !serverInfo.version.trim()) continue; // SDK 接受空字符串，退场自检额外要求这些值非空
    return { ok: true }; // 所有必需字段均有效才通过
  }
  return { ok: false, error: "MCP initialize 响应缺少与请求 ID 匹配的 JSON-RPC 2.0 InitializeResult" }; // 错配信封或不完整握手均阻断
}

function parseMcpInitializeResponseBody( // 解析 application/json 或 text/event-stream 的 MCP initialize 响应并校验协议成功（修复 S12）
  rawBody: string,
  contentType: string,
  allowIncompleteSse = false,
): { state: "ok" } | { state: "error"; error: string } | { state: "incomplete" } {
  const normalizedCt = contentType.toLowerCase(); // 统一小写识别响应类型
  if (normalizedCt.includes("text/event-stream")) { // 处理 Streamable HTTP SSE data: 帧
    const blocks = rawBody.split(/\r?\n\r?\n/); // 按 SSE 空行分帧
    const completeBlocks = allowIncompleteSse ? blocks.slice(0, -1) : blocks; // 增量扫描时仅处理完整帧
    for (const block of completeBlocks) {
      const dataLines: string[] = []; // 收集当前事件块的全部 data: 行
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("data:")) { // 提取标准 SSE data 字段
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) continue; // 跳过注释/心跳帧
      const dataPayload = dataLines.join("\n").trim(); // 合并多行 data
      if (!dataPayload) continue;
      try {
        const parsed = JSON.parse(dataPayload) as unknown; // 解析 JSON-RPC 帧
        const verdict = validateMcpJsonRpcInitObject(parsed); // 校验无 error 且含 result
        if (verdict.ok) return { state: "ok" }; // 首帧合法立即通过
        return { state: "error", error: verdict.error }; // 协议错误立即失败
      } catch {
        return { state: "error", error: "MCP initialize SSE data 帧不是合法 JSON" }; // 非法 JSON 帧判定失败
      }
    }
    return allowIncompleteSse
      ? { state: "incomplete" }
      : { state: "error", error: "MCP initialize SSE 响应未包含有效的 JSON-RPC result 帧" }; // 完整流仍无有效帧则失败
  }

  if (allowIncompleteSse) { // 非 SSE 响应等待完整 body end 再解析
    return { state: "incomplete" };
  }
  const trimmed = rawBody.trim(); // 去除首尾空白
  if (!trimmed) { // 空响应体不视为合法 JSON-RPC
    return { state: "error", error: "MCP initialize 返回空响应体" };
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown; // 解析 JSON 响应体
    const verdict = validateMcpJsonRpcInitObject(parsed); // 断言无 error 且存在 result 对象
    return verdict.ok ? { state: "ok" } : { state: "error", error: verdict.error }; // 返回协议校验结果
  } catch {
    return { state: "error", error: "MCP initialize 响应不是合法 JSON" }; // 非 JSON 响应判定失败
  }
}

function probeTargetEndpoint( // 按目标真实解析出的端点与凭据执行回环连通探针，严格校验 HTTP 2xx 且对 MCP initialize 有界验证 JSON-RPC result（修复 S12）
  port: number,
  probe: EffectiveProbeDescriptor,
): Promise<{ ok: boolean; error?: string }> {
  if (probe.reason) { // 目标磁盘配置或环境变量解析阶段已发现缺失/漂移，直接阻断
    return Promise.resolve({ ok: false, error: probe.reason });
  }
  if (!probe.token) { // 目标无可用 Bearer Token 时严禁借用 Vault 令牌代测
    return Promise.resolve({ ok: false, error: `目标 ${probe.dimension} 端点 (${probe.endpointPath}) 缺少有效 Bearer Token` });
  }

  const body = probe.dimension === "mcp" ? MCP_PROBE_INITIALIZE_BODY : probe.body; // MCP 端点统一使用合法 initialize 握手体
  const headers: Record<string, string> = { // 构造真实客户端一致的请求头
    Authorization: `Bearer ${probe.token}`,
    Accept: probe.dimension === "mcp" ? "application/json, text/event-stream" : "application/json",
  };
  if (body !== undefined) { // 有请求体时声明 JSON 类型与精确字节长度
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = String(Buffer.byteLength(body, "utf8"));
  }

  return new Promise((resolve) => {
    let settled = false; // 保证单次探针严格只收敛一次
    const settleOnce = (result: { ok: boolean; error?: string }) => { // 幂等收敛结果
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const req = http.request(
      {
        host: LOCALHOST_BIND_HOST,
        port,
        path: probe.endpointPath,
        method: probe.method,
        headers,
        timeout: 2000,
      },
      (res) => {
        const status = res.statusCode ?? 0; // 提取真实 HTTP 状态码
        const contentType = typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : ""; // 读取响应类型
        const sessionHeader = res.headers["mcp-session-id"]; // 提取 MCP 临时会话 ID 供立即回收
        const sessionId = typeof sessionHeader === "string" ? sessionHeader.trim() : ""; // 规范化会话 ID
        const finishWithCleanup = (result: { ok: boolean; error?: string }) => { // 必要时关闭临时 MCP 会话后再收敛结果
          if (probe.dimension === "mcp" && sessionId) {
            void closeMcpProbeSession(port, probe.endpointPath, probe.token, sessionId).finally(() => settleOnce(result));
            return;
          }
          settleOnce(result);
        };

        if (status < 200 || status >= 300) { // 非 2xx 立即排空并判定失败，拒绝 401/403/404/500/503（修复 S12）
          res.resume(); // 消费响应体释放连接
          finishWithCleanup({
            ok: false,
            error: `目标 ${probe.dimension} 端点 (${probe.endpointPath}) 连通自检失败 (HTTP ${status})`,
          });
          return;
        }

        if (probe.dimension !== "mcp") { // 非 MCP 维度（如 /v1/models）2xx 即排空通过
          res.resume(); // 释放响应流
          finishWithCleanup({ ok: true });
          return;
        }

        // MCP initialize 在 HTTP 2xx 后必须有界读取正文并断言有效 JSON-RPC result（拒绝 HTTP 200 + JSON-RPC error，修复 S12）
        const chunks: Buffer[] = []; // 有界响应缓冲
        let totalBytes = 0; // 已读取字节计数
        let bodyDone = false; // 防止重复收口
        const completeBodyCheck = (finalRaw: string) => { // 校验完整或截断正文并回收临时会话
          if (bodyDone) return;
          bodyDone = true;
          clearTimeout(bodyTimer);
          const parsed = parseMcpInitializeResponseBody(finalRaw, contentType, false); // 执行最终协议校验
          if (parsed.state === "ok") {
            finishWithCleanup({ ok: true });
          } else {
            finishWithCleanup({
              ok: false,
              error: `目标 mcp 端点 (${probe.endpointPath}) 协议自检失败: ${parsed.state === "error" ? parsed.error : "响应不完整"}`,
            });
          }
        };
        const bodyTimer = setTimeout(() => { // 有界等待响应体避免长连接挂死
          res.destroy(); // 主动终止滞留流
          completeBodyCheck(Buffer.concat(chunks).toString("utf8")); // 对已收到的分片做最终裁决
        }, MCP_PROBE_BODY_TIMEOUT_MS);
        bodyTimer.unref?.(); // 不阻塞进程退出

        res.on("data", (chunk: Buffer | string) => { // 逐块有界采集响应并支持 SSE 首帧即时收敛
          if (bodyDone) return;
          const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          const remaining = MAX_MCP_PROBE_BODY_BYTES - totalBytes;
          if (remaining > 0) {
            chunks.push(buf.length > remaining ? buf.subarray(0, remaining) : buf); // 截断至最大字节上限
            totalBytes += Math.min(buf.length, remaining);
          }
          if (contentType.toLowerCase().includes("text/event-stream")) { // SSE 模式收到首个完整 JSON-RPC 帧即收敛断开
            const partialVerdict = parseMcpInitializeResponseBody(Buffer.concat(chunks).toString("utf8"), contentType, true);
            if (partialVerdict.state === "ok" || partialVerdict.state === "error") {
              bodyDone = true;
              clearTimeout(bodyTimer);
              res.destroy(); // 拿到首帧协议结果后立即关闭流
              if (partialVerdict.state === "ok") {
                finishWithCleanup({ ok: true });
              } else {
                finishWithCleanup({
                  ok: false,
                  error: `目标 mcp 端点 (${probe.endpointPath}) 协议自检失败: ${partialVerdict.error}`,
                });
              }
              return;
            }
          }
          if (totalBytes >= MAX_MCP_PROBE_BODY_BYTES) { // 达到 64KB 字节上限提前终止流并校验
            res.destroy();
            completeBodyCheck(Buffer.concat(chunks).toString("utf8"));
          }
        });
        res.on("end", () => { // 响应体自然结束时完成校验
          completeBodyCheck(Buffer.concat(chunks).toString("utf8"));
        });
        res.on("error", (err) => { // 读取流异常判定失败
          if (bodyDone) return;
          bodyDone = true;
          clearTimeout(bodyTimer);
          finishWithCleanup({
            ok: false,
            error: `目标 mcp 端点 (${probe.endpointPath}) 读取响应体失败: ${err.message}`,
          });
        });
      },
    );
    req.on("timeout", () => { // 超时立即断开并判定失败
      req.destroy();
      settleOnce({ ok: false, error: `本地数据面 127.0.0.1:${port}${probe.endpointPath} 连通自检超时` });
    });
    req.on("error", (err) => { // 连接异常判定失败
      settleOnce({ ok: false, error: `本地数据面 127.0.0.1:${port}${probe.endpointPath} 不可达: ${err.message}` });
    });
    if (body !== undefined) { // 写入请求体
      req.write(body);
    }
    req.end(); // 结束请求
  });
}

export class MagpieRetirementScanner { // Magpie 退场清单扫描与连通自检服务（严禁停止或修改 Magpie 进程与目录）
  private readonly selfCheckCache = new Map<ManagedTargetId, SelfCheckRecord>(); // 内存自检记录表（含指纹/端口/Token 纪元绑定）
  private hydratedFromConfig = false; // 是否已从 ConfigStore 懒同步持久化自检记录

  constructor(private readonly ctx: ModuleContext) {} // 注入冻结的 T0 ModuleContext

  private ensureHydrated(): void { // 只读懒加载 ConfigStore 中的历史自检记录（零磁盘写入）
    if (this.hydratedFromConfig) return;
    this.hydratedFromConfig = true;
    const section = this.ctx.config.read<Partial<HooksConfigSection>>("hooks");
    const saved = section?.selfChecks;
    if (!saved || typeof saved !== "object") return;
    for (const id of MANAGED_TARGET_IDS) {
      const rec = saved[id];
      if (rec && typeof rec.effectiveConfigFingerprint === "string") {
        this.selfCheckCache.set(id, structuredClone(rec));
      }
    }
  }

  private async scanUnmanagedMagpieClients(): Promise<string[]> { // 严格只读扫描 ~/.config/magpie/library.json 识别未纳管外部客户端（如 claude-desktop、gemini）
    const libraryPath = path.join(this.ctx.paths.magpieDir(), "library.json"); // 仅只读路径
    let raw: string;
    try {
      raw = await fs.readFile(libraryPath, "utf8"); // 严格只读，绝不写/改权限/删文件
    } catch {
      return []; // 缺失或不可读时不阻断退场状态查询
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw); // 解析 library.json
    } catch {
      return []; // 损坏外部文件不阻断退场检查
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];

    const doc = parsed as Record<string, unknown>;
    const unmanaged = new Set<string>(); // 收集去重后的未纳管客户端名称

    // 1) 扫描 applied 映射（键为客户端短名，非空数组或 truthy 代表曾下发）
    if (doc.applied && typeof doc.applied === "object" && !Array.isArray(doc.applied)) {
      for (const [clientKey, appliedVal] of Object.entries(doc.applied as Record<string, unknown>)) {
        const normalized = clientKey.trim().toLowerCase();
        if (!normalized || MANAGED_MAGPIE_CLIENT_NAMES.has(normalized)) continue; // 排除已纳管的 5 CLI 与 Paseo
        const hasEntries = Array.isArray(appliedVal) ? appliedVal.length > 0 : Boolean(appliedVal);
        if (hasEntries) unmanaged.add(clientKey.trim());
      }
    }

    // 2) 扫描非隐藏 mcp[] 条目的 agents 列表
    if (Array.isArray(doc.mcp)) {
      for (const item of doc.mcp) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        if (rec.hidden === true) continue; // 隐藏项跳过
        if (!Array.isArray(rec.agents)) continue;
        for (const agent of rec.agents) {
          if (typeof agent !== "string") continue;
          const trimmed = agent.trim();
          if (trimmed && !MANAGED_MAGPIE_CLIENT_NAMES.has(trimmed.toLowerCase())) {
            unmanaged.add(trimmed);
          }
        }
      }
    }

    return [...unmanaged].sort(); // 返回确定性排序列表
  }

  private async inspectAllTargets(activePort: number, gatewayTokenEpoch: number): Promise<TargetInspection[]> { // 实时只读扫描全部 6 受管目标
    const expectedToken = this.ctx.secrets.getGatewayToken().token || undefined;
    const targets: TargetInspection[] = [];
    for (const id of MANAGED_TARGET_IDS) {
      const adapter = this.ctx.adapters.get(id);
      if (!adapter) continue;
      targets.push(await adapter.inspect(activePort, gatewayTokenEpoch, expectedToken));
    }
    return targets;
  }

  async runSelfCheck(targetId?: ManagedTargetId): Promise<RetirementSelfCheckResult> { // 对全部或单个目标执行绑定指纹/端口/Token 纪元的实时连通自检
    this.ensureHydrated();
    const runtime = this.ctx.getRuntimeStatus(); // 读取当前最新运行态
    const activePort = runtime.activePort ?? runtime.configuredPort; // 参照端口
    const gatewayTokenEpoch = runtime.gatewayTokenEpoch; // 参照 Token 纪元
    const checkedAt = this.ctx.clock.isoNow(); // 冻结/业务时钟时间戳
    const ids: readonly ManagedTargetId[] = targetId ? [targetId] : MANAGED_TARGET_IDS;

    // 获取当前 Vault 本地网关 Token（仅用于校验目标实际配置与数据面一致性及无独立凭据的 Paseo 宿主探测，不再代测其他目标）
    let currentGatewayToken: string | undefined; // 当前本地网关有效 Token
    let runtimeNotReadyError: string | undefined; // 数据面未就绪时的统一阻断原因
    if (!runtime.ready || runtime.activePort === null) { // 数据面未就绪直接记阻断
      runtimeNotReadyError = "本地数据面未就绪或发生端口冲突，无法通过自检";
    } else {
      try {
        currentGatewayToken = this.ctx.secrets.getGatewayToken().token; // 从内存热缓存读取当前 Bearer Token
      } catch (err) {
        runtimeNotReadyError = `本地凭据库不可用，无法通过自检: ${(err as Error)?.message ?? String(err)}`; // 凭据异常阻断自检
      }
    }

    const results: RetirementSelfCheckResult["results"] = [];
    const recordsToSave: SelfCheckRecord[] = [];

    for (const id of ids) {
      const adapter = this.ctx.adapters.get(id);
      if (!adapter) continue;
      const live = await adapter.inspect(activePort, gatewayTokenEpoch, currentGatewayToken); // 实时探测该目标最新有效指纹、Token 一致性与六态

      let ok = false;
      let error: string | undefined;

      if (live.status === "Missing") { // 未安装目标（Missing）不阻断退场
        ok = true;
      } else if (live.status === "ParseError") {
        ok = false;
        error = `配置文件语法错误: ${live.parseErrors[0]?.message ?? "ParseError"}`;
      } else if (live.magpieRefs.length > 0 || live.status === "Magpie-Managed") {
        ok = false;
        const firstRef = live.magpieRefs[0];
        error = `仍存在活动 Magpie 引用 (${firstRef ? `${firstRef.location}=${firstRef.value}` : "3425"})`;
      } else if (live.status === "Drifted") {
        ok = false;
        error = "目标配置已漂移，未完全指向当前 PCC 活跃端口";
      } else if (live.status === "Unmanaged") { // 原生第三方配置且零 Magpie 引用不阻断退场
        ok = true;
      } else {
        // TakenOver 目标：必须同时通过 FaultInjector 校验点、带当前网关 Token 的强语义读回校验与按目标真实凭据发起的 2xx 端点探针（修复 S12）
        if (runtimeNotReadyError || runtime.activePort === null || !currentGatewayToken) { // 数据面未就绪直接失败
          ok = false;
          error = runtimeNotReadyError ?? "本地数据面未就绪，无法通过自检";
        } else {
          try {
            await this.ctx.faults.check({ stage: "verify_effective", targetId: id }); // 支持 MOCK-001 故障注入验证自检失败分支
            const verified = await adapter.verifyEffectiveConfig(
              [...adapter.applicableDimensions],
              activePort,
              currentGatewayToken,
            ); // 传入当前网关 Token 核验目标解析出的凭据与当前纪元一致（防轮换后静态旧 Token 误通过）
            if (!verified.ok) { // 读回或凭据一致性校验失败立即阻断
              ok = false;
              error = verified.reason;
            } else {
              // 按目标实际磁盘配置解析探测列表；无独立本地凭据的 Paseo 宿主使用当前网关 Token 探测 /v1/models
              const probes: EffectiveProbeDescriptor[] = adapter.resolveEffectiveProbes
                ? await adapter.resolveEffectiveProbes(activePort)
                : [
                    {
                      dimension: "providers",
                      endpointPath: "/v1/models",
                      method: "GET",
                      token: currentGatewayToken,
                      source: "inline",
                    },
                  ];
              let failedProbeError: string | undefined; // 记录首个失败探针错误
              for (const probe of probes) { // 逐适用维度向真实端点发 2xx 连通性探测
                const probeRes = await probeTargetEndpoint(runtime.activePort, probe);
                if (!probeRes.ok) {
                  failedProbeError = probeRes.error ?? `目标 ${id} 的 ${probe.dimension} 端点探测失败`;
                  break;
                }
              }
              if (failedProbeError) { // 任一适用维度探针非 2xx 或鉴权失败即阻断
                ok = false;
                error = failedProbeError;
              } else {
                ok = true; // 全部适用维度语义校验与真实 2xx 连通探针通过
              }
            }
          } catch (err) {
            ok = false;
            error = (err as Error)?.message ?? String(err);
          }
        }
      }

      const safeError = error ? this.ctx.redactor.redactString(error) : undefined;
      const record: SelfCheckRecord = {
        targetId: id,
        checkedPort: activePort,
        applicableDimensions: [...live.applicableDimensions],
        effectiveConfigFingerprint: live.effectiveConfigFingerprint,
        gatewayTokenEpoch,
        checkedAt,
        ok,
        ...(safeError ? { error: safeError } : {}),
      };
      this.selfCheckCache.set(id, record); // 更新内存自检缓存
      recordsToSave.push(record); // 收集待持久化记录
      results.push({
        targetId: id,
        ok,
        effectiveConfigFingerprint: live.effectiveConfigFingerprint,
        ...(safeError ? { error: safeError } : {}),
      });
    }

    // 持久化自检记录到 ConfigStore "hooks" 分区（供插件重启后核对指纹）
    await this.ctx.config.update<HooksConfigSection>("hooks", (prev) => {
      const nextSelfChecks: Partial<Record<ManagedTargetId, SelfCheckRecord>> = {
        ...(prev?.selfChecks ?? {}),
      };
      for (const rec of recordsToSave) {
        nextSelfChecks[rec.targetId] = rec;
      }
      return {
        paseoRules: Array.isArray(prev?.paseoRules) ? prev.paseoRules : [],
        selfChecks: nextSelfChecks,
      };
    });

    this.ctx.emitEvent("hooks_changed", `retirement_self_check:port=${activePort}:epoch=${gatewayTokenEpoch}`); // 广播脱敏状态事件
    return {
      checkedAt,
      activePort,
      gatewayTokenEpoch,
      results,
    };
  }

  async getStatus(): Promise<RetirementStatusResult> { // 严格只读计算 03 §4.4 全部 5 条 safeToRetire 判据（0 写盘、零干扰 Magpie）
    this.ensureHydrated();
    const runtime = this.ctx.getRuntimeStatus(); // 实时读取运行态
    const activePort = runtime.activePort ?? runtime.configuredPort; // 当前参照端口
    const currentTokenEpoch = runtime.gatewayTokenEpoch; // 当前本地 Token 纪元

    const [targets, unmanagedMagpieClients] = await Promise.all([
      this.inspectAllTargets(activePort, currentTokenEpoch),
      this.scanUnmanagedMagpieClients(),
    ]);

    const blockers: RetirementBlocker[] = []; // 收集全部阻断原因

    for (const target of targets) {
      // 判据 5：Missing 目标及 AGY providers / Paseo mcp (not_applicable) 不阻断
      if (target.status === "Missing") {
        continue;
      }

      // 判据 1：非 Missing 目标零 ParseError
      if (target.status === "ParseError" || target.parseErrors.length > 0) {
        blockers.push({
          kind: "target_parse_error",
          targetOrServerId: target.targetId,
          detail: this.ctx.redactor.redactString(
            `${target.displayName} 配置文件存在语法错误: ${target.parseErrors[0]?.message ?? "ParseError"}`,
          ),
        });
        continue;
      }

      // 判据 2：6 目标适用维度零 Magpie 3425 / magpie/* 引用（显式覆盖 Pi settings.json fallback、Paseo metadataGeneration、Codex 活动 provider/启用 MCP）
      if (target.magpieRefs.length > 0 || target.status === "Magpie-Managed") {
        const locations = target.magpieRefs.map((ref) => `${ref.location}(${ref.value})`).join(", ");
        blockers.push({
          kind: "target_magpie_ref",
          targetOrServerId: target.targetId,
          detail: this.ctx.redactor.redactString(
            `${target.displayName} 仍存在活动 Magpie 引用: ${locations || "127.0.0.1:3425"}`,
          ),
        });
      }

      // 判据 1：非 Missing 目标零 Drifted（若已无 Magpie 引用但偏离当前端口/缺少生效指针亦阻断）
      if (target.status === "Drifted") {
        blockers.push({
          kind: "target_drift_or_unverified",
          targetOrServerId: target.targetId,
          detail: `${target.displayName} 当前处于 Drifted 状态，配置未完整指向当前活跃端口 ${activePort}`,
        });
        continue;
      }

      // 判据 4：每个已接管（TakenOver）目标必须具备 ok === true 的自检记录，且同时匹配 checkedPort / gatewayTokenEpoch / effectiveConfigFingerprint
      if (target.status === "TakenOver") {
        const rec = this.selfCheckCache.get(target.targetId);
        if (!runtime.ready || runtime.activePort === null) {
          blockers.push({
            kind: "target_drift_or_unverified",
            targetOrServerId: target.targetId,
            detail: `本地数据面未就绪（端口 ${activePort}），无法验证 ${target.displayName} 连通状态`,
          });
        } else if (!rec) {
          blockers.push({
            kind: "target_drift_or_unverified",
            targetOrServerId: target.targetId,
            detail: `${target.displayName} 尚未执行当前端口 ${activePort} 的连通自检`,
          });
        } else if (!rec.ok) {
          blockers.push({
            kind: "target_drift_or_unverified",
            targetOrServerId: target.targetId,
            detail: this.ctx.redactor.redactString(
              `${target.displayName} 最近一次自检未通过: ${rec.error ?? "自检失败"}`,
            ),
          });
        } else if (rec.checkedPort !== activePort) {
          blockers.push({
            kind: "target_drift_or_unverified",
            targetOrServerId: target.targetId,
            detail: `${target.displayName} 自检端口已过期（记录 ${rec.checkedPort} ≠ 当前 ${activePort}），请重新自检`,
          });
        } else if (rec.gatewayTokenEpoch !== currentTokenEpoch) {
          blockers.push({
            kind: "target_drift_or_unverified",
            targetOrServerId: target.targetId,
            detail: `${target.displayName} 本地 Token 纪元已变更（记录 #${rec.gatewayTokenEpoch} ≠ 当前 #${currentTokenEpoch}），请重新自检`,
          });
        } else if (rec.effectiveConfigFingerprint !== target.effectiveConfigFingerprint) {
          blockers.push({
            kind: "target_drift_or_unverified",
            targetOrServerId: target.targetId,
            detail: `${target.displayName} 同端口配置指纹已变化（配置漂移未重检），请重新执行连通自检`,
          });
        }
      }
    }

    // 判据 3：动态读取 T0 共享查询 ctx.config.getEnabledMcpUpstreams() 并经 isMagpieUrl() 实时判定（严禁启动时缓存副本）
    const enabledMagpieUpstreams = this.ctx.config
      .getEnabledMcpUpstreams()
      .filter((upstream) => upstream.enabled && isMagpieUrl(upstream.url));
    for (const upstream of enabledMagpieUpstreams) {
      blockers.push({
        kind: "enabled_magpie_mcp",
        targetOrServerId: upstream.serverId,
        detail: this.ctx.redactor.redactString(
          `已启用的 MCP 上游 "${upstream.name}" (${upstream.serverId}) 仍指向 Magpie 3425 (${upstream.url ?? ""})`,
        ),
      });
    }

    return {
      safeToRetire: blockers.length === 0, // 仅当全部 5 条无任何阻断时为 true
      activePort,
      blockers,
      targets,
      unmanagedMagpieClients,
    };
  }
}
