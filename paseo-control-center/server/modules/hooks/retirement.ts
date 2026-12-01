import fs from "node:fs/promises"; // 引入只读读取 ~/.config/magpie/library.json API
import http from "node:http"; // 引入原生 HTTP 客户端执行本地回环连通性自检
import path from "node:path"; // 引入路径拼接工具
import { LOCALHOST_BIND_HOST, MANAGED_TARGET_IDS } from "../../../shared/constants"; // 引入回环主机与 6 受管目标固定顺序
import { isMagpieUrl } from "../../../shared/magpie-detect"; // 引入 T0 冻结共享 Magpie 3425 URL 检测纯函数
import type { ManagedTargetId, TargetInspection } from "../../../shared/types"; // 引入受管目标与探测类型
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

function probeLocalGateway(port: number, bearerToken: string): Promise<{ ok: boolean; error?: string }> { // 向 127.0.0.1:<port> 发起真实回环 Bearer 连通探针（仅验证监听存活与 Token 鉴权通过）
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: LOCALHOST_BIND_HOST,
        port,
        path: "/v1/models",
        method: "GET",
        headers: {
          Authorization: `Bearer ${bearerToken}`,
        },
        timeout: 2000,
      },
      (res) => {
        res.resume(); // 消费响应体释放连接
        const status = res.statusCode ?? 0;
        // 401/403/503 代表鉴权失败或 Vault 不可用；200 或 404（鉴权已放行但 M1 尚未挂载）均证实当前端口回环监听且 Bearer Token 有效
        if (status === 401 || status === 403 || status === 503 || status === 0) {
          resolve({ ok: false, error: `本地数据面连通自检鉴权或状态异常 (HTTP ${status})` });
          return;
        }
        resolve({ ok: true });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, error: `本地数据面 127.0.0.1:${port} 连通自检超时` });
    });
    req.on("error", (err) => {
      resolve({ ok: false, error: `本地数据面 127.0.0.1:${port} 不可达: ${err.message}` });
    });
    req.end();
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
    const targets: TargetInspection[] = [];
    for (const id of MANAGED_TARGET_IDS) {
      const adapter = this.ctx.adapters.get(id);
      if (!adapter) continue;
      targets.push(await adapter.inspect(activePort, gatewayTokenEpoch));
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

    // 预先执行一次本地回环端口与当前 Bearer Token 连通探针（仅当本地网关已就绪）
    let gatewayProbe: { ok: boolean; error?: string };
    if (!runtime.ready || runtime.activePort === null) {
      gatewayProbe = { ok: false, error: "本地数据面未就绪或发生端口冲突，无法通过自检" };
    } else {
      const tokenView = this.ctx.secrets.getGatewayToken(); // 从内存热缓存读取当前 Bearer Token
      gatewayProbe = await probeLocalGateway(runtime.activePort, tokenView.token);
    }

    const results: RetirementSelfCheckResult["results"] = [];
    const recordsToSave: SelfCheckRecord[] = [];

    for (const id of ids) {
      const adapter = this.ctx.adapters.get(id);
      if (!adapter) continue;
      const live = await adapter.inspect(activePort, gatewayTokenEpoch); // 实时探测该目标最新有效指纹与六态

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
        // TakenOver 目标：必须同时通过 FaultInjector 校验点、本地数据面回环探针与适配器强语义读回校验
        if (!gatewayProbe.ok) {
          ok = false;
          error = gatewayProbe.error;
        } else {
          try {
            await this.ctx.faults.check({ stage: "verify_effective", targetId: id }); // 支持 MOCK-001 故障注入验证自检失败分支
            const verified = await adapter.verifyEffectiveConfig([...adapter.applicableDimensions], activePort);
            if (!verified.ok) {
              ok = false;
              error = verified.reason;
            } else {
              ok = true;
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
