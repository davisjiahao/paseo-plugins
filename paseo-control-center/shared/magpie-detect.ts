import { DEFAULT_MAGPIE_PORT } from "./constants"; // 引入默认 Magpie 端口 3425 常量（§4.2.1）

// 改动原因：冻结跨模块共享的 Magpie URL 判定纯函数；业务背景：供 T0 适配器与 M2/M4 统一识别指向 Magpie 3425 的本地端点（DEC-009）；影响范围：adapters、M2 MagpieImporter、M4 RetirementScanner
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0"]); // 视为本机回环的目标主机名集合

/**
 * 判断给定 URL 是否指向本机 Magpie 服务（默认端口 3425），零外部依赖以便前后端与 M2/M4 复用。
 */
export function isMagpieUrl(url?: string, magpiePort: number = DEFAULT_MAGPIE_PORT): boolean { // 对齐 03 §4.2.1 冻结签名
  if (typeof url !== "string") return false; // 非字符串或空值直接返回 false
  const trimmed = url.trim(); // 去除首尾空白
  if (!trimmed) return false; // 空字符串不是有效 Magpie URL
  try {
    const parsed = new URL(trimmed); // 使用标准 URL 解析器校验协议、主机与端口
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false; // 仅识别 HTTP(S) 协议端点
    const host = parsed.hostname.toLowerCase(); // 统一小写主机名便于比对
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80; // 解析显式端口或协议默认端口
    if (!LOOPBACK_HOSTS.has(host)) return false; // 非本机回环主机不判定为本机 Magpie
    return port === magpiePort; // 端口精确命中 magpiePort（默认 3425）即视为指向 Magpie
  } catch {
    const fallbackPattern = new RegExp(`(?:127\\.0\\.0\\.1|localhost|\\[::1\\]):${magpiePort}(?:[/?#]|$)`, "i"); // 兼容非完整 URL 片段的回退匹配
    return fallbackPattern.test(trimmed); // 仅当显式含本机地址与目标端口时返回 true
  }
}

/**
 * 判断模型别名或 provider 标识是否引用了 Magpie（如 `magpie/group/normal` 或 `magpie`）。
 */
export function isMagpieModelRef(modelRef?: string): boolean { // 辅助检测 Pi/OpenCode/Paseo 模型引用
  if (typeof modelRef !== "string") return false; // 非字符串直接跳过
  const normalized = modelRef.trim().toLowerCase(); // 统一小写并裁剪空白
  return normalized === "magpie" || normalized.startsWith("magpie/"); // 精确匹配 magpie 命名空间前缀
}

/**
 * 判断给定 URL 是否指向本机 Paseo Control Center 指定端口（可选校验路径前缀）。
 */
export function isPccLocalUrl(url: string | undefined, activePort: number, expectedPathPrefix?: string): boolean { // 统一校验接管目标 URL 是否指向当前端口
  if (typeof url !== "string") return false; // 非字符串直接拒绝
  try {
    const parsed = new URL(url.trim()); // 解析目标 URL
    if (parsed.protocol !== "http:") return false; // 本地数据面仅允许 HTTP 回环
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return false; // 仅认可回环主机
    const port = parsed.port ? Number(parsed.port) : 80; // 提取实际端口号
    if (port !== activePort) return false; // 端口必须精确匹配当前活跃端口
    if (expectedPathPrefix && !parsed.pathname.startsWith(expectedPathPrefix)) return false; // 若指定路径前缀（如 /mcp/agy 或 /v1）则强制校验
    return true; // 全部条件通过
  } catch {
    return false; // 非法 URL 一律视为未指向 PCC
  }
}
