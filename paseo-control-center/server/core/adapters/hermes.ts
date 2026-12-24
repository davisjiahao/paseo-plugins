import fs from "node:fs/promises"; // 引入只读文件系统 API 扫描安全 profile 目录与读取 YAML
import path from "node:path"; // 引入路径拼接与规范化工具
import { Document, isMap, parseDocument, YAMLMap } from "yaml"; // 引入 yaml 文档解析器以保留注释、键序与手工字段
import { GATEWAY_TOKEN_ENV_VAR } from "../../../shared/constants"; // 引入本地网关 Token 环境变量名常量
import { isMagpieModelRef, isMagpieUrl, isPccLocalUrl } from "../../../shared/magpie-detect"; // 引入 Magpie 3425 与 PCC 本地端点判定
import type {
  DimensionStatus,
  MagpieReference,
  PreviewTakeoverResult,
  TakeoverDimension,
  TakeoverSettings,
  TargetInspection,
} from "../../../shared/types"; // 引入正式共享状态、设置与引用契约类型
import type { PreloadedFileEntry } from "../atomic-fs"; // 引入预加载文件类型
import type { PathResolver } from "../paths"; // 引入可注入路径解析器
import {
  assertSafeNoSymlinkPath,
  buildYamlPreviewFileDiff,
  HERMES_SUPPORTED_EFFORTS,
  normalizeEffortSetting,
} from "./isolated-types"; // 引入安全路径校验、档位常量与 YAML 脱敏预览构造器
import {
  aggregateTargetStatus,
  anchorsFromPreloaded,
  buildCatalogMappingIndex,
  collectAnchors,
  computeEffectiveFingerprint,
  constantTimeTokenEqual,
  createPreviewScopedRedactor,
  isLegacyMagpieMcpEntry,
  preloadManagedFiles,
  resolveTokenFromConfigValue,
  verifyGatewayBearerToken,
  writeManagedTargetFile,
  type ClientAdapter,
  type EffectiveProbeDescriptor,
  type TakeoverWriteContext,
} from "./types"; // 引入适配器统一接口与工具函数

// 改动原因：实现 Hermes Agent 多配置档与按服务独立 MCP 适配器；业务背景：支持 default (~/.hermes/config.yaml) 与 profiles/<name>/config.yaml 隔离配置，保留 YAML 注释、手工字段与原有 MCP 服务，严格拒绝符号链接与路径逃逸；影响范围：server/core/adapters/hermes.ts

