import { isMagpieModelRef, isMagpieUrl, isPccLocalUrl } from "../../../shared/magpie-detect"; // 改动原因：引入 magpie/* 模型引用判定以清理 modelPicker 与能力映射残留；业务背景：T02b-1 Claude 适配器增强；影响范围：claude.ts
import type {
  DimensionStatus,
  MagpieReference,
  PreviewFileDiff,
  PreviewTakeoverResult,
  TakeoverDimension,
  TargetInspection,
} from "../../../shared/types"; // 引入目标与预览类型
import type { PathResolver } from "../paths"; // 引入可注入路径解析器
import {
  aggregateTargetStatus,
  anchorsFromPreloaded,
  buildCatalogMappingIndex, // 改动原因：接入启用目录索引以同步 Claude modelPicker；业务背景：T02b-1；影响范围：claude.ts
  buildPreviewFileDiff, // 改动原因：接入有界结构化预览 Diff 构建器；业务背景：T02b-1；影响范围：claude.ts
  clonePlainObject,
  collectAnchors,
  computeEffectiveFingerprint,
  createPreviewScopedRedactor, // 改动原因：预览作用域纳入 Claude 配置自带未登记凭据（P1-2）；影响范围：claude.ts
  isLegacyMagpieMcpEntry,
  preloadManagedFiles,
  readJsonObjectSafe,
  resolveTokenFromConfigValue,
  verifyGatewayBearerToken,
  writeManagedTargetFile,
  type ClientAdapter,
  type EffectiveProbeDescriptor,
  type TakeoverWriteContext,
} from "./types"; // 引入适配器基线工具（含凭据解析与探测描述符，服务 S04/S12）

import {
  extractTakeoverSettings,
  hasAnyDetectedSettings,
  normalizeDetectedEffort,
  normalizeEffortInput,
  normalizeModelInput,
  normalizeProtocolInput,
  stripPccPrefix,
  type NativeEffortLevel,
  type NativeProtocol,
  type NativeTakeoverSettings,
} from "./native-settings"; // 引入 Claude Code 原生模型/角色/强度规范化辅助函数

// 改动原因：实现 Claude Code (2.1.332+) 双文件适配器（~/.claude/settings.json 管 providers、~/.claude.json 管 mcp）；业务背景：支持双维/单维独立接管、多文件原子回滚以及原生 model/effortLevel/五角色 env 落盘与读回；影响范围：server/core/adapters/

const CLAUDE_ALLOWED_EFFORTS: readonly NativeEffortLevel[] = ["low", "medium", "high", "max"]; // Claude Code 实测支持 4 档（low/medium/high/max）
const CLAUDE_ALLOWED_PROTOCOLS: readonly NativeProtocol[] = ["anthropic_messages"]; // Claude Code 仅支持 Anthropic Messages 协议
const CLAUDE_ROLE_ENV_MAP: ReadonlyArray<{ roleKey: "opus" | "sonnet" | "haiku" | "fable" | "subagent"; envKey: string }> = [
  { roleKey: "opus", envKey: "ANTHROPIC_DEFAULT_OPUS_MODEL" },
  { roleKey: "sonnet", envKey: "ANTHROPIC_DEFAULT_SONNET_MODEL" },
  { roleKey: "haiku", envKey: "ANTHROPIC_DEFAULT_HAIKU_MODEL" },
  { roleKey: "fable", envKey: "ANTHROPIC_DEFAULT_FABLE_MODEL" },
  { roleKey: "subagent", envKey: "CLAUDE_CODE_SUBAGENT_MODEL" },
];

function detectClaudeSettings(data: Record<string, unknown>): NativeTakeoverSettings | undefined { // 从 ~/.claude/settings.json 真实读回主模型、推理强度与五角色映射
  const env =
    data.env && typeof data.env === "object" && !Array.isArray(data.env)
      ? (data.env as Record<string, unknown>)
      : {};
  const detected: NativeTakeoverSettings = {};
  const topModel = typeof data.model === "string" && data.model.trim().length > 0 ? data.model.trim() : undefined;
  const envModel = typeof env.ANTHROPIC_MODEL === "string" && env.ANTHROPIC_MODEL.trim().length > 0 ? env.ANTHROPIC_MODEL.trim() : undefined;
  if (topModel ?? envModel) detected.primaryModel = topModel ?? envModel;

  // CLAUDE_CODE_EFFORT_LEVEL 环境变量优先于顶层 effortLevel，读回按实际生效优先级取值
  const envEffort = normalizeDetectedEffort(env.CLAUDE_CODE_EFFORT_LEVEL);
  const topEffort = normalizeDetectedEffort(data.effortLevel);
  if (envEffort ?? topEffort) detected.primaryEffort = envEffort ?? topEffort;

  if (typeof env.ANTHROPIC_BASE_URL === "string" && env.ANTHROPIC_BASE_URL.trim().length > 0) {
    detected.protocol = "anthropic_messages";
  }

  const roles: Record<string, { model: string; effort?: string }> = {};
  for (const { roleKey, envKey } of CLAUDE_ROLE_ENV_MAP) {
    const val = typeof env[envKey] === "string" ? (env[envKey] as string).trim() : "";
    if (roleKey === "subagent") {
      const subEffort = normalizeDetectedEffort(env.CLAUDE_CODE_SUBAGENT_EFFORT);
      if (val || subEffort) {
        roles.subagent = { model: val, ...(subEffort ? { effort: subEffort } : {}) };
      }
    } else if (val) {
      roles[roleKey] = { model: val };
    }
  }
  if (Object.keys(roles).length > 0) detected.roles = roles;
  return hasAnyDetectedSettings(detected) ? detected : undefined;
}

