import assert from "node:assert/strict"; // 引入严格断言库校验 MCP 列表视图 toolNames 缓存契约
import http from "node:http"; // 引入原生 HTTP 服务构造零命中本地桩验证不联网扫描
import { describe, it } from "node:test"; // 引入 Node 原生测试运行器
import { getMcpModuleController, registerMcpModule } from "../../server/modules/mcp"; // 引入 M2 模块注册器与测试控制器
import type { McpStoredConfig } from "../../server/modules/mcp/types"; // 引入 MCP 存储结构类型
import { createTestSandbox } from "../core/helpers/sandbox"; // 复用 T0 强隔离沙箱底座

// 改动原因：新增 T01a MCP 列表视图 toolNames 缓存只读字段单测；业务背景：验证 pcc.mcp.list 仅从当前 configRevision 匹配的 McpMetadataCache 读取 toolNames，缓存缺失或修订号变化时省略且零联网扫描（CONTRACT-PCCUX-pcc-008）；影响范围：tests/mcp/rpc.test.ts

interface McpListRpcResult { // pcc.mcp.list 测试断言结构
  ok: true;
  servers: Array<{
    serverId: string;
    name: string;
    configRevision: number;
    toolCount: number;
    toolNames?: string[];
  }>;
}

describe("T01a · MCP 列表视图 toolNames 缓存契约", () => {
  it("pcc.mcp.list 仅从匹配 configRevision 的缓存读取 toolNames，缺失或修订变化时省略且零联网扫描", async () => {
    const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-02T10:00:00.000Z" }); // 创建独立隔离沙箱
    let mockHttpHits = 0; // 记录本地 HTTP 桩受访次数以证明 list 绝不触发网络扫描
    const mockSrv = http.createServer((_req, res) => {
      mockHttpHits += 1; // 只要收到请求即记为违规扫描
      res.statusCode = 200;
      res.end("{}");
    });

    try {
      await new Promise<void>((resolve) => mockSrv.listen(0, "127.0.0.1", () => resolve())); // 监听回环空闲端口
      const addr = mockSrv.address(); // 读取端口信息
      const port = addr && typeof addr === "object" ? addr.port : 0; // 获取分配端口
      const runtime = sandbox.createServer({
        initialPort: 0, // 自动分配网关端口
        modules: [registerMcpModule], // 挂载 M2 MCP 模块
      });
      await runtime.readyPromise; // 等待模块初始化与只读缓存加载完成

      const controller = getMcpModuleController(runtime.ctx); // 获取 M2 控制器访问内存缓存
      assert.ok(controller, "必须成功获取 McpModuleController");

      // 直接写入两台禁用中的 HTTP 上游，避免触发连接池后台联网同步
      await runtime.ctx.config.update<McpStoredConfig>("mcp", (prev) => ({
        ...prev,
        servers: [
          {
            serverId: "srv_cached",
            name: "Cached Server",
            transport: "http",
            enabled: false,
            url: `http://127.0.0.1:${port}/mcp`,
            configRevision: 2,
            dependsOnMagpie: false,
            source: "manual",
          },
          {
            serverId: "srv_missing",
            name: "Uncached Server",
            transport: "http",
            enabled: false,
            url: `http://127.0.0.1:${port}/mcp-missing`,
            configRevision: 1,
            dependsOnMagpie: false,
            source: "manual",
          },
        ],
      }));

      // 1. 缓存全缺失时，toolNames 必须省略（undefined）且 toolCount === 0
      const listEmpty = await sandbox.host.invokeRpc<Record<string, never>, McpListRpcResult>("pcc.mcp.list", {});
      const srvCachedEmpty = listEmpty.servers.find((s) => s.serverId === "srv_cached")!;
      const srvMissingEmpty = listEmpty.servers.find((s) => s.serverId === "srv_missing")!;
      assert.equal(srvCachedEmpty.toolCount, 0);
      assert.equal(srvCachedEmpty.toolNames, undefined);
      assert.equal("toolNames" in srvCachedEmpty, false);
      assert.equal(srvMissingEmpty.toolNames, undefined);
      assert.equal(mockHttpHits, 0);

      // 2. 写入匹配 configRevision=2 的缓存，应返回仅含工具名的 toolNames（不含 description）
      await controller.cache.set("srv_cached", 2, [
        { name: "echo_tool", description: "should not appear in list view", inputSchema: { type: "object" } },
        { name: "sum_tool", description: "another description", inputSchema: { type: "object" } },
      ]);
      const listHit = await sandbox.host.invokeRpc<Record<string, never>, McpListRpcResult>("pcc.mcp.list", {});
      const srvCachedHit = listHit.servers.find((s) => s.serverId === "srv_cached")!;
      const srvMissingStill = listHit.servers.find((s) => s.serverId === "srv_missing")!;
      assert.equal(srvCachedHit.toolCount, 2);
      assert.deepEqual(srvCachedHit.toolNames, ["echo_tool", "sum_tool"]);
      assert.equal(JSON.stringify(srvCachedHit).includes("should not appear in list view"), false);
      assert.equal(srvMissingStill.toolNames, undefined);
      assert.equal(mockHttpHits, 0);

      // 3. 当服务端 configRevision 变更到 3 而缓存仍停留在 2 时，必须省略 toolNames
      await runtime.ctx.config.update<McpStoredConfig>("mcp", (prev) => ({
        ...prev,
        servers: prev.servers.map((s) => (s.serverId === "srv_cached" ? { ...s, configRevision: 3 } : s)),
      }));
      const listStale = await sandbox.host.invokeRpc<Record<string, never>, McpListRpcResult>("pcc.mcp.list", {});
      const srvCachedStale = listStale.servers.find((s) => s.serverId === "srv_cached")!;
      assert.equal(srvCachedStale.configRevision, 3);
      assert.equal(srvCachedStale.toolCount, 0);
      assert.equal(srvCachedStale.toolNames, undefined);
      assert.equal("toolNames" in srvCachedStale, false);

      // 4. 若当前修订号 3 明确缓存了空工具列表 []，应返回 toolNames: []
      await controller.cache.set("srv_cached", 3, []);
      const listEmptyTools = await sandbox.host.invokeRpc<Record<string, never>, McpListRpcResult>("pcc.mcp.list", {});
      const srvCachedZeroTools = listEmptyTools.servers.find((s) => s.serverId === "srv_cached")!;
      assert.equal(srvCachedZeroTools.toolCount, 0);
      assert.deepEqual(srvCachedZeroTools.toolNames, []);
      assert.equal(mockHttpHits, 0, "pcc.mcp.list 全程不得触发上游网络扫描");
    } finally {
      await new Promise<void>((resolve) => mockSrv.close(() => resolve())); // 关闭本地桩
      await sandbox.cleanup(); // 清理隔离沙箱
    }
  });
});
