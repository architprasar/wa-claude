import { resolve } from 'node:path';
import { ensureClaudeLogin } from '../../agents/claude.js';
import { AGENT_TOOLS, configuredAgents, getAgentConfig, saveAgentConfig, AgentConfigSchema, checkAgentConfig, type AgentConfig } from '../../agents/config.js';
import { CONNECTION_PROCESS, listProcesses, pm2, pm2Interactive, processName, startProcess } from '../../agents/pm2.js';
import { AgentRunner } from '../../agents/runner.js';
import { UserError } from '../../errors.js';
import type { Group } from '../../groups/groups.js';
import type { App } from '../../runtime/app.js';
import { ServiceLock } from '../../runtime/lock.js';
import { hasSession } from '../../whatsapp/auth-state.js';
import { c, confirm, name, ok, out, table, warn } from '../ui.js';

export interface AgentSetOptions {
  backend?: string;
  trigger?: string;
  word?: string[];
  clearWords?: boolean;
  from?: string[];
  clearFrom?: boolean;
  tools?: string;
  dir?: string;
  model?: string;
  persona?: string;
  maxPerHour?: string;
}

export function mergeAgentOptions(current: AgentConfig, o: AgentSetOptions): AgentConfig {
  const tools =
    o.tools === undefined
      ? current.tools
      : o.tools === 'none'
        ? []
        : o.tools.split(',').map((t) => {
            const match = AGENT_TOOLS.find((known) => known.toLowerCase() === t.trim().toLowerCase());
            if (!match) throw new UserError(`Unknown tool "${t.trim()}". Available: ${AGENT_TOOLS.join(', ')} (or "none").`);
            return match;
          });
  const merged = {
    ...current,
    ...(o.backend ? { backend: o.backend } : {}),
    ...(o.trigger ? { trigger: o.trigger } : {}),
    words: [...new Set([...(o.clearWords ? [] : current.words), ...(o.word ?? [])])],
    from: [...new Set([...(o.clearFrom ? [] : current.from), ...(o.from ?? [])])],
    tools: [...new Set(tools)],
    ...(o.dir ? { dir: resolve(o.dir) } : {}),
    ...(o.model ? { model: o.model === 'default' ? null : o.model } : {}),
    ...(o.persona !== undefined ? { persona: o.persona || null } : {}),
    ...(o.maxPerHour ? { maxPerHour: Number(o.maxPerHour) } : {}),
  };
  const parsed = AgentConfigSchema.safeParse(merged);
  if (!parsed.success) throw new UserError(`Invalid option: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
  return parsed.data;
}

function show(app: App, g: Group): void {
  const config = getAgentConfig(app, g.id);
  const p = app.permissions.get(g.id);
  out(`${c.bold(name(g.name))}  ${c.dim(processName(g.name, g.id))}`);
  if (!config) {
    out('  No agent configured. Use "wa agent set".');
    return;
  }
  const rows: [string, string][] = [
    ['Backend', config.backend === 'api' ? 'Anthropic API' : 'Claude Code login'],
    ['Answers', config.trigger === 'all' ? 'every message' : `messages containing ${config.words.join(', ')}`],
    ['From', config.from.length ? config.from.join(', ') : 'anyone visible in the group'],
    ['Tools', config.tools.length ? c.yellow(config.tools.join(', ')) : 'none (chat only)'],
    ['Folder', config.dir ?? '—'],
    ['Model', config.model ?? 'default'],
    ['Persona', config.persona ? name(config.persona) : '—'],
    ['Replies per hour', String(config.maxPerHour)],
    ['Sending', !p.allowSending ? c.red('off — the agent cannot reply') : p.requireApproval ? 'waits for your approval' : c.yellow('without approval')],
  ];
  for (const [k, v] of rows) out(`  ${k.padEnd(16)}  ${v}`);
}

export async function setAgent(app: App, ref: string, options: AgentSetOptions): Promise<void> {
  const g = app.groups.resolve(ref);
  if (!app.permissions.get(g.id).enabled) throw new UserError(`Allow the group first: wa groups allow "${name(g.name)}"`);
  const current = getAgentConfig(app, g.id) ?? AgentConfigSchema.parse({});
  const next = checkAgentConfig(app, mergeAgentOptions(current, options));
  const widens = next.tools.some((t) => !current.tools.includes(t)) || (next.tools.length > 0 && (next.dir !== current.dir || next.from.some((f) => !current.from.includes(f))));
  if (widens) {
    // No --yes: giving tools to an unattended agent is a decision for a person.
    if (!process.stdin.isTTY) throw new UserError('Granting agent tools requires you, at an interactive terminal.');
    warn(`WhatsApp messages from ${next.from.join(', ')} will drive ${next.tools.join(', ')}${next.dir ? ` in ${next.dir}` : ''}, unattended.`);
    await confirm('Allow this?', false);
  }
  saveAgentConfig(app, g.id, next);
  ok('Agent saved.');
  show(app, g);
}

export function showAgent(app: App, ref: string): void {
  show(app, app.groups.resolve(ref));
}

function targets(app: App, refs: string[], all: boolean | undefined): Group[] {
  if (all) refs = configuredAgents(app);
  if (!refs.length) throw new UserError('Name at least one group, or use --all for every configured agent.');
  return refs.map((r) => app.groups.resolve(r));
}

export async function deploy(app: App, refs: string[], options: { all?: boolean }): Promise<void> {
  const groups = targets(app, refs, options.all);
  // Check everything before starting anything.
  for (const g of groups) {
    const label = name(g.name);
    app.gate.requireAi(g.id);
    if (!app.permissions.get(g.id).allowSending) {
      throw new UserError(`${label}: sending is off. Run: wa permissions set "${label}" --send approval   (or allow)`);
    }
    const config = getAgentConfig(app, g.id) ?? saveAgentConfig(app, g.id, AgentConfigSchema.parse({}));
    checkAgentConfig(app, config);
    if (config.backend === 'api' && app.config.apiKeySource === 'none') {
      warn(`${label} uses the API backend but no key is stored. Run "wa setup" (shell variables are not passed to PM2).`);
    }
  }
  if (!hasSession(app.db, app.config.masterSecret)) throw new UserError('Link WhatsApp first: wa connect');
  if (groups.some((g) => getAgentConfig(app, g.id)?.backend === 'claude-code')) await ensureClaudeLogin(undefined, out);

  const processes = await listProcesses();
  if (!processes.some((p) => p.name === CONNECTION_PROCESS && p.status === 'online')) {
    const lock = new ServiceLock(app.config.dataDir);
    const holder = lock.holder();
    if (holder) {
      process.kill(holder, 'SIGTERM');
      for (let i = 0; i < 50 && lock.holder(); i++) await new Promise((r) => setTimeout(r, 200));
    }
    await startProcess(CONNECTION_PROCESS, ['connect', '--service']);
    ok(`Started ${CONNECTION_PROCESS} (the WhatsApp connection).`);
  }
  for (const g of groups) {
    await startProcess(processName(g.name, g.id), ['agent', 'run', g.id]);
    app.audit.record({ actor: 'user', action: 'agent.deploy', groupId: g.id });
    ok(`Deployed ${processName(g.name, g.id)} for ${name(g.name)}.`);
  }
  out(c.dim('To start again after a reboot: wa agent boot'));
}

export async function stopAgents(app: App, refs: string[], options: { all?: boolean }): Promise<void> {
  const running = new Set((await listProcesses()).map((p) => p.name));
  const names = options.all
    ? [...running].filter((n) => n.startsWith('wa-agent-') || n === CONNECTION_PROCESS)
    : targets(app, refs, false).map((g) => processName(g.name, g.id));
  if (!names.length) out('Nothing is deployed.');
  for (const n of names) {
    if (!running.has(n)) {
      out(`${n} is not deployed.`);
      continue;
    }
    await pm2(['delete', n]);
    ok(`Removed ${n}.`);
  }
}

export async function agentStatus(app: App): Promise<void> {
  const ids = configuredAgents(app);
  if (!ids.length) {
    out('No agents configured. Use "wa agent set <group>".');
    return;
  }
  const processes = await listProcesses().catch(() => undefined);
  const state = (n: string) => {
    if (!processes) return c.dim('pm2 unavailable');
    const p = processes.find((x) => x.name === n);
    if (!p) return c.dim('not deployed');
    return `${p.status === 'online' ? c.green(p.status) : c.red(p.status)}${p.restarts ? c.dim(` (${p.restarts} restarts)`) : ''}`;
  };
  table(
    ['Group', 'Process', 'State', 'Backend', 'Tools'],
    ids.map((id) => {
      const config = getAgentConfig(app, id)!;
      const n = processName(app.groups.name(id), id);
      return [name(app.groups.name(id)), n, state(n), config.backend, config.tools.join(',') || '—'];
    }),
  );
  out(`${CONNECTION_PROCESS}: ${state(CONNECTION_PROCESS)}`);
}

export function agentLogs(app: App, ref: string): Promise<void> {
  const g = app.groups.resolve(ref);
  return pm2Interactive(['logs', processName(g.name, g.id), '--lines', '50']);
}

export async function agentLogin(): Promise<void> {
  ok((await ensureClaudeLogin(undefined, out)) ? 'Signed in to Claude Code.' : 'Claude Code is already signed in.');
}

/** Remembers the running processes and sets PM2 to start at login. */
export async function agentBoot(): Promise<void> {
  await pm2(['save']);
  ok('Saved the running processes.');
  out('If PM2 prints a "sudo" command below, run it once to finish.');
  await pm2Interactive(['startup']);
}

/** The worker PM2 runs. Logs say what happened, never what was said. */
export async function runAgent(app: App, ref: string, intervalMs = 3000): Promise<void> {
  const g = app.groups.resolve(ref);
  const lock = new ServiceLock(app.config.dataDir, `agent-${g.id.split('@')[0]}.lock`, 'An agent is already running for this group', 'Use "wa agent stop".');
  lock.acquire();
  let stopping = false;
  const stop = () => (stopping = true);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    const runner = new AgentRunner(app, g.id);
    out(`agent ready for ${name(g.name)}`);
    let last = '';
    while (!stopping) {
      try {
        const result = await runner.tick();
        if (result !== 'idle' && !(result === 'blocked' && last === 'blocked')) out(result);
        last = result;
      } catch (e) {
        if (!(e instanceof UserError)) throw e;
        out(`error: ${e.message}`);
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  } finally {
    lock.release();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
