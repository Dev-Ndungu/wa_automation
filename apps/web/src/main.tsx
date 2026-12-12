import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';

// The built dashboard is served same-origin by the local API (default port
// 3001), so API calls go back to the page's own origin there. In development
// the Vite server (fixed port 5173) serves the dashboard and does not proxy
// the API, so that case must keep calling the API on its own port directly.
const api = window.location.port === '5173' ? 'http://127.0.0.1:3001' : (window.location.origin || 'http://127.0.0.1:3001');
type Status = {
  state: string; phone: string | null; lastConnectedAt: string | null; qrDataUrl: string | null; error: string | null; warning: string | null;
  connectedSince?: string | null; lastDisconnectAt?: string | null; offlineTodaySeconds?: number; reconnectAttempt?: number;
};
type QuietBlock = { startMinute: number; endMinute: number };
type Onboarding = {
  stage: 'FRESH' | 'RAMP' | 'CATCH_UP' | 'STEADY';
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
type Account = { id: string; name: string; phone: string | null; status: Status; onboarding?: Onboarding | null; campaignEnabled?: boolean };
type Group = { whatsappGroupJid: string; name: string; isScannerEnabled: boolean; isExcluded: boolean; isAdmin?: boolean; communityParentJid?: string | null };
type Link = { id: string; inviteUrl: string; sourceGroupName: string; firstSeenAt: string; timesSeen: number; status: string };
type CampaignTarget = { groupJid: string; groupName: string; status: 'QUEUED' | 'WAITING' | 'SENDING' | 'SENT' | 'FAILED' | 'CANCELLED' | 'UNCOVERED'; sentAt?: string | null; errorMessage?: string | null };
type CampaignPreview = { participants: Array<{ id: string; name: string; groups: number }>; uncovered: string[] };
type CampaignAccount = { id: string; name: string; campaignId: string; status: string; total: number; sent: number; sending: number; failed: number; waiting: number };
type Campaign = { id: string; name: string; status: string; targets: CampaignTarget[]; sourceMessageReference: string; sources?: Array<{ id: string; kind: 'text'|'image'|'video'; preview: string }> | null; sourceContent?: { text: string; hasImage: boolean } | null; scheduleConfig?: string; nextRunAt?: string | null; autoAddJoinedGroups?: boolean; shuffleOrder?: boolean; deliveryMode?: 'MESSAGE' | 'GROUP_STATUS'; targetAllGroups?: boolean; pauseReason?: string | null; autoResumeAt?: string | null; distributionId?: string | null; accounts?: CampaignAccount[]; editGroups?: Group[] };

async function apiRequest(path: string, init?: RequestInit, accountId?: string | null) {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let response: Response;
    try {
      const headers = new Headers(init?.headers);
      if (accountId) headers.set('x-whatsapp-account-id', accountId);
      response = await fetch(`${api}${path}`, { ...init, headers });
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise((resolve) => window.setTimeout(resolve, 400 * (attempt + 1)));
      continue;
    }
    const body = await response.json().catch(() => null);
    if (!response.ok) throw new Error(body?.message ?? 'Request failed.');
    return body;
  }
  throw lastError instanceof Error ? lastError : new Error('Local API connection failed.');
}

function scheduleSummary(campaign: Campaign) {
  try {
    const schedule = JSON.parse(campaign.scheduleConfig ?? '{"type":"ONCE"}');
    const labels: Record<string, string> = {
      ONCE: 'One-time campaign',
      MINUTELY: `Every ${schedule.intervalMinutes} minute(s)`, HOURLY: `Every ${schedule.intervalHours} hour(s)`,
      DAILY: `Daily at ${schedule.time}`,
      EVERY_N_DAYS: `Every ${schedule.intervalDays} days at ${schedule.time}`,
      WEEKLY: `Weekly at ${schedule.time}`,
    };
    const next = campaign.nextRunAt ? ` · next: ${new Date(campaign.nextRunAt).toLocaleString()}` : '';
    return `${labels[schedule.type] ?? 'Scheduled campaign'}${next}`;
  } catch { return 'Saved schedule'; }
}

function attachmentSummary(campaign: Campaign) {
  const media = campaign.sources ? campaign.sources.filter((source) => source.kind !== 'text') : null;
  if (media && media.length > 0) {
    const images = media.filter((source) => source.kind === 'image').length;
    const videos = media.length - images;
    if (media.length === 1) return images === 1 ? '1 image' : '1 video';
    const parts: string[] = [];
    if (images > 0) parts.push(`${images} image${images === 1 ? '' : 's'}`);
    if (videos > 0) parts.push(`${videos} video${videos === 1 ? '' : 's'}`);
    return `${media.length} files (${parts.join(', ')})`;
  }
  return campaign.sourceContent?.hasImage ? '1 image' : 'text';
}

const mediaKindsOf = (c: Campaign) => {
  const media = (c.sources ?? []).filter((source) => source.kind !== 'text');
  if (media.length > 0) return media.map((source) => source.kind);
  return c.sourceContent?.hasImage ? ['image'] : [];
};

const stageNote = (stage: Onboarding['stage']) => ({
  FRESH: 'FRESH warm-up · 5 joins/day · no campaign work',
  RAMP: 'RAMP · 10 joins/day · campaign eligible',
  CATCH_UP: 'CATCH_UP · 20–50 joins/day until parity',
  STEADY: 'STEADY · 20 joins/day trial cap',
}[stage]);

function formatEatMinute(minute: number) {
  const normalized = ((minute % 1440) + 1440) % 1440;
  return `${String(Math.floor(normalized / 60)).padStart(2, '0')}:${String(normalized % 60).padStart(2, '0')}`;
}

/** "3 h 12 m" / "45 m" — the account's offline time, so slow sending is explainable. */
function formatDuration(seconds: number) {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} m`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} m`;
}

let mediaFileKey = 0;

const GROUP_RENDER_LIMIT = 100;

// A campaign can have hundreds of groups. This list is memoised so editing the
// campaign name or message does not re-render every checkbox on each keystroke,
// which was the main cause of the campaign form feeling slow.
const CampaignGroupList = memo(function CampaignGroupList({
  groups,
  selected,
  onToggle,
  emptyText,
}: {
  groups: Group[];
  selected: Set<string>;
  onToggle: (jid: string) => void;
  emptyText: string;
}) {
  const [showAll, setShowAll] = useState(false);
  const visible = showAll ? groups : groups.slice(0, GROUP_RENDER_LIMIT);
  return (
    <div className="list target-list">
      {visible.map((group) => (
        <label className="row selectable" key={group.whatsappGroupJid}>
          <input type="checkbox" checked={selected.has(group.whatsappGroupJid)} onChange={() => onToggle(group.whatsappGroupJid)} />
          <strong>{group.name}</strong>
          {group.communityParentJid && <span className="muted"> · message fallback</span>}
        </label>
      ))}
      {groups.length === 0 && <p className="hint">{emptyText}</p>}
      {groups.length > visible.length && (
        <button className="secondary" onClick={() => setShowAll(true)}>
          Show all {groups.length} groups (currently showing {visible.length})
        </button>
      )}
    </div>
  );
});

const LinkGroupSelector = memo(function LinkGroupSelector({
  groups,
  selected,
  onToggle,
}: {
  groups: Group[];
  selected: Set<string>;
  onToggle: (jid: string) => void;
}) {
  return (
    <>
      {groups.map((group) => (
        <label className="daily-toggle" key={group.whatsappGroupJid}>
          <input type="checkbox" checked={selected.has(group.whatsappGroupJid)} onChange={() => onToggle(group.whatsappGroupJid)} /> {group.name}
        </label>
      ))}
    </>
  );
});

