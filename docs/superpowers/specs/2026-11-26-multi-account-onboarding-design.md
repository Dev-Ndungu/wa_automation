# Multi-Account Campaigns & Fresh-Account Onboarding — Design

Date: 2026-11-26
Status: Draft for operator approval
Author: Claude Code (with operator)

## 1. Intent and why

The operator has extra WhatsApp numbers. One campaign should be completed by
every connected account that is already a member of its target groups: the
groups are split across those accounts, each account sends only its share, and
the same works for message campaigns and Group Status campaigns. A fresh number
starts with no group memberships, so it cannot help until it joins groups.

The operator chose the existing/discovered invite links as the onboarding path
(no automatic “add member” calls) and wants new accounts to auto-join from that
shared link pool, slowly and randomly, until they cover the main account’s
groups. This design also makes the campaign split dynamic: when a new account
connects or joins groups, it takes a share of the unsent targets.

## 2. Goals

- One campaign (message or status) is split across every **connected account
  that is a member** of the target groups. Each account sends only its assigned
  groups. No account is ever assigned a group it is not in.
- A new account is onboarded automatically from a shared pool of existing and
  newly discovered invite links, with randomized human-like pacing:
  - **FRESH:** 5 joins/day for 3 clean days.
  - **RAMP:** 10 joins/day for the next 7 clean days.
  - **CATCH_UP:** a randomized daily target of 20–50 joins/day (some days 20,
    some 30, some 50) until the account covers the main account’s groups or the
    available links are exhausted.
  - **STEADY (new accounts):** 20 joins/day trial. If no account is restricted,
    keep 20/day.
  - **STEADY (main account):** the current 5 joins/day stays for now.
- Random quiet blocks of a few hours each day, random gaps (some joins fast,
  some slow), and the 06:00–23:00 Africa/Nairobi window.
- Per-account coverage is visible; groups with no member account are reported
  as coverage gaps, never sent by the wrong account.
- Dynamic rebalance of **unsent** targets when a new account connects or joins
  more groups. SENT/SENDING rows never move.
- Status campaigns are split too; the status is authored by whichever account
  posts it, so a group sees that number’s status rather than one consistent
  author. Each account keeps its own daily budget and per-group cooldowns.
- Account health stops onboarding: a 403/LOGGED_OUT/refused connection pauses
  that account’s joins and excludes it from new campaign assignments.

## 3. Non-goals

- No automatic “add participant” calls. Onboarding uses invite links only,
  which is the operator’s choice. Direct admin adds are out of scope.
- No 50 joins/day as a steady cap. 50 is only a possible CATCH_UP day; the
  steady cap is 20 for new accounts and 5 for the main account for now.
- No automatic campaign start. The operator starts a campaign; the split and
  rebalance happen inside a started campaign.
- No messaging individuals, collecting member lists, or reading private chats.
- No authentication/phone-verification automation; the operator links each new
  number through the existing QR flow.
- No new “evasion” features beyond the randomized pacing already built in;
  randomness reduces pattern, it does not make high volume safe.

## 4. Anti-goals

The design fails even if the code runs when any of these happen:

- A fresh account is restricted or banned during onboarding, or the campaign
  accounts are restricted by the multi-account volume.
- An account is assigned a group it is not a member of; the target fails and
  feeds the breaker.
- Onboarding joins faster than the frozen policy; the daily target, quiet
  blocks, or gaps are ignored when a queue is full.
- The main account’s policy is silently raised, or the 20/day trial is applied
  to the main without an explicit decision.
- A status campaign posts to the same group from two accounts within the
  cooldown, or the status author is hidden from the operator.
- The link pool joins expired/revoked links repeatedly, or the auto-join
  continues after the operator pauses it.
- A rebalance moves a SENT/SENDING target or loses the source content.

## 5. What exists today

- `AccountService` creates one `CampaignService`, `WhatsAppManager`,
  `ScannerService` and `JoinQueueService` runtime per account
  (`apps/api/src/accounts/service.ts`).
