import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildPatch } from '../src/cli/commands/groups.js';
import { buildProgram } from '../src/cli/program.js';
import { normalizeParticipant } from '../src/permissions/identity.js';
import { denyPolicy } from '../src/permissions/policy.js';
import { ALICE, makeApp, message, TEAM, tempDir } from './helpers.js';

const root = resolve(import.meta.dirname, '..');

/** Runs the real CLI in a subprocess with no terminal attached. */
function wa(dir: string, ...args: string[]) {
  const env = { PATH: process.env.PATH, HOME: dir, WA_DATA_DIR: dir, NO_COLOR: '1', LOG_LEVEL: 'silent' };
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', ...args], { cwd: root, env, encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
}

describe('CLI', () => {
  it('defines every command', () => {
    const paths = buildProgram().commands.flatMap((c) => (c.commands.length ? c.commands.map((s) => `${c.name()} ${s.name()}`) : [c.name()]));
    expect(paths).toEqual(
      expect.arrayContaining([
        'connect', 'disconnect', 'status', 'reconnect', 'groups list', 'groups allow', 'groups deny', 'groups inspect',
        'permissions show', 'permissions set', 'permissions reset', 'watch', 'pause', 'ask', 'summarize', 'search', 'timeline',
        'memory show', 'memory search', 'memory clear', 'approvals list', 'approvals inspect', 'approvals approve', 'approvals reject',
        'audit', 'doctor', 'config show',
      ]),
    );
  });

  it('builds permission patches from options', () => {
    const current = { ...denyPolicy(TEAM), blockedParticipants: [ALICE] };
    expect(buildPatch(current, { history: '100', media: 'false', send: 'approval', unblock: ['+1 555 000 0001'] }, normalizeParticipant)).toEqual({
      historyLimit: 100,
      readMedia: false,
      allowSending: true,
      requireApproval: true,
      blockedParticipants: [],
    });
    expect(buildPatch(current, { send: 'allow' }, normalizeParticipant)).toEqual({ allowSending: true, requireApproval: false });
    expect(() => buildPatch(current, { send: 'yes' }, normalizeParticipant)).toThrow(/--send expects/);
    expect(() => buildPatch(current, { media: 'maybe' }, normalizeParticipant)).toThrow(/true or false/);
  });

  it('requires confirmation for sensitive operations and works end to end', () => {
    const dir = tempDir();
    const app = makeApp({ dir });
    app.close();

    const refused = wa(dir, 'groups', 'allow', 'project');
    expect(refused.code).toBe(1);
    expect(refused.out).toMatch(/Confirmation required/);
    expect(wa(dir, 'groups', 'allow', 'project', '--yes').code).toBe(0);
    expect(wa(dir, 'permissions', 'set', 'project', '--history', '50', '--send', 'approval').code).toBe(1);
    expect(wa(dir, 'permissions', 'set', 'project', '--history', '50', '--send', 'approval', '--yes').out).toMatch(/50 messages/);

    const scripted = wa(dir, 'permissions', 'set', 'project', '--send', 'allow', '--yes');
    expect(scripted.code).toBe(1);
    expect(scripted.out).toMatch(/interactive terminal/);

    const seeded = makeApp({ dir });
    seeded.ingest.ingest(message({ text: 'meeting venue is \x1b[2Jthe library' }));
    seeded.close();

    const found = wa(dir, 'search', 'meeting venue');
    expect(found.out).toContain('meeting venue is the library');
    expect(found.out).not.toContain('\x1b');

    const proposed = wa(dir, 'propose', 'project', 'On my way');
    const id = /Queued as (\w+)/.exec(proposed.out)![1]!;
    expect(wa(dir, 'approvals', 'inspect', id).out).toMatch(/Destination\s+Project Team[\s\S]*On my way/);
    const unconfirmed = wa(dir, 'approvals', 'approve', id);
    expect(unconfirmed.code).toBe(1);
    expect(unconfirmed.out).toMatch(/interactive terminal/);
    expect(wa(dir, 'approvals', 'approve', id, '--yes').code).toBe(1);
    expect(wa(dir, 'approvals', 'list').out).toContain('pending');

    expect(wa(dir, 'memory', 'add', 'project', 'project deadline is Friday').code).toBe(0);
    expect(wa(dir, 'memory', 'search', 'deadline').out).toContain('Friday');
    expect(wa(dir, 'audit').out).toMatch(/permissions\.set/);
    expect(wa(dir, 'context', 'family').out).toMatch(/not authorized/);
  }, 90_000);
});
