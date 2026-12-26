import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  yuguangSidebarSummarySchema,
  type SidebarSummaryBucket,
  type SidebarSummaryItem,
  type V1ActionState,
  type V1MatterState,
  type YuguangSidebarSummary,
} from "../shared/v1-types";
import type { MatterRecord } from "../shared/types";
import { isMainPaseoHomePath } from "./store";

export const YUGUANG_SIDEBAR_SUMMARY_ENV_VAR = "PASEO_ASSISTANT_LAB_SUMMARY_FILE" as const;
export const MAX_YUGUANG_SUMMARY_BYTES = 65_536;
export const DEFAULT_YUGUANG_SUMMARY_TTL_MS = 30 * 60 * 1000;
const O_NOFOLLOW_FLAG = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK_FLAG = fs.constants.O_NONBLOCK ?? 0;

/** 清洗摘要文本：剥离疑似凭据与本地绝对路径，防止敏感信息透传至侧栏 UI */
export function sanitizeSidebarSummaryText(raw: string, maxLen: number): string {
  if (!raw) return "";
  let text = raw
    .replace(/(?:sk|pk|ghp|gho|xoxb|xoxp|Bearer)[_\-\s:]+[A-Za-z0-9._\-]{8,}/gi, "[REDACTED]")
    .replace(/\/Users\/[^\s"'`]+/g, "[LOCAL_PATH]")
    .replace(/\/private\/var\/[^\s"'`]+/g, "[LOCAL_PATH]")
    .replace(/\/tmp\/[^\s"'`]+/g, "[TEMP_PATH]")
    .replace(/[\r\n\t]+/g, " ")
    .trim();
  if (text.length > maxLen) {
    text = `${text.slice(0, Math.max(1, maxLen - 1))}…`;
  }
  return text;
}

export function resolveSidebarSummaryFilePath(options: {
  readonly isolatedDataDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
} = {}): string {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const explicitFile = env[YUGUANG_SIDEBAR_SUMMARY_ENV_VAR]?.trim();
  if (explicitFile) {
    const resolved = path.resolve(explicitFile);
    if (isMainPaseoHomePath(resolved, homeDir)) {
      throw new Error(`拒绝将摘要快照写入主环境 ~/.paseo：${resolved}`);
    }
    return resolved;
  }
  const baseDir =
    options.isolatedDataDir?.trim() ||
    env.PASEO_ASSISTANT_LAB_DATA_DIR?.trim() ||
    (env.PASEO_HOME?.trim() && !isMainPaseoHomePath(env.PASEO_HOME.trim(), homeDir)
      ? path.join(env.PASEO_HOME.trim(), "plugin-data", "paseo-assistant-lab")
      : path.join(os.tmpdir(), "paseo-assistant-lab"));
  const resolvedBase = path.resolve(baseDir);
  if (isMainPaseoHomePath(resolvedBase, homeDir)) {
    throw new Error(`拒绝将摘要快照目录设在主环境 ~/.paseo：${resolvedBase}`);
  }
  return path.join(resolvedBase, "sidebar-summary.json");
}

function classifyV1MatterBucket(matter: V1MatterState): SidebarSummaryBucket | null {
  switch (matter.actionState) {
    case "resolved":
    case "handled_manually":
    case "stopped":
    case "parked":
      return null;
    case "ready":
      if (matter.scenario === "gentle_insight" || !matter.isTodoCounted) {
        return "new_discovery";
      }
      return "waiting_decision";
    case "deferred":
    case "uncertain":
    case "failed":
    case "needs_next_step":
    case "prefilled_missing_info":
      return "waiting_decision";
    case "executing":
    case "tested_only":
    case "waiting_feedback":
    case "investigating":
    case "manual_takeover":
      return "in_progress";
    case "mockup_ready":
    case "brief_ready":
      return "new_discovery";
  }
}

function labelForActionState(state: V1ActionState): string {
  switch (state) {
    case "ready":
      return "等你决定";
    case "deferred":
      return "已稍后 · 保留草稿";
    case "executing":
      return "正在办理";
    case "tested_only":
      return "已复测 · 待发测试箱";
    case "waiting_feedback":
      return "等对方反馈";
    case "uncertain":
      return "待核实 · 不重发";
    case "failed":
      return "复测未过 · 已暂停";
    case "handled_manually":
      return "已自行处理";
    case "investigating":
      return "只读排查中";
    case "resolved":
      return "已解决";
    case "needs_next_step":
      return "仍有复现 · 待下一步";
    case "stopped":
      return "已停止跟进";
    case "prefilled_missing_info":
      return "已预填 · 缺完整车牌";
    case "manual_takeover":
      return "由你办理 · 等回执";
    case "parked":
      return "已收起";
    case "mockup_ready":
      return "页面样稿已生成";
    case "brief_ready":
      return "开发简报已生成";
  }
}

export function buildYuguangSidebarSummary(input: {
  readonly hostId: string;
  readonly requestedHostId?: string;
  readonly enabled: boolean;
  readonly boundAgentId: string | null;
  readonly filterAgentId?: string;
  readonly v1Matters: ReadonlyArray<V1MatterState>;
  readonly p0Matters: ReadonlyArray<MatterRecord>;
  readonly nowIso: string;
}): YuguangSidebarSummary {
  const requestedHostId = input.requestedHostId?.trim();
  if (requestedHostId && requestedHostId !== input.hostId) {
    return {
      contractVersion: 1,
      pluginId: "paseo-assistant-lab",
      hostId: input.hostId,
      agentId: null,
      availability: "host_mismatch",
      stale: false,
      isolatedOnly: true,
      replacesNativeTaskCounts: false,
      replacesApprovalCounts: false,
      listeningCountsAsHandled: false,
      updatedAt: input.nowIso,
      counts: { waitingDecision: 0, inProgress: 0, newDiscovery: 0 },
      waitingDecision: [],
      inProgress: [],
      newDiscovery: [],
    };
  }

  if (!input.enabled) {
    return {
      contractVersion: 1,
      pluginId: "paseo-assistant-lab",
      hostId: input.hostId,
      agentId: input.boundAgentId,
      availability: "disabled",
      stale: false,
      isolatedOnly: true,
      replacesNativeTaskCounts: false,
      replacesApprovalCounts: false,
      listeningCountsAsHandled: false,
      updatedAt: input.nowIso,
      counts: { waitingDecision: 0, inProgress: 0, newDiscovery: 0 },
      waitingDecision: [],
      inProgress: [],
      newDiscovery: [],
    };
  }

  const effectiveAgentId = input.filterAgentId?.trim() || input.boundAgentId;
  if (!effectiveAgentId || !input.boundAgentId || effectiveAgentId !== input.boundAgentId) {
    return {
      contractVersion: 1,
      pluginId: "paseo-assistant-lab",
      hostId: input.hostId,
      agentId: null,
      availability: "unbound",
      stale: false,
      isolatedOnly: true,
      replacesNativeTaskCounts: false,
      replacesApprovalCounts: false,
      listeningCountsAsHandled: false,
      updatedAt: input.nowIso,
      counts: { waitingDecision: 0, inProgress: 0, newDiscovery: 0 },
      waitingDecision: [],
      inProgress: [],
      newDiscovery: [],
    };
  }

  // 按 matterId 严格去重：同一事项只占 1 条（V1 优先覆盖旧 P0 事项记录，绝不重复计数）
  const dedupByMatter = new Map<string, SidebarSummaryItem>();
  const p0ByMatter = new Map(input.p0Matters.map((m) => [m.matterId, m]));

  for (const m of input.v1Matters) {
    if (m.hostId !== input.hostId || m.agentId !== effectiveAgentId) continue;
    const p0 = p0ByMatter.get(m.matterId);
    if (p0?.status === "dismissed") continue;
    let bucket = classifyV1MatterBucket(m);
    let statusLabel = labelForActionState(m.actionState);
    // 若该事项处于 P0 watching 状态且尚未进入 V1 执行态，归入正在办理/等发布，不计为已处理
    if (m.actionState === "ready" && p0?.status === "watching" && m.evidenceVersion === 1) {
      bucket = "in_progress";
      statusLabel = "等正式版发布";
    }
    if (!bucket) continue;
    dedupByMatter.set(m.matterId, {
      matterId: m.matterId,
      scenario: m.scenario,
      bucket,
      title: sanitizeSidebarSummaryText(m.title, 160),
      projectLabel: sanitizeSidebarSummaryText(m.projectLabel, 80),
      issueRef: sanitizeSidebarSummaryText(m.issueRef, 40),
      actionState: m.actionState,
      statusLabel,
      evidenceVersion: m.evidenceVersion,
      isDeadlineUrgent: m.scenario === "deadline_prefill" && m.deadlineAt !== null,
      updatedAt: m.updatedAt,
    });
  }

  // 兼容纯 P0 事项（尚未产生 V1 记录时）
  for (const p0 of input.p0Matters) {
    if (p0.hostId !== input.hostId || p0.agentId !== effectiveAgentId) continue;
    if (dedupByMatter.has(p0.matterId) || p0.status === "dismissed") continue;
    const bucket: SidebarSummaryBucket =
      p0.status === "watching" ? "in_progress" : "waiting_decision";
    dedupByMatter.set(p0.matterId, {
      matterId: p0.matterId,
      scenario: "release_followup",
      bucket,
      title: sanitizeSidebarSummaryText(p0.latestCard.title, 160),
      projectLabel: sanitizeSidebarSummaryText(p0.latestCard.projectLabel, 80),
      issueRef: sanitizeSidebarSummaryText(p0.latestCard.issueRef, 40),
      actionState: "ready",
      statusLabel: p0.status === "watching" ? "等发布 · 已开启提醒" : "等你决定",
      evidenceVersion: p0.latestEvidenceVersion,
      isDeadlineUrgent: false,
      updatedAt: p0.updatedAt,
    });
  }

  const all = [...dedupByMatter.values()].sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );
  const waitingDecision = all.filter((i) => i.bucket === "waiting_decision");
  const inProgress = all.filter((i) => i.bucket === "in_progress");
  const newDiscovery = all.filter((i) => i.bucket === "new_discovery");
  const total = waitingDecision.length + inProgress.length + newDiscovery.length;

  return {
    contractVersion: 1,
    pluginId: "paseo-assistant-lab",
    hostId: input.hostId,
    agentId: effectiveAgentId,
    availability: total === 0 ? "empty" : "ready",
    stale: false,
    isolatedOnly: true,
    replacesNativeTaskCounts: false,
    replacesApprovalCounts: false,
    listeningCountsAsHandled: false,
    updatedAt: input.nowIso,
    counts: {
      waitingDecision: waitingDecision.length,
      inProgress: inProgress.length,
      newDiscovery: newDiscovery.length,
    },
    waitingDecision,
    inProgress,
    newDiscovery,
  };
}

/** 原子写出受控只读侧栏摘要快照（限 64KB、0o600、tmp -> rename，拒绝主环境 ~/.paseo） */
export function writeYuguangSidebarSummarySnapshot(
  filePath: string,
  summary: YuguangSidebarSummary,
  homeDir: string = os.homedir(),
): void {
  const resolved = path.resolve(filePath);
  if (isMainPaseoHomePath(resolved, homeDir)) {
    throw new Error(`拒绝写入主环境 ~/.paseo 摘要文件：${resolved}`);
  }
  const serialized = JSON.stringify(summary, null, 2);
  if (Buffer.byteLength(serialized, "utf8") > MAX_YUGUANG_SUMMARY_BYTES) {
    throw new Error(`侧栏摘要超出 ${MAX_YUGUANG_SUMMARY_BYTES} 字节上限`);
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup
    }
    throw err;
  }
}

/**
 * 供未来侧栏消费者使用的 fail-open 安全只读读取器（lstat + O_NOFOLLOW + 64KB 上限 + host 校验 + TTL stale 标记）。
 * 失联/文件缺失/损坏/符号链接/越界一律返回 availability="disconnected" 降级对象或 null（按需调用），绝不崩溃或覆写原任务数。
 */
export function readYuguangSidebarSummarySnapshot(options: {
  readonly filePath: string;
  readonly expectedHostId?: string;
  readonly ttlMs?: number;
  readonly nowMs?: number;
}): YuguangSidebarSummary {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const makeDisconnected = (): YuguangSidebarSummary => ({
    contractVersion: 1,
    pluginId: "paseo-assistant-lab",
    hostId: options.expectedHostId?.trim() || "unknown",
    agentId: null,
    availability: "disconnected",
    stale: true,
    isolatedOnly: true,
    replacesNativeTaskCounts: false,
    replacesApprovalCounts: false,
    listeningCountsAsHandled: false,
    updatedAt: nowIso,
    counts: { waitingDecision: 0, inProgress: 0, newDiscovery: 0 },
    waitingDecision: [],
    inProgress: [],
    newDiscovery: [],
  });

  try {
    const lstat = fs.lstatSync(options.filePath);
    if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size > MAX_YUGUANG_SUMMARY_BYTES) {
      return makeDisconnected();
    }
    const fd = fs.openSync(
      options.filePath,
      fs.constants.O_RDONLY | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG,
    );
    let raw: string;
    try {
      const fstat = fs.fstatSync(fd);
      if (!fstat.isFile() || fstat.size > MAX_YUGUANG_SUMMARY_BYTES) {
        return makeDisconnected();
      }
      const buf = Buffer.allocUnsafe(MAX_YUGUANG_SUMMARY_BYTES + 1);
      let total = 0;
      while (total < buf.length) {
        const n = fs.readSync(fd, buf, total, buf.length - total, null);
        if (n === 0) break;
        total += n;
      }
      if (total > MAX_YUGUANG_SUMMARY_BYTES) {
        return makeDisconnected();
      }
      raw = buf.subarray(0, total).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }

    const parsed = yuguangSidebarSummarySchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      return makeDisconnected();
    }
    const data = parsed.data;
    const expectedHost = options.expectedHostId?.trim();
    if (expectedHost && data.hostId !== expectedHost) {
      return {
        ...data,
        availability: "host_mismatch",
        agentId: null,
        counts: { waitingDecision: 0, inProgress: 0, newDiscovery: 0 },
        waitingDecision: [],
        inProgress: [],
        newDiscovery: [],
      };
    }
    const updatedMs = Date.parse(data.updatedAt);
    const ttlMs = options.ttlMs ?? DEFAULT_YUGUANG_SUMMARY_TTL_MS;
    const stale = !Number.isFinite(updatedMs) || nowMs - updatedMs > ttlMs;
    return {
      ...data,
      stale,
    };
  } catch {
    return makeDisconnected();
  }
}