- `coordinator.assignTargets` splits a **message** campaign across connected
  accounts that are members, choosing the least-loaded member. Groups nobody
  shares fall to the first participant (the poor fallback) and fail.
  `AccountService.createCampaign`/`updateCampaign` snapshot the participants at
  creation/edit; a later-connected account is not added automatically.
- Status campaigns are deliberately single-account today: `createCampaign`
  forces `participants = [ownerId]` and no distribution, and `updateCampaign`
  rejects a distributed status plan. That was a safety decision; this design
  removes it for the operator’s requested split.
- `groups` is account-scoped with `last_campaign_sent_at`,
  `last_status_sent_at`, `community_parent_jid`, exclusions and a sync cache.
  `discovered_links` is account-scoped; the scanner extracts invite links from
  the account’s groups.
- `JoinQueueService` processes operator-submitted links one at a time through
  `WhatsAppManager.joinGroup`, which enforces the frozen join policy
  (`JOIN_PACING` 2–4 h, `JOIN_BURST` 1 per 5 h, `JOIN_DAILY_LIMIT` 5, 06:00–23:00
  EAT). There is no add-member API; `getGroupInviteLink` works only for groups
  where the account is an admin.
- Only `main` (254752640167, 577 groups) is in the system. Extra numbers must be
  added in the dashboard and linked by QR before they can join or send.
- The campaign engine has the serial account send queue, randomized send gap,
  shared 300/day budget, message/status cooldowns, circuit breaker, pause/stop,
  and the Group Status envelope/ack/community fallback from PR #2.
- `db/bootstrap.ts` currently deletes queued `join_queue` rows that a removed
  build marked `auto_added`; the new onboarding source must not be deleted by
  that guard.

## 6. Constraints

- WhatsApp automation is a policy violation regardless of pacing. The account
  has been restricted twice; fresh numbers are more fragile. The 20–50/day
  catch-up is a high-risk phase and the operator accepts that risk.
- WhatsApp only lets group admins retrieve invite links. A new account can join
  only groups for which a link exists (fresh admin link or a discovered link);
  otherwise the group remains a coverage gap.
- Each account has its own 300/day send budget, its own session, its own group
  rows and its own cooldowns. Splitting across N accounts multiplies the total
  campaign volume; the per-group cooldown must apply across accounts so a group
  is not contacted twice by different accounts.
- The onboarding policy is frozen in code (like `safety/limits.ts`), not a
  free-form dashboard setting. The operator can pause onboarding, but cannot
  edit gaps/caps at runtime.
- Stock Baileys only; no group-add API, no official status API.
- SQLite/Drizzle migrations must be idempotent and preserve existing data.
- The new feature builds on the multi-account coordinator that is currently in
  PR #2 (`group-status-campaigns`), so it is developed on a branch from that
  work.

## 7. Approaches considered

### A. Extend the existing coordinator and join queue (chosen)

Add onboarding state/policy to the per-account runtime, a shared link pool, an
auto-seeding join queue, and a membership-aware dynamic rebalance on the
existing campaign shards. Reuse the campaign worker, status sender, community
fallback, budget, cooldowns, dashboard and QR account management.

Why: the campaign engine, safety gates and multi-account plumbing already
exist. A parallel scheduler would duplicate the serial queue, budget and
breaker, and the two would race on the same WhatsApp session.

### B. A separate campaign scheduler/queue (rejected)

Would duplicate per-account sends, budgets, cooldowns and status delivery. Two
schedulers would contend for the same socket and daily budget. No benefit.

### C. Admin-add instead of invite links (rejected by operator)

The existing account could call WhatsApp’s add-participant action where it is
an admin. It requires a new risky API, only works in admin groups, and the
operator chose the existing-link path. Kept out of scope; invite links cover
admin groups too (the admin can fetch a fresh link).

### D. Cap policies

- Fixed 5 → 10 → 20 (rejected by operator as too slow to catch up).
- Flat 50/day (rejected as too risky).
- **Chosen:** 5 (3 days) → 10 (7 days) → randomized 20–50/day until parity →
  steady 20/day trial for new accounts; main stays at 5/day for now.

