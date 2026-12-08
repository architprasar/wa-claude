import { and, eq, inArray } from 'drizzle-orm';
import type { AuditLog } from '../audit/audit.js';
import type { Db } from '../db/index.js';
import { approvals, groupPermissions } from '../db/schema.js';
import type { MemoryService } from '../memory/memory.js';
import { normalizeParticipant } from './identity.js';
import { denyPolicy, initialPolicy, narrowsVisibility, PolicyPatchSchema, type Policy, type PolicyPatch } from './policy.js';

export interface PolicyChange {
  policy: Policy;
  invalidatedApprovals: number;
  purgedDerivedMemory: boolean;
}

export class PermissionService {
  constructor(
    private readonly db: Db,
    private readonly audit: AuditLog,
    private readonly memory: () => MemoryService,
    private readonly defaultHistoryLimit: number,
  ) {}

  get(groupId: string): Policy {
    return this.db.select().from(groupPermissions).where(eq(groupPermissions.groupId, groupId)).get() ?? denyPolicy(groupId);
  }

  all(): Policy[] {
    return this.db.select().from(groupPermissions).all();
  }

  enabledGroupIds(): string[] {
    return this.all().filter((p) => p.enabled).map((p) => p.groupId);
  }

  allow(groupId: string): PolicyChange {
    return this.apply(groupId, { enabled: true, paused: false }, 'group.allow');
  }

  deny(groupId: string): PolicyChange {
    return this.apply(groupId, { enabled: false, allowSending: false }, 'group.deny');
  }

  setPaused(groupId: string, paused: boolean): PolicyChange {
    return this.apply(groupId, { paused }, paused ? 'group.pause' : 'group.resume');
  }

  /** Restores the initial read-only settings, keeping whether the group is enabled. */
  reset(groupId: string): PolicyChange {
    const { enabled } = this.get(groupId);
    const fresh = initialPolicy(groupId, this.defaultHistoryLimit);
    return this.apply(
      groupId,
      {
        enabled,
        paused: false,
        readMessages: fresh.readMessages,
        historicalAccess: fresh.historicalAccess,
        historyLimit: fresh.historyLimit,
        allowedParticipants: [],
        blockedParticipants: [],
        readMedia: false,
        allowLinks: true,
        allowClaudeResponses: true,
        allowSending: false,
        requireApproval: true,
        persistentMemory: true,
        retentionDays: null,
        memoryRetentionDays: null,
      },
      'permissions.reset',
    );
  }

  update(groupId: string, patch: PolicyPatch): PolicyChange {
    return this.apply(groupId, patch, 'permissions.set');
  }

  private apply(groupId: string, rawPatch: PolicyPatch, action: string): PolicyChange {
    if (!groupId.endsWith('@g.us')) throw new Error('Permissions apply to groups only');
    const patch = PolicyPatchSchema.parse(rawPatch);
    if (patch.allowedParticipants) patch.allowedParticipants = [...new Set(patch.allowedParticipants.map(normalizeParticipant))];
    if (patch.blockedParticipants) patch.blockedParticipants = [...new Set(patch.blockedParticipants.map(normalizeParticipant))];

    const result = this.db.transaction((tx) => {
      const existing = tx.select().from(groupPermissions).where(eq(groupPermissions.groupId, groupId)).get();
      const before = existing ?? initialPolicy(groupId, this.defaultHistoryLimit);
      const now = Date.now();
      const next: Policy = {
        ...before,
        ...patch,
        version: (existing?.version ?? 0) + 1,
        updatedAt: now,
      };
      // Turning sending off also forgets unattended mode, so it must be chosen again.
      if (!next.allowSending) next.requireApproval = true;
      if (next.enabled && (!existing?.enabled || next.authorizedAt === null)) next.authorizedAt = now;
      tx.insert(groupPermissions).values(next).onConflictDoUpdate({ target: groupPermissions.groupId, set: next }).run();
      const invalidated = tx
        .update(approvals)
        .set({ status: 'invalidated', reason: 'permissions changed', resolvedAt: now })
        .where(and(eq(approvals.groupId, groupId), inArray(approvals.status, ['pending', 'approved'])))
        .run().changes;
      return {
        policy: next,
        invalidated,
        purge: !!existing && narrowsVisibility(existing, next),
        dropPersisted: !!existing?.persistentMemory && !next.persistentMemory,
      };
    });

    // Derived memory may contain content Claude is no longer allowed to see.
    if (result.purge) this.memory().purgeDerived(groupId);
    if (result.dropPersisted) this.memory().clearPersisted(groupId);
    this.audit.record({
      actor: 'user',
      action,
      groupId,
      detail: { changes: patch, version: result.policy.version, invalidatedApprovals: result.invalidated, purgedDerivedMemory: result.purge },
    });
    return { policy: result.policy, invalidatedApprovals: result.invalidated, purgedDerivedMemory: result.purge };
  }
}
