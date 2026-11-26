import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AccountService } from '../accounts/service.js';

const createAccount = z.object({ name: z.string().trim().min(1).max(80) });
const onboardingPause = z.object({ reason: z.string().trim().max(500).optional() });
const campaignEnabled = z.object({ enabled: z.boolean() });

function accountIdFromParams(request: { params: unknown }): string {
  const id = (request.params as { id?: unknown }).id;
  if (typeof id !== 'string' || !id) throw new Error('Account ID is required.');
  return id;
}

export function accountIdFrom(request: { headers: Record<string, unknown>; query?: unknown }): string | undefined {
  const value = request.headers['x-whatsapp-account-id'];
  if (typeof value === 'string' && value) return value;
  const queryValue = typeof request.query === 'object' && request.query !== null ? (request.query as { accountId?: unknown }).accountId : undefined;
  return typeof queryValue === 'string' && queryValue ? queryValue : undefined;
}

export function accountRoutes(accounts: AccountService) {
  return async function routes(app: FastifyInstance): Promise<void> {
    app.get('/api/accounts', async () => accounts.list());
    app.post('/api/accounts', async (request, reply) => {
      const parsed = createAccount.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ message: 'Enter an account name of up to 80 characters.' });
      try { return await accounts.create(parsed.data.name); }
      catch (error) { return reply.code(400).send({ message: error instanceof Error ? error.message : 'Could not create account.' }); }
    });
    app.post('/api/accounts/:id/onboarding/pause', async (request, reply) => {
      try {
        const runtime = await accounts.get(accountIdFromParams(request));
        if (!runtime.onboarding) return reply.code(400).send({ message: 'The main account does not use onboarding.' });
        const parsed = onboardingPause.safeParse(request.body ?? {});
        if (!parsed.success) return reply.code(400).send({ message: 'Invalid pause request.' });
        await runtime.onboarding.pause(parsed.data.reason?.trim() || 'Paused by the operator.');
        return await runtime.onboarding.snapshot();
      } catch (error) {
        return reply.code(404).send({ message: error instanceof Error ? error.message : 'Account not found.' });
      }
    });
    app.post('/api/accounts/:id/onboarding/resume', async (request, reply) => {
      try {
        const runtime = await accounts.get(accountIdFromParams(request));
        if (!runtime.onboarding) return reply.code(400).send({ message: 'The main account does not use onboarding.' });
        await runtime.onboarding.resume();
        return await runtime.onboarding.snapshot();
      } catch (error) {
        return reply.code(404).send({ message: error instanceof Error ? error.message : 'Account not found.' });
      }
    });
    app.patch('/api/accounts/:id/campaign-enabled', async (request, reply) => {
      try {
        const parsed = campaignEnabled.safeParse(request.body);
        if (!parsed.success) return reply.code(400).send({ message: 'enabled must be true or false.' });
        return await accounts.updateCampaignEnabled(accountIdFromParams(request), parsed.data.enabled);
      } catch (error) {
        return reply.code(404).send({ message: error instanceof Error ? error.message : 'Account not found.' });
      }
    });
  };
}
