import { randomUUID } from "node:crypto"; // 避免替换凭据时覆盖仍在使用的引用
import type { ConfigStore } from "../../core/config-store"; // 按配置实例隔离不同宿主的写队列
import type { SecretsVault } from "../../core/secrets-vault"; // 回收凭据时使用原有 Vault API
import { normalizeMcpStoredConfig } from "./types"; // 从最终配置确认凭据引用仍有无归属

const queues = new WeakMap<ConfigStore, Promise<void>>(); // 同一配置实例的三条写入入口共用队列

export function runWithMcpWriteLock<T>(config: ConfigStore, task: () => Promise<T>): Promise<T> { // 串行化判重、Vault 修改与配置提交
  const next = (queues.get(config) ?? Promise.resolve()).then(task); // 等待上一次写入完全提交或回收
  queues.set(config, next.then(() => undefined, () => undefined)); // 失败及时释放队列给后续请求
  return next; // 返回当前任务的实际结果
}

function referencedMcpSecrets(config: ConfigStore): Set<string> { // 以实际持久化配置为引用所有权来源
  const { servers } = normalizeMcpStoredConfig(config.read("mcp")); // 收集所有上游的 Vault 引用
  return new Set(servers.flatMap((server) => [...Object.values(server.envSecretRefs ?? {}), ...Object.values(server.headerSecretRefs ?? {})])); // 保护环境变量与请求头引用
}

export async function deleteUnreferencedMcpSecrets(config: ConfigStore, secrets: SecretsVault, refs: readonly string[]): Promise<void> { // 调用方持有 MCP 写锁
  if (!refs.length) return; // 无候选引用时不读取配置
  const live = referencedMcpSecrets(config); // 读取已提交配置，确认引用未被任何上游使用
  for (const ref of refs) { // 逐个回收当前操作拥有的候选引用
    if (!live.has(ref)) await secrets.delete(ref).catch(() => undefined); // Vault 故障不掩盖调用方原始结果
  }
}

export async function stageMcpSecret(config: ConfigStore, secrets: SecretsVault, preferredRef: string, value: string, staged: string[]): Promise<string> { // 旧入口继续采用原引用命名，冲突时安全换代
  const previous = secrets.get(preferredRef); // 判断是否已有旧配置依赖的值
  if (previous === value) return preferredRef; // 幂等复用与目标值一致的引用
  const available = previous === undefined && !referencedMcpSecrets(config).has(preferredRef); // 已被配置引用的空槽也不能提前写入
  const ref = available ? preferredRef : `${preferredRef}:${randomUUID()}`; // 不覆盖已有引用，即使配置提交失败
  staged.push(ref); // 调用方识别本次独占的引用
  await secrets.set(ref, "mcp_secret", value); // 先保存凭据，再提交配置引用
  return ref; // 配置只引用 Vault 键
}
