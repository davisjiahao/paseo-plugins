import { deleteUnreferencedMcpSecrets, runWithMcpWriteLock } from "../mcp/write-lock"; // 与手动编辑、旧 Magpie 入口共用串行边界
import { hasInlineMcpCredentials } from "../mcp/inline-credentials"; // 在配置写入边界再次隔离内联凭据
import crypto from "node:crypto"; // 引入随机令牌生成 previewToken
import type {
  ImportApplyItemCode,
  ImportApplyOutcome,
  ImportItemKind,
  ImportPreviewItem,
  ImportPreviewStatus,
  ImportSourceId,
  ImportSourcePreview,
} from "../../../shared/rpc"; // 改动原因：引入 T01b 单条目结构化结果码与路由组类型；影响范围：imports/service.ts
import { isMagpieUrl } from "../../../shared/magpie-detect"; // 引入 Magpie 3425 URL 检测函数
import { validateProviderBaseUrl } from "../../../shared/provider-presets"; // 改动原因：持久化边界二次复核 Provider 目标 URL 安全；影响范围：imports/service.ts
import type { ModuleContext } from "../../core/module-context"; // 引入 T0 冻结模块上下文
import { isEnvPlaceholderValue } from "../../core/redactor"; // 引入环境变量占位符识别
import { containsCredentialValue, redactCredentialText } from "../providers/helpers/model-discovery"; // 改动原因：持久化边界复核并脱敏名称/地址中的凭据变体；影响范围：imports/service.ts
import { buildMcpSecretRef, isSensitiveKeyValue } from "../mcp/magpie-importer"; // 复用确定性 SecretRef 构造与敏感项判定
import {
  allocateNextServerRevision,
  DEFAULT_REGISTERED_MCP_AGENTS,
  normalizeMcpStoredConfig,
  type McpStoredServer,
} from "../mcp/types"; // 复用 MCP 存储规整、单调修订号与端点默认列表
import { getProvidersStore } from "../providers"; // 使用 Provider 管理 RPC 共用的写入入口
import type { StoredRoutingGroup, StoredUpstreamAccount } from "../providers/types"; // 改动原因：引入 StoredRoutingGroup 支撑路由组原子写入与判重（T01b）；影响范围：imports/service.ts
import { computeProviderCanonicalHash, normalizeProviderKey, normalizeProviderModelMetadata } from "./provider-readers"; // 统一判重与逐模型元数据归一化规则
import { computeMcpCanonicalHash, normalizeMcpKey } from "./mcp-readers"; // 引入规范键与语义摘要函数
import type {
  EvaluatedImportCandidate,
  ImportCandidate,
  ImportsModuleOptions,
  ParsedMcpImportCandidate,
  ParsedProviderImportCandidate, // 计划写入的 Provider 候选只在服务端保留
  ParsedRoutingGroupImportCandidate,
  SourceReader,
  SourceReadResult,
} from "./types"; // 改动原因：引入 ImportsModuleOptions 与路由组候选类型（T01b）；影响范围：imports/service.ts

// 改动原因：实现快速导入核心服务 QuickImportService（预览令牌 TTL/LRU 缓存、跨源判重与冲突检测、写锁内漂移复核与孤立 SecretRef 清理）；业务背景：保障预览严格只读、提交原子线性化并发安全、新导入 MCP 默认禁用且零明文泄露（03 CONTRACT1-3 / TC-QI-03/05/06/08/09）；影响范围：server/modules/imports/

const PREVIEW_TTL_MS = 5 * 60 * 1_000; // 预览令牌固定 5 分钟有效期（CONTRACT1）
const PREVIEW_MAX_SESSIONS = 32; // 进程内最多缓存 32 份预览会话（LRU 淘汰）

function deriveDeterministicImportAccountId(itemId: string): string { // 改动原因：按稳定 itemId 确定性派生导入账号 ID，确保故障恢复重选时复用同一 Vault 键（T01b）；影响范围：imports/service.ts
  const hex = crypto.createHash("sha256").update(`pcc-import-account:${itemId}`).digest("hex").slice(0, 24);
  return `acct_imp_${hex}`;
}

function deriveDeterministicImportGroupId(itemId: string): string { // 改动原因：按稳定 itemId 确定性派生导入路由组 ID（T01b）；影响范围：imports/service.ts
  const hex = crypto.createHash("sha256").update(`pcc-import-group:${itemId}`).digest("hex").slice(0, 12);
  return `grp_imp_${hex}`;
}

interface StoredPreviewEntry { // 缓存在服务端预览会期内的条目快照（仅留摘要，不回传客户端）
  readonly itemId: string;
  readonly sourceId: ImportSourceId;
  readonly kind: ImportItemKind;
  readonly safeName: string;
  readonly normalizedKey: string;
  readonly itemDigest: string;
  readonly status: ImportPreviewStatus;
}

interface PreviewSession { // 单次预览会期元数据
  readonly token: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number; // 改动原因：记录可注入业务时钟过期点，配合 monotonicNow 同步支持 FrozenClock.advanceBy TTL 验证（T01b）；影响范围：imports/service.ts
  readonly items: Map<string, StoredPreviewEntry>;
  readonly sourceOrder: readonly { sourceId: ImportSourceId; displayName: string }[];
  readonly magpieFilesDigest?: string; // 改动原因：记录预览时 Magpie 三文件整源摘要，供 apply 检测整源漂移（T01b）；影响范围：imports/service.ts
}

export interface QuickImportPreviewResult {
  readonly ok: true;
  readonly previewToken: string;
  readonly expiresAt: string;
  readonly sources: ImportSourcePreview[];
}

export type QuickImportApplyResult =
  | {
      readonly ok: true;
      readonly summary: {
        imported: number;
        existing: number;
        conflict: number;
        stale: number;
        unsupported: number;
        failed: number;
      };
      readonly results: Array<{
        itemId: string;
        sourceId: ImportSourceId;
        kind: ImportItemKind;
        safeName: string;
        outcome: ImportApplyOutcome;
        code?: ImportApplyItemCode; // 改动原因：结构化条目级错误/跳过码（T01b）；影响范围：imports/service.ts
        message?: string;
      }>;
      readonly bySource: Array<{
        sourceId: ImportSourceId;
        displayName: string;
        imported: number;
        existing: number;
        conflict: number;
        stale: number;
        unsupported: number;
        failed: number;
      }>;
      readonly rollbackWarnings?: string[]; // 改动原因：成功态可选补偿告警（T01b）；影响范围：imports/service.ts
      readonly importedServerIds: string[];
    }
  | {
      readonly ok: false;
      readonly code:
        | "PREVIEW_EXPIRED"
        | "PREVIEW_NOT_FOUND"
        | "SOURCE_DRIFT"
        | "INVALID_SELECTION"
        | "UNKNOWN_ITEM_ID"
        | "INVALID_SOURCE_PATH"
        | "APPLY_WRITE_FAILED"; // 改动原因：扩展批级拒绝码（T01b）；影响范围：imports/service.ts
      readonly invalidItemIds?: string[]; // 改动原因：UNKNOWN_ITEM_ID 附带非法 itemId 列表（T01b）；影响范围：imports/service.ts
      readonly rollbackWarnings?: string[]; // 改动原因：Config 写失败补偿告警（分支 A 为 []，分支 B 含残留键）（T01b）；影响范围：imports/service.ts
      readonly message: string;
    };

export class QuickImportService { // 跨工具快速导入只读预览与线性化写入服务
  private readonly ctx: ModuleContext; // T0 模块上下文
  private readonly readers: readonly SourceReader[]; // 注册来源读取器集合（QI-01 为 6 源 MCP，QI-02 可扩展 Provider）
  private readonly options: ImportsModuleOptions; // 改动原因：保存模块可选测试接缝（T01b）；影响范围：imports/service.ts
  private readonly sessions = new Map<string, PreviewSession>(); // LRU 预览会期缓存
  private readonly failedImportOrphanRefs = new Map<string, string>(); // 登记分支 B 回收失败的导入孤立 Vault 键（secretRef -> accountId），供后续安全收敛

