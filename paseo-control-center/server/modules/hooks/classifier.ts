import type { CliHookTargetId, DetailedHookOwner, HookClassificationResult, RpcHookOwner } from "./types"; // 引入归属分类契约类型

// 改动原因：实现 HookOwnershipClassifier（DEC-PCC-pcc-008 / IMP-006 / EVID-PCC-001）；业务背景：精准识别 4 处 herdr 注入特征与 5 类归属（user / personal-core / herdr / external-unknown / paseo），为 UI 与 RPC 双层硬只读锁提供唯一裁决；影响范围：server/modules/hooks/cli-hooks.ts、tests/hooks/

export interface HookClassifyInput { // 归属分类器统一输入上下文
  targetId: CliHookTargetId; // 目标 CLI 标识
  groupKey?: string; // 顶层分组键（如 AGY hooks.json 中的 "herdr"、"user"、"dcc-ai-tracking"）
  fileName?: string; // 独立脚本文件名（如 Pi extensions/herdr-agent-state.ts）
  rawContent?: string; // 独立脚本原文内容（如 Pi 扩展文件头注释）
  entry?: unknown; // 单个钩子条目对象、数组或字符串（如 Codex/Claude/OpenCode 项）
}

const HERDR_PATTERNS: readonly RegExp[] = [ // EVID-PCC-001 实证的 4 处 herdr 精确特征正则集合
  /\bherdr-agent-state\.(?:sh|ts|js)\b/i, // AGY/Codex Shell 脚本与 Pi TypeScript 扩展文件名
  /HERDR_INTEGRATION_ID\s*=/i, // herdr 脚本与 Pi/OpenCode 扩展头标识
  /installed\s+by\s+herdr/i, // herdr 注入文件头注释标记
  /(?:^|["'/\s])(?:\.\/)?herdr-opencode(?:["'/\s]|$)/i, // OpenCode cli.json "./herdr-opencode" 插件标识
  /\bherdr-tui-session\.js\b/i, // OpenCode herdr 关联会话脚本
  /\bHERDR_SOCKET_PATH\b|\bHERDR_PANE_ID\b|\bHERDR_ENV\b/, // herdr 专用环境变量特征
];

const PASEO_HOOK_PATTERNS: readonly RegExp[] = [ // Paseo 宿主终端钩子识别特征
  /\bPASEO_TERMINAL_ID\b/, // Paseo 终端环境变量守卫
  /\bPASEO_HOOK_CLI\b/, // Paseo 钩子执行器变量
  /\bpaseo\s+hooks\s+(?:codex|claude|agy|pi|opencode)\b/i, // Paseo CLI hooks 子命令调用
];

const USER_GROUP_KEYS = new Set(["user", "custom", "local", "user-hooks", "pcc"]); // 明确归属用户可编辑的分组键集合

function collectStrings(value: unknown, out: string[], depth = 0): void { // 递归提取条目内所有字符串用于安全特征扫描（限深度防环）
  if (depth > 8 || value === null || value === undefined) return; // 到达深度上限或空值停止
  if (typeof value === "string") { // 直接收集字符串
    out.push(value);
    return;
  }
  if (Array.isArray(value)) { // 递归扫描数组元素
    for (const item of value) {
      collectStrings(item, out, depth + 1);
    }
    return;
  }
  if (typeof value === "object") { // 递归扫描对象键与值
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out.push(k);
      collectStrings(v, out, depth + 1);
    }
  }
}

function extractExplicitSource(entry: unknown): string | undefined { // 读取条目显式声明的 _source / source / owner / group 标识
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined; // 非普通对象无显式来源
  const rec = entry as Record<string, unknown>; // 窄化为键值表
  for (const key of ["_source", "source", "owner", "group"] as const) { // 按优先级检查来源键
    const val = rec[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim().toLowerCase(); // 统一小写便于匹配
    }
  }
  return undefined; // 未显式声明来源
}

function mapToRpcOwner(detailedOwner: DetailedHookOwner): RpcHookOwner { // 将 5 类细粒度归属安全映射到 shared/rpc.ts 冻结的 3 类枚举
  if (detailedOwner === "herdr") return "herdr"; // herdr 单独标明
  if (detailedOwner === "user" || detailedOwner === "personal-core") return "user"; // 用户与个人核心组归为可管理 user
  return "external-unknown"; // paseo 宿主钩子与未知外部钩子均映射为受保护 external-unknown
}

export class HookOwnershipClassifier { // 5 CLI 双层 Hooks 归属分类与硬锁判定器
  classify(input: HookClassifyInput): HookClassificationResult { // 综合路径、分组键、原文与条目内容输出归属与锁定态
    const normalizedGroupKey = input.groupKey?.trim().toLowerCase(); // 规范化分组键
    const normalizedFileName = input.fileName?.trim().toLowerCase(); // 规范化文件名
    const explicitSource = extractExplicitSource(input.entry); // 提取条目显式来源
    const textBag: string[] = []; // 汇总待扫描文本集合

    if (input.groupKey) textBag.push(input.groupKey); // 纳入分组键
    if (input.fileName) textBag.push(input.fileName); // 纳入文件名
    if (input.rawContent) textBag.push(input.rawContent); // 纳入文件原文
    if (input.entry !== undefined) collectStrings(input.entry, textBag); // 纳入条目所有字符串
    const joinedText = textBag.join("\n"); // 拼接待检测文本

    // 1) 最高优先级：命中 EVID-PCC-001 任意一处 herdr 特征立即判定为 herdr 并硬只读锁
    const isHerdrByKey = normalizedGroupKey === "herdr" || explicitSource === "herdr"; // 顶层键或显式来源为 herdr
    const isHerdrByFile = normalizedFileName !== undefined && normalizedFileName.startsWith("herdr-"); // 文件名以 herdr- 开头
    const isHerdrByContent = HERDR_PATTERNS.some((pattern) => pattern.test(joinedText)); // 正文/命令/插件名命中 4 处特征
    if (isHerdrByKey || isHerdrByFile || isHerdrByContent) {
      return {
        detailedOwner: "herdr",
        rpcOwner: "herdr",
        locked: true,
        reason:
          input.targetId === "pi"
            ? "herdr 注入扩展文件（物理只读硬锁，一期无解锁入口）"
            : "herdr 外部受保护钩子组（UI 与 RPC 双层硬只读锁，一期无解锁入口）",
      };
    }

    // 2) Pi 独立扩展目录内所有代码文件均物理只读（非 herdr 扩展统一标 external-unknown 且硬锁）
    if (input.targetId === "pi") {
      return {
        detailedOwner: "external-unknown",
        rpcOwner: "external-unknown",
        locked: true,
        reason: "Pi 独立扩展脚本文件（物理只读保护，严禁通过 Control Center 修改或删除）",
      };
    }

    // 3) Paseo 宿主终端生命周期注入钩子（只读保护，避免用户误改破坏宿主终端联动）
    const isPaseoByKey = normalizedGroupKey === "paseo" || explicitSource === "paseo";
    const isPaseoByContent = PASEO_HOOK_PATTERNS.some((pattern) => pattern.test(joinedText));
    if (isPaseoByKey || isPaseoByContent) {
      return {
        detailedOwner: "paseo",
        rpcOwner: mapToRpcOwner("paseo"),
        locked: true,
        reason: "Paseo 宿主终端受管钩子（只读保护，请在 Paseo 生命周期规则层管理）",
      };
    }

    // 4) personal-core 个人核心插件组（归属用户可控范围）
    const isPersonalCore =
      normalizedGroupKey === "personal-core" ||
      explicitSource === "personal-core" ||
      (typeof input.entry === "string" && input.entry.toLowerCase().includes("personal-core"));
    if (isPersonalCore) {
      return {
        detailedOwner: "personal-core",
        rpcOwner: mapToRpcOwner("personal-core"),
        locked: false,
      };
    }

    // 5) 显式用户组（支持编辑与写前快照保护）
    const isUserByString =
      typeof input.entry === "string" &&
      (input.entry.startsWith("./user-") || input.entry.startsWith("./plugins/user-"));
    if (
      (normalizedGroupKey !== undefined && USER_GROUP_KEYS.has(normalizedGroupKey)) ||
      (explicitSource !== undefined && USER_GROUP_KEYS.has(explicitSource)) ||
      isUserByString
    ) {
      return {
        detailedOwner: "user",
        rpcOwner: "user",
        locked: false,
      };
    }

    // 6) 默认安全兜底：凡无法明确归属用户的外部条目一律判定为 external-unknown 并硬只读锁定
    return {
      detailedOwner: "external-unknown",
      rpcOwner: "external-unknown",
      locked: true,
      reason: "外部未知来源钩子组（默认 UI 与 RPC 双层硬只读锁，一期无解锁入口）",
    };
  }

  isLockedOwner(detailedOwner: DetailedHookOwner): boolean { // 便捷查询某细粒度归属是否属于受保护硬锁组
    return detailedOwner === "herdr" || detailedOwner === "external-unknown" || detailedOwner === "paseo";
  }
}
