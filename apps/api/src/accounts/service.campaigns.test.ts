// End-to-end test of multi-account campaign splitting through AccountService.
// The second account is marked connected in memory, so no WhatsApp session is
// opened and nothing is sent. Env vars must be set before importing config.

process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = `/tmp/wa-account-campaigns-test-${process.pid}.db`;

const { bootstrapDatabase } = await import('../db/bootstrap.js');
const { db } = await import('../db/client.js');
const { AccountService } = await import('./service.js');
const { JoinQueueService } = await import('../joins/service.js');
const { OnboardingService } = await import('../onboarding/service.js');

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import test, { after, before } from 'node:test';
import { and, eq, inArray } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { campaignTargets, campaigns, groups, whatsappAccounts } from '../db/schema.js';

const noop = () => {};
const loggerStub = { info: noop, error: noop, warn: noop, debug: noop, fatal: noop, trace: noop, silent: noop, child: noop } as unknown as FastifyBaseLogger;
const SECOND_ACCOUNT_ID = 'second-account';

async function markConnected(accounts: InstanceType<typeof AccountService>, accountId: string): Promise<void> {
  const runtime = await accounts.get(accountId);
  (runtime.whatsapp as unknown as { getStatus: () => unknown }).getStatus = () => ({
    state: 'CONNECTED', phone: null, lastConnectedAt: null, qrDataUrl: null, error: null,
  });
}

async function addGroup(accountId: string, jid: string): Promise<void> {
  const timestamp = new Date().toISOString();
  await db.insert(groups).values({
    id: randomUUID(), accountId, whatsappGroupJid: jid, name: jid,
    description: null, isTarget: false, isScannerEnabled: true, isExcluded: false,
    lastCampaignSentAt: null, lastSyncedAt: timestamp, joinedAt: null,
    createdAt: timestamp, updatedAt: timestamp,
  });
}

before(async () => {
  await bootstrapDatabase();
  const timestamp = new Date().toISOString();
  await db.insert(whatsappAccounts).values({ id: SECOND_ACCOUNT_ID, name: 'Second account', phone: null, createdAt: timestamp, updatedAt: timestamp });
  await addGroup('main', 'split-one@g.us');
  await addGroup('main', 'split-two@g.us');
  await addGroup(SECOND_ACCOUNT_ID, 'split-two@g.us');
});

after(() => {
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(`${process.env.DATABASE_PATH}${suffix}`, { force: true });
  }
});

test('creating a campaign splits targets across connected accounts', async () => {
  const accounts = new AccountService(loggerStub);
  const secondRuntime = await accounts.get(SECOND_ACCOUNT_ID);
  (secondRuntime.whatsapp as unknown as { getStatus: () => { state: string } }).getStatus = () => ({
    state: 'CONNECTED', phone: null, lastConnectedAt: null, qrDataUrl: null, error: null,
  });
  const mainRuntime = await accounts.get('main');
  const captured = await mainRuntime.campaigns.captureManualSource({ text: 'Split source', label: 'Split source' });

  const created = await accounts.createCampaign('main', {
    name: 'Split through AccountService',
    sourceMessageId: undefined,
    sourceMessageIds: [captured.sources[0].id],
    groupJids: ['split-one@g.us', 'split-two@g.us'],
    schedule: { type: 'ONCE' },
  }) as {
    id: string;
    distributionId: string | null;
    targets: Array<unknown>;
    accounts?: Array<unknown>;
    sourceContent?: { text: string } | null;
    editGroups?: Array<{ whatsappGroupJid: string }>;
  };

  assert.ok(created.distributionId, 'two connected accounts produce a distribution');
  assert.equal(created.targets.length, 2);
  assert.equal(created.accounts?.length, 2);
  assert.equal(created.sourceContent?.text, 'Split source');
  assert.deepEqual(created.editGroups?.map((group) => group.whatsappGroupJid).sort(), ['split-one@g.us', 'split-two@g.us']);

  const shards = await db.select().from(campaigns).where(eq(campaigns.distributionId, created.distributionId));
  assert.equal(shards.length, 2);
  assert.ok(shards.every((shard) => shard.sourceAccountId === 'main'));
  assert.deepEqual(shards.map((shard) => shard.accountId).sort(), ['main', SECOND_ACCOUNT_ID]);

  const listed = await accounts.listCampaigns();
  const card = listed.find((campaign) => campaign.distributionId === created.distributionId);
  assert.ok(card);
  assert.equal(card.targets.length, 2);
  assert.equal(card.accountId, 'main', 'the owner shard represents the combined card');

  await accounts.campaignAction(created.id, 'delete');
  const left = await db.select().from(campaigns).where(eq(campaigns.distributionId, created.distributionId));
  assert.equal(left.length, 0, 'deleting the combined campaign removes every shard');
});

test('creating an account runtime starts the join queue processor', async () => {
  const originalStart = JoinQueueService.prototype.start;
  let starts = 0;
  JoinQueueService.prototype.start = function (this: InstanceType<typeof JoinQueueService>) {
    starts += 1;
    return originalStart.call(this);
  };
  try {
    const accounts = new AccountService(loggerStub);
    await accounts.get('main');
    assert.equal(starts, 1);
  } finally {
    JoinQueueService.prototype.start = originalStart;
  }
});

