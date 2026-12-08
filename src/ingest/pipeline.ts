import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { messages } from '../db/schema.js';
import type { GroupRepo } from '../groups/groups.js';
import type { MemoryService } from '../memory/memory.js';
import type { AccessGate } from '../permissions/access.js';
import { ME, stripDevice } from '../permissions/identity.js';
import type { Policy } from '../permissions/policy.js';
import { deriveKey, encrypt } from '../security/crypto.js';
import { cleanLine, filterLinks, MAX_MESSAGE_CHARS, truncate } from '../security/sanitize.js';
import type { WaEvent } from './types.js';

export type IngestResult = 'stored' | 'updated' | 'deleted' | 'duplicate' | 'denied' | 'ignored';

/**
 * Permission checks happen before anything is written. Content from groups or
 * participants that are not authorized is discarded, not stored.
 */
export class IngestPipeline {
  private readonly mediaKey: Buffer;

  constructor(
    private readonly db: Db,
    private readonly gate: AccessGate,
    private readonly groups: GroupRepo,
    private readonly memory: MemoryService,
    masterSecret: Buffer,
  ) {
    this.mediaKey = deriveKey(masterSecret, 'media');
  }

  ingest(event: WaEvent): IngestResult {
    if (!event.groupId.endsWith('@g.us') || !event.id) return 'ignored';
    // Deletions only remove data, so they are honoured regardless of policy.
    if (event.kind === 'delete') return this.remove(event.groupId, event.id);

    const policy = this.gate.policy(event.groupId);
    if (!policy.enabled || policy.paused || !policy.readMessages) return 'denied';
    const sender = {
      senderId: stripDevice(event.senderId),
      senderAlt: event.senderAlt ? stripDevice(event.senderAlt) : undefined,
      fromMe: event.fromMe,
    };
    if (!this.gate.senderAllowed(policy, sender)) return 'denied';

    switch (event.kind) {
      case 'message':
        return this.store(policy, { ...event, ...sender });
      case 'edit':
        return this.edit(policy, { ...event, ...sender });
      case 'reaction':
        return this.react({ ...event, ...sender });
    }
  }

  private find(groupId: string, id: string) {
    return this.db.select().from(messages).where(and(eq(messages.groupId, groupId), eq(messages.id, id))).get();
  }

  private body(policy: Policy, text: string): string {
    return filterLinks(truncate(text, MAX_MESSAGE_CHARS), policy.allowLinks);
  }

  private store(policy: Policy, m: Extract<WaEvent, { kind: 'message' }>): IngestResult {
    const timestamp = Math.min(m.timestamp, Date.now() + 60_000);
    if (!policy.historicalAccess) {
      // Message timestamps have one-second resolution.
      const since = Math.floor((policy.authorizedAt ?? Number.MAX_SAFE_INTEGER) / 1000) * 1000;
      if (m.source === 'history' || timestamp < since) return 'denied';
    }
    const hideMedia = m.type !== 'text' && !policy.readMedia;
    const descriptor =
      !hideMedia && m.mediaDescriptor
        ? encrypt(Buffer.from(JSON.stringify(m.mediaDescriptor)), this.mediaKey, `${m.groupId}:${m.id}`)
        : null;
    const inserted = this.db
      .insert(messages)
      .values({
        groupId: m.groupId,
        id: m.id,
        senderId: m.senderId,
        senderAlt: m.senderAlt ?? null,
        senderName: m.senderName ? cleanLine(m.senderName) : null,
        fromMe: m.fromMe,
        // Never let clock skew hide a message received after authorization.
        timestamp: policy.historicalAccess ? timestamp : Math.max(timestamp, policy.authorizedAt ?? 0),
        type: m.type,
        body: hideMedia ? '' : this.body(policy, m.text),
        quotedId: m.quotedId ?? null,
        media: hideMedia || !m.media ? null : { ...m.media, fileName: m.media.fileName ? cleanLine(m.media.fileName) : undefined },
        mediaRef: descriptor,
        ingestedAt: Date.now(),
      })
      .onConflictDoNothing()
      .run().changes;
    if (!inserted) return 'duplicate';
    if (m.senderName && !m.fromMe) this.groups.noteParticipantName(m.groupId, m.senderId, m.senderName);
    return 'stored';
  }

  private edit(policy: Policy, e: Extract<WaEvent, { kind: 'edit' }>): IngestResult {
    const existing = this.find(e.groupId, e.id);
    if (!existing) return 'ignored';
    // Only the original author can edit their message.
    const sameAuthor =
      (existing.fromMe && e.fromMe) || [existing.senderId, existing.senderAlt].some((x) => x && (x === e.senderId || x === e.senderAlt));
    if (!sameAuthor) return 'denied';
    if (existing.type !== 'text' && !policy.readMedia) return 'denied';
    this.db.update(messages).set({ body: this.body(policy, e.text), editedAt: Date.now() }).where(eq(messages.seq, existing.seq)).run();
    this.memory.invalidateSummaries(e.groupId, existing.timestamp);
    return 'updated';
  }

  private remove(groupId: string, id: string): IngestResult {
    const existing = this.find(groupId, id);
    if (!existing) return 'ignored';
    this.db.delete(messages).where(eq(messages.seq, existing.seq)).run();
    this.memory.invalidateSummaries(groupId, existing.timestamp);
    return 'deleted';
  }

  private react(e: Extract<WaEvent, { kind: 'reaction' }>): IngestResult {
    const existing = this.find(e.groupId, e.id);
    if (!existing) return 'ignored';
    const reactions = { ...(existing.reactions ?? {}) };
    const key = e.fromMe ? ME : e.senderId;
    if (e.emoji) reactions[key] = cleanLine(e.emoji, 8);
    else delete reactions[key];
    this.db.update(messages).set({ reactions }).where(eq(messages.seq, existing.seq)).run();
    return 'updated';
  }
}
