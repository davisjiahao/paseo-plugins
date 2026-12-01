// 改动原因：实现全链路统一脱敏器 Redactor；业务背景：确保任意日志、预览 Diff、错误摘要与 RPC 响应零明文泄露，且 <8 字符短密钥全掩码为 ****（REQ-013/AC-018/TC-007）；影响范围：secrets-vault、takeover-tx、adapters、M1–M4

const COMMON_SECRET_PATTERNS: readonly RegExp[] = [ // 兜底识别常见明文凭据格式的正则集合
  /\bBearer\s+[A-Za-z0-9._~+/-]{6,}=*/gi, // HTTP Bearer 头令牌
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}\b/g, // OpenAI / Anthropic 风格 API Key
  /\bAIza[0-9A-Za-z_-]{20,}\b/g, // Google Gemini API Key
  /\bpcc_[A-Za-z0-9_-]{12,}\b/g, // Control Center 本地生成的网关 Token 前缀格式
];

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

export class Redactor { // 维护已知敏感值集合并提供字符串/对象深度脱敏
  private readonly secrets = new Set<string>(); // 内存注册的敏感明文集合（绝不落盘）

  registerSecret(value: string | undefined | null): void { // 注册一条需要强制拦截的敏感值
    if (typeof value !== "string") return; // 忽略空值
    const trimmed = value.trim(); // 去除首尾空白
    if (trimmed.length === 0) return; // 空串不注册
    this.secrets.add(trimmed); // 登记明文供多编码形态匹配
  }

  unregisterSecret(value: string | undefined | null): void { // 移除已销毁或轮换的旧值引用
    if (typeof value !== "string") return; // 忽略空值
    this.secrets.delete(value.trim()); // 从集合删除
  }

  clear(): void { // 清空内存登记表
    this.secrets.clear();
  }

  /**
   * 脱敏任意文本：覆盖已知明文、JSON 转义、URL 编码、Base64 变体以及常见密钥模式。
   */
  redactString(input: string): string { // 供日志、预览 Diff、错误消息统一调用
    if (!input) return input; // 空串直接返回
    let output = input; // 初始化脱敏结果

    // 按长度降序替换，防止短串先截断长串导致残余明文
    const sortedSecrets = [...this.secrets].sort((a, b) => b.length - a.length); // 降序排列注册敏感串
    for (const secret of sortedSecrets) { // 逐个敏感值扫描全部常见编码形式
      const masked = maskSecret(secret); // 计算安全掩码（<8 为 ****）
      const variants = new Set<string>([secret]); // 原始明文形态
      const jsonEscaped = JSON.stringify(secret).slice(1, -1); // JSON 字符串转义形态
      if (jsonEscaped !== secret) variants.add(jsonEscaped); // 加入 JSON 转义变体
      const urlEncoded = encodeURIComponent(secret); // URL 百分号编码形态
      if (urlEncoded !== secret) variants.add(urlEncoded); // 加入 URL 编码变体
      if (secret.length >= 6) { // 仅对长度 >=6 的值扫描 Base64 变体避免误伤常见普通单词
        const b64 = Buffer.from(secret, "utf8").toString("base64"); // 标准 Base64 形态
        variants.add(b64); // 加入标准 Base64
        const b64NoPad = b64.replace(/=+$/, ""); // 无填充 Base64 形态
        if (b64NoPad.length >= 8) variants.add(b64NoPad); // 加入无填充 Base64
      }
      for (const variant of variants) { // 替换全部变体
        if (!variant) continue; // 跳过空串
        if (output.includes(variant)) { // 快速子串命中后再执行全局替换
          output = output.replace(new RegExp(escapeRegExp(variant), "g"), masked); // 全局脱敏替换
        }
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

    return output; // 返回脱敏后安全文本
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
