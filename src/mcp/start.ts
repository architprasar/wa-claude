import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { muteConsole } from '../cli/commands/connection.js';
import type { App } from '../runtime/app.js';
import { createMcpServer, type McpOptions } from './server.js';

/** Serves MCP over stdio until the client disconnects. stdout carries only the protocol. */
export async function serveMcp(app: App, options: McpOptions): Promise<void> {
  muteConsole();
  const server = createMcpServer(app, options);
  const closed = new Promise<void>((resolve) => {
    const cleanup = server.onclose;
    server.onclose = () => {
      cleanup?.();
      resolve();
    };
    process.stdin.once('end', resolve);
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await server.connect(new StdioServerTransport());
  await closed;
  await server.close();
}
