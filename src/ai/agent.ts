import type Anthropic from '@anthropic-ai/sdk';
import type { AuditLog } from '../audit/audit.js';
import { UserError } from '../errors.js';
import type { ToolRegistry, ToolRun } from '../tools/registry.js';
import type { AccessGate } from '../permissions/access.js';
import { assertUsable, responseText, type LlmClient } from './llm.js';
import { ASK_GUIDANCE, SYSTEM_PROMPT } from './prompts.js';

const MAX_ITERATIONS = 8;

export interface AgentResult {
  answer: string;
  toolCalls: string[];
  proposals: string[];
}

export class Agent {
  constructor(
    private readonly llm: LlmClient,
    private readonly tools: ToolRegistry,
    private readonly gate: AccessGate,
    private readonly audit: AuditLog,
  ) {}

  async run(input: {
    groupId: string;
    content: Anthropic.Beta.Messages.BetaContentBlockParam[];
    signal?: AbortSignal;
  }): Promise<AgentResult> {
    const run: ToolRun = { groupId: input.groupId, notesCreated: 0, proposals: [] };
    const toolCalls: string[] = [];
    const messages: Anthropic.Beta.Messages.BetaMessageParam[] = [{ role: 'user', content: input.content }];
    const tools = this.tools.definitions(input.groupId);

    for (let i = 0; i < MAX_ITERATIONS; i++) {
      // Stop before sending anything further if access was revoked mid-run.
      this.gate.requireAi(input.groupId);
      const response = await this.llm.create(
        { max_tokens: 16_000, system: `${SYSTEM_PROMPT}\n\n${ASK_GUIDANCE}`, tools, messages, cache_control: { type: 'ephemeral' } },
        input.signal,
      );
      this.audit.record({
        actor: 'system',
        action: 'model.request',
        groupId: input.groupId,
        detail: { purpose: 'ask', model: response.model, inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens },
      });
      assertUsable(response);

      const calls = response.content.filter((b) => b.type === 'tool_use');
      if (response.stop_reason !== 'tool_use' || !calls.length) {
        const answer = responseText(response);
        const cut = response.stop_reason === 'max_tokens' ? '\n\n[answer truncated]' : '';
        return { answer: (answer || '(no answer)') + cut, toolCalls, proposals: run.proposals };
      }
      // Echo the assistant turn unchanged, including any thinking blocks.
      messages.push({ role: 'assistant', content: response.content });
      const results: Anthropic.Beta.Messages.BetaToolResultBlockParam[] = [];
      for (const call of calls) {
        toolCalls.push(call.name);
        const result = await this.tools.execute(call.name, call.input, run);
        results.push({ type: 'tool_result', tool_use_id: call.id, content: result.content, is_error: result.isError });
      }
      messages.push({ role: 'user', content: results });
    }
    throw new UserError('Claude did not finish within the tool-call limit. Try a narrower question.');
  }
}
