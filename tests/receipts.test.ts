import { describe,it,expect,vi,beforeEach,afterEach } from "vitest";
import type { ObjectContext } from "@restatedev/restate-sdk";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeReceiptRequest, readReceipt, supportsReceipt, RECEIPT_META_KEY, type ReceiptRequest } from "../src/mcp/receipt-contract.js";
import { executeDurableTool, setProcessManager } from "../src/restate-services/durable-mcp.js";
import { TargetMCPProcessManager } from "../src/mcp/process-manager.js";
import { GatewayConfigSchema, resetConfigCache } from "../src/config/config.js";

const reqId="fixture-request-001";
const expected=makeReceiptRequest("target","session",reqId,"write_ledger",{value:"fixture"});
const result=(r:ReceiptRequest,status="COMMITTED",replayed=false)=>({
  content:[{type:"text",text:"synthetic"}],
  ...(status==="CONFLICT"?{isError:true}:{}),
  _meta:{[RECEIPT_META_KEY]:{...r,status,replayed}}
});

describe("receipt identity and response contract",()=>{
  it("binds canonical JSON payload independently of property order",()=>{
    const a=makeReceiptRequest("target","session",reqId,"tool",{z:{b:2,a:1},a:[1,2]});
    const b=makeReceiptRequest("target","session",reqId,"tool",{a:[1,2],z:{a:1,b:2}});
    expect(a).toEqual(b);
    const changed=makeReceiptRequest("target","session",reqId,"other",{a:[1,2],z:{a:1,b:2}});
    expect(changed.operationId).toBe(a.operationId);
    expect(changed.requestHash).not.toBe(a.requestHash);
    expect(makeReceiptRequest("target","other",reqId,"tool",{}).operationId).not.toBe(a.operationId);
    expect(makeReceiptRequest("other","session",reqId,"tool",{}).operationId).not.toBe(a.operationId);
    expect(()=>makeReceiptRequest("target","session","short","tool",{})).toThrow();
    expect(()=>makeReceiptRequest("target","session",reqId,"tool",{bad:NaN})).toThrow();
  });

  it("rejects duplicate configured target identity in receipt-enabled deployment",()=>{
    expect(()=>GatewayConfigSchema.parse({server:{authMode:"local-dev"},targetServers:[
      {id:"duplicate",command:"node",receiptTools:["write_receipt"]},
      {id:"duplicate",command:"node"}
    ]})).toThrow("unique target IDs");
  });

  it("accepts only exact receipt identity, payload, version, boolean replay flag and status",()=>{
    expect(supportsReceipt({[RECEIPT_META_KEY]:{version:1}})).toBe(true);
    expect(supportsReceipt({[RECEIPT_META_KEY]:{version:2}})).toBe(false);
    expect(readReceipt(result(expected),expected)?.status).toBe("COMMITTED");
    expect(readReceipt(result(expected,"CONFLICT"),expected)?.status).toBe("CONFLICT");
    expect(readReceipt(result(expected,"UNKNOWN"),expected)?.status).toBe("UNKNOWN");
    expect(readReceipt({content:[]},expected)).toBeNull();
    expect(readReceipt(result({...expected,requestHash:"wrong"}),expected)).toBeNull();
    expect(readReceipt(result({...expected,operationId:"wrong"}),expected)).toBeNull();
    expect(readReceipt({...result(expected),isError:true},expected)).toBeNull();
    const malformed=result(expected);(malformed._meta[RECEIPT_META_KEY] as any).replayed="true";
    expect(readReceipt(malformed,expected)).toBeNull();
  });
});

