import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  normalizedSignalSchema,
  type NormalizedSignal,
} from "../shared/v1-types";
import { isMainPaseoHomePath } from "./store";

const MAX_SIGNAL_FILE_BYTES = 64 * 1024;
const O_NOFOLLOW_FLAG = fs.constants.O_NOFOLLOW ?? 0;

export interface IncrementalSourceReadResult {
  readonly signals: ReadonlyArray<NormalizedSignal>;
  readonly nextCursor: string;
  readonly skippedEntries: ReadonlyArray<{ readonly ref: string; readonly reason: string }>;
}

/** 可替换的增量来源边界（本地隔离事件目录 / 宿主事件流 / 未来受控适配点） */
export interface IncrementalSourceAdapter {
  readonly sourceId: string;
  readonly label: string;
  readonly isIsolatedAdapter: boolean;
  readSince(cursor: string | null): Promise<IncrementalSourceReadResult>;
}

function readRegularBoundedUtf8(filePath: string, maxBytes: number): string {
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error("拒绝符号链接或非常规文件");
  }
  if (st.size > maxBytes) {
    throw new Error(`信号文件超限（>${maxBytes} 字节）`);
  }
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW_FLAG);
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.size > maxBytes) {
      throw new Error("打开后校验失败：非常规文件或超限");
    }
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let total = 0;
    while (total < buf.length) {
      const n = fs.readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > maxBytes) {
      throw new Error("并发增长超限");
    }
    return buf.subarray(0, total).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 隔离本地增量收件目录适配器：
 * - 仅读取显式指定的隔离目录中的 `.json` 文件，拒绝 `~/.paseo`、符号链接与越界路径；
 * - 按排序文件名持久化游标，支持重启后增量续读且不重复消费旧文件。
 */
export class LocalDropDirSourceAdapter implements IncrementalSourceAdapter {
  readonly sourceId: string;
  readonly label = "隔离本地增量事件目录";
  readonly isIsolatedAdapter = true;
  private readonly inboxDir: string;

  constructor(inboxDir: string, sourceId = "local-drop-dir", homeDir: string = os.homedir()) {
    const resolved = path.resolve(inboxDir);
    if (isMainPaseoHomePath(resolved, homeDir)) {
      throw new Error(`拒绝从主环境 ~/.paseo 读取增量来源：${resolved}`);
    }
    this.inboxDir = resolved;
    this.sourceId = sourceId;
  }

