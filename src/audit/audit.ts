import { and, desc, eq } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { auditLogs } from '../db/schema.js';
import { redactSecrets } from '../security/sanitize.js';

export interface AuditEntry {
  actor: 'user' | 'claude' | 'system';
  action: string;
  groupId?: string | null;
  outcome?: 'ok' | 'denied' | 'error';
  /** Metadata only. Never put message bodies or secrets here. */
  detail?: Record<string, unknown>;
}

export class AuditLog {
  constructor(private readonly db: Db) {}

  record(entry: AuditEntry): void {
    const detail = entry.detail
      ? (JSON.parse(redactSecrets(JSON.stringify(entry.detail))) as Record<string, unknown>)
      : null;
    this.db
      .insert(auditLogs)
      .values({ ts: Date.now(), actor: entry.actor, action: entry.action, groupId: entry.groupId ?? null, outcome: entry.outcome ?? 'ok', detail })
      .run();
  }

  recent(limit = 50, groupId?: string) {
    return this.db
      .select()
      .from(auditLogs)
      .where(and(groupId ? eq(auditLogs.groupId, groupId) : undefined))
      .orderBy(desc(auditLogs.id))
      .limit(limit)
      .all();
  }
}
