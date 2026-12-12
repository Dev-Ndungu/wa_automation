import { randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { and, asc, eq, inArray, isNull, lte, ne, notInArray, or, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import sharp from 'sharp';
import { db } from '../db/client.js';
import { campaignSources, campaignTargets, campaigns, groups, operationalLogs, sourceMessages } from '../db/schema.js';
import type { WhatsAppManager, WhatsAppStatus } from '../whatsapp/manager.js';
import { GROUP_STATUS_VIDEO_SUPPORTED } from '../whatsapp/group-status.js';
import type { WASocket } from '@whiskeysockets/baileys';
import type { GroupStatusContent } from '../whatsapp/group-status.js';
import { CIRCUIT_BREAKER_CONSECUTIVE_FAILURES, dailySendLimit, drawCampaignWarmupSeconds, drawFailureGapSeconds, drawGroupCooldownMs, drawGroupGraceMs, drawReconnectSettleSeconds, drawStatusGroupCooldownMs, FAILURE_GAP, GROUP_COOLDOWN, millisecondsUntilDailyBudgetResets, RECONNECT_FLAP_SECONDS, recordSend, SEND_FLOOR_SECONDS, sendsSince, sendsTodayForKind, STATUS_GROUP_COOLDOWN, type SendKind } from '../safety/limits.js';
import { eastAfricaHourStartIso, hourlySendTarget, millisecondsUntilNextHour, millisecondsUntilSendHourOpens } from '../safety/send-plan.js';
import { canDeliverTarget, cooldownWarnings, type CampaignSchedule, validateExplicitTargets, validateSchedule } from './policy.js';
import { lastGroupSend, recordGroupSend, reserveGroupSend } from './group-activity.js';
import { withDistributionLock } from './coordinator.js';

const now = () => new Date().toISOString();
const wait = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

/**
 * One hour of the send plan: how many sends the account may deliver, how far
 * apart they are spread, and when that hour ends.
 */
export type HourlyPlan = {
  /** Sends allowed in the East Africa hour containing `at`; 0 is a quiet hour. */
  target: (accountId: string, at?: Date) => number;
  /** Space between two sends of an hour that delivers `target` sends. */
  spacingMs: (target: number) => number;
  /** Milliseconds until the current hour ends, when the goal refills. */
  resetMs: (at?: Date) => number;
  /** ISO start of the hour the goal is counted from. */
  startIso: () => string;
};

/**
 * Where pacing comes from while a campaign runs. Production uses the frozen
 * hourly plan and random draws (DEFAULT_PACING); tests inject instant,
 * deterministic pacing here so a suite never waits out a real hour or gap.
 */
export type CampaignPacing = {
  /** Account-wide floor between any two sends, applied by the serial queue. */
  minSendGapSeconds: number;
  /**
   * The account's hourly send goal (see safety/send-plan.ts). One goal covers
   * status posts and group messages together, so two campaigns cannot each
   * spend a budget of their own. Omitted by tests, which then see only the hard
   * floor.
   */
  hourlyPlan?: HourlyPlan;
  /** Wait after a failed send, drawn per failure. */
  failureGapSeconds: () => number;
  /** One-time wait when a campaign run starts. */
  warmupSeconds: () => number;
  /**
   * Quiet window after the connection returns (or is first established) before
   * the account sends anything: drawn once per CONNECTED-after-other
   * transition and applied to the first send through the serial queue.
   */
  reconnectSettleMs: () => number;
  /**
   * How long a campaign auto-paused on the daily send budget waits before it
   * resumes itself: in production the time until the budget refills (the next
   * UTC midnight) and a sending hour is open again, whichever is later.
   */
  dailyBudgetResetMs: () => number;
  /**
   * Milliseconds until the quiet hours end, or 0 while sending hours are open.
   * Production reads the hourly plan's bands; tests inject 0 so a suite is not
   * blocked by the hour it happens to run at.
   */
  sendWindowDelayMs: () => number;
  /**
   * How often a targetAllGroups status campaign reconciles its target list
   * against live group membership. Tests inject 0 so every pass reconciles.
   */
  statusReconcileIntervalMs?: number;
  /**
   * Outages shorter than this are treated as a flap: the session comes back
   * without a fresh quiet window, because a healthy connection was never lost.
   */
  reconnectFlapSeconds?: number;
};

export const DEFAULT_PACING: CampaignPacing = {
  minSendGapSeconds: SEND_FLOOR_SECONDS,
  hourlyPlan: {
    target: (accountId, at) => hourlySendTarget(accountId, at),
    spacingMs: (target) => 3_600_000 / target,
    resetMs: (at) => millisecondsUntilNextHour(at),
    startIso: () => eastAfricaHourStartIso(),
  },
  failureGapSeconds: drawFailureGapSeconds,
  warmupSeconds: drawCampaignWarmupSeconds,
  reconnectSettleMs: () => drawReconnectSettleSeconds() * 1_000,
  reconnectFlapSeconds: RECONNECT_FLAP_SECONDS,
  // The budget refills at UTC midnight (03:00 EAT) inside the quiet hours, so
  // the resume waits for a sending hour to open as well: a resumed campaign
  // starts delivering immediately instead of holding a claimed row until 16:00.
  dailyBudgetResetMs: () => Math.max(millisecondsUntilDailyBudgetResets(), millisecondsUntilSendHourOpens()),
  sendWindowDelayMs: () => millisecondsUntilSendHourOpens(),
  statusReconcileIntervalMs: 10 * 60_000,
};

type CampaignStatus = 'DRAFT' | 'QUEUED' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'STOPPED' | 'FAILED';

export type ManualSourceInput = {
  text: unknown; label?: unknown; imageDataUrl?: unknown; // legacy, single image
  files?: unknown; // Array<{ kind: 'image'|'video'; dataUrl: unknown; caption?: unknown; name?: unknown }>
  updateSourceIds?: unknown; // keep existing sources, only refresh their caption/text
};
export type CampaignInput = { name: unknown; sourceMessageId: unknown; sourceMessageIds?: unknown; groupJids: unknown; schedule?: unknown; dailyRunTime?: unknown; autoAddJoinedGroups?: unknown; shuffleOrder?: unknown; deliveryMode?: unknown; targetAllGroups?: unknown };

/** Everything validated from a CampaignInput except the per-account target subset. */
export type CampaignPlan = {
  name: string;
  sourceIds: string[];
  groupJids: string[];
  schedule: CampaignSchedule;
  autoAddJoinedGroups: boolean;
  shuffleOrder: boolean;
  deliveryMode: 'MESSAGE' | 'GROUP_STATUS';
  targetAllGroups: boolean;
};

export type CampaignShardOptions = {
  distributionId?: string | null;
  sourceAccountId?: string | null;
  uncoveredJids?: string[];
};

export type CapturedSource = { id: string; kind: 'text' | 'image' | 'video'; preview: string };

type PreparedImage = { dataUrl: string; image: Buffer; jpegThumbnail: Buffer; width?: number; height?: number };

function validText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > maxLength) {
    throw new Error(`${field} must be between 1 and ${maxLength} characters.`);
  }
  return value.trim();
}

/** Media captions may be empty (image-only campaigns), so only the upper bound applies. */
function captionText(value: unknown, maxLength: number): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.trim().length > maxLength) {
    throw new Error(`text must be between 0 and ${maxLength} characters.`);
  }
  return value.trim();
}

function autoAddJoinedGroupsFrom(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new Error('Auto-add joined groups must be true or false.');
  return value;
}

function shuffleOrderFrom(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== 'boolean') throw new Error('Shuffle recipient order must be true or false.');
  return value;
}

function deliveryModeFrom(value: unknown): 'MESSAGE' | 'GROUP_STATUS' {
  if (value === undefined) return 'MESSAGE';
  if (value === 'MESSAGE' || value === 'GROUP_STATUS') return value;
  throw new Error('deliveryMode must be MESSAGE or GROUP_STATUS.');
}

function targetAllGroupsFrom(value: unknown, deliveryMode: 'MESSAGE' | 'GROUP_STATUS'): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new Error('targetAllGroups must be true or false.');
  if (value && deliveryMode !== 'GROUP_STATUS') {
    throw new Error('targetAllGroups is only available for group-status campaigns.');
  }
  return value;
}

async function prepareCampaignImage(imageDataUrl: string): Promise<PreparedImage> {
  const encoded = imageDataUrl.slice(imageDataUrl.indexOf(',') + 1);
  const input = Buffer.from(encoded, 'base64');
  if (!input.length) throw new Error('Image data is empty.');
  // Use one broadly supported format and explicitly attach a thumbnail. This
  // avoids the generic media tile shown by WhatsApp when thumbnail generation
  // is unavailable on the sending machine.
  const image = await sharp(input).rotate().flatten({ background: '#ffffff' }).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
  const metadata = await sharp(image).metadata();
  const jpegThumbnail = await sharp(image).resize({ width: 96, height: 96, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 60, mozjpeg: true }).toBuffer();
  return {
    dataUrl: `data:image/jpeg;base64,${image.toString('base64')}`,
    image,
    jpegThumbnail,
    width: metadata.width,
    height: metadata.height,
  };
}

// A campaign can target thousands of groups. One INSERT per target made a
// save take a round-trip (and a disk sync) per group; chunked multi-row
// inserts keep large saves fast without exceeding SQLite's parameter limit.
const TARGET_INSERT_BATCH = 50;

async function insertCampaignTargets(
  rows: Array<typeof campaignTargets.$inferInsert>,
  options: { onConflictDoNothing?: boolean } = {},
): Promise<void> {
  for (let index = 0; index < rows.length; index += TARGET_INSERT_BATCH) {
    const batch = rows.slice(index, index + TARGET_INSERT_BATCH);
    if (options.onConflictDoNothing) await db.insert(campaignTargets).values(batch).onConflictDoNothing();
    else await db.insert(campaignTargets).values(batch);
  }
}

function nextRunAtForTime(time: string, from: Date, daysAhead = 0): Date {
  const [hours, minutes] = time.split(':').map(Number);
  const scheduled = new Date(from);
  scheduled.setHours(hours, minutes, 0, 0);
  if (scheduled.getTime() <= from.getTime()) scheduled.setDate(scheduled.getDate() + 1 + daysAhead);
  else if (daysAhead > 0) scheduled.setDate(scheduled.getDate() + daysAhead);
  return scheduled;
}

function sourceKindFromPayload(payload: string): 'text' | 'image' | 'video' {
  try {
    const parsed = JSON.parse(payload) as { imageDataUrl?: unknown; videoDataUrl?: unknown };
    if (typeof parsed.imageDataUrl === 'string') return 'image';
    if (typeof parsed.videoDataUrl === 'string') return 'video';
  } catch { /* A broken payload is treated as plain text for display purposes. */ }
  return 'text';
}

/**
 * Detect a source kind from a payload prefix. Summaries (the campaign list is
 * polled every few seconds) must not load the full payload: media payloads
 * carry megabytes of base64 after these keys.
 */
function sourceKindFromPrefix(prefix: string): 'text' | 'image' | 'video' {
  if (/"kind"\s*:\s*"video"/.test(prefix) || /"videoDataUrl"\s*:/.test(prefix)) return 'video';
  if (/"kind"\s*:\s*"image"/.test(prefix) || /"imageDataUrl"\s*:/.test(prefix)) return 'image';
  return 'text';
}

function storedSchedule(value: string, legacyDailyRunTime: string | null): CampaignSchedule {
  try {
    const schedule = validateSchedule(JSON.parse(value));
    if (schedule.type !== 'ONCE' || !legacyDailyRunTime) return schedule;
  } catch { /* A legacy daily schedule is recovered below. */ }
  return legacyDailyRunTime ? validateSchedule({ type: 'DAILY', time: legacyDailyRunTime }) : { type: 'ONCE' };
}

function nextScheduledRunAt(schedule: CampaignSchedule, from = new Date()): string | null {
  if (schedule.type === 'ONCE') return null;
  if (schedule.type === 'MINUTELY') return new Date(from.getTime() + schedule.intervalMinutes * 60 * 1_000).toISOString();
  if (schedule.type === 'HOURLY') return new Date(from.getTime() + schedule.intervalHours * 60 * 60 * 1_000).toISOString();
  if (schedule.type === 'DAILY') return nextRunAtForTime(schedule.time, from).toISOString();
  if (schedule.type === 'EVERY_N_DAYS') return nextRunAtForTime(schedule.time, from, schedule.intervalDays - 1).toISOString();
  for (let offset = 0; offset <= 7; offset += 1) {
    const candidate = new Date(from);
    candidate.setDate(candidate.getDate() + offset);
    const [hours, minutes] = schedule.time.split(':').map(Number);
    candidate.setHours(hours, minutes, 0, 0);
    if (schedule.weekdays.includes(candidate.getDay()) && candidate.getTime() > from.getTime()) return candidate.toISOString();
  }
  throw new Error('Unable to calculate the next weekly run.');
}

