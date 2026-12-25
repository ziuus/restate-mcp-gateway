import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { TargetServerConfig } from "../config/config.js";
import { RECEIPT_META_KEY, supportsReceipt, type ReceiptRequest } from "./receipt-contract.js";

export interface DiscoveredTool {
  serverId: string;
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  // MCP Tool annotations for trust & safety
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
  receiptContract?: "v1" | "unverified";
}

// Determine MCP tool annotations based on tool name
function getToolAnnotations(toolName: string): Pick<DiscoveredTool, "readOnlyHint" | "destructiveHint" | "idempotentHint" | "openWorldHint"> {
  // Read-only tools
  if (toolName.startsWith("read_") || toolName.startsWith("list_") || toolName.startsWith("get_") || toolName.startsWith("search_") || toolName === "read_file") {
    return {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    };
  }

  // Write/modify tools
  if (toolName.startsWith("write_") || toolName.startsWith("create_") || toolName === "write_file") {
    return {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    };
  }

  // Delete/destructive tools
  if (toolName.startsWith("delete_") || toolName.startsWith("remove_") || toolName.startsWith("drop_") || toolName === "delete_file") {
    return {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    };
  }

  // Execute commands - can do anything
  if (toolName === "execute_command") {
    return {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    };
  }

  // Default for unknown tools - assume potentially destructive
  return {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  };
}

export class TargetMCPProcessManager {
  private clients: Map<string, Client> = new Map();
  private transports: Map<string, StdioClientTransport> = new Map();
  private toolRegistry: Map<string, DiscoveredTool> = new Map();
  private receiptOwners = new Map<string, Set<string>>();
  private discoveredOwners = new Map<string, Set<string>>();

  public async registerTargetServer(serverConfig: TargetServerConfig): Promise<void> {
    console.log(`[ProcessManager] Registering target MCP server: '${serverConfig.id}' (${serverConfig.command} ${serverConfig.args.join(" ")})`);

    // Record configured receipt ownership even if connection/discovery fails.
    // A different server with a colliding tool must not silently become legacy.
    for (const tool of serverConfig.receiptTools ?? []) {
      const owners=this.receiptOwners.get(tool) ?? new Set<string>();
      owners.add(serverConfig.id);
      this.receiptOwners.set(tool,owners);
    }

    // Gateway control-plane credentials are not target-tool credentials.
    const reserved = new Set(["GATEWAY_API_KEY", "ADMIN_API_KEY", "GATEWAY_CONFIG_PATH"]);
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !reserved.has(k)) cleanEnv[k] = v;
    }
    if (serverConfig.env) {
      for (const [k, v] of Object.entries(serverConfig.env)) {
        if (reserved.has(k)) throw new Error("Target environment contains a reserved gateway control variable");
        if (v !== undefined) cleanEnv[k] = v;
      }
    }

    const transport = new StdioClientTransport({
      command: serverConfig.command,
      args: serverConfig.args,
      env: cleanEnv,
    });

    const client = new Client(
      {
        name: `restate-gateway-${serverConfig.id}`,
        version: "1.0.0",
      },
      {
        capabilities: {},
      }
    );

    await client.connect(transport);

    this.clients.set(serverConfig.id, client);
    this.transports.set(serverConfig.id, transport);

    // Discover tools from target server
    try {
      const toolList = await client.listTools();
      for (const tool of toolList.tools) {
        // Add MCP tool annotations based on tool name
        const owners=this.discoveredOwners.get(tool.name) ?? new Set<string>();
        owners.add(serverConfig.id);
        this.discoveredOwners.set(tool.name,owners);
        const annotations = getToolAnnotations(tool.name);
        const receiptContract = serverConfig.receiptTools?.includes(tool.name)
          ? (supportsReceipt(tool._meta) ? "v1" : "unverified")
          : undefined;
        this.toolRegistry.set(tool.name, {
          serverId: serverConfig.id,
          name: tool.name,
          description: tool.description,
          inputSchema: (tool.inputSchema as Record<string, unknown>) || {},
          ...annotations,
          ...(receiptContract ? { receiptContract } : {}),
        });
        console.log(`  [Discovered Tool] ${tool.name} (Server: ${serverConfig.id})`);
      }
    } catch (err) {
      console.warn(`[ProcessManager] Failed to list tools from server '${serverConfig.id}':`, err);
    }
  }

  public getDiscoveredTools(): DiscoveredTool[] {
    return Array.from(this.toolRegistry.keys()).flatMap(name => {
      const tool=this.findTool(name);
      return tool ? [tool] : [];
    });
  }

  public findTool(toolName: string): DiscoveredTool | undefined {
    const discovered = this.toolRegistry.get(toolName);
    if (!discovered || !this.clients.has(discovered.serverId)) return undefined;
    const owners=this.receiptOwners.get(toolName);
    if (owners && (owners.size!==1 || (this.discoveredOwners.get(toolName)?.size ?? 0)!==1 ||
        !owners.has(discovered.serverId) || discovered.receiptContract!=="v1")) {
      return {...discovered,receiptContract:"unverified"};
    }
    return discovered;
  }

  public async executeToolOnTarget(toolName: string, args: Record<string, unknown>,
                                   receipt?: ReceiptRequest): Promise<unknown> {
    const discovered = this.findTool(toolName);
    if (!discovered) {
      throw new Error(`Tool '${toolName}' is not registered on any target MCP server`);
    }

    if (discovered.receiptContract==="unverified" ||
        (discovered.receiptContract==="v1")!==!!receipt) {
      throw new Error("Receipt contract unavailable or matching request metadata missing");
    }
    const client = this.clients.get(discovered.serverId);
    if (!client) {
      throw new Error(`Client for target server '${discovered.serverId}' is not available`);
    }

    const result = await client.callTool({
      name: toolName,
      arguments: args,
      ...(receipt ? { _meta: { [RECEIPT_META_KEY]: receipt } } : {}),
    });

    return result;
  }

  public async shutdownAll(): Promise<void> {
    for (const [id, client] of this.clients.entries()) {
      try {
        await client.close();
        console.log(`[ProcessManager] Closed target server '${id}'`);
      } catch (err) {
        console.error(`[ProcessManager] Error closing target server '${id}':`, err);
      }
    }
    this.clients.clear();
    this.transports.clear();
    this.toolRegistry.clear();
    this.receiptOwners.clear();
    this.discoveredOwners.clear();
  }
}
