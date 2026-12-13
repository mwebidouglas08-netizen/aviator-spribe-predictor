-- 005_worker_remote_column_sync.sql
-- Forward-only, additive follow-up to 003.
--
-- WHY
-- The target Supabase project also carries the pre-existing remote counter columns
-- on public.simulation_sessions: total_bets, total_wins, total_losses, net_result,
-- final_balance. Migration 003's worker RPCs maintain the 001-shaped columns
-- (session_bets / session_net / current_balance) but know nothing about these.
-- Left alone they would drift into a second, disagreeing copy of the same figures —
-- exactly the "duplicated statistics that become inconsistent" failure mode that
-- §3H forbids.
--
-- This migration keeps the two representations in lockstep by deriving the legacy
-- columns from the authoritative ones with a single trigger. It does not replace or
-- weaken any existing RPC; the source of truth remains the transactions ledger plus
-- simulation_sessions.current_balance.
--
-- No DROP / TRUNCATE / DROP COLUMN. Idempotent. simulation-only.

begin;

-- ---------------------------------------------------------------------------
-- 1. Keep remote legacy counters derived from the authoritative state.
--    Fires on every UPDATE of simulation_sessions, including those made by the
--    SECURITY DEFINER worker RPCs in 003 (triggers run as the table owner's row
--    trigger, not as the caller, so the guard trigger does not interfere).
-- ---------------------------------------------------------------------------
create or replace function public.sync_legacy_session_counters()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public
as $$
begin
  -- Only derive when the authoritative column actually moved, so unrelated
  -- updates (name, config, status) never rewrite accounting figures.
  if new.current_balance is not distinct from old.current_balance
     and new.session_net is not distinct from old.session_net
     and new.session_bets is not distinct from old.session_bets then
    return new;
  end if;

  -- total_bets mirrors session_bets; total_wins/total_losses are recomputed by
  -- the settlement RPC, so only clamp them to be internally consistent.
  new.total_bets := coalesce(new.session_bets, new.total_bets, 0);
  new.final_balance := new.current_balance;
  new.net_result := new.session_net;

  if new.total_wins is not null and new.total_bets is not null and new.total_wins > new.total_bets then
    new.total_wins := new.total_bets;
  end if;
  if new.total_losses is not null and new.total_bets is not null and new.total_losses > new.total_bets then
    new.total_losses := new.total_bets;
  end if;

  return new;
end;
$$;

drop trigger if exists sessions_sync_legacy_counters on public.simulation_sessions;
create trigger sessions_sync_legacy_counters
  before update on public.simulation_sessions
  for each row execute function public.sync_legacy_session_counters();

-- ---------------------------------------------------------------------------
-- 2. Tighten privilege on the two user-callable accounting RPCs.
--    They are SECURITY DEFINER (see 004 §9) and must never be reachable by anon.
--    Worker coordination functions in 003 already call _require_service_role()
--    at runtime; revoking anon here removes the noise before it reaches that check.
-- ---------------------------------------------------------------------------
revoke all on function public.place_simulated_bet(uuid, numeric, integer, numeric, text, jsonb) from public, anon;
revoke all on function public.settle_simulated_bet(uuid, integer, text, numeric, text, jsonb) from public, anon;
revoke all on function public.initialize_user_simulation(numeric) from public, anon;

grant execute on function public.place_simulated_bet(uuid, numeric, integer, numeric, text, jsonb) to authenticated;
grant execute on function public.settle_simulated_bet(uuid, integer, text, numeric, text, jsonb) to authenticated;
grant execute on function public.initialize_user_simulation(numeric) to authenticated;

-- Worker coordination entry points: service_role only.
do $$
declare
  fn text;
  fns text[] := array[
    'worker_register(text,text,text,integer,jsonb)',
    'worker_heartbeat(uuid,text,jsonb)',
    'worker_expire_stale_leases()',
    'claim_next_simulation_command(uuid)',
    'ack_simulation_command(uuid,uuid,text,jsonb,text)',
    'acquire_session_lease(uuid,uuid,integer)',
    'renew_session_lease(uuid,uuid,bigint,integer)',
    'release_session_lease(uuid,uuid,bigint,text)',
    'worker_apply_session_patch(uuid,uuid,bigint,jsonb,text)',
    'worker_upsert_round(uuid,uuid,bigint,integer,text,numeric,timestamptz,timestamptz,jsonb)',
    'worker_record_event(uuid,uuid,bigint,text,text,text,jsonb,integer,uuid)',
    'worker_place_simulated_bet(uuid,uuid,bigint,numeric,integer,numeric,text,jsonb)',
    'worker_settle_simulated_bet(uuid,uuid,bigint,integer,text,numeric,text,jsonb)',
    'worker_mark_bet_reconciliation_required(uuid,uuid,bigint,text)',
    'worker_void_unresolved_bet(uuid,uuid,bigint,text,text)',
    'worker_reset_session(uuid,uuid,bigint,jsonb,text)',
    'worker_claimable_sessions(uuid,integer)'
  ];
begin
  foreach fn in array fns loop
    begin
      execute format('revoke all on function public.%s from public, anon, authenticated', fn);
      execute format('grant execute on function public.%s to service_role', fn);
    exception when undefined_function then
      raise notice 'skipping missing function %', fn;
    end;
  end loop;
end $$;

-- enqueue_simulation_command is the ONE worker-family function users call directly.
revoke all on function public.enqueue_simulation_command(uuid,text,text,jsonb) from public, anon;
grant execute on function public.enqueue_simulation_command(uuid,text,text,jsonb) to authenticated;

commit;
