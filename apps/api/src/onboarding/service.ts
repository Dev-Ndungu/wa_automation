import { and, eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { randomUUID } from 'node:crypto';
import { db } from '../db/client.js';
import { groups, onboardingDaily, whatsappAccounts } from '../db/schema.js';
import { joinsToday } from '../safety/limits.js';
import { insideQuietBlocks, type JoinQueueService, type QuietBlock } from '../joins/service.js';
import { availableLinksFor, refreshAdminLinks, resolveInviteTargets, type PoolLink } from './link-pool.js';
import { dailyJoinGoal, drawQuietBlocks, eastAfricaDay, nextStage, policyFor, type OnboardingStage } from './policy.js';
import type { WhatsAppManager, WhatsAppStatus } from '../whatsapp/manager.js';

export type OnboardingReference = { accountId: string; fetchLink: (groupJid: string) => Promise<string> };
export type OnboardingOptions = { reference?: OnboardingReference; now?: () => Date; rng?: () => number };

export type OnboardingSnapshot = {
  stage: OnboardingStage;
  pausedReason: string | null;
  campaignEnabled: boolean;
  groups: number;
  referenceGroups: number;
  covered: number;
  uncovered: string[];
  joinsToday: number;
  dailyTarget: number;
  quietBlocks: QuietBlock[];
  nextJoinAt: string | null;
};

const SWEEP_STALL_MS = 5 * 60_000;

/**
 * Per-account onboarding: the daily join target/quiet blocks, pool seeding,
 * stage transitions (FRESH→RAMP→CATCH_UP→STEADY), parity with the reference
 * account, and the health pause. The sweep runs on the account runtime's
 * unref'd timer; the join queue itself still enforces the policy.
 */
export class OnboardingService {
  private timer: NodeJS.Timeout | null = null;
  private sweepingSince: number | null = null;
  private readonly reference?: OnboardingReference;
  private readonly now: () => Date;
  private readonly rng: () => number;

  public constructor(
    private readonly accountId: string,
    private readonly whatsapp: WhatsAppManager,
    private readonly joins: JoinQueueService,
    private readonly logger: FastifyBaseLogger,
    options: OnboardingOptions = {},
  ) {
    this.reference = options.reference;
    this.now = options.now ?? (() => new Date());
    this.rng = options.rng ?? Math.random;
  }

  public start(): void {
    this.stop();
    this.timer = setInterval(() => {
      void this.sweep().catch((error: unknown) => {
        this.logger.warn({ err: error, accountId: this.accountId }, 'Onboarding sweep failed');
      });
    }, 60_000);
    this.timer.unref?.();
    void this.sweep().catch((error: unknown) => {
      this.logger.warn({ err: error, accountId: this.accountId }, 'Initial onboarding sweep failed');
    });
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public async sweep(): Promise<void> {
    // A sweep may await a long quiet-block wait; the 60s timer must not start
    // an overlapping sweep for the same account. A wedged call (a WhatsApp
    // query that never settles) must not stall onboarding forever, so a sweep
    // that has not finished after SWEEP_STALL_MS is abandoned and retried.
    const started = Date.now();
    if (this.sweepingSince !== null && started - this.sweepingSince < SWEEP_STALL_MS) return;
    this.sweepingSince = started;
    try {
      await this.sweepOnce();
    } finally {
      if (this.sweepingSince === started) this.sweepingSince = null;
    }
  }

  private async sweepOnce(): Promise<void> {
    const account = await this.account();
    if (!account) return;
    const status = this.whatsapp.getStatus();
    if (account.onboardingPausedReason === null && this.isRefused(status)) {
      await this.pause('The account was refused or logged out; onboarding is paused until it is relinked and healthy.');
      return;
    }
    if (account.onboardingPausedReason !== null || status.state !== 'CONNECTED') return;

    const stage = await this.advanceStage(account);
    const daily = await this.dailyState(stage);
    if (this.reference) {
      try {
        await refreshAdminLinks(this.reference.accountId, this.reference.fetchLink, this.now());
      } catch (error) {
        this.logger.warn({ err: error, accountId: this.accountId }, 'Onboarding: admin link refresh failed');
      }
    }

    const coverage = await this.coverage();
    let pool = await this.pool();
    const pendingOnboarding = await this.joins.hasPendingOnboarding();
    if (stage === 'CATCH_UP') {
      // An empty pool can simply mean every remaining link is already queued;
      // catch-up is only finished when nothing is left to join.
      if (coverage.missing.length === 0 || (pool.length === 0 && !pendingOnboarding)) {
        await this.setState('STEADY');
        return;
      }
    }

    const policy = policyFor(stage, this.accountId === 'main');
    const joinedToday = await joinsToday(this.accountId);
    const remaining = Math.max(0, daily.target - joinedToday);
    if (remaining === 0) return;
    if (insideQuietBlocks(daily.quietBlocks, this.now())) return;

    // The queue only ever holds what this day still needs. A backlog from an
    // older build (or a day with a higher goal) would otherwise stop the pool
    // from choosing target groups, so it is rebuilt from the current pool.
    const pending = await this.joins.pendingOnboardingCount();
    let queued = pending;
    if (pending > remaining) {
      await this.joins.pruneOnboarding(0);
      queued = 0;
    }

    const needed = remaining - queued;
    if (needed > 0) {
      // Resolving a link is a WhatsApp query of its own, so it only happens
      // when the queue cannot cover the day with the target groups it knows.
      if (this.reference && pool.filter((link) => link.target).length < needed) {
        try {
          await resolveInviteTargets(this.accountId, this.reference.accountId, (inviteCode) => this.whatsapp.getInviteInfo(inviteCode), this.now());
          pool = await this.pool();
        } catch (error) {
          this.logger.warn({ err: error, accountId: this.accountId }, 'Onboarding: invite resolution failed');
        }
      }
      const picks = this.pickLinks(pool, needed);
      if (picks.length > 0) await this.joins.enqueueOnboarding(picks);
    }
    // Always drive the queue: once the whole pool has been seeded the pool is
    // empty, but the queued joins still need to be processed.
    await this.joins.processNextDue(policy, daily.quietBlocks);
  }

  /**
   * Fill the day's remaining joins with target groups first (admin links and
   * discovered links resolved to a reference group), then any other usable
   * discovered link. The fallback is deliberate: the operator asked for a
   * 10-20 join day even when no target group link is left.
   */
  private pickLinks(pool: PoolLink[], needed: number): PoolLink[] {
    const targeted = pool.filter((link) => link.target);
    const other = pool.filter((link) => !link.target);
    return [...targeted, ...other].slice(0, needed);
  }

  public async pause(reason: string): Promise<void> {
    await db.update(whatsappAccounts).set({ onboardingPausedReason: reason, updatedAt: this.now().toISOString() })
      .where(eq(whatsappAccounts.id, this.accountId));
  }

  public async resume(): Promise<void> {
    await db.update(whatsappAccounts).set({ onboardingPausedReason: null, updatedAt: this.now().toISOString() })
      .where(eq(whatsappAccounts.id, this.accountId));
  }

  public async snapshot(): Promise<OnboardingSnapshot> {
    const account = await this.account();
    if (!account) throw new Error('Account not found.');
    const stage = account.onboardingState as OnboardingStage;
    const daily = await this.dailyState(stage);
    const coverage = await this.coverage();
    const queue = await this.joins.list(policyFor(stage, this.accountId === 'main'));
    return {
      stage,
      pausedReason: account.onboardingPausedReason,
      campaignEnabled: account.campaignEnabled,
      groups: coverage.accountGroups,
      referenceGroups: coverage.referenceGroups,
      covered: coverage.covered,
      uncovered: coverage.missing,
      joinsToday: await joinsToday(this.accountId),
      dailyTarget: daily.target,
      quietBlocks: daily.quietBlocks,
      nextJoinAt: queue.estimatedNextJoinAt,
    };
  }

  private async account() {
    const [account] = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.id, this.accountId)).limit(1);
    return account;
  }

  private async advanceStage(account: typeof whatsappAccounts.$inferSelect): Promise<OnboardingStage> {
    const current = account.onboardingState as OnboardingStage;
    const since = Date.parse(account.onboardingStageChangedAt ?? account.onboardingStartedAt ?? account.createdAt);
    const cleanDays = Number.isFinite(since) ? Math.floor((this.now().getTime() - since) / 86_400_000) : 0;
    const next = nextStage(current, cleanDays);
    if (next !== current) {
      const changedAt = this.now().toISOString();
      await db.update(whatsappAccounts).set({ onboardingState: next, onboardingStageChangedAt: changedAt, updatedAt: changedAt })
        .where(eq(whatsappAccounts.id, this.accountId));
      return next;
    }
    return current;
  }

  private async setState(state: OnboardingStage): Promise<void> {
    const changedAt = this.now().toISOString();
    await db.update(whatsappAccounts).set({ onboardingState: state, onboardingStageChangedAt: changedAt, updatedAt: changedAt })
      .where(eq(whatsappAccounts.id, this.accountId));
  }

  private async dailyState(stage: OnboardingStage): Promise<{ target: number; quietBlocks: QuietBlock[] }> {
    const day = eastAfricaDay(this.now());
    const policy = policyFor(stage, this.accountId === 'main');
    // The day's goal always comes from the frozen policy, never from the stored
    // row: the row is a record for the dashboard, so a policy or stage change
    // takes effect the same day instead of waiting for the next one.
    const target = dailyJoinGoal(policy, this.accountId, day);
    const [existing] = await db.select().from(onboardingDaily)
      .where(and(eq(onboardingDaily.accountId, this.accountId), eq(onboardingDaily.day, day))).limit(1);
    if (existing) {
      if (existing.dailyTarget !== target) {
        await db.update(onboardingDaily).set({ dailyTarget: target }).where(eq(onboardingDaily.id, existing.id));
      }
      // Quiet blocks stay as drawn: they are the day's human-looking pauses,
      // not a limit a policy change should move.
      return { target, quietBlocks: JSON.parse(existing.quietBlocks) as QuietBlock[] };
    }
    const quietBlocks = drawQuietBlocks(policy, this.rng);
    await db.insert(onboardingDaily).values({
      id: randomUUID(), accountId: this.accountId, day, dailyTarget: target,
      quietBlocks: JSON.stringify(quietBlocks), joinedCount: 0, createdAt: this.now().toISOString(),
    });
    return { target, quietBlocks };
  }

  private async coverage(): Promise<{ referenceGroups: number; accountGroups: number; covered: number; missing: string[] }> {
    const referenceAccountId = this.reference?.accountId ?? 'main';
    const reference = await db.select({ jid: groups.whatsappGroupJid }).from(groups)
      .where(and(eq(groups.accountId, referenceAccountId), eq(groups.isExcluded, false)));
    const own = await db.select({ jid: groups.whatsappGroupJid }).from(groups)
      .where(eq(groups.accountId, this.accountId));
    const ownSet = new Set(own.map((row) => row.jid));
    const missing = reference.map((row) => row.jid).filter((jid) => !ownSet.has(jid));
    return { referenceGroups: reference.length, accountGroups: own.length, covered: reference.length - missing.length, missing };
  }

  private async pool() {
    return this.reference ? availableLinksFor(this.accountId, this.reference.accountId) : [];
  }

  private isRefused(status: WhatsAppStatus): boolean {
    return status.state === 'LOGGED_OUT'
      || (status.state === 'DISCONNECTED' && /403|forbidden|refused/i.test(status.error ?? ''));
  }

}