test('a status campaign splits across accounts that are members', async () => {
  const accounts = new AccountService(loggerStub);
  const secondRuntime = await accounts.get(SECOND_ACCOUNT_ID);
  (secondRuntime.whatsapp as unknown as { getStatus: () => { state: string } }).getStatus = () => ({
    state: 'CONNECTED', phone: null, lastConnectedAt: null, qrDataUrl: null, error: null,
  });
  const mainRuntime = await accounts.get('main');
  const captured = await mainRuntime.campaigns.captureManualSource({ text: 'Split status', label: 'Split status' });
  const created = await accounts.createCampaign('main', {
    name: 'Split status', sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
    groupJids: ['split-one@g.us', 'split-two@g.us'], deliveryMode: 'GROUP_STATUS', schedule: { type: 'ONCE' },
  }) as { id: string; distributionId: string | null; targets: Array<{ groupJid: string }>; accounts?: Array<unknown> };
  assert.ok(created.distributionId, 'status campaigns use the same shard model');
  assert.equal(created.targets.length, 2);
  assert.equal(created.accounts?.length, 2);

  const rows = await db.select().from(campaigns).where(eq(campaigns.distributionId, created.distributionId));
  assert.deepEqual(rows.map((row) => row.accountId).sort(), ['main', SECOND_ACCOUNT_ID]);
  assert.ok(rows.every((row) => row.deliveryMode === 'GROUP_STATUS'));
  const secondShard = rows.find((row) => row.accountId === SECOND_ACCOUNT_ID)!;
  const secondTargets = await db.select({ groupJid: campaignTargets.groupJid }).from(campaignTargets)
    .where(eq(campaignTargets.campaignId, secondShard.id));
  assert.deepEqual(secondTargets.map((target) => target.groupJid), ['split-two@g.us']);

  await accounts.campaignAction(created.id, 'delete');
});

test('rebalance moves pending targets to a newly connected member and promotes uncovered groups', async () => {
  const accounts = new AccountService(loggerStub);
  const thirdId = randomUUID();
  const timestamp = new Date().toISOString();
  await db.insert(whatsappAccounts).values({
    id: thirdId, name: `Third rebalance ${thirdId}`, phone: null,
    onboardingState: 'RAMP', createdAt: timestamp, updatedAt: timestamp,
  });
  for (const jid of ['rebalance-one@g.us', 'rebalance-two@g.us', 'rebalance-pending@g.us']) await addGroup('main', jid);
  await addGroup('main', 'rebalance-sent@g.us');
  await addGroup(thirdId, 'rebalance-pending@g.us');
  await addGroup(thirdId, 'rebalance-ghost@g.us');
  await markConnected(accounts, SECOND_ACCOUNT_ID);

  const mainRuntime = await accounts.get('main');
  const captured = await mainRuntime.campaigns.captureManualSource({ text: 'Rebalance', label: 'Rebalance' });
  const created = await accounts.createCampaign('main', {
    name: 'Rebalance load', sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
    groupJids: ['rebalance-one@g.us', 'rebalance-two@g.us', 'rebalance-pending@g.us', 'rebalance-sent@g.us', 'rebalance-ghost@g.us'],
    schedule: { type: 'ONCE' },
  }) as { id: string; distributionId: string | null };
  assert.ok(created.distributionId);
  await db.update(campaigns).set({ status: 'RUNNING', startedAt: timestamp }).where(eq(campaigns.id, created.id));
  await db.update(campaignTargets).set({ status: 'SENT', sentAt: timestamp })
    .where(and(eq(campaignTargets.campaignId, created.id), eq(campaignTargets.groupJid, 'rebalance-sent@g.us')));
  // Cooldown the destination groups so the new shard's worker parks instead of
  // trying to send on the offline test socket.
  await db.update(groups).set({ lastCampaignSentAt: timestamp })
    .where(and(eq(groups.accountId, thirdId), eq(groups.isExcluded, false)));

  await markConnected(accounts, thirdId);
  const result = await accounts.rebalanceDistribution(created.distributionId);
  assert.equal(result.moved, 1);
  assert.equal(result.uncoveredPromoted, 1);

  const shards = await db.select().from(campaigns).where(eq(campaigns.distributionId, created.distributionId));
  const thirdShard = shards.find((shard) => shard.accountId === thirdId);
  assert.ok(thirdShard, 'a shard is cloned for the new member account');
  assert.equal(thirdShard.status, 'RUNNING');
  const thirdJids = (await db.select({ jid: campaignTargets.groupJid }).from(campaignTargets)
    .where(eq(campaignTargets.campaignId, thirdShard.id))).map((row) => row.jid).sort();
  assert.deepEqual(thirdJids, ['rebalance-ghost@g.us', 'rebalance-pending@g.us']);
  const sent = await db.select({ status: campaignTargets.status }).from(campaignTargets)
    .where(and(eq(campaignTargets.campaignId, created.id), eq(campaignTargets.groupJid, 'rebalance-sent@g.us')));
  assert.equal(sent[0]?.status, 'SENT', 'sent rows never move');

  await accounts.campaignAction(created.id, 'stop');
});

