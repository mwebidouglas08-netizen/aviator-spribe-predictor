-- 0010_revoke_legacy_self_service_accounting.sql
--
-- SECURITY FIX — privilege escalation via legacy user-callable accounting RPCs.
--
-- Problem
-- -------
-- Migration 0005 granted `execute` on the legacy, SECURITY DEFINER functions
--   place_simulated_bet(uuid,numeric,integer,numeric,text,jsonb)
--   settle_simulated_bet(uuid,integer,text,numeric,text,jsonb)
-- to the `authenticated` role. Those functions trust their own arguments:
-- `settle_simulated_bet` accepts a caller-supplied `p_outcome` and `p_multiplier`
-- and credits `amount * multiplier` to the session balance.
--
-- That means a signed-in user could settle their own bet as a WIN at any
-- multiplier they liked and mint simulated credits. Verified against the live
-- database before this migration: stake 1 at 5000x took a balance from
-- 1000.00 to 5999.00 in a single call. `save_simulation(jsonb)` has the same
-- shape of problem — it writes accounting columns from an opaque client blob.
--
-- These are exactly the "users cannot manipulate their own balance" and "no
-- client-supplied settlement authority" requirements.
--
-- What was NOT vulnerable
-- -----------------------
-- The legitimate paths were already correct and are untouched by this migration:
--   * worker_place_simulated_bet / worker_settle_simulated_bet / worker_* —
--     service_role only, and gated on a live lease + fencing token (007/009).
--   * enqueue_simulation_command — derives identity from auth.uid(), validates
--     that the session belongs to the caller, and only queues intent; it cannot
--     move money. This is the only mutation path the browser has.
--   * initialize_user_simulation — one-time, idempotent, records an event.
--
-- Why revoke instead of rewriting the functions
-- ---------------------------------------------
-- The correct settlement path is the worker RPC family, which already enforces
-- lease ownership and fencing. Re-implementing a second, user-callable
-- settlement path would duplicate that logic and reintroduce the same risk of
-- the two diverging. The application does not call these functions anywhere:
-- the only reference is src/store-supabase.js, which is dead code (never
-- imported). Leaving them executable for `authenticated` has no upside.
--
-- The function bodies are intentionally left in place rather than dropped, so
-- this migration stays additive and forward-only. They remain callable by
-- service_role for historical/administrative use.
--
-- Rollback: `grant execute on function ... to authenticated;` restores the
-- previous (vulnerable) privileges. Do not do that.

begin;

-- Revoke from every role that could be reached by a browser session.
revoke all on function public.place_simulated_bet(uuid, numeric, integer, numeric, text, jsonb)
  from public, anon, authenticated;
revoke all on function public.settle_simulated_bet(uuid, integer, text, numeric, text, jsonb)
  from public, anon, authenticated;
revoke all on function public.save_simulation(jsonb)
  from public, anon, authenticated;

-- The worker/service role keeps access for admin and historical replay.
grant execute on function public.place_simulated_bet(uuid, numeric, integer, numeric, text, jsonb)
  to service_role;
grant execute on function public.settle_simulated_bet(uuid, integer, text, numeric, text, jsonb)
  to service_role;
grant execute on function public.save_simulation(jsonb)
  to service_role;

comment on function public.place_simulated_bet(uuid, numeric, integer, numeric, text, jsonb) is
  'LEGACY. service_role only as of migration 0010. Browser clients must use enqueue_simulation_command; the worker settles via worker_place_simulated_bet.';
comment on function public.settle_simulated_bet(uuid, integer, text, numeric, text, jsonb) is
  'LEGACY. service_role only as of migration 0010. Accepted a caller-supplied multiplier, which allowed users to mint balance when authenticated.';
comment on function public.save_simulation(jsonb) is
  'LEGACY. service_role only as of migration 0010. Wrote accounting columns from an opaque client-supplied blob.';

commit;
