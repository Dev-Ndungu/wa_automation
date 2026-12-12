# Multi-Account Campaigns & Onboarding Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make one message or status campaign split across every connected member account, and onboard fresh accounts from a shared invite-link pool with staged, randomized join pacing until they cover the main account’s groups.

**Architecture:** Extend the existing per-account runtimes, campaign shards, coordinator and join queue. Add an onboarding policy + link pool + auto-seeding join queue + stage/parity sweep; make campaign assignment membership-only with `UNCOVERED` targets; add dynamic rebalance, status-campaign splitting, a cross-account group cooldown, and the dashboard controls.

**Tech Stack:** Node 22, TypeScript, Fastify, Drizzle + SQLite (libsql), React/Vite, stock `@whiskeysockets/baileys` 7.0.0-rc14.

**Spec:** `docs/superpowers/specs/2026-11-26-multi-account-onboarding-design.md` (approved 2026-11-26). §13 is normative where it overrides earlier text.

## Global Constraints

- Branch: `multi-account-onboarding` (created from `group-status-campaigns`). Do not push; commits only.
- Onboarding policy is frozen in code; the operator can pause/resume, not edit caps/gaps at runtime.
- Staged caps: FRESH 5/day for 3 days; RAMP 10/day for 7 days; CATCH_UP randomized 20–50/day until parity/links exhausted; STEADY new 20/day trial; STEADY main 5/day. The daily number is a target and ceiling; joins are scheduled at planned times, not a delay redrawn every tick.
- Quiet blocks 1–2 per day of 60–180 minutes within 06:00–23:00 Africa/Nairobi; random fast/slow gaps.
- Invite links only; no add-participant API. Fresh admin links are cached in `group_invite_links`; the reference/main runtime fetches lazily, max 50/day and 1 per 2 s, 24 h TTL, with discovered links as fallback.
- Every account keeps its own 300/day send budget, session and cooldowns. A new `group_activity` row keyed by group JID enforces the per-group cooldown across accounts.
- Status campaigns are split; the status author is the sending account. Message and status campaigns both use the campaign shards.
- `targetAllGroups`, `autoAddJoinedGroups` and the reconcile run only on the owner shard / distribution level against the owner’s non-excluded groups; onboarding joins can never expand a campaign.
- Uncovered groups are stored as `campaign_targets.status='UNCOVERED'`; the campaign waits, never completes while any exist; the rebalance promotes them.
- Rebalance only moves `QUEUED`/`WAITING`; never `SENT`/`SENDING`/`CANCELLED`/`FAILED`. It creates a `RUNNING` destination shard only for a CONNECTED, campaign-enabled member; never inserts into a paused/stopped/completed shard.
- `campaign_enabled=false` keeps onboarding/joining but excludes new assignments and moves pending targets off the account.
- Migrations: `onboarding_state` is `STEADY` for `main`, `FRESH` for every other existing/new account. `join_queue.source` defaults `MANUAL`; remove the old `auto_added` cleanup.
- Do not break the Group Status feature or its tests (PR #2). Do not use the real `whatsapp-auth/` or `data/` DB in tests.
- Tests: `npm test --workspace=@wa-control/api`; one file: `cd apps/api && npx tsx --test src/path/file.test.ts`; typecheck/build: `npm run check`, `npm run build`.

## Review Focus

1. **A fresh account with zero groups joins from the shared pool.** It must seed only links it is not already in, respect pause/window/quiet/daily target, and record joins. Task 5/6 tests.
2. **A group no account covers stays visible and later sends.** `UNCOVERED` rows must not fail, complete the campaign, or get assigned to a non-member; a later join promotes them. Task 7/8/9 tests.
3. **A new account connects mid-campaign.** A shard is created and started for it; only pending targets move; a paused/stopped distribution is never a destination. Task 9 tests.
4. **A split status campaign posts once per group.** The cross-account cooldown must block a second account within the status/message cooldown; the author is the sending account. Task 8 tests.
5. **Onboarding joins must not expand a campaign.** Non-owner shards must not auto-add or reconcile their own extra groups. Task 8 tests.
6. **A 403/LOGGED_OUT pauses onboarding** and excludes the account from assignments; the main account stays at 5/day while new accounts trial 20/day. Task 5/9 tests.

---

## Task 1: Onboarding policy module

**Files:**
- Create: `apps/api/src/onboarding/policy.ts`
- Test: `apps/api/src/onboarding/policy.test.ts`

**Interfaces:**
- Produces:
```ts
export type OnboardingStage = 'FRESH' | 'RAMP' | 'CATCH_UP' | 'STEADY';
export type JoinPolicy = {
  dailyCap: number;
  burst: { limit: number; windowMinutes: number };
  gapSeconds: { min: number; max: number };
  quietBlocks: { count: [number, number]; minutes: [number, number] };
  dailyTarget?: { min: number; max: number };
};
export const ONBOARDING_STAGE_DAYS = { FRESH: 3, RAMP: 7 } as const;
export function policyFor(stage: OnboardingStage, isMain: boolean): JoinPolicy;
export function drawDailyTarget(policy: JoinPolicy, rng?: () => number): number;
export function drawQuietBlocks(policy: JoinPolicy, rng?: () => number): Array<{ startMinute: number; endMinute: number }>;
export function nextStage(stage: OnboardingStage, cleanDays: number): OnboardingStage;
```

- [ ] **Step 1: Write the failing tests**

```ts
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
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd apps/api && npx tsx --test src/onboarding/policy.test.ts`
Expected: FAIL — module missing.

- [ ] **Step 3: Implement the policy**

Use the §8.1/§13 table exactly: FRESH 5/day, 1 per 4 h, gaps 90–240 min, 1 quiet block 60–120 min; RAMP 10/day, 1 per 60 min, gaps 45–120 min, 1–2 blocks 60–120 min; CATCH_UP target 20–50, 1 per 10 min, gaps 15–90 min, 1–2 blocks 60–180 min; STEADY new 20/day, 1 per 20 min, gaps 25–75 min, 1–2 blocks 60–120 min; STEADY main 5/day, 1 per 5 h, gaps 2–4 h, no quiet blocks. `drawDailyTarget` uses an inclusive uniform draw; `drawQuietBlocks` picks 1 or 2 blocks, random start within 360–(1380-length), random length 60–180; `nextStage` advances only FRESH→RAMP→CATCH_UP and stops at STEADY.

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd apps/api && npx tsx --test src/onboarding/policy.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/onboarding/policy.ts apps/api/src/onboarding/policy.test.ts
git commit -m "feat: add the frozen onboarding join policy

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 2: Schema and migrations

**Files:**
- Modify: `apps/api/src/db/schema.ts`
- Modify: `apps/api/src/db/bootstrap.ts`
- Test: `apps/api/src/db/bootstrap.test.ts`

**Interfaces:**
- `whatsapp_accounts`: `onboardingState`, `onboardingStartedAt`, `onboardingStageChangedAt`, `onboardingPausedReason`, `referenceAccountId`, `campaignEnabled`.
- `groups`: `isAdmin`.
- `join_queue`: `source` (`MANUAL`/`ONBOARDING`).
- New `onboarding_daily`, `group_invite_links`, `group_activity`.
- `campaign_targets.status` accepts `UNCOVERED` (TS enum; the DB is text).

- [ ] **Step 1: Extend the bootstrap test**

Assert the new columns/tables and the state backfill:

```ts
assert.ok((await db.all<{ name: string }>(sql`PRAGMA table_info(whatsapp_accounts)`)).some((c) => c.name === 'onboarding_state'));
assert.ok((await db.all<{ name: string }>(sql`PRAGMA table_info(groups)`)).some((c) => c.name === 'is_admin'));
assert.ok((await db.all<{ name: string }>(sql`PRAGMA table_info(join_queue)`)).some((c) => c.name === 'source'));
for (const table of ['onboarding_daily', 'group_invite_links', 'group_activity']) {
  assert.ok((await db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type='table' AND name=${table}`)).length === 1);
}
const [main] = await db.all<{ onboarding_state: string }>(sql`SELECT onboarding_state FROM whatsapp_accounts WHERE id='main'`);
assert.equal(main.onboarding_state, 'STEADY');
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd apps/api && npx tsx --test src/db/bootstrap.test.ts`
Expected: FAIL — columns/tables missing.

- [ ] **Step 3: Implement schema and migrations**

Add the Drizzle columns/tables and idempotent bootstrap `ALTER TABLE`/`CREATE TABLE IF NOT EXISTS`. Backfill `onboarding_state='STEADY' WHERE id='main'` and `'FRESH'` for every other account. Add `source` default `'MANUAL'`; remove the `auto_added` cleanup block. `groups.is_admin` default false. `onboarding_daily` unique `(account_id, day)`; `group_invite_links` unique `(group_jid)`; `group_activity` PK `group_jid`. `campaign_targets` schema enum adds `UNCOVERED` (no SQL constraint change).

- [ ] **Step 4: Run the test and suite**

Run: `cd apps/api && npx tsx --test src/db/bootstrap.test.ts`
Expected: PASS.
Run: `npm test --workspace=@wa-control/api`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/db/schema.ts apps/api/src/db/bootstrap.ts apps/api/src/db/bootstrap.test.ts
git commit -m "feat: add onboarding and multi-account schema

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 3: Manager admin flag and join policy

**Files:**
- Modify: `apps/api/src/whatsapp/manager.ts`
- Test: `apps/api/src/whatsapp/manager.sync.test.ts` (new, temp DB)
- Test: `apps/api/src/whatsapp/joins.test.ts` (new, pure policy gate)

**Interfaces:**
- Consumes: Task 1 `JoinPolicy`.
- Produces:
  - `upsertGroups` accepts `participants?: Array<{ id: string; admin?: string | null }>` and stores `is_admin` for the account’s own participant.
  - `joinGroup(inviteCode: string, policy?: JoinPolicy): Promise<string>`.
- The default policy is the existing manual policy (5/day, 1/5 h, 2–4 h); the manual route keeps it.

- [ ] **Step 1: Write the failing tests**

`manager.sync.test.ts` sets `DATABASE_PATH` to a temp file, dynamic-imports bootstrap/client/manager, injects a fake socket whose `groupFetchAllParticipating` returns one group with the account as `superadmin`, calls `participatingGroupJids()`, and asserts the `groups.is_admin` row is 1. `joins.test.ts` tests a pure helper (or the manager with a fake socket) that a 6th join in a day under the FRESH policy is denied; the default policy allows 5.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd apps/api && npx tsx --test src/whatsapp/manager.sync.test.ts src/whatsapp/joins.test.ts`
Expected: FAIL — `is_admin` not written; `joinGroup` has no policy.

