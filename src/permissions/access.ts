import { sql, type SQL } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { PermissionError } from '../errors.js';
import { cleanLine, filterLinks } from '../security/sanitize.js';
import { ME } from './identity.js';
import type { Policy } from './policy.js';
import type { PermissionService } from './service.js';

export interface VisibleMessage {
  seq: number;
  id: string;
  timestamp: number;
  senderId: string;
  senderAlt: string | null;
  fromMe: boolean;
  sender: string;
  type: string;
  text: string;
  media?: { mimetype?: string; size?: number; fileName?: string; seconds?: number };
  replyTo?: { sender: string; text: string } | 'unavailable';
  reactions: string[];
  edited: boolean;
}

export interface MessageQuery {
  limit?: number;
  since?: number;
  until?: number;
  /** Free text; matched with SQLite FTS5 inside the permitted window only. */
  search?: string;
  /** Return only messages newer than this sequence number. */
  afterSeq?: number;
  ids?: string[];
}

interface Row {
  seq: number;
  id: string;
  sender_id: string;
  sender_alt: string | null;
  sender_name: string | null;
  from_me: number;
  timestamp: number;
  type: string;
  body: string;
  quoted_id: string | null;
  media: string | null;
  reactions: string | null;
  edited_at: number | null;
}

/** Turns arbitrary user/model text into a safe FTS5 query of quoted terms. */
export function ftsQuery(input: string, operator: 'AND' | 'OR'): string | undefined {
  const terms = (input.match(/[\p{L}\p{N}_]+/gu) ?? []).slice(0, 16);
  return terms.length ? terms.map((t) => `"${t}"*`).join(` ${operator} `) : undefined;
}

/**
 * The only path through which stored chat content is read. Every caller -
 * CLI, context assembly and Claude tools - goes through here.
 */
export class AccessGate {
  constructor(
    private readonly db: Db,
    private readonly permissions: PermissionService,
  ) {}

  policy(groupId: string): Policy {
    return this.permissions.get(groupId);
  }

  requireRead(groupId: string): Policy {
    const p = this.policy(groupId);
    if (!p.enabled) throw new PermissionError('This group is not authorized. Use "wa groups allow <group>".');
    if (p.paused) throw new PermissionError('This group is paused. Use "wa resume <group>".');
    if (!p.readMessages) throw new PermissionError('Reading messages is disabled for this group.');
    return p;
  }

  /** Required before any content or memory of this group is sent to the model. */
  requireAi(groupId: string): Policy {
    const p = this.requireRead(groupId);
    if (!p.allowClaudeResponses) throw new PermissionError('Claude access is disabled for this group.');
    return p;
  }

  requireSend(groupId: string): Policy {
    const p = this.policy(groupId);
    if (!p.enabled || p.paused) throw new PermissionError('This group is not currently authorized.');
    if (!p.allowSending) throw new PermissionError('Sending is disabled for this group.');
    return p;
  }

  /** Expands configured participant ids with their known phone/LID aliases. */
  private expand(ids: string[]): Set<string> {
    const out = new Set(ids);
    for (const id of ids) {
      if (id === ME) continue;
      const rows = this.db.$client
        .prepare('SELECT id, alt_id FROM participants WHERE id = ? OR alt_id = ?')
        .all(id, id) as { id: string; alt_id: string | null }[];
      for (const r of rows) {
        out.add(r.id);
        if (r.alt_id) out.add(r.alt_id);
      }
    }
    return out;
  }

  senderAllowed(policy: Policy, sender: { senderId: string; senderAlt?: string | null; fromMe: boolean }): boolean {
    const identities = [sender.senderId, sender.senderAlt, sender.fromMe ? ME : null].filter((x): x is string => !!x);
    const known = this.expand(identities.filter((i) => i !== ME));
    if (sender.fromMe) known.add(ME);
    const blocked = this.expand(policy.blockedParticipants);
    if ([...known].some((i) => blocked.has(i))) return false;
    if (policy.allowedParticipants.length === 0) return true;
    const allowed = this.expand(policy.allowedParticipants);
    return [...known].some((i) => allowed.has(i));
  }

  /** SQL selecting the rows Claude and the user may see under the current policy. */
  private window(p: Policy): SQL {
    const conditions: SQL[] = [sql`group_id = ${p.groupId}`];
    const matches = (ids: Set<string>): SQL => {
      const jids = [...ids].filter((i) => i !== ME);
      const parts: SQL[] = [sql`0`];
      if (jids.length) {
        const list = sql.join(jids.map((j) => sql`${j}`), sql`, `);
        parts.push(sql`sender_id IN (${list})`, sql`IFNULL(sender_alt, '') IN (${list})`);
      }
      if (ids.has(ME)) parts.push(sql`from_me = 1`);
      return sql`(${sql.join(parts, sql` OR `)})`;
    };
    if (p.blockedParticipants.length) conditions.push(sql`NOT ${matches(this.expand(p.blockedParticipants))}`);
    if (p.allowedParticipants.length) conditions.push(matches(this.expand(p.allowedParticipants)));
    if (!p.historicalAccess) conditions.push(sql`timestamp >= ${p.authorizedAt ?? Number.MAX_SAFE_INTEGER}`);
    return sql`SELECT * FROM messages WHERE ${sql.join(conditions, sql` AND `)}
               ORDER BY timestamp DESC, seq DESC LIMIT ${p.historyLimit}`;
  }

