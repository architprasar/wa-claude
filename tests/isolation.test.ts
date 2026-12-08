import { describe, expect, it } from 'vitest';
import { TOOL_NAMES } from '../src/tools/registry.js';
import { FakeLlm, FAMILY, makeApp, message, reply, TEAM, toolUse } from './helpers.js';

function seeded(llm = new FakeLlm()) {
  const app = makeApp({ llm });
  app.permissions.allow(TEAM);
  app.permissions.allow(FAMILY);
  app.ingest.ingest(message({ id: 'same-id', text: 'teamword budget meeting' }));
  app.ingest.ingest(message({ id: 'same-id', groupId: FAMILY, text: 'familyword dinner meeting' }));
  app.memory.addRecord(TEAM, 'fact', 'teamfact meeting', 'claude');
  app.memory.addRecord(FAMILY, 'fact', 'familyfact meeting', 'claude');
  app.memory.addDecision(FAMILY, { decision: 'familydecision' });
  app.memory.addTask(FAMILY, { title: 'familytask' });
  return app;
}

describe('group isolation', () => {
  it('scopes messages, search, memory and context to one group', () => {
    const app = seeded();
    expect(app.gate.messages(TEAM, { search: 'meeting' }).map((m) => m.text)).toEqual(['teamword budget meeting']);
    expect(app.memory.search(TEAM, 'meeting').map((r) => r.text)).toEqual(['[fact] teamfact meeting']);
    expect(app.context.assemble({ groupId: TEAM, question: 'meeting familyword' }).text).not.toMatch(/family/);
  });

  it('every tool stays inside the group the application bound it to', async () => {
    const calls = [
      toolUse('search_messages', { query: 'familyword meeting' }),
      toolUse('get_recent_messages'),
      toolUse('get_group_context'),
      toolUse('search_memory', { query: 'familyfact familytask meeting' }),
      toolUse('get_tasks'),
      toolUse('get_decisions'),
      toolUse('summarize_conversation'),
    ];
    const llm = new FakeLlm([reply(...calls), reply('summary of team'), reply('done')]);
    const app = seeded(llm);
    await app.intelligence.ask(TEAM, 'what about meetings?');
    expect(llm.transcript()).toContain('teamword');
    // The model's own inputs mention these words; no tool result or context may.
    const sentByApp = llm.requests.flatMap((r) => r.messages.filter((m) => m.role === 'user'));
    expect(JSON.stringify(sentByApp)).not.toMatch(/familyword|familyfact|familytask|familydecision|dinner/);
  });

  it('rejects attempts to name another group in tool input', async () => {
    const app = seeded();
    for (const name of TOOL_NAMES) {
      const result = await app.tools.execute(name, { groupId: FAMILY, query: 'x', content: 'x', message: 'x' }, { groupId: TEAM, notesCreated: 0, proposals: [] });
      expect(result.isError, name).toBe(true);
      expect(result.content).not.toMatch(/familyword/);
    }
  });

  it('memory deletion cannot reach into another group', () => {
    const app = seeded();
    const family = app.memory.records(FAMILY)[0]!;
    expect(app.memory.delete(TEAM, 'record', family.id)).toBe(false);
    app.memory.clear(TEAM);
    expect(app.memory.records(FAMILY)).toHaveLength(1);
    expect(app.memory.records(TEAM)).toHaveLength(0);
  });

  it('switching to session-only deletes what was saved to disk', () => {
    const app = seeded();
    app.permissions.update(TEAM, { persistentMemory: false });
    const rows = app.db.$client.prepare('SELECT COUNT(*) AS n FROM memory_records WHERE group_id = ?').get(TEAM);
    expect(rows).toEqual({ n: 0 });
    expect(app.memory.records(FAMILY)).toHaveLength(1);
  });

  it('session-only memory never reaches disk', () => {
    const app = seeded();
    app.permissions.update(TEAM, { persistentMemory: false });
    app.memory.addRecord(TEAM, 'note', 'ephemeral note', 'user');
    expect(app.memory.records(TEAM).map((r) => r.content)).toEqual(['ephemeral note']);
    const onDisk = app.db.$client.prepare('SELECT content FROM memory_records').all();
    expect(JSON.stringify(onDisk)).not.toContain('ephemeral');
  });
});
