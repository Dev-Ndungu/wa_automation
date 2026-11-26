process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = `/tmp/wa-link-pool-${process.pid}.db`;

const { bootstrapDatabase } = await import('../db/bootstrap.js');
const { db } = await import('../db/client.js');
const { availableLinksFor, refreshAdminLinks } = await import('./link-pool.js');

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import test, { after, before } from 'node:test';
import { eq } from 'drizzle-orm';
import { discoveredLinks, groupInviteLinks, groups, joinQueue, whatsappAccounts } from '../db/schema.js';

const timestamp = new Date().toISOString();

async function addAccount(id: string, name: string): Promise<void> {
  await db.insert(whatsappAccounts).values({ id, name, phone: null, createdAt: timestamp, updatedAt: timestamp });
}

async function addGroup(accountId: string, jid: string, isAdmin = false, isExcluded = false): Promise<void> {
  await db.insert(groups).values({
    id: randomUUID(), accountId, whatsappGroupJid: jid, name: jid, description: null,
    isTarget: false, isScannerEnabled: true, isExcluded, isAdmin,
    lastCampaignSentAt: null, lastStatusSentAt: null, communityParentJid: null,
    lastSyncedAt: null, joinedAt: null, createdAt: timestamp, updatedAt: timestamp,
  });
}

async function addLink(groupJid: string, inviteUrl: string, fetchedAt = timestamp): Promise<void> {
  await db.insert(groupInviteLinks).values({ groupJid, inviteUrl, fetchedAt, fetchedByAccountId: 'main' });
}

async function addDiscovered(accountId: string, inviteUrl: string, inviteCode: string, status: 'NEW' | 'ARCHIVED' = 'NEW'): Promise<void> {
  await db.insert(discoveredLinks).values({
    id: randomUUID(), accountId, inviteUrl, inviteCode, sourceGroupJid: 'source@g.us',
    sourceGroupName: 'Source', firstSeenAt: timestamp, lastSeenAt: timestamp, status,
  });
}

before(async () => {
  await bootstrapDatabase();
  await addAccount('second', 'Second');
  await addGroup('main', '1201@g.us', true);
  await addGroup('main', '1202@g.us', false);
  await addGroup('main', '1203@g.us', true, true);
  await addGroup('second', '1202@g.us');
  await addGroup('second', '1204@g.us');
  await addLink('1201@g.us', 'https://chat.whatsapp.com/ADMIN1');
  await addLink('1202@g.us', 'https://chat.whatsapp.com/MEMBER2');
  await addLink('1203@g.us', 'https://chat.whatsapp.com/EXCL3');
  await addDiscovered('main', 'https://chat.whatsapp.com/DISC1', 'DISC1');
  await addDiscovered('main', 'https://chat.whatsapp.com/ARCH1', 'ARCH1', 'ARCHIVED');
  await addDiscovered('main', 'https://chat.whatsapp.com/OTHERADMIN', 'ADMIN1');
  await addDiscovered('main', 'https://chat.whatsapp.com/DISC2', 'DISC2');
  await db.insert(joinQueue).values({
    id: randomUUID(), accountId: 'second', inviteUrl: 'https://chat.whatsapp.com/DISC2', inviteCode: 'DISC2',
    status: 'QUEUED', source: 'MANUAL', groupJid: null, errorMessage: null, position: 0,
    createdAt: timestamp, joinedAt: null, failedAt: null,
  });
});

after(() => {
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${process.env.DATABASE_PATH}${suffix}`, { force: true });
});

test('available links are reference admin links plus discovered links the account is not in or queued for', async () => {
  const links = await availableLinksFor('second', 'main');
  assert.deepEqual(links.map((link) => link.inviteUrl).sort(), [
    'https://chat.whatsapp.com/ADMIN1',
    'https://chat.whatsapp.com/DISC1',
  ]);
  assert.equal(links.find((link) => link.inviteUrl.endsWith('ADMIN1'))?.source, 'ADMIN');
  assert.equal(links.find((link) => link.inviteUrl.endsWith('DISC1'))?.source, 'DISCOVERED');
});

test('admin link refresh caches fresh links and refetches stale ones', async () => {
  await db.update(groupInviteLinks).set({ fetchedAt: new Date(Date.now() - 2 * 86_400_000).toISOString() })
    .where(eq(groupInviteLinks.groupJid, '1201@g.us'));
  const fetched: string[] = [];
  const count = await refreshAdminLinks('main', async (jid) => {
    fetched.push(jid);
    return `https://chat.whatsapp.com/NEW-${jid.split('@')[0]}`;
  }, new Date());
  assert.deepEqual(fetched, ['1201@g.us']);
  assert.equal(count, 1);
  const [row] = await db.select().from(groupInviteLinks).where(eq(groupInviteLinks.groupJid, '1201@g.us'));
  assert.equal(row.inviteUrl, 'https://chat.whatsapp.com/NEW-1201');
});

test('never-cached admin groups are fetched before stale refreshes', async () => {
  await db.delete(groupInviteLinks);
  await addGroup('main', '1301@g.us', true);
  await addLink('1201@g.us', 'https://chat.whatsapp.com/STALE1', new Date(Date.now() - 2 * 86_400_000).toISOString());
  const fetched: string[] = [];
  const count = await refreshAdminLinks('main', async (jid) => {
    fetched.push(jid);
    return `https://chat.whatsapp.com/ORDER-${jid.split('@')[0]}`;
  }, new Date());
  assert.equal(count, 2);
  assert.deepEqual(fetched, ['1301@g.us', '1201@g.us']);
});

test('the daily fetch cap stops refreshing at 50', async () => {
  for (let index = 0; index < 50; index += 1) {
    await addLink(`extra-${index}@g.us`, `https://chat.whatsapp.com/EXTRA${index}`, new Date().toISOString());
  }
  const fetched: string[] = [];
  const count = await refreshAdminLinks('main', async (jid) => {
    fetched.push(jid);
    return `https://chat.whatsapp.com/X-${jid.split('@')[0]}`;
  }, new Date());
  assert.equal(count, 0);
  assert.deepEqual(fetched, []);
});
