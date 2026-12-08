import { UserError } from '../../errors.js';
import type { Group } from '../../groups/groups.js';
import type { Policy, PolicyPatch } from '../../permissions/policy.js';
import type { PolicyChange } from '../../permissions/service.js';
import type { App } from '../../runtime/app.js';
import { serviceStatus } from '../../runtime/service.js';
import { ago, c, confirm, flag, name, ok, out, table, warn } from '../ui.js';

export function groupState(p: Policy): string {
  if (!p.enabled) return c.dim('denied');
  return p.paused ? c.yellow('paused') : c.green('allowed');
}

export function listGroups(app: App, options: { enabled?: boolean }): void {
  let rows = app.groups.list().map((g) => ({ g, p: app.permissions.get(g.id) }));
  if (options.enabled) rows = rows.filter((r) => r.p.enabled);
  if (!rows.length) {
    const connected = serviceStatus(app).state === 'open';
    const empty = connected
      ? 'Connected, but WhatsApp has reported no groups for this number yet. A group appears when a message arrives in it.'
      : 'No groups known yet. Run "wa connect" to discover them.';
    out(options.enabled ? 'No groups are authorized.' : empty);
    return;
  }
  rows.sort((a, b) => Number(b.p.enabled) - Number(a.p.enabled));
  table(
    ['Name', 'Access', 'Send', 'Members', 'Id'],
    rows.map(({ g, p }) => [name(g.name), groupState(p), p.enabled && p.allowSending ? (p.requireApproval ? 'approval' : c.red('allow')) : c.dim('off'), String(g.participantCount), c.dim(g.id)]),
  );
}

export function policyRows(p: Policy, defaultRetention: number): [string, string][] {
  const list = (ids: string[], empty: string) => (ids.length ? ids.join(', ') : c.dim(empty));
  return [
    ['Access', groupState(p)],
    ['Read messages', flag(p.readMessages)],
    ['Claude may see', flag(p.allowClaudeResponses)],
    ['Historical access', flag(p.historicalAccess) + (p.enabled && !p.historicalAccess ? c.dim(' (only messages since authorization)') : '')],
    ['History limit', `${p.historyLimit} messages`],
    ['Allowed participants', list(p.allowedParticipants, 'everyone')],
    ['Blocked participants', list(p.blockedParticipants, 'none')],
    ['Media', flag(p.readMedia)],
    ['Links', flag(p.allowLinks)],
    ['Sending', !p.allowSending ? c.dim('off') : p.requireApproval ? c.yellow('with approval') : c.red('allowed without approval')],
    ['Memory', p.persistentMemory ? 'persistent' : 'session only'],
    ['Message retention', `${p.retentionDays ?? defaultRetention} days`],
    ['Memory retention', p.memoryRetentionDays ? `${p.memoryRetentionDays} days` : 'until cleared'],
    ['Policy version', String(p.version)],
  ];
}

function printPolicy(app: App, g: Group): void {
  out(`${c.bold(name(g.name))}  ${c.dim(g.id)}`);
  const rows = policyRows(app.permissions.get(g.id), app.config.retentionDays);
  const width = Math.max(...rows.map(([k]) => k.length));
  for (const [k, v] of rows) out(`  ${k.padEnd(width)}  ${v}`);
}

export function showPermissions(app: App, ref: string): void {
  printPolicy(app, app.groups.resolve(ref));
}

export function inspectGroup(app: App, ref: string): void {
  const g = app.groups.resolve(ref);
  printPolicy(app, g);
  const p = app.permissions.get(g.id);
  if (g.description) out(`\n${c.bold('Description')} ${name(g.description)}`);
  const stats = app.db.$client
    .prepare('SELECT COUNT(*) AS n, MAX(timestamp) AS last FROM messages WHERE group_id = ?')
    .get(g.id) as { n: number; last: number | null };
  out(`\nStored messages: ${stats.n}${stats.last ? ` (latest ${ago(stats.last)})` : ''}`);
  const members = app.groups.participants(g.id);
  if (!members.length) return;
  out(`\n${c.bold('Participants')}`);
  table(
    ['Name', 'Id', 'Admin', p.enabled ? 'Visible' : ''],
    members.map((m) => [
      name(m.name ?? '—'),
      m.id,
      m.isAdmin ? 'yes' : '',
      p.enabled ? flag(app.gate.senderAllowed(p, { senderId: m.id, senderAlt: m.altId, fromMe: false })) : '',
    ]),
  );
}

function reportChange(change: PolicyChange): void {
  if (change.invalidatedApprovals) warn(`${change.invalidatedApprovals} pending approval(s) were invalidated.`);
  if (change.purgedDerivedMemory) warn('Access was narrowed, so summaries, extracted facts, tasks and decisions were deleted. Your notes were kept.');
}

