import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { ArtifactRef, NormalizedSignal } from "../shared/v1-types";
import { isMainPaseoHomePath } from "./store";

export interface PdfRetestInput {
  readonly matterId: string;
  readonly baselineVersion?: string;
  readonly releaseVersion: string;
  readonly operationId: string;
  readonly fixtureVariant?: "fixed" | "still_blank";
  readonly nowIso: string;
}

export interface PdfRetestResult {
  readonly passed: boolean;
  readonly baselineVersion: string;
  readonly releaseVersion: string;
  readonly v18TrailingBlankPages: number;
  readonly candidateTrailingBlankPages: number;
  readonly summary: string;
  readonly detail: string;
  readonly artifactPath: string;
  readonly artifact: ArtifactRef;
}

export interface TestOutboxDeliverInput {
  readonly operationId: string;
  readonly hostId: string;
  readonly agentId: string;
  readonly matterId: string;
  readonly evidenceVersion: number;
  readonly releaseVersion?: string;
  readonly target: string;
  readonly body: string;
  readonly nowIso: string;
  readonly receiptMode?: "normal" | "unknown_after_write" | "unknown_without_write";
}

export interface TestOutboxDeliverResult {
  readonly receiptStatus: "verified" | "unknown";
  readonly outboxPath: string | null;
  readonly bodySha256: string;
  readonly readBackVerified: boolean;
  readonly artifact: ArtifactRef | null;
  readonly detail: string;
}

export interface TestOutboxReconcileResult {
  readonly found: boolean;
  readonly verified: boolean;
  readonly outboxPath: string | null;
  readonly detail: string;
}

export interface VehiclePrefillInput {
  readonly matterId: string;
  readonly operationId: string;
  readonly signals: ReadonlyArray<NormalizedSignal>;
  readonly nowIso: string;
}

export interface VehiclePrefillResult {
  readonly submitted: false;
  readonly missingFields: ReadonlyArray<string>;
  readonly summary: string;
  readonly artifactPath: string;
  readonly artifact: ArtifactRef;
}

export interface InsightArtifactInput {
  readonly matterId: string;
  readonly operationId: string;
  readonly mode: "mockup" | "brief";
  readonly signals: ReadonlyArray<NormalizedSignal>;
  readonly nowIso: string;
}

export interface InsightArtifactResult {
  readonly ticketCreated: false;
  readonly artifactPath: string;
  readonly artifact: ArtifactRef;
  readonly previewText: string;
}

export interface ControlledHandoffInput {
  readonly matterId: string;
  readonly operationId: string;
  readonly goal: string;
  readonly evidenceQuotes: ReadonlyArray<string>;
  readonly singleQuestion: string | null;
  readonly nowIso: string;
}

export interface ControlledHandoffResult {
  readonly createdAgents: 0;
  readonly createdTickets: 0;
  readonly artifactPath: string;
  readonly artifact: ArtifactRef;
  readonly summary: string;
}

/** 可替换的受限白名单动作工具注册表（外部载荷严禁指定命令、任意工具或路径） */
export interface ActionToolRegistry {
  readonly registryId: string;
  readonly isolatedRootDir: string;
  runPdfBlankPageRetest(input: PdfRetestInput): Promise<PdfRetestResult>;
  deliverToIsolatedTestOutbox(input: TestOutboxDeliverInput): Promise<TestOutboxDeliverResult>;
  reconcileIsolatedTestOutbox(input: {
    readonly operationId: string;
    readonly matterId: string;
    readonly evidenceVersion: number;
    readonly target: string;
    readonly expectedBodySha256?: string | null;
  }): Promise<TestOutboxReconcileResult>;
  runVehicleDispatchPrefill(input: VehiclePrefillInput): Promise<VehiclePrefillResult>;
  generateInsightArtifact(input: InsightArtifactInput): Promise<InsightArtifactResult>;
  composeControlledHandoff(input: ControlledHandoffInput): Promise<ControlledHandoffResult>;
}

const outboxRecordSchema = z.object({
  channel: z.literal("ISOLATED_TEST_OUTBOX_ONLY"),
  operationId: z.string().min(1),
  hostId: z.string().min(1),
  agentId: z.string().min(1),
  matterId: z.string().min(1),
  evidenceVersion: z.number().int().positive(),
  releaseVersion: z.string().min(1).optional(),
  target: z.string().min(1),
  body: z.string().min(1),
  bodySha256: z.string().min(1),
  writtenAt: z.string().min(1),
});

