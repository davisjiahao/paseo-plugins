import crypto from "node:crypto"; // 引入随机后缀构造 hook_edit 快照 opId
import fs from "node:fs/promises"; // 引入只读读取与权限查询 API
import path from "node:path"; // 引入路径拼接工具
import { parse as parseToml } from "smol-toml"; // 引入 smol-toml 只读检测 Codex [hooks.state]
import { buildPreviewFileDiff } from "../../core/adapters/types"; // 改动原因：复用统一结构化有界 Diff 构建器生成 Hooks 预览差异（T02b-2）；影响范围：cli-hooks.ts
import { readFileAnchor, sha256Buffer, writeFileAtomic } from "../../core/atomic-fs"; // 改动原因：引入 readFileAnchor/sha256Buffer 校验文件版本防漂移（T02b-2）；影响范围：cli-hooks.ts
import { type FileWriteLockRegistry, sharedFileWriteLockRegistry } from "../../core/file-write-lock"; // 改动原因：引入跨模块共享物理文件写锁注册表与 TakeoverTx 互斥（T02b-2）；影响范围：cli-hooks.ts
import type { ModuleContext } from "../../core/module-context"; // 引入 T0 模块上下文
import { HookOwnershipClassifier } from "./classifier"; // 引入 5 类归属分类器
import type {
  CliHookGroupView,
  CliHookPreviewAction, // B1b：引入支持 create 的预览动作类型
  CliHookPreviewResult, // 改动原因：引入 Hooks 预览结果契约类型（T02b-2）；影响范围：cli-hooks.ts
  CliHookTargetId,
  CliHookUpdateResult,
  HookClassificationResult,
} from "./types"; // 引入 CLI Hooks 契约类型

// 改动原因：实现 5 CLI 本地 Hooks 只读扫描、保存前结构化 Diff 预览、expectedPreviewDigest 防漂移校验、跨 TakeoverTx 共享物理写锁、UI/RPC 双层硬锁（PROTECTED_HOOK_LOCKED）、混存 JSON 写前 Takeover Snapshot 与 100% 结构保真编辑；业务背景：闭合 DEC-PCC-pcc-008 / RISK-002 / TC-PCC-pcc-023 / CONTRACT-006（T02b-2）；影响范围：server/modules/hooks/

const CODEX_HOOKS_STATE_NOTICE =
  "检测到 Codex config.toml [hooks.state]：修改用户组时将原样保留 [hooks.state] 不篡改，请在 Codex CLI 中确认钩子信任状态"; // UNK-PCC-002 固定提示文案

const INTERNAL_ENTRY_META_KEYS = new Set(["__event", "__index", "__groupKey", "__wasString"]); // 内部定位辅助键（落盘前必须剥离）

interface JsonFileRead { // 只读 JSON 文件解析结果
  kind: "missing" | "ok" | "parse_error"; // 文件存在性与合法态
  data: Record<string, unknown> | null; // 合法顶层对象
  mode: number | null; // 原文件权限位（存在时保留）
  rawText: string | null; // 改动原因：保留磁盘原文本供 buildPreviewFileDiff 对比差异（T02b-2）；影响范围：cli-hooks.ts
  fileSha256: string | null; // 改动原因：记录磁盘原始字节 SHA-256 供预览锚点与防漂移校验（T02b-2）；影响范围：cli-hooks.ts
  error?: string; // 语法错误摘要
}

function isPlainObject(value: unknown): value is Record<string, unknown> { // 判断值是否为非数组普通对象
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function readJsonFileReadOnly(filePath: string): Promise<JsonFileRead> { // 严格只读读取 JSON 对象、原始字节哈希与文件权限
  try {
    const [rawBuf, stat] = await Promise.all([fs.readFile(filePath), fs.stat(filePath)]); // 并发读取原始字节与权限
    const rawText = rawBuf.toString("utf8"); // 解码为 UTF-8 文本供 Diff 对比
    const fileSha256 = sha256Buffer(rawBuf); // 计算精确字节 SHA-256 锚点
    const parsed = JSON.parse(rawText) as unknown; // 解析 JSON
    if (!isPlainObject(parsed)) { // 顶层必须为对象
      return { kind: "parse_error", data: null, mode: stat.mode & 0o777, rawText, fileSha256, error: "配置文件顶层必须为 JSON 对象" };
    }
    return { kind: "ok", data: parsed, mode: stat.mode & 0o777, rawText, fileSha256 }; // 返回合法对象、原文本、哈希与权限
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") { // 缺失文件属正常态
      return { kind: "missing", data: null, mode: null, rawText: null, fileSha256: null };
    }
    return { kind: "parse_error", data: null, mode: null, rawText: null, fileSha256: null, error: (err as Error)?.message ?? String(err) }; // 语法或读取异常
  }
}

function canonicalizeJsonValue(value: unknown): unknown { // 改动原因：规范排序 JSON 对象键名（保持数组顺序与去除 undefined 字段），确保 previewDigest 不受对象键顺序影响（T02b-2）；影响范围：cli-hooks.ts
  if (Array.isArray(value)) { // 数组保持顺序递归规范化
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (isPlainObject(value)) { // 普通对象按字典序排列键名
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const prop = value[key];
      if (prop !== undefined) { // 对齐 JSON 线协议忽略 undefined 属性
        sorted[key] = canonicalizeJsonValue(prop);
      }
    }
    return sorted;
  }
  return value; // 原始标量直接返回
}

export function computeHookPreviewDigest(params: { // 改动原因：计算覆盖 targetId/groupId/action/canonicalEntries/expectedFileSha256 的预览载荷摘要（T02b-2 / CONTRACT-006，B1b 兼容 create 与缺失文件 null/"" 归一化）；影响范围：cli-hooks.ts
  targetId: CliHookTargetId;
  groupId: string;
  action: CliHookPreviewAction;
  entries: Array<Record<string, unknown>>;
  expectedFileSha256: string | null;
}): string {
  return sha256Buffer(
    JSON.stringify({
      targetId: params.targetId,
      groupId: params.groupId,
      action: params.action,
      entries: canonicalizeJsonValue(params.entries),
      expectedFileSha256: params.expectedFileSha256 ?? "",
    }),
  );
}

function stripInternalKeys(entry: Record<string, unknown>): Record<string, unknown> { // 克隆条目并剥离内部定位辅助键（绝不写入用户文件）
  const out: Record<string, unknown> = {}; // 构造干净副本
  for (const [k, v] of Object.entries(entry)) {
    if (INTERNAL_ENTRY_META_KEYS.has(k)) continue; // 跳过内部辅助字段
    out[k] = structuredClone(v); // 深拷贝保留所有原始与未知字段
  }
  return out;
}

function eventGroupKeyForItem(item: unknown, classification: HookClassificationResult): string { // 为事件数组内的单条目生成稳定的分组键
  if (classification.detailedOwner === "herdr") return "herdr"; // herdr 固定归入 herdr 组
  if (classification.detailedOwner === "user") return "user"; // user 固定归入 user 组
  if (classification.detailedOwner === "personal-core") return "personal-core"; // personal-core 独立分组
  if (classification.detailedOwner === "paseo") return "paseo"; // paseo 独立分组
  if (isPlainObject(item)) { // external-unknown 若含显式来源名则细分展示便于定位
    for (const key of ["_source", "source", "owner"] as const) {
      const val = item[key];
      if (typeof val === "string" && val.trim().length > 0) {
        return `external:${val.trim()}`;
      }
    }
  }
  return "external-unknown"; // 无显式来源统一归入 external-unknown
}

