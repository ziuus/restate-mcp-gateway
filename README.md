# 🛡️ Restate MCP Gateway

> **Make Any Model Context Protocol (MCP) Tool Durable, Rate-Limited, and Human-Gated in 1 Command.**

Restate MCP Gateway is an open-source proxy middleware that sits between AI clients (Claude Desktop, Cursor, AI agents) and external MCP tools. It wraps tool calls in [Restate's](https://restate.dev) durable execution engine to provide automatic retries, execution journaling, concurrency shaping, and human-in-the-loop (HITL) safety policy gates.

> Building this in the open — if it saves you time, a star helps others find it.
> Found a bug, or have an idea? [Open an issue](https://github.com/ziuus/restate-mcp-gateway/issues).
> Questions and ideas? Say hello in [Discussions](https://github.com/ziuus/restate-mcp-gateway/discussions).
> New MCP server adapters and policy-gate ideas welcome.

---

## 🏗️ Architecture

```
                               ┌──────────────────────────────────────────────┐
                               │             Restate Engine (Rust)            │
                               │                                              │
┌──────────────────┐           │  ┌────────────────────────────────────────┐  │           ┌───────────────────────┐
│                  │  HTTP/MCP │  │            DurableMCPTool              │  │  Executes │                       │
│    AI Client     │──────────>│  │           (Virtual Object)             │  │──────────>│  Target MCP Servers   │
│ (Claude / Cursor)│           │  │                                        │  │           │ (GitHub, DB, Shell)   │
└──────────────────┘           │  │  • Automatic Retries (ctx.run)        │  │           └───────────────────────┘
                               │  │  • Human Approval Gate (awakeable)   │  │
                               │  │  • Durable Audit Log                 │  │
                               │  └────────────────────────────────────────┘  │
                               └──────────────────────────────────────────────┘
                                                      │
                                                      ▼
                                       ┌──────────────────────────────┐
                                       │   Human Approval Dashboard   │
                                       │   (Slack / Webhook / UI)     │
                                       └──────────────────────────────┘
```

---

## ✨ Features

- 🔄 **Durable Execution & Retries:** Tool execution is wrapped in `ctx.run()` so completed, journaled steps can be replayed. An external side effect that occurs before its result is journaled may still be repeated on retry; use target-supported idempotency for state-changing tools.
- 🛑 **Human-in-the-Loop Policy Gate:** Flag risky tools (`delete_file`, `drop_table`, `send_email`). Restate suspends execution via durable `awakeable` (zero CPU/memory footprint) until an admin approves or rejects the call.
- 📜 **Durable Audit Logging:** Full execution history per session stored in Restate Virtual Object state.
- 🚦 **Concurrency & Rate Limiting:** Enforce virtual queues per tool/scope to prevent hitting rate limits on external APIs.

---

## 🚀 Quickstart

### 1. Install Dependencies

```bash
# restate-mcp-gateway

[![M8ven Score](https://m8ven.ai/badge/mcp/ziuus-restate-mcp-gateway-1rahdm)](https://m8ven.ai/mcp/ziuus-restate-mcp-gateway-1rahdm?s=readme)
npm install
```

### 2. Start Restate Server & Service Endpoint

```bash
# Terminal 1: Start local Restate Engine
restate-server

# Terminal 2: Start Gateway & Services
npm run dev
```

### 3. Register Deployment with Restate

```bash
restate deployment register --force --yes http://localhost:9088/
```

---

## 🧪 Testing the Gateway

### 1. Normal Durable Tool Call (Auto-Executed)

For a **local simulation only**, build the project and configure a separate
gateway config with this explicitly registered target:

```json
{
  "targetServers": [
    {"id": "sample", "command": "node", "args": ["dist/sample-mcp-server.js"]}
  ],
  "policy": {"rules": [{"toolPattern": "delete_.*", "requiresApproval": true}]},
  "server": {"host": "127.0.0.1", "port": 3000}
}
```

Use `GATEWAY_CONFIG_PATH` to select this separate config before starting the
gateway. The sample server's outputs are explicitly simulations; it does not
read, write, delete files or execute shell commands. The normal service has
no implicit demo fallback if a target is unavailable.

```bash
curl -X POST http://localhost:3000/mcp/v1/call \
  -H "Content-Type: application/json" \
  -d '{
    "sessionId": "agent-session-1",
    "toolName": "read_file",
    "args": { "path": "demo-only.txt" }
  }'
```

**Output:**
```json
{
  "toolName": "read_file",
  "status": "COMPLETED",
  "result": { "content": [{"type":"text","text":"[Sample Output] Read file 'demo-only.txt': File content loaded successfully."}] },
  "timestamp": "2026-10-02T11:45:00.000Z"
}
```

### 2. Risky Tool Call (Suspends for Human Approval)

```bash
curl -X POST http://localhost:3000/mcp/v1/call \
  -H "Content-Type: application/json" \
  -d '{
    "sessionId": "agent-session-1",
    "toolName": "delete_file",
    "args": { "path": "demo-only.txt" }
  }'
```

*The sample call suspends in Restate until a boolean approval decision.*
A caller can set `requiresApproval: true` to add a gate, but
`requiresApproval: false` never disables a matching policy that requires one.
Non-boolean values are rejected. Only an explicit boolean `true` unlocks a
pending call; a rejection makes no target call.

### 3. Approve the Call

```bash
curl -X POST http://localhost:3000/mcp/v1/approve \
  -H "Content-Type: application/json" \
  -d '{
    "sessionId": "agent-session-1",
    "awakeableId": "<AWAKEABLE_ID>",
    "approve": true
  }'
```

### 4. Fetch Durable Audit Log

```bash
curl http://localhost:3000/mcp/v1/audit/agent-session-1
```

---

### Failure and deployment notes

A missing, unregistered or unavailable target registration now produces a
`FAILED` execution with an audit entry, instead of invented success. The
registration is checked before approval and again when the tool is dispatched.
An MCP tool result with `isError: true` is also `FAILED`. Registration and a
successful protocol result do not prove external delivery or side effects:
target connectivity can change, and crash-before-journal outcomes may be
ambiguous. The gateway does not provide arbitrary exactly-once external actions.

An invocation journals its policy decision and uses Restate's deterministic
clock for pending and audit timestamps. This preserves its approval gate
and replay path across an orderly restart even when the operator reloads
configuration. A changed policy applies to new invocations; do not depend on
it to revoke already-running ones. To deploy a changed durable handler or
policy, drain or version existing in-flight invocations first.
For real deployment, configure separate API/admin keys, keep Restate ingress
private, and explicitly review every tool's policy; development auth defaults
and unmatched-tool policy behavior are unchanged.

Run the build and local regression suite with `npm ci`, `npm run build` and
`npm test`. The fail-closed HTTP tests use an in-memory ledger and mocked
Restate ingress/context, not a real external action or a replay/crash test.

For an opt-in **actual-engine** smoke test, use a locally installed,
checksum-verified standalone Restate server binary. Linux x86_64 Restate
[v1.8.2](https://github.com/restatedev/restate/releases/tag/v1.8.2)
was tested (archive SHA-256
`17faa54fd4f5af2dd7148af20aed12e6f45d4bd5ce5594c59c0aa58feb640b3a`).
After building, run:

```sh
python3 scripts/restate-engine-smoke.py --restate-server /path/to/restate-server
```

The harness uses temporary state, ephemeral loopback ports, no inherited
credentials/proxy config, disabled engine telemetry, and an actual stdio MCP
server that appends only harmless marker strings to a disposable ledger. It
starts the compiled gateway entrypoint, verifies unknown/error tools, rejection
and approval, stops and restarts the gateway and engine with a pending
invocation (and a deliberately weaker **fixture-only** policy), verifies
one observed append after approval, then restarts again to confirm audit and
ledger preservation. The test constrains the legacy SDK's listening socket
to loopback with a preload, not a production server configuration change.
All fixture state/processes are removed or stopped; failure diagnostics are
only bounded dummy logs. No real external action, service or credential is
used. This tests orderly restart recovery, **not** arbitrary crash timing,
production failover, network isolation/auth deployment, or exactly-once external
side effects.

## 🛠️ API Reference

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/mcp/v1/call` | `POST` | Execute an MCP tool through Restate durable proxy |
| `/mcp/v1/approve` | `POST` | Resolve a pending Human-in-the-Loop approval |
| `/mcp/v1/audit/:sessionId` | `GET` | Retrieve session execution audit log |

---

## 📄 License

Apache-2.0