test('rebalance never targets a paused shard and leaves sent or sending rows alone', async () => {
  const accounts = new AccountService(loggerStub);
  const timestamp = new Date().toISOString();
  for (const jid of ['paused-target@g.us', 'sent-target@g.us', 'sending-target@g.us']) {
    await addGroup('main', jid);
    await addGroup(SECOND_ACCOUNT_ID, jid);
  }
  await markConnected(accounts, 'main');
  await markConnected(accounts, SECOND_ACCOUNT_ID);
  const mainRuntime = await accounts.get('main');
  const captured = await mainRuntime.campaigns.captureManualSource({ text: 'Paused destination', label: 'Paused destination' });
  const plan = await mainRuntime.campaigns.plan({
    name: 'Paused destination', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['paused-target@g.us', 'sent-target@g.us', 'sending-target@g.us'], schedule: { type: 'ONCE' },
  } as never);
  const distributionId = randomUUID();
  const mainShard = await mainRuntime.campaigns.createFromPlan(plan, ['paused-target@g.us', 'sent-target@g.us', 'sending-target@g.us'], { distributionId, sourceAccountId: 'main' });
  const secondRuntime = await accounts.get(SECOND_ACCOUNT_ID);
  const secondShard = await secondRuntime.campaigns.createFromPlan(plan, [], { distributionId, sourceAccountId: 'main' });
  await db.update(campaigns).set({ status: 'RUNNING', startedAt: timestamp }).where(eq(campaigns.id, mainShard.id));
  await db.update(campaigns).set({ status: 'PAUSED' }).where(eq(campaigns.id, secondShard.id));
  await db.update(campaignTargets).set({ status: 'SENT', sentAt: timestamp })
    .where(and(eq(campaignTargets.campaignId, mainShard.id), eq(campaignTargets.groupJid, 'sent-target@g.us')));
  await db.update(campaignTargets).set({ status: 'SENDING' })
    .where(and(eq(campaignTargets.campaignId, mainShard.id), eq(campaignTargets.groupJid, 'sending-target@g.us')));

  const result = await accounts.rebalanceDistribution(distributionId);
  assert.equal(result.moved, 0, 'a paused shard cannot receive targets');
  const rows = await db.select({ jid: campaignTargets.groupJid, status: campaignTargets.status, campaignId: campaignTargets.campaignId })
    .from(campaignTargets).where(eq(campaignTargets.campaignId, mainShard.id));
  assert.deepEqual(rows.map((row) => [row.jid, row.status]).sort(), [
    ['paused-target@g.us', 'QUEUED'],
    ['sending-target@g.us', 'SENDING'],
    ['sent-target@g.us', 'SENT'],
  ]);
  const secondTargets = await db.select().from(campaignTargets).where(eq(campaignTargets.campaignId, secondShard.id));
  assert.equal(secondTargets.length, 0);
});

test('campaign_enabled=false keeps an account out of assignments and moves its pending work away', async () => {
  const accounts = new AccountService(loggerStub);
  const disabledId = randomUUID();
  const timestamp = new Date().toISOString();
  await db.insert(whatsappAccounts).values({
    id: disabledId, name: `Disabled ${disabledId}`, phone: null, onboardingState: 'STEADY',
    campaignEnabled: false, createdAt: timestamp, updatedAt: timestamp,
  });
  await addGroup('main', 'disabled-group@g.us');
  await addGroup(disabledId, 'disabled-group@g.us');
  await markConnected(accounts, 'main');
  await markConnected(accounts, disabledId);

  const mainRuntime = await accounts.get('main');
  const captured = await mainRuntime.campaigns.captureManualSource({ text: 'Disabled account', label: 'Disabled account' });
  const created = await accounts.createCampaign('main', {
    name: 'Disabled assignment', sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
    groupJids: ['disabled-group@g.us'], schedule: { type: 'ONCE' },
  }) as { id: string; distributionId: string | null };
  assert.equal(created.distributionId, null, 'the disabled account is not a participant');

  const plan = await mainRuntime.campaigns.plan({
    name: 'Disabled distribution', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['disabled-group@g.us'], schedule: { type: 'ONCE' },
  } as never);
  const distributionId = randomUUID();
  const mainShard = await mainRuntime.campaigns.createFromPlan(plan, [], { distributionId, sourceAccountId: 'main' });
  const disabledRuntime = await accounts.get(disabledId);
  const disabledShard = await disabledRuntime.campaigns.createFromPlan(plan, ['disabled-group@g.us'], { distributionId, sourceAccountId: 'main' });
  await db.update(campaigns).set({ status: 'RUNNING', startedAt: timestamp }).where(eq(campaigns.id, mainShard.id));
  await db.update(campaigns).set({ status: 'RUNNING', startedAt: timestamp }).where(eq(campaigns.id, disabledShard.id));

  const result = await accounts.rebalanceDistribution(distributionId);
  assert.equal(result.moved, 1);
  const shards = await db.select().from(campaigns).where(eq(campaigns.distributionId, distributionId));
  assert.deepEqual(shards.map((shard) => shard.accountId), ['main'], 'the empty disabled shard is removed');
  const mainJids = (await db.select({ jid: campaignTargets.groupJid }).from(campaignTargets)
    .where(eq(campaignTargets.campaignId, mainShard.id))).map((row) => row.jid);
  assert.deepEqual(mainJids, ['disabled-group@g.us']);
  await db.update(campaigns).set({ status: 'STOPPED' }).where(eq(campaigns.id, mainShard.id));
});

