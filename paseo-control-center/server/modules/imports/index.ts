import { importApplyRpc, importPreviewRpc } from "../../../shared/rpc"; // 引入快速导入共享 RPC 契约
import type { ModuleContext, ServerModuleRegistrar } from "../../core/module-context"; // 引入 T0 模块上下文与注册器签名
import { getMcpModuleController } from "../mcp"; // 引入 MCP 模块控制器以便通知活跃会话刷新工具列表
import { DEFAULT_MCP_SOURCE_READERS } from "./mcp-readers"; // 引入 6 源 MCP 只读读取器列表
import { DEFAULT_PROVIDER_SOURCE_READERS } from "./provider-readers"; // 接入批准的七个 Provider 来源
import { QuickImportService } from "./service"; // 引入快速导入核心服务
import type { SourceReader } from "./types"; // 引入读取器扩展接口

// 改动原因：挂载跨工具快速导入服务端模块 registerImportsModule；业务背景：在首个 await 前同步注册 pcc.import.preview 与 pcc.import.apply（遵循 Paseo 0.18.x 同步冻结贡献表约束），并在 MCP 导入后广播 mcp_changed 与通知工具列表变更（03 CONTRACT1）；影响范围：server/modules/imports/、index.server.ts

export function createImportsModuleRegistrar(extraReaders: readonly SourceReader[] = []): ServerModuleRegistrar { // 支持 QI-02 无痛追加 Provider 来源读取器的模块工厂
  return (ctx: ModuleContext): void => {
    const service = new QuickImportService({
      ctx,
      readers: [...DEFAULT_MCP_SOURCE_READERS, ...DEFAULT_PROVIDER_SOURCE_READERS, ...extraReaders], // 两类来源独立扫描后统一预览
    });

    // 必须在首个 await 前同步挂载全部 pcc.import.* RPC
    ctx.server.handle(importPreviewRpc, async (input) => {
      return service.preview(input);
    });

    ctx.server.handle(importApplyRpc, async (input) => {
      const result = await service.apply(input);
      if (result.ok && result.results.some((item) => item.kind === "provider" && item.outcome === "imported")) { // 只有已提交的 Provider 才刷新列表
        ctx.emitEvent("providers_changed", "quick_import"); // 沿用 Providers 刷新事件，不包含上游数据
      } // 混合批次可同时触发两类事件
      if (result.ok && result.importedServerIds.length > 0) {
        const mcpController = getMcpModuleController(ctx);
        if (mcpController) {
          await mcpController.hub.notifyToolsListChanged(); // 通知活跃客户端触发按需列表刷新
        }
        ctx.emitEvent("mcp_changed", `quick_import:imported=${result.summary.imported}`); // 广播脱敏事件驱动客户端实时刷新
      }
      if (!result.ok) {
        return {
          ok: false as const,
          code: result.code,
          message: result.message,
        };
      }
      return {
        ok: true as const,
        summary: result.summary,
        results: result.results,
        bySource: result.bySource,
      };
    });
  };
}

export const registerImportsModule: ServerModuleRegistrar = createImportsModuleRegistrar(); // 默认 MCP 与 Provider 快速导入挂载入口
export type { SourceReader, SourceReadResult, ImportCandidate, ImportReaderContext } from "./types"; // 导出扩展接口供 QI-02 复用
