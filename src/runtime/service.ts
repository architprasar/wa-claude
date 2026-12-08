import type { IngestResult } from '../ingest/pipeline.js';
import type { WaEvent } from '../ingest/types.js';
import { clearSession } from '../whatsapp/auth-state.js';
import { BaileysTransport } from '../whatsapp/baileys.js';
import { ConnectionManager, type ConnectionSnapshot, type ConnectionState } from '../whatsapp/manager.js';
import type { TransportFactory } from '../whatsapp/transport.js';
import type { App } from './app.js';
import { ServiceLock } from './lock.js';
import { getSetting, setSetting } from './settings.js';

export interface ServiceHooks {
  onState?: (s: ConnectionSnapshot) => void;
  onQr?: (qr: string) => void;
  onStored?: (event: WaEvent, result: IngestResult) => void;
  onSent?: (approvalId: string, status: string) => void;
  onGroups?: (count: number) => void;
}

export interface ServiceStatus {
  running: boolean;
  pid?: number;
  state: ConnectionState | 'disconnected' | 'unresponsive';
  since?: number;
  lastEventAt?: number;
  detail?: string;
}

const HEARTBEAT_MS = 3000;
const OUTBOX_MS = 1500;
const SWEEP_MS = 60 * 60_000;

/** The long-running process that holds the socket, ingests messages and sends approved ones. */
export class ConnectionService {
  readonly manager: ConnectionManager;
  private readonly lock: ServiceLock;
  private timers: NodeJS.Timeout[] = [];
  private lastEventAt?: number;
  private dispatching = false;
  private started = false;
  /** `wa reconnect` signals whichever process holds the lock. */
  private readonly onReconnectSignal = () => void this.manager.reconnect();

  constructor(
    private readonly app: App,
    private readonly hooks: ServiceHooks = {},
    factory?: TransportFactory,
  ) {
    this.lock = new ServiceLock(app.config.dataDir);
    this.manager = new ConnectionManager({
      factory: factory ?? (() => new BaileysTransport(app.db, app.config.masterSecret, app.logger)),
      logger: app.logger,
      onQr: hooks.onQr,
      onState: (s) => {
        this.heartbeat();
        app.audit.record({ actor: 'system', action: 'connection.state', detail: { state: s.state, attempts: s.attempts } });
        hooks.onState?.(s);
      },
      onEvents: (events) => {
        this.lastEventAt = Date.now();
        for (const event of events) {
          try {
            const result = app.ingest.ingest(event);
            if (result === 'stored' || result === 'updated' || result === 'deleted') hooks.onStored?.(event, result);
          } catch (err) {
            app.logger.error({ err }, 'ingestion failed');
          }
        }
      },
      onGroups: (groups) => {
        this.lastEventAt = Date.now();
        for (const g of groups) app.groups.upsert(g);
        hooks.onGroups?.(groups.length);
      },
      onLoggedOut: () => clearSession(app.db),
    });
  }

  async start(): Promise<void> {
    this.lock.acquire();
    this.started = true;
    process.on('SIGUSR2', this.onReconnectSignal);
    this.app.approvals.recoverInterrupted();
    this.app.retention.purgeSessionOnly();
    this.app.retention.sweep();
    this.timers = [
      setInterval(() => this.heartbeat(), HEARTBEAT_MS),
      setInterval(() => void this.flushOutbox(), OUTBOX_MS),
      setInterval(() => this.app.retention.sweep(), SWEEP_MS),
    ];
    await this.manager.start();
  }

  async flushOutbox(): Promise<void> {
    if (this.dispatching || this.manager.snapshot().state !== 'open') return;
    this.dispatching = true;
    try {
      const done = await this.app.approvals.dispatch((groupId, text) => this.manager.sendText(groupId, text));
      for (const a of done) this.hooks.onSent?.(a.id, a.status);
    } catch (err) {
      this.app.logger.error({ err }, 'outbox processing failed');
    } finally {
      this.dispatching = false;
    }
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.timers.forEach(clearInterval);
    await this.manager.stop();
    process.off('SIGUSR2', this.onReconnectSignal);
    this.app.retention.purgeSessionOnly();
    this.heartbeat();
    this.lock.release();
  }

  private heartbeat(): void {
    const s = this.manager.snapshot();
    setSetting(
      this.app.db,
      'connection',
      JSON.stringify({ state: s.state, since: s.since, detail: s.detail, lastEventAt: this.lastEventAt, at: Date.now() }),
    );
  }
}

export function serviceStatus(app: App): ServiceStatus {
  const pid = new ServiceLock(app.config.dataDir).holder();
  const raw = getSetting(app.db, 'connection');
  const beat = raw ? (JSON.parse(raw) as { state: ConnectionState; since: number; detail?: string; lastEventAt?: number; at: number }) : undefined;
  if (!pid) {
    const terminal = beat && ['logged_out', 'replaced', 'blocked'].includes(beat.state);
    return { running: false, state: terminal ? beat.state : 'disconnected', detail: terminal ? beat.detail : undefined };
  }
  if (!beat) return { running: true, pid, state: 'connecting' };
  const stale = Date.now() - beat.at > HEARTBEAT_MS * 5;
  return { running: true, pid, state: stale ? 'unresponsive' : beat.state, since: beat.since, lastEventAt: beat.lastEventAt, detail: beat.detail };
}
