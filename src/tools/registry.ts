import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import type { ContextAssembler } from '../ai/context.js';
import { messageJson, safeJson, untrusted } from '../ai/render.js';
import type { ApprovalService } from '../approvals/service.js';
import type { AuditLog } from '../audit/audit.js';
import { PermissionError, UserError } from '../errors.js';
import type { GroupRepo } from '../groups/groups.js';
import type { MemoryService } from '../memory/memory.js';
import type { AccessGate } from '../permissions/access.js';
import { truncate } from '../security/sanitize.js';

export interface ToolServices {
  gate: AccessGate;
  groups: GroupRepo;
  memory: MemoryService;
  approvals: ApprovalService;
  audit: AuditLog;
  context: ContextAssembler;
  /** Summarises already-permitted messages with a separate, tool-less model call. */
  summarize: (groupId: string, since: number | undefined, signal: AbortSignal) => Promise<string>;
}

/** State of one agent run. The group is fixed by the application, not chosen by the model. */
export interface ToolRun {
  groupId: string;
  notesCreated: number;
  proposals: string[];
}

interface ToolDefinition<S extends z.ZodType> {
  name: string;
  description: string;
  schema: S;
  /** `read` tools need AI access; `send` additionally needs sending enabled. */
  access: 'read' | 'note' | 'send';
  timeoutMs: number;
  run: (input: z.infer<S>, run: ToolRun, services: ToolServices, signal: AbortSignal) => Promise<string> | string;
}

const MAX_OUTPUT_CHARS = 12_000;
const MAX_NOTES_PER_RUN = 3;
const MAX_PROPOSALS_PER_RUN = 2;

const define = <S extends z.ZodType>(t: ToolDefinition<S>) => t as unknown as ToolDefinition<z.ZodType>;
const hoursAgo = (h: number | undefined) => (h === undefined ? undefined : Date.now() - h * 3_600_000);
const lines = (items: string[], empty: string) => (items.length ? items.join('\n') : empty);

const TOOLS = [
  define({
    name: 'search_messages',
    description: 'Full-text search of the permitted message history of the current group.',
    schema: z.strictObject({ query: z.string().min(1).max(200), limit: z.number().int().min(1).max(50).optional() }),
    access: 'read',
    timeoutMs: 10_000,
    run: ({ query, limit }, { groupId }, s) =>
      lines(s.gate.messages(groupId, { search: query, limit: limit ?? 20 }).map(messageJson), 'No matching messages.'),
  }),
  define({
    name: 'get_recent_messages',
    description: 'The most recent permitted messages of the current group, optionally limited to the last N hours.',
    schema: z.strictObject({ limit: z.number().int().min(1).max(200).optional(), sinceHours: z.number().positive().max(8760).optional() }),
    access: 'read',
    timeoutMs: 10_000,
    run: ({ limit, sinceHours }, { groupId }, s) =>
      lines(s.gate.messages(groupId, { limit: limit ?? 50, since: hoursAgo(sinceHours) }).map(messageJson), 'No messages.'),
  }),
  define({
    name: 'get_group_context',
    description: 'Name, description, participants and stored notes about people and topics for the current group.',
    schema: z.strictObject({}),
    access: 'read',
    timeoutMs: 10_000,
    run: (_input, { groupId }, s) => {
      const policy = s.gate.requireAi(groupId);
      const group = s.groups.get(groupId);
      const members = s.groups
        .participants(groupId)
        .filter((p) => s.gate.senderAllowed(policy, { senderId: p.id, senderAlt: p.altId, fromMe: false }))
        .slice(0, 100)
        .map((p) => p.name ?? `+${p.id.split('@')[0]}`);
      return safeJson({
        name: group?.name,
        description: group?.description,
        participants: members,
        notes: s.memory.records(groupId, ['person', 'topic', 'fact'], 40).map((r) => r.content),
      });
    },
  }),
  define({
    name: 'summarize_conversation',
    description: 'Produce a compact summary of the permitted conversation, optionally only the last N hours.',
    schema: z.strictObject({ sinceHours: z.number().positive().max(8760).optional() }),
    access: 'read',
    timeoutMs: 120_000,
    run: ({ sinceHours }, { groupId }, s, signal) => s.summarize(groupId, hoursAgo(sinceHours), signal),
  }),
  define({
    name: 'search_memory',
    description: 'Search stored notes, facts, summaries, tasks and decisions of the current group.',
    schema: z.strictObject({ query: z.string().min(1).max(200) }),
    access: 'read',
    timeoutMs: 10_000,
    run: ({ query }, { groupId }, s) => lines(s.memory.search(groupId, query).map((r) => safeJson(r)), 'Nothing found in memory.'),
  }),
  define({
    name: 'get_tasks',
    description: 'Tasks previously extracted for the current group.',
    schema: z.strictObject({ status: z.enum(['open', 'done']).optional() }),
    access: 'read',
    timeoutMs: 10_000,
    run: ({ status }, { groupId }, s) =>
      lines(s.memory.tasks(groupId, status, 100).map((t) => safeJson({ title: t.title, owner: t.owner, due: t.due, status: t.status })), 'No tasks recorded.'),
  }),
  define({
    name: 'get_decisions',
    description: 'Decisions previously extracted for the current group.',
    schema: z.strictObject({}),
    access: 'read',
    timeoutMs: 10_000,
    run: (_input, { groupId }, s) =>
      lines(s.memory.decisions(groupId, 100).map((d) => safeJson({ decision: d.decision, context: d.context, on: d.decidedOn })), 'No decisions recorded.'),
  }),
  define({
    name: 'create_note',
    description: 'Save a short note about the current group. Use only when the user asks you to remember something.',
    schema: z.strictObject({ content: z.string().min(1).max(500) }),
    access: 'note',
    timeoutMs: 10_000,
    run: ({ content }, run, s) => {
      if (run.notesCreated >= MAX_NOTES_PER_RUN) throw new UserError('Note limit for this request reached.');
      s.memory.addRecord(run.groupId, 'note', content, 'claude');
      run.notesCreated += 1;
      return s.gate.policy(run.groupId).persistentMemory ? 'Note saved.' : 'Note kept for this session only (persistent memory is off).';
    },
  }),
  define({
    name: 'propose_message',
    description:
      'Reply in the current group. Depending on the user\'s settings the message either waits for their approval or is sent straight away; the result says which.',
    schema: z.strictObject({ message: z.string().min(1).max(4000) }),
    access: 'send',
    timeoutMs: 10_000,
    run: ({ message }, run, s) => {
      if (run.proposals.length >= MAX_PROPOSALS_PER_RUN) throw new UserError('Proposal limit for this request reached.');
      const approval = s.approvals.propose(run.groupId, message, 'claude');
      if (!run.proposals.includes(approval.id)) run.proposals.push(approval.id);
      return approval.status === 'pending'
        ? `Queued as approval ${approval.id}. It is NOT sent; the user must approve it.`
        : `Accepted for unattended sending (${approval.id}). Do not send it again; check get_approval_status if needed.`;
    },
  }),
];

