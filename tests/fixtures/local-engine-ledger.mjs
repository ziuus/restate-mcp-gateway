import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname } from "node:path";
if (process.env.GATEWAY_API_KEY || process.env.ADMIN_API_KEY || process.env.GATEWAY_CONFIG_PATH) {
  throw new Error("Gateway control-plane environment must not reach fixture target");
}
const raw = process.argv[2];
if (!raw) throw new Error("Fixture ledger path required");
const ledger = realpathSync(raw);
if (basename(ledger) !== "ledger.txt" || !basename(dirname(ledger)).startsWith("gateway-engine-fixture-")) {
  throw new Error("Fixture ledger must be a pre-created file in designated temporary directory");
}
const server = new Server({name:"local-test-ledger",version:"1.0.0"},{capabilities:{tools:{}}});
server.setRequestHandler(ListToolsRequestSchema, async()=>({tools:[
  {name:"write_ledger",inputSchema:{type:"object",properties:{value:{type:"string"}},required:["value"]}},
  {name:"read_ledger",inputSchema:{type:"object",properties:{}}},
  {name:"target_error",inputSchema:{type:"object",properties:{}}}
]}));
server.setRequestHandler(CallToolRequestSchema,async({params})=>{
  if(params.name==="write_ledger"){
    const value=params.arguments?.value;
    if (typeof value!=="string" || !/^[a-z-]+$/.test(value)) return {isError:true,content:[{type:"text",text:"invalid local fixture marker"}]};
    appendFileSync(ledger,value+"\n");
    return {content:[{type:"text",text:"fixture marker appended"}]};
  }
  if(params.name==="read_ledger") return {content:[{type:"text",text:readFileSync(ledger,"utf8")}]};
  return {isError:true,content:[{type:"text",text:"fixture error"}]};
});
await server.connect(new StdioServerTransport());