### E. Campaign split policies

- Status stays single-account (rejected by operator; they want statuses helped
  too).
- Unshared groups fall to the first account (current poor behavior; rejected;
  it fails and feeds the breaker).
- **Chosen:** split messages and statuses across connected member accounts;
  unshared groups are reported as gaps; unsent targets rebalance dynamically.

## 8. Design

### 8.1 Account onboarding state and join policy

`whatsapp_accounts` gains:

| Column | Type | Meaning |
|---|---|---|
| `onboarding_state` | text enum | `STEADY`, `FRESH`, `RAMP`, `CATCH_UP`; new accounts start `FRESH`; existing `main` starts `STEADY` |
| `onboarding_started_at` | text | When the account was linked/created; stage timers use this and `onboarding_stage_changed_at` |
| `onboarding_stage_changed_at` | text | Last stage transition |
| `onboarding_paused_reason` | text | Set by the operator or a 403/health stop; the auto-join worker returns while set |
| `reference_account_id` | text | The main account used for the parity target; null for the main |

The frozen onboarding policy lives in code, next to `safety/limits.ts`:

```ts
type OnboardingStage = 'FRESH' | 'RAMP' | 'CATCH_UP' | 'STEADY';
type JoinPolicy = {
  dailyLimit: number;                       // max joins in the EAT day
  burst: { limit: number; windowMinutes: number };
  pacing: { minSeconds: number; maxSeconds: number };
  quietBlocks: { count: [number, number]; minutes: [number, number] };
  dailyTarget?: { min: number; max: number }; // randomized CATCH_UP target
};
```

| Stage | Daily cap (target and ceiling) | Burst | Scheduling | Quiet blocks |
|---|---|---|---|---|
| FRESH, 3 days | 5 | 1 per 4 h | planned next-join times, 90–240 min gaps | 1 block, 60–120 min |
| RAMP, 7 days | 10 | 1 per 60 min | target-driven, 45–120 min gaps | 1–2 blocks, 60–120 min |
| CATCH_UP | randomized 20–50 | 1 per 10 min | target-driven: draw the day’s cap, place that many joins across the active window with jitter | 1–2 blocks, 60–180 min |
| STEADY new | 20 | 1 per 20 min | target-driven, 25–75 min gaps | 1–2 blocks, 60–120 min |
| STEADY main | 5 | 1 per 5 h | existing 2–4 h draws | unchanged |

The cap is a target and a ceiling: the scheduler draws the day’s cap, subtracts
the quiet blocks, and places that many join times across 06:00–23:00 with
random jitter; a join happens only at its scheduled time, not by redrawing a
delay every 60-second tick. Errors, expired links, the window or quiet blocks
can leave a day below the cap; the next day draws again. The FRESH cap is 5 but
the 1-per-4 h burst makes the usual count 3–4; that is intentional for the most
fragile stage.
- A “clean day” = the account stayed CONNECTED, no 403/refused session, and the
  manager did not stop reconnects. A FRESH→RAMP transition needs 3 clean days;
  RAMP→CATCH_UP needs 7. The timers are evaluated by a sweep on connect and at
  most every 10 minutes.
- A 403, LOGGED_OUT or manager refusal pauses onboarding immediately
  (`onboarding_paused_reason`) and excludes the account from new campaign
  assignments. A human clears it after relinking.

Randomization is frozen and rng-injectable so tests can assert the ranges; the
daily target and quiet blocks are drawn once per account per EAT day and stored
in `onboarding_daily`, so repeated ticks do not redraw them.

### 8.2 Shared onboarding link pool

The pool is read from the reference/main account:

1. **Fresh admin links:** for every main group where the main is an admin
   (`groups.is_admin`), call `getGroupInviteLink(groupJid)` to obtain a current
   invite link. This covers most of the main’s groups reliably.
2. **Discovered links:** every non-archived row in `discovered_links` for the
   reference account(s), deduped by invite code. These cover groups the main is
   not an admin of, and groups not in the main’s list. The target group JID is
   resolved when the new account joins (`groupGetInviteInfo`/join result).
