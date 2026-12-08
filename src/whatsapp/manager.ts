import type { Logger } from '../logger.js';
import type { Transport, TransportFactory, TransportHandlers } from './transport.js';

export type ConnectionState = 'idle' | 'connecting' | 'qr' | 'open' | 'reconnecting' | 'logged_out' | 'replaced' | 'blocked' | 'stopped';

export interface ConnectionSnapshot {
  state: ConnectionState;
  since: number;
  attempts: number;
  detail?: string;
}

export interface ManagerOptions {
  factory: TransportFactory;
  logger: Logger;
  onState?: (s: ConnectionSnapshot) => void;
  onQr?: (qr: string) => void;
  onEvents: TransportHandlers['onEvents'];
  onGroups: TransportHandlers['onGroups'];
  onLoggedOut?: () => void | Promise<void>;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

const LOGGED_OUT = 401;
const FORBIDDEN = 403;
const REPLACED = 440;
const RESTART_REQUIRED = 515;

/** Owns reconnection: exponential backoff, and no retry loop on terminal failures. */
export class ConnectionManager {
  private transport?: Transport;
  private timer?: NodeJS.Timeout;
  /** Incremented per socket so callbacks from a discarded socket are ignored. */
  private generation = 0;
  private current: ConnectionSnapshot = { state: 'idle', since: Date.now(), attempts: 0 };

  constructor(private readonly options: ManagerOptions) {}

  snapshot(): ConnectionSnapshot {
    return this.current;
  }

  async start(): Promise<void> {
    this.clearTimer();
    await this.open('connecting', 0);
  }

  async reconnect(): Promise<void> {
    this.clearTimer();
    await this.discard();
    await this.open('connecting', 0);
  }

  async stop(): Promise<void> {
    this.clearTimer();
    await this.discard();
    this.set('stopped', 0);
  }

  async logout(): Promise<void> {
    this.clearTimer();
    this.generation++;
    try {
      await this.transport?.logout();
    } finally {
      await this.options.onLoggedOut?.();
      await this.discard();
      this.set('logged_out', 0);
    }
  }

  async sendText(groupId: string, text: string): Promise<string> {
    if (this.current.state !== 'open' || !this.transport) throw new Error('WhatsApp is not connected');
    return this.transport.sendText(groupId, text);
  }

  private set(state: ConnectionState, attempts: number, detail?: string): void {
    this.current = { state, since: Date.now(), attempts, detail };
    this.options.onState?.(this.current);
  }

  private clearTimer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async discard(): Promise<void> {
    const old = this.transport;
    this.transport = undefined;
    this.generation++;
    await old?.stop().catch((err: unknown) => this.options.logger.warn({ err }, 'error while closing socket'));
  }

  private async open(state: 'connecting' | 'reconnecting', attempts: number): Promise<void> {
    const generation = ++this.generation;
    const live = () => generation === this.generation;
    this.set(state, attempts);
    const guard = (fn: () => void) => {
      if (!live()) return;
      try {
        fn();
      } catch (err) {
        this.options.logger.error({ err }, 'failed to handle a WhatsApp event');
      }
    };
    try {
      const transport = this.options.factory();
      this.transport = transport;
      await transport.start({
        onQr: (qr) => guard(() => {
          this.set('qr', attempts);
          this.options.onQr?.(qr);
        }),
        onOpen: () => guard(() => this.set('open', 0)),
        onClose: (info) => guard(() => this.closed(info, this.current.attempts)),
        onEvents: (events) => guard(() => this.options.onEvents(events)),
        onGroups: (groups) => guard(() => this.options.onGroups(groups)),
      });
    } catch (err) {
      if (!live()) return;
      this.options.logger.error({ err }, 'could not open WhatsApp socket');
      this.closed({ reason: (err as Error).message }, attempts);
    }
  }

  private closed(info: { code?: number; reason?: string }, attempts: number): void {
    this.options.logger.info({ code: info.code, reason: info.reason }, 'WhatsApp connection closed');
    void this.discard();
    if (info.code === LOGGED_OUT) {
      void this.options.onLoggedOut?.();
      this.set('logged_out', 0, 'The device was unlinked. Run "wa connect" to scan a new QR code.');
      return;
    }
    if (info.code === REPLACED) {
      this.set('replaced', 0, 'Another process took over this session.');
      return;
    }
    if (info.code === FORBIDDEN) {
      this.set('blocked', 0, 'WhatsApp refused the connection. Check your account status on your phone.');
      return;
    }
    const next = attempts + 1;
    const base = this.options.baseDelayMs ?? 1000;
    const max = this.options.maxDelayMs ?? 60_000;
    const delay = info.code === RESTART_REQUIRED ? 0 : Math.min(max, base * 2 ** (next - 1)) * (1 + Math.random() * 0.2);
    this.set('reconnecting', next, info.reason);
    this.clearTimer();
    this.timer = setTimeout(() => void this.open('reconnecting', next), delay);
  }
}
