# Production Deployment

This document describes how the system is actually deployed, what has been
verified, and what remains outstanding. It is written to be honest about the
difference between *code that exists* and *a system that is running*.

**Simulation only.** This application never connects to Aviator, Spribe, OdiBet,
or any real-money service. It does not collect third-party credentials, cookies,
or session tokens. Every balance, stake, payout and profit figure is a simulated
credit.

---

## 1. Current status

| Area | State | Evidence |
| --- | --- | --- |
| Database schema | **Applied to Supabase** | 10 migrations, project `lxczixbtysnqklocrqjk` |
| Row Level Security | **Applied and verified** | isolation + privilege probes (see §5) |
| Auth (signup trigger, roles) | **Applied and verified** | probe: profile auto-created, role forced to `user` |
| API handlers (`api/**`) | **Implemented, unit-tested; not HTTP-tested** | sandbox cannot reach `*.supabase.co` over TLS |
| Frontend auth + dashboard wiring | **Implemented, browser-tested** | 46/46 browser tests pass |
| Worker code | **Implemented and unit-tested; NOT live** | no heartbeat has been observed in production |
| Vercel hosting | **Not configured for this repo** | see §6 — project identity unresolved |
| Worker hosting | **Not deployed** | requires a host account (Railway/Render/Fly/VM) |

**Nothing here is claimed to be live except the database.**

---

## 2. Architecture

Three components with three different trust levels:

```
Browser (public)            Vercel Functions (server)          Worker (server, secret)
-----------------           -------------------------          ----------------------
anon key only      ──────►  verifies JWT, then either ──────►  holds SERVICE ROLE key
                            * owner-scoped RPCs                 owns session leases
                            * enqueue_simulation_command        renews heartbeats
                                                                 settles rounds
                                                              ──────► Supabase Postgres
```

The split is deliberate:

* **Vercel functions never hold the service-role key.** A stateless request
  handler is the most exposed part of the system; giving it a key that bypasses
  RLS would undo the entire security model. Every mutation it can perform is
  either an owner-scoped RPC (identity from the verified JWT, ownership checked
  inside the function) or `enqueue_simulation_command`, which only queues
  intent and cannot move money.
* **The worker is the only service-role actor.** It is a long-lived process with
  no inbound HTTP surface, so it has no attack surface to expose the key through.
* **Vercel must stay stateless.** No timers, no in-memory simulation loop. A
  serverless function is frozen between requests; a simulation running inside one
  would silently stop.

---

## 3. Environment variables

Copy `.env.example` to `.env` locally. In hosting, set these in the dashboard —
never in git.

### Vercel (browser + API functions)

| Variable | Public? | Purpose |
| --- | --- | --- |
| `SUPABASE_URL` | yes | project URL |
| `SUPABASE_ANON_KEY` | yes | public key, RLS-protected |
| `APP_URL` | yes | canonical site URL (used for auth redirects) |

**Do not** add `SUPABASE_SERVICE_ROLE_KEY` to Vercel. The API layer is designed
to work without it. `npm run build` fails if a `NEXT_PUBLIC_`/`VITE_`/
`REACT_APP_` variable appears to hold a service-role secret.

### Worker host (Railway / Render / Fly / VM)

| Variable | Purpose |
| --- | --- |
| `SUPABASE_URL` | project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | **secret.** Bypasses RLS. Never sent to a browser. |
| `NODE_ENV=production` | required; the worker refuses to start without Supabase creds in production |
| `WORKER_NAME` | unique per running process; leases and fencing tokens are keyed on it |
| `WORKER_HEARTBEAT_MS` | heartbeat interval (default 5000) |
| `WORKER_LEASE_TTL_SECONDS` | lease validity in **seconds** (default 30). Must be several times the heartbeat interval. |
| `WORKER_POLL_MS` | command-claim poll interval |
| `WORKER_COMMAND_LIMIT` | max concurrent sessions per process |

A misconfigured worker fails loudly by design: with `NODE_ENV=production` and no
Supabase credentials it exits 1 rather than falling back to a local JSON file
(which has no cross-process locking and would silently corrupt state).

---

## 4. Deploying the database