export class ClaudeClientAdapter implements ClientAdapter { // Claude Code 客户端适配器
  readonly targetId = "claude" as const; // 目标 ID
  readonly displayName = "Claude Code"; // 展示名称
  readonly applicableDimensions: readonly TakeoverDimension[] = ["providers", "mcp"] as const; // 双维度均适用

  constructor(private readonly paths: PathResolver) {} // 注入路径解析器

  getManagedFiles(dimensions?: readonly TakeoverDimension[]): string[] { // 按维度精确返回涉及的配置文件列表（确保单维接管不触碰另一文件）
    const dims = dimensions && dimensions.length > 0 ? dimensions : this.applicableDimensions; // 省略时返回全量受管文件
    const files: string[] = []; // 按固定顺序收集路径
    if (dims.includes("providers")) files.push(this.paths.claudeSettingsPath()); // providers -> ~/.claude/settings.json
    if (dims.includes("mcp")) files.push(this.paths.claudeJsonPath()); // mcp -> ~/.claude.json
    return files; // 返回受管路径列表
  }

  private buildNextSettings(
    existing: Record<string, unknown> | null,
    ctx: TakeoverWriteContext,
  ): { nextSettings: Record<string, unknown>; warnings: string[] } { // 构造接管后的 ~/.claude/settings.json（增量落盘原生 model/effortLevel/五角色 env，保留手工字段）
    const next = clonePlainObject(existing); // 复制原对象保留 hooks/permissions 等字段
    const rawEnv = next.env; // 读取原 env 映射
    const env: Record<string, unknown> =
      rawEnv && typeof rawEnv === "object" && !Array.isArray(rawEnv)
        ? { ...(rawEnv as Record<string, unknown>) }
        : {}; // 规范化 env 对象
    const warnings: string[] = [];

    env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${ctx.activePort}`; // 切换 Anthropic 网关基址
    env.ANTHROPIC_AUTH_TOKEN = ctx.useEnvRef ? `\${${ctx.envVarName}}` : ctx.gatewayToken; // 优先环境变量占位符，否则局部 Token

    const settings = extractTakeoverSettings(ctx);
    if (settings) { // 仅按显式传入的字段执行增量写入或空串清除，未传入字段严格保留原样
      normalizeProtocolInput(settings.protocol, CLAUDE_ALLOWED_PROTOCOLS, "Claude Code");

      const modelPatch = normalizeModelInput(settings.primaryModel);
      if (modelPatch.action === "set") {
        next.model = stripPccPrefix(modelPatch.value); // Claude Code 原生主模型字段
      } else if (modelPatch.action === "clear") {
        delete next.model;
      }

      const effortPatch = normalizeEffortInput(settings.primaryEffort, CLAUDE_ALLOWED_EFFORTS, "Claude Code 主推理强度");
      if (effortPatch.action === "set") {
        next.effortLevel = effortPatch.value; // Claude Code 原生顶层推理强度
        delete env.CLAUDE_CODE_EFFORT_LEVEL; // 清除旧 env 覆写，避免旧值掩盖 settings.effortLevel
      } else if (effortPatch.action === "clear") {
        delete next.effortLevel;
        delete env.CLAUDE_CODE_EFFORT_LEVEL;
      }

      if (settings.roles) {
        const unsupportedEffortRoles: string[] = [];
        for (const { roleKey, envKey } of CLAUDE_ROLE_ENV_MAP) {
          const role = settings.roles[roleKey];
          if (!role) continue;
          const roleModelPatch = normalizeModelInput(role.model);
          if (roleModelPatch.action === "set") {
            env[envKey] = stripPccPrefix(roleModelPatch.value);
          } else if (roleModelPatch.action === "clear") {
            delete env[envKey];
          }
          if (roleKey === "subagent") { // 实测 Claude Code 2.1.357 原生消费 CLAUDE_CODE_SUBAGENT_EFFORT
            const subEffortPatch = normalizeEffortInput(role.effort, CLAUDE_ALLOWED_EFFORTS, "Claude Code 子 Agent 推理强度");
            if (subEffortPatch.action === "set") {
              env.CLAUDE_CODE_SUBAGENT_EFFORT = subEffortPatch.value;
            } else if (subEffortPatch.action === "clear") {
              delete env.CLAUDE_CODE_SUBAGENT_EFFORT;
            }
          } else if (typeof role.effort === "string" && role.effort.trim().length > 0) {
            // 实测 Claude Code 无分档位（opus/sonnet/haiku/fable）独立 effort 环境变量，严禁虚构字段
            unsupportedEffortRoles.push(roleKey);
          }
        }
        if (unsupportedEffortRoles.length > 0) {
          warnings.push(
            `Claude Code 原生仅支持全局推理强度 (effortLevel) 与子 Agent 强度 (CLAUDE_CODE_SUBAGENT_EFFORT)，不支持单独设置 ${unsupportedEffortRoles.join("/")} 档位强度，已跳过无效字段`,
          );
        }
      }
    }
    if (typeof env.CLAUDE_CODE_MODEL_CAPABILITIES === "string") { // 改动原因：清理 CLAUDE_CODE_MODEL_CAPABILITIES 中 magpie/ 键并保留非 Magpie 能力映射（T02b-1）；业务背景：防止遗留 Magpie 模型能力干扰 Claude 选择器；影响范围：claude.ts
      try { // 安全解析模型能力 JSON 字符串
        const parsedCaps = JSON.parse(env.CLAUDE_CODE_MODEL_CAPABILITIES) as unknown; // 反序列化模型能力表
        if (parsedCaps && typeof parsedCaps === "object" && !Array.isArray(parsedCaps)) { // 仅处理普通键值对象
          const cleanedCaps: Record<string, unknown> = {}; // 收集保留的能力映射
          for (const [modelKey, capVal] of Object.entries(parsedCaps as Record<string, unknown>)) { // 遍历原能力键
            if (!isMagpieModelRef(modelKey)) { // 过滤全部 magpie/ 前缀条目并保留用户自定义项
              cleanedCaps[modelKey] = capVal; // 保留非 Magpie 模型能力
            }
          }
          env.CLAUDE_CODE_MODEL_CAPABILITIES = JSON.stringify(cleanedCaps); // 重新序列化写回环境变量字符串
        }
      } catch {
        // 非法 JSON 原样保留，避免破坏未知用户配置
      }
    }
    next.env = env; // 写回 env

    const mapping = buildCatalogMappingIndex(ctx); // 改动原因：读取 PCC 启用目录同步至 modelPicker.options（T02b-1）；业务背景：清旧 via magpie/magpie/* 并补充当前启用模型；影响范围：claude.ts
    const rawPicker = next.modelPicker; // 读取既有 modelPicker 配置
    const hasExistingPicker = rawPicker && typeof rawPicker === "object" && !Array.isArray(rawPicker); // 判断原配置是否已包含 modelPicker
    if (hasExistingPicker || mapping.models.length > 0) { // 仅在已有选择器或启用目录非空时维护 modelPicker
      const picker: Record<string, unknown> = hasExistingPicker ? { ...(rawPicker as Record<string, unknown>) } : {}; // 浅拷贝原 modelPicker 保留其他字段
      const rawOptions = Array.isArray(picker.options) ? picker.options : []; // 提取既有选项数组
      const keptOptions: unknown[] = []; // 收集过滤后保留的用户非 Magpie 选项
      const seenOptionIds = new Set<string>(); // 防止目录模型与保留项 ID 重复
      for (const item of rawOptions) { // 逐项清理旧 "via magpie" 与 magpie/* 条目
        const itemId =
          item && typeof item === "object" && !Array.isArray(item) && typeof (item as Record<string, unknown>).id === "string"
            ? ((item as Record<string, unknown>).id as string)
            : ""; // 提取选项 ID
        const serializedLower = JSON.stringify(item).toLowerCase(); // 序列化判定是否含 via magpie 标识
        if (serializedLower.includes("via magpie") || isMagpieModelRef(itemId)) { // 过滤旧 Magpie 残留条目
          continue; // 丢弃旧 Magpie 项
        }
        keptOptions.push(item); // 保留用户自定义或非 Magpie 选项
        if (itemId) seenOptionIds.add(itemId); // 记录已存在选项 ID
      }
      for (const catalogModel of mapping.models) { // 同步启用路由组与启用账号模型至选择器
        if (seenOptionIds.has(catalogModel.id)) continue; // 跳过已存在条目避免重复
        seenOptionIds.add(catalogModel.id); // 登记同步模型 ID
        keptOptions.push({ id: catalogModel.id, label: catalogModel.name || catalogModel.id }); // 写入 PCC 启用模型选项
      }
      picker.options = keptOptions; // 写回更新后的选项数组
      next.modelPicker = picker; // 写回 modelPicker
    }
    return { nextSettings: next, warnings }; // 返回新配置对象与边界提示
  }

  private buildNextClaudeJson(existing: Record<string, unknown> | null, ctx: TakeoverWriteContext): Record<string, unknown> { // 构造接管后的 ~/.claude.json
    const next = clonePlainObject(existing); // 复制原对象保留项目与 UI 状态
    const rawServers = next.mcpServers; // 读取既有 mcpServers
    const servers: Record<string, unknown> =
      rawServers && typeof rawServers === "object" && !Array.isArray(rawServers)
        ? { ...(rawServers as Record<string, unknown>) }
        : {}; // 规范化 mcpServers 对象

    for (const [name, entry] of Object.entries(servers)) { // 仅移除指向本地 Magpie 3425 或历史本地 Magpie 特征的条目，保留远端同名服务
      if (name === "pcc") continue;
      if (isLegacyMagpieMcpEntry(name, entry)) {
        delete servers[name]; // 移除活动 Magpie 项
      }
    }

    const authHeader = ctx.useEnvRef ? `Bearer \${${ctx.envVarName}}` : `Bearer ${ctx.gatewayToken}`; // 优先 ${PASEO_CC_GATEWAY_TOKEN}
    servers.pcc = {
      type: "http",
      url: `http://127.0.0.1:${ctx.activePort}/mcp/claude`,
      headers: {
        Authorization: authHeader,
      },
    }; // 写入标准 PCC HTTP MCP 配置
    next.mcpServers = servers; // 写回 mcpServers
    return next; // 返回新对象
  }

  async inspect(activePort: number, gatewayTokenEpoch: number, expectedGatewayToken?: string): Promise<TargetInspection> { // 只读探测 Claude 双文件六态、Token 一致性与 Magpie 引用
    const settingsPath = this.paths.claudeSettingsPath(); // ~/.claude/settings.json
    const claudeJsonPath = this.paths.claudeJsonPath(); // ~/.claude.json
    const files = await collectAnchors([settingsPath, claudeJsonPath]); // 采集双文件锚点
    const [settingsRes, claudeJsonRes] = await Promise.all([
      readJsonObjectSafe(settingsPath),
      readJsonObjectSafe(claudeJsonPath),
    ]); // 并行只读解析双文件
    const envMap = this.paths.getEnv();

    const magpieRefs: MagpieReference[] = []; // 收集 Magpie 引用
    const parseErrors: Array<{ filePath: string; message: string }> = []; // 收集语法错误
    const notes: string[] = [];
    let detectedSettings: NativeTakeoverSettings | undefined;
    let providersStatus: DimensionStatus = "unmanaged"; // providers 状态
    let mcpStatus: DimensionStatus = "unmanaged"; // mcp 状态

    // 1) 分析 providers 维度（settings.json）
    if (settingsRes.kind === "missing") {
      providersStatus = "missing";
    } else if (settingsRes.kind === "parse_error") {
      providersStatus = "parse_error";
      parseErrors.push({ filePath: settingsPath, message: settingsRes.message });
    } else {
      detectedSettings = detectClaudeSettings(settingsRes.data); // 真实读回 Claude Code 原生主模型/强度/五角色配置
      const env =
        settingsRes.data.env && typeof settingsRes.data.env === "object" && !Array.isArray(settingsRes.data.env)
          ? (settingsRes.data.env as Record<string, unknown>)
          : {};
      const baseUrl = typeof env.ANTHROPIC_BASE_URL === "string" ? env.ANTHROPIC_BASE_URL : undefined;
      const authToken = typeof env.ANTHROPIC_AUTH_TOKEN === "string" ? env.ANTHROPIC_AUTH_TOKEN : "";

      if (isMagpieUrl(baseUrl)) { // 检测 Magpie 3425 基址
        magpieRefs.push({
          dimension: "providers",
          filePath: settingsPath,
          location: "env.ANTHROPIC_BASE_URL",
          value: baseUrl ?? "",
        });
      }

      if (baseUrl === `http://127.0.0.1:${activePort}` && authToken.length > 0) {
        const tokenCheck = verifyGatewayBearerToken(authToken, expectedGatewayToken, envMap);
        if (tokenCheck.status === "matched") {
          providersStatus = "taken_over";
        } else if (tokenCheck.status === "env_unset") {
          providersStatus = "taken_over";
          if (tokenCheck.reason) notes.push(`providers: ${tokenCheck.reason}`);
        } else {
          providersStatus = "drifted";
          if (tokenCheck.reason) notes.push(`providers: ${tokenCheck.reason}`);
        }
      } else if (isPccLocalUrl(baseUrl, activePort) || (typeof baseUrl === "string" && /^http:\/\/127\.0\.0\.1:\d+/.test(baseUrl) && !isMagpieUrl(baseUrl))) {
        providersStatus = "drifted"; // 指向旧端口或缺少鉴权令牌
      } else if (isMagpieUrl(baseUrl)) {
        providersStatus = "magpie_managed"; // 指向 Magpie 3425
      } else {
        providersStatus = "unmanaged"; // 原生或第三方配置
      }
    }

    // 2) 分析 mcp 维度（.claude.json）
    if (claudeJsonRes.kind === "missing") {
      mcpStatus = "missing";
    } else if (claudeJsonRes.kind === "parse_error") {
      mcpStatus = "parse_error";
      parseErrors.push({ filePath: claudeJsonPath, message: claudeJsonRes.message });
    } else {
      const servers =
        claudeJsonRes.data.mcpServers &&
        typeof claudeJsonRes.data.mcpServers === "object" &&
        !Array.isArray(claudeJsonRes.data.mcpServers)
          ? (claudeJsonRes.data.mcpServers as Record<string, unknown>)
          : {};
      let hasPcc = false;
      let pccValid = false;
      let hasMagpie = false;

      for (const [name, entry] of Object.entries(servers)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const rec = entry as Record<string, unknown>;
        const url = typeof rec.url === "string" ? rec.url : undefined;
        const headers = rec.headers && typeof rec.headers === "object" ? (rec.headers as Record<string, unknown>) : undefined;
        const auth = typeof headers?.Authorization === "string" ? headers.Authorization : "";
        if (isMagpieUrl(url)) {
          hasMagpie = true;
          magpieRefs.push({
            dimension: "mcp",
            filePath: claudeJsonPath,
            location: `mcpServers.${name}.url`,
            value: url ?? "",
          });
        }
        if (name === "pcc") {
          hasPcc = true;
          if (rec.type === "http" && url === `http://127.0.0.1:${activePort}/mcp/claude` && auth.startsWith("Bearer ")) {
            const tokenCheck = verifyGatewayBearerToken(auth, expectedGatewayToken, envMap);
            if (tokenCheck.status === "matched") {
              pccValid = true;
            } else if (tokenCheck.status === "env_unset") {
              pccValid = true;
              if (tokenCheck.reason) notes.push(`mcp: ${tokenCheck.reason}`);
            } else if (tokenCheck.reason) {
              notes.push(`mcp: ${tokenCheck.reason}`);
            }
          }
        }
      }

      if (pccValid && !hasMagpie) {
        mcpStatus = "taken_over";
      } else if (hasPcc) {
        mcpStatus = "drifted";
      } else if (hasMagpie) {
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

    const inspection: TargetInspection & { settings?: NativeTakeoverSettings } = {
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
      ...(detectedSettings ? { settings: detectedSettings } : {}),
    };
    return inspection;
  }

  async previewTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<PreviewTakeoverResult> { // 只读预览选中维度的目标文件变更
    const managedFiles = this.getManagedFiles(dims); // 仅处理选中维度对应文件
    const preloaded = ctx.preloadedFiles ?? (await preloadManagedFiles(managedFiles)); // 单次预加载受管文件字节与锚点
    const expectedFiles = await anchorsFromPreloaded(managedFiles, preloaded); // 从预加载派生精确版本锚点
    const diffs: PreviewFileDiff[] = []; // 收集脱敏 Diff

    const settingsPath = this.paths.claudeSettingsPath();
    const claudeJsonPath = this.paths.claudeJsonPath();
    const settingsRes = dims.includes("providers") ? await readJsonObjectSafe(settingsPath, preloaded) : null;
    if (settingsRes?.kind === "parse_error") {
      return { ok: true, allowed: false, code: "PARSE_ERROR", message: `Claude settings.json 语法错误: ${settingsRes.message}` };
    }
    const claudeJsonRes = dims.includes("mcp") ? await readJsonObjectSafe(claudeJsonPath, preloaded) : null;
    if (claudeJsonRes?.kind === "parse_error") {
      return { ok: true, allowed: false, code: "PARSE_ERROR", message: `Claude .claude.json 语法错误: ${claudeJsonRes.message}` };
    }
    const scopedRedactor = createPreviewScopedRedactor(ctx.redactor, [settingsRes?.data, claudeJsonRes?.data]); // 纳入 Claude 配置自带未登记凭据（P1-2）
    const scopedCtx: TakeoverWriteContext = { ...ctx, redactor: scopedRedactor };
    const warnings: string[] = [];

    if (dims.includes("providers") && settingsRes) {
      const settingsPlan = this.buildNextSettings(settingsRes.data, scopedCtx);
      warnings.push(...settingsPlan.warnings);
      const nextText = `${JSON.stringify(settingsPlan.nextSettings, null, 2)}\n`;
      diffs.push(
        buildPreviewFileDiff({ // 改动原因：改用统一有界结构化 Diff 构造器输出完整 PreviewFileDiff DTO（T02b-1）；业务背景：满足 TC-006.3 与维度标识；影响范围：claude.ts
          path: settingsPath, // Claude settings.json 路径
          existed: settingsRes.kind === "ok", // 变更前是否存在
          willCreate: settingsRes.kind === "missing", // 本次是否新建
          beforeText: settingsRes.rawText, // 变更前文本
          afterText: nextText, // 变更后文本
          redactor: scopedRedactor, // 本次预览作用域脱敏器
          dimension: "providers", // 标注所属 providers 维度
        }),
      );
    }

    if (dims.includes("mcp") && claudeJsonRes) {
      const nextText = `${JSON.stringify(this.buildNextClaudeJson(claudeJsonRes.data, scopedCtx), null, 2)}\n`;
      diffs.push(
        buildPreviewFileDiff({ // 改动原因：改用统一有界结构化 Diff 构造器输出完整 PreviewFileDiff DTO（T02b-1）；业务背景：满足 TC-006.3 与维度标识；影响范围：claude.ts
          path: claudeJsonPath, // Claude .claude.json 路径
          existed: claudeJsonRes.kind === "ok", // 变更前是否存在
          willCreate: claudeJsonRes.kind === "missing", // 本次是否新建
          beforeText: claudeJsonRes.rawText, // 变更前文本
          afterText: nextText, // 变更后文本
          redactor: scopedRedactor, // 本次预览作用域脱敏器
          dimension: "mcp", // 标注所属 mcp 维度
        }),
      );
    }

    const safeWarnings = [...new Set(warnings.map((w) => scopedRedactor.redactString(w)))];
    return {
      ok: true,
      allowed: true,
      targetId: this.targetId,
      dimensions: [...dims],
      expectedFiles,
      files: diffs,
      ...(safeWarnings.length > 0 ? { warnings: safeWarnings } : {}),
    };
  }

  async applyTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<void> { // 逐文件原子落盘选中维度配置（按序号触发 file_write 故障点）
    let fileIndex = 0; // 多文件事务序号计数器

    if (dims.includes("providers")) {
      const filePath = this.paths.claudeSettingsPath();
      const readRes = await readJsonObjectSafe(filePath, ctx.preloadedFiles);
      if (readRes.kind === "parse_error") throw new Error(`PARSE_ERROR: ${readRes.message}`);
      const { nextSettings } = this.buildNextSettings(readRes.data, ctx);
      const nextText = `${JSON.stringify(nextSettings, null, 2)}\n`;
      await writeManagedTargetFile({ targetId: this.targetId, filePath, fileIndex, content: nextText, ctx });
      fileIndex += 1; // 递增文件序号
    }

    if (dims.includes("mcp")) {
      const filePath = this.paths.claudeJsonPath();
      const readRes = await readJsonObjectSafe(filePath, ctx.preloadedFiles);
      if (readRes.kind === "parse_error") throw new Error(`PARSE_ERROR: ${readRes.message}`);
      const nextText = `${JSON.stringify(this.buildNextClaudeJson(readRes.data, ctx), null, 2)}\n`;
      await writeManagedTargetFile({ targetId: this.targetId, filePath, fileIndex, content: nextText, ctx });
    }
  }

  async verifyEffectiveConfig(
    dims: TakeoverDimension[],
    activePort: number,
    gatewayToken?: string,
    ctx?: TakeoverWriteContext,
  ): Promise<{ ok: true } | { ok: false; reason: string }> { // 读回校验 Claude 对应维度有效语义、原生设置落盘与凭据一致性
    const envMap = this.paths.getEnv(); // 读取注入环境用于解析 ${PASEO_CC_GATEWAY_TOKEN}
    if (dims.includes("providers")) {
      const readRes = await readJsonObjectSafe(this.paths.claudeSettingsPath());
      if (readRes.kind !== "ok") return { ok: false, reason: "读回校验失败：Claude settings.json 不存在或语法损坏" };
      const env = readRes.data.env as Record<string, unknown> | undefined;
      const expectedBase = `http://127.0.0.1:${activePort}`;
      if (!env || env.ANTHROPIC_BASE_URL !== expectedBase || typeof env.ANTHROPIC_AUTH_TOKEN !== "string" || env.ANTHROPIC_AUTH_TOKEN.length === 0) {
        return { ok: false, reason: `读回校验失败：Claude settings.json 未生效指向 ${expectedBase}` };
      }
      const tokenCheck = verifyGatewayBearerToken(env.ANTHROPIC_AUTH_TOKEN, gatewayToken, envMap); // 常量时间校验 Claude ${VAR} 或内联令牌
      if (gatewayToken && !tokenCheck.ok) { // 禁止过期或不匹配的 env 引用通过读回
        return { ok: false, reason: "读回校验失败：Claude settings.json ANTHROPIC_AUTH_TOKEN 解析结果与当前网关 Token 不匹配" };
      }
      const settings = extractTakeoverSettings(ctx);
      if (settings) { // 读回校验本次显式提交的 Claude Code 原生主模型/推理强度/五角色映射
        normalizeProtocolInput(settings.protocol, CLAUDE_ALLOWED_PROTOCOLS, "Claude Code");
        const modelPatch = normalizeModelInput(settings.primaryModel);
        if (modelPatch.action === "set" && readRes.data.model !== stripPccPrefix(modelPatch.value)) {
          return { ok: false, reason: `读回校验失败：Claude settings.json model=${String(readRes.data.model)} 与期望值不一致` };
        }
        if (modelPatch.action === "clear" && readRes.data.model !== undefined) {
          return { ok: false, reason: "读回校验失败：Claude settings.json model 未按要求清除" };
        }
        const effortPatch = normalizeEffortInput(settings.primaryEffort, CLAUDE_ALLOWED_EFFORTS, "Claude Code 主推理强度");
        if (effortPatch.action === "set") {
          if (readRes.data.effortLevel !== effortPatch.value || env.CLAUDE_CODE_EFFORT_LEVEL !== undefined) {
            return { ok: false, reason: "读回校验失败：Claude settings.json effortLevel 未生效或存在残留 CLAUDE_CODE_EFFORT_LEVEL 覆写" };
          }
        } else if (effortPatch.action === "clear" && (readRes.data.effortLevel !== undefined || env.CLAUDE_CODE_EFFORT_LEVEL !== undefined)) {
          return { ok: false, reason: "读回校验失败：Claude settings.json 推理强度未按要求清除" };
        }
        if (settings.roles) {
          for (const { roleKey, envKey } of CLAUDE_ROLE_ENV_MAP) {
            const role = settings.roles[roleKey];
            if (!role) continue;
            const roleModelPatch = normalizeModelInput(role.model);
            if (roleModelPatch.action === "set" && env[envKey] !== stripPccPrefix(roleModelPatch.value)) {
              return { ok: false, reason: `读回校验失败：Claude settings.json env.${envKey} 与期望值不一致` };
            }
            if (roleModelPatch.action === "clear" && env[envKey] !== undefined) {
              return { ok: false, reason: `读回校验失败：Claude settings.json env.${envKey} 未按要求清除` };
            }
            if (roleKey === "subagent") {
              const subEffortPatch = normalizeEffortInput(role.effort, CLAUDE_ALLOWED_EFFORTS, "Claude Code 子 Agent 推理强度");
              if (subEffortPatch.action === "set" && env.CLAUDE_CODE_SUBAGENT_EFFORT !== subEffortPatch.value) {
                return { ok: false, reason: "读回校验失败：Claude settings.json env.CLAUDE_CODE_SUBAGENT_EFFORT 与期望值不一致" };
              }
              if (subEffortPatch.action === "clear" && env.CLAUDE_CODE_SUBAGENT_EFFORT !== undefined) {
                return { ok: false, reason: "读回校验失败：Claude settings.json env.CLAUDE_CODE_SUBAGENT_EFFORT 未按要求清除" };
              }
            }
          }
        }
      }
    }

    if (dims.includes("mcp")) {
      const readRes = await readJsonObjectSafe(this.paths.claudeJsonPath());
      if (readRes.kind !== "ok") return { ok: false, reason: "读回校验失败：Claude .claude.json 不存在或语法损坏" };
      const servers = readRes.data.mcpServers as Record<string, unknown> | undefined;
      const pcc = servers?.pcc as Record<string, unknown> | undefined;
      const expectedUrl = `http://127.0.0.1:${activePort}/mcp/claude`;
      const headers = pcc?.headers as Record<string, unknown> | undefined;
      const auth = typeof headers?.Authorization === "string" ? headers.Authorization : "";
      if (!pcc || pcc.type !== "http" || pcc.url !== expectedUrl || !auth.startsWith("Bearer ")) {
        return { ok: false, reason: `读回校验失败：Claude .claude.json mcpServers.pcc 未生效指向 ${expectedUrl}` };
      }
      const tokenCheck = verifyGatewayBearerToken(auth, gatewayToken, envMap); // 常量时间校验 Claude Bearer ${VAR} 或内联令牌
      if (gatewayToken && !tokenCheck.ok) { // 禁止过期或不匹配的 MCP Token 通过读回
        return { ok: false, reason: "读回校验失败：Claude .claude.json Authorization 解析结果与当前网关 Token 不匹配" };
      }
      if (servers) {
        for (const [name, entry] of Object.entries(servers)) {
          const rec = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null;
          if (isMagpieUrl(typeof rec?.url === "string" ? rec.url : undefined)) {
            return { ok: false, reason: `读回校验失败：Claude .claude.json 残留活动 3425 条目 (${name})` };
          }
        }
      }
    }

    return { ok: true }; // 双维读回语义通过
  }

  async resolveEffectiveProbes(activePort: number): Promise<EffectiveProbeDescriptor[]> { // 按 Claude 磁盘双文件解析退场探测端点与真实凭据（修复 S12）
    const envMap = this.paths.getEnv(); // 读取注入环境
    const [settingsRes, mcpRes] = await Promise.all([
      readJsonObjectSafe(this.paths.claudeSettingsPath()),
      readJsonObjectSafe(this.paths.claudeJsonPath()),
    ]); // 并行读取 Claude 双配置文件
    const mcpPingBody = JSON.stringify({ jsonrpc: "2.0", id: "retire-probe", method: "ping" }); // MCP ping 载荷

    const settingsEnv = settingsRes.kind === "ok" && settingsRes.data.env && typeof settingsRes.data.env === "object"
      ? (settingsRes.data.env as Record<string, unknown>)
      : undefined; // 提取 settings.env
    const providerEndpointOk = settingsEnv?.ANTHROPIC_BASE_URL === `http://127.0.0.1:${activePort}`; // 校验端点端口一致
    const resolvedProvider = resolveTokenFromConfigValue(
      typeof settingsEnv?.ANTHROPIC_AUTH_TOKEN === "string" ? settingsEnv.ANTHROPIC_AUTH_TOKEN : undefined,
      envMap,
    ); // 解析真实生效 Token

    const servers = mcpRes.kind === "ok" && mcpRes.data.mcpServers && typeof mcpRes.data.mcpServers === "object"
      ? (mcpRes.data.mcpServers as Record<string, unknown>)
      : undefined; // 提取 mcpServers
    const pccMcp = servers?.pcc && typeof servers.pcc === "object" ? (servers.pcc as Record<string, unknown>) : undefined; // 提取 pcc 条目
    const mcpHeaders = pccMcp?.headers && typeof pccMcp.headers === "object" ? (pccMcp.headers as Record<string, unknown>) : undefined; // 提取请求头
    const mcpEndpointOk = pccMcp?.type === "http" && pccMcp?.url === `http://127.0.0.1:${activePort}/mcp/claude`; // 校验 MCP 端点
    const rawMcpAuth = typeof mcpHeaders?.Authorization === "string" ? mcpHeaders.Authorization : undefined; // 提取授权头
    const resolvedMcp = rawMcpAuth && /^Bearer\s+/i.test(rawMcpAuth) ? resolveTokenFromConfigValue(rawMcpAuth, envMap) : null; // 解析 MCP Token

    return [
      {
        dimension: "providers",
        endpointPath: "/v1/models",
        method: "GET",
        token: providerEndpointOk && resolvedProvider ? resolvedProvider.token : "",
        source: resolvedProvider?.source ?? "none",
        envVar: resolvedProvider?.envVar,
        reason: !providerEndpointOk ? "Claude settings.json 未指向当前活跃端口" : !resolvedProvider?.token ? "Claude providers 缺少有效 Token" : undefined,
      },
      {
        dimension: "mcp",
        endpointPath: "/mcp/claude",
        method: "POST",
        body: mcpPingBody,
        token: mcpEndpointOk && resolvedMcp ? resolvedMcp.token : "",
        source: resolvedMcp?.source ?? "none",
        envVar: resolvedMcp?.envVar,
        reason: !mcpEndpointOk ? "Claude .claude.json 未指向当前活跃端口" : !resolvedMcp?.token ? "Claude mcp 缺少有效 Token" : undefined,
      },
    ];
  }
}
