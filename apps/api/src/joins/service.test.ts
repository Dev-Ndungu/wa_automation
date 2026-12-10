// Integration tests for JoinQueueService's enqueue/list/cancel/clear and the
// single-item join processor. Env vars must be set BEFORE anything that
// transitively loads config.js (db/client, db/bootstrap), so the libsql
// database lands in a unique temp file. The WhatsApp manager is stubbed —
// nothing is ever sent to a real WhatsApp account.

process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = `/tmp/wa-joins-test-${process.pid}.db`;

const { bootstrapDatabase } = await import('../db/bootstrap.js');
const { db } = await import('../db/client.js');
const { JoinQueueService, millisecondsUntilQuietBlockEnds } = await import('./service.js');
const { recordJoin } = await import('../safety/limits.js');

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test, { after, before, mock } from 'node:test';
import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { actionLog, groupInviteLinks, joinQueue, whatsappAccounts } from '../db/schema.js';
import type { WhatsAppManager } from '../whatsapp/manager.js';
import { dailyJoinGoal, policyFor, type JoinPolicy } from '../onboarding/policy.js';

const noop = () => {};
const loggerStub = { info: noop, error: noop, warn: noop, debug: noop, fatal: noop, trace: noop, silent: noop, child: noop } as unknown as FastifyBaseLogger;

type WhatsAppStub = WhatsAppManager & { joinGroup: (code: string) => Promise<string> };
function whatsappStub(state: 'CONNECTED' | 'DISCONNECTED' = 'CONNECTED', joinedCodes: string[] = []): WhatsAppStub {
  return {
    getStatus: () => ({ state, phone: null, lastConnectedAt: null, qrDataUrl: null, error: null }),
    getSocket: () => null,
    joinGroup: async (code: string) => {
      joinedCodes.push(code);
      return `${code}@g.us`;
    },
    subscribe: () => noop,
    subscribeGroupJoined: () => noop,
  } as unknown as WhatsAppStub;
}

before(async () => {
  await bootstrapDatabase();
});

after(() => {
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(`${process.env.DATABASE_PATH}${suffix}`, { force: true });
  }
});

async function clearTables(): Promise<void> {
  await db.delete(joinQueue);
}

// Joins are gated to 06:00-23:00 East Africa Time. Pin the clock inside that
// window so the suite behaves the same at any hour it is run.
async function duringJoinWindow(run: () => Promise<void>): Promise<void> {
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-06-15T09:00:00+03:00') });
  try {
    await run();
  } finally {
    mock.timers.reset();
  }
}

test('enqueue parses pasted text, normalises and dedupes links', async () => {
  await clearTables();
  const joinedCodes: string[] = [];
  const service = new JoinQueueService(whatsappStub('CONNECTED', joinedCodes), loggerStub);
  const result = await service.enqueue({ text: 'https://chat.whatsapp.com/AbcD_12345 and https://chat.whatsapp.com/AbcD_12345 and https://chat.whatsapp.com/Zyx987654 and https://evil.example/x' });
  assert.equal(result.added, 2);
  assert.equal(result.skipped, 0);
  assert.equal(result.queued, 2);
  const { items } = await service.list();
  assert.equal(items.length, 2);
  assert.deepEqual(items.map((item) => item.inviteCode).sort(), ['AbcD_12345', 'Zyx987654']);
});

test('enqueue skips links that are already queued', async () => {
  await clearTables();
  const service = new JoinQueueService(whatsappStub('CONNECTED'), loggerStub);
  const first = await service.enqueue({ links: ['https://chat.whatsapp.com/AbcD_12345'] });
  assert.equal(first.added, 1);
  const second = await service.enqueue({ links: ['https://chat.whatsapp.com/AbcD_12345'] });
  assert.equal(second.added, 0);
  assert.equal(second.skipped, 1);
});

