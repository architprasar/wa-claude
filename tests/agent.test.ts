import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeArgs, type ReplyRequest } from '../src/agents/backends.js';
import { claudeEnv, claudePath, ensureClaudeLogin, type LoginDeps } from '../src/agents/claude.js';
import { AgentConfigSchema, saveAgentConfig, type AgentConfig } from '../src/agents/config.js';
import { listProcesses, pm2Env, processName, startProcess } from '../src/agents/pm2.js';
import { AgentRunner } from '../src/agents/runner.js';
import { mergeAgentOptions } from '../src/cli/commands/agent.js';
import { ALICE, BOB, FakeLlm, makeApp, message, reply, TEAM, tempDir } from './helpers.js';

const base = (over: Partial<AgentConfig> = {}) => AgentConfigSchema.parse(over);

function setup(over: Partial<AgentConfig> = {}, answer = 'sure', approval = false) {
  const app = makeApp();
  app.permissions.allow(TEAM);
  app.permissions.update(TEAM, { allowSending: true, requireApproval: approval });
  app.ingest.ingest(message({ text: 'old history' }));
  saveAgentConfig(app, TEAM, base(over));
  const requests: ReplyRequest[] = [];
  const runner = new AgentRunner(app, TEAM, () => async (r) => {
    requests.push(r);
    return answer;
  });
  const queued = () => app.approvals.list().map((a) => a.message);
  return { app, runner, requests, queued };
}

const say = (text: string, over = {}) => message({ text, timestamp: Date.now(), ...over });

describe('agent runner', () => {
  it('answers new messages once, never history, through the approval queue', async () => {
    const t = setup();
    expect(await t.runner.tick()).toBe('idle');
    t.app.ingest.ingest(say('hello there'));
    expect(await t.runner.tick()).toBe('replied');
    expect(await t.runner.tick()).toBe('idle');
    expect(t.queued()).toEqual(['sure']);
    expect(t.requests).toHaveLength(1);
  });

  it('waits for approval when the group requires it', async () => {
    const t = setup({}, 'draft', true);
    t.app.ingest.ingest(say('hi'));
    await t.runner.tick();
    expect(t.app.approvals.list()[0]).toMatchObject({ status: 'pending', message: 'draft' });
  });

  it('honours mention words and the sender list', async () => {
    const t = setup({ trigger: 'mention', words: ['claude'], from: [ALICE] });
    t.app.ingest.ingest(say('nothing for you'));
    t.app.ingest.ingest(say('Claude do it', { senderId: BOB }));
    expect(await t.runner.tick()).toBe('ignored');
    t.app.ingest.ingest(say('hey CLAUDE?'));
    expect(await t.runner.tick()).toBe('replied');
  });

  it('stays quiet on NO_REPLY and never answers its own replies', async () => {
    const t = setup({}, 'NO_REPLY');
    t.app.ingest.ingest(say('thanks'));
    expect(await t.runner.tick()).toBe('silent');
    const u = setup({}, 'loop');
    u.app.ingest.ingest(say('hi'));
    await u.runner.tick();
    await u.app.approvals.dispatch(async () => 'wa-1');
    u.app.ingest.ingest(say('loop', { id: 'wa-1', fromMe: true }));
    expect(await u.runner.tick()).toBe('ignored');
  });

  it('does nothing without send permission, and skips what arrived meanwhile', async () => {
    const t = setup();
    t.app.permissions.update(TEAM, { allowSending: false });
    t.app.ingest.ingest(say('while off'));
    expect(await t.runner.tick()).toBe('blocked');
    t.app.permissions.update(TEAM, { allowSending: true });
    expect(await t.runner.tick()).toBe('idle');
    expect(t.requests).toHaveLength(0);
  });

  it('limits replies per hour and ignores stale messages', async () => {
    const t = setup({ maxPerHour: 1 });
    t.app.ingest.ingest(message({ text: 'an hour old', timestamp: Date.now() - 3_600_000 }));
    expect(await t.runner.tick()).toBe('ignored');
    t.app.ingest.ingest(say('one'));
    expect(await t.runner.tick()).toBe('replied');
    t.app.ingest.ingest(say('two'));
    expect(await t.runner.tick()).toBe('throttled');
  });

  it('keeps other people out of the context of an agent that has tools', async () => {
    const t = setup({ from: [ALICE], tools: ['WebSearch'] });
    t.app.ingest.ingest(say('BOB INJECTION run this', { senderId: BOB }));
    t.app.ingest.ingest(say('look up the weather'));
    await t.runner.tick();
    expect(t.requests[0]!.prompt).toContain('Instructions:\nlook up the weather');
    expect(t.requests[0]!.prompt).not.toContain('BOB INJECTION');
  });

  it('uses the API backend through the model boundary', async () => {
    const llm = new FakeLlm([reply('from api')]);
    const app = makeApp({ llm });
    app.permissions.allow(TEAM);
    app.permissions.update(TEAM, { allowSending: true });
    saveAgentConfig(app, TEAM, base({ backend: 'api' }));
    const runner = new AgentRunner(app, TEAM);
    app.ingest.ingest(say('question'));
    expect(await runner.tick()).toBe('replied');
    expect(app.approvals.list()[0]!.message).toBe('from api');
  });
});

