import { and, eq, ne } from 'drizzle-orm';
import { db } from '../db/client.js';
import { discoveredLinks, groupInviteLinks, groups, joinQueue } from '../db/schema.js';

/**
 * The shared onboarding pool: fresh admin invite links cached from the
 * reference account, plus discovered links that a new account can use. Links
 * for groups the account is already in, or already queued for, are excluded.
 */
export type PoolLink = {
  inviteUrl: string;
  inviteCode: string;
  groupJid: string | null;
  source: 'ADMIN' | 'DISCOVERED';
};

const MAX_FETCHES_PER_DAY = 50;
const MIN_FETCH_INTERVAL_MS = 2_000;
const CACHE_TTL_MS = 24 * 3_600_000;
let lastFetchAt = 0;

function codeFromUrl(url: string): string {
  return url.split('/').filter(Boolean).pop() ?? url;
}

export async function availableLinksFor(accountId: string, referenceAccountId: string): Promise<PoolLink[]> {
  const [referenceGroups, accountGroups, accountQueue, cached, discovered] = await Promise.all([
    db.select({ jid: groups.whatsappGroupJid, isAdmin: groups.isAdmin }).from(groups)
      .where(and(eq(groups.accountId, referenceAccountId), eq(groups.isExcluded, false))),
    db.select({ jid: groups.whatsappGroupJid }).from(groups).where(eq(groups.accountId, accountId)),
    db.select({ inviteUrl: joinQueue.inviteUrl }).from(joinQueue).where(eq(joinQueue.accountId, accountId)),
    db.select().from(groupInviteLinks),
    db.select().from(discoveredLinks)
      .where(and(eq(discoveredLinks.accountId, referenceAccountId), ne(discoveredLinks.status, 'ARCHIVED'))),
  ]);
  const memberGroups = new Set(accountGroups.map((row) => row.jid));
  const queuedUrls = new Set(accountQueue.map((row) => row.inviteUrl));
  const cachedByGroup = new Map(cached.map((row) => [row.groupJid, row]));
  const seenCodes = new Set<string>();
  const links: PoolLink[] = [];

  for (const group of referenceGroups) {
    if (!group.isAdmin || memberGroups.has(group.jid)) continue;
    const cachedLink = cachedByGroup.get(group.jid);
    if (!cachedLink || queuedUrls.has(cachedLink.inviteUrl)) continue;
    const inviteCode = codeFromUrl(cachedLink.inviteUrl);
    if (seenCodes.has(inviteCode)) continue;
    seenCodes.add(inviteCode);
    links.push({ inviteUrl: cachedLink.inviteUrl, inviteCode, groupJid: group.jid, source: 'ADMIN' });
  }

  for (const link of discovered) {
    if (queuedUrls.has(link.inviteUrl) || seenCodes.has(link.inviteCode)) continue;
    seenCodes.add(link.inviteCode);
    links.push({ inviteUrl: link.inviteUrl, inviteCode: link.inviteCode, groupJid: null, source: 'DISCOVERED' });
  }

  return links;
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
    return Boolean(existing) && now.getTime() - Date.parse(existing!.fetchedAt) >= CACHE_TTL_MS;
  });

  for (const group of [...missing, ...stale]) {
    if (remaining === 0) break;
    const existing = cachedByGroup.get(group.jid);
    if (existing && now.getTime() - Date.parse(existing.fetchedAt) < CACHE_TTL_MS) continue;
    const waitMs = MIN_FETCH_INTERVAL_MS - (Date.now() - lastFetchAt);
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    try {
      const inviteUrl = await fetchLink(group.jid);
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
      // Keep the cached/discovered fallback and try this group on a later sweep.
    }
  }

  return refreshed;
}