export class CampaignService {
  private workers = new Map<string, Promise<void>>();
  private workerWakeups = new Map<string, () => void>();
  private pendingWarmups = new Map<string, number>();
  // Armed timers for campaigns auto-paused on the daily send budget: each one
  // fires when the budget refills and resumes its campaign without an operator.
  // The durable record is campaigns.auto_resume_at, so a restart re-arms them
  // (see sweepAutoResumes) instead of losing the pending resume.
  private autoResumeTimers = new Map<string, NodeJS.Timeout>();
  // One serial queue per account (a CampaignService exists per WhatsApp
  // account): every message send goes through it, so the minimum gap between
  // sends holds across concurrent campaigns, not just inside one campaign.
  private accountSendQueue: Promise<void> = Promise.resolve();
  private lastSendAtMs = 0;
  // Targets this process is actively sending. resume()/start() must not heal
  // these back to QUEUED: the network call may still be in flight.
  private readonly inFlightTargets = new Set<string>();
  // Last successful targetAllGroups reconciliation per campaign, in ms.
  private lastAllGroupReconcile = new Map<string, number>();
  // After the connection returns, sends stay gated until this wall-clock time.
  // Drawn once per reconnect (see the constructor subscription) so the account
  // sits quiet on the server side while the freshly resumed session settles.
  private settleUntilMs: number | null = null;
  private settleTimer: NodeJS.Timeout | null = null;
  // When the current outage began, so a brief flap does not trigger a fresh
  // quiet window on a session that never really went away.
  private disconnectedAtMs: number | null = null;
  private lastConnectionState: WhatsAppStatus['state'] | null = null;
  // Account-level circuit breaker: consecutive send failures trip it, pausing
  // every running campaign until an operator acts (see tripCircuitBreaker).
  private consecutiveSendFailures = 0;
  private circuitOpen = false;

  public constructor(private readonly whatsapp: WhatsAppManager, private readonly logger: FastifyBaseLogger, private readonly accountId = 'main', private readonly pacing: CampaignPacing = DEFAULT_PACING) {
    // A reconnect (or a first connect after boot) is treated as the account
    // coming back online, so every send waits out one quiet window. Status
    // events only fire on change, and the manager is always pre-start when this
    // service subscribes, so the first open of the process is observed too.
    this.lastConnectionState = this.whatsapp.getStatus().state;
    this.whatsapp.subscribe((status) => {
      if (status.state !== 'CONNECTED') {
        // Remember when the outage started. A close that arrives during a
        // reconnect attempt keeps the original timestamp, so the outage is
        // measured from the real drop.
        this.disconnectedAtMs ??= Date.now();
      } else if (this.lastConnectionState !== 'CONNECTED') {
        const outageMs = this.disconnectedAtMs === null ? undefined : Date.now() - this.disconnectedAtMs;
        this.disconnectedAtMs = null;
        // A brief flap is not a resumed session: stacking another 2–5 minutes
        // of silence on a healthy connection only wastes sending time. A real
        // outage still gets its full quiet window, because the session was
        // genuinely resumed on the server side.
        const flapMs = (this.pacing.reconnectFlapSeconds ?? RECONNECT_FLAP_SECONDS) * 1_000;
        if (outageMs === undefined || outageMs >= flapMs) {
          const settleMs = this.pacing.reconnectSettleMs();
          this.settleUntilMs = Date.now() + settleMs;
          this.logger.info({ accountId, outageSeconds: outageMs === undefined ? null : Math.round(outageMs / 1_000), settleSeconds: Math.round(settleMs / 1_000) }, 'WhatsApp connected; sends are gated until the settle window passes');
          // Wake the workers the moment the settle window ends instead of
          // letting the next send wait for the 60-second worker poll.
          if (this.settleTimer) clearTimeout(this.settleTimer);
          this.settleTimer = setTimeout(() => {
            this.settleTimer = null;
            this.settleUntilMs = null;
            void this.resumeRunningWorkers();
          }, settleMs);
          this.settleTimer.unref?.();
        } else {
          this.logger.info({ accountId, outageSeconds: Math.round(outageMs / 1_000) }, 'WhatsApp reconnected after a brief flap; no settle window needed');
        }
      }
      this.lastConnectionState = status.state;
      if (status.state === 'CONNECTED') {
        void this.resumeRunningWorkers();
        void this.sweepAutoResumes();
      }
    });
    this.whatsapp.subscribeGroupJoined((group) => this.addJoinedGroupToCampaigns(group));
  }

  public async captureManualSource(input: ManualSourceInput): Promise<{ id: string; preview: string; text: string; hasImage: boolean; createdAt: string; sources: CapturedSource[] }> {
    const label = input.label === undefined ? 'Manual message' : validText(input.label, 'label', 120);
    const files = Array.isArray(input.files) && input.files.length >= 1 ? input.files : undefined;
    // Combined edit: refresh the selected existing rows in place and capture
    // the new files as additional rows, in one ordered source list.
    if (files && input.updateSourceIds !== undefined) return this.captureCombined(input, label, files);
    if (files) return this.captureManualFiles(input.text, label, files);
    // Caption/text-only edits keep the existing media rows and refresh their
    // payload in place, so the stored media data is never re-encoded or dropped.
    if (input.updateSourceIds !== undefined) {
      const ids = await this.resolveSourceMessageIdList(input.updateSourceIds, 'updateSourceIds');
      const text = captionText(input.text, 4096);
      const createdAt = now();
      const { sources, hasImage } = await this.refreshCapturedSourceCaptions(ids, text);
      return { id: ids[0], preview: label, text, hasImage, createdAt, sources };
    }
    // Legacy single-message path, unchanged: one text row, or one image row when
    // imageDataUrl is given. The shared textarea text doubles as the caption.
    const text = validText(input.text, 'text', 4096);
    const imageDataUrl = typeof input.imageDataUrl === 'string' ? input.imageDataUrl : undefined;
    if (imageDataUrl && (!/^data:image\/(png|jpe?g|webp);base64,/.test(imageDataUrl) || imageDataUrl.length > 6_000_000)) throw new Error('Image must be a PNG, JPEG, or WebP under about 4 MB.');
    const preparedImage = imageDataUrl ? await prepareCampaignImage(imageDataUrl) : undefined;
    const id = randomUUID();
    const createdAt = now();
    // Only content deliberately entered into this endpoint is persisted. We do not read chat history.
    await db.insert(sourceMessages).values({
      id, accountId: this.accountId,
      chatJid: `manual:${id}`,
      messageId: `manual:${id}`,
      payload: JSON.stringify(preparedImage ? { imageDataUrl: preparedImage.dataUrl, caption: text } : { text }),
      preview: label,
      createdAt,
    });
    return { id, preview: label, text, hasImage: Boolean(preparedImage), createdAt, sources: [{ id, kind: preparedImage ? 'image' : 'text', preview: label }] };
  }

