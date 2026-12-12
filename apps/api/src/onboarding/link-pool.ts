import { and, eq, ne } from 'drizzle-orm';
import { db, withBusyRetry } from '../db/client.js';
import { discoveredLinks, groupInviteLinks, groups, inviteTargets, joinQueue } from '../db/schema.js';

/**
 * The shared onboarding pool: fresh admin invite links cached from the
 * reference account, plus discovered links that a new account can use. Links
 * for groups the account is already in, or already queued for, are excluded.
 * A discovered link whose group is already known (see resolveInviteTargets)
 * is marked `target` when it points at a reference group the account still
 * needs, so the queue can prefer groups the operator actually wants.
 */
export type PoolLink = {
  inviteUrl: string;
  inviteCode: string;
  groupJid: string | null;
  source: 'ADMIN' | 'DISCOVERED';
  target: boolean;
};

const MAX_FETCHES_PER_DAY = 50;
const MIN_FETCH_INTERVAL_MS = 2_000;
const CACHE_TTL_MS = 24 * 3_600_000;
/**
 * A WhatsApp query can stay pending while the socket reconnects. Without a
 * bound, one such call freezes the whole onboarding sweep.
 */
const QUERY_TIMEOUT_MS = 15_000;

function withQueryTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`WhatsApp did not answer the ${what} in time.`)), QUERY_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Invite resolution is a read-only WhatsApp query per code. Keeping it to the
 * same daily budget as admin link fetches stops a large discovered-link
 * backlog from turning into a burst of queries.
 */
const MAX_RESOLUTIONS_PER_DAY = 50;
const MAX_RESOLUTIONS_PER_SWEEP = 3;
const MIN_RESOLUTION_INTERVAL_MS = 2_000;
/** A code that cannot be resolved is retried after a day, not on every sweep. */
const RESOLUTION_RETRY_MS = 24 * 3_600_000;
let lastFetchAt = 0;
let lastResolutionAt = 0;

function codeFromUrl(url: string): string {
  return url.split('/').filter(Boolean).pop() ?? url;
}

/** A cached URL is only usable when it carries a real invite code. */
function usableInviteUrl(url: string): boolean {
  const code = codeFromUrl(url);
  return Boolean(code) && code !== 'undefined' && code !== 'null';
}

export async function availableLinksFor(accountId: string, referenceAccountId: string): Promise<PoolLink[]> {
  const [referenceGroups, accountGroups, accountQueue, cached, discovered, resolved] = await Promise.all([
    db.select({ jid: groups.whatsappGroupJid, isAdmin: groups.isAdmin }).from(groups)
      .where(and(eq(groups.accountId, referenceAccountId), eq(groups.isExcluded, false))),
    db.select({ jid: groups.whatsappGroupJid }).from(groups).where(eq(groups.accountId, accountId)),
    db.select({ inviteUrl: joinQueue.inviteUrl }).from(joinQueue).where(eq(joinQueue.accountId, accountId)),
    db.select().from(groupInviteLinks),
    db.select().from(discoveredLinks)
      .where(and(eq(discoveredLinks.accountId, referenceAccountId), ne(discoveredLinks.status, 'ARCHIVED'))),
    db.select().from(inviteTargets),
  ]);
  const referenceJids = new Set(referenceGroups.map((row) => row.jid));
  const memberGroups = new Set(accountGroups.map((row) => row.jid));
  const queuedUrls = new Set(accountQueue.map((row) => row.inviteUrl));
  const cachedByGroup = new Map(cached.map((row) => [row.groupJid, row]));
  const resolvedByCode = new Map(resolved.map((row) => [row.inviteCode, row.groupJid]));
  const seenCodes = new Set<string>();
  const links: PoolLink[] = [];

  for (const group of referenceGroups) {
    if (!group.isAdmin || memberGroups.has(group.jid)) continue;
    const cachedLink = cachedByGroup.get(group.jid);
    if (!cachedLink || !usableInviteUrl(cachedLink.inviteUrl) || queuedUrls.has(cachedLink.inviteUrl)) continue;
    const inviteCode = codeFromUrl(cachedLink.inviteUrl);
    if (seenCodes.has(inviteCode)) continue;
    seenCodes.add(inviteCode);
    links.push({ inviteUrl: cachedLink.inviteUrl, inviteCode, groupJid: group.jid, source: 'ADMIN', target: true });
  }

  for (const link of discovered) {
    if (queuedUrls.has(link.inviteUrl) || seenCodes.has(link.inviteCode)) continue;
    const groupJid = resolvedByCode.get(link.inviteCode) || null;
    // A resolved group the account already belongs to would be a wasted join.
    if (groupJid && memberGroups.has(groupJid)) continue;
    seenCodes.add(link.inviteCode);
    links.push({
      inviteUrl: link.inviteUrl,
      inviteCode: link.inviteCode,
      groupJid,
      source: 'DISCOVERED',
      target: Boolean(groupJid && referenceJids.has(groupJid)),
    });
  }

  // Target groups first, admin links before discovered ones; the sort is
  // stable, so links inside each tier keep their discovery order.
  return links.sort((left, right) =>
    Number(right.target) - Number(left.target)
    || Number(right.source === 'ADMIN') - Number(left.source === 'ADMIN'));
}

