import * as restate from "@restatedev/restate-sdk";
import { PolicyEngine } from "../config/policy.js";
import { loadGatewayConfig } from "../config/config.js";
import { TargetMCPProcessManager } from "../mcp/process-manager.js";
import { makeReceiptRequest, readReceipt, REQUEST_ID_PATTERN, type ReceiptRequest, type TargetReceipt } from "../mcp/receipt-contract.js";

export interface ToolExecutionRequest {
  sessionId: string;
  toolName: string;
  args: Record<string, unknown>;
  requiresApproval?: boolean;
  requestId?: string;
}

export interface ToolExecutionResult {
  toolName: string;
  status: "COMPLETED" | "REJECTED" | "FAILED" | "PENDING_APPROVAL" | "TIMED_OUT" | "UNKNOWN";
  result?: unknown;
  error?: string;
  timestamp: string;
  approvalId?: string;
  requestId?: string;
  operationId?: string;
  receipt?: TargetReceipt;
}

export interface ToolAuditLog {
  sessionId: string;
  executions: ToolExecutionResult[];
}

let processManagerRef: TargetMCPProcessManager | null = null;

export function setProcessManager(manager: TargetMCPProcessManager) {
  processManagerRef = manager;
}

// The handler exported here is also the exact function registered with Restate.
export async function executeDurableTool(ctx: restate.ObjectContext, req: ToolExecutionRequest): Promise<ToolExecutionResult> {
  // Persist the policy decision for this invocation. A restart must not
  // change its path if the process has reloaded configuration in the meantime.
  const policy = await ctx.run("evaluate-policy", () => {
    const policyEngine = new PolicyEngine(loadGatewayConfig());
    return policyEngine.evaluate(req.toolName, req.args);
  });

  const audit = (await ctx.get<ToolAuditLog>("audit_log")) || {
    sessionId: req.sessionId,
    executions: [],
  };

  // Requests may add a gate, but may never downgrade configured policy.
  const isRisky = policy.requiresApproval || req.requiresApproval === true;

  const fail = async (error: string, result?: unknown): Promise<ToolExecutionResult> => {
    const entry: ToolExecutionResult = {
      toolName: req.toolName,
      status: "FAILED",
      error,
      ...(result === undefined ? {} : { result }),
      timestamp: await ctx.date.toJSON(),
    };
    audit.executions.push(entry);
    ctx.set("audit_log", audit);
    return entry;
  };

  if (req.requiresApproval !== undefined && typeof req.requiresApproval !== "boolean") {
    return fail("requiresApproval must be a boolean");
  }

  // Journal availability rather than suspending for approval on an unknown tool.
  // There is no simulated success when a configured target is unavailable.
  const registered = await ctx.run("check-target-registration", async () => {
    const tool=processManagerRef?.findTool(req.toolName);
    // Preserve the original boolean journal value for non-opted tools.
    return tool?.receiptContract
      ? {serverId:tool.serverId,receiptContract:tool.receiptContract}
      : tool !== undefined;
  });
  if (!registered) {
    return fail("Tool is not registered on an available target MCP server");
  }

  let receiptRequest:ReceiptRequest|undefined;
  if (typeof registered==="object") {
    if (registered.receiptContract!=="v1") return fail("Configured target did not advertise receipt-v1");
    if (typeof req.requestId!=="string" || !REQUEST_ID_PATTERN.test(req.requestId))
      return fail("Receipt-enabled tool requires a stable requestId");
    if (ctx.key!==req.sessionId) return fail("Receipt request session does not match durable key");
    try {
      receiptRequest=makeReceiptRequest(registered.serverId,ctx.key,req.requestId,req.toolName,req.args);
    } catch { return fail("Invalid receipt request payload"); }
  } else if (req.requestId!==undefined) {
    return fail("Target tool is not configured and verified for receipt-v1");
  }

  // Policy Gate: Suspend execution via Restate Awakeable if risky
  if (isRisky || receiptRequest) {
    console.log(`[DurableMCPTool] '${req.toolName}' triggered HITL policy. Suspending for approval...`);

    const { id: awakeableId, promise } = ctx.awakeable<boolean>();

    // Store awakeable metadata in Restate KV state
    ctx.set(`pending_approval:${awakeableId}`, {
      toolName: req.toolName,
      args: req.args,
      sessionId: req.sessionId,
      timestamp: await ctx.date.toJSON(),
      policyRule: policy.matchingRule?.toolPattern,
      ...(receiptRequest ? {requestId:req.requestId,operationId:receiptRequest.operationId} : {}),
    });

    console.log(`[DurableMCPTool] Awaiting human sign-off. Awakeable ID: ${awakeableId}`);

    // Durable wait with zero CPU/RAM footprint
    const approved = await promise;

    ctx.clear(`pending_approval:${awakeableId}`);

    if (approved !== true) {
      const rejectedEntry: ToolExecutionResult = {
        toolName: req.toolName,
        status: "REJECTED",
        error: "Execution rejected by security policy",
        timestamp: await ctx.date.toJSON(),
        approvalId: awakeableId,
        ...(receiptRequest ? {requestId:req.requestId,operationId:receiptRequest.operationId} : {}),
      };
      audit.executions.push(rejectedEntry);
      ctx.set("audit_log", audit);
      return rejectedEntry;
    }
  }

  // Opt-in receipt path. Generic MCP calls retain the existing API and
  // behavior; no claim is made about unsupported targets or annotations.
  if (receiptRequest && typeof registered==="object") {
    const expected=receiptRequest;
    const entryData = await ctx.run(`run-receipt-${req.toolName}`, async ():Promise<Pick<ToolExecutionResult,"status"|"error"|"receipt"|"result">> => {
      const manager=processManagerRef;
      const current=manager?.findTool(req.toolName);
      if (!manager || !current || current.serverId!==registered.serverId || current.receiptContract!=="v1") {
        // A prior crashed attempt may have committed before this check.
        return {status:"UNKNOWN",error:"Receipt target identity/availability changed; reconcile before retry"};
      }
      try {
        const result=await manager.executeToolOnTarget(req.toolName,req.args,expected);
        const receipt=readReceipt(result,expected);
        if (!receipt || receipt.status==="UNKNOWN")
          return {status:"UNKNOWN",error:"No matching committed receipt; reconcile before retry"};
        if (receipt.status==="CONFLICT")
          return {status:"FAILED",error:"Receipt requestId conflicts with earlier payload",receipt};
        return {status:"COMPLETED",result,receipt};
      } catch {
        // Transport failure cannot tell us whether remote effects occurred.
        // Do not auto-retry this ambiguous result; a replay of an unjournaled
        // attempt may still resend the exact stable identity to the target.
        return {status:"UNKNOWN",error:"Target response unavailable; reconcile before retry"};
      }
    });
    const entry:ToolExecutionResult={
      toolName:req.toolName,...entryData,requestId:req.requestId,operationId:expected.operationId,
      timestamp:await ctx.date.toJSON()
    };
    audit.executions.push(entry);
    ctx.set("audit_log",audit);
    return entry;
  }

  // Execute tool durably via ctx.run
  try {
    const outcome = await ctx.run(`run-${req.toolName}`, async () => {
      // Recheck after approval: the target may have disappeared while waiting.
      const manager = processManagerRef;
      const current=manager?.findTool(req.toolName);
      if (!manager || !current) {
        return { ok: false as const, error: "Tool is not registered on an available target MCP server" };
      }
      if (current.receiptContract) {
        return { ok: false as const, error: "Target now requires receipt contract; reconcile earlier attempts before retry" };
      }
      const result = await manager.executeToolOnTarget(req.toolName, req.args);
      if (result && typeof result === "object" && "isError" in result && result.isError === true) {
        return { ok: false as const, error: "Target MCP tool reported an error", result };
      }
      return { ok: true as const, result };
    });
    if (!outcome.ok) {
      return fail(outcome.error, "result" in outcome ? outcome.result : undefined);
    }

    const successEntry: ToolExecutionResult = {
      toolName: req.toolName,
      status: "COMPLETED",
      result: outcome.result,
      timestamp: await ctx.date.toJSON(),
    };

    audit.executions.push(successEntry);
    ctx.set("audit_log", audit);
    return successEntry;

  } catch (err) {
    const errorMsg = String(err);
    const errorEntry: ToolExecutionResult = {
      toolName: req.toolName,
      status: "FAILED",
      error: errorMsg,
      timestamp: await ctx.date.toJSON(),
    };

    audit.executions.push(errorEntry);
    ctx.set("audit_log", audit);

    // Terminal error handling for unrecoverable tool failures
    if (errorMsg.includes("is not registered") || errorMsg.includes("Invalid arguments")) {
      throw new restate.TerminalError(errorMsg);
    }

    return errorEntry;
  }
}

export async function getDurableAuditLog(ctx: restate.ObjectSharedContext): Promise<ToolAuditLog> {
  return (await ctx.get<ToolAuditLog>("audit_log")) || {
    sessionId: ctx.key,
    executions: [],
  };
}


export const durableMCPTool = restate.object({
  name: "DurableMCPTool",
  handlers: { execute: executeDurableTool, getAuditLog: getDurableAuditLog },
});

export const services = [durableMCPTool];
