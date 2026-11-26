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
import { discoveredLinks, groupInviteLinks, groups, onboardingDaily, whatsappAccounts } from '../db/schema.js';
import type { JoinQueueService } from '../joins/service.js';
import type { JoinPolicy } from './policy.js';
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
  } as unknown as WhatsAppManager;
}

function joinsStub(): { seeded: SeededLink[][]; processed: Array<{ policy: JoinPolicy; blocks: unknown }>; service: JoinQueueService } {
  const seeded: SeededLink[][] = [];
  const processed: Array<{ policy: JoinPolicy; blocks: unknown }> = [];
  const service = {
    enqueueOnboarding: async (links: SeededLink[]) => { seeded.push(links); return links.length; },
    processNextDue: async (policy: JoinPolicy, blocks: unknown) => { processed.push({ policy, blocks }); },
    list: async () => ({ estimatedNextJoinAt: null }),
    stop: () => {},
  } as unknown as JoinQueueService;
  return { seeded, processed, service };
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
  assert.equal(daily.dailyTarget, 5);
  assert.equal(seeded.length, 1);
  assert.deepEqual(seeded[0].map((link) => link.inviteUrl).sort(), [
    'https://chat.whatsapp.com/ADMIN1',
    'https://chat.whatsapp.com/DISC1',
  ]);
  assert.equal(processed.length, 1);
  assert.equal(processed[0].policy.dailyCap, 5);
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

test('the snapshot reports stage, coverage and the daily cap', async () => {
  const { service: joins } = joinsStub();
  const snapshot = await onboarding(whatsappStub('CONNECTED'), joins).snapshot();
  assert.equal(snapshot.stage, 'STEADY');
  assert.equal(snapshot.referenceGroups, 2);
  assert.equal(snapshot.covered, 2);
  assert.deepEqual(snapshot.uncovered, []);
  assert.equal(snapshot.dailyTarget, 5);
});
