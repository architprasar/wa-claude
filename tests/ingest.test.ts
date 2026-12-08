import { describe, expect, it } from 'vitest';
import { MAX_MESSAGE_CHARS } from '../src/security/sanitize.js';
import { ALICE, BOB, makeApp, message, TEAM, texts } from './helpers.js';

function allowed() {
  const app = makeApp();
  app.permissions.allow(TEAM);
  return app;
}

describe('ingestion', () => {
  it('deduplicates by group and message id', () => {
    const app = allowed();
    const m = message({ text: 'once' });
    expect(app.ingest.ingest(m)).toBe('stored');
    expect(app.ingest.ingest(m)).toBe('duplicate');
    expect(app.ingest.ingest({ ...m, text: 'replayed' })).toBe('duplicate');
    expect(texts(app)).toEqual(['once']);
  });

  it('orders by timestamp, then arrival', () => {
    const app = allowed();
    const now = Date.now();
    app.ingest.ingest(message({ text: 'third', timestamp: now - 1000 }));
    app.ingest.ingest(message({ text: 'first', timestamp: now - 3000 }));
    app.ingest.ingest(message({ text: 'second-a', timestamp: now - 2000 }));
    app.ingest.ingest(message({ text: 'second-b', timestamp: now - 2000 }));
    expect(texts(app)).toEqual(['first', 'second-a', 'second-b', 'third']);
  });

  it('applies edits only from the author, and removes deleted content from search and summaries', () => {
    const app = allowed();
    const m = message({ id: 'e', text: 'draft aardvark' });
    app.ingest.ingest(m);
    expect(app.ingest.ingest({ kind: 'edit', groupId: TEAM, id: 'e', senderId: BOB, fromMe: false, text: 'forged' })).toBe('denied');
    expect(app.ingest.ingest({ kind: 'edit', groupId: TEAM, id: 'e', senderId: ALICE, fromMe: false, text: 'final zebra' })).toBe('updated');
    expect(app.gate.messages(TEAM, { search: 'aardvark' })).toEqual([]);
    expect(app.gate.messages(TEAM, { search: 'zebra' })[0]).toMatchObject({ edited: true });
    app.memory.saveSummary({ groupId: TEAM, kind: 'rolling', content: 'about zebra', fromTs: m.timestamp - 1, toTs: m.timestamp + 1, lastSeq: 1, messageCount: 1, policyVersion: 1 });
    expect(app.ingest.ingest({ kind: 'delete', groupId: TEAM, id: 'e' })).toBe('deleted');
    expect(app.gate.messages(TEAM, { search: 'zebra' })).toEqual([]);
    expect(app.memory.summaries(TEAM)).toEqual([]);
  });

  it('bounds oversized payloads and ignores non-group chats', () => {
    const app = allowed();
    app.ingest.ingest(message({ text: 'x'.repeat(100_000) }));
    expect(texts(app)[0]!.length).toBe(MAX_MESSAGE_CHARS);
    expect(app.ingest.ingest(message({ groupId: ALICE }))).toBe('ignored');
  });

  it('treats search input as text, not FTS syntax', () => {
    const app = allowed();
    app.ingest.ingest(message({ text: 'meeting venue is the library' }));
    expect(app.gate.messages(TEAM, { search: 'venue" OR body:* NEAR(' })).toHaveLength(1);
    expect(app.gate.messages(TEAM, { search: '"""' })).toEqual([]);
  });

  it('applies retention and purges session-only raw messages', () => {
    const app = allowed();
    app.ingest.ingest(message({ text: 'old', timestamp: Date.now() - 40 * 86_400_000 }));
    app.ingest.ingest(message({ text: 'new' }));
    app.retention.sweep();
    expect(texts(app)).toEqual(['new']);
    app.permissions.update(TEAM, { persistentMemory: false });
    app.retention.purgeSessionOnly();
    expect(texts(app)).toEqual([]);
  });
});
