# WhatsApp Group Control

A self-hosted, privacy-conscious administration dashboard for a WhatsApp account that you legitimately control. The system discovers WhatsApp group invite links posted in groups, lets an administrator explicitly confirm joining one selected invite at a time, and forwards a specifically selected existing message to an explicit group allowlist. Linked onboarding accounts also join from that shared pool on a fixed, randomized daily schedule so they can cover the main account's groups. Campaigns whose target groups are shared by several linked accounts are split across those accounts, but only accounts that are already members receive a share. It never messages individuals, collects group members, or uses evasion features.

> Baileys is an unofficial WhatsApp Web library and is not affiliated with, endorsed by, or supported by WhatsApp. Ensure your use complies with WhatsApp's terms and with applicable law.

## Current status

The dashboard, SQLite/Drizzle data layer, multi-account management, WhatsApp
QR linking with local session backup/restore, group synchronization,
invite-link scanning, manual group joining, multi-account campaign splitting,
and the persistent campaign sender are all implemented and run locally. Pacing
and safety caps are built in and cannot be configured away (see "Account
safety" below).

## Account safety

WhatsApp restricts numbers that look automated. This project takes the
following fixed, non-configurable precautions:

- The connection uses a stock, unbranded browser profile (Safari on macOS), not
  a custom client identity.
- Presence is never marked online, and full chat history is never synced.
- Sends follow a fixed hourly plan (`apps/api/src/safety/send-plan.ts`). Each
  East Africa hour gets a goal drawn once for that hour, and the goal's sends
  are spread across the hour's remaining minutes with a fresh jitter per send,
  so no gap or rate repeats. The fanned-out day is: 16:00–18:30 about 15 an
  hour, 18:30–midnight 20–30 an hour (occasionally 35–40), midnight–02:00
  8–12 an hour, and 02:00–16:00 quiet — nothing sends for those 14 hours.
  Status posts and group messages share one hourly goal per account, so two
  campaigns cannot each spend a budget of their own. A 40-second floor stops a
  send that fell behind the plan from catching up in a burst, random campaign
  warm-up still applies, and every reconnect still gets a quiet settle window.
  Separate hard caps of 350 status posts and 350 group messages per account per
  day remain as a backstop. Reaching a cap pauses that campaign for the rest of
  the day; it resumes itself once the budget resets at UTC midnight and a
  sending hour is open again, so no operator action is needed for a new day.
- Group joins only ever happen through the join queue: an administrator presses
  Join on a saved link, submits a list, or leaves a linked onboarding account
  running, which joins from the shared pool of admin and discovered invite
  links on its own. Every account draws a daily join goal of 10–20 groups, a
  fresh number for each account and each East Africa day, and the queue stops
  at that number. The queue only holds the joins the current day still needs;
  target groups (the reference account’s own groups) are chosen first, and
  unrelated discovered links fill the day when no target link is left. Joins
  are at most 2 per hour and 30–55 minutes apart, during their own 06:00–23:00
  EAT window (independent of the send plan); new accounts also take one or two
  random 60–120 minute quiet blocks inside it. An account still catching up on
  a backlog pushes to 20–50 a day. The draw is stable, so a restart or a retry
  never changes the day's number.
- A campaign is split across linked accounts only when those accounts are
  already members of the target groups; nothing is joined to prepare a
  campaign. Each account keeps its own daily status and message caps, and the
  campaign card in the dashboard shows combined progress.
- Every group gets a random 18–48h cooldown, and freshly joined groups get a
  120–360 minute grace period before their first campaign message.
- Failed connection attempts back off on a widening ladder and then keep
  retrying at the slowest rung (one attempt every 5–15 minutes), so a transient
  network drop never leaves the account offline for hours. When the internet
  returns, “Reconnect now” on the dashboard retries the saved session
  immediately: the phone is still linked, so no QR scan is needed. A refused
  (403) or logged-out session is different: it stops automatically, because
  retrying a rejected session cannot succeed, and needs a fresh link.
- The dashboard reports how long the account has been offline today. Sending
  pauses while the account is disconnected, so a campaign that looks slow is
  usually waiting for the connection, not for its own pacing.

A new account can only join a group when a saved invite link for it exists.
Discovered links are kept, so an operator can join from the Links page at any
time. WhatsApp only lets group admins retrieve an invite link, so for groups
where no account has that permission, paste a fresh link under Links → Add
invite links; it is then available to join from that page.

These measures reduce, but cannot eliminate, restriction risk. A new or
previously restricted number should be used normally on the phone for a while
before any campaign is run.

## Repository structure

```text
apps/
  api/                 Fastify API, auth, database, later WhatsApp coordination
  web/                 React + Vite + Tailwind administrator dashboard
  worker/              Reserved for the persistent forwarding worker (Phase 9)
packages/              Shared types and future infrastructure adapters
data/                  Local SQLite database (ignored by Git)
whatsapp-auth/         Local Baileys credentials (ignored by Git)
```

## Application architecture

```text
Admin browser → React dashboard → Fastify API → SQLite through Drizzle
                                         ├─ WhatsApp connection + group synchronizer
                                         ├─ group-only invite-link scanner
                                         └─ persistent sequential campaign worker
```

The scanner and sender are separate services. The future sender will only act after an administrator selects target groups from an allowlist and explicitly starts a campaign. Docker/Caddy deployment is deliberately scheduled for Phase 11; local development uses two local processes and does not need Docker.

## Database schema

The initialized SQLite schema includes:

- `admin_users`, `sessions`, `app_settings` for dashboard access and configuration.
- `groups` for group identity, scanner/target/exclusion flags, and cooldown timestamp only.
- `discovered_links`, `link_occurrences` for normalized group-invite URLs and their lightweight sightings.
- `source_messages`, `campaigns`, `campaign_targets` for selected campaign sources and persistent, duplicate-protected sending state.
- `operational_logs` for privacy-safe operational events.

No group membership, profile data, complete conversation history, or private-chat messages is stored.

## Environment variables

Copy `.env.example` to `.env`. The first local dashboard visit asks you to create your own administrator email and password; no default administrator exists.

| Variable | Purpose |
| --- | --- |
| `PORT` | API port; defaults to `3001`. |
| `WEB_ORIGIN` | Local dashboard origin; defaults to `http://localhost:5173`. |
| `DATABASE_PATH` | Local SQLite file path. |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Optional local override; both are required in production to seed the first administrator. The password is hashed with Argon2id. |
| `SESSION_TTL_HOURS` | Admin session lifetime. |
| `COOKIE_SECURE` | Keep `false` for local HTTP; set `true` behind HTTPS in production. |
| `WHATSAPP_AUTH_DIR` | Reserved private directory for Baileys credentials. |

## Run locally on this PC

You need Node.js 22+ and an internet connection only when installing the packages. Once installed, the dashboard and SQLite database run locally; later WhatsApp functionality will naturally require internet access.

```powershell
npm install
.\start-local.ps1
```
#run this command to start the server and web frontend 
powershell -ExecutionPolicy Bypass -File .\start-local.ps1

Then open `http://localhost:5173`. Sign in with the credentials in `.env`. The API health check is `http://127.0.0.1:3001/health`.

For a production installation, do not use the development server: the later Docker/Caddy phase will provide HTTPS, persistent volumes, health checks, and restart policies.

## Phase 1 implementation plan

1. Create the workspace, environment template, ignored local data directories, and scripts.
2. Add a database layer that is portable from SQLite to PostgreSQL through Drizzle.
3. Seed one Argon2id-hashed administrator from protected environment settings.
4. Implement login rate limiting, signed-in HTTP-only cookies, CSRF validation for authenticated mutations, origin checks, and Pino redaction.
5. Run type checks, production builds, and an API health/login verification locally.

## Delivery roadmap

The subsequent phases follow the requested order: Baileys linking/reconnect, group sync, group-only listener, URL extraction/deduplication, links UI, source-message forwarding, allowlist UI, persistent campaign worker, controls, Docker/Caddy, then a security review and production tests.

## Backups

Back up the SQLite database and non-secret configuration only. Do not place `whatsapp-auth/` in ordinary backups. If authentication state must be backed up later, it will be encrypted and documented separately.