Migrations live in `supabase/migrations/` and are applied **in order**. They are
forward-only: nothing drops, truncates, or recreates a table, so applying them
against a populated database is safe.

| # | Migration | Purpose |
| --- | --- | --- |
| 0001 | `initial_schema_tables` | core tables |
| 0002 | `atomic_operations` | balance-mutating RPCs |
| 0003 | `worker_coordination` | worker/lease/fencing machinery |
| 0004 | `remote_schema_reconciliation` | reconcile tree drift additively |
| 0005 | `worker_remote_column_sync` | column + grant sync |
| 0006 | `harden_table_grants` | revoke `anon`; least-privilege matrix |
| 0007 | `fix_place_bet_idempotency_order` | idempotency checked before state guards |
| 0008 | `widen_session_status_check` | accept `paused`/`needs_reconciliation` |
| 0009 | `fix_void_bet_idempotency_order` | same fix for void |
| 0010 | `revoke_legacy_self_service_accounting` | **security fix**, see below |

### Migration 0010 — what it fixes

Before 0010, `settle_simulated_bet` was executable by `authenticated` and
accepted a caller-supplied `p_multiplier`. A signed-in user could settle their
own bet as a WIN at any multiplier and mint balance. Verified against the live
database: stake `1` at `5000x` moved a balance from `1000.00` to `5999.00`.

0010 revokes `execute` on the legacy `place_simulated_bet`, `settle_simulated_bet`
and `save_simulation` from `public, anon, authenticated`, keeping them for
`service_role`. The only repo reference to those functions is
`src/store-supabase.js`, which is dead code (never imported), so nothing
functional was lost. Settlement now has exactly one path: the `worker_*` family,
which is `service_role`-only and gated on a live lease plus fencing token.

---

## 5. Verified security properties

All of the following were executed against the live database.

| Property | Result |
| --- | --- |
| Signup auto-creates exactly one profile and one risk settings row | pass |
| New user's role is forced to `user` | pass |
| A user cannot promote themselves to `admin` | blocked: *"profile role may only be changed by a trusted operator"* |
| A user cannot `UPDATE` their own balance | blocked: *permission denied for table simulation_sessions* |
| A user cannot insert a fake winning transaction | blocked: *permission denied for table transactions* |
| A user cannot register a worker node | blocked: *permission denied for table worker_nodes* |
| A user sees only their own sessions | 1 of 2 rows visible |
| A user cannot enqueue a command against another user's session | blocked: *Session not found* |
| Legacy accounting RPCs callable by a user | blocked after 0010 |
| `anon` on simulation tables | zero privileges |
| Worker RPCs callable by a user | all 24 `worker_*` functions denied |
| `settle` by a non-lease-holder | rejected *"Lease/fencing validation failed"* |
| Duplicate settlement | no re-credit |
| Interrupted round | marked `needs_reconciliation`, **no outcome written** |
| Reconciliation void | balance restored exactly, 1 adjustment row, idempotent retry |
| `initialize_user_simulation` twice | `created=true` then `false`; 1 session, 1 event |

Every `SECURITY DEFINER` function was reviewed for `search_path`, ownership and
privilege. All worker functions are owned by `postgres` with a pinned
`search_path` and no grant to `anon` or `authenticated`.

---

## 6. Hosting: unresolved blocker

Two Vercel projects exist and **neither is confirmed authoritative**:

* `bot` (`prj_2qgvcRisibGEXf8nOPoZRxzcwrj8`, alias `bot-phi-blond.vercel.app`) —
  this is the Supabase project's configured `site_url`, but it is a FastAPI +
  Next.js project, not this repository. It already has `SUPABASE_URL` and the
  anon key set, and four **empty** sensitive variables (`DATABASE_URL`,
  `APP_ENV`, `CORS_ORIGINS`, `SECRET_KEY`).
* `aviator-spribe-predict` (`prj_DTvVUnEcKmYefd8zLc2bC6Jk1Czx`) — a Node project
  matching this repo, but with no environment variables at all.

