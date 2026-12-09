// 引入子进程 execFile 接口（数组传参、禁 shell）以安全调用 launchctl 同步脚本；业务背景：AC-4 零 shell 注入同步；影响范围：syncLaunchctlKeys。
import { execFile } from "node:child_process";
// 引入加密随机模块生成不可预测的同目录临时文件名，配合 O_EXCL 防竞态与符号链接攻击；业务背景：AC-3 原子写盘安全边界；影响范围：writeThresholdEnvFileAtomic。
import crypto from "node:crypto";
// 引入同步文件系统接口，仅在服务端读取与原子回写阈值 .env 文件（绝不进入 client/shared bundle）；业务背景：统一 Hook 与插件阈值配置源；影响范围：服务端环境变量解析与回写模块。
import fs from "node:fs";
// 引入系统主目录接口，用于定位默认阈值文件 ~/.agents/env/context-thresholds.env；业务背景：消除各组件硬编码阈值漂移；影响范围：resolveThresholdEnvFilePath。
import os from "node:os";
// 引入路径工具，用于拼接默认阈值文件路径与展开 ~/ 前缀；业务背景：跨目录稳定解析 .env 路径；影响范围：resolveThresholdEnvFilePath。
import path from "node:path";
// 引入插件配置 schema、默认值与类型，确保环境变量覆盖结果严格满足既有配置契约；业务背景：复用单一配置模型；影响范围：resolveEffectiveSettings。
import {
  contextHandoffSettingsSchema,
  DEFAULT_SETTINGS,
  type ContextHandoffSettings,
} from "../shared/settings";

// 定义阈值合法下界（与 shared/settings.ts Zod schema 保持完全一致）；业务背景：防止误配极小阈值引发死循环接力；影响范围：parseStrictThresholdToken。
export const MIN_THRESHOLD_TOKENS = 10_000;
// 定义阈值合法上界（与 shared/settings.ts Zod schema 保持完全一致）；业务背景：防止异常大值导致阈值保护永久失效；影响范围：parseStrictThresholdToken。
export const MAX_THRESHOLD_TOKENS = 10_000_000;
// 定义十进制阈值数字串最大有效位数（10 位上限），在转换数值前拦截超长纯数字串；业务背景：P1-3 与 Python/Shell 统一有效位数限制并防止 5000 位超长数字字符串触发异常；影响范围：parseStrictThresholdToken。
export const MAX_THRESHOLD_DIGITS = 10;
// 定义 .env 文件路径覆盖环境变量名，支持单测隔离与自定义路径；业务背景：避免单测被宿主 ~/.agents/env/context-thresholds.env 污染；影响范围：resolveThresholdEnvFilePath。
export const AGENT_CTX_ENV_FILE_VAR = "AGENT_CTX_ENV_FILE";
// 定义严格十进制纯整数正则（拒绝空串、负号、小数、科学计数法、下划线及单位后缀）；业务背景：确保畸形配置安全回退而不触发 NaN 或截断；影响范围：parseStrictThresholdToken。
const STRICT_DECIMAL_INT_RE = /^\d+$/;
// 定义 .env 行首可选 export 前缀匹配正则，兼容共享 .env 语法子集；业务背景：P1-3 与 Python/Shell 保持一致的可选 export 写法；影响范围：parseThresholdEnvFileContent。
const EXPORT_PREFIX_RE = /^export\s+/;

// 声明 4 个核心上下文阈值环境变量与插件配置字段的显式白名单映射；业务背景：仅消费 AGENT_CTX_* 阈值项且绝不读取或暴露其他敏感环境变量；影响范围：服务端阈值覆盖解析。
export const AGENT_CTX_THRESHOLD_MAP = {
  // 主 Agent 自动 Handoff 阈值环境变量映射到 mainHandoffTokens；影响范围：主会话接力触发。
  AGENT_CTX_MAIN_HANDOFF_TOKENS: "mainHandoffTokens",
  // 主 Agent 自动 /compact 兜底阈值环境变量映射到 mainCompactTokens；影响范围：主会话压缩兜底。
  AGENT_CTX_MAIN_COMPACT_TOKENS: "mainCompactTokens",
  // 子 Agent 自动 Handoff 阈值环境变量映射到 subHandoffTokens；影响范围：子会话接力触发。
  AGENT_CTX_SUB_HANDOFF_TOKENS: "subHandoffTokens",
  // 子 Agent 自动 /compact 兜底阈值环境变量映射到 subCompactTokens；影响范围：子会话压缩兜底。
  AGENT_CTX_SUB_COMPACT_TOKENS: "subCompactTokens",
} as const;

// 导出允许读取的 4 个阈值环境变量键名联合类型；影响范围：env-thresholds 模块及单测类型检查。
export type ThresholdEnvVar = keyof typeof AGENT_CTX_THRESHOLD_MAP;
// 导出可被环境变量覆盖的 4 个插件设置字段名联合类型；影响范围：envOverrides 类型约束。
export type ThresholdSettingKey = (typeof AGENT_CTX_THRESHOLD_MAP)[ThresholdEnvVar];
// 导出阈值覆盖来源枚举（区分进程环境变量与 .env 文件兜底）；业务背景：便于日志定位生效来源；影响范围：ThresholdOverrideInfo。
export type ThresholdOverrideSource = "process.env" | "env-file";
// 导出阈值分组联合类型（主/子 Agent），与 shared/rpc.ts 保持一致；业务背景：支持按组构建快照与回写；影响范围：ThresholdSnapshot 与 RPC。
export type ThresholdGroup = "main" | "sub";
// 导出单字段最终生效来源类型（含回退至 storedSettings/DEFAULT_SETTINGS 的 plugin-settings）；业务背景：AC-1 来源归类契约；影响范围：buildThresholdSnapshot。
export type ThresholdSource = "process.env" | "env-file" | "plugin-settings";

// 定义单组（主或子）阈值快照结构，含最终值、逐字段来源与漂移标志；业务背景：CONTRACT-CHTS-02；影响范围：ThresholdSnapshot。
export interface ThresholdPairSnapshot {
  // 当前生效的 Handoff 阈值；影响范围：前端回填与运行时判定对齐。
  handoffTokens: number;
  // 当前生效的 /compact 阈值；影响范围：前端回填与运行时判定对齐。
  compactTokens: number;
  // Handoff 字段生效来源；影响范围：混合来源逐项展示。
  handoffSource: ThresholdSource;
  // /compact 字段生效来源；影响范围：混合来源逐项展示。
  compactSource: ThresholdSource;
  // 组内任一键满足 procVal !== null && procVal !== fileVal 时为 true；影响范围：漂移提示横幅。
  hasDrift: boolean;
}

// 定义完整阈值生效快照结构；业务背景：CONTRACT-CHTS-02；影响范围：buildThresholdSnapshot 与 getThresholdSnapshotRpc。
export interface ThresholdSnapshot {
  // 解析后的阈值 .env 绝对路径（禁用文件读取时为 null）；影响范围：路径展示与保存门禁。
  envFilePath: string | null;
  // 主 Agent 生效快照；影响范围：主分组。
  main: ThresholdPairSnapshot;
  // 子 Agent 生效快照；影响范围：子分组。
  sub: ThresholdPairSnapshot;
}

// 定义 launchctl 同步子进程命令执行参数，供默认 execFile 与测试注入 runner 共用；业务背景：DEC-05 测试接缝；影响范围：RunSyncCommand。
export interface RunSyncCommandOptions {
  // 已展开的同步脚本路径；影响范围：execFile 第 1 参数。
  scriptPath: string;
  // 严格数组形式命令行参数（禁止 shell 拼接）；影响范围：execFile 第 2 参数。
  args: string[];
  // 最小白名单子进程环境变量表；影响范围：execFile env 选项。
  env: NodeJS.ProcessEnv;
  // 子进程超时时间（固定 5000ms）；影响范围：execFile timeout 选项。
  timeoutMs: number;
}

// 定义可注入的同步命令执行器签名；业务背景：单测无副作用拦截且零调用真实 launchctl；影响范围：SyncLaunchctlOptions 与 ServerContributionOverrides。
export type RunSyncCommand = (options: RunSyncCommandOptions) => Promise<void>;

// 定义 syncLaunchctlKeys 调用选项，其中 resolvedEnvFilePath 为必填以彻底消除写 A 读 B 漂移；业务背景：CONTRACT-CHTS-02；影响范围：syncLaunchctlKeys。
export interface SyncLaunchctlOptions {
  // 与 writeThresholdEnvFileAtomic 完全一致的已解析 .env 绝对路径（必填）；影响范围：子进程 AGENT_CTX_ENV_FILE。
  resolvedEnvFilePath: string;
  // 可选同步脚本路径（默认 ~/.agents/scripts/apply-context-thresholds-env.sh）；影响范围：测试与生产路径切换。
  applyScriptPath?: string;
  // 可选显式注入的同步状态文件路径（仅显式提供时写入子进程 env）；影响范围：测试与隔离 E2E。
  syncStateFilePath?: string;
  // 可选显式注入的 launchctl 可执行文件路径（仅显式提供时写入子进程 env）；影响范围：测试与隔离 E2E。
  launchctlBin?: string;
  // 可选基础环境变量来源（默认 process.env，仅按白名单摘取 PATH/HOME/USER/TMPDIR）；影响范围：子环境构造。
  baseEnv?: NodeJS.ProcessEnv;
  // 可选自定义同步命令执行器（测试注入无副作用 mock）；影响范围：单测隔离。
  runSyncCommand?: RunSyncCommand;
}

