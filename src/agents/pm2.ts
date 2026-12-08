import { execFile, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { UserError } from '../errors.js';

/** The PM2 installed with wa-claude, so no global install is needed. */
const PM2_BIN = join(dirname(createRequire(import.meta.url).resolve('pm2/package.json')), 'bin', 'pm2');

export const CONNECTION_PROCESS = 'wa-connection';

export function processName(groupName: string, groupId: string): string {
  const slug = groupName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24);
  const digits = groupId.split('@')[0]!.replace(/\D/g, '').slice(-6);
  return `wa-agent-${slug ? `${slug}-` : ''}${digits}`;
}

/**
 * PM2 records the environment of whoever starts a process (and `pm2 save`
 * writes it to disk), so only these variables are passed on: never API keys.
 */
export function pm2Env(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'PM2_HOME', 'WA_DATA_DIR', 'DATABASE_URL', 'XDG_RUNTIME_DIR'];
  return Object.fromEntries(keep.flatMap((k) => (env[k] ? [[k, env[k]]] : [])));
}

export type Pm2 = (args: string[]) => Promise<string>;

export const pm2: Pm2 = (args) =>
  new Promise((resolve, reject) => {
    execFile(process.execPath, [PM2_BIN, ...args], { env: pm2Env(process.env), maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      reject(new UserError(`pm2 ${args[0]} failed: ${(stderr || stdout).trim().slice(0, 300)}`));
    });
  });

/** Runs PM2 attached to the terminal, for output that is meant to be read. */
export function pm2Interactive(args: string[]): Promise<void> {
  return new Promise((done) => {
    spawn(process.execPath, [PM2_BIN, ...args], { stdio: 'inherit', env: pm2Env(process.env) })
      .on('close', () => done())
      .on('error', () => done());
  });
}

export interface Pm2Process {
  name: string;
  status: string;
  restarts: number;
  pid: number;
}

export async function listProcesses(run: Pm2 = pm2): Promise<Pm2Process[]> {
  const output = await run(['jlist']);
  // PM2 may print banners before the JSON.
  const start = output.indexOf('[{');
  if (start < 0) return [];
  const list = JSON.parse(output.slice(start)) as { name: string; pid: number; pm2_env: { status: string; restart_time: number } }[];
  return list.map((p) => ({ name: p.name, pid: p.pid, status: p.pm2_env.status, restarts: p.pm2_env.restart_time }));
}

/** (Re)creates one process running this CLI with the given arguments. */
export async function startProcess(name: string, args: string[], run: Pm2 = pm2): Promise<void> {
  if ((await listProcesses(run)).some((p) => p.name === name)) await run(['delete', name]);
  await run([
    'start',
    process.argv[1]!,
    '--name',
    name,
    '--interpreter',
    process.execPath,
    '--restart-delay',
    '5000',
    '--max-restarts',
    '20',
    '--kill-timeout',
    '8000',
    '--time',
    '--',
    ...args,
  ]);
}
