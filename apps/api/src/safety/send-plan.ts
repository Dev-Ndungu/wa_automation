/**
 * The account's hourly send plan: how many messages the account may deliver in
 * each hour, and which hours are quiet.
 *
 * A fixed gap between sends is a rhythm, and a rhythm is what looks automated.
 * Instead every hour has a goal drawn once for that hour, and the campaign
 * queue spreads the goal's sends across the remaining minutes of the hour. So
 * one hour can deliver 40 groups and the next only 20, and no rate holds for
 * long. Quiet hours are part of the plan: nothing sends between 02:00 and
 * 16:00 East Africa Time, which is both when real traffic is lowest and what a
 * person's night looks like.
 *
 * Everything here is frozen and derived from the clock, never stored: the same
 * account in the same hour always gets the same goal, so a restart resumes the
 * hour instead of drawing a new plan.
 */

export type SendBand = {
  /** First minute of the band, East Africa Time (0 = midnight). */
  startMinute: number;
  /** First minute after the band; 1440 is the end of the day. */
  endMinute: number;
  /** Sends per hour the band aims for, before the hourly jitter. */
  perHour: number;
};

/** East Africa Time: UTC+3 all year, so no daylight saving to account for. */
export const SEND_TIMEZONE = 'Africa/Nairobi';

/**
 * The day's sending bands. 02:00-16:00 is deliberately absent: those hours are
 * quiet, which rests the account for 14 hours and concentrates the day's
 * traffic where messaging actually happens.
 */
export const SEND_BANDS: readonly SendBand[] = [
  { startMinute: 0, endMinute: 2 * 60, perHour: 10 }, // 00:00-02:00 wind-down
  { startMinute: 16 * 60, endMinute: 18 * 60 + 30, perHour: 15 }, // 16:00-18:30 steady
  { startMinute: 18 * 60 + 30, endMinute: 24 * 60, perHour: 25 }, // 18:30-24:00 fast
];

/** Per-hour multiplier on the band's rate, so no two hours share a goal. */
export const HOUR_JITTER = { min: 0.8, max: 1.2 };

/** Roughly one hour in this many breaks away from the band and burst-sends instead. */
export const BURST_HOUR = { chance: 0.15, min: 1.4, max: 1.6 };

/** Only a band this fast or faster may burst: a slow hour must stay slow. */
const BURST_MIN_RATE = 20;

const CLOCK = new Intl.DateTimeFormat('en-GB', {
  timeZone: SEND_TIMEZONE,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function clockParts(at: Date): { hour: number; minute: number; second: number } {
  const parts = CLOCK.formatToParts(at);
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return { hour: read('hour'), minute: read('minute'), second: read('second') };
}

/** The band covering an East Africa minute of day, or null during a quiet hour. */
export function bandAtMinute(minuteOfDay: number): SendBand | null {
  const minute = ((Math.floor(minuteOfDay) % 1440) + 1440) % 1440;
  return SEND_BANDS.find((band) => minute >= band.startMinute && minute < band.endMinute) ?? null;
}

/** East Africa minute of day (0-1439) for an instant. */
export function eastAfricaMinuteOfDay(at: Date = new Date()): number {
  const { hour, minute } = clockParts(at);
  return hour * 60 + minute;
}

/** Start of the East Africa hour containing the instant. */
export function eastAfricaHourStart(at: Date = new Date()): Date {
  const { minute, second } = clockParts(at);
  return new Date(at.getTime() - (minute * 60 + second) * 1_000 - at.getMilliseconds());
}

/** ISO timestamp of the start of the East Africa hour containing the instant. */
export function eastAfricaHourStartIso(at: Date = new Date()): string {
  return eastAfricaHourStart(at).toISOString();
}

/** Milliseconds until the current East Africa hour ends. Never returns 0. */
export function millisecondsUntilNextHour(at: Date = new Date()): number {
  return Math.max(1, eastAfricaHourStart(at).getTime() + 3_600_000 - at.getTime());
}

/**
 * Sends the account may deliver in the hour containing `at`, or 0 during a
 * quiet hour. The band's rate is scaled by a per-hour multiplier: 18:30-24:00
 * aims at 25/hour and lands between 20 and 30, with an occasional hour of
 * 35-40 when the burst draws. Accounts draw independently, so linked accounts
 * never burst in lockstep.
 */
export function hourlySendTarget(accountId: string, at: Date = new Date()): number {
  const start = eastAfricaHourStart(at);
  const startMinute = eastAfricaMinuteOfDay(start);
  let planned = 0;
  let uniformRate = 0;
  for (let offset = 0; offset < 60; offset += 1) {
    const band = bandAtMinute(startMinute + offset);
    if (!band) continue;
    if (offset === 0) uniformRate = band.perHour;
    else if (band.perHour !== uniformRate) uniformRate = 0;
    planned += band.perHour / 60;
  }
  if (planned <= 0) return 0;
  const draw = stableUnitDraw(`${accountId}|${start.getTime()}|jitter`);
  // A burst belongs to a whole fast hour; an hour that straddles two bands is a
  // ramp between them and keeps its normal goal.
  const burst = uniformRate >= BURST_MIN_RATE && stableUnitDraw(`${accountId}|${start.getTime()}|burst`) < BURST_HOUR.chance;
  const factor = burst
    ? BURST_HOUR.min + (BURST_HOUR.max - BURST_HOUR.min) * draw
    : HOUR_JITTER.min + (HOUR_JITTER.max - HOUR_JITTER.min) * draw;
  return Math.max(1, Math.round(planned * factor));
}

/**
 * Milliseconds until the next hour the plan allows sending in, or 0 while the
 * current hour is an active one. Used both to hold campaigns through the quiet
 * hours and to keep the daily-budget auto-resume from waking into one.
 */
export function millisecondsUntilSendHourOpens(at: Date = new Date()): number {
  const start = eastAfricaHourStart(at).getTime();
  for (let offset = 0; offset <= 24; offset += 1) {
    const hourMs = start + offset * 3_600_000;
    if (bandAtMinute(eastAfricaMinuteOfDay(new Date(hourMs))) === null) continue;
    return offset === 0 ? 0 : hourMs - at.getTime();
  }
  return 3_600_000;
}

/**
 * FNV-1a over the key, mapped to [0, 1): a stable draw for one account and one
 * period. Used wherever a frozen plan needs a number that is random across
 * accounts and periods but identical when recomputed, including after a restart.
 */
export function stableUnitDraw(key: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  // FNV alone leaves near-identical keys (2026-03-01 vs 2026-03-02) bunched in
  // one corner of the range, which would hand out the same goal day after day.
  // The murmur3 finalizer avalanches the bits so every key lands independently.
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b) >>> 0;
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35) >>> 0;
  hash ^= hash >>> 16;
  return (hash >>> 0) / 0x1_0000_0000;
}
