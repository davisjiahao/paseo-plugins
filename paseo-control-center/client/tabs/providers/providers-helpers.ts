import type { RoutingGroupViewSchema, UpstreamAccountViewSchema } from "../../../shared/rpc"; // 引入共享账号与路由组只读视图类型
import type { AccountHealthState } from "../../shell/tokens"; // 引入全站统一账号四态枚举

// 改动原因：新增 ProvidersTab 与 RouteGroupModal 共用纯辅助函数集；业务背景：支持账号/路由组关键词检索、成员可读解析、可视化重排校验、命名碰撞提醒及删除账号受影响路由组计算（T04 / TC-PCCUX-pcc-010）；影响范围：client/tabs/providers/

type AccountView = typeof UpstreamAccountViewSchema["_output"];
type RoutingGroupView = typeof RoutingGroupViewSchema["_output"];

export interface GroupMemberDraft { // 可视化路由组成员草稿项
  readonly accountId: string; // 上游账号 ID
  readonly upstreamModel: string; // 上游实际模型 ID
}

export interface RouteGroupDraft { // 路由组弹窗编辑草稿
  readonly groupId: string | null; // null 表示新建，非空表示原地编辑既有组
  readonly name: string; // 路由组名称
  readonly modelAlias: string; // 对外暴露模型别名
  readonly disabled: boolean; // 是否停用该路由组
  readonly members: readonly GroupMemberDraft[]; // 按顺序排列的 Failover 成员链
}

export type BuildGroupPayloadResult =
  | {
      readonly ok: true;
      readonly payload: {
        readonly groupId?: string;
        readonly name: string;
        readonly modelAlias: string;
        readonly disabled: boolean;
        readonly members: Array<{ accountId: string; upstreamModel: string }>;
      };
    }
  | { readonly ok: false; readonly message: string };

export interface ResolvedMemberAccountInfo { // 路由组成员对应的可读账号健康摘要
  readonly accountId: string;
  readonly label: string;
  readonly missing: boolean;
  readonly state: AccountHealthState | null;
  readonly cooldownRemainingSec?: number;
  readonly needsCredentials: boolean;
  readonly protocolLabel: string;
}

export function extractDomainLabel(baseUrl: string): string { // 从 Base URL 提取简洁主机域名（解析失败安全回退原文）
  try {
    const parsed = new URL(baseUrl); // 使用标准 URL 解析主机与端口
    return parsed.host || baseUrl; // 返回含端口的主机名
  } catch {
    return baseUrl; // 非标准地址回退原始文本
  }
}

export function findAffectedRoutingGroups( // 计算删除指定账号时受影响的路由组展示名列表
  accountId: string,
  groups: readonly RoutingGroupView[],
): string[] {
  const affected: string[] = [];
  for (const group of groups) {
    if (group.members.some((member) => member.accountId === accountId)) {
      affected.push(`${group.name} (${group.modelAlias})`); // 展示可读组名与模型别名便于确认防误删
    }
  }
  return affected;
}

export function filterAccountsBySearch( // 按账号名称、协议、域名或声明模型过滤账号列表
  accounts: readonly AccountView[],
  rawQuery: string,
): AccountView[] {
  const query = rawQuery.trim().toLowerCase(); // 忽略首尾空格与大小写
  if (!query) return [...accounts]; // 空搜索返回全部账号
  return accounts.filter((acct) => {
    const domain = extractDomainLabel(acct.baseUrl).toLowerCase(); // 提取域名辅助匹配
    const fields = [
      acct.label,
      acct.accountId,
      acct.protocol,
      acct.oauthProvider ?? "",
      acct.baseUrl,
      domain,
      ...acct.models,
    ];
    return fields.some((item) => item.toLowerCase().includes(query)); // 任一字段命中即保留
  });
}

