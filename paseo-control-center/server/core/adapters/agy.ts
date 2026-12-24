import fs from "node:fs/promises"; // 引入异步文件系统 API 用于探测启动器权限位与安全读回
import { isDeepStrictEqual } from "node:util";
import path from "node:path"; // 引入路径拼接工具
import { isMagpieUrl, isPccLocalUrl } from "../../../shared/magpie-detect"; // 引入 Magpie 与 PCC 本地端点检测工具
import type {
  DimensionStatus,
  MagpieReference,
  PreviewFileDiff,
  PreviewTakeoverResult,
  TakeoverDimension,
  TakeoverSettings,
  TargetInspection,
} from "../../../shared/types"; // 引入目标探测与预览正式共享契约类型
import type { PreloadedFileEntry } from "../atomic-fs"; // 引入预加载文件类型
import type { PathResolver } from "../paths"; // 引入可注入路径解析器
import {
  AGY_SUPPORTED_EFFORTS,
  assertSafeNoSymlinkPath,
  buildShellPreviewFileDiff,
  normalizeEffortSetting,
} from "./isolated-types"; // 引入安全路径守卫、档位常量与 Shell 脱敏预览构造器
import {
  aggregateTargetStatus,
  anchorsFromPreloaded,
  buildPreviewFileDiff, // 接入结构化有界预览 Diff 引擎
  clonePlainObject,
  collectAnchors,
  computeEffectiveFingerprint,
  createPreviewScopedRedactor, // 预览作用域纳入 AGY 配置自带未登记凭据
  isLegacyMagpieMcpEntry,
  preloadManagedFiles,
  readJsonObjectSafe,
  resolveTokenFromConfigValue,
  verifyGatewayBearerToken,
  writeManagedTargetFile,
  type ClientAdapter,
  type EffectiveProbeDescriptor,
  type TakeoverWriteContext,
} from "./types"; // 引入适配器统一接口与通用工具

// 改动原因：在保留既有 AGY MCP 接管语义基础上，扩展 providers 维度实现 ~/.paseo/agy-profiles/pcc-work/ 可运行独立启动器；业务背景：本机 agy 1.6.4 支持 --settings/--model/--effort（无 --profile），仅向子进程注入网关环境变量，绝不修改原生 Google 登录与终端环境，且不通过参数或预览泄漏凭据；影响范围：server/core/adapters/agy.ts

export const AGY_LAUNCHER_DISPLAY_PATH = '"$HOME/.paseo/agy-profiles/pcc-work/agy-pcc"'; // 统一展示的启动器路径
const AGY_PROFILE_SUBDIR_SEGMENTS = [".paseo", "agy-profiles", "pcc-work"] as const; // 位于 homeDir 下的隔离启动目录

interface AgyProfileMetadata { // 存储在 ~/.paseo/agy-profiles/pcc-work/profile.json 的无密钥隔离配置
  version: 1;
  isolatedLaunch: boolean;
  activePort: number;
  gatewayBaseUrl: string;
  tokenMode: "env" | "file" | "disabled";
  tokenEnvVar: string;
  primaryModel?: string;
  primaryEffort?: string;
}

export function resolveAgyServerUrl(entry: unknown): { url: string; field: "url" | "serverUrl" } | null { // 共享解析 AGY MCP 条目的有效 URL（统一兼容 url 与 serverUrl，修复 S05）
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const rec = entry as Record<string, unknown>;
  if (typeof rec.url === "string" && rec.url.trim().length > 0) {
    return { url: rec.url, field: "url" };
  }
  if (typeof rec.serverUrl === "string" && rec.serverUrl.trim().length > 0) {
    return { url: rec.serverUrl, field: "serverUrl" };
  }
  return null;
}

/**
 * 按启动器文件实际权限位选择安全执行命令（严禁假设 +x 可执行位，0600 文件统一走 bash 启动）。
 */
export async function resolveAgyLaunchCommand(launcherPath: string): Promise<string> {
  try {
    const st = await fs.lstat(launcherPath);
    if (!st.isSymbolicLink() && st.isFile() && (st.mode & 0o111) !== 0) {
      return AGY_LAUNCHER_DISPLAY_PATH;
    }
  } catch {
    // 文件不存在或不可执行时统一走 bash
  }
  return `bash ${AGY_LAUNCHER_DISPLAY_PATH}`;
}

function shellSingleQuote(value: string): string { // POSIX Shell 单引号安全转义，杜绝模型名等值引发命令注入
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function readTextSafe(
  filePath: string,
  preloadedFiles?: ReadonlyMap<string, PreloadedFileEntry>,
): Promise<string | null> { // 只读读取文本文件（优先复用预加载缓存）
  const cached = preloadedFiles?.get(filePath);
  if (cached) {
    return cached.existed && cached.bytes !== null ? cached.bytes.toString("utf8") : null;
  }
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function parseTokenFileValue(rawText: string | null, envVarName: string): string | undefined { // 从 0600 gateway.token KV 文件解析本地网关令牌
  if (!rawText) return undefined;
  const prefix = `${envVarName}=`;
  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith(prefix)) {
      const value = trimmed.slice(prefix.length).trim();
      return value.length > 0 ? value : undefined;
    }
  }
  return undefined;
}

