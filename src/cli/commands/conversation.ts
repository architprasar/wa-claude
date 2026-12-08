import { startOfToday } from '../../ai/intelligence.js';
import { formatTime } from '../../ai/render.js';
import { PermissionError, UserError } from '../../errors.js';
import type { Group } from '../../groups/groups.js';
import type { VisibleMessage } from '../../permissions/access.js';
import type { App } from '../../runtime/app.js';
import { ServiceLock } from '../../runtime/lock.js';
import { ConnectionService } from '../../runtime/service.js';
import { clean, cleanLine } from '../../security/sanitize.js';
import { block, c, err, name, ok, out, warn } from '../ui.js';
import { muteConsole, stateLabel } from './connection.js';
import { renderQr } from '../qr.js';

export function formatMessage(m: VisibleMessage): string {
  const head = `${c.dim(formatTime(m.timestamp))} ${c.cyan(m.sender)}`;
  const quote = !m.replyTo ? '' : m.replyTo === 'unavailable' ? c.dim('↪ (reply) ') : c.dim(`↪ ${m.replyTo.sender}: ${cleanLine(m.replyTo.text, 40)} | `);
  const media = m.type === 'text' ? '' : c.yellow(`[${m.type}${m.media?.fileName ? ` ${cleanLine(m.media.fileName, 60)}` : ''}] `);
  const text = clean(m.text).split('\n').join('\n    ');
  const tail = `${m.edited ? c.dim(' (edited)') : ''}${m.reactions.length ? ` ${m.reactions.join('')}` : ''}`;
  return `${head}  ${quote}${media}${text}${tail}`;
}

/** The named group, or every group Claude/the user may currently read. */
function targets(app: App, ref: string | undefined, mode: 'read' | 'ai'): Group[] {
  const allowed = (g: Group) => {
    try {
      if (mode === 'ai') app.gate.requireAi(g.id);
      else app.gate.requireRead(g.id);
      return true;
    } catch (e) {
      if (e instanceof PermissionError) return false;
      throw e;
    }
  };
  if (ref) {
    const g = app.groups.resolve(ref);
    if (mode === 'ai') app.gate.requireAi(g.id);
    else app.gate.requireRead(g.id);
    return [g];
  }
  const groups = app.groups.list().filter(allowed);
  if (!groups.length) throw new UserError('No authorized groups. Use "wa groups allow <group>".');
  return groups;
}

/** Runs each group in its own isolated request; results are never mixed. */
async function perGroup(app: App, groups: Group[], fn: (g: Group) => Promise<void>): Promise<void> {
  for (const g of groups) {
    if (groups.length > 1) out(`\n${c.bold(`━━ ${name(g.name)} ━━`)}`);
    try {
      await fn(g);
    } catch (e) {
      if (groups.length === 1 || !(e instanceof UserError)) throw e;
      err(c.red(e.message));
      process.exitCode = 1;
    }
  }
}

const thinking = () => {
  if (process.stderr.isTTY) process.stderr.write(c.dim('Asking Claude…\r'));
};

export async function ask(app: App, question: string, options: { group?: string; today?: boolean; media?: boolean }): Promise<void> {
  if (!question.trim()) throw new UserError('Ask a question, e.g. wa ask "What did I miss today?"');
  const since = options.today || /\btoday\b/i.test(question) ? startOfToday() : undefined;
  await perGroup(app, targets(app, options.group, 'ai'), async (g) => {
    if (!app.gate.messages(g.id, { since, limit: 1 }).length) {
      out(c.dim(since ? 'No messages today.' : 'No messages stored yet.'));
      return;
    }
    if (options.media && !app.permissions.get(g.id).readMedia) warn('Media is disabled for this group; attachments are not included.');
    thinking();
    const result = await app.intelligence.ask(g.id, question, {
      since,
      media: options.media && app.permissions.get(g.id).readMedia ? app.fetchMedia : undefined,
    });
    block(result.answer);
    for (const id of result.proposals) {
      const pending = app.approvals.get(id).status === 'pending';
      out(`\n${c.yellow(pending ? 'Message proposed, not sent.' : 'Message queued to send without approval.')} See "wa approvals inspect ${id}".`);
    }
  });
}