test('processNextDue joins one due item and marks it JOINED', async () => {
  await duringJoinWindow(async () => {
    await clearTables();
    const joinedCodes: string[] = [];
    const service = new JoinQueueService(whatsappStub('CONNECTED', joinedCodes), loggerStub);
    await service.enqueue({ links: ['https://chat.whatsapp.com/AbcD_12345'] });
    await service.processNextDue();
    assert.deepEqual(joinedCodes, ['AbcD_12345']);
    const rows = await db.select().from(joinQueue).where(eq(joinQueue.inviteCode, 'AbcD_12345'));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'JOINED');
    assert.equal(rows[0].groupJid, 'AbcD_12345@g.us');
    assert.ok(rows[0].joinedAt);
  });
});

test('a paused account never joins, even from a manual queue kick', async () => {
  await duringJoinWindow(async () => {
    await clearTables();
    await db.insert(whatsappAccounts).values({
      id: 'paused-joins', name: 'Paused joins', phone: null, onboardingPausedReason: 'operator pause',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }).onConflictDoNothing();
    const joinedCodes: string[] = [];
    const service = new JoinQueueService(whatsappStub('CONNECTED', joinedCodes), loggerStub, 'paused-joins');
    await service.enqueue({ links: ['https://chat.whatsapp.com/AbcD_12345'] });
    await service.processNextDue();
    assert.deepEqual(joinedCodes, []);
    const [row] = await db.select().from(joinQueue).where(eq(joinQueue.accountId, 'paused-joins'));
    assert.equal(row.status, 'QUEUED');

    // A stored empty reason still means paused.
    await db.update(whatsappAccounts).set({ onboardingPausedReason: '' }).where(eq(whatsappAccounts.id, 'paused-joins'));
    await service.processNextDue();
    assert.deepEqual(joinedCodes, []);
  });
});

test('overlapping kicks attempt a queued link once', async () => {
  await duringJoinWindow(async () => {
    await clearTables();
    await db.delete(actionLog);
    const joinedCodes: string[] = [];
    const service = new JoinQueueService(whatsappStub('CONNECTED', joinedCodes), loggerStub);
    await service.enqueue({ links: ['https://chat.whatsapp.com/CONC1'] });
    await Promise.all([service.processNextDue(), service.processNextDue()]);
    assert.deepEqual(joinedCodes, ['CONC1']);
  });
});

test('processNextDue does not start a join inside a quiet block', async () => {
  await duringJoinWindow(async () => {
    await clearTables();
    const joinedCodes: string[] = [];
    const service = new JoinQueueService(whatsappStub('CONNECTED', joinedCodes), loggerStub);
    await service.enqueue({ links: ['https://chat.whatsapp.com/Quiet1'] });
    const block = [{ startMinute: 540, endMinute: 541 }]; // 09:00-09:01 EAT
    assert.equal(millisecondsUntilQuietBlockEnds(block), 60_000);
    await service.processNextDue(undefined, block);
    assert.deepEqual(joinedCodes, []);
  });
});

test('processNextDue leaves items queued while the account is disconnected', async () => {
  await clearTables();
  const joinedCodes: string[] = [];
  const service = new JoinQueueService(whatsappStub('DISCONNECTED', joinedCodes), loggerStub);
  await service.enqueue({ links: ['https://chat.whatsapp.com/AbcD_12345'] });
  await service.processNextDue();
  assert.deepEqual(joinedCodes, []);
  const rows = await db.select().from(joinQueue).where(eq(joinQueue.inviteCode, 'AbcD_12345'));
  assert.equal(rows[0].status, 'QUEUED');
});

test('cancel and clear only affect queued rows', async () => {
  await clearTables();
  const service = new JoinQueueService(whatsappStub('CONNECTED'), loggerStub);
  await service.enqueue({ links: ['https://chat.whatsapp.com/AbcD_12345', 'https://chat.whatsapp.com/Zyx987654'] });
  const { items } = await service.list();
  const cancelled = await service.cancel(items[0].id);
  assert.equal(cancelled.status, 'CANCELLED');
  const removed = await service.clear();
  assert.equal(removed, 1);
});