test('a disconnected status shard auto-starts when its account connects', async () => {
  const accounts = new AccountService(loggerStub);
  const timestamp = new Date().toISOString();
  await addGroup('main', 'autostart-status@g.us');
  await addGroup(SECOND_ACCOUNT_ID, 'autostart-status@g.us');
  const mainRuntime = await accounts.get('main');
  const captured = await mainRuntime.campaigns.captureManualSource({ text: 'Auto start', label: 'Auto start' });
  const plan = await mainRuntime.campaigns.plan({
    name: 'Auto start status', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['autostart-status@g.us'], deliveryMode: 'GROUP_STATUS', schedule: { type: 'ONCE' },
  } as never);
  const distributionId = randomUUID();
  const ownerShard = await mainRuntime.campaigns.createFromPlan(plan, ['autostart-status@g.us'], { distributionId, sourceAccountId: 'main' });
  const secondRuntime = await accounts.get(SECOND_ACCOUNT_ID);
  const secondShard = await secondRuntime.campaigns.createFromPlan(plan, ['autostart-status@g.us'], { distributionId, sourceAccountId: 'main' });
  await db.update(campaigns).set({ status: 'RUNNING', startedAt: timestamp }).where(eq(campaigns.id, ownerShard.id));
  await db.update(groups).set({ lastStatusSentAt: timestamp })
    .where(and(eq(groups.accountId, SECOND_ACCOUNT_ID), eq(groups.whatsappGroupJid, 'autostart-status@g.us')));

  await markConnected(accounts, SECOND_ACCOUNT_ID);
  await (accounts as unknown as { onAccountConnected: (id: string) => Promise<void> }).onAccountConnected(SECOND_ACCOUNT_ID);

  const [started] = await db.select().from(campaigns).where(eq(campaigns.id, secondShard.id));
  assert.equal(started.status, 'RUNNING');
  await accounts.campaignAction(ownerShard.id, 'stop');
});

test('editing a split campaign never requeues a delivered group', async () => {
  const accounts = new AccountService(loggerStub);
  const timestamp = new Date().toISOString();
  for (const jid of ['edit-one@g.us', 'edit-two@g.us', 'edit-three@g.us', 'edit-four@g.us', 'edit-five@g.us']) {
    await addGroup('main', jid);
    await addGroup(SECOND_ACCOUNT_ID, jid);
  }
  await markConnected(accounts, SECOND_ACCOUNT_ID);
  const mainRuntime = await accounts.get('main');
  const captured = await mainRuntime.campaigns.captureManualSource({ text: 'Edit split', label: 'Edit split' });
  const plan = await mainRuntime.campaigns.plan({
    name: 'Edit split', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['edit-one@g.us', 'edit-two@g.us', 'edit-three@g.us', 'edit-four@g.us'],
    schedule: { type: 'ONCE' },
  } as never);
  const distributionId = randomUUID();
  const mainShard = await mainRuntime.campaigns.createFromPlan(plan, ['edit-one@g.us', 'edit-three@g.us'], { distributionId, sourceAccountId: 'main' });
  const secondRuntime = await accounts.get(SECOND_ACCOUNT_ID);
  const secondShard = await secondRuntime.campaigns.createFromPlan(plan, ['edit-two@g.us', 'edit-four@g.us'], { distributionId, sourceAccountId: 'main' });
  await db.update(campaigns).set({ status: 'RUNNING', startedAt: timestamp }).where(eq(campaigns.id, mainShard.id));
  await db.update(campaigns).set({ status: 'RUNNING', startedAt: timestamp }).where(eq(campaigns.id, secondShard.id));
  await db.update(campaignTargets).set({ status: 'SENT', sentAt: timestamp })
    .where(and(eq(campaignTargets.campaignId, secondShard.id), eq(campaignTargets.groupJid, 'edit-two@g.us')));
  await db.update(campaignTargets).set({ status: 'SENT', sentAt: timestamp })
    .where(and(eq(campaignTargets.campaignId, secondShard.id), eq(campaignTargets.groupJid, 'edit-four@g.us')));
  await db.update(groups).set({ lastCampaignSentAt: timestamp });
  await db.update(campaigns).set({ startedAt: timestamp }).where(eq(campaigns.id, mainShard.id));

  await accounts.updateCampaign(mainShard.id, {
    name: 'Edit split', sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
    groupJids: ['edit-two@g.us', 'edit-three@g.us', 'edit-four@g.us', 'edit-five@g.us'],
    schedule: { type: 'ONCE' },
  });

  const shards = await db.select().from(campaigns).where(eq(campaigns.distributionId, distributionId));
  const targetRows = await db.select().from(campaignTargets).where(eq(campaignTargets.campaignId, mainShard.id));
  const secondRows = await db.select().from(campaignTargets).where(eq(campaignTargets.campaignId, secondShard.id));
  const delivered = [...targetRows, ...secondRows].filter((target) => target.groupJid === 'edit-two@g.us' || target.groupJid === 'edit-four@g.us');
  assert.deepEqual(delivered.map((target) => target.status).sort(), ['SENT', 'SENT'], 'delivered groups are never requeued');
  assert.equal(targetRows.some((target) => target.groupJid === 'edit-two@g.us' || target.groupJid === 'edit-four@g.us'), false);
  assert.equal(shards.length, 2);

  await accounts.campaignAction(mainShard.id, 'stop');
});

