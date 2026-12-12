process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = `/tmp/wa-group-activity-test-${process.pid}.db`;

const { bootstrapDatabase } = await import('../db/bootstrap.js');
const { lastGroupSend, recordGroupSend, reserveGroupSend } = await import('./group-activity.js');

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test, { after, before } from 'node:test';

before(async () => {
  await bootstrapDatabase();
});

after(() => {
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(`${process.env.DATABASE_PATH}${suffix}`, { force: true });
  }
});

test('group activity starts empty and records message and status stamps independently', async () => {
  assert.deepEqual(await lastGroupSend('activity@g.us'), { campaignAt: null, statusAt: null });

  await recordGroupSend('activity@g.us', 'MESSAGE', '2026-11-26T10:00:00.000Z');
  assert.deepEqual(await lastGroupSend('activity@g.us'), {
    campaignAt: '2026-11-26T10:00:00.000Z', statusAt: null,
  });

  await recordGroupSend('activity@g.us', 'STATUS', '2026-11-26T11:00:00.000Z');
  assert.deepEqual(await lastGroupSend('activity@g.us'), {
    campaignAt: '2026-11-26T10:00:00.000Z', statusAt: '2026-11-26T11:00:00.000Z',
  });

  await recordGroupSend('activity@g.us', 'MESSAGE', '2026-11-26T12:00:00.000Z');
  assert.deepEqual(await lastGroupSend('activity@g.us'), {
    campaignAt: '2026-11-26T12:00:00.000Z', statusAt: '2026-11-26T11:00:00.000Z',
  });
});

test('a send reservation is atomic within the cooldown and independent per kind', async () => {
  const statusCooldown = 48 * 3_600_000;
  assert.equal(await reserveGroupSend('reserve@g.us', 'STATUS', '2026-11-26T10:00:00.000Z', statusCooldown), true);
  assert.equal(await reserveGroupSend('reserve@g.us', 'STATUS', '2026-11-26T10:00:01.000Z', statusCooldown), false);
  assert.equal(await reserveGroupSend('reserve@g.us', 'STATUS', '2026-11-28T10:00:01.000Z', statusCooldown), true);
  assert.equal(await reserveGroupSend('reserve@g.us', 'MESSAGE', '2026-11-26T10:00:02.000Z', 18 * 3_600_000), true);
  const times = await lastGroupSend('reserve@g.us');
  assert.equal(times.statusAt, '2026-11-28T10:00:01.000Z');
  assert.equal(times.campaignAt, '2026-11-26T10:00:02.000Z');
});
