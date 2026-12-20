import type { ManagedTargetId, PreviewFileDiff, TakeoverDimension, TargetInspection } from "../../../shared/types"; // 改动原因：引入 PreviewFileDiff 供 Hooks 保存前预览返回结构化差异（T02b-2）；影响范围：server/modules/hooks/types.ts

// 改动原因：定义 M4 Hooks 与 Magpie 退场模块内部及导出共享契约类型（CONTRACT-PCC-pcc-009）；业务背景：解耦分类器、CLI 混存读写、Paseo 生命周期探针与退场自检；影响范围：server/modules/hooks/

export type CliHookTargetId = "agy" | "codex" | "claude" | "pi" | "opencode"; // 5 个支持本地 CLI Hooks 的客户端标识

export type DetailedHookOwner = "user" | "personal-core" | "herdr" | "external-unknown" | "paseo"; // HookOwnershipClassifier 细粒度 5 类归属

export type RpcHookOwner = "user" | "herdr" | "external-unknown"; // 与 shared/rpc.ts hooksListRpc Zod 契约严格对齐的 3 类归属

export interface HookClassificationResult { // HookOwnershipClassifier 单条或单组归属判定结果
  detailedOwner: DetailedHookOwner; // 细粒度 5 类归属（user / personal-core / herdr / external-unknown / paseo）
  rpcOwner: RpcHookOwner; // 映射到 RPC 层的归属值（user / herdr / external-unknown）
  locked: boolean; // 是否必须启用 UI + RPC 双层硬只读锁
  reason?: string; // 锁定原因或保护边界说明
}

export interface CliHookGroupView { // 单组 CLI Hooks 展示与编辑视图（对齐 hooksListRpc）
  groupId: string; // 唯一组 ID（格式如 agy:herdr / codex:user / pi:herdr-agent-state.ts）
  targetId: CliHookTargetId; // 所属 CLI 目标
  filePath: string; // 来源配置文件或独立扩展文件绝对路径
  owner: RpcHookOwner; // RPC 契约归属
  locked: boolean; // true 表示一期不可编辑/删除（无解锁入口）
  reason?: string; // 锁定提示或 Codex [hooks.state] 提醒
  entries: Array<Record<string, unknown>>; // 深拷贝脱敏后的钩子条目列表
}

export type CliHookPreviewAction = "update" | "delete" | "create"; // B1b：扩展预览动作支持新建受管 user 组

export type CliHookPreviewResult = // 改动原因：定义 Hooks 保存前结构化 Diff 预览返回契约（T02b-2 / CONTRACT-006）；影响范围：server/modules/hooks/
  | {
      ok: true;
      allowed: true;
      file: PreviewFileDiff;
      expectedFileSha256: string; // 已存在文件为 64 位 SHA-256；create 缺失文件时为空串 ""
      previewDigest: string;
    }
  | { ok: false; code: string; message: string };

export interface CliHookValidateEntryResult { // B1b：纯只读 Hook 规则校验返回结果
  valid: boolean;
  eventValid: boolean;
  supportedEvents: string[];
  regexValid: boolean;
  regexError?: string;
  commandExecutable?: string;
  commandExists: boolean;
  executable: boolean;
  warnings: string[];
}

export type CliHookUpdateResult =
  | { ok: true; snapshotId: string } // 更新成功并返回写前 Takeover Snapshot ID
  | { ok: false; code: string; message: string }; // 拒绝或失败（含 PROTECTED_HOOK_LOCKED / PARSE_ERROR / HOOK_GROUP_NOT_FOUND / PREVIEW_STALE / PREVIEW_PAYLOAD_MISMATCH）

export type SupportedPaseoHookEvent = "agent.create.after" | "agent.turn.after" | "workspace.create.after"; // M4 支持的 Paseo 生命周期事件联合

export interface PaseoHookRuleView { // 单条 Paseo 生命周期规则视图（对齐 hooksListRpc）
  ruleId: string; // 规则唯一 ID
  event: SupportedPaseoHookEvent; // 绑定的 Paseo SDK addHook 事件名
  enabled: boolean; // 启停状态（默认关闭）
  description: string; // 规则中文说明
}

export interface PaseoHookLogEntry { // Paseo 生命周期规则环状缓冲单条脱敏执行日志
  ts: string; // ISO-8601 UTC 时间戳
  ruleId: string; // 触发的规则 ID
  event: string; // 触发的事件名
  durationMs: number; // 执行耗时（毫秒）
  status: "ok" | "error"; // 执行状态
  detail?: string; // 经 Redactor 脱敏后的摘要或错误信息
}

export interface SelfCheckRecord { // 单目标绑定有效配置指纹/端口/Token 纪元的自检记录（03 §4.4）
  targetId: ManagedTargetId; // 受管目标 ID
  checkedPort: number; // 自检时的活跃 PCC 端口
  applicableDimensions: TakeoverDimension[]; // 自检时的适用维度
  effectiveConfigFingerprint: string; // 自检时的目标有效配置指纹（任意变更即失效）
  gatewayTokenEpoch: number; // 自检时的本地网关 Token 纪元（轮换即失效）
  checkedAt: string; // 自检完成时间（ISO-8601）
  ok: boolean; // 自检是否通过
  error?: string; // 失败时经脱敏的错误摘要
}

export type RetirementBlockerKind =
  | "target_magpie_ref" // 目标配置仍含活动 Magpie 3425 或 magpie/* 引用
  | "target_drift_or_unverified" // 目标漂移、缺少有效自检、端口/Token 纪元变更或同端口配置指纹漂移
  | "target_parse_error" // 非 Missing 目标存在语法损坏
  | "enabled_magpie_mcp"; // M2 共享视图中存在启用中且指向 Magpie 3425 的 MCP 上游

export interface RetirementBlocker { // 退场阻断条目（对齐 retirementStatusRpc）
  kind: RetirementBlockerKind; // 阻断类别
  targetOrServerId: string; // 受阻目标 ID 或 MCP 上游 serverId
  detail: string; // 脱敏后的中文阻断原因
}

export interface RetirementSelfCheckResult { // pcc.retirement.self_check 返回结构
  checkedAt: string; // 本次自检时间
  activePort: number; // 本次参照的活跃端口
  gatewayTokenEpoch: number; // 本次参照的 Token 纪元
  results: Array<{
    targetId: ManagedTargetId;
    ok: boolean;
    effectiveConfigFingerprint: string;
    error?: string;
  }>;
}

export interface RetirementStatusResult { // pcc.retirement.status 返回结构
  safeToRetire: boolean; // 仅当 03 §4.4 全部 5 条成立时为 true
  activePort: number; // 当前活跃（或期望）端口
  blockers: RetirementBlocker[]; // 全部阻断明细
  targets: TargetInspection[]; // 6 目标实时只读探测快照
  unmanagedMagpieClients: string[]; // 从 ~/.config/magpie/library.json 只读提取的未纳管外部客户端列表
}

export interface HooksConfigSection { // ConfigStore "hooks" 分区持久化结构（非敏感元数据）
  paseoRules: Array<{ ruleId: string; enabled: boolean }>; // 已持久化的 Paseo 生命周期规则开关
  selfChecks: Partial<Record<ManagedTargetId, SelfCheckRecord>>; // 按目标保存的最新自检记录
}
