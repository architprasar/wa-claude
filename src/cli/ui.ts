import { createInterface } from 'node:readline/promises';
import { styleText } from 'node:util';
import { UserError } from '../errors.js';
import { clean, cleanLine } from '../security/sanitize.js';

type Style = Parameters<typeof styleText>[0];

const colorEnabled = () => !!process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (style: Style) => (s: string) => (colorEnabled() ? styleText(style, s, { validateStream: false }) : s);

export const c = {
  bold: paint('bold'),
  dim: paint('dim'),
  red: paint('red'),
  green: paint('green'),
  yellow: paint('yellow'),
  cyan: paint('cyan'),
};

// Written directly to the stream so library console noise can be muted separately.
export const out = (line = '') => void process.stdout.write(`${line}\n`);
export const err = (line: string) => void process.stderr.write(`${line}\n`);
export const ok = (line: string) => out(`${c.green('✓')} ${line}`);
export const warn = (line: string) => out(`${c.yellow('!')} ${line}`);

/** Multi-line untrusted or model-generated text. */
export const block = (text: string, indent = '') =>
  out(clean(text).split('\n').map((l) => indent + l).join('\n'));

export const flag = (on: boolean) => (on ? c.green('yes') : c.dim('no'));

const visibleLength = (s: string) => [...s.replace(/\x1b\[[0-9;]*m/g, '')].length;

/** Cells must already be sanitised (use `cleanLine` for anything from WhatsApp). */
export function table(headers: string[], rows: string[][]): void {
  const widths = headers.map((h, i) => Math.max(visibleLength(h), ...rows.map((r) => visibleLength(r[i] ?? ''))));
  const line = (cells: string[]) =>
    cells.map((cell, i) => cell + ' '.repeat(Math.max(0, widths[i]! - visibleLength(cell)))).join('  ').trimEnd();
  out(c.bold(line(headers)));
  for (const row of rows) out(line(row));
}

export function ago(ts: number | undefined | null): string {
  if (!ts) return 'never';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export async function prompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/** Reads a line without echoing it. */
export function promptSecret(question: string): Promise<string> {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) return Promise.reject(new UserError('An interactive terminal is required.'));
  // Disable echo before the prompt appears, so early or pasted input is never shown.
  stdin.setRawMode(true);
  stdout.write(question);
  return new Promise((resolve, reject) => {
    let value = '';
    const done = (finish: () => void) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\n');
      finish();
    };
    const onData = (chunk: Buffer) => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return done(() => resolve(value.trim()));
        if (ch === '\u0003') return done(() => reject(new UserError('Cancelled.')));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
    };
    stdin.resume();
    stdin.on('data', onData);
  });
}

/** Gate for sensitive operations. Without a terminal, only an explicit --yes proceeds. */
export async function confirm(question: string, yes: boolean | undefined): Promise<void> {
  if (yes) return;
  if (!process.stdin.isTTY) throw new UserError('Confirmation required. Re-run interactively, or pass --yes.');
  const answer = await prompt(`${question} ${c.dim('[y/N]')} `);
  if (!/^y(es)?$/i.test(answer)) throw new UserError('Cancelled. Nothing was changed.');
}

export const name = (s: string) => cleanLine(s, 50);
