import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { AnthropicLlm } from '../src/ai/llm.js';
import { loadConfig } from '../src/config/config.js';
import { reply, tempDir } from './helpers.js';

const sse = (events: [string, unknown][]) =>
  new Response(events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });

/** The real SDK client over a fake network. */
function llm(respond: () => Response, env: Record<string, string> = {}) {
  const seen: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const client = new Anthropic({
    apiKey: 'test-key',
    maxRetries: 2,
    fetch: async (url, init) => {
      seen.push({ url: url as string, headers: new Headers(init?.headers), body: JSON.parse(init?.body as string) as Record<string, unknown> });
      return respond();
    },
  });
  return { seen, llm: new AnthropicLlm(loadConfig({ WA_DATA_DIR: tempDir(), ...env }), client) };
}

const success = () => {
  const base = reply();
  return sse([
    ['message_start', { type: 'message_start', message: { ...base, content: [], stop_reason: null } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }],
    ['message_stop', { type: 'message_stop' }],
  ]);
};

const failure = (status: number, type: string) => () =>
  new Response(JSON.stringify({ type: 'error', error: { type, message: 'nope' } }), { status, headers: { 'content-type': 'application/json', 'retry-after-ms': '1' } });

const params = { max_tokens: 100, messages: [{ role: 'user' as const, content: 'hi' }] };

describe('Anthropic client', () => {
  it('streams with the configured model, effort and refusal fallbacks', async () => {
    const t = llm(success);
    const response = await t.llm.create(params);
    expect(response.content[0]).toMatchObject({ type: 'text', text: 'hello' });
    expect(t.seen[0]!.body).toMatchObject({ model: 'claude-opus-5-5', stream: true, fallbacks: 'default', output_config: { effort: 'medium' } });
    expect(t.seen[0]!.headers.get('anthropic-beta')).toContain('server-side-fallback-2026-07-01');
  });

  it('omits unsupported options for other models', async () => {
    const t = llm(success, { ANTHROPIC_MODEL: 'claude-haiku-4-5' });
    await t.llm.create(params);
    expect(t.seen[0]!.body).not.toHaveProperty('fallbacks');
    expect(t.seen[0]!.body).not.toHaveProperty('output_config');
  });

  it('retries rate limits and then explains', async () => {
    const t = llm(failure(429, 'rate_limit_error'));
    await expect(t.llm.create(params)).rejects.toThrow(/rate limit/i);
    expect(t.seen).toHaveLength(3);
  });

  it.each([
    [401, 'authentication_error', /rejected the credentials/],
    [404, 'not_found_error', /was not found/],
    [400, 'invalid_request_error', /API error 400/],
  ])('maps HTTP %i to a readable error without leaking the key', async (status, type, expected) => {
    const t = llm(failure(status, type));
    const error = await t.llm.create(params).catch((e: Error) => e);
    expect((error as Error).message).toMatch(expected);
    expect((error as Error).message).not.toContain('test-key');
  });
});
