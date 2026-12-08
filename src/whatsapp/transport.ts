import type { GroupInfo } from '../groups/groups.js';
import type { WaEvent } from '../ingest/types.js';

export interface TransportHandlers {
  onQr(qr: string): void;
  onOpen(): void;
  onClose(info: { code?: number; reason?: string }): void;
  onEvents(events: WaEvent[]): void;
  onGroups(groups: GroupInfo[]): void;
}

/** One WhatsApp socket lifetime. A new transport is created for every (re)connection. */
export interface Transport {
  start(handlers: TransportHandlers): Promise<void>;
  /** Closes the socket but keeps the linked session. */
  stop(): Promise<void>;
  /** Unlinks this device from the account. */
  logout(): Promise<void>;
  sendText(groupId: string, text: string): Promise<string>;
}

export type TransportFactory = () => Transport;
