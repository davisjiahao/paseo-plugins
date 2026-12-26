import http from "node:http";
import { z } from "zod";
import { syntheticEventTypeSchema } from "../shared/types";
import type { AssistantLabEngine } from "./engine";

const bridgeEventSchema = z.object({
  eventType: syntheticEventTypeSchema,
  matterId: z.string().trim().min(1).optional(),
  evidenceVersion: z.number().int().positive().optional(),
  targetAgentId: z.string().trim().min(1).optional(),
});

const bridgeBindSchema = z.object({
  hostId: z.string().trim().min(1).optional(),
  agentId: z.string().trim().min(1),
  workspaceId: z.string().trim().min(1),
  agentTitle: z.string().optional(),
  provider: z.string().optional(),
});

const bridgeActionSchema = z.object({
  agentId: z.string().trim().min(1),
  matterId: z.string().trim().min(1),
  action: z.enum(["watch_release", "dismiss", "reset_demo"]),
});

const bridgeEnableSchema = z.object({
  enabled: z.boolean(),
  notificationsEnabled: z.boolean().optional(),
});

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 32 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * 可选的隔离回环合成事件桥（仅在显式配置 PASEO_ASSISTANT_LAB_EVENT_PORT 且具备独立隔离目录时启用，
 * 严格绑定 127.0.0.1），仅用于合成事件投递与实验状态控制，严禁暴露代用户授权追问接口。
 */
export function startLocalSyntheticEventBridge(options: {
  readonly port: number;
  readonly engine: AssistantLabEngine;
  readonly logger?: Pick<Console, "info" | "warn" | "error">;
}): { close: () => Promise<void> } {
  const logger = options.logger ?? console;
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, {
          ok: true,
          plugin: "paseo-assistant-lab",
          paseoReady: options.engine.isPaseoReady(),
          state: options.engine.getPublicState(),
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/enable") {
        const parsed = bridgeEnableSchema.parse(await readJsonBody(req));
        const state = options.engine.setEnabled(
          parsed.enabled,
          parsed.notificationsEnabled,
        );
        sendJson(res, 200, {
          ok: true,
          paseoReady: options.engine.isPaseoReady(),
          state,
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/bind") {
        const parsed = bridgeBindSchema.parse(await readJsonBody(req));
        const result = options.engine.isPaseoReady()
          ? await options.engine.bindSessionWithHostVerification(parsed)
          : options.engine.bindSession(parsed);
        sendJson(res, 200, {
          ok: true,
          paseoReady: options.engine.isPaseoReady(),
          ...result,
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/events") {
        const parsed = bridgeEventSchema.parse(await readJsonBody(req));
        const result = await options.engine.ingestSyntheticEvent(parsed);
        sendJson(res, 200, {
          ok: true,
          paseoReady: options.engine.isPaseoReady(),
          ...result,
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/action") {
        const parsed = bridgeActionSchema.parse(await readJsonBody(req));
        const result = options.engine.updateMatterAction(parsed);
        sendJson(res, 200, {
          paseoReady: options.engine.isPaseoReady(),
          ...result,
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const statusCode = message.includes("尚未就绪") ? 503 : 400;
      sendJson(res, statusCode, {
        ok: false,
        paseoReady: options.engine.isPaseoReady(),
        error: message,
      });
    }
  });

  server.listen(options.port, "127.0.0.1", () => {
    logger.info(
      `[paseo-assistant-lab] 隔离回环合成事件桥已监听 http://127.0.0.1:${options.port}`,
    );
  });
  server.on("error", (err) => {
    logger.warn("[paseo-assistant-lab] 隔离回环事件桥监听失败:", err);
  });

  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