  constructor(deps: { ctx: ModuleContext; readers: readonly SourceReader[]; options?: ImportsModuleOptions }) {
    this.ctx = deps.ctx;
    this.readers = deps.readers;
    this.options = deps.options ?? {};
  }

  private resolveExistingMcpHashes(): Map<string, string> { // 读取现有 MCP 配置并还原 Vault 凭据计算语义摘要（只读内存查表）
    const cfg = normalizeMcpStoredConfig(this.ctx.config.read<unknown>("mcp"));
    const byKey = new Map<string, string>();

    for (const srv of cfg.servers) {
      const mergedEnv: Record<string, string> = { ...(srv.env ?? {}) };
      for (const [k, ref] of Object.entries(srv.envSecretRefs ?? {})) {
        const val = this.ctx.secrets.get(ref);
        if (val !== undefined) mergedEnv[k] = val;
      }
      const mergedHeaders: Record<string, string> = { ...(srv.headers ?? {}) };
      for (const [k, ref] of Object.entries(srv.headerSecretRefs ?? {})) {
        const val = this.ctx.secrets.get(ref);
        if (val !== undefined) mergedHeaders[k] = val;
      }

      const canonicalHash = computeMcpCanonicalHash({
        transport: srv.transport,
        command: srv.command,
        args: srv.args,
        cwd: srv.cwd,
        url: srv.url,
        env: Object.keys(mergedEnv).length > 0 ? mergedEnv : undefined,
        headers: Object.keys(mergedHeaders).length > 0 ? mergedHeaders : undefined,
      });

      byKey.set(normalizeMcpKey(srv.serverId), canonicalHash); // ID 用于锁内等价判重
      const nameKey = normalizeMcpKey(srv.name);
      if (!byKey.has(nameKey)) {
        byKey.set(nameKey, canonicalHash); // 名称冲突只需比较摘要
      }
    }
    return byKey;
  }

  private resolveExistingProviderHashes(accounts = getProvidersStore(this.ctx)?.getHotSection().accounts ?? []): Map<string, string> { // 从现有账号和 Vault 读取判重数据
    const hashes = new Map<string, string>(); // 仅缓存键与服务端摘要
    for (const account of accounts) { // 管理页创建的同名旧账号也参与判断
      const key = normalizeProviderKey(account.protocol, account.label); // 使用与来源相同的规范键
      // 改动原因：loopback-none 无凭据账号不读 Vault，computeProviderCanonicalHash 按有效 pathMode/credentialMode 判重；影响范围：imports/service.ts
      const isLoopbackNone = account.authType === "api_key" && (account.credentialMode ?? "protocol-default") === "loopback-none";
      const apiKey = account.authType === "api_key" && !isLoopbackNone ? this.ctx.secrets.get(account.secretRef) : undefined; // OAuth 与环回无凭据账号不参与 Vault 读取
      const digest = computeProviderCanonicalHash({ ...account, apiKey }); // 按现有持久化语义（含有效路径/鉴权模式）比较
      const previous = hashes.get(key); // 已有异构同名项时始终维持冲突
      hashes.set(key, previous !== undefined && previous !== digest ? "" : digest); // 空串代表多条既有配置不一致
    } // 保留现有账号不覆盖
    return hashes; // 摘要不会序列化给客户端
  }

  private accountHasUsableCredential(acct: StoredUpstreamAccount): boolean { // 改动原因：复刻账号可用凭据判定，确认路由组依赖账号已具备有效凭据（T01b）；影响范围：imports/service.ts
    if (acct.authType === "api_key" && (acct.credentialMode ?? "protocol-default") === "loopback-none") {
      return true;
    }
    const val = this.ctx.secrets.get(acct.secretRef);
    return typeof val === "string" && val.trim().length > 0;
  }

  private isEquivalentRoutingGroup( // 改动原因：比对既有路由组与导入候选是否语义等价（支持幂等 existing 与冲突 conflict 判别）（T01b）；影响范围：imports/service.ts
    existing: StoredRoutingGroup,
    candidate: ParsedRoutingGroupImportCandidate,
    accounts: readonly StoredUpstreamAccount[],
  ): boolean {
    if (
      existing.name !== candidate.groupName ||
      existing.modelAlias !== candidate.modelAlias ||
      Boolean(existing.disabled) !== candidate.disabled ||
      existing.members.length !== candidate.members.length
    ) {
      return false;
    }
    const accountById = new Map(accounts.map((a) => [a.accountId, a]));
    return candidate.members.every((member, idx) => {
      const existingMember = existing.members[idx]!;
      if (existingMember.upstreamModel !== member.upstreamModel) return false;
      const acct = accountById.get(existingMember.accountId);
      if (!acct) return false;
      const matchesDeterministic = member.targetDependencyIds.some(
        (depId) => deriveDeterministicImportAccountId(depId) === acct.accountId,
      );
      const matchesNormalized = member.targetNormalizedKeys.includes(normalizeProviderKey(acct.protocol, acct.label));
      return matchesDeterministic || matchesNormalized;
    });
  }

  private async scanActiveSources(filter?: {
    sourceIds?: readonly ImportSourceId[];
    kinds?: readonly ImportItemKind[];
  }): Promise<Array<{ reader: SourceReader; readResult: SourceReadResult }>> { // 严格只读并发扫描目标来源
    const sourceFilter = filter?.sourceIds?.length ? new Set(filter.sourceIds) : null;
    const kindFilter = filter?.kinds?.length ? new Set(filter.kinds) : null;
    const activePort = this.ctx.getRuntimeStatus().activePort ?? this.ctx.getRuntimeStatus().configuredPort;
    const readerCtx = {
      paths: this.ctx.paths,
      redactor: this.ctx.redactor,
      activePort,
      env: this.ctx.paths.getEnv(),
      onAfterMagpiePathCheck: this.options.onAfterMagpiePathCheck, // 改动原因：透传 Magpie TOCTOU 测试接缝（T01b）；影响范围：imports/service.ts
    };

    const selectedReaders = this.readers.filter(
      (r) =>
        (!sourceFilter || sourceFilter.has(r.sourceId)) &&
        (!kindFilter ||
          kindFilter.has(r.kind) ||
          (r.sourceId === "magpie" && r.kind === "provider" && kindFilter.has("routing_group"))), // 改动原因：Magpie Provider 读取器同时产出 routing_group（T01b）；影响范围：imports/service.ts
    );

    const results = await Promise.all(
      selectedReaders.map(async (reader) => {
        try {
          const rawResult = await reader.read(readerCtx);
          const filteredCandidates = kindFilter
            ? rawResult.candidates.filter((c) => kindFilter.has(c.kind))
            : rawResult.candidates;
          return { reader, readResult: { ...rawResult, candidates: filteredCandidates } };
        } catch {
          return {
            reader,
            readResult: {
              status: "error" as const,
              errorMessage: `${reader.displayName} 读取失败，已跳过该来源`,
              candidates: [],
            },
          };
        }
      }),
    );

    return results;
  }

