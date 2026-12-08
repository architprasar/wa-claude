import { normalizeMessageContent, type WAMessage, type WAMessageKey, type proto } from 'baileys';
import type { GroupInfo } from '../groups/groups.js';
import type { MediaDescriptor, MessageType, Sender, WaEvent } from '../ingest/types.js';
import { stripDevice } from '../permissions/identity.js';

const toNumber = (v: unknown): number => (typeof v === 'number' ? v : v ? Number(v) : 0);

export function senderOf(key: WAMessageKey, ownJid: string | undefined, fallback?: string | null): Sender | undefined {
  const fromMe = !!key.fromMe;
  const id = key.participant || fallback || (fromMe ? ownJid : undefined);
  if (!id) return undefined;
  const alt = (key as { participantAlt?: string }).participantAlt;
  return { senderId: stripDevice(id), senderAlt: alt ? stripDevice(alt) : undefined, fromMe };
}

interface Parsed {
  type: MessageType;
  text: string;
  quotedId?: string;
  media?: { mimetype?: string; size?: number; fileName?: string; seconds?: number };
  mediaDescriptor?: MediaDescriptor;
}

type MediaNode = {
  mimetype?: string | null;
  fileLength?: unknown;
  fileName?: string | null;
  seconds?: number | null;
  caption?: string | null;
  mediaKey?: Uint8Array | null;
  directPath?: string | null;
  url?: string | null;
  contextInfo?: proto.IContextInfo | null;
};

function media(kind: MediaDescriptor['kind'], node: MediaNode): Parsed {
  const size = toNumber(node.fileLength);
  return {
    type: kind,
    text: node.caption ?? '',
    quotedId: node.contextInfo?.stanzaId ?? undefined,
    media: {
      mimetype: node.mimetype ?? undefined,
      size: size || undefined,
      fileName: node.fileName ?? undefined,
      seconds: node.seconds ?? undefined,
    },
    mediaDescriptor:
      node.mediaKey && node.directPath
        ? { kind, mediaKey: Buffer.from(node.mediaKey).toString('base64'), directPath: node.directPath }
        : undefined,
  };
}

export function parseContent(message: proto.IMessage | null | undefined): Parsed | undefined {
  if (!message) return undefined;
  // View-once content is meant to disappear; only record that it existed.
  if (message.viewOnceMessage || message.viewOnceMessageV2 || message.viewOnceMessageV2Extension) {
    return { type: 'other', text: '[view-once message]' };
  }
  const c = normalizeMessageContent(message);
  if (!c) return undefined;
  if (c.conversation) return { type: 'text', text: c.conversation };
  if (c.extendedTextMessage) {
    return { type: 'text', text: c.extendedTextMessage.text ?? '', quotedId: c.extendedTextMessage.contextInfo?.stanzaId ?? undefined };
  }
  if (c.imageMessage) return media('image', c.imageMessage);
  if (c.videoMessage) return media('video', c.videoMessage);
  if (c.audioMessage) return media('audio', c.audioMessage);
  if (c.documentMessage) return media('document', c.documentMessage);
  if (c.stickerMessage) return media('sticker', c.stickerMessage);
  const poll = c.pollCreationMessage ?? c.pollCreationMessageV2 ?? c.pollCreationMessageV3;
  if (poll) return { type: 'text', text: `[poll] ${poll.name ?? ''}: ${(poll.options ?? []).map((o) => o.optionName).join(' | ')}` };
  if (c.locationMessage || c.liveLocationMessage) return { type: 'other', text: '[location]' };
  if (c.contactMessage || c.contactsArrayMessage) return { type: 'other', text: '[contact card]' };
  // Protocol, reaction and key-distribution messages arrive through their own events.
  return undefined;
}

export function normalizeMessage(msg: WAMessage, ownJid: string | undefined, source: 'live' | 'history'): WaEvent | undefined {
  const groupId = msg.key.remoteJid;
  if (!groupId?.endsWith('@g.us') || !msg.key.id) return undefined;
  const sender = senderOf(msg.key, ownJid, msg.participant);
  const parsed = parseContent(msg.message);
  if (!sender || !parsed) return undefined;
  const seconds = toNumber(msg.messageTimestamp);
  return {
    kind: 'message',
    groupId,
    id: msg.key.id,
    senderName: msg.pushName ?? undefined,
    timestamp: seconds ? seconds * 1000 : Date.now(),
    source,
    ...sender,
    ...parsed,
  };
}

export function normalizeUpdate(
  entry: { key: WAMessageKey; update: { message?: proto.IMessage | null; messageStubType?: number | null } },
  ownJid: string | undefined,
  revokeStubType: number,
): WaEvent | undefined {
  const groupId = entry.key.remoteJid;
  const id = entry.key.id;
  if (!groupId?.endsWith('@g.us') || !id) return undefined;
  if (entry.update.messageStubType === revokeStubType) return { kind: 'delete', groupId, id };
  const edited = entry.update.message?.editedMessage?.message;
  const parsed = parseContent(edited);
  const sender = senderOf(entry.key, ownJid);
  if (!parsed || !sender) return undefined;
  return { kind: 'edit', groupId, id, text: parsed.text, ...sender };
}

export function normalizeReaction(
  entry: { key: WAMessageKey; reaction: proto.IReaction },
  ownJid: string | undefined,
): WaEvent | undefined {
  const groupId = entry.key.remoteJid;
  const id = entry.key.id;
  if (!groupId?.endsWith('@g.us') || !id || !entry.reaction.key) return undefined;
  const sender = senderOf(entry.reaction.key, ownJid);
  if (!sender) return undefined;
  return { kind: 'reaction', groupId, id, emoji: entry.reaction.text ?? '', ...sender };
}

export function normalizeGroup(g: {
  id?: string;
  subject?: string;
  desc?: string;
  participants?: { id: string; lid?: string; phoneNumber?: string; admin?: string | null; name?: string; notify?: string }[];
}): GroupInfo | undefined {
  if (!g.id?.endsWith('@g.us')) return undefined;
  return {
    id: g.id,
    name: g.subject,
    description: g.desc,
    participants: g.participants?.map((p) => {
      const alt = [p.phoneNumber, p.lid].find((x) => x && x !== p.id);
      return { id: p.id, altId: alt, name: p.name ?? p.notify, isAdmin: !!p.admin };
    }),
  };
}
