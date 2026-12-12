import type { FastifyInstance } from 'fastify';
import type { AccountService } from '../accounts/service.js';
import { accountIdFrom } from './accounts.js';

export function whatsappRoutes(accounts: AccountService) {
  return async function routes(app: FastifyInstance): Promise<void> {
    // The status payload carries the account circuit-breaker warning when one
    // is open, so the dashboard banner can surface it next to the state, plus
    // availability (connectedSince, lastDisconnectAt, offlineTodaySeconds,
    // reconnectAttempt) that separates "sending slowly" from "not connected".
    // The offline figure comes from the logged availability events, so an
    // outage before this process started still shows up.
    app.get('/api/whatsapp/status', async (request) => {
      const runtime = await accounts.get(accountIdFrom(request));
      const status = runtime.whatsapp.getStatus();
      let offlineTodaySeconds = status.offlineTodaySeconds;
      try {
        offlineTodaySeconds = await runtime.whatsapp.offlineSecondsToday();
      } catch (error) {
        app.log.warn({ err: error }, 'Unable to read today’s offline total');
      }
      return { ...status, offlineTodaySeconds, warning: runtime.campaigns.getCircuitWarning() };
    });
    app.post('/api/whatsapp/link', async (request) => (await accounts.get(accountIdFrom(request))).whatsapp.requestLink());
    // Retry the stored session immediately; unlike link, this never starts a
    // fresh QR flow while the linked device credentials are still available.
    app.post('/api/whatsapp/reconnect', async (request) => (await accounts.get(accountIdFrom(request))).whatsapp.reconnect());
    app.post('/api/whatsapp/disconnect', async (request) => { const manager = (await accounts.get(accountIdFrom(request))).whatsapp; await manager.disconnect(); return manager.getStatus(); });
    app.post('/api/whatsapp/relink', async (request) => { const manager = (await accounts.get(accountIdFrom(request))).whatsapp; await manager.relink(); return manager.getStatus(); });
    app.post('/api/whatsapp/sync-groups', async (request) => ({ count: await (await accounts.get(accountIdFrom(request))).whatsapp.syncGroups() }));
  };
}
