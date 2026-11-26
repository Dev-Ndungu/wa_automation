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
import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { campaignTargets, campaigns, groups, whatsappAccounts } from '../db/schema.js';

const noop = () => {};
const loggerStub = { info: noop, error: noop, warn: noop, debug: noop, fatal: noop, trace: noop, silent: noop, child: noop } as unknown as FastifyBaseLogger;
const SECOND_ACCOUNT_ID = 'second-account';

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
