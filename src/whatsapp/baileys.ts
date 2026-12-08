import makeWASocket, {
  Browsers,
  downloadContentFromMessage,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  WAMessageStubType,
  type WASocket,
} from 'baileys';
import pino from 'pino';
import type { Db } from '../db/index.js';
import type { MediaDescriptor, WaEvent } from '../ingest/types.js';
import type { Logger } from '../logger.js';
import { stripDevice } from '../permissions/identity.js';
import { encryptedAuthState } from './auth-state.js';
import { normalizeGroup, normalizeMessage, normalizeReaction, normalizeUpdate } from './normalize.js';
import type { Transport, TransportHandlers } from './transport.js';

const present = <T>(x: T | undefined): x is T => x !== undefined;

/** Baileys is an unofficial WhatsApp Web client; see SECURITY.md. */
export class BaileysTransport implements Transport {
  private sock?: WASocket;
  private stopped = false;

  constructor(
    private readonly db: Db,
    private readonly masterSecret: Buffer,
    private readonly logger: Logger,
  ) {}

  async start(handlers: TransportHandlers): Promise<void> {
    const { state, saveCreds } = encryptedAuthState(this.db, this.masterSecret);
    // The library's own logs can include message content and key material.
    const quiet = pino({ level: 'silent' });
    const latest = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(8000) }).catch(() => undefined);

    // stop() may have been called while we were waiting; do not leak a socket.
    if (this.stopped) return;

    const sock = makeWASocket({
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, quiet) },
      ...(latest?.isLatest ? { version: latest.version } : {}),
      logger: quiet,
      browser: Browsers.appropriate('Chrome'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      getMessage: async () => undefined,
    });
    this.sock = sock;
    const own = () => (sock.user?.id ? stripDevice(sock.user.id) : undefined);
    const emit = (events: (WaEvent | undefined)[]) => {
      const list = events.filter(present);
      if (list.length) handlers.onEvents(list);
    };
    const known = new Set<string>();
    const emitGroups = (groups: Parameters<typeof normalizeGroup>[0][]) => {
      for (const g of groups) if (g.id) known.add(g.id);
      handlers.onGroups(groups.map(normalizeGroup).filter(present));
    };
    const refresh = (id: string) => {
      sock
        .groupMetadata(id)
        .then((m) => emitGroups([m]))
        .catch((err: unknown) => this.logger.warn({ err }, 'group metadata refresh failed'));
    };
    // The bulk listing can come back incomplete, so also learn groups from traffic.
    const discover = (jids: (string | null | undefined)[]) => {
      for (const jid of new Set(jids)) {
        if (!jid?.endsWith('@g.us') || known.has(jid)) continue;
        known.add(jid);
        refresh(jid);
      }
    };

    sock.ev.on('creds.update', () => void saveCreds());
    sock.ev.on('connection.update', (update) => {
      if (update.qr) handlers.onQr(update.qr);
      if (update.connection === 'open') {
        handlers.onOpen();
        sock
          .groupFetchAllParticipating()
          .then((all) => {
            const found = Object.values(all);
            this.logger.info({ groups: found.length }, 'group discovery finished');
            emitGroups(found);
          })
          .catch((err: unknown) => this.logger.warn({ err }, 'group discovery failed'));
      }
      if (update.connection === 'close') {
        const error = update.lastDisconnect?.error as (Error & { output?: { statusCode?: number } }) | undefined;
        handlers.onClose({ code: error?.output?.statusCode, reason: error?.message });
      }
    });
    sock.ev.on('messages.upsert', ({ messages }) => {
      discover(messages.map((m) => m.key.remoteJid));
      emit(messages.map((m) => normalizeMessage(m, own(), 'live')));
    });
    sock.ev.on('messaging-history.set', ({ chats, messages }) => {
      discover([...chats.map((c) => c.id), ...messages.map((m) => m.key.remoteJid)]);
      emit(messages.map((m) => normalizeMessage(m, own(), 'history')));
    });
    sock.ev.on('messages.update', (updates) => emit(updates.map((u) => normalizeUpdate(u, own(), WAMessageStubType.REVOKE))));
    sock.ev.on('messages.delete', (event) => {
      if (!('keys' in event)) return;
      emit(event.keys.map((k) => (k.remoteJid && k.id ? { kind: 'delete' as const, groupId: k.remoteJid, id: k.id } : undefined)));
    });
    sock.ev.on('messages.reaction', (reactions) => emit(reactions.map((r) => normalizeReaction(r, own()))));
    sock.ev.on('groups.upsert', (groups) => emitGroups(groups));
    sock.ev.on('groups.update', (groups) => emitGroups(groups));
    sock.ev.on('group-participants.update', ({ id }) => refresh(id));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const sock = this.sock;
    this.sock = undefined;
    await sock?.end(undefined);
  }

  async logout(): Promise<void> {
    await this.sock?.logout();
  }

  async sendText(groupId: string, text: string): Promise<string> {
    if (!this.sock) throw new Error('WhatsApp is not connected');
    // linkPreview: null stops the library from fetching URLs in the message.
    const sent = await this.sock.sendMessage(groupId, { text, linkPreview: null });
    return sent?.key.id ?? 'unknown';
  }
}

export const MAX_MEDIA_BYTES = 8 * 1024 * 1024;

/** Fetches and decrypts one attachment from WhatsApp's media servers. */
export async function downloadMedia(descriptor: MediaDescriptor): Promise<Buffer> {
  // A relative path keeps the request on WhatsApp's own host.
  if (!descriptor.directPath.startsWith('/')) throw new Error('Refusing unexpected media location');
  const stream = await downloadContentFromMessage(
    { mediaKey: Buffer.from(descriptor.mediaKey, 'base64'), directPath: descriptor.directPath },
    descriptor.kind,
    { options: { signal: AbortSignal.timeout(30_000) } },
  );
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += (chunk as Buffer).length;
    if (size > MAX_MEDIA_BYTES) {
      stream.destroy();
      throw new Error('Attachment is too large');
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}
