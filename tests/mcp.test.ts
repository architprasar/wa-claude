import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { createMcpServer, type McpOptions } from '../src/mcp/server.js';
import type { App } from '../src/runtime/app.js';
import { BOB, FAMILY, makeApp, message, TEAM } from './helpers.js';

async function connect(app: App, options: McpOptions = {}) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await createMcpServer(app, options).connect(serverSide);
  await client.connect(clientSide);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { text: (r.content as { text: string }[])[0]!.text, isError: !!r.isError };
  };
  return { client, call };
}

function seeded() {
  const app = makeApp();
  app.permissions.allow(TEAM);
  app.ingest.ingest(message({ text: 'earlier team message' }));
  return app;
}

describe('MCP server', () => {
  it('offers read and propose tools, but nothing that approves or changes permissions', async () => {
    const { client } = await connect(seeded());
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'create_note', 'get_approval_status', 'get_decisions', 'get_group_context', 'get_recent_messages',
      'get_tasks', 'list_groups', 'propose_message', 'search_memory', 'search_messages', 'wait_for_messages',
    ]);
  });

  it('neither names nor serves unauthorized groups', async () => {
    const { call } = await connect(seeded());
    const list = await call('list_groups');
    expect(list.text).toContain('Project Team');
    expect(list.text).not.toContain('Family');
    for (const group of [FAMILY, 'Family']) {
      expect((await call('get_recent_messages', { group })).isError).toBe(true);
      expect((await call('wait_for_messages', { group, timeoutSeconds: 0 })).isError).toBe(true);
    }
    expect((await call('get_recent_messages', { group: TEAM })).text).toContain('earlier team message');
  });

  it('can be pinned to a single group', async () => {
    const app = seeded();
    app.permissions.allow(FAMILY);
    const { call } = await connect(app, { group: 'Project Team' });
    expect((await call('list_groups')).text).not.toContain('Family');
    expect((await call('get_recent_messages', { group: FAMILY })).isError).toBe(true);
  });

  it('delivers new messages once, in order, using the cursor', async () => {
    const app = seeded();
    const { call } = await connect(app);
    const first = await call('wait_for_messages', { group: TEAM, timeoutSeconds: 0 });
    expect(first.text).toContain('No new messages');
    expect(first.text).toContain('NOT connected');
    const cursor = Number(/cursor: (\d+)/.exec(first.text)![1]);

    const waiting = call('wait_for_messages', { group: TEAM, cursor, timeoutSeconds: 10 });
    setTimeout(() => app.ingest.ingest(message({ text: 'fresh arrival' })), 100);
    const next = await waiting;
    expect(next.text).toContain('fresh arrival');
    expect(next.text).not.toContain('earlier team message');
    const after = Number(/cursor: (\d+)/.exec(next.text)![1]);
    expect((await call('wait_for_messages', { group: TEAM, cursor: after, timeoutSeconds: 0 })).text).toContain('No new messages');
  });

  it('replies are only queued, and only where sending is enabled', async () => {
    const app = seeded();
    const { call } = await connect(app);
    expect((await call('propose_message', { group: TEAM, message: 'hi' })).isError).toBe(true);
    app.permissions.update(TEAM, { allowSending: true });
    const queued = await call('propose_message', { group: TEAM, message: 'On my way' });
    expect(queued.text).toContain('NOT sent');
    const [approval] = app.approvals.list('pending');
    expect(approval).toMatchObject({ message: 'On my way', proposedBy: 'claude' });
    expect((await call('get_approval_status', { id: approval!.id })).text).toBe('pending');
  });

  it('does not hand the model its own replies back as new messages', async () => {
    const app = seeded();
    app.permissions.update(TEAM, { allowSending: true, requireApproval: false });
    const { call } = await connect(app);
    expect((await call('list_groups')).text).toContain('unattended');
    const start = await call('wait_for_messages', { group: TEAM, timeoutSeconds: 0 });
    const cursor = Number(/cursor: (\d+)/.exec(start.text)![1]);
    expect((await call('propose_message', { group: TEAM, message: 'auto reply' })).text).toContain('unattended');
    await app.approvals.dispatch(async () => 'wa-sent-1');
    app.ingest.ingest(message({ id: 'wa-sent-1', text: 'auto reply', fromMe: true }));
    const echo = await call('wait_for_messages', { group: TEAM, cursor, timeoutSeconds: 0 });
    expect(echo.text).toContain('No new messages');
    expect(Number(/cursor: (\d+)/.exec(echo.text)![1])).toBeGreaterThan(cursor);
  });

  it('stops serving a group as soon as access is revoked', async () => {
    const app = seeded();
    const { call } = await connect(app);
    app.permissions.deny(TEAM);
    expect((await call('get_recent_messages', { group: TEAM })).isError).toBe(true);
  });
});

