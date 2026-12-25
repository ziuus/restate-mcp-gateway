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

On deployment, drain or version existing in-flight invocations before switching
to this changed durable handler, since its journal step sequence has changed.
For real deployment, configure separate API/admin keys, keep Restate ingress
private, and explicitly review every tool's policy; development auth defaults
and unmatched-tool policy behavior are unchanged.

Run the build and local regression suite with `npm ci`, `npm run build` and
`npm test`. The fail-closed HTTP tests use an in-memory ledger and mocked
Restate ingress/context, not a real external action or a replay/crash test.

## 🛠️ API Reference

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/mcp/v1/call` | `POST` | Execute an MCP tool through Restate durable proxy |
| `/mcp/v1/approve` | `POST` | Resolve a pending Human-in-the-Loop approval |
| `/mcp/v1/audit/:sessionId` | `GET` | Retrieve session execution audit log |

---

## 📄 License

Apache-2.0
