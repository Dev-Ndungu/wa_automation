import assert from 'node:assert/strict';
import test from 'node:test';
import type { proto } from '@whiskeysockets/baileys';
import { WhatsAppManager } from './manager.js';
import { GROUP_STATUS_META } from './group-status.js';

const loggerStub = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {}, fatal: () => {}, trace: () => {}, silent: () => {}, child: () => loggerStub } as never;

test('sendGroupStatus relays a marked inner message with the meta node', async () => {
  const manager = new WhatsAppManager(loggerStub, {} as never, '/tmp/wa-manager-status-test', 'main');
  const relayed: Array<{ jid: string; message: proto.IMessage; options: Record<string, unknown> }> = [];
  const fakeSocket = {
    user: { id: '111:1@s.whatsapp.net' },
    waUploadToServer: async () => ({}) as never,
    relayMessage: async (jid: string, message: proto.IMessage, options: Record<string, unknown>) => {
      relayed.push({ jid, message, options });
    },
  };
  (manager as unknown as { socket: unknown }).socket = fakeSocket;
  (manager as unknown as { status: unknown }).status = {
    state: 'CONNECTED', phone: null, lastConnectedAt: null, qrDataUrl: null, error: null,
  };

  await manager.sendGroupStatus('120363000000000000@g.us', { text: 'hello' });

  assert.equal(relayed.length, 1);
  assert.equal(relayed[0].jid, '120363000000000000@g.us');
  assert.equal(relayed[0].message.extendedTextMessage!.contextInfo!.isGroupStatus, true);
  assert.deepEqual(relayed[0].options.additionalNodes, [GROUP_STATUS_META]);
});

test('sendGroupStatus caches the wrapped envelope for rc14 retries', async () => {
  const manager = new WhatsAppManager(loggerStub, {} as never, '/tmp/wa-manager-status-test', 'main');
  const relayed: Array<{ jid: string; message: proto.IMessage; options: Record<string, unknown> }> = [];
  const retryCache: Array<{ to: string; id: string; message: proto.IMessage }> = [];
  const fakeSocket = {
    user: { id: '111:1@s.whatsapp.net' },
    waUploadToServer: async () => ({}) as never,
    messageRetryManager: {
      addRecentMessage: (to: string, id: string, message: proto.IMessage) => {
        retryCache.push({ to, id, message });
      },
    },
    relayMessage: async (jid: string, message: proto.IMessage, options: Record<string, unknown>) => {
      relayed.push({ jid, message, options });
    },
  };
  (manager as unknown as { socket: unknown }).socket = fakeSocket;
  (manager as unknown as { status: unknown }).status = {
    state: 'CONNECTED', phone: null, lastConnectedAt: null, qrDataUrl: null, error: null,
  };

  await manager.sendGroupStatus('120363000000000000@g.us', { text: 'retry me' });
  const messageId = String(relayed[0].options.messageId);
  const cached = await (manager as unknown as {
    statusRetryMessage: (key: { id: string }) => Promise<proto.IMessage | undefined>;
  }).statusRetryMessage({ id: messageId });

  assert.ok(cached?.groupStatusMessageV2, 'the retry fallback must hold the wrapped envelope');
  assert.equal(cached?.groupStatusMessageV2?.message?.extendedTextMessage?.text, 'retry me');
  assert.equal(retryCache.length, 1, 'the status retry cache entry must be overwritten with the wrapper');
  assert.equal(retryCache[0].to, '120363000000000000@g.us');
  assert.equal(retryCache[0].id, messageId);
  assert.ok(retryCache[0].message.groupStatusMessageV2);
});

test('sendGroupStatus rejects a non-group JID and a disconnected account', async () => {
  const manager = new WhatsAppManager(loggerStub, {} as never, '/tmp/wa-manager-status-test', 'main');
  await assert.rejects(
    () => manager.sendGroupStatus('111@s.whatsapp.net', { text: 'hello' }),
    /only be posted to a group/,
  );
  await assert.rejects(
    () => manager.sendGroupStatus('120363000000000000@g.us', { text: 'hello' }),
    /not connected/,
  );
});

type ManagerInternals = {
  consecutiveCloses: number;
  reconnectTimer: NodeJS.Timeout | null;
  needsFreshLink: boolean;
  disconnectedAtMs: number | null;
  skipRestoreNextConnect: boolean;
  start: () => Promise<void>;
  socket: unknown;
  scheduleReconnect: () => void;
  markDisconnected: () => void;
  markConnected: () => void;
  handleConnectionUpdate: (socket: unknown, update: unknown) => Promise<void>;
  status: { state: string; error: string | null; reconnectAttempt: number };
};

const internalsOf = (manager: WhatsAppManager) => manager as unknown as ManagerInternals;

test('a repeated close keeps retrying at the slowest reconnect tier instead of stopping', () => {
  // Losing the session for hours was the real cause of slow campaigns: the
  // ladder used to abandon reconnection after the last tier.
  const manager = new WhatsAppManager(loggerStub, {} as never, '/tmp/wa-manager-reconnect-test', 'main');
  const internals = internalsOf(manager);
  internals.consecutiveCloses = 4;
  internals.scheduleReconnect();

  assert.ok(internals.reconnectTimer, 'the fifth consecutive close must still schedule a retry');
  assert.equal(internals.consecutiveCloses, 5);
  assert.equal(internals.status.reconnectAttempt, 5);
  assert.match(String(internals.status.error), /attempt 5/);
  assert.match(String(internals.status.error), /about (5|6|7|8|9|1[0-5]) minutes/, 'the wait must stay inside the slowest tier (300-900s)');
  clearTimeout(internals.reconnectTimer!);
});

