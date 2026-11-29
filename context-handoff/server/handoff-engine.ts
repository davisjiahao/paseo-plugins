import type { PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { AgentTimelineItem, JsonValue } from "@getpaseo/protocol/agent-types";
import { parseProviderModel, type ContextHandoffSettings } from "../shared/settings";
import { HANDOFF_NOTICE_KIND, HANDOFF_NOTICE_VERSION, type HandoffNoticeData } from "../shared/timeline";
import {
  buildExtractedContext,
  buildHandoffPrompt,
  buildHandoffTitle,
  fetchTimelineWindow,
  type TimelinePageLike,
} from "./extractor";
import { HandoffStateStore } from "./state";

export interface AgentSnapshotLike {
  id: string;
  provider: string;
  model: string | null;
  cwd: string;
  workspaceId?: string | null;
  title: string | null;
  currentModeId: string | null;
  thinkingOptionId?: string | null;
  effectiveThinkingOptionId?: string | null;
  labels?: Readonly<Record<string, string>>;
  metadata?: Readonly<Record<string, JsonValue>>;
  lastUsage?: {
    contextWindowUsedTokens?: number | null;
    contextWindowMaxTokens?: number | null;
  } | null;
  archivedAt?: string | null;
  activeTurn?: unknown;
  background?: boolean;
  internal?: boolean;
}

export interface AgentCreateConfig {
  provider: string;
  modeId?: string;
  thinkingOptionId?: string;
}

export interface AgentCreateOptionsLike {
  idempotencyKey?: string;
  config: AgentCreateConfig;
  cwd?: string;
  parent?: string;
  title?: string | null;
  labels?: Record<string, string>;
  prompt?: string;
}

export interface AgentRefLike {
  readonly archivedAt: string | null;
  readonly activeTurn: unknown;
  readonly lastUsage: { contextWindowUsedTokens?: number | null } | null;
  current(): AgentSnapshotLike | null;
  refresh(): Promise<{ agent: AgentSnapshotLike } | null>;
  commands(): Promise<{ commands: ReadonlyArray<{ name: string; kind: string }> }>;
  timeline: {
    refetch(options?: {
      direction?: "tail" | "before" | "after";
      cursor?: { epoch: string; seq: number };
      limit?: number;
      projection?: "projected" | "canonical";
      wholeTurns?: boolean;
    }): Promise<TimelinePageLike>;
    append(item: {
      type: "plugin";
      id: string;
      kind: string;
      version: number;
      data: JsonValue;
    }): Promise<unknown>;
  };
  send(
    text: string,
    options?: {
      // 子 Agent 使用 queue 投递父会话时 @getpaseo/client 要求传发送方 ID；业务背景：插件代发接力通知；影响范围：仅约束 AgentRefLike.send 参数类型
      sourceAgentId?: string;
      messageId?: string;
      activeTurnBehavior?: "interrupt" | "steer" | "queue";
    },
  ): Promise<unknown>;
  archive(): Promise<unknown>;
}

export interface PaseoServerLike {
  agents: {
    ref(id: string): AgentRefLike;
    create(options: AgentCreateOptionsLike & { cwd: string }): Promise<{ id: string }>;
  };
  workspaces: {
    ref(id: string): {
      agents: {
        create(options: AgentCreateOptionsLike): Promise<{ id: string }>;
      };
    };
  };
  providers?: {
    listModels?(provider: string): Promise<{
      models?: ReadonlyArray<{
        id: string;
        thinkingOptions?: ReadonlyArray<{ id: string }>;
      }>;
    }>;
    listModes?(provider: string): Promise<{
      modes?: ReadonlyArray<{ id: string }>;
    }>;
  };
}

export interface TurnAfterEvent {
  // 兼容 hook payload 可选携带的 labels，支持 resolveSessionRole 统一读取 paseo.session-role；业务背景：消除 hook 与 snapshot 标签口径差异；影响范围：TurnAfterEvent。
  agent: Pick<PluginHookAgent, "id" | "workspaceId" | "parentAgentId" | "provider" | "cwd" | "title" | "background" | "metadata"> & {
    labels?: Readonly<Record<string, string>>;
  };
  turnId: string | null;
  outcome: PluginTurnOutcome;
}

export interface HandoffEngineDeps {
  store: HandoffStateStore;
  getSettings(): Promise<ContextHandoffSettings> | ContextHandoffSettings;
  now?: () => Date;
  logger?: Pick<Console, "info" | "warn" | "error">;
}

const COMPACT_COMMAND = "/compact";
const COMPACT_REENTRY_RE = /^\/compact(?:\s|$)/i;
const COMPACT_RESET_RATIO = 0.85;
const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";
const PARENT_SERVER_ID_LABEL = "paseo.parent-server-id";
// 定义主/子会话权威角色标签键名，与 session-dock 共用；业务背景：彻底消除无前缀子 Agent 自动接力与主控 Handoff 撞车；影响范围：resolveSessionRole 与新建接力 labels。
const SESSION_ROLE_LABEL = "paseo.session-role";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 识别内部辅助 Agent（如后台任务、Insight Runner 或 Handoff writer），避免对辅助会话套娃触发 Handoff。
 */
export function isIgnoredHelperAgent(
  hookAgent: TurnAfterEvent["agent"],
  snapshot?: AgentSnapshotLike | null,
): boolean {
  if (hookAgent.background || snapshot?.background || snapshot?.internal) return true;
  const title = (snapshot?.title ?? hookAgent.title ?? "").toLowerCase();
  if (title.includes("[handoff writer]")) return true;
  if (hookAgent.metadata?.["observatory.role"] === "insight") return true;
  if (snapshot?.labels?.["observatory.role"] === "insight") return true;
  if (snapshot?.metadata?.["observatory.role"] === "insight") return true;
  return false;
}

/**
 * 判定当前 Agent 是否为子 Agent，并返回合法的父 Agent ID。
 * 结合 hook payload 的 parentAgentId 与快照标签 paseo.parent-agent-id。
 */
export function resolveParentAgentId(
  hookAgent: Pick<TurnAfterEvent["agent"], "id" | "parentAgentId">,
  snapshot?: Pick<AgentSnapshotLike, "labels"> | null,
): string | null {
  const fromHook = typeof hookAgent.parentAgentId === "string" ? hookAgent.parentAgentId.trim() : "";
  const fromLabel =
    typeof snapshot?.labels?.[PARENT_AGENT_ID_LABEL] === "string"
      ? snapshot.labels[PARENT_AGENT_ID_LABEL].trim()
      : "";
  const resolved = fromHook || fromLabel;
  if (!resolved || resolved === hookAgent.id) return null;
  return resolved;
}

/**
 * 判定当前会话角色（"main" 或 "subagent"）。
 * 优先尊重显式标签 paseo.session-role（忽略大小写与前后空白），未标注时再回退 parentId 判定。
 */
export function resolveSessionRole(
  hookAgent: Pick<TurnAfterEvent["agent"], "labels">,
  snapshot?: Pick<AgentSnapshotLike, "labels"> | null,
  parentId?: string | null,
): "main" | "subagent" {
  // 优先读取刷新后快照的 paseo.session-role 标签，缺失时回退 hookAgent 标签并规范化空白与大小写；影响范围：权威角色判定。
  const snapRole = snapshot?.labels?.[SESSION_ROLE_LABEL]?.trim().toLowerCase();
  // 提取 hook 负载中的可选角色标签作为兜底来源；影响范围：权威角色判定。
  const hookRole = hookAgent.labels?.[SESSION_ROLE_LABEL]?.trim().toLowerCase();
  // 合并两端角色标签（snapshot 优先）；影响范围：角色分支判断。
  const rawRole = snapRole || hookRole || "";
  // 显式标注为 main 时强制判为主控，避免带 parentAgentId 的主控交接被误降级为子 Agent；影响范围：主控 300K 阈值与归档策略。
  if (rawRole === "main") return "main";
  // 显式标注为 subagent 时强制判为子 Agent；影响范围：子 Agent 250K 阈值与接力标记。
  if (rawRole === "subagent") return "subagent";
  // 未携带有效角色标签时回退既有 parentId 判定；影响范围：默认创建路径。
  return parentId ? "subagent" : "main";
}

function isCompactionTurn(
  entries: ReadonlyArray<{ turnId?: string; item: AgentTimelineItem }>,
  turnId: string,
): boolean {
  return entries.some(
    ({ turnId: rowTurnId, item }) =>
      rowTurnId === turnId &&
      (item.type === "compaction" ||
        (item.type === "user_message" &&
          typeof item.text === "string" &&
          COMPACT_REENTRY_RE.test(item.text.trimStart()))),
  );
}

function copyCarriedLabels(
  sourceLabels: Readonly<Record<string, string>> | undefined,
  options: { includeParent: boolean },
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceLabels ?? {})) {
    if (key === "context-handoff.from-agent") continue;
    if (!options.includeParent && (key === PARENT_AGENT_ID_LABEL || key === PARENT_SERVER_ID_LABEL)) {
      continue;
    }
    result[key] = value;
  }
  return result;
}

