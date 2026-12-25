import { Request, Response, NextFunction } from "express";
import { timingSafeEqual } from "node:crypto";
import { isLoopbackHost, loadGatewayConfig } from "../config/config.js";

function safeEqual(actual: string, expected: string) {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function authorize(req: Request, res: Response, next: NextFunction, role: "gateway" | "admin") {
  const { server } = loadGatewayConfig();
  if (server.authMode === "local-dev") {
    // Do not trust forwarded headers; this also protects embedded apps if
    // someone accidentally mounts a local-dev configuration on a public port.
    const remote = req.socket.remoteAddress ?? "";
    if (isLoopbackHost(remote) || remote === "::ffff:127.0.0.1") return next();
    return res.status(403).json({ error: "Forbidden", message: "local-dev requires a loopback peer" });
  }

  // No fallback from administrative authorization to the ordinary client key.
  const configuredKey = role === "admin" ? server.adminApiKey : server.apiKey;
  if (!configuredKey || !configuredKey.trim()) {
    return res.status(503).json({ error: "Authorization unavailable" });
  }

  const auth = req.headers.authorization;
  const key = req.headers[role === "admin" ? "x-admin-key" : "x-api-key"];
  if (auth === undefined && key === undefined) {
    return res.status(401).json({ error: "Unauthorized", message: "Missing role credential" });
  }
  // Reject multiple/ambiguous credentials rather than taking an arbitrary one.
  if ((auth !== undefined && key !== undefined) ||
      (auth !== undefined && (typeof auth !== "string" || !auth.startsWith("Bearer "))) ||
      (key !== undefined && typeof key !== "string")) {
    return res.status(403).json({ error: "Forbidden", message: "Invalid role credential" });
  }
  const token = typeof auth === "string" ? auth.slice(7) : key as string;
  if (!safeEqual(token, configuredKey)) {
    return res.status(403).json({ error: "Forbidden", message: "Invalid role credential" });
  }
  return next();
}

export function authenticateGatewayRequest(req: Request, res: Response, next: NextFunction) {
  return authorize(req,res,next,"gateway");
}

export function authenticateAdminRequest(req: Request, res: Response, next: NextFunction) {
  return authorize(req,res,next,"admin");
}
