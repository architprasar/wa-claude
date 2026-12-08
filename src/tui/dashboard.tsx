import { Box, Text, useApp, useInput } from 'ink';
import { useCallback, useEffect, useRef, useState } from 'react';
import { formatTime } from '../ai/render.js';
import { renderQr } from '../cli/qr.js';
import type { App } from '../runtime/app.js';
import { ServiceLock } from '../runtime/lock.js';
import { ConnectionService, serviceStatus, type ServiceStatus } from '../runtime/service.js';
import { clean, cleanLine } from '../security/sanitize.js';
import { APP_NAME, VERSION } from '../version.js';

const VIEWS = ['Overview', 'Groups', 'Approvals', 'Ask'] as const;
type View = (typeof VIEWS)[number];
const PAGE = 10;

export type ApiStatus = { ok: boolean; detail: string } | undefined;

interface Confirmation {
  question: string;
  run: () => void;
}

function snapshot(app: App) {
  const groups = app.groups
    .list()
    .map((g) => ({ ...g, policy: app.permissions.get(g.id) }))
    .sort((a, b) => Number(b.policy.enabled) - Number(a.policy.enabled) || a.name.localeCompare(b.name));
  return {
    status: serviceStatus(app),
    groups,
    pending: app.approvals.list('pending'),
    activity: app.audit.recent(8),
  };
}

function Connection({ status }: { status: ServiceStatus }) {
  const color = status.state === 'open' ? 'green' : ['connecting', 'reconnecting', 'qr'].includes(status.state) ? 'yellow' : 'red';
  const label = status.state === 'open' ? 'connected' : status.state === 'qr' ? 'scan the QR code' : status.state.replace('_', ' ');
  return <Text color={color}>● {label}</Text>;
}

function windowed<T>(items: T[], selected: number): { item: T; index: number }[] {
  const start = Math.max(0, Math.min(selected - Math.floor(PAGE / 2), items.length - PAGE));
  return items.slice(start, start + PAGE).map((item, i) => ({ item, index: start + i }));
}

