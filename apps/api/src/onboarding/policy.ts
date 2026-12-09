import { stableUnitDraw } from '../safety/send-plan.js';

/**
 * Frozen onboarding join policy (design §8.1/§13). Not editable at runtime.
 *
 * Stages: FRESH 3 days; RAMP 7 days; CATCH_UP randomized 20-50/day; STEADY
 * trial for new accounts. FRESH, RAMP, STEADY and the main account all draw a
 * daily join goal of 10-20 groups, a fresh number for every East Africa day, so
 * no account joins the same number two days running and every account covers
 * at least ten. CATCH_UP keeps its own 20-50 range while it catches up on a
 * backlog, and the daily number is both a target and a ceiling: the scheduler
 * places that many joins across the 06:00-23:00 window.
 *
 * Twenty joins inside a 17-hour window need gaps averaging about 50 minutes,
 * which is why the 10-20 policies draw 30-60 minute gaps and allow two joins in
 * any hour. MAIN_POLICY mirrors JOIN_PACING, JOIN_BURST and JOIN_DAILY_LIMIT in
 * safety/limits.ts, which gate a direct single-link join.
 */
export type OnboardingStage = 'FRESH' | 'RAMP' | 'CATCH_UP' | 'STEADY';

export type JoinPolicy = {
  dailyCap: number;
  burst: { limit: number; windowMinutes: number };
  gapSeconds: { min: number; max: number };
  quietBlocks: { count: [number, number]; minutes: [number, number] };
  dailyTarget?: { min: number; max: number };
};

export const ONBOARDING_STAGE_DAYS = { FRESH: 3, RAMP: 7 } as const;

/**
 * The shared daily join goal. Each account draws a whole number in this range
 * for each East Africa day, so a quiet day follows a busy one and the queue
 * never holds one rate long enough to look scripted.
 */
export const DAILY_JOIN_TARGET = { min: 10, max: 20 };

/**
 * Gap range and burst window shared by the 10-20 policies. A 30-55 minute gap
 * averages about 42 minutes, which leaves room for a twenty-join day even after
 * a stage's one or two 60-120 minute quiet blocks; two joins per hour is the
 * hard limit on clumping.
 */
const JOIN_GAP_SECONDS = { min: 1_800, max: 3_300 };
const JOIN_BURST_CAP = { limit: 2, windowMinutes: 60 };

const MAIN_POLICY: JoinPolicy = {
  dailyCap: DAILY_JOIN_TARGET.max,
  dailyTarget: DAILY_JOIN_TARGET,
  burst: JOIN_BURST_CAP,
  gapSeconds: JOIN_GAP_SECONDS,
  quietBlocks: { count: [0, 0], minutes: [0, 0] },
};

const STAGE_POLICIES: Record<OnboardingStage, JoinPolicy> = {
  FRESH: {
    dailyCap: DAILY_JOIN_TARGET.max,
    dailyTarget: DAILY_JOIN_TARGET,
    burst: JOIN_BURST_CAP,
    gapSeconds: JOIN_GAP_SECONDS,
    quietBlocks: { count: [1, 1], minutes: [60, 120] },
  },
  RAMP: {
    dailyCap: DAILY_JOIN_TARGET.max,
    dailyTarget: DAILY_JOIN_TARGET,
    burst: JOIN_BURST_CAP,
    gapSeconds: JOIN_GAP_SECONDS,
    quietBlocks: { count: [1, 2], minutes: [60, 120] },
  },
  CATCH_UP: {
    dailyCap: 50,
    dailyTarget: { min: 20, max: 50 },
    burst: { limit: 1, windowMinutes: 10 },
    gapSeconds: { min: 900, max: 5_400 },
    quietBlocks: { count: [1, 2], minutes: [60, 180] },
  },
  STEADY: {
    dailyCap: DAILY_JOIN_TARGET.max,
    dailyTarget: DAILY_JOIN_TARGET,
    burst: JOIN_BURST_CAP,
    gapSeconds: JOIN_GAP_SECONDS,
    quietBlocks: { count: [1, 2], minutes: [60, 120] },
  },
};

export function policyFor(stage: OnboardingStage, isMain: boolean): JoinPolicy {
  return isMain ? MAIN_POLICY : STAGE_POLICIES[stage];
}

function drawInteger(min: number, max: number, rng: () => number): number {
  return Math.min(max, min + Math.floor(rng() * (max - min + 1)));
}

/** The East Africa calendar day (YYYY-MM-DD) a join counts against. */
export function eastAfricaDay(at = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(at);
  const value = (type: string) => parts.find((part) => part.type === type)?.value ?? '00';
  return `${value('year')}-${value('month')}-${value('day')}`;
}

/**
 * The day's join goal for one policy: its own target range (CATCH_UP draws
 * 20-50), otherwise the shared 10-20, drawn for this account and this East
 * Africa day. The draw is stable, so the goal is the same number every time it
 * is recomputed — before and after a restart, and however often the queue
 * retries — and it differs from one day to the next.
 */
export function dailyJoinGoal(policy: JoinPolicy, accountId: string, day: string = eastAfricaDay()): number {
  const range = policy.dailyTarget ?? DAILY_JOIN_TARGET;
  const span = range.max - range.min + 1;
  const drawn = range.min + Math.floor(stableUnitDraw(`${accountId}|${day}`) * span);
  return Math.min(policy.dailyCap, drawn);
}

/**
 * 1-2 quiet blocks inside the 06:00-23:00 window (minutes 360-1380), each
 * 60-180 minutes. The main account draws none.
 */
export function drawQuietBlocks(policy: JoinPolicy, rng: () => number = Math.random): Array<{ startMinute: number; endMinute: number }> {
  const [countMin, countMax] = policy.quietBlocks.count;
  const count = drawInteger(countMin, countMax, rng);
  const [minutesMin, minutesMax] = policy.quietBlocks.minutes;
  const blocks: Array<{ startMinute: number; endMinute: number }> = [];
  for (let index = 0; index < count; index += 1) {
    const length = drawInteger(minutesMin, minutesMax, rng);
    const latestStart = 1_380 - length;
    const startMinute = latestStart >= 360 ? drawInteger(360, latestStart, rng) : 360;
    blocks.push({ startMinute, endMinute: startMinute + length });
  }
  return blocks;
}

/** Advance FRESH→RAMP→CATCH_UP after clean days; CATCH_UP/STEADY are terminal here. */
export function nextStage(stage: OnboardingStage, cleanDays: number): OnboardingStage {
  if (stage === 'FRESH') return cleanDays >= ONBOARDING_STAGE_DAYS.FRESH ? 'RAMP' : 'FRESH';
  if (stage === 'RAMP') return cleanDays >= ONBOARDING_STAGE_DAYS.RAMP ? 'CATCH_UP' : 'RAMP';
  return stage;
}
