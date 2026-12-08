import { render } from 'ink-testing-library';
import { describe, expect, it } from 'vitest';
import { Dashboard } from '../src/tui/dashboard.js';
import { VERSION } from '../src/version.js';
import { makeApp, TEAM } from './helpers.js';

const tick = () => new Promise((r) => setTimeout(r, 40));

describe('dashboard', () => {
  it('shows status and requires confirmation to allow a group or enable sending', async () => {
    const app = makeApp();
    const ui = render(<Dashboard app={app} />);
    const press = async (key: string) => {
      ui.stdin.write(key);
      await tick();
    };
    await tick();
    expect(ui.lastFrame()).toContain(`wa-claude ${VERSION}`);
    expect(ui.lastFrame()).toContain('0 groups enabled');
    expect(ui.lastFrame()).toContain('Recent activity');

    await press('2');
    expect(ui.lastFrame()).toContain('Family');
    await press('\u001B[B'); // down to Project Team
    await press('a');
    expect(ui.lastFrame()).toContain('[y/N]');
    expect(app.permissions.get(TEAM).enabled).toBe(false);
    await press('y');
    expect(app.permissions.get(TEAM).enabled).toBe(true);

    await press('s');
    await press('n');
    expect(app.permissions.get(TEAM).allowSending).toBe(false);
    ui.unmount();
  });

  it('displays the exact pending message and approves it only after y', async () => {
    const app = makeApp();
    app.permissions.allow(TEAM);
    app.permissions.update(TEAM, { allowSending: true });
    const a = app.approvals.propose(TEAM, 'Meet at noon', 'claude');
    const ui = render(<Dashboard app={app} />);
    await tick();
    ui.stdin.write('3');
    await tick();
    expect(ui.lastFrame()).toContain('Meet at noon');
    expect(ui.lastFrame()).toContain('Project Team');
    ui.stdin.write('y');
    await tick();
    expect(app.approvals.get(a.id).status).toBe('pending');
    ui.stdin.write('y');
    await tick();
    expect(app.approvals.get(a.id).status).toBe('approved');
    ui.unmount();
  });
});
