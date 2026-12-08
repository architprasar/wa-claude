#!/usr/bin/env node
import { UserError } from '../errors.js';
import { redactSecrets } from '../security/sanitize.js';
import { buildProgram } from './program.js';
import { c, err } from './ui.js';

// Files created by this process (database, WAL, logs) are private to the user.
process.umask(0o077);

// `wa audit | head` closes the pipe early; that is not an error.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});

try {
  await buildProgram().parseAsync(process.argv);
} catch (error) {
  if (error instanceof UserError) err(c.red(error.message));
  else err(c.red(`Unexpected error: ${redactSecrets(error instanceof Error ? (error.stack ?? error.message) : String(error))}`));
  process.exitCode = 1;
}