- [ ] **Step 3: Implement**

- In `upsertGroups`, after the metadata type extension, compute
  `isAdmin = participants?.some((p) => sameUser(p.id, me) && (p.admin === 'admin' || p.admin === 'superadmin')) ?? false`;
  insert `isAdmin`; update it when participants are present. Reset to false on a full sync when the field is present but no admin entry.
- `joinGroup`: gate with `policy.dailyCap`, `joinsInWindow(policy.burst)`, `requiredJoinDelaySeconds(lastJoinAt, policy.gapSeconds)`; default to the existing constants. `recordJoin` unchanged. The `joinQueue` serialization stays.
- Add a `joinPolicy` helper in `manager.ts` or reuse Task 1’s type.

- [ ] **Step 4: Run the tests and suite**

Run: `cd apps/api && npx tsx --test src/whatsapp/manager.sync.test.ts src/whatsapp/joins.test.ts`
Expected: PASS.
Run: `npm test --workspace=@wa-control/api`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/whatsapp/manager.ts apps/api/src/whatsapp/manager.sync.test.ts apps/api/src/whatsapp/joins.test.ts
git commit -m "feat: store group admin flags and accept join policies

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 4: Shared link pool

**Files:**
- Create: `apps/api/src/onboarding/link-pool.ts`
- Test: `apps/api/src/onboarding/link-pool.test.ts`