  private evaluateCandidates(allCandidates: readonly ImportCandidate[]): Map<string, EvaluatedImportCandidate> { // 结合既有持久化配置与跨源/同源批内条目评估五态
    const existingMcp = this.resolveExistingMcpHashes();
    const providersSection = getProvidersStore(this.ctx)?.getHotSection() ?? { accounts: [], groups: [] };
    const existingProviders = this.resolveExistingProviderHashes(providersSection.accounts); // Provider 使用独立的协议与标签键空间
    const evaluated = new Map<string, EvaluatedImportCandidate>();

    // 第一轮：判定 unsupported 与与既有持久化配置（ConfigStore）的 existing / conflict
    const pendingCrossCheck: ImportCandidate[] = [];
    for (const c of allCandidates) {
      if (c.unsupportedReason) {
        evaluated.set(c.itemId, {
          candidate: c,
          status: "unsupported",
          detailNote: c.unsupportedReason,
        });
        continue;
      }

      if (c.kind === "mcp") {
        const hit = existingMcp.get(c.normalizedKey);
        if (hit) {
          if (hit === c.canonicalHash) {
            evaluated.set(c.itemId, {
              candidate: c,
              status: "existing",
              detailNote: "与控制中心现有配置一致，默认跳过",
            });
          } else {
            evaluated.set(c.itemId, {
              candidate: c,
              status: "conflict",
              detailNote: "与现有服务同名但配置不同，默认跳过", // 不回显现有记录的原始字段
            });
          }
          continue;
        }
      } else if (c.kind === "routing_group") { // 改动原因：校验既有路由组名称或模型别名是否已存在或冲突（T01b）；影响范围：imports/service.ts
        const hit = providersSection.groups.find(
          (g) => g.name === c.groupName || g.modelAlias === c.modelAlias,
        );
        if (hit) {
          const same = this.isEquivalentRoutingGroup(hit, c, providersSection.accounts);
          evaluated.set(c.itemId, {
            candidate: c,
            status: same ? "existing" : "conflict",
            detailNote: same ? "与现有路由组一致，默认跳过" : "与现有路由组同名或别名冲突，默认跳过",
          });
          continue;
        }
      } else { // Provider 判重不与 MCP 同名记录交叉
        const hit = existingProviders.get(c.normalizedKey); // 比较配置与 Vault 中的 Key
        if (hit !== undefined) { // 已持久化的同名账号需要保留
          const same = hit === c.canonicalHash; // 同语义标记为已有
          evaluated.set(c.itemId, { candidate: c, status: same ? "existing" : "conflict", detailNote: same ? "与现有账号一致，默认跳过" : "与现有账号同名但配置不同，默认跳过" }); // 结果不暴露凭据
          continue; // 已有和冲突均不可勾选
        } // 无同名项继续检查批内冲突
      }
      pendingCrossCheck.push(c);
    }

    // 第二轮：同批内按 (kind + normalizedKey) 检测跨源与同源同名冲突（异值全部标 conflict）
    const groups = new Map<string, ImportCandidate[]>();
    for (const c of pendingCrossCheck) {
      const groupKey = `${c.kind}:${c.normalizedKey}`;
      const list = groups.get(groupKey) ?? [];
      list.push(c);
      groups.set(groupKey, list);
    }

    for (const group of groups.values()) {
      const distinctHashes = new Set(group.map((g) => g.canonicalHash));
      if (distinctHashes.size > 1) {
        for (const c of group) {
          evaluated.set(c.itemId, {
            candidate: c,
            status: "conflict",
            detailNote: "同批来源中存在同名异构冲突配置，默认跳过不覆盖",
          });
        }
        continue;
      }

      for (let i = 0; i < group.length; i += 1) {
        const c = group[i]!;
        if (i > 0) {
          evaluated.set(c.itemId, {
            candidate: c,
            status: "existing",
            detailNote: "与其他来源配置完全一致，批内自动去重跳过",
          });
          continue;
        }
        if (c.needsCredentials) {
          evaluated.set(c.itemId, {
            candidate: c,
            status: "needs_credentials",
            detailNote: c.kind === "provider" ? "缺少可迁移的 API Key，导入后保存为禁用态" : "存在未解析环境变量引用，导入后保存为禁用态待补配", // 按候选类别提示补配内容
          });
        } else {
          evaluated.set(c.itemId, {
            candidate: c,
            status: "new",
            detailNote: c.sourceDisabled
              ? "源工具已禁用，导入后保持禁用态"
              : c.kind === "mcp"
                ? "新导入后默认保存为禁用态"
                : c.kind === "routing_group"
                  ? "可导入为路由组" // 改动原因：路由组新建预览提示（T01b）；影响范围：imports/service.ts
                  : "可导入到 Providers", // 有凭据的 Provider 继承来源状态
          });
        }
      }
    }

    return evaluated;
  }

  private putSession(session: PreviewSession): void { // 写入并维护 LRU 容量上限
    if (this.sessions.has(session.token)) {
      this.sessions.delete(session.token);
    }
    this.sessions.set(session.token, session);
    while (this.sessions.size > PREVIEW_MAX_SESSIONS) {
      const oldestKey = this.sessions.keys().next().value;
      if (!oldestKey) break;
      this.sessions.delete(oldestKey);
    }
  }

  private getValidSession(token: string): PreviewSession | "not_found" | "expired" { // 检索并校验 5 分钟 TTL，命中则刷新 LRU 序位
    const session = this.sessions.get(token);
    if (!session) return "not_found";
    if (
      this.ctx.clock.now() > session.expiresAtMs || // 改动原因：结合业务时钟与单调时钟判定 5 分钟过期，兼容 FrozenClock 推进测试（T01b）；影响范围：imports/service.ts
      this.ctx.clock.monotonicNow() - session.createdAtMs > PREVIEW_TTL_MS
    ) {
      this.sessions.delete(token);
      return "expired";
    }
    this.sessions.delete(token);
    this.sessions.set(token, session);
    return session;
  }