// 定义原子写盘可选文件系统钩子接口，仅用于单测窄范围 EIO/竞态故障注入与 rename 捕获；业务背景：覆盖 TC-CHTS-11/12；影响范围：WriteThresholdEnvFileOptions。
export interface AtomicWriteFsOps {
  // 识别路径自身（含软链节点而非穿透）；影响范围：新建分支与软链识别。
  lstatSync: typeof fs.lstatSync;
  // 解析软链真实目标绝对路径；影响范围：软链目标解析与竞态注入。
  realpathSync: typeof fs.realpathSync;
  // 读取最终目标元数据；影响范围：普通文件/目录/FIFO 校验与权限保留。
  statSync: typeof fs.statSync;
  // 校验目标文件写权限；影响范围：W_OK 门禁。
  accessSync: typeof fs.accessSync;
  // 读取已有文件内容；影响范围：原位更新输入。
  readFileSync: typeof fs.readFileSync;
  // 独占打开临时文件；影响范围：O_EXCL 写入。
  openSync: typeof fs.openSync;
  // 写入临时文件内容；影响范围：临时写 EIO 注入。
  writeFileSync: typeof fs.writeFileSync;
  // 关闭临时文件描述符；影响范围：资源回收。
  closeSync: typeof fs.closeSync;
  // 显式设定权限位抵消 umask；影响范围：权限契约。
  chmodSync: typeof fs.chmodSync;
  // 同目录原子替换目标文件；影响范围：rename 捕获与 EIO 注入。
  renameSync: typeof fs.renameSync;
  // 异常时仅清理本次创建的临时文件；影响范围：故障清理。
  unlinkSync: typeof fs.unlinkSync;
}

// 定义 writeThresholdEnvFileAtomic 可选扩展参数；业务背景：保持 2 参契约兼容同时支持单测 EIO 注入；影响范围：writeThresholdEnvFileAtomic。
export interface WriteThresholdEnvFileOptions {
  // 可选覆盖局部文件系统操作；影响范围：TC-CHTS-12 故障注入。
  fsOps?: Partial<AtomicWriteFsOps>;
}

// 定义 launchctl 子进程允许从父环境摘取的最小系统环境变量白名单；业务背景：绝不透传宿主凭据或非白名单变量；影响范围：syncLaunchctlKeys。
const CHILD_ENV_BASE_ALLOWLIST = ["PATH", "HOME", "USER", "TMPDIR"] as const;
// 定义 launchctl 同步脚本固定超时时间（5000ms）；业务背景：03-tech-spec §4.2 契约；影响范围：syncLaunchctlKeys。
const LAUNCHCTL_SYNC_TIMEOUT_MS = 5_000;
// 定义标准 POSIX errno 错误码匹配正则，确保仅向 UI 暴露受控标准码；业务背景：零敏感信息泄露门禁；影响范围：错误格式化。
const STANDARD_ERRNO_RE = /^[A-Z][A-Z0-9_]{1,24}$/;
// 定义非注释赋值行解析正则（捕获前导空白+可选 export、键名、等号及两侧空白、右侧原值）；业务背景：原位替换保留格式与注释；影响范围：updateThresholdEnvFileContent。
const ENV_ASSIGNMENT_LINE_RE = /^([ \t]*(?:export[ \t]+)?)([A-Za-z_][A-Za-z0-9_]*)([ \t]*=[ \t]*)(.*)$/;

// 定义单个被环境变量覆盖字段的元数据，供调试与安全日志输出；影响范围：resolveEffectiveSettings 返回结构。
export interface ThresholdOverrideInfo {
  // 生效的 AGENT_CTX_* 环境变量名；影响范围：覆盖溯源日志。
  envVar: ThresholdEnvVar;
  // 生效来源（process.env 或 env-file）；影响范围：覆盖优先级排查。
  source: ThresholdOverrideSource;
  // 校验通过后的最终整数 token 阈值；影响范围：合并后设置值。
  value: number;
}

// 定义按配置字段索引的覆盖映射表，未覆盖字段不出现；影响范围：ResolvedEffectiveSettings。
export type ThresholdOverrides = Partial<Record<ThresholdSettingKey, ThresholdOverrideInfo>>;

// 定义 resolveEffectiveSettings 返回结构，包含最终生效配置与覆盖明细；影响范围：handoff-engine 与 index.server。
export interface ResolvedEffectiveSettings {
  // 合并优先级（.env 文件 > process.env > storedSettings > schema 默认值）后的最终生效配置；影响范围：运行时阈值判定。
  settings: ContextHandoffSettings;
  // 本次实际生效的环境变量覆盖字段明细（仅含 AGENT_CTX_*）；影响范围：启动与触发日志。
  envOverrides: ThresholdOverrides;
}

// 缓存白名单条目列表，避免每次回合解析重复构造 Object.entries；影响范围：resolveEffectiveSettings。
const THRESHOLD_ENTRIES = Object.entries(AGENT_CTX_THRESHOLD_MAP) as Array<
  [ThresholdEnvVar, ThresholdSettingKey]
>;

// 展开路径开头 ~/ 为当前用户主目录，兼容环境变量中填写波浪号路径；业务背景：支持 ~/.agents/env/... 写法；影响范围：resolveThresholdEnvFilePath。
function expandHomePath(filePath: string): string {
  // 仅处理以 ~/ 开头或等于 ~ 的路径；影响范围：路径规范化。
  if (filePath === "~") return os.homedir();
  // 将 ~/ 前缀替换为当前系统主目录；影响范围：路径规范化。
  if (filePath.startsWith("~/")) return path.join(os.homedir(), filePath.slice(2));
  // 其余绝对或相对路径原样返回；影响范围：路径规范化。
  return filePath;
}

// 严格校验阈值字符串：必须是长度 <= 10 位的十进制纯整数且满足 [10_000, 10_000_000]；业务背景：P1-3 与 Python/Shell 统一位数上限与合法区间，防止超长串或畸形值产生跨进程分叉；影响范围：process.env 与 .env 解析。
export function parseStrictThresholdToken(raw: string | undefined): number | null {
  // 缺失或非字符串直接忽略并交由下一层回退；影响范围：空值保护。
  if (typeof raw !== "string") return null;
  // 去除首尾空白以容忍常见 shell/配置文件空格；影响范围：值预处理。
  const trimmed = raw.trim();
  // 在数值转换前先拦截空串与超长数字串（> 10 位），杜绝 5000 位超大数字串解析异常或跨语言不一致；业务背景：P1-3 位数上限门禁；影响范围：前置长度校验。
  if (trimmed.length === 0 || trimmed.length > MAX_THRESHOLD_DIGITS) return null;
  // 严格校验纯十进制整数，拒绝空串、小数、负数、单位后缀或千分位；影响范围：格式门禁。
  if (!STRICT_DECIMAL_INT_RE.test(trimmed)) return null;
  // 转为十进制数值用于安全整数与上下界校验；影响范围：数值解析。
  const parsed = Number.parseInt(trimmed, 10);
  // 拦截超出 JS 安全整数或 schema 允许区间的数值并回退下一层；影响范围：边界校验。
  if (!Number.isSafeInteger(parsed) || parsed < MIN_THRESHOLD_TOKENS || parsed > MAX_THRESHOLD_TOKENS) {
    return null;
  }
  // 校验通过返回合法整数 token 阈值；影响范围：阈值合并。
  return parsed;
}

