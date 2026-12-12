import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DAILY_JOIN_TARGET,
  dailyJoinGoal,
  drawQuietBlocks,
  eastAfricaDay,
  nextStage,
  ONBOARDING_STAGE_DAYS,
  policyFor,
} from './policy.js';

test('main joins 10-20 a day in every stage', () => {
  for (const stage of ['FRESH', 'RAMP', 'CATCH_UP', 'STEADY'] as const) {
    const p = policyFor(stage, true);
    assert.equal(p.dailyCap, DAILY_JOIN_TARGET.max, `main is capped at the top of the daily range in ${stage}`);
    assert.deepEqual(p.dailyTarget, DAILY_JOIN_TARGET);
    assert.equal(p.quietBlocks.count[1], 0, 'the main account never takes onboarding quiet blocks');
  }
  assert.deepEqual(policyFor('STEADY', true).burst, { limit: 2, windowMinutes: 60 });
  assert.deepEqual(policyFor('STEADY', true).gapSeconds, { min: 1_800, max: 3_300 });
});

test('new accounts follow the staged caps', () => {
  assert.deepEqual(policyFor('FRESH', false).dailyTarget, DAILY_JOIN_TARGET);
  assert.deepEqual(policyFor('FRESH', false).burst, { limit: 2, windowMinutes: 60 });
  assert.deepEqual(policyFor('RAMP', false).dailyTarget, DAILY_JOIN_TARGET);
  assert.equal(policyFor('CATCH_UP', false).dailyTarget?.min, 20);
  assert.equal(policyFor('CATCH_UP', false).dailyTarget?.max, 50);
  assert.deepEqual(policyFor('STEADY', false).dailyTarget, DAILY_JOIN_TARGET);
});

test('the day goal is 10-20, stable per account and day, and changes daily', () => {
  assert.deepEqual(DAILY_JOIN_TARGET, { min: 10, max: 20 });
  const policy = policyFor('STEADY', true);
  const days = Array.from({ length: 60 }, (_, index) => `2026-03-${String((index % 28) + 1).padStart(2, '0')}`);
  const goals = days.map((day) => dailyJoinGoal(policy, 'main', day));
  assert.ok(goals.every((goal) => goal >= 10 && goal <= 20), `every draw stays in 10-20, got ${JSON.stringify([...new Set(goals)].sort())}`);
  assert.ok(new Set(goals).size > 5, 'different days draw different goals');
  // Stable: recomputing the same account and day returns the same number.
  assert.equal(dailyJoinGoal(policy, 'main', '2026-03-14'), dailyJoinGoal(policy, 'main', '2026-03-14'));
  // Different accounts draw independently on the same day.
  const perAccount = new Set(['main', 'second', 'third', 'fourth', 'fifth'].map((id) => dailyJoinGoal(policy, id, '2026-03-14')));
  assert.ok(perAccount.size > 1, 'linked accounts do not share one goal');
});

test('CATCH_UP keeps its own 20-50 goal while the others use 10-20', () => {
  const catchUp = policyFor('CATCH_UP', false);
  const goals = Array.from({ length: 60 }, (_, index) => dailyJoinGoal(catchUp, 'main', `2026-04-${String((index % 28) + 1).padStart(2, '0')}`));
  assert.ok(goals.every((goal) => goal >= 20 && goal <= 50), `catch-up stays in 20-50, got ${JSON.stringify([...new Set(goals)].sort())}`);
  assert.ok(new Set(goals).size > 10, 'catch-up draws across its range');
});

test('every policy can fit its whole goal in the 06:00-23:00 window', () => {
  // The goal is a target, not just a ceiling: average gap plus the average
  // quiet block must leave room for a 20-join day inside the 17-hour window.
  const windowMinutes = 23 * 60 - 6 * 60;
  const cases = [
    ['FRESH', true], ['FRESH', false], ['RAMP', false], ['STEADY', true], ['STEADY', false],
  ] as const;
  for (const [stage, isMain] of cases) {
    const policy = policyFor(stage, isMain);
    const averageGapMinutes = (policy.gapSeconds.min + policy.gapSeconds.max) / 120;
    const averageQuietMinutes = ((policy.quietBlocks.count[0] + policy.quietBlocks.count[1]) / 2)
      * ((policy.quietBlocks.minutes[0] + policy.quietBlocks.minutes[1]) / 2);
    const capacity = (windowMinutes - averageQuietMinutes) / averageGapMinutes;
    assert.ok(
      capacity >= DAILY_JOIN_TARGET.max,
      `${stage} (main: ${isMain}) fits only ${capacity.toFixed(1)} of its ${DAILY_JOIN_TARGET.max}-join goal`,
    );
  }
});

test('eastAfricaDay uses the East Africa calendar day, not the server day', () => {
  // 22:30 UTC on the 14th is 01:30 EAT on the 15th.
  assert.equal(eastAfricaDay(new Date('2026-03-14T22:30:00.000Z')), '2026-03-15');
  assert.equal(eastAfricaDay(new Date('2026-03-14T20:59:00.000Z')), '2026-03-14');
});

test('quiet blocks are 1-2 blocks of 60-180 minutes inside the window', () => {
  const blocks = drawQuietBlocks(policyFor('CATCH_UP', false), () => 0.5);
  assert.ok(blocks.length >= 1 && blocks.length <= 2);
  for (const block of blocks) {
    assert.ok(block.endMinute > block.startMinute);
    assert.ok(block.endMinute - block.startMinute >= 60 && block.endMinute - block.startMinute <= 180);
    assert.ok(block.startMinute >= 360 && block.endMinute <= 1380);
  }
});

test('stage transitions use clean days', () => {
  assert.equal(nextStage('FRESH', ONBOARDING_STAGE_DAYS.FRESH - 1), 'FRESH');
  assert.equal(nextStage('FRESH', ONBOARDING_STAGE_DAYS.FRESH), 'RAMP');
  assert.equal(nextStage('RAMP', ONBOARDING_STAGE_DAYS.RAMP), 'CATCH_UP');
  assert.equal(nextStage('CATCH_UP', 999), 'CATCH_UP');
  assert.equal(nextStage('STEADY', 999), 'STEADY');
});