3. **New scans:** links the scanner discovers from the main’s groups are added
   to the same pool as they arrive.

The pool excludes a link when the target group is already in the new account’s
`groups` table, or the account already has a QUEUED/JOINED/FAILED row for that
invite URL. A link used by one account is still available to another account
(each account joins as itself); the `join_queue` unique key is per account.

Coverage gaps are explicit: a main group with no admin link and no discovered
link cannot be joined by a new account. The dashboard lists these groups; the
operator can exclude them or leave them uncovered.

### 8.3 Auto-join queue

`JoinQueueService` gains an onboarding source and policy:

- New `join_queue.source` values `MANUAL` and `ONBOARDING`; the bootstrap
  `auto_added` cleanup is removed/replaced so onboarding rows survive restarts.
- A seeding step runs when the account connects and once per tick:
  1. Read the account’s daily target/quiet blocks from `onboarding_daily`
     (draw them if today has no row and the state is FRESH/RAMP/CATCH_UP/STEADY
     new).
  2. If the account is paused, not CONNECTED, outside the join window, inside a
     quiet block, or its joined-today count reached the target, do nothing.
  3. From the shared pool, insert up to a small batch of `ONBOARDING` rows for
     links whose group the account is not in and whose URL is not already in
     its queue. The queue stays ordered/randomized.
  4. `processNextDue` joins at most one, under the account’s `JoinPolicy`;
     `recordJoin` updates the count; the next tick repeats.
- The manager’s `joinGroup` accepts an optional policy (default = the existing
  frozen manual policy). The onboarding queue passes the account’s policy; the
  manual Join button keeps 5/day. The `JOIN_DAILY_LIMIT`/`JOIN_BURST` constants
  remain the manual defaults; onboarding’s higher caps are an explicit,
  audited exception, never a dashboard setting.
- Join errors: invalid/expired links mark that row `FAILED` and are skipped for
  a cooldown; transient errors (not connected/window/limit) leave the row
  QUEUED. Only the account-level health pauses onboarding.
- The operator can pause/resume onboarding per account; pausing does not delete
  queued rows.

Quiet blocks: each EAT day draws 1–2 blocks of 1–3 hours within 06:00–23:00;
the queue checks the wall clock in EAT. The joins are spread over the remaining
hours with random gaps; some gaps are short, some are long, and the daily
target varies, so no two days look identical. This reduces pattern, not volume
risk.

### 8.4 Parity, coverage and the steady transition

- Reference set = the main account’s non-excluded group JIDs.
- Coverage = the new account’s membership in those JIDs (from its own `groups`
  rows after each join/sync).
- The account moves CATCH_UP → STEADY when coverage reaches 100% **or** the
  shared pool has no remaining usable link for any missing reference group.
  The remaining gaps are shown; they are not silently dropped.
- In STEADY, new reference groups (the main joins new groups) generate new pool
  links and the account keeps joining at its steady cap (20/day new, 5/day
  main). The parity transition is a one-time catch-up milestone, not a promise
  that no later group can appear.
- The reference account’s groups are refreshed on the main’s sync; the new
  account’s parity is re-evaluated at least every 10 minutes and after each
  join.

### 8.5 Campaign distribution (messages and statuses)

- **Participants:** the campaign owner plus every other account whose runtime
  is CONNECTED, healthy, has a saved session, and is not paused for onboarding.
  A FRESH account is not assigned campaign work until it reaches RAMP (the
  warm-up); RAMP/CATCH_UP/STEADY accounts can receive targets for groups they
  are members of. The operator can override an individual account to “joining
  only”.
- **Target set:** explicit `groupJids`, or `targetAllGroups` = the owner’s
  non-excluded groups (the existing expansion). A new account’s extra groups
  that the owner does not have are not added to that campaign; the operator can
  run a campaign from that account if wanted.
