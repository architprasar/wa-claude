import { UserError } from '../errors.js';

/** Pseudo-identity for the account owner's own messages. */
export const ME = 'me';

export function stripDevice(jid: string): string {
  const [user = '', server = ''] = jid.split('@');
  return server ? `${user.split(':')[0]}@${server}` : jid;
}

/** Accepts "me", a phone number, or a JID/LID. */
export function normalizeParticipant(input: string): string {
  const value = input.trim();
  if (value.toLowerCase() === ME) return ME;
  if (value.includes('@')) {
    if (!/^[0-9a-zA-Z.:_-]+@(s\.whatsapp\.net|lid)$/.test(value)) throw new UserError(`Not a participant id: ${value}`);
    return stripDevice(value);
  }
  const digits = value.replace(/[\s()+.-]/g, '');
  if (!/^\d{6,16}$/.test(digits)) {
    throw new UserError(`"${value}" is not a phone number (with country code), a participant id, or "me".`);
  }
  return `${digits}@s.whatsapp.net`;
}
