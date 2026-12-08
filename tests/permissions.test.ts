import { describe, expect, it } from 'vitest';
import { PermissionError } from '../src/errors.js';
import { ALICE, BOB, makeApp, ME_JID, message, TEAM, texts } from './helpers.js';

describe('default deny', () => {
  it('stores nothing and exposes nothing for a group that was never allowed', () => {
    const app = makeApp();
    expect(app.permissions.get(TEAM).enabled).toBe(false);
    expect(app.ingest.ingest(message({ text: 'secret plans' }))).toBe('denied');
    expect(app.db.$client.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 0 });
    expect(() => app.gate.messages(TEAM)).toThrow(PermissionError);
    expect(() => app.context.assemble({ groupId: TEAM })).toThrow(PermissionError);
    expect(() => app.tools.definitions(TEAM)).toThrow(PermissionError);
    expect(() => app.approvals.propose(TEAM, 'hi', 'claude')).toThrow(PermissionError);
  });

  it('allows a group read-only: sending and media off, approval required', () => {
    const app = makeApp();
    const { policy } = app.permissions.allow(TEAM);
    expect(policy).toMatchObject({ enabled: true, allowSending: false, readMedia: false, requireApproval: true });
    expect(app.ingest.ingest(message({ text: 'hello' }))).toBe('stored');
    expect(texts(app)).toEqual(['hello']);
  });

  it('denying a group blocks access to what was already stored', () => {
    const app = makeApp();
    app.permissions.allow(TEAM);
    app.ingest.ingest(message());
    app.permissions.deny(TEAM);
    expect(() => app.gate.messages(TEAM)).toThrow(PermissionError);
    expect(app.ingest.ingest(message())).toBe('denied');
  });

  it('pausing stops both ingestion and reading', () => {
    const app = makeApp();
    app.permissions.allow(TEAM);
    app.permissions.setPaused(TEAM, true);
    expect(app.ingest.ingest(message())).toBe('denied');
    expect(() => app.gate.messages(TEAM)).toThrow(/paused/);
    app.permissions.setPaused(TEAM, false);
    expect(app.ingest.ingest(message())).toBe('stored');
  });

  it('claude=false keeps messages local only', () => {
    const app = makeApp();
    app.permissions.allow(TEAM);
    app.ingest.ingest(message({ text: 'local only' }));
    app.permissions.update(TEAM, { allowClaudeResponses: false });
    expect(texts(app)).toEqual(['local only']);
    expect(() => app.context.assemble({ groupId: TEAM })).toThrow(PermissionError);
  });

  it('forgets unattended mode whenever sending is turned off', () => {
    const app = makeApp();
    app.permissions.allow(TEAM);
    app.permissions.update(TEAM, { allowSending: true, requireApproval: false });
    app.permissions.deny(TEAM);
    expect(app.permissions.get(TEAM)).toMatchObject({ allowSending: false, requireApproval: true });
    app.permissions.allow(TEAM);
    expect(app.permissions.update(TEAM, { requireApproval: false }).policy.requireApproval).toBe(true);
  });
});

describe('participants', () => {
  it('discards blocked participants at ingest and hides their earlier messages', () => {
    const app = makeApp();
    app.permissions.allow(TEAM);
    app.ingest.ingest(message({ senderId: BOB, text: 'bob earlier' }));
    app.ingest.ingest(message({ text: 'alice' }));
    app.permissions.update(TEAM, { blockedParticipants: ['+1 555 000 0002'] });
    expect(texts(app)).toEqual(['alice']);
    expect(app.ingest.ingest(message({ senderId: BOB }))).toBe('denied');
    expect(app.gate.messages(TEAM, { search: 'earlier' })).toEqual([]);
  });

  it('treats an allow list as exclusive, with "me" for your own messages', () => {
    const app = makeApp();
    app.permissions.allow(TEAM);
    app.permissions.update(TEAM, { allowedParticipants: [ALICE] });
    expect(app.ingest.ingest(message({ text: 'a' }))).toBe('stored');
    expect(app.ingest.ingest(message({ senderId: BOB }))).toBe('denied');
    expect(app.ingest.ingest(message({ senderId: ME_JID, fromMe: true }))).toBe('denied');
    app.permissions.update(TEAM, { allowedParticipants: [ALICE, 'me'] });
    expect(app.ingest.ingest(message({ senderId: ME_JID, fromMe: true, text: 'mine' }))).toBe('stored');
    expect(texts(app)).toEqual(['a', 'mine']);
  });

  it('blocks a participant across their LID and phone identities', () => {
    const app = makeApp();
    app.groups.upsert({ id: TEAM, participants: [{ id: '999@lid', altId: BOB }] });
    app.permissions.allow(TEAM);
    app.permissions.update(TEAM, { blockedParticipants: [BOB] });
    expect(app.ingest.ingest(message({ senderId: '999@lid' }))).toBe('denied');
    expect(app.ingest.ingest(message({ senderId: '999:12@lid' }))).toBe('denied');
  });

  it('never leaks a hidden message through a reply or reaction', () => {
    const app = makeApp();
    app.permissions.allow(TEAM);
    app.ingest.ingest(message({ id: 'bobs', senderId: BOB, senderName: 'Bob', text: 'bob confidential' }));
    app.ingest.ingest(message({ id: 'reply', quotedId: 'bobs', text: 'agreed' }));
    app.ingest.ingest({ kind: 'reaction', groupId: TEAM, id: 'reply', senderId: BOB, fromMe: false, emoji: '👍' });
    expect(app.gate.messages(TEAM).at(-1)).toMatchObject({ replyTo: { text: 'bob confidential' }, reactions: ['👍'] });
    app.permissions.update(TEAM, { blockedParticipants: [BOB] });
    const [only] = app.gate.messages(TEAM);
    expect(only).toMatchObject({ replyTo: 'unavailable', reactions: [] });
    expect(app.context.assemble({ groupId: TEAM }).text).not.toContain('confidential');
  });
});

