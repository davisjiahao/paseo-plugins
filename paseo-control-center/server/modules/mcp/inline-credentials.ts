import { isSensitiveConfigKey } from "../../core/redactor"; // 复用结构化敏感键判定
import { isSensitiveKeyValue } from "./magpie-importer"; // 复用 MCP 对已知令牌前缀的识别

function sensitiveQueryValue(key: string, value: string): boolean { // 识别认证参数或以已知令牌形态出现的值
  return key.toLowerCase() === "key" || isSensitiveConfigKey(key) || isSensitiveKeyValue("", value); // 仅在 URL 查询中将独立 key 视为认证参数
}

export function hasMcpUrlCredentials(url: URL): boolean { // 仅检查 URL 中无法安全迁移的凭据
  return Boolean(url.username || url.password) || [...url.searchParams].some(([key, value]) => sensitiveQueryValue(key, value)); // 同时覆盖编码后的查询键
}

export function redactMcpUrl(raw: string): string { // 给历史 URL 输出安全管理视图
  try {
    const url = new URL(raw); // 结构化解析可识别编码后的敏感键
    if (!hasMcpUrlCredentials(url)) return raw; // 普通地址保持精确原值
    url.username = ""; // 去除 userinfo 用户名
    url.password = ""; // 去除 userinfo 口令
    const query = [...url.searchParams]; // 保留普通查询与重复参数顺序
    url.search = ""; // 按原顺序重建已脱敏查询
    for (const [key, value] of query) url.searchParams.append(key, sensitiveQueryValue(key, value) ? "****" : value); // 所有敏感值完全掩码
    return url.toString(); // 仅返回管理面展示字符串
  } catch {
    return "****"; // 无法安全解析的历史值不回传
  }
}

function hasCredentialsInArgs(args: readonly string[]): boolean { // 原始 argv 与 shell 命令体共用已知凭据规则
  const urlHasCredentials = (value: string): boolean => { // 参数自身也可能是远程地址
    try { return hasMcpUrlCredentials(new URL(value)); } catch { return false; } // 普通参数无需符合 URL 格式
  }; // 解析失败时交由正常传输格式检查
  return args.some((arg, index) => { // 扫描每个参数及与之关联的值
    const value = arg.trim(); // 匹配前缀时忽略首尾空格
    if (urlHasCredentials(value) || isSensitiveKeyValue("", value)) return true; // 裸认证值及嵌入 URL
    const binding = /^(?:--?|\/)?([\w.-]+)\s*(?:=|:)\s*(.*)$/s.exec(value); // 支持 --flag=value、KEY=value 与认证头
    if (binding && (isSensitiveConfigKey(binding[1]!) || urlHasCredentials(binding[2]!) || isSensitiveKeyValue("", binding[2]!))) return true; // 非凭据键也不能藏已知密钥
    if (/^--?[\w.-]+$/.test(value) && isSensitiveConfigKey(value) && args[index + 1] !== undefined) return true; // 拦截 --token secret
    const directive = /^(-H|-e|--header|--env)(?:[=\s]*(.*))?$/s.exec(value); // 兼容紧邻、等号与分离参数
    if (!directive) return false; // 保留不相关的普通参数
    const pair = /^(\s*[^:=\s]+)\s*[:=]\s*(.*)$/s.exec(directive[2] || args[index + 1] || ""); // 解析 Header: value 或 KEY=value
    return pair !== null && (isSensitiveConfigKey(pair[1]!) || isSensitiveKeyValue("", pair[2]!) || urlHasCredentials(pair[2]!)); // 允许合法的非认证头或环境设置
  });
}

export function hasInlineMcpCredentials(url: string | undefined, args: readonly string[] = [], command?: string): boolean { // 快速导入预览及写前共同校验
  if (hasCredentialsInArgs(url === undefined ? args : [url, ...args])) return true; // 同时检查远程地址和直接传入的 argv
  if (!command || !/(?:^|[\\/])(?:sh|bash|dash|zsh|ash|ksh|fish)(?:\.exe)?$/i.test(command.trim())) return false; // 普通可执行文件的参数不作为 shell 解释
  const commandFlag = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/i.test(arg) || arg === "--command"); // 识别 -c、-lc 与 --command
  const body = commandFlag >= 0 ? args[commandFlag + 1] : undefined; // 只检查 shell 实际接收的命令体
  if (!body) return false; // shell 脚本路径和其他参数保持普通 argv 处理
  const words = body.match(/(?:[^\s'";|&()<>\\]|\\.|"[^"]*"|'[^']*')+/g) ?? []; // 按常见 shell 分隔符和引用切词，始终只读扫描
  return hasCredentialsInArgs(words.map((word) => word.replace(/^(['"])(.*)\1$/s, "$2"))); // 恢复整项引用中的值供共享规则匹配
}