test('enqueueOnboarding queues ONBOARDING rows without duplicating', async () => {
  await clearTables();
  const service = new JoinQueueService(whatsappStub('CONNECTED'), loggerStub);
  const added = await service.enqueueOnboarding([
    { inviteUrl: 'https://chat.whatsapp.com/ONB1', inviteCode: 'ONB1' },
    { inviteUrl: 'https://chat.whatsapp.com/ONB2', inviteCode: 'ONB2' },
  ]);
  assert.equal(added, 2);
  const rows = await db.select().from(joinQueue);
  assert.ok(rows.every((row) => row.source === 'ONBOARDING'));
  assert.equal(await service.enqueueOnboarding([{ inviteUrl: 'https://chat.whatsapp.com/ONB1', inviteCode: 'ONB1' }]), 0);
});

test('an expired invite clears its cached pool link', async () => {
  await duringJoinWindow(async () => {
    await clearTables();
    await db.delete(groupInviteLinks);
    const inviteUrl = 'https://chat.whatsapp.com/EXPIRED1';
    await db.insert(groupInviteLinks).values({
      groupJid: 'expired@g.us', inviteUrl, fetchedAt: new Date().toISOString(), fetchedByAccountId: 'main',
    });
    const stub = whatsappStub('CONNECTED');
    stub.joinGroup = async () => { throw new Error('item-not-found'); };
    const service = new JoinQueueService(stub, loggerStub);
    await service.enqueueOnboarding([{ inviteUrl, inviteCode: 'EXPIRED1' }]);
    await service.processNextDue();
    assert.equal((await db.select().from(groupInviteLinks).where(eq(groupInviteLinks.inviteUrl, inviteUrl))).length, 0);
    const [row] = await db.select().from(joinQueue).where(eq(joinQueue.inviteUrl, inviteUrl));
    assert.equal(row.status, 'FAILED');
  });
});

test('hasPendingOnboarding only sees queued auto-joins', async () => {
  await clearTables();
  const service = new JoinQueueService(whatsappStub('CONNECTED'), loggerStub);
  assert.equal(await service.hasPendingOnboarding(), false);
  await service.enqueue({ links: ['https://chat.whatsapp.com/MANUAL1'] });
  assert.equal(await service.hasPendingOnboarding(), false, 'manual queue items do not hold catch-up open');
  await service.enqueueOnboarding([{ inviteUrl: 'https://chat.whatsapp.com/ONB1', inviteCode: 'ONB1' }]);
  assert.equal(await service.hasPendingOnboarding(), true);
});

test('processNextDue uses the supplied policy daily cap', async () => {
  await duringJoinWindow(async () => {
    await clearTables();
    await db.delete(actionLog);
    const joinedCodes: string[] = [];
    const stub = whatsappStub('CONNECTED', joinedCodes);
    stub.joinGroup = async (code: string) => {
      joinedCodes.push(code);
      await recordJoin('main', code);
      return `${code}@g.us`;
    };
    const service = new JoinQueueService(stub, loggerStub);
    await service.enqueueOnboarding([
      { inviteUrl: 'https://chat.whatsapp.com/POL1', inviteCode: 'POL1' },
      { inviteUrl: 'https://chat.whatsapp.com/POL2', inviteCode: 'POL2' },
    ]);
    const policy: JoinPolicy = {
      dailyCap: 1,
      burst: { limit: 10, windowMinutes: 60 },
      gapSeconds: { min: 0, max: 0 },
      quietBlocks: { count: [0, 0], minutes: [0, 0] },
    };
    await service.processNextDue(policy);
    await service.processNextDue(policy);
    assert.equal(joinedCodes.length, 1);
  });
});