test('editing stores and clears uncovered groups without stranding the campaign', async () => {
  const accounts = new AccountService(loggerStub);
  const timestamp = new Date().toISOString();
  await addGroup('main', 'uncov-u1@g.us');
  const mainRuntime = await accounts.get('main');
  const captured = await mainRuntime.campaigns.captureManualSource({ text: 'Uncovered edit', label: 'Uncovered edit' });
  const created = await accounts.createCampaign('main', {
    name: 'Uncovered edit', sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
    groupJids: ['uncov-u1@g.us'], schedule: { type: 'ONCE' },
  }) as { id: string };

  await accounts.updateCampaign(created.id, {
    name: 'Uncovered edit', sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
    groupJids: ['uncov-u1@g.us', 'uncov-nobody@g.us'], schedule: { type: 'ONCE' },
  });
  let rows = await db.select().from(campaignTargets).where(eq(campaignTargets.campaignId, created.id));
  assert.deepEqual(
    rows.map((target) => [target.groupJid, target.status]).sort(),
    [['uncov-nobody@g.us', 'UNCOVERED'], ['uncov-u1@g.us', 'QUEUED']],
  );

  await db.update(campaigns).set({ status: 'RUNNING', startedAt: timestamp }).where(eq(campaigns.id, created.id));
  await db.update(groups).set({ lastCampaignSentAt: timestamp }).where(eq(groups.accountId, 'main'));
  await accounts.updateCampaign(created.id, {
    name: 'Uncovered edit', sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
    groupJids: ['uncov-u1@g.us'], schedule: { type: 'ONCE' },
  });
  rows = await db.select().from(campaignTargets).where(eq(campaignTargets.campaignId, created.id));
  assert.equal(rows.find((target) => target.groupJid === 'uncov-nobody@g.us')?.status, 'CANCELLED');

  // Losing membership turns a queued target into UNCOVERED instead of sending.
  await db.update(groups).set({ isExcluded: true }).where(and(eq(groups.accountId, 'main'), eq(groups.whatsappGroupJid, 'uncov-u1@g.us')));
  await accounts.updateCampaign(created.id, {
    name: 'Uncovered edit', sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
    groupJids: ['uncov-u1@g.us'], schedule: { type: 'ONCE' },
  });
  rows = await db.select().from(campaignTargets).where(eq(campaignTargets.campaignId, created.id));
  assert.equal(rows.find((target) => target.groupJid === 'uncov-u1@g.us')?.status, 'UNCOVERED');

  await accounts.campaignAction(created.id, 'stop');
});

test('editing excludes a disabled account and starting skips its shard', async () => {
  const accounts = new AccountService(loggerStub);
  const timestamp = new Date().toISOString();
  for (const jid of ['elig-one@g.us', 'elig-two@g.us', 'act-one@g.us', 'act-two@g.us']) {
    await addGroup('main', jid);
    await addGroup(SECOND_ACCOUNT_ID, jid);
  }
  await markConnected(accounts, SECOND_ACCOUNT_ID);
  const mainRuntime = await accounts.get('main');
  const captured = await mainRuntime.campaigns.captureManualSource({ text: 'Eligibility', label: 'Eligibility' });

  const plan = await mainRuntime.campaigns.plan({
    name: 'Eligibility edit', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['elig-one@g.us', 'elig-two@g.us'], schedule: { type: 'ONCE' },
  } as never);
  const distributionId = randomUUID();
  const mainShard = await mainRuntime.campaigns.createFromPlan(plan, ['elig-one@g.us'], { distributionId, sourceAccountId: 'main' });
  const secondRuntime = await accounts.get(SECOND_ACCOUNT_ID);
  const secondShard = await secondRuntime.campaigns.createFromPlan(plan, ['elig-two@g.us'], { distributionId, sourceAccountId: 'main' });
  await db.update(whatsappAccounts).set({ campaignEnabled: false }).where(eq(whatsappAccounts.id, SECOND_ACCOUNT_ID));

  await accounts.updateCampaign(mainShard.id, {
    name: 'Eligibility edit', sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
    groupJids: ['elig-one@g.us', 'elig-two@g.us'], schedule: { type: 'ONCE' },
  });
  const shards = await db.select().from(campaigns).where(eq(campaigns.distributionId, distributionId));
  assert.deepEqual(shards.map((shard) => shard.accountId), ['main'], 'the ineligible shard is removed');
  assert.equal((await db.select().from(campaignTargets).where(eq(campaignTargets.campaignId, secondShard.id))).length, 0);

  const actionPlan = await mainRuntime.campaigns.plan({
    name: 'Eligibility action', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['act-one@g.us', 'act-two@g.us'], schedule: { type: 'ONCE' },
  } as never);
  const actionDistribution = randomUUID();
  const actionOwner = await mainRuntime.campaigns.createFromPlan(actionPlan, ['act-one@g.us'], { distributionId: actionDistribution, sourceAccountId: 'main' });
  const actionSecond = await secondRuntime.campaigns.createFromPlan(actionPlan, ['act-two@g.us'], { distributionId: actionDistribution, sourceAccountId: 'main' });
  await db.update(groups).set({ lastCampaignSentAt: timestamp }).where(eq(groups.accountId, 'main'));
  await accounts.campaignAction(actionOwner.id, 'start');
  const [ownerAfter] = await db.select().from(campaigns).where(eq(campaigns.id, actionOwner.id));
  const [secondAfter] = await db.select().from(campaigns).where(eq(campaigns.id, actionSecond.id));
  assert.equal(ownerAfter.status, 'RUNNING');
  assert.equal(secondAfter.status, 'DRAFT', 'a disabled account shard is not started');
  await accounts.campaignAction(actionOwner.id, 'stop');
  await db.update(whatsappAccounts).set({ campaignEnabled: true }).where(eq(whatsappAccounts.id, SECOND_ACCOUNT_ID));
});

