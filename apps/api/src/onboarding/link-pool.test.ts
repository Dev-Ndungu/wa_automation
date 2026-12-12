process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = `/tmp/wa-link-pool-${process.pid}.db`;

const { bootstrapDatabase } = await import('../db/bootstrap.js');
const { db } = await import('../db/client.js');
const { availableLinksFor, refreshAdminLinks, resolveInviteTargets } = await import('./link-pool.js');

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import test, { after, before } from 'node:test';
import { eq } from 'drizzle-orm';
import { discoveredLinks, groupInviteLinks, groups, inviteTargets, joinQueue, whatsappAccounts } from '../db/schema.js';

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

test('invite resolution records the target group and does not retry a dead code the same day', async () => {
  await db.delete(discoveredLinks);
  await db.delete(inviteTargets);
  await addGroup('main', '1400@g.us', false);
  await addDiscovered('main', 'https://chat.whatsapp.com/RES1', 'RES1');
  await addDiscovered('main', 'https://chat.whatsapp.com/RES2', 'RES2');
  const resolved = await resolveInviteTargets('second', 'main', async (code) => {
    if (code === 'RES1') return { groupJid: '1400@g.us', groupName: 'Target' };
    throw new Error('item-not-found');
  });
  assert.equal(resolved, 1);
  const rows = await db.select().from(inviteTargets);
  assert.equal(rows.find((row) => row.inviteCode === 'RES1')?.groupJid, '1400@g.us');
  assert.equal(rows.find((row) => row.inviteCode === 'RES2')?.groupJid, '', 'a dead code is recorded, not retried');

  const second = await resolveInviteTargets('second', 'main', async () => ({ groupJid: 'other@g.us', groupName: null }));
  assert.equal(second, 0, 'neither a resolved nor a just-failed code is queried again today');
});

test('the pool prefers resolved target links and drops groups the account already joined', async () => {
  await addDiscovered('main', 'https://chat.whatsapp.com/RES3', 'RES3');
  await addDiscovered('main', 'https://chat.whatsapp.com/JOINED1', 'JOINED1');
  await db.insert(inviteTargets).values({ inviteCode: 'JOINED1', groupJid: '1204@g.us', groupName: null, resolvedAt: timestamp });

  const links = await availableLinksFor('second', 'main');
  const resolvedTarget = links.find((link) => link.inviteUrl.endsWith('RES1'));
  assert.equal(resolvedTarget?.target, true, 'a discovered link resolved to a reference group is a target');
  assert.equal(links.find((link) => link.inviteUrl.endsWith('RES3'))?.target, false, 'an unresolved link is a fallback');
  assert.equal(links.some((link) => link.inviteUrl.endsWith('JOINED1')), false, 'a link to a group the account is already in is skipped');

  const firstFallback = links.findIndex((link) => !link.target);
  assert.ok(firstFallback > 0, 'at least one target link exists');
  assert.ok(links.slice(firstFallback).every((link) => !link.target), 'every target link comes before the fallbacks');
});

test('a cached link without a real invite code is refreshed and never queued', async () => {
  await addGroup('main', '1600@g.us', true);
  await addLink('1600@g.us', 'https://chat.whatsapp.com/undefined');
  const fetched: string[] = [];
  await refreshAdminLinks('main', async (jid) => {
    fetched.push(jid);
    return `https://chat.whatsapp.com/FIXED-${jid.split('@')[0]}`;
  }, new Date());
  assert.ok(fetched.includes('1600@g.us'), 'an unusable cached URL is refreshed even inside the 24h TTL');

  const links = await availableLinksFor('second', 'main');
  assert.equal(links.some((link) => !codeOf(link.inviteUrl)), false, 'no queue entry can be built from a missing code');
});

function codeOf(url: string): string {
  return url.split('/').filter(Boolean).pop() ?? '';
}
