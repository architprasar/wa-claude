import { spawn } from 'node:child_process';
import { UserError } from '../../errors.js';
import type { App } from '../../runtime/app.js';
import { ServiceLock } from '../../runtime/lock.js';
import { ConnectionService, serviceStatus, type ServiceHooks } from '../../runtime/service.js';
import { clearSession, hasSession } from '../../whatsapp/auth-state.js';
import type { ConnectionState } from '../../whatsapp/manager.js';
import { renderQr } from '../qr.js';
import { ago, c, confirm, name, ok, out, warn } from '../ui.js';

const TERMINAL: ConnectionState[] = ['logged_out', 'replaced', 'blocked'];

/** Third-party libraries must not write to the terminal while the socket is open. */
export function muteConsole(): void {
  for (const method of ['log', 'info', 'debug', 'warn', 'trace'] as const) console[method] = () => undefined;
}

export function stateLabel(state: string): string {
  if (state === 'open') return c.green('● connected');
  if (['connecting', 'reconnecting', 'qr'].includes(state)) return c.yellow(`◐ ${state === 'qr' ? 'waiting for QR scan' : state}`);
  return c.red(`○ ${state.replace('_', ' ')}`);
}

const time = () => c.dim(new Date().toLocaleTimeString());

export function consoleHooks(app: App): ServiceHooks {
  return {
    onQr: (qr) => {
      void renderQr(qr).then((art) => {
        out(art);
        out('On your phone: WhatsApp → Settings → Linked devices → Link a device, then scan this code.');
      });
    },
    onState: (s) => out(`${time()} ${stateLabel(s.state)}${s.detail ? c.dim(` — ${s.detail}`) : ''}`),
    onGroups: (count) => {
      if (count > 1) out(`${time()} discovered ${count} groups`);
    },
    onStored: (event, result) => out(`${time()} ${result} ${event.kind} in ${name(app.groups.name(event.groupId))}`),
    onSent: (id, status) => out(`${time()} approval ${id}: ${status === 'sent' ? c.green(status) : c.red(status)}`),
  };
}

/** Holds the connection in this process until interrupted or terminally disconnected. */
export async function runService(app: App, quiet: boolean): Promise<void> {
  muteConsole();
  let finish!: (failure?: string) => void;
  const done = new Promise<string | undefined>((resolve) => (finish = resolve));
  const hooks = quiet ? {} : consoleHooks(app);
  const service = new ConnectionService(app, {
    ...hooks,
    onState: (s) => {
      hooks.onState?.(s);
      if (TERMINAL.includes(s.state)) finish(s.detail ?? s.state);
    },
  });
  const stop = () => finish();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('SIGHUP', stop);
  try {
    await service.start();
    const failure = await done;
    if (failure) process.exitCode = 1;
  } finally {
    await service.stop();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    process.off('SIGHUP', stop);
  }
}

export async function connect(app: App, options: { detach?: boolean; service?: boolean }): Promise<void> {
  const running = new ServiceLock(app.config.dataDir).holder();
  if (running) {
    ok(`Already connected in process ${running}. Use "wa status" or "wa reconnect".`);
    return;
  }
  if (options.detach) {
    if (!hasSession(app.db, app.config.masterSecret)) throw new UserError('Link your account first: run "wa connect" and scan the QR code.');
    const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, 'connect', '--service'], {
      detached: true,
      stdio: 'ignore',
      env: process.env,
    });
    child.unref();
    if (!(await waitFor(() => !!new ServiceLock(app.config.dataDir).holder(), 10_000))) {
      throw new UserError(`The background service did not start. See ${app.config.logPath}.`);
    }
    ok(`Connection service started in the background (process ${child.pid}). Stop it with "wa disconnect".`);
    return;
  }
  if (!options.service) out(c.dim('Connecting. Keep this running to receive messages; Ctrl+C to stop.'));
  await runService(app, !!options.service);
}

async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return check();
}

async function stopRunning(app: App): Promise<boolean> {
  const lock = new ServiceLock(app.config.dataDir);
  const pid = lock.holder();
  if (!pid) return false;
  process.kill(pid, 'SIGTERM');
  if (!(await waitFor(() => !lock.holder(), 10_000))) throw new UserError(`Process ${pid} did not stop.`);
  return true;
}

/** Opens a short-lived connection, runs `fn` once it is open, then closes it. */
export async function withTemporaryConnection(app: App, fn: (service: ConnectionService) => Promise<void>): Promise<void> {
  if (!hasSession(app.db, app.config.masterSecret)) throw new UserError('Not linked to WhatsApp. Run "wa connect" first.');
  muteConsole();
  const service = new ConnectionService(app);
  try {
    await service.start();
    const opened = await waitFor(() => {
      const s = service.manager.snapshot().state;
      return s === 'open' || TERMINAL.includes(s);
    }, 45_000);
    if (!opened || service.manager.snapshot().state !== 'open') throw new UserError('Could not connect to WhatsApp.');
    await fn(service);
    // Give the socket a moment to flush before closing.
    await new Promise((r) => setTimeout(r, 1500));
  } finally {
    await service.stop();
  }
}

export async function disconnect(app: App, options: { logout?: boolean; yes?: boolean }): Promise<void> {
  if (options.logout) await confirm('Unlink this device and delete the WhatsApp session?', options.yes);
  const stopped = await stopRunning(app);
  if (stopped) ok('Connection service stopped.');
  if (!options.logout) {
    if (!stopped) out('Not connected.');
    return;
  }
  try {
    await withTemporaryConnection(app, (s) => s.manager.logout());
    ok('Unlinked from WhatsApp.');
  } catch {
    warn('Could not reach WhatsApp. Remove the device on your phone under Linked devices.');
  }
  clearSession(app.db);
  app.audit.record({ actor: 'user', action: 'session.delete' });
  ok('Local session deleted. Messages, permissions and memory were kept.');
}

export async function reconnect(app: App): Promise<void> {
  const pid = new ServiceLock(app.config.dataDir).holder();
  if (!pid) throw new UserError('No connection service is running. Use "wa connect".');
  process.kill(pid, 'SIGUSR2');
  ok('Reconnect requested.');
}

export function status(app: App): void {
  const s = serviceStatus(app);
  const enabled = app.permissions.all().filter((p) => p.enabled);
  out(`WhatsApp   ${stateLabel(s.state)}${s.pid ? c.dim(` (pid ${s.pid})`) : ''}`);
  if (s.detail) out(`           ${c.dim(s.detail)}`);
  out(`Linked     ${hasSession(app.db, app.config.masterSecret) ? 'yes' : 'no — run "wa connect"'}`);
  if (s.running) out(`Last event ${ago(s.lastEventAt)}`);
  const key = app.config.apiKeySource === 'none' ? c.yellow('no API key set (an "ant auth login" profile also works)') : `API key from ${app.config.apiKeySource}`;
  out(`Claude     ${app.config.model}, ${key}`);
  out(`Groups     ${enabled.length} enabled, ${enabled.filter((p) => p.paused).length} paused, ${app.groups.list().length} known`);
  out(`Approvals  ${app.approvals.pendingCount()} pending`);
}
