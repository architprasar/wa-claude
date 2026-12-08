import { proto, WAMessageStubType, type WAMessage } from 'baileys';
import { describe, expect, it } from 'vitest';
import { normalizeGroup, normalizeMessage, normalizeReaction, normalizeUpdate } from '../src/whatsapp/normalize.js';
import { ALICE, ME_JID, TEAM } from './helpers.js';

const raw = (content: proto.IMessage, over: Partial<WAMessage['key']> = {}): WAMessage =>
  ({ key: { remoteJid: TEAM, id: 'A1', participant: ALICE, fromMe: false, ...over }, message: content, messageTimestamp: 1_700_000_000, pushName: 'Alice' });

describe('Baileys event normalisation', () => {
  it('reads text, replies and ephemeral wrappers', () => {
    expect(normalizeMessage(raw({ conversation: 'hi' }), ME_JID, 'live')).toMatchObject({ type: 'text', text: 'hi', senderId: ALICE, timestamp: 1_700_000_000_000 });
    const reply = { extendedTextMessage: { text: 'yes', contextInfo: { stanzaId: 'Q1' } } };
    expect(normalizeMessage(raw({ ephemeralMessage: { message: reply } }), ME_JID, 'live')).toMatchObject({ text: 'yes', quotedId: 'Q1' });
  });

  it('keeps media metadata without downloading, and hides view-once content', () => {
    const image = { imageMessage: { caption: 'c', mimetype: 'image/jpeg', fileLength: 5, mediaKey: Buffer.from('k'), directPath: '/d' } };
    expect(normalizeMessage(raw(image), ME_JID, 'live')).toMatchObject({ type: 'image', text: 'c', media: { size: 5 }, mediaDescriptor: { directPath: '/d' } });
    const once = normalizeMessage(raw({ viewOnceMessageV2: { message: image } }), ME_JID, 'live');
    expect(once).toMatchObject({ type: 'other', text: '[view-once message]' });
    expect(once).not.toHaveProperty('mediaDescriptor');
  });

  it('ignores direct chats and protocol messages, and attributes own messages', () => {
    expect(normalizeMessage(raw({ conversation: 'dm' }, { remoteJid: ALICE }), ME_JID, 'live')).toBeUndefined();
    expect(normalizeMessage(raw({ protocolMessage: {} }), ME_JID, 'live')).toBeUndefined();
    expect(normalizeMessage(raw({ conversation: 'x' }, { fromMe: true, participant: undefined }), ME_JID, 'live')).toMatchObject({ senderId: ME_JID, fromMe: true });
  });

  it('maps revokes, edits, reactions and group metadata', () => {
    const key = { remoteJid: TEAM, id: 'A1', participant: ALICE };
    expect(normalizeUpdate({ key, update: { message: null, messageStubType: WAMessageStubType.REVOKE } }, ME_JID, WAMessageStubType.REVOKE)).toMatchObject({ kind: 'delete', id: 'A1' });
    expect(
      normalizeUpdate({ key, update: { message: { editedMessage: { message: { conversation: 'new' } } } } }, ME_JID, WAMessageStubType.REVOKE),
    ).toMatchObject({ kind: 'edit', text: 'new', senderId: ALICE });
    expect(normalizeReaction({ key, reaction: { text: '🎉', key: { participant: ALICE } } }, ME_JID)).toMatchObject({ kind: 'reaction', emoji: '🎉' });
    expect(normalizeGroup({ id: TEAM, subject: 'S', participants: [{ id: '5@lid', phoneNumber: ALICE, admin: 'admin' }] })).toMatchObject({
      participants: [{ id: '5@lid', altId: ALICE, isAdmin: true }],
    });
  });
});
