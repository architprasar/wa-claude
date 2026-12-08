export const MAX_MESSAGE_CHARS = 8000;
export const MAX_NAME_CHARS = 120;

// ANSI CSI, OSC (incl. OSC 8 hyperlinks and clipboard writes), DCS/APC, and lone escapes.
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[P^_X][^\x1b]*(?:\x1b\\)?|[@-Z\\-_])?/g;
// C0/C1 controls except \n and \t.
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
// Bidirectional overrides, zero-width and other invisible format characters.
const INVISIBLE = /[\u200B\u200E\u200F\u2028\u2029\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|[\u{E0000}-\u{E007F}]/gu;

/** Makes untrusted text safe to write to a terminal. */
export function clean(text: string): string {
  return text.replace(ANSI, '').replace(/\r\n?/g, '\n').replace(CONTROLS, '').replace(INVISIBLE, '');
}

/** Single-line variant for names and table cells. */
export function cleanLine(text: string, max = MAX_NAME_CHARS): string {
  return truncate(clean(text).replace(/\s+/g, ' ').trim(), max);
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  // Avoid splitting a surrogate pair.
  const cut = text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '');
  return `${cut}\u2026`;
}

const URL_RE = /\b(?:(?:https?|ftp|file):\/\/|www\.|(?:javascript|data|vbscript):(?=\S))[^\s<>"'`]+/gi;

function suspiciousReason(url: string): string | undefined {
  if (/^(javascript|data|vbscript|file|ftp):/i.test(url)) return 'unsafe scheme';
  let parsed: URL;
  try {
    parsed = new URL(url.startsWith('www.') ? `http://${url}` : url);
  } catch {
    return 'malformed';
  }
  if (parsed.username || parsed.password) return 'embedded credentials';
  if (parsed.hostname.split('.').some((l) => l.startsWith('xn--'))) return 'lookalike domain';
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(parsed.hostname) || parsed.hostname.startsWith('[')) return 'raw IP address';
  if (url.length > 2000) return 'oversized';
  return undefined;
}

/** Removes links entirely when disallowed; otherwise neutralises risky ones. Links are never fetched. */
export function filterLinks(text: string, allowLinks: boolean): string {
  return text.replace(URL_RE, (url) => {
    if (!allowLinks) return '[link removed]';
    const reason = suspiciousReason(url);
    return reason ? `[suspicious link removed: ${reason}]` : url;
  });
}

const SECRET_PATTERNS = [/sk-ant-[A-Za-z0-9_-]{8,}/g, /\bBearer\s+[A-Za-z0-9._-]{16,}/g];

export function redactSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((t, re) => t.replace(re, '[redacted]'), text);
}
