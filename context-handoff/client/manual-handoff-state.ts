import type { HandoffSessionSummary } from "../shared/rpc";

export interface ManualSourceSelectionResult {
  sourceAgentId: string;
  missingSourceError: string | null;
}

/**
 * 根据列表返回结果解析手动 Handoff 源会话选择与缺失错误态：
 * - 若入口或当前显式指定了 sourceAgentId，但该会话不在可用列表中（已归档/不存在），严格保留该 ID 并返回明确错误，严禁静默切到其他会话；
 * - 仅在未指定源会话时，按工作区首会话 -> 列表首会话自动回落。
 */
export function resolveManualSourceSelection(params: {
  sessions: readonly HandoffSessionSummary[];
  currentSourceAgentId: string;
  initialSourceAgentId: string;
  initialWorkspaceId: string;
}): ManualSourceSelectionResult {
  const { sessions, currentSourceAgentId, initialSourceAgentId, initialWorkspaceId } = params;
  const explicitId = currentSourceAgentId.trim() || initialSourceAgentId.trim();

  if (explicitId) {
    if (sessions.some((s) => s.id === explicitId)) {
      return { sourceAgentId: explicitId, missingSourceError: null };
    }
    return {
      sourceAgentId: explicitId,
      missingSourceError: `指定的源会话 ${explicitId} 不存在或已归档，请刷新或手动选择其他有效源会话。`,
    };
  }

  if (initialWorkspaceId.trim()) {
    const wsMatch = sessions.find((s) => s.workspaceId === initialWorkspaceId);
    if (wsMatch) {
      return { sourceAgentId: wsMatch.id, missingSourceError: null };
    }
  }

  return {
    sourceAgentId: sessions[0]?.id ?? "",
    missingSourceError: null,
  };
}

export interface ManualSourceSelectionState {
  sourceAgentId: string;
  upToSeq: number | undefined;
  expectedTailSeq: number | undefined;
  expectedProvider: string | undefined;
}

/**
 * 用户手动切换源会话时，立即清空旧会话绑定的 upToSeq、expectedTailSeq 与 expectedProvider，
 * 防止跨会话误用旧节点序号或旧 Provider 约束。
 */
export function applyManualSourceChange(
  prev: ManualSourceSelectionState,
  nextSourceAgentId: string,
): ManualSourceSelectionState {
  const trimmed = nextSourceAgentId.trim();
  if (trimmed === prev.sourceAgentId) {
    return prev;
  }
  return {
    sourceAgentId: trimmed,
    upToSeq: undefined,
    expectedTailSeq: undefined,
    expectedProvider: undefined,
  };
}