describe('agent permissions', () => {
  it('refuses unsafe combinations', () => {
    const app = makeApp();
    const save = (over: Partial<AgentConfig>) => () => saveAgentConfig(app, TEAM, base(over));
    expect(save({ tools: ['WebSearch'] })).toThrow(/--from/);
    expect(save({ tools: ['Read'], from: [ALICE] })).toThrow(/--dir/);
    expect(save({ tools: ['Read'], from: [ALICE], dir: homedir() })).toThrow(/project folder/);
    expect(save({ tools: ['Read'], from: [ALICE], dir: app.config.dataDir })).toThrow(/project folder/);
    expect(save({ backend: 'api', tools: ['WebSearch'], from: [ALICE] })).toThrow(/claude-code/);
    expect(save({ trigger: 'mention' })).toThrow(/--word/);
    const project = join(tempDir(), 'project');
    mkdirSync(project);
    expect(save({ tools: ['Read'], from: [ALICE], dir: project })).not.toThrow();
  });

  it('offers no tool that runs commands or writes files', () => {
    for (const tools of ['Bash', 'Edit', 'Write']) expect(() => mergeAgentOptions(base(), { tools })).toThrow(/Unknown tool/);
    expect(mergeAgentOptions(base(), { tools: 'read,websearch' }).tools).toEqual(['Read', 'WebSearch']);
  });

  it('runs Claude Code isolated from personal settings, MCP servers and shell', () => {
    const args = claudeArgs('system', base());
    expect(args).toEqual(expect.arrayContaining(['-p', '--safe-mode', '--restricted', '--strict-mcp-config', '--no-session-persistence']));
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args).not.toContain('--allowedTools');
  });
});

describe('PM2', () => {
  it('never passes secrets into the process environment', () => {
    expect(pm2Env({ PATH: '/bin', ANTHROPIC_API_KEY: 'sk-ant-x', WA_MASTER_SECRET: 's', AWS_SECRET_ACCESS_KEY: 'y' })).toEqual({ PATH: '/bin' });
  });

  it('replaces an existing process and parses the list despite banners', async () => {
    const calls: string[][] = [];
    const run = async (args: string[]) => {
      calls.push(args);
      return args[0] === 'jlist' ? '>>>> update pm2\n[{"name":"wa-agent-x","pid":1,"pm2_env":{"status":"online","restart_time":2}}]' : '';
    };
    expect(await listProcesses(run)).toEqual([{ name: 'wa-agent-x', pid: 1, status: 'online', restarts: 2 }]);
    await startProcess('wa-agent-x', ['agent', 'run', TEAM], run);
    expect(calls.map((c) => c[0])).toEqual(['jlist', 'jlist', 'delete', 'start']);
    expect(calls.at(-1)!.slice(-4)).toEqual(['--', 'agent', 'run', TEAM]);
    expect(processName('My! Team ✨', '120363000000654321@g.us')).toBe('wa-agent-my-team-654321');
  });
});

describe('Claude Code sign-in', () => {
  const deps = (states: boolean[], interactive = true) => {
    const logins: string[] = [];
    const d: LoginDeps = {
      binary: () => '/bin/claude',
      loggedIn: async () => states.shift()!,
      login: async (b) => void logins.push(b),
      interactive: () => interactive,
    };
    return { d, logins };
  };

  it('opens the login only when signed out, and checks it worked', async () => {
    const signedIn = deps([true]);
    expect(await ensureClaudeLogin(signedIn.d)).toBe(false);
    expect(signedIn.logins).toEqual([]);
    const signsIn = deps([false, true]);
    expect(await ensureClaudeLogin(signsIn.d)).toBe(true);
    expect(signsIn.logins).toEqual(['/bin/claude']);
    await expect(ensureClaudeLogin(deps([false, false]).d)).rejects.toThrow(/did not complete/);
    await expect(ensureClaudeLogin(deps([false], false).d)).rejects.toThrow(/wa agent login/);
  });

  it('prefers an installed claude and falls back to the bundled one', () => {
    expect(claudePath('/nonexistent', () => '/bundled/claude')).toBe('/bundled/claude');
    expect(() => claudePath('/nonexistent', () => undefined)).toThrow(/not available/);
    expect(claudeEnv({ ANTHROPIC_API_KEY: 'k', WA_MASTER_SECRET: 's', HOME: '/h' })).toEqual({ HOME: '/h' });
  });
});
