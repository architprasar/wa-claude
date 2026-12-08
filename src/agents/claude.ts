import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, join } from 'node:path';
import { UserError } from '../errors.js';

/** Claude Code must sign in with your account, not with keys configured for wa-claude. */
export function claudeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const copy = { ...env };
  delete copy.ANTHROPIC_API_KEY;
  delete copy.WA_MASTER_SECRET;
  return copy;
}

function bundled(): string | undefined {
  try {
    const manifest = createRequire(import.meta.url).resolve('@anthropic-ai/claude-code/package.json');
    const bin = join(dirname(manifest), 'bin', 'claude.exe');
    return existsSync(bin) ? bin : undefined;
  } catch {
    return undefined;
  }
}

/** Your own installation if there is one (it is usually newer and already signed in), else the bundled copy. */
export function claudePath(searchPath = process.env.PATH ?? '', fallback = bundled): string {
  for (const dir of searchPath.split(delimiter)) {
    if (!dir || dir.includes(`node_modules${'/'}.bin`)) continue;
    const candidate = join(dir, 'claude');
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  const own = fallback();
  if (own) return own;
  throw new UserError('Claude Code is not available. Run: npm install -g @anthropic-ai/claude-code');
}

export function isLoggedIn(binary: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    execFile(binary, ['auth', 'status', '--json'], { env: claudeEnv(), timeout: 30_000 }, (err, stdout) => {
      try {
        resolve((JSON.parse(stdout) as { loggedIn?: boolean }).loggedIn === true);
      } catch {
        // A signed-out CLI may exit non-zero; unreadable output with no error is unexpected.
        if (err) resolve(false);
        else reject(new UserError('Could not read the Claude Code sign-in status. Try "claude auth status".'));
      }
    });
  });
}

function runLogin(binary: string): Promise<void> {
  return new Promise((resolve, reject) => {
    spawn(binary, ['auth', 'login'], { stdio: 'inherit', env: claudeEnv() })
      .on('close', () => resolve())
      .on('error', (e) => reject(new UserError(`Could not start Claude Code: ${e.message}`)));
  });
}

export interface LoginDeps {
  binary: () => string;
  loggedIn: (binary: string) => Promise<boolean>;
  login: (binary: string) => Promise<void>;
  interactive: () => boolean;
}

const real: LoginDeps = {
  binary: () => claudePath(),
  loggedIn: isLoggedIn,
  login: runLogin,
  interactive: () => !!process.stdin.isTTY,
};

/** Opens Claude Code's sign-in if needed. Returns true when it had to. */
export async function ensureClaudeLogin(deps: LoginDeps = real, notify: (line: string) => void = () => {}): Promise<boolean> {
  const binary = deps.binary();
  if (await deps.loggedIn(binary)) return false;
  if (!deps.interactive()) throw new UserError('Claude Code is not signed in. Run "wa agent login" in a terminal.');
  notify('Claude Code is not signed in. Starting its login…');
  await deps.login(binary);
  if (!(await deps.loggedIn(binary))) throw new UserError('Sign-in did not complete. Run "wa agent login" to try again.');
  return true;
}
