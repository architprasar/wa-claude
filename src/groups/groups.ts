import { eq } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { groups, participants } from '../db/schema.js';
import { UserError } from '../errors.js';
import { stripDevice } from '../permissions/identity.js';
import { cleanLine, truncate } from '../security/sanitize.js';

export interface GroupInfo {
  id: string;
  name?: string;
  description?: string;
  participants?: { id: string; altId?: string; name?: string; isAdmin?: boolean }[];
}

export type Group = typeof groups.$inferSelect;

export class GroupRepo {
  constructor(private readonly db: Db) {}

  /** Stores group metadata (never message content) so the user can choose what to authorize. */
  upsert(info: GroupInfo): void {
    if (!info.id.endsWith('@g.us')) return;
    const now = Date.now();
    this.db.transaction((tx) => {
      const existing = tx.select().from(groups).where(eq(groups.id, info.id)).get();
      const row = {
        id: info.id,
        name: info.name ? cleanLine(info.name) : (existing?.name ?? info.id),
        description: info.description !== undefined ? truncate(info.description, 1000) : (existing?.description ?? null),
        participantCount: info.participants?.length ?? existing?.participantCount ?? 0,
        discoveredAt: existing?.discoveredAt ?? now,
        updatedAt: now,
      };
      tx.insert(groups).values(row).onConflictDoUpdate({ target: groups.id, set: row }).run();
      if (!info.participants) return;
      const names = new Map(tx.select().from(participants).where(eq(participants.groupId, info.id)).all().map((p) => [p.id, p.name]));
      tx.delete(participants).where(eq(participants.groupId, info.id)).run();
      for (const p of info.participants) {
        const id = stripDevice(p.id);
        tx.insert(participants)
          .values({
            groupId: info.id,
            id,
            altId: p.altId ? stripDevice(p.altId) : null,
            name: p.name ? cleanLine(p.name) : (names.get(id) ?? null),
            isAdmin: p.isAdmin ?? false,
            updatedAt: now,
          })
          .onConflictDoNothing()
          .run();
      }
    });
  }

  noteParticipantName(groupId: string, senderId: string, name: string): void {
    this.db.$client
      .prepare('UPDATE participants SET name = ? WHERE group_id = ? AND (id = ? OR alt_id = ?)')
      .run(cleanLine(name), groupId, senderId, senderId);
  }

  get(id: string): Group | undefined {
    return this.db.select().from(groups).where(eq(groups.id, id)).get();
  }

  name(id: string): string {
    return this.get(id)?.name ?? id;
  }

  list(): Group[] {
    return this.db.select().from(groups).all().sort((a, b) => a.name.localeCompare(b.name));
  }

  participants(groupId: string) {
    return this.db.select().from(participants).where(eq(participants.groupId, groupId)).all();
  }

  /** Resolves an id, exact name, or unambiguous part of a name. Never guesses. */
  resolve(ref: string): Group {
    const all = this.list();
    const needle = ref.trim().toLowerCase();
    if (!needle) throw new UserError('Specify a group name or id.');
    const byId = all.find((g) => g.id === ref.trim());
    if (byId) return byId;
    let matches = all.filter((g) => g.name.toLowerCase() === needle);
    if (!matches.length) matches = all.filter((g) => g.name.toLowerCase().includes(needle));
    if (matches.length === 1) return matches[0]!;
    if (!matches.length) {
      throw new UserError(`No group matches "${cleanLine(ref)}". Run "wa groups list" (connect first if it is empty).`);
    }
    const options = matches.map((g) => `  ${g.name}  ${g.id}`).join('\n');
    throw new UserError(`"${cleanLine(ref)}" is ambiguous. Use the group id:\n${options}`);
  }
}
