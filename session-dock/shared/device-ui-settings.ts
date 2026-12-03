import { defineSettings } from "@getpaseo/plugin"; // 引入插件设置定义工厂，用于声明客户端设备作用域配置契约
import { z } from "zod"; // 引入 Zod 运行时校验与预处理归一化能力

// 原因：锁定设备级 UI 设置唯一 ID、非活跃告警历史上限（16）、跨会话淘汰阈值（128）与阻塞展开 LRU 上限（64）；业务背景：MOB001-T08 / DEC-MOB001-session-dock-06；影响范围：shared/device-ui-settings.ts 与 client/device-ui-store-sync.ts。
export const DEVICE_UI_SETTINGS_ID = "session-dock-device-ui"; // 符合 SDK /^[a-z][a-z0-9_-]*$/ 规范的设备设置键名
export const DEVICE_UI_DISMISSED_INACTIVE_LIMIT = 16; // 单会话非活跃已确认告警历史最多保留最新 16 条
export const DEVICE_UI_DISMISSED_SESSIONS_LIMIT = 128; // 跨会话已确认告警键空间淘汰阈值（含活跃高危键会话豁免）
export const DEVICE_UI_BLOCKED_EXPANDED_LIMIT = 64; // 阻塞条展开记忆严格 LRU 上限 64 项

// 原因：严格限定设备级持久化文档白名单仅含 2 个字段，杜绝 Sheet 临时展开态或 pendingArchiveTargets 误落盘；业务背景：DEC-MOB001-session-dock-06；影响范围：Schema、同步状态机与单测。
export interface DeviceUiDocument {
  dismissedIssueKeysByKey: Record<string, string[]>; // 按宿主+父会话复合键存储已确认/忽略的高危告警键列表
  blockedExpandedByKey: Record<string, true>; // 按宿主+父会话复合键存储阻塞条展开状态（仅存 true，收起即删）
}

// 原因：构造干净的空设备文档实例，避免多处共享同一可变对象引用导致串改；业务背景：空对象 {} 启动与 invalid 空态基线；影响范围：normalizeDeviceUiPayload 与状态机。
export function createEmptyDeviceUiDocument(): DeviceUiDocument {
  return {
    dismissedIssueKeysByKey: {}, // 初始已确认告警映射为空对象
    blockedExpandedByKey: {}, // 初始阻塞条展开映射为空对象
  };
}

// 原因：对 hostId 与 parentAgentId 先 trim 再逐段 encodeURIComponent 后以冒号拼接，防止标识含冒号产生键碰撞及多 Host 串键；业务背景：CONTRACT-MOB001-session-dock-06；影响范围：全部设备级偏好读写索引。
export function toHostScopedParentKey(
  hostId: string | null | undefined,
  parentAgentId: string,
): string {
  const rawHost = typeof hostId === "string" ? hostId.trim() : ""; // 去除 Host 标识前后空白防止同 Host 分裂成两键
  const cleanHost = rawHost || "local"; // 缺省未提供 Host 标识时统一归一化到 local 命名空间
  const cleanParent = typeof parentAgentId === "string" ? parentAgentId.trim() : ""; // 去除父会话 ID 前后空白保持逻辑标识一致
  return `${encodeURIComponent(cleanHost)}:${encodeURIComponent(cleanParent)}`; // 逐段 URL 编码后以单一冒号分隔消除碰撞
}

// 原因：对单组字符串列表去重并剔除空白/非字符串元素，重复项保留其最新出现位置；业务背景：坏载荷清洗与历史键去重；影响范围：normalizeDeviceUiPayload 与 pruneDismissedIssueKeysForSession。
export function dedupeValidIssueKeys(rawKeys: readonly unknown[]): string[] {
  const dedupedReversed: string[] = []; // 反向收集结果确保重复键保留末尾最新顺序
  const seen = new Set<string>(); // 记录已保留键以 O(1) 判重
  for (let index = rawKeys.length - 1; index >= 0; index -= 1) { // 从尾向头扫描以保留最新出现位置
    const candidate = rawKeys[index]; // 取出当前待检元素
    if (typeof candidate !== "string") continue; // 忽略非字符串脏数据（如数字、null、对象）
    const trimmed = candidate.trim(); // 去除空白字符以拦截纯空格或空串
    if (!trimmed || seen.has(trimmed)) continue; // 丢弃空串及较早重复项
    seen.add(trimmed); // 登记已采纳键
    dedupedReversed.push(trimmed); // 写入反向缓存
  }
  dedupedReversed.reverse(); // 还原从旧到新的时间相对顺序
  return dedupedReversed; // 返回干净无重列表
}

