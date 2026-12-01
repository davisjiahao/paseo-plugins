import { MANAGED_TARGET_IDS } from "../../../shared/constants"; // 引入 6 个受管目标固定顺序
import type { ManagedTargetId } from "../../../shared/types"; // 引入目标 ID 类型
import type { PathResolver } from "../paths"; // 引入路径解析器
import { AgyClientAdapter } from "./agy"; // 引入 AGY 适配器
import { ClaudeClientAdapter } from "./claude"; // 引入 Claude 适配器
import { CodexClientAdapter } from "./codex"; // 引入 Codex 适配器
import { OpenCodeClientAdapter } from "./opencode"; // 引入 OpenCode 适配器
import { PaseoClientAdapter } from "./paseo"; // 引入 Paseo 适配器
import { PiClientAdapter } from "./pi"; // 引入 Pi 适配器
import type { ClientAdapter } from "./types"; // 引入适配器统一接口

// 改动原因：统一装配并导出全部 6 个受管目标适配器；业务背景：供 T0 Core、TakeoverTransaction 与 M4 退场扫描一致消费；影响范围：index.server.ts、tests/core/

export function createClientAdapters(paths: PathResolver): Map<ManagedTargetId, ClientAdapter> { // 按固定顺序构造 6 目标适配器映射表
  const list: ClientAdapter[] = [
    new AgyClientAdapter(paths),
    new CodexClientAdapter(paths),
    new ClaudeClientAdapter(paths),
    new PiClientAdapter(paths),
    new OpenCodeClientAdapter(paths),
    new PaseoClientAdapter(paths),
  ]; // 覆盖全部 6 个受管客户端
  const map = new Map<ManagedTargetId, ClientAdapter>(); // 构造有序 Map
  for (const id of MANAGED_TARGET_IDS) { // 校验并按常量顺序挂载
    const found = list.find((item) => item.targetId === id);
    if (!found) throw new Error(`缺少适配器实现: ${id}`);
    map.set(id, found);
  }
  return map; // 返回完整映射表
}

export * from "./types"; // 重导出统一接口与工具
export { patchCodexConfigToml } from "./toml-patcher"; // 重导出 Codex 保注释补丁器
export { AgyClientAdapter } from "./agy"; // 重导出 AGY 适配器
export { CodexClientAdapter } from "./codex"; // 重导出 Codex 适配器
export { ClaudeClientAdapter } from "./claude"; // 重导出 Claude 适配器
export { PiClientAdapter } from "./pi"; // 重导出 Pi 适配器
export { OpenCodeClientAdapter } from "./opencode"; // 重导出 OpenCode 适配器
export { PaseoClientAdapter } from "./paseo"; // 重导出 Paseo 适配器