  /** Chronologically ordered messages within the permitted window. */
  messages(groupId: string, query: MessageQuery = {}): VisibleMessage[] {
    const policy = this.requireRead(groupId);
    const filters: SQL[] = [sql`1`];
    if (query.since !== undefined) filters.push(sql`w.timestamp >= ${query.since}`);
    if (query.until !== undefined) filters.push(sql`w.timestamp <= ${query.until}`);
    if (query.afterSeq !== undefined) filters.push(sql`w.seq > ${query.afterSeq}`);
    if (query.ids) {
      if (!query.ids.length) return [];
      filters.push(sql`w.id IN (${sql.join(query.ids.map((i) => sql`${i}`), sql`, `)})`);
    }
    const limit = Math.max(0, Math.min(query.limit ?? policy.historyLimit, policy.historyLimit));
    const run = (extra: SQL[]) =>
      this.db.all<Row>(sql`
        WITH w AS (${this.window(policy)})
        SELECT * FROM w WHERE ${sql.join([...filters, ...extra], sql` AND `)}
        ORDER BY w.timestamp DESC, w.seq DESC LIMIT ${limit}`);

    let rows: Row[];
    if (query.search !== undefined) {
      const matching = (op: 'AND' | 'OR') => {
        const q = ftsQuery(query.search ?? '', op);
        return q ? run([sql`w.seq IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ${q})`]) : [];
      };
      rows = matching('AND');
      if (!rows.length) rows = matching('OR');
    } else {
      rows = run([]);
    }
    return rows.reverse().map((r) => this.present(policy, r));
  }

  private present(policy: Policy, r: Row): VisibleMessage {
    // Re-apply content rules at read time: the policy may be stricter than at ingest.
    const hideMedia = r.type !== 'text' && !policy.readMedia;
    const reactions = Object.entries(r.reactions ? (JSON.parse(r.reactions) as Record<string, string>) : {})
      .filter(([senderId]) => this.senderAllowed(policy, { senderId, fromMe: senderId === ME }))
      .map(([, emoji]) => cleanLine(emoji, 8));
    return {
      seq: r.seq,
      id: r.id,
      timestamp: r.timestamp,
      senderId: r.sender_id,
      senderAlt: r.sender_alt,
      fromMe: !!r.from_me,
      sender: displayName(r.sender_name, r.sender_id, !!r.from_me),
      type: r.type,
      text: hideMedia ? '' : filterLinks(r.body, policy.allowLinks),
      media: !hideMedia && r.media ? (JSON.parse(r.media) as VisibleMessage['media']) : undefined,
      replyTo: r.quoted_id ? this.quoted(policy, r.quoted_id) : undefined,
      reactions,
      edited: r.edited_at !== null,
    };
  }

  /** Quoted text is resolved from the permitted window, never copied from the reply. */
  private quoted(policy: Policy, quotedId: string): VisibleMessage['replyTo'] {
    const row = this.db.all<Row>(sql`
      WITH w AS (${this.window(policy)}) SELECT * FROM w WHERE id = ${quotedId} LIMIT 1`)[0];
    if (!row) return 'unavailable';
    const hide = row.type !== 'text' && !policy.readMedia;
    return {
      sender: displayName(row.sender_name, row.sender_id, !!row.from_me),
      text: hide ? `[${row.type}]` : filterLinks(row.body, policy.allowLinks).slice(0, 200),
    };
  }

  /** Encrypted media descriptors for permitted messages, newest first. */
  mediaRefs(groupId: string, ids: string[]): { id: string; type: string; media: VisibleMessage['media']; mediaRef: Buffer }[] {
    const policy = this.requireRead(groupId);
    if (!policy.readMedia) throw new PermissionError('Media access is disabled for this group.');
    if (!ids.length) return [];
    const rows = this.db.all<{ id: string; type: string; media: string | null; media_ref: Buffer | null }>(sql`
      WITH w AS (${this.window(policy)})
      SELECT id, type, media, media_ref FROM w
      WHERE id IN (${sql.join(ids.map((i) => sql`${i}`), sql`, `)}) AND media_ref IS NOT NULL
      ORDER BY timestamp DESC`);
    return rows.map((r) => ({
      id: r.id,
      type: r.type,
      media: r.media ? (JSON.parse(r.media) as VisibleMessage['media']) : undefined,
      mediaRef: r.media_ref as Buffer,
    }));
  }
}

export function displayName(name: string | null, senderId: string, fromMe: boolean): string {
  if (fromMe) return 'You';
  const number = senderId.split('@')[0] ?? senderId;
  const shown = name ? cleanLine(name, 60) : '';
  // The suffix keeps two people with the same (self-chosen) push name distinguishable.
  return shown ? `${shown} (…${number.slice(-4)})` : `+${number}`;
}
