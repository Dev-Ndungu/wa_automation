// Integration tests for CampaignService's capture / create / send / delete
// paths, including the multi-file send with the video branch. Env vars must be
// set BEFORE anything that transitively loads config.js (db/client,
// db/bootstrap, campaigns/service), so the libsql database lands in a unique
// temp file for this process. The WhatsApp socket is stubbed — nothing is ever
// sent to a real WhatsApp account.
//
// Pacing is injected through the constructor's CampaignPacing seam: the shared
// service runs with instant gaps so the suite is deterministic and fast, and
// the concurrent-campaigns test uses its own service with a 2s floor. The
// production default (random 60-240s draws, see safety/limits.ts) never runs
// here.

process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = `/tmp/wa-control-test-${process.pid}.db`;

const { bootstrapDatabase } = await import('../db/bootstrap.js');
const { db } = await import('../db/client.js');
const { CampaignService } = await import('./service.js');
const { MESSAGE_SEND_DAILY_LIMIT, STATUS_SEND_DAILY_LIMIT } = await import('../safety/limits.js');

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import test, { after, before } from 'node:test';
import { and, eq, inArray } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { actionLog, campaignSources, campaignTargets, campaigns, groupActivity, groups, operationalLogs, sourceMessages, whatsappAccounts } from '../db/schema.js';
import { combineCampaignShards } from './coordinator.js';
import type { WhatsAppManager, WhatsAppStatus } from '../whatsapp/manager.js';

const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const TINY_VIDEO = 'data:video/mp4;base64,AAAA';

type SentCall = { jid: string; content: Record<string, unknown> };
const sentCalls: SentCall[] = [];
// Delivery times kept in lockstep with sentCalls, for pacing assertions.
const sendTimes: number[] = [];
const statusCalls: Array<{ jid: string; content: unknown }> = [];
const groupJoinedHandlers: Array<(group: { jid: string; name: string }) => void | Promise<void>> = [];
let liveGroupJids: string[] = [];
const noop = () => {};

// Stub socket: every send is recorded in sentCalls, in delivery order.
const whatsappStub = {
  getSocket: () => ({
    sendMessage: async (jid: string, content: Record<string, unknown>) => {
      sentCalls.push({ jid, content });
      sendTimes.push(Date.now());
    },
  }),
  sendGroupStatus: async (jid: string, content: unknown) => {
    statusCalls.push({ jid, content });
  },
  participatingGroupJids: async () => liveGroupJids,
  getStatus: () => ({ state: 'CONNECTED', phone: null, lastConnectedAt: null, qrDataUrl: null, error: null }),
  subscribe: () => noop,
  subscribeGroupJoined: (handler: (group: { jid: string; name: string }) => void | Promise<void>) => {
    groupJoinedHandlers.push(handler);
  },
} as unknown as WhatsAppManager;

const loggerStub = {
  info: noop, error: noop, warn: noop, debug: noop, fatal: noop, trace: noop, silent: noop, child: noop,
} as unknown as FastifyBaseLogger;

// One service instance shared by all tests, bound to the 'main' account. The
// pacing seam replaces the production random draws (60-240s gaps, 30-120s
// warm-up) with instant values so the send loop is deterministic.
// dailyBudgetResetMs stands in for "the time until the next UTC midnight" so the
// budget auto-resume can be observed inside a test instead of waiting for a real
// day boundary.
const service = new CampaignService(whatsappStub, loggerStub, 'main', {
  minSendGapSeconds: 0,
  failureGapSeconds: () => 0,
  warmupSeconds: () => 0,
  reconnectSettleMs: () => 0,
  dailyBudgetResetMs: () => 300,
  // Sends are gated to 06:00-23:00 EAT in production; the suite must not depend
  // on the hour it runs at, so the window is always open here.
  sendWindowDelayMs: () => 0,
  // Reconcile every worker pass so the targetAllGroups tests are deterministic.
  statusReconcileIntervalMs: 0,
});

before(async () => {
  await bootstrapDatabase();
});

after(() => {
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(`${process.env.DATABASE_PATH}${suffix}`, { force: true });
  }
});

async function insertGroup(jid: string, name: string, extra?: { joinedAt?: string | null; lastCampaignSentAt?: string | null; communityParentJid?: string | null }, accountId = 'main'): Promise<void> {
  const timestamp = new Date().toISOString();
  await db.insert(groups).values({
    id: randomUUID(),
    accountId,
    whatsappGroupJid: jid,
    name,
    description: null,
    lastSyncedAt: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    joinedAt: extra?.joinedAt ?? null,
    lastCampaignSentAt: extra?.lastCampaignSentAt ?? null,
    communityParentJid: extra?.communityParentJid ?? null,
  });
}