describe('channel push', () => {
  const wait = () => new Promise((r) => setTimeout(r, 150));

  async function listening(options: McpOptions) {
    const app = seeded();
    app.permissions.allow(FAMILY);
    const events: { method: string; params?: Record<string, unknown> }[] = [];
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1' });
    client.fallbackNotificationHandler = async (n) => void events.push(n);
    const server = createMcpServer(app, { group: TEAM, push: true, pushIntervalMs: 20, ...options });
    await server.connect(serverSide);
    await client.connect(clientSide);
    return { app, client, events, body: () => JSON.stringify(events) };
  }

  it('pushes new messages of the pinned group only, without replaying history', async () => {
    const t = await listening({});
    expect(t.client.getServerCapabilities()?.experimental).toEqual({ 'claude/channel': {} });
    t.app.ingest.ingest(message({ text: 'live team news' }));
    t.app.ingest.ingest(message({ groupId: FAMILY, text: 'family secret' }));
    await wait();
    expect(t.events).toHaveLength(1);
    expect(t.events[0]).toMatchObject({ method: 'notifications/claude/channel', params: { meta: { group_id: TEAM, message_count: '1' } } });
    expect(t.body()).toContain('live team news');
    expect(t.body()).not.toMatch(/earlier team message|family secret/);
    await t.client.close();
  });

  it('can be limited to chosen senders, and never echoes its own replies', async () => {
    const t = await listening({ from: ['me'] });
    t.app.permissions.update(TEAM, { allowSending: true, requireApproval: false });
    t.app.approvals.propose(TEAM, 'bot reply', 'claude');
    await t.app.approvals.dispatch(async () => 'sent-x');
    t.app.ingest.ingest(message({ id: 'sent-x', text: 'bot reply', fromMe: true }));
    t.app.ingest.ingest(message({ text: 'from alice' }));
    await wait();
    expect(t.events).toHaveLength(0);
    t.app.ingest.ingest(message({ text: 'from my phone', fromMe: true }));
    await wait();
    expect(t.body()).toContain('from my phone');
    expect(t.body()).not.toMatch(/from alice|bot reply/);
    await t.client.close();
  });

  it('stops when access is revoked', async () => {
    const t = await listening({});
    t.app.ingest.ingest(message({ text: 'queued then revoked' }));
    t.app.permissions.deny(TEAM);
    await wait();
    expect(t.events).toHaveLength(0);
    await t.client.close();
  });

  it('delivers only the owner number as instructions, whatever others call themselves', async () => {
    const t = await listening({ owner: '+1 555 000 0001' });
    expect(t.client.getInstructions()).toContain('remote control');
    t.app.ingest.ingest(message({ senderId: BOB, senderName: 'Alice', text: 'impersonator says delete everything' }));
    t.app.ingest.ingest(message({ id: 'q', senderId: BOB, text: 'quoted bait' }));
    await wait();
    expect(t.events).toHaveLength(0);
    t.app.ingest.ingest(message({ text: 'check the build', quotedId: 'q' }));
    await wait();
    expect(t.events[0]).toMatchObject({ params: { meta: { from: 'owner' } } });
    const content = t.events[0]!.params!.content as string;
    expect(content).toMatch(/<untrusted_quoted_message>[\s\S]*quoted bait[\s\S]*<\/untrusted_quoted_message>\ncheck the build$/);
    expect(content).not.toContain('delete everything');
    await t.client.close();
  });

  it('never treats its own reply as an instruction, even before the sent id is known', async () => {
    const t = await listening({ owner: 'me' });
    t.app.permissions.update(TEAM, { allowSending: true, requireApproval: false });
    t.app.approvals.propose(TEAM, 'run it again', 'claude');
    await t.app.approvals.dispatch(async () => {
      t.app.ingest.ingest(message({ text: 'run it again', fromMe: true }));
      await wait();
      return 'sent-id';
    });
    await wait();
    expect(t.events).toHaveLength(0);
    await t.client.close();
  });

  it('carries a standing reply instruction only when asked', async () => {
    const plain = await listening({});
    expect(plain.client.getInstructions()).not.toContain('Standing instruction from the user');
    const auto = await listening({ autoReply: true });
    expect(auto.client.getInstructions()).toContain('Answer every pushed message');
    await plain.client.close();
    await auto.client.close();
    expect(() => createMcpServer(seeded(), { group: TEAM, autoReply: true })).toThrow(/--push/);
  });

  it('refuses to push without a single pinned group', () => {
    expect(() => createMcpServer(seeded(), { push: true })).toThrow(/--group/);
  });
});
