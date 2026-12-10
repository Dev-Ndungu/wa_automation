import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { randomUUID } from 'node:crypto';
import { db, withBusyRetry } from '../db/client.js';
import { groupInviteLinks, joinQueue, whatsappAccounts } from '../db/schema.js';
import { deduplicateInviteLinks, extractInviteLinks } from '../scanner/extract.js';
import { joinsInWindow, joinsToday, lastJoinAt, millisecondsUntilDailyBudgetResets, millisecondsUntilJoinWindowOpens } from '../safety/limits.js';
import { dailyJoinGoal, policyFor, type JoinPolicy } from '../onboarding/policy.js';
import { recordInviteTarget } from '../onboarding/link-pool.js';
import type { WhatsAppManager } from '../whatsapp/manager.js';

const now = () => new Date().toISOString();
const TICK_MS = 60_000;
/**
 * A dead invite is not a join, but accepting it is still a request to
 * WhatsApp. A short randomized pause after a failed attempt keeps a run of
 * expired links from retrying on every minute tick.
 */
const FAILURE_BACKOFF_SECONDS = { min: 90, max: 240 };

export type JoinQueueEnqueueInput = { text?: unknown; links?: unknown };
export type QuietBlock = { startMinute: number; endMinute: number };

/**
 * A persistent, account-scoped queue of group invite links. The background
 * processor joins exactly one group at a time, gated by the account's
 * `JoinPolicy` (safety/limits.ts for the manual default; onboarding/policy.ts
 * for fresh accounts), including the daytime window, random gaps and quiet
 * blocks. Every item is durable, so a restart never loses queued links.
 */
export class JoinQueueService {
  private timer: NodeJS.Timeout | null = null;
  private processing = false;

  public constructor(
    private readonly whatsapp: WhatsAppManager,
    private readonly logger: FastifyBaseLogger,
    private readonly accountId = 'main',
  ) {}

