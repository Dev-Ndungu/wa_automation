process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = `/tmp/wa-manager-sync-${process.pid}.db`;

const { bootstrapDatabase } = await import('../db/bootstrap.js');
const { db } = await import('../db/client.js');
const { WhatsAppManager } = await import('./manager.js');

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test, { after, before } from 'node:test';
import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { groups } from '../db/schema.js';

const noop = () => {};
const loggerStub = { info: noop, error: noop, warn: noop, debug: noop, fatal: noop, trace: noop, silent: noop, child: noop } as unknown as FastifyBaseLogger;

before(async () => { await bootstrapDatabase(); });
after(() => {
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${process.env.DATABASE_PATH}${suffix}`, { force: true });
});

test('a full group sync records whether the account is an admin', async () => {
  const manager = new WhatsAppManager(loggerStub, {} as never, '/tmp/wa-manager-sync-auth', 'main');
  const fakeSocket = {
    user: { id: '254700000000:18@s.whatsapp.net', lid: '111111111111:18@lid' },
    groupFetchAllParticipating: async () => ({
      '120363000000000000@g.us': {
        id: '120363000000000000@g.us',
        subject: 'Test',
        participants: [
          { id: '254700000000@s.whatsapp.net', admin: 'superadmin' },
          { id: '254711111111@s.whatsapp.net', admin: null },
        ],
      },
    }),
  };
  (manager as unknown as { socket: unknown }).socket = fakeSocket;
  (manager as unknown as { status: unknown }).status = { state: 'CONNECTED', phone: null, lastConnectedAt: null, qrDataUrl: null, error: null };

  await manager.participatingGroupJids();
  const [row] = await db.select({ isAdmin: groups.isAdmin }).from(groups).where(eq(groups.whatsappGroupJid, '120363000000000000@g.us'));
  assert.equal(row.isAdmin, true);
});