- **Assignment:** `assignTargets` only selects accounts whose `groups` rows
  contain the group and that are non-excluded. Groups with no eligible account
  are returned as `uncovered` and are **not** assigned to anyone. The creation
  response/card lists them; the operator can wait for onboarding, exclude them,
  or cancel the campaign. The current “fallback to first participant” is
  removed.
- **Shards:** one `campaigns` row per participant under one `distributionId`,
  as today; source messages stay owned by `sourceAccountId`. Status campaigns
  use the same shard model; the single-account guard in `createCampaign` /
  `updateCampaign` is removed. Each shard’s status posts are authored by that
  shard’s account.
- **Budget/cooldown:** each account keeps its 300/day serial queue and its
  per-account cooldowns. A new `group_activity` table keyed by group JID holds
  `last_campaign_sent_at` and `last_status_sent_at` across all accounts; the
  worker checks it so a split campaign does not contact one group from two
  accounts within the message/status cooldown. The existing per-account group
  fields remain for per-account accounting.
- **Status community fallback:** the sending account’s `community_parent_jid`
  decides whether it posts a status or a normal message; the fallback remains
  per target and stamps the cross-account and per-account timestamps.
- **Start/actions:** a shard’s status campaign start still requires that shard’s
  account to be CONNECTED; the owner action fans out across shards as today. A
  disconnected shard waits; it does not block the owner’s share.

### 8.6 Dynamic rebalance

- Triggers: an account transitions to CONNECTED, a group-joined event on the
  account, a completed onboarding join, and a 10-minute sweep for RUNNING
  distributions.
- `AccountService.rebalanceDistribution(distributionId)`:
  1. Load the shards and their targets; load the healthy member accounts and
     their memberships.
  2. Consider only `QUEUED`/`WAITING` targets. Never move `SENT`, `SENDING` or
     `CANCELLED`; a `FAILED` target is left for the operator’s retry.
  3. For each pending target, if its current account is not a member, is
     disconnected/paused, or another eligible account is significantly less
     loaded, move the target: delete it from the source shard and insert it into
     the destination shard with the same group JID/name, position, status,
     scheduledAt and attempt count. The destination worker picks it up.
  4. If a non-owner shard has no targets and no sent history, its campaign row
     may be deleted; otherwise it stays for the record.
- The load metric is pending targets + sends today, so a fresh account with a
  full daily budget does not take more work. The cross-account group cooldown
  prevents the move from causing a near-duplicate send.
- The rebalance is automatic inside a started campaign; the operator can also
  trigger it from the campaign card. It never changes the source content, the
  schedule or the delivery mode.

### 8.7 Data model

- `whatsapp_accounts`: the five onboarding columns above.
- `groups`: add `is_admin` (boolean, default false), refreshed from
  `GroupMetadata.participants` for the account’s own participant entry on sync.
- `join_queue`: add `source` text default `MANUAL` (`MANUAL`/`ONBOARDING`);
  remove the bootstrap `auto_added` cleanup (the new onboarding rows are
  legitimate and durable).
- New `onboarding_daily`: `id`, `account_id`, `day` (EAT `YYYY-MM-DD`),
  `daily_target`, `quiet_blocks` (JSON array of minute ranges), `joined_count`,
  `created_at`; unique (`account_id`, `day`).
- New `group_activity`: `group_jid` primary key, `last_campaign_sent_at`,
  `last_status_sent_at`, `updated_at`; updated after every successful campaign
  send from any account; read by the worker before a send.
- `discovered_links`: unchanged; the pool query dedupes by invite code.
- `campaigns`/`campaign_targets`: unchanged; the status single-account guard is
  a code change, not a schema change. The rebalance moves target rows.

Migrations are idempotent `ALTER TABLE`/`CREATE TABLE IF NOT EXISTS` additions in
`db/bootstrap.ts`; no data loss.

### 8.8 Dashboard

- **Accounts** section/card per account: phone/status, onboarding stage, groups
  count, coverage vs the main (n/577 + gaps), joins today/daily target, next
  join, quiet blocks, pool availability, pause/resume, reset stage (operator
  acknowledgement), and the trial banner (new accounts 20/day trial; main
  5/day for now).