describe('history limits', () => {
  const seed = () => {
    const app = makeApp();
    app.permissions.allow(TEAM);
    for (let i = 1; i <= 10; i++) app.ingest.ingest(message({ text: `item ${i} ${i <= 3 ? 'ancient' : 'recent'}`, timestamp: Date.now() - (20 - i) * 1000 }));
    return app;
  };

  it('restricts retrieval and search to the newest N messages', () => {
    const app = seed();
    app.permissions.update(TEAM, { historyLimit: 4 });
    expect(texts(app)).toHaveLength(4);
    expect(texts(app)[0]).toContain('item 7');
    expect(app.gate.messages(TEAM, { limit: 100 })).toHaveLength(4);
    expect(app.gate.messages(TEAM, { search: 'ancient' })).toEqual([]);
    expect(app.context.assemble({ groupId: TEAM, question: 'ancient' }).text).not.toContain('ancient');
  });

  it('a limit of zero exposes nothing', () => {
    const app = seed();
    app.permissions.update(TEAM, { historyLimit: 0 });
    expect(texts(app)).toEqual([]);
  });

  it('historicalAccess=false only exposes messages from after authorization', () => {
    const app = makeApp();
    app.permissions.allow(TEAM);
    app.permissions.update(TEAM, { historicalAccess: false });
    expect(app.ingest.ingest(message({ timestamp: Date.now() - 86_400_000 }))).toBe('denied');
    expect(app.ingest.ingest(message({ source: 'history', timestamp: Date.now() }))).toBe('denied');
    expect(app.ingest.ingest(message({ text: 'new', timestamp: Date.now() }))).toBe('stored');
    expect(texts(app)).toEqual(['new']);
  });
});

describe('content rules', () => {
  const image = () =>
    message({
      id: 'img',
      type: 'image',
      text: 'caption words',
      media: { mimetype: 'image/png', size: 10, fileName: 'plan.png' },
      mediaDescriptor: { kind: 'image', mediaKey: 'a2V5', directPath: '/v/x' },
    });

  it('keeps only the media type when media is disabled', () => {
    const app = makeApp();
    app.permissions.allow(TEAM);
    app.ingest.ingest(image());
    expect(app.db.$client.prepare('SELECT body, media, media_ref FROM messages').get()).toEqual({ body: '', media: null, media_ref: null });
    expect(() => app.gate.mediaRefs(TEAM, ['img'])).toThrow(PermissionError);
  });

  it('keeps encrypted metadata when media is enabled, and hides it again when disabled', () => {
    const app = makeApp();
    app.permissions.allow(TEAM);
    app.permissions.update(TEAM, { readMedia: true });
    app.ingest.ingest(image());
    expect(app.gate.messages(TEAM)[0]).toMatchObject({ text: 'caption words', media: { fileName: 'plan.png' } });
    const ref = app.gate.mediaRefs(TEAM, ['img'])[0]!;
    expect(ref.mediaRef.toString()).not.toContain('/v/x');
    app.permissions.update(TEAM, { readMedia: false });
    expect(app.gate.messages(TEAM)[0]).toMatchObject({ text: '', media: undefined });
  });

  it('removes links when disallowed, at ingest and at read time', () => {
    const app = makeApp();
    app.permissions.allow(TEAM);
    app.ingest.ingest(message({ text: 'see https://example.com/a?token=1' }));
    app.permissions.update(TEAM, { allowLinks: false });
    app.ingest.ingest(message({ text: 'and www.example.org/x' }));
    expect(texts(app)).toEqual(['see [link removed]', 'and [link removed]']);
  });
});

describe('narrowing access', () => {
  it('purges derived memory but keeps user notes', () => {
    const app = makeApp();
    app.permissions.allow(TEAM);
    app.memory.addRecord(TEAM, 'fact', 'bob said something', 'claude');
    app.memory.addRecord(TEAM, 'note', 'my own note', 'user');
    app.memory.addTask(TEAM, { title: 'a task' });
    const change = app.permissions.update(TEAM, { blockedParticipants: [BOB] });
    expect(change.purgedDerivedMemory).toBe(true);
    expect(app.memory.records(TEAM).map((r) => r.content)).toEqual(['my own note']);
    expect(app.memory.tasks(TEAM)).toEqual([]);
  });

  it('widening access keeps memory', () => {
    const app = makeApp();
    app.permissions.allow(TEAM);
    app.memory.addTask(TEAM, { title: 'a task' });
    expect(app.permissions.update(TEAM, { historyLimit: 500 }).purgedDerivedMemory).toBe(false);
    expect(app.memory.tasks(TEAM)).toHaveLength(1);
  });
});