export function filterRoutingGroupsBySearch( // 按组名、别名、成员可读账号名或上游模型过滤路由组列表
  groups: readonly RoutingGroupView[],
  accountsById: ReadonlyMap<string, AccountView>,
  rawQuery: string,
): RoutingGroupView[] {
  const query = rawQuery.trim().toLowerCase(); // 忽略首尾空格与大小写
  if (!query) return [...groups]; // 空搜索返回全部路由组
  return groups.filter((group) => {
    if (
      group.name.toLowerCase().includes(query) ||
      group.modelAlias.toLowerCase().includes(query) ||
      group.groupId.toLowerCase().includes(query)
    ) {
      return true; // 组基础信息直接命中
    }
    return group.members.some((member) => {
      const acct = accountsById.get(member.accountId);
      return (
        member.upstreamModel.toLowerCase().includes(query) ||
        member.accountId.toLowerCase().includes(query) ||
        Boolean(acct && acct.label.toLowerCase().includes(query))
      );
    });
  });
}

export function resolveMemberAccountInfo( // 将裸 accountId 解析为可读账号名称与实时中文健康态元信息
  member: { accountId: string; upstreamModel: string },
  accountsById: ReadonlyMap<string, AccountView>,
  nowMs: number = Date.now(),
): ResolvedMemberAccountInfo {
  const acct = accountsById.get(member.accountId);
  if (!acct) {
    return {
      accountId: member.accountId,
      label: `缺失账号 (${member.accountId})`,
      missing: true,
      state: null,
      needsCredentials: false,
      protocolLabel: "未知",
    };
  }
  const cooldownRemainingSec =
    acct.state === "cooldown" && typeof acct.cooldownUntil === "number" && acct.cooldownUntil > nowMs
      ? Math.ceil((acct.cooldownUntil - nowMs) / 1_000)
      : undefined; // 计算剩余冷却秒数供中文徽标展示
  return {
    accountId: acct.accountId,
    label: acct.label,
    missing: false,
    state: acct.state,
    cooldownRemainingSec,
    needsCredentials: Boolean(acct.needsCredentials),
    protocolLabel: acct.authType === "oauth" ? `OAuth:${acct.oauthProvider}` : acct.protocol,
  };
}

export function findGroupAliasModelCollision( // 检测路由组别名是否与已启用账号声明模型重名（仅提示不阻断）
  group: RoutingGroupView,
  accounts: readonly AccountView[],
): string[] {
  const normalizedAlias = group.modelAlias.trim();
  const strippedAlias = normalizedAlias.startsWith("pcc/") ? normalizedAlias.slice(4) : normalizedAlias; // 兼容 pcc/ 前缀碰撞检查
  const collidedLabels: string[] = [];
  for (const acct of accounts) {
    if (acct.disabled) continue; // 停用账号不参与实际路由竞争
    if (acct.models.some((modelId) => modelId === normalizedAlias || modelId === strippedAlias)) {
      collidedLabels.push(acct.label); // 记录存在同名声明模型的可用账号名
    }
  }
  return collidedLabels;
}

export function createEmptyRouteGroupDraft(accounts: readonly AccountView[]): RouteGroupDraft { // 生成默认带 1 位成员的新建路由组草稿
  return {
    groupId: null,
    name: "",
    modelAlias: "",
    disabled: false,
    members: addGroupMember([], accounts),
  };
}

export function createEditRouteGroupDraft(group: RoutingGroupView): RouteGroupDraft { // 从既有路由组回填原地编辑草稿（保留 disabled 状态）
  return {
    groupId: group.groupId,
    name: group.name,
    modelAlias: group.modelAlias,
    disabled: Boolean(group.disabled),
    members: group.members.map((m) => ({ accountId: m.accountId, upstreamModel: m.upstreamModel })),
  };
}

export function addGroupMember( // 添加一条备选成员（优先选取尚未出现且未禁用的账号及其首个声明模型）
  members: readonly GroupMemberDraft[],
  accounts: readonly AccountView[],
): GroupMemberDraft[] {
  if (accounts.length === 0) {
    return [...members, { accountId: "", upstreamModel: "" }]; // 无账号时仍保留空行提示用户先添加账号
  }
  const usedIds = new Set(members.map((m) => m.accountId));
  const preferred =
    accounts.find((a) => !a.disabled && !usedIds.has(a.accountId)) ??
    accounts.find((a) => !a.disabled) ??
    accounts[0]!; // 优先未用且未禁用账号，再回退首个账号
  return [
    ...members,
    {
      accountId: preferred.accountId,
      upstreamModel: preferred.models[0] ?? "", // 默认预填该账号首个声明模型，无声明时留空手填
    },
  ];
}