test('editing a paused campaign keeps its sent history', async () => {
  const accounts = new AccountService(loggerStub);
  const timestamp = new Date().toISOString();
  await addGroup('main', 'history-sent@g.us');
  await addGroup('main', 'history-new@g.us');
  const mainRuntime = await accounts.get('main');
  const captured = await mainRuntime.campaigns.captureManualSource({ text: 'History', label: 'History' });
  const created = await accounts.createCampaign('main', {
    name: 'History', sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
    groupJids: ['history-sent@g.us'], schedule: { type: 'ONCE' },
  }) as { id: string };
  await db.update(campaignTargets).set({ status: 'SENT', sentAt: timestamp }).where(eq(campaignTargets.campaignId, created.id));
  await db.update(campaigns).set({ status: 'PAUSED' }).where(eq(campaigns.id, created.id));

  await accounts.updateCampaign(created.id, {
    name: 'History', sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
    groupJids: ['history-sent@g.us', 'history-new@g.us'], schedule: { type: 'ONCE' },
  });
  const rows = await db.select().from(campaignTargets).where(eq(campaignTargets.campaignId, created.id));
  assert.equal(rows.find((target) => target.groupJid === 'history-sent@g.us')?.status, 'SENT');
  assert.equal(rows.find((target) => target.groupJid === 'history-new@g.us')?.status, 'QUEUED');
});

test('editing a stopped distribution with an emptied shard does not throw', async () => {
  const accounts = new AccountService(loggerStub);
  await addGroup('main', 'stop-g1@g.us');
  const mainRuntime = await accounts.get('main');
  const captured = await mainRuntime.campaigns.captureManualSource({ text: 'Stopped edit', label: 'Stopped edit' });
  const plan = await mainRuntime.campaigns.plan({
    name: 'Stopped edit', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['stop-g1@g.us'], schedule: { type: 'ONCE' },
  } as never);
  const distributionId = randomUUID();
  const mainShard = await mainRuntime.campaigns.createFromPlan(plan, ['stop-g1@g.us'], { distributionId, sourceAccountId: 'main' });
  const secondRuntime = await accounts.get(SECOND_ACCOUNT_ID);
  const secondShard = await secondRuntime.campaigns.createFromPlan(plan, [], { distributionId, sourceAccountId: 'main' });
  await db.update(campaigns).set({ status: 'STOPPED' }).where(eq(campaigns.id, mainShard.id));
  await db.update(campaigns).set({ status: 'STOPPED' }).where(eq(campaigns.id, secondShard.id));

  await accounts.updateCampaign(mainShard.id, {
    name: 'Stopped edit', sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
    groupJids: ['stop-g1@g.us'], schedule: { type: 'ONCE' },
  });
  const [secondAfter] = await db.select().from(campaigns).where(eq(campaigns.id, secondShard.id));
  assert.equal(secondAfter.status, 'STOPPED');
});

test('switching the source account retires the old host uncovered rows', async () => {
  const accounts = new AccountService(loggerStub);
  const thirdId = randomUUID();
  const timestamp = new Date().toISOString();
  await db.insert(whatsappAccounts).values({
    id: thirdId, name: `Switch third ${thirdId}`, phone: null,
    onboardingState: 'STEADY', createdAt: timestamp, updatedAt: timestamp,
  });
  await addGroup('main', 'switch-covered@g.us');
  await addGroup(SECOND_ACCOUNT_ID, 'switch-b@g.us');
  await addGroup(thirdId, 'switch-ghost@g.us');
  await markConnected(accounts, 'main');
  await markConnected(accounts, SECOND_ACCOUNT_ID);

  const mainRuntime = await accounts.get('main');
  const captured = await mainRuntime.campaigns.captureManualSource({ text: 'Switch', label: 'Switch' });
  const plan = await mainRuntime.campaigns.plan({
    name: 'Switch source', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['switch-covered@g.us', 'switch-ghost@g.us'], schedule: { type: 'ONCE' },
  } as never);
  const distributionId = randomUUID();
  const mainShard = await mainRuntime.campaigns.createFromPlan(plan, ['switch-covered@g.us'], {
    distributionId, sourceAccountId: 'main', uncoveredJids: ['switch-ghost@g.us'],
  });
  const secondRuntime = await accounts.get(SECOND_ACCOUNT_ID);
  const secondShard = await secondRuntime.campaigns.createFromPlan(plan, [], { distributionId, sourceAccountId: 'main' });
  await db.update(campaigns).set({ status: 'RUNNING', startedAt: timestamp }).where(inArray(campaigns.id, [mainShard.id, secondShard.id]));
  await db.update(groups).set({ lastCampaignSentAt: timestamp });

  const secondCaptured = await secondRuntime.campaigns.captureManualSource({ text: 'Switch B', label: 'Switch B' });
  await accounts.updateCampaign(mainShard.id, {
    name: 'Switch source', sourceMessageId: undefined, sourceMessageIds: [secondCaptured.sources[0].id],
    groupJids: ['switch-b@g.us'], schedule: { type: 'ONCE' },
  });
  const ghostRows = await db.select().from(campaignTargets).where(eq(campaignTargets.groupJid, 'switch-ghost@g.us'));
  assert.equal(ghostRows.length, 1, 'no duplicate uncovered row across shards');
  assert.equal(ghostRows[0].status, 'CANCELLED', 'the removed uncovered group is retired');

  await markConnected(accounts, thirdId);
  await accounts.rebalanceDistribution(distributionId);
  const sendableGhost = await db.select().from(campaignTargets).where(and(
    eq(campaignTargets.groupJid, 'switch-ghost@g.us'),
    inArray(campaignTargets.status, ['QUEUED', 'WAITING']),
  ));
  assert.equal(sendableGhost.length, 0, 'a removed group is never promoted back into the campaign');
  await accounts.campaignAction(mainShard.id, 'stop');
});