export function sha256Text(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function sanitizeVersionToken(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/\.{2,}/g, "_").replace(/^\.+/, "").slice(0, 32);
  if (!cleaned) {
    throw new Error("非法版本标识符");
  }
  return cleaned;
}

function sanitizeFileToken(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  if (!cleaned) {
    throw new Error("非法文件名标识符");
  }
  return cleaned;
}

function assertInsideIsolatedDir(rootDir: string, candidatePath: string, homeDir = os.homedir()): string {
  const resolvedRoot = path.resolve(rootDir);
  if (isMainPaseoHomePath(resolvedRoot, homeDir)) {
    throw new Error(`拒绝在主环境 ~/.paseo 下执行隔离工具：${resolvedRoot}`);
  }
  const resolvedTarget = path.resolve(candidatePath);
  if (
    resolvedTarget !== resolvedRoot &&
    !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)
  ) {
    throw new Error(`路径越界被拒绝：${resolvedTarget}`);
  }
  return resolvedTarget;
}

function writeAtomicIsolatedFile(rootDir: string, targetPath: string, content: string): { path: string; sha256: string } {
  const safePath = assertInsideIsolatedDir(rootDir, targetPath);
  fs.mkdirSync(path.dirname(safePath), { recursive: true });
  const tmpPath = `${safePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, safePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  return { path: safePath, sha256: sha256Text(content) };
}

/** 真实分页检测逻辑：统计模拟导出文档页数组中末尾连续空白页数量 */
function countTrailingBlankPages(pages: ReadonlyArray<{ readonly pageNo: number; readonly content: string }>): number {
  let blank = 0;
  for (let i = pages.length - 1; i >= 0; i -= 1) {
    if (pages[i].content.trim().length === 0) {
      blank += 1;
    } else {
      break;
    }
  }
  return blank;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * 默认隔离受限白名单动作工具实现：
 * - 所有输入样本、报告产物、预填草稿、页面样稿、开发简报、测试发件箱均真实写入 `isolatedDataDir`；
 * - 绝不执行外部 shell、绝不触碰 `~/.paseo`、绝不外发真实邮件或创建真实工单/Agent。
 */
export function createDefaultActionToolRegistry(options: {
  readonly isolatedDataDir: string;
  readonly homeDir?: string;
}): ActionToolRegistry {
  const homeDir = options.homeDir ?? os.homedir();
  const isolatedRootDir = assertInsideIsolatedDir(
    options.isolatedDataDir,
    options.isolatedDataDir,
    homeDir,
  );

  return {
    registryId: "isolated-whitelisted-action-tools-v1",
    isolatedRootDir,

    async runPdfBlankPageRetest(input: PdfRetestInput): Promise<PdfRetestResult> {
      const sampleDir = assertInsideIsolatedDir(
        isolatedRootDir,
        path.join(isolatedRootDir, "sandbox", "samples"),
        homeDir,
      );
      fs.mkdirSync(sampleDir, { recursive: true });

      const baselineVersion = (input.baselineVersion?.trim() || "v1.8").trim();
      const candidateVersion = input.releaseVersion.trim();

      const writeFailureReport = (
        failureReason: string,
        summary: string,
        detail: string,
        v18Blank = 0,
        candBlank = 0,
      ): PdfRetestResult => {
        const reportPayload = {
          tool: "pdf_blank_page_retest",
          isolated: true,
          matterId: input.matterId,
          operationId: input.operationId,
          baselineVersion,
          releaseVersion: candidateVersion,
          fixtureVariant: input.fixtureVariant ?? "verified_catalog",
          passed: false,
          failureReason,
          v18TrailingBlankPages: v18Blank,
          candidateTrailingBlankPages: candBlank,
          summary,
          detail,
          checkedAt: input.nowIso,
        };
        const reportFile = writeAtomicIsolatedFile(
          isolatedRootDir,
          path.join(
            isolatedRootDir,
            "artifacts",
            `retest-${sanitizeFileToken(input.matterId)}-${sanitizeFileToken(input.operationId)}.json`,
          ),
          JSON.stringify(reportPayload, null, 2),
        );
        const relPath = path.relative(isolatedRootDir, reportFile.path);
        return {
          passed: false,
          baselineVersion,
          releaseVersion: candidateVersion,
          v18TrailingBlankPages: v18Blank,
          candidateTrailingBlankPages: candBlank,
          summary,
          detail,
          artifactPath: reportFile.path,
          artifact: {
            id: `art-retest-${sanitizeFileToken(input.operationId)}`,
            kind: "retest_report",
            label: `隔离复测报告（${candidateVersion || "未知版本"} · 失败）`,
            relativePath: relPath,
            sha256: reportFile.sha256,
            createdAt: input.nowIso,
            previewText: `${summary} ${detail}`,
          },
        };
      };

      // 1) 硬守卫：禁止空版本或同版本自比（例如 v1.8 对 v1.8）
      if (!candidateVersion || candidateVersion === baselineVersion) {
        return writeFailureReport(
          "self_comparison_or_missing_version",
          `复测止步：候选版本（${candidateVersion || "空"}）与基线版本（${baselineVersion}）无效或相同，禁止自比通过。`,
          `必须提供不同于基线 ${baselineVersion} 的目标正式版样本。`,
        );
      }

      // 2) 仅允许独立可核验、绑定到具体版本的脱敏样本（拒绝为未知版本默认伪造通过样本）
      const VERIFIED_VERSION_SAMPLES: Readonly<
        Record<string, ReadonlyArray<{ readonly pageNo: number; readonly content: string }>>
      > = {
        "v1.8": [
          { pageNo: 1, content: "纸舟脱敏样本第 1 页：正文段落 A" },
          { pageNo: 2, content: "纸舟脱敏样本第 2 页：正文结尾段落 B（含末尾分页边界）" },
          { pageNo: 3, content: "   " },
        ],
        "v1.9": [
          { pageNo: 1, content: "纸舟脱敏样本第 1 页：正文段落 A" },
          { pageNo: 2, content: "纸舟脱敏样本第 2 页：正文结尾段落 B（v1.9 末尾空页已消除）" },
        ],
        "v1.10": [
          { pageNo: 1, content: "纸舟脱敏样本第 1 页：目录与正文段落 A" },
          { pageNo: 2, content: "纸舟脱敏样本第 2 页：正文结尾段落 B（v1.10 末尾空页已消除）" },
        ],
      };

      const baselinePages = VERIFIED_VERSION_SAMPLES[baselineVersion];
      const knownCandPages = VERIFIED_VERSION_SAMPLES[candidateVersion];
      if (!baselinePages || !knownCandPages) {
        return writeFailureReport(
          "missing_verifiable_sample",
          `复测止步：缺少绑定到 ${baselineVersion} / ${candidateVersion} 的可核验隔离样本，拒绝默认判通过。`,
          `未找到版本 ${candidateVersion} 的独立核验样本文件。`,
        );
      }

      const candidatePages =
        input.fixtureVariant === "still_blank"
          ? [
              { pageNo: 1, content: "纸舟脱敏样本第 1 页：正文段落 A" },
              { pageNo: 2, content: "纸舟脱敏样本第 2 页：正文结尾段落 B（仍触发尾页分节空页）" },
              { pageNo: 3, content: "" },
            ]
          : knownCandPages;

      const baselineSample = {
        engineVersion: baselineVersion,
        sampleId: "sanitized-doc-001",
        pages: baselinePages,
      };
      const candidateSample = {
        engineVersion: candidateVersion,
        sampleId: "sanitized-doc-001",
        pages: candidatePages,
      };

      const baseSampleFile = writeAtomicIsolatedFile(
        isolatedRootDir,
        path.join(
          sampleDir,
          `${sanitizeFileToken(input.matterId)}-${sanitizeVersionToken(baselineVersion)}.sample.json`,
        ),
        JSON.stringify(baselineSample, null, 2),
      );
      const candSampleFile = writeAtomicIsolatedFile(
        isolatedRootDir,
        path.join(
          sampleDir,
          `${sanitizeFileToken(input.matterId)}-${sanitizeVersionToken(candidateVersion)}.sample.json`,
        ),
        JSON.stringify(candidateSample, null, 2),
      );

      // 3) 从磁盘真实读回两个独立版本样本并核对版本标识与尾页空白
      const readBase = JSON.parse(fs.readFileSync(baseSampleFile.path, "utf8")) as typeof baselineSample;
      const readCand = JSON.parse(fs.readFileSync(candSampleFile.path, "utf8")) as typeof candidateSample;
      if (
        readBase.engineVersion !== baselineVersion ||
        readCand.engineVersion !== candidateVersion ||
        readBase.engineVersion === readCand.engineVersion
      ) {
        return writeFailureReport(
          "sample_version_mismatch",
          `复测止步：样本读回版本（${readBase.engineVersion} vs ${readCand.engineVersion}）与目标不匹配。`,
          "样本版本核验未通过。",
        );
      }

      const v18Blank = countTrailingBlankPages(readBase.pages);
      const candBlank = countTrailingBlankPages(readCand.pages);
      const passed = v18Blank > 0 && candBlank === 0;

      const summary = passed
        ? `${baselineVersion} 末尾多出 ${v18Blank} 页空白，${candidateVersion} 未再多出空白页（${readCand.pages.length} 页正常结束）。`
        : `${candidateVersion} 仍多出 ${candBlank} 页空白（与 ${baselineVersion} 同现尾页空白），已暂停后续投递。`;
      const detail = `同一样本（sanitized-doc-001）对照：${baselineVersion} 总页数 ${readBase.pages.length}（尾页空白 ${v18Blank}），${candidateVersion} 总页数 ${readCand.pages.length}（尾页空白 ${candBlank}）。`;

      const reportPayload = {
        tool: "pdf_blank_page_retest",
        isolated: true,
        matterId: input.matterId,
        operationId: input.operationId,
        baselineVersion,
        releaseVersion: candidateVersion,
        fixtureVariant: input.fixtureVariant ?? "verified_catalog",
        passed,
        v18TrailingBlankPages: v18Blank,
        candidateTrailingBlankPages: candBlank,
        summary,
        detail,
        checkedAt: input.nowIso,
      };

      const reportFile = writeAtomicIsolatedFile(
        isolatedRootDir,
        path.join(
          isolatedRootDir,
          "artifacts",
          `retest-${sanitizeFileToken(input.matterId)}-${sanitizeFileToken(input.operationId)}.json`,
        ),
        JSON.stringify(reportPayload, null, 2),
      );

      const relPath = path.relative(isolatedRootDir, reportFile.path);
      return {
        passed,
        baselineVersion,
        releaseVersion: candidateVersion,
        v18TrailingBlankPages: v18Blank,
        candidateTrailingBlankPages: candBlank,
        summary,
        detail,
        artifactPath: reportFile.path,
        artifact: {
          id: `art-retest-${sanitizeFileToken(input.operationId)}`,
          kind: "retest_report",
          label: `隔离复测报告（${candidateVersion} · ${passed ? "通过" : "失败"}）`,
          relativePath: relPath,
          sha256: reportFile.sha256,
          createdAt: input.nowIso,
          previewText: `${summary} ${detail}`,
        },
      };
    },

    async deliverToIsolatedTestOutbox(
      input: TestOutboxDeliverInput,
    ): Promise<TestOutboxDeliverResult> {
      const bodySha256 = sha256Text(input.body);
      const outboxFilePath = assertInsideIsolatedDir(
        isolatedRootDir,
        path.join(isolatedRootDir, "outbox", `${sanitizeFileToken(input.operationId)}.json`),
        homeDir,
      );

      if (input.receiptMode === "unknown_without_write") {
        return {
          receiptStatus: "unknown",
          outboxPath: null,
          bodySha256,
          readBackVerified: false,
          artifact: null,
          detail: "隔离测试发件箱调用回执丢失（未拿到确认），已止步等待只读核对，严禁重发。",
        };
      }

      const payload = {
        channel: "ISOLATED_TEST_OUTBOX_ONLY" as const,
        operationId: input.operationId,
        hostId: input.hostId,
        agentId: input.agentId,
        matterId: input.matterId,
        evidenceVersion: input.evidenceVersion,
        ...(input.releaseVersion ? { releaseVersion: input.releaseVersion } : {}),
        target: input.target,
        body: input.body,
        bodySha256,
        writtenAt: input.nowIso,
      };

      const written = writeAtomicIsolatedFile(
        isolatedRootDir,
        outboxFilePath,
        JSON.stringify(payload, null, 2),
      );

      if (input.receiptMode === "unknown_after_write") {
        return {
          receiptStatus: "unknown",
          outboxPath: written.path,
          bodySha256,
          readBackVerified: false,
          artifact: null,
          detail: "隔离测试发件箱回执超时/丢失，已止步并禁止重发，等待只读核对发件记录。",
        };
      }

      // 权威读回验证：重新读取刚落盘文件，严格核对 channel/target/matterId/evidenceVersion/bodySha256
      const readRaw = fs.readFileSync(written.path, "utf8");
      const parsed = outboxRecordSchema.safeParse(JSON.parse(readRaw));
      const readBackVerified = Boolean(
        parsed.success &&
          parsed.data.operationId === input.operationId &&
          parsed.data.matterId === input.matterId &&
          parsed.data.evidenceVersion === input.evidenceVersion &&
          (!input.releaseVersion || parsed.data.releaseVersion === input.releaseVersion) &&
          parsed.data.target === input.target &&
          parsed.data.bodySha256 === bodySha256,
      );

      if (!readBackVerified) {
        return {
          receiptStatus: "unknown",
          outboxPath: written.path,
          bodySha256,
          readBackVerified: false,
          artifact: null,
          detail: "测试发件箱权威读回校验未通过，已暂停并禁止自动重发。",
        };
      }

      const relPath = path.relative(isolatedRootDir, written.path);
      return {
        receiptStatus: "verified",
        outboxPath: written.path,
        bodySha256,
        readBackVerified: true,
        artifact: {
          id: `art-outbox-${sanitizeFileToken(input.operationId)}`,
          kind: "test_outbox",
          label: `隔离测试发件箱回执（${input.target}）`,
          relativePath: relPath,
          sha256: written.sha256,
          createdAt: input.nowIso,
          previewText: `已写入隔离测试发件箱并权威读回核实（channel=ISOLATED_TEST_OUTBOX_ONLY，版本 v${input.evidenceVersion}）。`,
        },
        detail: `已写入隔离测试发件箱并完成权威读回验证（目标：${input.target}，版本 v${input.evidenceVersion}）。`,
      };
    },

    async reconcileIsolatedTestOutbox(input): Promise<TestOutboxReconcileResult> {
      const outboxDir = assertInsideIsolatedDir(
        isolatedRootDir,
        path.join(isolatedRootDir, "outbox"),
        homeDir,
      );
      if (!fs.existsSync(outboxDir)) {
        return {
          found: false,
          verified: false,
          outboxPath: null,
          detail: "只读核对隔离测试发件箱：尚无任何落盘记录，继续停在待核实态且不自动重发。",
        };
      }
      const candidatePath = assertInsideIsolatedDir(
        isolatedRootDir,
        path.join(outboxDir, `${sanitizeFileToken(input.operationId)}.json`),
        homeDir,
      );
      if (!fs.existsSync(candidatePath)) {
        return {
          found: false,
          verified: false,
          outboxPath: null,
          detail: `只读核对隔离测试发件箱：未找到操作 ${input.operationId} 对应文件，保持止步不重发。`,
        };
      }
      const raw = fs.readFileSync(candidatePath, "utf8");
      const parsed = outboxRecordSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        return {
          found: true,
          verified: false,
          outboxPath: candidatePath,
          detail: "只读核对发现测试箱记录结构异常，保持止步不重发。",
        };
      }
      const matches =
        parsed.data.matterId === input.matterId &&
        parsed.data.evidenceVersion === input.evidenceVersion &&
        parsed.data.target === input.target &&
        (!input.expectedBodySha256 || parsed.data.bodySha256 === input.expectedBodySha256);

      return {
        found: true,
        verified: matches,
        outboxPath: candidatePath,
        detail: matches
          ? "只读核对确认：隔离测试发件箱已存在同一目标与正文的落盘记录，无需重发，已转入等对方反馈。"
          : "只读核对发现目标或正文摘要不一致，保持止步不重发。",
      };
    },

    async runVehicleDispatchPrefill(
      input: VehiclePrefillInput,
    ): Promise<VehiclePrefillResult> {
      const dock =
        input.signals
          .map((s) => (typeof s.metadata?.dock === "string" ? s.metadata.dock : ""))
          .find(Boolean) || "南库";
      const tripNo =
        input.signals
          .map((s) => (typeof s.metadata?.tripNo === "string" ? s.metadata.tripNo : ""))
          .find(Boolean) || "LH-63";
      const oldTail =
        input.signals
          .map((s) => (typeof s.metadata?.oldTail === "string" ? s.metadata.oldTail : ""))
          .find(Boolean) || "2806";
      const newTail =
        input.signals
          .map((s) => (typeof s.metadata?.newTail === "string" ? s.metadata.newTail : ""))
          .find(Boolean) || "9201";
      const fullPlate =
        input.signals
          .map((s) => (typeof s.metadata?.fullPlate === "string" ? s.metadata.fullPlate : ""))
          .find(Boolean) || null;

      const missingFields = fullPlate ? [] : ["full_license_plate"];
      const summary = fullPlate
        ? `${tripNo} 原单已定位（${dock}），已备好完整变更草稿，等待本人最终提交。`
        : `只缺完整车牌：${tripNo} 原单已定位，场地（${dock}）与车次已预填，尾号由 ${oldTail} 变更为 ${newTail}；调度单仍只有尾号，严禁自动提交。`;

      const draftPayload = {
        tool: "vehicle_dispatch_prefill",
        isolated: true,
        submitted: false as const,
        matterId: input.matterId,
        operationId: input.operationId,
        prefilledFields: {
          dock,
          tripNo,
          previousPlateTail: oldTail,
          newPlateTail: newTail,
          fullLicensePlate: fullPlate,
        },
        missingFields,
        evidenceSignalIds: input.signals.map((s) => s.signalId),
        createdAt: input.nowIso,
      };

      const written = writeAtomicIsolatedFile(
        isolatedRootDir,
        path.join(
          isolatedRootDir,
          "artifacts",
          `prefill-${sanitizeFileToken(input.matterId)}-${sanitizeFileToken(input.operationId)}.json`,
        ),
        JSON.stringify(draftPayload, null, 2),
      );
      const relPath = path.relative(isolatedRootDir, written.path);

      return {
        submitted: false,
        missingFields,
        summary,
        artifactPath: written.path,
        artifact: {
          id: `art-prefill-${sanitizeFileToken(input.operationId)}`,
          kind: "prefill_draft",
          label: `临期预填草稿（${tripNo} · 未提交）`,
          relativePath: relPath,
          sha256: written.sha256,
          createdAt: input.nowIso,
          previewText: summary,
        },
      };
    },

    async generateInsightArtifact(
      input: InsightArtifactInput,
    ): Promise<InsightArtifactResult> {
      const quotes = input.signals.map((s) => ({
        signalId: s.signalId,
        sourceLabel: s.sourceLabel,
        quote: s.quote,
      }));
      if (input.mode === "mockup") {
        const html = [
          "<!doctype html>",
          '<html lang="zh-CN">',
          "<head><meta charset=\"utf-8\" /><title>审核通过页提示样稿（余光隔离产物）</title>",
          "<style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;max-width:560px;margin:32px auto;padding:0 16px;color:#1f2328;} .card{border:1px solid #d0d7de;border-radius:12px;padding:18px;background:#fff;} .badge{display:inline-block;padding:3px 10px;border-radius:999px;background:#dafbe1;color:#116329;font-size:12px;font-weight:600;} .note{margin-top:12px;font-size:12px;color:#57606a;} ul{padding-left:20px;line-height:1.7;}</style>",
          "</head>",
          "<body>",
          '<div class="card">',
          '<span class="badge">审核通过</span>',
          "<h2>装箱前，再检查两件事</h2>",
          "<ul>",
          "<li>☐ 每件作品单独贴一张标签，不是每箱一张。</li>",
          "<li>☐ 在每幅作品背面贴好对应编号。</li>",
          "</ul>",
          '<p class="note">样稿说明：基于现有两条隔离反馈生成；发布前需向会务核实适用范围。未创建工单。</p>',
          "<h3>证据出处</h3>",
          "<ul>",
          ...quotes.map(
            (q) =>
              `<li><strong>${escapeHtml(q.sourceLabel)}</strong> (${escapeHtml(q.signalId)}): ${escapeHtml(q.quote)}</li>`,
          ),
          "</ul>",
          "</div>",
          "</body></html>",
        ].join("\n");

        const written = writeAtomicIsolatedFile(
          isolatedRootDir,
          path.join(
            isolatedRootDir,
            "artifacts",
            `mockup-${sanitizeFileToken(input.matterId)}-${sanitizeFileToken(input.operationId)}.html`,
          ),
          html,
        );
        const relPath = path.relative(isolatedRootDir, written.path);
        const previewText =
          "【审核通过】装箱前，再检查两件事：① 每件作品单独贴一张标签，不是每箱一张；② 在每幅作品背面贴好对应编号。（样稿 · 发布前需向会务核实适用范围，未建单）";
        return {
          ticketCreated: false,
          artifactPath: written.path,
          previewText,
          artifact: {
            id: `art-mockup-${sanitizeFileToken(input.operationId)}`,
            kind: "page_mockup",
            label: "可查看页面样稿（HTML · 未建单）",
            relativePath: relPath,
            sha256: written.sha256,
            createdAt: input.nowIso,
            previewText,
          },
        };
      }

      // mode === "brief"
      const md = [
        "# 开发简报草稿（余光隔离产物 · 尚未建单）",
        "",
        `- 事项标识：\`${input.matterId}\``,
        `- 生成时间：${input.nowIso}`,
        "- 建单状态：**未建单**（需人工核实适用范围后再决定是否排期）",
        "",
        "## 改动范围",
        "- 只改审核结果页，在适用展品的「审核通过」状态下展示两条装箱前核对提示。",
        "- 非适用展品不展示；不增加必填项或额外确认步骤。",
        "",
        "## 待核实前提（不凭空补事实）",
        "- 需向会务核实「一物一签」与「作品背面编号」适用的展品范围。",
        "",
        "## 原始证据引用",
        ...quotes.map((q) => `- [${q.signalId}] ${q.sourceLabel}：${q.quote}`),
        "",
      ].join("\n");

      const written = writeAtomicIsolatedFile(
        isolatedRootDir,
        path.join(
          isolatedRootDir,
          "artifacts",
          `brief-${sanitizeFileToken(input.matterId)}-${sanitizeFileToken(input.operationId)}.md`,
        ),
        md,
      );
      const relPath = path.relative(isolatedRootDir, written.path);
      const previewText =
        "开发简报草稿：只改审核结果页，在适用展品的通过状态下展示清单；非适用展品不展示，不增加必填项或确认步骤。尚未建单。";
      return {
        ticketCreated: false,
        artifactPath: written.path,
        previewText,
        artifact: {
          id: `art-brief-${sanitizeFileToken(input.operationId)}`,
          kind: "dev_brief",
          label: "开发简报草稿（Markdown · 未建单）",
          relativePath: relPath,
          sha256: written.sha256,
          createdAt: input.nowIso,
          previewText,
        },
      };
    },

    async composeControlledHandoff(
      input: ControlledHandoffInput,
    ): Promise<ControlledHandoffResult> {
      const payload = {
        tool: "controlled_handoff_composer",
        isolated: true,
        readOnly: true,
        createdAgents: 0 as const,
        createdTickets: 0 as const,
        matterId: input.matterId,
        operationId: input.operationId,
        goal: input.goal,
        singleMissingQuestion: input.singleQuestion,
        evidenceQuotes: input.evidenceQuotes,
        constraints: [
          "仅基于已核验的脱敏证据继续只读排查或由用户显式发起实施",
          "不得在开发测试中自动创建 Agent、提交代码或建单",
        ],
        createdAt: input.nowIso,
      };
      const written = writeAtomicIsolatedFile(
        isolatedRootDir,
        path.join(
          isolatedRootDir,
          "artifacts",
          `handoff-${sanitizeFileToken(input.matterId)}-${sanitizeFileToken(input.operationId)}.json`,
        ),
        JSON.stringify(payload, null, 2),
      );
      const relPath = path.relative(isolatedRootDir, written.path);
      const summary = input.singleQuestion
        ? `已生成受控只读交接包（未创建任何 Agent 或工单），缺一项信息：「${input.singleQuestion}」`
        : "已生成受控只读交接包（未创建任何 Agent 或工单），等待用户决定下一步。";
      return {
        createdAgents: 0,
        createdTickets: 0,
        artifactPath: written.path,
        summary,
        artifact: {
          id: `art-handoff-${sanitizeFileToken(input.operationId)}`,
          kind: "handoff_packet",
          label: "受控交接包（只读 · 未建 Agent/工单）",
          relativePath: relPath,
          sha256: written.sha256,
          createdAt: input.nowIso,
          previewText: summary,
        },
      };
    },
  };
}
