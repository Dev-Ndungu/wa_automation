process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = `/tmp/wa-manager-joins-${process.pid}.db`;

const { bootstrapDatabase } = await import('../db/bootstrap.js');
const { db } = await import('../db/client.js');
const { WhatsAppManager } = await import('./manager.js');

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test, { after, before, mock } from 'node:test';
import type { FastifyBaseLogger } from 'fastify';
import type { JoinPolicy } from '../onboarding/policy.js';
import { whatsappAccounts } from '../db/schema.js';

const noop = () => {};
const loggerStub = { info: noop, error: noop, warn: noop, debug: noop, fatal: noop, trace: noop, silent: noop, child: noop } as unknown as FastifyBaseLogger;

before(async () => { await bootstrapDatabase(); });
after(() => {
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${process.env.DATABASE_PATH}${suffix}`, { force: true });
});

test('the manager waits out a quiet block before using the invite', async () => {
  const timestamp = new Date().toISOString();
  await db.insert(whatsappAccounts).values({ id: 'quiet-account', name: 'Quiet account', phone: null, createdAt: timestamp, updatedAt: timestamp }).onConflictDoNothing();
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-06-15T09:00:00+03:00') });
  try {
    const manager = new WhatsAppManager(loggerStub, {} as never, '/tmp/wa-manager-quiet-auth', 'quiet-account');
    let joins = 0;
    const fakeSocket = {
      user: { id: '254700000000:18@s.whatsapp.net' },
      groupAcceptInvite: async (code: string) => { joins += 1; return `120363${code}@g.us`; },
      groupFetchAllParticipating: async () => ({}),
    };
    (manager as unknown as { socket: unknown }).socket = fakeSocket;
    (manager as unknown as { status: unknown }).status = { state: 'CONNECTED', phone: null, lastConnectedAt: null, qrDataUrl: null, error: null };
    const policy: JoinPolicy = {
      dailyCap: 5,
      burst: { limit: 5, windowMinutes: 60 },
      gapSeconds: { min: 0, max: 0 },
      quietBlocks: { count: [0, 0], minutes: [0, 0] },
    };
    const pending = manager.joinGroup('quiet1', policy, [{ startMinute: 540, endMinute: 541 }]);
    await Promise.resolve();
    assert.equal(joins, 0, 'no invite is used inside the quiet block');
    mock.timers.tick(60_000);
    await pending;
    assert.equal(joins, 1);
  } finally {
    mock.timers.reset();
  }
});

test('the manager enforces an explicit join policy', async () => {
  const timestamp = new Date().toISOString();
  await db.insert(whatsappAccounts).values({ id: 'policy-account', name: 'Policy account', phone: null, createdAt: timestamp, updatedAt: timestamp }).onConflictDoNothing();
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-06-15T09:00:00+03:00') });
  try {
    const manager = new WhatsAppManager(loggerStub, {} as never, '/tmp/wa-manager-joins-auth', 'policy-account');
    const fakeSocket = {
      user: { id: '254700000000:18@s.whatsapp.net' },
      groupAcceptInvite: async (code: string) => `120363${code}@g.us`,
      groupFetchAllParticipating: async () => ({}),
    };
    (manager as unknown as { socket: unknown }).socket = fakeSocket;
    (manager as unknown as { status: unknown }).status = { state: 'CONNECTED', phone: null, lastConnectedAt: null, qrDataUrl: null, error: null };
    const policy: JoinPolicy = {
      dailyCap: 2,
      burst: { limit: 2, windowMinutes: 60 },
      gapSeconds: { min: 0, max: 0 },
      quietBlocks: { count: [0, 0], minutes: [0, 0] },
    };
    await manager.joinGroup('111', policy);
    await manager.joinGroup('222', policy);
    await assert.rejects(() => manager.joinGroup('333', policy), /Join limit reached|Daily join limit reached/);
  } finally {
    mock.timers.reset();
  }
});