async function waitForTargetsSent(campaignId: string, timeoutMs = 10_000, expectedTargets = 2): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await db.select({ status: campaignTargets.status }).from(campaignTargets)
      .where(eq(campaignTargets.campaignId, campaignId));
    if (rows.length === expectedTargets && rows.every((row) => row.status === 'SENT')) return;
    if (Date.now() >= deadline) {
      assert.fail(`campaign ${campaignId} targets did not reach SENT within ${timeoutMs}ms. Current statuses: ${JSON.stringify(rows)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function waitForCampaignStatus(campaignId: string, expected: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [campaign] = await db.select({ status: campaigns.status }).from(campaigns)
      .where(eq(campaigns.id, campaignId)).limit(1);
    if (campaign?.status === expected) return;
    if (Date.now() >= deadline) {
      assert.fail(`campaign ${campaignId} did not reach status ${expected} within ${timeoutMs}ms; last status: ${campaign?.status ?? 'missing row'}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Poll until the single target is parked as WAITING with a future scheduledAt
 *  (group grace period or cooldown). */
async function waitForParkedTarget(campaignId: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [target] = await db.select({ status: campaignTargets.status, scheduledAt: campaignTargets.scheduledAt })
      .from(campaignTargets).where(eq(campaignTargets.campaignId, campaignId)).limit(1);
    if (target?.status === 'WAITING' && target.scheduledAt && Date.parse(target.scheduledAt) > Date.now()) return;
    if (Date.now() >= deadline) {
      assert.fail(`campaign ${campaignId} target did not park as WAITING with a future scheduledAt: ${JSON.stringify(target)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Poll until the campaign is PAUSED with a daily-budget pauseReason. */
async function waitForPause(campaignId: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [campaign] = await db.select({ status: campaigns.status, pauseReason: campaigns.pauseReason })
      .from(campaigns).where(eq(campaigns.id, campaignId)).limit(1);
    if (campaign?.status === 'PAUSED' && campaign.pauseReason?.includes('limit reached')) return;
    if (Date.now() >= deadline) {
      assert.fail(`campaign ${campaignId} did not auto-pause on the budget: ${JSON.stringify(campaign)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test('multi-file capture sends image, video, image in order to every target', async () => {
  sentCalls.length = 0;

  await insertGroup('groupa@g.us', 'Group A');
  await insertGroup('groupb@g.us', 'Group B');

  const captured = await service.captureManualSource({
    text: 'Test caption A',
    label: 'Test files',
    files: [
      { kind: 'image', dataUrl: TINY_PNG },
      { kind: 'video', dataUrl: TINY_VIDEO },
      { kind: 'image', dataUrl: TINY_PNG },
    ],
  });
  assert.equal(captured.sources.length, 3, 'one sourceMessages row per file');
  assert.deepEqual(captured.sources.map((source) => source.kind), ['image', 'video', 'image']);

  const campaign = await service.create({
    name: 'Multi-file send',
    // sourceMessageId: undefined satisfies the (required) input type while
    // keeping the legacy single-message fallback unused.
    sourceMessageId: undefined,
    sourceMessageIds: captured.sources.map((source) => source.id),
    groupJids: ['groupa@g.us', 'groupb@g.us'],
    schedule: { type: 'ONCE' },
    // The default shuffleOrder is true; this test asserts a deterministic
    // delivery order, so it opts out explicitly.
    shuffleOrder: false,
  });

  await service.runNow(campaign.id);
  await waitForTargetsSent(campaign.id);
  // The worker marks the campaign COMPLETED only after the last target is sent,
  // so this also proves the send loop finished and no further sends can occur.
  await waitForCampaignStatus(campaign.id, 'COMPLETED');

  assert.equal(sentCalls.length, 6, `expected 6 sends, got ${sentCalls.length}: ${JSON.stringify(sentCalls.map((call) => call.jid))}`);
  for (const [base, jid] of [[0, 'groupa@g.us'], [3, 'groupb@g.us']] as const) {
    // First file: image payload re-encoded via sharp and sent as a JPEG.
    assert.equal(sentCalls[base].jid, jid);
    assert.ok(Buffer.isBuffer(sentCalls[base].content.image), `call ${base} must carry an image Buffer`);
    assert.equal(sentCalls[base].content.caption, 'Test caption A');
    assert.equal(sentCalls[base].content.mimetype, 'image/jpeg');
    const thumbnail = sentCalls[base].content.jpegThumbnail;
    assert.equal(typeof thumbnail, 'string', 'image call must include a thumbnail');
    assert.ok(Buffer.from(thumbnail as string, 'base64').length > 0, 'image call must include a non-empty base64 thumbnail');

    // Second file: the video branch fires — raw buffer, no thumbnail.
    assert.equal(sentCalls[base + 1].jid, jid);
    assert.ok(Buffer.isBuffer(sentCalls[base + 1].content.video), `call ${base + 1} must carry a video Buffer`);
    assert.equal(sentCalls[base + 1].content.mimetype, 'video/mp4');
    assert.equal(sentCalls[base + 1].content.caption, 'Test caption A');
    assert.ok(!('jpegThumbnail' in sentCalls[base + 1].content), 'video branch must not attach a thumbnail');

    // Third file: image again, closing the ordered multi-file sequence.
    assert.equal(sentCalls[base + 2].jid, jid);
    assert.ok(Buffer.isBuffer(sentCalls[base + 2].content.image), `call ${base + 2} must carry an image Buffer`);
  }
});

test('distributed shards share the owner source and combine into one card', async () => {
  const secondAccountId = `second-${randomUUID()}`;
  const timestamp = new Date().toISOString();
  await db.insert(whatsappAccounts).values({ id: secondAccountId, name: `Second ${secondAccountId}`, phone: null, createdAt: timestamp, updatedAt: timestamp });
  await insertGroup('split-a@g.us', 'Split A');
  await insertGroup('split-b@g.us', 'Split B', undefined, secondAccountId);

  const captured = await service.captureManualSource({ text: 'Split caption', label: 'Split' });
  const plan = await service.plan({
    name: 'Split campaign',
    sourceMessageId: undefined,
    sourceMessageIds: [captured.sources[0].id],
    groupJids: ['split-a@g.us', 'split-b@g.us'],
    schedule: { type: 'ONCE' },
  });
  const second = new CampaignService(whatsappStub, loggerStub, secondAccountId);
  const firstShard = await service.createFromPlan(plan, ['split-a@g.us'], { distributionId: 'distribution-1', sourceAccountId: 'main' });
  const secondShard = await second.createFromPlan(plan, ['split-b@g.us'], { distributionId: 'distribution-1', sourceAccountId: 'main' });

  assert.equal(firstShard.distributionId, 'distribution-1');
  assert.equal(secondShard.sourceContent?.text, 'Split caption', 'a shard can read the owner source without duplicating it');
  const combined = combineCampaignShards(
    [firstShard, secondShard] as never,
    new Map([['main', 'Main'], [secondAccountId, 'Second']]),
  );
  assert.equal(combined.targets.length, 2);
  assert.deepEqual(combined.accounts.map((account) => account.name), ['Main', 'Second']);
});

test('a campaign with an uncovered group never sends to it or completes', async () => {
  sentCalls.length = 0;
  await insertGroup('covered-uncovered@g.us', 'Covered for uncovered test');
  await insertGroup('nobody-there@g.us', 'Nobody there');

  const captured = await service.captureManualSource({ text: 'Uncovered caption', label: 'Uncovered' });
  const plan = await service.plan({
    name: 'Uncovered campaign',
    sourceMessageId: undefined,
    sourceMessageIds: [captured.sources[0].id],
    groupJids: ['covered-uncovered@g.us'],
    schedule: { type: 'ONCE' },
  });
  const campaign = await service.createFromPlan(plan, ['covered-uncovered@g.us'], {
    uncoveredJids: ['nobody-there@g.us'],
  });

  const targets = await db.select().from(campaignTargets).where(eq(campaignTargets.campaignId, campaign.id));
  assert.deepEqual(
    targets.map((target) => [target.groupJid, target.status]).sort(),
    [['covered-uncovered@g.us', 'QUEUED'], ['nobody-there@g.us', 'UNCOVERED']],
  );
  assert.equal(targets.find((target) => target.groupJid === 'nobody-there@g.us')?.groupName, 'Nobody there');

  await service.runNow(campaign.id);
  const deadline = Date.now() + 10_000;
  for (;;) {
    const [covered] = await db.select({ status: campaignTargets.status }).from(campaignTargets)
      .where(and(eq(campaignTargets.campaignId, campaign.id), eq(campaignTargets.groupJid, 'covered-uncovered@g.us')));
    if (covered?.status === 'SENT') break;
    if (Date.now() >= deadline) assert.fail('the covered target was not sent');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // Give the worker a pass or two to show it does not complete the campaign.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const [row] = await db.select({ status: campaigns.status }).from(campaigns).where(eq(campaigns.id, campaign.id));
  assert.equal(row.status, 'RUNNING', 'a one-shot campaign waits while an uncovered group exists');
  assert.deepEqual(sentCalls.map((call) => call.jid), ['covered-uncovered@g.us']);

  await service.stop(campaign.id);
  const [afterStop] = await db.select({ status: campaigns.status }).from(campaigns).where(eq(campaigns.id, campaign.id));
  assert.equal(afterStop.status, 'STOPPED');
});

test('resume never releases a target whose send is still in flight', async () => {
  await insertGroup('inflight@g.us', 'In flight');
  let releaseSend!: () => void;
  const sendGate = new Promise<void>((resolve) => { releaseSend = resolve; });
  const slowStub = {
    ...whatsappStub,
    getSocket: () => ({
      sendMessage: async (jid: string, content: Record<string, unknown>) => {
        await sendGate;
        sentCalls.push({ jid, content });
      },
    }),
  } as unknown as WhatsAppManager;
  const slow = new CampaignService(slowStub, loggerStub, 'main', {
    minSendGapSeconds: 0, failureGapSeconds: () => 0, warmupSeconds: () => 0,
    reconnectSettleMs: () => 0, dailyBudgetResetMs: () => 300, sendWindowDelayMs: () => 0,
  });
  const captured = await slow.captureManualSource({ text: 'In flight', label: 'In flight' });
  const created = await slow.create({
    name: 'In flight', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['inflight@g.us'], schedule: { type: 'ONCE' }, shuffleOrder: false,
  } as never);
  await slow.runNow(created.id);
  const deadline = Date.now() + 5_000;
  for (;;) {
    const [target] = await db.select({ status: campaignTargets.status }).from(campaignTargets)
      .where(eq(campaignTargets.campaignId, created.id));
    if (target?.status === 'SENDING') break;
    if (Date.now() >= deadline) assert.fail('the target never started sending');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  await slow.pause(created.id);
  await slow.resume(created.id);
  const [stillSending] = await db.select({ status: campaignTargets.status }).from(campaignTargets)
    .where(eq(campaignTargets.campaignId, created.id));
  assert.equal(stillSending.status, 'SENDING', 'an in-flight send is never healed back to QUEUED');

  releaseSend();
  await waitForTargetsSent(created.id, 10_000, 1);
  await waitForCampaignStatus(created.id, 'COMPLETED');
});

test('campaign list stays lightweight while the detail keeps the editable source', async () => {
  const captured = await service.captureManualSource({
    text: 'List caption',
    label: 'List summary',
    files: [{ kind: 'image', dataUrl: TINY_PNG }],
  });
  const campaign = await service.create({
    name: 'List summary campaign',
    sourceMessageId: undefined,
    sourceMessageIds: [captured.sources[0].id],
    groupJids: ['groupa@g.us'],
    schedule: { type: 'ONCE' },
  });

  // The dashboard polls the list and refreshes it after every action: it must
  // not include the stored caption, which sits after the media payload.
  const summary = (await service.list()).find((entry) => entry.id === campaign.id);
  assert.ok(summary);
  assert.deepEqual(summary.sources.map((source) => source.kind), ['image']);
  assert.equal(summary.sourceContent, null);

  // Editing loads the detail endpoint, which still prefills the source.
  const detail = await service.get(campaign.id);
  assert.equal(detail.sourceContent?.text, 'List caption');
  assert.equal(detail.sourceContent?.hasImage, true);
});

test('delete removes the campaign rows and keeps shared source messages', async () => {
  const captured = await service.captureManualSource({ text: 'Delete me', label: 'Delete test' });
  assert.equal(captured.sources.length, 1);
  assert.equal(captured.sources[0].kind, 'text');

  // 'groupb@g.us' was inserted by the first test; a fresh campaign id makes the
  // unique campaign_targets(campaignId, groupJid) index safe.
  const campaign = await service.create({
    name: 'Delete me campaign',
    // sourceMessageId: undefined — see the multi-file test for the rationale.
    sourceMessageId: undefined,
    sourceMessageIds: [captured.sources[0].id],
    groupJids: ['groupb@g.us'],
    schedule: { type: 'ONCE' },
  });

  assert.deepEqual(await service.delete(campaign.id), { deleted: campaign.id });

  await assert.rejects(service.get(campaign.id), /Campaign not found\./);

  const targets = await db.select().from(campaignTargets).where(eq(campaignTargets.campaignId, campaign.id));
  assert.equal(targets.length, 0, 'campaign_targets must be removed by the FK cascade');
  const sourceRows = await db.select().from(campaignSources).where(eq(campaignSources.campaignId, campaign.id));
  assert.equal(sourceRows.length, 0, 'campaign_sources must be removed by the FK cascade');

  const kept = await db.select().from(sourceMessages).where(eq(sourceMessages.id, captured.sources[0].id));
  assert.equal(kept.length, 1, 'source_messages are shared across campaigns and must never be deleted');
});

test('combined capture refreshes the originals in place and appends new files', async () => {
  const first = await service.captureManualSource({
    text: 'Old caption',
    label: 'Originals',
    files: [
      { kind: 'image', dataUrl: TINY_PNG },
      { kind: 'video', dataUrl: TINY_VIDEO },
    ],
  });
  assert.equal(first.sources.length, 2);
  assert.deepEqual(first.sources.map((source) => source.kind), ['image', 'video']);

  const combined = await service.captureManualSource({
    text: 'New caption',
    label: 'Combined',
    updateSourceIds: first.sources.map((source) => source.id),
    files: [{ kind: 'image', dataUrl: TINY_PNG }],
  });

  assert.equal(combined.sources.length, 3);
  assert.deepEqual(
    combined.sources.map((source) => source.id).slice(0, 2),
    [first.sources[0].id, first.sources[1].id],
    'the originals keep their rows, in the given order',
  );
  assert.ok(!first.sources.some((source) => source.id === combined.sources[2].id), 'the new file must be a fresh row');
  assert.deepEqual(combined.sources.map((source) => source.kind), ['image', 'video', 'image']);

  const payloads = new Map<string, Record<string, unknown>>();
  for (const id of combined.sources.map((source) => source.id)) {
    const [row] = await db.select({ payload: sourceMessages.payload }).from(sourceMessages).where(eq(sourceMessages.id, id));
    assert.ok(row, `source message ${id} must still exist`);
    payloads.set(id, JSON.parse(row.payload) as Record<string, unknown>);
  }
  const originalImage = payloads.get(first.sources[0].id)!;
  const originalVideo = payloads.get(first.sources[1].id)!;
  const newRow = payloads.get(combined.sources[2].id)!;

  assert.equal(originalImage.caption, 'New caption', 'image row caption must be refreshed in place');
  assert.equal(typeof originalImage.imageDataUrl, 'string', 'image row must keep its stored media');
  assert.equal(originalVideo.caption, 'New caption', 'video row caption must be refreshed in place');
  assert.equal(typeof originalVideo.videoDataUrl, 'string', 'video row must keep its stored media');
  assert.equal(newRow.caption, 'New caption', 'new row must carry the combined caption');
  assert.equal(typeof newRow.imageDataUrl, 'string', 'new row must be the captured image file');
});

test('a captionless image campaign can be edited without inventing text', async () => {
  const captured = await service.captureManualSource({
    text: '', label: 'Captionless', files: [{ kind: 'image', dataUrl: TINY_PNG }],
  });
  assert.deepEqual(captured.sources.map((source) => source.kind), ['image']);

  // Clearing a caption must be allowed for media; the text row guard exists
  // only so a caption clear cannot turn a text source into an empty send.
  const cleared = await service.captureManualSource({
    text: '', label: 'Captionless', updateSourceIds: captured.sources.map((source) => source.id),
  });
  assert.equal(cleared.text, '');
  assert.deepEqual(cleared.sources.map((source) => source.kind), ['image']);

  // Adding another image while keeping the captionless original follows the
  // combined path, which must also accept an empty caption.
  const combined = await service.captureManualSource({
    text: '', label: 'Captionless', updateSourceIds: captured.sources.map((source) => source.id),
    files: [{ kind: 'image', dataUrl: TINY_PNG }],
  });
  assert.equal(combined.sources.length, 2);

  const [row] = await db.select({ payload: sourceMessages.payload }).from(sourceMessages)
    .where(eq(sourceMessages.id, captured.sources[0].id));
  const payload = JSON.parse(row.payload) as Record<string, unknown>;
  assert.equal(payload.caption, '');
  assert.equal(typeof payload.imageDataUrl, 'string');

  const textSource = await service.captureManualSource({ text: 'Keep me', label: 'Text source' });
  await assert.rejects(
    () => service.captureManualSource({ text: '', label: 'Text source', updateSourceIds: [textSource.sources[0].id] }),
    /text source cannot be empty/,
  );
});

test('cooldown parks a recently sent group as WAITING until the cooldown passes', async () => {
  const jid = `cooldown-${randomUUID()}@g.us`;
  await insertGroup(jid, 'Cooldown Group', { lastCampaignSentAt: new Date().toISOString() });

  const captured = await service.captureManualSource({ text: 'Cooldown probe', label: 'Cooldown' });
  const campaign = await service.create({
    name: 'Cooldown campaign',
    // sourceMessageId: undefined — see the multi-file test for the rationale.
    sourceMessageId: undefined,
    sourceMessageIds: [captured.sources[0].id],
    groupJids: [jid],
    schedule: { type: 'ONCE' },
    shuffleOrder: false,
  });

  sentCalls.length = 0;
  await service.runNow(campaign.id);
  // The cooldown is drawn from the frozen 18-48h range in safety/limits.ts —
  // deliberately not injectable, so any send since now parks the group.
  await waitForParkedTarget(campaign.id);

  // stop() must resolve promptly: it wakes the sleeping worker instead of
  // leaving it to wait out its chunked sleep.
  await service.stop(campaign.id);
  const [after] = await db.select({ status: campaigns.status }).from(campaigns).where(eq(campaigns.id, campaign.id));
  assert.equal(after.status, 'STOPPED');
  assert.equal(sentCalls.length, 0, 'no message may be sent to a group in cooldown');
});

test('grace period parks a newly joined group as WAITING until the grace passes', async () => {
  const jid = `grace-${randomUUID()}@g.us`;
  // joinedAt set, lastCampaignSentAt left null: only the grace period applies.
  await insertGroup(jid, 'Grace Group', { joinedAt: new Date().toISOString() });

  const captured = await service.captureManualSource({ text: 'Grace probe', label: 'Grace' });
  const campaign = await service.create({
    name: 'Grace campaign',
    // sourceMessageId: undefined — see the multi-file test for the rationale.
    sourceMessageId: undefined,
    sourceMessageIds: [captured.sources[0].id],
    groupJids: [jid],
    schedule: { type: 'ONCE' },
    shuffleOrder: false,
  });

  sentCalls.length = 0;
  await service.runNow(campaign.id);
  // The grace is drawn from the frozen 120-360 minute range in safety/limits.ts —
  // a group joined just now always parks, whatever the draw.
  await waitForParkedTarget(campaign.id);

  await service.stop(campaign.id);
  const [after] = await db.select({ status: campaigns.status }).from(campaigns).where(eq(campaigns.id, campaign.id));
  assert.equal(after.status, 'STOPPED');
  assert.equal(sentCalls.length, 0, 'no message may be sent to a group inside its grace period');
});

test('daily send budget pauses the campaign before any message goes out', async () => {
  // The daily budget is the frozen MESSAGE_SEND_DAILY_LIMIT constant in safety/limits.ts;
  // reaching it means filling the action log with that many SEND rows for today
  // (the same rows recordSend() writes for real sends).
  const createdAt = new Date().toISOString();
  const budgetRowIds: string[] = [];
  const rows = Array.from({ length: MESSAGE_SEND_DAILY_LIMIT }, () => {
    const id = randomUUID();
    budgetRowIds.push(id);
    return { id, accountId: 'main', action: 'SEND' as const, createdAt };
  });
  await db.insert(actionLog).values(rows);

  const jid = `budget-${randomUUID()}@g.us`;
  await insertGroup(jid, 'Budget Group');
  const captured = await service.captureManualSource({ text: 'Budget probe', label: 'Budget' });
  const campaign = await service.create({
    name: 'Budget campaign',
    // sourceMessageId: undefined — see the multi-file test for the rationale.
    sourceMessageId: undefined,
    sourceMessageIds: [captured.sources[0].id],
    groupJids: [jid],
    schedule: { type: 'ONCE' },
    shuffleOrder: false,
  });

  sentCalls.length = 0;
  await service.runNow(campaign.id);
  await waitForPause(campaign.id);

  assert.equal(sentCalls.length, 0, 'the budget must stop sends before the first message');

  // The budget pause must not leave the target stranded in SENDING: the row is
  // still QUEUED so it can be picked up after the next UTC day.
  const [target] = await db.select({ status: campaignTargets.status }).from(campaignTargets).where(eq(campaignTargets.campaignId, campaign.id));
  assert.equal(target.status, 'QUEUED', 'a budget-paused target must return to QUEUED, never stay SENDING');

  // A budget pause is self-clearing: the campaign carries the auto-resume
  // deadline so a new day needs no operator action.
  const [paused] = await db.select({ autoResumeAt: campaigns.autoResumeAt }).from(campaigns).where(eq(campaigns.id, campaign.id));
  assert.ok(paused.autoResumeAt, 'a budget-paused campaign must record when it resumes itself');

  // Removing the SEND rows is what the next UTC day does to the budget: the
  // armed resume (300ms here, UTC midnight in production) then puts the
  // campaign back to RUNNING and the held message goes out without a resume
  // call from anyone.
  await db.delete(actionLog).where(inArray(actionLog.id, budgetRowIds));
  // The resumed campaign can deliver and complete before a poll observes the
  // brief RUNNING state, so wait for the held message instead of that state.
  const deadline = Date.now() + 5_000;
  for (;;) {
    const [target] = await db.select({ status: campaignTargets.status }).from(campaignTargets).where(eq(campaignTargets.campaignId, campaign.id));
    if (target.status === 'SENT') break;
    if (Date.now() >= deadline) assert.fail(`the auto-resumed campaign did not deliver; target status: ${target.status}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const [resumed] = await db.select({ status: campaigns.status, pauseReason: campaigns.pauseReason, autoResumeAt: campaigns.autoResumeAt })
    .from(campaigns).where(eq(campaigns.id, campaign.id));
  assert.ok(['RUNNING', 'COMPLETED'].includes(resumed.status), `an auto-resumed campaign must be live or complete, not ${resumed.status}`);
  assert.equal(resumed.pauseReason, null, 'an auto-resumed campaign must not keep its pause reason');
  assert.equal(resumed.autoResumeAt, null, 'an auto-resumed campaign must not keep its resume deadline');
  assert.equal(sentCalls.length, 1, 'exactly the held message goes out after the budget resets');

  const resumeLogs = await db.select({ event: operationalLogs.event, details: operationalLogs.details }).from(operationalLogs)
    .where(eq(operationalLogs.event, 'campaign.auto_resumed'));
  assert.ok(resumeLogs.some((row) => row.details?.includes(campaign.id)), 'the automatic resume must be recorded in the operational log');

  // Leave the action log empty for later tests (the delivery above added a row).
  await db.delete(actionLog).where(eq(actionLog.accountId, 'main'));
});

test('shuffled multi-target send records every send in the action log', async () => {
  // Earlier tests recorded SEND rows (the multi-file send); deleting them makes
  // the action-log count deterministic for this test. The frozen daily budget
  // (MESSAGE_SEND_DAILY_LIMIT) is far above the two sends here regardless of test order.
  await db.delete(actionLog).where(eq(actionLog.accountId, 'main'));
  sentCalls.length = 0;

  const jidA = `shuffle-a-${randomUUID()}@g.us`;
  const jidB = `shuffle-b-${randomUUID()}@g.us`;
  await insertGroup(jidA, 'Shuffle Group A');
  await insertGroup(jidB, 'Shuffle Group B');

  const captured = await service.captureManualSource({ text: '', label: 'Shuffle image', files: [{ kind: 'image', dataUrl: TINY_PNG }] });
  const campaign = await service.create({
    name: 'Shuffle send',
    // sourceMessageId: undefined — see the multi-file test for the rationale.
    sourceMessageId: undefined,
    sourceMessageIds: captured.sources.map((source) => source.id),
    groupJids: [jidA, jidB],
    schedule: { type: 'ONCE' },
    // shuffleOrder omitted on purpose: the default (true) is what is under test.
  });

  await service.runNow(campaign.id);
  await waitForTargetsSent(campaign.id);
  await waitForCampaignStatus(campaign.id, 'COMPLETED');

  assert.equal(sentCalls.length, 2, `expected 2 sends, got ${sentCalls.length}: ${JSON.stringify(sentCalls.map((call) => call.jid))}`);
  const sends = await db.select({ action: actionLog.action }).from(actionLog)
    .where(eq(actionLog.accountId, 'main'));
  const sendRows = sends.filter((row) => row.action === 'SEND_MESSAGE');
  assert.equal(sendRows.length, 2, `expected exactly 2 SEND_MESSAGE rows, got ${JSON.stringify(sendRows)}`);
});

test('concurrent campaigns keep every account send at least the minimum gap apart', async () => {
  // The suite's shared service runs with a zero gap; this test uses its own
  // service instance with a deterministic 2s account-wide floor (the queue is
  // per account/instance, so both campaigns must run on the same instance).
  // Two campaigns running at once must not interleave tighter than that floor
  // even though each alone would send instantly — the account-wide queue is
  // what is under test here.
  const pacedService = new CampaignService(whatsappStub, loggerStub, 'main', {
    minSendGapSeconds: 2,
    failureGapSeconds: () => 0,
    warmupSeconds: () => 0,
    reconnectSettleMs: () => 0,
    dailyBudgetResetMs: () => 60_000,
    sendWindowDelayMs: () => 0,
  });
  sentCalls.length = 0;
  sendTimes.length = 0;

  const jids = ['gap-a1', 'gap-a2', 'gap-b1', 'gap-b2'].map((name) => `${name}-${randomUUID()}@g.us`);
  for (const jid of jids) await insertGroup(jid, `Gap ${jid}`);
  const capturedA = await pacedService.captureManualSource({ text: 'Gap probe A', label: 'Gap A' });
  const campaignA = await pacedService.create({
    name: 'Gap campaign A',
    // sourceMessageId: undefined — see the multi-file test for the rationale.
    sourceMessageId: undefined,
    sourceMessageIds: [capturedA.sources[0].id],
    groupJids: [jids[0], jids[1]],
    schedule: { type: 'ONCE' },
    shuffleOrder: false,
  });
  const capturedB = await pacedService.captureManualSource({ text: 'Gap probe B', label: 'Gap B' });
  const campaignB = await pacedService.create({
    name: 'Gap campaign B',
    // sourceMessageId: undefined — see the multi-file test for the rationale.
    sourceMessageId: undefined,
    sourceMessageIds: [capturedB.sources[0].id],
    groupJids: [jids[2], jids[3]],
    schedule: { type: 'ONCE' },
    shuffleOrder: false,
  });

  await pacedService.runNow(campaignA.id);
  await pacedService.runNow(campaignB.id);
  await waitForTargetsSent(campaignA.id);
  await waitForTargetsSent(campaignB.id);
  await waitForCampaignStatus(campaignA.id, 'COMPLETED');
  await waitForCampaignStatus(campaignB.id, 'COMPLETED');

  assert.equal(sentCalls.length, 4, `expected 4 sends across both campaigns, got ${sentCalls.length}`);
  assert.equal(sendTimes.length, 4, 'sendTimes must stay in lockstep with sentCalls');
  for (let i = 1; i < sendTimes.length; i += 1) {
    const gap = sendTimes[i] - sendTimes[i - 1];
    assert.ok(gap >= 1900, `account sends ${i - 1} and ${i} were only ${gap}ms apart; the 2s account-wide floor must hold across campaigns`);
  }
  assert.ok(sendTimes[3] - sendTimes[0] >= 3 * 1900, 'the four sends must span at least three full floor intervals');
});

/** Fake WhatsApp whose status listener is captured, so a test can push
 *  connection transitions the way the real manager's connection.update handler
 *  does. getStatus always reports CONNECTED, so the worker send loop never
 *  bails out; only the settle-transition logic sees the pushed events. */
function controllableWhatsapp(onSend: () => Promise<void>): { fake: WhatsAppManager; push: (state: WhatsAppStatus['state']) => void } {
  const listeners = new Set<(status: WhatsAppStatus) => void>();
  const connectedStatus: WhatsAppStatus = {
    state: 'CONNECTED', phone: null, lastConnectedAt: null, qrDataUrl: null, error: null,
    connectedSince: null, lastDisconnectAt: null, offlineTodaySeconds: 0, reconnectAttempt: 0,
  };
  const fake = {
    getSocket: () => ({ sendMessage: async () => { await onSend(); } }),
    getStatus: () => connectedStatus,
    subscribe: (listener: (status: WhatsAppStatus) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    subscribeGroupJoined: () => noop,
  } as unknown as WhatsAppManager;
  return {
    fake,
    push: (state: WhatsAppStatus['state']) => {
      for (const listener of [...listeners]) listener({ ...connectedStatus, state });
    },
  };
}

/** Poll until the campaign is PAUSED by the circuit breaker. */
async function waitForBreakerPause(campaignId: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [campaign] = await db.select({ status: campaigns.status, pauseReason: campaigns.pauseReason })
      .from(campaigns).where(eq(campaigns.id, campaignId)).limit(1);
    if (campaign?.status === 'PAUSED' && campaign.pauseReason?.includes('consecutive send failures')) return;
    if (Date.now() >= deadline) {
      assert.fail(`campaign ${campaignId} did not auto-pause on the circuit breaker: ${JSON.stringify(campaign)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test('settle window gates the first send after a reconnect and is re-drawn per reconnect', async () => {
  // The settle draw is injected as a deterministic 2s window; the suite's
  // other instant pacing never exercises this path.
  const { fake, push } = controllableWhatsapp(async () => { sentCalls.push({ jid: 'fake', content: {} }); sendTimes.push(Date.now()); });
  const settleService = new CampaignService(fake, loggerStub, 'main', {
    minSendGapSeconds: 0,
    failureGapSeconds: () => 0,
    warmupSeconds: () => 0,
    reconnectSettleMs: () => 2000,
    // Every reconnect in this test is a real outage, so the flap shortcut never applies.
    reconnectFlapSeconds: 0,
    dailyBudgetResetMs: () => 60_000,
    sendWindowDelayMs: () => 0,
  });
  sentCalls.length = 0;
  sendTimes.length = 0;

  async function sendCampaign(name: string): Promise<void> {
    const jids = [`settle-${name}-a-${randomUUID()}@g.us`, `settle-${name}-b-${randomUUID()}@g.us`];
    for (const jid of jids) await insertGroup(jid, `Settle ${name} ${jid}`);
    const captured = await settleService.captureManualSource({ text: `Settle probe ${name}`, label: `Settle ${name}` });
    const campaign = await settleService.create({
      name: `Settle campaign ${name}`,
      // sourceMessageId: undefined — see the multi-file test for the rationale.
      sourceMessageId: undefined,
      sourceMessageIds: [captured.sources[0].id],
      groupJids: jids,
      schedule: { type: 'ONCE' },
      shuffleOrder: false,
    });
    await settleService.runNow(campaign.id);
    await waitForTargetsSent(campaign.id);
    await waitForCampaignStatus(campaign.id, 'COMPLETED');
  }

  // A drop and a return: the return is a reconnect, so the first send must wait
  // out the whole settle window even though every pacing gap is instant.
  push('DISCONNECTED');
  const firstReturnAtMs = Date.now();
  push('CONNECTED');
  await sendCampaign('one');
  assert.ok(sendTimes[0] - firstReturnAtMs >= 1900, `first send after reconnect fired ${sendTimes[0] - firstReturnAtMs}ms in; the settle window must gate it`);

  // A second drop and return draws the window again: sends may only resume
  // after the fresh settle, never on the strength of the previous one.
  push('DISCONNECTED');
  await new Promise((resolve) => setTimeout(resolve, 50));
  const secondReturnAtMs = Date.now();
  push('CONNECTED');
  await sendCampaign('two');
  assert.ok(sendTimes[2] - secondReturnAtMs >= 1900, `first send after the second reconnect fired ${sendTimes[2] - secondReturnAtMs}ms in; the settle window must be re-drawn per reconnect`);
  assert.equal(sendTimes.length, 4);
});

test('a brief flap does not arm the settle window, so sending resumes immediately', async () => {
  // A drop that resolves inside the flap threshold is not a resumed session:
  // stacking a fresh quiet window on it would only waste sending time.
  const { fake, push } = controllableWhatsapp(async () => { sentCalls.push({ jid: 'fake', content: {} }); sendTimes.push(Date.now()); });
  const flapService = new CampaignService(fake, loggerStub, 'main', {
    minSendGapSeconds: 0,
    failureGapSeconds: () => 0,
    warmupSeconds: () => 0,
    reconnectSettleMs: () => 2000,
    reconnectFlapSeconds: 5,
    dailyBudgetResetMs: () => 60_000,
    sendWindowDelayMs: () => 0,
  });
  sentCalls.length = 0;
  sendTimes.length = 0;

  push('DISCONNECTED');
  push('CONNECTED');
  const returnedAtMs = Date.now();

  const jids = [`flap-${randomUUID()}-a@g.us`, `flap-${randomUUID()}-b@g.us`];
  for (const jid of jids) await insertGroup(jid, `Flap ${jid}`);
  const captured = await flapService.captureManualSource({ text: 'Flap probe', label: 'Flap probe' });
  const campaign = await flapService.create({
    name: `Flap campaign ${randomUUID()}`,
    sourceMessageId: undefined,
    sourceMessageIds: [captured.sources[0].id],
    groupJids: jids,
    schedule: { type: 'ONCE' },
    shuffleOrder: false,
  });
  await flapService.runNow(campaign.id);
  await waitForTargetsSent(campaign.id);
  await waitForCampaignStatus(campaign.id, 'COMPLETED');

  assert.ok(sendTimes.length === 2, 'both targets must have been sent');
  assert.ok(sendTimes[0] - returnedAtMs < 1500, `first send after a flap fired ${sendTimes[0] - returnedAtMs}ms in; a brief flap must not add a settle window`);
});

test('circuit breaker pauses every running campaign after consecutive send failures and clears on run now', async () => {
  let failSends = true;
  const { fake } = controllableWhatsapp(async () => {
    if (failSends) throw new Error('Connection reset by peer');
    sentCalls.push({ jid: 'fake', content: {} });
  });
  const breakerService = new CampaignService(fake, loggerStub, 'main', {
    minSendGapSeconds: 0,
    failureGapSeconds: () => 0,
    warmupSeconds: () => 0,
    reconnectSettleMs: () => 0,
    dailyBudgetResetMs: () => 60_000,
    sendWindowDelayMs: () => 0,
  });
  sentCalls.length = 0;

  // Campaign A fails against a dead socket; campaign B is RUNNING too but has
  // nothing to send (its group is parked in cooldown), so B proves the trip
  // pauses the whole account, not just the failing campaign.
  const failingJids = Array.from({ length: 5 }, (_, index) => `breaker-a${index}-${randomUUID()}@g.us`);
  for (const jid of failingJids) await insertGroup(jid, `Breaker A ${jid}`);
  const jidB = `breaker-b-${randomUUID()}@g.us`;
  await insertGroup(jidB, 'Breaker B', { lastCampaignSentAt: new Date().toISOString() });

  const capturedA = await breakerService.captureManualSource({ text: 'Breaker probe A', label: 'Breaker A' });
  const campaignA = await breakerService.create({
    name: 'Breaker campaign A',
    // sourceMessageId: undefined — see the multi-file test for the rationale.
    sourceMessageId: undefined,
    sourceMessageIds: [capturedA.sources[0].id],
    groupJids: failingJids,
    schedule: { type: 'ONCE' },
    shuffleOrder: false,
  });
  const capturedB = await breakerService.captureManualSource({ text: 'Breaker probe B', label: 'Breaker B' });
  const campaignB = await breakerService.create({
    name: 'Breaker campaign B',
    // sourceMessageId: undefined — see the multi-file test for the rationale.
    sourceMessageId: undefined,
    sourceMessageIds: [capturedB.sources[0].id],
    groupJids: [jidB],
    schedule: { type: 'ONCE' },
    shuffleOrder: false,
  });

  await breakerService.runNow(campaignB.id);
  // B parks its only group in the frozen 18-48h cooldown and stays RUNNING.
  await waitForParkedTarget(campaignB.id);
  await breakerService.runNow(campaignA.id);
  await waitForBreakerPause(campaignA.id);
  await waitForBreakerPause(campaignB.id);

  assert.equal(sentCalls.length, 0, 'a dead connection must not deliver anything');
  assert.ok(breakerService.getCircuitWarning()?.includes('paused'), 'the account warning must be visible while the breaker is open');
  const [pausedB] = await db.select({ status: campaigns.status, pauseReason: campaigns.pauseReason }).from(campaigns).where(eq(campaigns.id, campaignB.id));
  assert.equal(pausedB.status, 'PAUSED', 'a parked campaign of the same account must be paused by the breaker too');
  assert.ok(pausedB.pauseReason?.includes('consecutive send failures'), 'the paused campaign must carry the frozen breaker reason');
  const failedRows = await db.select({ status: campaignTargets.status }).from(campaignTargets).where(eq(campaignTargets.campaignId, campaignA.id));
  assert.ok(failedRows.every((row) => row.status === 'FAILED') && failedRows.length === 5, `all five failing targets must be FAILED, got ${JSON.stringify(failedRows)}`);

  const tripLogs = await db.select({ level: operationalLogs.level }).from(operationalLogs)
    .where(eq(operationalLogs.event, 'campaign.auto_paused'));
  const breakerLogs = tripLogs.filter((row) => row.level === 'error');
  assert.equal(breakerLogs.length, 2, 'the trip must log one error row per paused campaign');

  // Recovery: a healthy connection and an operator Run now clears the breaker
  // (the warning disappears), without touching the other paused campaign.
  failSends = false;
  await breakerService.runNow(campaignA.id);
  assert.equal(breakerService.getCircuitWarning(), null, 'an operator Run now must clear the account warning');
  const [stillPausedB] = await db.select({ status: campaigns.status }).from(campaigns).where(eq(campaigns.id, campaignB.id));
  assert.equal(stillPausedB.status, 'PAUSED', 'running one campaign again must not resume the others');
});

test('the daily send cap allows exactly MESSAGE_SEND_DAILY_LIMIT sends and refuses the next', async () => {
  // Prove the boundary rather than just "at the limit": with one send still
  // available the message must go out, and the very next one must be refused.
  const clearSends = () => db.delete(actionLog)
    .where(and(eq(actionLog.accountId, 'main'), inArray(actionLog.action, ['SEND', 'SEND_MESSAGE', 'SEND_STATUS'])));
  await clearSends();
  const at = new Date().toISOString();
  const seeded: string[] = [];
  const rows = Array.from({ length: MESSAGE_SEND_DAILY_LIMIT - 1 }, () => {
    const id = randomUUID();
    seeded.push(id);
    return { id, accountId: 'main', action: 'SEND' as const, createdAt: at };
  });
  await db.insert(actionLog).values(rows);

  const lastAllowedJid = `cap-last-${randomUUID()}@g.us`;
  const blockedJid = `cap-blocked-${randomUUID()}@g.us`;
  await insertGroup(lastAllowedJid, 'Cap last');
  await insertGroup(blockedJid, 'Cap blocked');
  const captured = await service.captureManualSource({ text: 'Cap probe', label: 'Cap' });

  // Send #MESSAGE_SEND_DAILY_LIMIT: one slot left, so this must be delivered.
  const allowed = await service.create({
    name: 'Cap allowed', sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
    groupJids: [lastAllowedJid], schedule: { type: 'ONCE' }, shuffleOrder: false,
  });
  sentCalls.length = 0;
  await service.runNow(allowed.id);
  await waitForTargetsSent(allowed.id, 10_000, 1);
  assert.deepEqual(sentCalls.map((call) => call.jid), [lastAllowedJid], 'the send that fills the cap must still be delivered');

  // The delivered send recorded itself, so the budget is now exactly full.
  const blocked = await service.create({
    name: 'Cap blocked', sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
    groupJids: [blockedJid], schedule: { type: 'ONCE' }, shuffleOrder: false,
  });
  sentCalls.length = 0;
  await service.runNow(blocked.id);
  await waitForPause(blocked.id);
  assert.equal(sentCalls.length, 0, 'the send after the cap must never be delivered');
  // Stop it before the simulated budget reset fires: a paused campaign resumes
  // itself after dailyBudgetResetMs (300ms here), and that resume must not send
  // into a later test once this one has cleared the seeded budget.
  await service.stop(blocked.id);

  await db.delete(actionLog).where(inArray(actionLog.id, seeded));
  await clearSends();
});

test('status posts and group messages draw from separate daily budgets', async () => {
  await db.delete(actionLog).where(eq(actionLog.accountId, 'main'));
  const at = new Date().toISOString();
  const fillBudget = (action: 'SEND_STATUS' | 'SEND_MESSAGE', count: number) => db.insert(actionLog).values(
    Array.from({ length: count }, () => ({ id: randomUUID(), accountId: 'main', action, createdAt: at })),
  );
  const messageCampaign = async (label: string) => {
    const jid = `${label}-${randomUUID()}@g.us`;
    await insertGroup(jid, label);
    const captured = await service.captureManualSource({ text: label, label });
    return service.create({
      name: label, sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
      groupJids: [jid], schedule: { type: 'ONCE' }, shuffleOrder: false,
    });
  };
  const statusCampaign = async (label: string) => {
    const jid = `${label}-${randomUUID()}@g.us`;
    await insertGroup(jid, label);
    const captured = await service.captureManualSource({ text: label, label });
    return service.create({
      name: label, sourceMessageId: undefined, sourceMessageIds: [captured.sources[0].id],
      groupJids: [jid], deliveryMode: 'GROUP_STATUS', schedule: { type: 'ONCE' }, shuffleOrder: false,
    });
  };

  // A spent status budget must not block ordinary group messages...
  await fillBudget('SEND_STATUS', STATUS_SEND_DAILY_LIMIT);
  sentCalls.length = 0;
  const messageWhileStatusFull = await messageCampaign('Split budget message');
  await service.runNow(messageWhileStatusFull.id);
  await waitForTargetsSent(messageWhileStatusFull.id, 10_000, 1);
  assert.equal(sentCalls.length, 1, `a message campaign must ignore the status budget: ${JSON.stringify(sentCalls.map((call) => [call.jid, call.content]))}`);

  // ...while a status campaign pauses before claiming a target.
  statusCalls.length = 0;
  const statusWhileStatusFull = await statusCampaign('Split budget status');
  await service.runNow(statusWhileStatusFull.id);
  await waitForPause(statusWhileStatusFull.id);
  assert.equal(statusCalls.length, 0, 'a spent status budget must stop the status campaign');
  await service.stop(statusWhileStatusFull.id);

  // The reverse must hold too: a spent message budget leaves statuses alone.
  await db.delete(actionLog).where(eq(actionLog.accountId, 'main'));
  await fillBudget('SEND_MESSAGE', MESSAGE_SEND_DAILY_LIMIT);
  statusCalls.length = 0;
  const statusWhileMessageFull = await statusCampaign('Split budget status 2');
  await service.runNow(statusWhileMessageFull.id);
  await waitForTargetsSent(statusWhileMessageFull.id, 10_000, 1);
  assert.equal(statusCalls.length, 1, 'a status campaign must ignore the message budget');

  sentCalls.length = 0;
  const messageWhileMessageFull = await messageCampaign('Split budget message 2');
  await service.runNow(messageWhileMessageFull.id);
  await waitForPause(messageWhileMessageFull.id);
  assert.equal(sentCalls.length, 0, 'a spent message budget must stop the message campaign');
  await service.stop(messageWhileMessageFull.id);

  await db.delete(actionLog).where(eq(actionLog.accountId, 'main'));
});

test('a status campaign expands targetAllGroups to non-excluded groups', async () => {
  await db.update(groups).set({ isExcluded: true });
  await insertGroup('all-one@g.us', 'All one');
  await insertGroup('all-excluded@g.us', 'All excluded');
  await db.update(groups).set({ isExcluded: true }).where(eq(groups.whatsappGroupJid, 'all-excluded@g.us'));
  const captured = await service.captureManualSource({ text: 'All groups status', label: 'All groups status' });
  const plan = await service.plan({
    name: 'All groups status', sourceMessageIds: [captured.sources[0].id],
    groupJids: [], deliveryMode: 'GROUP_STATUS', targetAllGroups: true,
  } as never);
  assert.deepEqual(plan.groupJids.sort(), ['all-one@g.us']);
  assert.equal(plan.deliveryMode, 'GROUP_STATUS');
  assert.equal(plan.targetAllGroups, true);
});

test('targetAllGroups is rejected for a message campaign', async () => {
  const captured = await service.captureManualSource({ text: 'Message source', label: 'Message source' });
  await assert.rejects(
    () => service.plan({
      name: 'Bad', sourceMessageIds: [captured.sources[0].id],
      groupJids: ['all-one@g.us'], deliveryMode: 'MESSAGE', targetAllGroups: true,
    } as never),
    /only available for group-status/,
  );
});

test('an unknown delivery mode is rejected', async () => {
  const captured = await service.captureManualSource({ text: 'Mode source', label: 'Mode source' });
  await assert.rejects(
    () => service.plan({
      name: 'Bad', sourceMessageIds: [captured.sources[0].id],
      groupJids: ['all-one@g.us'], deliveryMode: 'STATUS',
    } as never),
    /deliveryMode must be MESSAGE or GROUP_STATUS/,
  );
});

test('a status campaign rejects text over 1024 characters', async () => {
  const captured = await service.captureManualSource({ text: 'x'.repeat(1025), label: 'Long status' });
  await assert.rejects(
    () => service.plan({
      name: 'Long status', sourceMessageIds: [captured.sources[0].id],
      groupJids: ['all-one@g.us'], deliveryMode: 'GROUP_STATUS',
    } as never),
    /at most 1024/,
  );
});

test('a status campaign persists its delivery mode and rejects a mode change', async () => {
  await insertGroup('persisted-status@g.us', 'Persisted status');
  const captured = await service.captureManualSource({ text: 'Persisted status', label: 'Persisted status' });
  const created = await service.create({
    name: 'Persisted status', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['persisted-status@g.us'], deliveryMode: 'GROUP_STATUS', schedule: { type: 'ONCE' },
  } as never);
  assert.equal(created.deliveryMode, 'GROUP_STATUS');
  await assert.rejects(
    () => service.update(created.id, {
      name: 'Persisted status', sourceMessageIds: [captured.sources[0].id],
      groupJids: ['persisted-status@g.us'], deliveryMode: 'MESSAGE', schedule: { type: 'ONCE' },
    } as never),
    /cannot change its delivery mode/,
  );
});

test('a group-status campaign posts one status per group and stamps last_status_sent_at', async () => {
  await insertGroup('status-one@g.us', 'Status one');
  await insertGroup('status-two@g.us', 'Status two');
  const captured = await service.captureManualSource({ text: 'Status text', label: 'Status text' });
  const created = await service.create({
    name: 'Status run', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['status-one@g.us', 'status-two@g.us'], deliveryMode: 'GROUP_STATUS', schedule: { type: 'ONCE' },
  } as never);
  statusCalls.length = 0;
  await service.start(created.id);
  await waitForTargetsSent(created.id, 10_000, 2);

  assert.equal(statusCalls.length, 2);
  assert.deepEqual(statusCalls.map((call) => call.jid).sort(), ['status-one@g.us', 'status-two@g.us']);
  assert.deepEqual(statusCalls[0].content, { text: 'Status text' });
  const rows = await db.select({ jid: groups.whatsappGroupJid, lastStatusSentAt: groups.lastStatusSentAt, lastCampaignSentAt: groups.lastCampaignSentAt })
    .from(groups).where(inArray(groups.whatsappGroupJid, ['status-one@g.us', 'status-two@g.us']));
  assert.ok(rows.every((row) => row.lastStatusSentAt));
  assert.ok(rows.every((row) => row.lastCampaignSentAt === null));
});

test('a group inside the status cooldown is parked, not sent', async () => {
  await insertGroup('cooled-status@g.us', 'Cooled status', { lastCampaignSentAt: null });
  await db.update(groups).set({ lastStatusSentAt: new Date(Date.now() - 3_600_000).toISOString() })
    .where(eq(groups.whatsappGroupJid, 'cooled-status@g.us'));
  const captured = await service.captureManualSource({ text: 'Cooled status', label: 'Cooled status' });
  const created = await service.create({
    name: 'Cooled status', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['cooled-status@g.us'], deliveryMode: 'GROUP_STATUS', schedule: { type: 'ONCE' },
  } as never);
  statusCalls.length = 0;
  await service.start(created.id);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const [target] = await db.select().from(campaignTargets).where(eq(campaignTargets.campaignId, created.id));
  assert.equal(target.status, 'WAITING');
  const delay = Date.parse(target.scheduledAt!) - Date.now();
  assert.ok(delay >= 47 * 3_600_000 && delay <= 97 * 3_600_000);
  assert.equal(statusCalls.length, 0);
  await service.stop(created.id);
});

test('starting a status campaign while disconnected is rejected', async () => {
  await insertGroup('offline-status@g.us', 'Offline status');
  const offlineStub = { ...whatsappStub, getStatus: () => ({ state: 'DISCONNECTED', phone: null, lastConnectedAt: null, qrDataUrl: null, error: null }) } as unknown as WhatsAppManager;
  const offline = new CampaignService(offlineStub, loggerStub, 'main', {
    minSendGapSeconds: 0, failureGapSeconds: () => 0, warmupSeconds: () => 0,
    reconnectSettleMs: () => 0, dailyBudgetResetMs: () => 300, sendWindowDelayMs: () => 0,
  });
  const captured = await service.captureManualSource({ text: 'Offline status', label: 'Offline status' });
  const created = await service.create({
    name: 'Offline status', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['offline-status@g.us'], deliveryMode: 'GROUP_STATUS', schedule: { type: 'ONCE' },
  } as never);
  await assert.rejects(() => offline.start(created.id), /must be connected/);
});

test('a status sent by one account parks the same group on another account', async () => {
  const secondAccountId = `status-second-${randomUUID()}`;
  const timestamp = new Date().toISOString();
  await db.insert(whatsappAccounts).values({ id: secondAccountId, name: `Status second ${secondAccountId}`, phone: null, createdAt: timestamp, updatedAt: timestamp });
  await insertGroup('cross-account-status@g.us', 'Cross account status');
  await insertGroup('cross-account-status@g.us', 'Cross account status', undefined, secondAccountId);
  await insertGroup('second-author-status@g.us', 'Second author status', undefined, secondAccountId);

  const captured = await service.captureManualSource({ text: 'Cross account status', label: 'Cross account status' });
  const first = await service.create({
    name: 'Cross account status A', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['cross-account-status@g.us'], deliveryMode: 'GROUP_STATUS', schedule: { type: 'ONCE' },
  } as never);
  statusCalls.length = 0;
  await service.start(first.id);
  await waitForTargetsSent(first.id, 10_000, 1);
  assert.deepEqual(statusCalls.map((call) => call.jid), ['cross-account-status@g.us']);
  const [activity] = await db.select().from(groupActivity).where(eq(groupActivity.groupJid, 'cross-account-status@g.us'));
  assert.ok(activity?.lastStatusSentAt, 'the send is recorded across accounts');

  const secondStatusCalls: string[] = [];
  const secondStub = {
    ...whatsappStub,
    sendGroupStatus: async (jid: string) => { secondStatusCalls.push(jid); },
  } as unknown as WhatsAppManager;
  const second = new CampaignService(secondStub, loggerStub, secondAccountId, {
    minSendGapSeconds: 0, failureGapSeconds: () => 0, warmupSeconds: () => 0,
    reconnectSettleMs: () => 0, dailyBudgetResetMs: () => 300, sendWindowDelayMs: () => 0,
  });
  const secondCaptured = await second.captureManualSource({ text: 'Second status', label: 'Second status' });
  const secondCampaign = await second.create({
    name: 'Cross account status B', sourceMessageIds: [secondCaptured.sources[0].id],
    groupJids: ['cross-account-status@g.us', 'second-author-status@g.us'],
    deliveryMode: 'GROUP_STATUS', schedule: { type: 'ONCE' },
  } as never);
  await second.start(secondCampaign.id);
  const deadline = Date.now() + 10_000;
  for (;;) {
    const [authorTarget] = await db.select({ status: campaignTargets.status }).from(campaignTargets)
      .where(and(eq(campaignTargets.campaignId, secondCampaign.id), eq(campaignTargets.groupJid, 'second-author-status@g.us')));
    if (authorTarget?.status === 'SENT') break;
    if (Date.now() >= deadline) assert.fail('the second account did not send its own status');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.deepEqual(secondStatusCalls, ['second-author-status@g.us'], 'the shard account is the status author');
  const [parked] = await db.select({ status: campaignTargets.status, scheduledAt: campaignTargets.scheduledAt }).from(campaignTargets)
    .where(and(eq(campaignTargets.campaignId, secondCampaign.id), eq(campaignTargets.groupJid, 'cross-account-status@g.us')));
  assert.equal(parked.status, 'WAITING');
  assert.ok(Date.parse(parked.scheduledAt!) - Date.now() >= 47 * 3_600_000);
  await second.stop(secondCampaign.id);
});

test('only the owner shard reconciles targetAllGroups for a distribution', async () => {
  const secondAccountId = `reconcile-second-${randomUUID()}`;
  const timestamp = new Date().toISOString();
  await db.insert(whatsappAccounts).values({ id: secondAccountId, name: `Reconcile second ${secondAccountId}`, phone: null, createdAt: timestamp, updatedAt: timestamp });
  await insertGroup('reconcile-shared@g.us', 'Reconcile shared');
  await insertGroup('reconcile-shared@g.us', 'Reconcile shared', undefined, secondAccountId);
  await insertGroup('reconcile-owner-extra@g.us', 'Reconcile owner extra');
  await insertGroup('reconcile-second-extra@g.us', 'Reconcile second extra', undefined, secondAccountId);

  const captured = await service.captureManualSource({ text: 'Reconcile status', label: 'Reconcile status' });
  const plan = await service.plan({
    name: 'Reconcile distribution', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['reconcile-shared@g.us'], deliveryMode: 'GROUP_STATUS', schedule: { type: 'ONCE' },
  } as never);
  const distributionId = `reconcile-dist-${randomUUID()}`;
  const ownerShard = await service.createFromPlan(plan, ['reconcile-shared@g.us'], { distributionId, sourceAccountId: 'main' });
  const second = new CampaignService(whatsappStub, loggerStub, secondAccountId);
  const secondShard = await second.createFromPlan(plan, ['reconcile-shared@g.us'], { distributionId, sourceAccountId: 'main' });

  type Reconcile = (id: string, live: string[]) => Promise<void>;
  const reconcile = (instance: InstanceType<typeof CampaignService>) => (instance as unknown as { reconcileAllGroupTargets: Reconcile }).reconcileAllGroupTargets.bind(instance);
  const live = ['reconcile-shared@g.us', 'reconcile-owner-extra@g.us', 'reconcile-second-extra@g.us'];
  await reconcile(service)(ownerShard.id, live);
  await reconcile(second)(secondShard.id, live);

  const jidsFor = async (campaignId: string) => (await db.select({ jid: campaignTargets.groupJid }).from(campaignTargets)
    .where(eq(campaignTargets.campaignId, campaignId))).map((row) => row.jid).sort();
  assert.deepEqual(await jidsFor(ownerShard.id), ['reconcile-owner-extra@g.us', 'reconcile-shared@g.us']);
  assert.deepEqual(await jidsFor(secondShard.id), ['reconcile-shared@g.us'], 'a non-owner shard never reconciles its own groups');
});

test('the owner reconcile does not duplicate a group assigned to another shard', async () => {
  const secondAccountId = `reconcile-duplicate-${randomUUID()}`;
  const timestamp = new Date().toISOString();
  await db.insert(whatsappAccounts).values({ id: secondAccountId, name: `Reconcile duplicate ${secondAccountId}`, phone: null, createdAt: timestamp, updatedAt: timestamp });
  await insertGroup('reconcile-shared-owner@g.us', 'Shared owner');
  await insertGroup('reconcile-shared-owner@g.us', 'Shared owner', undefined, secondAccountId);
  await insertGroup('reconcile-owner-newer@g.us', 'Owner newer');

  const captured = await service.captureManualSource({ text: 'Reconcile duplicate', label: 'Reconcile duplicate' });
  const plan = await service.plan({
    name: 'Reconcile duplicate', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['reconcile-shared-owner@g.us', 'reconcile-owner-newer@g.us'],
    deliveryMode: 'GROUP_STATUS', schedule: { type: 'ONCE' },
  } as never);
  const distributionId = `reconcile-duplicate-dist-${randomUUID()}`;
  const ownerShard = await service.createFromPlan(plan, ['reconcile-owner-newer@g.us'], { distributionId, sourceAccountId: 'main' });
  const second = new CampaignService(whatsappStub, loggerStub, secondAccountId);
  await second.createFromPlan(plan, ['reconcile-shared-owner@g.us'], { distributionId, sourceAccountId: 'main' });

  type Reconcile = (id: string, live: string[]) => Promise<void>;
  const reconcile = (service as unknown as { reconcileAllGroupTargets: Reconcile }).reconcileAllGroupTargets.bind(service);
  await reconcile(ownerShard.id, ['reconcile-shared-owner@g.us', 'reconcile-owner-newer@g.us']);
  const ownerJids = (await db.select({ jid: campaignTargets.groupJid }).from(campaignTargets)
    .where(eq(campaignTargets.campaignId, ownerShard.id))).map((row) => row.jid).sort();
  assert.deepEqual(ownerJids, ['reconcile-owner-newer@g.us']);
});

test('a group joined on a non-owner account is not auto-added to a distribution', async () => {
  const secondAccountId = `auto-add-second-${randomUUID()}`;
  const timestamp = new Date().toISOString();
  await db.insert(whatsappAccounts).values({ id: secondAccountId, name: `Auto add second ${secondAccountId}`, phone: null, createdAt: timestamp, updatedAt: timestamp });
  await insertGroup('auto-add-shared@g.us', 'Auto add shared');
  await insertGroup('auto-add-shared@g.us', 'Auto add shared', undefined, secondAccountId);
  await insertGroup('auto-add-owner-new@g.us', 'Auto add owner new');
  await insertGroup('auto-add-second-new@g.us', 'Auto add second new', undefined, secondAccountId);

  const captured = await service.captureManualSource({ text: 'Auto add', label: 'Auto add' });
  const plan = await service.plan({
    name: 'Auto add distribution', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['auto-add-shared@g.us'], autoAddJoinedGroups: true, schedule: { type: 'ONCE' },
  } as never);
  const distributionId = `auto-add-dist-${randomUUID()}`;
  const ownerShard = await service.createFromPlan(plan, ['auto-add-shared@g.us'], { distributionId, sourceAccountId: 'main' });
  const before = groupJoinedHandlers.length;
  const second = new CampaignService(whatsappStub, loggerStub, secondAccountId);
  const secondShard = await second.createFromPlan(plan, [], { distributionId, sourceAccountId: 'main' });
  const secondHandler = groupJoinedHandlers[before];
  await secondHandler({ jid: 'auto-add-second-new@g.us', name: 'Auto add second new' });

  const jidsFor = async (campaignId: string) => (await db.select({ jid: campaignTargets.groupJid }).from(campaignTargets)
    .where(eq(campaignTargets.campaignId, campaignId))).map((row) => row.jid).sort();
  assert.deepEqual(await jidsFor(secondShard.id), [], 'a non-owner join never expands a campaign');

  await groupJoinedHandlers[0]({ jid: 'auto-add-owner-new@g.us', name: 'Auto add owner new' });
  assert.deepEqual(await jidsFor(ownerShard.id), ['auto-add-owner-new@g.us', 'auto-add-shared@g.us']);
});

test('targetAllGroups adds a newly synced group', async () => {
  await db.update(groups).set({ isExcluded: true });
  await insertGroup('all-live@g.us', 'All live');
  const captured = await service.captureManualSource({ text: 'All live status', label: 'All live status' });
  const created = await service.create({
    name: 'All live status', sourceMessageIds: [captured.sources[0].id],
    groupJids: [], deliveryMode: 'GROUP_STATUS', targetAllGroups: true, schedule: { type: 'ONCE' },
  } as never);
  await insertGroup('all-new@g.us', 'All new');
  liveGroupJids = ['all-live@g.us', 'all-new@g.us'];
  await service.start(created.id);
  await waitForTargetsSent(created.id, 10_000, 2);
  const jids = (await db.select({ jid: campaignTargets.groupJid }).from(campaignTargets)
    .where(eq(campaignTargets.campaignId, created.id))).map((row) => row.jid).sort();
  assert.deepEqual(jids, ['all-live@g.us', 'all-new@g.us']);
});

test('reconciliation cancels a queued target whose group is no longer live', async () => {
  await insertGroup('left-group@g.us', 'Left group');
  const captured = await service.captureManualSource({ text: 'Left status', label: 'Left status' });
  const created = await service.create({
    name: 'Left status', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['left-group@g.us'], deliveryMode: 'GROUP_STATUS', schedule: { type: 'ONCE' },
  } as never);
  const reconcile = (service as unknown as {
    reconcileAllGroupTargets: (id: string, live: string[]) => Promise<void>;
  }).reconcileAllGroupTargets.bind(service);
  await reconcile(created.id, ['some-other-group@g.us']);
  const [target] = await db.select().from(campaignTargets).where(eq(campaignTargets.campaignId, created.id));
  assert.equal(target.status, 'CANCELLED');
  assert.match(target.errorMessage ?? '', /no longer a member/);
});

test('an empty live group list does not cancel targets', async () => {
  await insertGroup('kept-group@g.us', 'Kept group');
  const captured = await service.captureManualSource({ text: 'Kept status', label: 'Kept status' });
  const created = await service.create({
    name: 'Kept status', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['kept-group@g.us'], deliveryMode: 'GROUP_STATUS', schedule: { type: 'ONCE' },
  } as never);
  const reconcile = (service as unknown as {
    reconcileAllGroupTargets: (id: string, live: string[]) => Promise<void>;
  }).reconcileAllGroupTargets.bind(service);
  await reconcile(created.id, []);
  const [target] = await db.select().from(campaignTargets).where(eq(campaignTargets.campaignId, created.id));
  assert.equal(target.status, 'QUEUED');
});

test('a status campaign accepts a video after the live spike proves it', async () => {
  await insertGroup('video-status@g.us', 'Video status');
  const captured = await service.captureManualSource({
    text: 'Video status',
    label: 'Video status',
    files: [{ kind: 'video', dataUrl: TINY_VIDEO, name: 'tiny.mp4' }],
  } as never);
  const plan = await service.plan({
    name: 'Video status', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['video-status@g.us'], deliveryMode: 'GROUP_STATUS',
  } as never);
  assert.equal(plan.deliveryMode, 'GROUP_STATUS');
});

test('a status campaign sends a normal message to a Community-linked group', async () => {
  await insertGroup('community-status@g.us', 'Community status', { communityParentJid: 'parent@g.us' });
  await insertGroup('normal-status@g.us', 'Normal status');
  const captured = await service.captureManualSource({ text: 'Fallback status', label: 'Fallback status' });
  const created = await service.create({
    name: 'Fallback status', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['community-status@g.us', 'normal-status@g.us'],
    deliveryMode: 'GROUP_STATUS', schedule: { type: 'ONCE' },
  } as never);
  statusCalls.length = 0;
  sentCalls.length = 0;
  await service.start(created.id);
  await waitForTargetsSent(created.id, 10_000, 2);

  assert.deepEqual(statusCalls.map((call) => call.jid), ['normal-status@g.us']);
  assert.deepEqual(sentCalls.map((call) => call.jid), ['community-status@g.us']);
  assert.deepEqual(sentCalls[0].content, { text: 'Fallback status' });

  const rows = await db.select({ jid: groups.whatsappGroupJid, lastStatusSentAt: groups.lastStatusSentAt, lastCampaignSentAt: groups.lastCampaignSentAt })
    .from(groups).where(inArray(groups.whatsappGroupJid, ['community-status@g.us', 'normal-status@g.us']));
  const community = rows.find((row) => row.jid === 'community-status@g.us')!;
  const normal = rows.find((row) => row.jid === 'normal-status@g.us')!;
  assert.ok(community.lastStatusSentAt);
  assert.ok(community.lastCampaignSentAt);
  assert.ok(normal.lastStatusSentAt);
  assert.equal(normal.lastCampaignSentAt, null);
});

test('a Community fallback respects the message cooldown', async () => {
  await insertGroup('community-cool@g.us', 'Community cool', {
    communityParentJid: 'parent@g.us',
    lastCampaignSentAt: new Date(Date.now() - 3_600_000).toISOString(),
  });
  const captured = await service.captureManualSource({ text: 'Community cool', label: 'Community cool' });
  const created = await service.create({
    name: 'Community cool', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['community-cool@g.us'], deliveryMode: 'GROUP_STATUS', schedule: { type: 'ONCE' },
  } as never);
  statusCalls.length = 0;
  sentCalls.length = 0;
  await service.start(created.id);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const [target] = await db.select().from(campaignTargets).where(eq(campaignTargets.campaignId, created.id));
  assert.equal(target.status, 'WAITING');
  const delay = Date.parse(target.scheduledAt!) - Date.now();
  assert.ok(delay >= 47 * 3_600_000 && delay <= 97 * 3_600_000);
  assert.equal(sentCalls.length, 0);
  await service.stop(created.id);
});

test('reconciliation cancels a failed target whose group is no longer live', async () => {
  await insertGroup('failed-left@g.us', 'Failed left');
  const captured = await service.captureManualSource({ text: 'Failed left', label: 'Failed left' });
  const created = await service.create({
    name: 'Failed left', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['failed-left@g.us'], deliveryMode: 'GROUP_STATUS', schedule: { type: 'ONCE' },
  } as never);
  await db.update(campaignTargets).set({ status: 'FAILED', errorMessage: 'delivery failed' })
    .where(eq(campaignTargets.campaignId, created.id));
  const reconcile = (service as unknown as {
    reconcileAllGroupTargets: (id: string, live: string[]) => Promise<void>;
  }).reconcileAllGroupTargets.bind(service);
  await reconcile(created.id, ['some-other-group@g.us']);
  const [target] = await db.select().from(campaignTargets).where(eq(campaignTargets.campaignId, created.id));
  assert.equal(target.status, 'CANCELLED');
});

test('a recurring pass does not resurrect a cancelled target', async () => {
  await insertGroup('rollover-a@g.us', 'Rollover A');
  await insertGroup('rollover-b@g.us', 'Rollover B');
  const captured = await service.captureManualSource({ text: 'Rollover status', label: 'Rollover status' });
  const created = await service.create({
    name: 'Rollover status', sourceMessageIds: [captured.sources[0].id],
    groupJids: ['rollover-a@g.us', 'rollover-b@g.us'],
    deliveryMode: 'GROUP_STATUS', schedule: { type: 'DAILY', time: '17:00' },
  } as never);
  try {
    await service.start(created.id);
    await db.update(campaignTargets).set({ status: 'CANCELLED', errorMessage: 'The account is no longer a member of this group.' })
      .where(and(eq(campaignTargets.campaignId, created.id), eq(campaignTargets.groupJid, 'rollover-a@g.us')));
    await db.update(campaignTargets).set({ status: 'SENT', sentAt: new Date().toISOString() })
      .where(and(eq(campaignTargets.campaignId, created.id), eq(campaignTargets.groupJid, 'rollover-b@g.us')));
    // Clear nextRunAt and wake the worker so it performs the recurring rollover now.
    await service.runNow(created.id);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const rows = await db.select({ jid: campaignTargets.groupJid, status: campaignTargets.status })
      .from(campaignTargets).where(eq(campaignTargets.campaignId, created.id));
    const byJid = new Map(rows.map((row) => [row.jid, row.status]));
    assert.equal(byJid.get('rollover-a@g.us'), 'CANCELLED');
    assert.equal(byJid.get('rollover-b@g.us'), 'QUEUED');
  } finally {
    await service.stop(created.id).catch(() => undefined);
  }
});

test('the hourly goal caps an hour, releases the unsent target, and resumes at the next hour', async () => {
  // The goal is one send per (simulated) hour; the reset is 600ms so the test
  // can see the next hour arrive. A spent goal must release the target back to
  // QUEUED rather than leave it claimed in SENDING or fail it.
  const hourlyAccountId = `hourly-${randomUUID()}`;
  const timestamp = new Date().toISOString();
  await db.insert(whatsappAccounts).values({ id: hourlyAccountId, name: `Hourly ${hourlyAccountId}`, phone: null, createdAt: timestamp, updatedAt: timestamp });
  const jids = [`hourly-a-${randomUUID()}@g.us`, `hourly-b-${randomUUID()}@g.us`];
  for (const jid of jids) await insertGroup(jid, `Hourly ${jid}`, undefined, hourlyAccountId);
  // The goal is one send per simulated hour: shifting hourStartIso is what turns
  // the hour over, so the test never touches the real clock.
  let hourStart = new Date().toISOString();
  const hourlyService = new CampaignService(whatsappStub, loggerStub, hourlyAccountId, {
    minSendGapSeconds: 0,
    failureGapSeconds: () => 0,
    warmupSeconds: () => 0,
    reconnectSettleMs: () => 0,
    dailyBudgetResetMs: () => 60_000,
    sendWindowDelayMs: () => 0,
    hourlyPlan: { target: () => 1, spacingMs: () => 0, resetMs: () => 600, startIso: () => hourStart },
  });
  const captured = await hourlyService.captureManualSource({ text: 'Hourly probe', label: 'Hourly probe' });
  const campaign = await hourlyService.create({
    name: 'Hourly goal', sourceMessageIds: [captured.sources[0].id],
    groupJids: jids, schedule: { type: 'ONCE' }, shuffleOrder: false,
  } as never);
  sentCalls.length = 0;
  sendTimes.length = 0;

  await hourlyService.start(campaign.id);
  const deadline = Date.now() + 1_500;
  for (;;) {
    const rows = await db.select({ status: campaignTargets.status }).from(campaignTargets)
      .where(eq(campaignTargets.campaignId, campaign.id));
    if (rows.filter((row) => row.status === 'SENT').length === 1 && rows.some((row) => row.status === 'QUEUED')) break;
    if (Date.now() >= deadline) assert.fail(`the second target was never released: ${JSON.stringify(rows)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(sentCalls.length, 1, 'only the hour goal may send');
  assert.equal((await db.select({ action: actionLog.action }).from(actionLog)
    .where(eq(actionLog.accountId, hourlyAccountId))).length, 1, 'one send row for one send');

  // The next hour starts empty, so the campaign may send again.
  hourStart = new Date(Date.now() + 1).toISOString();
  await waitForTargetsSent(campaign.id, 5_000, 2);
  assert.equal(sentCalls.length, 2, 'the next hour resumes the campaign');
  assert.ok(sendTimes[1] - sendTimes[0] >= 500, `the second send waited for the hour to turn (${sendTimes[1] - sendTimes[0]}ms)`);
});

test('status posts and group messages share one hourly goal', async () => {
  // Two campaigns of different kinds on one account: the hour's goal is
  // account-wide, so a status and a message cannot each spend it.
  const sharedAccountId = `shared-${randomUUID()}`;
  const timestamp = new Date().toISOString();
  await db.insert(whatsappAccounts).values({ id: sharedAccountId, name: `Shared ${sharedAccountId}`, phone: null, createdAt: timestamp, updatedAt: timestamp });
  const messageJid = `shared-message-${randomUUID()}@g.us`;
  const statusJid = `shared-status-${randomUUID()}@g.us`;
  await insertGroup(messageJid, 'Shared message', undefined, sharedAccountId);
  await insertGroup(statusJid, 'Shared status', undefined, sharedAccountId);
  const sharedHourStart = new Date().toISOString();
  const sharedService = new CampaignService(whatsappStub, loggerStub, sharedAccountId, {
    minSendGapSeconds: 0,
    failureGapSeconds: () => 0,
    warmupSeconds: () => 0,
    reconnectSettleMs: () => 0,
    dailyBudgetResetMs: () => 60_000,
    sendWindowDelayMs: () => 0,
    hourlyPlan: { target: () => 1, spacingMs: () => 0, resetMs: () => 3_600_000, startIso: () => sharedHourStart },
  });
  const messageSource = await sharedService.captureManualSource({ text: 'Shared budget message', label: 'Shared budget message' });
  const messageCampaign = await sharedService.create({
    name: 'Shared budget message', sourceMessageIds: [messageSource.sources[0].id],
    groupJids: [messageJid], schedule: { type: 'ONCE' },
  } as never);
  const statusSource = await sharedService.captureManualSource({ text: 'Shared budget status', label: 'Shared budget status' });
  const statusCampaign = await sharedService.create({
    name: 'Shared budget status', sourceMessageIds: [statusSource.sources[0].id],
    groupJids: [statusJid], deliveryMode: 'GROUP_STATUS', schedule: { type: 'ONCE' },
  } as never);
  sentCalls.length = 0;
  statusCalls.length = 0;

  await sharedService.start(messageCampaign.id);
  await sharedService.start(statusCampaign.id);
  await new Promise((resolve) => setTimeout(resolve, 1_000));

  assert.equal(sentCalls.length + statusCalls.length, 1, `the account sent ${sentCalls.length} message(s) and ${statusCalls.length} status(es) against a goal of 1`);
  const rows = await db.select({ campaignId: campaignTargets.campaignId, status: campaignTargets.status }).from(campaignTargets)
    .where(inArray(campaignTargets.campaignId, [messageCampaign.id, statusCampaign.id]));
  assert.equal(rows.filter((row) => row.status === 'SENT').length, 1);
  assert.equal(rows.filter((row) => row.status === 'QUEUED').length, 1, `the other campaign waits instead of failing: ${JSON.stringify(rows)}`);
  assert.equal(rows.filter((row) => row.status === 'FAILED').length, 0, JSON.stringify(rows));
  await sharedService.stop(messageCampaign.id).catch(() => undefined);
  await sharedService.stop(statusCampaign.id).catch(() => undefined);
});