describe("actual handler receipt contract (mock durable context, no side effects)",()=>{
  let dir:string,manager:TargetMCPProcessManager,ledger:Map<string,ReceiptRequest>,calls:ReturnType<typeof vi.fn>;
  let mode:"v1"|"unverified"|undefined;
  let state:Map<string,unknown>;
  let gate:boolean;
  function context():ObjectContext{
    return {key:"session",date:{toJSON:async()=>"2026-01-01T00:00:00Z"},
      get:async(k:string)=>state.get(k),set:(k:string,v:unknown)=>state.set(k,v),clear:(k:string)=>state.delete(k),
      run:async(_name:string,fn:()=>Promise<unknown>)=>fn(),
      awakeable:()=>({id:"fixture-approval",promise:Promise.resolve(gate)})} as unknown as ObjectContext;
  }
  function execute(requestId:string|undefined=reqId,args={value:"fixture"}){
    return executeDurableTool(context(),{sessionId:"session",toolName:"write_ledger",args,requiresApproval:false,...(requestId===undefined?{}:{requestId})});
  }
  beforeEach(()=>{
    dir=mkdtempSync(join(tmpdir(),"receipt-test-"));
    const cfg=join(dir,"gateway.json");
    writeFileSync(cfg,JSON.stringify({server:{authMode:"local-dev"},policy:{rules:[]},targetServers:[]}));
    vi.stubEnv("GATEWAY_CONFIG_PATH",cfg);vi.stubEnv("GATEWAY_API_KEY",undefined);vi.stubEnv("ADMIN_API_KEY",undefined);resetConfigCache();
    state=new Map();ledger=new Map();gate=true;mode="v1";
    manager=new TargetMCPProcessManager();
    vi.spyOn(manager,"findTool").mockImplementation(name=>({serverId:"target",name,inputSchema:{},receiptContract:mode}));
    calls=vi.fn(async(_tool:string,_args:unknown,receipt:ReceiptRequest)=>{
      const prior=ledger.get(receipt.operationId);
      if (prior && prior.requestHash!==receipt.requestHash) return result(receipt,"CONFLICT");
      if (!prior) ledger.set(receipt.operationId,receipt);
      return result(receipt,"COMMITTED",!!prior);
    });
    vi.spyOn(manager,"executeToolOnTarget").mockImplementation(calls);
    setProcessManager(manager);
  });
  afterEach(()=>{rmSync(dir,{recursive:true,force:true});vi.unstubAllEnvs();resetConfigCache()});

  it("never bypasses gate even with no matching configured policy and duplicate request",async()=>{
    gate=false;
    expect((await execute()).status).toBe("REJECTED");
    expect(calls).not.toHaveBeenCalled();
    gate=true;
    const first=await execute();
    expect(first.status).toBe("COMPLETED");
    expect(first.receipt?.replayed).toBe(false);
    gate=false;
    expect((await execute()).status).toBe("REJECTED");
    expect(calls).toHaveBeenCalledTimes(1);
    gate=true;
    const duplicate=await execute();
    expect(duplicate.receipt?.replayed).toBe(true);
    expect(duplicate.operationId).toBe(first.operationId);
    expect(ledger.size).toBe(1);
  });

  it("same identity with changed payload conflicts, not a new operation",async()=>{
    expect((await execute()).status).toBe("COMPLETED");
    expect((await execute(reqId,{value:"other"})).status).toBe("FAILED");
    expect(ledger.size).toBe(1);
  });

  it("transport failure after fixture commit is UNKNOWN and explicit same-ID retry reconciles",async()=>{
    calls.mockImplementationOnce(async(_tool,_args,r:ReceiptRequest)=>{
      ledger.set(r.operationId,r);
      throw new Error("connection lost");
    });
    const unknown=await execute();
    expect(unknown.status).toBe("UNKNOWN");
    expect(unknown.receipt).toBeUndefined();
    expect(calls).toHaveBeenCalledTimes(1);
    expect(ledger.size).toBe(1);
    const retry=await execute();
    expect(retry.status).toBe("COMPLETED");
    expect(retry.receipt?.replayed).toBe(true);
    expect(retry.operationId).toBe(unknown.operationId);
    expect(ledger.size).toBe(1);
  });

  it("unverified/missing contract and absent ID do not dispatch; invalid receipt is UNKNOWN",async()=>{
    mode="unverified";
    expect((await execute()).status).toBe("FAILED");
    mode=undefined;
    expect((await execute()).status).toBe("FAILED");
    mode="v1";
    expect((await executeDurableTool(context(),{sessionId:"session",toolName:"write_ledger",args:{}})).status).toBe("FAILED");
    expect(calls).not.toHaveBeenCalled();
    calls.mockResolvedValueOnce({content:[{type:"text",text:"not a receipt"}]});
    expect((await execute()).status).toBe("UNKNOWN");
  });

  it("generic unopted tools retain existing path with no receipt metadata",async()=>{
    mode=undefined;
    calls.mockResolvedValueOnce({content:[{type:"text",text:"legacy"}]});
    expect((await executeDurableTool(context(),{sessionId:"session",toolName:"write_ledger",args:{}})).status).toBe("COMPLETED");
    expect(calls).toHaveBeenCalledWith("write_ledger",{});
  });
});