function App() {
  const [page, setPage] = useState<'home' | 'accounts' | 'groups' | 'links' | 'campaigns'>('home');
  const [status, setStatus] = useState<Status | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [activeAccountId, setActiveAccountId] = useState<string | null>(() => { try { return window.localStorage.getItem('wa-control-active-account'); } catch { return null; } });
  const [newAccountName, setNewAccountName] = useState('');
  const [groups, setGroups] = useState<Group[]>([]);
  const [links, setLinks] = useState<Link[]>([]);
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [source, setSource] = useState('');
  const [mediaFiles, setMediaFiles] = useState<Array<{ key: number; kind: 'image' | 'video'; dataUrl: string; name: string; size: number }>>([]);
  const [imageInputKey, setImageInputKey] = useState(0);
  const [campaignName, setCampaignName] = useState('');
  const [selectedGroupJids, setSelectedGroupJids] = useState<string[]>([]);
  const [scheduleType, setScheduleType] = useState<'ONCE' | 'MINUTELY' | 'HOURLY' | 'DAILY' | 'EVERY_N_DAYS' | 'WEEKLY'>('ONCE');
  const [scheduleTime, setScheduleTime] = useState('17:00');
  const [intervalHours, setIntervalHours] = useState('1');
  const [intervalMinutes, setIntervalMinutes] = useState('15');
  const [intervalDays, setIntervalDays] = useState('3');
  const [weekdays, setWeekdays] = useState<number[]>([1]);
  const [groupSearch, setGroupSearch] = useState('');
  const [groupListMode, setGroupListMode] = useState<'all' | 'new'>('all');
  const [originalCampaignGroupJids, setOriginalCampaignGroupJids] = useState<string[]>([]);
  const [linkGroupJids, setLinkGroupJids] = useState<string[]>([]);
  const [lookbackValue, setLookbackValue] = useState('24');
  const [manualLinks, setManualLinks] = useState('');
  const [lookbackUnit, setLookbackUnit] = useState<'hours' | 'days'>('hours');
  const [appliedLinkFilters, setAppliedLinkFilters] = useState({ groupJids: [] as string[], lookbackHours: 24 });
  const [groupInviteLinks, setGroupInviteLinks] = useState<Record<string, string>>({});
  const [editingCampaign, setEditingCampaign] = useState<Campaign | null>(null);
  const [savingCampaignEdit, setSavingCampaignEdit] = useState(false);
  const [editGroups, setEditGroups] = useState<Group[] | null>(null);
  const [editingSourceText, setEditingSourceText] = useState('');
  const [originalMediaKinds, setOriginalMediaKinds] = useState<string[]>([]);
  const [removedOriginalMedia, setRemovedOriginalMedia] = useState(false);
  const [autoAddJoinedGroups, setAutoAddJoinedGroups] = useState(false);
  const [shuffleOrder, setShuffleOrder] = useState(true);
  const [deliveryMode, setDeliveryMode] = useState<'MESSAGE' | 'GROUP_STATUS'>('MESSAGE');
  const [targetAllGroups, setTargetAllGroups] = useState(false);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [preview, setPreview] = useState<CampaignPreview | null>(null);
  const [addingAccount, setAddingAccount] = useState(false);
  const refreshInFlight = useRef(false);
  const refreshQueued = useRef(false);
  const refreshQueuedAccount = useRef<string | null | undefined>(undefined);
  const activeAccountIdRef = useRef(activeAccountId);
  const pageRef = useRef(page);
  const refreshRef = useRef<(accountId?: string | null) => Promise<void>>(async () => {});
  const campaignFormRef = useRef<HTMLElement | null>(null);

  useEffect(() => { activeAccountIdRef.current = activeAccountId; }, [activeAccountId]);
  useEffect(() => { pageRef.current = page; }, [page]);

  const request = useCallback((path: string, init?: RequestInit) => apiRequest(path, init, activeAccountIdRef.current), []);

  const refresh = useCallback(async (accountOverride?: string | null) => {
    // On a slow disk or connection a refresh can outlast the polling interval.
    // Do not queue another set of API requests while the current one is active,
    // but remember that a newer refresh was requested and run it afterwards.
    if (refreshInFlight.current) { refreshQueued.current = true; refreshQueuedAccount.current = accountOverride; return; }
    refreshInFlight.current = true;
    try {
      const nextAccounts = await apiRequest('/api/accounts') as Account[];
      setAccounts(nextAccounts);
      const wantedAccountId = accountOverride ?? activeAccountIdRef.current;
      const selectedAccount = nextAccounts.find((account) => account.id === wantedAccountId) ?? nextAccounts[0];
      if (!selectedAccount) throw new Error('No WhatsApp account is available.');
      if (selectedAccount.id !== activeAccountIdRef.current) {
        activeAccountIdRef.current = selectedAccount.id;
        setActiveAccountId(selectedAccount.id);
        // Storage can be blocked (private mode, hardened browsers) — the
        // account selection must still apply and must never kill the refresh.
        try { window.localStorage.setItem('wa-control-active-account', selectedAccount.id); } catch { /* Session-only selection. */ }
      }
      // Only fetch what the visible page uses: an idle dashboard should not
      // download hundreds of kilobytes of groups and campaign targets.
      const currentPage = pageRef.current;
      const needsGroups = currentPage === 'groups' || currentPage === 'campaigns' || currentPage === 'links';
      const needsLinks = currentPage === 'links';
      const needsCampaigns = currentPage === 'campaigns';
      const linkQuery = new URLSearchParams({ limit: '100' });
      if (appliedLinkFilters.groupJids.length) linkQuery.set('groupJids', appliedLinkFilters.groupJids.join(','));
      if (appliedLinkFilters.lookbackHours > 0) linkQuery.set('lookbackHours', String(appliedLinkFilters.lookbackHours));
      const [nextStatus, nextGroups, nextLinks, nextCampaigns] = await Promise.all([
        apiRequest('/api/whatsapp/status', undefined, selectedAccount.id),
        needsGroups ? apiRequest('/api/groups', undefined, selectedAccount.id) : Promise.resolve(null),
        needsLinks ? apiRequest(`/api/links?${linkQuery}`, undefined, selectedAccount.id) : Promise.resolve(null),
        needsCampaigns ? apiRequest('/api/campaigns', undefined, selectedAccount.id) : Promise.resolve(null),
      ]);
      setStatus(nextStatus);
      if (nextGroups) setGroups(nextGroups as Group[]);
      if (nextLinks) setLinks((nextLinks as { items: Link[] }).items);
      if (nextCampaigns) setCampaigns(nextCampaigns as Campaign[]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Local API unavailable.');
    } finally {
      refreshInFlight.current = false;
      if (refreshQueued.current) {
        refreshQueued.current = false;
        const queuedAccount = refreshQueuedAccount.current;
        refreshQueuedAccount.current = undefined;
        window.setTimeout(() => void refreshRef.current(queuedAccount), 0);
      }
    }
  }, [appliedLinkFilters]);

  useEffect(() => { refreshRef.current = refresh; }, [refresh]);

  useEffect(() => {
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    refreshWhenVisible();
    const timer = window.setInterval(refreshWhenVisible, 15_000);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    };
  }, [refresh, page]);

  // Show the real split before creation: the server knows every account's
  // memberships, the browser only knows the active account's groups.
  useEffect(() => {
    if (selectedGroupJids.length === 0 || (deliveryMode === 'GROUP_STATUS' && targetAllGroups)) {
      setPreview(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      request('/api/campaigns/preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ groupJids: selectedGroupJids }),
      })
        .then((result) => { if (!cancelled) setPreview(result as CampaignPreview); })
        .catch(() => { if (!cancelled) setPreview(null); });
    }, 400);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [request, selectedGroupJids, deliveryMode, targetAllGroups]);

  async function act(path: string, body?: unknown) {
    setPendingAction(path);
    setError('');
    try {
      const result = await request(path, { method: 'POST', headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
      setMessage('Saved.');
      // Refresh in the background: the action has already been saved, and
      // waiting for the whole dashboard snapshot made every click feel slow.
      void refresh(activeAccountIdRef.current);
      return result;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Action failed.');
      return null;
    } finally {
      setPendingAction(null);
    }
  }

  async function updateGroup(group: Group, changes: Partial<Group>) {
    setError('');
    try {
      await request(`/api/groups/${encodeURIComponent(group.whatsappGroupJid)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(changes) });
      if (changes.isExcluded) setSelectedGroupJids((selected) => selected.filter((jid) => jid !== group.whatsappGroupJid));
      await refresh(activeAccountIdRef.current);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update group.');
    }
  }

  function selectAccount(accountId: string) {
    activeAccountIdRef.current = accountId;
    setActiveAccountId(accountId);
    try { window.localStorage.setItem('wa-control-active-account', accountId); } catch { /* Session-only selection. */ }
    clearCampaignForm();
    setGroupInviteLinks({});
    setError('');
    setMessage('Switched WhatsApp account.');
    void refresh(accountId);
  }

  async function addAccount() {
    if (addingAccount) return;
    if (!newAccountName.trim()) { setError('Enter a name for the new WhatsApp account.'); return; }
    setAddingAccount(true);
    setError('');
    try {
      const created = await apiRequest('/api/accounts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: newAccountName }) }) as Account;
      setNewAccountName('');
      activeAccountIdRef.current = created.id;
      setActiveAccountId(created.id);
      try { window.localStorage.setItem('wa-control-active-account', created.id); } catch { /* Session-only selection. */ }
      setMessage(`“${created.name}” was added. Link its WhatsApp account from Home.`);
      await refresh(created.id);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not add WhatsApp account.'); }
    finally { setAddingAccount(false); }
  }

  async function onboardingAction(account: Account, action: 'pause' | 'resume') {
    const key = `onboarding:${account.id}:${action}`;
    setPendingAction(key);
    try {
      await apiRequest(`/api/accounts/${account.id}/onboarding/${action}`, {
        method: 'POST',
        headers: action === 'pause' ? { 'Content-Type': 'application/json' } : undefined,
        body: action === 'pause' ? JSON.stringify({ reason: 'Paused from the dashboard.' }) : undefined,
      });
      setMessage(action === 'pause' ? `Onboarding paused for ${account.name}.` : `Onboarding resumed for ${account.name}.`);
      await refresh(activeAccountIdRef.current);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update onboarding.');
    } finally {
      setPendingAction(null);
    }
  }

  async function setCampaignEnabled(account: Account, enabled: boolean) {
    const key = `campaign-enabled:${account.id}`;
    setPendingAction(key);
    try {
      await apiRequest(`/api/accounts/${account.id}/campaign-enabled`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }),
      });
      setMessage(`${account.name} will ${enabled ? 'now help' : 'no longer help'} with campaigns.`);
      await refresh(activeAccountIdRef.current);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update the campaign setting.');
    } finally {
      setPendingAction(null);
    }
  }

  const toggleCampaignGroup = useCallback((jid: string) => {
    setSelectedGroupJids((selected) => selected.includes(jid) ? selected.filter((selectedJid) => selectedJid !== jid) : [...selected, jid]);
  }, []);

  const toggleLinkGroup = useCallback((jid: string) => {
    setLinkGroupJids((current) => current.includes(jid) ? current.filter((selectedJid) => selectedJid !== jid) : [...current, jid]);
  }, []);

  function toggleWeekday(day: number) {
    setWeekdays((current) => current.includes(day) ? current.filter((value) => value !== day) : [...current, day].sort());
  }

  function applyLookback() {
    const hours = Number(lookbackValue) * (lookbackUnit === 'days' ? 24 : 1);
    if (!Number.isFinite(hours) || hours <= 0) { setError('Enter a look-back time greater than zero.'); return; }
    setAppliedLinkFilters({ groupJids: linkGroupJids, lookbackHours: hours });
    setMessage(`Showing links found in the last ${lookbackValue} ${lookbackUnit}.`);
  }

  async function submitManualLinks() {
    if (!manualLinks.trim()) { setError('Paste at least one WhatsApp group invite link.'); return; }
    setPendingAction('manual-links');
    try {
      const result = await request('/api/joins', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: manualLinks }) }) as { added: number; skipped: number; queued: number };
      setManualLinks('');
      setMessage(`${result.added} link(s) queued. ${result.queued} item(s) waiting; joins run one at a time within the join limits.`);
      void refresh(activeAccountIdRef.current);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not add those links.');
    } finally {
      setPendingAction(null);
    }
  }

  async function showGroupInviteLink(group: Group) {
    try {
      const result = await request(`/api/groups/${encodeURIComponent(group.whatsappGroupJid)}/invite-link`);
      setGroupInviteLinks((current) => ({ ...current, [group.whatsappGroupJid]: result.inviteUrl }));
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not get the group invite link.'); }
  }

  async function addMediaFiles(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return;
    const pending: Array<{ file: File; kind: 'image' | 'video' }> = [];
    for (const file of Array.from(fileList)) {
      const isImage = ['image/png', 'image/jpeg', 'image/webp'].includes(file.type);
      const isVideo = file.type === 'video/mp4' || file.name.toLowerCase().endsWith('.mp4');
      if (!isImage && !isVideo) { setError('Only PNG, JPEG, WebP images and MP4 videos are supported.'); continue; }
      if (isImage && file.size > 4 * 1024 * 1024) { setError('Choose an image smaller than 4 MB.'); continue; }
      if (isVideo && file.size > 16 * 1024 * 1024) { setError('Choose a video smaller than 16 MB.'); continue; }
      if (mediaFiles.length + pending.length >= 10) { setError('A campaign can contain at most 10 files.'); break; }
      pending.push({ file, kind: isVideo ? 'video' : 'image' });
    }
    if (pending.length === 0) return;
    const reads = pending.map(({ file, kind }, index) => new Promise<{ key: number; kind: 'image' | 'video'; dataUrl: string; name: string; size: number } | null>((resolve) => {
      const reader = new FileReader();
      reader.onerror = () => { setError('Could not read that file.'); resolve(null); };
      reader.onload = () => resolve({ key: mediaFileKey + index, kind, dataUrl: String(reader.result), name: file.name, size: file.size });
      reader.readAsDataURL(file);
    }));
    mediaFileKey += pending.length;
    const added = (await Promise.all(reads)).filter((result): result is { key: number; kind: 'image' | 'video'; dataUrl: string; name: string; size: number } => result !== null);
    setMediaFiles((current) => [...current, ...added]);
    setImageInputKey((key) => key + 1);
  }

  async function createCampaign(startAfterCreate = false) {
    if ((!source.trim() && mediaFiles.length === 0) || !campaignName.trim()) { setError('Enter a campaign name and source message.'); return; }
    if (targetAllGroups && deliveryMode !== 'GROUP_STATUS') { setError('All-groups delivery is only available for a group status.'); return; }
    if (!(deliveryMode === 'GROUP_STATUS' && targetAllGroups) && selectedGroupJids.length === 0) { setError('Select at least one group for this campaign.'); return; }
    if (scheduleType === 'MINUTELY' && (!Number.isInteger(Number(intervalMinutes)) || Number(intervalMinutes) < 1 || Number(intervalMinutes) > 10080)) { setError('Minute repeat must be from 1 to 10080 minutes.'); return; }
    if (scheduleType === 'HOURLY' && (!Number.isInteger(Number(intervalHours)) || Number(intervalHours) < 1 || Number(intervalHours) > 168)) {
      setError('Hourly repeat must be a whole number from 1 to 168 hours.'); return;
    }
    if (scheduleType === 'EVERY_N_DAYS' && (!Number.isInteger(Number(intervalDays)) || Number(intervalDays) < 2 || Number(intervalDays) > 365)) {
      setError('Day repeat must be a whole number from 2 to 365 days.'); return;
    }
    if (['DAILY', 'EVERY_N_DAYS', 'WEEKLY'].includes(scheduleType) && !/^([01]\d|2[0-3]):[0-5]\d$/.test(scheduleTime)) {
      setError('Choose a valid 24-hour start time.'); return;
    }
    if (scheduleType === 'WEEKLY' && weekdays.length === 0) { setError('Select at least one weekday.'); return; }
    const schedule = scheduleType === 'ONCE' ? { type: 'ONCE' }
      : scheduleType === 'MINUTELY' ? { type: 'MINUTELY', intervalMinutes: Number(intervalMinutes) }
      : scheduleType === 'HOURLY' ? { type: 'HOURLY', intervalHours: Number(intervalHours) }
      : scheduleType === 'DAILY' ? { type: 'DAILY', time: scheduleTime }
      : scheduleType === 'EVERY_N_DAYS' ? { type: 'EVERY_N_DAYS', intervalDays: Number(intervalDays), time: scheduleTime }
      : { type: 'WEEKLY', weekdays, time: scheduleTime };
    const saved = await act('/api/campaigns/source-messages/manual', { text: source, label: campaignName, files: mediaFiles.map(({ kind, dataUrl, name }) => ({ kind, dataUrl, name })) });
    if (!saved) return;
    const campaign = await act('/api/campaigns', {
      name: campaignName, sourceMessageIds: saved.sources.map((s: { id: string }) => s.id),
      groupJids: targetAllGroups ? [] : selectedGroupJids, schedule, autoAddJoinedGroups, shuffleOrder,
      deliveryMode, targetAllGroups: deliveryMode === 'GROUP_STATUS' ? targetAllGroups : false,
    });
    if (campaign) {
      clearCampaignForm();
      if (startAfterCreate) {
        const started = await act(`/api/campaigns/${campaign.id}/start`);
        setMessage(started ? 'Campaign created and started.' : 'Campaign created as a draft. Start it from campaign history when ready.');
      } else setMessage('Campaign created. Press Start when ready.');
    }
  }

  function clearCampaignForm() {
    setSource(''); setMediaFiles([]); setImageInputKey((key) => key + 1); setCampaignName(''); setSelectedGroupJids([]); setScheduleType('ONCE');
    setEditingCampaign(null); setEditGroups(null); setEditingSourceText(''); setOriginalMediaKinds([]); setRemovedOriginalMedia(false); setAutoAddJoinedGroups(false); setShuffleOrder(true); setDeliveryMode('MESSAGE'); setTargetAllGroups(false); setGroupListMode('all'); setOriginalCampaignGroupJids([]);
  }

  async function beginCampaignEdit(campaign: Campaign) {
    // Opening the form must be instant. The campaign list is a lightweight
    // summary, so load the detail for the source text, and use the groups that
    // the dashboard already polls instead of waiting for a live WhatsApp sync.
    let detail = campaign;
    let latestGroups = groups;
    setError('');
    setPendingAction(`edit:${campaign.id}`);
    try {
      if (latestGroups.length === 0) {
        latestGroups = await request('/api/groups') as Group[];
        setGroups(latestGroups);
      }
      detail = await request(`/api/campaigns/${campaign.id}`) as Campaign;
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not load the campaign for editing.'); return; }
    finally { setPendingAction(null); }
    let schedule: Record<string, unknown> = { type: 'ONCE' };
    try { schedule = JSON.parse(detail.scheduleConfig ?? '{"type":"ONCE"}'); } catch { /* Keep the safe one-time default. */ }
    setEditingCampaign(detail); setEditGroups(detail.editGroups ?? null); setCampaignName(detail.name); setSource(detail.sourceContent?.text ?? ''); setEditingSourceText(detail.sourceContent?.text ?? '');
    setDeliveryMode(detail.deliveryMode ?? 'MESSAGE'); setTargetAllGroups(Boolean(detail.targetAllGroups));
    setOriginalMediaKinds(mediaKindsOf(detail)); setRemovedOriginalMedia(false); setMediaFiles([]); setImageInputKey((key) => key + 1);
    const availableGroups = detail.editGroups ?? latestGroups;
    const eligibleGroupJids = new Set(availableGroups.filter((group) => !group.isExcluded).map((group) => group.whatsappGroupJid));
    // A removed (CANCELLED) target stays in the database so re-adding it can
    // reuse the row, but it is not part of the campaign and must never be
    // pre-selected again when the campaign is reopened for editing.
    const activeTargets = detail.targets.filter((target) => target.status !== 'CANCELLED');
    const editableTargets = activeTargets.map((target) => target.groupJid).filter((jid) => eligibleGroupJids.has(jid));
    const excludedTargetCount = activeTargets.length - editableTargets.length;
    setSelectedGroupJids(editableTargets); setOriginalCampaignGroupJids(detail.targets.map((target) => target.groupJid)); setGroupListMode('all');
    setScheduleType((schedule.type as typeof scheduleType) ?? 'ONCE');
    setIntervalMinutes(String(schedule.intervalMinutes ?? 15)); setIntervalHours(String(schedule.intervalHours ?? 1)); setIntervalDays(String(schedule.intervalDays ?? 3));
    setScheduleTime(typeof schedule.time === 'string' ? schedule.time : '17:00'); setWeekdays(Array.isArray(schedule.weekdays) ? schedule.weekdays as number[] : [1]);
    setAutoAddJoinedGroups(Boolean(detail.autoAddJoinedGroups)); setShuffleOrder(detail.shuffleOrder ?? true);
    setMessage(excludedTargetCount > 0
      ? `Editing “${detail.name}”. ${excludedTargetCount} excluded group(s) were removed from this campaign.`
      : detail.status === 'RUNNING' ? `Editing “${detail.name}” while it runs. Sent and in-progress groups will be kept.` : `Editing “${detail.name}”. Save changes when ready.`);
    // The form sits above the campaign history, so without this the operator
    // can click Edit on a card and see nothing change on screen.
    window.requestAnimationFrame(() => campaignFormRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }

  async function saveCampaignEdit() {
    if (!editingCampaign || savingCampaignEdit) return;
    setError('');
    // Image-only campaigns are valid: the source may be empty as long as an
    // attachment is kept or a new one is added.
    const keepsOriginalMedia = originalMediaKinds.length > 0 && !removedOriginalMedia;
    if ((!source.trim() && mediaFiles.length === 0 && !keepsOriginalMedia) || !campaignName.trim()) { setError('Enter a campaign name and a message or attachment.'); return; }
    if (targetAllGroups && deliveryMode !== 'GROUP_STATUS') { setError('All-groups delivery is only available for a group status.'); return; }
    if (!(deliveryMode === 'GROUP_STATUS' && targetAllGroups) && selectedGroupJids.length === 0) { setError('Select at least one group for this campaign.'); return; }
    const schedule = scheduleType === 'ONCE' ? { type: 'ONCE' }
      : scheduleType === 'MINUTELY' ? { type: 'MINUTELY', intervalMinutes: Number(intervalMinutes) }
      : scheduleType === 'HOURLY' ? { type: 'HOURLY', intervalHours: Number(intervalHours) }
      : scheduleType === 'DAILY' ? { type: 'DAILY', time: scheduleTime }
      : scheduleType === 'EVERY_N_DAYS' ? { type: 'EVERY_N_DAYS', intervalDays: Number(intervalDays), time: scheduleTime }
      : { type: 'WEEKLY', weekdays, time: scheduleTime };
    const currentMediaKinds = mediaFiles.map((file) => file.kind);
    const filesChanged = removedOriginalMedia || currentMediaKinds.length > 0;
    setSavingCampaignEdit(true);
    try {
      let sourceMessageIds: string[];
      if (source !== editingSourceText || filesChanged) {
        const knownSources = editingCampaign.sources ?? [];
        // Legacy campaigns have no campaign_sources rows; their single
        // source_message_reference still points at the stored media.
        const originalMediaSourceIds = knownSources.length > 0
          ? knownSources.filter((source) => source.kind !== 'text').map((source) => source.id)
          : keepsOriginalMedia ? [editingCampaign.sourceMessageReference] : [];
        const newFiles = mediaFiles.map(({ kind, dataUrl, name }) => ({ kind, dataUrl, name }));
        let payload: Record<string, unknown>;
        if (!filesChanged && originalMediaSourceIds.length > 0) {
          // Text-only change with original media kept: refresh captions in place.
          payload = { text: source, label: campaignName, updateSourceIds: originalMediaSourceIds };
        } else if (newFiles.length > 0 && !removedOriginalMedia && originalMediaSourceIds.length > 0) {
          // New files added, original media kept: refresh originals AND capture new.
          payload = { text: source, label: campaignName, updateSourceIds: originalMediaSourceIds, files: newFiles };
        } else if (newFiles.length > 0) {
          // Original media removed, new files added: capture fresh.
          payload = { text: source, label: campaignName, files: newFiles };
        } else {
          // Original media removed, no new files: legacy text capture (text is guaranteed non-empty).
          payload = { text: source, label: campaignName };
        }
        const saved = await act('/api/campaigns/source-messages/manual', payload);
        if (!saved) return;
        sourceMessageIds = saved.sources.map((s: { id: string }) => s.id);
      } else {
        sourceMessageIds = editingCampaign.sources && editingCampaign.sources.length > 0
          ? editingCampaign.sources.map((s) => s.id)
          : [editingCampaign.sourceMessageReference];
      }
      await request(`/api/campaigns/${editingCampaign.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: campaignName, sourceMessageIds, groupJids: targetAllGroups ? [] : selectedGroupJids, schedule, autoAddJoinedGroups, shuffleOrder, deliveryMode, targetAllGroups: deliveryMode === 'GROUP_STATUS' ? targetAllGroups : false }) });
      setMessage('Campaign changes saved.'); clearCampaignForm(); await refresh(activeAccountIdRef.current);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not save campaign changes.'); }
    finally { setSavingCampaignEdit(false); }
  }

  async function deleteCampaign(campaign: Campaign) {
    if (!window.confirm(`Delete campaign "${campaign.name}"? This cannot be undone.`)) return;
    const path = `/api/campaigns/${campaign.id}`;
    setPendingAction(`delete:${campaign.id}`);
    try {
      await request(path, { method: 'DELETE' });
      setMessage('Campaign deleted.');
      if (editingCampaign?.id === campaign.id) clearCampaignForm();
      void refresh(activeAccountIdRef.current);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not delete campaign.');
    } finally {
      setPendingAction(null);
    }
  }

  const connected = status?.state === 'CONNECTED';
  const campaignGroups = useMemo(
    () => (editingCampaign && editGroups ? editGroups : groups).filter((group) => !group.isExcluded),
    [editingCampaign, editGroups, groups],
  );
  const newCampaignGroups = useMemo(
    () => campaignGroups.filter((group) => !originalCampaignGroupJids.includes(group.whatsappGroupJid)),
    [campaignGroups, originalCampaignGroupJids],
  );
  const shownGroups = useMemo(() => {
    const query = groupSearch.trim().toLowerCase();
    return (groupListMode === 'new' ? newCampaignGroups : campaignGroups)
      .filter((group) => `${group.name} ${group.whatsappGroupJid}`.toLowerCase().includes(query));
  }, [groupListMode, newCampaignGroups, campaignGroups, groupSearch]);
  const selectedGroupSet = useMemo(() => new Set(selectedGroupJids), [selectedGroupJids]);
  const linkGroupJidSet = useMemo(() => new Set(linkGroupJids), [linkGroupJids]);
  const linkSourceGroups = useMemo(() => groups.filter((group) => !group.isExcluded), [groups]);
  const communityGroupCount = useMemo(() => campaignGroups.filter((group) => group.communityParentJid).length, [campaignGroups]);
  return <main><section className="card wide">
    <header><div><p className="eyebrow">LOCAL DASHBOARD</p><h1>WhatsApp Group Control</h1></div><div className="account-controls"><label>WhatsApp account<select value={activeAccountId ?? ''} onChange={(event) => selectAccount(event.target.value)}>{accounts.map((account) => <option key={account.id} value={account.id}>{account.name}{account.phone ? ` · ${account.phone}` : ''}</option>)}</select></label><input placeholder="New account name" value={newAccountName} onChange={(event) => setNewAccountName(event.target.value)} /><button className="secondary" disabled={addingAccount} onClick={() => void addAccount()}>{addingAccount ? 'Adding…' : 'Add account'}</button><span className={`badge ${connected ? 'ok' : ''}`}>{status?.state ?? 'LOADING'}</span></div></header>
    <nav>{(['home', 'accounts', 'groups', 'links', 'campaigns'] as const).map((item) => <button key={item} className={page === item ? '' : 'secondary'} onClick={() => setPage(item)}>{item[0].toUpperCase() + item.slice(1)}</button>)}</nav>
    {message && <p className="success" role="status">{message}</p>}{error && <p className="error" role="alert">{error} <button className="secondary" onClick={() => setError('')}>Dismiss</button></p>}
    {page === 'campaigns' && <p className="hint">Campaign messages and group statuses are sent from 16:00 to 02:00 East Africa Time, in quiet-hour-free stretches with a per-hour goal that changes every hour (about 15 an hour from 16:00 to 19:00, 14-22 an hour from 19:00 to midnight, and 8-12 an hour after midnight). Nothing sends between 02:00 and 16:00; waiting messages continue at 16:00. Statuses and messages share one hourly goal per account, and the daily caps (350 status posts and 350 messages per account) pause a campaign for the rest of the day; it resumes itself when the budgets reset at UTC midnight — no manual resume needed.</p>}
    {page === 'campaigns' && !connected && <p className="warning-banner" role="alert">This account is {status?.state ?? 'OFFLINE'}. Nothing can send until it reconnects — automatic reconnection keeps retrying{status?.reconnectAttempt ? ` (attempt ${status.reconnectAttempt})` : ''}.{status?.offlineTodaySeconds ? ` Offline today: ${formatDuration(status.offlineTodaySeconds)}.` : ''}</p>}
    {page === 'campaigns' && connected && (status?.offlineTodaySeconds ?? 0) >= 300 && <p className="warning-banner" role="status">This account was offline for {formatDuration(status?.offlineTodaySeconds ?? 0)} today{status?.lastDisconnectAt ? ` (last drop ${new Date(status.lastDisconnectAt).toLocaleTimeString()})` : ''}. Sending pauses while it is disconnected, so progress can look slower than the campaign's remaining time suggests.</p>}
    {status?.warning && <p className="warning-banner" role="alert">{status.warning}</p>}
    {page === 'home' &&<section className="panel"><h2>WhatsApp connection</h2><p>{connected ? `Linked phone: ${status?.phone}${status?.lastConnectedAt ? ` · linked since ${new Date(status.lastConnectedAt).toLocaleString()}` : ''}` : status?.state === 'QR_READY' ? 'Scan this QR code in WhatsApp to link this device.' : status?.state === 'CONNECTING' ? 'Connecting to WhatsApp…' : 'Not linked'}</p>{connected && status?.connectedSince && <p className="hint">Online since {new Date(status.connectedSince).toLocaleString()}{status.offlineTodaySeconds ? ` · offline today: ${formatDuration(status.offlineTodaySeconds)}` : ''}</p>}{!connected && status?.error && <p className="error">{status.error}</p>}{!connected && status?.state === 'DISCONNECTED' && <p className="hint">Automatic reconnection keeps retrying{status.reconnectAttempt ? ` (attempt ${status.reconnectAttempt})` : ''}; nothing sends until the account is back online. Use “Reconnect now” after the internet returns — it reuses the linked phone session and needs no QR scan.{status.offlineTodaySeconds ? ` Offline today: ${formatDuration(status.offlineTodaySeconds)}.` : ''}</p>}{status?.qrDataUrl && <div className="qr-panel"><img src={status.qrDataUrl} alt="WhatsApp linking QR code" /><p>WhatsApp → Settings → Linked devices → Link a device</p></div>}{connected ? <><button onClick={() => void act('/api/whatsapp/sync-groups')}>Refresh groups</button><button className="secondary" onClick={() => void act('/api/whatsapp/disconnect')}>Disconnect</button></> : <>{status?.state === 'DISCONNECTED' && <button disabled={pendingAction === '/api/whatsapp/reconnect'} onClick={() => void act('/api/whatsapp/reconnect')}>{pendingAction === '/api/whatsapp/reconnect' ? 'Reconnecting…' : 'Reconnect now'}</button>}<button className={status?.state === 'DISCONNECTED' ? 'secondary' : undefined} onClick={() => void act('/api/whatsapp/link')}>{status?.state === 'QR_READY' ? 'Generate a new QR code' : 'Link WhatsApp'}</button></>}<p>Scanner is running locally. Discovered invite links are recorded; an onboarding account joins from the shared pool on its own daily schedule, target groups first. Links you queue join one at a time — 10–20 a day (a fresh number is drawn for the account every day), at most two per hour, during daytime. Sends and joins are paced between safe random limits.</p></section>}
    {page === 'accounts' && <section className="panel"><h2>WhatsApp accounts ({accounts.length})</h2><p>Accounts join groups on their own ramp and only take campaign work once they pass the FRESH warm-up. Coverage compares each account’s groups with the main account’s.</p>{accounts.some((account) => account.id !== 'main') && <p className="warning-banner" role="status">Trial mode: every account draws 10–20 joins a day; new accounts push to 20–50/day while catching up on a backlog, then return to the 10–20 range. The main account draws the same 10–20. Pause onboarding or switch an account to joining-only at the first sign of a restriction.</p>}<div className="list">{accounts.map((account) => {
      const onboarding = account.onboarding;
      const isMain = !onboarding;
      const campaignEnabled = onboarding?.campaignEnabled ?? account.campaignEnabled ?? true;
      const pauseKey = `onboarding:${account.id}:pause`;
      const resumeKey = `onboarding:${account.id}:resume`;
      const enabledKey = `campaign-enabled:${account.id}`;
      const coverage = onboarding && onboarding.referenceGroups > 0 ? Math.round((onboarding.covered / onboarding.referenceGroups) * 100) : null;
      return <div className="row campaign-row" key={account.id}><div><strong>{account.name}</strong>{isMain && <span className="badge">MAIN</span>}<span className={`badge ${account.status.state === 'CONNECTED' ? 'ok' : ''}`}>{account.status.state}</span>{onboarding && <span className="badge">{onboarding.stage}</span>}{onboarding?.pausedReason && <span className="badge">PAUSED</span>}{!isMain && !campaignEnabled && <span className="badge">JOINING ONLY</span>}<br /><span>{account.phone ? `+${account.phone} · ` : ''}{isMain ? 'Reference account · 10–20 joins/day · always a campaign owner' : `${onboarding?.groups ?? 0} groups · ${onboarding?.covered ?? 0}/${onboarding?.referenceGroups ?? 0} covered${coverage !== null ? ` (${coverage}%)` : ''}`}</span>{onboarding && <><br /><span>{stageNote(onboarding.stage)} · joins today: {onboarding.joinsToday}/{onboarding.dailyTarget} · quiet blocks: {onboarding.quietBlocks.length > 0 ? onboarding.quietBlocks.map((block) => `${formatEatMinute(block.startMinute)}–${formatEatMinute(block.endMinute)}`).join(', ') : 'none'}{onboarding.nextJoinAt ? ` · next join: ${new Date(onboarding.nextJoinAt).toLocaleString()}` : ''}</span>{onboarding.uncovered.length > 0 && <p className="hint">Missing {onboarding.uncovered.length} reference group(s); onboarding draws invite links from the shared pool to catch up.</p>}</>}{isMain && <p className="hint">New accounts measure their coverage against this account’s groups.</p>}{onboarding?.pausedReason && <p className="hint">{onboarding.pausedReason}</p>}</div><div className="row-actions">{!isMain && <label><input type="checkbox" checked={campaignEnabled} disabled={pendingAction === enabledKey} onChange={(event) => void setCampaignEnabled(account, event.target.checked)} /> Help campaigns</label>}{!isMain && (onboarding?.pausedReason ? <button disabled={pendingAction === resumeKey} onClick={() => void onboardingAction(account, 'resume')}>{pendingAction === resumeKey ? 'Resuming…' : 'Resume onboarding'}</button> : <button className="secondary" disabled={pendingAction === pauseKey} onClick={() => void onboardingAction(account, 'pause')}>{pendingAction === pauseKey ? 'Pausing…' : 'Pause onboarding'}</button>)}</div></div>;
    })}</div></section>}
    {page === 'groups' && <section className="panel"><h2>Groups ({groups.length})</h2><p>Excluded groups are neither scanned nor available for campaigns. You can also retrieve each group’s current WhatsApp invite link here.</p><div className="list groups-list">{groups.map((group) => <div className="row" key={group.whatsappGroupJid}><div><strong>{group.name}</strong>{group.isExcluded && <span className="muted"> · Excluded</span>}{group.isAdmin && <span className="badge">ADMIN</span>}{group.communityParentJid && <span className="badge">COMMUNITY → MESSAGE</span>}{groupInviteLinks[group.whatsappGroupJid] && <><br /><a href={groupInviteLinks[group.whatsappGroupJid]} target="_blank" rel="noreferrer">Open WhatsApp group link</a></>}</div><div className="row-actions"><label><input type="checkbox" checked={group.isScannerEnabled} disabled={group.isExcluded} onChange={(event) => void updateGroup(group, { isScannerEnabled: event.target.checked })} /> Scan</label><label><input type="checkbox" checked={group.isExcluded} onChange={(event) => void updateGroup(group, { isExcluded: event.target.checked })} /> Exclude</label><button className="secondary" onClick={() => void showGroupInviteLink(group)}>Get WhatsApp link</button></div></div>)}</div></section>}
    {page === 'links' && <section className="panel"><h2>Saved link history</h2><p>{links.length} matching links. Scanning records links; an onboarding account joins from this pool on its own schedule. Press Join group on a saved link, or paste links into the queue below, and this account joins them one at a time within the join limits.</p><details><summary>Add invite links to this account’s join queue</summary><textarea placeholder="Paste WhatsApp group invite links, one per line" value={manualLinks} onChange={(event) => setManualLinks(event.target.value)} /><button disabled={pendingAction === 'manual-links'} onClick={() => void submitManualLinks()}>{pendingAction === 'manual-links' ? 'Adding…' : 'Add links to join queue'}</button></details><div className="history-filter"><label>Look back<input type="number" min="1" value={lookbackValue} onChange={(event) => setLookbackValue(event.target.value)} /></label><select value={lookbackUnit} onChange={(event) => setLookbackUnit(event.target.value as 'hours' | 'days')}><option value="hours">hours</option><option value="days">days</option></select><button onClick={applyLookback}>Look back now</button></div><details><summary>Select source groups to include</summary><LinkGroupSelector groups={linkSourceGroups} selected={linkGroupJidSet} onToggle={toggleLinkGroup} /></details><div className="list">{links.map((link) => <div className="row" key={link.id}><div><strong>{link.sourceGroupName}</strong><br /><a href={link.inviteUrl} target="_blank" rel="noreferrer">Open link</a><br />Found {new Date(link.firstSeenAt).toLocaleString()} · Seen {link.timesSeen} times</div><button className="secondary" onClick={() => void navigator.clipboard.writeText(link.inviteUrl)}>Copy</button><button onClick={() => { if (window.confirm(`Join the group from this invite link?\n\n${link.inviteUrl}`)) void act(`/api/links/${link.id}/join`).then((result) => { if (result) setMessage('Joined group and removed the link from this list.'); }); }}>Join group</button><select value={link.status} onChange={(event) => void request(`/api/links/${link.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: event.target.value }) }).then(() => refresh(activeAccountIdRef.current))}><option>NEW</option><option>VIEWED</option><option>USED</option><option>ARCHIVED</option></select></div>)}</div><a className="download" href={`${api}/api/links/export.csv`}>Download CSV</a></section>}
    {page === 'campaigns' && <section className="panel" ref={campaignFormRef}><h2>{editingCampaign ? `Edit campaign: ${editingCampaign.name}` : 'New campaign'}</h2><p>Scheduling decides when a campaign begins. When more than one account is linked, the recipient groups are split across the accounts that are already members of each group, and the accounts send simultaneously as one campaign. Sends are paced by a fixed hourly plan (an hourly goal that changes every hour, quiet hours from 02:00 to 16:00 East Africa Time) and group joins by their own random limits — there are no manual pacing settings to get wrong. Live progress refreshes safely every few seconds.</p>{editingCampaign && <div className="form-actions"><button className="secondary" onClick={clearCampaignForm}>Cancel edit</button><button disabled={savingCampaignEdit} onClick={() => void saveCampaignEdit()}>{savingCampaignEdit ? 'Saving…' : editingCampaign.status === 'RUNNING' ? 'Save live changes' : 'Save campaign changes'}</button></div>}<input placeholder="Campaign name" value={campaignName} onChange={(event) => setCampaignName(event.target.value)} /><label className="time-input">Delivery<select value={deliveryMode} disabled={Boolean(editingCampaign)} onChange={(event) => { const next = event.target.value as 'MESSAGE' | 'GROUP_STATUS'; setDeliveryMode(next); if (next === 'MESSAGE') setTargetAllGroups(false); }}><option value="MESSAGE">Group message</option><option value="GROUP_STATUS">Group status (24 hours)</option></select></label>{editingCampaign && <p className="hint">Delivery type is fixed after creation. Create a new campaign if you want to switch between a group message and a group status.</p>}{deliveryMode === 'GROUP_STATUS' && <p className="hint">Status posts are visible to every member of the group, cannot be audience-limited, and disappear after 24 hours. Each account keeps its own 350/day status budget and 350/day message budget, and each status is authored by the account that posts it. One source is chosen at random per group per pass.</p>}{deliveryMode === 'GROUP_STATUS' && <p className="hint">Status author: the shard account that posts to each group. Per-account pacing applies, and a shared group cooldown stops two accounts contacting the same group too soon.</p>}{deliveryMode === 'GROUP_STATUS' && <p className="hint">{communityGroupCount} Community-linked group(s) will receive a normal message instead of a status.</p>}{deliveryMode === 'GROUP_STATUS' && <label className="daily-toggle"><input type="checkbox" checked={targetAllGroups} onChange={(event) => setTargetAllGroups(event.target.checked)} /> Post to every group on this account, including groups joined later</label>}<textarea placeholder="Message or image caption" value={source} onChange={(event) => setSource(event.target.value)} /><input key={imageInputKey} type="file" multiple accept="image/png,image/jpeg,image/webp,video/mp4" onChange={(event) => { void addMediaFiles(event.target.files); event.target.value = ''; }} />{mediaFiles.length > 0 && <div className="list">{mediaFiles.map((file) => <div className="row" key={file.key}>{file.kind === 'image' ? <div className="image-preview"><img src={file.dataUrl} alt={file.name} /></div> : <div><span className="muted">{file.name}</span> <span className="badge">{(file.size / 1e6).toFixed(1)} MB video</span></div>}<button className="secondary" onClick={() => setMediaFiles((current) => current.filter((entry) => entry.key !== file.key))}>× Remove</button></div>)}</div>}{editingCampaign && originalMediaKinds.length > 0 && mediaFiles.length === 0 && !removedOriginalMedia && <div className="image-preview"><span>Existing attachments ({originalMediaKinds.length} file(s)) will be kept.</span><button className="secondary" onClick={() => setRemovedOriginalMedia(true)}>× Remove attachments</button></div>}
      {deliveryMode === 'GROUP_STATUS' && targetAllGroups ? <p className="hint">All non-excluded groups on this account are targeted, including groups joined later.</p> : <><h3>Recipient groups ({selectedGroupJids.length} / {campaignGroups.length})</h3><p className="hint">When editing, show only groups not already included in this campaign to add new groups quickly.</p><input placeholder="Search groups" value={groupSearch} onChange={(event) => setGroupSearch(event.target.value)} /><div className="selection-actions"><button className="secondary" onClick={() => void request('/api/whatsapp/sync-groups', { method: 'POST' }).then(() => refresh(activeAccountIdRef.current)).catch((cause) => setError(cause instanceof Error ? cause.message : 'Could not refresh groups.'))}>Refresh available groups</button>{editingCampaign && <button className={groupListMode === 'new' ? '' : 'secondary'} onClick={() => setGroupListMode((mode) => mode === 'new' ? 'all' : 'new')}>{groupListMode === 'new' ? 'Show all groups' : `New groups (${newCampaignGroups.length})`}</button>}<button className="secondary" onClick={() => setSelectedGroupJids((current) => [...new Set([...current, ...shownGroups.map((group) => group.whatsappGroupJid)])])}>Select shown</button><button className="secondary" onClick={() => setSelectedGroupJids(campaignGroups.map((group) => group.whatsappGroupJid))}>Select all</button><button className="secondary" onClick={() => setSelectedGroupJids([])}>Clear selection</button></div><CampaignGroupList groups={shownGroups} selected={selectedGroupSet} onToggle={toggleCampaignGroup} emptyText={groupListMode === 'new' ? 'No new groups are available for this campaign.' : 'No groups match this search.'} /></>}
      {!(deliveryMode === 'GROUP_STATUS' && targetAllGroups) && selectedGroupJids.length > 0 && <div className="hint">{preview ? <><p>Split preview: {preview.participants.filter((participant) => participant.groups > 0).map((participant) => `${participant.name}: ${participant.groups} group(s)`).join(' · ') || 'no account covers these groups yet'}</p>{preview.uncovered.length > 0 && <p className="warning-banner" role="status">{preview.uncovered.length} group(s) have no member account yet and will wait as uncovered: {preview.uncovered.slice(0, 5).map((jid) => campaignGroups.find((group) => group.whatsappGroupJid === jid)?.name ?? jid).join(', ')}{preview.uncovered.length > 5 ? '…' : ''}</p>}</> : <p>Checking which accounts cover these groups…</p>}</div>}
      <h3>When should this campaign run?</h3><select value={scheduleType} onChange={(event) => setScheduleType(event.target.value as typeof scheduleType)}><option value="ONCE">Run once, when I press Start</option><option value="MINUTELY">Repeat every number of minutes</option><option value="HOURLY">Repeat every number of hours</option><option value="DAILY">Run every day at a time</option><option value="EVERY_N_DAYS">Run every number of days</option><option value="WEEKLY">Run weekly on selected days</option></select>{scheduleType === 'MINUTELY' && <label className="time-input">Repeat every (minutes)<input type="number" min="1" max="10080" step="1" value={intervalMinutes} onChange={(event) => setIntervalMinutes(event.target.value)} /></label>}{scheduleType === 'HOURLY' && <label className="time-input">Repeat every (hours)<input type="number" min="1" max="168" step="1" value={intervalHours} onChange={(event) => setIntervalHours(event.target.value)} /></label>}{['DAILY', 'EVERY_N_DAYS', 'WEEKLY'].includes(scheduleType) && <label className="time-input">Start time (24-hour clock)<input type="time" value={scheduleTime} onChange={(event) => setScheduleTime(event.target.value)} /></label>}{scheduleType === 'EVERY_N_DAYS' && <label className="time-input">Repeat every (days)<input type="number" min="2" max="365" step="1" value={intervalDays} onChange={(event) => setIntervalDays(event.target.value)} /></label>}{scheduleType === 'WEEKLY' && <div className="weekdays">{['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((name, day) => <label key={name}><input type="checkbox" checked={weekdays.includes(day)} onChange={() => toggleWeekday(day)} /> {name}</label>)}</div>}
      {!(deliveryMode === 'GROUP_STATUS' && targetAllGroups) && <><label className="daily-toggle"><input type="checkbox" checked={autoAddJoinedGroups} onChange={(event) => setAutoAddJoinedGroups(event.target.checked)} /> Automatically add newly joined groups to this campaign</label><p className="hint">Groups joined through Links while this campaign is active will be added to its remaining recipients.</p></>}<label className="daily-toggle"><input type="checkbox" checked={shuffleOrder} onChange={(event) => setShuffleOrder(event.target.checked)} /> Shuffle recipient order each run</label><p className="hint">Recipients are picked in a random order each run while files always keep their order.</p>{editingCampaign ? <button disabled={savingCampaignEdit} onClick={() => void saveCampaignEdit()}>{savingCampaignEdit ? 'Saving…' : editingCampaign.status === 'RUNNING' ? 'Save live changes' : 'Save campaign changes'}</button> : <><button onClick={() => void createCampaign()}>Create campaign</button>{selectedGroupJids.length > 0 && <button onClick={() => void createCampaign(true)}>Create and start campaign</button>}</>}
      <h2>Campaign history</h2><div className="list">{campaigns.map((campaign) => { const sent = campaign.targets.filter((target) => target.status === 'SENT').length; const sending = campaign.targets.filter((target) => target.status === 'SENDING').length; const failed = campaign.targets.filter((target) => target.status === 'FAILED').length; const waiting = campaign.targets.length - sent - failed - sending; const uncovered = campaign.targets.filter((target) => target.status === 'UNCOVERED').length; const failureReasons = [...new Set(campaign.targets.filter((target) => target.status === 'FAILED' && target.errorMessage).map((target) => String(target.errorMessage)))].slice(0, 3); const pausePath = `/api/campaigns/${campaign.id}/pause`; const runNowPath = `/api/campaigns/${campaign.id}/run-now`; const stopPath = `/api/campaigns/${campaign.id}/stop`; const rebalancePath = `/api/campaigns/${campaign.id}/rebalance`; const editKey = `edit:${campaign.id}`; const deleteKey = `delete:${campaign.id}`; const rebalanceKey = `rebalance:${campaign.id}`; return <div className="row campaign-row" key={campaign.id}><div><strong>{campaign.name}</strong><br /><span>{campaign.status} · {campaign.targets.length} groups{campaign.accounts && campaign.accounts.length > 1 ? ` · ${campaign.accounts.length} accounts` : ''}</span>{campaign.deliveryMode === 'GROUP_STATUS' && <span className="badge">GROUP STATUS</span>}<br /><span>{attachmentSummary(campaign)}</span><br /><span>{scheduleSummary(campaign)}</span>{campaign.autoAddJoinedGroups && <p className="hint">Newly joined groups are added automatically.</p>}{campaign.pauseReason && <p className="hint">{campaign.pauseReason}</p>}{campaign.autoResumeAt && <p className="hint">Resumes automatically at {new Date(campaign.autoResumeAt).toLocaleString()}.</p>}{campaign.status === 'RUNNING' && <p className="run-progress">Current run: <b>{sent} sent</b> · {sending} sending · {waiting} waiting · {failed} failed</p>}{failed > 0 && failureReasons.length > 0 && <p className="hint">Failure reasons: {failureReasons.join(' · ')}</p>}{campaign.accounts && campaign.accounts.length > 1 && <p className="hint">{campaign.accounts.map((account) => `${account.name}: ${account.sent}/${account.total} sent${account.failed ? ` · ${account.failed} failed` : ''}`).join(' · ')}</p>}{uncovered > 0 && <p className="warning-banner" role="status">Waiting for account coverage: {uncovered} group(s). An account must join them before they can send.</p>}</div><div className="row-actions"><button className="secondary" disabled={pendingAction === editKey} onClick={() => void beginCampaignEdit(campaign)}>{pendingAction === editKey ? 'Loading…' : 'Edit'}</button>{campaign.status === 'RUNNING' && <button disabled={pendingAction === pausePath} onClick={() => void act(pausePath)}>{pendingAction === pausePath ? 'Pausing…' : 'Pause'}</button>}{campaign.distributionId && campaign.status === 'RUNNING' && <button className="secondary" disabled={pendingAction === rebalanceKey} onClick={() => void act(rebalancePath)}>{pendingAction === rebalanceKey ? 'Rebalancing…' : 'Rebalance now'}</button>}<button disabled={pendingAction === runNowPath} onClick={() => void act(runNowPath)}>{pendingAction === runNowPath ? 'Starting…' : 'Run now'}</button><button className="secondary" disabled={pendingAction === stopPath} onClick={() => void act(stopPath)}>{pendingAction === stopPath ? 'Stopping…' : 'Stop'}</button><button className="secondary" disabled={pendingAction === deleteKey} onClick={() => void deleteCampaign(campaign)}>{pendingAction === deleteKey ? 'Deleting…' : 'Delete'}</button></div></div>; })}</div><button className="secondary" onClick={() => void act('/api/campaigns/stop-all')}>STOP ALL SENDING</button>
    </section>}
  </section></main>;
}

createRoot(document.getElementById('root')!).render(<App />);
