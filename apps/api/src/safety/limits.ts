import { randomUUID } from 'node:crypto';
import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { db, withBusyRetry } from '../db/client.js';
import { actionLog } from '../db/schema.js';

/**
 * Anti-restriction pacing is built into this module and deliberately NOT
 * user-configurable: nothing here is stored or edited. Every delay is drawn
 * uniformly from a range (never a fixed value), so no interval or cooldown
 * ever repeats in a pattern WhatsApp could flag. These constants are the whole
 * policy — the database is only used to record what happened (action_log),
 * never to tune how fast things happen.
 */

/**
 * Random wait between consecutive group joins, drawn per join. Joining is the
 * single most restriction-sensitive action, so the gap stays randomized: 30-55
 * minutes averages out to twenty joins across the 17-hour join window while
 * never producing a steady rhythm.
 */
export const JOIN_PACING = { minSeconds: 1_800, maxSeconds: 3_300 };

/**
 * Hard caps on joins: a burst window and a per-day ceiling. Two joins per hour
 * is what keeps a 10-20 join day from clumping when an operator submits a long
 * list at once; the per-day number is a ceiling, and the day's actual goal is
 * drawn per account (see dailyJoinGoal in onboarding/policy.ts).
 *
 * Kept in step with MAIN_POLICY in onboarding/policy.ts, which is what the join
 * queue actually passes to joinGroup.
 */
export const JOIN_BURST = { limit: 2, windowMinutes: 60 };
export const JOIN_DAILY_LIMIT = 20;

/**
 * Hard floor between two consecutive sends on one account, in seconds. The
 * hourly goal (see safety/send-plan.ts) sets the real spacing by spreading its
 * sends over the hour; this floor only stops a campaign that fell behind the
 * plan from catching up in a burst.
 */
export const SEND_FLOOR_SECONDS = 40;

/** Random wait after a failed send, so a failing run cannot speed up. */
export const FAILURE_GAP = { minSeconds: 60, maxSeconds: 240 };

/** Random cooldown after a group received a campaign, drawn once per parking. */
export const GROUP_COOLDOWN = { minHours: 18, maxHours: 48 };

/** Random cooldown after a group received a status, drawn once per parking. */
export const STATUS_GROUP_COOLDOWN = { minHours: 48, maxHours: 96 };

/** Random grace for a freshly joined group before its first campaign send. */
export const NEW_GROUP_GRACE = { minMinutes: 120, maxMinutes: 360 };

/** Random one-time warm-up when a campaign run starts. */
export const CAMPAIGN_WARMUP = { minSeconds: 30, maxSeconds: 120 };

/**
 * Hard caps on campaign sends per account per UTC day, split by what is sent:
 * status posts and ordinary group messages draw from separate budgets, so a
 * busy campaign cannot starve the other. Raised to 350 each at the operator's
 * request; sending to many groups every day is still the classic restriction
 * trigger, so these are never tuned by hand at runtime.
 *
 * Both budgets refill at the same UTC midnight, so an auto-paused campaign can
 * check either deadline to know when it may resume.
 */
export const STATUS_SEND_DAILY_LIMIT = 350;
export const MESSAGE_SEND_DAILY_LIMIT = 350;

/** A delivered send's kind: a group status or an ordinary group message. */
export type SendKind = 'STATUS' | 'MESSAGE';

/** The daily budget that applies to one send kind. */
export function dailySendLimit(kind: SendKind): number {
  return kind === 'STATUS' ? STATUS_SEND_DAILY_LIMIT : MESSAGE_SEND_DAILY_LIMIT;
}

/**
 * Milliseconds until the daily send budgets refill. A budget counts send rows
 * from the start of the current UTC day (see sendsTodayForKind), so both reset
 * at the next UTC midnight. Never returns 0, so a caller arming a timer on it cannot
 * fire in the same instant the budget was spent.
 */
export function millisecondsUntilDailyBudgetResets(at = new Date()): number {
  const nextMidnightMs = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1);
  return Math.max(1, nextMidnightMs - at.getTime());
}

/**
 * Joins keep their own East Africa daytime window. Sends no longer use it: the
 * hourly plan in safety/send-plan.ts decides when an account may send.
 */
export const JOIN_WINDOW = { timezone: 'Africa/Nairobi', opensAtHour: 6, closesAtHour: 23 };

/** Milliseconds until the next 06:00 EAT opening for joins, or 0 while it is open. */
export function millisecondsUntilJoinWindowOpens(at = new Date()): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: JOIN_WINDOW.timezone,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const currentMs = ((value('hour') * 60 + value('minute')) * 60 + value('second')) * 1_000 + at.getMilliseconds();
  const opensMs = JOIN_WINDOW.opensAtHour * 60 * 60 * 1_000;
  const closesMs = JOIN_WINDOW.closesAtHour * 60 * 60 * 1_000;
  if (currentMs >= opensMs && currentMs < closesMs) return 0;
  const nextOpenMs = currentMs < opensMs ? opensMs : 24 * 60 * 60 * 1_000 + opensMs;
  return nextOpenMs - currentMs;
}

