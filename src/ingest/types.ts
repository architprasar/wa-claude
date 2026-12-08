export type MessageType = 'text' | 'image' | 'video' | 'audio' | 'document' | 'sticker' | 'other';

export interface MediaDescriptor {
  kind: 'image' | 'video' | 'audio' | 'document' | 'sticker';
  /** base64 */
  mediaKey: string;
  directPath: string;
  url?: string;
}

export interface Sender {
  senderId: string;
  senderAlt?: string;
  fromMe: boolean;
}

export type WaEvent =
  | ({
      kind: 'message';
      groupId: string;
      id: string;
      senderName?: string;
      timestamp: number;
      type: MessageType;
      text: string;
      quotedId?: string;
      media?: { mimetype?: string; size?: number; fileName?: string; seconds?: number };
      mediaDescriptor?: MediaDescriptor;
      source: 'live' | 'history';
    } & Sender)
  | ({ kind: 'edit'; groupId: string; id: string; text: string } & Sender)
  | { kind: 'delete'; groupId: string; id: string }
  | ({ kind: 'reaction'; groupId: string; id: string; emoji: string } & Sender);
