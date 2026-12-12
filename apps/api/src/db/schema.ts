import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

const timestamps = {
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
};

export const adminUsers = sqliteTable('admin_users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  ...timestamps,
});

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
  csrfToken: text('csrf_token').notNull(),
  expiresAt: text('expires_at').notNull(),
  createdAt: text('created_at').notNull(),
});

export const appSettings = sqliteTable('app_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const whatsappAccounts = sqliteTable('whatsapp_accounts', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  phone: text('phone'),
  onboardingState: text('onboarding_state', { enum: ['FRESH', 'RAMP', 'CATCH_UP', 'STEADY'] }).notNull().default('STEADY'),
  onboardingStartedAt: text('onboarding_started_at'),
  onboardingStageChangedAt: text('onboarding_stage_changed_at'),
  onboardingPausedReason: text('onboarding_paused_reason'),
  referenceAccountId: text('reference_account_id'),
  campaignEnabled: integer('campaign_enabled', { mode: 'boolean' }).notNull().default(true),
  ...timestamps,
}, (table) => [uniqueIndex('whatsapp_accounts_name').on(table.name)]);

export const groups = sqliteTable('groups', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull().references(() => whatsappAccounts.id, { onDelete: 'cascade' }),
  whatsappGroupJid: text('whatsapp_group_jid').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  isTarget: integer('is_target', { mode: 'boolean' }).notNull().default(false),
  isScannerEnabled: integer('is_scanner_enabled', { mode: 'boolean' }).notNull().default(true),
  isExcluded: integer('is_excluded', { mode: 'boolean' }).notNull().default(false),
  isAdmin: integer('is_admin', { mode: 'boolean' }).notNull().default(false),
  lastCampaignSentAt: text('last_campaign_sent_at'),
  lastStatusSentAt: text('last_status_sent_at'),
  communityParentJid: text('community_parent_jid'),
  lastSyncedAt: text('last_synced_at'),
  joinedAt: text('joined_at'),
  ...timestamps,
}, (table) => [uniqueIndex('groups_account_jid').on(table.accountId, table.whatsappGroupJid)]);

export const discoveredLinks = sqliteTable('discovered_links', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull().references(() => whatsappAccounts.id, { onDelete: 'cascade' }),
  inviteUrl: text('invite_url').notNull(),
  inviteCode: text('invite_code').notNull(),
  sourceGroupJid: text('source_group_jid').notNull(),
  sourceGroupName: text('source_group_name').notNull(),
  firstSeenAt: text('first_seen_at').notNull(),
  lastSeenAt: text('last_seen_at').notNull(),
  timesSeen: integer('times_seen').notNull().default(1),
  sourceMessageId: text('source_message_id'),
  status: text('status', { enum: ['NEW', 'VIEWED', 'USED', 'ARCHIVED'] }).notNull().default('NEW'),
  notes: text('notes'),
}, (table) => [uniqueIndex('discovered_links_account_url').on(table.accountId, table.inviteUrl)]);

export const linkOccurrences = sqliteTable('link_occurrences', {
  id: text('id').primaryKey(),
  linkId: text('link_id').notNull().references(() => discoveredLinks.id, { onDelete: 'cascade' }),
  sourceGroupJid: text('source_group_jid').notNull(),
  occurredAt: text('occurred_at').notNull(),
});

export const sourceMessages = sqliteTable('source_messages', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull().references(() => whatsappAccounts.id, { onDelete: 'cascade' }),
  chatJid: text('chat_jid').notNull(),
  messageId: text('message_id').notNull(),
  payload: text('payload').notNull(),
  preview: text('preview').notNull(),
  createdAt: text('created_at').notNull(),
}, (table) => [uniqueIndex('source_messages_account_message_ref').on(table.accountId, table.chatJid, table.messageId)]);

export const campaigns = sqliteTable('campaigns', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull().references(() => whatsappAccounts.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  sourceMessageReference: text('source_message_reference').notNull().references(() => sourceMessages.id),
  status: text('status', { enum: ['DRAFT', 'QUEUED', 'RUNNING', 'PAUSED', 'COMPLETED', 'STOPPED', 'FAILED'] }).notNull().default('DRAFT'),
  intervalSeconds: integer('interval_seconds').notNull(),
  intervalSecondsList: text('interval_seconds_list').notNull().default('[0]'),
  dailyRunTime: text('daily_run_time'),
  nextRunAt: text('next_run_at'),
  lastRunAt: text('last_run_at'),
  scheduleConfig: text('schedule_config').notNull().default('{"type":"ONCE"}'),
  autoAddJoinedGroups: integer('auto_add_joined_groups', { mode: 'boolean' }).notNull().default(false),
  shuffleOrder: integer('shuffle_order', { mode: 'boolean' }).notNull().default(true),
  pauseReason: text('pause_reason'),
  // Campaigns split across accounts share one distribution id; the source
  // messages stay owned by the account that captured them.
  distributionId: text('distribution_id'),
  sourceAccountId: text('source_account_id'),
  deliveryMode: text('delivery_mode', { enum: ['MESSAGE', 'GROUP_STATUS'] }).notNull().default('MESSAGE'),
  targetAllGroups: integer('target_all_groups', { mode: 'boolean' }).notNull().default(false),
  // When set, the campaign was auto-paused on the daily send budget and resumes
  // itself at this time (the next UTC midnight, when the budget refills).
  autoResumeAt: text('auto_resume_at'),
  createdAt: text('created_at').notNull(),
  startedAt: text('started_at'),
  completedAt: text('completed_at'),
});

