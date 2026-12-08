import { randomBytes } from 'node:crypto';
import { and, count, desc, eq, gt, inArray, lte } from 'drizzle-orm';
import type { AuditLog } from '../audit/audit.js';
import type { Db } from '../db/index.js';
import { approvals, auditLogs } from '../db/schema.js';
import { PermissionError, UserError } from '../errors.js';
import type { AccessGate } from '../permissions/access.js';
import { sha256 } from '../security/crypto.js';
import { clean } from '../security/sanitize.js';

export type Approval = typeof approvals.$inferSelect;
export const MAX_OUTGOING_CHARS = 4000;
const MAX_PENDING_PER_GROUP = 10;

export type SendFn = (groupId: string, text: string) => Promise<string>;

export class ApprovalService {
  constructor(
    private readonly db: Db,
    private readonly gate: AccessGate,
    private readonly audit: AuditLog,
    private readonly ttlMinutes: number,
    private readonly autoPerHour: number,
  ) {}

  /**
   * Queues a message. It waits for the user to approve this exact text, unless
   * the user set the group to unattended sending and the hourly cap allows it.
   */
  propose(groupId: string, text: string, proposedBy: 'claude' | 'user'): Approval {
    try {
      const policy = this.gate.requireSend(groupId);
      if (proposedBy === 'claude') this.gate.requireAi(groupId);
      // Strip invisible characters now so that what the user reviews is what gets sent.
      const message = clean(text).trim();
      if (!message) throw new UserError('The message is empty.');
      if (message.length > MAX_OUTGOING_CHARS) throw new UserError(`The message exceeds ${MAX_OUTGOING_CHARS} characters.`);
      this.expire();
      const pending = this.list('pending').filter((a) => a.groupId === groupId);
      const same = pending.find((a) => a.message === message);
      if (same) return same;
      // A retried or looping model must not post the same unattended reply twice.
      const repeat = !policy.requireApproval && this.recentDuplicate(groupId, message);
      if (repeat) return repeat;
      if (pending.length >= MAX_PENDING_PER_GROUP) throw new UserError('Too many pending approvals for this group.');
      const now = Date.now();
      const row: Approval = {
        id: randomBytes(4).toString('hex'),
        groupId,
        message,
        messageHash: sha256(message),
        policyVersion: policy.version,
        status: 'pending',
        reason: null,
        proposedBy,
        createdAt: now,
        expiresAt: now + this.ttlMinutes * 60_000,
        resolvedAt: null,
        sentMessageId: null,
      };
      this.db.insert(approvals).values(row).run();
      this.audit.record({ actor: proposedBy, action: 'approval.propose', groupId, detail: { approvalId: row.id, length: message.length } });
      if (policy.requireApproval || this.autoSentLastHour(groupId) >= this.autoPerHour) return row;
      this.transition(row.id, 'pending', { status: 'approved' });
      this.audit.record({ actor: 'system', action: 'approval.auto', groupId, detail: { approvalId: row.id } });
      return { ...row, status: 'approved' };
    } catch (err) {
      this.audit.record({ actor: proposedBy, action: 'approval.propose', groupId, outcome: 'denied', detail: { reason: (err as Error).message } });
      throw err;
    }
  }

  private recentDuplicate(groupId: string, message: string): Approval | undefined {
    return this.db
      .select()
      .from(approvals)
      .where(
        and(
          eq(approvals.groupId, groupId),
          eq(approvals.messageHash, sha256(message)),
          inArray(approvals.status, ['approved', 'sending', 'sent']),
          gt(approvals.createdAt, Date.now() - 5 * 60_000),
        ),
      )
      .get();
  }

  private autoSentLastHour(groupId: string): number {
    return this.db
      .select({ n: count() })
      .from(auditLogs)
      .where(and(eq(auditLogs.groupId, groupId), eq(auditLogs.action, 'approval.auto'), gt(auditLogs.ts, Date.now() - 3_600_000)))
      .get()!.n;
  }

  /** Ids of WhatsApp messages this application sent to a group. */
  sentMessageIds(groupId: string): Set<string> {
    const rows = this.db.select({ id: approvals.sentMessageId }).from(approvals).where(eq(approvals.groupId, groupId)).all();
    return new Set(rows.flatMap((r) => (r.id ? [r.id] : [])));
  }

  /**
   * Whether a message in the group is one of ours coming back. The text check
   * covers the moment between sending and recording the WhatsApp id.
   */
  isOwnReply(groupId: string, message: { id: string; text: string; fromMe: boolean }): boolean {
    if (this.sentMessageIds(groupId).has(message.id)) return true;
    if (!message.fromMe) return false;
    return !!this.db
      .select({ id: approvals.id })
      .from(approvals)
      .where(and(eq(approvals.groupId, groupId), eq(approvals.messageHash, sha256(message.text)), inArray(approvals.status, ['sending', 'sent'])))
      .get();
  }