const HERMES_PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/; // 安全 profile 目录名正则（禁止斜杠、点号穿越、空字节与前导连字符）
const PCC_HERMES_MCP_URL_RE = /^http:\/\/127\.0\.0\.1:(\d+)\/mcp\/hermes\/([^/?#]+)$/; // 识别 PCC 按服务独立暴露的 Hermes MCP 端点

const HERMES_ROLE_PATHS: Readonly<Record<"vision" | "compact" | "summary" | "subagent", readonly string[]>> = { // 映射 PCC 角色键至真实 Hermes config.yaml 配置路径
  vision: ["auxiliary", "vision"], // Hermes 视觉辅助任务块
  compact: ["auxiliary", "compression"], // Hermes 上下文压缩辅助任务块
  summary: ["auxiliary", "title_generation"], // 沿用协议键 summary，仅对应会话标题生成，摘要压缩由 compact 配置
  subagent: ["delegation"], // Hermes 子代理委派配置块
};

const HERMES_ROLE_KEYS = ["vision", "compact", "summary", "subagent"] as const; // 支持的 4 个 Hermes 辅助角色键
const PCC_GATEWAY_TOKEN_RE = /^pcc_[0-9a-f]{48}$/; // 匹配 SecretsVault 生成的本地网关令牌格式（pcc_ + 48 位小写十六进制）

function parseLoopbackV1Url(raw: unknown): { port: number; normalized: string } | null { // 仅识别非 Magpie 的本机 HTTP /v1 精确端点
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || isMagpieUrl(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:") return null;
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return null;
    if (parsed.pathname !== "/v1" && parsed.pathname !== "/v1/") return null;
    if (parsed.search || parsed.hash || parsed.username || parsed.password) return null;
    const port = parsed.port ? Number(parsed.port) : 80;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { port, normalized: `${parsed.origin}/v1` };
  } catch {
    return null;
  }
}

function isPccCredentialValue( // 判定凭据是否为 PCC 专用环境变量引用、网关令牌格式或当前活跃令牌
  rawApiKey: string,
  expectedGatewayToken: string | undefined,
  envMap: NodeJS.ProcessEnv,
  envVarName: string,
): boolean {
  const resolved = resolveTokenFromConfigValue(rawApiKey, envMap);
  if (!resolved) return false;
  if (resolved.source === "env") return resolved.envVar === envVarName;
  if (PCC_GATEWAY_TOKEN_RE.test(resolved.token)) return true;
  return Boolean(expectedGatewayToken && constantTimeTokenEqual(resolved.token, expectedGatewayToken));
}

function sameCredentialValue(a: string, b: string, envMap: NodeJS.ProcessEnv): boolean { // 常量时间比对两处凭据（同 env 变量名或解析后同非空值）
  const resolvedA = resolveTokenFromConfigValue(a, envMap);
  const resolvedB = resolveTokenFromConfigValue(b, envMap);
  if (!resolvedA || !resolvedB) return false;
  if (resolvedA.source === "env" && resolvedB.source === "env") {
    return resolvedA.envVar === resolvedB.envVar;
  }
  if (!resolvedA.token || !resolvedB.token) return false;
  return constantTimeTokenEqual(resolvedA.token, resolvedB.token);
}

function hasMatchingPccMcpProof( // 检查是否存在同端口且同 Bearer 凭据的 PCC /mcp/hermes/ 条目作为辅助归属证据
  data: Record<string, unknown>,
  port: number,
  rawApiKey: string,
  envMap: NodeJS.ProcessEnv,
): boolean {
  const mcpServers = asPlainRecord(data.mcp_servers);
  if (!mcpServers) return false;
  for (const entry of Object.values(mcpServers)) {
    const rec = asPlainRecord(entry);
    const parsed = parsePccHermesMcpUrl(rec?.url);
    if (!parsed || parsed.port !== port) continue;
    const auth = asPlainRecord(rec?.headers)?.Authorization;
    if (typeof auth === "string" && /^Bearer\s+/i.test(auth.trim()) && sameCredentialValue(auth, rawApiKey, envMap)) {
      return true;
    }
  }
  return false;
}

function isPccManagedRoleBlock(params: { // 基于主模型同源同凭据、当前端口 PCC 凭据或同端口 MCP 证据判定角色归属（绝不凭任一本机端口）
  data: Record<string, unknown>;
  roleBlock: Record<string, unknown>;
  activePort: number;
  expectedGatewayToken: string | undefined;
  envMap: NodeJS.ProcessEnv;
  envVarName: string;
}): boolean {
  const { data, roleBlock, activePort, expectedGatewayToken, envMap, envVarName } = params;
  const roleProvider = typeof roleBlock.provider === "string" ? roleBlock.provider.trim().toLowerCase() : "";
  const roleUrl = parseLoopbackV1Url(roleBlock.base_url);
  const roleApiKey = typeof roleBlock.api_key === "string" ? roleBlock.api_key.trim() : "";
  if (roleProvider !== "custom" || !roleUrl || !roleApiKey) return false;

  const expectedBaseUrl = `http://127.0.0.1:${activePort}/v1`;
  // 证据 1：主模型自身具有可靠 PCC 归属证据，且角色与主模型同 provider/同源/同凭据（防误覆盖手工同源 11434）
  const modelObj = asPlainRecord(data.model);
  const modelProvider = typeof modelObj?.provider === "string" ? modelObj.provider.trim().toLowerCase() : "";
  const modelUrl = parseLoopbackV1Url(modelObj?.base_url);
  const modelApiKey = typeof modelObj?.api_key === "string" ? modelObj.api_key.trim() : "";
  const modelIsPcc =
    modelProvider === "custom" &&
    modelUrl !== null &&
    modelApiKey.length > 0 &&
    (modelUrl.normalized === expectedBaseUrl ||
      isPccCredentialValue(modelApiKey, expectedGatewayToken, envMap, envVarName) ||
      hasMatchingPccMcpProof(data, modelUrl.port, modelApiKey, envMap));
  if (modelIsPcc && modelUrl.normalized === roleUrl.normalized && sameCredentialValue(modelApiKey, roleApiKey, envMap)) {
    return true;
  }

  // 证据 2：主模型已被先期更新而角色仍滞留在当前活跃端口，且角色自身携带 PCC 凭据特征
  if (roleUrl.normalized === expectedBaseUrl && isPccCredentialValue(roleApiKey, expectedGatewayToken, envMap, envVarName)) {
    return true;
  }

  // 证据 3：角色与当前配置中的 PCC 独立 MCP 端点同端口且同 Bearer 凭据
  return hasMatchingPccMcpProof(data, roleUrl.port, roleApiKey, envMap);
}

type YamlReadResult =
  | { kind: "missing"; rawText: null; doc: null; data: null }
  | { kind: "ok"; rawText: string; doc: Document; data: Record<string, unknown> }
  | { kind: "parse_error"; rawText: string; message: string };

/**
 * 规范化并校验 Hermes profile 名称：undefined / "" / "default" 统一映射到 "default"，其余须满足安全目录名正则。
 */
export function normalizeHermesProfileName(profile?: string): string {
  if (profile === undefined) return "default";
  const trimmed = profile.trim();
  if (trimmed === "" || trimmed === "default") return "default";
  if (!HERMES_PROFILE_NAME_RE.test(trimmed)) {
    throw new Error(`INVALID_HERMES_PROFILE: 非法的 Hermes profile 名称（仅允许字母、数字、下划线和连字符）`);
  }
  return trimmed;
}

function formatSafeYamlParseError(err: unknown): string { // 仅输出行列位置，绝不在 PARSE_ERROR 中回显原始 YAML 文本
  const e = err as { linePos?: Array<{ line?: number; col?: number }> };
  const first = e?.linePos?.[0];
  if (typeof first?.line === "number" && typeof first?.col === "number") {
    return `YAML 语法错误（第 ${first.line} 行第 ${first.col} 列）`;
  }
  return "YAML 语法错误";
}

function asPlainRecord(value: unknown): Record<string, unknown> | null { // 安全窄化普通键值对象
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function parsePccHermesMcpUrl(url: unknown): { port: number; serverId: string } | null { // 解析 PCC Hermes 单服务 MCP URL 并还原服务 ID
  if (typeof url !== "string") return null;
  const match = PCC_HERMES_MCP_URL_RE.exec(url.trim());
  if (!match?.[1] || !match[2]) return null;
  try {
    const serverId = decodeURIComponent(match[2]);
    if (!serverId) return null;
    return { port: Number(match[1]), serverId };
  } catch {
    return null;
  }
}

function ensureNestedYamlMap(doc: Document, pathKeys: readonly string[]): YAMLMap { // 沿路径定位或创建 YAMLMap，同时尽量保留原有节点与注释
  if (!doc.contents || !isMap(doc.contents)) {
    doc.contents = doc.createNode({}) as YAMLMap;
  }
  let current = doc.contents as YAMLMap;
  for (const key of pathKeys) {
    const existing = current.get(key, true);
    if (isMap(existing)) {
      current = existing;
    } else {
      const created = doc.createNode({}) as YAMLMap;
      current.set(key, created);
      current = created;
    }
  }
  return current;
}

function extractPrimaryModel(data: Record<string, unknown>): string | undefined { // 兼容读取 Hermes model.default / model.model / model.name 与标量 model
  const rawModel = data.model;
  if (typeof rawModel === "string" && rawModel.trim().length > 0) return rawModel.trim();
  const modelObj = asPlainRecord(rawModel);
  if (!modelObj) return undefined;
  for (const key of ["default", "model", "name"] as const) {
    const val = modelObj[key];
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
  }
  return undefined;
}

function extractPrimaryEffort(data: Record<string, unknown>): string | undefined { // 读取 Hermes 主思考强度（优先 agent.reasoning_effort，兼容 model.reasoning_effort）
  const agentObj = asPlainRecord(data.agent);
  const modelObj = asPlainRecord(data.model);
  const raw =
    typeof agentObj?.reasoning_effort === "string" && agentObj.reasoning_effort.trim().length > 0
      ? agentObj.reasoning_effort.trim().toLowerCase()
      : typeof modelObj?.reasoning_effort === "string" && modelObj.reasoning_effort.trim().length > 0
        ? modelObj.reasoning_effort.trim().toLowerCase()
        : undefined;
  return raw;
}

function extractRoleBlock(data: Record<string, unknown>, roleKey: (typeof HERMES_ROLE_KEYS)[number]): Record<string, unknown> | null { // 按真实 Hermes 配置路径读取角色块
  const pathKeys = HERMES_ROLE_PATHS[roleKey];
  let cursor: unknown = data;
  for (const seg of pathKeys) {
    const obj = asPlainRecord(cursor);
    if (!obj) return null;
    cursor = obj[seg];
  }
  return asPlainRecord(cursor);
}

function extractSettingsFromHermesData(data: Record<string, unknown>, profileName: string): TakeoverSettings { // 从已解析的 Hermes YAML 提取结构化 TakeoverSettings
  const settings: TakeoverSettings = { profile: profileName };
  const primaryModel = extractPrimaryModel(data);
  if (primaryModel) settings.primaryModel = primaryModel;
  const primaryEffort = extractPrimaryEffort(data);
  if (primaryEffort) settings.primaryEffort = primaryEffort;

  const roles: NonNullable<TakeoverSettings["roles"]> = {};
  for (const roleKey of HERMES_ROLE_KEYS) {
    const block = extractRoleBlock(data, roleKey);
    if (!block) continue;
    const model = typeof block.model === "string" ? block.model.trim() : "";
    const effort =
      typeof block.reasoning_effort === "string" && block.reasoning_effort.trim().length > 0
        ? block.reasoning_effort.trim().toLowerCase()
        : undefined;
    if (model || effort) {
      roles[roleKey] = effort ? { model, effort } : { model };
    }
  }
  if (Object.keys(roles).length > 0) {
    settings.roles = roles;
  }

  const mcpServers = asPlainRecord(data.mcp_servers);
  if (mcpServers) {
    const selectedIds: string[] = [];
    for (const entry of Object.values(mcpServers)) {
      const rec = asPlainRecord(entry);
      const parsed = parsePccHermesMcpUrl(rec?.url);
      if (parsed && !selectedIds.includes(parsed.serverId)) {
        selectedIds.push(parsed.serverId);
      }
    }
    if (selectedIds.length > 0) {
      settings.selectedMcpIds = selectedIds;
    }
  }
  return settings;
}

export class HermesClientAdapter implements ClientAdapter { // Hermes Agent 多配置档与独立 MCP 适配器（按请求新建，无跨请求共享可变状态）
  readonly targetId = "hermes" as const; // 目标标识
  readonly displayName = "Hermes Agent"; // 面向 UI 展示名称
  readonly applicableDimensions: readonly TakeoverDimension[] = ["providers", "mcp"] as const; // 双维度均支持独立接管

  private readonly profileName: string; // 已校验的不可变 profile 名称（default 或实际目录名）
  private readonly hermesRoot: string; // ~/.hermes 根目录（基于 paths.homeDir() 派生）
  private readonly configPath: string; // 当前 profile 对应的 config.yaml 绝对路径

  constructor(private readonly paths: PathResolver, profile?: string) {
    this.profileName = normalizeHermesProfileName(profile); // 构造期即阻断非法 profile 名
    this.hermesRoot = path.join(this.paths.homeDir(), ".hermes"); // 严格复用 PathResolver.homeDir()
    this.configPath =
      this.profileName === "default"
        ? path.join(this.hermesRoot, "config.yaml")
        : path.join(this.hermesRoot, "profiles", this.profileName, "config.yaml");
  }

  getManagedFiles(_dimensions?: readonly TakeoverDimension[]): string[] { // 返回当前 profile 的 config.yaml 路径（签名保持不变）
    return [this.configPath];
  }

  private async readYamlSafe(
    filePath: string,
    preloadedFiles?: ReadonlyMap<string, PreloadedFileEntry>,
  ): Promise<YamlReadResult> { // 强制先过防软链/防逃逸安全校验，再只读解析 YAML（保留注释 Document）
    try {
      await assertSafeNoSymlinkPath(this.hermesRoot, filePath, "file");
    } catch (err) {
      return {
        kind: "parse_error",
        rawText: "",
        message: err instanceof Error ? err.message : "路径安全校验失败：拒绝符号链接或越界路径",
      };
    }

    const cached = preloadedFiles?.get(filePath);
    let rawText: string;
    if (cached) {
      if (!cached.existed || cached.bytes === null) {
        return { kind: "missing", rawText: null, doc: null, data: null };
      }
      rawText = cached.bytes.toString("utf8");
    } else {
      try {
        rawText = await fs.readFile(filePath, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return { kind: "missing", rawText: null, doc: null, data: null };
        }
        const code = (err as NodeJS.ErrnoException).code;
        return { kind: "parse_error", rawText: "", message: code ? `配置文件读取失败 (${code})` : "配置文件读取失败" };
      }
    }

    if (rawText.trim().length === 0) {
      const emptyDoc = parseDocument("{}\n");
      return { kind: "ok", rawText, doc: emptyDoc, data: {} };
    }

    try {
      const doc = parseDocument(rawText);
      if (doc.errors.length > 0) {
        return { kind: "parse_error", rawText, message: formatSafeYamlParseError(doc.errors[0]) };
      }
      const jsVal = doc.toJS() as unknown;
      if (jsVal === null || jsVal === undefined) {
        return { kind: "ok", rawText, doc: parseDocument("{}\n"), data: {} };
      }
      if (typeof jsVal !== "object" || Array.isArray(jsVal)) {
        return { kind: "parse_error", rawText, message: "Hermes config.yaml 顶层必须为 YAML 映射对象" };
      }
      return { kind: "ok", rawText, doc, data: jsVal as Record<string, unknown> };
    } catch (err) {
      return { kind: "parse_error", rawText, message: formatSafeYamlParseError(err) };
    }
  }

  private async discoverSafeProfiles(): Promise<Record<string, TakeoverSettings>> { // 只读枚举安全的 default 与 profiles/<name> 有效设置（严格跳过软链与越界目录）
    const profiles: Record<string, TakeoverSettings> = {};

    // 1) 检查默认配置 ~/.hermes/config.yaml
    const defaultPath = path.join(this.hermesRoot, "config.yaml");
    const defaultRes = await this.readYamlSafe(defaultPath);
    if (defaultRes.kind === "ok") {
      profiles.default = extractSettingsFromHermesData(defaultRes.data, "default");
    }

    // 2) 安全枚举 ~/.hermes/profiles/<name>/config.yaml（严禁跟随软链）
    const profilesDir = path.join(this.hermesRoot, "profiles");
    try {
      await assertSafeNoSymlinkPath(this.hermesRoot, profilesDir, "dir");
      const entries = await fs.readdir(profilesDir, { withFileTypes: true });
      for (const entry of entries) {
        const name = entry.name;
        if (name === "default" || !HERMES_PROFILE_NAME_RE.test(name)) continue;
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        const candidateConfig = path.join(profilesDir, name, "config.yaml");
        const readRes = await this.readYamlSafe(candidateConfig);
        if (readRes.kind === "ok") {
          profiles[name] = extractSettingsFromHermesData(readRes.data, name);
        }
      }
    } catch {
      // profiles 目录不存在或存在安全异常时仅跳过枚举，不影响当前目标探测
    }

    return profiles;
  }

  private buildNextYaml(
    readRes: Extract<YamlReadResult, { kind: "missing" | "ok" }>,
    dims: readonly TakeoverDimension[],
    ctx: TakeoverWriteContext,
  ): { text: string; warnings: string[] } { // 在保注释 YAML Document 上按选中维度与显式修改字段执行最小增量合并
    // 显式标注 Document 基类以兼容新建空文档与已解析文档的 YAMLMap 赋值（修复 yaml v2 Document.Parsed TS2322）
    const doc: Document = readRes.kind === "ok" && readRes.rawText.trim().length > 0 ? parseDocument(readRes.rawText) : parseDocument("{}\n");
    if (!doc.contents || !isMap(doc.contents)) {
      doc.contents = doc.createNode({}) as YAMLMap;
    }
    const rootMap = doc.contents as YAMLMap;
    const existingData = readRes.data ?? {};
    const settings = ctx.settings;
    const warnings: string[] = [];
    const expectedBaseUrl = `http://127.0.0.1:${ctx.activePort}/v1`;
    const apiKeyValue = ctx.useEnvRef ? `\${${ctx.envVarName}}` : ctx.gatewayToken;
    const authHeader = ctx.useEnvRef ? `Bearer \${${ctx.envVarName}}` : `Bearer ${ctx.gatewayToken}`;

    if (dims.includes("providers")) {
      // 清理指向旧 Magpie 3425 的顶层遗留字段（保留非 Magpie 手工字段）
      for (const legacyKey of ["base_url", "api_base"] as const) {
        const val = existingData[legacyKey];
        if (typeof val === "string" && isMagpieUrl(val)) {
          rootMap.delete(legacyKey);
        }
      }
      if (typeof existingData.provider === "string" && existingData.provider.trim().toLowerCase() === "magpie") {
        rootMap.delete("provider");
      }

      // 将可能存在的标量 model: "xxx" 规范化为映射 model: { default: "xxx" }，并保留其他手工字段
      const prevScalarModel = typeof existingData.model === "string" ? existingData.model.trim() : undefined;
      const modelMap = ensureNestedYamlMap(doc, ["model"]);
      if (prevScalarModel && !modelMap.has("default")) {
        modelMap.set("default", prevScalarModel);
      }

      modelMap.set("provider", "custom");
      modelMap.set("base_url", expectedBaseUrl);
      modelMap.set("api_key", apiKeyValue);
      if (modelMap.has("api_base")) {
        modelMap.delete("api_base"); // Hermes 仅读取 model.base_url，清理遗留 api_base 别名避免混淆
      }

      const mapping = buildCatalogMappingIndex(ctx);
      if (settings?.primaryModel !== undefined) {
        const nextPrimary = settings.primaryModel.trim();
        if (nextPrimary.length > 0) {
          modelMap.set("default", nextPrimary);
          modelMap.delete("model");
          modelMap.delete("name");
        }
      } else {
        const currentPrimary = extractPrimaryModel(existingData);
        if (currentPrimary && isMagpieModelRef(currentPrimary)) {
          const bareTarget = currentPrimary.slice("magpie/".length);
          if (!mapping.hasCatalog || mapping.validTargets.has(bareTarget)) {
            modelMap.set("default", bareTarget);
          } else {
            warnings.push(`未在 PCC 启用目录找到映射，已原样保留主模型引用: ${ctx.redactor.redactString(currentPrimary)}`);
          }
        } else if (!currentPrimary && mapping.models.length > 0) {
          modelMap.set("default", mapping.models[0]!.id);
        }
      }

      // 主思考强度写入 agent.reasoning_effort（空串显式清除，未提交保持原样）
      const effortAction = normalizeEffortSetting(settings?.primaryEffort, HERMES_SUPPORTED_EFFORTS, "Hermes 主模型");
      if (effortAction.action === "set") {
        const agentMap = ensureNestedYamlMap(doc, ["agent"]);
        agentMap.set("reasoning_effort", effortAction.value);
      } else if (effortAction.action === "clear") {
        const existingAgent = rootMap.get("agent", true);
        if (isMap(existingAgent)) existingAgent.delete("reasoning_effort");
        modelMap.delete("reasoning_effort");
      }

      // 迁移明确属于旧 Magpie 或可可靠证实由 PCC 托管的角色，保留手工 11434 及其他 URL/凭据（不写入自定义标记避免原生拒绝）
      const envMap = this.paths.getEnv();
      for (const roleKey of HERMES_ROLE_KEYS) {
        const existingRole = extractRoleBlock(existingData, roleKey);
        if (!existingRole || settings?.roles?.[roleKey]) continue;
        const roleUrl = typeof existingRole.base_url === "string" ? existingRole.base_url : undefined;
        const roleProvider = typeof existingRole.provider === "string" ? existingRole.provider.trim().toLowerCase() : "";
        if (
          isMagpieUrl(roleUrl) ||
          roleProvider === "magpie" ||
          isPccManagedRoleBlock({
            data: existingData,
            roleBlock: existingRole,
            activePort: ctx.activePort,
            expectedGatewayToken: ctx.gatewayToken,
            envMap,
            envVarName: ctx.envVarName,
          })
        ) {
          const roleMap = ensureNestedYamlMap(doc, HERMES_ROLE_PATHS[roleKey]);
          roleMap.set("provider", "custom");
          roleMap.set("base_url", expectedBaseUrl);
          roleMap.set("api_key", apiKeyValue);
        }
      }

      // 按显式提交的角色增量更新 auxiliary.* 与 delegation
      if (settings?.roles) {
        for (const [roleKey, roleCfg] of Object.entries(settings.roles)) {
          if (!Object.prototype.hasOwnProperty.call(HERMES_ROLE_PATHS, roleKey)) {
            throw new Error(`INVALID_HERMES_ROLE: 不支持的 Hermes 辅助角色 "${roleKey}"`);
          }
          const typedKey = roleKey as (typeof HERMES_ROLE_KEYS)[number];
          const roleMap = ensureNestedYamlMap(doc, HERMES_ROLE_PATHS[typedKey]);
          const nextModel = roleCfg.model.trim();
          if (nextModel === "") {
            roleMap.set("provider", typedKey === "subagent" ? "" : "auto");
            roleMap.set("model", "");
            roleMap.delete("base_url");
            roleMap.delete("api_key");
          } else {
            roleMap.set("provider", "custom");
            roleMap.set("model", nextModel);
            roleMap.set("base_url", expectedBaseUrl);
            roleMap.set("api_key", apiKeyValue);
          }

          const roleEffort = normalizeEffortSetting(roleCfg.effort, HERMES_SUPPORTED_EFFORTS, `Hermes 角色 ${roleKey}`);
          if (roleEffort.action === "set") {
            roleMap.set("reasoning_effort", roleEffort.value);
          } else if (roleEffort.action === "clear") {
            roleMap.delete("reasoning_effort");
          }
        }
      }
    }

    if (dims.includes("mcp")) {
      const existingMcp = asPlainRecord(existingData.mcp_servers) ?? {};

      // 先只读扫描现有 PCC 托管条目与历史本地 Magpie 3425 条目，避免空选且无变更时凭空创建 mcp_servers: {}
      const existingPccKeyByServerId = new Map<string, string>();
      const existingPccIds: string[] = [];
      const legacyMagpieKeys: string[] = [];
      for (const [entryKey, rawEntry] of Object.entries(existingMcp)) {
        const parsed = parsePccHermesMcpUrl(asPlainRecord(rawEntry)?.url);
        if (parsed) {
          existingPccKeyByServerId.set(parsed.serverId, entryKey);
          if (!existingPccIds.includes(parsed.serverId)) existingPccIds.push(parsed.serverId);
          continue;
        }
        if (isLegacyMagpieMcpEntry(entryKey, rawEntry)) {
          legacyMagpieKeys.push(entryKey);
        }
      }

      // 确定目标选中的 MCP 服务 ID 清单：显式传入优先，并对照真实 ctx.mcpServerIds 过滤未知服务
      const availableSet = ctx.mcpServerIds ? new Set(ctx.mcpServerIds) : null;
      let targetIds: string[];
      if (settings?.selectedMcpIds !== undefined) {
        const deduped = [...new Set(settings.selectedMcpIds.map((id) => id.trim()).filter(Boolean))];
        if (availableSet) {
          targetIds = [];
          for (const id of deduped) {
            if (availableSet.has(id)) {
              targetIds.push(id);
            } else {
              warnings.push(`MCP 服务 "${ctx.redactor.redactString(id)}" 不在当前可用服务清单中，已跳过`);
            }
          }
        } else {
          targetIds = deduped;
        }
      } else if (existingPccIds.length > 0) {
        targetIds = availableSet ? existingPccIds.filter((id) => availableSet.has(id)) : existingPccIds;
      } else {
        targetIds = ctx.mcpServerIds ? [...new Set(ctx.mcpServerIds.map((id) => id.trim()).filter(Boolean))] : [];
      }

      const targetSet = new Set(targetIds);
      const removedPccKeys = [...existingPccKeyByServerId.entries()]
        .filter(([serverId]) => !targetSet.has(serverId))
        .map(([, entryKey]) => entryKey);

      // 仅在确有清理/新增/更新需要时才创建或修改 mcp_servers（空选且无旧 PCC/Magpie 时零改动）
      if (legacyMagpieKeys.length > 0 || removedPccKeys.length > 0 || targetIds.length > 0) {
        const mcpMap = ensureNestedYamlMap(doc, ["mcp_servers"]);
        for (const legacyKey of legacyMagpieKeys) {
          mcpMap.delete(legacyKey);
        }
        // 删除已取消勾选的旧 PCC 条目（绝不触碰用户手工服务）
        for (const removedKey of removedPccKeys) {
          mcpMap.delete(removedKey);
        }

        const isManualOccupied = (candidate: string): boolean =>
          Object.prototype.hasOwnProperty.call(existingMcp, candidate) &&
          !isLegacyMagpieMcpEntry(candidate, existingMcp[candidate]) &&
          parsePccHermesMcpUrl(asPlainRecord(existingMcp[candidate])?.url) === null;
        const usedKeys = new Set<string>(existingPccKeyByServerId.values());

        // 为每个选中的服务写入/更新独立端点 /mcp/hermes/<encodeURIComponent(id)>（保留同条目下的手工字段如 timeout/tools）
        for (const serverId of targetIds) {
          let entryKey = existingPccKeyByServerId.get(serverId);
          if (!entryKey) {
            entryKey = isManualOccupied(serverId) || usedKeys.has(serverId) ? `pcc-${serverId}` : serverId;
            let suffix = 2;
            while (isManualOccupied(entryKey) || usedKeys.has(entryKey)) {
              entryKey = `pcc-${serverId}-${suffix}`;
              suffix += 1;
            }
          }
          usedKeys.add(entryKey);
          const entryMap = ensureNestedYamlMap(doc, ["mcp_servers", entryKey]);
          entryMap.set("url", `http://127.0.0.1:${ctx.activePort}/mcp/hermes/${encodeURIComponent(serverId)}`);
          const headersMap = ensureNestedYamlMap(doc, ["mcp_servers", entryKey, "headers"]);
          headersMap.set("Authorization", authHeader);
        }
      }
    }

    const rendered = doc.toString();
    return {
      text: rendered.endsWith("\n") ? rendered : `${rendered}\n`,
      warnings,
    };
  }

  async inspect(
    activePort: number,
    gatewayTokenEpoch: number,
    expectedGatewayToken?: string,
  ): Promise<TargetInspection> { // 只读探测当前 profile 配置六态、设置回读、多 profile 列表与 Magpie 引用
    const filePath = this.configPath;
    const readRes = await this.readYamlSafe(filePath);
    const files =
      readRes.kind === "parse_error" && readRes.message.includes("SYMLINK_BLOCKED")
        ? [{ path: filePath, existed: false, sha256: null }]
        : await collectAnchors([filePath]);
    const envMap = this.paths.getEnv();
    const magpieRefs: MagpieReference[] = [];
    const parseErrors: Array<{ filePath: string; message: string }> = [];
    const notes: string[] = [`Hermes 当前配置档: ${this.profileName}`];

    let providersStatus: DimensionStatus = "unmanaged";
    let mcpStatus: DimensionStatus = "unmanaged";
    let settings: TakeoverSettings = { profile: this.profileName };

    if (readRes.kind === "missing") {
      providersStatus = "missing";
      mcpStatus = "missing";
    } else if (readRes.kind === "parse_error") {
      providersStatus = "parse_error";
      mcpStatus = "parse_error";
      parseErrors.push({ filePath, message: readRes.message });
    } else {
      const data = readRes.data;
      settings = extractSettingsFromHermesData(data, this.profileName);

      // 1) 分析 providers 维度（model + 辅助角色 Magpie 残留检查）
      const modelObj = asPlainRecord(data.model) ?? {};
      const baseUrl =
        typeof modelObj.base_url === "string"
          ? modelObj.base_url.trim()
          : typeof data.base_url === "string"
            ? data.base_url.trim()
            : undefined;
      const apiKey = typeof modelObj.api_key === "string" ? modelObj.api_key.trim() : "";
      const providerName = typeof modelObj.provider === "string" ? modelObj.provider.trim().toLowerCase() : "";

      if (isMagpieUrl(baseUrl) || providerName === "magpie") {
        magpieRefs.push({
          dimension: "providers",
          filePath,
          location: "model.base_url",
          value: baseUrl ?? providerName,
        });
      }

      for (const roleKey of HERMES_ROLE_KEYS) {
        const block = extractRoleBlock(data, roleKey);
        const roleUrl = typeof block?.base_url === "string" ? block.base_url.trim() : undefined;
        if (isMagpieUrl(roleUrl)) {
          magpieRefs.push({
            dimension: "providers",
            filePath,
            location: `${HERMES_ROLE_PATHS[roleKey].join(".")}.base_url`,
            value: roleUrl ?? "",
          });
        }
      }

      const expectedBaseUrl = `http://127.0.0.1:${activePort}/v1`;
      if (baseUrl === expectedBaseUrl && apiKey.length > 0) {
        const tokenCheck = verifyGatewayBearerToken(apiKey, expectedGatewayToken, envMap);
        if (tokenCheck.status === "matched" || tokenCheck.status === "env_unset") {
          providersStatus = magpieRefs.some((r) => r.dimension === "providers") ? "drifted" : "taken_over";
          if (tokenCheck.reason) notes.push(`providers: ${tokenCheck.reason}`);
        } else {
          providersStatus = "drifted";
          if (tokenCheck.reason) notes.push(`providers: ${tokenCheck.reason}`);
        }
      } else if (
        isPccLocalUrl(baseUrl, activePort) ||
        (typeof baseUrl === "string" && /^http:\/\/127\.0\.0\.1:\d+\/v1\/?$/.test(baseUrl) && !isMagpieUrl(baseUrl))
      ) {
        providersStatus = "drifted";
      } else if (magpieRefs.some((r) => r.dimension === "providers")) {
        providersStatus = "magpie_managed";
      } else {
        providersStatus = "unmanaged";
      }

      // 核对可可靠证实由 PCC 托管的辅助角色端点与凭据，防止主模型已更新而旧受管角色静默失效
      for (const roleKey of HERMES_ROLE_KEYS) {
        const block = extractRoleBlock(data, roleKey);
        if (!block) continue;
        if (!isPccManagedRoleBlock({
          data,
          roleBlock: block,
          activePort,
          expectedGatewayToken,
          envMap,
          envVarName: GATEWAY_TOKEN_ENV_VAR,
        })) continue;
        const location = HERMES_ROLE_PATHS[roleKey].join(".");
        const roleUrl = parseLoopbackV1Url(block.base_url);
        const roleApiKey = typeof block.api_key === "string" ? block.api_key.trim() : "";
        if (!roleUrl || roleUrl.normalized !== expectedBaseUrl) {
          providersStatus = "drifted";
          notes.push(`providers(${location}): 未指向 ${expectedBaseUrl}`);
          continue;
        }
        const roleTokenCheck = verifyGatewayBearerToken(roleApiKey, expectedGatewayToken, envMap);
        if (roleTokenCheck.status === "matched" || roleTokenCheck.status === "env_unset") {
          if (roleTokenCheck.reason) notes.push(`providers(${location}): ${roleTokenCheck.reason}`);
        } else {
          providersStatus = "drifted";
          if (roleTokenCheck.reason) notes.push(`providers(${location}): ${roleTokenCheck.reason}`);
        }
      }

      // 2) 分析 mcp 维度（mcp_servers 中逐服务 /mcp/hermes/<id> 与 Magpie 3425 检查）
      const mcpServers = asPlainRecord(data.mcp_servers) ?? {};
      let pccEntryCount = 0;
      let pccValidCount = 0;
      let hasMagpieMcp = false;

      for (const [name, rawEntry] of Object.entries(mcpServers)) {
        const rec = asPlainRecord(rawEntry);
        if (!rec) continue;
        const url = typeof rec.url === "string" ? rec.url.trim() : undefined;
        if (isMagpieUrl(url)) {
          hasMagpieMcp = true;
          magpieRefs.push({
            dimension: "mcp",
            filePath,
            location: `mcp_servers.${name}.url`,
            value: url ?? "",
          });
          continue;
        }
        const parsedPcc = parsePccHermesMcpUrl(url);
        if (parsedPcc) {
          pccEntryCount += 1;
          const headers = asPlainRecord(rec.headers);
          const auth = typeof headers?.Authorization === "string" ? headers.Authorization : "";
          if (parsedPcc.port === activePort && auth.startsWith("Bearer ")) {
            const tokenCheck = verifyGatewayBearerToken(auth, expectedGatewayToken, envMap);
            if (tokenCheck.status === "matched" || tokenCheck.status === "env_unset") {
              pccValidCount += 1;
              if (tokenCheck.reason) notes.push(`mcp(${parsedPcc.serverId}): ${tokenCheck.reason}`);
            } else if (tokenCheck.reason) {
              notes.push(`mcp(${parsedPcc.serverId}): ${tokenCheck.reason}`);
            }
          }
        }
      }

      if (pccEntryCount > 0 && pccValidCount === pccEntryCount && !hasMagpieMcp) {
        mcpStatus = "taken_over";
      } else if (pccEntryCount > 0) {
        mcpStatus = "drifted";
      } else if (hasMagpieMcp) {
        mcpStatus = "magpie_managed";
      } else {
        mcpStatus = "unmanaged";
      }
    }

    const profiles = await this.discoverSafeProfiles();
    if (!profiles[this.profileName] && readRes.kind === "ok") {
      profiles[this.profileName] = settings;
    }

    const dimensionStatuses: Record<TakeoverDimension, DimensionStatus> = {
      providers: providersStatus,
      mcp: mcpStatus,
    };
    const status = aggregateTargetStatus({
      applicableDimensions: this.applicableDimensions,
      dimensionStatuses,
      files,
      parseErrorCount: parseErrors.length,
      magpieRefs,
    });
    const effectiveConfigFingerprint = computeEffectiveFingerprint({
      targetId: this.targetId,
      activePort,
      gatewayTokenEpoch,
      files,
      dimensionStatuses,
    });

    return {
      targetId: this.targetId,
      displayName: this.displayName,
      status,
      applicableDimensions: [...this.applicableDimensions],
      dimensionStatuses,
      files,
      effectiveConfigFingerprint,
      activePort,
      gatewayTokenEpoch,
      magpieRefs,
      parseErrors,
      notes,
      settings,
      profiles,
    };
  }

  async previewTakeover(
    dims: TakeoverDimension[],
    ctx: TakeoverWriteContext,
  ): Promise<PreviewTakeoverResult> { // 只读生成保注释 YAML 脱敏预览与文件版本锚点
    const filePath = this.configPath;
    try {
      await assertSafeNoSymlinkPath(this.hermesRoot, filePath, "file");
    } catch (err) {
      return {
        ok: true,
        allowed: false,
        code: "PARSE_ERROR",
        message: err instanceof Error ? err.message : "路径安全校验失败：拒绝符号链接或越界路径",
      };
    }

    const preloaded = ctx.preloadedFiles ?? (await preloadManagedFiles([filePath]));
    const readRes = await this.readYamlSafe(filePath, preloaded);
    if (readRes.kind === "parse_error") {
      return {
        ok: true,
        allowed: false,
        code: "PARSE_ERROR",
        message: `Hermes config.yaml 语法或路径校验错误，已拒绝接管: ${readRes.message}`,
      };
    }

    const expectedFiles = await anchorsFromPreloaded([filePath], preloaded);
    const scopedRedactor = createPreviewScopedRedactor(ctx.redactor, [readRes.data]);
    const scopedCtx: TakeoverWriteContext = { ...ctx, redactor: scopedRedactor };
    const { text: nextText, warnings } = this.buildNextYaml(readRes, dims, scopedCtx);

    return {
      ok: true,
      allowed: true,
      targetId: this.targetId,
      dimensions: [...dims],
      expectedFiles,
      files: [
        buildYamlPreviewFileDiff({
          path: filePath,
          existed: readRes.kind === "ok",
          willCreate: readRes.kind === "missing",
          beforeText: readRes.rawText,
          afterText: nextText,
          redactor: scopedRedactor,
          dimension: dims.includes("providers") ? "providers" : "mcp",
        }),
      ],
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async applyTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<void> { // 安全校验后原子落盘当前 profile 的 config.yaml
    const filePath = this.configPath;
    await assertSafeNoSymlinkPath(this.hermesRoot, filePath, "file"); // 写前再次拦截符号链接与路径逃逸
    const readRes = await this.readYamlSafe(filePath, ctx.preloadedFiles);
    if (readRes.kind === "parse_error") {
      throw new Error(`PARSE_ERROR: ${readRes.message}`);
    }
    const { text: nextText } = this.buildNextYaml(readRes, dims, ctx);
    await writeManagedTargetFile({
      targetId: this.targetId,
      filePath,
      fileIndex: 0,
      content: nextText,
      ctx,
    });
  }

  async verifyEffectiveConfig(
    dims: TakeoverDimension[],
    activePort: number,
    gatewayToken?: string,
    ctx?: TakeoverWriteContext,
  ): Promise<{ ok: true } | { ok: false; reason: string }> { // 写后读回校验 YAML 语法、安全路径、主模型/辅助角色与独立 MCP 端点
    const readRes = await this.readYamlSafe(this.configPath);
    if (readRes.kind !== "ok") {
      return { ok: false, reason: "读回校验失败：Hermes config.yaml 不存在、路径非法或 YAML 语法损坏" };
    }
    const data = readRes.data;
    const envMap = this.paths.getEnv();

    if (dims.includes("providers")) {
      const modelObj = asPlainRecord(data.model);
      const expectedBase = `http://127.0.0.1:${activePort}/v1`;
      if (!modelObj || modelObj.base_url !== expectedBase) {
        return { ok: false, reason: `读回校验失败：Hermes model.base_url 未指向 ${expectedBase}` };
      }
      const apiKey = typeof modelObj.api_key === "string" ? modelObj.api_key : "";
      const tokenCheck = verifyGatewayBearerToken(apiKey, gatewayToken, envMap);
      if (gatewayToken && !tokenCheck.ok) {
        return { ok: false, reason: "读回校验失败：Hermes model.api_key 未匹配当前本地网关 Token" };
      }
      if (ctx?.settings?.primaryModel?.trim()) {
        if (extractPrimaryModel(data) !== ctx.settings.primaryModel.trim()) {
          return { ok: false, reason: "读回校验失败：Hermes 主模型未按期望生效" };
        }
      }
      if (ctx?.settings?.primaryEffort !== undefined) {
        const expectedEff = normalizeEffortSetting(ctx.settings.primaryEffort, HERMES_SUPPORTED_EFFORTS, "Hermes 主模型");
        const actualEff = extractPrimaryEffort(data);
        if (expectedEff.action === "clear" && actualEff !== undefined) {
          return { ok: false, reason: "读回校验失败：Hermes 主思考强度未清除" };
        }
        if (expectedEff.action === "set" && actualEff !== expectedEff.value) {
          return { ok: false, reason: "读回校验失败：Hermes 主思考强度未按期望生效" };
        }
      }
      const preReadRes = ctx?.preloadedFiles ? await this.readYamlSafe(this.configPath, ctx.preloadedFiles) : null;
      const preData = preReadRes?.kind === "ok" ? preReadRes.data : null;
      const effectiveToken = gatewayToken ?? ctx?.gatewayToken;
      const envVarName = ctx?.envVarName ?? GATEWAY_TOKEN_ENV_VAR;
      for (const roleKey of HERMES_ROLE_KEYS) {
        const block = extractRoleBlock(data, roleKey);
        const location = HERMES_ROLE_PATHS[roleKey].join(".");
        if (isMagpieUrl(typeof block?.base_url === "string" ? block.base_url : undefined)) {
          return { ok: false, reason: `读回校验失败：Hermes ${location} 残留 Magpie 3425 引用` };
        }
        const role = ctx?.settings?.roles?.[roleKey];
        if (!role) {
          // 未显式提交的旧/现 PCC 托管角色也必须已同步到当前端口与令牌，手工角色不受影响
          const preBlock = preData ? extractRoleBlock(preData, roleKey) : null;
          const wasPccManaged = preBlock
            ? isPccManagedRoleBlock({
              data: preData!,
              roleBlock: preBlock,
              activePort,
              expectedGatewayToken: effectiveToken,
              envMap,
              envVarName,
            })
            : false;
          const isNowPccManaged = block
            ? isPccManagedRoleBlock({
              data,
              roleBlock: block,
              activePort,
              expectedGatewayToken: effectiveToken,
              envMap,
              envVarName,
            })
            : false;
          if (wasPccManaged || isNowPccManaged) {
            const roleUrl = parseLoopbackV1Url(block?.base_url);
            const roleApiKey = typeof block?.api_key === "string" ? block.api_key.trim() : "";
            const connectionOk =
              block !== null &&
              typeof block.provider === "string" &&
              block.provider.trim().toLowerCase() === "custom" &&
              roleUrl?.normalized === expectedBase &&
              roleApiKey.length > 0 &&
              (!effectiveToken || verifyGatewayBearerToken(roleApiKey, effectiveToken, envMap).ok);
            if (!connectionOk) {
              return { ok: false, reason: `读回校验失败：Hermes ${location} 连接配置不符` };
            }
          }
          continue;
        }
        const model = role.model.trim();
        if (!block || block.model !== model) {
          return { ok: false, reason: `读回校验失败：Hermes ${location} 模型未按期望生效` };
        }
        // 清空角色应恢复原生默认值，不能留下旧连接或凭据。
        const connectionOk = model
          ? block.provider === "custom" && block.base_url === expectedBase &&
            typeof block.api_key === "string" && verifyGatewayBearerToken(block.api_key, gatewayToken ?? ctx?.gatewayToken, envMap).ok
          : block.provider === (roleKey === "subagent" ? "" : "auto") &&
            block.base_url === undefined && block.api_key === undefined;
        if (!connectionOk) {
          return { ok: false, reason: `读回校验失败：Hermes ${location} 连接配置不符` };
        }
        const effort = normalizeEffortSetting(role.effort, HERMES_SUPPORTED_EFFORTS, `Hermes 角色 ${roleKey}`);
        if ((effort.action === "set" && block.reasoning_effort !== effort.value) ||
            (effort.action === "clear" && block.reasoning_effort !== undefined)) {
          return { ok: false, reason: `读回校验失败：Hermes ${location} 思考强度未按期望生效` };
        }
      }
    }

    if (dims.includes("mcp")) {
      const mcpServers = asPlainRecord(data.mcp_servers) ?? {};
      const activePccIds = new Set<string>();
      for (const [name, rawEntry] of Object.entries(mcpServers)) {
        const rec = asPlainRecord(rawEntry);
        if (!rec) continue;
        const url = typeof rec.url === "string" ? rec.url.trim() : undefined;
        if (isMagpieUrl(url)) {
          return { ok: false, reason: `读回校验失败：Hermes mcp_servers 残留 Magpie 3425 条目 (${name})` };
        }
        const parsed = parsePccHermesMcpUrl(url);
        if (!parsed) continue;
        if (parsed.port !== activePort) {
          return { ok: false, reason: `读回校验失败：Hermes MCP 服务 ${parsed.serverId} 端口未指向 ${activePort}` };
        }
        const headers = asPlainRecord(rec.headers);
        const auth = typeof headers?.Authorization === "string" ? headers.Authorization : "";
        const tokenCheck = verifyGatewayBearerToken(auth, gatewayToken, envMap);
        if (!auth.startsWith("Bearer ") || (gatewayToken && !tokenCheck.ok)) {
          return { ok: false, reason: `读回校验失败：Hermes MCP 服务 ${parsed.serverId} Authorization 未匹配当前网关 Token` };
        }
        activePccIds.add(parsed.serverId);
      }

      if (ctx?.settings?.selectedMcpIds !== undefined) {
        const availableSet = ctx.mcpServerIds ? new Set(ctx.mcpServerIds) : null;
        const expectedIds = [...new Set(ctx.settings.selectedMcpIds.map((id) => id.trim()).filter(Boolean))].filter(
          (id) => !availableSet || availableSet.has(id),
        );
        for (const id of expectedIds) {
          if (!activePccIds.has(id)) {
            return { ok: false, reason: `读回校验失败：Hermes 缺少已选 MCP 服务 (${id})` };
          }
        }
        for (const actualId of activePccIds) {
          if (!expectedIds.includes(actualId)) {
            return { ok: false, reason: `读回校验失败：Hermes 残留未选中的 PCC MCP 服务 (${actualId})` };
          }
        }
      }
    }

    return { ok: true };
  }

  async resolveEffectiveProbes(activePort: number): Promise<EffectiveProbeDescriptor[]> { // 按 Hermes config.yaml 实际磁盘内容解析退场/连通性探测描述符
    const readRes = await this.readYamlSafe(this.configPath);
    const envMap = this.paths.getEnv();
    const mcpPingBody = JSON.stringify({ jsonrpc: "2.0", id: "retire-probe", method: "ping" });

    if (readRes.kind !== "ok") {
      return [
        {
          dimension: "providers",
          endpointPath: "/v1/models",
          method: "GET",
          token: "",
          source: "none",
          reason: "Hermes config.yaml 缺失、路径非法或语法错误",
        },
      ];
    }

    const data = readRes.data;
    const modelObj = asPlainRecord(data.model);
    const providerEndpointOk = modelObj?.base_url === `http://127.0.0.1:${activePort}/v1`;
    const resolvedProvider = resolveTokenFromConfigValue(
      typeof modelObj?.api_key === "string" ? modelObj.api_key : undefined,
      envMap,
    );

    const probes: EffectiveProbeDescriptor[] = [
      {
        dimension: "providers",
        endpointPath: "/v1/models",
        method: "GET",
        token: providerEndpointOk && resolvedProvider ? resolvedProvider.token : "",
        source: resolvedProvider?.source ?? "none",
        envVar: resolvedProvider?.envVar,
        reason: !providerEndpointOk
          ? `Hermes model.base_url 未指向 http://127.0.0.1:${activePort}/v1`
          : !resolvedProvider?.token
            ? "Hermes providers 缺少有效 Token"
            : undefined,
      },
    ];

    const mcpServers = asPlainRecord(data.mcp_servers) ?? {};
    for (const rawEntry of Object.values(mcpServers)) {
      const rec = asPlainRecord(rawEntry);
      const parsed = parsePccHermesMcpUrl(rec?.url);
      if (!parsed) continue;
      const headers = asPlainRecord(rec?.headers);
      const auth = typeof headers?.Authorization === "string" ? headers.Authorization : undefined;
      const resolvedMcp = auth && /^Bearer\s+/i.test(auth) ? resolveTokenFromConfigValue(auth, envMap) : null;
      const endpointPath = `/mcp/hermes/${encodeURIComponent(parsed.serverId)}`;
      probes.push({
        dimension: "mcp",
        endpointPath,
        method: "POST",
        body: mcpPingBody,
        token: parsed.port === activePort && resolvedMcp ? resolvedMcp.token : "",
        source: resolvedMcp?.source ?? "none",
        envVar: resolvedMcp?.envVar,
        reason:
          parsed.port !== activePort
            ? `Hermes MCP 服务 ${parsed.serverId} 未指向当前活跃端口`
            : !resolvedMcp?.token
              ? `Hermes MCP 服务 ${parsed.serverId} 缺少有效 Bearer Token`
              : undefined,
      });
    }

    return probes;
  }
}