/**
 * 解析新会话的目标 provider/model、modeId 与 thinkingOptionId。
 * 切换 provider 时校验目标 provider 对 modeId 与 thinkingOptionId 的支持情况，避免不兼容参数导致创建失败。
 */
async function resolveTargetConfig(
  paseo: PaseoServerLike,
  snapshot: AgentSnapshotLike,
  configured: {
    providerModel: string;
    modeId: string;
    thinkingOptionId: string;
  },
  logger: Pick<Console, "info" | "warn" | "error">,
): Promise<{ config: AgentCreateConfig; resolvedProviderModel: string }> {
  const parsed = parseProviderModel(configured.providerModel);
  const targetProvider = parsed.provider || snapshot.provider;
  const targetModel = parsed.provider ? parsed.model : snapshot.model;
  const resolvedProviderModel = targetModel ? `${targetProvider}/${targetModel}` : targetProvider;

  const switchedProvider = targetProvider !== snapshot.provider;
  const switchedModel = switchedProvider || (targetModel !== null && targetModel !== snapshot.model);

  let modeId: string | undefined = configured.modeId.trim() || undefined;
  if (!modeId && snapshot.currentModeId) {
    if (!switchedProvider) {
      modeId = snapshot.currentModeId;
    } else if (paseo.providers?.listModes) {
      try {
        const listedModes = await paseo.providers.listModes(targetProvider);
        const supported = (listedModes.modes ?? []).some((mode) => mode.id === snapshot.currentModeId);
        if (supported) modeId = snapshot.currentModeId;
      } catch (error) {
        logger.warn("[context-handoff] 查询目标 provider mode 列表失败，将使用默认模式:", errorText(error));
      }
    }
  }

  let thinkingOptionId: string | undefined = configured.thinkingOptionId.trim() || undefined;
  const sourceThinking = snapshot.effectiveThinkingOptionId ?? snapshot.thinkingOptionId ?? undefined;
  if (!thinkingOptionId && sourceThinking) {
    if (!switchedModel) {
      thinkingOptionId = sourceThinking;
    } else if (targetModel && paseo.providers?.listModels) {
      try {
        const listedModels = await paseo.providers.listModels(targetProvider);
        const matchedModel = (listedModels.models ?? []).find((item) => item.id === targetModel);
        const supported = (matchedModel?.thinkingOptions ?? []).some((opt) => opt.id === sourceThinking);
        if (supported) thinkingOptionId = sourceThinking;
      } catch (error) {
        logger.warn("[context-handoff] 查询目标模型 thinkingOptionId 失败，将使用默认强度:", errorText(error));
      }
    }
  }

  return {
    resolvedProviderModel,
    config: {
      provider: resolvedProviderModel,
      ...(modeId ? { modeId } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
    },
  };
}

/**
 * 创建新 Agent；当带 thinkingOptionId 创建失败时，移除 thinkingOptionId 自动重试一次。
 */
async function createAgentWithThinkingFallback(
  paseo: PaseoServerLike,
  workspaceId: string | null,
  cwd: string,
  options: AgentCreateOptionsLike,
  logger: Pick<Console, "info" | "warn" | "error">,
): Promise<{ id: string }> {
  const invokeCreate = async (createOpts: AgentCreateOptionsLike) => {
    if (workspaceId) {
      return paseo.workspaces.ref(workspaceId).agents.create(createOpts);
    }
    return paseo.agents.create({ ...createOpts, cwd });
  };

  try {
    return await invokeCreate(options);
  } catch (firstError) {
    if (!options.config.thinkingOptionId) throw firstError;
    logger.warn(
      `[context-handoff] 创建 Agent 失败 (${errorText(firstError)})，尝试移除 thinkingOptionId (${options.config.thinkingOptionId}) 重试`,
    );
    const { thinkingOptionId: _dropped, ...restConfig } = options.config;
    const retryOptions: AgentCreateOptionsLike = {
      ...options,
      idempotencyKey: options.idempotencyKey ? `${options.idempotencyKey}-no-thinking` : undefined,
      config: restConfig,
    };
    return invokeCreate(retryOptions);
  }
}

/**
 * 尝试发送 /compact 作为上下文压缩兜底（仅当会话未归档、支持 compact 命令且本轮尚未压缩过）。
 */
async function maybeTriggerCompactFallback(
  paseo: PaseoServerLike,
  session: AgentRefLike,
  agentId: string,
  turnId: string,
  usedTokens: number,
  compactThreshold: number,
  deps: HandoffEngineDeps,
  now: Date,
  logger: Pick<Console, "info" | "warn" | "error">,
): Promise<boolean> {
  if (usedTokens < compactThreshold) return false;

  const latestState = await deps.store.getAgentState(agentId);
  if (latestState.lastCompactedTurnId === turnId) return false;

  const { commands } = await session.commands();
  const supportsCompact = commands.some(({ name, kind }) => name === "compact" && kind === "command");
  if (!supportsCompact) {
    logger.info(`[context-handoff] Agent ${agentId} 不支持 /compact 命令，跳过压缩兜底`);
    return false;
  }

  // 发送前再次核对 session 尚未归档且无新的 activeTurn
  await session.refresh();
  const freshSnap = session.current();
  if (freshSnap?.archivedAt || freshSnap?.activeTurn || session.archivedAt || session.activeTurn) {
    return false;
  }

  await session.send(COMPACT_COMMAND, {
    activeTurnBehavior: "steer",
    messageId: `context-handoff-compact:${turnId}`,
  });

  await deps.store.updateAgentState(agentId, (prev) => ({
    ...prev,
    lastCompactedTurnId: turnId,
    lastCompactedAt: now.toISOString(),
  }));

  logger.info(`[context-handoff] 已向 ${agentId} 发送 /compact 兜底 (${usedTokens} >= ${compactThreshold})`);
  return true;
}

/**
 * 处理 `agent.turn.after` 事件：
 * 1) 过滤无效回合、辅助 Agent 与 /compact 回合；
 * 2) 区分主/子 Agent 并按阈值执行幂等 Handoff（脱敏落盘、创建接力会话、通知父会话或追加时间线）；
 * 3) 对未归档且达到压缩阈值的会话触发 /compact 兜底。
 */
export async function handleAgentTurnAfter(
  deps: HandoffEngineDeps,
  event: TurnAfterEvent,
  paseo: PaseoServerLike,
): Promise<void> {
  const logger = deps.logger ?? console;
  const now = deps.now ? deps.now() : new Date();
  const { agent, outcome, turnId } = event;

  if (outcome.kind !== "completed" || !turnId) return;
  if (isIgnoredHelperAgent(agent)) return;

  const settings = await deps.getSettings();
  if (!settings.enabled) return;

  await deps.store.withAgentLock(agent.id, async () => {
    // 锁内重读最新配置，确保设置页刚修改的开关与阈值立即生效
    const currentSettings = await deps.getSettings();
    if (!currentSettings.enabled) return;

    const session = paseo.agents.ref(agent.id);
    const refreshed = await session.refresh();
    const snapshot = refreshed?.agent ?? session.current();
    if (!snapshot) return;
    if (isIgnoredHelperAgent(agent, snapshot)) return;
    if (snapshot.archivedAt || snapshot.activeTurn || session.archivedAt || session.activeTurn) return;

    const tailPage = await session.timeline.refetch({
      direction: "tail",
      limit: 1,
      wholeTurns: true,
    });
    if (tailPage.entries.at(-1)?.turnId !== turnId) return;
    if (session.archivedAt || session.activeTurn) return;

    const usedTokens = snapshot.lastUsage?.contextWindowUsedTokens ?? session.lastUsage?.contextWindowUsedTokens ?? 0;
    const parentId = resolveParentAgentId(agent, snapshot);
    // 优先根据 paseo.session-role 判定角色并回退 parentId；业务背景：消除带 parentAgentId 主控交接走 250K 子 Agent 阈值隐患；影响范围：阈值、归档与创建参数。
    const role = resolveSessionRole(agent, snapshot, parentId);

    const handoffThreshold =
      role === "subagent" ? currentSettings.subHandoffTokens : currentSettings.mainHandoffTokens;
    const compactThreshold =
      role === "subagent" ? currentSettings.subCompactTokens : currentSettings.mainCompactTokens;
    const archiveOld =
      role === "subagent"
        ? currentSettings.archiveOldSubagentOnHandoff
        : currentSettings.archiveOldMainOnHandoff;

    const wasCompaction = isCompactionTurn(tailPage.entries, turnId);
    let agentState = await deps.store.getAgentState(agent.id);

    // 只有经过 /compact（或上下文确实回落至 handoffThreshold * 0.85 以下）时才解除已 Handoff 标记
    const resetThreshold = Math.floor(handoffThreshold * COMPACT_RESET_RATIO);
    if (agentState.handoffDone) {
      const droppedEnough =
        (wasCompaction && usedTokens < resetThreshold) ||
        (!wasCompaction && usedTokens > 0 && usedTokens < resetThreshold);
      if (droppedEnough) {
        agentState = await deps.store.updateAgentState(agent.id, (prev) => ({
          ...prev,
          handoffDone: false,
        }));
        logger.info(
          `[context-handoff] ${agent.id} 上下文回落至 ${usedTokens} (< ${resetThreshold})，已重置 Handoff 幂等状态`,
        );
      }
    }

    // 防止在 /compact 回合自身再次触发 Handoff 或循环压缩
    if (wasCompaction) return;

    let archivedOldNow = false;

    // 一、达到 Handoff 阈值且当前周期未触发过 Handoff：执行上下文提取、脱敏落盘并创建接力会话
    if (usedTokens >= handoffThreshold && !agentState.handoffDone) {
      try {
        const workspaceId = snapshot.workspaceId ?? agent.workspaceId ?? null;
        const cwd = snapshot.cwd || agent.cwd;
        const { entries, headEntries } = await fetchTimelineWindow(session.timeline);

        const extractionInput = {
          agentId: agent.id,
          role,
          // 仅子 Agent 在摘要与 Prompt 中保留 parentAgentId，主控交接即便带历史 parentId 也不透传；影响范围：extractor 模板输出。
          parentAgentId: role === "subagent" ? parentId : null,
          provider: snapshot.provider || agent.provider,
          model: snapshot.model ?? null,
          workspaceId,
          cwd,
          title: snapshot.title ?? agent.title ?? null,
          usedTokens,
          now,
        };

        const extracted = buildExtractedContext(extractionInput, entries, headEntries);
        const handoffFilePath = await deps.store.writeHandoffTranscript(
          agent.id,
          extracted.transcriptMarkdown,
          now,
        );
        const handoffPrompt = buildHandoffPrompt(extractionInput, extracted, handoffFilePath);
        // 传入当前会话 role，确保主控旧标题行首历史角色标签（如 [cr]）被剥离而不透传给新主控；影响范围：Handoff 新会话标题
        const newTitle = buildHandoffTitle(extractionInput.title, extracted.rolePrefix, agent.id, role);

        const configuredTarget =
          role === "subagent"
            ? {
                providerModel: currentSettings.subHandoffProviderModel,
                modeId: currentSettings.subHandoffModeId,
                thinkingOptionId: currentSettings.subHandoffThinkingOptionId,
              }
            : {
                providerModel: currentSettings.mainHandoffProviderModel,
                modeId: currentSettings.mainHandoffModeId,
                thinkingOptionId: currentSettings.mainHandoffThinkingOptionId,
              };

        const { config, resolvedProviderModel } = await resolveTargetConfig(
          paseo,
          snapshot,
          configuredTarget,
          logger,
        );

        const labels = copyCarriedLabels(snapshot.labels, { includeParent: role === "subagent" });
        labels["context-handoff.from-agent"] = agent.id;
        // 写入权威角色标签 paseo.session-role（"main" 或 "subagent"），让 session-dock 与护栏共享同一信号；业务背景：防止无前缀子 Agent 自动接力被误判为主控；影响范围：新接力会话 labels。
        labels[SESSION_ROLE_LABEL] = role;
        if (role === "subagent" && parentId) {
          // 同时写入 paseo.parent-agent-id 标签与 parent 参数，保证 Paseo 与 Atrium 均能正确嵌套展示
          labels[PARENT_AGENT_ID_LABEL] = parentId;
        }

        const created = await createAgentWithThinkingFallback(
          paseo,
          workspaceId,
          cwd,
          {
            idempotencyKey: `context-handoff-${agent.id}-${turnId}`,
            config,
            title: newTitle,
            labels,
            prompt: handoffPrompt,
            ...(role === "subagent" && parentId ? { parent: parentId } : {}),
          },
          logger,
        );

        await deps.store.updateAgentState(agent.id, (prev) => ({
          ...prev,
          handoffDone: true,
          handoffAt: now.toISOString(),
          handoffTargetAgentId: created.id,
          handoffTokens: usedTokens,
          handoffFilePath,
        }));

        if (role === "main") {
          const noticeData: HandoffNoticeData = {
            sourceAgentId: agent.id,
            targetAgentId: created.id,
            targetProviderModel: resolvedProviderModel,
            usedTokens,
            handoffFilePath,
            archivedOld: archiveOld,
            createdAt: now.toISOString(),
          };
          await session.timeline
            .append({
              type: "plugin",
              id: `context-handoff-${agent.id}-${turnId}`,
              kind: HANDOFF_NOTICE_KIND,
              version: HANDOFF_NOTICE_VERSION,
              data: noticeData,
            })
            .catch((err) => {
              logger.warn(`[context-handoff] 追加旧主会话时间线通知失败:`, errorText(err));
            });
        } else if (parentId) {
          // 子 Agent 自动 Handoff 后通知未归档的父 Agent，指引其跟进新接力子 Agent ID
          try {
            const parentSession = paseo.agents.ref(parentId);
            const parentSnap = await parentSession.refresh();
            if (parentSnap?.agent && !parentSnap.agent.archivedAt) {
              const roleTag = extracted.rolePrefix ? `${extracted.rolePrefix} ` : "";
              const parentNotice = [
                `[Context Handoff 通知] 子 Agent \`${agent.id}\`${roleTag ? ` (${roleTag.trim()})` : ""} 上下文用量已达 ${usedTokens.toLocaleString("en-US")} tokens，已自动 Handoff 至接力子 Agent \`${created.id}\`。`,
                `- 目标模型: \`${resolvedProviderModel}\``,
                `- 交接记录文件: \`${handoffFilePath}\``,
                `请后续通过 \`${created.id}\` 跟进该子任务进度与结果。`,
              ].join("\n");
              await parentSession.send(parentNotice, {
                // 传入触发 Handoff 的子 Agent ID，满足 @getpaseo/client 对 queue 投递的来源校验；业务背景：修复子 Agent 通知父 Agent 100% 报错；影响范围：仅子 Agent 接力通知父会话
                sourceAgentId: agent.id,
                messageId: `context-handoff-notify:${agent.id}:${turnId}`,
                activeTurnBehavior: "queue",
              });
            }
          } catch (err) {
            logger.warn(`[context-handoff] 通知父 Agent ${parentId} 失败:`, errorText(err));
          }
        }

        if (archiveOld) {
          try {
            await session.archive();
            archivedOldNow = true;
          } catch (err) {
            logger.warn(`[context-handoff] 归档旧会话 ${agent.id} 失败:`, errorText(err));
          }
        }

        logger.info(
          `[context-handoff] ${role} ${agent.id} (${usedTokens} tokens) 已完成 Handoff -> ${created.id} (${resolvedProviderModel})`,
        );
      } catch (err) {
        // Handoff 失败不阻断后续 /compact 兜底逻辑
        logger.error(`[context-handoff] ${role} ${agent.id} Handoff 执行失败，将继续检查 /compact 兜底:`, errorText(err));
      }
    }

    // 二、若旧会话未归档且达到压缩阈值，则尝试发送 /compact 作为压缩兜底
    if (!archivedOldNow) {
      try {
        await maybeTriggerCompactFallback(
          paseo,
          session,
          agent.id,
          turnId,
          usedTokens,
          compactThreshold,
          deps,
          now,
          logger,
        );
      } catch (err) {
        logger.error(`[context-handoff] 发送 /compact 兜底失败 (${agent.id}):`, errorText(err));
      }
    }
  });
}
