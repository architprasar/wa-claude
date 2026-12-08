import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import type { LlmClient, LlmParams, LlmResponse } from '../src/ai/llm.js';
import { loadConfig } from '../src/config/config.js';
import type { WaEvent } from '../src/ingest/types.js';
import { silentLogger } from '../src/logger.js';
import { createApp, type App, type AppOptions } from '../src/runtime/app.js';
import type { Transport, TransportHandlers } from '../src/whatsapp/transport.js';

export const TEAM = '111111@g.us';
export const FAMILY = '222222@g.us';
export const ALICE = '15550000001@s.whatsapp.net';
export const BOB = '15550000002@s.whatsapp.net';
export const ME_JID = '15550000009@s.whatsapp.net';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wa-claude-test-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function makeApp(options: AppOptions & { env?: Record<string, string>; dir?: string } = {}): App {
  const config = loadConfig({ WA_DATA_DIR: options.dir ?? tempDir(), LOG_LEVEL: 'silent', ...options.env });
  const app = createApp(config, { logger: silentLogger(), llm: new FakeLlm(), ...options });
  cleanups.unshift(() => {
    if (app.db.$client.open) app.close();
  });
  app.groups.upsert({ id: TEAM, name: 'Project Team', participants: [{ id: ALICE, name: 'Alice' }, { id: BOB, name: 'Bob' }] });
  app.groups.upsert({ id: FAMILY, name: 'Family', participants: [{ id: ALICE }] });
  return app;
}

let counter = 0;

export function message(over: Partial<Extract<WaEvent, { kind: 'message' }>> = {}): Extract<WaEvent, { kind: 'message' }> {
  counter += 1;
  return {
    kind: 'message',
    groupId: TEAM,
    id: `m${counter}`,
    senderId: ALICE,
    senderName: 'Alice',
    fromMe: false,
    timestamp: Date.now() - 100_000 + counter,
    type: 'text',
    text: `message number ${counter}`,
    source: 'live',
    ...over,
  };
}

export const texts = (app: App, groupId = TEAM) => app.gate.messages(groupId).map((m) => m.text);

type Block = { type: 'text'; text: string } | { type: 'tool_use'; name: string; input: unknown };

export function reply(...blocks: (Block | string)[]): LlmResponse {
  const content = blocks.map((b, i) => (typeof b === 'string' ? { type: 'text', text: b, citations: null } : b.type === 'tool_use' ? { ...b, id: `tu_${i}_${counter++}` } : b));
  return {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model: 'claude-test',
    content,
    stop_reason: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  } as unknown as LlmResponse;
}

export const toolUse = (name: string, input: unknown = {}): Block => ({ type: 'tool_use', name, input });

/** Records every request; replies from a script. */
export class FakeLlm implements LlmClient {
  readonly model = 'claude-test';
  readonly requests: LlmParams[] = [];

  constructor(private readonly script: (LlmResponse | ((p: LlmParams) => LlmResponse))[] = []) {}

  async create(params: LlmParams): Promise<LlmResponse> {
    this.requests.push(structuredClone(params));
    const next = this.script.shift();
    if (!next) return reply('ok');
    return typeof next === 'function' ? next(params) : next;
  }

  /** Everything ever sent to the model, as one string. */
  transcript(): string {
    return JSON.stringify(this.requests);
  }
}

export class FakeTransport implements Transport {
  static instances: FakeTransport[] = [];
  handlers!: TransportHandlers;
  sent: { groupId: string; text: string }[] = [];
  stopped = false;
  failSend = false;
  loggedOut = false;

  constructor() {
    FakeTransport.instances.push(this);
  }

  async start(handlers: TransportHandlers): Promise<void> {
    this.handlers = handlers;
  }
  async stop(): Promise<void> {
    this.stopped = true;
  }
  async logout(): Promise<void> {
    this.loggedOut = true;
  }
  async sendText(groupId: string, text: string): Promise<string> {
    if (this.failSend) throw new Error('network down');
    this.sent.push({ groupId, text });
    return `sent-${this.sent.length}`;
  }
}
