import { compileToolPattern, type GatewayConfig, type PolicyRule } from "./config.js";

export interface PolicyEvaluationResult {
  requiresApproval: boolean;
  matchingRule?: PolicyRule;
  maxRetries: number;
  timeoutMs: number;
  rateLimitScope?: string;
}

export class PolicyEngine {
  private config: GatewayConfig;

  constructor(config: GatewayConfig) {
    this.config = config;
  }

  public evaluate(toolName: string, _args: Record<string, unknown> = {}): PolicyEvaluationResult {
    const rules = this.config.policy.rules;

    for (const rule of rules) {
      try {
        const regex = compileToolPattern(rule.toolPattern);
        // JS $ also matches before a trailing newline; require the entire name.
        if (regex.exec(toolName)?.[0] === toolName) {
          return {
            requiresApproval: rule.requiresApproval,
            matchingRule: rule,
            maxRetries: rule.maxRetries,
            timeoutMs: rule.timeoutMs,
            rateLimitScope: rule.rateLimitScope,
          };
        }
      } catch {
        // Config validation rejects malformed patterns. If a caller bypasses
        // that boundary, do not turn an invalid allow rule into an approval bypass.
        return { requiresApproval: true, maxRetries: 3, timeoutMs: 30000 };
      }
    }

    // Unknown/unmatched registered tools require human approval by default.
    return {
      requiresApproval: true,
      maxRetries: 3,
      timeoutMs: 30000,
    };
  }
}
