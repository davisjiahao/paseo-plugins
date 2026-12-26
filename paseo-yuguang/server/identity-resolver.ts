import {
  PERSONAL_ASSISTANT_OWNER,
  buildHandlerKey,
  type AssistantBinding,
  type HostAgentSummary,
  type HostWorkspaceSummary,
  type ResolvedAssistantIdentity,
} from "../shared/identity.ts";
import { PASEO_LABELS, PASEO_METADATA_KEYS } from "../shared/labels.ts";
import { resolveDirectParentAgentId } from "../shared/resolve-parent-agent-id.ts";
import type { EngineRegistry } from "./engine-registry.ts";

export interface ResolveIdentityInput {
  readonly currentHostId: string | null;
  readonly userScope?: string;
  readonly authGeneration: number;
  readonly activeEngineId?: string;
  readonly explicitBinding?: AssistantBinding | null;
  readonly allowAutoProtocolPrimary?: boolean;
  readonly agents: readonly HostAgentSummary[];
  readonly workspaces?: readonly HostWorkspaceSummary[];
  readonly engineRegistry: EngineRegistry;
  readonly nowIso?: string;
}

const EXCLUDED_ISSUE_META_KEYS = [
  PASEO_METADATA_KEYS.EXTERNAL_ISSUE_ID,
  PASEO_METADATA_KEYS.EXTERNAL_ISSUE_IDENTIFIER,
  "paseo.issueId",
  "paseo.issueIdentifier",
  "externalIssueId",
  "externalIssueIdentifier",
] as const;

const BOT_META_KEYS = ["botId", PASEO_METADATA_KEYS.BOT_ID, "paseoBotsId"] as const;

function hasExternalIssueMetadata(
  record: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (!record) return false;
  for (const [key, val] of Object.entries(record)) {
    if (!val) continue;
    if (
      EXCLUDED_ISSUE_META_KEYS.includes(key as (typeof EXCLUDED_ISSUE_META_KEYS)[number]) ||
      /(?:^|[._])issue(?:id|identifier)$/i.test(key) ||
      /(?:IssueId|IssueIdentifier)$/.test(key)
    ) {
      return true;
    }
  }
  return false;
}

function hasNonEmptyString(
  record: Readonly<Record<string, unknown>> | undefined,
  key: string,
): boolean {
  const val = record?.[key];
  return typeof val === "string" && val.trim().length > 0;
}

function isBotOwned(
  agent: HostAgentSummary,
  workspace: HostWorkspaceSummary | undefined,
): boolean {
  if (agent.labels?.["paseo.bot-id"]?.trim()) return true;
  for (const key of BOT_META_KEYS) {
    if (hasNonEmptyString(agent.metadata, key)) return true;
    if (hasNonEmptyString(workspace?.metadata, key)) return true;
  }
  const agentDaily = agent.metadata?.["paseo.dailyCategory"];
  if (typeof agentDaily === "string" && agentDaily.trim().toLowerCase() === "bot") {
    return true;
  }
  const wsDaily = workspace?.metadata?.["paseo.dailyCategory"];
  if (typeof wsDaily === "string" && wsDaily.trim().toLowerCase() === "bot") {
    return true;
  }
  const paths = [agent.cwd, workspace?.workspaceDirectory, workspace?.directory, workspace?.projectRootPath];
  for (const raw of paths) {
    if (typeof raw === "string" && /(^|[\\/])paseo-bots([\\/]|$)/i.test(raw)) {
      return true;
    }
  }
  return false;
}

function isProjectOrRdSession(
  agent: HostAgentSummary,
  workspace: HostWorkspaceSummary | undefined,
): boolean {
  const roleLabel = agent.labels?.[PASEO_LABELS.SESSION_ROLE]?.trim().toLowerCase();
  if (roleLabel === "main") return true;
  if (agent.metadata?.[PASEO_METADATA_KEYS.TASK_TRACK] === "rd") return true;
  if (workspace?.metadata?.[PASEO_METADATA_KEYS.TASK_TRACK] === "rd") return true;
  if (hasExternalIssueMetadata(agent.metadata) || hasExternalIssueMetadata(workspace?.metadata)) {
    return true;
  }
  return false;
}

function hasParentReference(agent: HostAgentSummary): boolean {
  return resolveDirectParentAgentId(agent) !== null;
}

/**
 * 检查会话是否携带显式且归属明确为个人助理的主会话协议信号。
 * 修复 F03：必须同时验证归属为 personal-assistant，明确拒绝无主或外部所有者的 primary/persistentPrimary 信号。
 */