  /**
   * 严格只读扫描各已注册来源并生成受限 previewToken（零写盘、零明文返回）。
   */
  async preview(input: { sourceIds?: ImportSourceId[]; kinds?: ImportItemKind[] }): Promise<QuickImportPreviewResult> {
    const scanned = await this.scanActiveSources(input);
    const allCandidates = scanned.flatMap((s) => s.readResult.candidates);
    const evaluatedMap = this.evaluateCandidates(allCandidates);

    const sessionItems = new Map<string, StoredPreviewEntry>();
    const sourceMap = new Map<ImportSourceId, ImportSourcePreview>();

    for (const { reader, readResult } of scanned) {
      const previewItems: ImportPreviewItem[] = [];
      for (const candidate of readResult.candidates) {
        const ev = evaluatedMap.get(candidate.itemId)!;
        const status = ev.status;
        const selectable = status === "new" || status === "needs_credentials";
        const defaultSelected = status === "new" || status === "needs_credentials";
        const transportOrProtocol =
          candidate.kind === "mcp" ? candidate.transport : candidate.transportOrProtocol;

        const previewMetadata =
          candidate.kind === "provider" && !candidate.unsupportedReason && candidate.modelMetadata.length > 0
            ? normalizeProviderModelMetadata(candidate.models, candidate.modelMetadata)
            : [];

        const safeName = this.ctx.redactor.redactString(candidate.safeName);
        const normalizedKey = this.ctx.redactor.redactString(candidate.normalizedKey);
        const safeEndpointHint = candidate.endpointHint
          ? this.ctx.redactor.redactString(candidate.endpointHint)
          : undefined;

        previewItems.push({
          itemId: candidate.itemId,
          sourceId: candidate.sourceId,
          kind: candidate.kind,
          safeName,
          normalizedKey,
          transportOrProtocol,
          status,
          selectable,
          defaultSelected,
          ...(safeEndpointHint ? { endpointHint: safeEndpointHint } : {}),
          ...(ev.detailNote ? { detailNote: this.ctx.redactor.redactString(ev.detailNote) } : {}),
          needsCredentials: candidate.needsCredentials,
          hasSecrets: candidate.hasSecrets,
          sourceDisabled: candidate.sourceDisabled,
          // 改动原因：向导安全回显规范化的逐模型元数据摘要（不兼容条目不输出）；影响范围：imports/service.ts
          ...(previewMetadata.length > 0 ? { modelMetadata: previewMetadata } : {}),
          ...(candidate.kind === "routing_group"
            ? {
                dependencyIds: [...candidate.dependencyIds],
                dependencyGroups: candidate.members.map((member) => ({
                  memberLabel: this.ctx.redactor.redactString(`${member.providerId}/${member.upstreamModel}`),
                  candidateIds: [...member.targetDependencyIds],
                })), // 改动原因：按源成员顺序直出独立候选集，消除前端按端点合并导致的虚假歧义或跨成员错合（P1-7）；影响范围：imports/service.ts
              }
            : {}), // 改动原因：输出路由组依赖候选 ID 列表（T01b）；影响范围：imports/service.ts
          ...(candidate.kind === "provider"
            ? { secretStatus: candidate.secretStatus ?? (candidate.hasSecrets ? "present" : "missing") }
            : {}), // 改动原因：输出零明文凭据存在性指示（替代 maskedSecret）（T01b）；影响范围：imports/service.ts
          ...((candidate.kind === "provider" || candidate.kind === "routing_group") && candidate.skipCode
            ? { skipCode: candidate.skipCode }
            : {}), // 改动原因：输出结构化预览跳过原因码（T01b）；影响范围：imports/service.ts
        });

        sessionItems.set(candidate.itemId, {
          itemId: candidate.itemId,
          sourceId: candidate.sourceId,
          kind: candidate.kind,
          safeName: candidate.safeName,
          normalizedKey: candidate.normalizedKey,
          itemDigest: candidate.itemDigest,
          status,
        });
      }

      const existingGroup = sourceMap.get(reader.sourceId);
      if (!existingGroup) {
        sourceMap.set(reader.sourceId, {
          sourceId: reader.sourceId,
          displayName: reader.displayName,
          status: readResult.status,
          fileDisplayHint: reader.fileDisplayHint,
          ...(readResult.errorCode ? { errorCode: readResult.errorCode } : {}), // 改动原因：保留来源级结构化路径拒绝码（T01b）；影响范围：imports/service.ts
          ...(readResult.errorMessage ? { errorMessage: readResult.errorMessage } : {}),
          items: previewItems,
        });
      } else {
        // 同一 sourceId 下若有多个 reader（如 QI-02 追加 Provider reader），合并条目并保留任一就绪或报错信息
        const mergedStatus =
          existingGroup.status === "ready" || readResult.status === "ready"
            ? "ready"
            : existingGroup.status === "error" || readResult.status === "error"
              ? "error"
              : "missing";
        const mergedError = existingGroup.errorMessage ?? readResult.errorMessage;
        const mergedErrorCode = existingGroup.errorCode ?? readResult.errorCode; // 改动原因：同源多读取器合并保留 INVALID_SOURCE_PATH（T01b）；影响范围：imports/service.ts
        sourceMap.set(reader.sourceId, {
          ...existingGroup,
          fileDisplayHint: [...new Set([existingGroup.fileDisplayHint, reader.fileDisplayHint])].filter(Boolean).join(" / "), // 同源两类文件均可识别
          status: mergedStatus,
          ...(mergedErrorCode ? { errorCode: mergedErrorCode } : {}),
          ...(mergedError ? { errorMessage: mergedError } : {}),
          items: [...existingGroup.items, ...previewItems],
        });
      }
    }

    const token = crypto.randomUUID();
    const nowWallMs = this.ctx.clock.now();
    const expiresAt = new Date(nowWallMs + PREVIEW_TTL_MS).toISOString();
    const sources = [...sourceMap.values()];
    const magpieFilesDigest = scanned.find(
      (s) => s.reader.sourceId === "magpie" && s.reader.kind === "provider",
    )?.readResult.magpieFilesDigest; // 改动原因：在预览会话保存 Magpie 三文件整源摘要（T01b）；影响范围：imports/service.ts

    this.putSession({
      token,
      createdAtMs: this.ctx.clock.monotonicNow(),
      expiresAtMs: nowWallMs + PREVIEW_TTL_MS, // 改动原因：记录与 expiresAt 对齐的毫秒过期边界（T01b）；影响范围：imports/service.ts
      items: sessionItems,
      sourceOrder: sources.map((s) => ({ sourceId: s.sourceId, displayName: s.displayName })),
      ...(magpieFilesDigest ? { magpieFilesDigest } : {}),
    });

    return {
      ok: true,
      previewToken: token,
      expiresAt,
      sources,
    };
  }

