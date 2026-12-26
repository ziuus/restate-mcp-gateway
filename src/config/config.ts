import { z } from "zod";
import fs from "node:fs";
import path from "node:path";

export const TargetServerConfigSchema = z.object({
  id: z.string().min(1).refine(id => !!id.trim() && id.trim() === id, "Target server ID must be nonblank with no surrounding whitespace"),
  name: z.string().optional(),
  command: z.string(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  autoRestart: z.boolean().default(true),
});

export function compileToolPattern(pattern: string): RegExp {
  // Group alternations: ^a|b$ is not a full-name match.
  return new RegExp(`^(?:${pattern})$`, "i");
}

export const PolicyRuleSchema = z.object({
  toolPattern: z.string().min(1).refine(pattern => {
    try { compileToolPattern(pattern); return true; } catch { return false; }
  }, "Invalid tool policy regular expression"),
  requiresApproval: z.boolean().default(true),
  maxRetries: z.number().default(3),
  timeoutMs: z.number().default(30000),
  rateLimitScope: z.string().optional(),
});

export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1";
}

export const GatewayConfigSchema = z.object({
  server: z.object({
    port: z.number().int().min(0).max(65535).default(3000),
    host: z.string().default("127.0.0.1"),
    authMode: z.enum(["api-key", "local-dev"]).default("api-key"),
    apiKey: z.string().optional(),
    adminApiKey: z.string().optional(),
  }).default({ port: 3000, host: "127.0.0.1", authMode: "api-key" }),
  restate: z.object({
    servicePort: z.number().int().min(0).max(65535).default(9088),
    serviceHost: z.string().default("127.0.0.1"),
    ingressUrl: z.string().url().default("http://localhost:8080"),
  }).default({ servicePort: 9088, serviceHost: "127.0.0.1", ingressUrl: "http://localhost:8080" }),
  policy: z.object({
    approvalTimeoutMs: z.number().default(86400000),
    rules: z.array(PolicyRuleSchema).default([
      { toolPattern: "delete_.*", requiresApproval: true, maxRetries: 3, timeoutMs: 30000 },
      { toolPattern: "execute_.*", requiresApproval: true, maxRetries: 3, timeoutMs: 30000 },
      { toolPattern: "drop_.*", requiresApproval: true, maxRetries: 3, timeoutMs: 30000 },
      { toolPattern: "send_.*", requiresApproval: true, maxRetries: 3, timeoutMs: 30000 },
    ]),
  }).default({ approvalTimeoutMs: 86400000, rules: [] }),
  targetServers: z.array(TargetServerConfigSchema).default([]),
}).superRefine((config, ctx) => {
  const { server, restate } = config;
  const fail = (path: string[], message: string) =>
    ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  const targetIds = new Set<string>();
  for (const [index, target] of config.targetServers.entries()) {
    if (targetIds.has(target.id)) fail(["targetServers", String(index), "id"], "Target server IDs must be unique");
    targetIds.add(target.id);
  }
  if (server.authMode === "api-key") {
    if (!server.apiKey?.trim()) fail(["server","apiKey"], "Set a gateway API key");
    if (!server.adminApiKey?.trim()) fail(["server","adminApiKey"], "Set a separate admin API key");
    if (server.apiKey?.trim() && server.adminApiKey?.trim() &&
        server.apiKey.trim() === server.adminApiKey.trim()) {
      fail(["server","adminApiKey"], "Admin and gateway API keys must differ");
    }
  } else {
    if (!isLoopbackHost(server.host) || !isLoopbackHost(restate.serviceHost)) {
      fail(["server","authMode"], "local-dev requires loopback gateway and service bind addresses");
    }
    let ingress = "";
    try { ingress = new URL(restate.ingressUrl).hostname; } catch { /* fail below */ }
    if (!["localhost","127.0.0.1","[::1]"].includes(ingress)) {
      fail(["restate","ingressUrl"], "local-dev requires a loopback Restate ingress");
    }
    if (server.apiKey !== undefined || server.adminApiKey !== undefined) {
      fail(["server","authMode"], "Use api-key mode when configuring credentials");
    }
  }
});

export type GatewayConfig = z.infer<typeof GatewayConfigSchema>;
export type TargetServerConfig = z.infer<typeof TargetServerConfigSchema>;
export type PolicyRule = z.infer<typeof PolicyRuleSchema>;

let cachedConfig: GatewayConfig | null = null;

export function loadGatewayConfig(configPath?: string): GatewayConfig {
  if (cachedConfig && !configPath) return cachedConfig;

  const targetPath = configPath || process.env.GATEWAY_CONFIG_PATH || path.resolve(process.cwd(), "gateway.config.json");

  let fileContent: Record<string, unknown> = {};
  if (fs.existsSync(targetPath)) {
    try {
      const raw = fs.readFileSync(targetPath, "utf-8");
      fileContent = JSON.parse(raw);
    } catch {
      // Never silently discard approval/auth policy from a malformed file.
      throw new Error("Gateway configuration file could not be read/parsed");
    }
  } else if (configPath || process.env.GATEWAY_CONFIG_PATH) {
    throw new Error("Explicit gateway configuration file does not exist");
  }
  if (!fileContent || typeof fileContent !== "object" || Array.isArray(fileContent)) {
    throw new Error("Gateway configuration must be a JSON object");
  }

  // Reject malformed objects before environment overrides can accidentally
  // turn a malformed server/restate value into an apparently valid object.
  for (const key of ["server","restate"]) {
    const value = fileContent[key];
    if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value))) {
      throw new Error(`Gateway configuration ${key} must be an object`);
    }
  }

  // Override with environment variables if present
  if (process.env.PORT) {
    fileContent.server = { ...(fileContent.server as object), port: parseInt(process.env.PORT, 10) };
  }
  if (process.env.GATEWAY_API_KEY !== undefined) {
    fileContent.server = { ...(fileContent.server as object), apiKey: process.env.GATEWAY_API_KEY };
  }
  if (process.env.ADMIN_API_KEY !== undefined) {
    fileContent.server = { ...(fileContent.server as object), adminApiKey: process.env.ADMIN_API_KEY };
  }
  if (process.env.RESTATE_INGRESS_URL) {
    fileContent.restate = { ...(fileContent.restate as object), ingressUrl: process.env.RESTATE_INGRESS_URL };
  }

  cachedConfig = GatewayConfigSchema.parse(fileContent);
  return cachedConfig;
}

export function resetConfigCache() {
  cachedConfig = null;
}
