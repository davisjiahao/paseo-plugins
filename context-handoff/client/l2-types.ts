import type { PluginAttachmentItem } from "@getpaseo/plugin";
import type {
  PluginClientContext,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import type { ComponentType } from "react";

/** Paseo 0.19 provider_switch 时间线条目最小本地兼容类型（避免升级 @getpaseo/plugin）。 */
export interface ProviderSwitchContextSummaryLike {
  includedItems: number;
  truncated: boolean;
  charCount: number;
  budgetChars: number;
  omittedReasons?: string[];
}

export interface ProviderSwitchTimelineItemLike {
  type: "provider_switch";
  fromProvider: string;
  toProvider: string;
  fromModel?: string | null;
  toModel?: string | null;
  fromSessionId?: string | null;
  toSessionId?: string | null;
  context?: ProviderSwitchContextSummaryLike;
}

export interface ComposerAttachmentLike {
  readonly sourceId: string;
  readonly item: PluginAttachmentItem;
}

export interface ComposerLike {
  readonly context: "agent" | "draft" | "new-workspace";
  readonly prompt: string;
  readonly attachments: readonly ComposerAttachmentLike[];
  addAttachment(input: { sourceId: string; item: PluginAttachmentItem }): void;
  removeAttachment(input: { sourceId: string; itemId: string }): void;
  focus(options?: { selection?: { start: number; end: number } }): Promise<void>;
}

export interface PluginButtonRegistrationLike {
  update(patch: {
    title?: string;
    label?: string;
    visible?: boolean;
    disabled?: boolean;
    behavior?: { kind: "action"; onPress(): void | Promise<void> };
  }): void;
  remove(): void;
}

export interface AgentSnapshotMinimalLike {
  id: string;
  workspaceId?: string | null;
  archivedAt?: string | null;
  status?: string;
}

/** 兼容真实 Paseo FetchAgentsEntry ({ agent }) 与旧扁平测试替身 ({ id, workspaceId, archivedAt })。 */
export type AgentDirectoryEntryLike =
  | AgentSnapshotMinimalLike
  | {
      agent: AgentSnapshotMinimalLike;
      project?: unknown;
    };

export interface AgentDirectoryUpdateLike {
  kind: "upsert" | "remove";
  agentId?: string;
  agent?: AgentSnapshotMinimalLike;
}

export interface AgentSubscriptionOutboundMessageLike {
  type?: string;
  payload?: unknown;
}

export interface L2ClientContextLike {
  rpc?: <Input, Output>(contract: { name: string }, input: Input) => Promise<Output>;
  composers?: (selector: { agentId: string } | { focused: true }) => readonly ComposerLike[];
  addAttachmentSource?: PluginClientContext["addAttachmentSource"];
  addComposerPill?: (contribution: {
    id: string;
    workspaceId: string;
    agentId: string;
    button: {
      title: string;
      icon: string;
      label?: string;
      visible?: boolean;
      disabled?: boolean;
      behavior: { kind: "action"; onPress(): void | Promise<void> };
    };
  }) => PluginButtonRegistrationLike;
  addTimelineTransformer?: (contribution: {
    id: string;
    query: { itemType: string };
    transform(input: {
      item: ProviderSwitchTimelineItemLike;
      phase: "streaming" | "complete";
    }):
      | {
          items: Array<{
            type: "plugin";
            id?: string;
            kind: string;
            version: number;
            data: unknown;
          }>;
        }
      | undefined;
  }) => () => void;
  addTimelineRenderer?: PluginClientContext["addTimelineRenderer"];
  paseo?: {
    agents?: {
      list?: (options?: { subscribe?: Record<string, never> }) => Promise<{
        entries?: readonly AgentDirectoryEntryLike[];
        subscription?: {
          subscribe(observer: {
            snapshot?(data: { entries?: readonly AgentDirectoryEntryLike[] }): void;
            update?(message: AgentSubscriptionOutboundMessageLike): void;
          }): () => void;
          release?(): void | Promise<void>;
        };
      }>;
      subscribe?: (handler: (update: AgentDirectoryUpdateLike) => void) => () => void;
    };
  };
}

export type ProviderSwitchCardProps = PluginTimelineItemProps<unknown> & {
  client: L2ClientContextLike;
  onAttachmentSync?: (agentId: string, attached: boolean, snapshotBytes?: number) => void;
  onTruncatedSwitchSeen?: (agentId: string) => void;
  retryDelaysMs?: readonly number[];
};

export type ProviderSwitchCardComponent = ComponentType<ProviderSwitchCardProps>;