export function isExplicitPrimaryAssistantSignal(agent: HostAgentSummary): boolean {
  const ownerMetaRaw = agent.metadata?.["paseo.assistantOwner"];
  const ownerMeta = typeof ownerMetaRaw === "string" ? ownerMetaRaw.trim().toLowerCase() : null;
  const ownerLabel = agent.labels?.["paseo.assistant-owner"]?.trim().toLowerCase() ?? null;

  // 若两处均有值但互相冲突，直接拒绝
  if (ownerMeta && ownerLabel && ownerMeta !== ownerLabel) {
    return false;
  }
  const effectiveOwner = ownerMeta ?? ownerLabel;
  if (effectiveOwner !== PERSONAL_ASSISTANT_OWNER) {
    return false;
  }

  const roleLabel = agent.labels?.["paseo.assistant-role"]?.trim().toLowerCase();
  if (roleLabel === "primary") return true;
  const roleMeta = agent.metadata?.["paseo.assistantRole"];
  if (typeof roleMeta === "string" && roleMeta.trim().toLowerCase() === "primary") {
    return true;
  }
  if (agent.metadata?.["paseo.persistentPrimary"] === true) {
    return true;
  }
  return false;
}

/**
 * 判断候选会话是否满足个人助理准入条件：
 * - 非后台、非已关闭、非已归档、非子会话
 * - 非项目主控 Lead / 非研发轨道 / 非工单会话 / 非 Bot 归属
 * - 匹配指定或已注册引擎适配器
 */
export function isEligibleAssistantAgent(
  agent: HostAgentSummary,
  workspace: HostWorkspaceSummary | undefined,
  engineRegistry: EngineRegistry,
  requiredEngineId?: string,
): boolean {
  if (agent.background === true) return false;
  if (agent.status === "closed") return false;
  if (agent.archivedAt || agent.metadata?.archived === true) return false;
  if (hasParentReference(agent)) return false;
  if (isProjectOrRdSession(agent, workspace)) return false;
  if (isBotOwned(agent, workspace)) return false;

  if (requiredEngineId) {
    const engine = engineRegistry.get(requiredEngineId);
    if (!engine) return false;
    return engine.matchesProvider(agent.provider);
  }
  return engineRegistry.resolveByProvider(agent.provider) !== null;
}

/**
 * 从显式绑定或真实宿主协议上下文解析当前个人助理唯一身份与一致作用域。
 * 严格 fail-closed：无绑定不猜、多主会话报歧义、失效/跨宿主绑定不静默回退。
 */
