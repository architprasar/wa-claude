# wa-claude

A local-first, permission-controlled Claude agent for your WhatsApp groups, in the terminal.

You choose which groups, which people and how much history Claude can see. Everything is denied until you allow it, access is read-only by default, and nothing is sent to WhatsApp without you approving the exact text, unless you explicitly switch a group to unattended sending.

> **Read this first.** wa-claude connects through [Baileys](https://github.com/WhiskeySockets/Baileys), an **unofficial** WhatsApp Web client. It is not affiliated with or endorsed by WhatsApp. Using unofficial clients can breach WhatsApp's Terms of Service and **can get your account restricted or banned**. It can also stop working whenever WhatsApp changes its protocol. Use it at your own risk, ideally not on an account you cannot afford to lose.

## Install

Requires Node.js 22.12 or newer, on macOS or Linux. A C++ toolchain is needed only if no prebuilt `better-sqlite3` binary exists for your platform.

```bash
npm install -g wa-claude      # provides the `wa` and `wa-claude` commands
wa
```

Or from a package file (`npm pack` creates it): `npm install -g ./wa-claude-0.1.0.tgz`.

From a source checkout:

```bash
npm install
npm run build
npm link
```

During development, `npm run dev -- <command>` runs from source.

Upgrading: `wa disconnect`, install the new version, `wa connect --detach`. Your data in `~/.wa-claude` is kept and migrated automatically.

## Another machine

Install there and run `wa`. Each machine links to WhatsApp as its own device with its own QR code. **Do not copy `~/.wa-claude` between machines**: two copies of one session knock each other offline.

## First run

```bash
wa
```

The first interactive launch starts a setup wizard (also available as `wa setup`): it explains the risks, stores your API key encrypted, checks the API, links WhatsApp by QR code and lets you pick groups to allow. Later launches open the dashboard.

## Configuration

Settings come from environment variables, then values saved by `wa setup`, then defaults. To use a file, put a `.env` in the data directory (`~/.wa-claude/.env`); `.env.example` lists the settings. A `.env` in whatever directory you happen to run `wa` from is deliberately ignored.

| Variable | Default | Meaning |
|---|---|---|
| `ANTHROPIC_API_KEY` | — | API key. `wa setup` can store it encrypted instead, or use `ant auth login`. |
| `ANTHROPIC_MODEL` | `claude-opus-5-5` | Model for every request |
| `ANTHROPIC_EFFORT` | `medium` | `low` … `max` |
| `WA_DATA_DIR` | `~/.wa-claude` | Database, logs, master key |
| `DATABASE_URL` | `$WA_DATA_DIR/wa-claude.db` | SQLite file path |
| `LOG_LEVEL` | `info` | Level for the log file |
| `MAX_CONTEXT_MESSAGES` | `200` | Cap on messages in one Claude request |
| `DEFAULT_HISTORY_LIMIT` | `100` | History limit for newly allowed groups |
| `APPROVAL_TTL_MINUTES` | `60` | Approval expiry |
| `RETENTION_DAYS` | `30` | Raw message retention |
| `AUTO_SEND_PER_HOUR` | `10` | Cap on unattended replies per group |
| `WA_MASTER_SECRET` | generated | Overrides `master.key` (32+ characters) |

Invalid values stop the program with a message naming the variable. `wa config show` prints the effective configuration without secrets, and `wa doctor` checks the installation and API access.

Claude API usage is billed to your Anthropic account. `wa ask` without `-g` makes one request per authorized group.

## Linking WhatsApp (QR)

```bash
wa connect
```

On your phone: **WhatsApp → Settings → Linked devices → Link a device**, then scan the code in the terminal. The session is stored encrypted, so later runs connect without a QR.

Messages are only received while a connection is running. Choose one:

```bash
wa connect             # foreground; Ctrl+C to stop
wa connect --detach    # background service (after the first link)
wa status
wa reconnect
wa disconnect          # stop, keep the session
wa disconnect --logout # also unlink the device
```

The dashboard (`wa`, then `c`) and `wa watch` can also hold the connection. Only one process can hold it at a time.

## Authorizing groups

```bash
wa groups list
wa groups allow "Project Team"        # asks for confirmation
wa groups inspect "Project Team"      # permissions, members, who is visible
wa pause "Project Team"               # store and show nothing for now
wa resume "Project Team"
wa groups deny "Project Team" --purge # revoke and delete stored data
```

A group can be named by id, exact name, or an unambiguous part of the name. Names that match several groups are rejected.

**History starts when you allow a group.** WhatsApp does not give linked devices your full history on request. Anything sent before you allowed the group is normally not available, apart from what WhatsApp happens to deliver while connected (for example messages queued while you were offline).

## Permissions

```bash
wa permissions show "Project Team"
wa permissions set "Project Team" --history 200
wa permissions set "Project Team" --media false
wa permissions set "Project Team" --send approval
wa permissions set "Project Team" --block +15550001111
wa permissions set "Project Team" --allow +15550002222 --allow me
wa permissions set "Project Team" --memory session
wa permissions reset "Project Team"
```

| Option | Default when allowed | Effect |
|---|---|---|
| `--read` | true | Read messages at all |
| `--claude` | true | Content may be sent to Claude. `false` keeps the group local-only. |
| `--history <n>` | 100 | Claude and search see at most the newest *n* permitted messages |
| `--historical` | true | `false`: only messages from after you allowed the group |
| `--allow` / `--block` | everyone | Participant filter (phone with country code, JID/LID, or `me`). A non-empty allow list hides everyone else, including you unless you add `me`. |
| `--media` | false | Captions, file names, and attachments with `ask --media`. Off: only "an image was sent". |
| `--links` | true | `false` replaces URLs with `[link removed]` |
| `--send` | off | `approval`: Claude queues messages for you. `allow`: they are sent **without asking**, up to `AUTO_SEND_PER_HOUR` (10) per group; beyond that they wait for approval. Turning `allow` on needs an interactive terminal. |
| `--memory` | persistent | `session`: nothing derived is written to disk, and raw messages are deleted when the connection stops |
| `--retention` | 30 days | Raw message retention |
| `--memory-retention` | off | Expire derived memory after *n* days |

Narrowing what Claude can see (blocking someone, shortening history, turning off media or links) also **deletes that group's summaries and extracted facts, tasks and decisions**, since they may contain the now-hidden content. Your own notes are kept. Any permission change invalidates pending approvals for the group.

## Using Claude

```bash
wa ask "What did I miss today?"                 # every authorized group, answered separately
wa ask "Who is bringing the projector?" -g "Project Team"
wa ask "What's in the latest photo?" -g "Project Team" --media
wa summarize "Project Team"                     # rolling summary, updated incrementally
wa summarize --today                            # daily digest of each group
wa summarize "Project Team" --regenerate
wa extract "Project Team"                       # decisions, tasks, events, follow-ups, people, topics
wa timeline "Project Team"                      # reconstructed by Claude
wa timeline "Project Team" --raw                # local, no model call
wa search "meeting venue"                       # local full-text search, no model call
wa watch "Project Team"                         # live view
wa context "Project Team" "meeting venue"       # exactly what would be sent to Claude
```

## Use it from Claude Code or Claude Desktop (MCP)

`wa mcp` serves your authorized groups over MCP (stdio), so Claude can read messages and draft replies. This mode needs no Anthropic API key. Keep a connection running for messages to arrive.

```bash
wa connect --detach
wa groups allow "Project Team"
wa permissions set "Project Team" --send approval     # only if Claude should draft replies

# Claude Code
claude mcp add whatsapp -- wa mcp --group "Project Team"
```

Claude Desktop, in `claude_desktop_config.json` (use absolute paths, from `which node` and `which wa`):

```json
{ "mcpServers": { "whatsapp": { "command": "/path/to/node", "args": ["/path/to/wa", "mcp"] } } }
```

### Push new messages into a running session

With `--push`, new messages appear in your Claude Code session by themselves, using Claude Code [channels](https://code.claude.com/docs/en/channels) (a research preview, so flags may change).

```bash
claude mcp remove --scope user whatsapp   # if already added without --push
claude mcp add --scope user whatsapp -- wa mcp --group "Project Team" --push
claude --dangerously-load-development-channels server:whatsapp
```

- The long flag is required for any channel that is not on Anthropic's approved list. Without it, events are **silently dropped**.
- `--push` needs `--group`. Add `--from me` (or phone numbers) to push only those senders, for example to steer Claude from your own phone.
- Nothing is delivered while the session is closed, and history is not replayed.
- Replying uses the `propose_message` tool, so Claude Code asks permission unless you allow it.
- `--owner <your number>` is **remote control**: only messages from that WhatsApp account are pushed, and Claude treats them as your own instructions. It matches the account, never the display name.
- `--auto-reply` gives Claude a standing instruction to answer every pushed message. Replies are still subject to `--send`. For a hands-off chat bot, also take the dangerous tools away from that session:

  ```bash
  claude --dangerously-load-development-channels server:whatsapp \
    --allowedTools mcp__whatsapp \
    --disallowedTools Bash Edit Write NotebookEdit Read Glob Grep WebFetch WebSearch Agent
  ```
- Team and Enterprise plans need an Owner to enable channels. Not available on Bedrock, Vertex or Foundry.

Tools: `list_groups`, `wait_for_messages`, `get_recent_messages`, `search_messages`, `get_group_context`, `search_memory`, `get_tasks`, `get_decisions`, `create_note`, `propose_message`, `get_approval_status`.

- **Replies are queued, not sent**, unless the group is set to `--send allow`. Approve them with `wa approvals approve <id>` or in the `wa` dashboard.
- **Without `--push`, Claude is not woken by new messages.** Ask it to watch: "wait for WhatsApp messages and draft replies". It then calls `wait_for_messages` in a loop for as long as the session runs.
- **Read the MCP section of SECURITY.md** before using this in a session that has other tools.

## Always-on agents (PM2)

An agent is a background worker that answers one group by itself. It needs no open window and survives crashes and, after `wa agent boot`, reboots. PM2 and Claude Code come bundled; an installed `claude` is used first. If it is not signed in, `wa agent deploy` (or `wa agent connect`) opens its login, as does `wa agent login`.

```bash
wa groups allow "Project Team"
wa permissions set "Project Team" --send allow     # or "approval" to review every reply
wa agent set "Project Team" --trigger mention --word claude
wa agent deploy "Project Team"                     # also runs the WhatsApp connection under PM2
wa agent list
wa agent logs "Project Team"                       # what happened, never message text
wa agent boot                                      # start again after a reboot
wa agent stop "Project Team"
wa agent stop --all                                # agents and connection
```

Two sets of rules apply to each group, and both can be changed while the agent runs:

| `wa permissions set` (what may be seen and sent) | `wa agent set` (how the agent behaves) |
|---|---|
| `--send off\|approval\|allow` | `--trigger all\|mention`, `--word` |
| `--history`, `--historical` | `--from <number>` (answer only these senders) |
| `--allow`, `--block` participants | `--tools`, `--dir` |
| `--claude`, `--links`, `--memory` | `--backend claude-code\|api`, `--model`, `--persona`, `--max-per-hour` |

- **Backend.** `claude-code` (default) uses your Claude Code login and its usage limits. `api` uses an Anthropic API key stored with `wa setup`.
- **Tools** are off by default. You can grant `Read`, `Glob`, `Grep` (confined to `--dir`), `WebSearch` and `WebFetch`, only together with `--from`, confirmed at a terminal. Commands and file writes are never available.
- Agents answer only messages from the last 10 minutes, and never their own.
- `wa disconnect` does not stop a PM2-managed connection (PM2 restarts it). Use `wa agent stop --all`.
- Do not also run a channel session (`wa mcp --push --auto-reply`) on the same group, or both will answer.

## Approving outgoing messages

```bash
wa approvals list
wa approvals inspect 3f9a1c2e
wa approvals approve 3f9a1c2e    # shows destination and exact text; needs a real terminal, no --yes
wa approvals reject 3f9a1c2e
wa propose "Project Team" "Running 10 minutes late"   # queue your own text
```

Pending approvals expire, and are cancelled if the group's permissions change. If no connection is running, `approve` connects briefly to send. A send that fails or is interrupted is never retried automatically.

## Memory

Memory is per group and kept in separate stores: raw messages, summaries, facts and other records, decisions, tasks, and your notes. One group's memory is never placed in another group's request.

Nothing is extracted automatically. It is written when you run `summarize` or `extract`, add a note, or ask Claude to remember something.

```bash
wa memory show "Project Team"
wa memory search "project deadline"
wa memory add "Project Team" "Deadline moved to Friday"
wa memory delete "Project Team" task:4
wa memory clear "Project Team"              # add --messages to delete raw messages too
```

With `--memory session`, derived memory lives only as long as the process, so a one-off command such as `wa extract` prints results but keeps nothing. It is mainly useful inside the dashboard.

## Dashboard

`wa` opens it. `Tab` or `1`–`4` switch between Overview, Groups, Approvals and Ask; `c` connects; `q` quits.

- **Groups:** `↑↓` select, `a` allow, `d` deny, `p` pause, `m` media, `s` send
- **Approvals:** `↑↓` select, `y` approve, `n` reject
- **Ask:** type a question and press Enter; arrows change group

## Audit

```bash
wa audit
wa audit -n 200 -g "Project Team"
```

Records permission changes, model requests (counts and token usage, not content), every tool call Claude made, approvals, sends, media downloads and connection changes.

## Known limitations

- Unofficial protocol; see the warning above.
- Only group chats. Direct messages are ignored entirely.
- Little or no history from before authorization.
- View-once messages are recorded only as "view-once message".
- `--links false` removes `http(s)://` and `www.` links, not bare domains such as `example.com`.
- WhatsApp may identify a member by an anonymous "LID" instead of a phone number. Blocking by phone relies on WhatsApp supplying the mapping; `wa groups inspect` shows who is actually visible. An allow list fails closed.
- A message sent while a group was paused can still be stored if WhatsApp delivers it only after you resume.
- Media attachments sent to Claude are limited to images and PDFs, 8 MB each, five per question.
- Messages and memory in SQLite are not encrypted at rest (see SECURITY.md).

## Troubleshooting

| Symptom | Fix |
|---|---|
| No groups listed | Run `wa connect` and wait for "discovered N groups" |
| "already connected (process N)" | `wa disconnect` |
| "device was unlinked" | `wa connect` and scan again |
| "Another process took over this session" | Stop the other copy using the same data directory |
| QR code is garbled | Widen the terminal or reduce the font size |
| Connection keeps retrying | Check your network. If it never succeeds, update dependencies (`npm update baileys`) |
| "No Anthropic credentials found" | `wa setup`, set `ANTHROPIC_API_KEY`, or `ant auth login` |
| "credentials cannot be decrypted" | The master key changed. `wa disconnect --logout`, then link again |
| Claude says it has no messages | Check `wa status` shows connected, and `wa context <group>` |
| `better-sqlite3` fails to load | `npm rebuild better-sqlite3` after changing Node versions |

Logs are in `$WA_DATA_DIR/wa-claude.log`. Run `wa doctor` first.

## Third-party licences

PM2, bundled for `wa agent`, is licensed AGPL-3.0. Claude Code is installed from Anthropic under Anthropic's own terms. wa-claude runs both as separate programs. Check that this suits you before redistributing.

## Uninstall

`wa disconnect --logout`, `npm uninstall -g wa-claude`, then delete `~/.wa-claude`.