function deepEqualJson(a: unknown, b: unknown): boolean { // 严格比较两棵 JSON 解析树的结构、键值与顺序是否 100% 相同
  if (a === b) return true; // 原始值严格相等
  if (typeof a !== typeof b || a === null || b === null) return false; // 类型或 null 不一致
  if (Array.isArray(a) || Array.isArray(b)) { // 数组逐位顺序比较
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false; // 键数量必须相同
  for (let i = 0; i < keysA.length; i += 1) { // 保持键名、顺序与对应值一致
    if (keysA[i] !== keysB[i]) return false;
    if (!deepEqualJson(objA[keysA[i]!], objB[keysB[i]!])) return false;
  }
  return true;
}

export class CliHooksManager { // 5 CLI 本地 Hooks 扫描、预览、硬锁与安全混存编辑器
  readonly classifier = new HookOwnershipClassifier(); // 复用统一归属分类器
  private readonly fileWriteLocks: FileWriteLockRegistry; // 改动原因：持有跨模块共享物理文件写锁注册表，与 TakeoverTx 串行互斥（T02b-2）；影响范围：cli-hooks.ts

  constructor(private readonly ctx: ModuleContext) { // 注入冻结的 T0 ModuleContext
    this.fileWriteLocks = ctx.fileWriteLocks ?? sharedFileWriteLockRegistry; // 改动原因：优先采用模块上下文注入的共享写锁，默认回退进程级单例（T02b-2）；影响范围：cli-hooks.ts
  }

  private async hasCodexHooksState(): Promise<boolean> { // 只读检测 ~/.codex/config.toml 是否存在 [hooks.state]
    try {
      const raw = await fs.readFile(this.ctx.paths.codexConfigPath(), "utf8"); // 只读读取 TOML
      const parsed = parseToml(raw) as Record<string, unknown>; // 解析 TOML
      const hooks = parsed.hooks; // 提取 hooks 表
      return isPlainObject(hooks) && "state" in hooks; // 存在 [hooks.state] 即返回 true
    } catch {
      return false; // 文件缺失或不可解析时不阻断 hooks 扫描
    }
  }

  private async scanAgyGroups(): Promise<CliHookGroupView[]> { // 只读扫描 AGY ~/.gemini/config/hooks.json（按顶层来源键分组）
    const filePath = this.ctx.paths.agyHooksConfigPath(); // 解析 AGY hooks.json 路径
    const readRes = await readJsonFileReadOnly(filePath); // 只读解析
    if (readRes.kind !== "ok" || !readRes.data) return []; // 缺失或损坏时返回空列表（写操作会单独报 PARSE_ERROR）

    const groups: CliHookGroupView[] = []; // 收集分组视图
    for (const [key, val] of Object.entries(readRes.data)) { // 遍历顶层键保持原始顺序
      if (key.startsWith("$") || (!isPlainObject(val) && !Array.isArray(val))) continue; // 跳过 $schema 等非钩子标量字段
      const cls = this.classifier.classify({ targetId: "agy", groupKey: key, entry: val }); // 判定该顶层组归属与锁定态
      const entries: Array<Record<string, unknown>> = []; // 扁平化展示条目
      if (Array.isArray(val)) { // 兼容数组形态组
        val.forEach((item, idx) => {
          entries.push(
            isPlainObject(item)
              ? { ...structuredClone(item), __index: idx }
              : { value: structuredClone(item), __index: idx },
          );
        });
      } else { // 标准事件映射对象形态 { PreInvocation: [...], PreToolUse: [...] }
        for (const [eventName, eventItems] of Object.entries(val)) {
          if (!Array.isArray(eventItems)) continue; // 非事件数组元数据保留在原对象中
          eventItems.forEach((item, idx) => {
            if (isPlainObject(item)) {
              entries.push({ ...structuredClone(item), event: eventName, __event: eventName, __index: idx });
            } else {
              entries.push({ event: eventName, value: structuredClone(item), __event: eventName, __index: idx });
            }
          });
        }
      }
      groups.push({
        groupId: `agy:${key}`,
        targetId: "agy",
        filePath,
        owner: cls.rpcOwner,
        locked: cls.locked,
        ...(cls.reason ? { reason: cls.reason } : {}),
        entries: this.ctx.redactor.redactUnknown(entries),
      });
    }
    return groups; // 返回 AGY 全部组
  }

  private async scanEventMapFileGroups( // 只读扫描按事件数组混存的 hooks 文件（Codex hooks.json 与 Claude settings.json）
    targetId: "codex" | "claude",
    filePath: string,
    extraNote?: string,
  ): Promise<CliHookGroupView[]> {
    const readRes = await readJsonFileReadOnly(filePath); // 只读解析 JSON
    if (readRes.kind !== "ok" || !readRes.data) return []; // 缺失或语法错不写盘
    const hooksRoot = readRes.data.hooks; // 提取顶层 hooks 事件映射表
    if (!isPlainObject(hooksRoot)) return []; // 无 hooks 对象返回空

    const bucketMap = new Map< // 按 groupKey 聚合同属一组的所有事件条目
      string,
      {
        cls: HookClassificationResult;
        entries: Array<Record<string, unknown>>;
      }
    >();

    for (const [eventName, rawList] of Object.entries(hooksRoot)) { // 遍历每个事件键
      if (!Array.isArray(rawList)) continue; // 跳过非数组配置项
      rawList.forEach((item, idx) => { // 逐项分类（同一事件数组内可能混存 H / U / X）
        const cls = this.classifier.classify({ targetId, entry: item }); // 判定单条目归属
        const gKey = eventGroupKeyForItem(item, cls); // 计算分组键
        let bucket = bucketMap.get(gKey);
        if (!bucket) {
          bucket = { cls, entries: [] };
          bucketMap.set(gKey, bucket);
        }
        const cloned = isPlainObject(item)
          ? { ...structuredClone(item), __event: eventName, __index: idx }
          : { value: structuredClone(item), __event: eventName, __index: idx };
        bucket.entries.push(cloned); // 保存含事件与原始下标的条目副本
      });
    }

    const groups: CliHookGroupView[] = []; // 汇总输出组列表
    for (const [gKey, bucket] of bucketMap.entries()) {
      const combinedReason = [bucket.cls.reason, extraNote].filter(Boolean).join("；"); // 拼接锁原因与 Codex [hooks.state] 提醒
      groups.push({
        groupId: `${targetId}:${gKey}`,
        targetId,
        filePath,
        owner: bucket.cls.rpcOwner,
        locked: bucket.cls.locked,
        ...(combinedReason ? { reason: combinedReason } : {}),
        entries: this.ctx.redactor.redactUnknown(bucket.entries),
      });
    }
    return groups;
  }

  private async scanPiGroups(): Promise<CliHookGroupView[]> { // 只读扫描 Pi ~/.pi/agent/extensions/ 独立扩展脚本（全量物理只读）
    const extDir = this.ctx.paths.piExtensionsDir(); // 扩展目录路径
    let names: string[];
    try {
      names = await fs.readdir(extDir); // 列出扩展文件
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return []; // 目录不存在返回空
      return [];
    }

    const groups: CliHookGroupView[] = [];
    for (const name of names.sort()) { // 按文件名稳定排序
      if (!name.endsWith(".ts") && !name.endsWith(".js") && !name.endsWith(".mjs")) continue; // 仅识别扩展脚本文件
      const fullPath = path.join(extDir, name); // 扩展文件绝对路径
      let rawContent = "";
      try {
        const stat = await fs.lstat(fullPath); // 跳过子目录
        if (!stat.isFile() && !stat.isSymbolicLink()) continue;
        rawContent = await fs.readFile(fullPath, "utf8"); // 只读读取脚本头用于识别 HERDR_INTEGRATION_ID
      } catch {
        continue;
      }
      const cls = this.classifier.classify({ targetId: "pi", fileName: name, rawContent }); // 归属判定（Pi 必返回 locked=true）
      groups.push({
        groupId: `pi:${name}`,
        targetId: "pi",
        filePath: fullPath,
        owner: cls.rpcOwner,
        locked: true, // Pi 独立扩展文件物理只读硬锁
        ...(cls.reason ? { reason: cls.reason } : {}),
        entries: [
          {
            fileName: name,
            readOnly: true,
            integrationHeader: this.ctx.redactor.redactString(rawContent.split("\n").slice(0, 3).join(" | ")),
          },
        ],
      });
    }
    return groups;
  }

  private async scanOpenCodeGroups(): Promise<CliHookGroupView[]> { // 只读扫描 OpenCode ~/.config/opencode/cli.json plugins 数组
    const filePath = this.ctx.paths.opencodeCliConfigPath(); // cli.json 路径
    const readRes = await readJsonFileReadOnly(filePath); // 只读解析
    if (readRes.kind !== "ok" || !readRes.data) return [];
    const plugins = readRes.data.plugins; // 读取 plugins 数组
    if (!Array.isArray(plugins)) return [];

    const bucketMap = new Map<string, { cls: HookClassificationResult; entries: Array<Record<string, unknown>> }>();
    plugins.forEach((item, idx) => { // 逐项分类 plugins 条目（识别 "./herdr-opencode"）
      const cls = this.classifier.classify({ targetId: "opencode", entry: item });
      const gKey =
        cls.detailedOwner === "herdr"
          ? "herdr"
          : cls.detailedOwner === "user"
            ? "user"
            : cls.detailedOwner === "personal-core"
              ? "personal-core"
              : "external-unknown";
      let bucket = bucketMap.get(gKey);
      if (!bucket) {
        bucket = { cls, entries: [] };
        bucketMap.set(gKey, bucket);
      }
      if (isPlainObject(item)) {
        bucket.entries.push({ ...structuredClone(item), __index: idx });
      } else {
        bucket.entries.push({ plugin: structuredClone(item), __index: idx, __wasString: typeof item === "string" });
      }
    });

    const groups: CliHookGroupView[] = [];
    for (const [gKey, bucket] of bucketMap.entries()) {
      groups.push({
        groupId: `opencode:${gKey}`,
        targetId: "opencode",
        filePath,
        owner: bucket.cls.rpcOwner,
        locked: bucket.cls.locked,
        ...(bucket.cls.reason ? { reason: bucket.cls.reason } : {}),
        entries: this.ctx.redactor.redactUnknown(bucket.entries),
      });
    }
    return groups;
  }

  async listGroups(): Promise<CliHookGroupView[]> { // 聚合只读扫描全部 5 CLI 本地 Hooks（严格 0 磁盘写入）
    const codexHasState = await this.hasCodexHooksState(); // 检测 Codex [hooks.state]
    const codexNote = codexHasState ? CODEX_HOOKS_STATE_NOTICE : undefined;
    const [agy, codex, claude, pi, opencode] = await Promise.all([
      this.scanAgyGroups(),
      this.scanEventMapFileGroups("codex", this.ctx.paths.codexHooksConfigPath(), codexNote),
      this.scanEventMapFileGroups("claude", this.ctx.paths.claudeSettingsPath()),
      this.scanPiGroups(),
      this.scanOpenCodeGroups(),
    ]);
    return [...agy, ...codex, ...claude, ...pi, ...opencode]; // 按固定 5 CLI 顺序输出
  }

  private createHookEditOpId(targetId: CliHookTargetId): string { // 生成唯一 hook_edit 快照操作 ID
    return `hook-edit-${targetId}-${crypto.randomBytes(4).toString("hex")}`;
  }

  private getCurrentPort(): number { // 获取当前端口元数据供 Takeover Snapshot 记录
    const status = this.ctx.getRuntimeStatus();
    return status.activePort ?? status.configuredPort;
  }

  private resolveTargetFilePath(targetId: CliHookTargetId): string | null { // 改动原因：统一解析可写 CLI 目标配置文件路径，Pi 物理只读返回 null（T02b-2）；影响范围：cli-hooks.ts
    if (targetId === "agy") return this.ctx.paths.agyHooksConfigPath();
    if (targetId === "codex") return this.ctx.paths.codexHooksConfigPath();
    if (targetId === "claude") return this.ctx.paths.claudeSettingsPath();
    if (targetId === "opencode") return this.ctx.paths.opencodeCliConfigPath();
    return null;
  }

  private evaluateProtectionPolicy(params: { // 改动原因：抽取预览与双写入口共用的只读硬锁保护裁决（T02b-2 / CONTRACT-006）；影响范围：cli-hooks.ts
    targetId: CliHookTargetId;
    groupId: string;
    nextEntries: Array<Record<string, unknown>>;
    matched?: CliHookGroupView;
  }): { ok: true } | { ok: false; code: string; message: string } {
    const { targetId, groupId, nextEntries, matched } = params;
    // 1) Pi 独立扩展文件物理只读硬锁：无论 groupId 为何，一律零写盘硬拒绝
    if (targetId === "pi") {
      return {
        ok: false,
        code: "PROTECTED_HOOK_LOCKED",
        message: "Pi 独立扩展文件（含 herdr-agent-state.ts）为物理只读受保护资源，拒绝编辑或删除",
      };
    }

    // 2) 未扫描到且名称带有受保护关键字时直接按受保护组硬拒绝
    if (!matched) {
      if (groupId.toLowerCase().includes("herdr") || groupId.toLowerCase().includes("external") || groupId.toLowerCase().includes("paseo")) {
        return {
          ok: false,
          code: "PROTECTED_HOOK_LOCKED",
          message: `受保护钩子组 ${groupId} 已锁定，禁止编辑或删除`,
        };
      }
    } else if (matched.locked || matched.owner === "herdr" || matched.owner === "external-unknown") { // 双重核对锁定态与归属
      return {
        ok: false,
        code: "PROTECTED_HOOK_LOCKED",
        message: `钩子组 ${groupId}（归属 ${matched.owner}）已启用只读硬锁，严禁编辑或删除`,
      };
    }

    // 3) 拒绝在用户组更新载荷中夹带 herdr 或 paseo 受保护特征，防止跨组污染
    for (const incoming of nextEntries) {
      const incomingCls = this.classifier.classify({ targetId, entry: incoming });
      if (incomingCls.detailedOwner === "herdr" || incomingCls.detailedOwner === "paseo") {
        return {
          ok: false,
          code: "PROTECTED_HOOK_LOCKED",
          message: `禁止在用户组 ${groupId} 中写入受保护归属（${incomingCls.detailedOwner}）特征条目`,
        };
      }
    }

    return { ok: true };
  }

  private async planCliGroupTargetDoc(params: { // 改动原因：抽取预览与提交共用的目标文档只读计算逻辑（T02b-2 / CONTRACT-006）；影响范围：cli-hooks.ts
    targetId: CliHookTargetId;
    filePath: string;
    groupId: string;
    nextEntries: Array<Record<string, unknown>>;
    preloadedRead?: JsonFileRead;
  }): Promise<
    | {
        ok: true;
        filePath: string;
        beforeText: string;
        fileSha256: string;
        mode: number | null;
        nextDoc: Record<string, unknown>;
        nextText: string;
      }
    | { ok: false; code: string; message: string }
  > {
    const { targetId, filePath, groupId, nextEntries } = params;
    const readRes = params.preloadedRead ?? (await readJsonFileReadOnly(filePath));
    if (readRes.kind !== "ok" || !readRes.data || readRes.rawText === null || readRes.fileSha256 === null) {
      return { ok: false, code: "PARSE_ERROR", message: readRes.error ?? `${targetId} 配置文件缺失或语法损坏` };
    }

    let nextDocRes: { ok: true; nextDoc: Record<string, unknown> } | { ok: false; code: string; message: string };
    if (targetId === "agy") {
      nextDocRes = this.buildAgyNextDoc(readRes.data, groupId, nextEntries);
    } else if (targetId === "codex" || targetId === "claude") {
      nextDocRes = this.buildEventMapNextDoc(targetId, readRes.data, groupId, nextEntries);
    } else if (targetId === "opencode") {
      nextDocRes = this.buildOpenCodeNextDoc(readRes.data, groupId, nextEntries);
    } else {
      return { ok: false, code: "HOOK_GROUP_NOT_FOUND", message: `不支持的目标: ${String(targetId)}` };
    }

    if (!nextDocRes.ok) {
      return nextDocRes;
    }

    return {
      ok: true,
      filePath,
      beforeText: readRes.rawText,
      fileSha256: readRes.fileSha256,
      mode: readRes.mode,
      nextDoc: nextDocRes.nextDoc,
      nextText: `${JSON.stringify(nextDocRes.nextDoc, null, 2)}\n`,
    };
  }

  /**
   * B1b：校验新建分组是否严格满足仅允许 owner === "user" 且不触碰任何受保护组（herdr / external-unknown / paseo / Pi）。
   */
  private evaluateCreateGroupPolicy(params: {
    targetId: CliHookTargetId;
    groupId: string;
    nextEntries: Array<Record<string, unknown>>;
  }): { ok: true; groupKey: string } | { ok: false; code: string; message: string } {
    const { targetId, groupId, nextEntries } = params;
    if (targetId === "pi") {
      return {
        ok: false,
        code: "PROTECTED_HOOK_LOCKED",
        message: "Pi 独立扩展文件（含 herdr-agent-state.ts）为物理只读受保护资源，禁止新建或编辑",
      };
    }

    const prefix = `${targetId}:`;
    const groupKey = groupId.startsWith(prefix) ? groupId.slice(prefix.length).trim() : "";
    const lowerGroupId = groupId.toLowerCase();
    if (lowerGroupId.includes("herdr") || lowerGroupId.includes("external") || lowerGroupId.includes("paseo")) {
      return {
        ok: false,
        code: "PROTECTED_HOOK_LOCKED",
        message: `受保护钩子组 ${groupId} 禁止通过新建入口创建或修改`,
      };
    }

    // 仅允许明确归属 user 的分组（例如 codex:user / claude:user / agy:user / opencode:user）
    if (!groupKey) {
      return {
        ok: false,
        code: "INVALID_USER_GROUP",
        message: `新建钩子组 ID 必须采用 "${targetId}:user" 格式`,
      };
    }
    const keyCls = this.classifier.classify({ targetId, groupKey });
    if (keyCls.locked || keyCls.detailedOwner !== "user" || keyCls.rpcOwner !== "user") {
      return {
        ok: false,
        code: keyCls.locked ? "PROTECTED_HOOK_LOCKED" : "INVALID_USER_GROUP",
        message: `仅允许新建 owner 为 user 的受管分组，已拒绝 ${groupId}`,
      };
    }

    // 拒绝在新建载荷中夹带 herdr / paseo 受保护特征或指向非 user 归属的显式来源字段（_source / source / owner / group）
    for (const incoming of nextEntries) {
      const incomingCls = this.classifier.classify({ targetId, entry: incoming });
      if (incomingCls.detailedOwner === "herdr" || incomingCls.detailedOwner === "paseo") {
        return {
          ok: false,
          code: "PROTECTED_HOOK_LOCKED",
          message: `禁止在新建用户组 ${groupId} 中写入受保护归属（${incomingCls.detailedOwner}）特征条目`,
        };
      }
      const explicitErr = this.rejectNonUserExplicitOwnershipFields(targetId, groupId, incoming);
      if (explicitErr) {
        return explicitErr;
      }
    }

    return { ok: true, groupKey };
  }

  /**
   * 校验条目上显式传入的 _source / source / owner / group 字段不得指向非 user 归属（防写盘后变死锁 external-unknown 或污染受保护组）。
   */
  private rejectNonUserExplicitOwnershipFields(
    targetId: CliHookTargetId,
    groupId: string,
    entry: Record<string, unknown>,
  ): { ok: false; code: string; message: string } | null {
    for (const key of ["_source", "source", "owner", "group"] as const) {
      const raw = entry[key];
      if (typeof raw === "string" && raw.trim().length > 0) {
        const fieldCls = this.classifier.classify({ targetId, groupKey: raw.trim() });
        if (fieldCls.locked || fieldCls.detailedOwner !== "user") {
          return {
            ok: false,
            code: "PROTECTED_HOOK_LOCKED",
            message: `禁止在新建用户组 ${groupId} 中夹带非 user 归属字段 ${key}="${raw.trim()}"`,
          };
        }
      }
    }
    return null;
  }

  /**
   * B1b：规划新建 user 组的目标文档（支持配置文件原本缺失或已存在且含 herdr/external-unknown 受保护组场景，100% 保留既有受保护条目）。
   */
  private async planCreateCliGroupTargetDoc(params: {
    targetId: CliHookTargetId;
    filePath: string;
    groupId: string;
    groupKey: string;
    nextEntries: Array<Record<string, unknown>>;
    preloadedRead?: JsonFileRead;
  }): Promise<
    | {
        ok: true;
        filePath: string;
        existed: boolean;
        beforeText: string;
        fileSha256: string | null;
        mode: number | null;
        nextDoc: Record<string, unknown>;
        nextText: string;
      }
    | { ok: false; code: string; message: string }
  > {
    const { targetId, filePath, groupId, groupKey, nextEntries } = params;
    const readRes = params.preloadedRead ?? (await readJsonFileReadOnly(filePath));
    if (readRes.kind === "parse_error") {
      return { ok: false, code: "PARSE_ERROR", message: readRes.error ?? `${targetId} 配置文件语法损坏` };
    }

    const existed = readRes.kind === "ok" && readRes.data !== null;
    const baseData: Record<string, unknown> = existed ? structuredClone(readRes.data!) : {};
    const beforeText = existed && readRes.rawText !== null ? readRes.rawText : "";
    const fileSha256 = existed ? readRes.fileSha256 : null;

    let nextDocRes: { ok: true; nextDoc: Record<string, unknown> } | { ok: false; code: string; message: string };
    if (targetId === "agy") {
      nextDocRes = this.buildAgyCreateDoc(baseData, groupKey, nextEntries);
    } else if (targetId === "codex" || targetId === "claude") {
      nextDocRes = this.buildEventMapCreateDoc(targetId, baseData, groupKey, nextEntries);
    } else if (targetId === "opencode") {
      nextDocRes = this.buildOpenCodeCreateDoc(baseData, groupKey, nextEntries);
    } else {
      return { ok: false, code: "HOOK_GROUP_NOT_FOUND", message: `不支持的目标: ${String(targetId)}` };
    }

    if (!nextDocRes.ok) {
      return nextDocRes;
    }

    return {
      ok: true,
      filePath,
      existed,
      beforeText,
      fileSha256,
      mode: readRes.mode,
      nextDoc: nextDocRes.nextDoc,
      nextText: `${JSON.stringify(nextDocRes.nextDoc, null, 2)}\n`,
    };
  }

  private buildAgyCreateDoc( // B1b：AGY hooks.json 新建 user 顶层键，绝不覆盖已有键且 100% 保留原有受保护键
    origData: Record<string, unknown>,
    groupKey: string,
    nextEntries: Array<Record<string, unknown>>,
  ): { ok: true; nextDoc: Record<string, unknown> } | { ok: false; code: string; message: string } {
    if (groupKey in origData) {
      return { ok: false, code: "HOOK_GROUP_ALREADY_EXISTS", message: `AGY hooks.json 已存在用户组 ${groupKey}` };
    }
    const nextDoc = structuredClone(origData);
    const rebuilt: Record<string, unknown> = {};
    for (const item of nextEntries) {
      const eventName =
        typeof item.__event === "string" && item.__event.length > 0
          ? item.__event
          : typeof item.event === "string" && item.event.length > 0
            ? item.event
            : "PreToolUse";
      const cleaned = stripInternalKeys(item);
      delete cleaned.event;
      const explicitErr = this.rejectNonUserExplicitOwnershipFields("agy", `agy:${groupKey}`, cleaned);
      if (explicitErr) {
        return explicitErr;
      }
      const cls = this.classifier.classify({ targetId: "agy", groupKey, entry: cleaned });
      if (cls.locked || cls.detailedOwner !== "user") {
        return {
          ok: false,
          code: "PROTECTED_HOOK_LOCKED",
          message: `拒绝写入非受管 user 归属 AGY 条目（检测归属：${cls.detailedOwner}）`,
        };
      }
      if (!Array.isArray(rebuilt[eventName])) {
        rebuilt[eventName] = [];
      }
      (rebuilt[eventName] as unknown[]).push(cleaned);
    }
    nextDoc[groupKey] = rebuilt;

    for (const [k, origVal] of Object.entries(origData)) {
      if (!deepEqualJson(nextDoc[k], origVal)) {
        return { ok: false, code: "PROTECTED_HOOK_LOCKED", message: `结构保真校验失败：检测到原有键 ${k} 发生意外变动` };
      }
    }
    return { ok: true, nextDoc };
  }

  private buildEventMapCreateDoc( // B1b：Codex/Claude 混存文件新建 user 组（只追加不破坏原有 herdr / external-unknown 条目）
    targetId: "codex" | "claude",
    origData: Record<string, unknown>,
    groupKey: string,
    nextEntries: Array<Record<string, unknown>>,
  ): { ok: true; nextDoc: Record<string, unknown> } | { ok: false; code: string; message: string } {
    if ("hooks" in origData && origData.hooks !== undefined && !isPlainObject(origData.hooks)) {
      return { ok: false, code: "PARSE_ERROR", message: `${targetId} 配置文件 hooks 字段必须为对象` };
    }

    const origHooks: Record<string, unknown> = isPlainObject(origData.hooks) ? origData.hooks : {};
    // 复核原文件是否已存在目标用户组条目，存在则严格拒绝
    for (const rawList of Object.values(origHooks)) {
      if (!Array.isArray(rawList)) continue;
      for (const origItem of rawList) {
        const cls = this.classifier.classify({ targetId, entry: origItem });
        if (eventGroupKeyForItem(origItem, cls) === groupKey) {
          return {
            ok: false,
            code: "HOOK_GROUP_ALREADY_EXISTS",
            message: `${targetId} 配置文件已存在用户钩子组 ${targetId}:${groupKey}`,
          };
        }
      }
    }

    const nextDoc = structuredClone(origData);
    const nextHooks: Record<string, unknown> = isPlainObject(nextDoc.hooks)
      ? (nextDoc.hooks as Record<string, unknown>)
      : {};
    nextDoc.hooks = nextHooks;

    for (const item of nextEntries) {
      const eventName =
        typeof item.__event === "string" && item.__event.length > 0
          ? item.__event
          : typeof item.event === "string" && item.event.length > 0
            ? item.event
            : "PreToolUse";
      const clean = stripInternalKeys(item);
      const explicitErr = this.rejectNonUserExplicitOwnershipFields(targetId, `${targetId}:${groupKey}`, clean);
      if (explicitErr) {
        return explicitErr;
      }
      const hasExplicitOwnerKey = (["_source", "source", "owner", "group"] as const).some(
        (key) => typeof clean[key] === "string" && (clean[key] as string).trim().length > 0,
      );
      if (!hasExplicitOwnerKey) {
        clean._source = groupKey; // 显式标记归属 user，避免写回后被误判为 external-unknown
      }
      // 写前强校验：每条待落盘条目必须唯一归属未锁定的目标 user 组
      const cleanCls = this.classifier.classify({ targetId, entry: clean });
      if (cleanCls.locked || cleanCls.detailedOwner !== "user" || eventGroupKeyForItem(clean, cleanCls) !== groupKey) {
        return {
          ok: false,
          code: "PROTECTED_HOOK_LOCKED",
          message: `拒绝写入非受管 user 归属条目（检测归属：${cleanCls.detailedOwner}）`,
        };
      }
      if (!Array.isArray(nextHooks[eventName])) {
        nextHooks[eventName] = [];
      }
      (nextHooks[eventName] as unknown[]).push(clean);
    }

    // 写前结构保真自检：覆盖原有及新增全部事件键，核对受保护条目 100% 未发生变动或新增漂移
    const allEventNames = new Set([...Object.keys(origHooks), ...Object.keys(nextHooks)]);
    for (const eventName of allEventNames) {
      const origRaw = Array.isArray(origHooks[eventName]) ? (origHooks[eventName] as unknown[]) : [];
      const nextRaw = Array.isArray(nextHooks[eventName]) ? (nextHooks[eventName] as unknown[]) : [];
      const origProtected = origRaw.filter(
        (it) => eventGroupKeyForItem(it, this.classifier.classify({ targetId, entry: it })) !== groupKey,
      );
      const nextProtected = nextRaw.filter(
        (it) => eventGroupKeyForItem(it, this.classifier.classify({ targetId, entry: it })) !== groupKey,
      );
      if (!deepEqualJson(origProtected, nextProtected)) {
        return { ok: false, code: "PROTECTED_HOOK_LOCKED", message: `结构保真校验失败：事件 ${eventName} 下的受保护条目发生偏移` };
      }
    }

    return { ok: true, nextDoc };
  }

  private buildOpenCodeCreateDoc( // B1b：OpenCode cli.json 新建 user 插件条目（仅追加，保留 "./herdr-opencode" 与外部插件原位不变）
    origData: Record<string, unknown>,
    groupKey: string,
    nextEntries: Array<Record<string, unknown>>,
  ): { ok: true; nextDoc: Record<string, unknown> } | { ok: false; code: string; message: string } {
    if ("plugins" in origData && origData.plugins !== undefined && !Array.isArray(origData.plugins)) {
      return { ok: false, code: "PARSE_ERROR", message: "OpenCode cli.json 的 plugins 字段必须为数组" };
    }
    const origPlugins = Array.isArray(origData.plugins) ? origData.plugins : [];
    for (const origItem of origPlugins) {
      const cls = this.classifier.classify({ targetId: "opencode", entry: origItem });
      if (cls.detailedOwner === groupKey) {
        return {
          ok: false,
          code: "HOOK_GROUP_ALREADY_EXISTS",
          message: `OpenCode cli.json 已存在用户插件组 opencode:${groupKey}`,
        };
      }
    }

    const nextDoc = structuredClone(origData);
    const rebuiltPlugins = structuredClone(origPlugins);
    for (const item of nextEntries) {
      const wasString = item.__wasString === true;
      const cleaned = stripInternalKeys(item);
      let candidate: unknown;
      if (wasString && typeof cleaned.plugin === "string") {
        candidate = cleaned.plugin;
      } else {
        const explicitErr = this.rejectNonUserExplicitOwnershipFields("opencode", `opencode:${groupKey}`, cleaned);
        if (explicitErr) {
          return explicitErr;
        }
        const hasExplicitOwnerKey = (["_source", "source", "owner", "group"] as const).some(
          (key) => typeof cleaned[key] === "string" && (cleaned[key] as string).trim().length > 0,
        );
        if (!hasExplicitOwnerKey) {
          cleaned._source = groupKey;
        }
        candidate = cleaned;
      }
      const cls = this.classifier.classify({ targetId: "opencode", entry: candidate });
      if (cls.locked || cls.detailedOwner !== "user" || cls.detailedOwner !== groupKey) {
        return {
          ok: false,
          code: "PROTECTED_HOOK_LOCKED",
          message: `拒绝写入非受管 user 归属 OpenCode 条目（检测归属：${cls.detailedOwner}）`,
        };
      }
      rebuiltPlugins.push(candidate);
    }
    nextDoc.plugins = rebuiltPlugins;

    const origProtected = origPlugins.filter(
      (it) => this.classifier.classify({ targetId: "opencode", entry: it }).detailedOwner !== groupKey,
    );
    const nextProtected = rebuiltPlugins.filter(
      (it) => this.classifier.classify({ targetId: "opencode", entry: it }).detailedOwner !== groupKey,
    );
    if (!deepEqualJson(origProtected, nextProtected)) {
      return { ok: false, code: "PROTECTED_HOOK_LOCKED", message: "结构保真校验失败：OpenCode 受保护插件发生意外变动" };
    }

    return { ok: true, nextDoc };
  }

  async previewCliGroup(params: { // 改动原因：实现 pcc.hooks.preview_cli_group 保存前结构化 Diff 预览并生成文件哈希与载荷摘要（严格零写盘，B1b 平滑支持 create 动作）；影响范围：cli-hooks.ts
    groupId: string;
    targetId: CliHookTargetId;
    entries: Array<Record<string, unknown>>;
    action?: CliHookPreviewAction;
  }): Promise<CliHookPreviewResult> {
    const { groupId, targetId } = params;
    const effectiveAction = params.action ?? "update";
    const nextEntries = effectiveAction === "delete" ? [] : params.entries;

    const filePath = this.resolveTargetFilePath(targetId);
    if (!filePath) {
      return {
        ok: false,
        code: "PROTECTED_HOOK_LOCKED",
        message: "Pi 独立扩展文件（含 herdr-agent-state.ts）为物理只读受保护资源，拒绝编辑或删除",
      };
    }

    // B1b：create 分支兼容缺失配置文件或无 user 组的混存文件预览（对既有 update/delete 100% 保持原路径不变）
    if (effectiveAction === "create") {
      const createPolicy = this.evaluateCreateGroupPolicy({ targetId, groupId, nextEntries });
      if (!createPolicy.ok) {
        return createPolicy;
      }

      const allGroups = await this.listGroups();
      const existingGroup = allGroups.find((g) => g.groupId === groupId && g.targetId === targetId);
      if (existingGroup) {
        return {
          ok: false,
          code: "HOOK_GROUP_ALREADY_EXISTS",
          message: `目标 ${targetId} 已存在钩子组 ${groupId}，请改用更新入口`,
        };
      }

      const plan = await this.planCreateCliGroupTargetDoc({
        targetId,
        filePath,
        groupId,
        groupKey: createPolicy.groupKey,
        nextEntries,
      });
      if (!plan.ok) {
        return plan;
      }

      const expectedFileSha256 = plan.fileSha256 ?? "";
      const previewDigest = computeHookPreviewDigest({
        targetId,
        groupId,
        action: "create",
        entries: params.entries,
        expectedFileSha256,
      });
      const file = buildPreviewFileDiff({
        path: plan.filePath,
        existed: plan.existed,
        willCreate: !plan.existed,
        beforeText: plan.beforeText,
        afterText: plan.nextText,
        redactor: this.ctx.redactor,
      });

      return {
        ok: true,
        allowed: true,
        file,
        expectedFileSha256,
        previewDigest,
      };
    }

    const allGroups = await this.listGroups();
    const matched = allGroups.find((g) => g.groupId === groupId && g.targetId === targetId);
    const policy = this.evaluateProtectionPolicy({ targetId, groupId, nextEntries, matched });
    if (!policy.ok) {
      return policy;
    }
    if (!matched) {
      return {
        ok: false,
        code: "HOOK_GROUP_NOT_FOUND",
        message: `未找到目标 ${targetId} 下的钩子组 ${groupId}`,
      };
    }

    const plan = await this.planCliGroupTargetDoc({ targetId, filePath, groupId, nextEntries });
    if (!plan.ok) {
      return plan;
    }

    const expectedFileSha256 = plan.fileSha256;
    const previewDigest = computeHookPreviewDigest({
      targetId,
      groupId,
      action: effectiveAction,
      entries: params.entries,
      expectedFileSha256,
    });
    const file = buildPreviewFileDiff({
      path: plan.filePath,
      existed: true,
      willCreate: false,
      beforeText: plan.beforeText,
      afterText: plan.nextText,
      redactor: this.ctx.redactor,
    });

    return {
      ok: true,
      allowed: true,
      file,
      expectedFileSha256,
      previewDigest,
    };
  }

  /**
   * B1b：在跨模块共享物理文件写锁内安全新建空白/无用户组 CLI 的受管 user Hook 组。
   * 强制校验 previewDigest、expectedFileSha256（含缺失文件 null 防竞态）、受保护组硬锁与写前快照。
   */
  async createCliGroup(params: {
    targetId: CliHookTargetId;
    groupId: string;
    entries: Array<Record<string, unknown>>;
    expectedFileSha256?: string | null;
    previewDigest: string;
  }): Promise<CliHookUpdateResult> {
    const { targetId, groupId } = params;
    const filePath = this.resolveTargetFilePath(targetId);
    if (!filePath) {
      return {
        ok: false,
        code: "PROTECTED_HOOK_LOCKED",
        message: "Pi 独立扩展文件（含 herdr-agent-state.ts）为物理只读受保护资源，禁止新建或编辑",
      };
    }

    return this.fileWriteLocks.withLock(filePath, async () => {
      // 1) 仅允许创建 owner === "user" 的受管分组，拒绝受保护组及夹带受保护特征
      const createPolicy = this.evaluateCreateGroupPolicy({
        targetId,
        groupId,
        nextEntries: params.entries,
      });
      if (!createPolicy.ok) {
        return createPolicy;
      }

      // 2) 在写锁内采集真实磁盘锚点并强校验 expectedFileSha256（缺失文件必须精确匹配 null/"" 防并发新建竞态）
      const readRes = await readJsonFileReadOnly(filePath);
      const liveAnchor = readRes.kind === "missing" ? { existed: false, sha256: null } : await readFileAnchor(filePath);
      const liveFileSha256 = readRes.fileSha256 ?? liveAnchor.sha256;
      const expectedAnchor =
        typeof params.expectedFileSha256 === "string" && params.expectedFileSha256.length > 0
          ? params.expectedFileSha256
          : null;

      if (expectedAnchor === null) {
        // 期望原文件不存在：若锁内检测到文件已存在则立即按 PREVIEW_STALE 拒绝
        if (liveAnchor.existed || liveFileSha256 !== null) {
          return {
            ok: false,
            code: "PREVIEW_STALE",
            message: "目标配置文件已存在或被并发创建，请重新预览确认",
          };
        }
      } else if (!liveFileSha256 || liveFileSha256 !== expectedAnchor) {
        return {
          ok: false,
          code: "PREVIEW_STALE",
          message: "目标配置文件在预览后已发生变化，请重新预览确认",
        };
      }

      // 3) 强校验 previewDigest 防止提交载荷与预览内容不一致
      const liveDigest = computeHookPreviewDigest({
        targetId,
        groupId,
        action: "create",
        entries: params.entries,
        expectedFileSha256: expectedAnchor ?? "",
      });
      if (liveDigest !== params.previewDigest) {
        return {
          ok: false,
          code: "PREVIEW_PAYLOAD_MISMATCH",
          message: "提交的新建钩子载荷与预览摘要不一致，请重新预览确认",
        };
      }

      // 4) 核验目标尚无该 user 组（已存在则拒绝，绝不静默覆盖）
      const allGroups = await this.listGroups();
      const existingGroup = allGroups.find((g) => g.groupId === groupId && g.targetId === targetId);
      if (existingGroup) {
        return {
          ok: false,
          code: "HOOK_GROUP_ALREADY_EXISTS",
          message: `目标 ${targetId} 已存在钩子组 ${groupId}，请改用更新入口`,
        };
      }

      // 5) 规划新建文档（含受保护组 100% 结构保真自检）
      const plan = await this.planCreateCliGroupTargetDoc({
        targetId,
        filePath,
        groupId,
        groupKey: createPolicy.groupKey,
        nextEntries: params.entries,
        preloadedRead: readRes,
      });
      if (!plan.ok) {
        return plan;
      }

      // 6) 落写前快照（原文件存在备份原字节，原文件不存在记录 existed=false 支持回滚）并原子写盘
      return this.snapshotAndWrite(targetId, plan.filePath, plan.nextDoc, plan.mode);
    });
  }

  async updateCliGroup(params: { // 受控编辑用户组本地 Hooks（跨模块共享写锁、防漂移/防篡改校验、硬拒绝、混存写前快照与结构保真）
    groupId: string;
    targetId: CliHookTargetId;
    entries: Array<Record<string, unknown>>;
    action?: "update" | "delete";
    expectedFileSha256?: string; // 改动原因：可选预览文件 SHA-256 锚点，锁内不匹配返 PREVIEW_STALE（T02b-2）；影响范围：cli-hooks.ts
    expectedPreviewDigest?: string; // 改动原因：可选预览载荷摘要，同 SHA-256 下载荷不一致返 PREVIEW_PAYLOAD_MISMATCH（T02b-2）；影响范围：cli-hooks.ts
  }): Promise<CliHookUpdateResult> {
    const { groupId, targetId } = params;
    const effectiveAction = params.action ?? "update";
    const nextEntries = effectiveAction === "delete" ? [] : params.entries; // 支持显式 delete 动作

    // 1) Pi 独立扩展文件物理只读硬锁：无论 groupId 为何，一律零写盘硬拒绝
    const filePath = this.resolveTargetFilePath(targetId);
    if (!filePath) {
      return {
        ok: false,
        code: "PROTECTED_HOOK_LOCKED",
        message: "Pi 独立扩展文件（含 herdr-agent-state.ts）为物理只读受保护资源，拒绝编辑或删除",
      };
    }

    // 2) 在跨 TakeoverTx 共享物理文件写锁内完成硬锁判定、锚点/摘要防漂移校验、规划与写盘（T02b-2）
    return this.fileWriteLocks.withLock(filePath, async () => {
      const allGroups = await this.listGroups();
      const matched = allGroups.find((g) => g.groupId === groupId && g.targetId === targetId);
      const policy = this.evaluateProtectionPolicy({ targetId, groupId, nextEntries, matched });
      if (!policy.ok) {
        return policy;
      }

      const readRes = await readJsonFileReadOnly(filePath);
      const liveFileSha256 = readRes.fileSha256 ?? (await readFileAnchor(filePath)).sha256;

      // 优先在物理写锁内比对文件 SHA-256 锚点防漂移（省略保持旧调用方兼容）
      if (params.expectedFileSha256 !== undefined) {
        if (!liveFileSha256 || liveFileSha256 !== params.expectedFileSha256) {
          return {
            ok: false,
            code: "PREVIEW_STALE",
            message: "目标配置文件在预览后已发生变化，请重新预览确认",
          };
        }
      }

      // 同文件 SHA-256 下比对规范载荷摘要，防止提交与预览内容不一致
      if (params.expectedPreviewDigest !== undefined) {
        const anchorSha = params.expectedFileSha256 ?? liveFileSha256 ?? "";
        const liveDigest = computeHookPreviewDigest({
          targetId,
          groupId,
          action: effectiveAction,
          entries: params.entries,
          expectedFileSha256: anchorSha,
        });
        if (liveDigest !== params.expectedPreviewDigest) {
          return {
            ok: false,
            code: "PREVIEW_PAYLOAD_MISMATCH",
            message: "提交的钩子配置载荷与预览摘要不一致，请重新预览确认",
          };
        }
      }

      if (!matched) {
        return {
          ok: false,
          code: "HOOK_GROUP_NOT_FOUND",
          message: `未找到目标 ${targetId} 下的钩子组 ${groupId}`,
        };
      }

      const plan = await this.planCliGroupTargetDoc({
        targetId,
        filePath,
        groupId,
        nextEntries,
        preloadedRead: readRes,
      });
      if (!plan.ok) {
        return plan;
      }

      return this.snapshotAndWrite(targetId, plan.filePath, plan.nextDoc, plan.mode);
    });
  }

  private buildAgyNextDoc( // AGY hooks.json 混存规划：仅替换目标用户顶层键，其余顶层键（含 herdr 与外部键）逐字原样保留
    origData: Record<string, unknown>,
    groupId: string,
    nextEntries: Array<Record<string, unknown>>,
  ): { ok: true; nextDoc: Record<string, unknown> } | { ok: false; code: string; message: string } {
    const groupKey = groupId.slice("agy:".length); // 提取原顶层分组键
    if (!(groupKey in origData)) {
      return { ok: false, code: "HOOK_GROUP_NOT_FOUND", message: `AGY hooks.json 中不存在组 ${groupKey}` };
    }
    const existingGroupVal = origData[groupKey]; // 读取原组形态（对象或数组）
    const nextDoc = structuredClone(origData); // 深拷贝全文件保留所有顶层键及顺序

    if (Array.isArray(existingGroupVal)) { // 原组为数组时直接替换为干净条目数组
      nextDoc[groupKey] = nextEntries.map((item) => stripInternalKeys(item));
    } else if (isPlainObject(existingGroupVal)) { // 原组为事件映射对象时按 event 重新分桶，并保留非数组未知元数据
      const rebuilt: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(existingGroupVal)) {
        if (!Array.isArray(v)) {
          rebuilt[k] = structuredClone(v); // 保留组级非数组未知字段
        }
      }
      for (const item of nextEntries) {
        const eventName =
          typeof item.__event === "string" && item.__event.length > 0
            ? item.__event
            : typeof item.event === "string" && item.event.length > 0
              ? item.event
              : "PreToolUse";
        const cleaned = stripInternalKeys(item);
        delete cleaned.event; // 还原为原 AGY hooks.json 事件桶下不含冗余 event 包装键的结构
        if (!Array.isArray(rebuilt[eventName])) {
          rebuilt[eventName] = [];
        }
        (rebuilt[eventName] as unknown[]).push(cleaned);
      }
      nextDoc[groupKey] = rebuilt;
    }

    // 写前强制核对所有非目标顶层键（含 herdr / external-unknown）100% 未变
    for (const [k, origVal] of Object.entries(origData)) {
      if (k === groupKey) continue;
      if (!deepEqualJson(nextDoc[k], origVal)) {
        return { ok: false, code: "PROTECTED_HOOK_LOCKED", message: `结构保真校验失败：检测到非目标键 ${k} 发生意外变动` };
      }
    }

    return { ok: true, nextDoc };
  }

  private buildEventMapNextDoc( // Codex hooks.json & Claude settings.json 混存规划：同事件数组内手术式替换用户组槽位，受保护条目位置/顺序/未知字段 100% 不变
    targetId: "codex" | "claude",
    origData: Record<string, unknown>,
    groupId: string,
    nextEntries: Array<Record<string, unknown>>,
  ): { ok: true; nextDoc: Record<string, unknown> } | { ok: false; code: string; message: string } {
    const origHooks = origData.hooks;
    if (!isPlainObject(origHooks)) {
      return { ok: false, code: "HOOK_GROUP_NOT_FOUND", message: `${targetId} 配置文件缺少 hooks 对象` };
    }

    const targetGroupKey = groupId.slice(`${targetId}:`.length); // 例如 "user" 或 "personal-core"
    const nextDoc = structuredClone(origData); // 深拷贝保留所有非 hooks 顶层字段（如 Claude env/model、Codex version/unknownRootNote）
    const nextHooks = nextDoc.hooks as Record<string, unknown>;

    // 按事件分桶待写入的新用户条目
    const incomingByEvent = new Map<string, Array<{ preferredIndex?: number; clean: Record<string, unknown> }>>();
    for (const item of nextEntries) {
      const eventName =
        typeof item.__event === "string" && item.__event.length > 0
          ? item.__event
          : typeof item.event === "string" && item.event.length > 0
            ? item.event
            : "PreToolUse";
      const preferredIndex = typeof item.__index === "number" && Number.isInteger(item.__index) ? item.__index : undefined;
      const clean = stripInternalKeys(item);
      if (typeof clean._source !== "string" && typeof clean.source !== "string" && typeof clean.owner !== "string") {
        clean._source = targetGroupKey; // 确保写回条目继续明确归属该用户组，防止降级误锁
      }
      const list = incomingByEvent.get(eventName) ?? [];
      list.push({ preferredIndex, clean });
      incomingByEvent.set(eventName, list);
    }

    // 逐事件数组原位替换属于 targetGroupKey 的槽位，其余受保护条目 100% 原样保留
    const handledEvents = new Set<string>();
    for (const [eventName, rawList] of Object.entries(origHooks)) {
      handledEvents.add(eventName);
      if (!Array.isArray(rawList)) continue;
      const incomingList = [...(incomingByEvent.get(eventName) ?? [])];
      const rebuiltList: unknown[] = [];

      rawList.forEach((origItem, idx) => {
        const cls = this.classifier.classify({ targetId, entry: origItem });
        const itemGroupKey = eventGroupKeyForItem(origItem, cls);
        if (itemGroupKey !== targetGroupKey) {
          rebuiltList.push(structuredClone(origItem)); // 非目标组（herdr / external-unknown / paseo）逐字节结构原样保留
          return;
        }
        // 目标用户组槽位：优先匹配原下标，否则按序消费下一个新条目
        let matchIdx = incomingList.findIndex((cand) => cand.preferredIndex === idx);
        if (matchIdx < 0 && incomingList.length > 0) matchIdx = 0;
        if (matchIdx >= 0) {
          const [picked] = incomingList.splice(matchIdx, 1);
          rebuiltList.push(picked!.clean);
        }
      });

      // 追加该事件下新增的额外用户条目
      for (const extra of incomingList) {
        rebuiltList.push(extra.clean);
      }
      nextHooks[eventName] = rebuiltList;
    }

    // 处理新增的事件名
    for (const [eventName, incomingList] of incomingByEvent.entries()) {
      if (handledEvents.has(eventName)) continue;
      nextHooks[eventName] = incomingList.map((item) => item.clean);
    }

    // 写前结构保真自检：核对所有事件下非目标组受保护条目序列与原文件 100% 一致
    for (const [eventName, origRaw] of Object.entries(origHooks)) {
      if (!Array.isArray(origRaw)) continue;
      const origProtected = origRaw.filter((it) => eventGroupKeyForItem(it, this.classifier.classify({ targetId, entry: it })) !== targetGroupKey);
      const nextRaw = Array.isArray(nextHooks[eventName]) ? (nextHooks[eventName] as unknown[]) : [];
      const nextProtected = nextRaw.filter((it) => eventGroupKeyForItem(it, this.classifier.classify({ targetId, entry: it })) !== targetGroupKey);
      if (!deepEqualJson(origProtected, nextProtected)) {
        return { ok: false, code: "PROTECTED_HOOK_LOCKED", message: `结构保真校验失败：事件 ${eventName} 下的受保护条目发生偏移` };
      }
    }

    return { ok: true, nextDoc };
  }

  private buildOpenCodeNextDoc( // OpenCode cli.json 混存规划：plugins 数组内保留 "./herdr-opencode" 与未知外部插件原位不变
    origData: Record<string, unknown>,
    groupId: string,
    nextEntries: Array<Record<string, unknown>>,
  ): { ok: true; nextDoc: Record<string, unknown> } | { ok: false; code: string; message: string } {
    const origPlugins = origData.plugins;
    if (!Array.isArray(origPlugins)) {
      return { ok: false, code: "HOOK_GROUP_NOT_FOUND", message: "OpenCode cli.json 缺少 plugins 数组" };
    }

    const targetGroupKey = groupId.slice("opencode:".length); // "user" 或 "personal-core"
    const nextDoc = structuredClone(origData); // 保留 theme、keybinds 等所有未知字段

    const incomingQueue = nextEntries.map((item) => {
      const preferredIndex = typeof item.__index === "number" && Number.isInteger(item.__index) ? item.__index : undefined;
      const wasString = item.__wasString === true;
      const cleaned = stripInternalKeys(item);
      const value: unknown = wasString && typeof cleaned.plugin === "string" ? cleaned.plugin : cleaned;
      return { preferredIndex, value };
    });

    const rebuiltPlugins: unknown[] = [];
    origPlugins.forEach((origItem, idx) => {
      const cls = this.classifier.classify({ targetId: "opencode", entry: origItem });
      const itemKey =
        cls.detailedOwner === "herdr"
          ? "herdr"
          : cls.detailedOwner === "user"
            ? "user"
            : cls.detailedOwner === "personal-core"
              ? "personal-core"
              : "external-unknown";
      if (itemKey !== targetGroupKey) {
        rebuiltPlugins.push(structuredClone(origItem)); // 原位 100% 保留 "./herdr-opencode" 与外部未知插件
        return;
      }
      let matchIdx = incomingQueue.findIndex((cand) => cand.preferredIndex === idx);
      if (matchIdx < 0 && incomingQueue.length > 0) matchIdx = 0;
      if (matchIdx >= 0) {
        const [picked] = incomingQueue.splice(matchIdx, 1);
        rebuiltPlugins.push(picked!.value);
      }
    });
    for (const extra of incomingQueue) {
      rebuiltPlugins.push(extra.value);
    }
    nextDoc.plugins = rebuiltPlugins;

    // 写前核对所有非目标组插件顺序与内容 100% 一致
    const origProtected = origPlugins.filter((it) => {
      const d = this.classifier.classify({ targetId: "opencode", entry: it }).detailedOwner;
      return d !== targetGroupKey;
    });
    const nextProtected = rebuiltPlugins.filter((it) => {
      const d = this.classifier.classify({ targetId: "opencode", entry: it }).detailedOwner;
      return d !== targetGroupKey;
    });
    if (!deepEqualJson(origProtected, nextProtected)) {
      return { ok: false, code: "PROTECTED_HOOK_LOCKED", message: "结构保真校验失败：OpenCode 受保护插件发生意外变动" };
    }

    return { ok: true, nextDoc };
  }

  private async snapshotAndWrite( // 统一写前生成 hook_edit Takeover Snapshot + 原子写盘 + 读回合法校验（失败自动回滚）
    targetId: CliHookTargetId,
    filePath: string,
    nextDoc: Record<string, unknown>,
    originalMode: number | null,
  ): Promise<CliHookUpdateResult> {
    const opId = this.createHookEditOpId(targetId); // 生成独立操作 ID
    const manifest = await this.ctx.snapshots.create(targetId, [filePath], {
      opId,
      kind: "hook_edit",
      port: this.getCurrentPort(),
    }); // 写前强制生成不可变 Takeover Snapshot

    const serialized = `${JSON.stringify(nextDoc, null, 2)}\n`; // 格式化 JSON 输出
    try {
      await writeFileAtomic(filePath, serialized, {
        ...this.ctx.fsOptions,
        fileMode: originalMode ?? 0o600,
        opId,
      }); // 受沙箱根守卫保护的原子写盘
      // 读回校验 JSON 合法性
      const verify = await readJsonFileReadOnly(filePath);
      if (verify.kind !== "ok") {
        throw new Error(verify.error ?? "写后 JSON 读回校验失败");
      }
      this.ctx.emitEvent("hooks_changed", `cli_hook_updated:${targetId}:${manifest.snapshotId}`); // 广播脱敏变更事件
      return { ok: true, snapshotId: manifest.snapshotId }; // 返回快照 ID
    } catch (err) {
      await this.ctx.snapshots.restoreFiles(manifest.snapshotId, { opId, isRollback: true }).catch(() => undefined); // 写失败自动回滚至写前快照
      return {
        ok: false,
        code: "HOOK_WRITE_FAILED",
        message: this.ctx.redactor.redactString(`保存用户钩子组失败并已回滚: ${(err as Error)?.message ?? String(err)}`),
      };
    }
  }
}