export function resolveAssistantIdentity(
  input: ResolveIdentityInput,
): ResolvedAssistantIdentity {
  const hostId = input.currentHostId?.trim() || null;
  const userScope = input.userScope?.trim() || "default";
  if (!hostId) {
    return {
      status: "unbound",
      bindingSource: "none",
      scope: null,
      binding: null,
      engine: null,
      reason: "缺少明确的宿主标识（hostId），拒绝盲猜当前个人助理。",
      candidateAgentIds: [],
    };
  }

  const workspaceById = new Map<string, HostWorkspaceSummary>();
  for (const ws of input.workspaces ?? []) {
    if (ws.hostId === hostId) {
      workspaceById.set(ws.id, ws);
    }
  }

  const sameHostAgents = input.agents.filter((a) => a.hostId === hostId);

  // 1. 显式绑定优先：严格校验宿主、用户域、会话存活与引擎兼容性，失败直接报状态绝不盲猜替换
  if (input.explicitBinding) {
    const binding = input.explicitBinding;
    if (binding.hostId !== hostId) {
      return {
        status: "host_mismatch",
        bindingSource: "none",
        scope: null,
        binding: null,
        engine: null,
        reason: `当前宿主（${hostId}）与已绑定宿主（${binding.hostId}）不一致，已拒绝沿用旧上下文。`,
        candidateAgentIds: [],
      };
    }
    if (binding.userScope !== userScope) {
      return {
        status: "invalid_binding",
        bindingSource: "none",
        scope: null,
        binding: null,
        engine: null,
        reason: `当前用户域（${userScope}）与绑定用户域（${binding.userScope}）不一致。`,
        candidateAgentIds: [],
      };
    }

    const expectedEngineId = input.activeEngineId?.trim() || binding.engineId;
    const engineAdapter = input.engineRegistry.get(expectedEngineId);
    if (!engineAdapter) {
      return {
        status: "invalid_binding",
        bindingSource: "none",
        scope: null,
        binding: null,
        engine: null,
        reason: `已绑定引擎（${expectedEngineId}）未注册或不可用。`,
        candidateAgentIds: [],
      };
    }

    const matched = sameHostAgents.find((a) => a.id === binding.assistantId);
    if (!matched) {
      return {
        status: "invalid_binding",
        bindingSource: "none",
        scope: null,
        binding: null,
        engine: null,
        reason: `已绑定个人助理会话（${binding.assistantId}）在当前宿主不存在或已关闭。`,
        candidateAgentIds: [],
      };
    }

    const ws = matched.workspaceId ? workspaceById.get(matched.workspaceId) : undefined;
    if (!isEligibleAssistantAgent(matched, ws, input.engineRegistry, expectedEngineId)) {
      return {
        status: "invalid_binding",
        bindingSource: "none",
        scope: null,
        binding: null,
        engine: null,
        reason: `已绑定会话（${binding.assistantId}）不符合个人助理准入边界或与引擎（${expectedEngineId}）不匹配。`,
        candidateAgentIds: [],
      };
    }

    const resolvedBinding: AssistantBinding = {
      ...binding,
      workspaceId: matched.workspaceId ?? binding.workspaceId ?? null,
      engineId: engineAdapter.descriptor.engineId,
      provider: matched.provider,
      handlerKey: buildHandlerKey({
        engineId: engineAdapter.descriptor.engineId,
        provider: matched.provider,
      }),
    };

    return {
      status: "bound",
      bindingSource: "explicit_binding",
      scope: {
        hostId,
        userScope,
        assistantId: matched.id,
        engineId: engineAdapter.descriptor.engineId,
        authGeneration: input.authGeneration,
      },
      binding: resolvedBinding,
      engine: engineAdapter.descriptor,
      reason: "已按显式绑定与真实宿主会话上下文确认当前个人助理。",
      candidateAgentIds: [matched.id],
    };
  }

  // 2. 无显式绑定时：仅接受带有个人助理专属 primary 协议信号的唯一活跃会话，绝不猜普通会话
  const targetEngineId =
    input.activeEngineId?.trim() || input.engineRegistry.getDefault().descriptor.engineId;
  const targetEngine = input.engineRegistry.get(targetEngineId);
  if (!targetEngine) {
    return {
      status: "unbound",
      bindingSource: "none",
      scope: null,
      binding: null,
      engine: null,
      reason: `目标引擎（${targetEngineId}）未注册，无法自动识别主助理会话。`,
      candidateAgentIds: [],
    };
  }

  const primaryCandidates = sameHostAgents
    .filter((agent) => {
      const ws = agent.workspaceId ? workspaceById.get(agent.workspaceId) : undefined;
      return (
        isEligibleAssistantAgent(agent, ws, input.engineRegistry, targetEngineId) &&
        isExplicitPrimaryAssistantSignal(agent)
      );
    })
    .sort((a, b) => a.id.localeCompare(b.id));

  if (primaryCandidates.length === 0) {
    return {
      status: "unbound",
      bindingSource: "none",
      scope: null,
      binding: null,
      engine: null,
      reason: "当前宿主未显式绑定个人助理，且无携带专属主会话协议信号的合规会话（绝不盲猜）。",
      candidateAgentIds: [],
    };
  }

  if (primaryCandidates.length > 1) {
    return {
      status: "ambiguous",
      bindingSource: "none",
      scope: null,
      binding: null,
      engine: null,
      reason: "检测到多个携带主会话协议信号的候选会话，需显式绑定唯一个人助理。",
      candidateAgentIds: primaryCandidates.map((a) => a.id),
    };
  }

  if (input.allowAutoProtocolPrimary === false) {
    return {
      status: "unbound",
      bindingSource: "none",
      scope: null,
      binding: null,
      engine: null,
      reason: "重启后需显式重新确认授权（调用绑定或通过宿主设置更新授权），禁止自动恢复读取权限。",
      candidateAgentIds: primaryCandidates.map((a) => a.id),
    };
  }

  const sole = primaryCandidates[0]!;
  const nowIso = input.nowIso ?? new Date().toISOString();
  const binding: AssistantBinding = {
    hostId,
    userScope,
    assistantId: sole.id,
    workspaceId: sole.workspaceId ?? null,
    engineId: targetEngine.descriptor.engineId,
    provider: sole.provider,
    handlerKey: buildHandlerKey({
      engineId: targetEngine.descriptor.engineId,
      provider: sole.provider,
    }),
    boundAt: nowIso,
  };

  return {
    status: "bound",
    bindingSource: "protocol_primary",
    scope: {
      hostId,
      userScope,
      assistantId: sole.id,
      engineId: targetEngine.descriptor.engineId,
      authGeneration: input.authGeneration,
    },
    binding,
    engine: targetEngine.descriptor,
    reason: "已按唯一显式个人助理主会话协议信号收敛身份。",
    candidateAgentIds: [sole.id],
  };
}
