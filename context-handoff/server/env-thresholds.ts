// 引入同步文件系统接口，仅在服务端读取阈值 .env 文件（绝不进入 client/shared bundle）；业务背景：统一 Hook 与插件阈值配置源；影响范围：服务端环境变量解析模块。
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
  // 合并优先级（process.env > .env > storedSettings > schema 默认值）后的最终生效配置；影响范围：运行时阈值判定。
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
  // 显式传入字符串路径时优先采用（空串视为禁用）；影响范围：显式路径注入。
  if (typeof envFile === "string") {
    // 清洗显式传入的路径字符串；影响范围：路径预处理。
    const trimmedExplicit = envFile.trim();
    // 非空时展开 ~/ 后返回，空串时跳过文件读取；影响范围：路径解析。
    return trimmedExplicit ? expandHomePath(trimmedExplicit) : null;
  }
  // 其次读取 AGENT_CTX_ENV_FILE 环境变量以支持单测与外部覆盖；影响范围：环境变量路径覆盖。
  const envConfiguredPath = env[AGENT_CTX_ENV_FILE_VAR]?.trim();
  // 环境变量路径非空时展开 ~/ 后返回；影响范围：环境变量路径生效。
  if (envConfiguredPath) return expandHomePath(envConfiguredPath);
  // 未指定任何自定义路径时回退默认共享阈值文件路径；业务背景：对齐 Hook 与插件默认事实源；影响范围：生产默认路径。
  return path.join(os.homedir(), ".agents", "env", "context-thresholds.env");
}

