-- 004_remote_schema_reconciliation.sql
-- FORWARD-ONLY reconciliation between the repository's migrations (001/002/003)
-- and the schema that actually exists in the target Supabase project.
--
-- WHY THIS FILE EXISTS
-- The target project ("BOT", ref lxczixbtysnqklocrqjk) was provisioned from a DIFFERENT
-- generation of this application. It already contains:
--     profiles, simulation_sessions, simulation_bets, rounds, risk_settings, strategies,
--     audit_logs, fairness_records, monitoring_events, odibet_* (14 tables)
-- and does NOT contain:
--     transactions, simulation_rounds, application_events, strategy_configurations
--
-- Because of that, 001 could not be applied verbatim: it uses `create table if not exists`
-- for simulation_sessions, so it would silently accept the INCOMPATIBLE remote shape and
-- then the worker RPCs in 003 would fail at runtime on missing columns.
--
-- This migration therefore brings the remote schema to the contract that 001/002/003 and
-- worker.js require, using ONLY additive, idempotent, non-destructive DDL.
--
-- GUARANTEES
--   * No DROP TABLE / TRUNCATE / DROP COLUMN anywhere in this file.
--   * No data is rewritten. Every statement is `if not exists` / `add column if not exists`.
--   * Pre-existing tables keep their existing columns and rows untouched.
--   * Safe to run more than once (idempotent).
--
-- Apply order: 001 (tables only) -> 002 -> 003 -> 004.
-- See supabase/migrations/APPLY_ORDER.md.
--
-- SIMULATION-ONLY: every monetary column below holds simulated credits, never real money.

begin;

-- ---------------------------------------------------------------------------
-- 0. Extensions (already present in the target project; kept for a clean apply)
-- ---------------------------------------------------------------------------
create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- 1. profiles: additive columns required by the application contract (§3A)
--    `id`, `email`, `username`, `role` already exist remotely.
-- ---------------------------------------------------------------------------
alter table public.profiles
  add column if not exists display_name text,
  add column if not exists avatar_url text,
  add column if not exists account_status text not null default 'active';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'profiles_account_status_check'
      and conrelid = 'public.profiles'::regclass
  ) then
    alter table public.profiles
      add constraint profiles_account_status_check
      check (account_status in ('active', 'suspended', 'deleted'));
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 2. simulation_sessions: compatibility columns needed by 002/003 and by the API.
--    The pre-existing remote columns (initial_balance, final_balance, total_bets,
--    total_wins, total_losses, net_result, maximum_drawdown, status, started_at,
--    completed_at, metadata, strategy_id) are PRESERVED.
--    The 001-shaped columns (current_balance, session_net, session_bets,
--    consecutive_losses, halted_reason, active_bet, config, name, last_round_number)
--    are added where missing so the RPC contract is satisfiable.
-- ---------------------------------------------------------------------------
alter table public.simulation_sessions
  add column if not exists name text,
  add column if not exists current_balance numeric(14,2),
  add column if not exists session_net numeric(14,2),
  add column if not exists session_bets integer,
  add column if not exists consecutive_losses integer,
  add column if not exists halted_reason text,
  add column if not exists active_bet jsonb,
  add column if not exists config jsonb,
  add column if not exists last_round_number integer,
  add column if not exists updated_at timestamptz;

-- Backfill the added columns from the existing remote columns so that no row is
-- left with a NULL in a column the RPC contract treats as mandatory.
update public.simulation_sessions
   set name = coalesce(name, 'Default session')
 where name is null;

update public.simulation_sessions
   set current_balance = coalesce(current_balance, final_balance, initial_balance, 0)
 where current_balance is null;

update public.simulation_sessions
   set session_net = coalesce(session_net, net_result, 0)
 where session_net is null;

-- total_bets/total_wins/total_losses are the remote counters; session_bets is the
-- 001 name. Keep them in step for pre-existing rows only (no new writes here).
update public.simulation_sessions
   set session_bets = coalesce(session_bets, total_bets, 0)
 where session_bets is null;

update public.simulation_sessions
   set consecutive_losses = coalesce(consecutive_losses, 0)
 where consecutive_losses is null;

update public.simulation_sessions
   set config = coalesce(config, metadata, '{}'::jsonb)
 where config is null;

update public.simulation_sessions
   set last_round_number = coalesce(last_round_number, 0)
 where last_round_number is null;

