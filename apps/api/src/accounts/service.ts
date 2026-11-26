import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNotNull } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { resolve } from 'node:path';
import { assignTargets, combineCampaignShards, withDistributionLock, type CampaignShardLike } from '../campaigns/coordinator.js';
import { CampaignService, type CampaignInput } from '../campaigns/service.js';
import { config } from '../config.js';
import { db } from '../db/client.js';
import { campaignSources, campaignTargets, campaigns as campaignTable, groups, sourceMessages, whatsappAccounts } from '../db/schema.js';
import { JoinQueueService } from '../joins/service.js';
import { OnboardingService } from '../onboarding/service.js';
import { ScannerService } from '../scanner/service.js';
import { sendsToday } from '../safety/limits.js';
import { WhatsAppManager } from '../whatsapp/manager.js';

type CampaignRow = typeof campaignTable.$inferSelect;
type RebalanceResult = { moved: number; uncoveredPromoted: number };
const ELIGIBLE_ONBOARDING_STATES = ['RAMP', 'CATCH_UP', 'STEADY'];

const MAIN_ACCOUNT_ID = 'main';
const ACTIVE_CAMPAIGN_STATUSES = ['DRAFT', 'QUEUED', 'RUNNING', 'PAUSED'];
const now = () => new Date().toISOString();

export type AccountRuntime = {
  id: string;
  scanner: ScannerService;
  whatsapp: WhatsAppManager;
  campaigns: CampaignService;
  joins: JoinQueueService;
  onboarding: OnboardingService | null;
};

export class AccountService {
  private runtimes = new Map<string, AccountRuntime>();
  private rebalanceTimer: NodeJS.Timeout | null = null;

  public constructor(private readonly logger: FastifyBaseLogger) {}

  public async initialize(): Promise<void> {
    const accounts = await db.select().from(whatsappAccounts);
    for (const account of accounts) {
      const runtime = this.createRuntime(account.id);
      await runtime.campaigns.recover();
      // Start whenever a session exists — live or recoverable from a local
      // backup — so an interrupted process or a cleared live folder does not
      // silently lose the pairing and force a new QR scan.
      if (runtime.whatsapp.hasSavedSession() || runtime.whatsapp.hasRecoverableSession()) {
        void runtime.whatsapp.start().catch((error: unknown) => {
          this.logger.warn({ err: error, accountId: account.id }, 'Unable to start WhatsApp connection on boot');
        });
      }
    }
    this.startRebalanceSweep();
  }

  /** Safety net: rebalance running distributions even without a connect event. */
  public startRebalanceSweep(): void {
    if (this.rebalanceTimer) return;
    this.rebalanceTimer = setInterval(() => {
      void this.rebalanceRunningDistributions().catch((error: unknown) => {
        this.logger.warn({ err: error }, 'Campaign rebalance sweep failed');
      });
    }, 600_000);
    this.rebalanceTimer.unref();
  }

