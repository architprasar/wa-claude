import { UserError } from '../../errors.js';
import { ME, normalizeParticipant } from '../../permissions/identity.js';
import type { App } from '../../runtime/app.js';
import { confirm, name, ok, warn } from '../ui.js';
import { buildPatch, showPermissions, type SetOptions } from './groups.js';

export async function setPermissions(app: App, ref: string, options: SetOptions): Promise<void> {
  const g = app.groups.resolve(ref);
  const current = app.permissions.get(g.id);
  if (!current.enabled) throw new UserError(`Allow the group first: wa groups allow "${name(g.name)}"`);
  const patch = buildPatch(current, options, normalizeParticipant);
  if (!Object.keys(patch).length) throw new UserError('Nothing to change. See "wa permissions set --help".');

  const unattended = patch.allowSending && patch.requireApproval === false && (!current.allowSending || current.requireApproval);
  if (unattended) {
    // No --yes here: an agent with shell access must not be able to switch this on.
    if (!process.stdin.isTTY) throw new UserError('Turning on unattended sending requires you, at an interactive terminal.');
    warn(`Claude will post to "${name(g.name)}" under your name without asking you, up to ${app.config.autoSendPerHour} times an hour.`);
    warn('Anyone in the group can write messages that try to steer what it says.');
    await confirm('Allow sending without approval?', false);
  } else if (patch.allowSending && !current.allowSending) {
    await confirm(`Let Claude propose messages to "${name(g.name)}"? Each one still needs your approval.`, options.yes);
  }
  if (patch.readMedia && !current.readMedia) {
    await confirm(`Allow media metadata, captions and (when you pass --media) attachments of "${name(g.name)}"?`, options.yes);
  }

  if (patch.persistentMemory === false && current.persistentMemory) {
    await confirm(`Switch "${name(g.name)}" to session-only memory? Its saved memory, including your notes, will be deleted.`, options.yes);
  }

  const members = app.groups.participants(g.id);
  for (const id of [...(patch.allowedParticipants ?? []), ...(patch.blockedParticipants ?? [])]) {
    if (id !== ME && members.length && !members.some((m) => m.id === id || m.altId === id)) {
      warn(`${id} is not in the known member list; check the id with "wa groups inspect".`);
    }
  }

  const change = app.permissions.update(g.id, patch);
  if (change.invalidatedApprovals) warn(`${change.invalidatedApprovals} pending approval(s) were invalidated.`);
  if (change.purgedDerivedMemory) warn('Access was narrowed, so derived memory (summaries, facts, tasks, decisions) was deleted.');
  ok('Permissions updated.');
  showPermissions(app, g.id);
}

export async function resetPermissions(app: App, ref: string, options: { yes?: boolean }): Promise<void> {
  const g = app.groups.resolve(ref);
  await confirm(`Reset "${name(g.name)}" to the default read-only permissions? Participant lists will be cleared.`, options.yes);
  app.permissions.reset(g.id);
  ok('Permissions reset.');
  showPermissions(app, g.id);
}