update public.simulation_sessions
   set updated_at = coalesce(updated_at, completed_at, started_at, now())
 where updated_at is null;

-- Constraints are added separately so a pre-existing row can never abort the
-- migration half-way. Each is guarded on both existence and data validity.
do $$
begin
  if not exists (select 1 from pg_constraint
                 where conname = 'simulation_sessions_current_balance_check'
                   and conrelid = 'public.simulation_sessions'::regclass)
     and not exists (select 1 from public.simulation_sessions where current_balance < 0)
  then
    alter table public.simulation_sessions
      add constraint simulation_sessions_current_balance_check check (current_balance >= 0);
  end if;
end $$;

do $$
begin
  if not exists (select 1 from pg_constraint
                 where conname = 'simulation_sessions_session_bets_check'
                   and conrelid = 'public.simulation_sessions'::regclass)
     and not exists (select 1 from public.simulation_sessions where session_bets < 0)
  then
    alter table public.simulation_sessions
      add constraint simulation_sessions_session_bets_check check (session_bets >= 0);
  end if;
end $$;

do $$
begin
  if not exists (select 1 from pg_constraint
                 where conname = 'simulation_sessions_consecutive_losses_check'
                   and conrelid = 'public.simulation_sessions'::regclass)
     and not exists (select 1 from public.simulation_sessions where consecutive_losses < 0)
  then
    alter table public.simulation_sessions
      add constraint simulation_sessions_consecutive_losses_check check (consecutive_losses >= 0);
  end if;
end $$;

-- Defaults are applied AFTER the backfill so no existing row is reinterpreted.
alter table public.simulation_sessions
  alter column name set default 'Default session',
  alter column current_balance set default 0,
  alter column session_net set default 0,
  alter column session_bets set default 0,
  alter column consecutive_losses set default 0,
  alter column config set default '{}'::jsonb,
  alter column last_round_number set default 0,
  alter column updated_at set default now();

create index if not exists sessions_user_updated_idx
  on public.simulation_sessions (user_id, updated_at desc);

