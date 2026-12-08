import { and, eq, lt } from 'drizzle-orm';
import type { AuditLog } from '../audit/audit.js';
import type { Db } from '../db/index.js';
import { auditLogs, messages } from '../db/schema.js';
import type { PermissionService } from '../permissions/service.js';
import type { MemoryService } from './memory.js';

const AUDIT_DAYS = 180;
const DAY = 86_400_000;

export class RetentionService {
  constructor(
    private readonly db: Db,
    private readonly permissions: PermissionService,
    private readonly memory: MemoryService,
    private readonly audit: AuditLog,
    private readonly defaultDays: number,
  ) {}

  sweep(): void {
    let removed = 0;
    for (const p of this.permissions.all()) {
      const cutoff = Date.now() - (p.retentionDays ?? this.defaultDays) * DAY;
      removed += this.db.delete(messages).where(and(eq(messages.groupId, p.groupId), lt(messages.timestamp, cutoff))).run().changes;
      if (p.memoryRetentionDays) this.memory.applyRetention(p.groupId, p.memoryRetentionDays);
    }
    this.db.delete(auditLogs).where(lt(auditLogs.ts, Date.now() - AUDIT_DAYS * DAY)).run();
    if (removed) this.audit.record({ actor: 'system', action: 'retention.sweep', detail: { messagesRemoved: removed } });
  }

  /** Session-only groups keep raw messages only while the connection service runs. */
  purgeSessionOnly(): void {
    for (const p of this.permissions.all()) {
      if (!p.persistentMemory) this.db.delete(messages).where(eq(messages.groupId, p.groupId)).run();
    }
  }

  purgeMessages(groupId: string): number {
    return this.db.delete(messages).where(eq(messages.groupId, groupId)).run().changes;
  }
}
