import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, relative, sep } from 'node:path';
import { z } from 'zod';
import { UserError } from '../errors.js';
import { normalizeParticipant } from '../permissions/identity.js';
import type { App } from '../runtime/app.js';
import { getSetting, setSetting } from '../runtime/settings.js';

/** Read-only tools. Nothing that runs commands or changes files can be given to an unattended agent. */
export const AGENT_TOOLS = ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch'] as const;
const FILE_TOOLS: readonly string[] = ['Read', 'Glob', 'Grep'];

export const AgentConfigSchema = z.strictObject({
  backend: z.enum(['claude-code', 'api']).default('claude-code'),
  trigger: z.enum(['all', 'mention']).default('all'),
  words: z.array(z.string().min(2).max(40)).max(20).default([]),
  from: z.array(z.string()).max(100).default([]),
  tools: z.array(z.enum(AGENT_TOOLS)).default([]),
  dir: z.string().nullable().default(null),
  model: z.string().regex(/^[a-z0-9][a-z0-9.@:_[\]-]*$/i).nullable().default(null),
  persona: z.string().max(2000).nullable().default(null),
  maxPerHour: z.number().int().min(1).max(120).default(20),
});
export type AgentConfig = z.infer<typeof AgentConfigSchema>;

const key = (groupId: string) => `agent:${groupId}`;

export function getAgentConfig(app: App, groupId: string): AgentConfig | undefined {
  const raw = getSetting(app.db, key(groupId));
  return raw ? AgentConfigSchema.parse(JSON.parse(raw)) : undefined;
}

const inside = (parent: string, child: string) => {
  const r = relative(parent, child);
  return r === '' || (r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r));
};

/** Validates the combination of settings; unsafe combinations cannot be stored. */
export function checkAgentConfig(app: App, input: AgentConfig): AgentConfig {
  const config = AgentConfigSchema.parse(input);
  config.from = [...new Set(config.from.map(normalizeParticipant))];
  if (config.trigger === 'mention' && !config.words.length) throw new UserError('--trigger mention needs at least one --word.');
  if (config.tools.length) {
    if (config.backend !== 'claude-code') throw new UserError('Tools are only available with the claude-code backend.');
    // Tools make messages into instructions, so only named people may give them.
    if (!config.from.length) throw new UserError('An agent with tools must be limited to specific senders: add --from <your number>.');
  }
  if (config.tools.some((t) => FILE_TOOLS.includes(t))) {
    if (!config.dir) throw new UserError('File tools need --dir <folder>; the agent can only read inside it.');
    if (!existsSync(config.dir) || !statSync(config.dir).isDirectory()) throw new UserError(`Not a folder: ${config.dir}`);
    config.dir = realpathSync(config.dir);
    const data = realpathSync(app.config.dataDir);
    if (inside(config.dir, data) || inside(data, config.dir) || inside(config.dir, realpathSync(homedir()))) {
      throw new UserError('Choose a project folder. Your home folder and the wa-claude data folder would expose keys.');
    }
  }
  return config;
}

export function saveAgentConfig(app: App, groupId: string, input: AgentConfig): AgentConfig {
  const config = checkAgentConfig(app, input);
  setSetting(app.db, key(groupId), JSON.stringify(config));
  app.audit.record({ actor: 'user', action: 'agent.configure', groupId, detail: { ...config, persona: !!config.persona } });
  return config;
}

export function configuredAgents(app: App): string[] {
  return app.db.$client
    .prepare("SELECT substr(key, 7) AS id FROM app_settings WHERE key LIKE 'agent:%'")
    .all()
    .map((r) => (r as { id: string }).id);
}
