import assert from 'node:assert/strict';
import test from 'node:test';
import { ONBOARDING_STAGE_DAYS, drawDailyTarget, drawQuietBlocks, nextStage, policyFor } from './policy.js';

test('main stays at the 5/day policy in every stage', () => {
  const p = policyFor('STEADY', true);
  assert.equal(p.dailyCap, 5);
  assert.deepEqual(p.burst, { limit: 1, windowMinutes: 300 });
  assert.deepEqual(p.gapSeconds, { min: 7200, max: 14400 });
});

test('new accounts follow the staged caps', () => {
  assert.equal(policyFor('FRESH', false).dailyCap, 5);
  assert.deepEqual(policyFor('FRESH', false).burst, { limit: 1, windowMinutes: 240 });
  assert.equal(policyFor('RAMP', false).dailyCap, 10);
  assert.equal(policyFor('CATCH_UP', false).dailyTarget?.min, 20);
  assert.equal(policyFor('CATCH_UP', false).dailyTarget?.max, 50);
  assert.equal(policyFor('STEADY', false).dailyCap, 20);
});

test('the CATCH_UP daily target is drawn inside 20-50', () => {
  const p = policyFor('CATCH_UP', false);
  assert.equal(drawDailyTarget(p, () => 0), 20);
  assert.equal(drawDailyTarget(p, () => 0.999999), 50);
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