export const TOOL_NAMES = TOOLS.map((t) => t.name);

/** Tool descriptions for other front ends (MCP). Execution still goes through ToolRegistry. */
export function toolCatalog() {
  return TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: inputSchema(t.schema) }));
}

/** Zod emits bounds the API does not need; validation happens locally either way. */
function inputSchema(schema: z.ZodType): Anthropic.Beta.Messages.BetaTool.InputSchema {
  const json = z.toJSONSchema(schema) as Record<string, unknown>;
  delete json.$schema;
  return json as unknown as Anthropic.Beta.Messages.BetaTool.InputSchema;
}

export class ToolRegistry {
  constructor(private readonly services: ToolServices) {}

  /** Only tools the group's current policy permits are offered to the model. */
  definitions(groupId: string): Anthropic.Beta.Messages.BetaTool[] {
    const policy = this.services.gate.requireAi(groupId);
    return TOOLS.filter((t) => t.access !== 'send' || policy.allowSending).map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: inputSchema(t.schema),
    }));
  }

  /** Validates, authorizes, executes and audits one call. Failures are returned, never thrown. */
  async execute(name: string, rawInput: unknown, run: ToolRun): Promise<{ content: string; isError: boolean }> {
    const { audit, gate } = this.services;
    const record = (outcome: 'ok' | 'denied' | 'error', detail: Record<string, unknown> = {}) =>
      audit.record({ actor: 'claude', action: `tool.${name.slice(0, 40)}`, groupId: run.groupId, outcome, detail });

    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) {
      record('denied', { reason: 'unknown tool' });
      return { content: 'There is no such tool.', isError: true };
    }
    const parsed = tool.schema.safeParse(rawInput);
    if (!parsed.success) {
      record('error', { reason: 'invalid input' });
      return { content: `Invalid input: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`.slice(0, 500), isError: true };
    }
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      // Checked on every call: permissions may change while a run is in progress.
      gate.requireAi(run.groupId);
      if (tool.access === 'send') gate.requireSend(run.groupId);
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new UserError('Tool timed out.'));
        }, tool.timeoutMs);
      });
      const output = await Promise.race([Promise.resolve(tool.run(parsed.data, run, this.services, controller.signal)), timeout]);
      record('ok', { outputChars: output.length });
      return { content: untrusted('tool_data', truncate(output, MAX_OUTPUT_CHARS)), isError: false };
    } catch (err) {
      const denied = err instanceof PermissionError;
      const message = err instanceof UserError ? err.message : 'The tool failed.';
      record(denied ? 'denied' : 'error', { reason: message });
      return { content: message, isError: true };
    } finally {
      clearTimeout(timer);
    }
  }
}