test('the day goal, not just the cap, stops joining once it is reached', async () => {
  await duringJoinWindow(async () => {
    await clearTables();
    await db.delete(actionLog);
    const joinedCodes: string[] = [];
    const stub = whatsappStub('CONNECTED', joinedCodes);
    stub.joinGroup = async (code: string) => {
      joinedCodes.push(code);
      await recordJoin('main', code);
      return `${code}@g.us`;
    };
    const service = new JoinQueueService(stub, loggerStub);
    // The real main-account goals, with pacing removed so the goal is the only
    // thing under test.
    const policy: JoinPolicy = { ...policyFor('STEADY', true), burst: { limit: 999, windowMinutes: 1 }, gapSeconds: { min: 0, max: 0 } };
    const goal = dailyJoinGoal(policy, 'main');
    assert.ok(goal >= 10 && goal <= 20, `today's goal is 10-20, got ${goal}`);

    for (let index = 0; index < goal - 1; index += 1) await recordJoin('main', `seed-${index}`);
    await service.enqueueOnboarding([{ inviteUrl: 'https://chat.whatsapp.com/GOAL1', inviteCode: 'GOAL1' }]);
    await service.processNextDue(policy);
    assert.equal(joinedCodes.length, 1, `the join that completes the ${goal}-join goal is still delivered`);

    await service.enqueueOnboarding([{ inviteUrl: 'https://chat.whatsapp.com/GOAL2', inviteCode: 'GOAL2' }]);
    await service.processNextDue(policy);
    assert.equal(joinedCodes.length, 1, 'no join after the day goal is reached');

    const listed = await service.list(policy);
    assert.equal(listed.dailyGoal, goal);
    assert.equal(listed.joinsToday, goal);
    assert.equal(listed.dailyLimitReached, true);
  });
});

test('pruneOnboarding trims queued auto-joins only', async () => {
  await clearTables();
  const service = new JoinQueueService(whatsappStub('CONNECTED'), loggerStub);
  await service.enqueue({ links: ['https://chat.whatsapp.com/MANUAL9'] });
  await service.enqueueOnboarding([
    { inviteUrl: 'https://chat.whatsapp.com/TRIM1', inviteCode: 'TRIM1' },
    { inviteUrl: 'https://chat.whatsapp.com/TRIM2', inviteCode: 'TRIM2' },
    { inviteUrl: 'https://chat.whatsapp.com/TRIM3', inviteCode: 'TRIM3' },
  ]);
  assert.equal(await service.pendingOnboardingCount(), 3);
  assert.equal(await service.pruneOnboarding(1), 2);
  assert.equal(await service.pendingOnboardingCount(), 1);
  const rows = await db.select().from(joinQueue);
  assert.equal(rows.filter((row) => row.source === 'MANUAL').length, 1, 'an operator submission is never trimmed');
  assert.deepEqual(rows.filter((row) => row.source === 'ONBOARDING').map((row) => row.inviteCode), ['TRIM1']);
});

test('a dead invite is not retried on the next tick', async () => {
  await duringJoinWindow(async () => {
    await clearTables();
    await db.delete(actionLog);
    const attempts: string[] = [];
    const stub = whatsappStub('CONNECTED');
    stub.joinGroup = async (code: string) => {
      attempts.push(code);
      throw new Error('item-not-found');
    };
    const service = new JoinQueueService(stub, loggerStub);
    await service.enqueueOnboarding([
      { inviteUrl: 'https://chat.whatsapp.com/DEAD1', inviteCode: 'DEAD1' },
      { inviteUrl: 'https://chat.whatsapp.com/DEAD2', inviteCode: 'DEAD2' },
    ]);
    await service.processNextDue();
    assert.deepEqual(attempts, ['DEAD1']);

    // The next minute tick must wait out the failed-attempt backoff instead of
    // accepting the next link right away.
    mock.timers.tick(60_000);
    await service.processNextDue();
    assert.deepEqual(attempts, ['DEAD1'], 'no second accept during the failure backoff');

    mock.timers.tick(5 * 60_000);
    await service.processNextDue();
    assert.deepEqual(attempts, ['DEAD1', 'DEAD2'], 'the queue resumes after the backoff');
  });
});
