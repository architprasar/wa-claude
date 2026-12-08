import { and, desc, eq, gte, like, lt, lte, or, sql } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { decisions, memoryRecords, summaries, tasks } from '../db/schema.js';
import { cleanLine, truncate } from '../security/sanitize.js';

export type RecordKind = (typeof memoryRecords.$inferSelect)['kind'];
export type MemoryCategory = 'record' | 'summary' | 'task' | 'decision';

const MAX_CONTENT = 2000;
const bounded = (s: string) => truncate(s.trim(), MAX_CONTENT);

/**
 * Derived memory, strictly scoped by group. Groups with `persistentMemory`
 * disabled use an in-memory database that disappears with the process.
 */
export class MemoryService {
  constructor(
    private readonly persistent: Db,
    private readonly session: Db,
    private readonly isPersistent: (groupId: string) => boolean,
  ) {}

  private store(groupId: string): Db {
    return this.isPersistent(groupId) ? this.persistent : this.session;
  }

  addRecord(groupId: string, kind: RecordKind, content: string, source: 'user' | 'claude'): number | undefined {
    const db = this.store(groupId);
    const text = bounded(content);
    if (!text) return undefined;
    const dup = db
      .select({ id: memoryRecords.id })
      .from(memoryRecords)
      .where(and(eq(memoryRecords.groupId, groupId), eq(memoryRecords.kind, kind), eq(memoryRecords.content, text)))
      .get();
    if (dup) return dup.id;
    return db.insert(memoryRecords).values({ groupId, kind, content: text, source, createdAt: Date.now() }).returning().get().id;
  }

  addTask(groupId: string, task: { title: string; owner?: string; due?: string; status?: 'open' | 'done' }): void {
    const db = this.store(groupId);
    const title = bounded(task.title);
    if (!title) return;
    const values = { owner: task.owner ? cleanLine(task.owner) : null, due: task.due ? cleanLine(task.due) : null, status: task.status ?? ('open' as const) };
    const existing = db.select().from(tasks).where(and(eq(tasks.groupId, groupId), sql`lower(${tasks.title}) = lower(${title})`)).get();
    if (existing) db.update(tasks).set(values).where(eq(tasks.id, existing.id)).run();
    else db.insert(tasks).values({ groupId, title, ...values, createdAt: Date.now() }).run();
  }

  addDecision(groupId: string, d: { decision: string; context?: string; decidedOn?: string }): void {
    const db = this.store(groupId);
    const decision = bounded(d.decision);
    if (!decision) return;
    const dup = db.select().from(decisions).where(and(eq(decisions.groupId, groupId), sql`lower(${decisions.decision}) = lower(${decision})`)).get();
    if (dup) return;
    db.insert(decisions)
      .values({ groupId, decision, context: d.context ? bounded(d.context) : null, decidedOn: d.decidedOn || null, createdAt: Date.now() })
      .run();
  }

  saveSummary(s: Omit<typeof summaries.$inferInsert, 'id' | 'createdAt'>): void {
    const db = this.store(s.groupId);
    db.transaction((tx) => {
      // One rolling summary per group; daily summaries are replaced per day.
      tx.delete(summaries)
        .where(and(eq(summaries.groupId, s.groupId), eq(summaries.kind, s.kind), s.kind === 'daily' ? gte(summaries.fromTs, s.fromTs) : undefined))
        .run();
      tx.insert(summaries).values({ ...s, createdAt: Date.now() }).run();
    });
  }

  /** Only returned if produced under the current policy version. */
  rollingSummary(groupId: string, policyVersion: number) {
    return this.store(groupId)
      .select()
      .from(summaries)
      .where(and(eq(summaries.groupId, groupId), eq(summaries.kind, 'rolling'), eq(summaries.policyVersion, policyVersion)))
      .get();
  }

  summaries(groupId: string) {
    return this.store(groupId).select().from(summaries).where(eq(summaries.groupId, groupId)).orderBy(desc(summaries.toTs)).all();
  }

  records(groupId: string, kinds?: RecordKind[], limit = 200) {
    const kindFilter = kinds?.length ? or(...kinds.map((k) => eq(memoryRecords.kind, k))) : undefined;
    return this.store(groupId)
      .select()
      .from(memoryRecords)
      .where(and(eq(memoryRecords.groupId, groupId), kindFilter))
      .orderBy(desc(memoryRecords.id))
      .limit(limit)
      .all();
  }