/**
 * Resolve a bounded daily number of discovered invite codes to their group,
 * so the pool can tell target groups from unrelated links. Codes already in
 * the account's queue are left alone; the join itself will record them. A
 * failed resolution is kept for a day, so a large batch of dead links cannot
 * spend the whole budget on every sweep.
 */
export async function resolveInviteTargets(
  accountId: string,
  referenceAccountId: string,
  fetchInfo: (inviteCode: string) => Promise<{ groupJid: string; groupName: string | null }>,
  now: Date = new Date(),
): Promise<number> {
  const dayStart = new Date(now);
  dayStart.setUTCHours(0, 0, 0, 0);
  const [resolved, discovered, accountQueue] = await Promise.all([
    db.select().from(inviteTargets),
    db.select().from(discoveredLinks)
      .where(and(eq(discoveredLinks.accountId, referenceAccountId), ne(discoveredLinks.status, 'ARCHIVED'))),
    db.select({ inviteCode: joinQueue.inviteCode }).from(joinQueue).where(eq(joinQueue.accountId, accountId)),
  ]);
  const queuedCodes = new Set(accountQueue.map((row) => row.inviteCode));
  const retryBefore = now.getTime() - RESOLUTION_RETRY_MS;
  const known = new Set(resolved
    .filter((row) => row.groupJid || Date.parse(row.resolvedAt) >= retryBefore)
    .map((row) => row.inviteCode));
  const resolvedToday = resolved.filter((row) => Date.parse(row.resolvedAt) >= dayStart.getTime()).length;
  let remaining = Math.max(0, MAX_RESOLUTIONS_PER_DAY - resolvedToday);
  if (remaining === 0) return 0;
  let perSweep = MAX_RESOLUTIONS_PER_SWEEP;

  // Freshest sightings first: a newly posted link is more likely to still be
  // live than one that has already failed a lookup.
  const pending = [...discovered].sort((left, right) => Date.parse(right.lastSeenAt) - Date.parse(left.lastSeenAt));
  let resolvedCount = 0;
  for (const link of pending) {
    if (remaining === 0 || perSweep === 0) break;
    if (known.has(link.inviteCode) || queuedCodes.has(link.inviteCode)) continue;
    if (lastResolutionAt > 0) {
      const waitMs = MIN_RESOLUTION_INTERVAL_MS - (Date.now() - lastResolutionAt);
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
    const resolvedAt = new Date().toISOString();
    try {
      const info = await withQueryTimeout(fetchInfo(link.inviteCode), 'invite lookup');
      await db.insert(inviteTargets).values({ inviteCode: link.inviteCode, groupJid: info.groupJid, groupName: info.groupName, resolvedAt })
        .onConflictDoUpdate({
          target: inviteTargets.inviteCode,
          set: { groupJid: info.groupJid, groupName: info.groupName, resolvedAt },
        });
      resolvedCount += 1;
    } catch {
      // Record the failure so this sweep moves on; the row is retried tomorrow.
      await db.insert(inviteTargets).values({ inviteCode: link.inviteCode, groupJid: '', groupName: null, resolvedAt })
        .onConflictDoUpdate({ target: inviteTargets.inviteCode, set: { groupJid: '', groupName: null, resolvedAt } });
    } finally {
      lastResolutionAt = Date.now();
      remaining -= 1;
      perSweep -= 1;
    }
  }
  return resolvedCount;
}

/** Remember the group a join revealed, so the same link is classified later. */
export async function recordInviteTarget(inviteCode: string, groupJid: string, groupName: string | null = null): Promise<void> {
  const resolvedAt = new Date().toISOString();
  await withBusyRetry(() => db.insert(inviteTargets).values({ inviteCode, groupJid, groupName, resolvedAt })
    .onConflictDoUpdate({ target: inviteTargets.inviteCode, set: { groupJid, groupName, resolvedAt } }));
}


/**
 * Lazily refresh the cached admin links for the reference account. At most 50
 * fetches per UTC day and one per 2 s; a cached link lives 24 h. A fetch error
 * (main offline/not admin) leaves the cached/discovered fallback intact.
 */
export async function refreshAdminLinks(
  referenceAccountId: string,
  fetchLink: (groupJid: string) => Promise<string>,
  now: Date = new Date(),
): Promise<number> {
  const dayStart = new Date(now);
  dayStart.setUTCHours(0, 0, 0, 0);
  const [cached, adminGroups] = await Promise.all([
    db.select().from(groupInviteLinks),
    db.select({ jid: groups.whatsappGroupJid }).from(groups)
      .where(and(eq(groups.accountId, referenceAccountId), eq(groups.isExcluded, false), eq(groups.isAdmin, true))),
  ]);
  const cachedByGroup = new Map(cached.map((row) => [row.groupJid, row]));
  const adminJids = new Set(adminGroups.map((group) => group.jid));
  // Only fetches for groups still in the admin set count against the day's
  // budget; rows for removed/excluded groups must not starve onboarding.
  const fetchedToday = cached.filter((row) => adminJids.has(row.groupJid) && Date.parse(row.fetchedAt) >= dayStart.getTime()).length;
  let remaining = Math.max(0, MAX_FETCHES_PER_DAY - fetchedToday);
  let refreshed = 0;

  // Never-cached groups come first: a full day of TTL refreshes must not
  // starve groups that have never had a link fetched at all.
  const missing = adminGroups.filter((group) => !cachedByGroup.has(group.jid));
  const stale = adminGroups.filter((group) => {
    const existing = cachedByGroup.get(group.jid);
    return Boolean(existing)
      && (!usableInviteUrl(existing!.inviteUrl) || now.getTime() - Date.parse(existing!.fetchedAt) >= CACHE_TTL_MS);
  });

  for (const group of [...missing, ...stale]) {
    if (remaining === 0) break;
    const existing = cachedByGroup.get(group.jid);
    const cachedIsFresh = Boolean(existing)
      && usableInviteUrl(existing!.inviteUrl)
      && now.getTime() - Date.parse(existing!.fetchedAt) < CACHE_TTL_MS;
    if (cachedIsFresh) continue;
    const waitMs = MIN_FETCH_INTERVAL_MS - (Date.now() - lastFetchAt);
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    try {
      const inviteUrl = await withQueryTimeout(fetchLink(group.jid), 'invite-link fetch');
      const fetchedAt = new Date().toISOString();
      await db.insert(groupInviteLinks).values({ groupJid: group.jid, inviteUrl, fetchedAt, fetchedByAccountId: referenceAccountId })
        .onConflictDoUpdate({
          target: groupInviteLinks.groupJid,
          set: { inviteUrl, fetchedAt, fetchedByAccountId: referenceAccountId },
        });
      cachedByGroup.set(group.jid, { groupJid: group.jid, inviteUrl, fetchedAt, fetchedByAccountId: referenceAccountId });
      lastFetchAt = Date.now();
      remaining -= 1;
      refreshed += 1;
    } catch {
      // Keep the cached/discovered fallback and try this group on a later
      // sweep. A cached URL that has no real code can never be used, so stamp
      // it as retried instead of querying the same broken link every minute;
      // a valid cached link keeps its old value and is refreshed after the TTL.
      const existing = cachedByGroup.get(group.jid);
      if (existing && !usableInviteUrl(existing.inviteUrl)) {
        const fetchedAt = new Date().toISOString();
        await db.update(groupInviteLinks).set({ fetchedAt }).where(eq(groupInviteLinks.groupJid, group.jid));
        cachedByGroup.set(group.jid, { ...existing, fetchedAt });
      }
    }
  }

  return refreshed;
}
