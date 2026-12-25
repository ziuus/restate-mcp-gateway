import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ObjectContext, ObjectSharedContext } from "@restatedev/restate-sdk";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Only Restate ingress / durable infrastructure is mocked. Requests use the
// real Express entrypoint and the exact handler function registered with Restate.
const { connectMock } = vi.hoisted(() => ({ connectMock: vi.fn() }));
vi.mock("@restatedev/restate-sdk-clients", () => ({ connect: connectMock }));

import { createGatewayApp } from "../src/gateway.js";
import { resetConfigCache } from "../src/config/config.js";
import { TargetMCPProcessManager } from "../src/mcp/process-manager.js";
import { durableMCPTool, executeDurableTool, getDurableAuditLog, setProcessManager,
  type ToolExecutionRequest } from "../src/restate-services/durable-mcp.js";
import { durableMCPTool as legacyImport } from "../src/restate-services/durable-tool.js";

type Pending = { id: string; resolve: (v: unknown) => void };

describe("Fail-closed gateway HTTP contract (local fixtures)", () => {
  let server: Server;
  let origin: string;
  let dir: string;
  let serial = 0;
  let ledger: string[];
  let available: Set<string>;
  let pending: Pending[];
  let states: Map<string, Map<string, unknown>>;
  let manager: TargetMCPProcessManager;
  let calls: ReturnType<typeof vi.fn>;

  function context(key: string): ObjectContext {
    const state = states.get(key) ?? new Map<string, unknown>();
    states.set(key, state);
    return {
      key,
      date: { toJSON: async () => "2026-01-01T00:00:00.000Z" },
      get: async (name: string) => state.get(name),
      set: (name: string, value: unknown) => state.set(name,value),
      clear: (name: string) => state.delete(name),
      run: async (_name: string, fn: () => Promise<unknown>) => fn(),
      awakeable: () => {
        const id = "local-fixture-" + (++serial);
        const promise = new Promise(resolve => pending.push({id,resolve}));
        return {id,promise};
      }
    } as unknown as ObjectContext;
  }

  function request(path: string, data?: unknown, headers?: Record<string,string>) {
    const auth = headers ?? (path.endsWith("/approve") ?
      {"x-admin-key":"fixture-admin-only"} : {"x-api-key":"fixture-client-only"});
    return fetch(origin+path, data === undefined ? {headers:auth} : {
      method: "POST", headers: {"content-type":"application/json",...auth}, body: JSON.stringify(data)
    });
  }
  function call(sessionId: string, toolName: string, requiresApproval?: boolean) {
    return request("/mcp/v1/call", {sessionId,toolName,args:{value:"fixture"},requiresApproval});
  }
  async function awaitPending(): Promise<Pending> {
    for (let i=0;i<100;i++) {
      if (pending.length) return pending[0];
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    throw new Error("No approval gate was reached");
  }
  async function audit(sessionId: string) {
    const res=await request("/mcp/v1/audit/"+sessionId);
    expect(res.status).toBe(200);
    return res.json();
  }

  beforeAll(async () => {
    dir=mkdtempSync(join(tmpdir(),"gateway-local-fixture-"));
    const cfg=join(dir,"gateway.json");
    writeFileSync(cfg,JSON.stringify({server:{authMode:"api-key",host:"127.0.0.1",port:0,
      apiKey:"fixture-client-only",adminApiKey:"fixture-admin-only"},policy:{rules:[
      {toolPattern:"write_ledger",requiresApproval:true},
      {toolPattern:"read_ledger",requiresApproval:false},
      {toolPattern:"target_error",requiresApproval:false}
    ]},targetServers:[]}));
    vi.stubEnv("GATEWAY_CONFIG_PATH",cfg);
    vi.stubEnv("GATEWAY_API_KEY",undefined);
    vi.stubEnv("ADMIN_API_KEY",undefined);
    resetConfigCache();
    connectMock.mockReturnValue({
      objectClient: (service: unknown, key: string) => {
        expect(service).toBe(durableMCPTool);
        return {
          execute: (req: ToolExecutionRequest) => executeDurableTool(context(key),req),
          getAuditLog: () => getDurableAuditLog(context(key) as unknown as ObjectSharedContext)
        };
      },
      resolveAwakeable: async (id: string, value: unknown) => {
        const target=pending.find(x=>x.id===id);
        if (!target) throw new Error("Unknown local fixture approval");
        target.resolve(value);
      }
    });
    server=await new Promise<Server>((resolve,reject)=>{
      const s=createGatewayApp().listen(0,"127.0.0.1",()=>resolve(s));
      s.on("error",reject);
    });
    origin="http://127.0.0.1:"+(server.address() as AddressInfo).port;
  });

  beforeEach(() => {
    states=new Map();
    ledger=[];
    pending=[];
    available=new Set(["write_ledger","read_ledger","target_error","fixture_side_effect"]);
    manager=new TargetMCPProcessManager();
    vi.spyOn(manager,"findTool").mockImplementation(name=>available.has(name) ? {
      name,serverId:"fixture",inputSchema:{type:"object"}
    } : undefined);
    calls=vi.fn(async(name:string,args:Record<string,unknown>)=>{
      if (name==="write_ledger" || name==="fixture_side_effect") ledger.push(String(args.value));
      if (name==="target_error") return {isError:true,content:[{type:"text",text:"local fixture error"}]};
      return {content:[{type:"text",text:"local fixture result"}]};
    });
    vi.spyOn(manager,"executeToolOnTarget").mockImplementation(calls);
    setProcessManager(manager);
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve()));
    if (dir) rmSync(dir,{recursive:true,force:true});
    vi.unstubAllEnvs();
    resetConfigCache();
  });

  it("cannot downgrade mandatory policy with false; rejection has zero side effects", async () => {
    const result=call("mandatory","write_ledger",false);
    const awake=await awaitPending();
    expect(calls).not.toHaveBeenCalled();
    expect(ledger).toEqual([]);
    const body={awakeableId:awake.id,approve:true};
    expect((await request("/mcp/v1/approve",body,{"authorization":"Bearer fixture-client-only"})).status).toBe(403);
    expect((await request("/mcp/v1/approve",body,{})).status).toBe(401);
    expect(ledger).toEqual([]);
    expect(calls).not.toHaveBeenCalled();
    expect((await request("/mcp/v1/approve",{awakeableId:awake.id,approve:false})).status).toBe(200);
    expect(await (await result).json()).toMatchObject({status:"REJECTED",approvalId:awake.id});
    expect(ledger).toEqual([]);
    expect((await audit("mandatory")).executions).toEqual([expect.objectContaining({status:"REJECTED"})]);
  });

  it("executes a mandatory tool only after boolean approval", async () => {
    const result=call("approved","write_ledger",false);
    const awake=await awaitPending();
    expect(ledger).toEqual([]);
    const malformed=await request("/mcp/v1/approve",{awakeableId:awake.id,approve:"true"});
    expect(malformed.status).toBe(400);
    expect(ledger).toEqual([]);
    expect((await request("/mcp/v1/approve",{awakeableId:awake.id,approve:true})).status).toBe(200);
    expect(await (await result).json()).toMatchObject({status:"COMPLETED"});
    expect(ledger).toEqual(["fixture"]);
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("unlisted registered tool cannot bypass approval via caller false", async () => {
    const result=call("unlisted","fixture_side_effect",false);
    const awake=await awaitPending();
    expect(calls).not.toHaveBeenCalled();
    expect(ledger).toEqual([]);
    expect((await request("/mcp/v1/approve",{awakeableId:awake.id,approve:false})).status).toBe(200);
    expect(await (await result).json()).toMatchObject({status:"REJECTED"});
    expect(calls).not.toHaveBeenCalled();
    expect(ledger).toEqual([]);
  });

  it("unlisted registered tool runs exactly one synthetic effect after approval", async () => {
    const result=call("unlisted-approved","fixture_side_effect",false);
    const awake=await awaitPending();
    expect(calls).not.toHaveBeenCalled();
    expect((await request("/mcp/v1/approve",{awakeableId:awake.id,approve:true})).status).toBe(200);
    expect(await (await result).json()).toMatchObject({status:"COMPLETED"});
    expect(calls).toHaveBeenCalledTimes(1);
    expect(ledger).toEqual(["fixture"]);
  });

  it("caller can add approval to a read-only policy outcome", async () => {
    const result=call("extra","read_ledger",true);
    const awake=await awaitPending();
    expect(calls).not.toHaveBeenCalled();
    // A malformed direct ingress resolution still cannot unlock the handler.
    awake.resolve("true");
    expect(await (await result).json()).toMatchObject({status:"REJECTED"});
    expect(calls).not.toHaveBeenCalled();
  });

  it("legitimate ungated requests still receive actual target data", async () => {
    expect(await (await call("read","read_ledger",false)).json()).toMatchObject({
      status:"COMPLETED",result:{content:[{type:"text",text:"local fixture result"}]}
    });
    expect(pending).toHaveLength(0);
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("unconfigured/unknown risky tool fails without approval or fabricated success", async () => {
    available.clear();
    const res=await call("missing","write_ledger",false);
    expect(await res.json()).toMatchObject({status:"FAILED",error:expect.stringContaining("not registered")});
    expect(pending).toHaveLength(0);
    expect(calls).not.toHaveBeenCalled();
    expect((await audit("missing")).executions).toEqual([expect.objectContaining({status:"FAILED"})]);
    const unlisted=await call("unknown","arbitrary_unknown_tool",false);
    expect(await unlisted.json()).toMatchObject({status:"FAILED"});
  });

  it("a genuinely empty process manager fails before requesting approval", async () => {
    setProcessManager(new TargetMCPProcessManager());
    expect(await (await call("empty-manager","write_ledger",false)).json()).toMatchObject({
      status:"FAILED",error:expect.stringContaining("not registered")
    });
    expect(pending).toHaveLength(0);
    expect((await audit("empty-manager")).executions).toEqual([expect.objectContaining({status:"FAILED"})]);
  });

  it("target removed during approval fails, not fabricated success", async () => {
    const result=call("removed","write_ledger");
    const awake=await awaitPending();
    available.delete("write_ledger");
    await request("/mcp/v1/approve",{awakeableId:awake.id,approve:true});
    expect(await (await result).json()).toMatchObject({status:"FAILED"});
    expect(calls).not.toHaveBeenCalled();
    expect(ledger).toEqual([]);
  });

  it("denies protected routes before dispatch when no role key is supplied",async()=>{
    expect((await request("/mcp/v1/call",{toolName:"write_ledger"},{})).status).toBe(401);
    expect((await request("/mcp/v1/tools",undefined,{})).status).toBe(401);
    expect((await request("/mcp/v1/audit/unknown",undefined,{})).status).toBe(401);
    expect(calls).not.toHaveBeenCalled();
  });

  it("MCP error result is FAILED, not COMPLETED; malformed request rejected", async () => {
    expect(await (await call("error","target_error")).json()).toMatchObject({
      status:"FAILED",result:{isError:true}
    });
    const res=await request("/mcp/v1/call",{toolName:"write_ledger",requiresApproval:"false"});
    expect(res.status).toBe(400);
    expect(calls).toHaveBeenCalledTimes(1);
    expect(legacyImport).toBe(durableMCPTool);
  });
});