// 解析 .env 文件单行赋值右侧的值：仅支持共享语法子集（可选双引号/单引号包裹值与可选行尾 # 注释），不展开 ${KEY:-DEFAULT} 等 shell 表达式；业务背景：P1-3 保持与 Python/Shell 100% 语法一致；影响范围：parseThresholdEnvFileContent。
function unwrapEnvValue(rawValue: string): string {
  // 去除赋值右侧首尾空白；影响范围：值预处理。
  const trimmed = rawValue.trim();
  // 空值直接返回空串交由上层校验回退；影响范围：空值处理。
  if (!trimmed) return "";

  // 提取去引号后的裸值文本；影响范围：引号解析。
  let unwrapped = trimmed;
  // 处理双引号包裹值（允许闭合引号后跟 # 行尾注释）；影响范围：双引号解析。
  if (trimmed.startsWith("\"")) {
    // 查找闭合双引号位置；影响范围：双引号边界识别。
    const closingQuote = trimmed.indexOf("\"", 1);
    // 存在合法闭合双引号且尾随内容仅为空白或 # 注释时拆出内部值；影响范围：双引号合法性判定。
    if (closingQuote > 0) {
      // 检查闭合引号后的尾随片段是否仅含空白或注释；影响范围：防止畸形拼接值误解析。
      const trailing = trimmed.slice(closingQuote + 1).trim();
      // 合法尾随仅允许空串或 # 注释；影响范围：双引号值提取。
      if (trailing === "" || trailing.startsWith("#")) {
        unwrapped = trimmed.slice(1, closingQuote).trim();
      }
    }
  } else if (trimmed.startsWith("'")) {
    // 处理单引号包裹值（允许闭合引号后跟 # 行尾注释）；影响范围：单引号解析。
    const closingQuote = trimmed.indexOf("'", 1);
    // 存在合法闭合单引号且尾随内容仅为空白或 # 注释时拆出内部值；影响范围：单引号合法性判定。
    if (closingQuote > 0) {
      // 检查闭合单引号后的尾随片段；影响范围：防止畸形拼接值误解析。
      const trailing = trimmed.slice(closingQuote + 1).trim();
      // 合法尾随仅允许空串或 # 注释；影响范围：单引号值提取。
      if (trailing === "" || trailing.startsWith("#")) {
        unwrapped = trimmed.slice(1, closingQuote).trim();
      }
    }
  } else {
    // 未加引号时剥离空白前置的 # 行尾注释；影响范围：无引号行尾注释剥离。
    const commentIndex = trimmed.search(/\s+#/);
    // 若命中行尾注释则仅保留注释前的有效文本；影响范围：无引号值提取。
    if (commentIndex >= 0) {
      unwrapped = trimmed.slice(0, commentIndex).trim();
    }
  }

  // 直接返回剥离引号与行尾注释后的候选字符串，${KEY:-DEFAULT} 等 shell 展开表达式原样透传并由 parseStrictThresholdToken 拒绝回退；业务背景：P1-3 移除 shell 默认值展开语法；影响范围：parseThresholdEnvFileContent。
  return unwrapped;
}

// 解析 .env 文本内容，仅提取 4 个白名单 AGENT_CTX_* 阈值键（忽略其他变量与注释）；业务背景：防止非阈值密钥进入内存或日志；影响范围：readThresholdEnvFile 与单测。
export function parseThresholdEnvFileContent(content: string): Partial<Record<ThresholdEnvVar, string>> {
  // 初始化仅包含白名单键的解析结果映射；影响范围：.env 文件解析。
  const result: Partial<Record<ThresholdEnvVar, string>> = {};
  // 按换行拆分逐行扫描（兼容 LF 与 CRLF）；影响范围：跨平台换行兼容。
  for (const rawLine of content.split(/\r?\n/)) {
    // 去除行首尾空白；影响范围：行预处理。
    const trimmed = rawLine.trim();
    // 跳过空行与注释行；影响范围：忽略说明文本。
    if (!trimmed || trimmed.startsWith("#")) continue;
    // 剥离可选的 shell export 前缀；影响范围：兼容 export KEY=VAL 写法。
    const withoutExport = trimmed.replace(EXPORT_PREFIX_RE, "");
    // 查找首个等号拆分键值；影响范围：键值拆分。
    const eqIndex = withoutExport.indexOf("=");
    // 缺少等号或键名为空时安全忽略；影响范围：容错解析。
    if (eqIndex <= 0) continue;
    // 提取并清洗变量名；影响范围：键名提取。
    const key = withoutExport.slice(0, eqIndex).trim();
    // 仅处理 4 个白名单 AGENT_CTX_* 阈值键，彻底忽略其余任意变量；业务背景：零敏感信息读取边界；影响范围：白名单隔离。
    if (!Object.prototype.hasOwnProperty.call(AGENT_CTX_THRESHOLD_MAP, key)) continue;
    // 断言键类型为白名单 ThresholdEnvVar；影响范围：类型收敛。
    const envVar = key as ThresholdEnvVar;
    // 按共享语法子集提取赋值右侧候选字符串；业务背景：P1-3 统一解析口径；影响范围：.env 单行值提取。
    const candidate = unwrapEnvValue(withoutExport.slice(eqIndex + 1));
    // 写入前严格校验候选值合法性（拒绝越界、超长、shell 展开或畸形文本），避免后出现的非法行覆盖前一条已解析的合法值；业务背景：CR R2 P1-3 与 Python/Zsh/Shell 同步脚本四端一致；影响范围：parseThresholdEnvFileContent。
    if (parseStrictThresholdToken(candidate) === null) continue;
    // 仅在候选值通过严格校验后写入，保持合法重复键末值胜出语义；业务背景：P1-3 统一解析口径；影响范围：同名键覆盖顺序。
    result[envVar] = candidate;
  }
  // 返回白名单键值对映射；影响范围：resolveEffectiveSettings。
  return result;
}

// 解析待读取的阈值 .env 文件路径（显式参数 > AGENT_CTX_ENV_FILE > ~/.agents/env/context-thresholds.env）；业务背景：兼顾生产默认路径与单测隔离；影响范围：resolveEffectiveSettings。
export function resolveThresholdEnvFilePath(
  env: NodeJS.ProcessEnv = process.env,
  envFile?: string | null,
): string | null {
  // 显式传入 null 表示禁用 .env 文件读取；业务背景：单测纯测 process.env 或 storedSettings；影响范围：文件读取开关。
  if (envFile === null) return null;
  // 显式传入字符串路径时优先采用（空串视为禁用），展开 ~/ 并转为规范绝对路径；影响范围：显式路径注入。
  if (typeof envFile === "string") {
    // 清洗显式传入的路径字符串；影响范围：路径预处理。
    const trimmedExplicit = envFile.trim();
    // 非空时展开 ~/ 并解析为绝对路径，空串时跳过文件读取；影响范围：路径解析。
    return trimmedExplicit ? path.resolve(expandHomePath(trimmedExplicit)) : null;
  }
  // 其次读取 AGENT_CTX_ENV_FILE 环境变量以支持单测与外部覆盖；影响范围：环境变量路径覆盖。
  const envConfiguredPath = env[AGENT_CTX_ENV_FILE_VAR]?.trim();
  // 环境变量路径非空时展开 ~/ 并解析为绝对路径；影响范围：环境变量路径生效。
  if (envConfiguredPath) return path.resolve(expandHomePath(envConfiguredPath));
  // 未指定任何自定义路径时回退默认共享阈值文件路径；业务背景：对齐 Hook 与插件默认事实源；影响范围：生产默认路径。
  return path.join(os.homedir(), ".agents", "env", "context-thresholds.env");
}

// 安全读取并解析阈值 .env 文件；文件不存在或不可读时静默返回空映射绝不抛错；业务背景：保证插件零崩溃容错；影响范围：resolveEffectiveSettings。
function readThresholdEnvFile(envFilePath: string | null): Partial<Record<ThresholdEnvVar, string>> {
  // 路径为空表示跳过文件读取；影响范围：禁读分支。
  if (!envFilePath) return {};
  // 在容错块内先校验目标为普通文件再同步读取 UTF-8 文本，彻底避免对 FIFO 命名管道调用 readFileSync 发生永久阻塞；业务背景：TC-CHTS-10 非普通文件零阻塞门禁；影响范围：文件 I/O 容错。
  try {
    // 前置校验路径指向普通文件（拒绝目录、FIFO、socket、设备等非普通文件）；影响范围：防阻塞保护。
    if (!fs.statSync(envFilePath).isFile()) return {};
    // 读取阈值配置文件内容；影响范围：.env 文件加载。
    const content = fs.readFileSync(envFilePath, "utf8");
    // 交由纯解析函数提取 4 个白名单阈值键；影响范围：内容解析。
    return parseThresholdEnvFileContent(content);
  } catch {
    // 文件不存在（ENOENT）、无权限或为目录时均静默跳过并回退下一层；业务背景：避免宿主未建文件导致插件异常；影响范围：fail-open 容错。
    return {};
  }
}

// 将外部传入的持久化设置规范化为完整 ContextHandoffSettings（缺失字段自动回退 schema 默认值）；业务背景：落实 storedSettings > schema 默认值层级；影响范围：resolveEffectiveSettings。
function normalizeStoredSettings(
  storedSettings: Partial<ContextHandoffSettings> | ContextHandoffSettings,
): ContextHandoffSettings {
  // 使用共享 Zod schema 校验并填充缺省默认值；影响范围：配置基线归一化。
  const parsed = contextHandoffSettingsSchema.safeParse(storedSettings);
  // 合法配置直接返回补全后的对象副本；影响范围：正常路径。
  if (parsed.success) return { ...parsed.data };
  // 异常配置整体安全回退默认配置，防止崩溃；影响范围：异常兜底。
  return { ...DEFAULT_SETTINGS };
}

// 定义主/子会话成对阈值分组元数据，用于合并后按组校验 handoff < compact 并执行成对回退；业务背景：P1-1 防止压缩阈值 <= 交接阈值引发 /compact 抢跑；影响范围：resolveThresholdPair 与 resolveEffectiveSettings。
interface ThresholdPairSpec {
  // 分组内 Handoff 环境变量白名单键名；影响范围：process.env 与 .env 读取。
  handoffEnvVar: ThresholdEnvVar;
  // 分组内 Handoff 插件配置字段名；影响范围：settings 与 envOverrides 更新。
  handoffKey: ThresholdSettingKey;
  // 分组内 /compact 环境变量白名单键名；影响范围：process.env 与 .env 读取。
  compactEnvVar: ThresholdEnvVar;
  // 分组内 /compact 插件配置字段名；影响范围：settings 与 envOverrides 更新。
  compactKey: ThresholdSettingKey;
}

// 定义单键在候选基线下的解析值及可选环境变量覆盖元数据；业务背景：支撑分组候选基线生成与 envOverrides 同步裁剪；影响范围：resolveThresholdPair。
interface ResolvedKeyCandidate {
  // 当前候选基线下该键的整数阈值；影响范围：handoff < compact 校验与最终 settings 写入。
  value: number;
  // 仅当该值由 process.env 或 .env 覆盖时携带来源元数据，回退到 stored/default 时缺省；影响范围：envOverrides 精确同步。
  override?: ThresholdOverrideInfo;
}

// 声明主会话与子会话两组独立阈值对，使发生越界冲突时仅回退冲突分组而不波及另一分组；业务背景：P1-1 分组成对回退；影响范围：resolveEffectiveSettings。
const THRESHOLD_PAIRS: ReadonlyArray<ThresholdPairSpec> = [
  {
    // 主会话 Handoff 环境变量键名；影响范围：主会话分组。
    handoffEnvVar: "AGENT_CTX_MAIN_HANDOFF_TOKENS",
    // 主会话 Handoff 设置字段名；影响范围：主会话分组。
    handoffKey: "mainHandoffTokens",
    // 主会话 /compact 环境变量键名；影响范围：主会话分组。
    compactEnvVar: "AGENT_CTX_MAIN_COMPACT_TOKENS",
    // 主会话 /compact 设置字段名；影响范围：主会话分组。
    compactKey: "mainCompactTokens",
  },
  {
    // 子会话 Handoff 环境变量键名；影响范围：子会话分组。
    handoffEnvVar: "AGENT_CTX_SUB_HANDOFF_TOKENS",
    // 子会话 Handoff 设置字段名；影响范围：子会话分组。
    handoffKey: "subHandoffTokens",
    // 子会话 /compact 环境变量键名；影响范围：子会话分组。
    compactEnvVar: "AGENT_CTX_SUB_COMPACT_TOKENS",
    // 子会话 /compact 设置字段名；影响范围：子会话分组。
    compactKey: "subCompactTokens",
  },
];

// 针对单组阈值（主会话或子会话）依次尝试 5 层候选基线，返回首个严格满足 handoff < compact 的合法组合；业务背景：方案 A 由 .env 唯一事实源优先于 Daemon 启动时冻结的 process.env 实现免重启热生效，同时保留 P1-1 分组成对回退；影响范围：resolveEffectiveSettings。
function resolveThresholdPair(
  pair: ThresholdPairSpec,
  normalizedStored: ContextHandoffSettings,
  effectiveEnv: NodeJS.ProcessEnv,
  fileValues: Partial<Record<ThresholdEnvVar, string>>,
): { handoff: ResolvedKeyCandidate; compact: ResolvedKeyCandidate } {
  // 解析 process.env 中的 Handoff 严格合法整数值；影响范围：候选基线 1 与 3。
  const procHandoff = parseStrictThresholdToken(effectiveEnv[pair.handoffEnvVar]);
  // 解析 .env 文件中的 Handoff 严格合法整数值；影响范围：候选基线 1 与 2。
  const fileHandoff = parseStrictThresholdToken(fileValues[pair.handoffEnvVar]);
  // 解析 process.env 中的 /compact 严格合法整数值；影响范围：候选基线 1 与 3。
  const procCompact = parseStrictThresholdToken(effectiveEnv[pair.compactEnvVar]);
  // 解析 .env 文件中的 /compact 严格合法整数值；影响范围：候选基线 1 与 2。
  const fileCompact = parseStrictThresholdToken(fileValues[pair.compactEnvVar]);
  // 读取已补全缺省字段的持久化 Handoff 基线值；影响范围：候选基线 1、2、3、4。
  const storedHandoff = normalizedStored[pair.handoffKey];
  // 读取已补全缺省字段的持久化 /compact 基线值；影响范围：候选基线 1、2、3、4。
  const storedCompact = normalizedStored[pair.compactKey];

  // 按指定层级规则构建单键候选值及来源元数据；业务背景：.env 文件优先于启动时 process.env，任一层缺失/非法时逐级回退；影响范围：resolveThresholdPair。
  const buildLayeredKey = (
    envVar: ThresholdEnvVar,
    procVal: number | null,
    fileVal: number | null,
    storedVal: number,
    includeEnvFile: boolean,
    includeProcessEnv: boolean,
  ): ResolvedKeyCandidate => {
    // 优先读取 .env 文件合法值并标记来源为 env-file，使外部修改事实源无需重启 Daemon 即刻生效；影响范围：候选基线 1 与 2。
    if (includeEnvFile && fileVal !== null) {
      // 返回 .env 生效值与来源元数据；影响范围：envOverrides。
      return { value: fileVal, override: { envVar, source: "env-file", value: fileVal } };
    }
    // 其次当 .env 未设置或非法时读取 process.env 合法值并标记来源为 process.env；影响范围：候选基线 1 与 3。
    if (includeProcessEnv && procVal !== null) {
      // 返回 process.env 生效值与来源元数据；影响范围：envOverrides。
      return { value: procVal, override: { envVar, source: "process.env", value: procVal } };
    }
    // 两层环境变量均无合法值时采用持久化基线值且不写入 envOverrides；影响范围：基线回退。
    return { value: storedVal };
  };

  // 按优先级依次构造 5 组候选基线：.env > process.env > stored → 纯 .env > stored → 纯 process.env > stored → stored → DEFAULT_SETTINGS；业务背景：先剥离陈旧 process.env 冲突以保护 .env 热修改，再兜底剥离冲突 .env；影响范围：主/子阈值不变量保障。
  const candidates: Array<{ handoff: ResolvedKeyCandidate; compact: ResolvedKeyCandidate }> = [
    {
      // 候选基线 1：.env > process.env > storedSettings 完整合并后的 Handoff 阈值；影响范围：正常合法单/双键覆盖。
      handoff: buildLayeredKey(pair.handoffEnvVar, procHandoff, fileHandoff, storedHandoff, true, true),
      // 候选基线 1：.env > process.env > storedSettings 完整合并后的 /compact 阈值；影响范围：正常合法单/双键覆盖。
      compact: buildLayeredKey(pair.compactEnvVar, procCompact, fileCompact, storedCompact, true, true),
    },
    {
      // 候选基线 2：剥离可能冲突的陈旧 process.env，保留纯 .env 叠加 storedSettings 的 Handoff 阈值；影响范围：process.env 半边冲突回退。
      handoff: buildLayeredKey(pair.handoffEnvVar, procHandoff, fileHandoff, storedHandoff, true, false),
      // 候选基线 2：剥离可能冲突的陈旧 process.env，保留纯 .env 叠加 storedSettings 的 /compact 阈值；影响范围：process.env 半边冲突回退。
      compact: buildLayeredKey(pair.compactEnvVar, procCompact, fileCompact, storedCompact, true, false),
    },
    {
      // 候选基线 3：剥离自身倒挂的 .env 覆盖，回退至 process.env 叠加 storedSettings 的 Handoff 阈值；影响范围：.env 越界回退。
      handoff: buildLayeredKey(pair.handoffEnvVar, procHandoff, fileHandoff, storedHandoff, false, true),
      // 候选基线 3：剥离自身倒挂的 .env 覆盖，回退至 process.env 叠加 storedSettings 的 /compact 阈值；影响范围：.env 越界回退。
      compact: buildLayeredKey(pair.compactEnvVar, procCompact, fileCompact, storedCompact, false, true),
    },
    {
      // 候选基线 4：剥离全部 .env 与 process.env 覆盖，回退至持久化 storedSettings 的 Handoff 阈值；影响范围：env 全冲突回退。
      handoff: { value: storedHandoff },
      // 候选基线 4：剥离全部 .env 与 process.env 覆盖，回退至持久化 storedSettings 的 /compact 阈值；影响范围：env 全冲突回退。
      compact: { value: storedCompact },
    },
    {
      // 候选基线 5：最终兜底回退至 schema 默认值（天然保证 handoff < compact）；影响范围：storedSettings 自身倒挂兜底。
      handoff: { value: DEFAULT_SETTINGS[pair.handoffKey] },
      // 候选基线 5：最终兜底回退至 schema 默认 /compact 阈值；影响范围：storedSettings 自身倒挂兜底。
      compact: { value: DEFAULT_SETTINGS[pair.compactKey] },
    },
  ];

  // 遍历候选基线列表，采纳首个严格满足 handoff < compact 的合法分组；业务背景：杜绝 handoff >= compact 导致 /compact 抢跑；影响范围：resolveEffectiveSettings。
  for (const candidate of candidates) {
    // 校验严格小于不变量；影响范围：P1-1 核心门禁。
    if (candidate.handoff.value < candidate.compact.value) {
      // 命中首个合法分组立即返回；影响范围：阈值与 envOverrides 同步结果。
      return candidate;
    }
  }

  // DEFAULT_SETTINGS 必然满足 handoff < compact，此处显式回退末尾项确保类型完备；影响范围：类型安全兜底。
  return candidates[candidates.length - 1]!;
}

// 内部共享核心合并逻辑，接受已读取的 fileValues 避免 buildThresholdSnapshot 重复读盘产生 TOCTOU 偏差；业务背景：保障快照值与漂移基于同一份文件读取；影响范围：resolveEffectiveSettings 与 buildThresholdSnapshot。
function resolveEffectiveSettingsFromFileValues(
  storedSettings: Partial<ContextHandoffSettings> | ContextHandoffSettings,
  effectiveEnv: NodeJS.ProcessEnv,
  fileValues: Partial<Record<ThresholdEnvVar, string>>,
): ResolvedEffectiveSettings {
  // 先将持久化配置补全为满足 schema 默认值的只读基线对象（不修改调用方原对象）；影响范围：storedSettings > schema 默认值。
  const normalizedStored: ContextHandoffSettings = normalizeStoredSettings(storedSettings);
  // 复制一份可变输出对象用于写入最终生效的分组阈值；业务背景：保持基线快照与输出结果分离；影响范围：返回值 settings。
  const merged: ContextHandoffSettings = { ...normalizedStored };
  // 记录本次最终实际生效的环境变量覆盖字段与来源（冲突被回退的键不会进入此映射）；影响范围：调试与安全日志。
  const envOverrides: ThresholdOverrides = {};

  // 分别对主会话与子会话分组执行合并与 handoff < compact 成对校验及回退；业务背景：P1-1 保证主/子均满足 handoff < compact；影响范围：settings 与 envOverrides。
  for (const pair of THRESHOLD_PAIRS) {
    // 计算该分组首个满足 handoff < compact 的合法基线与覆盖来源；影响范围：主/子阈值对。
    const resolvedPair = resolveThresholdPair(pair, normalizedStored, effectiveEnv, fileValues);
    // 写入最终生效的 Handoff 阈值；影响范围：merged[handoffKey]。
    merged[pair.handoffKey] = resolvedPair.handoff.value;
    // 写入最终生效的 /compact 阈值；影响范围：merged[compactKey]。
    merged[pair.compactKey] = resolvedPair.compact.value;
    // 仅当 Handoff 覆盖在最终合法基线中保留时写入 envOverrides；影响范围：避免日志上报已回退的冲突键。
    if (resolvedPair.handoff.override) {
      // 记录实际生效的 Handoff 覆盖来源；影响范围：envOverrides。
      envOverrides[pair.handoffKey] = resolvedPair.handoff.override;
    }
    // 仅当 /compact 覆盖在最终合法基线中保留时写入 envOverrides；影响范围：避免日志上报已回退的冲突键。
    if (resolvedPair.compact.override) {
      // 记录实际生效的 /compact 覆盖来源；影响范围：envOverrides。
      envOverrides[pair.compactKey] = resolvedPair.compact.override;
    }
  }

  // 返回最终生效配置与覆盖明细；影响范围：调用方阈值判定与日志。
  return { settings: merged, envOverrides };
}

// 合并最终生效阈值配置：优先级 .env 文件 > process.env > 插件持久化 settings > schema 默认值，并按主/子分组强制保证 handoff < compact；业务背景：允许外部修改 ~/.agents/env/context-thresholds.env 免重启热生效并防压缩抢跑；影响范围：handoff-engine 与 index.server。
export function resolveEffectiveSettings(
  storedSettings: Partial<ContextHandoffSettings> | ContextHandoffSettings,
  env?: NodeJS.ProcessEnv,
  envFile?: string | null,
): ResolvedEffectiveSettings {
  // 确定本次读取的环境变量映射（默认使用当前进程 process.env）；影响范围：process.env 注入。
  const effectiveEnv = env ?? process.env;
  // 计算并读取可选的 .env 兜底文件（文件不存在静默跳过）；影响范围：.env 文件兜底。
  const fileValues = readThresholdEnvFile(resolveThresholdEnvFilePath(effectiveEnv, envFile));
  // 委托共享核心合并逻辑返回最终生效配置与覆盖明细；影响范围：调用方阈值判定与日志。
  return resolveEffectiveSettingsFromFileValues(storedSettings, effectiveEnv, fileValues);
}

// 将 envOverrides 格式化为简明安全日志字符串（严格只输出 4 个 AGENT_CTX_* 阈值项与来源）；业务背景：便于排障且绝不打印非 AGENT_CTX_* 敏感环境变量；影响范围：启动与触发日志。
export function formatEnvOverridesSummary(envOverrides: ThresholdOverrides): string {
  // 按固定顺序拼接已生效的覆盖项，保证日志输出稳定可读；影响范围：日志格式化。
  const parts: string[] = [];
  // 仅遍历白名单阈值键集合，确保不存在越权输出其他环境变量的可能；影响范围：日志安全收敛。
  for (const [, settingKey] of THRESHOLD_ENTRIES) {
    // 读取该字段的覆盖记录；影响范围：单字段拼装。
    const info = envOverrides[settingKey];
    // 未被环境变量覆盖的字段不输出；影响范围：精简日志。
    if (!info) continue;
    // 按 环境变量名=数值(来源) 格式追加日志片段；影响范围：可读性。
    parts.push(`${info.envVar}=${info.value}(${info.source})`);
  }
  // 用逗号连接各覆盖项，无覆盖时返回空字符串；影响范围：调用方判空与日志输出。
  return parts.join(", ");
}

// 构建当前生效阈值快照：复用 resolveEffectiveSettings 确保与 handoff-engine 100% 一致，并计算逐字段来源与组内漂移标志；业务背景：AC-1 快照与漂移提示；影响范围：getThresholdSnapshotRpc 与 saveThresholdGroupRpc。
export function buildThresholdSnapshot(
  storedSettings: Partial<ContextHandoffSettings> | ContextHandoffSettings,
  env?: NodeJS.ProcessEnv,
  thresholdEnvFile?: string | null,
): ThresholdSnapshot {
  // 确定本次读取的环境变量映射（默认使用当前进程 process.env）；影响范围：环境变量输入。
  const effectiveEnv = env ?? process.env;
  // 一次性解析 .env 绝对路径（或 null）并单次读取文件内容；影响范围：路径与文件内容一致性。
  const resolvedEnvFilePath = resolveThresholdEnvFilePath(effectiveEnv, thresholdEnvFile);
  // 解析 .env 白名单键值对；影响范围：合并与漂移比对。
  const fileValues = readThresholdEnvFile(resolvedEnvFilePath);
  // 复用共享核心合并逻辑获取最终合法值与覆盖明细（含倒挂成对回退）；影响范围：与 engine 100% 一致性。
  const { settings, envOverrides } = resolveEffectiveSettingsFromFileValues(storedSettings, effectiveEnv, fileValues);

  // 计算单组快照（最终值、逐字段来源及按输入合法值判定的 hasDrift）；业务背景：复用主/子两组逻辑；影响范围：main 与 sub 快照。
  const buildPair = (pair: ThresholdPairSpec): ThresholdPairSnapshot => {
    // 解析进程环境中的 Handoff 合法整数值；影响范围：漂移判定。
    const procHandoff = parseStrictThresholdToken(effectiveEnv[pair.handoffEnvVar]);
    // 解析 .env 文件中的 Handoff 合法整数值；影响范围：漂移判定。
    const fileHandoff = parseStrictThresholdToken(fileValues[pair.handoffEnvVar]);
    // 解析进程环境中的 /compact 合法整数值；影响范围：漂移判定。
    const procCompact = parseStrictThresholdToken(effectiveEnv[pair.compactEnvVar]);
    // 解析 .env 文件中的 /compact 合法整数值；影响范围：漂移判定。
    const fileCompact = parseStrictThresholdToken(fileValues[pair.compactEnvVar]);
    // 当且仅当组内任一键满足 procVal !== null && procVal !== fileVal 时标记漂移；业务背景：03-tech-spec §4.2 漂移契约；影响范围：hasDrift。
    const hasDrift =
      (procHandoff !== null && procHandoff !== fileHandoff) ||
      (procCompact !== null && procCompact !== fileCompact);
    // 返回完整单组快照；影响范围：ThresholdPairSnapshot。
    return {
      handoffTokens: settings[pair.handoffKey],
      compactTokens: settings[pair.compactKey],
      handoffSource: envOverrides[pair.handoffKey]?.source ?? "plugin-settings",
      compactSource: envOverrides[pair.compactKey]?.source ?? "plugin-settings",
      hasDrift,
    };
  };

  // 返回完整快照（含已解析绝对路径或 null 及主/子分组）；影响范围：RPC 输出。
  return {
    envFilePath: resolvedEnvFilePath,
    main: buildPair(THRESHOLD_PAIRS[0]!),
    sub: buildPair(THRESHOLD_PAIRS[1]!),
  };
}

// 从赋值右侧原始文本中提取合法行尾 # 注释（保留注释前空白，并在闭合引号紧贴 # 时补空格确保纯整数语法合法）；业务背景：AC-3 原位替换保留行尾注释（含引号后带畸形尾缀的行尾注释）；影响范围：updateThresholdEnvFileContent。
function extractTrailingCommentSuffix(rawValue: string, eqPart: string): string {
  // 统一处理双引号或单引号开头的赋值值段（含闭合引号后紧跟注释或畸形尾缀+空白前置注释）；影响范围：引号行尾注释保留。
  if (rawValue.startsWith("\"") || rawValue.startsWith("'")) {
    // 记录开引号字符（" 或 '）以查找对应闭合引号；影响范围：quoteChar。
    const quoteChar = rawValue[0]!;
    // 从索引 1 起定位闭合引号位置；影响范围：closeIdx。
    const closeIdx = rawValue.indexOf(quoteChar, 1);
    // 仅当存在合法闭合引号时在其后的整段尾随字符串中提取行尾 # 注释（未闭合引号内的 # 绝不当作注释）；影响范围：未闭合引号安全边界。
    if (closeIdx > 0) {
      // 提取闭合引号之后的整段尾随文本；影响范围：trailing。
      const trailing = rawValue.slice(closeIdx + 1);
      // 场景 1：闭合引号后直接跟可选空白与 # 注释（如 "310000" # keep 或 "310000"#keep）；影响范围：合法引号尾随注释。
      if (/^[ \t]*#/.test(trailing)) {
        // 若闭合引号紧贴 # 则补 1 个空格防止新纯整数变成 330000#keep 畸形语法；影响范围：语法安全。
        return trailing.startsWith("#") ? ` ${trailing}` : trailing;
      }
      // 场景 2：闭合引号后存在畸形尾缀（如 "oops"junk # kept text），继续在尾随串中定位首个空白前置的 # 注释并保留；业务背景：CR R1 P1-S1；影响范围：畸形引号行尾注释保留。
      const commentIdx = trailing.search(/[ \t]+#/);
      // 命中空白前置 # 注释时保留该空白与注释全部文本（未命中则返回空串忽略 junk#notcomment）；影响范围：commentSuffix。
      if (commentIdx >= 0) {
        return trailing.slice(commentIdx);
      }
    }
    // 未闭合引号或闭合引号后无合法空白前置 # 注释时返回空串；影响范围：引号分支收口。
    return "";
  }
  // 处理空值后紧跟 # 注释的极端写法（如 KEY= # comment）；影响范围：空值行尾注释保留。
  if (rawValue.startsWith("#") && /[ \t]$/.test(eqPart)) {
    // 在新整数与 # 注释间保留空格分隔；影响范围：语法安全。
    return ` ${rawValue}`;
  }
  // 无引号场景仅匹配首个空白前置的 # 行尾注释（拒绝 310000#junk 误当注释）；影响范围：无引号行尾注释提取。
  const commentIdx = rawValue.search(/[ \t]+#/);
  // 命中合法空白前置注释时原样保留注释及前置空白；影响范围：commentSuffix。
  if (commentIdx >= 0) {
    return rawValue.slice(commentIdx);
  }
  // 无合法行尾注释时返回空串；影响范围：默认值。
  return "";
}

// 纯函数原位更新 .env 文本中的白名单阈值键：仅替换每个待更新键的最后一条非注释赋值行，保留注释/空行/其他键/前导空白/export/行尾注释，缺失键末尾追加；业务背景：AC-3；影响范围：writeThresholdEnvFileAtomic 与单测。
export function updateThresholdEnvFileContent(
  content: string,
  updates: Partial<Record<ThresholdEnvVar, number>>,
): string {
  // 校验并收集本次需要更新的白名单合法整数键列表（保持确定性顺序）；影响范围：白名单过滤与顺序稳定。
  const validUpdates: Array<[ThresholdEnvVar, number]> = [];
  // 按 THRESHOLD_ENTRIES 固定顺序遍历以保证追加行顺序确定；影响范围：validUpdates。
  for (const [envVar] of THRESHOLD_ENTRIES) {
    // 跳过未在 updates 中指定的键；影响范围：按组隔离更新。
    const val = updates[envVar];
    if (val === undefined) continue;
    // 防御性校验传入数值为合法区间安全整数；影响范围：参数安全边界。
    if (!Number.isSafeInteger(val) || val < MIN_THRESHOLD_TOKENS || val > MAX_THRESHOLD_TOKENS) {
      throw new ThresholdEnvFileError("EINVAL", "阈值参数不合法，已拒绝写入（EINVAL）");
    }
    // 登记待更新键值对；影响范围：validUpdates。
    validUpdates.push([envVar, val]);
  }
  // 无待更新键时原样返回原文；影响范围：空操作快路径。
  if (validUpdates.length === 0) return content;

  // 拆分原文本为逻辑行数组并记录原文件是否以 LF 结尾，确保未修改行逐字节保持不变；影响范围：字节保真。
  let lines: string[];
  let hadTrailingNewline = false;
  if (content.length === 0) {
    // 空内容或新建文件从空行数组起步；影响范围：新建文件。
    lines = [];
  } else {
    // 按 LF 拆分保留各行可能自带的 CR；影响范围：CRLF/LF 兼容。
    const rawParts = content.split("\n");
    // 末尾空串表示原文本以 LF 结尾；影响范围：尾换行状态。
    hadTrailingNewline = rawParts[rawParts.length - 1] === "";
    // 去除末尾占位空串得到真实行数组；影响范围：lines。
    lines = hadTrailingNewline ? rawParts.slice(0, -1) : rawParts;
  }

  // 记录待更新键集合以便 O(1) 判定；影响范围：扫描匹配。
  const updateMap = new Map<ThresholdEnvVar, number>(validUpdates);
  // 逐行扫描定位每个待更新键最后一条非注释赋值行的索引；业务背景：与四端“末值胜出”解析语义对齐；影响范围：lastIndexByKey。
  const lastIndexByKey = new Map<ThresholdEnvVar, number>();
  for (let i = 0; i < lines.length; i += 1) {
    // 剥离行尾可能存在的 CR 后进行语法匹配；影响范围：cleanLine。
    const cleanLine = lines[i]!.endsWith("\r") ? lines[i]!.slice(0, -1) : lines[i]!;
    // 跳过纯注释行与空行（注释行以 # 开头不匹配赋值正则）；影响范围：注释保护。
    const match = ENV_ASSIGNMENT_LINE_RE.exec(cleanLine);
    if (!match) continue;
    // 提取键名并判断是否在本次待更新白名单内；影响范围：key。
    const key = match[2] as ThresholdEnvVar;
    if (updateMap.has(key)) {
      // 持续覆写为更大行号，最终保留最后一条非注释赋值行；影响范围：末条更新语义。
      lastIndexByKey.set(key, i);
    }
  }

  // 记录是否发生了缺失键末尾追加（追加时末尾必须补 LF）；影响范围：末尾换行判定。
  let appended = false;
  // 逐一应用原位替换或末尾追加；影响范围：lines 更新。
  for (const [envVar, nextVal] of validUpdates) {
    // 查找该键最后一条非注释赋值行；影响范围：targetIdx。
    const targetIdx = lastIndexByKey.get(envVar);
    if (targetIdx !== undefined) {
      // 取出原行并保留其是否含 CR 的原始换行风格；影响范围：换行保真。
      const originalLine = lines[targetIdx]!;
      const hasCr = originalLine.endsWith("\r");
      const cleanLine = hasCr ? originalLine.slice(0, -1) : originalLine;
      // 再次匹配提取前导空白/export、键名、等号两侧空白与原始值段；影响范围：结构保真。
      const match = ENV_ASSIGNMENT_LINE_RE.exec(cleanLine)!;
      const prefix = match[1]!;
      const key = match[2]!;
      const eqPart = match[3]!;
      const rawValue = match[4]!;
      // 提取合法行尾 # 注释（如有）；影响范围：行尾注释保真。
      const commentSuffix = extractTrailingCommentSuffix(rawValue, eqPart);
      // 仅替换值部分为纯十进制整数，完整保留前导空白、export、等号空白与行尾注释；影响范围：原位替换。
      lines[targetIdx] = `${prefix}${key}${eqPart}${String(nextVal)}${commentSuffix}${hasCr ? "\r" : ""}`;
    } else {
      // 原文件不含该键非注释赋值行时在末尾追加标准 KEY=VALUE 行；影响范围：缺失键追加。
      lines.push(`${envVar}=${String(nextVal)}`);
      // 标记已追加以保证文件末尾以 LF 结束；影响范围：appended。
      appended = true;
    }
  }

  // 按原尾换行状态或追加标志拼接完整结果文本；影响范围：返回值。
  const endWithNewline = hadTrailingNewline || appended;
  return lines.join("\n") + (endWithNewline ? "\n" : "");
}

// 定义受控 .env 写盘安全异常类，确保向外抛出的消息仅含分阶段中文提示与标准错误码；业务背景：零敏感信息与堆栈泄露门禁；影响范围：writeThresholdEnvFileAtomic 与 index.server.ts。
export class ThresholdEnvFileError extends Error {
  // 标准 POSIX/业务错误码（如 ENOENT/EACCES/EISDIR/EIO/EINVAL）；影响范围：安全错误码断言。
  readonly code: string;

  constructor(code: string, safeMessage: string) {
    super(safeMessage);
    this.name = "ThresholdEnvFileError";
    this.code = code;
  }
}

// 将任意文件 I/O 异常收敛为分阶段安全中文消息（仅含标准错误码，绝不暴露原始路径、文件内容或堆栈）；业务背景：AC-5 安全报错契约；影响范围：writeThresholdEnvFileAtomic 与 saveThresholdGroup handler。
export function formatSafeEnvFileError(error: unknown): string {
  // 已是受控安全异常时直接复用其安全消息；影响范围：ThresholdEnvFileError。
  if (error instanceof ThresholdEnvFileError) {
    return error.message;
  }
  // 仅读取符合标准大写的 errno 码，丢弃不可信的原始 message 与 stack；影响范围：脱敏收敛。
  const rawCode = (error as { code?: unknown } | null | undefined)?.code;
  const code = typeof rawCode === "string" && STANDARD_ERRNO_RE.test(rawCode) ? rawCode : "UNKNOWN";
  // 按常见系统错误码输出清晰的中文提示；影响范围：前端 error toast。
  switch (code) {
    case "EACCES":
    case "EPERM":
      return `环境变量文件无写权限，写入失败（${code}）`;
    case "ENOENT":
      return "环境变量目标路径或软链目标不存在，写入失败（ENOENT）";
    case "EISDIR":
      return "环境变量路径指向目录，已拒绝写入（EISDIR）";
    case "EROFS":
      return "环境变量文件所在文件系统为只读，写入失败（EROFS）";
    case "EIO":
      return "环境变量文件 I/O 异常，写入失败（EIO）";
    case "ELOOP":
      return "环境变量路径存在循环软链，已拒绝写入（ELOOP）";
    default:
      return `环境变量文件写入失败（${code}）`;
  }
}

// 原位原子更新 .env 中的目标白名单阈值键：校验普通文件/软链/可写权限，同目录 O_EXCL 临时写 + chmodSync 抵消 umask + renameSync；业务背景：AC-3；影响范围：saveThresholdGroupRpc。
export function writeThresholdEnvFileAtomic(
  envFilePath: string,
  updates: Partial<Record<ThresholdEnvVar, number>>,
  options?: WriteThresholdEnvFileOptions,
): void {
  // 校验非空路径字符串；影响范围：入口防呆。
  const trimmedPath = envFilePath.trim();
  if (!trimmedPath) {
    throw new ThresholdEnvFileError("EINVAL", "环境变量文件路径为空，已拒绝写入（EINVAL）");
  }
  // 展开 ~/ 并规范化为绝对路径；影响范围：normalizedPath。
  const normalizedPath = path.resolve(expandHomePath(trimmedPath));

  // 解析本次使用的底层 fs 操作（默认直接使用 node:fs，单测可窄范围注入 EIO/竞态/rename 捕获）；影响范围：fsOps。
  const lstatSync = options?.fsOps?.lstatSync ?? fs.lstatSync;
  // 读取 realpathSync 钩子（默认 node:fs）；影响范围：软链目标解析。
  const realpathSync = options?.fsOps?.realpathSync ?? fs.realpathSync;
  // 读取 statSync 钩子（默认 node:fs）；影响范围：目标类型与权限检查。
  const statSync = options?.fsOps?.statSync ?? fs.statSync;
  // 读取 accessSync 钩子（默认 node:fs）；影响范围：W_OK 写权限检查。
  const accessSync = options?.fsOps?.accessSync ?? fs.accessSync;
  // 读取 readFileSync 钩子（默认 node:fs）；影响范围：原文件内容读取。
  const readFileSync = options?.fsOps?.readFileSync ?? fs.readFileSync;
  // 读取 openSync 钩子（默认 node:fs）；影响范围：O_EXCL 临时文件打开。
  const openSync = options?.fsOps?.openSync ?? fs.openSync;
  // 读取 writeFileSync 钩子（默认 node:fs）；影响范围：临时文件写入。
  const writeFileSync = options?.fsOps?.writeFileSync ?? fs.writeFileSync;
  // 读取 closeSync 钩子（默认 node:fs）；影响范围：描述符关闭。
  const closeSync = options?.fsOps?.closeSync ?? fs.closeSync;
  // 读取 chmodSync 钩子（默认 node:fs）；影响范围：权限位设置。
  const chmodSync = options?.fsOps?.chmodSync ?? fs.chmodSync;
  // 读取 renameSync 钩子（默认 node:fs）；影响范围：同目录原子替换。
  const renameSync = options?.fsOps?.renameSync ?? fs.renameSync;
  // 读取 unlinkSync 钩子（默认 node:fs）；影响范围：失败临时文件清理。
  const unlinkSync = options?.fsOps?.unlinkSync ?? fs.unlinkSync;

  // 初始化目标写入路径为规范化后的原始路径（若为软链后续将替换为 realpath）；影响范围：targetPath。
  let targetPath = normalizedPath;
  // 新建文件场景默认权限位设为 0o644（已存在文件后续将沿用目标 stat.mode）；影响范围：targetMode。
  let targetMode = 0o644;
  // 初始化既有文件内容为空串（已存在文件后续读取后用于合并保留无关行）；影响范围：existingContent。
  let existingContent = "";
  // 初始化新建文件标记为 false，严格仅在初次 lstatSync 报 ENOENT 时置 true；影响范围：needsCreate。
  let needsCreate = false;

  // 第一步：仅对初次 lstatSync(normalizedPath) 单独捕获 ENOENT 进入新建文件分支，绝不把后续软链/目标消失的 ENOENT 误判为新建；业务背景：CR R1 P1-S2 防软链被普通文件替换；影响范围：lstat。
  let lstat: fs.Stats | null = null;
  try {
    // 使用 lstatSync 识别路径自身（含软链节点而非穿透），确认该路径是否已存在；影响范围：目标识别。
    lstat = lstatSync(normalizedPath);
  } catch (lstatErr) {
    // 提取初次 lstatSync 的标准 errno 错误码；影响范围：lstatCode。
    const lstatCode = (lstatErr as NodeJS.ErrnoException)?.code;
    // 严格仅当初次 lstatSync 报 ENOENT（路径自身确实不存在）时允许进入新建文件分支；影响范围：TC-CHTS-09 新建文件。
    if (lstatCode === "ENOENT") {
      // 标记需要按需创建父目录并按 0o644 新建；影响范围：needsCreate。
      needsCreate = true;
      // 写入目标锁定为规范化后的新路径；影响范围：targetPath。
      targetPath = normalizedPath;
      // 新建文件默认权限为 0o644；影响范围：targetMode。
      targetMode = 0o644;
      // 新建文件初始内容为空串；影响范围：existingContent。
      existingContent = "";
    } else {
      // 初次 lstatSync 遇到非 ENOENT 错误（如 EACCES/ENOTDIR/ELOOP）直接转换安全异常拒绝写入；影响范围：前置校验。
      throw new ThresholdEnvFileError(
        typeof lstatCode === "string" && STANDARD_ERRNO_RE.test(lstatCode) ? lstatCode : "UNKNOWN",
        formatSafeEnvFileError(lstatErr),
      );
    }
  }

  // 第二步：若初次 lstatSync 成功表明路径已存在（普通文件、软链、目录等），后续任何步骤抛出的 ENOENT 都必须直抛 ThresholdEnvFileError 绝不可退化为新建；业务背景：CR R1 P1-S2；影响范围：软链及已存在路径保护。
  if (lstat !== null) {
    // 若路径自身为软链，先解析其真实目标路径；悬空软链或循环软链在此直接拒绝且绝不覆写软链本身；影响范围：TC-CHTS-11。
    if (lstat.isSymbolicLink()) {
      try {
        // 解析软链指向的真实绝对路径；影响范围：targetPath。
        targetPath = realpathSync(normalizedPath);
      } catch (linkErr) {
        // 提取 realpathSync 异常的标准 errno 错误码；影响范围：linkCode。
        const linkCode = (linkErr as NodeJS.ErrnoException)?.code;
        // 若软链指向的目标不存在（悬空软链），显式拒绝写入防止替换软链本身；影响范围：TC-CHTS-11 / ENOENT。
        if (linkCode === "ENOENT") {
          // 抛出带 ENOENT 安全码的 ThresholdEnvFileError 阻断后续写入；影响范围：错误收敛。
          throw new ThresholdEnvFileError("ENOENT", "环境变量软链指向的目标不存在（悬空软链），已拒绝写入（ENOENT）");
        }
        // 其余软链解析错误（如 ELOOP/EACCES）直接收敛为安全异常；影响范围：错误收敛。
        throw new ThresholdEnvFileError(
          typeof linkCode === "string" && STANDARD_ERRNO_RE.test(linkCode) ? linkCode : "UNKNOWN",
          formatSafeEnvFileError(linkErr),
        );
      }
    }

    // 对已存在目标执行 statSync / 类型校验 / W_OK 校验 / 内容读取，任何 ENOENT（包括 realpathSync 后至 statSync/readFileSync 前目标消失的竞态窗口）均直接拒绝；业务背景：CR R1 P1-S2；影响范围：targetStat 与 existingContent。
    try {
      // 对最终目标（普通路径或软链真实目标）做 statSync 校验，必须为普通文件（拒绝目录/FIFO/socket/设备）；业务背景：TC-CHTS-10 防阻塞与防误写；影响范围：targetStat。
      const targetStat = statSync(targetPath);
      // 显式拒绝目录路径；影响范围：EISDIR。
      if (targetStat.isDirectory()) {
        throw new ThresholdEnvFileError("EISDIR", "环境变量路径指向目录，已拒绝写入（EISDIR）");
      }
      // 显式拒绝 FIFO/socket/块设备等非普通文件；影响范围：EINVAL。
      if (!targetStat.isFile()) {
        throw new ThresholdEnvFileError("EINVAL", "环境变量路径不是普通文件，已拒绝写入（EINVAL）");
      }
      // 显式校验当前进程对已有目标文件具备写权限（父目录可写但文件 0o444 亦须拒绝）；业务背景：TC-CHTS-12 W_OK 门禁；影响范围：权限校验。
      try {
        // 检查当前进程写权限；影响范围：W_OK。
        accessSync(targetPath, fs.constants.W_OK);
      } catch (accessErr) {
        // 提取权限错误码并按安全异常上抛；影响范围：accessCode。
        const accessCode = (accessErr as NodeJS.ErrnoException)?.code;
        throw new ThresholdEnvFileError(
          typeof accessCode === "string" && STANDARD_ERRNO_RE.test(accessCode) ? accessCode : "EACCES",
          formatSafeEnvFileError(accessErr),
        );
      }
      // 保留原文件权限位供后续 chmodSync 还原；影响范围：TC-CHTS-09 保留 0o640。
      targetMode = targetStat.mode & 0o777;
      // 读取原文件完整 UTF-8 内容用于原位更新；影响范围：existingContent。
      existingContent = readFileSync(targetPath, "utf8");
    } catch (targetErr) {
      // 已是受控安全异常直接透传；影响范围：错误透传。
      if (targetErr instanceof ThresholdEnvFileError) {
        throw targetErr;
      }
      // 此处遇到的任何系统错误（含目标在竞态窗口消失产生的 ENOENT）严禁回退 needsCreate，必须直接抛出安全异常；业务背景：CR R1 P1-S2；影响范围：防软链覆写。
      const targetCode = (targetErr as NodeJS.ErrnoException)?.code;
      throw new ThresholdEnvFileError(
        typeof targetCode === "string" && STANDARD_ERRNO_RE.test(targetCode) ? targetCode : "UNKNOWN",
        formatSafeEnvFileError(targetErr),
      );
    }
  }

  // 计算更新后的完整文件内容（先完成纯内存计算，异常时零磁盘写入）；影响范围：nextContent。
  const nextContent = updateThresholdEnvFileContent(existingContent, updates);

  // 确定最终目标所在目录（同目录保证同文件系统原子 rename）；影响范围：targetDir。
  const targetDir = path.dirname(targetPath);

  // 新建分支下按需递归创建缺失父目录，并对本次新建目录显式 chmod 0o755 以抵消受限 umask；业务背景：TC-CHTS-09；影响范围：缺失父目录创建。
  if (needsCreate) {
    try {
      // 自下而上收集当前尚不存在的祖先目录列表，仅对新建目录设置 0o755 绝不改动已有目录权限；影响范围：missingDirs。
      const missingDirs: string[] = [];
      // 从直接父目录开始向上回溯祖先目录；影响范围：cursor。
      let cursor = targetDir;
      // 逐级检查祖先目录存在性直至命中已存在目录或文件系统根；影响范围：祖先目录遍历。
      while (true) {
        try {
          // 检测当前祖先目录是否已存在；影响范围：已存在目录边界。
          statSync(cursor);
          // 命中已存在祖先目录即停止收集，绝不修改既有目录权限；影响范围：循环退出。
          break;
        } catch (statErr) {
          // 非 ENOENT 错误（如沿途权限拒绝 EACCES）立即中断上抛；影响范围：异常传播。
          if ((statErr as NodeJS.ErrnoException)?.code !== "ENOENT") {
            throw statErr;
          }
          // 记录该层缺失目录，待 mkdirSync 成功后逐一补设 0o755；影响范围：missingDirs。
          missingDirs.push(cursor);
          // 计算上一级父目录路径；影响范围：parent。
          const parent = path.dirname(cursor);
          // 抵达根目录仍不存在时终止循环避免死循环；影响范围：根目录防呆。
          if (parent === cursor) break;
          // 推进游标至上一级祖先目录；影响范围：cursor。
          cursor = parent;
        }
      }
      // 仅当存在缺失目录时递归创建并逐层显式 chmod 0o755 抵消 umask(0o077)；影响范围：目录权限。
      if (missingDirs.length > 0) {
        // 递归创建缺失祖先目录树；影响范围：targetDir。
        fs.mkdirSync(targetDir, { recursive: true, mode: 0o755 });
        // 对本次新建的每一级目录显式设定 0o755（绕过进程 umask 掩码限制）；影响范围：新建目录权限。
        for (const createdDir of missingDirs) {
          chmodSync(createdDir, 0o755);
        }
      }
    } catch (mkdirErr) {
      // 目录探测或创建失败统一转换为脱敏安全异常；影响范围：错误收敛。
      throw new ThresholdEnvFileError(
        typeof (mkdirErr as NodeJS.ErrnoException)?.code === "string" &&
          STANDARD_ERRNO_RE.test((mkdirErr as NodeJS.ErrnoException).code!)
          ? (mkdirErr as NodeJS.ErrnoException).code!
          : "UNKNOWN",
        formatSafeEnvFileError(mkdirErr),
      );
    }
  }

  // 在真实目标同目录构造随机独占临时文件路径；影响范围：tmpPath。
  const baseName = path.basename(targetPath);
  const tmpPath = path.join(
    targetDir,
    `.${baseName}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
  );
  // 追踪已打开描述符与本次创建的临时文件，确保失败时仅清理本次临时文件且绝不误删其他文件；影响范围：故障清理。
  let fd: number | null = null;
  let tmpCreated = false;

  try {
    // 以 O_WRONLY | O_CREAT | O_EXCL（0o600）独占创建临时文件；业务背景：防竞态覆盖与符号链接攻击；影响范围：fd。
    fd = openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600,
    );
    // 标记临时文件已创建，后续异常需清理该精确路径；影响范围：tmpCreated。
    tmpCreated = true;
    // 向临时文件描述符完整写入更新后文本；影响范围：tmpPath 内容。
    writeFileSync(fd, nextContent, "utf8");
    // 显式关闭描述符确保数据刷出后解除句柄占用；影响范围：fd。
    closeSync(fd);
    fd = null;
    // 显式 chmodSync 为目标权限位（新建 0o644，更新保留原 mode），彻底抵消受限 umask；业务背景：TC-CHTS-09；影响范围：tmpPath 权限。
    chmodSync(tmpPath, targetMode);
    // 同目录原子 rename 替换目标文件；业务背景：保障任意时刻读到完整旧文件或完整新文件；影响范围：targetPath。
    renameSync(tmpPath, targetPath);
    // 替换完成后取消清理标记；影响范围：tmpCreated。
    tmpCreated = false;
  } catch (ioErr) {
    // 异常时先关闭未关闭描述符；影响范围：资源回收。
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // 清理阶段忽略关闭异常以免覆盖主错误
      }
    }
    // 异常时仅删除本次创建的 tmpPath，绝不触碰同目录其他文件；影响范围：TC-CHTS-12 精准清理。
    if (tmpCreated) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // 清理阶段忽略删临时文件异常以免覆盖主错误
      }
    }
    // 若已是受控安全错误直接上抛，否则转换为脱敏安全错误；影响范围：错误收敛。
    if (ioErr instanceof ThresholdEnvFileError) {
      throw ioErr;
    }
    const rawCode = (ioErr as NodeJS.ErrnoException)?.code;
    throw new ThresholdEnvFileError(
      typeof rawCode === "string" && STANDARD_ERRNO_RE.test(rawCode) ? rawCode : "UNKNOWN",
      formatSafeEnvFileError(ioErr),
    );
  }
}

// 默认子进程同步执行器：通过 execFile 数组传参（绝不经 shell）调用同步脚本，固定 5000ms 超时；业务背景：AC-4 零 shell 注入；影响范围：syncLaunchctlKeys。
function defaultRunSyncCommand(options: RunSyncCommandOptions): Promise<void> {
  // 包装 execFile 回调为 Promise，失败时仅保留错误对象供脱敏格式化；影响范围：子进程执行。
  return new Promise<void>((resolve, reject) => {
    // 以数组参数形式直接拉起 POSIX 脚本，严禁经由 shell 拼接防止命令注入；影响范围：execFile。
    execFile(
      options.scriptPath,
      options.args,
      {
        // 强制应用 5000ms 执行超时上限；影响范围：timeout。
        timeout: options.timeoutMs,
        // 传入最小白名单子进程环境变量表；影响范围：env。
        env: options.env,
        // 隐藏子进程控制台窗口（跨平台兼容选项）；影响范围：windowsHide。
        windowsHide: true,
      },
      (error) => {
        // 存在非零退出、超时强杀或启动异常时拒绝 Promise；影响范围：错误回传。
        if (error) {
          reject(error);
          return;
        }
        // 退出码为 0 时正常完成同步；影响范围：成功收口。
        resolve();
      },
    );
  });
}

// 将 launchctl 同步子进程错误收敛为脱敏中文告警（仅含分阶段提示 + 退出码或标准错误码，严禁拼接 stdout/stderr/堆栈）；业务背景：TC-CHTS-15/20 零泄露门禁；影响范围：syncLaunchctlKeys。
function formatSafeLaunchctlWarning(error: unknown): string {
  // 提取受控元数据字段（killed/code/signal），绝不读取 message/stack/stdout/stderr；影响范围：安全收敛。
  const e = error as { code?: unknown; killed?: unknown; signal?: unknown } | null | undefined;
  // 识别 execFile 超时强杀或显式 ETIMEDOUT；影响范围：TC-CHTS-20 超时分支。
  if (e?.killed === true || e?.code === "ETIMEDOUT") {
    return "launchctl 同步超时（ETIMEDOUT），已更新 .env 与当前进程，后续新启 GUI 进程可能仍读取旧环境";
  }
  // 识别脚本非零退出码（如 exit 1 / exit 7）；影响范围：TC-CHTS-15/20 非零退出分支。
  if (typeof e?.code === "number" && Number.isInteger(e.code)) {
    return `launchctl 同步脚本执行失败（exit ${e.code}），已更新 .env 与当前进程，后续新启 GUI 进程可能仍读取旧环境`;
  }
  // 识别标准 POSIX 错误码（如 ENOENT / EACCES）；影响范围：脚本启动失败分支。
  if (typeof e?.code === "string" && STANDARD_ERRNO_RE.test(e.code)) {
    return `launchctl 同步启动失败（${e.code}），已更新 .env 与当前进程，后续新启 GUI 进程可能仍读取旧环境`;
  }
  // 识别进程信号中断（如 SIGTERM / SIGKILL）；影响范围：信号终止分支。
  if (typeof e?.signal === "string" && /^[A-Z0-9_]{1,16}$/.test(e.signal)) {
    return `launchctl 同步进程异常终止（${e.signal}），已更新 .env 与当前进程，后续新启 GUI 进程可能仍读取旧环境`;
  }
  // 其余未知异常统一归口为安全兜底提示；影响范围：兜底脱敏。
  return "launchctl 同步失败（UNKNOWN），已更新 .env 与当前进程，后续新启 GUI 进程可能仍读取旧环境";
}

// 调用 apply-context-thresholds-env.sh --force-keys <K1>,<K2> 强制同步指定阈值键至 macOS launchd，严格使用最小白名单子环境并脱敏返回告警；业务背景：AC-4/AC-5；影响范围：index.server.ts。
export async function syncLaunchctlKeys(
  keys: ReadonlyArray<ThresholdEnvVar>,
  options: SyncLaunchctlOptions,
): Promise<{ synced: true } | { synced: false; warning: string }> {
  // 过滤仅保留 4 个白名单核心阈值键并去重；影响范围：参数安全边界。
  const filteredKeys: ThresholdEnvVar[] = [];
  // 遍历调用方传入的键名列表并剔除重复与非白名单键；影响范围：filteredKeys。
  for (const key of keys) {
    // 仅当键属于 AGENT_CTX_THRESHOLD_MAP 且尚未收录时加入列表；影响范围：白名单过滤。
    if (Object.prototype.hasOwnProperty.call(AGENT_CTX_THRESHOLD_MAP, key) && !filteredKeys.includes(key)) {
      filteredKeys.push(key);
    }
  }
  // 无有效键时直接返回成功无需拉起子进程；影响范围：空列表快路径。
  if (filteredKeys.length === 0) {
    return { synced: true };
  }

  // 解析并展开同步脚本绝对路径（默认 ~/.agents/scripts/apply-context-thresholds-env.sh）；影响范围：scriptPath。
  const scriptPath = options.applyScriptPath
    ? path.resolve(expandHomePath(options.applyScriptPath.trim()))
    : path.join(os.homedir(), ".agents", "scripts", "apply-context-thresholds-env.sh");
  // 解析并展开必填的已解析 .env 路径（确保不含字面 ~/ 且与写盘路径完全一致）；影响范围：AGENT_CTX_ENV_FILE。
  const resolvedEnvFilePath = path.resolve(expandHomePath(options.resolvedEnvFilePath.trim()));
  // 确定最小系统基础变量来源；影响范围：sourceEnv。
  const sourceEnv = options.baseEnv ?? process.env;
  // 严格构造最小白名单子进程环境（严禁整份透传 process.env 防止泄露无关哨兵或敏感变量）；业务背景：TC-CHTS-15 零泄露门禁；影响范围：childEnv。
  const childEnv: NodeJS.ProcessEnv = {};
  // 仅从父环境摘取白名单内存在字符串值的系统基础变量；影响范围：childEnv 基础字段。
  for (const allowedKey of CHILD_ENV_BASE_ALLOWLIST) {
    // 读取单个允许透传的系统环境变量；影响范围：val。
    const val = sourceEnv[allowedKey];
    // 仅复制非 undefined 的字符串值；影响范围：childEnv。
    if (typeof val === "string") {
      childEnv[allowedKey] = val;
    }
  }
  // 始终显式写入已解析的 .env 绝对路径，杜绝写 A 读 B；影响范围：AGENT_CTX_ENV_FILE。
  childEnv[AGENT_CTX_ENV_FILE_VAR] = resolvedEnvFilePath;

  // 仅当显式配置或测试注入时写入 AGENT_CTX_SYNC_STATE_FILE（展开 ~/）；业务背景：支持测试注入与隔离 Electron E2E；影响范围：AGENT_CTX_SYNC_STATE_FILE。
  const explicitStatePath =
    options.syncStateFilePath?.trim() || sourceEnv.AGENT_CTX_SYNC_STATE_FILE?.trim();
  // 若存在显式状态文件路径则展开 ~/ 并规范为绝对路径注入子环境；影响范围：childEnv.AGENT_CTX_SYNC_STATE_FILE。
  if (explicitStatePath) {
    childEnv.AGENT_CTX_SYNC_STATE_FILE = path.resolve(expandHomePath(explicitStatePath));
  }
  // 仅当显式配置或测试注入时写入 AGENT_CTX_LAUNCHCTL_BIN（展开 ~/）；业务背景：支持测试注入与隔离 Electron E2E；影响范围：AGENT_CTX_LAUNCHCTL_BIN。
  const explicitLaunchctlBin =
    options.launchctlBin?.trim() || sourceEnv.AGENT_CTX_LAUNCHCTL_BIN?.trim();
  // 若存在显式 launchctl 路径则展开 ~/ 并规范为绝对路径注入子环境；影响范围：childEnv.AGENT_CTX_LAUNCHCTL_BIN。
  if (explicitLaunchctlBin) {
    childEnv.AGENT_CTX_LAUNCHCTL_BIN = path.resolve(expandHomePath(explicitLaunchctlBin));
  }

  // 选择注入的同步执行器或默认 execFile 执行器；影响范围：runner。
  const runner = options.runSyncCommand ?? defaultRunSyncCommand;
  try {
    // 以数组传参、5000ms 超时与最小白名单环境调用执行器将指定阈值键强制同步到 launchctl；影响范围：launchctl 同步。
    await runner({
      // 传入默认脚本路径或经 ~ 展开与 path.resolve 规范化的注入同步脚本路径（白名单校验针对的是阈值键名与子进程环境变量）；影响范围：scriptPath。
      scriptPath,
      // 传入经白名单过滤后的 --force-keys 强制键名列表，用于强制覆盖指定阈值键并同步到 launchctl（与无参模式保留外部显式覆盖的 P1-6 保护区分开）；影响范围：--force-keys。
      args: ["--force-keys", filteredKeys.join(",")],
      // 传入严格收敛的最小白名单子进程环境变量（防敏感凭据泄漏）；影响范围：childEnv。
      env: childEnv,
      // 设定 5000ms 超时上限防止子进程挂死拖垮服务端请求；影响范围：LAUNCHCTL_SYNC_TIMEOUT_MS。
      timeoutMs: LAUNCHCTL_SYNC_TIMEOUT_MS,
    });
    // 执行返回 0 表示同步成功；影响范围：返回值。
    return { synced: true };
  } catch (error) {
    // 执行非零退出、超时或启动失败时降级返回脱敏告警，不抛异常阻塞已生效的 .env 与进程更新；影响范围：AC-5 降级分支。
    return {
      synced: false,
      warning: formatSafeLaunchctlWarning(error),
    };
  }
}
