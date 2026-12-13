-- 008_widen_session_status_check.sql
-- Forward-only fix for an incompatible CHECK constraint inherited from the
-- pre-existing remote schema.
--
-- DEFECT
-- The target project's simulation_sessions table was created by an earlier
-- generation of this application with:
--
--   check (status in ('pending','running','completed','failed','stopped'))
--
-- The worker coordination state machine in migration 003 additionally uses
-- 'paused' and 'halted':
--
--   worker_expire_stale_leases()          -> status = 'paused'
--   worker_mark_bet_reconciliation_required() -> status = 'paused'
--   worker_settle_simulated_bet()         -> status = 'halted'  (risk halt)
--   worker_reset_session()                -> status = 'stopped'
--
-- Because 001 uses `create table if not exists`, its own (wider) definition was
-- never applied. Any attempt to park a session for recovery therefore raised
-- 23514 check_violation instead of recording the state transition — meaning an
-- expired lease could never actually be recovered, and an interrupted bet could
-- never be marked reconciliation-required. Crash recovery was broken at the
-- schema level, not just in application logic.
--
-- FIX
-- Replace the constraint with the union of both generations' vocabularies. This
-- is a widening only: every value previously permitted is still permitted, so no
-- existing row can become invalid.
--
-- No data change. Idempotent. simulation-only.

begin;

alter table public.simulation_sessions
  drop constraint if exists simulation_sessions_status_check;

alter table public.simulation_sessions
  add constraint simulation_sessions_status_check
  check (status in (
    'pending',    -- legacy: session provisioned, not yet started
    'idle',       -- 001
    'running',
    'paused',     -- 003: interrupted / awaiting reconciliation
    'halted',     -- 003: risk limit tripped
    'completed',  -- legacy
    'failed',     -- legacy
    'stopped',
    'error'       -- 001
  ));

comment on constraint simulation_sessions_status_check on public.simulation_sessions is
  'Union of the legacy and worker-coordination state vocabularies. paused/halted are required by lease-expiry recovery and risk halting.';

commit;