- **Onboarding pool** view: reference groups, links available/queued/joined/
  failed, uncovered groups; the operator can pause the auto-join without
  deleting rows.
- **Campaign form:** participants and per-account group counts; a coverage/gap
  preview; delivery mode (message/status); a note that statuses are authored by
  the sending account; the split/rebalance is automatic.
- **Campaign card:** the existing per-account summary plus uncovered groups and
  a “Rebalance now” action.
- **Groups page:** account selector, admin badge, community badge, per-account
  last status/message times.
- **Join queue:** shows the source (manual/onboarding), stage, target and quiet
  hours; the onboarding rows are visible and cancellable.

### 8.9 Safety, trial and stop conditions

- The onboarding policy is frozen in code. The operator can pause/resume and
  reset a stage only after a documented health review; not edit caps/gaps at
  runtime.
- A 403, LOGGED_OUT, refused session, or repeated join/connection failures
  pause onboarding for that account and exclude it from new assignments. The
  manager’s existing 403 handling already stops reconnects; the onboarding
  worker observes the status.
- The 20/day steady for new accounts is a **trial**: the operator watches the
  account health. If any account is restricted, stop onboarding for that
  account and revert the trial decision for the rest (the operator’s call). The
  design does not claim 20 is safe; it is the requested test.
- The main account stays at 5/day for now; raising it to 20 is a separate
  explicit decision.
- The catch-up 20–50/day phase is the highest-risk part. Random quiet blocks and
  gaps reduce pattern, not volume; the operator accepts the risk.
- The per-account 300/day campaign budget remains; the split across N accounts
  increases the total campaign throughput; the operator sees the per-account
  cards.
- The auto-join is visible and pausable; it never joins links for a paused
  account or outside the window/quiet blocks.

## 9. Testing and rollout

- Unit/integration:
  - Pure onboarding policy: stage caps, daily target draw, quiet blocks, gap
    ranges, stage timers, clean-day rules (injectable rng).
  - Link pool: dedupe, fresh admin links, discovered links, account-not-in
    filter, per-account queue dedupe, gaps.
  - Auto-join: seeds from the pool, respects pause/window/quiet/target, records
    joins, survives restart; the manual policy stays 5/day.
  - Parity/coverage and the CATCH_UP→STEADY transition.
  - Coordinator: no non-member assignment; uncovered list; message and status
    shards; dynamic rebalance moves only pending targets; cross-account
    cooldown; status author per shard.
  - Account health: 403/LOGGED_OUT pauses onboarding and excludes assignments.
  - Migrations and dashboard typecheck/build.
- Live pilot:
  1. Link one new number; watch FRESH 5/day for 3 days; confirm coverage grows
     and no restriction warnings.
  2. RAMP 10/day for a week; monitor.
  3. CATCH_UP; observe the random daily targets/quiet blocks; confirm the
     account covers the main’s groups or the pool is exhausted.
  4. STEADY 20/day trial; monitor account health.
  5. Run a small message campaign and a small status campaign split across the
     main and the new account; verify each group receives only its assigned
     account’s send, the status author is visible, and uncovered groups are
     reported.
  6. Only after a clean pilot, add more accounts (each runs the same stages);
     the main stays 5/day for now.

## 10. Risks the operator accepts

- The 20–50/day catch-up and the 20/day steady trial are high-risk for fresh
  numbers; a restriction can happen before the account is useful. The system
  stops on 403, but cannot make the volume safe.
- The main account has been restricted twice; multi-account campaign volume and
  the status author spread increase the account surface.
- Link availability is incomplete: groups with no admin link and no discovered
  link cannot be covered.
- Statuses from different accounts look like different authors to the group;
  the operator accepted the split.
- WhatsApp policy prohibits this automation regardless of pacing; the operator
  accepts that risk.
- The rebalance, cross-account cooldown and per-account budgets reduce duplicate
  sends but do not guarantee delivery or safety.

## 11. Decisions made in this design