// 原因：按活跃高危豁免 + 非活跃最新 16 条上限裁剪单会话已确认告警列表；业务背景：保障当前折叠周期活跃高危键全留不反弹，同时限制历史键无限增长；影响范围：pruneDismissedIssueKeysByKey 与状态机。
export function pruneDismissedIssueKeysForSession(
  rawKeys: readonly unknown[],
  activeHighKeys?: ReadonlySet<string> | readonly string[] | null,
): string[] {
  const clean = dedupeValidIssueKeys(rawKeys); // 先清洗并去重保证全部为有效非空字符串
  if (clean.length === 0) return []; // 无有效键直接返回空数组
  const activeSet: ReadonlySet<string> = !activeHighKeys // 统一将传入的活跃高危键集合转为 ReadonlySet
    ? new Set<string>() // 未提供活跃键时视为空集合
    : activeHighKeys instanceof Set // 判断是否已是 Set 实例
      ? activeHighKeys // 直接复用已有 Set
      : new Set( // 数组形式转换为 Set 并过滤空串
          Array.from(activeHighKeys, (item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean),
        );
  const inactiveIndices: number[] = []; // 记录所有非活跃历史键的下标位置
  for (let index = 0; index < clean.length; index += 1) { // 顺序统计非活跃键索引
    if (!activeSet.has(clean[index]!)) { // 不在当前活跃高危集合中的属于历史非活跃键
      inactiveIndices.push(index); // 登记非活跃键位置
    }
  }
  if (inactiveIndices.length <= DEVICE_UI_DISMISSED_INACTIVE_LIMIT) { // 非活跃键未超 16 条上限时全部保留
    return clean; // 活跃键与非活跃键均完整返回
  }
  const dropCount = inactiveIndices.length - DEVICE_UI_DISMISSED_INACTIVE_LIMIT; // 计算需从最旧端淘汰的非活跃键数量
  const droppedIndices = new Set<number>(inactiveIndices.slice(0, dropCount)); // 标记最旧的一批非活跃键下标待移除
  const result: string[] = []; // 构建裁剪后的保留列表（保持原有相对顺序）
  for (let index = 0; index < clean.length; index += 1) { // 遍历原始清洗序列
    if (!droppedIndices.has(index)) { // 仅保留所有活跃键及最新 16 条非活跃键
      result.push(clean[index]!); // 追加保留项
    }
  }
  return result; // 返回活跃全留且非活跃有界的列表
}

// 原因：执行跨会话 128 上限裁剪并严格豁免当前含活跃高危告警键的会话（含全 129+ 活跃会话亦不强砍）；业务背景：防止多会话长跑无限膨胀同时保护活跃会话免反弹；影响范围：设备设置写盘与合并。
export function pruneDismissedIssueKeysByKey(
  rawMap: Readonly<Record<string, readonly unknown[]>>,
  activeHighKeysByScopedKey?: ReadonlyMap<string, ReadonlySet<string>> | null,
): Record<string, string[]> {
  const sanitizedEntries: Array<[string, string[]]> = []; // 按原有从旧到新插入顺序收集清洗后的会话条目
  for (const [rawKey, rawList] of Object.entries(rawMap)) { // 遍历全部会话键
    const scopedKey = rawKey.trim(); // 规范化复合键名
    if (!scopedKey || !Array.isArray(rawList)) continue; // 跳过空键或非数组脏条目
    const activeSet = activeHighKeysByScopedKey?.get(scopedKey); // 获取该会话当前活跃高危键集合
    const prunedList = pruneDismissedIssueKeysForSession(rawList, activeSet); // 裁剪单会话历史非活跃键至 16、活跃键全留
    if (prunedList.length > 0) { // 仅保留非空会话条目
      sanitizedEntries.push([scopedKey, prunedList]); // 保留原始顺序用于最旧淘汰判定
    }
  }

  if (sanitizedEntries.length <= DEVICE_UI_DISMISSED_SESSIONS_LIMIT) { // 未超出 128 会话阈值时无需淘汰
    return Object.fromEntries(sanitizedEntries); // 直接返回规范化映射
  }

  let excessCount = sanitizedEntries.length - DEVICE_UI_DISMISSED_SESSIONS_LIMIT; // 计算待淘汰的最旧非活跃会话数量
  const evictedKeys = new Set<string>(); // 记录被选定淘汰的非活跃会话键
  for (const [scopedKey] of sanitizedEntries) { // 从最旧会话向最新会话顺序扫描
    if (excessCount <= 0) break; // 已降至 128 以内则提前结束淘汰
    const activeSet = activeHighKeysByScopedKey?.get(scopedKey); // 查询当前会话是否持有活跃高危告警键
    if (activeSet && activeSet.size > 0) { // 含活跃高危键的会话严格豁免 128 会话淘汰
      continue; // 跳过活跃会话并向后寻找最旧非活跃会话
    }
    evictedKeys.add(scopedKey); // 标记该最旧无活跃高危键的非活跃会话为淘汰对象
    excessCount -= 1; // 扣减待淘汰配额
  }

  const out: Record<string, string[]> = {}; // 构建淘汰后的有序对象
  for (const [scopedKey, list] of sanitizedEntries) { // 保持原有最新相对顺序写入保留条目
    if (!evictedKeys.has(scopedKey)) { // 跳过已淘汰的非活跃会话
      out[scopedKey] = list; // 保留活跃豁免会话及较新会话
    }
  }
  return out; // 返回受保护且有界的新映射
}

// 原因：维护阻塞条展开态映射（收起即删除不落盘 false、展开先删后插维持 LRU 最新位、超 64 从最老插入键淘汰）；业务背景：DEC-MOB001-session-dock-06；影响范围：设备设置更新与归一化。
export function applyBlockedExpandedUpdate(
  currentMap: Readonly<Record<string, true>>,
  scopedKey: string,
  expanded: boolean,
): Record<string, true> {
  const cleanKey = scopedKey.trim(); // 规范化复合键名
  const next: Record<string, true> = {}; // 构造新有序字典以保障不可变快照
  for (const [k, v] of Object.entries(currentMap)) { // 复制现存有效键并维持 LRU 顺序
    if (k.trim() && v === true && k !== cleanKey) { // 排除待移动/待删除的目标键及坏值
      next[k] = true; // 原样保留其余已展开会话键
    }
  }
  if (!cleanKey || !expanded) { // 收起或空键时仅执行删除，绝不写入 false
    return trimBlockedExpandedToLimit(next); // 确保总量不超过 64 后返回
  }
  next[cleanKey] = true; // 展开时重新插入至末尾最新 LRU 位置
  return trimBlockedExpandedToLimit(next); // 超限从头部最老键起淘汰
}

// 原因：按插入顺序裁剪阻塞条展开映射至严格 64 项上限，淘汰头部最老插入键；业务背景：防止长跑多会话累积泄漏；影响范围：applyBlockedExpandedUpdate 与 normalizeDeviceUiPayload。
function trimBlockedExpandedToLimit(map: Record<string, true>): Record<string, true> {
  const keys = Object.keys(map); // 按插入顺序提取所有键
  if (keys.length <= DEVICE_UI_BLOCKED_EXPANDED_LIMIT) { // 未超 64 上限时直接返回
    return map; // 返回原有序映射
  }
  const dropCount = keys.length - DEVICE_UI_BLOCKED_EXPANDED_LIMIT; // 计算需淘汰的最老键个数
  const trimmed: Record<string, true> = {}; // 构造裁剪后保留最新 64 项的新字典
  for (let index = dropCount; index < keys.length; index += 1) { // 仅保留后段最新 64 个键
    trimmed[keys[index]!] = true; // 保持 true 与相对最新顺序
  }
  return trimmed; // 返回有界 LRU 映射
}

// 原因：在 Zod 解析前及宿主 ready 水合时严格清洗任意未知/损坏载荷，剥离坏字段与未知属性并保留有效子字段；业务背景：保证合法子字段免受单个坏字段牵连清零，空对象 {} 零数据启动不报 invalid；影响范围：SessionDockDeviceUiSchema 与 device-ui-store-sync。
export function normalizeDeviceUiPayload(raw: unknown): DeviceUiDocument {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}; // 根 null/数组/原始类型全部安全回退空对象

  const dismissedOut: Record<string, string[]> = {}; // 初始化清洗后的已确认告警映射
  const rawDismissed = obj.dismissedIssueKeysByKey; // 读取原始已确认告警映射字段
  if (rawDismissed && typeof rawDismissed === "object" && !Array.isArray(rawDismissed)) { // 仅当为普通对象时逐键清洗
    for (const [rawKey, rawVal] of Object.entries(rawDismissed)) { // 遍历每个复合会话键
      const key = rawKey.trim(); // 规范化复合键名
      if (!key || !Array.isArray(rawVal)) continue; // 非数组或空键直接归空剥离
      const clean = dedupeValidIssueKeys(rawVal); // 过滤非字符串/空串并去重
      if (clean.length > 0) { // 仅保留含有效告警键的会话记录
        dismissedOut[key] = clean; // 写入清洗后的干净数组
      }
    }
  }

  const blockedOut: Record<string, true> = {}; // 初始化清洗后的阻塞展开映射
  const rawBlocked = obj.blockedExpandedByKey; // 读取原始阻塞展开映射字段
  if (rawBlocked && typeof rawBlocked === "object" && !Array.isArray(rawBlocked)) { // 仅当为普通对象时逐键清洗
    for (const [rawKey, rawVal] of Object.entries(rawBlocked)) { // 遍历每个复合会话键
      const key = rawKey.trim(); // 规范化复合键名
      if (key && rawVal === true) { // 坏值 false 或非布尔严格丢弃，仅保留 true
        delete blockedOut[key]; // 去重保持最新顺序
        blockedOut[key] = true; // 记录有效展开键
      }
    }
  }

  return {
    dismissedIssueKeysByKey: dismissedOut, // 返回仅含有效子字段的已确认告警映射（不盲砍活跃会话）
    blockedExpandedByKey: trimBlockedExpandedToLimit(blockedOut), // 阻塞展开严格截断至最新 64 项
  };
}

