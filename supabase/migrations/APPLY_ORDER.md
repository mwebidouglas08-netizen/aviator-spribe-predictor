# Migration apply order

Target project: **BOT** — ref `lxczixbtysnqklocrqjk` (eu-west-1, ACTIVE_HEALTHY).

## Why this is not a straight 001 → 002 → 003 apply

The target project was originally provisioned from a **different generation of this
application** (an earlier Odibet monitoring build). It already contains 14 tables and
19 RLS policies, and it was missing the tables that this repository's worker needs.

Applying 001 verbatim would have been actively dangerous, not merely incomplete:

* 001 declares `create table if not exists public.simulation_sessions` with the columns
  `current_balance`, `session_net`, `session_bets`, `consecutive_losses`, `active_bet`,
  `config`. The remote table already exists with a **different** shape
  (`final_balance`, `total_bets`, `net_result`, …). `if not exists` means PostgreSQL
  would skip creation and silently keep the incompatible shape. Nothing would fail until
  the worker RPCs in 003 hit a missing column at runtime.
* The same is true of `profiles` (remote has `username`/`role`; 001 expects `email` only)
  and of the `simulation_bets` vs `transactions` split.

So the local files 001–003 describe the *application contract*, and the remote database
holds *older reality*. Both are preserved; the gap is closed by an additive migration.

## Order

| Step | File | Status on `lxczixbtysnqklocrqjk` |
|---|---|---|
| 1 | `001_initial_schema.sql`, **tables block only** (`create table` … through the indexes, excluding the `set_updated_at` function, the trigger block, and the `alter table … enable row level security` / policy block) | applied as `0001_initial_schema_tables` |
| 2 | `002_atomic_operations.sql` | applied as `0002_atomic_operations` |
| 3 | `003_worker_coordination.sql` | applied as `0003_worker_coordination` |
| 4 | `004_remote_schema_reconciliation.sql` | applied as `0004_remote_schema_reconciliation` |
| 5 | `005_worker_remote_column_sync.sql` | applied as `0005_worker_remote_column_sync` |
| 6 | `006`–`0010` | applied (see files) |
| 7 | `0011_in_database_simulation_engine.sql` | applied as `0011_in_database_simulation_engine`, plus four forward-only hotfixes recorded in the same file: `service_role_gate_cron_context`, `fix_engine_process_commands_jsonb`, `fix_worker_record_event_null_user`, `engine_tick_resume_inflight_round` |

## The in-database engine (0011)

`pg_cron` is installed and runs the simulation loop inside Postgres:

| Job | Schedule | What it does |
|---|---|---|
| `simulation_engine_process_commands` | `5 seconds` | `simulation_engine_process_commands(10)` |
| `simulation_engine_tick` | `5 seconds` | `simulation_engine_tick(10)` |

The engine registers itself as worker node `sql-simulation-engine` on host
`supabase-pg-cron`, so the existing worker-status endpoint and dashboard report it
as a live worker. It reuses the `worker_*` RPCs for leases, fencing, bets,
settlements and events — it does not reimplement them — so `worker.js` remains a
valid replacement driver.

### Bugs found while making it run

These were pre-existing production defects, not engine regressions. They are
recorded here because they are the reason the simulation had never executed a
single round before this phase.

1. **`worker_record_event` wrote a NULL user.** It did
   `select user_id into v_session from public.simulation_sessions …`, where
   `v_session` is a `%ROWTYPE`. In PL/pgSQL a single-column `SELECT … INTO` a
   composite variable assigns to the **first field**, so the session's `user_id`
   landed in `v_session.id` and `v_session.user_id` stayed NULL. The following
   insert then failed with `null value in column "user_id" of relation
   "simulation_events"`, so *no* driver (including `worker.js`) could ever record
   an event. Fixed by selecting into a plain `uuid`.
2. **The service-role gate blocked the scheduler.** `_is_service_role()` only
   checked `auth.role()`, and a pg_cron job carries no JWT (`auth.role() IS
   NULL`). Every `worker_*` RPC refused the engine. The gate now also accepts
   `session_user = 'postgres'`. This is not a client escalation path: browser
   roles connect through `authenticator`, so they can never have
   `session_user = 'postgres'`, and `current_user` is deliberately *not* used
   because it is `postgres` inside every `SECURITY DEFINER` function.
3. **The engine reopened a round on every tick.** `worker_upsert_round` advances
   `next_round_number` as soon as a round exists, so keying the round off that
   column created a brand-new round every 5 seconds. The tick now resumes the
   highest round still in `BETTING`/`RUNNING`.
4. **`simulation_rounds.crash_multiplier` is `NOT NULL` with no default.** A raw
   insert fails; rounds are created through `worker_upsert_round`, which supplies
   `coalesce(p_crash_multiplier, 1)`.

### Verified live

Against `lxczixbtysnqklocrqjk` on 2026-12-14, with no manual intervention:

* both cron jobs: 15/15 runs `succeeded`, zero failures
* rounds 1–6 opened, ran and ended autonomously
* 6 `BET_PLACED` + 6 `BET_SETTLED` transactions, balance `1000.00 → 976.00`
  (`1000 − 60 staked + 36 returned`), `session_net = -24.00`
* worker heartbeat age 3s, status `healthy`
* `START` and `STOP` commands both `completed` with no `error_message`
* no rounds were opened after `STOP`

### Why 001 is applied in part

Three blocks of 001 must **not** run against this project, because equivalents already
exist and re-running them would either fail or regress security:

1. `create or replace function public.set_updated_at()` — the remote project has its own
   `set_updated_at()` already referenced by existing triggers. Redefining it is
   unnecessary risk for zero benefit.
2. `create trigger … set_updated_at` for `profiles`/`simulation_sessions` — the remote
   project already has `updated_at` triggers installed by migration
   `updated_at_triggers_20261211065200`.
3. The RLS block — remote already carries `profiles_select_self`, `profiles_update_self`,
   `simulation_sessions_owner_read`, `simulation_sessions_owner_insert`,
   `simulation_bets_owner_read`, `simulation_bets_owner_insert`, `risk_settings_owner_all`,
   `strategies_owner_all`. Re-running 001's block would also abort partway: it enables RLS
   on the pre-existing `profiles` and then tries `create policy profiles_select_own`, and
   any failure there rolls back the whole statement group. 004 adds the *missing* policies
   individually, each guarded by an `if not exists` check.

The table definitions are still applied from 001 because those are genuinely absent
(`transactions`, `simulation_rounds`, `strategy_configurations`, `application_events`),
and 004 covers every column that the pre-existing tables were missing.

## Invariants honoured

* **No `DROP TABLE`, `TRUNCATE`, or `DROP COLUMN`** in any new migration.
* Pre-existing rows are preserved and backfilled, never rewritten destructively.
* Every migration is idempotent and safe to re-run.
* `odibet_*` tables are **not** touched, read, or integrated. They belong to a different
  product and the task scope forbids integrating with third-party betting platforms.
