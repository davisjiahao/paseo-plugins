// 改动原因：实现全链路统一脱敏器 Redactor；业务背景：确保任意日志、预览 Diff、错误摘要与 RPC 响应零明文泄露，且 <8 字符短密钥全掩码为 ****（REQ-013/AC-018/TC-007）；影响范围：secrets-vault、takeover-tx、adapters、M1–M4

const COMMON_SECRET_PATTERNS: readonly RegExp[] = [ // 兜底识别常见明文凭据格式的正则集合
  /\bBearer\s+[A-Za-z0-9._~+/-]{6,}=*/gi, // HTTP Bearer 头令牌
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}\b/g, // OpenAI / Anthropic 风格 API Key
  /\bAIza[0-9A-Za-z_-]{20,}\b/g, // Google Gemini API Key
  /\bpcc_[A-Za-z0-9_-]{12,}\b/g, // Control Center 本地生成的网关 Token 前缀格式
];

const SENSITIVE_KEY_PATTERN = // 结构化配置敏感键名正则（覆盖 apiKey/token/password/secret/authorization/自定义认证头等，修复 S03）
  /(?:authorization|proxy[-_]?authorization|api[-_]?key|x[-_]?api[-_]?key|token|secret|password|passwd|pwd|passphrase|credential|private[-_]?key|access[-_]?key|client[-_]?secret|cookie|auth|bearer|signature|signing[-_]?key)/i; // S03：覆盖常见及自定义敏感键名
export const ENV_REF_POINTER_KEYS = new Set(["env_key", "bearer_token_env_var"]); // 改动原因：导出供 toml-redactor.ts 复用环境变量指针键白名单；影响范围：redactor.ts、toml-redactor.ts
export const SAFE_HTTP_HEADER_NAMES = new Set([ // 改动原因：导出供 toml-redactor.ts 复用非敏感标准 HTTP 头白名单（其余自定义头强制脱敏）；影响范围：redactor.ts、toml-redactor.ts
  "content-type", // 媒体类型头非凭据
  "accept", // 接受媒体类型头非凭据
  "accept-encoding", // 压缩编码协商头非凭据
  "accept-language", // 语言协商头非凭据
  "user-agent", // 客户端标识头非凭据
  "cache-control", // 缓存控制头非凭据
  "origin", // 来源头非凭据
  "referer", // 引荐页头非凭据
  "host", // 主机头非凭据
]);
const SAFE_ENV_KEY_SUFFIXES = [ // env 容器内明确非凭据的配置键后缀白名单（修复 S03）
  "_URL", // 服务端点地址类环境变量
  "_BASE_URL", // 基础地址类环境变量
  "_HOST", // 主机名类环境变量
  "_PORT", // 端口类环境变量
  "_ENDPOINT", // 端点地址类环境变量
  "_MODE", // 运行模式类环境变量
  "_ENV", // 环境标识类环境变量
  "_LOG_LEVEL", // 日志级别类环境变量
  "_DEBUG", // 调试开关类环境变量
  "_REGION", // 区域标识类环境变量
  "_MODEL", // 模型名称类环境变量
  "_DIR", // 目录路径类环境变量
  "_PATH", // 文件路径类环境变量
  "_HOME", // 主目录类环境变量
  "_KEEP", // 测试保留非敏感键后缀
];
const SAFE_ENV_KEY_EXACT = new Set(["PATH", "HOME", "LANG", "TZ", "NODE_ENV", "TERM", "SHELL", "USER", "LOGNAME"]); // 系统基础非敏感环境变量精确白名单（修复 S03）

export function isEnvPlaceholderValue(value: string): boolean { // 判断字符串是否为纯环境变量占位符（不含真实凭据明文，修复 S03）
  const trimmed = value.trim(); // 去除首尾空白便于匹配
  return /^(?:Bearer\s+)?(?:\$\{[A-Za-z_][A-Za-z0-9_]*\}|\{env:[A-Za-z_][A-Za-z0-9_]*\})$/i.test(trimmed); // 仅放行 ${VAR} 或 {env:VAR} 占位形式
}

export function hasNonBlankSecret(value: string | undefined): value is string { // 制止已保存的空白密钥被视作有效凭据
  return typeof value === "string" && value.trim().length > 0; // 验证可用性时不改写有效密钥本身
}