  tasks(groupId: string, status?: 'open' | 'done', limit = 200) {
    return this.store(groupId)
      .select()
      .from(tasks)
      .where(and(eq(tasks.groupId, groupId), status ? eq(tasks.status, status) : undefined))
      .orderBy(desc(tasks.id))
      .limit(limit)
      .all();
  }

  decisions(groupId: string, limit = 200) {
    return this.store(groupId).select().from(decisions).where(eq(decisions.groupId, groupId)).orderBy(desc(decisions.id)).limit(limit).all();
  }

  search(groupId: string, query: string, limit = 30): { category: MemoryCategory; id: number; text: string; createdAt: number }[] {
    const terms = (query.match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 12);
    if (!terms.length) return [];
    const db = this.store(groupId);
    const any = (...cols: Parameters<typeof like>[0][]) =>
      or(...terms.flatMap((t) => cols.map((c) => like(c, `%${t}%`))));
    const results = [
      ...db.select().from(memoryRecords).where(and(eq(memoryRecords.groupId, groupId), any(memoryRecords.content))).all()
        .map((r) => ({ category: 'record' as const, id: r.id, text: `[${r.kind}] ${r.content}`, createdAt: r.createdAt })),
      ...db.select().from(summaries).where(and(eq(summaries.groupId, groupId), any(summaries.content))).all()
        .map((r) => ({ category: 'summary' as const, id: r.id, text: r.content, createdAt: r.createdAt })),
      ...db.select().from(tasks).where(and(eq(tasks.groupId, groupId), any(tasks.title, tasks.owner))).all()
        .map((r) => ({ category: 'task' as const, id: r.id, text: `${r.title}${r.owner ? ` — ${r.owner}` : ''}${r.due ? ` (due ${r.due})` : ''} [${r.status}]`, createdAt: r.createdAt })),
      ...db.select().from(decisions).where(and(eq(decisions.groupId, groupId), any(decisions.decision, decisions.context))).all()
        .map((r) => ({ category: 'decision' as const, id: r.id, text: r.decision, createdAt: r.createdAt })),
    ];
    return results.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }

  delete(groupId: string, category: MemoryCategory, id: number): boolean {
    const table = { record: memoryRecords, summary: summaries, task: tasks, decision: decisions }[category];
    return this.store(groupId).delete(table).where(and(eq(table.groupId, groupId), eq(table.id, id))).run().changes > 0;
  }

  /** Deletes what is on disk for a group that switches to session-only memory. */
  clearPersisted(groupId: string): void {
    this.persistent.transaction((tx) => {
      for (const table of [memoryRecords, summaries, tasks, decisions]) tx.delete(table).where(eq(table.groupId, groupId)).run();
    });
  }

  /** Removes everything remembered about a group, in both stores. */
  clear(groupId: string): number {
    let removed = 0;
    for (const db of [this.persistent, this.session]) {
      db.transaction((tx) => {
        for (const table of [memoryRecords, summaries, tasks, decisions]) {
          removed += tx.delete(table).where(eq(table.groupId, groupId)).run().changes;
        }
      });
    }
    return removed;
  }

  /** Removes model-derived memory but keeps the user's own notes. */
  purgeDerived(groupId: string): void {
    for (const db of [this.persistent, this.session]) {
      db.transaction((tx) => {
        tx.delete(memoryRecords).where(and(eq(memoryRecords.groupId, groupId), eq(memoryRecords.source, 'claude'))).run();
        for (const table of [summaries, tasks, decisions]) tx.delete(table).where(eq(table.groupId, groupId)).run();
      });
    }
  }

  /** A deleted or edited message must not live on inside a summary. */
  invalidateSummaries(groupId: string, timestamp: number): void {
    for (const db of [this.persistent, this.session]) {
      db.delete(summaries).where(and(eq(summaries.groupId, groupId), lte(summaries.fromTs, timestamp), gte(summaries.toTs, timestamp))).run();
    }
  }

  applyRetention(groupId: string, days: number): void {
    const cutoff = Date.now() - days * 86_400_000;
    for (const db of [this.persistent, this.session]) {
      db.delete(memoryRecords).where(and(eq(memoryRecords.groupId, groupId), eq(memoryRecords.source, 'claude'), lt(memoryRecords.createdAt, cutoff))).run();
      for (const table of [summaries, tasks, decisions]) {
        db.delete(table).where(and(eq(table.groupId, groupId), lt(table.createdAt, cutoff))).run();
      }
    }
  }
}
