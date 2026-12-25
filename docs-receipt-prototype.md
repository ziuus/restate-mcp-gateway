# Experimental target receipt contract (review before enabling)

**Draft / opt-in, not a production exactly-once guarantee.** The current
generic MCP path sends tool name and arguments; ordinary JSON-RPC request
IDs are transport correlation, not durable business-operation identities.
Name-derived MCP annotation hints do not prove idempotency. The stock sample
and arbitrary external servers do not implement this extension. Generic
tools remain on their existing path; this prototype changes only explicitly
configured and advertised receipt tools. Do not enable it for a real
provider until its durable contract, lifecycle, authorization and recovery
semantics have been separately verified.

## Configuration and caller contract

On a trusted, contract-implementing target entry, add exact tool names:

```json
{
  "receiptTools": ["write_receipt"]
}
```

The MCP discovery entry must independently advertise
`"_meta": {"ziuus.dev/receipt-v1": {"version": 1}}`. Both configuration and
advertisement are required; an advertised-only tool is not opted in.
A missing advertisement, different target with a colliding opted-in tool
name, missing ID, or unsupported request fails closed. Receipt-enabled
deployments require unique configured target IDs. Generic tools do not
accept `requestId` (no implied deduplication). Receipt tools **always** require
human approval, including caller retries and conflicts; no policy or caller
flag can bypass that additional gate. The same Restate invocation may replay
its original journaled approval, not request a new administrative decision
for each runtime retry.

Supply a stable, opaque, non-secret 16–80-character `requestId` containing
letters/digits/underscore/hyphen/dot, beginning with a letter or digit:

```json
{
  "sessionId": "receipt-fixture-session",
  "toolName": "write_receipt",
  "args": {"value": "fixture"},
  "requestId": "fixture-request-0001"
}
```

Only a harmless local fixture example, not a real external action.
Do not mint a fresh ID when an outcome is ambiguous. Preserve the session,
configured target ID, payload and request ID for reconciliation. Reusing the
same ID with a different payload is a conflict rather than an operation
extension. This is scoped to the existing single-trust-domain deployment;
not tenant isolation or a security token. Identical IDs in other sessions
or target identities are intentionally different operations. Operator
target-ID remapping/store replacement, ledger loss, key retention/expiry,
or separate gateway deployments can invalidate deduplication; do not retry
blindly under those conditions.

## Target extension

The gateway uses the locked MCP SDK's `tools/call.params._meta` custom field
(not a new argument, not a standard provider guarantee):

```json
{
  "ziuus.dev/receipt-v1": {
    "version": 1,
    "operationId": "<sha256 of canonical [serverId, sessionId, requestId]>",
    "requestHash": "<sha256 of canonical [toolName, args]>"
  }
}
```

Canonicalization is the reference implementation in
`src/mcp/receipt-contract.ts`: JSON values only, ordered arrays, sorted
object keys in JS string order, JSON string/number serialization, finite
numbers, bounded nesting and size. Target must independently bind the
actual payload and validate the fingerprint. Never trust a caller-supplied
hash as proof of effect. The immutable operation ID deliberately excludes
tool and arguments, so changed payload under the same ID conflicts.

A successful target result carries the same `_meta` key with exact version,
operationId and requestHash, plus a literal status and boolean `replayed`:

- `COMMITTED`: only after the target can prove its promised effect and
  corresponding receipt are atomically committed in its own durability
  domain, or when returning the same previously committed effect. Set
  replayed true for deduplicated lookup. MCP `isError: true` is incompatible.
- `CONFLICT`: the incoming ID has been committed for a different payload;
  return MCP isError true, echo incoming fingerprint/ID and no new effect.
- `UNKNOWN`: the target cannot prove the outcome; never claim success.

Gateway response has requestId, operationId, and validated receipt when
available. Matching COMMITTED produces COMPLETED; matching conflict produces
FAILED for this request (an earlier effect may still exist). Missing,
malformed, mismatched or unknown receipts and transport loss do **not** prove
failure or absence of effects: gateway status is UNKNOWN. The normal
receipt path catches ambiguous transport failures and journals UNKNOWN
instead of automatically retrying them. A process death before journaling
can still trigger Restate replay; it carries the same operation identity
and fingerprint. A disappeared or changed target on replay is UNKNOWN,
not a fabricated success. Explicit retry/reconciliation requires the same
identity and approval, and a target/store with verified contract.

## What is and is not atomic

The synthetic target's effect **is** its receipt record (a local file).
It writes and fsyncs a temporary record then atomically publishes it by an
exclusive hard link and fsyncs the directory. A second identical invocation
reads the same record; conflicting fingerprint is rejected. This is a
bounded local process-crash test with one store/filesystem, not power-loss,
distributed-concurrency, filesystem, external payment/email, or independent
effect+receipt transactional proof.

For a real integration the provider must itself support a durable atomic
effect/receipt or equivalent provider idempotency and lookup in the same
scope, with documented retention, conflict, unknown/reconciliation
semantics and a verified replay window. Writing an external effect then
recording a local receipt afterward does not close the crash window.
Do not use this experimental metadata extension for a provider that has
not explicitly implemented it. External exactly-once remains unclaimed.

## Reproduce locally, without credentials or outside actions

Build with npm ci, npm run build and npm test. Use the same verified local
Restate v1.8.2 server described in README:

```sh
python3 scripts/restate-receipt-smoke.py --restate-server /path/to/restate-server
```

Actual compiled gateway, real Restate engine, actual stdio fixture and
custom metadata, ephemeral loopback ports, dummy role credentials,
telemetry disabled, disposable store. The smoke test explicitly checks:

- missing caller ID and unverified opt-in fail without dispatch;
- same-ID duplicate still goes through approval; rejection does not cause
  another record; approved duplicate returns replayed receipt; changed
  payload conflicts;
- malformed receipt after commit returns UNKNOWN, same-ID reapproved retry
  reads existing record;
- target process disconnect after local atomic commit returns UNKNOWN,
  restart and reapproved same ID reconcile one record;
- after observing a committed record while target deliberately withholds
  response, kill **only** the gateway/target fixture process group while
  real engine stays alive, restart gateway, and verify actual engine replay
  returns the matching receipt and no duplicate record.

The existing generic engine smoke remains independent. No production
target, secret, provider, deployment or live record is involved. Draft PR
requires review of contract, provider support and operational lifecycle
before opt-in; no automatic rollout or production readiness claim.
