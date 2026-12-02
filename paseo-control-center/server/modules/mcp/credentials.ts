import { hasNonBlankSecret } from "../../core/redactor"; // 与 Provider 共用有效凭据检查
import type { SecretsVault } from "../../core/secrets-vault"; // 使用 Vault 热读接口
import type { McpStoredServer } from "./types"; // 统一管理面与运行态的凭据解析

export const MCP_ENV_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\{env:([A-Za-z_][A-Za-z0-9_]*)\}/gi; // 支持两种引用，也支持 Bearer 等前缀

export interface MissingMcpCredential { // 管理面只暴露所需字段名
  scope: "env" | "header"; // 凭据所在字典
  key: string; // 配置键名
}

export function resolveMcpServerCredentials(server: Pick<McpStoredServer, "env" | "headers" | "envSecretRefs" | "headerSecretRefs">, vault: Pick<SecretsVault, "get">, hostEnv: NodeJS.ProcessEnv) { // 在内存解引用，配置与列表仍不保存明文
  const missing: MissingMcpCredential[] = []; // 收集未解析字段供启动与 UI 共用
  const resolvedSecrets = new Set<string>(); // 环境值从未进入 Vault，供运行态登记脱敏
  const resolve = (scope: MissingMcpCredential["scope"], values?: Record<string, string>, refs?: Record<string, string>) => { // 逐个解析 env 或 header
    const result: Record<string, string> = Object.create(null); // 防止外部键名触碰对象原型
    for (const key of new Set([...Object.keys(values ?? {}), ...Object.keys(refs ?? {})])) { // 同时涵盖已有明文配置和 Vault 引用
      const ref = Object.hasOwn(refs ?? {}, key) ? refs?.[key] : undefined; // 仅读取条目自身的引用
      const secret = ref === undefined ? undefined : vault.get(ref); // 优先从 Vault 读取凭据
      if (hasNonBlankSecret(secret)) { // Vault 已保存真实字面值，保留原字节并跳过环境引用解析
        result[key] = secret; // 允许真实密钥中含有和占位符相同的字符
        continue; // 仅对源配置字段解析占位符
      }
      const value = Object.hasOwn(values ?? {}, key) ? values?.[key] : undefined; // Vault 缺失时允许解析原占位符
      let unavailable = value === undefined || (ref !== undefined && !hasNonBlankSecret(value)); // 缺失或空白的 Vault 值不可传给上游
      const resolved = value?.replace(MCP_ENV_REFERENCE, (_, dollar: string | undefined, brace: string | undefined) => { // 保持 Bearer 等非占位部分
        const name = (dollar ?? brace)!; // 取两种引用之一的变量名
        const replacement = Object.hasOwn(hostEnv, name) ? hostEnv[name] : undefined; // 限定读取宿主白字典中的已有值
        if (!hasNonBlankSecret(replacement)) { // 空白环境值不能用于认证
          unavailable = true; // 阻止任何占位文本发给上游
          return ""; // 未完成的字段整体丢弃
        }
        resolvedSecrets.add(replacement); // 运行日志也需对宿主环境密钥脱敏
        return replacement; // 仅用于本次建连
      }); // 完成单个字段的内存解析
      if (unavailable || resolved?.match(MCP_ENV_REFERENCE)) missing.push({ scope, key }); // 上游永远收不到残留引用
      else if (resolved !== undefined) result[key] = resolved; // 保存完整解析的字段
    }
    return result; // 不修改持久化输入
  }; // 两种传输字典共用相同校验
  const env = resolve("env", server.env, server.envSecretRefs); // 解析 stdio 环境覆盖
  const headers = resolve("header", server.headers, server.headerSecretRefs); // 解析远程请求头
  return { env, headers, missing, resolvedSecrets }; // 管理面仅使用 missing，连接池消费内存值
}