**Interfaces:**
```ts
export type PoolLink = {
  inviteUrl: string;
  inviteCode: string;
  groupJid: string | null;
  source: 'ADMIN' | 'DISCOVERED';
};
export function availableLinksFor(accountId: string, referenceAccountId: string): Promise<PoolLink[]>;
export function refreshAdminLinks(referenceAccountId: string, fetchLink: (jid: string) => Promise<string>, now?: Date): Promise<number>;
```
- `availableLinksFor` reads the reference account’s non-excluded groups, the cached `group_invite_links`, the reference account’s `discovered_links` (not ARCHIVED), dedupes by invite code, excludes groups already in the account’s `groups`, and excludes URLs already in that account’s `join_queue`.
- `refreshAdminLinks` fetches at most 50 links/day and one per 2 s, only for reference groups where `is_admin` is true and no cached link exists or the cached link is older than 24 h; upserts the cache; returns the count. The caller supplies the main manager’s `getGroupInviteLink`.

- [ ] **Step 1: Write the failing tests**

Insert two accounts, reference groups (one admin, one not), a cached link, and a discovered link; assert the pool includes the admin/discovered links, excludes the group the account is already in and queued URLs, and dedupes codes. Test `refreshAdminLinks` with a fake fetch: fetches only the admin group, respects the 50/day and 2 s floor (pass a controllable clock or assert the count only), and skips fresh cached links.