// 原因：使用 z.preprocess 包裹两字段严格白名单 Schema，确保空对象 {}、损坏子字段或未知字段均能归一化通过且自动剥离脏字段；业务背景：MOB001-T08；影响范围：sessionDockDeviceUiSettings。
export const SessionDockDeviceUiSchema = z.preprocess(
  normalizeDeviceUiPayload, // 解析前先完成根/子字段损坏清洗与未知字段剥离
  z.object({
    dismissedIssueKeysByKey: z.record(z.string(), z.array(z.string())).default(() => ({})), // 各复合键下已确认告警列表，默认独立空对象
    blockedExpandedByKey: z.record(z.string(), z.literal(true)).default(() => ({})), // 各复合键下阻塞条展开标记，仅允许字面量 true
  }),
);

// 原因：定义客户端设备级 UI 设置契约（scope: "device"，version: 1），严禁在服务端 index.server.ts 注册；业务背景：iOS/Android 跨重启持久化已确认告警与阻塞展开态；影响范围：client/device-ui-store-sync.ts。
export const sessionDockDeviceUiSettings = defineSettings({
  id: DEVICE_UI_SETTINGS_ID, // 绑定设置域 ID "session-dock-device-ui"
  scope: "device", // 仅由客户端设备本地存储驱动，不经服务端同步
  version: 1, // 初始契约版本号为 1
  schema: SessionDockDeviceUiSchema, // 绑定严格两字段白名单及归一化 Schema
});
