import { statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/index.js';
import { makeApp, message, TEAM, tempDir } from './helpers.js';

const names = (db: ReturnType<typeof openDatabase>, type: string) =>
  (db.$client.prepare('SELECT name FROM sqlite_master WHERE type = ?').all(type) as { name: string }[]).map((r) => r.name);

describe('migrations', () => {
  it('create every table, index and FTS trigger on an empty database', () => {
    const db = openDatabase(':memory:');
    expect(names(db, 'table')).toEqual(
      expect.arrayContaining([
        'groups', 'participants', 'messages', 'messages_fts', 'group_permissions', 'memory_records', 'conversation_summaries',
        'tasks', 'decisions', 'pending_approvals', 'audit_logs', 'app_settings', 'wa_auth',
      ]),
    );
    expect(names(db, 'index')).toEqual(expect.arrayContaining(['messages_group_ts_idx', 'messages_sender_idx', 'messages_group_msg_idx']));
    expect(names(db, 'trigger').sort()).toEqual(['messages_fts_delete', 'messages_fts_insert', 'messages_fts_update']);
    db.$client.close();
  });

  it('are idempotent and keep data across reopen, in a private file', () => {
    const path = join(tempDir(), 'db.sqlite');
    const first = openDatabase(path);
    first.$client.prepare("INSERT INTO app_settings VALUES ('k', 'v')").run();
    first.$client.close();
    const second = openDatabase(path);
    expect(second.$client.prepare('SELECT value FROM app_settings').get()).toEqual({ value: 'v' });
    expect(statSync(path).mode & 0o077).toBe(0);
    second.$client.close();
  });

  it('keeps permissions and messages across application restarts', () => {
    const dir = tempDir();
    const first = makeApp({ dir });
    first.permissions.allow(TEAM);
    first.ingest.ingest(message({ text: 'persisted' }));
    first.close();
    const second = makeApp({ dir });
    expect(second.gate.messages(TEAM).map((m) => m.text)).toEqual(['persisted']);
    expect(second.gate.messages(TEAM, { search: 'persisted' })).toHaveLength(1);
  });
});