**Do not overwrite either project's environment.** Resolve which one should own
this deployment first. If this repo is deployed to `aviator-spribe-predict`, its
Supabase auth `site_url` must then be updated to match, or email confirmation
links will point at the wrong host.

Required Vercel settings are already committed in `vercel.json`:

* `"framework": null` — selects the "Other" preset so `api/**/*.js` deploys as
  individual functions and `public/` is served as static output. (Without this, a
  preset misidentified `public/app.js` as the entrypoint and produced 500s.)
* SPA fallback rewrite that excludes `/api`.
* Security headers.

---

## 7. Deploying the worker

The worker must run on a host that keeps a process alive.

**Railway** (`railway.toml` is committed):

1. Create a project, point it at this repository.
2. Add the worker variables from §3, marking the service-role key as a secret.
3. Deploy. `numReplicas = 1` is the safe default.

**Docker** (`Dockerfile.worker`, `docker-compose.yml`):

```bash
cp .env.example .env      # fill in SUPABASE_* and WORKER_*
docker compose up --build
```

### Verifying the worker is actually live

Source code existing is not deployment. A worker is live only when the database
shows a recent heartbeat — the hosting dashboard will happily show a green service
whose process is crashing on boot.

Use the committed checker, which reads authoritative state and fails closed:

```bash
SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... npm run worker:status
```

It prints a verdict plus each worker's heartbeat age:

```
Worker status: NOT LIVE
  checked:        2026-12-14T07:00:00.000Z
  stale after:    90s without a heartbeat
  worker rows:    0
  live workers:   0
  active leases:  0
```

Exit codes make it usable in scripts and CI: `0` live, `1` no live worker,
`2` cannot determine (missing configuration or the database is unreachable — it
will never report `0` in that case). `--json` emits the same report as JSON.

The equivalent SQL, if you prefer the dashboard:

```sql
select id, name, status, last_heartbeat_at
from public.worker_nodes
order by created_at desc
limit 5;

select session_id, worker_id, fencing_token, expires_at
from public.session_leases
where expires_at > now();
```

If `worker_nodes` has no row whose `last_heartbeat_at` is within ~90s, the worker
is **not** running.

### Remaining step to make the bot operational

Everything required is committed and tested; what is missing is a host and a
credential, both of which only the project owner can supply:

1. **A persistent host** — Railway (`railway.toml`), any Docker host
   (`Dockerfile.worker`), or a small VM. Not Vercel: the worker holds leases and
   timers, which serverless functions cannot do.
2. **`SUPABASE_SERVICE_ROLE_KEY`** as a secret on that host, plus `SUPABASE_URL`.
   This key is deliberately *not* stored in Vercel or in this repository, and it
   was not written into any file during this work.

Then deploy and gate on `npm run worker:status` exiting `0`. Until that happens
the worker is **implemented and tested but not deployed**, and the dashboard will
correctly keep showing the worker as unavailable rather than pretending a
simulation is running.

### Worker defects found and fixed (verified locally)

These were found by **running the worker** against a seeded session, not by
reading it. All three would have broken the worker in production.

| # | Defect | Effect | Fix |
|---|--------|--------|-----|
| 1 | `sleep()` used but never imported | `ReferenceError` on the first heartbeat/poll/round; the process died before registering. **This is why `worker_nodes` has always been empty — the worker could not start at all.** | Import `sleep` from `src/utils.js`. |
| 2 | Interrupted rounds settled as losses | Any still-open bet was booked as `LOSS` whenever the multiplier loop exited — including worker shutdown, stop, and lease loss. Reproduced: a round recorded as ending at `2.25x` had its `1.8x` bet settled as a loss. | Park the bet as `needs_reconciliation` with the interruption reason; never infer the outcome. |
| 3 | Invalid round phase | The new interrupted-round path used a phase Postgres rejects (`simulation_rounds_phase_check` allows only `BETTING/RUNNING/ENDED/STOPPED/ERROR`). Passing against the local JSON store, throwing in production. | Use `ERROR` plus `metadata.interrupted`, guarded by a test that asserts every emitted phase is schema-valid. |

Lease lapse was also fixed: the betting window can be `15000ms` at
`simulationSpeed 0.25` (a 60s wait) against a default 30s lease TTL, so the lease
could expire mid-round and let a second worker claim the session. Long waits are
now sliced at TTL/3 with a renewal between slices.

