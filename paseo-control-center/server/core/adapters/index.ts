import { MANAGED_TARGET_IDS } from "../../../shared/constants"; // 引入 7 个受管目标固定顺序
import type { ManagedTargetId, TargetInspection } from "../../../shared/types"; // 引入目标 ID 类型
import type { PathResolver } from "../paths"; // 引入路径解析器
import { HermesClientAdapter } from "./hermes";
import { AgyClientAdapter } from "./agy"; // 引入 AGY 适配器
import { ClaudeClientAdapter } from "./claude"; // 引入 Claude 适配器
import { CodexClientAdapter } from "./codex"; // 引入 Codex 适配器
import { OpenCodeClientAdapter } from "./opencode"; // 引入 OpenCode 适配器
import { PaseoClientAdapter } from "./paseo"; // 引入 Paseo 适配器
import { PiClientAdapter } from "./pi"; // 引入 Pi 适配器
import { sha256Buffer } from "../atomic-fs";
import type { ClientAdapter } from "./types"; // 引入适配器统一接口

// 改动原因：统一装配并导出全部 7 个受管目标适配器；业务背景：供 T0 Core、TakeoverTransaction 与 M4 退场扫描一致消费；影响范围：index.server.ts、tests/core/

export function createClientAdapters(paths: PathResolver): Map<ManagedTargetId, ClientAdapter> { // 按固定顺序构造 7 目标适配器映射表
  const list: ClientAdapter[] = [
    new AgyClientAdapter(paths),
    new CodexClientAdapter(paths),
    new ClaudeClientAdapter(paths),
    new PiClientAdapter(paths),
    new OpenCodeClientAdapter(paths),
    new HermesClientAdapter(paths),
    new PaseoClientAdapter(paths),
  ]; // 覆盖全部 7 个受管客户端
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
export { HermesClientAdapter };
export { AgyClientAdapter } from "./agy"; // 重导出 AGY 适配器
export { CodexClientAdapter } from "./codex"; // 重导出 Codex 适配器
export { ClaudeClientAdapter } from "./claude"; // 重导出 Claude 适配器
export { PiClientAdapter } from "./pi"; // 重导出 Pi 适配器
export { OpenCodeClientAdapter } from "./opencode"; // 重导出 OpenCode 适配器
export { PaseoClientAdapter } from "./paseo"; // 重导出 Paseo 适配器

// 单个 CLI 在扫描结果中只出现一次。自检保留各档的独立适配器，避免只核验 default。
export async function inspectTargetScopes(
  paths: PathResolver, adapter: ClientAdapter, port: number, epoch: number, token?: string,
) {
  const live = await adapter.inspect(port, epoch, token);
  const scopes: { adapter: ClientAdapter; dims: TargetInspection["applicableDimensions"] }[] = [];
  if (live.targetId !== "hermes" && live.targetId !== "agy") {
    return { live, scopes: [{ adapter, dims: live.applicableDimensions }] };
  }
  const inspections = [{ adapter, view: live }];
  if (live.targetId === "hermes") {
    live.profiles = { default: live.settings ?? { profile: "default" }, ...live.profiles };
    live.profileInspections = {};
    for (const profile of Object.keys(live.profiles).sort()) {
      if (profile === "default") continue;
      const scoped = new HermesClientAdapter(paths, profile);
      inspections.push({ adapter: scoped, view: await scoped.inspect(port, epoch, token) });
    }
  }
  for (const { adapter: scoped, view } of inspections) {
    // 两个独立维度可单独启用。未安装另一维度不等于已接管的维度漂移。
    const dims = view.applicableDimensions.filter((d) => view.dimensionStatuses[d] === "taken_over");
    if (dims.length) scopes.push({ adapter: scoped, dims });
    if (live.profileInspections && view.settings?.profile) {
      const { status, dimensionStatuses, files, magpieRefs, parseErrors, notes, effectiveConfigFingerprint } = view;
      // 保留合并前各档状态，单独接管一个维度也算生效。
      const partial = dims.length && !Object.values(dimensionStatuses).includes("drifted") && !magpieRefs.length && !parseErrors.length;
      live.profileInspections[view.settings.profile] = {
        status: partial ? "TakenOver" : status, dimensionStatuses, files, magpieRefs, parseErrors, notes, effectiveConfigFingerprint,
      };
    }
  }
  if (inspections.length > 1) {
    live.files = inspections.flatMap(({ view }) => view.files);
    live.magpieRefs = inspections.flatMap(({ view }) => view.magpieRefs);
    live.parseErrors = inspections.flatMap(({ view }) => view.parseErrors);
    live.effectiveConfigFingerprint = sha256Buffer(JSON.stringify(inspections.map(({ view }) => view.effectiveConfigFingerprint)));
  }
  if (live.parseErrors.length) live.status = "ParseError";
  else if (inspections.some(({ view }) => Object.values(view.dimensionStatuses).includes("drifted"))) live.status = "Drifted";
  else if (live.magpieRefs.length) live.status = "Magpie-Managed";
  else if (scopes.length) live.status = "TakenOver";
  else if (live.files.some((file) => file.existed)) live.status = "Unmanaged";
  return { live, scopes };
}
