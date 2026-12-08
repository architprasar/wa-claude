import type { VisibleMessage } from '../permissions/access.js';

/** JSON with angle brackets escaped, so data can never close the surrounding tag. */
export function safeJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

export function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function messageJson(m: VisibleMessage): string {
  return safeJson({
    id: m.id,
    time: formatTime(m.timestamp),
    from: m.sender,
    ...(m.type !== 'text' ? { type: m.type } : {}),
    text: m.text,
    ...(m.media?.fileName ? { file: m.media.fileName } : {}),
    ...(m.replyTo ? { replyTo: m.replyTo } : {}),
    ...(m.reactions.length ? { reactions: m.reactions } : {}),
    ...(m.edited ? { edited: true } : {}),
  });
}

export function untrusted(tag: string, body: string): string {
  return `<untrusted_${tag}>\n${body}\n</untrusted_${tag}>`;
}