  async readSince(cursor: string | null): Promise<IncrementalSourceReadResult> {
    if (!fs.existsSync(this.inboxDir)) {
      return { signals: [], nextCursor: cursor ?? "", skippedEntries: [] };
    }
    const dirStat = fs.lstatSync(this.inboxDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error("收件目录必须是非符号链接的真实目录");
    }

    const entries = fs
      .readdirSync(this.inboxDir)
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .sort((a, b) => a.localeCompare(b));

    const signals: NormalizedSignal[] = [];
    const skippedEntries: Array<{ ref: string; reason: string }> = [];
    let nextCursor = cursor ?? "";

    for (const fileName of entries) {
      if (cursor && fileName.localeCompare(cursor) <= 0) {
        continue;
      }
      const fullPath = path.resolve(this.inboxDir, fileName);
      if (!fullPath.startsWith(`${this.inboxDir}${path.sep}`)) {
        skippedEntries.push({ ref: fileName, reason: "越界路径被拒绝" });
        continue;
      }
      try {
        const raw = readRegularBoundedUtf8(fullPath, MAX_SIGNAL_FILE_BYTES);
        const parsedJson = JSON.parse(raw) as unknown;
        const rawItems = Array.isArray(parsedJson) ? parsedJson : [parsedJson];
        for (const item of rawItems) {
          const parsed = normalizedSignalSchema.safeParse(item);
          if (!parsed.success) {
            skippedEntries.push({
              ref: fileName,
              reason: `结构校验失败：${parsed.error.issues[0]?.message ?? "invalid"}`,
            });
            continue;
          }
          signals.push(parsed.data);
        }
        nextCursor = fileName;
      } catch (err) {
        skippedEntries.push({
          ref: fileName,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { signals, nextCursor, skippedEntries };
  }
}

/** 宿主/内存事件流增量适配器（供 Paseo 生命周期或隔离回环事件桥直接注入增量信号） */
export class HostEventSourceAdapter implements IncrementalSourceAdapter {
  readonly sourceId: string;
  readonly label = "宿主受控增量事件流";
  readonly isIsolatedAdapter = true;
  private readonly queue: Array<{ seq: number; signal: NormalizedSignal }> = [];
  private seq = 0;

  constructor(sourceId = "host-event-stream") {
    this.sourceId = sourceId;
  }

  push(rawSignal: unknown): NormalizedSignal {
    const parsed = normalizedSignalSchema.parse(rawSignal);
    this.seq += 1;
    this.queue.push({ seq: this.seq, signal: parsed });
    return parsed;
  }

  async readSince(cursor: string | null): Promise<IncrementalSourceReadResult> {
    const lastSeq = cursor ? Number(cursor) || 0 : 0;
    const matched = this.queue.filter((entry) => entry.seq > lastSeq);
    const nextCursor =
      matched.length > 0 ? String(matched[matched.length - 1].seq) : String(lastSeq);
    return {
      signals: matched.map((m) => m.signal),
      nextCursor,
      skippedEntries: [],
    };
  }
}

export type DefaultSourceSignalPreset =
  | "paperboat_v18_release"
  | "paperboat_pr42_merged"
  | "paperboat_linxi_feedback"
  | "paperboat_v19_beta_noise"
  | "paperboat_old_forward_noise"
  | "paperboat_v19_ga_release"
  | "paperboat_v110_ga_release"
  | "paperboat_linxi_resolved"
  | "paperboat_linxi_still_failing"
  | "paperboat_user_manual_replied"
  | "vehicle_meeting_confirm"
  | "vehicle_freight_change"
  | "vehicle_dock_deadline"
  | "vehicle_dock_confirmed"
  | "insight_zhouye_label"
  | "insight_qixing_back_id";

/** 仅用于隔离测试与演示的合成增量信号预设工厂（全部虚构数据，无真实账号/业务数据） */
export function createDefaultSourceSignal(
  preset: DefaultSourceSignalPreset,
): NormalizedSignal {
  switch (preset) {
    case "paperboat_v18_release":
      return normalizedSignalSchema.parse({
        signalId: "sig-pb-v18-rel",
        matterId: "paperboat-export-blank-42",
        scenario: "release_followup",
        sourceKind: "release",
        sourceLabel: "隔离发布清单 · v1.8",
        sourceRef: "release:v1.8",
        projectLabel: "纸舟",
        issueRef: "#42",
        title: "纸舟正式版 v1.8 发布（不含 #42）",
        quote: "随包修复 #35、#38；正式版 v1.8 清单未包含 #42。",
        timestampIso: "2026-12-23T01:00:00.000Z",
        timestampLabel: "周一 09:00",
        statusTag: "ga_release",
        releaseChannel: "ga",
        releaseVersion: "v1.8",
        metadata: { includesIssue: false },
      });
    case "paperboat_pr42_merged":
      return normalizedSignalSchema.parse({
        signalId: "sig-pb-pr42-merged",
        matterId: "paperboat-export-blank-42",
        scenario: "release_followup",
        sourceKind: "github",
        sourceLabel: "隔离仓库 · PR #42",
        sourceRef: "pr:#42",
        projectLabel: "纸舟",
        issueRef: "#42",
        title: "#42 已合并，但 v1.8 不含修复",
        quote: "主分支已合入 PR #42（修复导出 PDF 尾页空白），等待随正式版发布。",
        timestampIso: "2026-12-24T08:40:00.000Z",
        timestampLabel: "周二 16:40",
        statusTag: "merged",
        releaseChannel: "merged_only",
        metadata: { includesIssue: true },
      });
    case "paperboat_linxi_feedback":
      return normalizedSignalSchema.parse({
        signalId: "sig-pb-linxi-mail",
        matterId: "paperboat-export-blank-42",
        scenario: "release_followup",
        sourceKind: "mail",
        sourceLabel: "隔离邮件 · 林溪",
        sourceRef: "mail:linxi-0920",
        projectLabel: "纸舟",
        issueRef: "#42",
        title: "林溪来信询问纸舟 v1.8 导出 PDF 尾页空白",
        quote: "我在纸舟 v1.8 上导出 PDF，最后一页是空白。上次说的 #42 现在修好了吗？",
        timestampIso: "2026-12-25T01:20:00.000Z",
        timestampLabel: "09:20",
        authorLabel: "林溪",
        statusTag: "reported",
        releaseChannel: "none",
        recipientTarget: "linxi@paperboat.example (隔离测试发件箱)",
      });
    case "paperboat_v19_beta_noise":
      return normalizedSignalSchema.parse({
        signalId: "sig-pb-v19-beta",
        matterId: "paperboat-export-blank-42",
        scenario: "release_followup",
        sourceKind: "release",
        sourceLabel: "隔离发布清单 · v1.9-beta.1",
        sourceRef: "release:v1.9-beta.1",
        projectLabel: "纸舟",
        issueRef: "#42",
        title: "v1.9-beta.1 内部测试版包含 #42",
        quote: "仅内部测试版 v1.9-beta.1 收录 #42，尚未正式可用。",
        timestampIso: "2026-12-25T03:00:00.000Z",
        timestampLabel: "11:00",
        statusTag: "beta",
        releaseChannel: "beta",
        releaseVersion: "v1.9-beta.1",
        metadata: { includesIssue: true },
      });
    case "paperboat_old_forward_noise":
      return normalizedSignalSchema.parse({
        signalId: "sig-pb-old-forward",
        matterId: "paperboat-export-blank-42",
        scenario: "release_followup",
        sourceKind: "mail",
        sourceLabel: "隔离邮件 · 旧转发副本",
        sourceRef: "mail:linxi-0920-fwd",
        projectLabel: "纸舟",
        issueRef: "#42",
        title: "Fwd: 林溪来信询问 #42",
        quote: "转发旧邮件：我在纸舟 v1.8 上导出 PDF，最后一页是空白。",
        timestampIso: "2026-12-25T03:15:00.000Z",
        timestampLabel: "11:15",
        statusTag: "reported",
        releaseChannel: "none",
        isForwardedOld: true,
      });
    case "paperboat_v19_ga_release":
      return normalizedSignalSchema.parse({
        signalId: "sig-pb-v19-ga",
        matterId: "paperboat-export-blank-42",
        scenario: "release_followup",
        sourceKind: "release",
        sourceLabel: "隔离发布清单 · v1.9 正式版",
        sourceRef: "release:v1.9",
        projectLabel: "纸舟",
        issueRef: "#42",
        title: "v1.9 正式版收录 #42",
        quote: "纸舟正式版 v1.9（14:00）已正式发布，收录 PR #42（修复导出 PDF 尾页空白）。",
        timestampIso: "2026-12-25T06:00:00.000Z",
        timestampLabel: "14:00",
        statusTag: "ga_release",
        releaseChannel: "ga",
        releaseVersion: "v1.9",
        recipientTarget: "linxi@paperboat.example (隔离测试发件箱)",
        metadata: { includesIssue: true },
      });
    case "paperboat_v110_ga_release":
      return normalizedSignalSchema.parse({
        signalId: "sig-pb-v110-ga",
        matterId: "paperboat-export-blank-49",
        scenario: "release_followup",
        sourceKind: "release",
        sourceLabel: "隔离发布清单 · v1.10 正式版",
        sourceRef: "release:v1.10",
        projectLabel: "纸舟",
        issueRef: "#49",
        title: "v1.10 正式版收录 #49",
        quote: "纸舟正式版 v1.10 已正式发布，收录 PR #49（修复目录页导出空白）。",
        timestampIso: "2026-12-27T06:00:00.000Z",
        timestampLabel: "周日 14:00",
        statusTag: "ga_release",
        releaseChannel: "ga",
        releaseVersion: "v1.10",
        recipientTarget: "linxi@paperboat.example (隔离测试发件箱)",
        metadata: { includesIssue: true },
      });
    case "paperboat_linxi_resolved":
      return normalizedSignalSchema.parse({
        signalId: "sig-pb-linxi-ok",
        matterId: "paperboat-export-blank-42",
        scenario: "release_followup",
        sourceKind: "mail",
        sourceLabel: "隔离邮件 · 林溪回复",
        sourceRef: "mail:linxi-resolved",
        projectLabel: "纸舟",
        issueRef: "#42",
        title: "林溪确认原文件导出正常",
        quote: "刚升到纸舟 v1.9 用原文件导出试过了，尾页空白已经没有了，谢谢！",
        timestampIso: "2026-12-26T02:30:00.000Z",
        timestampLabel: "次日 10:30",
        authorLabel: "林溪",
        statusTag: "resolved",
        releaseChannel: "none",
      });
    case "paperboat_linxi_still_failing":
      return normalizedSignalSchema.parse({
        signalId: "sig-pb-linxi-again",
        matterId: "paperboat-export-blank-42",
        scenario: "release_followup",
        sourceKind: "mail",
        sourceLabel: "隔离邮件 · 林溪回复",
        sourceRef: "mail:linxi-still-blank",
        projectLabel: "纸舟",
        issueRef: "#42",
        title: "林溪反馈原文件仍有空白页",
        quote: "升到 v1.9 后试了原文件，最后一页还是多出一张空白页。",
        timestampIso: "2026-12-26T02:35:00.000Z",
        timestampLabel: "次日 10:35",
        authorLabel: "林溪",
        statusTag: "still_failing",
        releaseChannel: "none",
      });
    case "paperboat_user_manual_replied":
      return normalizedSignalSchema.parse({
        signalId: "sig-pb-user-manual",
        matterId: "paperboat-export-blank-42",
        scenario: "release_followup",
        sourceKind: "mail",
        sourceLabel: "隔离发件同步 · 本人",
        sourceRef: "mail:self-manual-reply",
        projectLabel: "纸舟",
        issueRef: "#42",
        title: "本人已在原邮件手动回复林溪",
        quote: "你已于 14:02 在原邮件线程手动回复林溪升级至 v1.9。",
        timestampIso: "2026-12-25T06:02:00.000Z",
        timestampLabel: "14:02",
        authorLabel: "本人",
        statusTag: "manual_replied",
        releaseChannel: "none",
      });
    case "vehicle_meeting_confirm":
      return normalizedSignalSchema.parse({
        signalId: "sig-veh-meeting",
        matterId: "south-dock-lh63",
        scenario: "deadline_prefill",
        sourceKind: "venue",
        sourceLabel: "隔离会务确认",
        sourceRef: "venue:lh63-orig",
        projectLabel: "南库调度",
        issueRef: "LH-63",
        title: "会务确认南库 LH-63 原车尾号 2806",
        quote: "会务确认：南库 LH-63，原车尾号 2806。",
        timestampIso: "2026-12-25T05:00:00.000Z",
        timestampLabel: "13:00",
        statusTag: "reported",
        metadata: { dock: "南库", tripNo: "LH-63", oldTail: "2806" },
      });
    case "vehicle_freight_change":
      return normalizedSignalSchema.parse({
        signalId: "sig-veh-freight",
        matterId: "south-dock-lh63",
        scenario: "deadline_prefill",
        sourceKind: "logistics",
        sourceLabel: "隔离货运回执",
        sourceRef: "logistics:lh63-change",
        projectLabel: "南库调度",
        issueRef: "LH-63",
        title: "货运回执：LH-63 换车尾号 9201（场馆不联动）",
        quote: "货运回执：13:58 换为尾号 9201，场馆白名单不联动，需本人核对登记。",
        timestampIso: "2026-12-25T05:58:00.000Z",
        timestampLabel: "13:58",
        statusTag: "plate_changed",
        metadata: { dock: "南库", tripNo: "LH-63", newTail: "9201", hasFullPlate: false },
      });
    case "vehicle_dock_deadline":
      return normalizedSignalSchema.parse({
        signalId: "sig-veh-deadline",
        matterId: "south-dock-lh63",
        scenario: "deadline_prefill",
        sourceKind: "venue",
        sourceLabel: "隔离南库公告",
        sourceRef: "venue:deadline-1435",
        projectLabel: "南库调度",
        issueRef: "LH-63",
        title: "南库公告：14:35 封存白名单",
        quote: "南库公告：14:35 封存名单，车牌不符无法进场。",
        timestampIso: "2026-12-25T05:59:00.000Z",
        timestampLabel: "13:59",
        statusTag: "deadline_notice",
        deadlineIso: "2026-12-25T06:35:00.000Z",
        metadata: { dock: "南库", tripNo: "LH-63", sealTimeLabel: "14:35" },
      });
    case "vehicle_dock_confirmed":
      return normalizedSignalSchema.parse({
        signalId: "sig-veh-confirmed",
        matterId: "south-dock-lh63",
        scenario: "deadline_prefill",
        sourceKind: "venue",
        sourceLabel: "隔离南库回执",
        sourceRef: "venue:lh63-ok",
        projectLabel: "南库调度",
        issueRef: "LH-63",
        title: "南库回执确认 LH-63 尾号 9201 白名单已更新",
        quote: "14:12 南库回执确认 LH-63 尾号为 9201，白名单已更新。",
        timestampIso: "2026-12-25T06:12:00.000Z",
        timestampLabel: "14:12",
        statusTag: "venue_confirmed",
        metadata: { dock: "南库", tripNo: "LH-63", newTail: "9201" },
      });
    case "insight_zhouye_label":
      return normalizedSignalSchema.parse({
        signalId: "sig-ins-zhouye",
        matterId: "onboarding-label-tip",
        scenario: "gentle_insight",
        sourceKind: "feedback",
        sourceLabel: "隔离反馈 · 周野",
        sourceRef: "feedback:zhouye-label",
        projectLabel: "展品交接",
        issueRef: "贴标提示",
        title: "周野提到装箱时才知道每件作品要一物一签",
        quote: "周野反馈：装箱时才知道每件作品要单独贴一张标签，不是每箱一张。",
        timestampIso: "2026-12-25T04:10:00.000Z",
        timestampLabel: "12:10",
        authorLabel: "周野",
        statusTag: "workflow_friction",
      });
    case "insight_qixing_back_id":
      return normalizedSignalSchema.parse({
        signalId: "sig-ins-qixing",
        matterId: "onboarding-label-tip",
        scenario: "gentle_insight",
        sourceKind: "feedback",
        sourceLabel: "隔离反馈 · 齐星",
        sourceRef: "feedback:qixing-back-id",
        projectLabel: "展品交接",
        issueRef: "贴标提示",
        title: "齐星提到交件才知道背面编号，且审核页只写了「审核通过」",
        quote: "齐星反馈：交件时才知道每幅作品背面要贴对应编号；结果页只写了「审核通过」。",
        timestampIso: "2026-12-25T04:40:00.000Z",
        timestampLabel: "12:40",
        authorLabel: "齐星",
        statusTag: "workflow_friction",
      });
  }
}