- [ ] **Step 2: Run: expected FAIL (module missing).**

- [ ] **Step 3: Implement the queries and the cache/rate limit.**

- [ ] **Step 4: Run the test and suite; expected PASS.**

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/onboarding/link-pool.ts apps/api/src/onboarding/link-pool.test.ts
git commit -m "feat: add the shared onboarding link pool

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 5: Onboarding service (state, seeding, stages, coverage)

**Files:**
- Create: `apps/api/src/onboarding/service.ts`
- Test: `apps/api/src/onboarding/service.test.ts`
- Modify: `apps/api/src/joins/service.ts`
- Test: `apps/api/src/joins/service.test.ts`

**Interfaces:**
```ts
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
  quietBlocks: Array<{ startMinute: number; endMinute: number }>;
  nextJoinAt: string | null;
};
export class OnboardingService {
  constructor(accountId: string, whatsapp: WhatsAppManager, joins: JoinQueueService, logger: FastifyBaseLogger);
  start(): void; stop(): void;
  pause(reason: string): Promise<void>; resume(): Promise<void>;
  snapshot(): Promise<OnboardingSnapshot>;
  sweep(): Promise<void>;      // stages, health, parity, seeding
}
```
- `JoinQueueService` gains `source`, `enqueueOnboarding(links)`, and `processNextDue(policy?: JoinPolicy)`.

- [ ] **Step 1: Write the failing tests**

- Daily state: a new FRESH account gets a `onboarding_daily` row with target 5, 1 quiet block; the row is not redrawn on a second call.
- Seeding: with a fake pool of 3 links and the account connected/window open/not quiet, `sweep()` enqueues `source='ONBOARDING'` rows; a second sweep does not duplicate; a paused account enqueues none.
- Stage: after 3 clean days (mock the stage change timestamp) the account moves FRESH→RAMP; after 7 more → CATCH_UP; when coverage reaches the reference groups → STEADY.
- Health: a `LOGGED_OUT`/403 status sets `onboarding_paused_reason` and the snapshot shows `pausedReason`.
- The manual join queue `enqueue` still writes `source='MANUAL'`; the onboarding queue respects the policy cap.

- [ ] **Step 2: Run: expected FAIL.**

- [ ] **Step 3: Implement** the `onboarding_daily` get/create with the Task 1 policy, the quiet/window/target check, the Task 4 pool seeding, the stage sweep (clean days, coverage/parity), the health pause, and the `JoinQueueService` onboarding source/policy.

- [ ] **Step 4: Run the tests and suite; expected PASS.**

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/onboarding/service.ts apps/api/src/onboarding/service.test.ts apps/api/src/joins/service.ts apps/api/src/joins/service.test.ts
git commit -m "feat: onboard fresh accounts from the shared pool

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 6: Wire onboarding into account runtimes

**Files:**
- Modify: `apps/api/src/accounts/service.ts`
- Modify: `apps/api/src/routes/accounts.ts`
- Test: `apps/api/src/accounts/service.campaigns.test.ts`

