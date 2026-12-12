process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = `/tmp/wa-onboarding-service-${process.pid}.db`;

const { bootstrapDatabase } = await import('../db/bootstrap.js');
const { db } = await import('../db/client.js');
const { OnboardingService } = await import('./service.js');

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import test, { after, before } from 'node:test';
import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { discoveredLinks, groupInviteLinks, groups, joinQueue, onboardingDaily, whatsappAccounts } from '../db/schema.js';
import type { JoinQueueService } from '../joins/service.js';
import { dailyJoinGoal, eastAfricaDay, policyFor, type JoinPolicy, type OnboardingStage } from './policy.js';
import type { WhatsAppManager } from '../whatsapp/manager.js';

const timestamp = '2026-06-15T06:00:00.000Z'; // 09:00 EAT
const fixedNow = new Date(timestamp);
const noop = () => {};
const loggerStub = { info: noop, error: noop, warn: noop, debug: noop, fatal: noop, trace: noop, silent: noop, child: noop } as unknown as FastifyBaseLogger;

type SeededLink = { inviteUrl: string; inviteCode: string; groupJid: string | null; source: string };

function whatsappStub(state: 'CONNECTED' | 'DISCONNECTED' = 'CONNECTED', error: string | null = null): WhatsAppManager {
  return {
    getStatus: () => ({ state, phone: null, lastConnectedAt: null, qrDataUrl: null, error }),
    getGroupInviteLink: async (jid: string) => `https://chat.whatsapp.com/MAIN-${jid.split('@')[0]}`,
    getInviteInfo: async (code: string) => ({ groupJid: `${code}-target@g.us`, groupName: code }),
  } as unknown as WhatsAppManager;
}

function joinsStub(pendingOnboarding: boolean | number = false): {
  seeded: SeededLink[][];
  processed: Array<{ policy: JoinPolicy; blocks: unknown }>;
  pruned: number[];
  service: JoinQueueService;
} {
  const pending = typeof pendingOnboarding === 'number' ? pendingOnboarding : pendingOnboarding ? 1 : 0;
  const seeded: SeededLink[][] = [];
  const processed: Array<{ policy: JoinPolicy; blocks: unknown }> = [];
  const pruned: number[] = [];
  const service = {
    enqueueOnboarding: async (links: SeededLink[]) => { seeded.push(links); return links.length; },
    processNextDue: async (policy: JoinPolicy, blocks: unknown) => { processed.push({ policy, blocks }); },
    hasPendingOnboarding: async () => pending > 0,
    pendingOnboardingCount: async () => pending,
    pruneOnboarding: async (keep: number) => { pruned.push(keep); return 0; },
    list: async () => ({ estimatedNextJoinAt: null }),
    stop: () => {},
  } as unknown as JoinQueueService;
  return { seeded, processed, pruned, service };
}

function onboarding(whatsapp: WhatsAppManager, joins: JoinQueueService): InstanceType<typeof OnboardingService> {
  return new OnboardingService('fresh', whatsapp, joins, loggerStub, {
    reference: { accountId: 'main', fetchLink: (jid) => whatsapp.getGroupInviteLink!(jid) },
    now: () => fixedNow,
    rng: () => 0.5,
  });
}

async function addGroup(accountId: string, jid: string, isAdmin = false): Promise<void> {
  await db.insert(groups).values({
    id: randomUUID(), accountId, whatsappGroupJid: jid, name: jid, description: null,
    isTarget: false, isScannerEnabled: true, isExcluded: false, isAdmin,
    lastCampaignSentAt: null, lastStatusSentAt: null, communityParentJid: null,
    lastSyncedAt: null, joinedAt: null, createdAt: timestamp, updatedAt: timestamp,
  });
}

async function addQueuedLink(accountId: string, inviteUrl: string, inviteCode: string): Promise<void> {
  await db.insert(joinQueue).values({
    id: randomUUID(), accountId, inviteUrl, inviteCode, status: 'QUEUED', source: 'ONBOARDING',
    groupJid: null, errorMessage: null, position: 0, createdAt: timestamp, joinedAt: null, failedAt: null,
  });
}

