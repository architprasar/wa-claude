import { formatTime } from '../../ai/render.js';
import type { Approval } from '../../approvals/service.js';
import { UserError } from '../../errors.js';
import type { App } from '../../runtime/app.js';
import { ServiceLock } from '../../runtime/lock.js';
import { block, c, confirm, name, ok, out, table, warn } from '../ui.js';
import { withTemporaryConnection } from './connection.js';

const color = (status: Approval['status']) =>
  status === 'pending' ? c.yellow(status) : status === 'sent' ? c.green(status) : c.dim(status);

export function listApprovals(app: App, options: { all?: boolean }): void {
  const rows = app.approvals.list(options.all ? undefined : 'pending');
  if (!rows.length) {
    out(options.all ? 'No approvals yet.' : 'No pending approvals.');
    return;
  }
  table(
    ['Id', 'Status', 'Group', 'Expires', 'Message'],
    rows.map((a) => [a.id, color(a.status), name(app.groups.name(a.groupId)), formatTime(a.expiresAt), name(a.message)]),
  );
}

function show(app: App, a: Approval): void {
  out(`${c.bold('Approval')}     ${a.id}  ${color(a.status)}`);
  out(`${c.bold('Destination')}  ${name(app.groups.name(a.groupId))}  ${c.dim(a.groupId)}`);
  out(`${c.bold('Proposed')}     by ${a.proposedBy}, ${formatTime(a.createdAt)}; expires ${formatTime(a.expiresAt)}`);
  if (a.reason) out(`${c.bold('Reason')}       ${a.reason}`);
  out(`${c.bold('Message')} ${c.dim(`(exact text, ${a.message.length} characters)`)}`);
  out(c.dim('┌──'));
  block(a.message, `${c.dim('│')} `);
  out(c.dim('└──'));
}

export function inspectApproval(app: App, id: string): void {
  show(app, app.approvals.get(id));
}

export async function approve(app: App, id: string): Promise<void> {
  const row = app.approvals.get(id);
  show(app, row);
  // Deliberately no --yes: an agent with shell access must not be able to script approvals.
  if (!process.stdin.isTTY) throw new UserError('Approving requires you, at an interactive terminal (or use the "wa" dashboard).');
  if (row.status === 'pending') await confirm('Send exactly this message to this group?', false);
  app.approvals.approve(row.id);

  if (new ServiceLock(app.config.dataDir).holder()) {
    // The running service owns the socket; wait for it to send.
    for (let i = 0; i < 40 && ['approved', 'sending'].includes(app.approvals.get(row.id).status); i++) {
      await new Promise((r) => setTimeout(r, 250));
    }
  } else {
    out('Connecting to send…');
    try {
      await withTemporaryConnection(app, (service) => service.flushOutbox());
    } catch (e) {
      warn((e as Error).message);
    }
  }
  const result = app.approvals.get(row.id);
  if (result.status === 'sent') ok('Sent.');
  else if (result.status === 'approved') warn(`Approved but not sent yet. It will be sent when connected, until ${formatTime(result.expiresAt)}.`);
  else {
    warn(`Not sent: ${result.status}${result.reason ? ` — ${result.reason}` : ''}`);
    process.exitCode = 1;
  }
}

export function reject(app: App, id: string): void {
  app.approvals.reject(id);
  ok('Rejected.');
}

export function propose(app: App, ref: string, message: string): void {
  const g = app.groups.resolve(ref);
  const a = app.approvals.propose(g.id, message, 'user');
  if (a.status === 'pending') ok(`Queued as ${a.id}. Send it with "wa approvals approve ${a.id}".`);
  else ok(`${a.id} will be sent by the running connection (this group needs no approval).`);
}
