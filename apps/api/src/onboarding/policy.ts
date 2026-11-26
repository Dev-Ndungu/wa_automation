/**
 * Frozen onboarding join policy (design §8.1/§13). Not editable at runtime.
 *
 * Stages: FRESH 3 days 5/day; RAMP 7 days 10/day; CATCH_UP randomized
 * 20-50/day; STEADY 20/day trial for new accounts. The main account stays on
 * its existing 5/day policy. The daily number is a target and a ceiling: the
 * scheduler places that many joins across the active window at planned times.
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

const MAIN_POLICY: JoinPolicy = {
  dailyCap: 5,
  burst: { limit: 1, windowMinutes: 300 },
  gapSeconds: { min: 7_200, max: 14_400 },
  quietBlocks: { count: [0, 0], minutes: [0, 0] },
};

const STAGE_POLICIES: Record<OnboardingStage, JoinPolicy> = {
  FRESH: {
    dailyCap: 5,
    burst: { limit: 1, windowMinutes: 240 },
    gapSeconds: { min: 5_400, max: 14_400 },
    quietBlocks: { count: [1, 1], minutes: [60, 120] },
  },
  RAMP: {
    dailyCap: 10,
    burst: { limit: 1, windowMinutes: 60 },
    gapSeconds: { min: 2_700, max: 7_200 },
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
    dailyCap: 20,
    burst: { limit: 1, windowMinutes: 20 },
    gapSeconds: { min: 1_500, max: 4_500 },
    quietBlocks: { count: [1, 2], minutes: [60, 120] },
  },
};

export function policyFor(stage: OnboardingStage, isMain: boolean): JoinPolicy {
  return isMain ? MAIN_POLICY : STAGE_POLICIES[stage];
}

function drawInteger(min: number, max: number, rng: () => number): number {
  return Math.min(max, min + Math.floor(rng() * (max - min + 1)));
}

/** The day's target/ceiling. CATCH_UP draws 20-50; other stages use dailyCap. */
export function drawDailyTarget(policy: JoinPolicy, rng: () => number = Math.random): number {
  if (!policy.dailyTarget) return policy.dailyCap;
  return drawInteger(policy.dailyTarget.min, policy.dailyTarget.max, rng);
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