  expire(now = Date.now()): number {
    return this.db
      .update(approvals)
      .set({ status: 'expired', resolvedAt: now })
      .where(and(inArray(approvals.status, ['pending', 'approved']), lte(approvals.expiresAt, now)))
      .run().changes;
  }

  get(id: string): Approval {
    this.expire();
    const row = this.db.select().from(approvals).where(eq(approvals.id, id.trim())).get();
    if (!row) throw new UserError(`No approval with id "${clean(id)}".`);
    return row;
  }

  list(status?: Approval['status']): Approval[] {
    this.expire();
    return this.db
      .select()
      .from(approvals)
      .where(status ? eq(approvals.status, status) : undefined)
      .orderBy(desc(approvals.createdAt))
      .limit(100)
      .all();
  }

  pendingCount(): number {
    return this.list('pending').length;
  }

  /** User action only: no Claude tool reaches this method. */
  approve(id: string): Approval {
    const row = this.get(id);
    if (row.status !== 'pending') throw new UserError(`Approval ${row.id} is ${row.status}; only pending approvals can be approved.`);
    this.validate(row);
    this.transition(row.id, 'pending', { status: 'approved' });
    this.audit.record({ actor: 'user', action: 'approval.approve', groupId: row.groupId, detail: { approvalId: row.id } });
    return this.get(row.id);
  }

  reject(id: string): Approval {
    const row = this.get(id);
    if (row.status !== 'pending' && row.status !== 'approved') throw new UserError(`Approval ${row.id} is already ${row.status}.`);
    this.transition(row.id, row.status, { status: 'rejected', resolvedAt: Date.now() });
    this.audit.record({ actor: 'user', action: 'approval.reject', groupId: row.groupId, detail: { approvalId: row.id } });
    return this.get(row.id);
  }

  private transition(id: string, from: Approval['status'], set: Partial<Approval>): void {
    const changed = this.db.update(approvals).set(set).where(and(eq(approvals.id, id), eq(approvals.status, from))).run().changes;
    if (!changed) throw new UserError('The approval changed state while you were reviewing it. Check "wa approvals list".');
  }

  /** Re-checks everything that was true when the message was proposed. */
  private validate(row: Approval): void {
    const fail = (reason: string): never => {
      this.db.update(approvals).set({ status: 'invalidated', reason, resolvedAt: Date.now() }).where(eq(approvals.id, row.id)).run();
      this.audit.record({ actor: 'system', action: 'approval.invalidate', groupId: row.groupId, outcome: 'denied', detail: { approvalId: row.id, reason } });
      throw new PermissionError(`Approval ${row.id} can no longer be sent: ${reason}.`);
    };
    let version = 0;
    try {
      version = this.gate.requireSend(row.groupId).version;
    } catch (err) {
      fail((err as Error).message);
    }
    if (version !== row.policyVersion) fail('permissions changed since it was proposed');
    if (sha256(row.message) !== row.messageHash) fail('the stored message was modified');
  }

  /** Sends every approved message. Each is claimed atomically and attempted at most once. */
  async dispatch(send: SendFn): Promise<Approval[]> {
    const done: Approval[] = [];
    for (const row of this.list('approved')) {
      try {
        this.validate(row);
        this.transition(row.id, 'approved', { status: 'sending' });
      } catch {
        continue;
      }
      try {
        const sentMessageId = await send(row.groupId, row.message);
        this.db.update(approvals).set({ status: 'sent', sentMessageId, resolvedAt: Date.now() }).where(eq(approvals.id, row.id)).run();
        this.audit.record({ actor: 'system', action: 'message.send', groupId: row.groupId, detail: { approvalId: row.id } });
      } catch (err) {
        const reason = (err as Error).message.slice(0, 200);
        this.db.update(approvals).set({ status: 'failed', reason, resolvedAt: Date.now() }).where(eq(approvals.id, row.id)).run();
        this.audit.record({ actor: 'system', action: 'message.send', groupId: row.groupId, outcome: 'error', detail: { approvalId: row.id, reason } });
      }
      done.push(this.get(row.id));
    }
    return done;
  }

  /** A send interrupted by a crash has unknown delivery, so it is never retried. */
  recoverInterrupted(): void {
    this.db
      .update(approvals)
      .set({ status: 'failed', reason: 'interrupted while sending; check the chat before proposing again', resolvedAt: Date.now() })
      .where(eq(approvals.status, 'sending'))
      .run();
  }
}