  /**
   * 写入互斥锁内线性化执行：校验 previewToken、重读核验选中项 itemDigest 漂移、二次判重、写入 Vault 与 ConfigStore（新 MCP 默认禁用），失败清理本次新增孤立 SecretRef。
   */
  async apply(input: { previewToken: string; itemIds: readonly string[] }): Promise<QuickImportApplyResult> {
    return runWithMcpWriteLock(this.ctx.config, async () => { // 判重与 Vault、配置提交串行执行
      const session = this.getValidSession(input.previewToken);
      if (session === "not_found") {
        return { ok: false, code: "PREVIEW_NOT_FOUND", message: "预览会话不存在或已被淘汰，请重新扫描。" };
      }
      if (session === "expired") {
        return { ok: false, code: "PREVIEW_EXPIRED", message: "预览已超过 5 分钟有效期，请重新扫描后再提交。" };
      }

      const uniqueIds = [...new Set(input.itemIds)];
      if (uniqueIds.length === 0) {
        return { ok: false, code: "INVALID_SELECTION", message: "未勾选任何可导入项。" };
      }

      const invalidItemIds = uniqueIds.filter((id) => !session.items.has(id)); // 改动原因：入参存在未知或篡改 itemId 时在任何写盘前整批拦截（T01b）；影响范围：imports/service.ts
      if (invalidItemIds.length > 0) {
        return {
          ok: false,
          code: "UNKNOWN_ITEM_ID",
          invalidItemIds,
          message: "所选条目中存在未知或已失效的 itemId，请重新扫描。",
        };
      }

      // 仅重读当前活跃来源以核对选中项是否漂移（未选项变更不阻塞选中项）
      const scanned = await this.scanActiveSources();
      const selectedMagpieProviderOrGroup = uniqueIds.some((id) => {
        const entry = session.items.get(id);
        return entry?.sourceId === "magpie" && entry.kind !== "mcp";
      });
      if (selectedMagpieProviderOrGroup) { // 改动原因：Magpie Provider/路由组提交前校验路径安全与三文件整源漂移（T01b）；影响范围：imports/service.ts
        const magpieScan = scanned.find((s) => s.reader.sourceId === "magpie" && s.reader.kind === "provider");
        if (magpieScan?.readResult.status === "error") {
          if (magpieScan.readResult.errorCode === "INVALID_SOURCE_PATH") {
            return {
              ok: false,
              code: "INVALID_SOURCE_PATH",
              message: magpieScan.readResult.errorMessage ?? "INVALID_SOURCE_PATH: Magpie 源路径校验失败",
            };
          }
          if (session.magpieFilesDigest) {
            return {
              ok: false,
              code: "SOURCE_DRIFT",
              message: "Magpie 配置文件在预览后不可读取或发生漂移，请重新扫描。",
            };
          }
        }
        if (
          session.magpieFilesDigest !== undefined &&
          magpieScan?.readResult.magpieFilesDigest !== session.magpieFilesDigest
        ) {
          return {
            ok: false,
            code: "SOURCE_DRIFT",
            message: "Magpie 配置文件在预览后发生变化，请重新扫描后再试。",
          };
        }
      }
      const freshCandidatesById = new Map<string, ImportCandidate>();
      for (const s of scanned) {
        for (const c of s.readResult.candidates) {
          freshCandidatesById.set(c.itemId, c);
        }
      }

      const existingMcp = this.resolveExistingMcpHashes();
      const providerStore = getProvidersStore(this.ctx); // 跨类提交仍使用标准 ProvidersStore
      const existingProvidersSection = providerStore?.getHotSection() ?? { accounts: [], groups: [] };
      const existingProviders = this.resolveExistingProviderHashes(existingProvidersSection.accounts); // 在提交锁内重验 Provider 目标状态
      const batchSeenKeys = new Map<string, string>(); // 记录本批次内已计划写入的规范键 -> 语义摘要
      const results: Array<{
        itemId: string;
        sourceId: ImportSourceId;
        kind: ImportItemKind;
        safeName: string;
        outcome: ImportApplyOutcome;
        code?: ImportApplyItemCode;
        message?: string;
      }> = [];

      interface PlannedMcpWrite {
        readonly entry: StoredPreviewEntry;
        readonly candidate: ParsedMcpImportCandidate;
        readonly plainEnv?: Record<string, string>;
        readonly envSecretRefs?: Record<string, string>;
        readonly plainHeaders?: Record<string, string>;
        readonly headerSecretRefs?: Record<string, string>;
      }
      const plannedWrites: PlannedMcpWrite[] = [];
      const plannedProviders: Array<{ entry: StoredPreviewEntry; candidate: ParsedProviderImportCandidate; account: StoredUpstreamAccount }> = []; // 暂存可写入的 API Key 账号
      const plannedGroups: Array<{ entry: StoredPreviewEntry; candidate: ParsedRoutingGroupImportCandidate }> = []; // 改动原因：暂存待依赖校验的路由组候选（T01b）；影响范围：imports/service.ts
      const recordOutcome = (
        entry: StoredPreviewEntry,
        outcome: ImportApplyOutcome,
        message: string,
        code?: ImportApplyItemCode,
      ) => { // 复用当前预览的脱敏结果信息（含可选结构化结果码）
        results.push({
          itemId: entry.itemId,
          sourceId: entry.sourceId,
          kind: entry.kind,
          safeName: entry.safeName,
          outcome,
          ...(code ? { code } : {}),
          message,
        }); // 不回传账号配置或密钥
      }; // 每个所选条目只报告一个结果

      for (const itemId of uniqueIds) {
        const previewEntry = session.items.get(itemId)!;

        if (previewEntry.status === "conflict") {
          results.push({
            itemId,
            sourceId: previewEntry.sourceId,
            kind: previewEntry.kind,
            safeName: previewEntry.safeName,
            outcome: "conflict",
            code: "CONFLICT_SKIPPED", // 改动原因：标注结构化冲突跳过码（T01b）；影响范围：imports/service.ts
            message: "存在同名异构冲突，默认跳过保留原配置",
          });
          continue;
        }
        if (previewEntry.status === "unsupported") {
          results.push({
            itemId,
            sourceId: previewEntry.sourceId,
            kind: previewEntry.kind,
            safeName: previewEntry.safeName,
            outcome: "unsupported",
            message: "配置不受支持或含不安全字段，已跳过",
          });
          continue;
        }
        if (previewEntry.status === "existing") {
          results.push({
            itemId,
            sourceId: previewEntry.sourceId,
            kind: previewEntry.kind,
            safeName: previewEntry.safeName,
            outcome: "existing",
            message: "控制中心已存在一致配置，幂等跳过",
          });
          continue;
        }

        const fresh = freshCandidatesById.get(itemId);
        if (!fresh || fresh.itemDigest !== previewEntry.itemDigest) {
          results.push({
            itemId,
            sourceId: previewEntry.sourceId,
            kind: previewEntry.kind,
            safeName: previewEntry.safeName,
            outcome: "stale",
            code: "SOURCE_DRIFT", // 改动原因：单项源配置漂移附加结构化 SOURCE_DRIFT 码（T01b）；影响范围：imports/service.ts
            message: "源配置在预览后已发生变更或被移除，请重新扫描后再试",
          });
          continue;
        }

        if (fresh.kind === "routing_group") { // 改动原因：收集路由组待依赖解析与原子提交（T01b）；影响范围：imports/service.ts
          if (!providerStore || fresh.unsupportedReason) {
            recordOutcome(previewEntry, "unsupported", fresh.unsupportedReason ?? "路由组配置无法写入");
            continue;
          }
          plannedGroups.push({ entry: previewEntry, candidate: fresh });
          continue;
        }

        if (fresh.kind === "provider") { // Provider 写入复用已有账号数据模型
          if (
            !providerStore ||
            fresh.unsupportedReason ||
            fresh.protocol === "unknown" ||
            !fresh.baseUrl ||
            !validateProviderBaseUrl(fresh.baseUrl).ok ||
            containsCredentialValue(fresh.baseUrl, this.ctx.redactor, [fresh.apiKey])
          ) { // 双重校验安全、URL 契约与凭据隔离边界
            recordOutcome(previewEntry, "unsupported", "上游配置无法写入"); // 对单条拒绝
            continue; // 不阻塞其他条目
          }
          const safeLabel = redactCredentialText(fresh.label, this.ctx.redactor, [fresh.apiKey]) || "****"; // 持久化前再脱敏一次展示标签防漏网凭据
          const batchKey = `provider:${fresh.normalizedKey}`; // 与 MCP 同名项独立
          const hash = existingProviders.get(fresh.normalizedKey) ?? batchSeenKeys.get(batchKey); // 提交锁内与当批计划同时去重
          if (hash !== undefined) { // 已有配置不可覆盖
            const same = hash === fresh.canonicalHash; // 同键同内容幂等返回
            recordOutcome(
              previewEntry,
              same ? "existing" : "conflict",
              same ? "已存在相同账号" : "已存在同名异构账号",
              same ? undefined : "CONFLICT_SKIPPED",
            ); // 安全返回写入结果
            continue; // 保留原账号
          }
          const deterministicId = deriveDeterministicImportAccountId(fresh.itemId); // 改动原因：对同一稳定候选使用确定性 accountId，便于失败补偿重试收敛（T01b）；影响范围：imports/service.ts
          const accountId = providerStore.getAccountSnapshot(deterministicId)
            ? `acct_${crypto.randomBytes(16).toString("hex")}`
            : deterministicId;
          const disabled = fresh.sourceDisabled || fresh.needsCredentials; // 保留 off 并拦截未配 Key 的账号
          const modelMetadata = normalizeProviderModelMetadata(fresh.models, fresh.modelMetadata); // 仅在有实际字段时写入账号，保持空与省略等价
          plannedProviders.push({ entry: previewEntry, candidate: fresh, account: { // 只将非敏感账号内容写入 ConfigStore
            accountId, label: safeLabel, protocol: fresh.protocol, baseUrl: fresh.baseUrl, authType: "api_key", // 写入经再次脱敏的安全展示标签
            ...(fresh.pathMode !== undefined ? { pathMode: fresh.pathMode } : {}),
            ...(fresh.credentialMode !== undefined ? { credentialMode: fresh.credentialMode } : {}),
            secretRef: `provider:${accountId}:api_key`, models: [...fresh.models],
            ...(modelMetadata.length > 0 ? { modelMetadata } : {}),
            disabled, state: disabled ? "disabled" : "active", // 与手动换密钥的引用命名相同
            credentialEpoch: 1, cooldownUntil: null, consecutiveFailures: 0, // 新账号初始化运行态
          } }); // 密钥仍只在候选计划里
          batchSeenKeys.set(batchKey, fresh.canonicalHash); // 防止同次重复写入
          continue; // 后续进入 Provider 专用落盘阶段
        }
        if (fresh.unsupportedReason || fresh.transport === "unknown" || hasInlineMcpCredentials(fresh.url, fresh.args, fresh.command)) { // 写入前复核未知传输和包括 shell 在内的内联凭据
          results.push({
            itemId,
            sourceId: previewEntry.sourceId,
            kind: previewEntry.kind,
            safeName: previewEntry.safeName,
            outcome: "unsupported",
            message: "当前版本暂不支持写入该条目类别",
          });
          continue;
        }

        // 写锁内二次核对 ConfigStore（防并发双提交与重试竞态）
        const existingHit = existingMcp.get(fresh.normalizedKey);
        if (existingHit) {
          if (existingHit === fresh.canonicalHash) {
            results.push({
              itemId,
              sourceId: previewEntry.sourceId,
              kind: previewEntry.kind,
              safeName: previewEntry.safeName,
              outcome: "existing",
              message: "已被并发写入或已存在相同配置，幂等跳过",
            });
          } else {
            results.push({
              itemId,
              sourceId: previewEntry.sourceId,
              kind: previewEntry.kind,
              safeName: previewEntry.safeName,
              outcome: "conflict",
              message: "已存在同名异构服务，已跳过", // 不回显冲突目标中的原始字段
            });
          }
          continue;
        }

        // 同批内重复键去重：同内容标 existing，异内容标 conflict
        const batchHash = batchSeenKeys.get(`mcp:${fresh.normalizedKey}`); // 隔离两类候选的批内键
        if (batchHash !== undefined) {
          if (batchHash === fresh.canonicalHash) {
            results.push({
              itemId,
              sourceId: previewEntry.sourceId,
              kind: previewEntry.kind,
              safeName: previewEntry.safeName,
              outcome: "existing",
              message: "同批内已选中一致条目，自动去重跳过",
            });
          } else {
            results.push({
              itemId,
              sourceId: previewEntry.sourceId,
              kind: previewEntry.kind,
              safeName: previewEntry.safeName,
              outcome: "conflict",
              message: "同批内存在同名异构配置，已跳过",
            });
          }
          continue;
        }

        batchSeenKeys.set(`mcp:${fresh.normalizedKey}`, fresh.canonicalHash); // MCP 与 Provider 独立判重
        plannedWrites.push({ entry: previewEntry, candidate: fresh });
      }

      // 将计划写入项的敏感 env/headers 隔离写入 0600 SecretsVault，并追踪本次新建 SecretRef 以便失败回滚
      const mcpRefs: string[] = []; // 记录本轮 MCP 独占凭据，供配置失败回收
      const providerRefs: Array<{ accountId: string; secretRef: string }> = []; // 改动原因：同步记录 accountId 与 secretRef 便于构造分支 B 精确补偿告警（T01b）；影响范围：imports/service.ts
      const mcpWrites: PlannedMcpWrite[] = []; // 仅包含成功准备好凭据的条目
      const insertedMcp: PlannedMcpWrite[] = []; // 以实际原子写入为准报告成功
      const providerWrites: typeof plannedProviders = []; // 仅接纳凭据落盘成功或无需静态 Key 的账号
      const groupWrites: Array<{ entry: StoredPreviewEntry; candidate: ParsedRoutingGroupImportCandidate; group: StoredRoutingGroup }> = []; // 改动原因：存放通过依赖检查待原子提交的路由组（T01b）；影响范围：imports/service.ts
      const insertedProviders: typeof plannedProviders = []; // 记录实际进入 ConfigStore 的条目
      const insertedGroups: typeof groupWrites = []; // 改动原因：记录实际提交成功的路由组条目（T01b）；影响范围：imports/service.ts
      const skippedProviderRefs: string[] = []; // 记录在配置队列中被并发同名写入淘汰的引用
      try {
        for (const plan of plannedWrites) { // 单条 Vault 失败时只跳过当前条目
          const { candidate } = plan; // 当前条目的数据只留在服务端
          const ownRefs: string[] = []; // 每项只回收自身初始化的引用
          const attemptId = crypto.randomUUID(); // 与旧确定性引用及其他尝试完全隔离
          const split = async (fields: Record<string, string> | undefined, scope: "env" | "header") => { // 同一规则拆分环境变量与请求头
            const plain: Record<string, string> = Object.create(null); // 仅收集普通值和环境占位符
            const refs: Record<string, string> = Object.create(null); // 持久配置只引用独占凭据
            for (const [key, value] of Object.entries(fields ?? {})) { // 按源字典逐项处理
              if (isSensitiveKeyValue(key, value) && !isEnvPlaceholderValue(value)) { // 真实凭据需要落入 Vault
                const ref = `${buildMcpSecretRef(candidate.serverId, scope, key)}:${attemptId}`; // 独占引用覆盖失败及重试
                ownRefs.push(ref); // 失败可能发生在写入完成之后，提前记录
                await this.ctx.secrets.set(ref, "mcp_secret", value); // 把明文交给 Vault
                refs[key] = ref; // 仅返回引用
              } else { // 普通配置和纯占位符继续保留
                plain[key] = value; // 原样保存供后续运行态解析
              }
            }
            return { plain: Object.keys(plain).length ? plain : undefined, refs: Object.keys(refs).length ? refs : undefined }; // 空字典无需写入
          }; // 结束当前条目的拆分逻辑
          try {
            const env = await split(candidate.env, "env"); // 准备匿名引用与普通环境
            const headers = await split(candidate.headers, "header"); // 同项请求头失败时回收前述环境引用
            mcpWrites.push({ ...plan, plainEnv: env.plain, envSecretRefs: env.refs, plainHeaders: headers.plain, headerSecretRefs: headers.refs }); // 成功项进入原子配置提交
            mcpRefs.push(...ownRefs); // 批次写盘失败时统一处理
          } catch {
            await deleteUnreferencedMcpSecrets(this.ctx.config, this.ctx.secrets, ownRefs); // 仅删除配置未引用的本项密钥
            recordOutcome(plan.entry, "failed", "保存 MCP 凭据失败，请重试", "VAULT_WRITE_FAILED"); // 禁止回传 Vault 异常内容
          }
        }

        for (const plan of plannedProviders) { // 一项 Vault 写失败时继续处理其他候选
          const { apiKey } = plan.candidate; // 仅服务端访问静态凭据
          if (apiKey) { // 待补凭据只保存空引用
            const ref = plan.account.secretRef; // 新 ID 对应独占引用
            try { // 捕获单条 Vault 写入失败
              await this.ctx.secrets.set(ref, "api_key", apiKey); // 使用现有 Vault 安全落盘
              providerRefs.push({ accountId: plan.account.accountId, secretRef: ref }); // 仅实际写盘成功后登记回滚清单
            } catch { // 单条失败不影响其他安全可执行项，且级联至依赖该账号的路由组
              await this.ctx.secrets.delete(ref).catch(() => undefined); // 清理可能部分写入的孤立引用
              recordOutcome(plan.entry, "failed", "保存 API Key 失败，请重试", "VAULT_WRITE_FAILED"); // 改动原因：记录 VAULT_WRITE_FAILED 触发依赖路由组级联（T01b）；影响范围：imports/service.ts
              continue; // 失败账号不进入 ConfigStore
            }
          }
          providerWrites.push(plan); // 只有安全可写条目参与配置提交
        }

        // 在 Vault 落盘后校验选定路由组成员依赖完整性（缺既有可用或同批有效账号标 DEPENDENCY_MISSING）
        const latestSection = providerStore ? providerStore.getHotSection() : { accounts: [], groups: [] };
        const batchSeenGroupKeys = new Map<string, string>();
        for (const gPlan of plannedGroups) {
          if (!providerStore) {
            recordOutcome(gPlan.entry, "failed", "Providers 模块未就绪，无法导入路由组", "CONFIG_WRITE_FAILED");
            continue;
          }
          const existingGroupHit = latestSection.groups.find(
            (g) => g.name === gPlan.candidate.groupName || g.modelAlias === gPlan.candidate.modelAlias,
          );
          if (existingGroupHit) {
            const same = this.isEquivalentRoutingGroup(existingGroupHit, gPlan.candidate, latestSection.accounts);
            recordOutcome(
              gPlan.entry,
              same ? "existing" : "conflict",
              same ? "已存在相同路由组" : "已存在同名或同别名路由组",
              same ? undefined : "CONFLICT_SKIPPED",
            );
            continue;
          }
          const batchGroupHit = batchSeenGroupKeys.get(gPlan.candidate.normalizedKey);
          if (batchGroupHit !== undefined) {
            const same = batchGroupHit === gPlan.candidate.canonicalHash;
            recordOutcome(
              gPlan.entry,
              same ? "existing" : "conflict",
              same ? "同批内已选中一致路由组" : "同批内存在同名或同别名冲突路由组",
              same ? undefined : "CONFLICT_SKIPPED",
            );
            continue;
          }

          const resolvedMembers: Array<{ accountId: string; upstreamModel: string }> = [];
          let missingDep = false;
          let ambiguousDep = false;
          for (const member of gPlan.candidate.members) {
            const batchMatches = providerWrites.filter(
              (p) =>
                member.targetDependencyIds.includes(p.candidate.itemId) &&
                !p.account.disabled &&
                !p.candidate.needsCredentials,
            );
            if (batchMatches.length > 1) { // 同批勾选多个匹配成员候选时存在歧义，严禁隐式扩编为多成员组
              ambiguousDep = true;
              break;
            }
            if (batchMatches.length === 1) {
              resolvedMembers.push({ accountId: batchMatches[0]!.account.accountId, upstreamModel: member.upstreamModel });
              continue;
            }
            const existingMatches = latestSection.accounts.filter(
              (acct) =>
                (member.targetDependencyIds.some(
                  (depId) => deriveDeterministicImportAccountId(depId) === acct.accountId,
                ) ||
                  member.targetNormalizedKeys.includes(normalizeProviderKey(acct.protocol, acct.label))) &&
                this.accountHasUsableCredential(acct),
            );
            if (existingMatches.length > 1) { // 已存在多个可用候选时同样存在歧义，禁止任选 [0]
              ambiguousDep = true;
              break;
            }
            if (existingMatches.length === 0) {
              missingDep = true;
              break;
            }
            resolvedMembers.push({ accountId: existingMatches[0]!.accountId, upstreamModel: member.upstreamModel });
          }

          if (ambiguousDep) {
            recordOutcome(
              gPlan.entry,
              "failed",
              "路由组成员存在多个候选账号歧义，请仅勾选或保留唯一账号后重试",
              "DEPENDENCY_MISSING",
            );
            continue;
          }
          if (missingDep || resolvedMembers.length === 0) {
            recordOutcome(
              gPlan.entry,
              "failed",
              "路由组缺少可用成员账号，请先勾选依赖账号或补充凭据",
              "DEPENDENCY_MISSING",
            );
            continue;
          }

          batchSeenGroupKeys.set(gPlan.candidate.normalizedKey, gPlan.candidate.canonicalHash);
          groupWrites.push({
            entry: gPlan.entry,
            candidate: gPlan.candidate,
            group: {
              groupId: deriveDeterministicImportGroupId(gPlan.candidate.itemId),
              name: gPlan.candidate.groupName,
              modelAlias: gPlan.candidate.modelAlias,
              disabled: gPlan.candidate.disabled,
              members: resolvedMembers,
            },
          });
        }
        const updateMcpSection = (prevRaw: unknown) => { // 沿用 QI-01 的规范化与修订号逻辑
          const next = normalizeMcpStoredConfig(prevRaw);
          const serverIdxById = new Map<string, number>();
          next.servers.forEach((s, idx) => serverIdxById.set(s.serverId, idx));

          for (const plan of mcpWrites) { // 只追加本次成功准备的条目
            const { candidate } = plan;
            if (serverIdxById.has(candidate.serverId)) { // 最终提交边界也禁止覆盖
              recordOutcome(plan.entry, "conflict", "已存在同名服务，已跳过", "CONFLICT_SKIPPED"); // 后续回收此项未持久化引用
              continue; // 不改变原记录和端点策略
            }
            const nextRev = allocateNextServerRevision(next, candidate.serverId);
            const storedServer: McpStoredServer = {
              serverId: candidate.serverId,
              name: candidate.safeName,
              transport: candidate.transport as "stdio" | "http" | "sse",
              ...(candidate.needsCredentials ? { needsCredentials: true } : {}), // 持久化导入时的待补状态
              enabled: false, // QI-01 强安全契约：所有新导入 MCP 一律默认保存为禁用态
              ...(candidate.command !== undefined ? { command: candidate.command } : {}),
              ...(candidate.args !== undefined ? { args: [...candidate.args] } : {}),
              ...(candidate.cwd !== undefined ? { cwd: candidate.cwd } : {}),
              ...(plan.plainEnv ? { env: plan.plainEnv } : {}),
              ...(plan.envSecretRefs ? { envSecretRefs: plan.envSecretRefs } : {}),
              ...(candidate.url !== undefined ? { url: candidate.url } : {}),
              ...(plan.plainHeaders ? { headers: plan.plainHeaders } : {}),
              ...(plan.headerSecretRefs ? { headerSecretRefs: plan.headerSecretRefs } : {}),
              configRevision: nextRev,
              dependsOnMagpie: isMagpieUrl(candidate.url),
              source: candidate.sourceId === "magpie" ? "magpie" : "manual",
            };

            serverIdxById.set(candidate.serverId, next.servers.length); // 防止同批重复 ID
            next.servers.push(storedServer); // 配置只追加
            insertedMcp.push(plan); // 匹配实际提交结果

            for (const agentId of DEFAULT_REGISTERED_MCP_AGENTS) {
              const ep = next.endpoints[agentId];
              if (!ep) continue;
              ep.servers[candidate.serverId] = { enabled: true, disabledTools: [] };
            }
          }

          return next;
        }; // 同一函数用于纯 MCP 与混合原子提交
        if (providerStore && (providerWrites.length > 0 || groupWrites.length > 0)) { // 改动原因：在单次 store.mutate 中原子写入账号与路由组（T01b）；影响范围：imports/service.ts
          await providerStore.mutate((section) => { // 写队列内与手动管理操作共用最新配置
            const lockedHashes = this.resolveExistingProviderHashes(section.accounts); // 防止扫描后同名账号被并发创建
            for (const plan of providerWrites) { // 仅追加，不替换任何已有账号
              const hit = lockedHashes.get(plan.candidate.normalizedKey); // 在持久化边界最后重验
              if (hit !== undefined) { // 源配置可能已被另一管理操作保存
                const same = hit === plan.candidate.canonicalHash; // 同内容为幂等写入
                recordOutcome(
                  plan.entry,
                  same ? "existing" : "conflict",
                  same ? "已存在相同账号" : "已存在同名异构账号",
                  same ? undefined : "CONFLICT_SKIPPED",
                ); // 反馈真实状态
                if (plan.candidate.apiKey) skippedProviderRefs.push(plan.account.secretRef); // 提交完成后清理无主 Key
              } else { // 仍然没有同名账号
                section.accounts.push(plan.account); // 所有新账号在同一原子提交中可见
                lockedHashes.set(plan.candidate.normalizedKey, plan.candidate.canonicalHash); // 同批锁内保持可见
                insertedProviders.push(plan); // 仅提交后才生成成功状态
              }
            }
            const lockedAccountIds = new Set(section.accounts.map((a) => a.accountId));
            for (const gPlan of groupWrites) { // 锁内再次核验路由组唯一性与成员存在性
              const existingHit = section.groups.find(
                (g) => g.name === gPlan.group.name || g.modelAlias === gPlan.group.modelAlias,
              );
              if (existingHit) {
                const same = this.isEquivalentRoutingGroup(existingHit, gPlan.candidate, section.accounts);
                recordOutcome(
                  gPlan.entry,
                  same ? "existing" : "conflict",
                  same ? "已存在相同路由组" : "已存在同名或同别名路由组",
                  same ? undefined : "CONFLICT_SKIPPED",
                );
                continue;
              }
              if (gPlan.group.members.some((m) => !lockedAccountIds.has(m.accountId))) {
                recordOutcome(gPlan.entry, "failed", "路由组成员账号不存在或已被删除", "DEPENDENCY_MISSING");
                continue;
              }
              section.groups.push(gPlan.group);
              insertedGroups.push(gPlan);
            }
            return section; // 同次原子写入账号与路由组
          }, mcpWrites.length ? { section: "mcp", mutate: updateMcpSection } : undefined); // 混选共用同一原子配置文档
        } else if (mcpWrites.length > 0) { // 仅 MCP 时走原写入入口
          await this.ctx.config.update<unknown>("mcp", updateMcpSection); // 保持纯 MCP 行为
        }
      } catch { // 落盘异常可能包含源值，执行双分支补偿并回传确定性告警
        // 落盘失败时立即清理本次新增的孤立 SecretRef，避免凭据库残留无主密钥
        await deleteUnreferencedMcpSecrets(this.ctx.config, this.ctx.secrets, mcpRefs); // 检查实际配置后回收 MCP 引用
        const rollbackWarnings: string[] = [];
        for (const orphanRef of providerRefs) { // 改动原因：分分支 A（清空返回 []）与分支 B（记录 vault_cleanup_failed:provider:<accountId>）（T01b）；影响范围：imports/service.ts
          try {
            await this.ctx.secrets.delete(orphanRef.secretRef);
            this.failedImportOrphanRefs.delete(orphanRef.secretRef);
          } catch {
            this.failedImportOrphanRefs.set(orphanRef.secretRef, orphanRef.accountId);
            rollbackWarnings.push(`vault_cleanup_failed:provider:${orphanRef.accountId}`);
          }
        }
        return {
          ok: false,
          code: "APPLY_WRITE_FAILED",
          rollbackWarnings,
          message: "导入配置落盘失败，请重试", // 不回传文件系统异常或源值
        };
      }

      if (insertedMcp.length !== mcpWrites.length) { // 防止最终边界跳过的条目残留引用
        await deleteUnreferencedMcpSecrets(this.ctx.config, this.ctx.secrets, mcpRefs); // 已提交项的引用受配置保护
      }
      for (const ref of skippedProviderRefs) { // 并发判重后留下的本轮独占引用及时回收
        await this.ctx.secrets.delete(ref).catch(() => undefined); // 不影响已落盘的其他条目
      }
      // 清理前次补偿失败（分支 B）遗留且本次未选中的确定性导入孤立凭据键，确保 secrets.json 与 config.json 1:1 一致：
      // 所有权边界：仅清理 failedImportOrphanRefs 已登记键或导入专属非轮换键 provider:acct_imp_<hex>:api_key，绝不触碰 providers/rpc 轮换暂存键（:v\d+）；
      // 加锁约束：providerStore.mutate 已完成并释放 config.writeQueue，此处获取 providerStore.mutex(accountId) 后在锁内重读热快照复核未引用再删，避免与账号编辑轮换并发误删或死锁。
      const collectLiveProviderRefs = (section: { accounts: readonly StoredUpstreamAccount[] }): Set<string> => {
        const refs = new Set<string>();
        for (const acct of section.accounts) {
          refs.add(acct.secretRef);
          if (acct.refreshSecretRef) refs.add(acct.refreshSecretRef);
          for (const pendingRef of acct.pendingRetireSecretRefs ?? []) {
            refs.add(pendingRef);
          }
        }
        return refs;
      };
      const committedSection = providerStore ? providerStore.getHotSection() : { accounts: [], groups: [] };
      const initialLiveProviderRefs = collectLiveProviderRefs(committedSection);
      for (const ref of this.ctx.secrets.listRefs()) {
        const trackedAccountId = this.failedImportOrphanRefs.get(ref);
        const unversionedMatch = /^provider:(acct_imp_[0-9a-f]+):api_key$/.exec(ref);
        const candidateAccountId = trackedAccountId ?? unversionedMatch?.[1];
        if (!candidateAccountId) continue;
        if (initialLiveProviderRefs.has(ref)) {
          this.failedImportOrphanRefs.delete(ref);
          continue;
        }
        if (providerStore) {
          await providerStore.mutex.run(candidateAccountId, async () => {
            const lockedLiveRefs = collectLiveProviderRefs(providerStore.getHotSection());
            if (!lockedLiveRefs.has(ref)) {
              await this.ctx.secrets.delete(ref).catch(() => undefined);
            }
            if (lockedLiveRefs.has(ref) || this.ctx.secrets.get(ref) === undefined) {
              this.failedImportOrphanRefs.delete(ref);
            }
          });
        } else {
          await this.ctx.secrets.delete(ref).catch(() => undefined);
          if (this.ctx.secrets.get(ref) === undefined) {
            this.failedImportOrphanRefs.delete(ref);
          }
        }
      }
      for (const plan of insertedProviders) { // 此时 ConfigStore 与热缓存已经更新
        recordOutcome(plan.entry, "imported", plan.candidate.needsCredentials ? "已导入为禁用态，待补全 API Key" : plan.account.disabled ? "已导入为禁用态" : "已导入到 Providers"); // 呈现实际账号状态
      }
      for (const gPlan of insertedGroups) { // 改动原因：报告实际落盘的路由组导入结果（T01b）；影响范围：imports/service.ts
        recordOutcome(gPlan.entry, "imported", "已导入路由组");
      }
      const importedServerIds: string[] = [];
      for (const plan of insertedMcp) { // 只报告确实写入配置的条目
        importedServerIds.push(plan.candidate.serverId);
        results.push({
          itemId: plan.entry.itemId,
          sourceId: plan.entry.sourceId,
          kind: plan.entry.kind,
          safeName: plan.entry.safeName,
          outcome: "imported",
          message: plan.candidate.needsCredentials ? "已导入为禁用态（待补全环境变量凭据）" : "已导入为禁用态",
        });
      }

      const summary = {
        imported: 0,
        existing: 0,
        conflict: 0,
        stale: 0,
        unsupported: 0,
        failed: 0,
      };
      const bySourceMap = new Map<
        ImportSourceId,
        {
          sourceId: ImportSourceId;
          displayName: string;
          imported: number;
          existing: number;
          conflict: number;
          stale: number;
          unsupported: number;
          failed: number;
        }
      >();
      const displayNameLookup = new Map(session.sourceOrder.map((s) => [s.sourceId, s.displayName]));

      for (const r of results) {
        summary[r.outcome] += 1;
        let bucket = bySourceMap.get(r.sourceId);
        if (!bucket) {
          bucket = {
            sourceId: r.sourceId,
            displayName: displayNameLookup.get(r.sourceId) ?? r.sourceId,
            imported: 0,
            existing: 0,
            conflict: 0,
            stale: 0,
            unsupported: 0,
            failed: 0,
          };
          bySourceMap.set(r.sourceId, bucket);
        }
        bucket[r.outcome] += 1;
      }

      return {
        ok: true,
        summary,
        results,
        bySource: [...bySourceMap.values()],
        importedServerIds,
      };
    });
  }
}