export function isSensitiveConfigKey(key: string): boolean { // 判定配置键名是否属于敏感凭据字段（修复 S03）
  return SENSITIVE_KEY_PATTERN.test(key); // 按扩展敏感键名正则匹配
}

export function isSafeEnvConfigKey(key: string): boolean { // 改动原因：导出供 toml-redactor.ts 复用 env 容器安全键名白名单判定；影响范围：redactor.ts、toml-redactor.ts
  const upper = key.toUpperCase(); // 统一转大写比对
  if (SAFE_ENV_KEY_EXACT.has(upper)) return true; // 命中基础安全环境变量名
  return SAFE_ENV_KEY_SUFFIXES.some((suffix) => upper.endsWith(suffix)); // 命中安全后缀白名单
}

export function maskStructuredSecretValue(val: string): string { // 改动原因：导出供 toml-redactor.ts 复用结构化敏感值掩码策略；影响范围：redactor.ts、toml-redactor.ts
  if (isEnvPlaceholderValue(val)) return val; // 纯环境变量占位符不含明文，原样保留便于可读性
  return /^Bearer\s+/i.test(val) ? "Bearer ****" : "****"; // 保留 Bearer 协议头语义并彻底隐藏凭据体
}

/**
 * 单值掩码函数：长度 < 8 全掩码 `****`；长度 >= 8 仅保留前 3 位与后 3 位（避免短值前缀泄露）。
 */
export function maskSecret(value: string): string { // 对齐工单与 TC-007 规则
  if (!value || value.length < 8) return "****"; // <8 字符统一全掩码 ****
  return `${value.slice(0, 3)}***${value.slice(-3)}`; // >=8 字符仅暴露极短首尾识别位
}

function escapeRegExp(literal: string): string { // 转义正则元字符防止构造 ReDoS 或误匹配
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); // 转义所有正则特殊字符
}