test('manual reconnect reuses the saved session and skips the backoff ladder', async () => {
  // After an internet outage the phone is still linked. Reconnecting now must
  // retry the stored credentials instead of opening a fresh QR flow, and must
  // cancel a pending automatic attempt so the operator does not have to wait.
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const authDir = await mkdtemp(join(tmpdir(), 'wa-manager-reconnect-now-'));
  await writeFile(join(authDir, 'creds.json'), JSON.stringify({ registered: true, me: { id: '111:1@s.whatsapp.net' } }));
  try {
    const manager = new WhatsAppManager(loggerStub, {} as never, authDir, 'main');
    const internals = internalsOf(manager);
    internals.status.state = 'DISCONNECTED';
    internals.consecutiveCloses = 4;
    internals.reconnectTimer = setTimeout(() => {}, 60_000);
    let starts = 0;
    internals.start = async () => { starts += 1; };

    await manager.reconnect();

    assert.equal(starts, 1, 'the manual action must start the connection immediately');
    assert.equal(internals.consecutiveCloses, 0, 'a manual action resets the automatic ladder');
    assert.equal(internals.reconnectTimer, null, 'a pending automatic retry must be cancelled');
    assert.equal(internals.skipRestoreNextConnect, false, 'the stored session must remain eligible');
    assert.equal(internals.status.state, 'CONNECTING');
    assert.ok(existsSync(join(authDir, 'creds.json')), 'reconnecting must not clear the linked credentials');
  } finally {
    await rm(authDir, { recursive: true, force: true });
  }
});

test('manual reconnect is a no-op while the account is already connected', async () => {
  const manager = new WhatsAppManager(loggerStub, {} as never, '/tmp/wa-manager-reconnect-now-test', 'main');
  const internals = internalsOf(manager);
  internals.status.state = 'CONNECTED';
  let starts = 0;
  internals.start = async () => { starts += 1; };

  await manager.reconnect();

  assert.equal(starts, 0);
  assert.equal(internals.status.state, 'CONNECTED');
});

test('a 403 close still stops automatic reconnection', async () => {
  // WhatsApp refusing the session is not a transient drop; retrying cannot help.
  const manager = new WhatsAppManager(loggerStub, {} as never, '/tmp/wa-manager-reconnect-test', 'main');
  const internals = internalsOf(manager);
  const socket = {};
  internals.socket = socket;

  await internals.handleConnectionUpdate(socket, { connection: 'close', lastDisconnect: { error: { output: { statusCode: 403 } } } });

  assert.equal(internals.reconnectTimer, null);
  assert.equal(internals.needsFreshLink, true);
  assert.match(String(internals.status.error), /refused the connection \(403\)/);
});

test('a logged-out close still stops automatic reconnection', async () => {
  const manager = new WhatsAppManager(loggerStub, {} as never, '/tmp/wa-manager-reconnect-test', 'main');
  const internals = internalsOf(manager);
  const socket = {};
  internals.socket = socket;

  await internals.handleConnectionUpdate(socket, { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } });

  assert.equal(internals.reconnectTimer, null);
  assert.equal(internals.status.state, 'LOGGED_OUT');
});

test('offline time accumulates across an outage and is reported in the status', () => {
  const manager = new WhatsAppManager(loggerStub, {} as never, '/tmp/wa-manager-offline-test', 'main');
  const internals = internalsOf(manager);

  internals.markDisconnected();
  // Pretend the outage began 90 seconds ago.
  internals.disconnectedAtMs = Date.now() - 90_000;
  assert.ok(manager.getStatus().offlineTodaySeconds >= 90, 'a still-open outage must be counted up to now');

  internals.markConnected();
  assert.equal(internals.disconnectedAtMs, null, 'reconnecting must close the outage clock');
  assert.ok(manager.getStatus().offlineTodaySeconds >= 90, 'the finished outage must stay in today’s total');
});

test('a logged outage that ended before this process started still counts as offline time', async () => {
  // The whole point of the metric: an outage that happened before a restart
  // must not vanish, or "slow" cannot be explained after the fact.
  const { db } = await import('../db/client.js');
  const { operationalLogs } = await import('../db/schema.js');
  const { randomUUID } = await import('node:crypto');
  const accountId = `offline-seed-${randomUUID()}`;
  const dayStart = `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
  const details = JSON.stringify({ accountId });
  const earlier = new Date(Date.parse(dayStart) + 60_000).toISOString();
  const later = new Date(Date.parse(dayStart) + 60_000 + 600_000).toISOString();
  await db.insert(operationalLogs).values([
    { id: randomUUID(), level: 'info', event: 'whatsapp.disconnected', details, createdAt: earlier },
    { id: randomUUID(), level: 'info', event: 'whatsapp.connected', details, createdAt: later },
  ]);

  const manager = new WhatsAppManager(loggerStub, {} as never, '/tmp/wa-manager-seed-test', accountId);
  const offlineSeconds = await manager.offlineSecondsToday();

  assert.ok(offlineSeconds >= 600, `expected at least 600s of offline time, got ${offlineSeconds}`);
  assert.ok(offlineSeconds < 700, 'only the logged 10-minute outage may be counted');
});