export function removeGroupMember( // 移除指定下标成员（纯函数不可变更新）
  members: readonly GroupMemberDraft[],
  index: number,
): GroupMemberDraft[] {
  return members.filter((_, idx) => idx !== index);
}

export function moveGroupMember( // 上移或下移指定成员调整 Failover 优先级顺序
  members: readonly GroupMemberDraft[],
  index: number,
  direction: "up" | "down",
): GroupMemberDraft[] {
  const targetIndex = direction === "up" ? index - 1 : index + 1;
  if (index < 0 || index >= members.length || targetIndex < 0 || targetIndex >= members.length) {
    return [...members]; // 越界移动保持幂等不变
  }
  const next = [...members];
  const current = next[index]!;
  next[index] = next[targetIndex]!;
  next[targetIndex] = current;
  return next;
}

export function updateGroupMemberAccount( // 切换成员账号时联动更新上游模型默认值
  members: readonly GroupMemberDraft[],
  index: number,
  nextAccountId: string,
  accountsById: ReadonlyMap<string, AccountView>,
): GroupMemberDraft[] {
  const targetAcct = accountsById.get(nextAccountId);
  return members.map((item, idx) => {
    if (idx !== index) return item;
    const declaredModels = targetAcct?.models ?? [];
    const nextModel =
      declaredModels.length > 0
        ? declaredModels.includes(item.upstreamModel)
          ? item.upstreamModel
          : declaredModels[0]!
        : item.upstreamModel; // 若新账号声明了模型且原模型不在其中，自动切换为新账号首个模型
    return { accountId: nextAccountId, upstreamModel: nextModel };
  });
}

export function updateGroupMemberModel( // 更新成员上游模型输入或下拉选中值
  members: readonly GroupMemberDraft[],
  index: number,
  upstreamModel: string,
): GroupMemberDraft[] {
  return members.map((item, idx) => (idx === index ? { ...item, upstreamModel } : item));
}

export function validateAndBuildGroupPayload(draft: RouteGroupDraft): BuildGroupPayloadResult { // 校验路由组表单并构造严格对齐 upsert_group 的载荷
  const name = draft.name.trim();
  const modelAlias = draft.modelAlias.trim();
  if (!name) {
    return { ok: false, message: "请填写路由组名称（如 normal）。" }; // 组名必填拦截
  }
  if (!modelAlias) {
    return { ok: false, message: "请填写对外模型别名（如 group/normal）。" }; // 别名必填拦截
  }
  if (draft.members.length === 0) {
    return { ok: false, message: "路由组至少需要 1 个有效成员，拒绝保存空成员组。" }; // 阻止空成员提交（对齐 EMPTY_GROUP_MEMBERS）
  }
  const normalizedMembers: Array<{ accountId: string; upstreamModel: string }> = [];
  for (let i = 0; i < draft.members.length; i += 1) {
    const member = draft.members[i]!;
    const accountId = member.accountId.trim();
    const upstreamModel = member.upstreamModel.trim();
    if (!accountId) {
      return { ok: false, message: `第 ${i + 1} 位备选成员尚未选择上游账号。` }; // 拦截未选账号行
    }
    if (!upstreamModel) {
      return { ok: false, message: `第 ${i + 1} 位备选成员尚未填写上游模型 ID。` }; // 拦截空模型行
    }
    normalizedMembers.push({ accountId, upstreamModel });
  }
  return {
    ok: true,
    payload: {
      ...(draft.groupId ? { groupId: draft.groupId } : {}), // 编辑态必传 groupId 原地更新
      name,
      modelAlias,
      disabled: Boolean(draft.disabled), // 显式传递启停开关状态
      members: normalizedMembers,
    },
  };
}
