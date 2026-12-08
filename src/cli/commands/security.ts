import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { formatTime } from '../../ai/render.js';
import { AnthropicLlm } from '../../ai/llm.js';
import type { App } from '../../runtime/app.js';
import { serviceStatus } from '../../runtime/service.js';
import { APP_NAME, VERSION } from '../../version.js';
import { hasSession } from '../../whatsapp/auth-state.js';
import { c, name, out, table } from '../ui.js';

export function audit(app: App, options: { limit?: string; group?: string }): void {
  const groupId = options.group ? app.groups.resolve(options.group).id : undefined;
  const rows = app.audit.recent(Math.min(Number(options.limit) || 40, 1000), groupId).reverse();
  if (!rows.length) {
    out('The audit log is empty.');
    return;
  }
  table(
    ['Time', 'Actor', 'Action', 'Outcome', 'Group', 'Detail'],
    rows.map((r) => [
      formatTime(r.ts),
      r.actor,
      name(r.action),
      r.outcome === 'ok' ? c.green(r.outcome) : c.red(r.outcome),
      r.groupId ? name(app.groups.name(r.groupId)) : '',
      c.dim(r.detail ? name(JSON.stringify(r.detail)) : ''),
    ]),
  );
}

export function configShow(app: App): void {
  const cfg = app.config;
  const rows: [string, string][] = [
    ['version', `${APP_NAME} ${VERSION}`],
    ['data directory', cfg.dataDir],
    ['database', cfg.databasePath],
    ['log file', cfg.logPath],
    ['log level', cfg.logLevel],
    ['model', cfg.model],
    ['effort', cfg.effort],
    ['API key', cfg.apiKey ? `set (${cfg.apiKeySource})` : 'not set'],
    ['max context messages', String(cfg.maxContextMessages)],
    ['default history limit', String(cfg.defaultHistoryLimit)],
    ['approval expiry', `${cfg.approvalTtlMinutes} minutes`],
    ['message retention', `${cfg.retentionDays} days`],
  ];
  const width = Math.max(...rows.map(([k]) => k.length));
  for (const [k, v] of rows) out(`${k.padEnd(width)}  ${v}`);
}

export async function doctor(app: App, options: { offline?: boolean }): Promise<void> {
  let failed = false;
  const check = (label: string, good: boolean, detail: string, fatal = true) => {
    if (!good && fatal) failed = true;
    out(`${good ? c.green('✓') : fatal ? c.red('✗') : c.yellow('!')} ${label.padEnd(18)} ${c.dim(detail)}`);
  };
  const mode = (path: string) => statSync(path).mode & 0o777;
  const privatePath = (label: string, path: string) => {
    if (!existsSync(path)) return;
    const m = mode(path);
    check(label, (m & 0o077) === 0, `${path} (${m.toString(8)})`);
  };

  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  check('Node.js', major > 22 || (major === 22 && minor >= 12), process.versions.node);
  check('Platform', process.platform === 'darwin' || process.platform === 'linux', process.platform);
  privatePath('Data directory', app.config.dataDir);
  privatePath('Master key', join(app.config.dataDir, 'master.key'));
  privatePath('Database', app.config.databasePath);
  privatePath('Log file', app.config.logPath);
  const integrity = app.db.$client.pragma('quick_check', { simple: true }) as string;
  check('Database health', integrity === 'ok', integrity);
  try {
    app.db.$client.prepare("SELECT 1 FROM messages_fts WHERE messages_fts MATCH 'x' LIMIT 1").all();
    check('Full-text search', true, 'FTS5');
  } catch (e) {
    check('Full-text search', false, (e as Error).message);
  }
  const linked = hasSession(app.db, app.config.masterSecret);
  check('WhatsApp link', linked, linked ? 'session stored (encrypted)' : 'run "wa connect"', false);
  const s = serviceStatus(app);
  check('Connection', s.state === 'open', s.state, false);
  const risky = app.permissions.all().filter((p) => p.enabled && p.allowSending);
  check('Sending', risky.length === 0, risky.length
    ? `${risky.length} group(s) can send, ${risky.filter((p) => !p.requireApproval).length} without approval`
    : 'disabled everywhere', false);
  if (options.offline) check('Claude API', false, 'skipped (--offline)', false);
  else {
    const result = await new AnthropicLlm(app.config).check();
    check('Claude API', result.ok, result.ok ? `${app.config.model} (${result.detail})` : result.detail);
  }
  if (failed) process.exitCode = 1;
}