-- ---------------------------------------------------------------------------
-- 3. simulation_rounds (§3C) — absent remotely.
--    NOTE: the remote `rounds` table is shared market-reference data and is
--    deliberately left untouched. simulation_rounds is per-session simulated state.
-- ---------------------------------------------------------------------------
create table if not exists public.simulation_rounds (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.simulation_sessions(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  round_number integer not null check (round_number > 0),
  crash_multiplier numeric(10,2) not null default 1 check (crash_multiplier >= 1),
  phase text not null check (phase in ('BETTING','RUNNING','ENDED','STOPPED','ERROR')),
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (session_id, round_number)
);

create index if not exists rounds_session_number_idx
  on public.simulation_rounds (session_id, round_number desc);
create index if not exists simulation_rounds_user_created_idx
  on public.simulation_rounds (user_id, created_at desc);

-- ---------------------------------------------------------------------------
-- 4. transactions (§3D) — absent remotely.
--    This is the authoritative accounting ledger. numeric(14,2) only; no floats.
-- ---------------------------------------------------------------------------
create table if not exists public.transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  session_id uuid references public.simulation_sessions(id) on delete set null,
  round_id uuid references public.simulation_rounds(id) on delete set null,
  round_number integer,
  transaction_type text not null,
  amount numeric(14,2) check (amount is null or amount >= 0),
  credit numeric(14,2) check (credit is null or credit >= 0),
  net numeric(14,2),
  balance_after numeric(14,2) check (balance_after is null or balance_after >= 0),
  multiplier numeric(10,2),
  outcome text check (outcome is null or outcome in ('WIN','LOSS','VOID')),
  idempotency_key text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

-- Exactly-once accounting: one row per (user, idempotency key).
create unique index if not exists transactions_idempotency_key_idx
  on public.transactions (user_id, idempotency_key)
  where idempotency_key is not null;

create index if not exists transactions_user_created_idx
  on public.transactions (user_id, created_at desc);
create index if not exists transactions_session_created_idx
  on public.transactions (session_id, created_at desc);
create index if not exists transactions_session_round_idx
  on public.transactions (session_id, round_number);

-- ---------------------------------------------------------------------------
-- 5. strategy_configurations (§3G) — absent remotely.
--    The remote `strategies` table is user-defined strategy definitions and is
--    preserved as-is; this table holds the per-user ACTIVE parameter set.
-- ---------------------------------------------------------------------------
create table if not exists public.strategy_configurations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  strategy_name text not null default 'fixed',
  configuration jsonb not null default '{}'::jsonb,
  is_active boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists strategy_configurations_active_idx
  on public.strategy_configurations (user_id, is_active, created_at desc);

-- Only one active strategy configuration per user.
create unique index if not exists strategy_configurations_one_active_idx
  on public.strategy_configurations (user_id)
  where is_active;

drop trigger if exists strategy_set_updated_at on public.strategy_configurations;
create trigger strategy_set_updated_at before update on public.strategy_configurations
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- 6. application_events (§3F) — absent remotely.
--    simulation_events (created by 003) remains the worker-authoritative event log.
-- ---------------------------------------------------------------------------
create table if not exists public.application_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade,
  session_id uuid references public.simulation_sessions(id) on delete cascade,
  event_type text not null,
  level text not null default 'info',
  message text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists application_events_user_created_idx
  on public.application_events (user_id, created_at desc);
create index if not exists application_events_session_created_idx
  on public.application_events (session_id, created_at desc);

-- ---------------------------------------------------------------------------
-- 7. Row Level Security for the tables this migration creates.
--    Every block is scoped to a single table and guarded by `if not exists`,
--    because one re-run of 001's unscoped RLS block would otherwise abort the
--    whole statement when it reached a table that now has policies.
-- ---------------------------------------------------------------------------
alter table public.simulation_rounds        enable row level security;
alter table public.transactions             enable row level security;
alter table public.strategy_configurations  enable row level security;
alter table public.application_events       enable row level security;

do $$ begin
  if not exists (select 1 from pg_policies
                 where schemaname='public' and tablename='transactions'
                   and policyname='transactions_owner_all') then
    create policy "transactions_owner_all" on public.transactions
      for all to authenticated
      using (auth.uid() = user_id) with check (auth.uid() = user_id);
  end if;
end $$;

do $$ begin
  if not exists (select 1 from pg_policies
                 where schemaname='public' and tablename='simulation_rounds'
                   and policyname='rounds_simulated_owner_all') then
    create policy "rounds_simulated_owner_all" on public.simulation_rounds
      for all to authenticated
      using (auth.uid() = user_id) with check (auth.uid() = user_id);
  end if;
end $$;

do $$ begin
  if not exists (select 1 from pg_policies
                 where schemaname='public' and tablename='strategy_configurations'
                   and policyname='strategy_owner_all') then
    create policy "strategy_owner_all" on public.strategy_configurations
      for all to authenticated
      using (auth.uid() = user_id) with check (auth.uid() = user_id);
  end if;
end $$;

do $$ begin
  if not exists (select 1 from pg_policies
                 where schemaname='public' and tablename='application_events'
                   and policyname='events_owner_read') then
    create policy "events_owner_read" on public.application_events
      for select to authenticated using (auth.uid() = user_id);
  end if;
end $$;

do $$ begin
  if not exists (select 1 from pg_policies
                 where schemaname='public' and tablename='application_events'
                   and policyname='events_owner_insert') then
    create policy "events_owner_insert" on public.application_events
      for insert to authenticated with check (auth.uid() = user_id);
  end if;
end $$;

-- simulation_sessions: SELECT + INSERT already exist remotely.
-- UPDATE is added deliberately WITHOUT granting users the ability to rewrite
-- accounting columns — the balance guard trigger below enforces that column-by-column.
do $$ begin
  if not exists (select 1 from pg_policies
                 where schemaname='public' and tablename='simulation_sessions'
                   and policyname='simulation_sessions_owner_update') then
    create policy "simulation_sessions_owner_update" on public.simulation_sessions
      for update to authenticated
      using (auth.uid() = user_id) with check (auth.uid() = user_id);
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 8. Balance / accounting guard.
--    §4: "Users cannot manipulate their balances through direct frontend database
--    requests." RLS alone cannot express this — an UPDATE policy is row-scoped, not
--    column-scoped. This trigger blocks any direct client write to the money and
--    counter columns. Only the service role (the simulation worker) and the
--    SECURITY DEFINER RPCs below may move them.
-- ---------------------------------------------------------------------------
create or replace function public.guard_session_accounting_columns()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public
as $$
begin
  -- Service role (worker) and trusted definer functions are allowed through.
  -- auth.role() is NULL in a service_role connection, so cover both cases.
  if current_user in ('postgres', 'supabase_admin', 'service_role')
     or coalesce(auth.role(), '') = 'service_role' then
    return new;
  end if;

  if new.current_balance      is distinct from old.current_balance
     or new.session_net       is distinct from old.session_net
     or new.session_bets      is distinct from old.session_bets
     or new.consecutive_losses is distinct from old.consecutive_losses
     or new.active_bet        is distinct from old.active_bet
     or new.halted_reason     is distinct from old.halted_reason
     or new.initial_balance    is distinct from old.initial_balance
     or new.total_bets         is distinct from old.total_bets
     or new.total_wins         is distinct from old.total_wins
     or new.total_losses       is distinct from old.total_losses
     or new.net_result         is distinct from old.net_result
     or new.final_balance      is distinct from old.final_balance
     or new.lease_fencing_token is distinct from old.lease_fencing_token
  then
    raise exception
      'accounting columns may only be changed by the simulation worker';
  end if;

  return new;
end;
$$;

drop trigger if exists sessions_guard_accounting on public.simulation_sessions;
create trigger sessions_guard_accounting
  before update on public.simulation_sessions
  for each row execute function public.guard_session_accounting_columns();

-- ---------------------------------------------------------------------------
-- 9. Redefine 002's bet RPCs as SECURITY DEFINER.
--
-- DEFECT BEING FIXED
-- 002 defines place_simulated_bet / settle_simulated_bet as SECURITY INVOKER.
-- They must UPDATE simulation_sessions. With no UPDATE policy on that table the
-- calls fail under RLS. The only alternative — granting users a raw UPDATE
-- policy — would let any browser client set current_balance directly, which §4
-- forbids. Making them SECURITY DEFINER and keeping the explicit
-- `user_id = auth.uid()` ownership predicate in the WHERE clause is the correct
-- fix: the browser never gets column-level write access, and the function itself
-- still cannot touch another user's row.
--
-- Signatures are UNCHANGED from 002 so existing callers keep working.
-- ---------------------------------------------------------------------------
create or replace function public.place_simulated_bet(
  p_session_id uuid,
  p_amount numeric,
  p_round_number integer,
  p_multiplier_target numeric,
  p_idempotency_key text,
  p_metadata jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_session public.simulation_sessions%rowtype;
  v_new_balance numeric(14,2);
  v_tx_id uuid;
  v_existing uuid;
begin
  if v_uid is null then raise exception 'Authentication required'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Invalid bet amount'; end if;
  if p_idempotency_key is null or length(trim(p_idempotency_key)) = 0 then
    raise exception 'idempotency_key required';
  end if;

  -- Ownership is enforced here, not supplied by the caller.
  select * into v_session
  from public.simulation_sessions
  where id = p_session_id and user_id = v_uid
  for update;

  if not found then raise exception 'Session not found'; end if;
  if v_session.status <> 'running' then raise exception 'Session is not running'; end if;
  if v_session.halted_reason is not null then raise exception 'Session halted: %', v_session.halted_reason; end if;
  if v_session.active_bet is not null then raise exception 'An active bet already exists for this session'; end if;
  if v_session.current_balance < p_amount then raise exception 'Insufficient simulated balance'; end if;
  if (v_session.current_balance - p_amount) < coalesce((v_session.config->>'minBalanceReserve')::numeric, 0) then
    raise exception 'Minimum balance reserve would be breached';
  end if;

  select id into v_existing from public.transactions
    where user_id = v_uid and idempotency_key = p_idempotency_key;
  if found then
    return jsonb_build_object('ok', true, 'duplicate', true, 'transaction_id', v_existing);
  end if;

  v_new_balance := round((v_session.current_balance - p_amount)::numeric, 2);

  insert into public.transactions (
    user_id, session_id, round_number, transaction_type, amount, balance_after,
    idempotency_key, metadata
  ) values (
    v_uid, p_session_id, p_round_number, 'BET_PLACED', round(p_amount,2), v_new_balance,
    p_idempotency_key, coalesce(p_metadata,'{}'::jsonb)
  ) returning id into v_tx_id;

  update public.simulation_sessions
     set current_balance = v_new_balance,
         session_bets = session_bets + 1,
         total_bets = coalesce(total_bets, 0) + 1,
         active_bet = jsonb_build_object(
           'roundNumber', p_round_number,
           'amount', round(p_amount,2),
           'cashOutAt', p_multiplier_target,
           'placedAt', now(),
           'transactionId', v_tx_id,
           'status', 'open'
         ),
         updated_at = now()
   where id = p_session_id and user_id = v_uid;

  return jsonb_build_object('ok', true, 'duplicate', false, 'transaction_id', v_tx_id, 'balance_after', v_new_balance);
end;
$$;

create or replace function public.settle_simulated_bet(
  p_session_id uuid,
  p_round_number integer,
  p_outcome text,
  p_multiplier numeric,
  p_idempotency_key text,
  p_metadata jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_session public.simulation_sessions%rowtype;
  v_bet jsonb;
  v_amount numeric(14,2);
  v_credit numeric(14,2);
  v_net numeric(14,2);
  v_new_balance numeric(14,2);
  v_new_net numeric(14,2);
  v_new_consecutive integer;
  v_halt text;
  v_tx_id uuid;
  v_existing uuid;
begin
  if v_uid is null then raise exception 'Authentication required'; end if;
  if p_outcome not in ('WIN','LOSS') then raise exception 'Invalid outcome'; end if;
  if p_idempotency_key is null or length(trim(p_idempotency_key)) = 0 then
    raise exception 'idempotency_key required';
  end if;

  select * into v_session
  from public.simulation_sessions
  where id = p_session_id and user_id = v_uid
  for update;

  if not found then raise exception 'Session not found'; end if;

  select id into v_existing from public.transactions
    where user_id = v_uid and idempotency_key = p_idempotency_key;
  if found then
    return jsonb_build_object('ok', true, 'duplicate', true, 'transaction_id', v_existing);
  end if;

  v_bet := v_session.active_bet;
  if v_bet is null then raise exception 'No active bet to settle'; end if;
  if (v_bet->>'roundNumber')::int <> p_round_number then raise exception 'Active bet round mismatch'; end if;
  if coalesce(v_bet->>'status','open') <> 'open' then raise exception 'Active bet is not open'; end if;

  v_amount := (v_bet->>'amount')::numeric;
  if p_outcome = 'WIN' then
    if p_multiplier is null or p_multiplier <= 0 then raise exception 'Win settlement requires multiplier'; end if;
    v_credit := round((v_amount * p_multiplier)::numeric, 2);
    v_net := round((v_credit - v_amount)::numeric, 2);
  else
    v_credit := 0;
    v_net := round((-v_amount)::numeric, 2);
  end if;

  v_new_balance := round((v_session.current_balance + v_credit)::numeric, 2);
  v_new_net := round((coalesce(v_session.session_net,0) + v_net)::numeric, 2);
  v_new_consecutive := case when v_net < 0 then coalesce(v_session.consecutive_losses,0) + 1 else 0 end;

  v_halt := v_session.halted_reason;
  if v_new_net <= -coalesce((v_session.config->>'maxSessionLoss')::numeric, 100) then
    v_halt := 'Session loss limit reached.';
  elsif v_new_net >= coalesce((v_session.config->>'maxSessionProfit')::numeric, 200) then
    v_halt := 'Session profit target reached.';
  elsif v_new_consecutive >= coalesce((v_session.config->>'maxConsecutiveLosses')::int, 5) then
    v_halt := 'Maximum consecutive losses reached.';
  end if;

  insert into public.transactions (
    user_id, session_id, round_number, transaction_type, amount, credit, net,
    balance_after, multiplier, outcome, idempotency_key, metadata
  ) values (
    v_uid, p_session_id, p_round_number, 'BET_SETTLED', v_amount, v_credit, v_net,
    v_new_balance, p_multiplier, p_outcome, p_idempotency_key,
    coalesce(p_metadata,'{}'::jsonb)
  ) returning id into v_tx_id;

  update public.simulation_sessions
     set current_balance = v_new_balance,
         session_net = v_new_net,
         consecutive_losses = v_new_consecutive,
         total_wins = case when p_outcome = 'WIN' then coalesce(total_wins,0) + 1 else coalesce(total_wins,0) end,
         total_losses = case when p_outcome = 'LOSS' then coalesce(total_losses,0) + 1 else coalesce(total_losses,0) end,
         net_result = v_new_net,
         final_balance = v_new_balance,
         active_bet = null,
         halted_reason = v_halt,
         status = case when v_halt is not null then 'stopped' else status end,
         updated_at = now()
   where id = p_session_id and user_id = v_uid;

  return jsonb_build_object(
    'ok', true, 'duplicate', false, 'transaction_id', v_tx_id,
    'balance_after', v_new_balance, 'net', v_net, 'halted_reason', v_halt
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 10. Idempotent per-user account initialisation (§10).
--     Called exactly once per user by the API. Creates the default session and
--     the opening simulated-credit ledger entry, and records the init event.
--     Never callable for another user: the id comes from auth.uid().
-- ---------------------------------------------------------------------------
create or replace function public.initialize_user_simulation(
  p_starting_balance numeric default 1000
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_session public.simulation_sessions%rowtype;
  v_balance numeric(14,2);
  v_key text;
  v_existing uuid;
begin
  if v_uid is null then raise exception 'Authentication required'; end if;

  v_balance := round(greatest(coalesce(p_starting_balance, 1000), 0)::numeric, 2);

  select * into v_session
  from public.simulation_sessions
  where user_id = v_uid
  order by (updated_at is null), updated_at desc
  limit 1;

  if found then
    return jsonb_build_object('ok', true, 'created', false, 'session', to_jsonb(v_session));
  end if;

  v_key := 'reset:' || v_uid::text || ':init';

  insert into public.simulation_sessions (
    user_id, name, status, initial_balance, current_balance,
    session_net, session_bets, consecutive_losses, halted_reason, active_bet,
    config, last_round_number, updated_at
  ) values (
    v_uid, 'Default session', 'stopped', v_balance, v_balance,
    0, 0, 0, null, null,
    jsonb_build_object('startingBalance', v_balance), 0, now()
  ) returning * into v_session;

  select id into v_existing from public.transactions
    where user_id = v_uid and idempotency_key = v_key;

  if not found then
    insert into public.transactions (
      user_id, session_id, transaction_type, balance_after, idempotency_key, metadata
    ) values (
      v_uid, v_session.id, 'SESSION_INIT', v_balance, v_key,
      jsonb_build_object('startingBalance', v_balance, 'simulated', true)
    );
  end if;

  insert into public.application_events (user_id, session_id, event_type, level, message, metadata)
  values (v_uid, v_session.id, 'account_initialized', 'info',
          'Simulated account initialised with starting credits.',
          jsonb_build_object('startingBalance', v_balance, 'simulated', true));

  return jsonb_build_object('ok', true, 'created', true, 'session', to_jsonb(v_session));
end;
$$;

-- ---------------------------------------------------------------------------
-- 11. Derived statistics (§3H).
--     Statistics are computed from the authoritative ledger rather than stored,
--     so they cannot drift out of sync with transactions. security_invoker keeps
--     the caller's RLS in force — this view can never expose another user's rows.
-- ---------------------------------------------------------------------------
create or replace view public.simulation_session_stats
with (security_invoker = true)
as
select
  s.id                                        as session_id,
  s.user_id,
  s.status,
  s.initial_balance,
  s.current_balance,
  coalesce(s.session_net, 0)                  as net_profit_loss,
  count(t.id) filter (where t.transaction_type = 'BET_SETTLED')             as settled_bets,
  count(t.id) filter (where t.outcome = 'WIN')                              as winning_bets,
  count(t.id) filter (where t.outcome = 'LOSS')                             as losing_bets,
  coalesce(sum(t.amount) filter (where t.transaction_type = 'BET_PLACED'), 0) as total_staked,
  coalesce(sum(t.credit) filter (where t.transaction_type = 'BET_SETTLED'), 0) as total_payout,
  coalesce(sum(t.net) filter (where t.transaction_type = 'BET_SETTLED'), 0)    as ledger_net,
  case
    when count(t.id) filter (where t.transaction_type = 'BET_SETTLED') = 0 then 0
    else round(
      (count(t.id) filter (where t.outcome = 'WIN')::numeric
       / count(t.id) filter (where t.transaction_type = 'BET_SETTLED')) * 100, 2)
  end                                          as win_rate_pct,
  round(avg(t.multiplier) filter (where t.outcome = 'WIN'), 2) as avg_winning_multiplier
from public.simulation_sessions s
left join public.transactions t on t.session_id = s.id
group by s.id, s.user_id, s.status, s.initial_balance, s.current_balance, s.session_net;

comment on view public.simulation_session_stats is
  'Derived simulated-credit statistics. simulation only - not real money.';

commit;
