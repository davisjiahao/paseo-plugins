import { deleteUnreferencedMcpSecrets, runWithMcpWriteLock, stageMcpSecret } from "./write-lock"; // 旧 Magpie 与快速导入和手动编辑共享写边界
import fs from "node:fs/promises"; // 仅引入只读文件 API 读取外部 Magpie library.json，绝不写源目录
import path from "node:path"; // 引入路径拼接定位 library.json
import { isMagpieUrl } from "../../../shared/magpie-detect"; // 引入 T0 冻结的 Magpie 3425 端点识别函数
import type { ConfigStore } from "../../core/config-store"; // 引入配置存储写入有效 MCP 配置
import type { PathResolver } from "../../core/paths"; // 引入可注入路径解析器定位 magpieDir
import type { Redactor } from "../../core/redactor"; // 引入统一脱敏器
import type { SecretsVault } from "../../core/secrets-vault"; // 引入凭据库存入敏感 env/headers
import {
  allocateNextServerRevision,
  DEFAULT_REGISTERED_MCP_AGENTS,
  normalizeMcpStoredConfig,
  type McpEndpointServerPolicy,
  type McpStoredServer,
  type McpTransportKind,
} from "./types"; // 引入内部存储、单调代数分配与端点常量

// 改动原因：实现严格只读的 Magpie 24 MCP 导入器 MagpieImporter；业务背景：只读扫描 ~/.config/magpie/library.json 预览/分类（新增/冲突/坏项/3425 依赖）、敏感 env/headers 落 SecretsVault 替换为 secretRef、冲突默认跳过或显式覆盖复用原 serverId 且满足重复导入幂等与源目录 0 变化（REQ-009/AC-012/TC-020）；影响范围：server/modules/mcp/

const SENSITIVE_KEY_RE = /(?:authorization|api[_-]?key|token|secret|password|passwd|cookie|credential|private[_-]?key|access[_-]?key|auth)/i; // 识别敏感 env/header 键名正则
const SENSITIVE_VALUE_RE = /^(?:Bearer\s+|Basic\s+|sk-|AIza|ghp_|gho_|xox[baprs]-|pcc_)/i; // 识别敏感值前缀特征正则
const MANAGED_MCP_AGENT_SET = new Set<string>(DEFAULT_REGISTERED_MCP_AGENTS); // 5 个受管 CLI 端点白名单

export function isSensitiveKeyValue(key: string, value: string): boolean { // 判断单条 env/header 是否必须迁移入 SecretsVault
  return SENSITIVE_KEY_RE.test(key) || SENSITIVE_VALUE_RE.test(value.trim()); // 键名或值前缀任一命中即视为敏感凭据
}

export function buildMcpSecretRef(serverId: string, scope: "env" | "header", key: string): string { // 构造确定性 Vault 键名确保重复导入幂等不产生重复项
  return `mcp:${serverId}:${scope}:${key}`; // 与 shared/types.ts SecretRef 命名约定一致
}

export interface ParsedMagpieMcpItem { // 单条解析后的 Magpie MCP 源记录（用于 preview 与 apply 共享解析逻辑）
  readonly serverId: string; // 规范化后的源 ID
  readonly name: string; // 展示名称
  readonly transport?: McpTransportKind; // 传输协议
  readonly valid: boolean; // 是否通过格式完整性校验
  readonly invalidReason?: string; // 坏项拒绝原因
  readonly conflict: boolean; // 是否与现有 ConfigStore 中已有服务同名或同 ID
  readonly conflictServerId?: string; // 冲突时对应的已有 serverId（overwrite 时强制复用）
  readonly dependsOnMagpie: boolean; // 是否指向 Magpie 3425（如 minimax）
  readonly warning?: string; // 面向 UI 预览的中文警示文案
  readonly hidden: boolean; // 源记录是否标为 hidden
  readonly sourceAgents: string[]; // 源记录原始分配的受管端点列表（未声明时为空）
  readonly hasExplicitAgents: boolean; // 源记录是否显式声明了 agents 字段
  readonly disabledTools: string[]; // 源记录原始细粒度禁用工具列表
  readonly command?: string; // stdio 命令
  readonly args?: string[]; // stdio 参数
  readonly cwd?: string; // stdio 工作目录
  readonly url?: string; // HTTP/SSE URL
  readonly env?: Record<string, string>; // 原始环境变量（apply 时再拆分敏感项入 Vault）
  readonly headers?: Record<string, string>; // 原始请求头（apply 时再拆分敏感项入 Vault）
}