**Verified end to end in local coordination mode:** register → claim `START` →
acquire lease → place bet → play rounds → settle win/loss → release lease.
Interrupting mid-round parks the bet; a subsequent `RECONCILE` voids it and
restores the balance (990 → 1000).

These fixes are proven against the **local** coordination store. They have not
yet executed against production Postgres, because that requires a deployed
worker holding the service-role key (§3). The RPC names and argument names of
all 16 worker→database calls were diffed against the live schema and match
exactly.

### Restart behaviour

Restart is safe by design: the worker re-registers, and any leases it held expire
on TTL and are reclaimed through fencing-token validation rather than being
silently stolen. A stale worker that wakes up holding an expired token is
rejected with *"Lease/fencing validation failed"* and cannot overwrite state.

---

## 8. Testing

```bash
npm test                # node --test: 38 tests (30 pass, 8 live-suite skipped)
npm run test:browser    # Playwright: 46 tests
npm run build           # config + secret-leak checks
```

The live integration suite requires network access to Supabase and is opt-in:

```bash
RUN_SUPABASE_LIVE_TESTS=1 SUPABASE_URL=... SUPABASE_ANON_KEY=... \
SUPABASE_SERVICE_ROLE_KEY=... node --test test/supabase-live.integration.test.js
```

**It has not been executed.** The development sandbox cannot establish TLS to
`*.supabase.co` (`ECONNRESET`). Every assertion it makes was instead verified by
running the equivalent SQL directly against the database, but the suite's own
code path remains unproven until it runs somewhere with egress. This is a known
gap, not a passed test.

### Playwright timeout (investigated and fixed)

The suite previously timed out after 16 tests. Root cause: the stress test
"processes 100 simulated buttons" clicks through the watcher, which enforces a
**400 ms minimum cooldown** — a deliberate product safety floor. 100 buttons
therefore cannot settle in under 40 s, and the test's 60 s ceiling left too
little headroom on slower CI runners.

Fix: the test budget is now sized for the physics of the product
(150 s test, 120 s assertion), and the CI job timeout went from 20 to 30 minutes.
**No assertion was changed, weakened, or skipped** — only wall-clock allowances
and explanatory comments. Full local run: 46/46 passed in 1.9 min.

### A browser-suite failure mode that is not a regression

When running the suite against an externally supplied Chromium (as in a sandbox),
do **not** add `--single-process` to the launch args to work around missing system
libraries. It produces a run where ~30 of 60 tests fail in ~2 ms each with:

```
Error: browserContext.newPage: Target page, context or browser has been closed
```

That is the browser tearing itself down between tests, not the application
misbehaving. It is easy to mistake for a real regression because the failing tests
are spread across unrelated specs and pass individually.

Working launch args for such an environment:

```
executablePath: /tmp/chromium
args: [--no-sandbox, --disable-dev-shm-usage, --disable-gpu]
LD_LIBRARY_PATH=/tmp/al2023/lib
```

With those, the suite is **60/60 in 3.6 min**, reproducibly across consecutive
runs. `playwright.local.config.js` is gitignored; recreate it with these values.

---

## 9. Outstanding issues

1. **Live HTTP tests have never run.** No egress in the dev environment. Run the
   suite from a machine that can reach Supabase before trusting the API layer
   end-to-end.
2. **Worker is not deployed, and no heartbeat has been observed.** Code and
   leases are unit-tested; production liveness is unproven.
3. **Vercel project identity is unresolved.** Two candidate projects, neither
   confirmed as owning this repo. Do not overwrite either project's env.
4. **Auth `site_url` must match the deployed host.** Currently
   `https://bot-phi-blond.vercel.app`, which is the *other* project.
5. **Email confirmation is enabled** (`mailer_autoconfirm=false`), so a new
   signup must confirm by email before first sign-in.
6. **The worker's E2E path** (register → heartbeat → claim → ack → settle →
   restart recovery) has not been exercised against the real database *through
   the worker process itself*. The RPCs underneath it have been, individually.