async function addDiscovered(accountId: string, inviteUrl: string, inviteCode: string): Promise<void> {
  await db.insert(discoveredLinks).values({
    id: randomUUID(), accountId, inviteUrl, inviteCode, sourceGroupJid: 'source@g.us',
    sourceGroupName: 'Source', firstSeenAt: timestamp, lastSeenAt: timestamp, status: 'NEW',
  });
}

before(async () => {
  await bootstrapDatabase();
  await db.insert(whatsappAccounts).values({
    id: 'fresh', name: 'Fresh', phone: null,
    onboardingState: 'FRESH', onboardingStartedAt: timestamp, onboardingStageChangedAt: timestamp,
    referenceAccountId: 'main', createdAt: timestamp, updatedAt: timestamp,
  });
  await addGroup('main', '1201@g.us', true);
  await addGroup('main', '1202@g.us', false);
  await addGroup('fresh', '1202@g.us');
  await db.insert(groupInviteLinks).values({ groupJid: '1201@g.us', inviteUrl: 'https://chat.whatsapp.com/ADMIN1', fetchedAt: timestamp, fetchedByAccountId: 'main' });
  await addDiscovered('main', 'https://chat.whatsapp.com/DISC1', 'DISC1');
});

after(() => {
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${process.env.DATABASE_PATH}${suffix}`, { force: true });
});

test('a connected fresh account seeds the pool and processes under its stage policy', async () => {
  const whatsapp = whatsappStub('CONNECTED');
  const { seeded, processed, service: joins } = joinsStub();
  const service = onboarding(whatsapp, joins);

  await service.sweep();

  const [daily] = await db.select().from(onboardingDaily).where(eq(onboardingDaily.accountId, 'fresh'));
  // The day's goal is the policy's 10-20 draw for this account and East Africa
  // day, so it is stable rather than a fresh random number per read.
  assert.equal(daily.dailyTarget, dailyJoinGoal(policyFor('FRESH', false), 'fresh', '2026-06-15'));
  assert.ok(daily.dailyTarget >= 10 && daily.dailyTarget <= 20, `a fresh account draws 10-20, got ${daily.dailyTarget}`);
  assert.equal(seeded.length, 1);
  assert.deepEqual(seeded[0].map((link) => link.inviteUrl).sort(), [
    'https://chat.whatsapp.com/ADMIN1',
    'https://chat.whatsapp.com/DISC1',
  ]);
  assert.equal(processed.length, 1);
  assert.equal(processed[0].policy.dailyCap, 20, 'the queue policy is capped at twenty, with the day goal below it');
});

test('a paused account does not seed or process', async () => {
  await db.update(whatsappAccounts).set({ onboardingPausedReason: 'pilot pause' }).where(eq(whatsappAccounts.id, 'fresh'));
  const { seeded, processed, service: joins } = joinsStub();
  await onboarding(whatsappStub('CONNECTED'), joins).sweep();
  assert.equal(seeded.length, 0);
  assert.equal(processed.length, 0);
  await db.update(whatsappAccounts).set({ onboardingPausedReason: null }).where(eq(whatsappAccounts.id, 'fresh'));
});

test('a refused/logged-out account pauses onboarding', async () => {
  const { seeded, processed, service: joins } = joinsStub();
  await onboarding(whatsappStub('DISCONNECTED', 'WhatsApp refused the connection (403)'), joins).sweep();
  const [account] = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.id, 'fresh'));
  assert.match(account.onboardingPausedReason ?? '', /refused|paused|403/i);
  assert.equal(seeded.length, 0);
  assert.equal(processed.length, 0);
  await db.update(whatsappAccounts).set({ onboardingPausedReason: null }).where(eq(whatsappAccounts.id, 'fresh'));
});

test('stages advance after clean days and parity ends catch-up', async () => {
  const { service: joins } = joinsStub();
  const service = onboarding(whatsappStub('CONNECTED'), joins);

  await db.update(whatsappAccounts).set({
    onboardingState: 'FRESH',
    onboardingStartedAt: new Date(fixedNow.getTime() - 3 * 86_400_000).toISOString(),
    onboardingStageChangedAt: new Date(fixedNow.getTime() - 3 * 86_400_000).toISOString(),
    onboardingPausedReason: null,
  }).where(eq(whatsappAccounts.id, 'fresh'));
  await service.sweep();
  const [ramp] = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.id, 'fresh'));
  assert.equal(ramp.onboardingState, 'RAMP');

  await db.update(whatsappAccounts).set({
    onboardingStageChangedAt: new Date(fixedNow.getTime() - 7 * 86_400_000).toISOString(),
  }).where(eq(whatsappAccounts.id, 'fresh'));
  await service.sweep();
  const [catchUp] = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.id, 'fresh'));
  assert.equal(catchUp.onboardingState, 'CATCH_UP');

  await addGroup('fresh', '1201@g.us');
  await service.sweep();
  const [steady] = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.id, 'fresh'));
  assert.equal(steady.onboardingState, 'STEADY');
});

test('an account with every link already queued still drives the queue', async () => {
  await db.insert(whatsappAccounts).values({
    id: 'queued', name: 'Queued', phone: null,
    onboardingState: 'FRESH', onboardingStartedAt: timestamp, onboardingStageChangedAt: timestamp,
    referenceAccountId: 'main', createdAt: timestamp, updatedAt: timestamp,
  }).onConflictDoNothing();
  await addQueuedLink('queued', 'https://chat.whatsapp.com/ADMIN1', 'ADMIN1');
  await addQueuedLink('queued', 'https://chat.whatsapp.com/DISC1', 'DISC1');
  const { seeded, processed, service: joins } = joinsStub(true);
  const whatsapp = whatsappStub('CONNECTED');
  const service = new OnboardingService('queued', whatsapp, joins, loggerStub, {
    reference: { accountId: 'main', fetchLink: (jid) => whatsapp.getGroupInviteLink!(jid) },
    now: () => fixedNow,
    rng: () => 0.5,
  });
  await service.sweep();
  // The pool is empty because both links are already queued; the queue must
  // still be processed or the account stalls after one join.
  assert.equal(seeded.length, 0);
  assert.equal(processed.length, 1);
});

test('catch-up continues while onboarding joins are queued', async () => {
  await db.insert(whatsappAccounts).values({
    id: 'catchup-queued', name: 'Catch-up queued', phone: null,
    onboardingState: 'CATCH_UP', onboardingStartedAt: timestamp, onboardingStageChangedAt: timestamp,
    referenceAccountId: 'main', createdAt: timestamp, updatedAt: timestamp,
  }).onConflictDoNothing();
  await addQueuedLink('catchup-queued', 'https://chat.whatsapp.com/ADMIN1', 'ADMIN1');
  await addQueuedLink('catchup-queued', 'https://chat.whatsapp.com/DISC1', 'DISC1');
  const { processed, service: joins } = joinsStub(true);
  const service = new OnboardingService('catchup-queued', whatsappStub('CONNECTED'), joins, loggerStub, {
    reference: { accountId: 'main', fetchLink: (jid) => whatsappStub().getGroupInviteLink!(jid) },
    now: () => fixedNow,
    rng: () => 0.5,
  });
  await service.sweep();
  const [row] = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.id, 'catchup-queued'));
  assert.equal(row.onboardingState, 'CATCH_UP', 'queued links are not finished catch-up');
  assert.equal(processed.length, 1);
});

test('a stored daily goal from an older policy follows the current policy the same day', async () => {
  await db.delete(onboardingDaily);
  await db.insert(onboardingDaily).values({
    id: randomUUID(), accountId: 'fresh', day: '2026-06-15', dailyTarget: 5,
    quietBlocks: JSON.stringify([{ startMinute: 600, endMinute: 700 }]), joinedCount: 0, createdAt: timestamp,
  });

  const { service: joins } = joinsStub();
  const snapshot = await onboarding(whatsappStub('CONNECTED'), joins).snapshot();
  const expected = dailyJoinGoal(policyFor(snapshot.stage, false), 'fresh', '2026-06-15');
  assert.equal(snapshot.dailyTarget, expected, 'the day goal is recomputed from the policy, not read from the old row');
  assert.ok(expected >= 10, `the new policy never drops below ten a day, got ${expected}`);
  assert.equal(snapshot.quietBlocks.length, 1, 'the day keeps the quiet blocks it already drew');

  const [row] = await db.select().from(onboardingDaily).where(eq(onboardingDaily.accountId, 'fresh'));
  assert.equal(row.dailyTarget, expected, 'the stored row is corrected so the dashboard agrees with the gate');
});

test('the snapshot reports stage, coverage and the daily cap', async () => {
  const { service: joins } = joinsStub();
  const snapshot = await onboarding(whatsappStub('CONNECTED'), joins).snapshot();
  assert.equal(snapshot.stage, 'STEADY');
  assert.equal(snapshot.referenceGroups, 2);
  assert.equal(snapshot.covered, 2);
  assert.deepEqual(snapshot.uncovered, []);
  assert.equal(snapshot.dailyTarget, dailyJoinGoal(policyFor('FRESH', false), 'fresh', '2026-06-15'), 'the snapshot shows the day goal');
});

test('seeding stays inside the day goal, trims a backlog and prefers the target link', async () => {
  await db.insert(whatsappAccounts).values({
    id: 'seeder', name: 'Seeder', phone: null,
    onboardingState: 'STEADY', onboardingStartedAt: timestamp, onboardingStageChangedAt: timestamp,
    referenceAccountId: 'main', createdAt: timestamp, updatedAt: timestamp,
  }).onConflictDoNothing();
  await addGroup('main', '1500@g.us', true);
  await db.insert(groupInviteLinks).values({
    groupJid: '1500@g.us', inviteUrl: 'https://chat.whatsapp.com/ADMIN1500', fetchedAt: timestamp, fetchedByAccountId: 'main',
  }).onConflictDoUpdate({
    target: groupInviteLinks.groupJid,
    set: { inviteUrl: 'https://chat.whatsapp.com/ADMIN1500', fetchedAt: timestamp, fetchedByAccountId: 'main' },
  });
  for (let index = 0; index < 30; index += 1) {
    await addDiscovered('main', `https://chat.whatsapp.com/SEED${index}`, `SEED${index}`);
  }
  const goal = dailyJoinGoal(policyFor('STEADY', false), 'seeder', eastAfricaDay(fixedNow));
  const { seeded, pruned, processed, service: joins } = joinsStub(500);
  const whatsapp = whatsappStub('CONNECTED');
  const service = new OnboardingService('seeder', whatsapp, joins, loggerStub, {
    reference: { accountId: 'main', fetchLink: (jid) => whatsapp.getGroupInviteLink!(jid) },
    now: () => fixedNow,
    rng: () => 0.5,
  });

  await service.sweep();

  assert.deepEqual(pruned, [0], 'a backlog larger than the day goal is rebuilt from the current pool');
  assert.equal(seeded.length, 1);
  assert.equal(seeded[0].length, goal, 'only the joins still needed today are queued, not another ten every minute');
  assert.equal(seeded[0][0].source, 'ADMIN', 'the known target group is chosen before unrelated discovered links');
  assert.equal(processed.length, 1);
});

test('a queue that already covers the day goal is not seeded again', async () => {
  const goal = dailyJoinGoal(policyFor('STEADY', false), 'seeder', eastAfricaDay(fixedNow));
  const { seeded, pruned, processed, service: joins } = joinsStub(goal);
  const whatsapp = whatsappStub('CONNECTED');
  const service = new OnboardingService('seeder', whatsapp, joins, loggerStub, {
    reference: { accountId: 'main', fetchLink: (jid) => whatsapp.getGroupInviteLink!(jid) },
    now: () => fixedNow,
    rng: () => 0.5,
  });

  await service.sweep();

  assert.equal(seeded.length, 0, 'the queued joins already cover the rest of the day');
  assert.deepEqual(pruned, []);
  assert.equal(processed.length, 1);
});