test('re-adding a removed group queues it again', async () => {
  const accounts = new AccountService(loggerStub);
  const timestamp = new Date().toISOString();
  await addGroup('main', 'readd@g.us');
  await addGroup('main', 'readd-hold@g.us');
  const mainRuntime = await accounts.get('main');
  const captured = await mainRuntime.campaigns.captureManualSource({ text: 'Readd', label: 'Readd' });
  const created = await accounts.createCampaign('main', {
    name: 'Readd', sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
    groupJids: ['readd@g.us', 'readd-hold@g.us'], schedule: { type: 'ONCE' },
  }) as { id: string };
  await db.update(campaigns).set({ status: 'RUNNING', startedAt: timestamp }).where(eq(campaigns.id, created.id));
  await db.update(groups).set({ lastCampaignSentAt: timestamp }).where(eq(groups.accountId, 'main'));

  await accounts.updateCampaign(created.id, {
    name: 'Readd', sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
    groupJids: ['readd-hold@g.us'], schedule: { type: 'ONCE' },
  });
  let [removed] = await db.select().from(campaignTargets)
    .where(and(eq(campaignTargets.campaignId, created.id), eq(campaignTargets.groupJid, 'readd@g.us')));
  assert.equal(removed.status, 'CANCELLED');

  await accounts.updateCampaign(created.id, {
    name: 'Readd', sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
    groupJids: ['readd@g.us', 'readd-hold@g.us'], schedule: { type: 'ONCE' },
  });
  [removed] = await db.select().from(campaignTargets)
    .where(and(eq(campaignTargets.campaignId, created.id), eq(campaignTargets.groupJid, 'readd@g.us')));
  assert.ok(['QUEUED', 'WAITING'].includes(removed.status), `expected queued, got ${removed.status}`);
  await accounts.campaignAction(created.id, 'stop');
});

test('removing a failed group from a live edit cancels it everywhere', async () => {
  const accounts = new AccountService(loggerStub);
  const timestamp = new Date().toISOString();
  await addGroup('main', 'remove-failed@g.us');
  await addGroup('main', 'remove-kept@g.us');
  const mainRuntime = await accounts.get('main');
  const captured = await mainRuntime.campaigns.captureManualSource({ text: 'Remove failed', label: 'Remove failed' });
  const created = await accounts.createCampaign('main', {
    name: 'Remove failed', sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
    groupJids: ['remove-failed@g.us', 'remove-kept@g.us'], schedule: { type: 'ONCE' },
  }) as { id: string };
  await db.update(campaigns).set({ status: 'RUNNING', startedAt: timestamp }).where(eq(campaigns.id, created.id));
  await db.update(campaignTargets).set({ status: 'FAILED', errorMessage: 'item-not-found' })
    .where(and(eq(campaignTargets.campaignId, created.id), eq(campaignTargets.groupJid, 'remove-failed@g.us')));

  await accounts.updateCampaign(created.id, {
    name: 'Remove failed', sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
    groupJids: ['remove-kept@g.us'], schedule: { type: 'ONCE' },
  });

  const [removed] = await db.select().from(campaignTargets)
    .where(and(eq(campaignTargets.campaignId, created.id), eq(campaignTargets.groupJid, 'remove-failed@g.us')));
  assert.equal(removed.status, 'CANCELLED', 'a failed unsent group must not survive its removal');

  // Removed rows stay for a later re-add, but neither the detail used to edit
  // the campaign nor the dashboard card may present them as still targeted.
  const detail = await accounts.getCampaign(created.id) as { targets: Array<{ groupJid: string }> };
  assert.deepEqual(detail.targets.map((target) => target.groupJid), ['remove-kept@g.us']);
  const card = (await accounts.listCampaigns()).find((entry) => entry.id === created.id)!;
  assert.equal(card.targets.some((target) => target.groupJid === 'remove-failed@g.us'), false);
  await accounts.campaignAction(created.id, 'stop');
});

test('a single-account campaign becomes a distribution when another member connects', async () => {
  const accounts = new AccountService(loggerStub);
  const newcomerId = randomUUID();
  const timestamp = new Date().toISOString();
  await db.insert(whatsappAccounts).values({
    id: newcomerId, name: `Upgrade newcomer ${newcomerId}`, phone: null,
    onboardingState: 'STEADY', createdAt: timestamp, updatedAt: timestamp,
  });
  await addGroup('main', 'upgrade-shared@g.us');
  await addGroup(newcomerId, 'upgrade-shared@g.us');
  await addGroup(newcomerId, 'upgrade-ghost@g.us');
  await markConnected(accounts, 'main');

  const mainRuntime = await accounts.get('main');
  const captured = await mainRuntime.campaigns.captureManualSource({ text: 'Upgrade', label: 'Upgrade' });
  const created = await accounts.createCampaign('main', {
    name: 'Upgrade to distribution', sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
    groupJids: ['upgrade-shared@g.us', 'upgrade-ghost@g.us'], schedule: { type: 'ONCE' },
  }) as { id: string; distributionId: string | null };
  assert.equal(created.distributionId, null, 'only one account was eligible at creation');
  await db.update(campaigns).set({ status: 'RUNNING', startedAt: timestamp }).where(eq(campaigns.id, created.id));

  await db.update(groups).set({ lastCampaignSentAt: timestamp }).where(eq(groups.accountId, newcomerId));
  await markConnected(accounts, newcomerId);
  const result = await accounts.rebalanceCampaign(created.id);
  assert.equal(result.uncoveredPromoted, 1);

  const [row] = await db.select().from(campaigns).where(eq(campaigns.id, created.id));
  assert.ok(row.distributionId, 'the campaign was upgraded to a distribution');
  const shards = await db.select().from(campaigns).where(eq(campaigns.distributionId, row.distributionId));
  assert.equal(shards.length, 2);
  const newcomerShard = shards.find((shard) => shard.accountId === newcomerId)!;
  const newcomerJids = (await db.select({ jid: campaignTargets.groupJid }).from(campaignTargets)
    .where(eq(campaignTargets.campaignId, newcomerShard.id))).map((target) => target.jid);
  assert.deepEqual(newcomerJids, ['upgrade-ghost@g.us']);

  await accounts.campaignAction(created.id, 'stop');
});