/**
 * Reconnect ladder after a connection closes: each consecutive close draws a
 * fresh wait from the next, wider tier. Retries are held at the final tier
 * rather than abandoned: a transient network drop must not leave the account
 * offline for hours, and one attempt per 5–15 minutes cannot hammer a server.
 * Sessions WhatsApp actually rejected are still stopped outright, before the
 * ladder applies (see WhatsAppManager's 403 and logged-out handling), because
 * retrying those cannot succeed.
 */
export const RECONNECT_BACKOFF_TIERS = [
  { minSeconds: 3, maxSeconds: 10 },
  { minSeconds: 15, maxSeconds: 45 },
  { minSeconds: 60, maxSeconds: 180 },
  { minSeconds: 300, maxSeconds: 900 },
];

/** The tier retries hold at once every ladder tier has been spent. */
export const RECONNECT_HOLD_TIER = RECONNECT_BACKOFF_TIERS[RECONNECT_BACKOFF_TIERS.length - 1];

/**
 * An outage shorter than this is a flap, not a lost session: it does not warrant
 * a fresh quiet window on top of the reconnect.
 */
export const RECONNECT_FLAP_SECONDS = 30;

/** Random quiet window after a connection comes back, before any send resumes. */
export const RECONNECT_SETTLE = { minSeconds: 120, maxSeconds: 300 };

/** Consecutive failed sends that pause every running campaign of the account. */
export const CIRCUIT_BREAKER_CONSECUTIVE_FAILURES = 5;

const timestamp = (): string => new Date().toISOString();

/** Whole seconds drawn uniformly from the inclusive range [min, max]. */
function drawInteger(min: number, max: number, rng: () => number): number {
  return Math.min(max, min + Math.floor(rng() * (max - min + 1)));
}

/** Seconds to wait before the next join: the random target delay minus time since the last join, floored at 0. */
export function requiredJoinDelaySeconds(lastJoinAt: string | null, rng: () => number = Math.random): number {
  if (lastJoinAt === null) return 0;
  const target = JOIN_PACING.minSeconds + (JOIN_PACING.maxSeconds - JOIN_PACING.minSeconds) * rng();
  const elapsedSeconds = (Date.now() - Date.parse(lastJoinAt)) / 1000;
  return Math.max(0, Math.round(target - elapsedSeconds));
}

/** True when the number of joins in the current burst window has reached the burst limit. */
export function burstJoinDenied(joinsInWindowCount: number): boolean {
  return joinsInWindowCount >= JOIN_BURST.limit;
}

/** True when the number of joins today has reached the daily limit. */
export function dailyJoinDenied(joinsTodayCount: number): boolean {
  return joinsTodayCount >= JOIN_DAILY_LIMIT;
}

/** Uniform whole-second gap after a failed send, from FAILURE_GAP. */
export function drawFailureGapSeconds(rng: () => number = Math.random): number {
  return drawInteger(FAILURE_GAP.minSeconds, FAILURE_GAP.maxSeconds, rng);
}

/** Uniform whole-second one-time campaign warm-up, from CAMPAIGN_WARMUP. */
export function drawCampaignWarmupSeconds(rng: () => number = Math.random): number {
  return drawInteger(CAMPAIGN_WARMUP.minSeconds, CAMPAIGN_WARMUP.maxSeconds, rng);
}

/** Uniform group cooldown in milliseconds, from GROUP_COOLDOWN hours. */
export function drawGroupCooldownMs(rng: () => number = Math.random): number {
  const hours = GROUP_COOLDOWN.minHours + rng() * (GROUP_COOLDOWN.maxHours - GROUP_COOLDOWN.minHours);
  return Math.floor(hours * 3_600_000);
}

/** Uniform status cooldown in milliseconds, from STATUS_GROUP_COOLDOWN hours. */
export function drawStatusGroupCooldownMs(rng: () => number = Math.random): number {
  const hours = STATUS_GROUP_COOLDOWN.minHours + rng() * (STATUS_GROUP_COOLDOWN.maxHours - STATUS_GROUP_COOLDOWN.minHours);
  return Math.floor(hours * 3_600_000);
}

/** Uniform new-group grace period in milliseconds, from NEW_GROUP_GRACE minutes. */
export function drawGroupGraceMs(rng: () => number = Math.random): number {
  const minutes = NEW_GROUP_GRACE.minMinutes + rng() * (NEW_GROUP_GRACE.maxMinutes - NEW_GROUP_GRACE.minMinutes);
  return Math.floor(minutes * 60_000);
}