export async function summarize(app: App, ref: string | undefined, options: { today?: boolean; regenerate?: boolean }): Promise<void> {
  await perGroup(app, targets(app, ref, 'ai'), async (g) => {
    thinking();
    block(await app.intelligence.summarize(g.id, options));
  });
}

export async function extract(app: App, ref: string): Promise<void> {
  const g = targets(app, ref, 'ai')[0]!;
  thinking();
  const data = await app.intelligence.extract(g.id);
  const section = (title: string, items: string[]) => {
    if (!items.length) return;
    out(c.bold(title));
    for (const item of items) out(`  - ${cleanLine(item, 300)}`);
  };
  section('Decisions', data.decisions.map((d) => d.decision + (d.date ? ` (${d.date})` : '')));
  section('Tasks', data.tasks.map((t) => `${t.title}${t.owner ? ` — ${t.owner}` : ''}${t.due ? ` (due ${t.due})` : ''} [${t.status}]`));
  section('Events', data.events);
  section('Follow-ups', data.followups);
  section('Facts', data.facts);
  section('People', data.people);
  section('Topics', data.topics);
  ok(app.permissions.get(g.id).persistentMemory ? 'Saved to group memory.' : 'Not saved to disk: this group uses session-only memory.');
}

export async function timeline(app: App, ref: string, options: { raw?: boolean; today?: boolean }): Promise<void> {
  const since = options.today ? startOfToday() : undefined;
  const g = targets(app, ref, options.raw ? 'read' : 'ai')[0]!;
  if (options.raw) {
    for (const m of app.gate.messages(g.id, { since })) out(formatMessage(m));
    return;
  }
  thinking();
  block(await app.intelligence.timeline(g.id, { since }));
}

export async function search(app: App, query: string, options: { group?: string; limit?: string }): Promise<void> {
  const limit = Math.min(Number(options.limit) || 20, 200);
  let found = 0;
  for (const g of targets(app, options.group, 'read')) {
    const hits = app.gate.messages(g.id, { search: query, limit });
    if (!hits.length) continue;
    found += hits.length;
    out(c.bold(name(g.name)));
    for (const m of hits) out(`  ${formatMessage(m)}`);
  }
  app.audit.record({ actor: 'user', action: 'search', detail: { results: found } });
  if (!found) out('No matches in the permitted history.');
}

/** Shows exactly what would be sent to Claude for a request. */
export function showContext(app: App, ref: string, question: string | undefined): void {
  const g = app.groups.resolve(ref);
  const ctx = app.context.assemble({ groupId: g.id, question });
  block(ctx.text);
  out(c.dim(`\n${ctx.messages.length} messages, ${ctx.text.length} characters.`));
}

export async function watch(app: App, ref: string): Promise<void> {
  const g = targets(app, ref, 'read')[0]!;
  let last = 0;
  const show = (messages: VisibleMessage[]) => {
    for (const m of [...messages].sort((a, b) => a.seq - b.seq)) {
      out(formatMessage(m));
      last = Math.max(last, m.seq);
    }
  };
  out(c.bold(`Watching ${name(g.name)}`) + c.dim('  (Ctrl+C to stop)'));
  show(app.gate.messages(g.id, { limit: 20 }));

  let service: ConnectionService | undefined;
  if (!new ServiceLock(app.config.dataDir).holder()) {
    muteConsole();
    service = new ConnectionService(app, {
      onState: (s) => out(stateLabel(s.state)),
      onQr: (qr) => void renderQr(qr).then(out),
    });
    await service.start();
  }
  await new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      try {
        show(app.gate.messages(g.id, { afterSeq: last }));
      } catch (e) {
        warn((e as Error).message);
        finish();
      }
    }, 1000);
    const finish = () => {
      clearInterval(timer);
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
      resolve();
    };
    process.on('SIGINT', finish);
    process.on('SIGTERM', finish);
  });
  await service?.stop();
}