export async function allowGroup(app: App, ref: string, options: { yes?: boolean }): Promise<void> {
  const g = app.groups.resolve(ref);
  await confirm(
    `Allow "${name(g.name)}" (${g.id})? New messages will be stored locally and may be sent to Claude when you ask about this group.`,
    options.yes,
  );
  const change = app.permissions.allow(g.id);
  reportChange(change);
  const sending = !change.policy.allowSending ? 'read-only' : change.policy.requireApproval ? 'sending needs your approval' : 'sends without approval';
  ok(`${name(g.name)} is now allowed (${sending}). Review with "wa permissions show".`);
}

export async function denyGroup(app: App, ref: string, options: { purge?: boolean; yes?: boolean }): Promise<void> {
  const g = app.groups.resolve(ref);
  if (options.purge) await confirm(`Delete all stored messages and memory of "${name(g.name)}"?`, options.yes);
  reportChange(app.permissions.deny(g.id));
  ok(`${name(g.name)} is denied.`);
  if (options.purge) {
    const messages = app.retention.purgeMessages(g.id);
    const memory = app.memory.clear(g.id);
    app.audit.record({ actor: 'user', action: 'group.purge', groupId: g.id, detail: { messages, memory } });
    ok(`Deleted ${messages} messages and ${memory} memory items.`);
  }
}

export function setPaused(app: App, ref: string, paused: boolean): void {
  const g = app.groups.resolve(ref);
  if (!app.permissions.get(g.id).enabled) throw new UserError(`${name(g.name)} is not allowed.`);
  reportChange(app.permissions.setPaused(g.id, paused));
  ok(paused ? `${name(g.name)} paused: nothing new is stored and Claude cannot read it.` : `${name(g.name)} resumed.`);
}

export interface SetOptions {
  history?: string;
  historical?: string;
  read?: string;
  claude?: string;
  media?: string;
  links?: string;
  send?: string;
  memory?: string;
  retention?: string;
  memoryRetention?: string;
  allow?: string[];
  unallow?: string[];
  clearAllow?: boolean;
  block?: string[];
  unblock?: string[];
  clearBlock?: boolean;
  yes?: boolean;
}

function bool(value: string, option: string): boolean {
  if (/^(true|on|yes)$/i.test(value)) return true;
  if (/^(false|off|no)$/i.test(value)) return false;
  throw new UserError(`${option} expects true or false.`);
}

function integer(value: string, option: string): number {
  if (!/^\d+$/.test(value)) throw new UserError(`${option} expects a whole number.`);
  return Number(value);
}

export function buildPatch(current: Policy, o: SetOptions, normalize: (s: string) => string): PolicyPatch {
  const patch: PolicyPatch = {};
  if (o.history !== undefined) patch.historyLimit = integer(o.history, '--history');
  if (o.historical !== undefined) patch.historicalAccess = bool(o.historical, '--historical');
  if (o.read !== undefined) patch.readMessages = bool(o.read, '--read');
  if (o.claude !== undefined) patch.allowClaudeResponses = bool(o.claude, '--claude');
  if (o.media !== undefined) patch.readMedia = bool(o.media, '--media');
  if (o.links !== undefined) patch.allowLinks = bool(o.links, '--links');
  if (o.send !== undefined) {
    if (!['off', 'approval', 'allow'].includes(o.send)) throw new UserError('--send expects "off", "approval" or "allow".');
    patch.allowSending = o.send !== 'off';
    patch.requireApproval = o.send !== 'allow';
  }
  if (o.memory !== undefined) {
    if (o.memory !== 'persistent' && o.memory !== 'session') throw new UserError('--memory expects "persistent" or "session".');
    patch.persistentMemory = o.memory === 'persistent';
  }
  if (o.retention !== undefined) patch.retentionDays = o.retention === 'default' ? null : integer(o.retention, '--retention');
  if (o.memoryRetention !== undefined) patch.memoryRetentionDays = o.memoryRetention === 'off' ? null : integer(o.memoryRetention, '--memory-retention');

  const edit = (list: string[], add?: string[], remove?: string[], clear?: boolean): string[] | undefined => {
    if (!add?.length && !remove?.length && !clear) return undefined;
    const removed = new Set((remove ?? []).map(normalize));
    const base = clear ? [] : list.filter((x) => !removed.has(x));
    return [...new Set([...base, ...(add ?? []).map(normalize)])];
  };
  const allowed = edit(current.allowedParticipants, o.allow, o.unallow, o.clearAllow);
  const blocked = edit(current.blockedParticipants, o.block, o.unblock, o.clearBlock);
  if (allowed) patch.allowedParticipants = allowed;
  if (blocked) patch.blockedParticipants = blocked;
  return patch;
}