export function Dashboard({ app, checkApi }: { app: App; checkApi?: () => Promise<ApiStatus> }) {
  const { exit } = useApp();
  const [data, setData] = useState(() => snapshot(app));
  const [view, setView] = useState<View>('Overview');
  const [selected, setSelected] = useState(0);
  const [api, setApi] = useState<ApiStatus>();
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [qr, setQr] = useState<string>();
  const [askGroup, setAskGroup] = useState(0);
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState<string>();
  const [busy, setBusy] = useState(false);
  const service = useRef<ConnectionService>(undefined);

  const refresh = useCallback(() => setData(snapshot(app)), [app]);

  useEffect(() => {
    const timer = setInterval(refresh, 1500);
    void checkApi?.().then(setApi);
    return () => clearInterval(timer);
  }, [refresh, checkApi]);

  const attempt = (fn: () => string | void) => {
    try {
      const text = fn();
      setNotice(text ? { text } : undefined);
    } catch (err) {
      setNotice({ text: (err as Error).message, error: true });
    }
    refresh();
  };

  const connect = () => {
    const holder = new ServiceLock(app.config.dataDir).holder();
    if (holder && holder !== process.pid) {
      setNotice({ text: 'Already connected by another process.' });
      return;
    }
    const previous = service.current;
    const next = new ConnectionService(app, {
      onQr: (code) => void renderQr(code).then(setQr),
      onState: (s) => {
        if (s.state !== 'qr') setQr(undefined);
      },
    });
    service.current = next;
    // A previous attempt may have ended (logged out, replaced) while still holding the lock.
    void (previous?.stop() ?? Promise.resolve())
      .then(() => next.start())
      .catch((err: Error) => setNotice({ text: err.message, error: true }));
    setNotice({ text: 'Connecting…' });
  };

  const quit = useCallback(() => {
    void (service.current?.stop() ?? Promise.resolve()).finally(exit);
  }, [exit]);

  // `wa disconnect` from another terminal must close the connection cleanly.
  useEffect(() => {
    process.on('SIGTERM', quit);
    process.on('SIGHUP', quit);
    return () => {
      process.off('SIGTERM', quit);
      process.off('SIGHUP', quit);
    };
  }, [quit]);

  const enabled = data.groups.filter((g) => g.policy.enabled);
  const askable = enabled.filter((g) => !g.policy.paused && g.policy.readMessages && g.policy.allowClaudeResponses);
  const items = view === 'Groups' ? data.groups.length : view === 'Approvals' ? data.pending.length : 0;
  const cursor = Math.max(0, Math.min(selected, items - 1));

  const submit = () => {
    const group = askable[askGroup % Math.max(1, askable.length)];
    if (!group || !question.trim()) return;
    setBusy(true);
    setAnswer(undefined);
    app.intelligence
      .ask(group.id, question)
      .then((r) => {
        setAnswer(r.answer + (r.proposals.length ? `\n\n[${r.proposals.length} message(s) proposed]` : ''));
        setNotice(undefined);
      })
      .catch((err: Error) => setNotice({ text: err.message, error: true }))
      .finally(() => {
        setBusy(false);
        refresh();
      });
  };

  useInput((input, key) => {
    if (key.ctrl && input === 'c') return quit();
    if (confirmation) {
      if (input === 'y') attempt(confirmation.run);
      else setNotice({ text: 'Cancelled.' });
      setConfirmation(undefined);
      return;
    }
    if (key.tab) {
      setView(VIEWS[(VIEWS.indexOf(view) + 1) % VIEWS.length]!);
      setSelected(0);
      setNotice(undefined);
      return;
    }
    if (view === 'Ask') {
      if (key.escape) return setView('Overview');
      if (busy) return;
      if (key.return) return submit();
      if (key.upArrow || key.leftArrow) return setAskGroup((n) => (n + Math.max(1, askable.length) - 1) % Math.max(1, askable.length));
      if (key.downArrow || key.rightArrow) return setAskGroup((n) => (n + 1) % Math.max(1, askable.length));
      if (key.backspace || key.delete) return setQuestion((q) => q.slice(0, -1));
      if (input && !key.ctrl && !key.meta) setQuestion((q) => (q + clean(input)).slice(0, 500));
      return;
    }
    if (input === 'q') return quit();
    if (input === 'c') return connect();
    const number = Number(input);
    if (number >= 1 && number <= VIEWS.length) {
      setView(VIEWS[number - 1]!);
      setSelected(0);
      setNotice(undefined);
      return;
    }
    if (key.upArrow) return setSelected(Math.max(0, cursor - 1));
    if (key.downArrow) return setSelected(Math.min(items - 1, cursor + 1));

    if (view === 'Groups') {
      const g = data.groups[cursor];
      if (!g) return;
      const p = g.policy;
      const label = cleanLine(g.name, 40);
      const ask = (q: string, run: () => string) => setConfirmation({ question: q, run });
      if (input === 'a' && !p.enabled) {
        ask(`Allow "${label}" (${g.id})? Messages will be stored and may be sent to Claude.`, () => {
          app.permissions.allow(g.id);
          return `${label} allowed (read-only).`;
        });
      } else if (input === 'd' && p.enabled) {
        ask(`Deny "${label}"?`, () => {
          app.permissions.deny(g.id);
          return `${label} denied.`;
        });
      } else if (!p.enabled) {
        return;
      } else if (input === 'p') {
        attempt(() => {
          app.permissions.setPaused(g.id, !p.paused);
          return `${label} ${p.paused ? 'resumed' : 'paused'}.`;
        });
      } else if (input === 'm') {
        const toggle = () => {
          app.permissions.update(g.id, { readMedia: !p.readMedia });
          return `Media ${p.readMedia ? 'disabled' : 'enabled'}.`;
        };
        if (p.readMedia) attempt(toggle);
        else ask(`Enable media access for "${label}"?`, toggle);
      } else if (input === 's') {
        const toggle = () => {
          app.permissions.update(g.id, { allowSending: !p.allowSending });
          return `Sending ${p.allowSending ? 'disabled' : 'enabled (approval required)'}.`;
        };
        if (p.allowSending) attempt(toggle);
        else ask(`Let Claude propose messages to "${label}"? Each still needs approval.`, toggle);
      }
    }

    if (view === 'Approvals') {
      const a = data.pending[cursor];
      if (!a) return;
      if (input === 'y') {
        setConfirmation({
          question: `Send exactly this message to "${cleanLine(app.groups.name(a.groupId), 40)}"?`,
          run: () => {
            app.approvals.approve(a.id);
            const connected = serviceStatus(app).state === 'open';
            return connected ? 'Approved; sending.' : 'Approved. It will be sent once connected (press c).';
          },
        });
      } else if (input === 'n') {
        attempt(() => {
          app.approvals.reject(a.id);
          return 'Rejected.';
        });
      }
    }
  });

  const group = data.groups[cursor];
  const approval = data.pending[cursor];
  const target = askable[askGroup % Math.max(1, askable.length)];

  return (
    <Box flexDirection="column" paddingX={1}>
      <Box gap={2}>
        <Text bold color="cyan">
          {APP_NAME} {VERSION}
        </Text>
        <Connection status={data.status} />
        <Text color={api ? (api.ok ? 'green' : 'red') : 'gray'}>Claude: {api ? (api.ok ? 'ready' : 'unavailable') : checkApi ? 'checking…' : app.config.model}</Text>
        <Text>{enabled.length} groups enabled</Text>
        <Text color={data.pending.length ? 'yellow' : undefined}>{data.pending.length} pending</Text>
      </Box>
      <Box gap={2} marginTop={1}>
        {VIEWS.map((v, i) => (
          <Text key={v} inverse={v === view}>
            {` ${i + 1} ${v} `}
          </Text>
        ))}
      </Box>

      {view === 'Overview' && (
        <Box flexDirection="column" marginTop={1}>
          {qr && (
            <Box flexDirection="column">
              <Text>{qr}</Text>
              <Text>WhatsApp → Settings → Linked devices → Link a device</Text>
            </Box>
          )}
          {data.status.detail && <Text color="yellow">{cleanLine(data.status.detail, 200)}</Text>}
          {api && !api.ok && <Text color="red">{cleanLine(api.detail, 200)}</Text>}
          <Text bold>Recent activity</Text>
          {data.activity.length === 0 && <Text dimColor>Nothing yet.</Text>}
          {data.activity.map((a) => (
            <Text key={a.id} color={a.outcome === 'ok' ? undefined : 'red'}>
              <Text dimColor>{formatTime(a.ts)} </Text>
              {a.actor.padEnd(7)}
              {cleanLine(a.action, 40)}
              <Text dimColor>{a.groupId ? `  ${cleanLine(app.groups.name(a.groupId), 30)}` : ''}</Text>
            </Text>
          ))}
        </Box>
      )}

      {view === 'Groups' && (
        <Box flexDirection="column" marginTop={1}>
          {data.groups.length === 0 && <Text dimColor>No groups yet. Press c to connect and discover them.</Text>}
          {windowed(data.groups, cursor).map(({ item: g, index }) => (
            <Text key={g.id} inverse={index === cursor}>
              <Text color={!g.policy.enabled ? 'gray' : g.policy.paused ? 'yellow' : 'green'}>
                {!g.policy.enabled ? '○ denied ' : g.policy.paused ? '◐ paused ' : '● allowed'}
              </Text>
              {'  '}
              {cleanLine(g.name, 50)}
            </Text>
          ))}
          {group && (
            <Box flexDirection="column" borderStyle="round" paddingX={1} marginTop={1}>
              <Text dimColor>{group.id}</Text>
              {group.policy.enabled ? (
                <Text>
                  history {group.policy.historyLimit}
                  {group.policy.historicalAccess ? '' : ' (new only)'} · media {group.policy.readMedia ? 'on' : 'off'} · links{' '}
                  {group.policy.allowLinks ? 'on' : 'off'} · send {!group.policy.allowSending ? 'off' : group.policy.requireApproval ? 'approval' : 'ALLOW'} · memory{' '}
                  {group.policy.persistentMemory ? 'persistent' : 'session'} · blocked {group.policy.blockedParticipants.length} · allow-list{' '}
                  {group.policy.allowedParticipants.length || 'everyone'}
                </Text>
              ) : (
                <Text>Not authorized: nothing from this group is stored or visible to Claude.</Text>
              )}
            </Box>
          )}
          <Text dimColor>↑↓ select · a allow · d deny · p pause · m media · s send</Text>
        </Box>
      )}

      {view === 'Approvals' && (
        <Box flexDirection="column" marginTop={1}>
          {data.pending.length === 0 && <Text dimColor>No pending approvals.</Text>}
          {windowed(data.pending, cursor).map(({ item: a, index }) => (
            <Text key={a.id} inverse={index === cursor}>
              {a.id} → {cleanLine(app.groups.name(a.groupId), 40)}
            </Text>
          ))}
          {approval && (
            <Box flexDirection="column" borderStyle="round" paddingX={1} marginTop={1}>
              <Text bold>To: {cleanLine(app.groups.name(approval.groupId))}</Text>
              <Text dimColor>
                {approval.groupId} · proposed by {approval.proposedBy} · expires {formatTime(approval.expiresAt)}
              </Text>
              <Text>{clean(approval.message)}</Text>
            </Box>
          )}
          <Text dimColor>↑↓ select · y approve · n reject</Text>
        </Box>
      )}

      {view === 'Ask' && (
        <Box flexDirection="column" marginTop={1}>
          {!target ? (
            <Text dimColor>Allow a group first (view 2).</Text>
          ) : (
            <>
              <Text>
                Group: <Text color="cyan">{cleanLine(target.name, 50)}</Text> <Text dimColor>(←→ to change)</Text>
              </Text>
              <Text>
                › {question}
                <Text inverse> </Text>
              </Text>
              {busy && <Text color="yellow">Asking Claude…</Text>}
              {answer && (
                <Box borderStyle="round" paddingX={1}>
                  <Text>{clean(answer)}</Text>
                </Box>
              )}
              <Text dimColor>enter ask · esc back · tab next view</Text>
            </>
          )}
        </Box>
      )}

      <Box marginTop={1} flexDirection="column">
        {confirmation && <Text color="yellow">{confirmation.question} [y/N]</Text>}
        {notice && !confirmation && <Text color={notice.error ? 'red' : 'green'}>{cleanLine(notice.text, 300)}</Text>}
        {view !== 'Ask' && <Text dimColor>tab switch · {data.status.state === 'open' ? '' : 'c connect · '}q quit</Text>}
      </Box>
    </Box>
  );
}
