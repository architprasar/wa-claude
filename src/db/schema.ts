import { blob, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

const bool = (name: string, def: boolean) => integer(name, { mode: 'boolean' }).notNull().default(def);

export const groups = sqliteTable('groups', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description'),
  participantCount: integer('participant_count').notNull().default(0),
  discoveredAt: integer('discovered_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const participants = sqliteTable(
  'participants',
  {
    groupId: text('group_id').notNull(),
    id: text('id').notNull(),
    altId: text('alt_id'),
    name: text('name'),
    isAdmin: bool('is_admin', false),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.groupId, t.id] }), index('participants_alt_idx').on(t.groupId, t.altId)],
);

export const groupPermissions = sqliteTable('group_permissions', {
  groupId: text('group_id').primaryKey(),
  enabled: bool('enabled', false),
  paused: bool('paused', false),
  readMessages: bool('read_messages', true),
  historicalAccess: bool('historical_access', true),
  historyLimit: integer('history_limit').notNull().default(100),
  allowedParticipants: text('allowed_participants', { mode: 'json' }).$type<string[]>().notNull(),
  blockedParticipants: text('blocked_participants', { mode: 'json' }).$type<string[]>().notNull(),
  readMedia: bool('read_media', false),
  allowLinks: bool('allow_links', true),
  allowClaudeResponses: bool('allow_claude_responses', true),
  allowSending: bool('allow_sending', false),
  requireApproval: bool('require_approval', true),
  persistentMemory: bool('persistent_memory', true),
  retentionDays: integer('retention_days'),
  memoryRetentionDays: integer('memory_retention_days'),
  authorizedAt: integer('authorized_at'),
  version: integer('version').notNull().default(1),
  updatedAt: integer('updated_at').notNull(),
});

export const messages = sqliteTable(
  'messages',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    groupId: text('group_id').notNull(),
    id: text('id').notNull(),
    senderId: text('sender_id').notNull(),
    senderAlt: text('sender_alt'),
    senderName: text('sender_name'),
    fromMe: bool('from_me', false),
    timestamp: integer('timestamp').notNull(),
    type: text('type').notNull(),
    body: text('body').notNull().default(''),
    quotedId: text('quoted_id'),
    media: text('media', { mode: 'json' }).$type<{ mimetype?: string; size?: number; fileName?: string; seconds?: number }>(),
    mediaRef: blob('media_ref', { mode: 'buffer' }),
    reactions: text('reactions', { mode: 'json' }).$type<Record<string, string>>(),
    editedAt: integer('edited_at'),
    ingestedAt: integer('ingested_at').notNull(),
  },
  (t) => [
    uniqueIndex('messages_group_msg_idx').on(t.groupId, t.id),
    index('messages_group_ts_idx').on(t.groupId, t.timestamp),
    index('messages_sender_idx').on(t.senderId),
  ],
);

export const memoryRecords = sqliteTable(
  'memory_records',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    groupId: text('group_id').notNull(),
    kind: text('kind', { enum: ['fact', 'note', 'event', 'followup', 'topic', 'person'] }).notNull(),
    content: text('content').notNull(),
    source: text('source', { enum: ['user', 'claude'] }).notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('memory_group_idx').on(t.groupId, t.kind)],
);

export const summaries = sqliteTable(
  'conversation_summaries',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    groupId: text('group_id').notNull(),
    kind: text('kind', { enum: ['rolling', 'daily'] }).notNull(),
    content: text('content').notNull(),
    fromTs: integer('from_ts').notNull(),
    toTs: integer('to_ts').notNull(),
    lastSeq: integer('last_seq').notNull(),
    messageCount: integer('message_count').notNull(),
    policyVersion: integer('policy_version').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('summaries_group_idx').on(t.groupId, t.createdAt)],
);

export const tasks = sqliteTable(
  'tasks',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    groupId: text('group_id').notNull(),
    title: text('title').notNull(),
    owner: text('owner'),
    due: text('due'),
    status: text('status', { enum: ['open', 'done'] }).notNull().default('open'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('tasks_group_idx').on(t.groupId, t.status)],
);

export const decisions = sqliteTable(
  'decisions',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    groupId: text('group_id').notNull(),
    decision: text('decision').notNull(),
    context: text('context'),
    decidedOn: text('decided_on'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('decisions_group_idx').on(t.groupId)],
);

export const approvals = sqliteTable(
  'pending_approvals',
  {
    id: text('id').primaryKey(),
    groupId: text('group_id').notNull(),
    message: text('message').notNull(),
    messageHash: text('message_hash').notNull(),
    policyVersion: integer('policy_version').notNull(),
    status: text('status', {
      enum: ['pending', 'approved', 'sending', 'sent', 'rejected', 'expired', 'invalidated', 'failed'],
    }).notNull(),
    reason: text('reason'),
    proposedBy: text('proposed_by', { enum: ['claude', 'user'] }).notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    resolvedAt: integer('resolved_at'),
    sentMessageId: text('sent_message_id'),
  },
  (t) => [index('approvals_status_idx').on(t.status), index('approvals_group_idx').on(t.groupId)],
);

export const auditLogs = sqliteTable(
  'audit_logs',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    ts: integer('ts').notNull(),
    actor: text('actor', { enum: ['user', 'claude', 'system'] }).notNull(),
    action: text('action').notNull(),
    groupId: text('group_id'),
    outcome: text('outcome', { enum: ['ok', 'denied', 'error'] }).notNull(),
    detail: text('detail', { mode: 'json' }).$type<Record<string, unknown>>(),
  },
  (t) => [index('audit_ts_idx').on(t.ts), index('audit_group_idx').on(t.groupId)],
);

export const appSettings = sqliteTable('app_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

export const waAuth = sqliteTable('wa_auth', {
  key: text('key').primaryKey(),
  value: blob('value', { mode: 'buffer' }).notNull(),
});
