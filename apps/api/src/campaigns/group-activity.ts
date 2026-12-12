import { eq, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { groupActivity } from '../db/schema.js';

export type GroupSendTimes = { campaignAt: string | null; statusAt: string | null };

/** Latest campaign message and group-status send for a group across all accounts. */
export async function lastGroupSend(groupJid: string): Promise<GroupSendTimes> {
  const [row] = await db.select({
    campaignAt: groupActivity.lastCampaignSentAt,
    statusAt: groupActivity.lastStatusSentAt,
  }).from(groupActivity).where(eq(groupActivity.groupJid, groupJid)).limit(1);
  return { campaignAt: row?.campaignAt ?? null, statusAt: row?.statusAt ?? null };
}

/**
 * Atomically claim a send slot for a group. Returns false when another account
 * already reserved this kind inside the cooldown. A reservation that was not
 * followed by a send is deliberately kept: a blocked group is safer than a
 * duplicate contact.
 */
export async function reserveGroupSend(
  groupJid: string,
  kind: 'MESSAGE' | 'STATUS',
  at: string,
  minCooldownMs: number,
): Promise<boolean> {
  const column = kind === 'STATUS' ? 'last_status_sent_at' : 'last_campaign_sent_at';
  const cutoff = new Date(Date.parse(at) - Math.max(0, minCooldownMs)).toISOString();
  const rows = await db.all<{ group_jid: string }>(sql`
    INSERT INTO group_activity (group_jid, ${sql.raw(column)}, updated_at)
    VALUES (${groupJid}, ${at}, ${at})
    ON CONFLICT(group_jid) DO UPDATE SET
      ${sql.raw(column)} = excluded.${sql.raw(column)},
      updated_at = excluded.updated_at
    WHERE group_activity.${sql.raw(column)} IS NULL
       OR group_activity.${sql.raw(column)} <= ${cutoff}
    RETURNING group_jid
  `);
  return rows.length > 0;
}

/** Record a delivery so every account honors the group's cooldown. */
export async function recordGroupSend(groupJid: string, kind: 'MESSAGE' | 'STATUS', at: string): Promise<void> {
  const stamp = kind === 'STATUS' ? { lastStatusSentAt: at } : { lastCampaignSentAt: at };
  await db.insert(groupActivity).values({
    groupJid,
    lastCampaignSentAt: kind === 'MESSAGE' ? at : null,
    lastStatusSentAt: kind === 'STATUS' ? at : null,
    updatedAt: at,
  }).onConflictDoUpdate({ target: groupActivity.groupJid, set: { ...stamp, updatedAt: at } });
}
