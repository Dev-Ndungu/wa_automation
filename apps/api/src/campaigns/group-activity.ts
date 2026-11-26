import { eq } from 'drizzle-orm';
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
