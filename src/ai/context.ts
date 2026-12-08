import type { MemoryService } from '../memory/memory.js';
import type { AccessGate, VisibleMessage } from '../permissions/access.js';
import { formatTime, messageJson, safeJson, untrusted } from './render.js';

export interface ContextRequest {
  groupId: string;
  /** Used to pull older relevant messages in addition to the recent window. */
  question?: string;
  since?: number;
  /** Only messages stored after this one (for incremental summaries). */
  afterSeq?: number;
  maxMessages?: number;
  charBudget?: number;
  includeMemory?: boolean;
}

export interface AssembledContext {
  text: string;
  messages: VisibleMessage[];
  policyVersion: number;
}

const DEFAULT_CHAR_BUDGET = 60_000;
const SEARCH_HITS = 20;

/**
 * Deterministic, model-independent context assembly. Everything here passes
 * through the access gate; `wa context` prints exactly this output.
 */
export class ContextAssembler {
  constructor(
    private readonly gate: AccessGate,
    private readonly memory: MemoryService,
    private readonly maxContextMessages: number,
  ) {}

  assemble(req: ContextRequest): AssembledContext {
    const policy = this.gate.requireAi(req.groupId);
    const max = Math.min(req.maxMessages ?? this.maxContextMessages, this.maxContextMessages);
    const budget = req.charBudget ?? DEFAULT_CHAR_BUDGET;
    const sections: string[] = [];
    let used = 0;

    if (req.includeMemory !== false) {
      const summary = this.memory.rollingSummary(req.groupId, policy.version);
      if (summary) {
        const body = safeJson({ coversUpTo: formatTime(summary.toTs), summary: summary.content });
        sections.push(untrusted('rolling_summary', body));
      }
      const records = this.memory.records(req.groupId, undefined, 30).map((r) => safeJson({ kind: r.kind, note: r.content }));
      const openTasks = this.memory.tasks(req.groupId, 'open', 20).map((t) => safeJson({ kind: 'open task', note: t.title, owner: t.owner, due: t.due }));
      const decided = this.memory.decisions(req.groupId, 20).map((d) => safeJson({ kind: 'decision', note: d.decision, on: d.decidedOn }));
      const memory = [...records, ...openTasks, ...decided];
      if (memory.length) sections.push(untrusted('group_memory', fit(memory, budget / 4).join('\n')));
      used = sections.join('').length;
    }

    const recent = this.gate.messages(req.groupId, { since: req.since, afterSeq: req.afterSeq, limit: max });
    const hits = req.question
      ? this.gate.messages(req.groupId, { search: req.question, since: req.since, limit: Math.min(SEARCH_HITS, max) })
      : [];

    // Newest messages first claim the budget; search hits fill any older gaps.
    const chosen = new Map<number, VisibleMessage>();
    const take = (m: VisibleMessage) => {
      if (chosen.has(m.seq) || chosen.size >= max) return;
      const size = messageJson(m).length + 1;
      if (used + size > budget) return;
      used += size;
      chosen.set(m.seq, m);
    };
    for (const m of hits.slice(-Math.ceil(max / 4)).reverse()) take(m);
    for (const m of [...recent].reverse()) take(m);

    const messages = [...chosen.values()].sort((a, b) => a.timestamp - b.timestamp || a.seq - b.seq);
    sections.push(untrusted('chat_messages', messages.length ? messages.map(messageJson).join('\n') : '(no messages in the permitted window)'));
    return { text: sections.join('\n\n'), messages, policyVersion: policy.version };
  }
}

function fit(lines: string[], budget: number): string[] {
  let used = 0;
  return lines.filter((l) => (used += l.length + 1) <= budget);
}
