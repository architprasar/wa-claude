import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { UserError } from '../errors.js';
import { decryptString, encryptString, deriveKey, loadMasterSecret } from '../security/crypto.js';

export const DEFAULT_MODEL = 'claude-opus-5-5';

const intFrom = (def: number, min: number, max: number) => z.coerce.number().int().min(min).max(max).default(def);

const EnvSchema = z.object({
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().regex(/^[a-z0-9][a-z0-9.@:_-]*$/i, 'not a valid model id').optional(),
  ANTHROPIC_EFFORT: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('medium'),
  WA_DATA_DIR: z.string().optional(),
  DATABASE_URL: z.string().optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  MAX_CONTEXT_MESSAGES: intFrom(200, 1, 2000),
  DEFAULT_HISTORY_LIMIT: intFrom(100, 0, 10000),
  APPROVAL_TTL_MINUTES: intFrom(60, 1, 10080),
  RETENTION_DAYS: intFrom(30, 1, 3650),
  AUTO_SEND_PER_HOUR: intFrom(10, 1, 120),
  WA_MASTER_SECRET: z.string().min(32, 'must be at least 32 characters').optional(),
});

const StoredConfigSchema = z.object({
  model: z.string().optional(),
  apiKeyEncrypted: z.string().optional(),
});
export type StoredConfig = z.infer<typeof StoredConfigSchema>;

export interface Config {
  dataDir: string;
  databasePath: string;
  logPath: string;
  logLevel: z.infer<typeof EnvSchema>['LOG_LEVEL'];
  model: string;
  effort: z.infer<typeof EnvSchema>['ANTHROPIC_EFFORT'];
  apiKey: string | undefined;
  apiKeySource: 'environment' | 'encrypted config' | 'none';
  maxContextMessages: number;
  defaultHistoryLimit: number;
  approvalTtlMinutes: number;
  retentionDays: number;
  autoSendPerHour: number;
  masterSecret: Buffer;
}

function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p;
}

/**
 * Loads `.env` from the data directory, then from the installation directory
 * (for a source checkout). Variables already set always win. The current
 * working directory is deliberately ignored so that running `wa` inside an
 * untrusted folder cannot redirect the data directory or API endpoint.
 */
export function loadDotEnv(): void {
  const load = (dir: string) => {
    const file = join(dir, '.env');
    if (existsSync(file)) process.loadEnvFile(file);
  };
  load(resolve(expandHome(process.env.WA_DATA_DIR || '~/.wa-claude')));
  load(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'));
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

function storedConfigPath(dataDir: string): string {
  return join(dataDir, 'config.json');
}

export function readStoredConfig(dataDir: string): StoredConfig {
  const path = storedConfigPath(dataDir);
  if (!existsSync(path)) return {};
  try {
    return StoredConfigSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    throw new UserError(`Config file is invalid: ${path}. Fix or delete it, then run "wa setup".`);
  }
}

export function writeStoredConfig(config: Config, update: { model?: string; apiKey?: string }): void {
  const current = readStoredConfig(config.dataDir);
  const next: StoredConfig = { ...current };
  if (update.model) next.model = update.model;
  if (update.apiKey) next.apiKeyEncrypted = encryptString(update.apiKey, deriveKey(config.masterSecret, 'config'));
  writeFileSync(storedConfigPath(config.dataDir), JSON.stringify(next, null, 2), { mode: 0o600 });
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v.trim() !== ''));
  const parsed = EnvSchema.safeParse(cleaned);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new UserError(`Invalid configuration:\n${problems}`);
  }
  const e = parsed.data;
  const dataDir = resolve(expandHome(e.WA_DATA_DIR ?? '~/.wa-claude'));
  ensurePrivateDir(dataDir);
  const dbRaw = e.DATABASE_URL?.replace(/^file:(\/\/)?/, '');
  if (dbRaw && /^[a-z]+:\/\//i.test(dbRaw)) throw new UserError('DATABASE_URL must be a local SQLite file path.');
  const databasePath = dbRaw ? resolve(expandHome(dbRaw)) : join(dataDir, 'wa-claude.db');
  const masterSecret = loadMasterSecret(dataDir, e.WA_MASTER_SECRET);
  const stored = readStoredConfig(dataDir);

  let apiKey = e.ANTHROPIC_API_KEY;
  let apiKeySource: Config['apiKeySource'] = apiKey ? 'environment' : 'none';
  if (!apiKey && stored.apiKeyEncrypted) {
    try {
      apiKey = decryptString(stored.apiKeyEncrypted, deriveKey(masterSecret, 'config'));
      apiKeySource = 'encrypted config';
    } catch {
      throw new UserError('Stored API key cannot be decrypted with the current master secret. Run "wa setup" again.');
    }
  }

  return {
    dataDir,
    databasePath,
    logPath: join(dataDir, 'wa-claude.log'),
    logLevel: e.LOG_LEVEL,
    model: e.ANTHROPIC_MODEL ?? stored.model ?? DEFAULT_MODEL,
    effort: e.ANTHROPIC_EFFORT,
    apiKey,
    apiKeySource,
    maxContextMessages: e.MAX_CONTEXT_MESSAGES,
    defaultHistoryLimit: e.DEFAULT_HISTORY_LIMIT,
    approvalTtlMinutes: e.APPROVAL_TTL_MINUTES,
    retentionDays: e.RETENTION_DAYS,
    autoSendPerHour: e.AUTO_SEND_PER_HOUR,
    masterSecret,
  };
}
