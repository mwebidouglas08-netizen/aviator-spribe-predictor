-- 006_harden_table_grants.sql
-- Forward-only grant hardening.
--
-- WHY
-- Supabase's default privileges grant ALL on new tables in `public` to both
-- `anon` and `authenticated`. After 001/004 created transactions,
-- simulation_rounds, simulation_commands, simulation_events, session_leases,
-- strategy_configurations and application_events, the live grant matrix was:
--
--     anon -> DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE
--
-- on every one of them. RLS still prevents cross-user reads, so this was not an
-- immediate data leak, but it is the wrong default: TRUNCATE is *not* filtered by
-- RLS at all, and any future policy mistake would be immediately exploitable by
-- an unauthenticated caller.
--
-- This migration replaces the blanket grant with the exact privilege set the
-- application actually uses. It deliberately does NOT grant authenticated UPDATE
-- on simulation_sessions or transactions: every accounting mutation goes through
-- a reviewed SECURITY DEFINER RPC, so the browser never needs write access and
-- the guard trigger added in 004 stays a second line of defence.
--
-- No schema or data change. Idempotent. simulation-only.

begin;

-- ---------------------------------------------------------------------------
-- 1. anon: no privileges whatsoever on simulation data.
-- ---------------------------------------------------------------------------
revoke all on public.simulation_sessions       from anon;
revoke all on public.simulation_rounds         from anon;
revoke all on public.transactions              from anon;
revoke all on public.simulation_commands       from anon;
revoke all on public.simulation_events         from anon;
revoke all on public.session_leases            from anon;
revoke all on public.worker_nodes              from anon;
revoke all on public.strategy_configurations   from anon;
revoke all on public.application_events        from anon;
revoke all on public.profiles                  from anon;
revoke all on public.simulation_session_stats  from anon;

-- ---------------------------------------------------------------------------
-- 2. authenticated: only what the application calls directly.
--    Every write that touches money is executed by a SECURITY DEFINER RPC and
--    therefore does not need a table-level privilege here.
-- ---------------------------------------------------------------------------
revoke all on public.simulation_sessions       from authenticated;
revoke all on public.simulation_rounds         from authenticated;
revoke all on public.transactions              from authenticated;
revoke all on public.simulation_commands       from authenticated;
revoke all on public.simulation_events         from authenticated;
revoke all on public.session_leases            from authenticated;
revoke all on public.worker_nodes              from authenticated;
revoke all on public.strategy_configurations   from authenticated;
revoke all on public.application_events        from authenticated;

-- Read-only history surfaces.
grant select on public.simulation_sessions      to authenticated;
grant select on public.simulation_rounds        to authenticated;
grant select on public.transactions             to authenticated;
grant select on public.simulation_events        to authenticated;
grant select on public.session_leases           to authenticated;
grant select on public.simulation_commands      to authenticated;
grant select on public.simulation_session_stats to authenticated;

-- Session creation is an INSERT by the authenticated user (RLS pins user_id).
grant insert on public.simulation_sessions      to authenticated;

-- Command enqueue is a direct INSERT; RLS requires ownership of the session.
grant insert on public.simulation_commands      to authenticated;

-- User-owned strategy/risk configuration is edited directly, scoped by RLS.
grant select, insert, update on public.strategy_configurations to authenticated;

-- User-visible event log: read + own-scoped append.
grant select, insert on public.application_events to authenticated;

-- profiles: read own; update is guarded by protect_profile_role() trigger.
grant select, update on public.profiles to authenticated;

-- Pre-existing tables owned by the earlier schema generation.
grant select, insert, update, delete on public.risk_settings to authenticated;
grant select, insert, update, delete on public.strategies    to authenticated;
grant select on public.audit_logs to authenticated;
grant insert on public.audit_logs to authenticated;

-- worker_nodes stays service-role only: users have no policy and no grant.

-- ---------------------------------------------------------------------------
-- 3. Sequences: nothing to grant (all keys are uuid via gen_random_uuid()).
--    Re-assert the safe default for any table added later is done by leaving
--    Supabase's default privileges alone but revoking the blanket anon grant
--    that already exists on the objects above.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- 4. Verify the guard trigger is still the last line of defence and note the
--    SECURITY DEFINER escape hatch explicitly.
--    Inside a SECURITY DEFINER function current_user is the *owner* (postgres),
--    which is why guard_session_accounting_columns() permits those calls while
--    still rejecting a direct PostgREST update from a browser session.
-- ---------------------------------------------------------------------------
comment on function public.guard_session_accounting_columns() is
  'Blocks direct client writes to accounting columns on simulation_sessions. '
  'SECURITY DEFINER RPCs run as the function owner and are intentionally allowed.';

commit;