  /** Refresh the caption/text of the given source rows, in id order, keeping
   *  their stored media payload untouched. Shared by the updateSourceIds-only
   *  edit and the combined edit so the two paths cannot drift. */
  private async refreshCapturedSourceCaptions(ids: string[], text: string): Promise<{ sources: CapturedSource[]; hasImage: boolean }> {
    const rows = await db.select({ id: sourceMessages.id, payload: sourceMessages.payload, preview: sourceMessages.preview })
      .from(sourceMessages).where(and(eq(sourceMessages.accountId, this.accountId), inArray(sourceMessages.id, ids)));
    const byId = new Map(rows.map((row) => [row.id, row]));
    const sources: CapturedSource[] = [];
    let hasImage = false;
    for (const id of ids) {
      const row = byId.get(id);
      if (!row) throw new Error('The selected manual source message was not found.');
      if (sourceKindFromPayload(row.payload) === 'image') hasImage = true;
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.payload);
      } catch { /* A broken stored payload is handled below with the same message the send loop uses. */ }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('The stored source message is invalid.');
      const content = parsed as { text?: unknown; caption?: unknown; imageDataUrl?: unknown; videoDataUrl?: unknown };
      // Media stays exactly as stored; only the shared caption/text is refreshed.
      if (typeof content.imageDataUrl === 'string') content.caption = text;
      else if (typeof content.videoDataUrl === 'string') content.caption = text;
      else if (typeof content.text === 'string') {
        // Only media captions may be empty; an empty text row would send nothing.
        if (!text) throw new Error('A text source cannot be empty; remove it or keep at least one character.');
        content.text = text;
      } else throw new Error('The stored source message is invalid.');
      await db.update(sourceMessages).set({ payload: JSON.stringify(content) }).where(eq(sourceMessages.id, id));
      sources.push({ id, kind: sourceKindFromPayload(row.payload), preview: row.preview });
    }
    return { sources, hasImage };
  }

  /** Combined capture: refresh the selected existing rows' caption in place and
   *  add new files as additional rows, returning one ordered source list with
   *  the existing sources first, then the new captures. The combined list
   *  defines campaign_sources position order downstream. */
  private async captureCombined(input: ManualSourceInput, label: string, files: unknown[]): Promise<{ id: string; preview: string; text: string; hasImage: boolean; createdAt: string; sources: CapturedSource[] }> {
    const ids = await this.resolveSourceMessageIdList(input.updateSourceIds, 'updateSourceIds');
    // The cap covers the existing and the new rows together.
    if (ids.length + files.length > 10) throw new Error('A campaign can contain at most 10 files.');
    const text = captionText(input.text, 4096);
    const { sources: existingSources, hasImage: existingHasImage } = await this.refreshCapturedSourceCaptions(ids, text);
    const captured = await this.captureManualFiles(text, label, files);
    return { id: ids[0], preview: label, text, hasImage: existingHasImage || captured.hasImage, createdAt: captured.createdAt, sources: [...existingSources, ...captured.sources] };
  }

  private async captureManualFiles(textInput: unknown, label: string, files: unknown[]): Promise<{ id: string; preview: string; text: string; hasImage: boolean; createdAt: string; sources: CapturedSource[] }> {
    if (files.length > 10) throw new Error('A campaign can contain at most 10 files.');
    // Media needs no caption, so the shared text may be empty here; the usual
    // upper bound still applies. The text is the caption for every file.
    if (typeof textInput !== 'string' || textInput.trim().length > 4096) throw new Error('text must be between 1 and 4096 characters.');
    const text = textInput.trim();
    type ValidatedFile = { kind: 'image' | 'video'; dataUrl: string; name: string | null };
    const validated: ValidatedFile[] = files.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Every file must be an image or a video.');
      const file = entry as Record<string, unknown>;
      if (file.kind !== 'image' && file.kind !== 'video') throw new Error('Every file must be an image or a video.');
      const dataUrl = file.dataUrl;
      if (typeof dataUrl !== 'string') throw new Error('Every file needs a data URL string.');
      if (file.kind === 'image') {
        if (!/^data:image\/(png|jpe?g|webp);base64,/.test(dataUrl) || dataUrl.length > 6_000_000) throw new Error('Image must be a PNG, JPEG, or WebP under about 4 MB.');
      } else {
        if (!/^data:video\/mp4;base64,/.test(dataUrl) || dataUrl.length > 22_400_000) throw new Error('Video must be an MP4 under about 16 MB.');
        const encoded = dataUrl.slice(dataUrl.indexOf(',') + 1);
        if (!Buffer.from(encoded, 'base64').length) throw new Error('Video data is empty.');
      }
      let name: string | null = null;
      if (file.name !== undefined) {
        if (typeof file.name !== 'string' || file.name.length > 120) throw new Error('Each file name must be at most 120 characters.');
        name = file.name;
      }
      return { kind: file.kind, dataUrl, name };
    });
    const createdAt = now();
    const sources: CapturedSource[] = [];
    let firstId: string | null = null;
    let hasImage = false;
    // One sourceMessages row per file, in order. Raw data URLs are stored
    // untouched; sharp stays image-only for the send path.
    for (const [index, file] of validated.entries()) {
      const id = randomUUID();
      firstId ??= id;
      if (file.kind === 'image') hasImage = true;
      const payload = file.kind === 'image'
        ? { kind: 'image', imageDataUrl: file.dataUrl, caption: text }
        : { kind: 'video', videoDataUrl: file.dataUrl, caption: text };
      const preview = file.name ? `${label} — ${file.kind}: ${file.name}` : `${label} — ${file.kind} file ${index + 1}`;
      await db.insert(sourceMessages).values({
        id, accountId: this.accountId,
        chatJid: `manual:${id}`,
        messageId: `manual:${id}`,
        payload: JSON.stringify(payload),
        preview,
        createdAt,
      });
      sources.push({ id, kind: file.kind, preview });
    }
    return { id: firstId!, preview: label, text, hasImage, createdAt, sources };
  }

  /** Resolve the ordered source-message list for a campaign input. The new
   *  multi-file field wins when both are present; the legacy single ID is the
   *  fallback. Every referenced message must exist for this account. */
  private async resolveSourceMessageIds(sourceMessageIds: unknown, sourceMessageId: unknown, sourceAccountId = this.accountId): Promise<string[]> {
    if (sourceMessageIds !== undefined) return this.resolveSourceMessageIdList(sourceMessageIds, 'sourceMessageIds', sourceAccountId);
    if (sourceMessageId === undefined) throw new Error('A campaign needs at least one source message.');
    const single = validText(sourceMessageId, 'sourceMessageId', 128);
    await this.assertSourceMessagesExist([single], sourceAccountId);
    return [single];
  }

  /** Validate one source-message ID list for a named input field: an array of
   *  at most 10 non-empty trimmed strings, no duplicates, and every message
   *  existing for this account. Shared by the campaign input and the manual
   *  capture update path, each with its own field name in error messages. */
  private async resolveSourceMessageIdList(value: unknown, field: string, sourceAccountId = this.accountId): Promise<string[]> {
    if (!Array.isArray(value)) throw new Error(`${field} must be an array of source message IDs.`);
    const ids = value as unknown[];
    if (ids.length === 0) throw new Error('A campaign needs at least one source message.');
    if (ids.length > 10) throw new Error('A campaign can contain at most 10 source messages.');
    const trimmed: string[] = [];
    for (const entry of ids) {
      if (typeof entry !== 'string' || entry.trim().length === 0 || entry.trim().length > 128) {
        throw new Error('Each source message ID must be a non-empty string of at most 128 characters.');
      }
      trimmed.push(entry.trim());
    }
    if (new Set(trimmed).size !== trimmed.length) throw new Error('Each source message can be selected only once.');
    await this.assertSourceMessagesExist(trimmed, sourceAccountId);
    return trimmed;
  }

  private async assertSourceMessagesExist(ids: string[], sourceAccountId = this.accountId): Promise<void> {
    const found = await db.select({ id: sourceMessages.id }).from(sourceMessages)
      .where(and(eq(sourceMessages.accountId, sourceAccountId), inArray(sourceMessages.id, ids)));
    const known = new Set(found.map((row) => row.id));
    if (ids.some((id) => !known.has(id))) throw new Error('The selected manual source message was not found.');
  }

  /** Every non-excluded group on this account, for a targetAllGroups plan. */
  private async allNonExcludedGroupJids(): Promise<string[]> {
    const rows = await db.select({ jid: groups.whatsappGroupJid }).from(groups)
      .where(and(eq(groups.accountId, this.accountId), eq(groups.isExcluded, false)));
    if (rows.length === 0) throw new Error('No groups are available on this account.');
    return rows.map((row) => row.jid);
  }

  /** A group status is one text or caption of at most 1,024 characters; video is gated by the spike. */
  private async assertStatusSources(ids: string[], sourceAccountId: string): Promise<void> {
    // Validate in SQL instead of parsing each stored payload: a media payload
    // carries megabytes of base64 after the fields checked here, so loading and
    // JSON-parsing it made every status save slower for no benefit.
    const valid = sql<number>`case when json_valid(${sourceMessages.payload}) then 1 else 0 end`;
    const rows = await db.select({
      textLength: sql<number>`case when ${valid} = 1 then length(coalesce(json_extract(${sourceMessages.payload}, '$.text'), '')) else 0 end`,
      captionLength: sql<number>`case when ${valid} = 1 then length(coalesce(json_extract(${sourceMessages.payload}, '$.caption'), '')) else 0 end`,
      hasText: sql<number>`case when ${valid} = 1 and json_type(${sourceMessages.payload}, '$.text') = 'text' then 1 else 0 end`,
      hasVideo: sql<number>`case when ${valid} = 1 and json_type(${sourceMessages.payload}, '$.videoDataUrl') = 'text' then 1 else 0 end`,
    }).from(sourceMessages)
      .where(and(eq(sourceMessages.accountId, sourceAccountId), inArray(sourceMessages.id, ids)));
    if (rows.length !== ids.length) throw new Error('The selected manual source message was not found.');
    for (const row of rows) {
      const length = row.hasText ? row.textLength : row.captionLength;
      if (length > 1024) throw new Error('A group status can contain at most 1024 characters.');
      if (row.hasVideo && !GROUP_STATUS_VIDEO_SUPPORTED) {
        throw new Error('Group-status video is not supported yet; use text or an image.');
      }
    }
  }

  /** Replace the campaign's ordered source list only when it actually changed.
   *  These rows are not delivery state: work() reads them at send time, so
   *  deleting and re-inserting them during a live edit is safe. */
  private async syncCampaignSources(campaignId: string, sourceIds: string[]): Promise<void> {
    const existing = await db.select({ sourceMessageId: campaignSources.sourceMessageId }).from(campaignSources)
      .where(eq(campaignSources.campaignId, campaignId)).orderBy(asc(campaignSources.position));
    const unchanged = existing.length === sourceIds.length
      && existing.every((row, index) => row.sourceMessageId === sourceIds[index]);
    if (unchanged) return;
    await db.delete(campaignSources).where(eq(campaignSources.campaignId, campaignId));
    const createdAt = now();
    for (const [position, sourceId] of sourceIds.entries()) {
      await db.insert(campaignSources).values({ id: randomUUID(), campaignId, sourceMessageId: sourceId, position, createdAt });
    }
  }

  /**
   * Validate a campaign input once. The source messages are checked against
   * the account that captured them, which may differ from the account that
   * sends a distributed shard.
   */
  public async plan(input: CampaignInput, sourceAccountId = this.accountId): Promise<CampaignPlan> {
    const name = validText(input.name, 'name', 120);
    const deliveryMode = deliveryModeFrom(input.deliveryMode);
    const targetAllGroups = targetAllGroupsFrom(input.targetAllGroups, deliveryMode);
    const sourceIds = await this.resolveSourceMessageIds(input.sourceMessageIds, input.sourceMessageId, sourceAccountId);
    const groupJids = targetAllGroups ? await this.allNonExcludedGroupJids() : validateExplicitTargets(input.groupJids);
    const autoAddJoinedGroups = autoAddJoinedGroupsFrom(input.autoAddJoinedGroups);
    const shuffleOrder = shuffleOrderFrom(input.shuffleOrder);
    if (deliveryMode === 'GROUP_STATUS') await this.assertStatusSources(sourceIds, sourceAccountId);
    const schedule = input.schedule === undefined && input.dailyRunTime ? validateSchedule({ type: 'DAILY', time: input.dailyRunTime }) : validateSchedule(input.schedule);
    return { name, sourceIds, groupJids, schedule, autoAddJoinedGroups, shuffleOrder, deliveryMode, targetAllGroups };
  }

  private async selectTargets(groupJids: string[]) {
    const selectedGroups = await db.select({ jid: groups.whatsappGroupJid, name: groups.name, lastCampaignSentAt: groups.lastCampaignSentAt, isExcluded: groups.isExcluded })
      .from(groups).where(and(eq(groups.accountId, this.accountId), inArray(groups.whatsappGroupJid, groupJids)));
    const byJid = new Map(selectedGroups.map((group) => [group.jid, group]));
    const missing = groupJids.filter((jid) => !byJid.has(jid));
    if (missing.length) throw new Error('Every target must be a group synced from the linked WhatsApp account.');
    if (selectedGroups.some((group) => group.isExcluded)) throw new Error('Excluded groups cannot be included in a campaign. Remove the exclusion first if you want to use one.');
    return { selectedGroups, byJid };
  }

  /** Insert one campaign row (a shard, when distributed) for a target subset. */
  public async createFromPlan(plan: CampaignPlan, groupJids: string[], options: CampaignShardOptions = {}) {
    const { selectedGroups, byJid } = groupJids.length > 0
      ? await this.selectTargets(groupJids)
      : { selectedGroups: [], byJid: new Map<string, { name: string }>() };
    const sourceAccountId = options.sourceAccountId ?? this.accountId;
    const distributionId = options.distributionId ?? null;
    const id = randomUUID();
    const createdAt = now();
    // The interval_seconds columns are legacy and inert: pacing is randomized
    // and built in (see safety/limits.ts). They stay because the columns are
    // NOT NULL without a default in the original bootstrap schema.
    await db.insert(campaigns).values({
      id, accountId: this.accountId, distributionId, sourceAccountId,
      name: plan.name, sourceMessageReference: plan.sourceIds[0], status: 'DRAFT', intervalSeconds: 0, intervalSecondsList: '[0]',
      dailyRunTime: plan.schedule.type === 'DAILY' ? plan.schedule.time : null, nextRunAt: null, lastRunAt: null,
      scheduleConfig: JSON.stringify(plan.schedule), autoAddJoinedGroups: plan.autoAddJoinedGroups, shuffleOrder: plan.shuffleOrder,
      deliveryMode: plan.deliveryMode, targetAllGroups: plan.targetAllGroups,
      createdAt, startedAt: null, completedAt: null,
    });
    for (const [position, sourceId] of plan.sourceIds.entries()) {
      await db.insert(campaignSources).values({ id: randomUUID(), campaignId: id, sourceMessageId: sourceId, position, createdAt });
    }
    const targetRows: Array<typeof campaignTargets.$inferInsert> = groupJids.map((jid, position) => {
      const group = byJid.get(jid)!;
      return { id: randomUUID(), campaignId: id, groupJid: jid, groupName: group.name, position, status: 'QUEUED', scheduledAt: null, sentAt: null, errorMessage: null, attemptCount: 0 };
    });
    // Groups nobody in the split is a member of wait in UNCOVERED until an
    // account joins them and a rebalance promotes them.
    const uncoveredJids = options.uncoveredJids ?? [];
    if (uncoveredJids.length > 0) {
      const known = await db.select({ jid: groups.whatsappGroupJid, name: groups.name }).from(groups)
        .where(inArray(groups.whatsappGroupJid, uncoveredJids));
      const nameByJid = new Map(known.map((row) => [row.jid, row.name]));
      for (const [offset, jid] of uncoveredJids.entries()) {
        targetRows.push({
          id: randomUUID(), campaignId: id, groupJid: jid, groupName: nameByJid.get(jid) ?? jid,
          position: groupJids.length + offset, status: 'UNCOVERED', scheduledAt: null, sentAt: null,
          errorMessage: 'Waiting for an account that is a member of this group.', attemptCount: 0,
        });
      }
    }
    await insertCampaignTargets(targetRows);
    return { ...(await this.get(id)), warnings: cooldownWarnings(selectedGroups) };
  }

  public async create(input: CampaignInput) {
    const plan = await this.plan(input);
    return this.createFromPlan(plan, plan.groupJids);
  }

  public async list() {
    const rows = await db.select().from(campaigns).where(eq(campaigns.accountId, this.accountId)).orderBy(asc(campaigns.createdAt));
    if (rows.length === 0) return [];
    const ids = rows.map((campaign) => campaign.id);
    // CANCELLED rows are removed targets kept only so a later re-add can reuse
    // them; they must not inflate the card's group count or "waiting" progress.
    const targetRows = await db.select().from(campaignTargets)
      .where(and(inArray(campaignTargets.campaignId, ids), ne(campaignTargets.status, 'CANCELLED')))
      .orderBy(asc(campaignTargets.campaignId), asc(campaignTargets.position));
    // One query for every source row instead of one campaign detail query per
    // campaign, and only a payload prefix instead of the megabytes of base64
    // stored after it.
    const sourceRows = await db.select({
      campaignId: campaignSources.campaignId,
      sourceMessageId: campaignSources.sourceMessageId,
      prefix: sql<string>`substr(${sourceMessages.payload}, 1, 160)`,
      preview: sourceMessages.preview,
    })
      .from(campaignSources)
      .innerJoin(sourceMessages, eq(campaignSources.sourceMessageId, sourceMessages.id))
      .where(inArray(campaignSources.campaignId, ids))
      .orderBy(asc(campaignSources.campaignId), asc(campaignSources.position));
    const legacyIds = [...new Set(rows
      .filter((campaign) => !sourceRows.some((source) => source.campaignId === campaign.id))
      .map((campaign) => campaign.sourceMessageReference))];
    const legacyRows = legacyIds.length === 0 ? [] : await db.select({
      id: sourceMessages.id,
      prefix: sql<string>`substr(${sourceMessages.payload}, 1, 160)`,
      preview: sourceMessages.preview,
    }).from(sourceMessages)
      .where(inArray(sourceMessages.id, legacyIds));
    const legacyById = new Map(legacyRows.map((row) => [row.id, row]));

    const targetJids = [...new Set(targetRows.map((target) => target.groupJid))];
    const recent = targetJids.length === 0 ? [] : await db.select({ jid: groups.whatsappGroupJid, lastCampaignSentAt: groups.lastCampaignSentAt })
      .from(groups).where(and(eq(groups.accountId, this.accountId), inArray(groups.whatsappGroupJid, targetJids)));
    const recentByJid = new Map(recent.map((group) => [group.jid, group]));

    const targetsByCampaign = new Map<string, (typeof targetRows)[number][]>();
    for (const target of targetRows) {
      const list = targetsByCampaign.get(target.campaignId) ?? [];
      list.push(target);
      targetsByCampaign.set(target.campaignId, list);
    }
    const sourcesByCampaign = new Map<string, (typeof sourceRows)[number][]>();
    for (const source of sourceRows) {
      const list = sourcesByCampaign.get(source.campaignId) ?? [];
      list.push(source);
      sourcesByCampaign.set(source.campaignId, list);
    }

    return rows.map((campaign) => {
      const targets = targetsByCampaign.get(campaign.id) ?? [];
      let sources: CapturedSource[] = (sourcesByCampaign.get(campaign.id) ?? [])
        .map((source) => ({ id: source.sourceMessageId, kind: sourceKindFromPrefix(source.prefix), preview: source.preview }));
      if (sources.length === 0) {
        const legacy = legacyById.get(campaign.sourceMessageReference);
        if (legacy) sources = [{ id: legacy.id, kind: sourceKindFromPrefix(legacy.prefix), preview: legacy.preview }];
      }
      const warnings = cooldownWarnings(targets.flatMap((target) => {
        const group = recentByJid.get(target.groupJid);
        return group ? [group] : [];
      }));
      // Editing loads the detail endpoint, so the polled list can stay small.
      return { ...campaign, targets, sources, sourceContent: null, warnings };
    });
  }

  public async get(id: string) {
    const [campaign] = await db.select().from(campaigns).where(and(eq(campaigns.id, id), eq(campaigns.accountId, this.accountId))).limit(1);
    if (!campaign) throw new Error('Campaign not found.');
    // A distributed campaign's source messages stay owned by the account that
    // captured them, even when a different account sends this shard.
    const sourceAccountId = campaign.sourceAccountId ?? this.accountId;
    // Removed (CANCELLED) rows stay in the database for re-adds but are not
    // part of the campaign's current target list.
    const targets = await db.select().from(campaignTargets)
      .where(and(eq(campaignTargets.campaignId, id), ne(campaignTargets.status, 'CANCELLED')))
      .orderBy(asc(campaignTargets.position));
    // Read only a payload prefix plus the JSON text fields: selecting the full
    // payload pulled megabytes of base64 into Node for every campaign load.
    const sourceFields = {
      id: sourceMessages.id,
      prefix: sql<string>`substr(${sourceMessages.payload}, 1, 160)`,
      text: sql<string | null>`case when json_valid(${sourceMessages.payload}) then json_extract(${sourceMessages.payload}, '$.text') end`,
      caption: sql<string | null>`case when json_valid(${sourceMessages.payload}) then json_extract(${sourceMessages.payload}, '$.caption') end`,
      preview: sourceMessages.preview,
    };
    const sourceRows = await db.select({ ...sourceFields, sourceMessageId: campaignSources.sourceMessageId })
      .from(campaignSources)
      .innerJoin(sourceMessages, eq(campaignSources.sourceMessageId, sourceMessages.id))
      .where(and(eq(campaignSources.campaignId, id), eq(sourceMessages.accountId, sourceAccountId)))
      .orderBy(asc(campaignSources.position));
    // Legacy campaigns (created before campaign_sources existed) have no rows;
    // fall back to the single source_message_reference entry.
    let first: { prefix: string; text: string | null; caption: string | null } | null = null;
    let sources: CapturedSource[] = [];
    if (sourceRows.length) {
      sources = sourceRows.map((row) => ({ id: row.sourceMessageId, kind: sourceKindFromPrefix(row.prefix), preview: row.preview }));
      first = sourceRows[0];
    } else {
      const [source] = await db.select(sourceFields).from(sourceMessages)
        .where(and(eq(sourceMessages.id, campaign.sourceMessageReference), eq(sourceMessages.accountId, sourceAccountId))).limit(1);
      if (source) {
        first = source;
        sources = [{ id: campaign.sourceMessageReference, kind: sourceKindFromPrefix(source.prefix), preview: source.preview }];
      }
    }
    // Legacy semantics: hasImage follows whether the first source is an image.
    const text = typeof first?.text === 'string' ? first.text : typeof first?.caption === 'string' ? first.caption : '';
    const sourceContent: { text: string; hasImage: boolean } | null = first
      ? { text, hasImage: sourceKindFromPrefix(first.prefix) === 'image' }
      : null;
    const recent = await db.select({ jid: groups.whatsappGroupJid, lastCampaignSentAt: groups.lastCampaignSentAt }).from(groups)
      .where(and(eq(groups.accountId, this.accountId), inArray(groups.whatsappGroupJid, targets.map((target) => target.groupJid))));
    return { ...campaign, targets, sources, sourceContent, warnings: cooldownWarnings(recent) };
  }

  public async start(id: string) {
    const campaign = await this.requireStatus(id, ['DRAFT', 'QUEUED', 'PAUSED']);
    if (campaign.deliveryMode === 'GROUP_STATUS' && this.whatsapp.getStatus().state !== 'CONNECTED') {
      throw new Error('WhatsApp must be connected before starting a group-status campaign.');
    }
    // An operator deliberately (re)starting a campaign clears the account
    // circuit breaker: they have chosen to retry, so failures count fresh.
    this.circuitOpen = false;
    this.consecutiveSendFailures = 0;
    // Heal rows that an older build left stuck in SENDING (a paused campaign
    // has no in-flight send, so releasing them cannot double-send).
    await this.releaseStuckSendingRows(id);
    const startedAt = now();
    const schedule = storedSchedule(campaign.scheduleConfig, campaign.dailyRunTime);
    const nextRunAt = schedule.type !== 'ONCE'
      ? (campaign.nextRunAt && Date.parse(campaign.nextRunAt) > Date.now() ? campaign.nextRunAt : nextScheduledRunAt(schedule))
      : null;
    this.clearAutoResumeTimer(id);
    await db.update(campaigns).set({ status: 'RUNNING', startedAt: campaign.startedAt ?? startedAt, completedAt: null, nextRunAt, pauseReason: null, autoResumeAt: null }).where(eq(campaigns.id, id));
    if (nextRunAt) await db.update(campaignTargets).set({ scheduledAt: nextRunAt }).where(eq(campaignTargets.campaignId, id));
    this.pendingWarmups.set(id, this.pacing.warmupSeconds());
    this.runWorker(id);
    return this.get(id);
  }

  /** Start a saved campaign immediately, without changing its recurring schedule. */
  public async runNow(id: string) {
    const [campaign] = await db.select().from(campaigns).where(and(eq(campaigns.id, id), eq(campaigns.accountId, this.accountId))).limit(1);
    if (!campaign) throw new Error('Campaign not found.');
    if (campaign.deliveryMode === 'GROUP_STATUS' && this.whatsapp.getStatus().state !== 'CONNECTED') {
      throw new Error('WhatsApp must be connected before starting a group-status campaign.');
    }
    // Same operator-action semantics as start(): retrying is a fresh start.
    this.circuitOpen = false;
    this.consecutiveSendFailures = 0;
    this.clearAutoResumeTimer(id);
    if (campaign.status === 'STOPPED' || campaign.status === 'COMPLETED') {
      await db.update(campaignTargets).set({ status: 'QUEUED', scheduledAt: null, sentAt: null, errorMessage: null, attemptCount: 0 })
        .where(and(eq(campaignTargets.campaignId, id), ne(campaignTargets.status, 'UNCOVERED')));
    }
    if (campaign.status === 'DRAFT' || campaign.status === 'QUEUED' || campaign.status === 'PAUSED' || campaign.status === 'STOPPED' || campaign.status === 'COMPLETED') {
      await db.update(campaigns).set({ status: 'RUNNING', startedAt: campaign.startedAt ?? now(), completedAt: null, nextRunAt: null, pauseReason: null, autoResumeAt: null })
        .where(eq(campaigns.id, id));
    } else {
      await db.update(campaigns).set({ nextRunAt: null, pauseReason: null, autoResumeAt: null }).where(eq(campaigns.id, id));
    }
    await db.update(campaignTargets).set({ scheduledAt: null }).where(eq(campaignTargets.campaignId, id));
    this.wakeWorker(id);
    this.pendingWarmups.set(id, this.pacing.warmupSeconds());
    this.runWorker(id);
    return this.get(id);
  }

  public async update(id: string, input: CampaignInput) {
    const campaign = await this.requireStatus(id, ['DRAFT', 'QUEUED', 'RUNNING', 'PAUSED', 'COMPLETED', 'STOPPED']);
    // Source messages are validated against the account that owns them, not
    // necessarily the account sending this shard.
    const plan = await this.plan(input, campaign.sourceAccountId ?? this.accountId);
    return this.updateFromPlan(id, plan, plan.groupJids);
  }

  /** Apply a validated plan and return the refreshed campaign detail. */
  public async updateFromPlan(id: string, plan: CampaignPlan, groupJids: string[], sourceAccountId?: string, uncoveredJids: string[] = []) {
    await this.applyPlan(id, plan, groupJids, sourceAccountId, uncoveredJids);
    return this.get(id);
  }

  /** Apply a validated plan to one campaign row (a shard when distributed). */
  public async applyPlan(id: string, plan: CampaignPlan, groupJids: string[], sourceAccountId?: string, uncoveredJids: string[] = []) {
    const campaign = await this.requireStatus(id, ['DRAFT', 'QUEUED', 'RUNNING', 'PAUSED', 'COMPLETED', 'STOPPED']);
    if (plan.deliveryMode !== campaign.deliveryMode) {
      throw new Error('A campaign cannot change its delivery mode; create a new campaign instead.');
    }
    const sourceOwner = sourceAccountId ?? campaign.sourceAccountId ?? this.accountId;
    const { byJid } = groupJids.length > 0
      ? await this.selectTargets(groupJids)
      : { byJid: new Map<string, { name: string }>() };
    const uncovered = [...new Set(uncoveredJids)];
    const uncoveredNames = new Map<string, string>();
    if (uncovered.length > 0) {
      const known = await db.select({ jid: groups.whatsappGroupJid, name: groups.name }).from(groups)
        .where(inArray(groups.whatsappGroupJid, uncovered));
      for (const row of known) if (!uncoveredNames.has(row.jid)) uncoveredNames.set(row.jid, row.name);
    }
    const nameFor = (jid: string) => byJid.get(jid)?.name ?? uncoveredNames.get(jid) ?? jid;

    const scheduleConfig = JSON.stringify(plan.schedule);
    const scheduleChanged = campaign.scheduleConfig !== scheduleConfig;
    const nextRunAt = campaign.status === 'RUNNING' && !scheduleChanged
      ? campaign.nextRunAt
      : plan.schedule.type === 'ONCE' ? null : nextScheduledRunAt(plan.schedule);
    await db.update(campaigns).set({
      name: plan.name, sourceMessageReference: plan.sourceIds[0], intervalSeconds: 0, intervalSecondsList: '[0]',
      dailyRunTime: plan.schedule.type === 'DAILY' ? plan.schedule.time : null, scheduleConfig, sourceAccountId: sourceOwner,
      autoAddJoinedGroups: plan.autoAddJoinedGroups, shuffleOrder: plan.shuffleOrder, targetAllGroups: plan.targetAllGroups, nextRunAt,
      lastRunAt: campaign.status === 'RUNNING' ? campaign.lastRunAt : null,
      completedAt: campaign.completedAt,
    }).where(eq(campaigns.id, id));
    await this.syncCampaignSources(id, plan.sourceIds);
    if (campaign.status === 'RUNNING') {
      // A live edit must never delete delivery history or a row currently
      // sending. New choices join the remaining queue; removed unsent rows are
      // cancelled so they cannot be delivered after the edit.
      const existingTargets = await db.select().from(campaignTargets).where(eq(campaignTargets.campaignId, id)).orderBy(asc(campaignTargets.position));
      const covered = new Set(groupJids);
      const uncoveredSet = new Set(uncovered);
      const selected = new Set([...covered, ...uncoveredSet]);
      for (const target of existingTargets) {
        const name = nameFor(target.groupJid);
        if (!selected.has(target.groupJid)) {
          // FAILED rows count as unsent: leaving them FAILED would resurrect
          // the group on the next run and re-select it when this campaign is
          // edited again, so a removal would never stick.
          if (target.status === 'QUEUED' || target.status === 'WAITING' || target.status === 'UNCOVERED' || target.status === 'FAILED') {
            await db.update(campaignTargets).set({ status: 'CANCELLED', errorMessage: 'Removed during a live campaign edit.' }).where(eq(campaignTargets.id, target.id));
          }
          continue;
        }
        if (!covered.has(target.groupJid) && target.status !== 'UNCOVERED') {
          // The group lost its member account on this shard: it waits, never sends.
          await db.update(campaignTargets).set({
            status: 'UNCOVERED', scheduledAt: null, sentAt: null, attemptCount: 0, groupName: name,
            errorMessage: 'Waiting for an account that is a member of this group.',
          }).where(eq(campaignTargets.id, target.id));
        } else if (covered.has(target.groupJid) && (target.status === 'UNCOVERED' || target.status === 'CANCELLED')) {
          // Re-adding a group that was previously uncovered or removed from a
          // live edit queues it again instead of leaving it stranded.
          await db.update(campaignTargets).set({
            status: 'QUEUED', scheduledAt: nextRunAt, sentAt: null, attemptCount: 0, groupName: name, errorMessage: null,
          }).where(eq(campaignTargets.id, target.id));
        } else if (target.groupName !== name) {
          await db.update(campaignTargets).set({ groupName: name }).where(eq(campaignTargets.id, target.id));
        }
      }
      const known = new Set(existingTargets.map((target) => target.groupJid));
      let position = (existingTargets.at(-1)?.position ?? -1) + 1;
      const inserted: Array<typeof campaignTargets.$inferInsert> = [];
      for (const jid of groupJids) {
        if (known.has(jid)) continue;
        const group = byJid.get(jid)!;
        inserted.push({ id: randomUUID(), campaignId: id, groupJid: jid, groupName: group.name, position, status: 'QUEUED', scheduledAt: nextRunAt, sentAt: null, errorMessage: null, attemptCount: 0 });
        position += 1;
      }
      for (const jid of uncovered) {
        if (known.has(jid)) continue;
        inserted.push({
          id: randomUUID(), campaignId: id, groupJid: jid, groupName: nameFor(jid), position,
          status: 'UNCOVERED', scheduledAt: null, sentAt: null,
          errorMessage: 'Waiting for an account that is a member of this group.', attemptCount: 0,
        });
        position += 1;
      }
      await insertCampaignTargets(inserted);
      this.wakeWorker(id);
      this.runWorker(id);
    } else {
      // Paused/stopped/completed rows keep their delivery history. Only the
      // still-pending rows are replaced by the new plan.
      await db.delete(campaignTargets).where(and(
        eq(campaignTargets.campaignId, id),
        inArray(campaignTargets.status, ['QUEUED', 'WAITING', 'UNCOVERED', 'CANCELLED', 'FAILED']),
      ));
      const retained = await db.select({ groupJid: campaignTargets.groupJid, position: campaignTargets.position })
        .from(campaignTargets).where(eq(campaignTargets.campaignId, id));
      const kept = new Set(retained.map((row) => row.groupJid));
      let position = retained.reduce((max, row) => Math.max(max, row.position), -1) + 1;
      const inserted: Array<typeof campaignTargets.$inferInsert> = [];
      for (const jid of groupJids) {
        if (kept.has(jid)) continue;
        const group = byJid.get(jid)!;
        inserted.push({ id: randomUUID(), campaignId: id, groupJid: jid, groupName: group.name, position, status: 'QUEUED', scheduledAt: null, sentAt: null, errorMessage: null, attemptCount: 0 });
        position += 1;
      }
      for (const jid of uncovered) {
        if (kept.has(jid)) continue;
        inserted.push({
          id: randomUUID(), campaignId: id, groupJid: jid, groupName: nameFor(jid), position,
          status: 'UNCOVERED', scheduledAt: null, sentAt: null,
          errorMessage: 'Waiting for an account that is a member of this group.', attemptCount: 0,
        });
        position += 1;
      }
      await insertCampaignTargets(inserted);
    }
  }

  public async pause(id: string) {
    await this.requireStatus(id, ['RUNNING']);
    // An operator pausing by hand stays paused: any pending budget auto-resume
    // is dropped so the campaign cannot restart itself behind their back.
    this.clearAutoResumeTimer(id);
    await db.update(campaigns).set({ status: 'PAUSED', autoResumeAt: null }).where(eq(campaigns.id, id));
    // Wake a sleeping loop so pause takes effect immediately instead of after
    // its current wait chunk.
    this.wakeWorker(id);
    return this.get(id);
  }

  public async resume(id: string) {
    await this.requireStatus(id, ['PAUSED']);
    // A paused campaign has no in-flight send: rows an older build left stuck
    // in SENDING are released back to the queue instead of blocking forever.
    await this.releaseStuckSendingRows(id);
    this.clearAutoResumeTimer(id);
    await db.update(campaigns).set({ status: 'RUNNING', pauseReason: null, autoResumeAt: null }).where(eq(campaigns.id, id));
    this.runWorker(id);
    return this.get(id);
  }

  /** Reset rows stranded in SENDING by a crashed process or an older build. */
  private async releaseStuckSendingRows(id: string): Promise<void> {
    const inFlight = [...this.inFlightTargets];
    await db.update(campaignTargets).set({ status: 'QUEUED', errorMessage: null })
      .where(and(
        eq(campaignTargets.campaignId, id),
        eq(campaignTargets.status, 'SENDING'),
        inFlight.length > 0 ? notInArray(campaignTargets.id, inFlight) : undefined,
      ));
  }

  public async stop(id: string) {
    await this.requireStatus(id, ['DRAFT', 'QUEUED', 'RUNNING', 'PAUSED']);
    const completedAt = now();
    this.clearAutoResumeTimer(id);
    await db.update(campaigns).set({ status: 'STOPPED', completedAt, pauseReason: null, autoResumeAt: null }).where(eq(campaigns.id, id));
    await db.update(campaignTargets).set({ status: 'CANCELLED' })
      .where(and(eq(campaignTargets.campaignId, id), inArray(campaignTargets.status, ['QUEUED', 'WAITING', 'UNCOVERED'])));
    // Mirror delete(): wake the sleeping loop so it exits instead of waiting
    // out its timer.
    this.wakeWorker(id);
    return this.get(id);
  }

  public async stopAll() {
    const active = await db.select({ id: campaigns.id }).from(campaigns).where(and(eq(campaigns.accountId, this.accountId), inArray(campaigns.status, ['DRAFT', 'QUEUED', 'RUNNING', 'PAUSED'])));
    await Promise.all(active.map((campaign) => this.stop(campaign.id)));
    return { stopped: active.length };
  }

  public async delete(id: string) {
    const [campaign] = await db.select().from(campaigns).where(and(eq(campaigns.id, id), eq(campaigns.accountId, this.accountId))).limit(1);
    if (!campaign) throw new Error('Campaign not found.');
    if (campaign.status === 'RUNNING') {
      // Mirror stop(): cancel what has not been sent yet, and wake the worker
      // so a sleeping loop exits instead of waiting out its timer.
      await db.update(campaignTargets).set({ status: 'CANCELLED', errorMessage: 'Campaign was deleted.' })
        .where(and(eq(campaignTargets.campaignId, id), inArray(campaignTargets.status, ['QUEUED', 'WAITING'])));
      this.wakeWorker(id);
    }
    this.clearAutoResumeTimer(id);
    // FK cascade (enabled by bootstrapDatabase) removes campaign_targets and
    // campaign_sources rows. source_messages are shared across campaigns and
    // are never deleted here.
    await db.delete(campaigns).where(and(eq(campaigns.id, id), eq(campaigns.accountId, this.accountId)));
    return { deleted: id };
  }

  public async recover() {
    // Never retry an ambiguous in-flight delivery after a process restart.
    const ownedCampaigns = await db.select({ id: campaigns.id }).from(campaigns).where(eq(campaigns.accountId, this.accountId));
    if (ownedCampaigns.length) {
      await db.update(campaignTargets).set({ status: 'FAILED', errorMessage: 'App restarted while delivery was in progress; it was not resent automatically.' })
        .where(and(eq(campaignTargets.status, 'SENDING'), inArray(campaignTargets.campaignId, ownedCampaigns.map((campaign) => campaign.id))));
    }
    await this.resumeRunningWorkers();
    await this.sweepAutoResumes();
  }

  private async addJoinedGroupToCampaigns(group: { jid: string; name: string }): Promise<void> {
    const [eligible] = await db.select({ isExcluded: groups.isExcluded }).from(groups)
      .where(and(eq(groups.accountId, this.accountId), eq(groups.whatsappGroupJid, group.jid))).limit(1);
    if (!eligible || eligible.isExcluded) return;
    const recipients = await db.select({ id: campaigns.id, status: campaigns.status, distributionId: campaigns.distributionId, sourceAccountId: campaigns.sourceAccountId }).from(campaigns).where(and(
      eq(campaigns.accountId, this.accountId),
      eq(campaigns.autoAddJoinedGroups, true),
      inArray(campaigns.status, ['DRAFT', 'QUEUED', 'RUNNING', 'PAUSED']),
    ));
    for (const campaign of recipients) {
      // Only the owner's joins may expand a distribution; an onboarding join
      // on a fresh account must never silently grow a campaign.
      if (campaign.distributionId && campaign.sourceAccountId !== this.accountId) continue;
      const key = campaign.distributionId ? `distribution:${campaign.distributionId}` : `campaign:${campaign.id}`;
      await withDistributionLock(key, async () => {
        const [fresh] = await db.select({ status: campaigns.status }).from(campaigns).where(eq(campaigns.id, campaign.id)).limit(1);
        if (!fresh || !['DRAFT', 'QUEUED', 'RUNNING', 'PAUSED'].includes(fresh.status)) return;
        const existing = await db.select({ id: campaignTargets.id }).from(campaignTargets)
          .where(and(eq(campaignTargets.campaignId, campaign.id), eq(campaignTargets.groupJid, group.jid))).limit(1);
        if (existing.length) return;
        // A distributed campaign must send to a group once, not once per shard.
        if (campaign.distributionId) {
          const [shared] = await db.select({ id: campaignTargets.id }).from(campaignTargets)
            .innerJoin(campaigns, eq(campaignTargets.campaignId, campaigns.id))
            .where(and(eq(campaigns.distributionId, campaign.distributionId), eq(campaignTargets.groupJid, group.jid))).limit(1);
          if (shared) return;
        }
        const rows = await db.select({ position: campaignTargets.position }).from(campaignTargets).where(eq(campaignTargets.campaignId, campaign.id)).orderBy(asc(campaignTargets.position));
        const position = (rows.at(-1)?.position ?? -1) + 1;
        await db.insert(campaignTargets).values({ id: randomUUID(), campaignId: campaign.id, groupJid: group.jid, groupName: group.name, position, status: 'QUEUED', scheduledAt: null, sentAt: null, errorMessage: null, attemptCount: 0 });
        if (fresh.status === 'RUNNING') this.runWorker(campaign.id);
        this.logger.info({ campaignId: campaign.id, groupJid: group.jid }, 'Added newly joined group to campaign');
      });
    }
  }

  /**
   * Add groups joined since the campaign was created and cancel groups the
   * account left. An empty live list is a transient fetch failure, not an
   * empty account, and must never cancel every target.
   */
  private async reconcileAllGroupTargets(campaignId: string, liveJids: string[]): Promise<void> {
    if (liveJids.length === 0) return;
    const [campaign] = await db.select({ distributionId: campaigns.distributionId, sourceAccountId: campaigns.sourceAccountId }).from(campaigns)
      .where(and(eq(campaigns.id, campaignId), eq(campaigns.accountId, this.accountId))).limit(1);
    if (!campaign) return;
    // targetAllGroups is a distribution-level view of the owner's groups. A
    // non-owner shard must not reconcile its own extra groups into the campaign.
    if (campaign.distributionId && campaign.sourceAccountId !== this.accountId) return;
    const key = campaign.distributionId ? `distribution:${campaign.distributionId}` : `campaign:${campaignId}`;
    await withDistributionLock(key, () => this.reconcileAllGroupTargetsLocked(campaignId, liveJids, campaign));
  }

  private async reconcileAllGroupTargetsLocked(
    campaignId: string,
    liveJids: string[],
    campaign: { distributionId: string | null },
  ): Promise<void> {
    const existing = await db.select({ id: campaignTargets.id, groupJid: campaignTargets.groupJid, status: campaignTargets.status, position: campaignTargets.position })
      .from(campaignTargets).where(eq(campaignTargets.campaignId, campaignId));
    const known = new Set(existing.map((target) => target.groupJid));
    // A distribution targets a group once. Groups assigned to another shard
    // are not "missing" here and must never be re-added to this shard.
    if (campaign.distributionId) {
      const distributed = await db.select({ groupJid: campaignTargets.groupJid }).from(campaignTargets)
        .innerJoin(campaigns, eq(campaignTargets.campaignId, campaigns.id))
        .where(eq(campaigns.distributionId, campaign.distributionId));
      for (const target of distributed) known.add(target.groupJid);
    }
    const live = new Set(liveJids);
    const missingJids = liveJids.filter((jid) => !known.has(jid));
    if (missingJids.length > 0) {
      const groupsToAdd = await db.select({ jid: groups.whatsappGroupJid, name: groups.name }).from(groups)
        .where(and(eq(groups.accountId, this.accountId), eq(groups.isExcluded, false), inArray(groups.whatsappGroupJid, missingJids)));
      let position = existing.reduce((max, target) => Math.max(max, target.position), -1) + 1;
      const inserted: Array<typeof campaignTargets.$inferInsert> = [];
      for (const group of groupsToAdd) {
        inserted.push({
          id: randomUUID(), campaignId, groupJid: group.jid, groupName: group.name, position,
          status: 'QUEUED', scheduledAt: null, sentAt: null, errorMessage: null, attemptCount: 0,
        });
        position += 1;
      }
      await insertCampaignTargets(inserted, { onConflictDoNothing: true });
    }
    const staleIds = existing
      .filter((target) => !live.has(target.groupJid) && (target.status === 'QUEUED' || target.status === 'WAITING' || target.status === 'FAILED'))
      .map((target) => target.id);
    if (staleIds.length > 0) {
      await db.update(campaignTargets).set({ status: 'CANCELLED', errorMessage: 'The account is no longer a member of this group.' })
        .where(inArray(campaignTargets.id, staleIds));
    }
  }

  /** Send a status source as an ordinary group message for a Community group. */
  private async sendFallbackMessage(socket: WASocket, groupJid: string, content: GroupStatusContent): Promise<void> {
    if ('text' in content) {
      await socket.sendMessage(groupJid, { text: content.text });
    } else if ('image' in content) {
      await socket.sendMessage(groupJid, { image: content.image, caption: content.caption, mimetype: 'image/jpeg' });
    } else {
      await socket.sendMessage(groupJid, { video: content.video, caption: content.caption, mimetype: 'video/mp4' });
    }
  }

  /** One status payload: text, an image with caption, or a gated video. */
  private async statusContentFromPayload(payload: string): Promise<GroupStatusContent> {
    const content: unknown = JSON.parse(payload);
    if (!content || typeof content !== 'object') throw new Error('The stored source message is invalid.');
    const source = content as { text?: unknown; imageDataUrl?: unknown; videoDataUrl?: unknown; caption?: unknown };
    if (typeof source.imageDataUrl === 'string' && typeof source.caption === 'string') {
      const image = await prepareCampaignImage(source.imageDataUrl);
      return { image: image.image, caption: source.caption };
    }
    if (typeof source.videoDataUrl === 'string' && typeof source.caption === 'string') {
      if (!GROUP_STATUS_VIDEO_SUPPORTED) throw new Error('Group-status video is not supported yet; use text or an image.');
      const encoded = source.videoDataUrl.slice(source.videoDataUrl.indexOf(',') + 1);
      return { video: Buffer.from(encoded, 'base64'), caption: source.caption };
    }
    if (typeof source.text === 'string') return { text: source.text };
    throw new Error('The stored source message is invalid.');
  }

  /** Ordered source payloads for delivery: campaign_sources rows by position,
   *  or the legacy single source_message_reference when no rows exist. Any
   *  missing referenced message is a hard error so the target fails cleanly. */
  private async loadOrderedSourcesForSend(campaignId: string, fallbackReference: string, sourceAccountId = this.accountId): Promise<Array<{ id: string; payload: string }>> {
    const stored = await db.select({ sourceMessageId: campaignSources.sourceMessageId }).from(campaignSources)
      .where(eq(campaignSources.campaignId, campaignId)).orderBy(asc(campaignSources.position));
    if (stored.length) {
      const rows = await db.select({ id: sourceMessages.id, payload: sourceMessages.payload }).from(sourceMessages)
        .where(and(eq(sourceMessages.accountId, sourceAccountId), inArray(sourceMessages.id, stored.map((row) => row.sourceMessageId))));
      const byId = new Map(rows.map((row) => [row.id, row]));
      const ordered = stored.map((row) => byId.get(row.sourceMessageId));
      if (ordered.some((row) => !row)) throw new Error('The campaign source message no longer exists.');
      return ordered as Array<{ id: string; payload: string }>;
    }
    const [source] = await db.select({ id: sourceMessages.id, payload: sourceMessages.payload }).from(sourceMessages)
      .where(and(eq(sourceMessages.id, fallbackReference), eq(sourceMessages.accountId, sourceAccountId))).limit(1);
    if (!source) throw new Error('The campaign source message no longer exists.');
    return [{ id: source.id, payload: source.payload }];
  }

  private runWorker(id: string) {
    if (this.workers.has(id)) return;
    const worker = this.work(id).catch((error: unknown) => {
      this.logger.error({ err: error, campaignId: id }, 'Campaign worker ended unexpectedly');
    }).finally(() => this.workers.delete(id));
    this.workers.set(id, worker);
  }

  private async work(id: string) {
    while (true) {
      const [campaign] = await db.select().from(campaigns).where(and(eq(campaigns.id, id), eq(campaigns.accountId, this.accountId))).limit(1);
      if (!campaign || campaign.status !== 'RUNNING') return;
      const statusMode = campaign.deliveryMode === 'GROUP_STATUS';
      if (statusMode && campaign.targetAllGroups) {
        const lastReconcile = this.lastAllGroupReconcile.get(id) ?? 0;
        if (Date.now() - lastReconcile >= (this.pacing.statusReconcileIntervalMs ?? 600_000)) {
          try {
            await this.reconcileAllGroupTargets(id, await this.whatsapp.participatingGroupJids());
            this.lastAllGroupReconcile.set(id, Date.now());
          } catch (error) {
            this.logger.warn({ err: error, campaignId: id }, 'Unable to reconcile all-group status targets');
          }
        }
      }
      // Pacing, budgets, grace and cooldown are frozen in safety/limits.ts and
      // safety/send-plan.ts and drawn fresh from random ranges on every use —
      // nothing here is loaded from the database or configurable.
      // A campaign survives an offline period; it does not turn queued rows into failures merely
      // because the local WhatsApp client has not reconnected yet.
      if (this.whatsapp.getStatus().state !== 'CONNECTED') return;
      if (campaign.nextRunAt && Date.parse(campaign.nextRunAt) > Date.now()) {
        // Check the database regularly so pause/stop and a server restart are both safe.
        await this.waitForWorkerWakeup(id, Math.min(Date.parse(campaign.nextRunAt) - Date.now(), 60_000));
        continue;
      }
      // Only rows that are due now are deliverable: future-scheduledAt rows
      // (grace/cooldown parks) are ignored until their time comes.
      const nowIso = new Date().toISOString();
      const [target] = await db.select().from(campaignTargets)
        .where(and(
          eq(campaignTargets.campaignId, id),
          inArray(campaignTargets.status, ['QUEUED', 'WAITING']),
          or(isNull(campaignTargets.scheduledAt), lte(campaignTargets.scheduledAt, nowIso)),
        ))
        .orderBy(campaign.shuffleOrder ? sql`random()` : asc(campaignTargets.position)).limit(1);
      if (!target) {
        // A target may be parked as WAITING on a group grace period or cooldown.
        // Sleep in chunks until the earliest one becomes due, then re-evaluate.
        const [pending] = await db.select({ scheduledAt: campaignTargets.scheduledAt }).from(campaignTargets)
          .where(and(
            eq(campaignTargets.campaignId, id),
            eq(campaignTargets.status, 'WAITING'),
            sql`${campaignTargets.scheduledAt} is not null`,
          ))
          .orderBy(asc(campaignTargets.scheduledAt)).limit(1);
        if (pending?.scheduledAt && Date.parse(pending.scheduledAt) > Date.now()) {
          await this.waitForWorkerWakeup(id, Math.min(Date.parse(pending.scheduledAt) - Date.now(), 60_000));
          continue;
        }
        const schedule = storedSchedule(campaign.scheduleConfig, campaign.dailyRunTime);
        if (schedule.type !== 'ONCE') {
          const lastRunAt = now();
          const nextRunAt = nextScheduledRunAt(schedule, new Date(lastRunAt));
          await db.update(campaignTargets).set({ status: 'QUEUED', scheduledAt: nextRunAt, sentAt: null, errorMessage: null, attemptCount: 0 })
            .where(and(eq(campaignTargets.campaignId, id), ne(campaignTargets.status, 'CANCELLED'), ne(campaignTargets.status, 'UNCOVERED')));
          await db.update(campaigns).set({ nextRunAt, lastRunAt, completedAt: null }).where(and(eq(campaigns.id, id), eq(campaigns.status, 'RUNNING')));
          continue;
        }
        // A one-shot campaign with uncovered groups stays running: those
        // targets are only sent once a member account joins and rebalances.
        const [uncovered] = await db.select({ id: campaignTargets.id }).from(campaignTargets)
          .where(and(eq(campaignTargets.campaignId, id), eq(campaignTargets.status, 'UNCOVERED'))).limit(1);
        if (uncovered) {
          await this.waitForWorkerWakeup(id, 60_000);
          continue;
        }
        await db.update(campaigns).set({ status: 'COMPLETED', completedAt: now() }).where(and(eq(campaigns.id, id), eq(campaigns.status, 'RUNNING')));
        return;
      }
      if (!canDeliverTarget(target.status)) continue;
      // The hourly goal is account-wide, so the wait belongs here: after a
      // deliverable target is found (so a campaign with nothing left still
      // completes at once) but before it is claimed (so a spent hour never
      // leaves a row sitting in SENDING).
      const quietMs = await this.quietRemainingMs();
      if (quietMs > 0) {
        await this.waitForWorkerWakeup(id, Math.min(quietMs, 60_000));
        continue;
      }
      // A group may be excluded after a campaign was created. Respect that
      // preference at the moment of delivery as well as at campaign creation.
      const [recipient] = await db.select({ isExcluded: groups.isExcluded, joinedAt: groups.joinedAt, lastCampaignSentAt: groups.lastCampaignSentAt, lastStatusSentAt: groups.lastStatusSentAt, communityParentJid: groups.communityParentJid }).from(groups).where(and(eq(groups.accountId, this.accountId), eq(groups.whatsappGroupJid, target.groupJid))).limit(1);
      if (!recipient || recipient.isExcluded) {
        await db.update(campaignTargets).set({ status: 'CANCELLED', errorMessage: 'Group was excluded before this campaign could send.' })
          .where(eq(campaignTargets.id, target.id));
        continue;
      }
      // WhatsApp silently drops group statuses in Community-linked groups. The
      // operator chose to reach those groups with an ordinary group message.
      const fallbackMessage = statusMode && Boolean(recipient.communityParentJid);
      // New groups get a grace period before their first campaign send, and
      // every group honors a cooldown since its last campaign send. The target
      // is parked as WAITING with a future scheduledAt; the pick filter above
      // ignores it until then, and the no-target branch sleeps until it is due.
      // No sleep here, and attemptCount is deliberately untouched.
      //
      // The grace and cooldown durations are random draws made once per
      // parking, so a fresh draw can never quietly extend a wait that is
      // already underway. A WAITING row is only re-evaluated once its own
      // deadline has passed; it is then delivered (its grace is already
      // honored) unless the group received a campaign message recently enough
      // that a new cooldown park applies. Cooldown only blocks while its
      // minimum window has not elapsed since that send — a parked draw past
      // that window is already honored by the row's own deadline.
      const parkedRow = target.status === 'WAITING';
      let blockedUntilMs = 0;
      if (!parkedRow && recipient.joinedAt && Number.isFinite(Date.parse(recipient.joinedAt))) {
        blockedUntilMs = Math.max(blockedUntilMs, Date.parse(recipient.joinedAt) + drawGroupGraceMs());
      }
      // A group can be targeted by more than one account in a split campaign;
      // the cross-account stamp keeps the cooldown even when the previous send
      // came from a different account's shard.
      const crossAccount = await lastGroupSend(target.groupJid);
      // A Community fallback is a normal group message, so it must respect the
      // message cooldown as well as the status cadence.
      const lastSendCandidates = fallbackMessage
        ? [recipient.lastStatusSentAt, recipient.lastCampaignSentAt, crossAccount.statusAt, crossAccount.campaignAt]
        : statusMode
          ? [recipient.lastStatusSentAt, crossAccount.statusAt]
          : [recipient.lastCampaignSentAt, crossAccount.campaignAt];
      const lastSendMs = Math.max(0, ...lastSendCandidates.map((value) => value && Number.isFinite(Date.parse(value)) ? Date.parse(value) : 0));
      const cooldownMinMs = (statusMode ? STATUS_GROUP_COOLDOWN.minHours : GROUP_COOLDOWN.minHours) * 3_600_000;
      if (lastSendMs > 0 && lastSendMs + cooldownMinMs > Date.now()) {
        blockedUntilMs = Math.max(blockedUntilMs, lastSendMs + (statusMode ? drawStatusGroupCooldownMs() : drawGroupCooldownMs()));
      }
      if (blockedUntilMs > Date.now()) {
        await db.update(campaignTargets).set({ status: 'WAITING', scheduledAt: new Date(blockedUntilMs).toISOString(), errorMessage: null })
          .where(eq(campaignTargets.id, target.id));
        continue;
      }
      // Enforce the kind-specific daily budget before the row is claimed, so a
      // paused campaign never leaves a target stuck in SENDING forever. A
      // Community fallback is an ordinary group message, not a status, so it
      // draws from the message budget.
      const budgetKind: SendKind = statusMode && !fallbackMessage ? 'STATUS' : 'MESSAGE';
      if (await sendsTodayForKind(this.accountId, budgetKind) >= dailySendLimit(budgetKind)) {
        await this.pauseForDailyBudget(id, budgetKind);
        return;
      }
      // Claim only a still-pending row: a rebalance may have moved or removed
      // it since it was selected, and claiming it then sending would duplicate.
      const claimed = await db.update(campaignTargets).set({ status: 'SENDING', attemptCount: target.attemptCount + 1, errorMessage: null })
        .where(and(eq(campaignTargets.id, target.id), inArray(campaignTargets.status, ['QUEUED', 'WAITING'])))
        .returning({ id: campaignTargets.id });
      if (claimed.length === 0) continue;
      this.inFlightTargets.add(target.id);
      // Consume the warm-up set by start()/runNow() once per worker pass, in
      // chunks so stop/pause/delete can wake the loop early.
      const warmupSeconds = this.pendingWarmups.get(id);
      if (warmupSeconds !== undefined) {
        this.pendingWarmups.delete(id);
        let remainingMs = warmupSeconds * 1000;
        while (remainingMs > 0) {
          await this.waitForWorkerWakeup(id, Math.min(remainingMs, 60_000));
          remainingMs -= Math.min(remainingMs, 60_000);
        }
      }
      // A pause/stop/disconnect that arrived during the warm-up (or while
      // loading sources) must abort this delivery and release the row.
      const [fresh] = await db.select({ status: campaigns.status }).from(campaigns)
        .where(and(eq(campaigns.id, id), eq(campaigns.accountId, this.accountId))).limit(1);
      if (!fresh || fresh.status !== 'RUNNING') {
        await db.update(campaignTargets).set({
          status: fresh?.status === 'STOPPED' ? 'CANCELLED' : 'QUEUED',
          errorMessage: fresh?.status === 'STOPPED' ? 'Campaign was stopped before this send.' : null,
        }).where(eq(campaignTargets.id, target.id));
        this.inFlightTargets.delete(target.id);
        return;
      }
      if (this.whatsapp.getStatus().state !== 'CONNECTED') {
        await db.update(campaignTargets).set({ status: 'QUEUED', errorMessage: null }).where(eq(campaignTargets.id, target.id));
        this.inFlightTargets.delete(target.id);
        return;
      }
      // Two accounts can read the same empty cooldown row between checks. The
      // reservation is a single conditional upsert so only one of them wins;
      // the loser parks instead of sending a near-duplicate.
      const reservationAt = now();
      const statusReserved = statusMode
        ? await reserveGroupSend(target.groupJid, 'STATUS', reservationAt, STATUS_GROUP_COOLDOWN.minHours * 3_600_000)
        : true;
      const messageReserved = !statusMode || fallbackMessage
        ? await reserveGroupSend(target.groupJid, 'MESSAGE', reservationAt, GROUP_COOLDOWN.minHours * 3_600_000)
        : true;
      if (!statusReserved || !messageReserved) {
        await db.update(campaignTargets).set({
          status: 'WAITING',
          scheduledAt: new Date(Date.now() + (statusMode ? drawStatusGroupCooldownMs() : drawGroupCooldownMs())).toISOString(),
          errorMessage: null,
        }).where(eq(campaignTargets.id, target.id));
        this.inFlightTargets.delete(target.id);
        continue;
      }
      // Hoisted so the catch below can use it if loading the sources throws.
      let sources: Array<{ id: string; payload: string }> = [];
      try {
        sources = await this.loadOrderedSourcesForSend(id, campaign.sourceMessageReference, campaign.sourceAccountId ?? this.accountId);
        const socket = this.whatsapp.getSocket();
        if (!socket || this.whatsapp.getStatus().state !== 'CONNECTED') throw new Error('WhatsApp is not connected.');
        if (statusMode) {
          // One status per group per pass, picked from the source pool. The
          // serial queue owns all pacing: the hourly goal spreads this send
          // and every other one across the hour, and the account-wide floor
          // keeps two campaigns from landing together.
          const source = sources[Math.floor(Math.random() * sources.length)];
          const content = await this.statusContentFromPayload(source.payload);
          const sent = await this.enqueueAccountSend(async () => {
            if (fallbackMessage) await this.sendFallbackMessage(socket, target.groupJid, content);
            else await this.whatsapp.sendGroupStatus(target.groupJid, content);
          }, this.pacing.minSendGapSeconds * 1_000, id, budgetKind);
          if (!sent) { await this.releaseInterruptedTarget(id, target.id); return; }
        } else {
          for (const source of sources) {
            // Enforce the daily send budget per message. A campaign that hits the
            // limit mid-file pauses itself so nothing further goes out until the
            // daily budget resets (UTC midnight) and the campaign is resumed. The
            // target is released back to QUEUED, never left SENDING.
            if (await sendsTodayForKind(this.accountId, 'MESSAGE') >= dailySendLimit('MESSAGE')) {
              await db.update(campaignTargets).set({ status: 'QUEUED', errorMessage: 'Daily message budget reached; queued for the next run.' })
                .where(eq(campaignTargets.id, target.id));
              await this.pauseForDailyBudget(id, 'MESSAGE');
              return;
            }
            const content: unknown = JSON.parse(source.payload);
            if (!content || typeof content !== 'object') throw new Error('The stored source message is invalid.');
            const sourceContent = content as { text?: unknown; imageDataUrl?: unknown; videoDataUrl?: unknown; caption?: unknown };
            if (typeof sourceContent.imageDataUrl === 'string' && typeof sourceContent.caption === 'string') {
              const image = await prepareCampaignImage(sourceContent.imageDataUrl);
              // Locals capture the typeof narrowing: the queued closure re-reads
              // nothing from the parsed object, whose types do not narrow across
              // function boundaries.
              const caption = sourceContent.caption;
              const sent = await this.enqueueAccountSend(async () => {
                await socket.sendMessage(target.groupJid, {
                  image: image.image,
                  caption,
                  mimetype: 'image/jpeg',
                  jpegThumbnail: image.jpegThumbnail.toString('base64'),
                  width: image.width,
                  height: image.height,
                });
              }, this.pacing.minSendGapSeconds * 1_000, id, 'MESSAGE');
              if (!sent) { await this.releaseInterruptedTarget(id, target.id); return; }
            } else if (typeof sourceContent.videoDataUrl === 'string' && typeof sourceContent.caption === 'string') {
              const encoded = sourceContent.videoDataUrl.slice(sourceContent.videoDataUrl.indexOf(',') + 1);
              const video = Buffer.from(encoded, 'base64');
              const caption = sourceContent.caption;
              // No thumbnail is generated by our code (that would need ffmpeg in
              // our pipeline); Baileys computes one internally when jpegThumbnail
              // is omitted (see Utils/messages.js: requiresThumbnailComputation).
              const sent = await this.enqueueAccountSend(async () => {
                await socket.sendMessage(target.groupJid, { video, caption, mimetype: 'video/mp4' });
              }, this.pacing.minSendGapSeconds * 1_000, id, 'MESSAGE');
              if (!sent) { await this.releaseInterruptedTarget(id, target.id); return; }
            } else if (typeof sourceContent.text === 'string') {
              const text = sourceContent.text;
              const sent = await this.enqueueAccountSend(async () => {
                await socket.sendMessage(target.groupJid, { text });
              }, this.pacing.minSendGapSeconds * 1_000, id, 'MESSAGE');
              if (!sent) { await this.releaseInterruptedTarget(id, target.id); return; }
            } else throw new Error('The stored source message is invalid.');
            // No wait here: every file is its own accounted send, so the queue
            // spaces a group's files exactly like any other consecutive sends.
          }
        }
        const sentAt = now();
        await db.update(campaignTargets).set({ status: 'SENT', sentAt, errorMessage: null })
          .where(and(eq(campaignTargets.id, target.id), ne(campaignTargets.status, 'SENT')));
        if (statusMode) {
          await db.update(groups).set({
            lastStatusSentAt: sentAt,
            ...(fallbackMessage ? { lastCampaignSentAt: sentAt } : {}),
            updatedAt: sentAt,
          }).where(and(eq(groups.accountId, this.accountId), eq(groups.whatsappGroupJid, target.groupJid)));
          await recordGroupSend(target.groupJid, 'STATUS', sentAt);
          if (fallbackMessage) await recordGroupSend(target.groupJid, 'MESSAGE', sentAt);
        } else {
          await db.update(groups).set({ lastCampaignSentAt: sentAt, updatedAt: sentAt }).where(and(eq(groups.accountId, this.accountId), eq(groups.whatsappGroupJid, target.groupJid)));
          await recordGroupSend(target.groupJid, 'MESSAGE', sentAt);
        }
        // A real delivery proves the connection works: the failure streak is over.
        this.consecutiveSendFailures = 0;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown delivery error';
        await db.update(campaignTargets).set({ status: 'FAILED', errorMessage: message.slice(0, 500) }).where(eq(campaignTargets.id, target.id));
        // A failed send still yields a random gap before the next group is
        // attempted, so a failing run cannot speed up into a detectable
        // pattern.
        // Consecutive failures count toward the account circuit breaker. Any
        // single success resets the count, so only an unbroken failing run
        // (a dead connection, a restricted account) pauses the campaigns.
        this.consecutiveSendFailures += 1;
        if (this.consecutiveSendFailures >= CIRCUIT_BREAKER_CONSECUTIVE_FAILURES) await this.tripCircuitBreaker();
        await wait(this.pacing.failureGapSeconds() * 1_000);
      } finally {
        this.inFlightTargets.delete(target.id);
      }
    }
  }

  /**
   * Serialize one message send on the account-wide queue. The queue is the only
   * place pacing is applied, which is what makes status posts and group
   * messages share one budget:
   *
   * - the hourly goal (safety/send-plan.ts) spaces that hour's sends across
   *   the hour, with a fresh jitter per send, so the gap between two sends is
   *   never the same twice;
   * - once the goal is spent, the send is refused (false) and the caller
   *   releases its target, so nothing sits claimed in SENDING for an hour;
   * - a hard floor keeps a send that fell behind the plan from catching up in
   *   a burst;
   * - a reconnect settle window, when one is active, gates the first send
   *   after a reconnect.
   *
   * The gap is measured when the item reaches the head of the queue, so two
   * campaigns racing to send cannot both wait out the gap and then fire
   * together. A send that throws rejects the returned promise (the caller
   * marks the target FAILED) without breaking the queue for later sends.
   */
  private enqueueAccountSend(send: () => Promise<void>, minGapMs: number, campaignId: string, kind: SendKind): Promise<boolean> {
    const next = this.accountSendQueue.then(async () => {
      const plan = this.pacing.hourlyPlan;
      // Drawn once per send rather than per loop iteration: redrawing the
      // jitter every minute would let the floor wander while the send waits.
      const jitter = 0.75 + Math.random() * 0.5;
      while (true) {
        const [campaign] = await db.select({ status: campaigns.status }).from(campaigns)
          .where(and(eq(campaigns.id, campaignId), eq(campaigns.accountId, this.accountId))).limit(1);
        if (!campaign || campaign.status !== 'RUNNING') return false;
        const nowMs = Date.now();
        const windowDelayMs = this.pacing.sendWindowDelayMs();
        const settleRemainingMs = this.settleUntilMs === null ? 0 : this.settleUntilMs - nowMs;
        const gapRemainingMs = this.sendFloorMs(plan, minGapMs, jitter) - (nowMs - this.lastSendAtMs);
        const remaining = windowDelayMs > 0 ? windowDelayMs : Math.max(settleRemainingMs, gapRemainingMs);
        if (remaining > 0) {
          await wait(Math.min(remaining, 60_000));
          continue;
        }
        // Recheck the boundary immediately before sending: a wait or database
        // read may have crossed a quiet hour.
        if (this.pacing.sendWindowDelayMs() > 0) continue;
        // Another send may have spent the hour's goal while this one waited
        // for the floor, so the count is re-read against the goal itself.
        if (plan && await sendsSince(this.accountId, plan.startIso()) >= plan.target(this.accountId, new Date())) return false;
        await send();
        this.lastSendAtMs = Date.now();
        await recordSend(this.accountId, kind);
        return true;
      }
    });
    this.accountSendQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  /**
   * Hard floor between two account sends: the caller's minimum, or the space
   * the hour's goal wants between its sends when that is wider. Jitter is drawn
   * once per send, so no two gaps match.
   */
  private sendFloorMs(plan: HourlyPlan | undefined, minGapMs: number, jitter: number): number {
    if (!plan) return minGapMs;
    const target = plan.target(this.accountId, new Date());
    return target > 0 ? Math.max(minGapMs, plan.spacingMs(target) * jitter) : minGapMs;
  }

  /**
   * Milliseconds the account must stay quiet before another send may happen,
   * or 0 when one may go out now. The hourly plan decides both halves: outside
   * a sending hour nothing may go out, and once the hour's goal is delivered
   * the account waits for the next hour to start.
   */
  private async quietRemainingMs(at = new Date()): Promise<number> {
    const windowDelayMs = this.pacing.sendWindowDelayMs();
    if (windowDelayMs > 0) return windowDelayMs;
    const plan = this.pacing.hourlyPlan;
    if (!plan) return 0;
    const delivered = await sendsSince(this.accountId, plan.startIso());
    if (delivered < plan.target(this.accountId, at)) return 0;
    return Math.max(1, plan.resetMs(at));
  }

  private async releaseInterruptedTarget(campaignId: string, targetId: string): Promise<void> {
    const [campaign] = await db.select({ status: campaigns.status }).from(campaigns)
      .where(and(eq(campaigns.id, campaignId), eq(campaigns.accountId, this.accountId))).limit(1);
    await db.update(campaignTargets).set({
      status: campaign?.status === 'STOPPED' ? 'CANCELLED' : 'QUEUED',
      errorMessage: campaign?.status === 'STOPPED' ? 'Campaign was stopped before this send.' : null,
    }).where(eq(campaignTargets.id, targetId));
  }

  /**
   * Pause a campaign because its kind's account-wide daily send budget is
   * spent. The pause is durable (status + pauseReason) so a restart cannot
   * silently resume it, and the worker is woken so it takes effect immediately.
   *
   * Unlike the circuit breaker, this pause is self-clearing: auto_resume_at
   * records when the budget refills (the next UTC midnight) and a timer resumes
   * the campaign then, so a new day needs no operator action. The column is the
   * durable part — the timer is only this process's copy of it. Both budgets
   * refill at the same instant, so the exact kind only affects the message.
   */
  private async pauseForDailyBudget(id: string, kind: SendKind): Promise<void> {
    const limit = dailySendLimit(kind);
    const label = kind === 'STATUS' ? 'status post' : 'message';
    const resumeAt = new Date(Date.now() + this.pacing.dailyBudgetResetMs()).toISOString();
    await db.update(campaigns).set({
      status: 'PAUSED',
      pauseReason: `Daily ${label} limit reached (${limit}). Sending resumes automatically when the budget resets at UTC midnight — no need to resume by hand.`,
      autoResumeAt: resumeAt,
    }).where(eq(campaigns.id, id));
    await db.insert(operationalLogs).values({ id: randomUUID(), level: 'warn', event: 'campaign.auto_paused', details: JSON.stringify({ campaignId: id, reason: 'daily_budget', autoResumeAt: resumeAt }), createdAt: now() });
    this.wakeWorker(id);
    this.armAutoResume(id, resumeAt);
  }

  /**
   * Arm (or re-arm) this process's timer for a budget auto-resume. The wait is
   * taken in chunks of at most 15 minutes so a suspended or clock-shifted
   * machine re-evaluates the deadline against the database instead of trusting
   * one long timer. Timers are unref'd: a pending resume never keeps the
   * process alive by itself.
   */
  private armAutoResume(id: string, resumeAt: string): void {
    this.clearAutoResumeTimer(id);
    const remainingMs = Math.max(1, Date.parse(resumeAt) - Date.now());
    const timer = setTimeout(() => {
      this.autoResumeTimers.delete(id);
      void this.applyAutoResume(id);
    }, Math.min(remainingMs, 15 * 60_000));
    timer.unref?.();
    this.autoResumeTimers.set(id, timer);
  }

  private clearAutoResumeTimer(id: string): void {
    const timer = this.autoResumeTimers.get(id);
    if (timer) clearTimeout(timer);
    this.autoResumeTimers.delete(id);
  }

  /**
   * Resume a campaign whose budget auto-resume is due. Everything is re-checked
   * against the database first, so a timer that fires early (a chunked wait), a
   * campaign an operator has since stopped or resumed, or a budget that is
   * somehow still spent all take the safe path: re-arm or do nothing. Never
   * resumes a campaign that is not PAUSED with an auto_resume_at of its own,
   * which is what keeps the circuit-breaker pause an operator-only recovery.
   */
  private async applyAutoResume(id: string): Promise<void> {
    const [campaign] = await db.select({ status: campaigns.status, autoResumeAt: campaigns.autoResumeAt, deliveryMode: campaigns.deliveryMode })
      .from(campaigns).where(and(eq(campaigns.id, id), eq(campaigns.accountId, this.accountId))).limit(1);
    if (!campaign || campaign.status !== 'PAUSED' || !campaign.autoResumeAt) {
      this.clearAutoResumeTimer(id);
      return;
    }
    if (Date.parse(campaign.autoResumeAt) > Date.now()) {
      this.armAutoResume(id, campaign.autoResumeAt);
      return;
    }
    // Both budgets refill at the same UTC midnight. A status campaign that hit
    // the message budget (Community fallback) is therefore unblocked at the
    // same instant as one that hit the status budget.
    const budgetKind: SendKind = campaign.deliveryMode === 'GROUP_STATUS' ? 'STATUS' : 'MESSAGE';
    if (await sendsTodayForKind(this.accountId, budgetKind) >= dailySendLimit(budgetKind)) {
      // The budget is still spent (a clock change, or sends from elsewhere on
      // the account): wait out the next window rather than resuming into an
      // immediate re-pause.
      const nextResumeAt = new Date(Date.now() + this.pacing.dailyBudgetResetMs()).toISOString();
      await db.update(campaigns).set({ autoResumeAt: nextResumeAt }).where(eq(campaigns.id, id));
      this.armAutoResume(id, nextResumeAt);
      return;
    }
    await this.releaseStuckSendingRows(id);
    await db.update(campaigns).set({ status: 'RUNNING', pauseReason: null, autoResumeAt: null })
      .where(and(eq(campaigns.id, id), eq(campaigns.status, 'PAUSED')));
    await db.insert(operationalLogs).values({ id: randomUUID(), level: 'info', event: 'campaign.auto_resumed', details: JSON.stringify({ campaignId: id, reason: 'daily_budget' }), createdAt: now() });
    this.logger.info({ accountId: this.accountId, campaignId: id }, 'Daily send budget reset: resuming the campaign automatically');
    // A fresh run pass gets its own warm-up, like an operator start would.
    this.pendingWarmups.set(id, this.pacing.warmupSeconds());
    this.runWorker(id);
  }

  /**
   * Re-arm every pending budget auto-resume from the database: called after a
   * restart (recover) and whenever the account reconnects, so a resume whose
   * deadline passed while the process was down happens as soon as it is back.
   */
  private async sweepAutoResumes(): Promise<void> {
    const pending = await db.select({ id: campaigns.id, autoResumeAt: campaigns.autoResumeAt }).from(campaigns)
      .where(and(eq(campaigns.accountId, this.accountId), eq(campaigns.status, 'PAUSED'), sql`${campaigns.autoResumeAt} is not null`));
    for (const campaign of pending) {
      if (!campaign.autoResumeAt) continue;
      if (Date.parse(campaign.autoResumeAt) <= Date.now()) await this.applyAutoResume(campaign.id);
      else this.armAutoResume(campaign.id, campaign.autoResumeAt);
    }
  }

  /**
   * Pause every running campaign of the account after an unbroken run of send
   * failures. The pause is durable (status + pauseReason, like the daily-limit
   * auto-pause) so a restart cannot silently resume a campaign whose account
   * keeps failing; workers are woken so paused campaigns stop immediately.
   * Recovery is an operator action: Run again resumes the remaining queue, or
   * Stop then Run retries the failed sends. start()/runNow() clear the breaker.
   */
  private async tripCircuitBreaker(): Promise<void> {
    this.circuitOpen = true;
    const reason = `Paused automatically after ${CIRCUIT_BREAKER_CONSECUTIVE_FAILURES} consecutive send failures. Check the WhatsApp connection, then Run the campaign again to continue, or Stop then Run to retry failed sends.`;
    const running = await db.select({ id: campaigns.id }).from(campaigns)
      .where(and(eq(campaigns.accountId, this.accountId), eq(campaigns.status, 'RUNNING')));
    for (const campaign of running) {
      await db.update(campaigns).set({ status: 'PAUSED', pauseReason: reason }).where(eq(campaigns.id, campaign.id));
      await db.insert(operationalLogs).values({
        id: randomUUID(), level: 'error', event: 'campaign.auto_paused',
        details: JSON.stringify({ campaignId: campaign.id, reason: 'circuit_breaker' }), createdAt: now(),
      });
      this.wakeWorker(campaign.id);
    }
    this.logger.error({ accountId: this.accountId, paused: running.length }, 'Circuit breaker tripped: pausing every running campaign after consecutive send failures');
  }

  /** Banner text for the dashboard while the account circuit breaker is open. */
  public getCircuitWarning(): string | null {
    if (!this.circuitOpen) return null;
    return `Sends failed ${CIRCUIT_BREAKER_CONSECUTIVE_FAILURES} times in a row, so every running campaign was paused. Check the WhatsApp connection, then Run a campaign again to continue or Stop then Run to retry failed sends.`;
  }

  private async requireStatus(id: string, allowed: CampaignStatus[]) {
    const [campaign] = await db.select().from(campaigns).where(and(eq(campaigns.id, id), eq(campaigns.accountId, this.accountId))).limit(1);
    if (!campaign) throw new Error('Campaign not found.');
    if (!allowed.includes(campaign.status as CampaignStatus)) throw new Error(`Campaign cannot be changed while it is ${campaign.status}.`);
    return campaign;
  }

  /**
   * Sleep until the worker is woken or the wait elapses. The timer is unref'd:
   * a campaign parked on a quiet hour must never hold the process open on its
   * own, exactly like the settle and auto-resume timers.
   */
  private async waitForWorkerWakeup(id: string, milliseconds: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.workerWakeups.delete(id);
        resolve();
      }, milliseconds);
      timer.unref?.();
      this.workerWakeups.set(id, () => {
        clearTimeout(timer);
        this.workerWakeups.delete(id);
        resolve();
      });
    });
  }

  private wakeWorker(id: string): void { this.workerWakeups.get(id)?.(); }

  private async resumeRunningWorkers() {
    const running = await db.select({ id: campaigns.id }).from(campaigns).where(and(eq(campaigns.accountId, this.accountId), eq(campaigns.status, 'RUNNING')));
    for (const campaign of running) this.runWorker(campaign.id);
  }
}
