import { describe, it, expect } from "vitest";
import { fileURLToPath } from "node:url";
import { GatewayConfigSchema } from "../src/config/config.js";
import { TargetMCPProcessManager } from "../src/mcp/process-manager.js";

const fixture = fileURLToPath(new URL("./fixtures/target-routing.mjs", import.meta.url));
const target = (label: string, id = label) => ({
  id, command: process.execPath, args: [fixture, label], autoRestart: false,
});
const marker = (label: string, count: number) => ({
  content: [{type: "text", text: `${label}:${count}`}],
});

describe("Actual stdio target routing (inert processes only)", () => {
  it("routes a unique tool, then never dispatches an ambiguous name to either of 3 targets, including a later page", async () => {
    const manager = new TargetMCPProcessManager();
    try {
      await manager.registerTargetServer(target("alpha"));
      expect(await manager.executeToolOnTarget("read_shared", {})).toMatchObject(marker("alpha", 1));

      await manager.registerTargetServer(target("beta"));
      expect(manager.findTool("read_shared")).toBeUndefined();
      expect(manager.getDiscoveredTools().map(tool => tool.name).sort()).toEqual(["read_alpha", "read_beta"]);
      await expect(manager.executeToolOnTarget("read_shared", {})).rejects.toThrow("ambiguous");
      expect(await manager.executeToolOnTarget("read_alpha", {})).toMatchObject(marker("alpha", 1));
      expect(await manager.executeToolOnTarget("read_beta", {})).toMatchObject(marker("beta", 0));

      await manager.registerTargetServer(target("gamma"));
      expect(manager.findTool("read_shared")).toBeUndefined();
      await expect(manager.executeToolOnTarget("read_shared", {})).rejects.toThrow("ambiguous");
      expect(await manager.executeToolOnTarget("read_gamma", {})).toMatchObject(marker("gamma", 0));
      expect(await manager.executeToolOnTarget("read_beta", {})).toMatchObject(marker("beta", 0));
    } finally {
      await manager.shutdownAll();
    }
    expect(manager.getDiscoveredTools()).toEqual([]);
  }, 15000);

  it("duplicate target IDs cannot replace the original process or exposed tool", async () => {
    const manager = new TargetMCPProcessManager();
    try {
      await manager.registerTargetServer(target("alpha", "same"));
      await expect(manager.registerTargetServer(target("beta", "same"))).rejects.toThrow("already registered");
      expect(await manager.executeToolOnTarget("read_shared", {})).toMatchObject(marker("alpha", 1));
      expect(manager.findTool("read_beta")).toBeUndefined();
    } finally {
      await manager.shutdownAll();
    }
  }, 10000);

  it("rejects concurrent registration with the same target ID before spawning the second process", async () => {
    const manager = new TargetMCPProcessManager();
    try {
      const first = manager.registerTargetServer(target("alpha", "same"));
      try {
        await expect(manager.registerTargetServer(target("beta", "same"))).rejects.toThrow("already registered");
      } finally {
        await first;
      }
      expect(await manager.executeToolOnTarget("read_shared", {})).toMatchObject(marker("alpha", 1));
      expect(manager.findTool("read_beta")).toBeUndefined();
    } finally {
      await manager.shutdownAll();
    }
  }, 10000);

  it("rejects repeated discovery pagination without exposing partial tools or blocking a later valid registration", async () => {
    const manager = new TargetMCPProcessManager();
    try {
      await expect(manager.registerTargetServer(target("loop", "retry"))).rejects.toThrow("repeated a cursor");
      expect(manager.getDiscoveredTools()).toEqual([]);
      await manager.registerTargetServer(target("alpha", "retry"));
      expect(await manager.executeToolOnTarget("read_shared", {})).toMatchObject(marker("alpha", 1));
      expect(manager.findTool("read_loop")).toBeUndefined();
    } finally {
      await manager.shutdownAll();
    }
  }, 10000);
});

describe("Target server configuration", () => {
  it("rejects blank, padded or duplicate IDs before launching any target", () => {
    for (const targets of [
      [target("alpha", "")], [target("alpha", "   ")], [target("alpha", " x ")],
      [target("alpha", "same"), target("beta", "same")],
    ]) {
      expect(GatewayConfigSchema.safeParse({server: {authMode: "local-dev"}, targetServers: targets}).success).toBe(false);
    }
    expect(GatewayConfigSchema.safeParse({
      server: {authMode: "local-dev"}, targetServers: [target("alpha"), target("beta")]
    }).success).toBe(true);
  });
});
