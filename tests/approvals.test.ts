import { describe, expect, it, vi } from 'vitest';
import { makeApp, message, TEAM } from './helpers.js';

function sending() {
  const app = makeApp({ env: { APPROVAL_TTL_MINUTES: '10' } });
  app.permissions.allow(TEAM);
  app.permissions.update(TEAM, { allowSending: true });
  app.ingest.ingest(message());
  return app;
}
const sender = () => vi.fn(async (_g: string, _t: string) => 'wa-id');

describe('approval workflow', () => {
  it('is impossible while sending is disabled (the default)', () => {
    const app = makeApp();
    app.permissions.allow(TEAM);
    expect(() => app.approvals.propose(TEAM, 'hello', 'claude')).toThrow(/Sending is disabled/);
  });

  it('sends the exact text, once, only after approval', async () => {
    const app = sending();
    const send = sender();
    const a = app.approvals.propose(TEAM, 'See you at 5', 'claude');
    await app.approvals.dispatch(send);
    expect(send).not.toHaveBeenCalled();
    app.approvals.approve(a.id);
    await Promise.all([app.approvals.dispatch(send), app.approvals.dispatch(send)]);
    await app.approvals.dispatch(send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(TEAM, 'See you at 5');
    expect(app.approvals.get(a.id)).toMatchObject({ status: 'sent', sentMessageId: 'wa-id' });
    expect(() => app.approvals.approve(a.id)).toThrow(/sent/);
  });

  it('never sends a rejected message', async () => {
    const app = sending();
    const send = sender();
    const a = app.approvals.propose(TEAM, 'no', 'claude');
    app.approvals.reject(a.id);
    expect(() => app.approvals.approve(a.id)).toThrow(/rejected/);
    await app.approvals.dispatch(send);
    expect(send).not.toHaveBeenCalled();
  });

  it('expires pending and approved-but-unsent messages', async () => {
    vi.useFakeTimers();
    try {
      const app = sending();
      const send = sender();
      const pending = app.approvals.propose(TEAM, 'one', 'claude');
      const approved = app.approvals.propose(TEAM, 'two', 'claude');
      app.approvals.approve(approved.id);
      vi.advanceTimersByTime(11 * 60_000);
      expect(() => app.approvals.approve(pending.id)).toThrow(/expired/);
      await app.approvals.dispatch(send);
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['sending disabled', { allowSending: false }],
    ['unrelated change', { historyLimit: 5 }],
    ['paused', { paused: true }],
  ])('invalidates approvals when permissions change: %s', async (_label, patch) => {
    const app = sending();
    const send = sender();
    const a = app.approvals.propose(TEAM, 'stale', 'claude');
    const b = app.approvals.propose(TEAM, 'approved but stale', 'claude');
    app.approvals.approve(b.id);
    expect(app.permissions.update(TEAM, patch).invalidatedApprovals).toBe(2);
    expect(() => app.approvals.approve(a.id)).toThrow(/invalidated/);
    await app.approvals.dispatch(send);
    expect(send).not.toHaveBeenCalled();
  });

  it('stays invalid even if the permission is restored', () => {
    const app = sending();
    const a = app.approvals.propose(TEAM, 'x', 'claude');
    app.permissions.update(TEAM, { allowSending: false });
    app.permissions.update(TEAM, { allowSending: true });
    expect(() => app.approvals.approve(a.id)).toThrow();
  });

  it('revalidates at send time, independently of the invalidation on change', async () => {
    const app = sending();
    const send = sender();
    const a = app.approvals.propose(TEAM, 'x', 'claude');
    app.approvals.approve(a.id);
    app.db.$client.prepare('UPDATE group_permissions SET allow_sending = 0').run();
    await app.approvals.dispatch(send);
    expect(send).not.toHaveBeenCalled();
    expect(app.approvals.get(a.id).status).toBe('invalidated');
  });

  it('refuses a message altered in storage', async () => {
    const app = sending();
    const send = sender();
    const a = app.approvals.propose(TEAM, 'pay Alice', 'claude');
    app.approvals.approve(a.id);
    app.db.$client.prepare("UPDATE pending_approvals SET message = 'pay Mallory'").run();
    await app.approvals.dispatch(send);
    expect(send).not.toHaveBeenCalled();
  });

  it('does not retry failed or interrupted sends', async () => {
    const app = sending();
    const a = app.approvals.propose(TEAM, 'x', 'claude');
    app.approvals.approve(a.id);
    await app.approvals.dispatch(async () => {
      throw new Error('boom');
    });
    expect(app.approvals.get(a.id)).toMatchObject({ status: 'failed', reason: 'boom' });
    const b = app.approvals.propose(TEAM, 'y', 'claude');
    app.db.$client.prepare("UPDATE pending_approvals SET status = 'sending' WHERE id = ?").run(b.id);
    app.approvals.recoverInterrupted();
    expect(app.approvals.get(b.id).status).toBe('failed');
  });

  it('strips invisible and control characters before the user reviews the text', () => {
    const app = sending();
    const a = app.approvals.propose(TEAM, 'hi\u202E evil\u200B\x1b[2J there\x07', 'claude');
    expect(a.message).toBe('hi evil there');
  });
});

describe('unattended sending', () => {
  function unattended() {
    const app = makeApp({ env: { AUTO_SEND_PER_HOUR: '2' } });
    app.permissions.allow(TEAM);
    app.permissions.update(TEAM, { allowSending: true, requireApproval: false });
    return app;
  }

  it('sends without approval, up to the hourly cap, then waits for you', async () => {
    const app = unattended();
    const send = sender();
    expect(app.approvals.propose(TEAM, 'one', 'claude').status).toBe('approved');
    expect(app.approvals.propose(TEAM, 'two', 'claude').status).toBe('approved');
    expect(app.approvals.propose(TEAM, 'three', 'claude').status).toBe('pending');
    await app.approvals.dispatch(send);
    expect(send.mock.calls.map((c) => c[1]).sort()).toEqual(['one', 'two']);
  });

  it('does not post the same reply twice', async () => {
    const app = unattended();
    const send = sender();
    const first = app.approvals.propose(TEAM, 'same', 'claude');
    await app.approvals.dispatch(send);
    expect(app.approvals.propose(TEAM, 'same', 'claude').id).toBe(first.id);
    await app.approvals.dispatch(send);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('drops queued replies when permissions change', async () => {
    const app = unattended();
    const send = sender();
    app.approvals.propose(TEAM, 'queued', 'claude');
    app.permissions.update(TEAM, { requireApproval: true });
    await app.approvals.dispatch(send);
    expect(send).not.toHaveBeenCalled();
  });
});
