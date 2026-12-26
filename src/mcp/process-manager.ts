import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { TargetServerConfig } from "../config/config.js";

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
  private ambiguousTools = new Set<string>();
  private registeringIds = new Set<string>();

  public async registerTargetServer(serverConfig: TargetServerConfig): Promise<void> {
    const id = serverConfig.id;
    if (!id.trim() || id.trim() !== id || this.clients.has(id) || this.registeringIds.has(id)) {
      throw new Error("Target server ID is blank, malformed, or already registered");
    }
    this.registeringIds.add(id);
    console.log(`[ProcessManager] Registering target MCP server: '${id}'`);

    let client: Client | undefined;
    try {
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
      client = new Client(
        { name: `restate-gateway-${id}`, version: "1.0.0" },
        { capabilities: {} }
      );
      await client.connect(transport);

      // Commit discovery only after the target responds successfully. Tool
      // names are globally routed; a duplicate must never silently replace
      // a different target's tool or become available via a third target.
      const tools: DiscoveredTool[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      // Complete discovery before making any name available. Otherwise a
      // conflicting tool on a later MCP tools/list page could be missed.
      for (let page = 0; ; page++) {
        if (page >= 1000) throw new Error("Target tool discovery exceeded page limit");
        const toolList = await client.listTools(cursor === undefined ? undefined : { cursor });
        for (const tool of toolList.tools) {
          tools.push({
            serverId: id,
            name: tool.name,
            description: tool.description,
            inputSchema: (tool.inputSchema as Record<string, unknown>) || {},
            ...getToolAnnotations(tool.name),
          });
        }
        cursor = toolList.nextCursor;
        if (cursor === undefined) break;
        if (seenCursors.has(cursor)) throw new Error("Target tool discovery repeated a cursor");
        seenCursors.add(cursor);
      }
      this.clients.set(id, client);
      this.transports.set(id, transport);
      for (const tool of tools) {
        if (this.ambiguousTools.has(tool.name) || this.toolRegistry.has(tool.name)) {
          this.toolRegistry.delete(tool.name);
          this.ambiguousTools.add(tool.name);
          console.warn(`[ProcessManager] Duplicate tool name '${tool.name}' is unavailable until the configuration is corrected and restarted.`);
          continue;
        }
        this.toolRegistry.set(tool.name, tool);
        console.log(`  [Discovered Tool] ${tool.name} (Server: ${id})`);
      }
    } catch (err) {
      if (client) {
        try { await client.close(); } catch { /* preserve the registration failure */ }
      }
      throw err;
    } finally {
      this.registeringIds.delete(id);
    }
  }

  public getDiscoveredTools(): DiscoveredTool[] {
    return Array.from(this.toolRegistry.values()).filter(tool => this.findTool(tool.name) !== undefined);
  }

  public findTool(toolName: string): DiscoveredTool | undefined {
    if (this.ambiguousTools.has(toolName)) return undefined;
    const discovered = this.toolRegistry.get(toolName);
    return discovered && this.clients.has(discovered.serverId) ? discovered : undefined;
  }

  public async executeToolOnTarget(toolName: string, args: Record<string, unknown>): Promise<unknown> {
    if (this.ambiguousTools.has(toolName)) {
      throw new Error("Tool '" + toolName + "' has an ambiguous target registration");
    }
    const discovered = this.findTool(toolName);
    if (!discovered) {
      throw new Error(`Tool '${toolName}' is not registered on any target MCP server`);
    }

    const client = this.clients.get(discovered.serverId);
    if (!client) {
      throw new Error(`Client for target server '${discovered.serverId}' is not available`);
    }

    const result = await client.callTool({
      name: toolName,
      arguments: args,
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
    this.ambiguousTools.clear();
    this.registeringIds.clear();
  }
}
