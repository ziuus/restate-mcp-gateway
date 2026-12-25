import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { authenticateGatewayRequest, authenticateAdminRequest } from "../src/middleware/auth.js";
import { GatewayConfigSchema, loadGatewayConfig, resetConfigCache } from "../src/config/config.js";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "express";

const CLIENT = "fixture-client-only";
const ADMIN = "fixture-admin-only";
function mockReqRes(headers: Record<string, string> = {}, remoteAddress = "127.0.0.1") {
  const req = { headers, socket: { remoteAddress } } as unknown as Request;
  let status = 200;
  const res = {
    status(code: number) { status = code; return res; },
    json() { return res; },
  } as unknown as Response;
  const next = vi.fn();
  return { req,res,next,getStatus:()=>status };
}
function keys() { return {apiKey:CLIENT,adminApiKey:ADMIN}; }

describe("Authorization boundaries", () => {
  let dir:string, path:string;
  beforeEach(() => {
    dir=mkdtempSync(join(tmpdir(),"gateway-auth-fixture-"));
    path=join(dir,"config.json");
    vi.stubEnv("GATEWAY_CONFIG_PATH",path);
    vi.stubEnv("GATEWAY_API_KEY",undefined);
    vi.stubEnv("ADMIN_API_KEY",undefined);
    resetConfigCache();
  });
  afterEach(()=>{
    rmSync(dir,{recursive:true,force:true});
    vi.unstubAllEnvs();
    resetConfigCache();
  });
  function config(server:object) {
    writeFileSync(path,JSON.stringify({server}));
    resetConfigCache();
  }
  function run(role:"gateway"|"admin",headers:Record<string,string>={},peer?:string) {
    const {req,res,next,getStatus}=mockReqRes(headers,peer);
    const fn=role==="gateway"?authenticateGatewayRequest:authenticateAdminRequest;
    fn(req,res,next);
    return {status:getStatus(),allowed:next.mock.calls.length===1};
  }
  it("requires two independent credentials in default api-key mode",()=>{
    for(const server of [{},{apiKey:CLIENT},{adminApiKey:ADMIN},
                        {apiKey:CLIENT,adminApiKey:CLIENT},
                        {apiKey:" ",adminApiKey:ADMIN}]) {
      expect(()=>GatewayConfigSchema.parse({server})).toThrow();
    }
    expect(GatewayConfigSchema.parse({server:keys()}).server.authMode).toBe("api-key");
  });
  it("blocks unauthenticated calls and admin resolution",()=>{
    config(keys());
    expect(run("gateway")).toEqual({status:401,allowed:false});
    expect(run("admin")).toEqual({status:401,allowed:false});
  });
  it("client key cannot resolve approvals in any accepted role header",()=>{
    config(keys());
    expect(run("gateway",{"x-api-key":CLIENT}).allowed).toBe(true);
    expect(run("gateway",{authorization:"Bearer "+CLIENT}).allowed).toBe(true);
    expect(run("admin",{"x-api-key":CLIENT}).allowed).toBe(false);
    expect(run("admin",{"x-admin-key":CLIENT}).allowed).toBe(false);
    expect(run("admin",{authorization:"Bearer "+CLIENT}).allowed).toBe(false);
    expect(run("admin",{"x-admin-key":ADMIN}).allowed).toBe(true);
    expect(run("admin",{authorization:"Bearer "+ADMIN}).allowed).toBe(true);
    expect(run("gateway",{authorization:"Bearer "+ADMIN}).allowed).toBe(false);
  });
  it("rejects ambiguous/malformed credentials",()=>{
    config(keys());
    expect(run("gateway",{"x-api-key":CLIENT,authorization:"Bearer "+CLIENT}).allowed).toBe(false);
    expect(run("gateway",{authorization:CLIENT}).allowed).toBe(false);
    expect(run("admin",{"x-admin-key":ADMIN,authorization:"Bearer "+CLIENT}).allowed).toBe(false);
  });
  it("explicit local-dev allows only loopback peers and loopback bindings",()=>{
    config({authMode:"local-dev",host:"127.0.0.1"});
    expect(run("gateway").allowed).toBe(true);
    expect(run("admin",{},"::1").allowed).toBe(true);
    expect(run("gateway",{},"::ffff:127.0.0.1").allowed).toBe(true);
    expect(run("admin",{"x-forwarded-for":"127.0.0.1"},"192.0.2.1")).toEqual({status:403,allowed:false});
    expect(()=>GatewayConfigSchema.parse({server:{authMode:"local-dev",host:"0.0.0.0"}})).toThrow();
    expect(()=>GatewayConfigSchema.parse({server:{authMode:"local-dev",...keys()}})).toThrow();
    expect(()=>GatewayConfigSchema.parse({server:{authMode:"local-dev"},restate:{serviceHost:"0.0.0.0"}})).toThrow();
    expect(()=>GatewayConfigSchema.parse({server:{authMode:"local-dev"},restate:{ingressUrl:"http://example.invalid"}})).toThrow();
  });
  it("missing explicit or malformed config fails instead of dropping policy",()=>{
    expect(()=>loadGatewayConfig()).toThrow("Explicit gateway configuration file does not exist");
    writeFileSync(path,"{invalid");
    expect(()=>loadGatewayConfig()).toThrow("could not be read/parsed");
    writeFileSync(path,"null");
    expect(()=>loadGatewayConfig()).toThrow("must be a JSON object");
    writeFileSync(path,JSON.stringify({server:"malformed"}));
    vi.stubEnv("GATEWAY_API_KEY",CLIENT);
    vi.stubEnv("ADMIN_API_KEY",ADMIN);
    expect(()=>loadGatewayConfig()).toThrow("server must be an object");
  });
  it("explicitly blank environment admin key fails instead of reusing file credential",()=>{
    config(keys());
    vi.stubEnv("ADMIN_API_KEY","");
    expect(()=>loadGatewayConfig()).toThrow("Set a separate admin API key");
  });
  it("accepts role keys via environment without logging their values",()=>{
    config({});
    vi.stubEnv("GATEWAY_API_KEY",CLIENT);
    vi.stubEnv("ADMIN_API_KEY",ADMIN);
    expect(loadGatewayConfig().server.authMode).toBe("api-key");
    expect(run("gateway",{"x-api-key":CLIENT}).allowed).toBe(true);
    expect(run("admin",{"x-admin-key":ADMIN}).allowed).toBe(true);
  });
});
