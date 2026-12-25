import { describe, it, expect } from "vitest";
import { PolicyEngine } from "../src/config/policy.js";
import { GatewayConfigSchema } from "../src/config/config.js";

describe("PolicyEngine Rules Evaluation", () => {
  const config = GatewayConfigSchema.parse({
    server: { authMode: "local-dev" },
    policy: {
      rules: [
        { toolPattern: "delete_.*", requiresApproval: true, maxRetries: 1, timeoutMs: 10000 },
        { toolPattern: "execute_.*", requiresApproval: true, maxRetries: 0, timeoutMs: 5000 },
        { toolPattern: "read_.*", requiresApproval: false, maxRetries: 5, timeoutMs: 60000 },
      ],
    },
  });

  const engine = new PolicyEngine(config);

  it("should mark risky tools for approval", () => {
    const res1 = engine.evaluate("delete_file", { path: "/etc/passwd" });
    expect(res1.requiresApproval).toBe(true);

    const res2 = engine.evaluate("execute_command", { command: "rm -rf /" });
    expect(res2.requiresApproval).toBe(true);
  });

  it("should auto-approve safe tools", () => {
    const res = engine.evaluate("read_file", { path: "/tmp/test.txt" });
    expect(res.requiresApproval).toBe(false);
  });

  it("should require approval by default for registered but unlisted tools", () => {
    const res = engine.evaluate("unlisted_tool");
    expect(res.requiresApproval).toBe(true);
    expect(res.maxRetries).toBe(3);
  });
});

describe("Explicit allow policy boundaries", () => {
  it("empty or omitted policy requires human approval by default", () => {
    for (const policy of [undefined, {rules:[]}]) {
      const config = GatewayConfigSchema.parse({server:{authMode:"local-dev"},policy});
      expect(new PolicyEngine(config).evaluate("fixture_side_effect").requiresApproval).toBe(true);
    }
  });
  it("allow alternation must match the complete tool name", () => {
    const config = GatewayConfigSchema.parse({server:{authMode:"local-dev"},policy:{rules:[
      {toolPattern:"read_one|read_two",requiresApproval:false}
    ]}});
    const e = new PolicyEngine(config);
    for (const name of ["read_one","READ_TWO"]) expect(e.evaluate(name).requiresApproval).toBe(false);
    for (const name of ["read_one_extra","prefix_read_two","read_one\n"]) expect(e.evaluate(name).requiresApproval).toBe(true);
  });
  it("invalid regex configuration is rejected, never turned into substring allow", () => {
    const config = {server:{authMode:"local-dev"},policy:{rules:[{toolPattern:"[",requiresApproval:false}]}};
    expect(()=>GatewayConfigSchema.parse(config)).toThrow();
    // Defend the evaluation boundary if typed configuration is bypassed.
    const parsed = GatewayConfigSchema.parse({server:{authMode:"local-dev"},policy:{rules:[
      {toolPattern:"read_file",requiresApproval:false}
    ]}});
    parsed.policy.rules[0].toolPattern="[";
    expect(new PolicyEngine(parsed).evaluate("read_[file").requiresApproval).toBe(true);
  });
});
