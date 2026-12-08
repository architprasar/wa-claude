import { chmodSync } from 'node:fs';
import pino, { type Logger } from 'pino';
import { redactSecrets } from './security/sanitize.js';

export type { Logger };

/**
 * File-only structured logging. Message bodies and credentials are never passed
 * to the logger; redaction here is a second line of defence.
 */
export function createLogger(path: string, level: string): Logger {
  const destination = pino.destination({ dest: path, mkdir: true, sync: true });
  chmodSync(path, 0o600);
  return pino(
    {
      level,
      redact: {
        paths: ['apiKey', '*.apiKey', 'creds', '*.creds', 'qr', '*.qr', 'text', '*.text', 'message.content', '*.authorization'],
        censor: '[redacted]',
      },
      hooks: {
        logMethod(args, method) {
          const safe = args.map((a) => (typeof a === 'string' ? redactSecrets(a) : a));
          method.apply(this, safe as Parameters<typeof method>);
        },
      },
    },
    destination,
  );
}

export const silentLogger = (): Logger => pino({ level: 'silent' });
