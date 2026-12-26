import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const label = process.argv[2];
if (!["alpha", "beta", "gamma", "loop"].includes(label)) throw new Error("Unknown inert fixture label");
let sharedCalls = 0;
const server = new Server({name: "route-fixture-" + label, version: "1.0.0"}, {capabilities: {tools: {}}});
const shared = {name: "read_shared", inputSchema: {type: "object", properties: {}}};
const unique = {name: "read_" + label, inputSchema: {type: "object", properties: {}}};

server.setRequestHandler(ListToolsRequestSchema, async ({params}) => {
  if (label === "loop") return {tools: [unique], nextCursor: "same"};
  if (label === "beta") {
    return params?.cursor === "second"
      ? {tools: [shared]}
      : {tools: [unique], nextCursor: "second"};
  }
  return {tools: [shared, unique]};
});
server.setRequestHandler(CallToolRequestSchema, async ({params}) => {
  if (params.name === "read_shared") sharedCalls++;
  if (params.name === "read_shared" || params.name === "read_" + label) {
    return {content: [{type: "text", text: label + ":" + sharedCalls}]};
  }
  return {isError: true, content: [{type: "text", text: "unknown fixture tool"}]};
});
await server.connect(new StdioServerTransport());