  public start(): void {
    this.stop();
    this.timer = setInterval(() => void this.processNextDue(), TICK_MS);
    // The queue is a background service; a pending tick must never keep the
    // process (or a test runner) alive.
    this.timer.unref?.();
    void this.processNextDue();
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Parse pasted text and/or an explicit URL list into queued MANUAL rows. */
  public async enqueue(input: JoinQueueEnqueueInput): Promise<{ added: number; skipped: number; queued: number }> {
    const textParts: string[] = [];
    if (typeof input.text === 'string' && input.text.trim()) textParts.push(input.text);
    if (Array.isArray(input.links)) {
      for (const link of input.links) {
        if (typeof link === 'string' && link.trim()) textParts.push(link);
      }
    }
    const links = deduplicateInviteLinks(extractInviteLinks(textParts.join('\n')));
    if (!links.length) throw new Error('No valid WhatsApp group invite links found in that list.');

    const [positionRow] = await db.select({ max: sql<number | null>`MAX(${joinQueue.position})` })
      .from(joinQueue)
      .where(eq(joinQueue.accountId, this.accountId));
    let position = Number(positionRow?.max ?? -1) + 1;
    const createdAt = now();
    let added = 0;
    for (const link of links) {
      const inserted = await db.insert(joinQueue).values({
        id: randomUUID(),
        accountId: this.accountId,
        inviteUrl: link.inviteUrl,
        inviteCode: link.inviteCode,
        status: 'QUEUED',
        source: 'MANUAL',
        groupJid: null,
        errorMessage: null,
        position,
        createdAt,
        joinedAt: null,
        failedAt: null,
      }).onConflictDoNothing({ target: [joinQueue.accountId, joinQueue.inviteUrl] }).returning({ id: joinQueue.id });
      if (inserted.length) {
        added += 1;
        position += 1;
      }
    }
    const skipped = links.length - added;
    this.logger.info({ accountId: this.accountId, added, skipped }, 'Bulk join queue: links enqueued');

    const [queuedRow] = await db.select({ count: sql<number>`count(*)` }).from(joinQueue)
      .where(and(eq(joinQueue.accountId, this.accountId), eq(joinQueue.status, 'QUEUED')));
    return { added, skipped, queued: Number(queuedRow?.count ?? 0) };
  }

  /** Queue ONBOARDING links from the shared pool (deduped per account). */
  public async enqueueOnboarding(links: Array<{ inviteUrl: string; inviteCode: string }>): Promise<number> {
    if (links.length === 0) return 0;
    const [positionRow] = await db.select({ max: sql<number | null>`MAX(${joinQueue.position})` })
      .from(joinQueue)
      .where(eq(joinQueue.accountId, this.accountId));
    let position = Number(positionRow?.max ?? -1) + 1;
    const createdAt = now();
    let added = 0;
    for (const link of links) {
      const inserted = await db.insert(joinQueue).values({
        id: randomUUID(),
        accountId: this.accountId,
        inviteUrl: link.inviteUrl,
        inviteCode: link.inviteCode,
        status: 'QUEUED',
        source: 'ONBOARDING',
        groupJid: null,
        errorMessage: null,
        position,
        createdAt,
        joinedAt: null,
        failedAt: null,
      }).onConflictDoNothing({ target: [joinQueue.accountId, joinQueue.inviteUrl] }).returning({ id: joinQueue.id });
      if (inserted.length) {
        added += 1;
        position += 1;
      }
    }
    this.logger.info({ accountId: this.accountId, added }, 'Onboarding: links queued');
    return added;
  }

  /** True when an auto-join is queued but not yet joined — the pool may be empty. */
  public async hasPendingOnboarding(): Promise<boolean> {
    const [row] = await db.select({ id: joinQueue.id }).from(joinQueue)
      .where(and(eq(joinQueue.accountId, this.accountId), eq(joinQueue.status, 'QUEUED'), eq(joinQueue.source, 'ONBOARDING')))
      .limit(1);
    return Boolean(row);
  }

  /** How many auto-join rows are still waiting, so seeding can stay near the day's goal. */
  public async pendingOnboardingCount(): Promise<number> {
    const [row] = await db.select({ count: sql<number>`count(*)` }).from(joinQueue)
      .where(and(eq(joinQueue.accountId, this.accountId), eq(joinQueue.status, 'QUEUED'), eq(joinQueue.source, 'ONBOARDING')));
    return Number(row?.count ?? 0);
  }

  /**
   * Drop auto-join rows beyond `keep`, so an account never carries a
   * months-long backlog of links that would stop the pool preferring the
   * groups it still needs. Manual rows are never touched, and joined/failed
   * history is kept.
   */
  public async pruneOnboarding(keep: number): Promise<number> {
    const queued = await db.select({ id: joinQueue.id }).from(joinQueue)
      .where(and(eq(joinQueue.accountId, this.accountId), eq(joinQueue.status, 'QUEUED'), eq(joinQueue.source, 'ONBOARDING')))
      .orderBy(asc(joinQueue.position), asc(joinQueue.createdAt));
    const drop = queued.slice(Math.max(0, keep));
    if (drop.length === 0) return 0;
    await db.delete(joinQueue).where(inArray(joinQueue.id, drop.map((row) => row.id)));
    this.logger.info({ accountId: this.accountId, dropped: drop.length, kept: keep }, 'Onboarding: queue trimmed to the day goal');
    return drop.length;
  }

  public async list(policy: JoinPolicy = policyFor('STEADY', true)) {
    const items = await db.select().from(joinQueue)
      .where(eq(joinQueue.accountId, this.accountId))
      .orderBy(asc(joinQueue.position), asc(joinQueue.createdAt));
    const status = this.whatsapp.getStatus();
    const goal = dailyJoinGoal(policy, this.accountId);
    const joinedToday = await joinsToday(this.accountId);
    return {
      connected: status.state === 'CONNECTED',
      windowOpen: millisecondsUntilJoinWindowOpens() === 0,
      dailyGoal: goal,
      joinsToday: joinedToday,
      dailyLimitReached: joinedToday >= goal,
      estimatedNextJoinAt: await this.estimateNextJoinAt(policy),
      items,
    };
  }

  public async cancel(id: string) {
    const cancelled = await db.update(joinQueue).set({ status: 'CANCELLED', failedAt: now() })
      .where(and(eq(joinQueue.id, id), eq(joinQueue.accountId, this.accountId), eq(joinQueue.status, 'QUEUED')))
      .returning();
    return cancelled[0] ?? null;
  }

  public async clear(): Promise<number> {
    const pending = await db.select({ id: joinQueue.id }).from(joinQueue)
      .where(and(eq(joinQueue.accountId, this.accountId), eq(joinQueue.status, 'QUEUED')));
    if (pending.length) {
      await db.delete(joinQueue).where(and(eq(joinQueue.accountId, this.accountId), eq(joinQueue.status, 'QUEUED')));
    }
    return pending.length;
  }

  /** Join one due group, or do nothing when the account, window, quiet blocks, limits or pacing gate it. */
  public async processNextDue(
    policy: JoinPolicy = policyFor('STEADY', true),
    quietBlocks: QuietBlock[] = [],
  ): Promise<void> {
    // Serialize the whole gate-check-and-join. Two overlapping kicks must not
    // both pass the gates and attempt the same QUEUED row.
    if (this.processing) return;
    this.processing = true;
    try {
      await this.processNextDueLocked(policy, quietBlocks);
    } finally {
      this.processing = false;
    }
  }

  private async processNextDueLocked(policy: JoinPolicy, quietBlocks: QuietBlock[]): Promise<void> {
    // The operator pause must cover every path, including a manual queue kick
    // from the dashboard, not only the onboarding timer.
    const [account] = await db.select({ paused: whatsappAccounts.onboardingPausedReason }).from(whatsappAccounts)
      .where(eq(whatsappAccounts.id, this.accountId)).limit(1);
    if (account && account.paused !== null) return;
    if (this.whatsapp.getStatus().state !== 'CONNECTED') return;
    if (millisecondsUntilJoinWindowOpens() > 0) return;
    if (insideQuietBlocks(quietBlocks)) return;
    // The day's goal is drawn per account per East Africa day (10-20, or the
    // policy's own range while catching up), so each day has its own ceiling.
    if (await joinsToday(this.accountId) >= dailyJoinGoal(policy, this.accountId)) return;

    const next = await this.nextQueued();
    if (!next) return;
    if (await joinsInWindow(this.accountId, policy.burst.windowMinutes * 60_000) >= policy.burst.limit) return;
    const last = await lastJoinAt(this.accountId);
    if (last) {
      const target = policy.gapSeconds.min + Math.random() * (policy.gapSeconds.max - policy.gapSeconds.min);
      const elapsed = (Date.now() - Date.parse(last)) / 1_000;
      if (target - elapsed > 0) return;
    }
    const lastFailure = await this.lastFailedAt();
    if (lastFailure) {
      const backoff = FAILURE_BACKOFF_SECONDS.min
        + Math.random() * (FAILURE_BACKOFF_SECONDS.max - FAILURE_BACKOFF_SECONDS.min);
      const elapsed = (Date.now() - Date.parse(lastFailure)) / 1_000;
      // A clock behind a stored timestamp (a test clock, or a manual system
      // time change) must not park the queue forever.
      if (elapsed >= 0 && elapsed < backoff) return;
    }

    try {
      // The gap has already been enforced above; asking joinGroup to wait
      // again would double the effective pacing. Quiet blocks are still passed
      // so a wait that crosses into one is parked before the invite is used.
      const groupJid = await this.whatsapp.joinGroup(
        next.inviteCode,
        { ...policy, gapSeconds: { min: 0, max: 0 } },
        quietBlocks,
      );
      // The invite has already been accepted, so persist the result even if the
      // other account is committing a group sync at this instant; leaving the
      // row QUEUED would make the next sweep join the same group again.
      await withBusyRetry(() => db.update(joinQueue).set({ status: 'JOINED', groupJid, joinedAt: now(), errorMessage: null, failedAt: null })
        .where(and(eq(joinQueue.id, next.id), eq(joinQueue.accountId, this.accountId))));
      // A discovered link only reveals its group on accept; remembering it
      // lets later links for the same group be recognised as targets. The
      // join is already recorded, so this hint must never turn into a failure.
      if (!next.groupJid) {
        try {
          await recordInviteTarget(next.inviteCode, groupJid);
        } catch (error) {
          this.logger.warn({ err: error, inviteCode: next.inviteCode }, 'Could not remember the invited group');
        }
      }
      this.logger.info({ accountId: this.accountId, inviteCode: next.inviteCode, groupJid }, 'Bulk join queue: group joined');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not join this group.';
      // A revoked/expired invite must not be reused by every account for the
      // rest of its 24h cache life; drop it so the pool fetches a fresh link.
      if (this.isExpiredInviteError(message)) {
        await withBusyRetry(() => db.delete(groupInviteLinks).where(eq(groupInviteLinks.inviteUrl, next.inviteUrl)));
      }
      if (this.isRetryableJoinError(message)) {
        this.logger.warn({ accountId: this.accountId, inviteCode: next.inviteCode, err: error }, 'Bulk join queue: join deferred');
      } else {
        await withBusyRetry(() => db.update(joinQueue).set({ status: 'FAILED', errorMessage: message, failedAt: now() })
          .where(and(eq(joinQueue.id, next.id), eq(joinQueue.accountId, this.accountId))));
        this.logger.warn({ accountId: this.accountId, inviteCode: next.inviteCode, err: error }, 'Bulk join queue: join failed');
      }
    }
  }

  private async nextQueued() {
    const [row] = await db.select().from(joinQueue)
      .where(and(eq(joinQueue.accountId, this.accountId), eq(joinQueue.status, 'QUEUED')))
      .orderBy(asc(joinQueue.position), asc(joinQueue.createdAt))
      .limit(1);
    return row ?? null;
  }

  private async lastFailedAt(): Promise<string | null> {
    const [row] = await db.select({ failedAt: joinQueue.failedAt }).from(joinQueue)
      .where(and(eq(joinQueue.accountId, this.accountId), eq(joinQueue.status, 'FAILED')))
      .orderBy(desc(joinQueue.failedAt))
      .limit(1);
    return row?.failedAt ?? null;
  }

  private async estimateNextJoinAt(policy: JoinPolicy = policyFor('STEADY', true)): Promise<string | null> {
    if (!(await this.nextQueued())) return null;
    if (this.whatsapp.getStatus().state !== 'CONNECTED') return null;
    const candidates: number[] = [];
    if (await joinsToday(this.accountId) >= dailyJoinGoal(policy, this.accountId)) {
      candidates.push(Date.now() + millisecondsUntilDailyBudgetResets());
    }
    const windowMs = millisecondsUntilJoinWindowOpens();
    if (windowMs > 0) candidates.push(Date.now() + windowMs);
    const last = await lastJoinAt(this.accountId);
    if (last) {
      const target = policy.gapSeconds.min + Math.random() * (policy.gapSeconds.max - policy.gapSeconds.min);
      const elapsed = (Date.now() - Date.parse(last)) / 1_000;
      const remaining = Math.max(0, target - elapsed);
      if (remaining > 0) candidates.push(Date.now() + remaining * 1_000);
    }
    return new Date(Math.max(Date.now(), ...candidates)).toISOString();
  }

  private isRetryableJoinError(message: string): boolean {
    return /not connected|limit reached|try again|forbidden|403|not-authorized|reset|timed out|connection/i.test(message);
  }

  private isExpiredInviteError(message: string): boolean {
    // Only invite-specific failures invalidate the cached link; an account
    // 403/reset must stay retryable and must not burn the cache.
    return /item-not-found|gone|invite[^]*?(expired|revoked|invalid|not-found)/i.test(message);
  }
}

/** Minutes since midnight in the Africa/Nairobi send window. */
function eatMinutes(at = new Date()): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Nairobi', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(at);
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return value('hour') * 60 + value('minute');
}

export function insideQuietBlocks(blocks: QuietBlock[], at = new Date()): boolean {
  if (blocks.length === 0) return false;
  const minutes = eatMinutes(at);
  return blocks.some((block) => minutes >= block.startMinute && minutes < block.endMinute);
}

/** Milliseconds until the current quiet block ends (0 when outside one). */
export function millisecondsUntilQuietBlockEnds(blocks: QuietBlock[], at = new Date()): number {
  if (blocks.length === 0) return 0;
  const minutes = eatMinutes(at);
  const block = blocks.find((entry) => minutes >= entry.startMinute && minutes < entry.endMinute);
  return block ? (block.endMinute - minutes) * 60_000 : 0;
}