export interface MagpiePreviewData { // 只读预览完整结果
  readonly totalCount: number; // 源 library.json 中 MCP 条目总数
  readonly items: ParsedMagpieMcpItem[]; // 逐条分类后的解析结果
  readonly unmanagedClients: string[]; // 未纳管外部客户端清单（如 claude-desktop、gemini）
}

export interface MagpieApplyResult { // 导入应用结果（含需要淘汰旧连接的已覆盖 ID）
  readonly imported: string[]; // 本次新增或覆盖成功的 serverId 列表
  readonly skipped: string[]; // 因冲突策略 skip 保留原配置的 serverId 列表
  readonly invalid: Array<{ serverId: string; reason: string }>; // 坏格式被跳过入库的条目列表
  readonly overwrittenServerIds: string[]; // 本次显式覆盖复用原 ID 的服务列表（需淘汰旧连接/缓存）
}

function isValidHttpUrl(candidate: string): boolean { // 严格校验 HTTP(S) URL 语法
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function extractStringRecord(raw: unknown): Record<string, string> | undefined { // 安全提取纯字符串键值对象
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") result[k] = v;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export class MagpieImporter { // Magpie library.json 严格只读扫描与导入器
  private readonly config: ConfigStore; // 配置存储
  private readonly secrets: SecretsVault; // 凭据库
  private readonly paths: PathResolver; // 路径解析器
  private readonly redactor: Redactor; // 脱敏器

  constructor(deps: { config: ConfigStore; secrets: SecretsVault; paths: PathResolver; redactor: Redactor }) {
    this.config = deps.config;
    this.secrets = deps.secrets;
    this.paths = deps.paths;
    this.redactor = deps.redactor;
  }

  private resolveLibraryPath(sourceDir?: string): string { // 解析只读目标 library.json 路径
    const baseDir = sourceDir && sourceDir.trim() ? path.resolve(sourceDir.trim()) : this.paths.magpieDir();
    return path.join(baseDir, "library.json");
  }

  /**
   * 严格只读扫描 library.json 并分类全部条目（零磁盘写入、零改权限）。
   */
  async preview(sourceDir?: string): Promise<MagpiePreviewData> {
    const libPath = this.resolveLibraryPath(sourceDir); // 目标 library.json 路径
    let rawText: string;
    try {
      rawText = await fs.readFile(libPath, "utf8"); // 仅执行只读 readFile
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`未找到 Magpie 配置文件：${libPath}`);
      }
      throw new Error(this.redactor.redactString(`读取 Magpie library.json 失败：${(err as Error).message}`));
    }

    let doc: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawText) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("顶层结构不是合法 JSON 对象");
      }
      doc = parsed as Record<string, unknown>;
    } catch (err) {
      throw new Error(`Magpie library.json 语法解析失败：${(err as Error).message}`);
    }

    const currentConfig = normalizeMcpStoredConfig(this.config.read<unknown>("mcp")); // 读取现有已纳管服务检测冲突
    const existingById = new Map<string, McpStoredServer>();
    const existingByName = new Map<string, McpStoredServer>();
    for (const s of currentConfig.servers) {
      existingById.set(s.serverId, s);
      existingByName.set(s.name, s);
    }

    // 收集未纳管外部客户端清单（来自顶层 applied 与 mcp[].agents）
    const unmanagedSet = new Set<string>();
    if (doc.applied && typeof doc.applied === "object" && !Array.isArray(doc.applied)) {
      for (const clientName of Object.keys(doc.applied as Record<string, unknown>)) {
        if (!MANAGED_MCP_AGENT_SET.has(clientName)) unmanagedSet.add(clientName);
      }
    }

    const rawMcpList: unknown[] = Array.isArray(doc.mcp)
      ? doc.mcp
      : doc.mcp && typeof doc.mcp === "object"
        ? Object.entries(doc.mcp as Record<string, unknown>).map(([k, v]) =>
            v && typeof v === "object" ? { name: k, ...(v as Record<string, unknown>) } : v,
          )
        : []; // 兼容标准数组与字典形态

    const items: ParsedMagpieMcpItem[] = []; // 收集全量分类条目
    for (let idx = 0; idx < rawMcpList.length; idx += 1) {
      const entry = rawMcpList[idx];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) { // 非对象坏条目
        items.push({
          serverId: `invalid-${idx}`,
          name: `invalid-${idx}`,
          valid: false,
          invalidReason: "条目不是合法 JSON 对象",
          conflict: false,
          dependsOnMagpie: false,
          warning: "格式损坏：条目不是对象，导入时将被跳过",
          hidden: false,
          sourceAgents: [],
          hasExplicitAgents: false,
          disabledTools: [],
        });
        continue;
      }

      const rec = entry as Record<string, unknown>;
      const rawName = typeof rec.name === "string" ? rec.name.trim() : "";
      const rawId = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : typeof rec.serverId === "string" && rec.serverId.trim() ? rec.serverId.trim() : rawName;
      const serverId = rawId || `invalid-${idx}`;
      const name = rawName || serverId;

      // 提取源 agents 并登记未纳管客户端
      const hasExplicitAgents = Array.isArray(rec.agents);
      const sourceAgents: string[] = [];
      if (Array.isArray(rec.agents)) {
        for (const a of rec.agents) {
          if (typeof a !== "string" || !a.trim()) continue;
          const clean = a.trim();
          if (MANAGED_MCP_AGENT_SET.has(clean)) {
            sourceAgents.push(clean);
          } else {
            unmanagedSet.add(clean);
          }
        }
      }

      const disabledTools = Array.isArray(rec.disabledTools)
        ? rec.disabledTools.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        : [];
      const hidden = rec.hidden === true;

      // 判定冲突（优先同 serverId，其次同名）
      const existingMatch = existingById.get(serverId) ?? existingByName.get(name);
      const conflict = Boolean(existingMatch);

      // 解析传输协议与必需字段校验
      const explicitTransport = typeof rec.transport === "string" ? rec.transport.trim().toLowerCase() : typeof rec.type === "string" ? rec.type.trim().toLowerCase() : "";
      const command = typeof rec.command === "string" ? rec.command.trim() : undefined;
      const url = typeof rec.url === "string" ? rec.url.trim() : undefined;
      const args = Array.isArray(rec.args) ? rec.args.filter((v): v is string => typeof v === "string") : undefined;
      const cwd = typeof rec.cwd === "string" && rec.cwd.trim() ? rec.cwd.trim() : undefined;
      const env = extractStringRecord(rec.env);
      const headers = extractStringRecord(rec.headers);

      let transport: McpTransportKind | undefined;
      let invalidReason: string | undefined;

      if (!rawName && !rawId) {
        invalidReason = "缺少必填的 name / serverId 字段";
      } else if (explicitTransport === "stdio" || (!explicitTransport && command)) {
        transport = "stdio";
        if (!command) {
          invalidReason = "stdio 类型缺少必填的 command 字段";
        } else if (rec.args !== undefined && !Array.isArray(rec.args)) {
          invalidReason = "stdio 类型的 args 字段必须为字符串数组";
        }
      } else if (explicitTransport === "http" || explicitTransport === "streamable-http" || explicitTransport === "remote" || (!explicitTransport && url)) {
        transport = "http";
        if (!url || !isValidHttpUrl(url)) {
          invalidReason = "http 类型缺少合法的 http(s) URL";
        }
      } else if (explicitTransport === "sse") {
        transport = "sse";
        if (!url || !isValidHttpUrl(url)) {
          invalidReason = "sse 类型缺少合法的 http(s) URL";
        }
      } else {
        invalidReason = explicitTransport
          ? `不支持的传输类型 '${explicitTransport}'`
          : "缺少 transport/command/url，无法判定传输协议";
      }

      const dependsOnMagpie = isMagpieUrl(url); // 精确检测是否指回 Magpie 3425（如 minimax）
      const warnings: string[] = [];
      if (invalidReason) warnings.push(`不兼容坏格式：${invalidReason}`);
      if (dependsOnMagpie) warnings.push("该服务指向本机 Magpie (3425)，导入后将默认禁用以避免阻断 Magpie 退场");
      if (conflict && !invalidReason) warnings.push(`与现有服务 '${existingMatch?.serverId}' 存在同名冲突，默认跳过`);

      items.push({
        serverId,
        name,
        ...(transport ? { transport } : {}),
        valid: !invalidReason,
        ...(invalidReason ? { invalidReason } : {}),
        conflict,
        ...(existingMatch ? { conflictServerId: existingMatch.serverId } : {}),
        dependsOnMagpie,
        ...(warnings.length > 0 ? { warning: warnings.join("；") } : {}),
        hidden,
        sourceAgents,
        hasExplicitAgents,
        disabledTools,
        ...(command ? { command } : {}),
        ...(args ? { args } : {}),
        ...(cwd ? { cwd } : {}),
        ...(url ? { url } : {}),
        ...(env ? { env } : {}),
        ...(headers ? { headers } : {}),
      });
    }

    return {
      totalCount: items.length,
      items,
      unmanagedClients: [...unmanagedSet].sort(),
    };
  }

  /**
   * 应用 Magpie 导入：绝不写源目录；将敏感 env/headers 存入 SecretsVault 替换为 secretRef；支持 skip/overwrite 策略且幂等。
   */
  async apply(input: {
    sourceDir?: string;
    conflictStrategy: "skip" | "overwrite";
    selectedServerIds?: readonly string[];
  }): Promise<MagpieApplyResult> {
    return runWithMcpWriteLock(this.config, async () => { // 在锁内重新判定冲突与可覆盖目标
      const staged: string[] = []; // 只跟踪当前旧导入新写入的引用
      const replaced: string[] = []; // 保存成功后可回收的原引用
      try {
        const result = await this.applyLocked(input, staged, replaced); // 旧 skip 与 overwrite 语义保持原样
        await deleteUnreferencedMcpSecrets(this.config, this.secrets, replaced); // 完成覆盖后回收未再使用的引用
        return result; // 原结果用于连接池失效与通知
      } catch (err) {
        await deleteUnreferencedMcpSecrets(this.config, this.secrets, staged); // 上游写失败时只回收未提交的凭据
        throw err; // 保持旧入口错误行为
      }
    }); // 释放公共写队列
  }

  private async applyLocked( // 执行旧入口原有写入计划，调用方持有 MCP 写锁
    input: Parameters<MagpieImporter["apply"]>[0], // 沿用现有导入契约
    staged: string[], // 本次新建 Vault 引用
    replaced: string[], // 被覆盖旧记录的引用
  ): Promise<MagpieApplyResult> { // 保持原 RPC 返回形状
    const previewData = await this.preview(input.sourceDir); // 重新只读解析最新源清单
    const selectedSet = input.selectedServerIds ? new Set(input.selectedServerIds) : null; // 可选子集过滤

    const imported: string[] = []; // 本次入库/覆盖的 serverId
    const skipped: string[] = []; // 本次冲突跳过保留原值的 serverId
    const invalid: Array<{ serverId: string; reason: string }> = []; // 坏项列表
    const overwrittenServerIds: string[] = []; // 显式覆盖的已有 serverId

    // 预先整理本次需写入 Vault 的凭据与配置计划（确保写 config 前凭据已安全 0600 落盘）
    interface PlannedImport {
      targetServerId: string;
      isOverwrite: boolean;
      item: ParsedMagpieMcpItem;
      plainEnv?: Record<string, string>;
      envSecretRefs?: Record<string, string>;
      plainHeaders?: Record<string, string>;
      headerSecretRefs?: Record<string, string>;
    }
    const planned: PlannedImport[] = [];

    for (const item of previewData.items) {
      if (selectedSet && !selectedSet.has(item.serverId) && !selectedSet.has(item.name) && !(item.conflictServerId && selectedSet.has(item.conflictServerId))) {
        continue; // 未被勾选则跳过
      }
      if (!item.valid || !item.transport) { // 坏格式绝不入库
        invalid.push({ serverId: item.serverId, reason: item.invalidReason ?? "格式非法" });
        continue;
      }
      if (item.conflict) { // 同名/同 ID 冲突处置
        const existingId = item.conflictServerId ?? item.serverId;
        if (input.conflictStrategy === "skip") { // 默认跳过：完整保留已有记录原值
          skipped.push(existingId);
          continue;
        }
        // overwrite：强制复用原 serverId 并标记需要淘汰旧连接与缓存
        const targetServerId = existingId;
        const secretSplit = await this.storeSecretsForItem(targetServerId, item, staged);
        planned.push({ targetServerId, isOverwrite: true, item, ...secretSplit });
        overwrittenServerIds.push(targetServerId);
        imported.push(targetServerId);
        continue;
      }

      // 新增健康条目
      const targetServerId = item.serverId;
      const secretSplit = await this.storeSecretsForItem(targetServerId, item, staged);
      planned.push({ targetServerId, isOverwrite: false, item, ...secretSplit });
      imported.push(targetServerId);
    }

    if (planned.length === 0) { // 若无可导入项则零写盘直接返回
      return { imported, skipped, invalid, overwrittenServerIds };
    }

    await this.config.update<unknown>("mcp", (prevRaw) => { // 一次性原子更新 ConfigStore("mcp")，保证 M4 实时可见
      const next = normalizeMcpStoredConfig(prevRaw);
      const serverIndexById = new Map<string, number>();
      next.servers.forEach((s, i) => serverIndexById.set(s.serverId, i));

      for (const plan of planned) {
        const { targetServerId, item } = plan;
        const existingIdx = serverIndexById.get(targetServerId);
        const nextRev = allocateNextServerRevision(next, targetServerId); // 跨删除/覆盖严格单调递增 configRevision（修复 S09）

        // 指向 Magpie 3425 的项（如 minimax）强制默认禁用；源标记 hidden 的项默认禁用，其余默认启用
        const enabled = item.dependsOnMagpie ? false : !item.hidden;

        const storedServer: McpStoredServer = {
          serverId: targetServerId,
          name: item.name,
          transport: item.transport!,
          enabled,
          ...(item.command !== undefined ? { command: item.command } : {}),
          ...(item.args !== undefined ? { args: [...item.args] } : {}),
          ...(item.cwd !== undefined ? { cwd: item.cwd } : {}),
          ...(plan.plainEnv ? { env: plan.plainEnv } : {}),
          ...(plan.envSecretRefs ? { envSecretRefs: plan.envSecretRefs } : {}),
          ...(item.url !== undefined ? { url: item.url } : {}),
          ...(plan.plainHeaders ? { headers: plan.plainHeaders } : {}),
          ...(plan.headerSecretRefs ? { headerSecretRefs: plan.headerSecretRefs } : {}),
          configRevision: nextRev,
          dependsOnMagpie: item.dependsOnMagpie,
          source: "magpie",
        };

        if (existingIdx !== undefined) {
          const old = next.servers[existingIdx]!; // 跟踪本次明确覆盖的上游
          replaced.push(...Object.values(old.envSecretRefs ?? {}), ...Object.values(old.headerSecretRefs ?? {})); // 成功后按配置引用状态回收
          next.servers[existingIdx] = storedServer; // 原地覆盖复用原 serverId
        } else {
          serverIndexById.set(targetServerId, next.servers.length);
          next.servers.push(storedServer); // 追加新记录
        }

        // 同步 5 个受管端点的 agent 分配与 disabledTools 策略
        const allowedAgentSet = item.hasExplicitAgents
          ? new Set(item.sourceAgents)
          : new Set<string>(DEFAULT_REGISTERED_MCP_AGENTS);
        for (const agentId of DEFAULT_REGISTERED_MCP_AGENTS) {
          const ep = next.endpoints[agentId];
          if (!ep) continue;
          const policy: McpEndpointServerPolicy = {
            enabled: allowedAgentSet.has(agentId),
            disabledTools: [...item.disabledTools],
          };
          ep.servers[targetServerId] = policy;
        }
      }

      return next;
    });

    return { imported, skipped, invalid, overwrittenServerIds };
  }

  private async storeSecretsForItem( // 拆分单条目的敏感 env/headers 入 0600 SecretsVault，保留非敏感字段
    serverId: string,
    item: ParsedMagpieMcpItem,
    staged: string[], // 失败时仅回收本次写入的引用
  ): Promise<{
    plainEnv?: Record<string, string>;
    envSecretRefs?: Record<string, string>;
    plainHeaders?: Record<string, string>;
    headerSecretRefs?: Record<string, string>;
  }> {
    let plainEnv: Record<string, string> | undefined;
    let envSecretRefs: Record<string, string> | undefined;
    if (item.env) {
      for (const [k, v] of Object.entries(item.env)) {
        if (isSensitiveKeyValue(k, v)) { // 敏感项写入 SecretsVault（确定性键名保幂等）
          const ref = await stageMcpSecret(this.config, this.secrets, buildMcpSecretRef(serverId, "env", k), v, staged); // 保持旧命名，覆盖时保护原修订
          envSecretRefs = envSecretRefs ?? {};
          envSecretRefs[k] = ref;
        } else {
          plainEnv = plainEnv ?? {};
          plainEnv[k] = v;
        }
      }
    }

    let plainHeaders: Record<string, string> | undefined;
    let headerSecretRefs: Record<string, string> | undefined;
    if (item.headers) {
      for (const [k, v] of Object.entries(item.headers)) {
        if (isSensitiveKeyValue(k, v)) { // 敏感请求头写入 SecretsVault（确定性键名保幂等）
          const ref = await stageMcpSecret(this.config, this.secrets, buildMcpSecretRef(serverId, "header", k), v, staged); // 保持旧命名，覆盖时保护原修订
          headerSecretRefs = headerSecretRefs ?? {};
          headerSecretRefs[k] = ref;
        } else {
          plainHeaders = plainHeaders ?? {};
          plainHeaders[k] = v;
        }
      }
    }

    return { plainEnv, envSecretRefs, plainHeaders, headerSecretRefs };
  }
}
