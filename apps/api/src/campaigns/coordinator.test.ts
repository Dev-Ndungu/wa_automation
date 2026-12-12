import assert from 'node:assert/strict';
import test from 'node:test';
import { aggregateStatus, assignTargets, combineCampaignShards, withDistributionLock } from './coordinator.js';

test('assignTargets balances groups across accounts that are members', () => {
  const memberships = new Map([
    ['owner', new Set(['a@g.us', 'b@g.us', 'c@g.us', 'd@g.us'])],
    ['second', new Set(['a@g.us', 'b@g.us', 'c@g.us', 'd@g.us'])],
  ]);
  const { assigned, uncovered } = assignTargets(['a@g.us', 'b@g.us', 'c@g.us', 'd@g.us'], ['owner', 'second'], memberships);
  assert.deepEqual(assigned.get('owner'), ['a@g.us', 'c@g.us']);
  assert.deepEqual(assigned.get('second'), ['b@g.us', 'd@g.us']);
  assert.deepEqual(uncovered, []);
});

test('assignTargets puts a group only on the account that is a member', () => {
  const memberships = new Map([
    ['owner', new Set(['shared@g.us'])],
    ['second', new Set(['shared@g.us', 'second-only@g.us'])],
  ]);
  const { assigned, uncovered } = assignTargets(['shared@g.us', 'second-only@g.us'], ['owner', 'second'], memberships);
  assert.deepEqual(assigned.get('owner'), ['shared@g.us']);
  assert.deepEqual(assigned.get('second'), ['second-only@g.us']);
  assert.deepEqual(uncovered, []);
});

test('assignTargets reports groups nobody is a member of as uncovered', () => {
  const memberships = new Map([['owner', new Set<string>()], ['second', new Set<string>()]]);
  const { assigned, uncovered } = assignTargets(['unknown@g.us'], ['owner', 'second'], memberships);
  assert.deepEqual(assigned.get('owner'), []);
  assert.deepEqual(assigned.get('second'), []);
  assert.deepEqual(uncovered, ['unknown@g.us']);
});

test('combineCampaignShards sums progress and reports each account', () => {
  const combined = combineCampaignShards([
    {
      id: 'shard-a', accountId: 'a', distributionId: 'dist', sourceAccountId: 'a', name: 'Split', status: 'RUNNING', targets: [
        { groupJid: '1@g.us', status: 'SENT' }, { groupJid: '2@g.us', status: 'WAITING' },
      ], warnings: ['w1'],
    },
    {
      id: 'shard-b', accountId: 'b', distributionId: 'dist', sourceAccountId: 'a', name: 'Split', status: 'COMPLETED', targets: [
        { groupJid: '3@g.us', status: 'SENT' }, { groupJid: '4@g.us', status: 'FAILED' },
      ], warnings: ['w1', 'w2'],
    },
  ], new Map([['a', 'Main'], ['b', 'Second']]));

  assert.equal(combined.status, 'RUNNING');
  assert.equal(combined.targets.length, 4);
  assert.deepEqual(combined.warnings, ['w1', 'w2']);
  assert.deepEqual(combined.accounts.map((account) => [account.name, account.sent, account.total]), [
    ['Main', 1, 2],
    ['Second', 1, 2],
  ]);
});

test('withDistributionLock serializes work for the same key', async () => {
  const events: string[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const first = withDistributionLock('lock-test', async () => {
    events.push('first-start');
    await firstGate;
    events.push('first-end');
  });
  const second = withDistributionLock('lock-test', async () => { events.push('second-start'); });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(events, ['first-start']);
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(events, ['first-start', 'first-end', 'second-start']);
});

test('aggregateStatus prefers live states over terminal shard states', () => {
  assert.equal(aggregateStatus(['COMPLETED', 'PAUSED']), 'PAUSED');
  assert.equal(aggregateStatus(['STOPPED', 'COMPLETED']), 'COMPLETED');
  assert.equal(aggregateStatus(['RUNNING', 'PAUSED']), 'RUNNING');
  assert.equal(aggregateStatus(['STOPPED', 'STOPPED']), 'STOPPED');
});
