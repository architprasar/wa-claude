import { formatTime } from '../../ai/render.js';
import { UserError } from '../../errors.js';
import type { MemoryCategory } from '../../memory/memory.js';
import type { App } from '../../runtime/app.js';
import { cleanLine } from '../../security/sanitize.js';
import { block, c, confirm, name, ok, out, warn } from '../ui.js';

export function showMemory(app: App, ref: string): void {
  const g = app.groups.resolve(ref);
  const persistent = app.permissions.get(g.id).persistentMemory;
  out(`${c.bold(name(g.name))}  ${c.dim(persistent ? 'persistent memory' : 'session-only memory (nothing is kept between runs)')}`);
  const id = (category: string, n: number) => c.dim(`${category}:${n}`);
  let count = 0;
  const section = (title: string, lines: string[]) => {
    if (!lines.length) return;
    count += lines.length;
    out(`\n${c.bold(title)}`);
    for (const line of lines) out(`  ${line}`);
  };
  for (const s of app.memory.summaries(g.id)) {
    count++;
    out(`\n${c.bold(s.kind === 'daily' ? 'Daily summary' : 'Rolling summary')} ${id('summary', s.id)} ${c.dim(`to ${formatTime(s.toTs)}, ${s.messageCount} messages`)}`);
    block(s.content, '  ');
  }
  section('Decisions', app.memory.decisions(g.id).map((d) => `${id('decision', d.id)} ${cleanLine(d.decision, 300)}`));
  section('Tasks', app.memory.tasks(g.id).map((t) => `${id('task', t.id)} [${t.status}] ${cleanLine(t.title, 300)}${t.owner ? ` — ${cleanLine(t.owner)}` : ''}${t.due ? ` (due ${cleanLine(t.due)})` : ''}`));
  const records = app.memory.records(g.id);
  for (const kind of ['note', 'fact', 'event', 'followup', 'person', 'topic'] as const) {
    section(
      { note: 'Notes', fact: 'Facts', event: 'Events', followup: 'Follow-ups', person: 'People', topic: 'Topics' }[kind],
      records.filter((r) => r.kind === kind).map((r) => `${id('record', r.id)} ${cleanLine(r.content, 300)}${r.source === 'claude' ? c.dim(' (claude)') : ''}`),
    );
  }
  if (!count) out('\nNothing remembered yet. Try "wa summarize" or "wa extract".');
}

export function searchMemory(app: App, query: string, options: { group?: string }): void {
  const groups = options.group ? [app.groups.resolve(options.group)] : app.groups.list().filter((g) => app.permissions.get(g.id).enabled);
  let found = 0;
  for (const g of groups) {
    const hits = app.memory.search(g.id, query);
    if (!hits.length) continue;
    found += hits.length;
    out(c.bold(name(g.name)));
    for (const h of hits) out(`  ${c.dim(`${h.category}:${h.id}`)} ${cleanLine(h.text, 300)}`);
  }
  if (!found) out('Nothing found in memory.');
}

export function addNote(app: App, ref: string, note: string): void {
  const g = app.groups.resolve(ref);
  const p = app.permissions.get(g.id);
  if (!p.enabled) throw new UserError('Notes can only be added to allowed groups.');
  if (!p.persistentMemory) throw new UserError('This group uses session-only memory, so a note would be lost immediately. Use --memory persistent, or add it in the dashboard.');
  app.memory.addRecord(g.id, 'note', note, 'user');
  app.audit.record({ actor: 'user', action: 'memory.add', groupId: g.id });
  ok('Note saved.');
}

export function deleteMemory(app: App, ref: string, item: string): void {
  const g = app.groups.resolve(ref);
  const match = /^(record|summary|task|decision):(\d+)$/.exec(item);
  if (!match) throw new UserError('Specify an item as shown by "wa memory show", e.g. record:12 or task:3.');
  if (!app.memory.delete(g.id, match[1] as MemoryCategory, Number(match[2]))) throw new UserError('No such item in this group.');
  app.audit.record({ actor: 'user', action: 'memory.delete', groupId: g.id, detail: { item } });
  ok('Deleted.');
}

export async function clearMemory(app: App, ref: string, options: { yes?: boolean; messages?: boolean }): Promise<void> {
  const g = app.groups.resolve(ref);
  await confirm(`Delete all memory${options.messages ? ' and stored messages' : ''} of "${name(g.name)}"?`, options.yes);
  const memory = app.memory.clear(g.id);
  const messages = options.messages ? app.retention.purgeMessages(g.id) : 0;
  app.audit.record({ actor: 'user', action: 'memory.clear', groupId: g.id, detail: { memory, messages } });
  ok(`Deleted ${memory} memory items${options.messages ? ` and ${messages} messages` : ''}.`);
  if (!options.messages) warn('Stored messages were kept. Add --messages to delete them too.');
}