export const campaignTargets = sqliteTable('campaign_targets', {
  id: text('id').primaryKey(),
  campaignId: text('campaign_id').notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  groupJid: text('group_jid').notNull(),
  groupName: text('group_name').notNull(),
  position: integer('position').notNull(),
  status: text('status', { enum: ['QUEUED', 'WAITING', 'SENDING', 'SENT', 'FAILED', 'CANCELLED', 'UNCOVERED'] }).notNull().default('QUEUED'),
  scheduledAt: text('scheduled_at'),
  sentAt: text('sent_at'),
  errorMessage: text('error_message'),
  attemptCount: integer('attempt_count').notNull().default(0),
}, (table) => [
  uniqueIndex('campaign_targets_campaign_group').on(table.campaignId, table.groupJid),
  uniqueIndex('campaign_targets_sent_group').on(table.campaignId, table.groupJid, table.status),
]);

export const campaignSources = sqliteTable('campaign_sources', {
  id: text('id').primaryKey(),
  campaignId: text('campaign_id').notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  sourceMessageId: text('source_message_id').notNull().references(() => sourceMessages.id, { onDelete: 'cascade' }),
  position: integer('position').notNull(),
  createdAt: text('created_at').notNull(),
}, (table) => [
  uniqueIndex('campaign_sources_campaign_message').on(table.campaignId, table.sourceMessageId),
]);

export const operationalLogs = sqliteTable('operational_logs', {
  id: text('id').primaryKey(),
  level: text('level').notNull(),
  event: text('event').notNull(),
  details: text('details'),
  createdAt: text('created_at').notNull(),
});

export const actionLog = sqliteTable('action_log', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull().references(() => whatsappAccounts.id, { onDelete: 'cascade' }),
  action: text('action').notNull(),
  createdAt: text('created_at').notNull(),
}, (table) => [index('action_log_account_action_created').on(table.accountId, table.action, table.createdAt)]);

export const joinQueue = sqliteTable('join_queue', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull().references(() => whatsappAccounts.id, { onDelete: 'cascade' }),
  inviteUrl: text('invite_url').notNull(),
  inviteCode: text('invite_code').notNull(),
  status: text('status', { enum: ['QUEUED', 'JOINED', 'FAILED', 'CANCELLED'] }).notNull().default('QUEUED'),
  source: text('source', { enum: ['MANUAL', 'ONBOARDING'] }).notNull().default('MANUAL'),
  groupJid: text('group_jid'),
  errorMessage: text('error_message'),
  position: integer('position').notNull().default(0),
  createdAt: text('created_at').notNull(),
  joinedAt: text('joined_at'),
  failedAt: text('failed_at'),
}, (table) => [uniqueIndex('join_queue_account_url').on(table.accountId, table.inviteUrl)]);

export const onboardingDaily = sqliteTable('onboarding_daily', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull().references(() => whatsappAccounts.id, { onDelete: 'cascade' }),
  day: text('day').notNull(),
  dailyTarget: integer('daily_target').notNull(),
  quietBlocks: text('quiet_blocks').notNull(),
  joinedCount: integer('joined_count').notNull().default(0),
  createdAt: text('created_at').notNull(),
}, (table) => [uniqueIndex('onboarding_daily_account_day').on(table.accountId, table.day)]);

export const groupInviteLinks = sqliteTable('group_invite_links', {
  groupJid: text('group_jid').primaryKey(),
  inviteUrl: text('invite_url').notNull(),
  fetchedAt: text('fetched_at').notNull(),
  fetchedByAccountId: text('fetched_by_account_id').notNull(),
});

/**
 * The group an invite code points at, resolved through WhatsApp's invite-info
 * query. Onboarding uses it to tell a link for a target group from an
 * unrelated discovered link without accepting the invite first.
 */
export const inviteTargets = sqliteTable('invite_targets', {
  inviteCode: text('invite_code').primaryKey(),
  groupJid: text('group_jid').notNull().default(''),
  groupName: text('group_name'),
  resolvedAt: text('resolved_at').notNull(),
});

export const groupActivity = sqliteTable('group_activity', {
  groupJid: text('group_jid').primaryKey(),
  lastCampaignSentAt: text('last_campaign_sent_at'),
  lastStatusSentAt: text('last_status_sent_at'),
  updatedAt: text('updated_at').notNull(),
});
