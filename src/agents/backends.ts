import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { assertUsable, responseText } from '../ai/llm.js';
import { UserError } from '../errors.js';
import type { App } from '../runtime/app.js';
import { redactSecrets } from '../security/sanitize.js';
import { claudeEnv, claudePath } from './claude.js';
import type { AgentConfig } from './config.js';

export interface ReplyRequest {
  system: string;
  prompt: string;
  config: AgentConfig;
}

export type Backend = (request: ReplyRequest) => Promise<string>;

const TIMEOUT_MS = 180_000;

/**
 * Headless Claude Code with every customisation off: no CLAUDE.md, memory,
 * hooks, plugins, MCP servers or command execution, and file tools confined to
 * the working directory.
 */
export function claudeArgs(system: string, config: AgentConfig): string[] {
  return [
    '-p',
    '--safe-mode',
    '--restricted',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--disable-slash-commands',
    '--output-format',
    'text',
    '--system-prompt',
    system,
    '--tools',
    config.tools.join(','),
    ...(config.tools.some((t) => t.startsWith('Web')) ? ['--allowedTools', config.tools.filter((t) => t.startsWith('Web')).join(',')] : []),
    ...(config.model ? ['--model', config.model] : []),
  ];
}

function claudeCode(app: App): Backend {
  return ({ system, prompt, config }) => {
    const idle = join(app.config.dataDir, 'agent-workdir');
    mkdirSync(idle, { recursive: true, mode: 0o700 });
    return new Promise((resolve, reject) => {
      const child = spawn(claudePath(), claudeArgs(system, config), { cwd: config.dir ?? idle, env: claudeEnv(), timeout: TIMEOUT_MS });
      let out = '';
      let error = '';
      child.stdout.on('data', (d: Buffer) => (out = (out + d.toString()).slice(0, 20_000)));
      child.stderr.on('data', (d: Buffer) => (error = (error + d.toString()).slice(0, 2000)));
      child.on('error', (e) => reject(new UserError(`Could not run Claude Code: ${e.message}`)));
      child.on('close', (code) => {
        if (code === 0) resolve(out.trim());
        else reject(new UserError(`Claude Code failed (${code ?? 'timed out'}): ${redactSecrets(error || out).slice(0, 300)}`));
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(prompt);
    });
  };
}

/** The Anthropic API (billed to your API account). */
function api(app: App): Backend {
  return async ({ system, prompt }) => {
    const response = await app.llm.create({ max_tokens: 8000, system, messages: [{ role: 'user', content: prompt }] });
    assertUsable(response);
    return responseText(response);
  };
}

export function backendFor(app: App, config: AgentConfig): Backend {
  return config.backend === 'api' ? api(app) : claudeCode(app);
}
