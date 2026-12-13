-- 001_initial_schema.sql
-- Production schema for Aviator paper-trading simulator.
-- Run in Supabase SQL editor or via migration tooling.

create extension if not exists pgcrypto;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.simulation_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null default 'Default session',
  status text not null default 'stopped' check (status in ('idle','running','paused','stopped','halted','error')),
  initial_balance numeric(14,2) not null check (initial_balance > 0),
  current_balance numeric(14,2) not null check (current_balance >= 0),
  session_net numeric(14,2) not null default 0,
  session_bets integer not null default 0 check (session_bets >= 0),
  consecutive_losses integer not null default 0 check (consecutive_losses >= 0),
  halted_reason text,
  active_bet jsonb,
  config jsonb not null default '{}'::jsonb,
  last_round_number integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.simulation_rounds (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.simulation_sessions(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  round_number integer not null check (round_number > 0),
  crash_multiplier numeric(10,2) not null check (crash_multiplier >= 1),
  phase text not null check (phase in ('BETTING','RUNNING','ENDED','STOPPED','ERROR')),
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (session_id, round_number)
);

create table if not exists public.transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  session_id uuid references public.simulation_sessions(id) on delete set null,
  round_id uuid references public.simulation_rounds(id) on delete set null,
  round_number integer,
  transaction_type text not null,
  amount numeric(14,2),
  credit numeric(14,2),
  net numeric(14,2),
  balance_after numeric(14,2),
  multiplier numeric(10,2),
  outcome text,
  idempotency_key text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create unique index if not exists transactions_idempotency_key_idx
  on public.transactions (user_id, idempotency_key)
  where idempotency_key is not null;

create index if not exists transactions_user_created_idx on public.transactions (user_id, created_at desc);
create index if not exists transactions_session_created_idx on public.transactions (session_id, created_at desc);
create index if not exists rounds_session_number_idx on public.simulation_rounds (session_id, round_number desc);
create index if not exists sessions_user_updated_idx on public.simulation_sessions (user_id, updated_at desc);

create table if not exists public.strategy_configurations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  strategy_name text not null,
  configuration jsonb not null default '{}'::jsonb,
  is_active boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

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

create index if not exists application_events_user_created_idx on public.application_events (user_id, created_at desc);
create index if not exists application_events_session_created_idx on public.application_events (session_id, created_at desc);

-- updated_at trigger
create or replace function public.set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists profiles_set_updated_at on public.profiles;
create trigger profiles_set_updated_at before update on public.profiles
for each row execute function public.set_updated_at();

drop trigger if exists sessions_set_updated_at on public.simulation_sessions;
create trigger sessions_set_updated_at before update on public.simulation_sessions
for each row execute function public.set_updated_at();

drop trigger if exists strategy_set_updated_at on public.strategy_configurations;
create trigger strategy_set_updated_at before update on public.strategy_configurations
for each row execute function public.set_updated_at();

-- RLS
alter table public.profiles enable row level security;
alter table public.simulation_sessions enable row level security;
alter table public.simulation_rounds enable row level security;
alter table public.transactions enable row level security;
alter table public.strategy_configurations enable row level security;
alter table public.application_events enable row level security;

-- Profiles: owner only
drop policy if exists "profiles_select_own" on public.profiles;
create policy "profiles_select_own" on public.profiles for select using (auth.uid() = id);
drop policy if exists "profiles_insert_own" on public.profiles;
create policy "profiles_insert_own" on public.profiles for insert with check (auth.uid() = id);
drop policy if exists "profiles_update_own" on public.profiles;
create policy "profiles_update_own" on public.profiles for update using (auth.uid() = id);

-- Sessions: owner only
drop policy if exists "sessions_owner_all" on public.simulation_sessions;
create policy "sessions_owner_all" on public.simulation_sessions
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- Rounds: owner only
drop policy if exists "rounds_owner_all" on public.simulation_rounds;
create policy "rounds_owner_all" on public.simulation_rounds
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- Transactions: owner only
drop policy if exists "transactions_owner_all" on public.transactions;
create policy "transactions_owner_all" on public.transactions
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- Strategy configs: owner only
drop policy if exists "strategy_owner_all" on public.strategy_configurations;
create policy "strategy_owner_all" on public.strategy_configurations
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- Events: owner only
drop policy if exists "events_owner_all" on public.application_events;
create policy "events_owner_all" on public.application_events
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- Auto-create profile on signup
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email)
  values (new.id, new.email)
  on conflict (id) do update set email = excluded.email, updated_at = now();
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();