test('previewCampaign reports participant group counts and uncovered gaps', async () => {
  const accounts = new AccountService(loggerStub);
  const thirdId = randomUUID();
  const timestamp = new Date().toISOString();
  await db.insert(whatsappAccounts).values({
    id: thirdId, name: `Preview third ${thirdId}`, phone: null,
    onboardingState: 'RAMP', createdAt: timestamp, updatedAt: timestamp,
  });
  await addGroup('main', 'preview-a@g.us');
  await addGroup('main', 'preview-b@g.us');
  await addGroup(SECOND_ACCOUNT_ID, 'preview-b@g.us');
  await markConnected(accounts, SECOND_ACCOUNT_ID);
  await markConnected(accounts, thirdId);

  const preview = await accounts.previewCampaign('main', ['preview-a@g.us', 'preview-b@g.us', 'preview-ghost@g.us']);
  assert.deepEqual(
    preview.participants.map((participant) => [participant.id, participant.groups]).sort(),
    [['main', 1], [SECOND_ACCOUNT_ID, 1], [thirdId, 0]].sort(),
  );
  assert.deepEqual(preview.uncovered, ['preview-ghost@g.us']);
});

test('a joining-only account does not auto-start its status shard', async () => {
  const accounts = new AccountService(loggerStub);
  const timestamp = new Date().toISOString();
  await addGroup('main', 'autostart-disabled@g.us');
  await addGroup(SECOND_ACCOUNT_ID, 'autostart-disabled@g.us');
  const mainRuntime = await accounts.get('main');
  const captured = await mainRuntime.campaigns.captureManualSource({ text: 'Auto start disabled', label: 'Auto start disabled' });
  const plan = await mainRuntime.campaigns.plan({
    name: 'Auto start disabled', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['autostart-disabled@g.us'], deliveryMode: 'GROUP_STATUS', schedule: { type: 'ONCE' },
  } as never);
  const distributionId = randomUUID();
  const ownerShard = await mainRuntime.campaigns.createFromPlan(plan, ['autostart-disabled@g.us'], { distributionId, sourceAccountId: 'main' });
  const secondRuntime = await accounts.get(SECOND_ACCOUNT_ID);
  const secondShard = await secondRuntime.campaigns.createFromPlan(plan, ['autostart-disabled@g.us'], { distributionId, sourceAccountId: 'main' });
  await db.update(campaigns).set({ status: 'RUNNING', startedAt: timestamp }).where(eq(campaigns.id, ownerShard.id));
  await db.update(whatsappAccounts).set({ campaignEnabled: false }).where(eq(whatsappAccounts.id, SECOND_ACCOUNT_ID));
  await markConnected(accounts, SECOND_ACCOUNT_ID);
  await (accounts as unknown as { onAccountConnected: (id: string) => Promise<void> }).onAccountConnected(SECOND_ACCOUNT_ID);
  const [after] = await db.select().from(campaigns).where(eq(campaigns.id, secondShard.id));
  assert.equal(after.status, 'DRAFT');
  await db.update(whatsappAccounts).set({ campaignEnabled: true }).where(eq(whatsappAccounts.id, SECOND_ACCOUNT_ID));
  await db.update(campaigns).set({ status: 'STOPPED' }).where(eq(campaigns.id, ownerShard.id));
});

test('creating an account starts onboarding at FRESH and references main', async () => {
  const originalStart = OnboardingService.prototype.start;
  let starts = 0;
  OnboardingService.prototype.start = function (this: InstanceType<typeof OnboardingService>) {
    starts += 1;
    return originalStart.call(this);
  };
  try {
    const accounts = new AccountService(loggerStub);
    const created = await accounts.create('Third account') as {
      id: string;
      onboarding: { stage: string } | null;
    };
    assert.equal(starts, 1);
    const [row] = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.id, created.id));
    assert.equal(row.onboardingState, 'FRESH');
    assert.equal(row.referenceAccountId, 'main');
    assert.equal(created.onboarding?.stage, 'FRESH');

    const runtime = await accounts.get(created.id);
    await runtime.onboarding!.pause('test pause');
    const [paused] = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.id, created.id));
    assert.match(paused.onboardingPausedReason ?? '', /test pause/);
    await runtime.onboarding!.resume();

    await accounts.updateCampaignEnabled(created.id, false);
    const [disabled] = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.id, created.id));
    assert.equal(disabled.campaignEnabled, false);
  } finally {
    OnboardingService.prototype.start = originalStart;
  }
});
