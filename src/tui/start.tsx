import { render } from 'ink';
import { AnthropicLlm } from '../ai/llm.js';
import { muteConsole } from '../cli/commands/connection.js';
import type { App } from '../runtime/app.js';
import { Dashboard } from './dashboard.js';

export async function startDashboard(app: App): Promise<void> {
  muteConsole();
  const llm = new AnthropicLlm(app.config);
  let cached: ReturnType<AnthropicLlm['check']> | undefined;
  const checkApi = () => (cached ??= llm.check());
  const instance = render(<Dashboard app={app} checkApi={checkApi} />, { exitOnCtrlC: false, patchConsole: false });
  await instance.waitUntilExit();
}