/**
 * Seconds to wait before the streak-th consecutive reconnection attempt, drawn
 * from the matching ladder tier. Once every tier is spent the draw is held at
 * the final, widest tier, so automatic reconnection keeps trying slowly instead
 * of stopping (streak is 1-based: the first close draws from tier 0).
 */
export function drawReconnectBackoffSeconds(streak: number, rng: () => number = Math.random): number {
  const tier = RECONNECT_BACKOFF_TIERS[streak - 1] ?? RECONNECT_HOLD_TIER;
  return drawInteger(tier.minSeconds, tier.maxSeconds, rng);
}

/** Uniform whole-second quiet window after a reconnect, from RECONNECT_SETTLE. */
export function drawReconnectSettleSeconds(rng: () => number = Math.random): number {
  return drawInteger(RECONNECT_SETTLE.minSeconds, RECONNECT_SETTLE.maxSeconds, rng);
}

/** Record a group join in action_log. groupJid is accepted for future use; action_log has no group column. */
export async function recordJoin(accountId: string, groupJid: string): Promise<void> {
  void groupJid;
  // A completed join must always be counted against the day's goal, even when
  // the other account happens to be mid group-sync.
  await withBusyRetry(() => db.insert(actionLog).values({ id: randomUUID(), accountId, action: 'JOIN', createdAt: timestamp() }));
}

/**
 * action_log values for delivered sends. Older builds wrote a bare 'SEND' row
 * with no kind; those legacy rows count toward BOTH budgets (see
 * sendsTodayForKind) so an upgrade mid-day can never let either over-send.
 */
const SEND_ACTION: Record<SendKind, string> = { STATUS: 'SEND_STATUS', MESSAGE: 'SEND_MESSAGE' };
const ALL_SEND_ACTIONS = ['SEND', 'SEND_STATUS', 'SEND_MESSAGE'] as const;

/** Record one delivered send of the given kind in action_log. */
export async function recordSend(accountId: string, kind: SendKind): Promise<void> {
  await db.insert(actionLog).values({ id: randomUUID(), accountId, action: SEND_ACTION[kind], createdAt: timestamp() });
}

/** Number of JOIN rows for the account in the last windowMs milliseconds. */
export async function joinsInWindow(accountId: string, windowMs: number): Promise<number> {
  const since = new Date(Date.now() - windowMs).toISOString();
  const [row] = await db.select({ count: sql<number>`count(*)` })
    .from(actionLog)
    .where(and(eq(actionLog.accountId, accountId), eq(actionLog.action, 'JOIN'), gte(actionLog.createdAt, since)));
  return Number(row?.count ?? 0);
}

async function countActionsToday(accountId: string, actions: readonly string[]): Promise<number> {
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  const startIso = start.toISOString();
  const [row] = await db.select({ count: sql<number>`count(*)` })
    .from(actionLog)
    .where(and(eq(actionLog.accountId, accountId), inArray(actionLog.action, [...actions]), gte(actionLog.createdAt, startIso)));
  return Number(row?.count ?? 0);
}

/** Number of JOIN rows for the account since the start of the current UTC day. */
export async function joinsToday(accountId: string): Promise<number> {
  return countActionsToday(accountId, ['JOIN']);
}

/**
 * Sends today counted against one budget. Legacy kind-less 'SEND' rows count
 * toward both budgets: an upgrade mid-day is the only time they exist, and
 * over-counting pauses a campaign early rather than letting the account
 * exceed a cap.
 */
export async function sendsTodayForKind(accountId: string, kind: SendKind): Promise<number> {
  return countActionsToday(accountId, [SEND_ACTION[kind], 'SEND']);
}

/**
 * Total campaign sends today across both budgets, for rebalance load
 * balancing. Counts each row once, unlike the per-budget helpers.
 */
export async function sendsToday(accountId: string): Promise<number> {
  return countActionsToday(accountId, ALL_SEND_ACTIONS);
}

/**
 * Sends of any kind since an ISO instant. The hourly plan uses this to know how
 * much of the hour's goal is already spent; the goal is account-wide, so status
 * posts and group messages draw from the same count.
 */
export async function sendsSince(accountId: string, sinceIso: string): Promise<number> {
  const [row] = await db.select({ count: sql<number>`count(*)` })
    .from(actionLog)
    .where(and(eq(actionLog.accountId, accountId), inArray(actionLog.action, [...ALL_SEND_ACTIONS]), gte(actionLog.createdAt, sinceIso)));
  return Number(row?.count ?? 0);
}

/** createdAt of the account's newest JOIN row, or null when there is none. */
export async function lastJoinAt(accountId: string): Promise<string | null> {
  const [row] = await db.select({ createdAt: actionLog.createdAt })
    .from(actionLog)
    .where(and(eq(actionLog.accountId, accountId), eq(actionLog.action, 'JOIN')))
    .orderBy(desc(actionLog.createdAt))
    .limit(1);
  return row?.createdAt ?? null;
}