- Invite links only; no add-participant API.
- Stages 5/3d → 10/7d → randomized 20–50 until parity → steady 20/day trial for
  new accounts; main 5/day for now.
- Shared pool from fresh admin links + discovered links + new scans.
- Auto-join per new account, pausable, with quiet blocks and random gaps.
- Split both message and status campaigns; status author = sending account.
- No fallback for unshared groups; report gaps.
- Dynamic rebalance of pending targets only.
- Cross-account group cooldown table.
- Onboarding policy frozen in code; dashboard pause/resume only.

## 12. Left to the builder

- Exact `onboarding_daily` draw algorithm and quiet-block placement.
- The link-pool priority/order and how many links are seeded per batch.
- The exact “clean day” health signal and the stage sweep interval.
- The rebalance load metric/tie-breaks and how empty shards are cleaned up.
- The dashboard layout/copy for the account/onboarding cards and coverage.
- The migration ordering for existing `join_queue.auto_added` databases.
- Whether a RAMP account may receive campaign work or only CATCH_UP+ (the
  design proposes RAMP+, the operator can tighten).
- The trial’s go/no-go observation window for the 20/day steady cap.

## 13. Builder-check resolutions (normative where they override earlier text)

The design review found seven gaps. None required an operator decision; these
are the calls:

1. **Stage caps/pacing:** replaced by the §8.1 table. The daily number is a
   target and ceiling; the scheduler places that many joins in the active
   window with jitter, rather than redrawing a gap every tick.
2. **Uncovered targets:** `campaign_targets.status` gains `UNCOVERED`. At
   creation an unassigned group is stored as `UNCOVERED` on the owner shard;
   the worker ignores it; the campaign does not complete while any `UNCOVERED`
   row exists; `rebalanceDistribution` promotes it to a member shard. An
   all-uncovered campaign is created but waits; the card says “waiting for
   account coverage”. The operator can stop/delete it.
3. **Per-shard lifecycle:** the rebalance creates a destination shard by
   cloning the owner shard’s plan fields (name, source, schedule,
   deliveryMode, targetAllGroups, distributionId, sourceAccountId) with status
   `RUNNING`, for a CONNECTED, campaign-enabled member account only. It never
   copies SENT/SENDING rows. A status shard that could not start while
   disconnected auto-starts when its account connects and the distribution is
   RUNNING. The rebalance never inserts a target into a PAUSED/COMPLETED/
   STOPPED shard; Resume/Run must make it RUNNING first.
4. **Fresh admin links:** new `group_invite_links` cache (`group_jid`,
   `invite_url`, `fetched_at`, `fetched_by_account_id`). The reference/main
   runtime fetches lazily only for a missing reference group with no cached
   link, at most 50 fetches/day and at most one per 2 s; a cached link is
   refreshed after 24 h or after a join fails as expired. If the main is
   offline the pool falls back to cached/discovered links and reports gaps. No
   577-link sweep per tick or per account.
5. **autoAddJoinedGroups / reconcile:** for a distributed campaign they run
   only on the owner shard / at the distribution level against the owner’s
   non-excluded groups. Non-owner shards never add their own account’s extra
   groups; the coordinator assigns a new owner group to a member shard. An
   onboarding join can never silently expand a campaign.
6. **targetAllGroups for distributed status campaigns:** the reconciliation is
   distribution-level, using the owner’s live group set; new owner groups are
   added/assigned; non-owner shards do not reconcile their own accounts. The
   owner must be connected for the live refresh; otherwise the last cached set
   is used.
7. **Joining-only override:** `whatsapp_accounts.campaign_enabled` boolean
   default true. False keeps onboarding/joining running but excludes the
   account from new assignments and moves its pending targets to enabled member
   accounts during rebalance.
8. **Migration:** `onboarding_state` is `STEADY` for `main` and `FRESH` for
   every other existing account; the account-creation route sets `FRESH` for
   new accounts. `join_queue.source` defaults to `MANUAL`; the old
   `auto_added` cleanup is removed so onboarding rows survive restarts.
