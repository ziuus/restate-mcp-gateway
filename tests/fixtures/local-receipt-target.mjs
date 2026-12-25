import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema,ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createHash,randomUUID } from "node:crypto";
import { openSync,closeSync,writeFileSync,readFileSync,fsyncSync,linkSync,unlinkSync,realpathSync,readdirSync } from "node:fs";
import { basename,dirname,join } from "node:path";

const META="ziuus.dev/receipt-v1";
const dir=realpathSync(process.argv[2]);
if (basename(dir)!=="receipts" || !basename(dirname(dir)).startsWith("gateway-receipt-fixture-"))
  throw new Error("Receipt fixture requires a designated disposable directory");
if (process.env.GATEWAY_API_KEY || process.env.ADMIN_API_KEY || process.env.GATEWAY_CONFIG_PATH)
  throw new Error("Gateway credentials must not reach fixture");
const server=new Server({name:"local-receipt-target",version:"1.0.0"},{capabilities:{tools:{}}});
server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[
  {name:"write_receipt",inputSchema:{type:"object",properties:{value:{type:"string"}},required:["value"]},
    _meta:{[META]:{version:1}}},
  {name:"read_receipts",inputSchema:{type:"object",properties:{}}},
  {name:"unsupported",inputSchema:{type:"object",properties:{}}}
]}));

function reply(meta,status,replayed) {
  return {content:[{type:"text",text:"local fixture "+status.toLowerCase()}],
    ...(status==="CONFLICT"?{isError:true}:{}),
    _meta:{[META]:{...meta,status,replayed}}};
}
function error(text){return {isError:true,content:[{type:"text",text}]}}

server.setRequestHandler(CallToolRequestSchema,async({params})=>{
  if(params.name==="read_receipts") {
    const records=readdirSync(dir).filter(n=>/^[a-f0-9]{64}\.json$/.test(n))
      .map(n=>JSON.parse(readFileSync(join(dir,n),"utf8")));
    return {content:[{type:"text",text:JSON.stringify(records)}]};
  }
  if(params.name!=="write_receipt")return error("unverified tool must not dispatch");
  const r=params._meta?.[META], value=params.arguments?.value;
  if (!r || r.version!==1 || !/^[a-f0-9]{64}$/.test(r.operationId) ||
      !/^[a-f0-9]{64}$/.test(r.requestHash) || typeof value!=="string" ||
      !/^[a-z-]{1,40}$/.test(value) || Object.keys(params.arguments).length!==1) return error("invalid fixture receipt request");
  const actual=createHash("sha256").update(JSON.stringify(["write_receipt",{value}])).digest("hex");
  if(actual!==r.requestHash)return error("payload fingerprint mismatch");
  const filename=join(dir,r.operationId+".json");
  const temp=join(dir,".tmp-"+randomUUID());
  const record={operationId:r.operationId,requestHash:r.requestHash,value};
  let replayed=false;
  // The simulated effect IS the record. Atomic hard-link commits effect +
  // receipt together, never an external action followed by a separate receipt.
  const fd=openSync(temp,"wx",0o600);
  try {writeFileSync(fd,JSON.stringify(record));fsyncSync(fd);} finally {closeSync(fd);}
  try {
    try {linkSync(temp,filename);}
    catch (e) {if(e.code!=="EEXIST")throw e;replayed=true;}
    const storage=openSync(dir,"r");
    try {fsyncSync(storage);}finally{closeSync(storage);}
  } finally {unlinkSync(temp);}
  const stored=JSON.parse(readFileSync(filename,"utf8"));
  if(stored.requestHash!==r.requestHash)return reply(r,"CONFLICT",true);
  if(!replayed && value==="disconnect") process.exit(75);
  if(!replayed && value==="malformed") return reply({...r,operationId:"wrong"},"COMMITTED",false);
  if(!replayed && value==="hang") await new Promise(()=>{}); // fixture crash gap: committed, no response
  return reply(r,"COMMITTED",replayed);
});
await server.connect(new StdioServerTransport());
