import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { UserError } from '../errors.js';

/** Only one process may hold the WhatsApp session at a time. */
export class ServiceLock {
  private readonly path: string;

  constructor(
    dataDir: string,
    file = 'service.lock',
    private readonly busy = 'wa-claude is already connected',
    private readonly hint = 'Use "wa disconnect" first.',
  ) {
    this.path = join(dataDir, file);
  }

  /** PID of the live holder, if any. */
  holder(): number | undefined {
    let pid: number;
    try {
      pid = Number(readFileSync(this.path, 'utf8'));
    } catch {
      return undefined;
    }
    if (!Number.isInteger(pid) || pid <= 0) return undefined;
    try {
      process.kill(pid, 0);
      return pid;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'EPERM' ? pid : undefined;
    }
  }

  acquire(): void {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(this.path, String(process.pid), { flag: 'wx', mode: 0o600 });
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        const pid = this.holder();
        if (pid) throw new UserError(`${this.busy} (process ${pid}). ${this.hint}`);
        rmSync(this.path, { force: true });
      }
    }
    throw new UserError('Could not acquire the connection lock.');
  }

  release(): void {
    try {
      if (Number(readFileSync(this.path, 'utf8')) === process.pid) rmSync(this.path, { force: true });
    } catch {
      // already gone
    }
  }
}