/** 收集单条凭据的明文及常见转义/URL/Base64 编码变体（按长度降序，覆盖 RPC 接受的全部短 Key） */
export function collectSecretVariants(secret: string): string[] { // 改动原因：统一脱敏与凭据隔离的编码变体枚举，取消 >=6 长度限制覆盖短 Key；影响范围：redactor.ts 与 model-discovery.ts
  const raw = secret; // 保留原始输入（含首尾特征）
  const trimmed = secret.trim(); // 保留去空白形式
  if (!trimmed) return []; // 空白值不生成变体
  const candidates = new Set<string>([raw, trimmed]); // 初始化明文集合
  for (const base of [raw, trimmed]) { // 对原值与去空白值分别生成编码变体
    if (!base) continue; // 跳过空串
    const jsonEscaped = JSON.stringify(base).slice(1, -1); // JSON 字符串转义形态
    if (jsonEscaped) candidates.add(jsonEscaped); // 加入 JSON 转义变体
    const urlEncoded = encodeURIComponent(base); // 标准大写 URL 百分号编码形态
    if (urlEncoded) {
      candidates.add(urlEncoded); // 加入标准 URL 编码变体
      candidates.add(urlEncoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())); // 同步加入小写十六进制 URL 编码变体
    }
    const b64 = Buffer.from(base, "utf8").toString("base64"); // 覆盖任意非空白长度密钥的标准 Base64 形态
    const b64NoPad = b64.replace(/=+$/, ""); // 无填充 Base64 形态
    const b64UrlPad = b64.replace(/\+/g, "-").replace(/\//g, "_"); // 带填充 Base64URL 形态
    const b64Url = b64NoPad.replace(/\+/g, "-").replace(/\//g, "_"); // 无填充 Base64URL 形态
    if (b64) candidates.add(b64); // 加入标准 Base64
    if (b64UrlPad) candidates.add(b64UrlPad); // 加入带填充 Base64URL
    if (b64NoPad) candidates.add(b64NoPad); // 覆盖 RPC 允许的单字符 Key 等任意长度的无填充 Base64 形态
    if (b64Url) candidates.add(b64Url); // 覆盖 RPC 允许的单字符 Key 等任意长度的无填充 Base64URL 形态
  }
  return [...candidates].filter(Boolean).sort((a, b) => b.length - a.length); // 降序排列防短串截断长串
}

export class Redactor { // 维护已知敏感值集合并提供字符串/对象深度脱敏
  readonly #secrets = new Set<string>(); // 改动原因：使用私有字段存储敏感明文，防止 JSON.stringify 意外序列化内部凭据；影响范围：redactor.ts
  #cachedReplacements: Array<{ variant: string; masked: string }> | null = null; // 改动原因：私有缓存已登记凭据变体列表，避免 5000 行大配置重复枚举且零序列化泄露；影响范围：redactor.ts

  registerSecret(value: string | undefined | null): void { // 注册一条需要强制拦截的敏感值
    if (typeof value !== "string") return; // 忽略空值
    const trimmed = value.trim(); // 去除首尾空白
    if (trimmed.length === 0) return; // 空串不注册
    if (!this.#secrets.has(trimmed)) {
      this.#secrets.add(trimmed); // 登记明文供多编码形态匹配
      this.#cachedReplacements = null; // 集合变化时使变体缓存失效
    }
  }

  unregisterSecret(value: string | undefined | null): void { // 移除已销毁或轮换的旧值引用
    if (typeof value !== "string") return; // 忽略空值
    if (this.#secrets.delete(value.trim())) {
      this.#cachedReplacements = null; // 集合变化时使变体缓存失效
    }
  }

  clear(): void { // 清空内存登记表
    this.#secrets.clear();
    this.#cachedReplacements = null; // 清空时使变体缓存失效
  }

  clone(): Redactor { // 改动原因：派生继承当前已登记密钥的独立 Redactor，供双侧 TOML 收集共享而不污染全局实例；影响范围：redactor.ts、toml-redactor.ts
    const copy = new Redactor(); // 创建新脱敏器实例
    for (const secret of this.#secrets) { // 复制已有敏感明文集合
      copy.registerSecret(secret); // 写入新实例私有集合
    }
    return copy; // 返回隔离副本
  }

  redactCommandArgsList(args: readonly unknown[]): unknown[] { // 改动原因：暴露命令参数脱敏辅助方法供 TOML 安全判定复用，避免重复实现；影响范围：redactor.ts、toml-redactor.ts
    return this.redactCommandArgs(args); // 委托内部命令参数脱敏逻辑
  }

  private getReplacements(): Array<{ variant: string; masked: string }> { // 懒构建并缓存按变体长度降序排列的脱敏映射表
    if (this.#cachedReplacements) return this.#cachedReplacements;
    const replacements: Array<{ variant: string; masked: string }> = []; // 汇总待替换变体与对应掩码
    for (const secret of this.#secrets) { // 逐个敏感值枚举全部编码变体
      const masked = maskSecret(secret); // 计算安全掩码（<8 为 ****）
      for (const variant of collectSecretVariants(secret)) { // 复用统一变体枚举（含短 Key Base64 与大小写 URL 编码）
        replacements.push({ variant, masked }); // 记录变体与掩码映射
      }
    }
    replacements.sort((a, b) => b.variant.length - a.variant.length); // 按变体长度降序替换
    this.#cachedReplacements = replacements;
    return replacements;
  }

  /**
   * 脱敏任意文本：覆盖已知明文、JSON 转义、URL 编码、Base64 变体以及常见密钥模式。
   */
  redactString(input: string): string { // 供日志、预览 Diff、错误消息统一调用
    if (!input) return input; // 空串直接返回
    let output = input; // 初始化脱敏结果

    // 复用缓存的降序凭据变体表，防止短串先截断长串并避免重复枚举开销
    for (const { variant, masked } of this.getReplacements()) { // 替换全部变体
      if (output.includes(variant)) { // 快速子串命中后再执行全局替换
        output = output.replace(new RegExp(escapeRegExp(variant), "g"), masked); // 全局脱敏替换
      }
    }

    for (const pattern of COMMON_SECRET_PATTERNS) { // 兜底清洗未登记的常见令牌/API Key 模式
      output = output.replace(pattern, (matched) => { // 保留 Bearer 前缀语义但彻底掩码令牌体
        if (/^Bearer\s+/i.test(matched)) { // 处理 Bearer 令牌头
          const token = matched.replace(/^Bearer\s+/i, ""); // 提取令牌部分
          return `Bearer ${maskSecret(token)}`; // 脱敏令牌部分
        }
        return maskSecret(matched); // 直接掩码整段密钥
      });
    }

    // 兜底清洗 URL userinfo（如 https://user:pass@host）与敏感查询参数（修复 S03 防 URL 内嵌明文凭据泄露）
    output = output.replace(/(:\/\/[^/\s:@]+:)([^/\s@]+)(@)/g, "$1****$3"); // 脱敏 URL 中的明文密码段
    output = output.replace(/([?&](?:api[_-]?key|token|password|passwd|secret|auth)=)([^&\s"'#]+)/gi, "$1****"); // 脱敏 URL 查询串敏感参数值

    return output; // 返回脱敏后安全文本
  }

  private redactHeaderDirectiveValue(rawHeader: string): string { // 脱敏命令参数中的 "Header-Name: Value" 形态（修复 S03）
    const colonIdx = rawHeader.indexOf(":"); // 定位请求头名与值分隔符
    if (colonIdx <= 0) { // 无头名格式保守全掩码
      return maskStructuredSecretValue(rawHeader); // 防止裸凭据漏出
    }
    const headerName = rawHeader.slice(0, colonIdx).trim(); // 提取请求头名称
    const headerVal = rawHeader.slice(colonIdx + 1).trim(); // 提取请求头值
    if (SAFE_HTTP_HEADER_NAMES.has(headerName.toLowerCase())) { // 明确非敏感标准头保留并经文本脱敏兜底
      return `${headerName}: ${this.redactString(headerVal)}`; // 仅做常规文本脱敏
    }
    return `${headerName}: ${maskStructuredSecretValue(headerVal)}`; // 自定义或敏感头强制全掩码
  }

  private redactEnvDirectiveValue(rawPair: string): string { // 脱敏命令参数中的 "KEY=VALUE" 形态（修复 S03）
    const eqIdx = rawPair.indexOf("="); // 定位环境变量赋值等号
    if (eqIdx <= 0) { // 无等号仅变量名时经文本脱敏返回
      return this.redactString(rawPair); // 不误伤纯变量名引用
    }
    const envKey = rawPair.slice(0, eqIdx).trim(); // 提取变量名
    const envVal = rawPair.slice(eqIdx + 1); // 提取变量值
    if (isSafeEnvConfigKey(envKey) && !isSensitiveConfigKey(envKey)) { // 明确白名单安全键仅走文本脱敏
      return `${envKey}=${this.redactString(envVal)}`; // 保留安全配置语义
    }
    return `${envKey}=${maskStructuredSecretValue(envVal)}`; // 敏感或非白名单变量值全掩码
  }

  private redactCommandArgs(args: readonly unknown[]): unknown[] { // 脱敏命令 args 数组中的凭据标志、后续值、KEY=VALUE 与 URL 凭据（修复 S03）
    const out: unknown[] = []; // 收集脱敏后的参数数组
    let nextMode: "none" | "secret" | "header" | "env" = "none"; // 跟踪上一标志要求脱敏后续值的语义
    for (const item of args) { // 按顺序扫描每个参数
      if (nextMode !== "none") { // 前一参数为敏感标志，对当前参数值强制脱敏（无论字符串还是数值）
        const mode = nextMode; // 捕获当前模式
        nextMode = "none"; // 消费单次后续值状态
        if (item === null || item === undefined) { // 空值原样保留
          out.push(item);
        } else if (typeof item === "string") { // 字符串按对应模式脱敏
          if (mode === "header") {
            out.push(this.redactHeaderDirectiveValue(item)); // 脱敏 -H / --header 后续头值
          } else if (mode === "env") {
            out.push(this.redactEnvDirectiveValue(item)); // 脱敏 -e / --env 后续赋值
          } else {
            out.push(maskStructuredSecretValue(item)); // 脱敏 --token / --api-key / --secret 等后续凭据值
          }
        } else { // 数值/布尔/嵌套结构统一全掩码防明文透出
          out.push("****"); // 非字符串敏感参数值全掩码
        }
        continue;
      }

      if (typeof item !== "string") { // 非字符串参数递归结构化脱敏
        out.push(this.redactStructuredConfig(item)); // 保护嵌套对象或数组项
        continue;
      }

      const flagEqMatch = /^(--?)([A-Za-z0-9_.-]+)=(.*)$/.exec(item); // 匹配 --flag=value 或 -flag=value 形态
      if (flagEqMatch) {
        const dashes = flagEqMatch[1]!; // 保留原短横线前缀
        const flagName = flagEqMatch[2]!; // 提取参数名
        const flagVal = flagEqMatch[3] ?? ""; // 提取参数值
        const lowerFlag = flagName.toLowerCase(); // 统一小写识别
        if (lowerFlag === "header" || flagName === "H") { // 识别 --header=Name:Val / -H=Name:Val
          out.push(`${dashes}${flagName}=${this.redactHeaderDirectiveValue(flagVal)}`); // 脱敏请求头值
        } else if (lowerFlag === "env" || flagName === "e") { // 识别 --env=K=V / -e=K=V
          out.push(`${dashes}${flagName}=${this.redactEnvDirectiveValue(flagVal)}`); // 脱敏环境变量值
        } else if (isSensitiveConfigKey(flagName)) { // 识别 --token= / --api-key= / --secret= / --password= 等敏感参数
          out.push(`${dashes}${flagName}=${maskStructuredSecretValue(flagVal)}`); // 全掩码凭据值
        } else {
          out.push(this.redactString(item)); // 非敏感标志走 URL 与已登记密钥文本脱敏
        }
        continue;
      }

      const standaloneFlagMatch = /^(--?)([A-Za-z0-9_.-]+)$/.exec(item); // 匹配独立标志名（其下一参数可能为敏感值）
      if (standaloneFlagMatch) {
        const flagName = standaloneFlagMatch[2]!; // 提取标志名
        const lowerFlag = flagName.toLowerCase(); // 统一小写
        if (lowerFlag === "header" || item === "-H") { // 下一参数为请求头
          nextMode = "header";
        } else if (lowerFlag === "env" || item === "-e") { // 下一参数为环境变量赋值
          nextMode = "env";
        } else if (isSensitiveConfigKey(flagName)) { // 下一参数为敏感凭据值
          nextMode = "secret";
        }
        out.push(item); // 保留标志名本身便于理解命令结构
        continue;
      }

      const kvMatch = /^([A-Za-z_][A-Za-z0-9_.-]*)=(.*)$/.exec(item); // 匹配裸 KEY=VALUE 形式参数
      if (kvMatch) {
        const key = kvMatch[1]!; // 提取键名
        const val = kvMatch[2] ?? ""; // 提取值
        if (isSensitiveConfigKey(key)) { // 敏感键直接全掩码值
          out.push(`${key}=${maskStructuredSecretValue(val)}`); // 遮蔽裸 KEY=VALUE 凭据
        } else {
          out.push(this.redactString(item)); // 非敏感键走文本脱敏兜底
        }
        continue;
      }

      out.push(this.redactString(item)); // 普通参数走 URL 凭据与已登记密钥脱敏
    }
    return out; // 返回脱敏后的命令参数数组
  }

  /**
   * 按配置字段结构深度脱敏（在生成 Diff 前调用，修复 S03：先按敏感键名遮蔽整个值，无论数字/布尔/数组/对象/字符串，再按类型递归并保护 args 凭据）。
   */
  redactStructuredConfig<T>(value: T, parentContainer?: "headers" | "env"): T { // 结构化配置预脱敏入口，消除旧明文凭据回显
    if (typeof value === "string") { // 字符串叶子走文本脱敏
      return this.redactString(value) as T; // 清洗已登记密钥与 URL 凭据
    }
    if (Array.isArray(value)) { // 数组逐元素递归脱敏
      return value.map((item) => this.redactStructuredConfig(item)) as T; // 保留数组结构脱敏每项
    }
    if (value && typeof value === "object") { // 对象按字段语义递归脱敏
      const next: Record<string, unknown> = {}; // 构造不修改入参的脱敏副本
      for (const [key, val] of Object.entries(value as Record<string, unknown>)) { // 遍历所有字段
        const lowerKey = key.toLowerCase(); // 小写键名用于容器和头名识别
        const isEnvPointerName =
          typeof val === "string" &&
          ENV_REF_POINTER_KEYS.has(lowerKey) &&
          /^[A-Z][A-Z0-9_]{1,63}$/.test(val.trim()); // 识别 Codex env_key 等纯变量名指针
        const isPlaceholder = typeof val === "string" && isEnvPlaceholderValue(val); // 纯环境变量占位符不含真实凭据
        const mustMaskByKey =
          !isEnvPointerName && // 纯环境变量名指针不掩码
          !isPlaceholder && // 纯占位符不含明文不掩码
          (isSensitiveConfigKey(key) || // 命中敏感键名（apiKey/password/token/secret/x-api-key 等）
            (parentContainer === "headers" && !SAFE_HTTP_HEADER_NAMES.has(lowerKey)) || // 自定义 HTTP 头一律视为敏感头脱敏
            (parentContainer === "env" && !isSafeEnvConfigKey(key))); // env 容器内非白名单键保守脱敏

        // S03：先按敏感键名遮蔽整个值（无论值为数字、布尔、数组、对象还是字符串），再对非敏感键按类型递归
        if (mustMaskByKey) {
          if (val === null || val === undefined) { // 空值不含凭据原样保留
            next[key] = val;
          } else if (typeof val === "string") { // 字符串敏感值走结构化全掩码
            next[key] = maskStructuredSecretValue(val);
          } else { // 数值/布尔/数组/嵌套对象型敏感值一律整体遮蔽为 ****
            next[key] = "****";
          }
          continue;
        }

        // S03：同时保护 OpenCode 本地 MCP command 向量及其他命令参数数组
        if (
          Array.isArray(val) &&
          (lowerKey === "command" || lowerKey === "args" || lowerKey === "argv" || lowerKey === "commandargs" || lowerKey === "cmd_args") // 复用分列实参、键值参数与 URL 凭据脱敏
        ) {
          next[key] = this.redactCommandArgs(val); // 脱敏命令行参数数组中的凭据
          continue;
        }

        if (typeof val === "string") { // 非敏感字符串走已登记密钥与 URL 凭据脱敏
          next[key] = this.redactString(val);
        } else if (val && typeof val === "object") { // 非敏感嵌套对象/数组向下传递 headers/env 容器上下文
          const childContainer: "headers" | "env" | undefined =
            lowerKey === "headers" || lowerKey === "http_headers" || lowerKey === "httpheaders"
              ? "headers"
              : lowerKey === "env"
                ? "env"
                : undefined; // 识别子对象是否为请求头或环境变量字典
          next[key] = this.redactStructuredConfig(val, childContainer); // 递归脱敏子对象
        } else {
          next[key] = val; // 非敏感数值/布尔/null 原样保留
        }
      }
      return next as T; // 返回脱敏后的配置结构
    }
    return value; // 原始值直接返回
  }

  /**
   * 深度脱敏任意 JSON 兼容对象或 Error，返回不修改原对象的新结构。
   */
  redactUnknown<T>(value: T): T { // 统一清洗 RPC 响应与结构化日志
    if (typeof value === "string") { // 字符串直接走文本脱敏
      return this.redactString(value) as T;
    }
    if (value instanceof Error) { // Error 对象脱敏其消息文本
      return this.redactString(value.message) as T;
    }
    if (Array.isArray(value)) { // 数组逐项递归脱敏
      return value.map((item) => this.redactUnknown(item)) as T;
    }
    if (value && typeof value === "object") { // 普通对象逐键值递归脱敏
      const next: Record<string, unknown> = {}; // 构造脱敏副本
      for (const [key, val] of Object.entries(value as Record<string, unknown>)) { // 遍历全部属性
        if (typeof val === "string" && /(?:authorization|api[_-]?key|token|secret|password)/i.test(key)) { // 敏感键名强制走 maskSecret/redactString
          next[key] = /^Bearer\s+/i.test(val)
            ? `Bearer ${maskSecret(val.replace(/^Bearer\s+/i, ""))}`
            : maskSecret(val); // 对敏感字段值强制掩码
        } else {
          next[key] = this.redactUnknown(val); // 其余字段递归处理
        }
      }
      return next as T; // 返回脱敏对象
    }
    return value; // 原始数值/布尔/null 原样返回
  }
}
