import { AnthropicLlm } from '../ai/llm.js';
import { loadConfig, writeStoredConfig, type Config } from '../config/config.js';
import { UserError } from '../errors.js';
import type { App } from '../runtime/app.js';
import { createApp } from '../runtime/app.js';
import { setSetting, getSetting } from '../runtime/settings.js';
import { hasSession } from '../whatsapp/auth-state.js';
import { muteConsole, withTemporaryConnection } from './commands/connection.js';
import { renderQr } from './qr.js';
import { ConnectionService } from '../runtime/service.js';
import { c, name, ok, out, prompt, promptSecret, warn } from './ui.js';

export const needsSetup = (app: App) => getSetting(app.db, 'setupComplete') !== 'yes';

/** Links WhatsApp by QR and returns once groups have been discovered. */
async function link(app: App): Promise<void> {
  muteConsole();
  let finish!: (error?: string) => void;
  const done = new Promise<string | undefined>((resolve) => (finish = resolve));
  let settle: NodeJS.Timeout | undefined;
  const service = new ConnectionService(app, {
    onQr: (qr) => void renderQr(qr).then((art) => {
      out(art);
      out('WhatsApp → Settings → Linked devices → Link a device');
    }),
    onState: (s) => {
      if (s.state === 'open') {
        ok('Connected. Discovering groups…');
        settle = setTimeout(() => finish(), 20_000);
      }
      if (['logged_out', 'replaced', 'blocked'].includes(s.state)) finish(s.detail ?? s.state);
    },
    onGroups: () => {
      clearTimeout(settle);
      settle = setTimeout(() => finish(), 2000);
    },
  });
  const interrupt = () => finish('Cancelled.');
  process.once('SIGINT', interrupt);
  try {
    await service.start();
    const error = await done;
    if (error) throw new UserError(error);
  } finally {
    clearTimeout(settle);
    process.off('SIGINT', interrupt);
    await service.stop();
  }
}

async function chooseGroups(app: App): Promise<void> {
  const groups = app.groups.list();
  if (!groups.length) {
    warn('No groups found yet. Run "wa connect", then "wa groups list".');
    return;
  }
  out(`\n${c.bold('Your groups')} ${c.dim('(all are denied until you allow them)')}`);
  groups.forEach((g, i) => out(`  ${String(i + 1).padStart(3)}. ${name(g.name)}`));
  const answer = await prompt('\nNumbers to allow, comma-separated (empty for none): ');
  const chosen = [...new Set(answer.split(/[,\s]+/).filter(Boolean).map(Number))].filter((n) => Number.isInteger(n) && n >= 1 && n <= groups.length);
  for (const n of chosen) {
    const g = groups[n - 1]!;
    app.permissions.allow(g.id);
    ok(`Allowed ${name(g.name)} (read-only)`);
  }
}

export async function runSetup(config: Config): Promise<void> {
  if (!process.stdin.isTTY) throw new UserError('Setup needs an interactive terminal.');
  out(c.bold('\nwa-claude setup\n'));
  out('wa-claude links to your WhatsApp account through Baileys, an unofficial WhatsApp Web client.');
  out('It is not endorsed by WhatsApp; using it can get an account restricted or banned.');
  out('Messages of groups you allow are stored on this machine and sent to Anthropic when you ask Claude about them.\n');
  if (!/^y(es)?$/i.test(await prompt('Continue? [y/N] '))) throw new UserError('Setup cancelled.');

  if (config.apiKeySource === 'environment') ok('Using ANTHROPIC_API_KEY from the environment.');
  else {
    const hint = config.apiKeySource === 'encrypted config' ? 'enter to keep the stored key' : 'enter to skip and use ANTHROPIC_API_KEY or "ant auth login"';
    const key = await promptSecret(`Anthropic API key (${hint}): `);
    if (key) {
      writeStoredConfig(config, { apiKey: key });
      ok('API key stored encrypted.');
    }
  }
  const model = await prompt(`Model [${config.model}]: `);
  if (model) writeStoredConfig(config, { model });

  const app = createApp(loadConfig());
  try {
    const check = await new AnthropicLlm(app.config).check();
    if (check.ok) ok(`Claude API reachable (${check.detail}).`);
    else warn(`${check.detail} You can fix this later and run "wa doctor".`);

    const linked = hasSession(app.db, app.config.masterSecret);
    if (/^(y(es)?)?$/i.test(await prompt(`${linked ? 'Refresh your groups' : 'Link WhatsApp'} now? [Y/n] `))) {
      try {
        if (linked) await withTemporaryConnection(app, () => new Promise((r) => setTimeout(r, 4000)));
        else await link(app);
        await chooseGroups(app);
      } catch (e) {
        warn(`${(e as Error).message} Run "wa connect" to try again.`);
      }
    }
    setSetting(app.db, 'setupComplete', 'yes');
    out(`\nDone. Run ${c.cyan('wa connect')} to receive messages, or ${c.cyan('wa')} for the dashboard.`);
  } finally {
    app.close();
  }
}