**Interfaces:**
- `AccountRuntime` gains `onboarding: OnboardingService`.
- `createRuntime` starts the onboarding sweep timer (unref’d) for non-main accounts.
- Account creation sets `onboarding_state='FRESH'`, `onboarding_started_at=now`, `reference_account_id='main'`; `main` remains STEADY.
- `accounts.list()` returns the onboarding fields.
- New routes: `POST /api/accounts/:id/onboarding/pause|resume`, `PATCH /api/accounts/:id/campaign-enabled`.

- [ ] **Step 1: Write the failing tests**

`AccountService.create('second')` writes `onboarding_state='FRESH'`, `reference_account_id='main'`; `list()` exposes the fields; the runtime starts onboarding (spy on `OnboardingService.prototype.start`); the pause route sets the reason; `campaign-enabled` toggles the column.

- [ ] **Step 2: Run: expected FAIL.**

- [ ] **Step 3: Implement** the runtime wiring, create defaults, list fields and routes.

- [ ] **Step 4: Run the test and suite; expected PASS.**

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/accounts/service.ts apps/api/src/routes/accounts.ts apps/api/src/accounts/service.campaigns.test.ts
git commit -m "feat: start onboarding for fresh accounts

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 7: Coordinator — membership-only assignment and uncovered groups

**Files:**
- Modify: `apps/api/src/campaigns/coordinator.ts`
- Modify: `apps/api/src/campaigns/service.ts`
- Test: `apps/api/src/campaigns/coordinator.test.ts`
- Test: `apps/api/src/campaigns/service.test.ts`

**Interfaces:**
```ts
export function assignTargets(
  targetJids: string[],
  participantIds: string[],
  memberships: Map<string, Set<string>>,
): { assigned: Map<string, string[]>; uncovered: string[] };
```
- `CampaignService` target status adds `UNCOVERED`; the worker ignores it; completion waits while any exists; the recurring reset excludes `UNCOVERED` and `CANCELLED`.

- [ ] **Step 1: Write the failing tests**

- `assignTargets` returns unshared groups in `uncovered`, never assigning them to a non-member.
- Creating a campaign with a group only one participant shares + one nobody shares creates the owner/participant targets and an `UNCOVERED` row; starting it leaves the campaign RUNNING (not COMPLETED) while the uncovered row exists; no send to the uncovered group.
- When a later shard member is added/rebalanced, the uncovered row promotes (Task 9).

- [ ] **Step 2: Run: expected FAIL.**

- [ ] **Step 3: Implement** the coordinator return shape and the `UNCOVERED` creation/completion/reset rules.

- [ ] **Step 4: Run the tests and suite; expected PASS.**

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/campaigns/coordinator.ts apps/api/src/campaigns/service.ts apps/api/src/campaigns/coordinator.test.ts apps/api/src/campaigns/service.test.ts
git commit -m "feat: membership-only assignment with uncovered targets

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 8: Campaign service — status split, cross-account cooldown, owner-only

**Files:**
- Create: `apps/api/src/campaigns/group-activity.ts`
- Modify: `apps/api/src/campaigns/service.ts`
- Test: `apps/api/src/campaigns/group-activity.test.ts`
- Test: `apps/api/src/campaigns/service.test.ts`

**Interfaces:**
```ts
export function lastGroupSend(groupJid: string): Promise<{ campaignAt: string | null; statusAt: string | null }>;
export async function recordGroupSend(groupJid: string, kind: 'MESSAGE' | 'STATUS', at: string): Promise<void>;
```
- The worker checks `lastGroupSend` with the account’s per-group cooldown; records both the account’s `groups.last_*` and `group_activity`.
- `addJoinedGroupToCampaigns` and the `targetAllGroups` reconcile run only when the campaign is single-account or the account is the `sourceAccountId` (owner).
- Status shards use the existing `sendGroupStatus`/community fallback; the status author is the shard account.

- [ ] **Step 1: Write the failing tests**

- Two accounts in the same group: after account A’s status send, account B’s status target is parked by `group_activity` and not sent within the cooldown.
- A non-owner account’s `targetAllGroups` reconcile does not add its own extra groups; the owner’s reconcile adds the owner’s new group.
- A group joined on a non-owner account with `autoAddJoinedGroups` is not added to the distributed campaign.
- A status campaign shard sends via `sendGroupStatus`; the author is the shard account; the community fallback still works.

- [ ] **Step 2: Run: expected FAIL.**

