import { createHash } from "node:crypto";

/** Explicit target/gateway extension; not a generic MCP idempotency standard. */
export const RECEIPT_META_KEY = "ziuus.dev/receipt-v1";
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{15,79}$/;

export interface ReceiptRequest {
  version: 1;
  operationId: string;
  requestHash: string;
}

export interface TargetReceipt extends ReceiptRequest {
  status: "COMMITTED" | "CONFLICT" | "UNKNOWN";
  replayed: boolean;
}

function sha(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function canonical(value: unknown, depth = 0): string {
  if (depth>64) throw new Error("Receipt arguments exceed supported nesting");
  if (value===null || typeof value==="string" || typeof value==="boolean") return JSON.stringify(value);
  if (typeof value==="number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return "["+value.map(v=>canonical(v,depth+1)).join(",")+"]";
  if (value && typeof value==="object" && (Object.getPrototypeOf(value)===Object.prototype ||
      Object.getPrototypeOf(value)===null)) {
    const record=value as Record<string,unknown>;
    return "{"+Object.keys(record).sort().map(k=>JSON.stringify(k)+":"+canonical(record[k],depth+1)).join(",")+"}";
  }
  throw new Error("Receipt arguments must be finite JSON values");
}

export function makeReceiptRequest(serverId:string,sessionId:string,requestId:string,toolName:string,
                                   args:Record<string,unknown>):ReceiptRequest {
  if (!REQUEST_ID_PATTERN.test(requestId)) throw new Error("Invalid receipt requestId");
  if (!args || typeof args!=="object" || Array.isArray(args)) throw new Error("Receipt arguments must be an object");
  const payload=canonical([toolName,args]);
  if (Buffer.byteLength(payload)>96*1024) throw new Error("Receipt arguments exceed 96 KiB");
  // Tool and args deliberately excluded from identity: reuse for different
  // payload must conflict at the target, never generate a fresh operation.
  return {version:1,operationId:sha(canonical([serverId,sessionId,requestId])),
          requestHash:sha(payload)};
}

export function supportsReceipt(meta:unknown):boolean {
  if (!meta || typeof meta!=="object") return false;
  const value=(meta as Record<string,unknown>)[RECEIPT_META_KEY];
  return !!value && typeof value==="object" && (value as Record<string,unknown>).version===1;
}

export function readReceipt(result:unknown,expected:ReceiptRequest):TargetReceipt|null {
  if (!result || typeof result!=="object") return null;
  const record=result as Record<string,unknown>;
  if (!record._meta || typeof record._meta!=="object") return null;
  const raw=(record._meta as Record<string,unknown>)[RECEIPT_META_KEY];
  if (!raw || typeof raw!=="object") return null;
  const r=raw as Record<string,unknown>;
  if (r.version!==1 || r.operationId!==expected.operationId || r.requestHash!==expected.requestHash ||
      typeof r.replayed!=="boolean" ||
      typeof r.status!=="string" || !["COMMITTED","CONFLICT","UNKNOWN"].includes(r.status)) return null;
  if ((r.status==="COMMITTED" && record.isError===true) ||
      (r.status==="CONFLICT" && record.isError!==true)) return null;
  return {...expected,status:r.status as TargetReceipt["status"],replayed:r.replayed};
}
