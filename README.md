# Aviator Paper Bot

A local paper-trading simulator for testing automated betting rules. **It does not connect to Spribe, Aviator, a casino, a player account, or any real-money betting service.** The simulated crash distribution is illustrative and is not Spribe's algorithm.

## Requirements

- Node.js 20 or newer
- npm (bundled with Node.js)

## Run

```bash
npm start
```

Open `http://127.0.0.1:3000`.

For development with automatic server restart:

```bash
npm run dev
```

Run the tests:

```bash
npm test          # unit and configuration tests
npm run test:browser   # Playwright: behaviour + responsive layout regression
```

The browser suite needs a Playwright browser once per machine:

```bash
npx playwright install --with-deps chromium
```

`browser-tests/responsive.spec.js` drives nine viewports (320×640 up to
1920×1080), asserts that no view can scroll the page horizontally or push an
element outside the viewport, and writes a screenshot per viewport and view to
`test-results/responsive-screenshots/`. Continuous integration runs the full
suite on every pull request — see `.github/workflows/ci.yml`.

## Included

- Simulated betting / running / ended round lifecycle
- Fixed and conservative stake strategies
- Configurable automatic cash-out threshold
- Session loss and profit limits
- Maximum consecutive-loss and bet-count limits
- Minimum balance reserve
- JSON transaction ledger in `data/ledger.json`
- Server-sent events dashboard
- Start, stop, reset and settings controls
- Automated tests for configuration and strategy behavior

## Important simulation details

- The starting balance is virtual.
- All amounts are displayed as USD labels for convenience; they are not currency transfers.
- A simulated bet is debited when accepted by the simulator.
- A winning simulated cash-out credits stake multiplied by the simulated cash-out multiplier.
- A loss leaves the stake debited.
- The crash multiplier is generated randomly for simulation and is not intended to model or predict actual Aviator results.
- The strategy does not learn or predict future rounds.

## Safety and deployment

This project intentionally has no real-account connector, credential collection, browser-cookie access, reverse-engineered production endpoint, or real-money transaction capability.

The server binds to `127.0.0.1` by default. Keep it local. Do not expose this development dashboard to the public internet without adding authentication, authorization, CSRF protection, rate limiting, TLS termination, operational monitoring and a security review.

A live integration would require an official, authorized provider API and must be implemented separately after reviewing its terms and technical documentation.

## Local claim-watcher test panel

The dashboard includes an isolated claim-watcher lab that reproduces the supplied DOM-observer pattern against simulated buttons. Enable **Automatic claim watcher**, then add claim or continue buttons. The watcher detects matching elements inside `#claimTestArea`, applies the configured 400–1000 ms cooldown (600 ms by default), and clicks them once. The panel reports detections, automatic clicks, pending elements, and event history.

For safety, the observer is scoped to the dashboard's local test area. It does not observe `document.documentElement`, run as a userscript, or interact with external websites or real Aviator controls. This feature only tests DOM mutation handling and simulated click events.
"# aviator-spribe-predictor" 

## Vercel deployment

`vercel.json` is maintained BOM-free and strict JSON: `npm run build` validates it
(as well as `package.json` and `package-lock.json`) before any deploy.

| Setting | Value |
|---|---|
| Install command | `npm ci` (default) |
| Build command | `npm run build` |
| Output directory | `public` |
| API functions | `api/**/*.js` (Node.js functions, `maxDuration` 10s) |

The `api/` directory is deployed as Vercel serverless functions and is matched
before the `/(.*)` → `/index.html` rewrite, so API requests are not swallowed by
the SPA fallback. `server.js` is **only** for local development (`npm start`); it is
not started on Vercel and nothing in the deployment depends on it running.

### Environment variables

Set these in the Vercel project (Production and Preview). None are committed to git.

| Variable | Required | Purpose |
|---|---|---|
| `SUPABASE_URL` | Production | Supabase project URL |
| `SUPABASE_ANON_KEY` | Production | Supabase anon key (public by design; returned by `/api/public-config`) |
| `SUPABASE_SERVICE_ROLE_KEY` | Admin scripts only | Server-side migrations; never sent to the browser |
| `ALLOWED_ORIGIN` | Optional | Origin allowed for credentialed CORS. Leave unset to echo the caller's origin |

Without `SUPABASE_URL` + `SUPABASE_ANON_KEY`, the API handlers run in `local` mode:
`/api/health`, `/api/me` and `/api/public-config` respond 200 but persistence and
authentication are inactive. `NODE_ENV`, `PORT` and `HOST` are managed by Vercel and
must not be set there.

The API layer expects the schema in `supabase/migrations/` (`simulation_sessions`,
`simulation_bets`, `transactions`, ...). Apply those migrations to the target Supabase
project before relying on production persistence.

### Serverless endpoint coverage

Only these routes are implemented as Vercel Functions under `api/`, and they work
without a database:

| Route | Function |
|---|---|
| `/api/health` | `api/health.js` |
| `/api/me` | `api/me.js` |
| `/api/public-config` | `api/public-config.js` |

The dashboard calls these additional routes, which currently exist **only** in the
local `server.js` process and therefore return 404 on Vercel:

`/api/state`, `/api/transactions`, `/api/export`, `/api/events`,
`/api/simulation/start`, `/api/simulation/stop`, `/api/simulation/pause`,
`/api/simulation/reset`, `/api/simulation/config`, `/api/simulation/reconcile`.

Because `/api/state` 404s, the deployed dashboard renders the Overview KPIs at
`$0.00` and the Health panel falls back to "Degraded", even though the site and the
three implemented endpoints are healthy. Full parity requires porting the simulation
routes to Vercel Functions backed by the Supabase store (`src/store-supabase.js`,
`src/session-service.js`); that is application work, not deployment configuration.
`npm start` continues to provide the complete API locally.