function buildAgyLauncherScript(params: {
  isolatedLaunch: boolean;
  activePort: number;
  envVarName: string;
  tokenMode: "env" | "file" | "disabled";
  primaryModel?: string;
  primaryEffort?: string;
}): string { // 生成可运行 AGY 隔离启动脚本（零明文凭据、零 --profile、仅子进程 Gemini 官方变量注入）
  const lines: string[] = [
    "#!/usr/bin/env bash",
    "# Paseo Control Center · AGY 独立启动器（仅注入当前子进程环境变量，不影响原生 Google 登录与全局终端）",
    "set -euo pipefail",
    'PROFILE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
    'AGY_CMD="${AGY_BIN:-agy}"',
  ];

  if (!params.isolatedLaunch) {
    lines.push("# 独立启动已关闭：保留已选模型配置供下次启用，当前按原生 agy 启动");
    lines.push('exec "$AGY_CMD" "$@"');
    return `${lines.join("\n")}\n`;
  }

  if (params.tokenMode === "file") {
    lines.push('PCC_TOKEN=""');
    lines.push('TOKEN_FILE="$PROFILE_DIR/gateway.token"');
    lines.push('if [ -r "$TOKEN_FILE" ]; then');
    lines.push("  while IFS= read -r line || [ -n \"$line\" ]; do");
    lines.push(`    case "$line" in`);
    lines.push(`      ${params.envVarName}=*) PCC_TOKEN="\${line#${params.envVarName}=}" ;;`);
    lines.push("    esac");
    lines.push("  done < \"$TOKEN_FILE\"");
    lines.push("fi");
  } else {
    lines.push(`PCC_TOKEN="\${${params.envVarName}:-}"`);
  }
  lines.push('if [ -z "$PCC_TOKEN" ]; then');
  lines.push(`  echo "pcc-agy: 缺少本地网关凭据（请先设置 ${params.envVarName} 或重新应用 AGY 独立启动配置）" >&2`);
  lines.push("  exit 1");
  lines.push("fi");

  // 仅使用本机 agy 1.6.4 真实支持的 --settings / --model / --effort 参数，绝不传 --profile 或任何凭据参数
  lines.push('EXTRA_ARGS=(--settings "$PROFILE_DIR/settings.json")');
  if (params.primaryModel) {
    lines.push(`EXTRA_ARGS+=(--model ${shellSingleQuote(params.primaryModel)})`);
  }
  if (params.primaryEffort) {
    lines.push(`EXTRA_ARGS+=(--effort ${shellSingleQuote(params.primaryEffort)})`);
  }

  // 只在启动器子进程中设置原生变量，避免通过 env 命令的参数传递凭据。
  lines.push('export GEMINI_API_KEY="$PCC_TOKEN"');
  lines.push(`export GOOGLE_GEMINI_BASE_URL=${shellSingleQuote(`http://127.0.0.1:${params.activePort}`)}`);
  lines.push('exec "$AGY_CMD" "${EXTRA_ARGS[@]}" "$@"');
  return `${lines.join("\n")}\n`;
}

export class AgyClientAdapter implements ClientAdapter { // Antigravity 客户端适配器（支持 mcp 与 providers 独立启动双维）
  readonly targetId = "agy" as const; // 目标 ID
  readonly displayName = "Antigravity (AGY)"; // 展示名称
  readonly applicableDimensions: readonly TakeoverDimension[] = ["providers", "mcp"] as const; // 支持 providers 隔离启动器与 mcp 维度

  constructor(private readonly paths: PathResolver) {} // 注入路径解析器

  private agyProfileRoot(): string { // ~/.paseo/agy-profiles 安全基目录
    return path.join(this.paths.homeDir(), ".paseo", "agy-profiles");
  }

  private agyProfileDir(): string { // ~/.paseo/agy-profiles/pcc-work 隔离配置目录
    return path.join(this.paths.homeDir(), ...AGY_PROFILE_SUBDIR_SEGMENTS);
  }

  private agySettingsPath(): string { // 供 agy --settings 读取的纯 AGY 配置文件
    return path.join(this.agyProfileDir(), "settings.json");
  }

  private agyProfileMetaPath(): string { // PCC 隔离启动结构化元数据文件（无明文密钥）
    return path.join(this.agyProfileDir(), "profile.json");
  }

  private agyLauncherPath(): string { // 可运行隔离启动脚本 ~/.paseo/agy-profiles/pcc-work/agy-pcc
    return path.join(this.agyProfileDir(), "agy-pcc");
  }

  private agyTokenFilePath(): string { // 0600 隔离令牌文件（仅非 env 模式写入，预览强制掩码）
    return path.join(this.agyProfileDir(), "gateway.token");
  }

  private getProviderFiles(): string[] { // providers 维度管理的全部隔离文件（快照与回滚完整覆盖）
    return [this.agySettingsPath(), this.agyProfileMetaPath(), this.agyLauncherPath(), this.agyTokenFilePath()];
  }

  getManagedFiles(dimensions?: readonly TakeoverDimension[]): string[] { // 按维度返回受管文件列表（单维接管互不触碰）
    const dims = dimensions && dimensions.length > 0 ? dimensions : this.applicableDimensions;
    const files: string[] = [];
    if (dims.includes("providers")) {
      files.push(...this.getProviderFiles());
    }
    if (dims.includes("mcp")) {
      files.push(this.paths.agyMcpConfigPath());
    }
    return files;
  }

  private buildNextMcpConfig(existing: Record<string, unknown> | null, ctx: TakeoverWriteContext): Record<string, unknown> { // 保留既有 AGY mcp_config.json 构造逻辑
    const next = clonePlainObject(existing);
    const rawServers = next.mcpServers;
    const servers: Record<string, unknown> =
      rawServers && typeof rawServers === "object" && !Array.isArray(rawServers)
        ? { ...(rawServers as Record<string, unknown>) }
        : {};

    // 仅移除指向本地 Magpie 3425 或历史本地 Magpie 特征的条目，保留用户指向远端服务的同名条目
    for (const [name, entry] of Object.entries(servers)) {
      if (name === "pcc") continue;
      if (isLegacyMagpieMcpEntry(name, entry)) {
        delete servers[name];
      }
    }

    // inline-only：Antigravity mcp_config.json 原生协议不支持 HTTP headers 环境变量占位符展开
    servers.pcc = {
      url: `http://127.0.0.1:${ctx.activePort}/mcp/agy`,
      headers: {
        Authorization: `Bearer ${ctx.gatewayToken}`,
      },
    };
    next.mcpServers = servers;
    return next;
  }

  private buildNextProviderArtifacts(
    existingSettings: Record<string, unknown> | null,
    existingMeta: Record<string, unknown> | null,
    ctx: TakeoverWriteContext,
  ): {
    settingsJson: string;
    profileMetaJson: string;
    launcherScript: string;
    tokenFileText: string;
    meta: AgyProfileMetadata;
  } { // 构造 providers 维度隔离启动器所需的全部文件文本
    const incoming = ctx.settings;
    const prevIsolated = typeof existingMeta?.isolatedLaunch === "boolean" ? existingMeta.isolatedLaunch : true;
    const isolatedLaunch = incoming?.isolatedLaunch ?? prevIsolated;

    const prevPrimaryModel =
      typeof existingSettings?.model === "string" ? existingSettings.model.trim() || undefined : undefined;
    const primaryModel =
      incoming?.primaryModel !== undefined
        ? incoming.primaryModel.trim() || undefined
        : prevPrimaryModel;

    const prevEffort =
      typeof existingMeta?.primaryEffort === "string" && existingMeta.primaryEffort.trim().length > 0
        ? existingMeta.primaryEffort.trim().toLowerCase()
        : typeof existingSettings?.effort === "string" && existingSettings.effort.trim().length > 0
          ? existingSettings.effort.trim().toLowerCase()
          : undefined;
    const effortRes = normalizeEffortSetting(incoming?.primaryEffort ?? prevEffort, AGY_SUPPORTED_EFFORTS, "AGY 主模型");
    const primaryEffort = effortRes.action === "set" ? effortRes.value : undefined;

    if (incoming?.roles && Object.keys(incoming.roles).length) {
      throw new Error("INVALID_AGY_ROLE: AGY 原生启动器不支持角色模型");
    }

    // 1) 纯 AGY settings.json（仅写入 agy 1.6.4 原生认可字段，不混入 PCC 私有字段与凭据）
    const nextSettings = clonePlainObject(existingSettings);
    if (isolatedLaunch) {
      nextSettings.modelProvider = "gemini";
    } else {
      delete nextSettings.modelProvider;
    }
    if (primaryModel) {
      nextSettings.model = primaryModel;
    } else {
      delete nextSettings.model;
    }
    // 原生 --settings 拒绝 effort，旧文件迁移后只通过 --effort 传递。
    delete nextSettings.effort;

    // 2) 无密钥 profile.json
    const tokenMode: "env" | "file" | "disabled" = !isolatedLaunch ? "disabled" : ctx.useEnvRef ? "env" : "file";
    const meta: AgyProfileMetadata = {
      version: 1,
      isolatedLaunch,
      activePort: ctx.activePort,
      gatewayBaseUrl: `http://127.0.0.1:${ctx.activePort}`,
      tokenMode,
      tokenEnvVar: ctx.envVarName,
      ...(primaryModel ? { primaryModel } : {}),
      ...(primaryEffort ? { primaryEffort } : {}),
    };

    // 3) 0600 隔离令牌文件（env 模式与禁用态不落任何明文密钥）
    const tokenFileText =
      tokenMode === "file"
        ? `# PCC AGY 独立启动局部凭据（0600，仅由 agy-pcc 子进程读取）\n${ctx.envVarName}=${ctx.gatewayToken}\n`
        : tokenMode === "env"
          ? `# 当前由环境变量 ${ctx.envVarName} 提供凭据，不落盘明文\n`
          : "# AGY 独立启动已关闭\n";

    // 4) 可运行 bash 启动脚本（零明文凭据、零 --profile）
    const launcherScript = buildAgyLauncherScript({
      isolatedLaunch,
      activePort: ctx.activePort,
      envVarName: ctx.envVarName,
      tokenMode,
      primaryModel,
      primaryEffort,
    });

    return {
      settingsJson: `${JSON.stringify(nextSettings, null, 2)}\n`,
      profileMetaJson: `${JSON.stringify(meta, null, 2)}\n`,
      launcherScript,
      tokenFileText,
      meta,
    };
  }

  private async assertSafeProviderPaths(): Promise<void> { // 校验 AGY 隔离配置目录及全部受管文件均无符号链接逃逸
    const root = this.agyProfileRoot();
    for (const filePath of this.getProviderFiles()) {
      await assertSafeNoSymlinkPath(root, filePath, "file");
    }
  }

  async inspect(
    activePort: number,
    gatewayTokenEpoch: number,
    expectedGatewayToken?: string,
  ): Promise<TargetInspection> { // 只读探测 AGY 双维度（隔离启动 providers + 原生 mcp）状态、设置与权限感知命令
    const mcpFilePath = this.paths.agyMcpConfigPath();
    const providerFiles = this.getProviderFiles();
    const envMap = this.paths.getEnv();
    const magpieRefs: MagpieReference[] = [];
    const parseErrors: Array<{ filePath: string; message: string }> = [];
    const notes: string[] = [
      "AGY 隔离启动器位于 ~/.paseo/agy-profiles/pcc-work/，不影响原生 ~/.gemini 登录态与全局终端环境",
      "AGY mcp_config.json 为 inline-only 格式（不支持 env 占位符），轮换网关 Token 后需重新接管",
    ];

    let providersStatus: DimensionStatus = "missing";
    let settings: TakeoverSettings | undefined;
    let providerSecurityError: string | null = null;

    try {
      await this.assertSafeProviderPaths();
    } catch (err) {
      providerSecurityError = err instanceof Error ? err.message : "AGY 隔离路径安全校验失败";
      providersStatus = "parse_error";
      parseErrors.push({ filePath: this.agyProfileDir(), message: providerSecurityError });
    }

    const files = await collectAnchors([...(providerSecurityError ? [] : providerFiles), mcpFilePath]);

    // 1) 分析 providers 维度（独立启动器）
    if (!providerSecurityError) {
      const [settingsRes, metaRes, launcherText, tokenText] = await Promise.all([
        readJsonObjectSafe(this.agySettingsPath()),
        readJsonObjectSafe(this.agyProfileMetaPath()),
        readTextSafe(this.agyLauncherPath()),
        readTextSafe(this.agyTokenFilePath()),
      ]);

      if (settingsRes.kind === "parse_error") {
        providersStatus = "parse_error";
        parseErrors.push({ filePath: this.agySettingsPath(), message: settingsRes.message });
      } else if (metaRes.kind === "parse_error") {
        providersStatus = "parse_error";
        parseErrors.push({ filePath: this.agyProfileMetaPath(), message: metaRes.message });
      } else if (settingsRes.kind === "missing" && metaRes.kind === "missing" && launcherText === null) {
        providersStatus = "missing";
      } else {
        const meta = metaRes.data ?? {};
        const isolatedLaunch = typeof meta.isolatedLaunch === "boolean" ? meta.isolatedLaunch : true;
        const primaryModel = typeof settingsRes.data?.model === "string" ? settingsRes.data.model : undefined;
        // 重扫时读取脚本中实际传递的档位，关闭态才使用保留的偏好。
        const primaryEffort = isolatedLaunch
          ? launcherText?.match(/^EXTRA_ARGS\+=\(--effort '([a-z]+)'\)$/m)?.[1]
          : typeof meta.primaryEffort === "string" ? meta.primaryEffort : undefined;
        settings = {
          isolatedLaunch,
          ...(primaryModel ? { primaryModel } : {}),
          ...(primaryEffort ? { primaryEffort } : {}),
        };

        const launchCmd = await resolveAgyLaunchCommand(this.agyLauncherPath());
        notes.push(`AGY 隔离启动命令: ${launchCmd}`);

        if (!isolatedLaunch) {
          providersStatus = "unmanaged";
        } else {
          const baseUrl = typeof meta.gatewayBaseUrl === "string" ? meta.gatewayBaseUrl : undefined;
          const tokenMode = meta.tokenMode === "env" || meta.tokenMode === "file" ? meta.tokenMode : "file";
          const tokenEnvVar =
            typeof meta.tokenEnvVar === "string" && meta.tokenEnvVar.trim().length > 0
              ? meta.tokenEnvVar.trim()
              : "PASEO_CC_GATEWAY_TOKEN";
          const tokenConfig =
            tokenMode === "env"
              ? `\${${tokenEnvVar}}`
              : parseTokenFileValue(tokenText, tokenEnvVar);
          const tokenCheck = verifyGatewayBearerToken(tokenConfig, expectedGatewayToken, envMap);
          const expectedBase = `http://127.0.0.1:${activePort}`;
          const launcherOk = launcherText === buildAgyLauncherScript({
            isolatedLaunch, activePort, envVarName: tokenEnvVar, tokenMode, primaryModel, primaryEffort,
          });
          const settingsOk = settingsRes.kind === "ok" && settingsRes.data.modelProvider === "gemini" &&
            settingsRes.data.effort === undefined && primaryModel === meta.primaryModel && primaryEffort === meta.primaryEffort &&
            (!primaryEffort || AGY_SUPPORTED_EFFORTS.some((value) => value === primaryEffort));

          if (baseUrl === expectedBase && launcherOk && settingsOk && (tokenCheck.status === "matched" || tokenCheck.status === "env_unset")) {
            providersStatus = "taken_over";
            if (tokenCheck.reason) notes.push(`providers: ${tokenCheck.reason}`);
          } else {
            providersStatus = "drifted";
            if (tokenCheck.reason) notes.push(`providers: ${tokenCheck.reason}`);
          }
        }
      }
    }

    // 2) 分析 mcp 维度（完全保留既有 ~/.gemini/config/mcp_config.json 探测逻辑）
    const mcpReadRes = await readJsonObjectSafe(mcpFilePath);
    let mcpStatus: DimensionStatus = "unmanaged";
    if (mcpReadRes.kind === "missing") {
      mcpStatus = "missing";
    } else if (mcpReadRes.kind === "parse_error") {
      mcpStatus = "parse_error";
      parseErrors.push({ filePath: mcpFilePath, message: mcpReadRes.message });
    } else {
      const rawServers = mcpReadRes.data.mcpServers;
      const servers =
        rawServers && typeof rawServers === "object" && !Array.isArray(rawServers)
          ? (rawServers as Record<string, unknown>)
          : {};

      let hasPccEntry = false;
      let pccMatchesCurrent = false;

      for (const [name, val] of Object.entries(servers)) {
        if (!val || typeof val !== "object" || Array.isArray(val)) continue;
        const rec = val as Record<string, unknown>;
        const resolvedUrl = resolveAgyServerUrl(rec);
        const url = resolvedUrl?.url;
        const urlField = resolvedUrl?.field ?? "url";
        const headers = rec.headers && typeof rec.headers === "object" ? (rec.headers as Record<string, unknown>) : undefined;
        const auth = typeof headers?.Authorization === "string" ? headers.Authorization : "";

        if (isMagpieUrl(url)) {
          magpieRefs.push({
            dimension: "mcp",
            filePath: mcpFilePath,
            location: `mcpServers.${name}.${urlField}`,
            value: url ?? "",
          });
        }

        if (name === "pcc" || isPccLocalUrl(url, activePort)) {
          hasPccEntry = true;
          if (name === "pcc" && url === `http://127.0.0.1:${activePort}/mcp/agy` && auth.startsWith("Bearer ")) {
            const tokenCheck = verifyGatewayBearerToken(auth, expectedGatewayToken, envMap);
            if (tokenCheck.status === "matched") {
              pccMatchesCurrent = true;
            } else if (tokenCheck.status === "env_unset") {
              pccMatchesCurrent = true;
              if (tokenCheck.reason) notes.push(`mcp: ${tokenCheck.reason}`);
            } else if (tokenCheck.reason) {
              notes.push(`mcp: ${tokenCheck.reason}`);
            }
          }
        } else if (typeof url === "string" && !isMagpieUrl(url) && /^http:\/\/127\.0\.0\.1:\d+\/mcp\/agy/.test(url)) {
          hasPccEntry = true;
        }
      }

      if (pccMatchesCurrent && magpieRefs.length === 0) {
        mcpStatus = "taken_over";
      } else if (hasPccEntry) {
        mcpStatus = "drifted";
      } else if (magpieRefs.length > 0) {
        mcpStatus = "magpie_managed";
      } else {
        mcpStatus = "unmanaged";
      }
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
      ...(settings ? { settings } : {}),
    };
  }

  async previewTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<PreviewTakeoverResult> { // 只读生成所选维度的版本锚点与全脱敏 Diff
    const managedFiles = this.getManagedFiles(dims);
    if (dims.includes("providers")) {
      try {
        await this.assertSafeProviderPaths();
      } catch (err) {
        return {
          ok: true,
          allowed: false,
          code: "PARSE_ERROR",
          message: err instanceof Error ? err.message : "AGY 隔离路径安全校验失败",
        };
      }
    }

    const preloaded = ctx.preloadedFiles ?? (await preloadManagedFiles(managedFiles));
    const expectedFiles = await anchorsFromPreloaded(managedFiles, preloaded);
    const diffs: PreviewFileDiff[] = [];
    const warnings: string[] = [];

    const settingsRes = dims.includes("providers") ? await readJsonObjectSafe(this.agySettingsPath(), preloaded) : null;
    if (settingsRes?.kind === "parse_error") {
      return { ok: true, allowed: false, code: "PARSE_ERROR", message: `AGY 隔离 settings.json 语法错误: ${settingsRes.message}` };
    }
    const metaRes = dims.includes("providers") ? await readJsonObjectSafe(this.agyProfileMetaPath(), preloaded) : null;
    if (metaRes?.kind === "parse_error") {
      return { ok: true, allowed: false, code: "PARSE_ERROR", message: `AGY 隔离 profile.json 语法错误: ${metaRes.message}` };
    }
    const mcpRes = dims.includes("mcp") ? await readJsonObjectSafe(this.paths.agyMcpConfigPath(), preloaded) : null;
    if (mcpRes?.kind === "parse_error") {
      return { ok: true, allowed: false, code: "PARSE_ERROR", message: `AGY 配置文件语法错误，已拒绝接管: ${mcpRes.message}` };
    }

    const scopedRedactor = createPreviewScopedRedactor(ctx.redactor, [settingsRes?.data, metaRes?.data, mcpRes?.data]);
    if (dims.includes("providers")) {
      const existingTokenText = await readTextSafe(this.agyTokenFilePath(), preloaded);
      const existingToken = parseTokenFileValue(existingTokenText, ctx.envVarName);
      if (existingToken) scopedRedactor.registerSecret(existingToken); // 确保已有局部令牌也在预览中彻底掩码
      scopedRedactor.registerSecret(ctx.gatewayToken); // 注册本次网关令牌，杜绝任何明文泄露

      const existingLauncher = await readTextSafe(this.agyLauncherPath(), preloaded);
      const artifacts = this.buildNextProviderArtifacts(settingsRes?.data ?? null, metaRes?.data ?? null, ctx);

      diffs.push(
        buildPreviewFileDiff({
          path: this.agySettingsPath(),
          existed: settingsRes?.kind === "ok",
          willCreate: settingsRes?.kind === "missing",
          beforeText: settingsRes?.rawText ?? null,
          afterText: artifacts.settingsJson,
          redactor: scopedRedactor,
          dimension: "providers",
        }),
        buildPreviewFileDiff({
          path: this.agyProfileMetaPath(),
          existed: metaRes?.kind === "ok",
          willCreate: metaRes?.kind === "missing",
          beforeText: metaRes?.rawText ?? null,
          afterText: artifacts.profileMetaJson,
          redactor: scopedRedactor,
          dimension: "providers",
        }),
        buildShellPreviewFileDiff({
          path: this.agyLauncherPath(),
          existed: existingLauncher !== null,
          willCreate: existingLauncher === null,
          beforeText: existingLauncher,
          afterText: artifacts.launcherScript,
          redactor: scopedRedactor,
          dimension: "providers",
        }),
        buildPreviewFileDiff({
          path: this.agyTokenFilePath(),
          existed: existingTokenText !== null,
          willCreate: existingTokenText === null,
          beforeText: existingTokenText,
          afterText: artifacts.tokenFileText,
          redactor: scopedRedactor,
          dimension: "providers",
        }),
      );
    }

    if (dims.includes("mcp") && mcpRes) {
      const nextConfig = this.buildNextMcpConfig(mcpRes.data, ctx);
      const nextText = `${JSON.stringify(nextConfig, null, 2)}\n`;
      if (ctx.useEnvRef) {
        warnings.push("AGY mcp_config.json 为 inline-only 格式（不支持 env 占位符），已写入内联网关令牌；轮换 Token 后请重新接管");
      }
      diffs.push(
        buildPreviewFileDiff({
          path: this.paths.agyMcpConfigPath(),
          existed: mcpRes.kind === "ok",
          willCreate: mcpRes.kind === "missing",
          beforeText: mcpRes.rawText,
          afterText: nextText,
          redactor: scopedRedactor,
          dimension: "mcp",
        }),
      );
    }

    return {
      ok: true,
      allowed: true,
      targetId: this.targetId,
      dimensions: [...dims],
      expectedFiles,
      files: diffs,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async applyTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<void> { // 原子落盘所选维度受管文件（不触碰原生 ~/.gemini 登录态）
    let fileIndex = 0;

    if (dims.includes("providers")) {
      await this.assertSafeProviderPaths();
      const [settingsRes, metaRes] = await Promise.all([
        readJsonObjectSafe(this.agySettingsPath(), ctx.preloadedFiles),
        readJsonObjectSafe(this.agyProfileMetaPath(), ctx.preloadedFiles),
      ]);
      if (settingsRes.kind === "parse_error") throw new Error(`PARSE_ERROR: ${settingsRes.message}`);
      if (metaRes.kind === "parse_error") throw new Error(`PARSE_ERROR: ${metaRes.message}`);
      const artifacts = this.buildNextProviderArtifacts(settingsRes.data, metaRes.data, ctx);

      const writes: Array<{ filePath: string; content: string }> = [
        { filePath: this.agySettingsPath(), content: artifacts.settingsJson },
        { filePath: this.agyProfileMetaPath(), content: artifacts.profileMetaJson },
        { filePath: this.agyLauncherPath(), content: artifacts.launcherScript },
        { filePath: this.agyTokenFilePath(), content: artifacts.tokenFileText },
      ];
      for (const item of writes) {
        await writeManagedTargetFile({
          targetId: this.targetId,
          filePath: item.filePath,
          fileIndex,
          content: item.content,
          ctx,
        });
        fileIndex += 1;
      }
    }

    if (dims.includes("mcp")) {
      const filePath = this.paths.agyMcpConfigPath();
      const readRes = await readJsonObjectSafe(filePath, ctx.preloadedFiles);
      if (readRes.kind === "parse_error") {
        throw new Error(`PARSE_ERROR: ${readRes.message}`);
      }
      const nextText = `${JSON.stringify(this.buildNextMcpConfig(readRes.data, ctx), null, 2)}\n`;
      await writeManagedTargetFile({
        targetId: this.targetId,
        filePath,
        fileIndex,
        content: nextText,
        ctx,
      });
    }
  }

  async verifyEffectiveConfig(
    dims: TakeoverDimension[],
    activePort: number,
    gatewayToken?: string,
    ctx?: TakeoverWriteContext,
  ): Promise<{ ok: true } | { ok: false; reason: string }> { // 双维度语法 + 语义 + 零凭据泄漏读回校验
    const envMap = this.paths.getEnv();

    if (dims.includes("providers")) {
      try {
        await this.assertSafeProviderPaths();
      } catch (err) {
        return { ok: false, reason: `读回校验失败：${err instanceof Error ? err.message : "AGY 隔离路径非法"}` };
      }
      const [settingsRes, metaRes, launcherText, tokenText] = await Promise.all([
        readJsonObjectSafe(this.agySettingsPath()),
        readJsonObjectSafe(this.agyProfileMetaPath()),
        readTextSafe(this.agyLauncherPath()),
        readTextSafe(this.agyTokenFilePath()),
      ]);
      if (settingsRes.kind !== "ok" || metaRes.kind !== "ok" || launcherText === null) {
        return { ok: false, reason: "读回校验失败：AGY 隔离启动器文件缺失或 JSON 语法损坏" };
      }
      if (launcherText.includes("--profile")) {
        return { ok: false, reason: "读回校验失败：AGY 1.6.4 不支持 --profile 参数" };
      }
      if (gatewayToken && launcherText.includes(gatewayToken)) {
        return { ok: false, reason: "读回校验失败：AGY 启动脚本不得包含明文网关凭据" };
      }
      if (/(?:OPENAI_API_KEY|OPENAI_BASE_URL|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL)=/.test(launcherText)) {
        return { ok: false, reason: "读回校验失败：AGY 启动脚本不得覆盖无关 OPENAI/ANTHROPIC 环境变量" };
      }

      const isolatedLaunch = metaRes.data.isolatedLaunch !== false;
      if (ctx) {
        // 按事务锁内的写前快照和本次补丁重建预期，防止多个文件被同步改错后相互印证。
        const [beforeSettings, beforeMeta] = await Promise.all([
          readJsonObjectSafe(this.agySettingsPath(), ctx.preloadedFiles),
          readJsonObjectSafe(this.agyProfileMetaPath(), ctx.preloadedFiles),
        ]);
        if (beforeSettings.kind === "parse_error" || beforeMeta.kind === "parse_error") {
          return { ok: false, reason: "读回校验失败：AGY 写前配置损坏" };
        }
        const expected = this.buildNextProviderArtifacts(beforeSettings.data, beforeMeta.data, ctx);
        if (launcherText !== expected.launcherScript || !isDeepStrictEqual(metaRes.data, expected.meta) ||
            !isDeepStrictEqual(settingsRes.data, JSON.parse(expected.settingsJson)) || tokenText !== expected.tokenFileText) {
          return { ok: false, reason: "读回校验失败：AGY 启动脚本、模型、档位或隔离配置与计划不符" };
        }
      } else if (isolatedLaunch) {
        const current = await this.inspect(activePort, 0, gatewayToken);
        if (current.dimensionStatuses.providers !== "taken_over") {
          return { ok: false, reason: "读回校验失败：AGY 实际启动参数与隔离配置不符" };
        }
      }

      if (isolatedLaunch) {
        const expectedBase = `http://127.0.0.1:${activePort}`;
        if (settingsRes.data.modelProvider !== "gemini") {
          return { ok: false, reason: '读回校验失败：AGY 隔离 settings.json 未设置 modelProvider="gemini"' };
        }
        if (metaRes.data.gatewayBaseUrl !== expectedBase || !launcherText.includes(`GOOGLE_GEMINI_BASE_URL=${shellSingleQuote(expectedBase)}`)) {
          return { ok: false, reason: `读回校验失败：AGY 隔离启动器未指向 ${expectedBase}` };
        }
        if (!launcherText.includes("--settings")) {
          return { ok: false, reason: "读回校验失败：AGY 隔离启动器缺少 --settings 参数" };
        }
        const tokenEnvVar =
          typeof metaRes.data.tokenEnvVar === "string" && metaRes.data.tokenEnvVar.trim().length > 0
            ? metaRes.data.tokenEnvVar.trim()
            : "PASEO_CC_GATEWAY_TOKEN";
        const tokenMode = metaRes.data.tokenMode === "env" ? "env" : "file";
        const tokenConfig = tokenMode === "env" ? `\${${tokenEnvVar}}` : parseTokenFileValue(tokenText, tokenEnvVar);
        const tokenCheck = verifyGatewayBearerToken(tokenConfig, gatewayToken, envMap);
        if (gatewayToken && !tokenCheck.ok) {
          return { ok: false, reason: "读回校验失败：AGY 隔离启动器解析出的网关凭据与当前网关 Token 不匹配" };
        }
      } else {
        if (launcherText.includes("GOOGLE_GEMINI_BASE_URL=") || launcherText.includes("--settings")) {
          return { ok: false, reason: "读回校验失败：AGY 独立启动关闭态不应注入网关环境变量或 --settings" };
        }
        if (gatewayToken && tokenText && tokenText.includes(gatewayToken)) {
          return { ok: false, reason: "读回校验失败：AGY 独立启动关闭态不应保留明文局部凭据" };
        }
      }
    }

    if (dims.includes("mcp")) {
      const filePath = this.paths.agyMcpConfigPath();
      const readRes = await readJsonObjectSafe(filePath);
      if (readRes.kind !== "ok") {
        return { ok: false, reason: "读回校验失败：AGY mcp_config.json 不存在或 JSON 语法错误" };
      }
      const servers = readRes.data.mcpServers as Record<string, unknown> | undefined;
      if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
        return { ok: false, reason: "读回校验失败：缺少 mcpServers 对象" };
      }
      const pcc = servers.pcc as Record<string, unknown> | undefined;
      const expectedUrl = `http://127.0.0.1:${activePort}/mcp/agy`;
      const pccUrl = resolveAgyServerUrl(pcc)?.url;
      if (!pcc || pccUrl !== expectedUrl) {
        return { ok: false, reason: `读回校验失败：mcpServers.pcc 有效端点未指向 ${expectedUrl}` };
      }
      const headers = pcc.headers as Record<string, unknown> | undefined;
      const auth = typeof headers?.Authorization === "string" ? headers.Authorization : "";
      const tokenCheck = verifyGatewayBearerToken(auth, gatewayToken, envMap);
      if (!auth.startsWith("Bearer ") || !tokenCheck.ok) {
        return { ok: false, reason: "读回校验失败：mcpServers.pcc.headers.Authorization 未匹配当前本地网关 Token" };
      }
      for (const [name, entry] of Object.entries(servers)) {
        const resolvedUrl = resolveAgyServerUrl(entry);
        if (isMagpieUrl(resolvedUrl?.url)) {
          return { ok: false, reason: `读回校验失败：残留活动 Magpie 3425 MCP 条目 (${name}.${resolvedUrl?.field ?? "url"})` };
        }
      }
    }

    return { ok: true };
  }

  async resolveEffectiveProbes(activePort: number): Promise<EffectiveProbeDescriptor[]> { // 解析 AGY 隔离 providers 与原生 mcp 探测描述符
    const envMap = this.paths.getEnv();
    const probes: EffectiveProbeDescriptor[] = [];

    // 1) 若已启用独立启动器，补齐 providers 探测描述符
    const [metaRes, tokenText] = await Promise.all([
      readJsonObjectSafe(this.agyProfileMetaPath()),
      readTextSafe(this.agyTokenFilePath()),
    ]);
    if (metaRes.kind === "ok" && metaRes.data.isolatedLaunch !== false) {
      const expectedBase = `http://127.0.0.1:${activePort}`;
      const endpointOk = metaRes.data.gatewayBaseUrl === expectedBase;
      const tokenEnvVar =
        typeof metaRes.data.tokenEnvVar === "string" && metaRes.data.tokenEnvVar.trim().length > 0
          ? metaRes.data.tokenEnvVar.trim()
          : "PASEO_CC_GATEWAY_TOKEN";
      const tokenMode = metaRes.data.tokenMode === "env" ? "env" : "file";
      const rawToken = tokenMode === "env" ? `\${${tokenEnvVar}}` : parseTokenFileValue(tokenText, tokenEnvVar);
      const resolved = resolveTokenFromConfigValue(rawToken, envMap);
      probes.push({
        dimension: "providers",
        endpointPath: "/v1/models",
        method: "GET",
        token: endpointOk && resolved ? resolved.token : "",
        source: resolved?.source ?? "none",
        envVar: resolved?.envVar,
        reason: !endpointOk ? `AGY 隔离启动器未指向 ${expectedBase}` : !resolved?.token ? "AGY 隔离启动器缺少有效凭据" : undefined,
      });
    }

    // 2) 保留既有 MCP 探测描述符
    const readRes = await readJsonObjectSafe(this.paths.agyMcpConfigPath());
    const expectedUrl = `http://127.0.0.1:${activePort}/mcp/agy`;
    if (readRes.kind !== "ok") {
      probes.push({
        dimension: "mcp",
        endpointPath: "/mcp/agy",
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: "retire-probe", method: "ping" }),
        token: "",
        source: "none",
        reason: "AGY mcp_config.json 缺失或解析失败",
      });
      return probes;
    }

    const servers =
      readRes.data.mcpServers && typeof readRes.data.mcpServers === "object" && !Array.isArray(readRes.data.mcpServers)
        ? (readRes.data.mcpServers as Record<string, unknown>)
        : {};
    const pcc = servers.pcc && typeof servers.pcc === "object" && !Array.isArray(servers.pcc)
      ? (servers.pcc as Record<string, unknown>)
      : null;
    const pccUrl = resolveAgyServerUrl(pcc)?.url;
    const headers = pcc?.headers && typeof pcc.headers === "object" ? (pcc.headers as Record<string, unknown>) : undefined;
    const auth = typeof headers?.Authorization === "string" ? headers.Authorization : undefined;
    const resolved = auth && /^Bearer\s+/i.test(auth) ? resolveTokenFromConfigValue(auth, envMap) : null;
    probes.push({
      dimension: "mcp",
      endpointPath: "/mcp/agy",
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: "retire-probe", method: "ping" }),
      token: pccUrl === expectedUrl && resolved ? resolved.token : "",
      source: resolved?.source ?? "none",
      envVar: resolved?.envVar,
      reason: pccUrl !== expectedUrl ? `AGY mcpServers.pcc 未指向 ${expectedUrl}` : !resolved?.token ? "AGY 缺少有效 Bearer Token" : undefined,
    });
    return probes;
  }
}
