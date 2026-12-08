import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../src/logger.js';
import { ServiceLock } from '../src/runtime/lock.js';
import { ConnectionService, serviceStatus } from '../src/runtime/service.js';
import { ConnectionManager, type ManagerOptions } from '../src/whatsapp/manager.js';
import { FakeTransport, makeApp, message, TEAM, tempDir, texts } from './helpers.js';

beforeEach(() => {
  FakeTransport.instances = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

const latest = () => FakeTransport.instances.at(-1)!;

function manager(over: Partial<ManagerOptions> = {}) {
  return new ConnectionManager({
    factory: () => new FakeTransport(),
    logger: silentLogger(),
    onEvents: () => {},
    onGroups: () => {},
    baseDelayMs: 100,
    maxDelayMs: 1000,
    ...over,
  });
}

describe('connection recovery', () => {
  it('reconnects with growing backoff and resets after success', async () => {
    const m = manager();
    await m.start();
    for (const [attempt, wait] of [[1, 100], [2, 200], [3, 400]] as const) {
      latest().handlers.onClose({ code: 428 });
      expect(m.snapshot()).toMatchObject({ state: 'reconnecting', attempts: attempt });
      const count = FakeTransport.instances.length;
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(FakeTransport.instances).toHaveLength(count);
      await vi.advanceTimersByTimeAsync(wait * 0.25 + 1);
      expect(FakeTransport.instances).toHaveLength(count + 1);
    }
    latest().handlers.onOpen();
    expect(m.snapshot()).toMatchObject({ state: 'open', attempts: 0 });
    await m.stop();
  });

  it.each([
    [401, 'logged_out'],
    [440, 'replaced'],
    [403, 'blocked'],
  ])('does not loop on terminal code %i', async (code, state) => {
    const onLoggedOut = vi.fn();
    const m = manager({ onLoggedOut });
    await m.start();
    latest().handlers.onClose({ code });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(m.snapshot().state).toBe(state);
    expect(FakeTransport.instances).toHaveLength(1);
    expect(onLoggedOut).toHaveBeenCalledTimes(code === 401 ? 1 : 0);
  });

  it('restarts at once after pairing, and ignores events from the old socket', async () => {
    const events = vi.fn();
    const m = manager({ onEvents: events });
    await m.start();
    const old = latest();
    old.handlers.onClose({ code: 515 });
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeTransport.instances).toHaveLength(2);
    old.handlers.onClose({ code: 401 });
    old.handlers.onEvents([message()]);
    expect(events).not.toHaveBeenCalled();
    expect(m.snapshot().state).toBe('reconnecting');
    await m.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(FakeTransport.instances).toHaveLength(2);
  });

  it('retries when the socket cannot be created', async () => {
    let calls = 0;
    const m = manager({
      factory: () => {
        if (++calls < 3) throw new Error('offline');
        return new FakeTransport();
      },
    });
    await m.start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toBe(3);
    await m.stop();
  });

  it('refuses to send when not connected', async () => {
    const m = manager();
    await m.start();
    await expect(m.sendText(TEAM, 'x')).rejects.toThrow(/not connected/);
    await m.stop();
  });
});

describe('connection service', () => {
  it('ingests across reconnects, sends approvals, and releases the lock', async () => {
    const app = makeApp();
    app.permissions.allow(TEAM);
    app.permissions.update(TEAM, { allowSending: true });
    const service = new ConnectionService(app, {}, () => new FakeTransport());
    await service.start();
    latest().handlers.onOpen();
    expect(serviceStatus(app)).toMatchObject({ running: true, state: 'open' });

    const first = message({ text: 'before drop' });
    latest().handlers.onEvents([first]);
    latest().handlers.onClose({ code: 408 });
    const a = app.approvals.propose(TEAM, 'queued while offline', 'claude');
    app.approvals.approve(a.id);
    await vi.advanceTimersByTimeAsync(2000);
    expect(app.approvals.get(a.id).status).toBe('approved');

    latest().handlers.onOpen();
    // WhatsApp redelivers on reconnect; the duplicate is ignored.
    latest().handlers.onEvents([first, message({ text: 'after drop' })]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(texts(app)).toEqual(['before drop', 'after drop']);
    expect(latest().sent).toEqual([{ groupId: TEAM, text: 'queued while offline' }]);

    await service.stop();
    expect(latest().stopped).toBe(true);
    expect(serviceStatus(app)).toMatchObject({ running: false, state: 'disconnected' });
  });

  it('reconnects on the signal sent by "wa reconnect" and unregisters afterwards', async () => {
    const before = process.listenerCount('SIGUSR2');
    const service = new ConnectionService(makeApp(), {}, () => new FakeTransport());
    await service.start();
    process.emit('SIGUSR2', 'SIGUSR2');
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeTransport.instances).toHaveLength(2);
    expect(FakeTransport.instances[0]!.stopped).toBe(true);
    await service.stop();
    expect(process.listenerCount('SIGUSR2')).toBe(before);
  });

  it('discovers groups without granting access to them', async () => {
    const app = makeApp();
    const service = new ConnectionService(app, {}, () => new FakeTransport());
    await service.start();
    latest().handlers.onGroups([{ id: '333@g.us', name: 'New Group' }]);
    latest().handlers.onEvents([message({ groupId: '333@g.us', text: 'nobody asked' })]);
    expect(app.groups.get('333@g.us')?.name).toBe('New Group');
    expect(app.permissions.get('333@g.us').enabled).toBe(false);
    expect(app.db.$client.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 0 });
    await service.stop();
  });

  it('allows only one holder of the session', () => {
    const dir = tempDir();
    const lock = new ServiceLock(dir);
    lock.acquire();
    expect(() => new ServiceLock(dir).acquire()).toThrow(/already connected/);
    lock.release();
    expect(lock.holder()).toBeUndefined();
  });
});
