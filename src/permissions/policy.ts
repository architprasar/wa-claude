import { z } from 'zod';
import type { groupPermissions } from '../db/schema.js';

export type Policy = typeof groupPermissions.$inferSelect;

/** Fields a user may change. Anything else (version, authorizedAt) is managed by the application. */
export const PolicyPatchSchema = z.strictObject({
  enabled: z.boolean(),
  paused: z.boolean(),
  readMessages: z.boolean(),
  historicalAccess: z.boolean(),
  historyLimit: z.number().int().min(0).max(10000),
  allowedParticipants: z.array(z.string()).max(1000),
  blockedParticipants: z.array(z.string()).max(1000),
  readMedia: z.boolean(),
  allowLinks: z.boolean(),
  allowClaudeResponses: z.boolean(),
  allowSending: z.boolean(),
  /** false lets replies go out unattended; only meaningful while allowSending is true. */
  requireApproval: z.boolean(),
  persistentMemory: z.boolean(),
  retentionDays: z.number().int().min(1).max(3650).nullable(),
  memoryRetentionDays: z.number().int().min(1).max(3650).nullable(),
}).partial();
export type PolicyPatch = z.infer<typeof PolicyPatchSchema>;

/** The policy of any group the user has not configured: nothing is permitted. */
export function denyPolicy(groupId: string): Policy {
  return {
    groupId,
    enabled: false,
    paused: false,
    readMessages: false,
    historicalAccess: false,
    historyLimit: 0,
    allowedParticipants: [],
    blockedParticipants: [],
    readMedia: false,
    allowLinks: false,
    allowClaudeResponses: false,
    allowSending: false,
    requireApproval: true,
    persistentMemory: false,
    retentionDays: null,
    memoryRetentionDays: null,
    authorizedAt: null,
    version: 0,
    updatedAt: 0,
  };
}

/** The read-only policy applied when a group is first allowed. */
export function initialPolicy(groupId: string, historyLimit: number): Policy {
  return {
    ...denyPolicy(groupId),
    readMessages: true,
    historicalAccess: true,
    historyLimit,
    allowLinks: true,
    allowClaudeResponses: true,
    persistentMemory: true,
  };
}

/** True when `after` shows Claude strictly less (or different) content than `before`. */
export function narrowsVisibility(before: Policy, after: Policy): boolean {
  const added = (a: string[], b: string[]) => b.some((x) => !a.includes(x));
  const allowNarrowed =
    after.allowedParticipants.length > 0 &&
    (before.allowedParticipants.length === 0 || before.allowedParticipants.some((x) => !after.allowedParticipants.includes(x)));
  return (
    added(before.blockedParticipants, after.blockedParticipants) ||
    allowNarrowed ||
    (before.historicalAccess && !after.historicalAccess) ||
    after.historyLimit < before.historyLimit ||
    (before.readMedia && !after.readMedia) ||
    (before.allowLinks && !after.allowLinks)
  );
}
