# Architecture

```
WhatsApp ── BaileysTransport ── ConnectionManager ── IngestPipeline ──▶ SQLite (+FTS5)
                                      ▲                    │                 │
                                      │              permission check        │
                               approved messages                         AccessGate  ◀── only read path
                                      │                                      │
                               ApprovalService ◀── ToolRegistry ◀── Agent ◀── ContextAssembler
                                      ▲                                │
                                  you (CLI/TUI)                    Anthropic API
```

## Layout

| Path | Responsibility |
|---|---|
| `src/config` | Environment and stored settings, validated with Zod |
| `src/security` | Encryption, terminal sanitising, link filtering, redaction |
| `src/db`, `drizzle/` | Drizzle schema and migrations (including the hand-written FTS5 migration) |
| `src/permissions` | Policy model, changes (`service.ts`), enforcement (`access.ts`) |
| `src/groups` | Group and participant metadata |
| `src/ingest` | Permission-checked storage of messages, edits, deletions, reactions |
| `src/memory` | Derived memory and retention |
| `src/ai` | Anthropic client, context assembly, agent loop, summaries/extraction |
| `src/tools` | The restricted tool registry |
| `src/approvals` | Outgoing message queue |
| `src/whatsapp` | Transport interface, Baileys adapter, reconnection, encrypted auth state |
| `src/runtime` | Composition root, connection service, process lock |
| `src/cli`, `src/tui` | Commander commands and the Ink dashboard |
| `src/mcp` | MCP server over stdio, reusing the access gate, tool registry and approvals |
| `src/agents` | Per-group reply workers, their settings, model backends and PM2 control |

## Processes

One process at a time holds the WhatsApp socket (guarded by `service.lock`): `wa connect`, the dashboard, `watch`, or a short-lived send. Other commands work directly on SQLite (WAL mode). They communicate through the database (heartbeat, approval queue) and two signals: `SIGTERM` stops, `SIGUSR2` reconnects.

## Key decisions

- **One read path.** All chat content goes through `AccessGate`, which builds the permitted window in SQL (participants, historical cut-off, then the newest *N*) before any search or filter, and re-applies media and link rules to each row.
- **Group fixed by the application.** An agent run is bound to one group. Multi-group questions are separate runs.
- **Quotes are references.** A reply stores the quoted message id; the text is looked up inside the permitted window, so quoting cannot leak hidden content.
- **Derived data follows policy.** Rolling summaries are reused only under the policy version that produced them; narrowing visibility purges derived memory.
- **Session memory** uses the same code against an in-memory database.
- **Replaceable boundaries.** `Transport` and `LlmClient` are the only contact points with WhatsApp and Anthropic, and are what tests fake.

## Context assembly

Independent of the model and printable with `wa context`: rolling summary and group memory (at most a quarter of the budget), then up to a quarter of the message slots for full-text hits on the question, then the newest messages, within `MAX_CONTEXT_MESSAGES` and a 60,000-character budget.

## Model requests

Streamed through the official SDK, which retries rate limits and server errors with backoff. Effort is set explicitly, and server-side refusal fallbacks are requested on models that support them. The agent loop is manual, capped at 8 turns, so each tool call can be authorized, timed out and audited. Extraction uses structured outputs and is re-validated with Zod.

## Data model

`groups`, `participants`, `group_permissions`, `messages` (+`messages_fts`), `memory_records`, `conversation_summaries`, `tasks`, `decisions`, `pending_approvals`, `audit_logs`, `app_settings`, `wa_auth`.

## Connection states

`connecting → qr → open`, and `reconnecting` with exponential backoff (1s to 60s, jittered). `logged_out`, `replaced` and `blocked` are terminal and never retried. Pairing's "restart required" reconnects immediately.