- [ ] **Step 3: Implement** `group-activity`, the worker cooldown, the owner-only guards, and the status shard behavior.

- [ ] **Step 4: Run the tests and suite; expected PASS.**

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/campaigns/group-activity.ts apps/api/src/campaigns/service.ts apps/api/src/campaigns/group-activity.test.ts apps/api/src/campaigns/service.test.ts
git commit -m "feat: split status campaigns and share group cooldowns

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 9: Account distribution, rebalance and shard lifecycle

**Files:**
- Modify: `apps/api/src/accounts/service.ts`
- Modify: `apps/api/src/campaigns/coordinator.ts`
- Test: `apps/api/src/accounts/service.campaigns.test.ts`

**Interfaces:**
- `createCampaign`: participants = owner + CONNECTED, healthy, campaign-enabled, RAMP+ member accounts; status campaigns split (remove the single-account guard); `assignTargets`; create shards; store uncovered on the owner shard; return `uncovered`.
- `updateCampaign`: same split; the status guard removed.
- `rebalanceDistribution(distributionId): Promise<{ moved: number; uncoveredPromoted: number }>`:
  - only `QUEUED`/`WAITING`; create/clone a `RUNNING` shard for a connected enabled member; promote `UNCOVERED` rows; never into PAUSED/STOPPED/COMPLETED; skip non-members.
- `campaignAction`: auto-start a status shard on ACCOUNT CONNECTED when the distribution is RUNNING.
- Route: `POST /api/campaigns/:id/rebalance`.

- [ ] **Step 1: Write the failing tests**

- Two connected member accounts: a status campaign creates two shards; the single-account guard is gone.
- A new account connects mid-campaign; rebalance creates a shard, moves only pending targets, and promotes an uncovered group it is now in.
- A paused/stopped shard is never a rebalance destination; SENT/SENDING rows don’t move.
- A disconnected status shard auto-starts on connect.
- `campaign_enabled=false` excludes the account from assignments and moves pending targets off it.

- [ ] **Step 2: Run: expected FAIL.**

- [ ] **Step 3: Implement** the participant filter, split, uncovered storage, rebalance/shard clone/auto-start, and route.

- [ ] **Step 4: Run the tests and suite; expected PASS.**

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/accounts/service.ts apps/api/src/campaigns/coordinator.ts apps/api/src/routes/campaigns.ts apps/api/src/accounts/service.campaigns.test.ts
git commit -m "feat: rebalance campaigns across connected accounts

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 10: Dashboard — onboarding, coverage and split campaigns

**Files:**
- Modify: `apps/web/src/main.tsx`
- Maybe modify: `apps/api/src/routes/groups.ts` (return `is_admin`; the select-all already returns all columns)
- Test: typecheck/build; manual.

**Interfaces:**
- `type Account` gains the onboarding fields; `type Group` gains `isAdmin`.
- A new **Accounts** page/tab lists each account: phone/status, stage, groups, coverage vs main, joins today/target, quiet blocks, pause/resume, campaign-enabled toggle, the trial banner.
- The campaign form shows participant accounts and per-account group counts, the uncovered/gap preview, the status-author note.
- The campaign card shows uncovered count, a **Rebalance now** button, and per-account progress.
- The groups page shows admin/community badges.

- [ ] **Step 1: Implement the types/state and the Accounts page.**

- [ ] **Step 2: Add the campaign participant/coverage preview, uncovered badge, rebalance button.**

- [ ] **Step 3: Run `npm run check` and `npm run build`; expected PASS.**

- [ ] **Step 4: Commit**

```bash
git add apps/web/src/main.tsx
git commit -m "feat: show onboarding and split coverage in the dashboard

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Task 11: Final verification

- [ ] **Step 1: Full suite/typecheck/build**

Run: `npm test`; `npm run check`; `npm run build`.
Expected: PASS.

- [ ] **Step 2: Boot migration check**

Run the bootstrap test and a temp-DB boot; confirm the new tables/columns and `main` STEADY/others FRESH.

- [ ] **Step 3: Report the rollout gates**

The staged pilot (FRESH 5/3d, RAMP 10/7d, CATCH_UP, STEADY 20 new, main 5) still requires the operator’s live account; no all-groups auto-join is started by this plan.
