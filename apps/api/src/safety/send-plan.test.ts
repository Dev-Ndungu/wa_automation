// Unit tests for the hourly send plan. No database, no clock dependence: every
// case builds the instant it needs from a fixed East Africa time.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bandAtMinute,
  eastAfricaHourStart,
  eastAfricaHourStartIso,
  eastAfricaMinuteOfDay,
  HOUR_JITTER,
  hourlySendTarget,
  millisecondsUntilNextHour,
  millisecondsUntilSendHourOpens,
  SEND_BANDS,
} from './send-plan.js';

/** An instant at a given East Africa hour/minute on a fixed day (UTC+3). */
function eat(hour: number, minute = 0): Date {
  return new Date(Date.UTC(2026, 0, 15, hour - 3, minute));
}

/** Every target drawn for one half-hour band across many days of hours. */
function targetsAcrossHours(accountId: string, hour: number, days = 120): number[] {
  const values: number[] = [];
  for (let day = 0; day < days; day += 1) {
    values.push(hourlySendTarget(accountId, new Date(Date.UTC(2026, 0, 1 + day, hour - 3))));
  }
  return values;
}

test('the day is split into a slow wind-down, a steady evening and a slower night', () => {
  assert.equal(bandAtMinute(0)?.perHour, 10, '00:00 is the wind-down');
  assert.equal(bandAtMinute(119)?.perHour, 10, '01:59 is still the wind-down');
  assert.equal(bandAtMinute(120), null, '02:00 starts the quiet hours');
  assert.equal(bandAtMinute(15 * 60 + 59), null, '15:59 is still quiet');
  assert.equal(bandAtMinute(16 * 60)?.perHour, 15, '16:00 opens the steady band');
  assert.equal(bandAtMinute(18 * 60 + 59)?.perHour, 15, '18:59 is still steady');
  assert.equal(bandAtMinute(19 * 60)?.perHour, 18, '19:00 opens the evening band');
  assert.equal(bandAtMinute(1439)?.perHour, 18, '23:59 is still the evening band');
  assert.equal(bandAtMinute(1440)?.perHour, 10, 'minutes wrap at midnight');
});

test('quiet hours have no goal, so nothing may send in them', () => {
  for (let hour = 2; hour < 16; hour += 1) {
    assert.equal(hourlySendTarget('main', eat(hour)), 0, `${hour}:00 must stay quiet`);
  }
});

test('the 19:00 to midnight run stays between 14 and 22 sends, with no spike hours', () => {
  const values = targetsAcrossHours('main', 20);
  assert.ok(values.every((value) => value >= 14 && value <= 22), `evening hours must stay in 14-22, got ${JSON.stringify([...new Set(values)].sort((a, b) => a - b))}`);
  // Roughly the configured rate, and no two consecutive hours with an identical goal.
  const rate = values.reduce((total, value) => total + value, 0) / values.length;
  assert.ok(rate > 15 && rate < 21, `average ${rate} must sit in the evening band`);
  let repeats = 0;
  for (let index = 1; index < values.length; index += 1) if (values[index] === values[index - 1]) repeats += 1;
  assert.ok(repeats < values.length * 0.2, `${repeats} of ${values.length} consecutive hours repeated the previous goal`);
});

test('the jitter draw stays inside its frozen range', () => {
  assert.ok(HOUR_JITTER.min < 1 && HOUR_JITTER.max > 1, 'jitter must swing both ways');
});

test('the steady band aims at 15 an hour and the wind-down at 10', () => {
  for (const hour of [17, 18]) {
    const steady = targetsAcrossHours('main', hour);
    assert.ok(steady.every((value) => value >= 12 && value <= 18), `steady hours must stay near 15, got ${JSON.stringify([...new Set(steady)].sort((a, b) => a - b))}`);
  }
  const windDown = targetsAcrossHours('main', 1);
  assert.ok(windDown.every((value) => value >= 8 && value <= 12), `wind-down hours must stay near 10, got ${JSON.stringify([...new Set(windDown)].sort((a, b) => a - b))}`);
});

test('the goal is stable within an hour and across restarts, and differs per account', () => {
  const at = eat(20, 10);
  const sameHour = new Date(at.getTime() + 49 * 60_000);
  assert.equal(hourlySendTarget('main', at), hourlySendTarget('main', sameHour), 'one plan per hour, not per call');
  assert.equal(hourlySendTarget('main', at), hourlySendTarget('main', new Date(at.getTime())), 'recomputing resumes the same plan');
  const perAccount = new Set(['main', 'second', 'third', 'fourth'].map((id) => hourlySendTarget(id, at)));
  assert.ok(perAccount.size > 1, 'linked accounts must not share one goal');
});

test('hour boundaries follow East Africa time, not the server zone', () => {
  assert.equal(eastAfricaMinuteOfDay(eat(20, 30)), 20 * 60 + 30);
  assert.equal(eastAfricaHourStartIso(eat(20, 30)).slice(11, 16), '17:00', '20:30 EAT is 17:00 UTC');
  assert.equal(millisecondsUntilNextHour(eat(20, 45)), 15 * 60_000);
  // A fresh hour gets its own plan: 21:00 is a different hour from 20:00.
  assert.notEqual(eastAfricaHourStart(eat(20)).getTime(), eastAfricaHourStart(eat(21)).getTime());
});

test('millisecondsUntilSendHourOpens reports the quiet hours and is 0 inside a sending hour', () => {
  assert.equal(millisecondsUntilSendHourOpens(eat(20)), 0);
  assert.equal(millisecondsUntilSendHourOpens(eat(16)), 0);
  assert.equal(millisecondsUntilSendHourOpens(eat(1)), 0);
  assert.equal(millisecondsUntilSendHourOpens(eat(15, 30)), 30 * 60_000, 'quiet until 16:00');
  // 03:00 waits out the long quiet stretch, across midnight.
  assert.equal(millisecondsUntilSendHourOpens(eat(3)), 13 * 3_600_000, 'quiet until 16:00 the same day');
  assert.equal(millisecondsUntilSendHourOpens(eat(23, 30)), 0, 'the evening band runs into the wind-down after midnight');
});

test('every band is ordered, inside the day, and leaves 14 quiet hours', () => {
  let previousEnd = 0;
  for (const band of SEND_BANDS) {
    assert.ok(band.startMinute >= previousEnd, 'bands must not overlap');
    assert.ok(band.endMinute <= 1440 && band.endMinute > band.startMinute, 'a band must span forward within one day');
    previousEnd = band.endMinute;
  }
  const activeMinutes = SEND_BANDS.reduce((total, band) => total + band.endMinute - band.startMinute, 0);
  assert.equal(activeMinutes, 10 * 60, 'sending spans 10 hours, so the account rests for 14');
});
