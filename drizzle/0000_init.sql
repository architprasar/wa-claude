CREATE TABLE `app_settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `pending_approvals` (
	`id` text PRIMARY KEY NOT NULL,
	`group_id` text NOT NULL,
	`message` text NOT NULL,
	`message_hash` text NOT NULL,
	`policy_version` integer NOT NULL,
	`status` text NOT NULL,
	`reason` text,
	`proposed_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`resolved_at` integer,
	`sent_message_id` text
);
--> statement-breakpoint
CREATE INDEX `approvals_status_idx` ON `pending_approvals` (`status`);--> statement-breakpoint
CREATE INDEX `approvals_group_idx` ON `pending_approvals` (`group_id`);--> statement-breakpoint
CREATE TABLE `audit_logs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`ts` integer NOT NULL,
	`actor` text NOT NULL,
	`action` text NOT NULL,
	`group_id` text,
	`outcome` text NOT NULL,
	`detail` text
);
--> statement-breakpoint
CREATE INDEX `audit_ts_idx` ON `audit_logs` (`ts`);--> statement-breakpoint
CREATE INDEX `audit_group_idx` ON `audit_logs` (`group_id`);--> statement-breakpoint
CREATE TABLE `decisions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`group_id` text NOT NULL,
	`decision` text NOT NULL,
	`context` text,
	`decided_on` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `decisions_group_idx` ON `decisions` (`group_id`);--> statement-breakpoint
CREATE TABLE `group_permissions` (
	`group_id` text PRIMARY KEY NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`paused` integer DEFAULT false NOT NULL,
	`read_messages` integer DEFAULT true NOT NULL,
	`historical_access` integer DEFAULT true NOT NULL,
	`history_limit` integer DEFAULT 100 NOT NULL,
	`allowed_participants` text NOT NULL,
	`blocked_participants` text NOT NULL,
	`read_media` integer DEFAULT false NOT NULL,
	`allow_links` integer DEFAULT true NOT NULL,
	`allow_claude_responses` integer DEFAULT true NOT NULL,
	`allow_sending` integer DEFAULT false NOT NULL,
	`require_approval` integer DEFAULT true NOT NULL,
	`persistent_memory` integer DEFAULT true NOT NULL,
	`retention_days` integer,
	`memory_retention_days` integer,
	`authorized_at` integer,
	`version` integer DEFAULT 1 NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `groups` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`participant_count` integer DEFAULT 0 NOT NULL,
	`discovered_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `memory_records` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`group_id` text NOT NULL,
	`kind` text NOT NULL,
	`content` text NOT NULL,
	`source` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `memory_group_idx` ON `memory_records` (`group_id`,`kind`);--> statement-breakpoint
CREATE TABLE `messages` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`group_id` text NOT NULL,
	`id` text NOT NULL,
	`sender_id` text NOT NULL,
	`sender_alt` text,
	`sender_name` text,
	`from_me` integer DEFAULT false NOT NULL,
	`timestamp` integer NOT NULL,
	`type` text NOT NULL,
	`body` text DEFAULT '' NOT NULL,
	`quoted_id` text,
	`media` text,
	`media_ref` blob,
	`reactions` text,
	`edited_at` integer,
	`ingested_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `messages_group_msg_idx` ON `messages` (`group_id`,`id`);--> statement-breakpoint
CREATE INDEX `messages_group_ts_idx` ON `messages` (`group_id`,`timestamp`);--> statement-breakpoint
CREATE INDEX `messages_sender_idx` ON `messages` (`sender_id`);--> statement-breakpoint
CREATE TABLE `participants` (
	`group_id` text NOT NULL,
	`id` text NOT NULL,
	`alt_id` text,
	`name` text,
	`is_admin` integer DEFAULT false NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`group_id`, `id`)
);
--> statement-breakpoint
CREATE INDEX `participants_alt_idx` ON `participants` (`group_id`,`alt_id`);--> statement-breakpoint
CREATE TABLE `conversation_summaries` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`group_id` text NOT NULL,
	`kind` text NOT NULL,
	`content` text NOT NULL,
	`from_ts` integer NOT NULL,
	`to_ts` integer NOT NULL,
	`last_seq` integer NOT NULL,
	`message_count` integer NOT NULL,
	`policy_version` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `summaries_group_idx` ON `conversation_summaries` (`group_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `tasks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`group_id` text NOT NULL,
	`title` text NOT NULL,
	`owner` text,
	`due` text,
	`status` text DEFAULT 'open' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `tasks_group_idx` ON `tasks` (`group_id`,`status`);--> statement-breakpoint
CREATE TABLE `wa_auth` (
	`key` text PRIMARY KEY NOT NULL,
	`value` blob NOT NULL
);
