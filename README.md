# ChannelDesk — API

Node.js 18+ / Express / PostgreSQL backend for ChannelDesk. It holds every
secret, talks to the YouTube, Instagram and Facebook APIs, and serves `/api/*`
to the frontend on another origin (CORS).

## Run

```bash
npm install
cp .env.example .env      # fill in
npm start                 # http://localhost:3000
```

Tables live in Catalyst Data Store (users, channels, uploads, metrics_daily) — created in the project, no connection string.

## Environment (set in the Catalyst AppSail console)

| Variable | What it is |
|---|---|
| `APP_URL` | this API's public URL — used to build OAuth redirect URIs |
| `FRONTEND_URL` | the frontend origin — where OAuth sends the browser back |
| `ALLOWED_ORIGINS` | unused — CORS is handled by the Catalyst gateway (Authorized Domains, CORS on, for the Slate origin) |
| `COOKIE_SAMESITE` / `COOKIE_SECURE` | `None` / `true` for a cross-site cookie |
| `SESSION_SECRET` | signs the session cookie (`openssl rand -hex 32`) |
| `TOKEN_ENC_KEY` | 32-byte key, AES-256-GCM for stored OAuth tokens |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google OAuth client (sign-in + YouTube) |
| `META_APP_ID` / `META_APP_SECRET` | Meta app (Facebook Page connect) |
| `INSTAGRAM_APP_ID` / `INSTAGRAM_APP_SECRET` | Instagram app (Business Login) |
| `CRON_SECRET` | `x-cron-secret` header for `POST /api/sync` |
| `SYNC_ON_BOOT` | `true` → in-process sync every 6 hours |

## Redirect URIs (all on this API's domain)

- `{APP_URL}/auth/google/callback`
- `{APP_URL}/auth/connect/google/callback`
- `{APP_URL}/auth/connect/facebook/callback`
- `{APP_URL}/auth/connect/instagram/callback`

## Routes

| Route | Does |
|---|---|
| `GET /auth/google` → callback | sign in (session cookie) |
| `GET /auth/logout` | clear session |
| `GET /auth/connect/google` → callback | YouTube (youtube.readonly, yt-analytics.readonly, yt-analytics-monetary.readonly) |
| `GET /auth/connect/facebook` → callback | Facebook Pages (pages_show_list, pages_read_engagement, read_insights) |
| `GET /auth/connect/instagram` → callback | Instagram (instagram_business_basic, instagram_business_manage_insights) |
| `GET /api/overview` | KPIs, weekly, upcoming, recent |
| `GET/POST /api/uploads`, `PATCH/DELETE /api/uploads/:id` | upload log |
| `GET /api/channels`, `GET /api/channels/:id`, `DELETE /api/channels/:id`, `POST /api/channels/:id/sync` | channels |
| `GET /api/calendar?month=YYYY-MM` | month grid + next 7 days |
| `GET /api/analytics` | KPIs, weekly, uploads by channel, top videos |
| `POST /api/sync` | nightly sync (`x-cron-secret`) |

## Sync

`npm run sync` (or `POST /api/sync`) pulls each connected channel:
YouTube Data API v3 + Analytics API v2 (views, watch time, revenue),
Instagram (media + insights), Facebook Page (posts + Page Insights).

## Tests

```bash
npm test                                  # in-memory Postgres smoke test
CD_PUBLIC=../channeldesk-web npm run test:split   # two-origin CORS check
CD_PUBLIC=../channeldesk-web npm run test:reload  # build-id reload check
```

The browser tests need the frontend folder — point `CD_PUBLIC` at a checkout of
`channeldesk-web` (defaults to `../public`, which only exists in the one-repo setup).
