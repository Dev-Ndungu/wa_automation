import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { gzip } from 'node:zlib';
import { ensureInitialAdministrator, removeExpiredSessions, removeLegacyDefaultAdministrator } from './auth/service.js';
import { AccountService } from './accounts/service.js';
import { config } from './config.js';
import { bootstrapDatabase } from './db/bootstrap.js';
import { campaignRoutes } from './routes/campaigns.js';
import { accountRoutes } from './routes/accounts.js';
import { groupRoutes } from './routes/groups.js';
import { joinRoutes } from './routes/joins.js';
import { systemRoutes } from './routes/system.js';
import { linkRoutes } from './routes/links.js';
import { whatsappRoutes } from './routes/whatsapp.js';

const app = Fastify({
  // Campaign media is submitted as base64 data URLs. A campaign save request
  // carries up to 10 files: the documented roughly-4 MB image maximum plus
  // base64 overhead and JSON framing, and the roughly-16 MB MP4 video maximum
  // (a 16 MB raw video is a ~21.3 MB base64 data URL; with JSON framing
  // ~22.4M chars). Ten such videos come to ~214 MB of base64, comfortably
  // under the limit below.
  bodyLimit: 256_000_000,
  logger: {
    level: config.LOG_LEVEL,
    redact: ['req.headers.cookie', 'req.headers.authorization', 'res.headers.set-cookie', 'password', 'passwordHash', 'csrfToken'],
  },
  trustProxy: config.NODE_ENV === 'production',
});

// The built dashboard is served by this same local API. This removes the
// fragile requirement to keep a separate Vite development server alive.
const dashboardDirectory = resolve(fileURLToPath(new URL('../../web/dist/', import.meta.url)));
const contentTypes: Record<string, string> = {
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
};

const sendDashboardFile = async (relativePath: string) => {
  const filePath = resolve(dashboardDirectory, relativePath);
  if (filePath !== dashboardDirectory && !filePath.startsWith(`${dashboardDirectory}${sep}`)) throw new Error('Invalid dashboard asset path.');
  return { filePath, contents: await readFile(filePath) };
};

const gzipAsync = promisify(gzip);

// Dashboard assets keep stable file names, so a browser that cached an older
// bundle would keep running stale code even after a rebuild. Revalidate assets
// with an ETag on every load, and never cache the HTML entry point.
const assetTag = async (filePath: string) => {
  const info = await stat(filePath);
  return `"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
};

// Campaign and group payloads are hundreds of kilobytes of JSON. Compressing
// them keeps the dashboard's polling cheap; API responses are never cached so
// every refresh reflects the current database.
app.addHook('onSend', async (request, reply, payload) => {
  if (payload === null || payload === undefined) return payload;
  if (request.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
  const contentType = String(reply.getHeader('content-type') ?? '');
  const compressible = contentType.includes('application/json')
    || contentType.startsWith('text/')
    || contentType.includes('javascript');
  if (!compressible || reply.getHeader('content-encoding')) return payload;
  if (!/\bgzip\b/i.test(String(request.headers['accept-encoding'] ?? ''))) return payload;
  const buffer = Buffer.isBuffer(payload) ? payload : typeof payload === 'string' ? Buffer.from(payload) : null;
  if (!buffer || buffer.length < 1024) return payload;
  const compressed = await gzipAsync(buffer);
  reply.header('content-encoding', 'gzip');
  reply.header('vary', 'Origin, Accept-Encoding');
  reply.header('content-length', compressed.length);
  return compressed;
});

await app.register(cookie);
// The dashboard is normally served same-origin by this API, but allow the
// configured dev origin and the two common local hostnames so an accidental
// 127.0.0.1 vs localhost mismatch never silently blocks every request.
await app.register(cors, {
  origin: [config.WEB_ORIGIN, 'http://127.0.0.1:3001', 'http://localhost:3001', 'http://127.0.0.1:5173', 'http://localhost:5173'],
  credentials: true,
  // The dashboard manages campaigns with DELETE, PUT and PATCH requests, and
  // the Vite development dashboard crosses ports, so every browser method the
  // dashboard uses must pass the CORS preflight.
  methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
});
await app.register(rateLimit, { global: false });
await app.register(systemRoutes);
const accounts = new AccountService(app.log);
await app.register(accountRoutes(accounts));
await app.register(groupRoutes(accounts));
await app.register(whatsappRoutes(accounts));
await app.register(linkRoutes(accounts));
await app.register(joinRoutes(accounts));
await app.register(campaignRoutes(accounts));

app.get('/', async (_request, reply) => {
  const { contents } = await sendDashboardFile('index.html');
  return reply.header('cache-control', 'no-store').type('text/html; charset=utf-8').send(contents);
});
app.get('/assets/*', async (request, reply) => {
  const asset = (request.params as { '*': string })['*'];
  const { filePath, contents } = await sendDashboardFile(`assets/${asset}`);
  const etag = await assetTag(filePath);
  reply.header('cache-control', 'no-cache').header('etag', etag);
  if (request.headers['if-none-match'] === etag) return reply.code(304).send();
  return reply.type(contentTypes[extname(filePath).toLowerCase()] ?? 'application/octet-stream').send(contents);
});

app.log.info('Database initialization started');
await bootstrapDatabase();
app.log.info('Database initialization completed');
await removeLegacyDefaultAdministrator();
app.log.info('Legacy default-administrator check completed');
await ensureInitialAdministrator();
app.log.info('Initial administrator check completed');
await removeExpiredSessions();
app.log.info('Expired-session cleanup completed');
await accounts.initialize();

const close = async () => {
  await app.close();
  process.exit(0);
};
process.on('SIGINT', close);
process.on('SIGTERM', close);

await app.listen({ port: config.PORT, host: '127.0.0.1' });
app.log.info({ port: config.PORT }, 'API listening');