  private async rebalanceRunningDistributions(): Promise<void> {
    // Include standalone campaigns: a campaign created while the only other
    // account was still FRESH/offline must gain a distribution when that
    // account becomes eligible.
    const rows = await db.select({ id: campaignTable.id, distributionId: campaignTable.distributionId }).from(campaignTable)
      .where(eq(campaignTable.status, 'RUNNING')).orderBy(asc(campaignTable.createdAt));
    const seen = new Set<string>();
    for (const row of rows) {
      const key = row.distributionId ?? row.id;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        await this.rebalanceCampaign(row.id);
      } catch (error) {
        this.logger.warn({ err: error, campaignId: row.id }, 'Unable to rebalance a running campaign');
      }
    }
  }

  /** An account came online: start its waiting status shards, then rebalance. */
  private async onAccountConnected(accountId: string): Promise<void> {
    const waiting = await db.select().from(campaignTable).where(and(
      eq(campaignTable.accountId, accountId),
      eq(campaignTable.deliveryMode, 'GROUP_STATUS'),
      inArray(campaignTable.status, ['DRAFT', 'QUEUED']),
    ));
    for (const shard of waiting) {
      if (!shard.distributionId) continue;
      if (!(await this.campaignShardEligible(accountId, shard.sourceAccountId ?? shard.accountId))) continue;
      const [running] = await db.select({ id: campaignTable.id }).from(campaignTable)
        .where(and(eq(campaignTable.distributionId, shard.distributionId), eq(campaignTable.status, 'RUNNING'))).limit(1);
      if (!running) continue;
      try {
        await (await this.get(accountId)).campaigns.start(shard.id);
      } catch (error) {
        this.logger.warn({ err: error, campaignId: shard.id, accountId }, 'Unable to auto-start a status shard');
      }
    }
    await this.rebalanceRunningDistributions();
  }

  public async list() {
    const accounts = await db.select().from(whatsappAccounts).orderBy(whatsappAccounts.createdAt);
    return Promise.all(accounts.map(async (account) => {
      const runtime = this.createRuntime(account.id);
      return {
        ...account,
        status: runtime.whatsapp.getStatus(),
        onboarding: runtime.onboarding ? await runtime.onboarding.snapshot() : null,
      };
    }));
  }

  public async create(nameInput: unknown) {
    if (typeof nameInput !== 'string' || !nameInput.trim() || nameInput.trim().length > 80) {
      throw new Error('Account name must be between 1 and 80 characters.');
    }
    const name = nameInput.trim();
    const [existing] = await db.select({ id: whatsappAccounts.id }).from(whatsappAccounts).where(eq(whatsappAccounts.name, name)).limit(1);
    if (existing) throw new Error('An account with this name already exists.');
    const id = randomUUID();
    const createdAt = now();
    await db.insert(whatsappAccounts).values({
      id, name, phone: null,
      onboardingState: 'FRESH', onboardingStartedAt: createdAt, onboardingStageChangedAt: createdAt,
      referenceAccountId: MAIN_ACCOUNT_ID, createdAt, updatedAt: createdAt,
    });
    const runtime = this.createRuntime(id);
    return {
      id, name, phone: null, createdAt, updatedAt: createdAt, status: runtime.whatsapp.getStatus(),
      onboarding: runtime.onboarding ? await runtime.onboarding.snapshot() : null,
    };
  }

  /** Enable/disable campaign assignments without stopping onboarding/joining. */
  public async updateCampaignEnabled(accountId: string, enabled: unknown): Promise<{ campaignEnabled: boolean }> {
    if (typeof enabled !== 'boolean') throw new Error('campaignEnabled must be true or false.');
    await this.get(accountId);
    await db.update(whatsappAccounts).set({ campaignEnabled: enabled, updatedAt: now() }).where(eq(whatsappAccounts.id, accountId));
    return { campaignEnabled: enabled };
  }

  public async get(accountId: string | undefined): Promise<AccountRuntime> {
    const id = accountId || MAIN_ACCOUNT_ID;
    const [account] = await db.select({ id: whatsappAccounts.id }).from(whatsappAccounts).where(eq(whatsappAccounts.id, id)).limit(1);
    if (!account) throw new Error('WhatsApp account not found. Select an available account.');
    return this.createRuntime(id);
  }

  // ---- Campaign distribution across accounts -------------------------------

  private async accountNames(): Promise<Map<string, string>> {
    const rows = await db.select({ id: whatsappAccounts.id, name: whatsappAccounts.name }).from(whatsappAccounts);
    return new Map(rows.map((row) => [row.id, row.name]));
  }

  private async shardRowsFor(id: string): Promise<Array<typeof campaignTable.$inferSelect>> {
    const [row] = await db.select().from(campaignTable).where(eq(campaignTable.id, id)).limit(1);
    if (!row) throw new Error('Campaign not found.');
    if (!row.distributionId) return [row];
    return db.select().from(campaignTable).where(eq(campaignTable.distributionId, row.distributionId)).orderBy(asc(campaignTable.createdAt));
  }

  /** Every campaign card across all accounts, with distributed shards merged. */
  public async listCampaigns(): Promise<CampaignShardLike[]> {
    const accounts = await db.select({ id: whatsappAccounts.id }).from(whatsappAccounts);
    const names = await this.accountNames();
    const all = (await Promise.all(accounts.map(async (account) => (await this.get(account.id)).campaigns.list()))).flat() as unknown as CampaignShardLike[];
    const byDistribution = new Map<string, CampaignShardLike[]>();
    const cards: CampaignShardLike[] = [];
    for (const campaign of all) {
      const distributionId = typeof campaign.distributionId === 'string' ? campaign.distributionId : null;
      if (!distributionId) { cards.push(campaign); continue; }
      const shards = byDistribution.get(distributionId) ?? [];
      shards.push(campaign);
      byDistribution.set(distributionId, shards);
    }
    for (const shards of byDistribution.values()) cards.push(combineCampaignShards(shards, names));
    return cards.sort((left, right) => String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? '')));
  }

  /** Full campaign detail plus the group list available while editing it. */
  public async getCampaign(id: string) {
    const rows = await this.shardRowsFor(id);
    const names = await this.accountNames();
    const details = (await Promise.all(rows.map(async (row) => (await this.get(row.accountId)).campaigns.get(row.id)))) as unknown as CampaignShardLike[];
    const campaign = rows.length === 1 && !rows[0].distributionId ? details[0] : combineCampaignShards(details, names);
    return { ...campaign, editGroups: await this.editGroupsFor(rows.map((row) => row.accountId)) };
  }

  /** Dry-run of the split for the campaign form: who gets how many, what is uncovered. */
  public async previewCampaign(ownerId: string, groupJids: string[]) {
    const jids = [...new Set(groupJids)];
    const participants = await this.eligibleParticipantIds(ownerId);
    const memberships = await this.membershipsFor(participants, jids);
    const { assigned, uncovered } = assignTargets(jids, participants, memberships);
    const names = await this.accountNames();
    return {
      participants: participants.map((id) => ({ id, name: names.get(id) ?? id, groups: assigned.get(id)?.length ?? 0 })),
      uncovered,
    };
  }

  /** Create the campaign on the owner and one shard per eligible member account. */
  public async createCampaign(ownerId: string, input: CampaignInput) {
    const owner = await this.get(ownerId);
    const plan = await owner.campaigns.plan(input, ownerId);
    // Message and status campaigns use the same shard model. Each status is
    // authored by the account that sends it; per-account budgets and cooldowns
    // still apply, and group_activity prevents a second contact too soon.
    const participants = await this.eligibleParticipantIds(ownerId);
    const memberships = await this.membershipsFor(participants, plan.groupJids);
    const distributionId = participants.length > 1 ? randomUUID() : null;
    const { assigned, uncovered } = assignTargets(plan.groupJids, participants, memberships);
    let firstShardId: string | null = null;
    let ownerShardId: string | null = null;
    for (const accountId of participants) {
      const targetJids = assigned.get(accountId) ?? [];
      // Uncovered groups live on the owner shard so the combined card reports
      // them; they are never sent until a member account covers them.
      const uncoveredJids = accountId === ownerId ? uncovered : [];
      if (targetJids.length === 0 && uncoveredJids.length === 0) continue;
      const shard = await (await this.get(accountId)).campaigns.createFromPlan(plan, targetJids, { distributionId, sourceAccountId: ownerId, uncoveredJids });
      if (accountId === ownerId) ownerShardId = shard.id;
      firstShardId ??= shard.id;
    }
    if (!firstShardId) throw new Error('No linked account is a member of the selected groups.');
    return this.getCampaign(ownerShardId ?? firstShardId);
  }

  /** Re-split an existing campaign and apply the plan to every shard. */
  public async updateCampaign(id: string, input: CampaignInput) {
    const [initial] = await db.select({ distributionId: campaignTable.distributionId }).from(campaignTable)
      .where(eq(campaignTable.id, id)).limit(1);
    if (!initial) throw new Error('Campaign not found.');
    const key = initial.distributionId ? `distribution:${initial.distributionId}` : `campaign:${id}`;
    return withDistributionLock(key, () => this.updateCampaignLocked(id, input));
  }

  private async updateCampaignLocked(id: string, input: CampaignInput) {
    const rows = await this.shardRowsFor(id);
    const distributionId = rows[0]?.distributionId ?? null;
    const sourceAccountId = await this.sourceAccountFor(input, rows[0].sourceAccountId ?? rows[0].accountId);
    const plan = await (await this.get(sourceAccountId)).campaigns.plan(input, sourceAccountId);

    // Groups already delivered (or in flight) anywhere in the split are done:
    // re-planning must never queue them again on another shard.
    const delivered = distributionId
      ? await db.select({ jid: campaignTargets.groupJid }).from(campaignTargets)
          .innerJoin(campaignTable, eq(campaignTargets.campaignId, campaignTable.id))
          .where(and(eq(campaignTable.distributionId, distributionId), inArray(campaignTargets.status, ['SENT', 'SENDING'])))
      : await db.select({ jid: campaignTargets.groupJid }).from(campaignTargets)
          .where(and(eq(campaignTargets.campaignId, id), inArray(campaignTargets.status, ['SENT', 'SENDING'])));
    const deliveredJids = new Set(delivered.map((row) => row.jid));
    const remainingJids = plan.groupJids.filter((jid) => !deliveredJids.has(jid));

    // A shard whose account was paused, disabled or sent back to FRESH is not
    // a participant any more; its pending work moves to eligible members.
    let participants: string[];
    if (distributionId) {
      const eligible = await this.eligibleParticipantIds(sourceAccountId);
      participants = rows.map((row) => row.accountId)
        .filter((accountId) => accountId === sourceAccountId || eligible.includes(accountId));
    } else {
      // A standalone campaign has one shard; it may send content owned by
      // another account, so assignment follows the shard's membership.
      participants = [rows[0].accountId];
    }
    const memberships = await this.membershipsFor(participants, remainingJids);
    const { assigned, uncovered } = assignTargets(remainingJids, participants, memberships);
    const uncoveredHostId = participants.includes(sourceAccountId) ? sourceAccountId : rows[0].accountId;

    let firstShardId: string | null = null;
    let sourceShardId: string | null = null;
    for (const row of rows) {
      const targetJids = assigned.get(row.accountId) ?? [];
      const uncoveredJids = row.accountId === uncoveredHostId ? uncovered : [];
      const service = (await this.get(row.accountId)).campaigns;
      if (row.accountId !== uncoveredHostId && targetJids.length === 0 && uncoveredJids.length === 0) {
        if (row.status === 'DRAFT' || row.status === 'QUEUED') {
          await service.delete(row.id);
        } else if (row.status === 'RUNNING' || row.status === 'PAUSED') {
          await service.stop(row.id);
        } else {
          // STOPPED/COMPLETED/FAILED shards keep their status but drop stale
          // pending rows (including UNCOVERED) without touching SENT history.
          await service.updateFromPlan(row.id, plan, [], sourceAccountId, []);
        }
        continue;
      }
      await service.updateFromPlan(row.id, plan, targetJids, sourceAccountId, uncoveredJids);
      if (row.accountId === sourceAccountId) sourceShardId = row.id;
      firstShardId ??= row.id;
    }
    if (!firstShardId) throw new Error('No linked account is a member of the selected groups.');
    return this.getCampaign(sourceShardId ?? firstShardId);
  }

  /** Apply one operator action to every shard of a campaign. */
  public async campaignAction(id: string, action: 'start' | 'run-now' | 'pause' | 'resume' | 'stop' | 'delete') {
    const rows = await this.shardRowsFor(id);
    const distributionId = rows[0]?.distributionId ?? null;
    const key = distributionId ? `distribution:${distributionId}` : `campaign:${id}`;
    return withDistributionLock(key, () => this.campaignActionLocked(rows, id, action));
  }

  private async campaignActionLocked(
    rows: Array<typeof campaignTable.$inferSelect>,
    id: string,
    action: 'start' | 'run-now' | 'pause' | 'resume' | 'stop' | 'delete',
  ) {
    for (const row of rows) {
      const service = (await this.get(row.accountId)).campaigns;
      const ownerId = row.sourceAccountId ?? row.accountId;
      try {
        if (action === 'delete') await service.delete(row.id);
        else if (action === 'start' && ['DRAFT', 'QUEUED', 'PAUSED'].includes(row.status)) {
          if (await this.campaignShardEligible(row.accountId, ownerId)) await service.start(row.id);
        } else if (action === 'run-now') {
          if (await this.campaignShardEligible(row.accountId, ownerId)) await service.runNow(row.id);
        } else if (action === 'pause' && row.status === 'RUNNING') await service.pause(row.id);
        else if (action === 'resume' && row.status === 'PAUSED') {
          if (await this.campaignShardEligible(row.accountId, ownerId)) await service.resume(row.id);
        } else if (action === 'stop' && ACTIVE_CAMPAIGN_STATUSES.includes(row.status)) await service.stop(row.id);
      } catch (error) {
        if (rows.length === 1) throw error;
        this.logger.warn({ err: error, campaignId: row.id, action }, 'A distributed campaign shard action failed');
      }
    }
    if (action === 'delete') return { deleted: id };
    return this.getCampaign(id);
  }

  public async stopAllCampaigns(): Promise<{ stopped: number }> {
    const accounts = await db.select({ id: whatsappAccounts.id }).from(whatsappAccounts);
    let stopped = 0;
    for (const account of accounts) {
      stopped += (await (await this.get(account.id)).campaigns.stopAll()).stopped;
    }
    return { stopped };
  }

  /** The owner is always allowed; other shards must be healthy and enabled. */
  private async campaignShardEligible(accountId: string, ownerId: string): Promise<boolean> {
    if (accountId === ownerId) return true;
    const [account] = await db.select({
      campaignEnabled: whatsappAccounts.campaignEnabled,
      onboardingPausedReason: whatsappAccounts.onboardingPausedReason,
      onboardingState: whatsappAccounts.onboardingState,
    }).from(whatsappAccounts).where(eq(whatsappAccounts.id, accountId)).limit(1);
    return Boolean(account && account.campaignEnabled && account.onboardingPausedReason === null
      && ELIGIBLE_ONBOARDING_STATES.includes(account.onboardingState));
  }

  // ---- Rebalance ----------------------------------------------------------

  /** Rebalance a campaign card (or any shard id) through its distribution. */
  public async rebalanceCampaign(id: string): Promise<RebalanceResult & { campaignId: string }> {
    const rows = await this.shardRowsFor(id);
    let distributionId = rows[0]?.distributionId ?? null;
    if (!distributionId) {
      const row = rows[0];
      if (!row || row.status !== 'RUNNING') return { moved: 0, uncoveredPromoted: 0, campaignId: id };
      // Serialize the standalone→distribution promotion so two connect/sweep
      // triggers cannot create two distributions for one campaign.
      distributionId = await withDistributionLock(`campaign:${row.id}`, async () => {
        const [fresh] = await db.select().from(campaignTable).where(eq(campaignTable.id, row.id)).limit(1);
        if (!fresh || fresh.status !== 'RUNNING') return null;
        if (fresh.distributionId) return fresh.distributionId;
        const ownerId = fresh.sourceAccountId ?? fresh.accountId;
        const eligible = await this.eligibleParticipantIds(ownerId);
        if (eligible.length <= 1) return null;
        const upgraded = randomUUID();
        await db.update(campaignTable).set({ distributionId: upgraded, sourceAccountId: ownerId }).where(eq(campaignTable.id, fresh.id));
        return upgraded;
      });
      if (!distributionId) return { moved: 0, uncoveredPromoted: 0, campaignId: id };
    }
    const result = await this.rebalanceDistribution(distributionId);
    const after = await db.select({ id: campaignTable.id, accountId: campaignTable.accountId, sourceAccountId: campaignTable.sourceAccountId })
      .from(campaignTable).where(eq(campaignTable.distributionId, distributionId));
    const owner = after.find((row) => row.accountId === (row.sourceAccountId ?? row.accountId)) ?? after[0];
    return { ...result, campaignId: owner?.id ?? id };
  }

  public async rebalanceDistribution(distributionId: string): Promise<RebalanceResult> {
    // Shared with edits, reconcile and auto-add so none of them can create a
    // cross-shard duplicate by interleaving a read-check-write.
    return withDistributionLock(`distribution:${distributionId}`, () => this.doRebalanceDistribution(distributionId));
  }

  private async doRebalanceDistribution(distributionId: string): Promise<RebalanceResult> {
    const shards = await db.select().from(campaignTable).where(eq(campaignTable.distributionId, distributionId)).orderBy(asc(campaignTable.createdAt));
    if (shards.length === 0) throw new Error('Campaign distribution not found.');
    const runningShards = shards.filter((shard) => shard.status === 'RUNNING');
    // Nothing moves while the distribution is paused or stopped.
    if (runningShards.length === 0) return { moved: 0, uncoveredPromoted: 0 };
    const ownerId = runningShards[0].sourceAccountId ?? runningShards[0].accountId;
    const ownerShard = shards.find((shard) => shard.accountId === ownerId) ?? runningShards[0];

    const accountRows = await db.select().from(whatsappAccounts);
    const eligible = new Set<string>();
    for (const account of accountRows) {
      if (!account.campaignEnabled || account.onboardingPausedReason !== null) continue;
      if (!ELIGIBLE_ONBOARDING_STATES.includes(account.onboardingState)) continue;
      const status = (await this.get(account.id)).whatsapp.getStatus();
      if (status.state !== 'CONNECTED' || status.error) continue;
      eligible.add(account.id);
    }
    if (eligible.size === 0) return { moved: 0, uncoveredPromoted: 0 };

    const shardByAccount = new Map(shards.map((shard) => [shard.accountId, shard]));
    const shardById = new Map(shards.map((shard) => [shard.id, shard]));
    const targets = await db.select().from(campaignTargets).where(inArray(campaignTargets.campaignId, shards.map((shard) => shard.id)));
    const memberships = await this.membershipsFor([...eligible], [...new Set(targets.map((target) => target.groupJid))]);

    // Load = pending work plus sends already made today, so a fresh account
    // with a full daily budget does not absorb extra targets.
    const loads = new Map<string, number>();
    for (const accountId of eligible) loads.set(accountId, await sendsToday(accountId));
    for (const target of targets) {
      if (target.status !== 'QUEUED' && target.status !== 'WAITING') continue;
      const accountId = shardById.get(target.campaignId)?.accountId;
      if (accountId && loads.has(accountId)) loads.set(accountId, (loads.get(accountId) ?? 0) + 1);
    }

    // Destinations are RUNNING shards only. A DRAFT/QUEUED shard may be used
    // but is started after the targets have moved; starting it first would let
    // its worker see an empty target list and complete before the move lands.
    // PAUSED/STOPPED/COMPLETED shards must be resumed by the operator first.
    const destinations = new Map<string, string | null>();
    const startLater = new Map<string, string>();
    const destinationFor = async (accountId: string): Promise<string | null> => {
      if (destinations.has(accountId)) return destinations.get(accountId)!;
      const existing = shardByAccount.get(accountId);
      let shardId: string | null = null;
      if (existing) {
        if (existing.status === 'RUNNING') shardId = existing.id;
        else if (existing.status === 'DRAFT' || existing.status === 'QUEUED') {
          shardId = existing.id;
          startLater.set(existing.id, accountId);
        }
      } else {
        const cloneId = await this.cloneShard(ownerShard, accountId);
        shardId = cloneId;
        startLater.set(cloneId, accountId);
      }
      destinations.set(accountId, shardId);
      return shardId;
    };

    const candidatesFor = (groupJid: string, excludeAccountId: string | null): string[] =>
      [...eligible]
        .filter((accountId) => accountId !== excludeAccountId && memberships.get(accountId)?.has(groupJid))
        .sort((left, right) => (loads.get(left) ?? 0) - (loads.get(right) ?? 0));

    let moved = 0;
    let uncoveredPromoted = 0;
    for (const target of targets) {
      if (target.status === 'UNCOVERED') {
        // The loop works from a snapshot; a duplicated uncovered row may have
        // been merged by an earlier iteration.
        const [current] = await db.select({ status: campaignTargets.status }).from(campaignTargets)
          .where(eq(campaignTargets.id, target.id)).limit(1);
        if (!current || current.status !== 'UNCOVERED') continue;
        let accountId: string | null = null;
        for (const candidate of candidatesFor(target.groupJid, null)) {
          if (await destinationFor(candidate)) { accountId = candidate; break; }
        }
        if (!accountId) continue;
        const destinationId = destinations.get(accountId)!;
        const [duplicate] = await db.select({ id: campaignTargets.id, status: campaignTargets.status }).from(campaignTargets)
          .where(and(eq(campaignTargets.campaignId, destinationId), eq(campaignTargets.groupJid, target.groupJid))).limit(1);
        if (duplicate) {
          // Merge into the destination row instead of inserting a second one.
          // A cancelled/uncovered copy becomes the one queued target; any
          // already-live copy simply retires the duplicate.
          if (duplicate.status === 'UNCOVERED' || duplicate.status === 'CANCELLED') {
            await db.update(campaignTargets).set({
              status: 'QUEUED', scheduledAt: null, sentAt: null, attemptCount: 0,
              errorMessage: null,
            }).where(eq(campaignTargets.id, duplicate.id));
            loads.set(accountId, (loads.get(accountId) ?? 0) + 1);
            uncoveredPromoted += 1;
          }
          await db.update(campaignTargets).set({
            status: 'CANCELLED', scheduledAt: null, errorMessage: 'Duplicate uncovered target retired.',
          }).where(eq(campaignTargets.id, target.id));
          continue;
        }
        await db.update(campaignTargets).set({
          campaignId: destinationId, status: 'QUEUED', scheduledAt: null, sentAt: null, errorMessage: null, attemptCount: 0,
        }).where(eq(campaignTargets.id, target.id));
        loads.set(accountId, (loads.get(accountId) ?? 0) + 1);
        uncoveredPromoted += 1;
        continue;
      }
      // Only pending targets move; SENT/SENDING/FAILED/CANCELLED stay put.
      if (target.status !== 'QUEUED' && target.status !== 'WAITING') continue;
      const sourceShard = shardById.get(target.campaignId);
      // A paused or stopped shard is frozen until the operator resumes it.
      if (!sourceShard || sourceShard.status !== 'RUNNING') continue;
      const sourceAccountId = sourceShard.accountId;
      const sourceHealthy = eligible.has(sourceAccountId) && Boolean(memberships.get(sourceAccountId)?.has(target.groupJid));
      const sourceLoad = loads.get(sourceAccountId) ?? 0;
      let accountId: string | null = null;
      for (const candidate of candidatesFor(target.groupJid, sourceAccountId)) {
        // Voluntary moves need a meaningfully lighter account. Mandatory moves
        // (source offline, disabled, FRESH, or no longer a member) accept the
        // least-loaded member regardless.
        if (sourceHealthy && !((loads.get(candidate) ?? 0) + 1 < sourceLoad)) break;
        if (await destinationFor(candidate)) { accountId = candidate; break; }
      }
      if (!accountId) continue;
      const destinationId = destinations.get(accountId)!;
      const [conflict] = await db.select({ id: campaignTargets.id }).from(campaignTargets)
        .where(and(eq(campaignTargets.campaignId, destinationId), eq(campaignTargets.groupJid, target.groupJid))).limit(1);
      if (conflict) continue;
      // Insert and remove in one transaction, and only if the source row is
      // still pending. If a worker claimed it SENDING in the meantime, the
      // destination copy is removed and the send stays on its original shard.
      const movedOk = await db.transaction(async (tx) => {
        const inserted = await tx.insert(campaignTargets).values({
          id: randomUUID(), campaignId: destinationId, groupJid: target.groupJid, groupName: target.groupName,
          position: target.position, status: target.status, scheduledAt: target.scheduledAt, sentAt: null,
          errorMessage: target.errorMessage, attemptCount: target.attemptCount,
        }).onConflictDoNothing().returning({ id: campaignTargets.id });
        if (inserted.length === 0) return false;
        const deleted = await tx.delete(campaignTargets)
          .where(and(eq(campaignTargets.id, target.id), inArray(campaignTargets.status, ['QUEUED', 'WAITING'])))
          .returning({ id: campaignTargets.id });
        if (deleted.length === 0) {
          await tx.delete(campaignTargets).where(eq(campaignTargets.id, inserted[0].id));
          return false;
        }
        return true;
      });
      if (!movedOk) continue;
      loads.set(sourceAccountId, Math.max(0, sourceLoad - 1));
      loads.set(accountId, (loads.get(accountId) ?? 0) + 1);
      moved += 1;
    }

    // Drop non-owner shards left with nothing to do; the owner shard stays as
    // the card even when it is empty (an all-uncovered campaign waits there).
    const remaining = await db.select({ campaignId: campaignTargets.campaignId }).from(campaignTargets)
      .where(inArray(campaignTargets.campaignId, shards.map((shard) => shard.id)));
    const counts = new Map<string, number>();
    for (const row of remaining) counts.set(row.campaignId, (counts.get(row.campaignId) ?? 0) + 1);
    for (const shard of shards) {
      if (shard.accountId === ownerId) continue;
      if ((counts.get(shard.id) ?? 0) > 0) continue;
      await db.delete(campaignTable).where(eq(campaignTable.id, shard.id));
    }
    // Only now wake the destination workers: their targets are in place.
    for (const [campaignId, accountId] of startLater) {
      const [shard] = await db.select({ status: campaignTable.status }).from(campaignTable)
        .where(eq(campaignTable.id, campaignId)).limit(1);
      if (!shard || (shard.status !== 'DRAFT' && shard.status !== 'QUEUED')) continue;
      try {
        await (await this.get(accountId)).campaigns.start(campaignId);
      } catch (error) {
        this.logger.warn({ err: error, accountId, campaignId, distributionId }, 'Unable to start a rebalanced campaign shard');
      }
    }
    return { moved, uncoveredPromoted };
  }

  /** Clone a shard's plan and source pool, not its targets or history. */
  private async cloneShard(ownerShard: CampaignRow, accountId: string): Promise<string> {
    const id = randomUUID();
    const createdAt = now();
    const sources = await db.select({ sourceMessageId: campaignSources.sourceMessageId, position: campaignSources.position })
      .from(campaignSources).where(eq(campaignSources.campaignId, ownerShard.id)).orderBy(asc(campaignSources.position));
    await db.insert(campaignTable).values({
      id, accountId, distributionId: ownerShard.distributionId ?? null,
      sourceAccountId: ownerShard.sourceAccountId ?? ownerShard.accountId,
      name: ownerShard.name, sourceMessageReference: ownerShard.sourceMessageReference,
      status: 'DRAFT', intervalSeconds: 0, intervalSecondsList: '[0]',
      dailyRunTime: ownerShard.dailyRunTime, nextRunAt: null, lastRunAt: null,
      scheduleConfig: ownerShard.scheduleConfig, autoAddJoinedGroups: ownerShard.autoAddJoinedGroups,
      shuffleOrder: ownerShard.shuffleOrder, deliveryMode: ownerShard.deliveryMode,
      targetAllGroups: ownerShard.targetAllGroups, createdAt, startedAt: null, completedAt: null,
    });
    for (const source of sources) {
      await db.insert(campaignSources).values({
        id: randomUUID(), campaignId: id, sourceMessageId: source.sourceMessageId,
        position: source.position, createdAt,
      });
    }
    return id;
  }

  private async eligibleParticipantIds(ownerId: string): Promise<string[]> {
    const accounts = await db.select().from(whatsappAccounts).orderBy(asc(whatsappAccounts.createdAt));
    const participants = [ownerId];
    for (const account of accounts) {
      if (account.id === ownerId) continue;
      if (!account.campaignEnabled) continue;
      if (account.onboardingPausedReason !== null) continue;
      if (!ELIGIBLE_ONBOARDING_STATES.includes(account.onboardingState)) continue;
      const runtime = await this.get(account.id);
      // Only a live connection can deliver its shard. A linked but offline
      // account joins future campaigns once it is back online.
      const status = runtime.whatsapp.getStatus();
      if (status.state !== 'CONNECTED' || status.error) continue;
      participants.push(account.id);
    }
    return participants;
  }

  /** Which selected groups each account is already a member of. */
  private async membershipsFor(accountIds: string[], groupJids: string[]): Promise<Map<string, Set<string>>> {
    const memberships = new Map<string, Set<string>>();
    await Promise.all(accountIds.map(async (accountId) => {
      if (groupJids.length === 0) { memberships.set(accountId, new Set()); return; }
      const rows = await db.select({ jid: groups.whatsappGroupJid }).from(groups)
        .where(and(eq(groups.accountId, accountId), eq(groups.isExcluded, false), inArray(groups.whatsappGroupJid, groupJids)));
      memberships.set(accountId, new Set(rows.map((row) => row.jid)));
    }));
    return memberships;
  }

  /** Groups available when editing, merged across every account in the split. */
  private async editGroupsFor(accountIds: string[]) {
    if (accountIds.length === 0) return [];
    const rows = await db.select({ jid: groups.whatsappGroupJid, name: groups.name, isExcluded: groups.isExcluded, communityParentJid: groups.communityParentJid })
      .from(groups).where(inArray(groups.accountId, accountIds));
    const byJid = new Map<string, { whatsappGroupJid: string; name: string; isExcluded: boolean; isScannerEnabled: boolean; communityParentJid: string | null }>();
    for (const row of rows) {
      const existing = byJid.get(row.jid);
      if (!existing) {
        byJid.set(row.jid, { whatsappGroupJid: row.jid, name: row.name, isExcluded: row.isExcluded, isScannerEnabled: true, communityParentJid: row.communityParentJid });
      } else {
        if (!existing.communityParentJid && row.communityParentJid) existing.communityParentJid = row.communityParentJid;
        if (!row.isExcluded) {
          existing.isExcluded = false;
          existing.name = row.name;
        }
      }
    }
    return [...byJid.values()].sort((left, right) => left.name.localeCompare(right.name));
  }

  /** Find the account that owns the source messages in an edit payload. */
  private async sourceAccountFor(input: CampaignInput, fallback: string): Promise<string> {
    const raw = input.sourceMessageIds !== undefined ? input.sourceMessageIds : input.sourceMessageId;
    const ids = Array.isArray(raw)
      ? raw.filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      : typeof raw === 'string' && raw.trim().length > 0 ? [raw.trim()] : [];
    if (ids.length === 0) return fallback;
    const rows = await db.select({ accountId: sourceMessages.accountId }).from(sourceMessages).where(inArray(sourceMessages.id, ids));
    const owners = [...new Set(rows.map((row) => row.accountId))];
    if (owners.length > 1) throw new Error('Campaign source messages must belong to one account.');
    if (owners.length === 1 && rows.length === ids.length) return owners[0];
    return fallback;
  }

  private createRuntime(accountId: string): AccountRuntime {
    const existing = this.runtimes.get(accountId);
    if (existing) return existing;
    const authDir = accountId === MAIN_ACCOUNT_ID
      ? config.WHATSAPP_AUTH_DIR
      : resolve(config.WHATSAPP_AUTH_DIR, '..', 'accounts', accountId);
    const scanner = new ScannerService(this.logger, accountId);
    const whatsapp = new WhatsAppManager(this.logger, scanner, authDir, accountId);
    const campaigns = new CampaignService(whatsapp, this.logger, accountId);
    const joins = new JoinQueueService(whatsapp, this.logger, accountId);
    // The main account keeps the manual join queue timer. A fresh account's
    // queue is driven by its onboarding sweep, which enforces the stage policy
    // and quiet blocks.
    const onboarding = accountId === MAIN_ACCOUNT_ID ? null : new OnboardingService(accountId, whatsapp, joins, this.logger, {
      reference: {
        accountId: MAIN_ACCOUNT_ID,
        fetchLink: (groupJid) => this.createRuntime(MAIN_ACCOUNT_ID).whatsapp.getGroupInviteLink(groupJid),
      },
    });
    const runtime = { id: accountId, scanner, whatsapp, campaigns, joins, onboarding };
    this.runtimes.set(accountId, runtime);
    whatsapp.subscribe((status) => {
      if (status.state !== 'CONNECTED') return;
      void this.onAccountConnected(accountId).catch((error: unknown) => {
        this.logger.warn({ err: error, accountId }, 'Account connect campaign handling failed');
      });
    });
    whatsapp.subscribeGroupJoined(() => {
      void this.rebalanceRunningDistributions().catch((error: unknown) => {
        this.logger.warn({ err: error, accountId }, 'Group-join campaign rebalance failed');
      });
    });
    if (onboarding) onboarding.start();
    else joins.start();
    return runtime;
  }
}
