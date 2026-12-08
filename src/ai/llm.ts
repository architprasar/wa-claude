import Anthropic from '@anthropic-ai/sdk';
import type { Config } from '../config/config.js';
import { UserError } from '../errors.js';
import { redactSecrets } from '../security/sanitize.js';

export type LlmParams = Omit<Anthropic.Beta.Messages.MessageCreateParamsNonStreaming, 'model' | 'betas' | 'fallbacks'>;
export type LlmResponse = Anthropic.Beta.Messages.BetaMessage;

/** The model boundary. Tests substitute this; nothing else talks to Anthropic. */
export interface LlmClient {
  readonly model: string;
  create(params: LlmParams, signal?: AbortSignal): Promise<LlmResponse>;
}

export function modelFeatures(model: string): { effort: boolean; fallbacks: boolean } {
  return {
    effort: /claude-(opus-(5|4-[5-8])|sonnet-(5|4-6)|haiku-5|fable|mythos)/.test(model),
    // Models with server-side refusal fallbacks.
    fallbacks: /claude-(opus-5|sonnet-5-5|fable)/.test(model),
  };
}

export class AnthropicLlm implements LlmClient {
  private readonly client: Anthropic;
  readonly model: string;

  constructor(
    private readonly config: Config,
    client?: Anthropic,
  ) {
    this.model = config.model;
    // The SDK retries 408/409/429/5xx and connection errors with backoff.
    this.client = client ?? new Anthropic({ apiKey: config.apiKey ?? undefined, maxRetries: 4, timeout: 5 * 60_000, logLevel: 'off' });
  }

  async create(params: LlmParams, signal?: AbortSignal): Promise<LlmResponse> {
    const features = modelFeatures(this.model);
    try {
      return await this.client.beta.messages
        .stream(
          {
            ...params,
            model: this.model,
            ...(features.effort ? { output_config: { effort: this.config.effort, ...params.output_config } } : {}),
            ...(features.fallbacks ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
          },
          { signal },
        )
        .finalMessage();
    } catch (err) {
      throw describeLlmError(err, this.model);
    }
  }

  /** Cheap, token-free check of credentials and model id. */
  async check(): Promise<{ ok: boolean; detail: string }> {
    try {
      const model = await this.client.models.retrieve(this.model, {}, { timeout: 10_000, maxRetries: 1 });
      return { ok: true, detail: model.display_name };
    } catch (err) {
      return { ok: false, detail: describeLlmError(err, this.model).message };
    }
  }
}

export function describeLlmError(err: unknown, model: string): UserError {
  if (err instanceof Anthropic.AuthenticationError) return new UserError('Anthropic rejected the credentials. Run "wa setup" or set ANTHROPIC_API_KEY.');
  if (err instanceof Anthropic.PermissionDeniedError) return new UserError(`Your Anthropic account may not use model "${model}".`);
  if (err instanceof Anthropic.NotFoundError) return new UserError(`Model "${model}" was not found. Check ANTHROPIC_MODEL.`);
  if (err instanceof Anthropic.RateLimitError) return new UserError('Anthropic rate limit reached after retries. Try again shortly.');
  if (err instanceof Anthropic.APIConnectionTimeoutError) return new UserError('The Anthropic API request timed out.');
  if (err instanceof Anthropic.APIUserAbortError) return new UserError('The request was cancelled.');
  if (err instanceof Anthropic.APIConnectionError) return new UserError('Could not reach the Anthropic API. Check your network.');
  if (err instanceof Anthropic.APIError) return new UserError(`Anthropic API error ${err.status ?? ''}: ${redactSecrets(err.message).slice(0, 300)}`);
  const message = redactSecrets(err instanceof Error ? err.message : String(err));
  if (/authentication|apiKey|authToken/i.test(message)) return new UserError('No Anthropic credentials found. Run "wa setup" or set ANTHROPIC_API_KEY.');
  return new UserError(`Claude request failed: ${message.slice(0, 300)}`);
}

export function responseText(response: LlmResponse): string {
  return response.content
    .flatMap((b) => (b.type === 'text' ? [b.text] : []))
    .join('')
    .trim();
}

export function assertUsable(response: LlmResponse): void {
  if (response.stop_reason === 'refusal') throw new UserError('Claude declined to answer this request.');
}
