import { Command, Option } from 'commander';
import { loadConfig, loadDotEnv } from '../config/config.js';
import { VERSION } from '../version.js';
import * as agent from './commands/agent.js';
import * as approvals from './commands/approvals.js';
import * as connection from './commands/connection.js';
import * as conversation from './commands/conversation.js';
import * as groups from './commands/groups.js';
import * as memory from './commands/memory.js';
import * as permissions from './commands/permissions.js';
import * as security from './commands/security.js';
import { withApp } from './context.js';
import { needsSetup, runSetup } from './setup.js';

const collect = (value: string, previous: string[] = []) => [...previous, value];
const yes = () => new Option('-y, --yes', 'skip the confirmation prompt');

async function defaultAction(): Promise<void> {
  const first = await withApp((app) => needsSetup(app));
  if (!process.stdout.isTTY || !process.stdin.isTTY) return withApp(connection.status);
  if (first) {
    loadDotEnv();
    await runSetup(loadConfig());
    return;
  }
  // Loaded lazily so plain commands do not pay for React.
  const { startDashboard } = await import('../tui/start.js');
  await withApp(startDashboard);
}

export function buildProgram(): Command {
  const program = new Command('wa')
    .description('Permission-controlled Claude agent for your WhatsApp groups')
    .version(VERSION)
    .showHelpAfterError()
    .action(defaultAction);

  program.command('setup').description('first-run setup wizard').action(async () => {
    loadDotEnv();
    await runSetup(loadConfig());
  });

  program
    .command('connect')
    .description('link (QR) and keep receiving messages')
    .option('-d, --detach', 'run in the background (requires a linked session)')
    .addOption(new Option('--service', 'internal').hideHelp())
    .action((o: { detach?: boolean; service?: boolean }) => withApp((app) => connection.connect(app, o)));
  program
    .command('disconnect')
    .description('stop the connection service')
    .option('--logout', 'also unlink the device and delete the session')
    .addOption(yes())
    .action((o: { logout?: boolean; yes?: boolean }) => withApp((app) => connection.disconnect(app, o)));
  program.command('status').description('connection, Claude and approval status').action(() => withApp(connection.status));
  program.command('reconnect').description('reconnect the running service').action(() => withApp(connection.reconnect));

  const g = program.command('groups').description('discover and authorize groups');
  g.command('list').option('--enabled', 'only allowed groups').action((o: { enabled?: boolean }) => withApp((app) => groups.listGroups(app, o)));
  g.command('allow <group>').addOption(yes()).action((ref: string, o: { yes?: boolean }) => withApp((app) => groups.allowGroup(app, ref, o)));
  g.command('deny <group>')
    .option('--purge', 'also delete stored messages and memory')
    .addOption(yes())
    .action((ref: string, o: { purge?: boolean; yes?: boolean }) => withApp((app) => groups.denyGroup(app, ref, o)));
  g.command('inspect <group>').action((ref: string) => withApp((app) => groups.inspectGroup(app, ref)));

  const p = program.command('permissions').description('per-group permissions');
  p.command('show <group>').action((ref: string) => withApp((app) => groups.showPermissions(app, ref)));
  p.command('set <group>')
    .option('--history <n>', 'most recent messages Claude may retrieve')
    .option('--historical <bool>', 'include messages from before authorization')
    .option('--read <bool>', 'read messages at all')
    .option('--claude <bool>', 'allow content to be sent to Claude')
    .option('--media <bool>', 'media metadata, captions and attachments')
    .option('--links <bool>', 'keep links in messages')
    .option('--send <mode>', 'off | approval | allow (send without asking)')
    .option('--memory <mode>', 'persistent | session')
    .option('--retention <days>', 'message retention in days, or "default"')
    .option('--memory-retention <days>', 'memory retention in days, or "off"')
    .option('--allow <participant>', 'only listed participants are visible (repeatable)', collect)
    .option('--unallow <participant>', 'remove from the allow list', collect)
    .option('--clear-allow', 'make everyone visible again')
    .option('--block <participant>', 'hide a participant (repeatable)', collect)
    .option('--unblock <participant>', 'remove from the block list', collect)
    .option('--clear-block', 'empty the block list')
    .addOption(yes())
    .action((ref: string, o: groups.SetOptions) => withApp((app) => permissions.setPermissions(app, ref, o)));
  p.command('reset <group>').addOption(yes()).action((ref: string, o: { yes?: boolean }) => withApp((app) => permissions.resetPermissions(app, ref, o)));

  program.command('watch <group>').description('live view of a group').action((ref: string) => withApp((app) => conversation.watch(app, ref)));
  program.command('pause <group>').description('temporarily stop all access').action((ref: string) => withApp((app) => groups.setPaused(app, ref, true)));
  program.command('resume <group>').description('resume a paused group').action((ref: string) => withApp((app) => groups.setPaused(app, ref, false)));
  program
    .command('ask <question>')
    .description('ask Claude (each group is answered separately)')
    .option('-g, --group <group>', 'ask about one group')
    .option('--today', 'only today\'s messages')
    .option('--media', 'attach recent permitted images and PDFs')
    .action((q: string, o: { group?: string; today?: boolean; media?: boolean }) => withApp((app) => conversation.ask(app, q, o)));
  program
    .command('summarize [group]')
    .description('rolling summary, or --today for a daily digest')
    .option('--today', 'digest of today')
    .option('--regenerate', 'rebuild instead of updating')
    .action((ref: string | undefined, o: { today?: boolean; regenerate?: boolean }) => withApp((app) => conversation.summarize(app, ref, o)));
  program.command('extract <group>').description('save decisions, tasks, events, follow-ups and facts').action((ref: string) => withApp((app) => conversation.extract(app, ref)));
  program
    .command('search <query>')
    .description('local full-text search (no model call)')
    .option('-g, --group <group>')
    .option('-n, --limit <n>')
    .action((q: string, o: { group?: string; limit?: string }) => withApp((app) => conversation.search(app, q, o)));
  program
    .command('timeline <group>')
    .description('reconstruct what happened, in order')
    .option('--raw', 'list messages locally without Claude')
    .option('--today')
    .action((ref: string, o: { raw?: boolean; today?: boolean }) => withApp((app) => conversation.timeline(app, ref, o)));
  const ag = program.command('agent').description('per-group reply agents, run under PM2');
  ag.command('set <group>')
    .description('configure what the agent answers and may use')
    .option('--backend <name>', 'claude-code (your Claude login) | api (API key)')
    .option('--trigger <mode>', 'all | mention')
    .option('--word <word>', 'trigger word for mention mode (repeatable)', collect)
    .option('--clear-words')
    .option('--from <participant>', 'only answer this sender (repeatable; "me" is the linked number)', collect)
    .option('--clear-from')
    .option('--tools <list>', 'none, or any of Read,Glob,Grep,WebSearch,WebFetch (needs --from)')
    .option('--dir <folder>', 'the only folder file tools may read')
    .option('--model <model>', 'model for this agent, or "default"')
    .option('--persona <text>', 'how it should behave')
    .option('--max-per-hour <n>', 'cap on replies generated per hour')
    .action((ref: string, o: agent.AgentSetOptions) => withApp((app) => agent.setAgent(app, ref, o)));
  ag.command('show <group>').action((ref: string) => withApp((app) => agent.showAgent(app, ref)));
  ag.command('list').description('configured agents and their PM2 state').action(() => withApp(agent.agentStatus));
  ag.command('login').description('sign in to Claude Code').action(() => agent.agentLogin());
  ag.command('deploy [groups...]')
    .alias('connect')
    .description('start agents (and the connection) under PM2; signs in to Claude Code if needed')
    .option('--all', 'every configured agent')
    .action((refs: string[], o: { all?: boolean }) => withApp((app) => agent.deploy(app, refs, o)));
  ag.command('stop [groups...]')
    .description('remove agents from PM2')
    .option('--all', 'all agents and the PM2 connection')
    .action((refs: string[], o: { all?: boolean }) => withApp((app) => agent.stopAgents(app, refs, o)));
  ag.command('boot').description('start the deployed agents again after a reboot').action(() => agent.agentBoot());
  ag.command('logs <group>').action((ref: string) => withApp((app) => agent.agentLogs(app, ref)));
  ag.command('run <group>').description('run one agent in the foreground (what PM2 runs)').action((ref: string) => withApp((app) => agent.runAgent(app, ref)));

  program
    .command('mcp')
    .description('serve authorized groups to Claude Code / Claude Desktop over MCP (stdio)')
    .option('-g, --group <group>', 'expose only this group')
    .option('--push', 'push new messages into the Claude Code session (channels; needs --group)')
    .option('--owner <participant>', 'with --push, remote control: only this number is pushed, as your instructions')
    .option('--auto-reply', 'with --push, tell Claude to answer every pushed message')
    .option('--from <participant>', 'with --push, only push messages from this sender (repeatable; "me" is you)', collect)
    .action(async (o: { group?: string; push?: boolean; owner?: string; autoReply?: boolean; from?: string[] }) => {
      const { serveMcp } = await import('../mcp/start.js');
      await withApp((app) => serveMcp(app, o));
    });
  program.command('context <group> [question]').description('print exactly what would be sent to Claude').action((ref: string, q?: string) => withApp((app) => conversation.showContext(app, ref, q)));

  const m = program.command('memory').description('inspect and manage group memory');
  m.command('show <group>').action((ref: string) => withApp((app) => memory.showMemory(app, ref)));
  m.command('search <query>').option('-g, --group <group>').action((q: string, o: { group?: string }) => withApp((app) => memory.searchMemory(app, q, o)));
  m.command('add <group> <note>').action((ref: string, note: string) => withApp((app) => memory.addNote(app, ref, note)));
  m.command('delete <group> <item>').description('delete one item, e.g. record:12').action((ref: string, item: string) => withApp((app) => memory.deleteMemory(app, ref, item)));
  m.command('clear <group>')
    .option('--messages', 'also delete stored messages')
    .addOption(yes())
    .action((ref: string, o: { yes?: boolean; messages?: boolean }) => withApp((app) => memory.clearMemory(app, ref, o)));

  const a = program.command('approvals').description('review outgoing messages');
  a.command('list').option('--all', 'include resolved').action((o: { all?: boolean }) => withApp((app) => approvals.listApprovals(app, o)));
  a.command('inspect <id>').action((id: string) => withApp((app) => approvals.inspectApproval(app, id)));
  a.command('approve <id>').action((id: string) => withApp((app) => approvals.approve(app, id)));
  a.command('reject <id>').action((id: string) => withApp((app) => approvals.reject(app, id)));
  program.command('propose <group> <message>').description('queue your own message for approval').action((ref: string, msg: string) => withApp((app) => approvals.propose(app, ref, msg)));

  program
    .command('audit')
    .description('security audit trail')
    .option('-n, --limit <n>')
    .option('-g, --group <group>')
    .action((o: { limit?: string; group?: string }) => withApp((app) => security.audit(app, o)));
  program.command('doctor').description('check the installation').option('--offline', 'skip the API check').action((o: { offline?: boolean }) => withApp((app) => security.doctor(app, o)));
  const cfg = program.command('config').description('configuration');
  cfg.command('show').action(() => withApp(security.configShow));

  return program;
}