// 安全读取并解析阈值 .env 文件；文件不存在或不可读时静默返回空映射绝不抛错；业务背景：保证插件零崩溃容错；影响范围：resolveEffectiveSettings。
function readThresholdEnvFile(envFilePath: string | null): Partial<Record<ThresholdEnvVar, string>> {
  // 路径为空表示跳过文件读取；影响范围：禁读分支。
  if (!envFilePath) return {};
  // 在容错块内同步读取 UTF-8 文本并解析白名单键值；影响范围：文件 I/O 容错。
  try {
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

// 针对单组阈值（主会话或子会话）依次尝试 4 层候选基线，返回首个严格满足 handoff < compact 的合法组合；业务背景：P1-1 合并后强制保证交接早于压缩，越界组合成对回退并同步剔除失效 envOverrides；影响范围：resolveEffectiveSettings。
function resolveThresholdPair(
  pair: ThresholdPairSpec,
  normalizedStored: ContextHandoffSettings,
  effectiveEnv: NodeJS.ProcessEnv,
  fileValues: Partial<Record<ThresholdEnvVar, string>>,
): { handoff: ResolvedKeyCandidate; compact: ResolvedKeyCandidate } {
  // 解析 process.env 中的 Handoff 严格合法整数值；影响范围：候选基线 1。
  const procHandoff = parseStrictThresholdToken(effectiveEnv[pair.handoffEnvVar]);
  // 解析 .env 文件中的 Handoff 严格合法整数值；影响范围：候选基线 1 与 2。
  const fileHandoff = parseStrictThresholdToken(fileValues[pair.handoffEnvVar]);
  // 解析 process.env 中的 /compact 严格合法整数值；影响范围：候选基线 1。
  const procCompact = parseStrictThresholdToken(effectiveEnv[pair.compactEnvVar]);
  // 解析 .env 文件中的 /compact 严格合法整数值；影响范围：候选基线 1 与 2。
  const fileCompact = parseStrictThresholdToken(fileValues[pair.compactEnvVar]);
  // 读取已补全缺省字段的持久化 Handoff 基线值；影响范围：候选基线 1、2、3。
  const storedHandoff = normalizedStored[pair.handoffKey];
  // 读取已补全缺省字段的持久化 /compact 基线值；影响范围：候选基线 1、2、3。
  const storedCompact = normalizedStored[pair.compactKey];

  // 按指定层级规则构建单键候选值及来源元数据；业务背景：复用完整合并与纯 .env 叠加两层逻辑；影响范围：resolveThresholdPair。
  const buildLayeredKey = (
    envVar: ThresholdEnvVar,
    procVal: number | null,
    fileVal: number | null,
    storedVal: number,
    includeProcessEnv: boolean,
  ): ResolvedKeyCandidate => {
    // 允许使用 process.env 且值合法时返回 process.env 覆盖记录；影响范围：候选基线 1。
    if (includeProcessEnv && procVal !== null) {
      // 返回 process.env 生效值与来源元数据；影响范围：envOverrides。
      return { value: procVal, override: { envVar, source: "process.env", value: procVal } };
    }
    // 否则当 .env 文件值合法时返回 env-file 覆盖记录；影响范围：候选基线 1 与 2。
    if (fileVal !== null) {
      // 返回 .env 生效值与来源元数据；影响范围：envOverrides。
      return { value: fileVal, override: { envVar, source: "env-file", value: fileVal } };
    }
    // 两层环境变量均无合法值时采用持久化基线值且不写入 envOverrides；影响范围：基线回退。
    return { value: storedVal };
  };

  // 按优先级依次构造 4 组候选基线：完整合并 → 纯 .env 覆盖叠加 storedSettings → storedSettings → DEFAULT_SETTINGS；业务背景：P1-1 成对回退链；影响范围：主/子阈值不变量保障。
  const candidates: Array<{ handoff: ResolvedKeyCandidate; compact: ResolvedKeyCandidate }> = [
    {
      // 候选基线 1：process.env > .env > storedSettings 完整合并后的 Handoff 阈值；影响范围：正常合法单/双键覆盖。
      handoff: buildLayeredKey(pair.handoffEnvVar, procHandoff, fileHandoff, storedHandoff, true),
      // 候选基线 1：process.env > .env > storedSettings 完整合并后的 /compact 阈值；影响范围：正常合法单/双键覆盖。
      compact: buildLayeredKey(pair.compactEnvVar, procCompact, fileCompact, storedCompact, true),
    },
    {
      // 候选基线 2：剥离冲突的 process.env 覆盖，回退至纯 .env 叠加 storedSettings 的 Handoff 阈值；影响范围：process.env 越界回退。
      handoff: buildLayeredKey(pair.handoffEnvVar, procHandoff, fileHandoff, storedHandoff, false),
      // 候选基线 2：剥离冲突的 process.env 覆盖，回退至纯 .env 叠加 storedSettings 的 /compact 阈值；影响范围：process.env 越界回退。
      compact: buildLayeredKey(pair.compactEnvVar, procCompact, fileCompact, storedCompact, false),
    },
    {
      // 候选基线 3：剥离全部环境变量与 .env 覆盖，回退至持久化 storedSettings 的 Handoff 阈值；影响范围：.env 越界回退。
      handoff: { value: storedHandoff },
      // 候选基线 3：剥离全部环境变量与 .env 覆盖，回退至持久化 storedSettings 的 /compact 阈值；影响范围：.env 越界回退。
      compact: { value: storedCompact },
    },
    {
      // 候选基线 4：最终兜底回退至 schema 默认值（天然保证 handoff < compact）；影响范围：storedSettings 自身倒挂兜底。
      handoff: { value: DEFAULT_SETTINGS[pair.handoffKey] },
      // 候选基线 4：最终兜底回退至 schema 默认 /compact 阈值；影响范围：storedSettings 自身倒挂兜底。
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

// 合并最终生效阈值配置：优先级 process.env > .env 文件 > 插件持久化 settings > schema 默认值，并按主/子分组强制保证 handoff < compact；业务背景：统一插件与 Hook 阈值口径并防压缩抢跑；影响范围：handoff-engine 与 index.server。
export function resolveEffectiveSettings(
  storedSettings: Partial<ContextHandoffSettings> | ContextHandoffSettings,
  env?: NodeJS.ProcessEnv,
  envFile?: string | null,
): ResolvedEffectiveSettings {
  // 先将持久化配置补全为满足 schema 默认值的只读基线对象（不修改调用方原对象）；影响范围：storedSettings > schema 默认值。
  const normalizedStored: ContextHandoffSettings = normalizeStoredSettings(storedSettings);
  // 复制一份可变输出对象用于写入最终生效的分组阈值；业务背景：保持基线快照与输出结果分离；影响范围：返回值 settings。
  const merged: ContextHandoffSettings = { ...normalizedStored };
  // 确定本次读取的环境变量映射（默认使用当前进程 process.env）；影响范围：process.env 注入。
  const effectiveEnv = env ?? process.env;
  // 计算并读取可选的 .env 兜底文件（文件不存在静默跳过）；影响范围：.env 文件兜底。
  const fileValues = readThresholdEnvFile(resolveThresholdEnvFilePath(effectiveEnv, envFile));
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
