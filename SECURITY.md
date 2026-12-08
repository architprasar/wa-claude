# Security model

## Principle

Every limit is enforced by application code. The prompt asks Claude to treat chat content as data, but nothing depends on Claude obeying. Assume the model can be fully taken over by a malicious message; the sections below say what it could still do.

## Trust boundaries

| Source | Trust |
|---|---|
| You, at the terminal | Trusted |
| WhatsApp message text, names, group subjects, file names, media | Untrusted |
| Claude's output and tool inputs | Untrusted |
| Stored summaries and memory | Untrusted (derived from messages) |

## What a hijacked model can do

Within the **one group** you asked about, and only if Claude access is on:

- Read what the policy already allows (same participant, history, media and link rules).
- Give you a misleading answer. **Verify anything important** with `wa search` or `wa timeline --raw`.
- Write up to 3 notes per request (labelled as written by Claude), which later requests for that group will see.
- If sending is enabled with approval: queue up to 2 messages per request (10 pending per group). You must approve each.
- **If a group is set to `--send allow`: post to it under your name without you seeing it first**, up to the hourly cap.
- Influence what `extract` or `summarize` saves for that group.

It cannot change permissions, approve a pending message, reach another group, read files, run commands, execute code or make network requests. No tool for those exists. Tools take no group parameter; the application binds the group, and inputs with unknown fields are rejected.

## Unattended sending (`--send allow`)

Off unless you turn it on for a group. With it on, **a message written by any group member can influence what is posted under your name**, including content from that group's history and memory. The application limits volume, not content: an hourly cap per group, suppression of identical repeats for 5 minutes, and no echo of its own replies over MCP. Use it only in groups whose members you trust, and prefer `wa mcp --group` so no other group's content is in the conversation. Switch it off with `--send approval` or `--send off`; that cancels anything queued. Every unattended send is in `wa audit`.

## Push (`wa mcp --push`)

Group messages are injected into your Claude Code session as they arrive, with nobody reading them first. It is the strongest form of the prompt-injection exposure described below. It is limited to one group, can be narrowed to specific senders with `--from`, and respects all permission rules. wa-claude deliberately does not implement channel *permission relay*, which would let chat members approve Claude's tool calls. Do not run this session with permission prompts disabled.

## Remote control (`wa mcp --push --owner`)

Whoever controls the owner's WhatsApp account can instruct a Claude session on your computer. Only that account's typed messages are delivered as instructions; media, quotes and everyone else stay data. **A message you forward counts as typed by you**, so do not forward other people's text into the group. Replies are visible to every group member. Keep Claude Code's permission prompts on, and treat a lost phone as access to this session.

## PM2 agents

An unattended worker per group. Its reply passes through the same send permissions, approval queue and caps as everything else, so the model never holds a "send" tool.

- The `claude-code` backend runs with `--safe-mode --restricted --strict-mcp-config`: no CLAUDE.md or memory, hooks, plugins, MCP servers or command execution.
- Without tools, the worst a hostile message can do is shape the reply (and, with `--send allow`, post it).
- With tools, the agent is limited to listed senders, other members' messages are kept out of its context, and file tools cannot leave `--dir`. Anyone holding a listed account can then read files in that folder through the chat, and every member sees the replies. Web tools can send what is in context to outside sites.
- PM2 stores process environments, so only a short allow-list of variables is passed to it; API keys are never included.

## MCP mode is weaker than the built-in agent

With `wa mcp`, the model is your Claude client, which wa-claude does not control. The permission rules still apply to everything read from or queued to WhatsApp, but:

- **The client may have other tools** (shell, files, web, email). A malicious WhatsApp message is now input to a model that can use them, and wa-claude cannot restrict that. Prefer a client or session with no such tools, and do not auto-approve its tool calls.
- **A client with shell access runs as you.** It could change permissions with the `wa` CLI or edit the database. `approvals approve` requires an interactive terminal, which stops accidents but is not a boundary against code running as your user.
- **Groups can mix** in one conversation. Use `wa mcp --group <group>` to expose exactly one.

## Controls

**Authorization.** Default deny. Checks run before storage and again on every read, through a single access layer (`src/permissions/access.ts`). Tool calls re-check permissions each time, so revoking access mid-request stops it.

**Prompt injection.** Chat content is JSON-encoded with `<` and `>` escaped, inside `<untrusted_…>` tags, in the user turn. It never enters the system prompt.

**Sending.** Disabled by default. Unattended sending is a per-group opt-in (see below). Approval binds to the text (hash) and the policy version; both are re-checked at send time. Invisible and control characters are stripped before you review. Each message is attempted at most once.

**Secrets.** WhatsApp credentials, media keys and a saved API key are AES-256-GCM encrypted with keys derived (HKDF-SHA256) from `master.key`. The library's own logging is silenced. Logs redact keys and message fields. The audit log stores metadata only.

**Terminal.** ANSI/OSC sequences, control characters and bidirectional overrides are removed from everything printed.

**Links and payloads.** Links are never fetched, and outgoing link previews are disabled. Risky links (non-http schemes, embedded credentials, punycode, raw IPs) are replaced. Message text, names, tool output, context size and attachments are bounded.

**Files.** Data directory is `0700`; files are `0600`. `.env` is read only from the data and installation directories.

## What this does not protect against

- **Anyone who can run code as your user.** `master.key` sits next to the database. Encryption protects against a leaked database file or partial backup, not a compromised account. Setting `WA_MASTER_SECRET` from your own secret manager separates the two.
- **Messages and memory at rest** are plaintext in SQLite. Use full-disk encryption (FileVault, LUKS).
- **Anthropic receives** the content you ask Claude about, plus attachments when you pass `--media`. Inspect it with `wa context`. Your Anthropic data-retention terms apply.
- **Other people's privacy.** Group members have not consented to this tool. Check the laws and norms that apply to you.
- **WhatsApp account risk.** Baileys is unofficial; accounts can be restricted. wa-claude makes no attempt to evade detection or bypass any WhatsApp security mechanism.
- **Supply chain.** Baileys and its dependencies run with your privileges. Review updates; commit the lockfile.

## Network connections

WhatsApp (messaging, media servers, and `web.whatsapp.com` for the current client version) and the Anthropic API. Nothing else; there is no telemetry or hosted backend.

## Incident response

1. `wa disconnect --logout`, and confirm on your phone under Linked devices.
2. Rotate your Anthropic API key.
3. Delete the data directory.

## Reporting

Report vulnerabilities privately to the maintainer. Do not include real chat content or credentials.
