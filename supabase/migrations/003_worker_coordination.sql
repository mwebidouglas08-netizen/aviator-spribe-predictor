-- 003_worker_coordination.sql
-- Production worker coordination: workers, leases, command queue, fencing, events.
-- Safe to run after 001/002. Uses short atomic SQL operations (no long-lived locks across HTTP).

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- Worker registry / heartbeat
-- ---------------------------------------------------------------------------
create table if not exists public.worker_nodes (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  status text not null default 'starting' check (status in ('starting','healthy','draining','stopped','dead')),
  version text not null default '2.0.0',
  host text,
  pid integer,
  started_at timestamptz not null default now(),
  last_heartbeat_at timestamptz not null default now(),
  stopped_at timestamptz,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists worker_nodes_status_heartbeat_idx on public.worker_nodes (status, last_heartbeat_at desc);

drop trigger if exists worker_nodes_set_updated_at on public.worker_nodes;
create trigger worker_nodes_set_updated_at before update on public.worker_nodes
for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Session lease/fencing (one active lease row per session)
-- ---------------------------------------------------------------------------
alter table public.simulation_sessions
  add column if not exists desired_state text not null default 'stopped'
    check (desired_state in ('stopped','running','paused','halted')),
  add column if not exists lease_worker_id uuid references public.worker_nodes(id) on delete set null,
  add column if not exists lease_fencing_token bigint not null default 0,
  add column if not exists lease_expires_at timestamptz,
  add column if not exists last_worker_heartbeat_at timestamptz,
  add column if not exists next_round_number integer not null default 1,
  add column if not exists worker_status text not null default 'idle'
    check (worker_status in ('idle','leased','running','paused','stopping','error'));

create index if not exists simulation_sessions_lease_expires_idx on public.simulation_sessions (lease_expires_at);
create index if not exists simulation_sessions_desired_state_idx on public.simulation_sessions (desired_state);

create table if not exists public.session_leases (
  session_id uuid primary key references public.simulation_sessions(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  worker_id uuid not null references public.worker_nodes(id) on delete cascade,
  fencing_token bigint not null,
  acquired_at timestamptz not null default now(),
  renewed_at timestamptz not null default now(),
  expires_at timestamptz not null,
  heartbeat_at timestamptz not null default now(),
  released_at timestamptz,
  status text not null default 'active' check (status in ('active','released','expired')),
  metadata jsonb not null default '{}'::jsonb
);

create index if not exists session_leases_worker_idx on public.session_leases (worker_id, status);
create index if not exists session_leases_expires_idx on public.session_leases (expires_at, status);

-- ---------------------------------------------------------------------------
-- Simulation command queue (API enqueues, worker claims/acks)
-- ---------------------------------------------------------------------------
create table if not exists public.simulation_commands (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  session_id uuid not null references public.simulation_sessions(id) on delete cascade,
  command_type text not null check (command_type in ('START','STOP','PAUSE','RESUME','RESET','RECONCILE','UPDATE_STRATEGY','UPDATE_RISK')),
  payload jsonb not null default '{}'::jsonb,
  idempotency_key text not null,
  status text not null default 'pending' check (status in ('pending','claimed','running','completed','failed','cancelled')),
  worker_id uuid references public.worker_nodes(id) on delete set null,
  fencing_token bigint,
  requested_at timestamptz not null default now(),
  available_at timestamptz not null default now(),
  claimed_at timestamptz,
  started_at timestamptz,
  completed_at timestamptz,
  error_message text,
  result jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, idempotency_key)
);

create index if not exists simulation_commands_pending_idx on public.simulation_commands (status, available_at, requested_at);
create index if not exists simulation_commands_session_idx on public.simulation_commands (session_id, requested_at desc);
create index if not exists simulation_commands_user_idx on public.simulation_commands (user_id, requested_at desc);

drop trigger if exists simulation_commands_set_updated_at on public.simulation_commands;
create trigger simulation_commands_set_updated_at before update on public.simulation_commands
for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Persistent simulation events (user-visible + worker audit)
-- ---------------------------------------------------------------------------
create table if not exists public.simulation_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  session_id uuid references public.simulation_sessions(id) on delete cascade,
  command_id uuid references public.simulation_commands(id) on delete set null,
  worker_id uuid references public.worker_nodes(id) on delete set null,
  round_number integer,
  event_type text not null,
  level text not null default 'info',
  message text not null,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists simulation_events_user_created_idx on public.simulation_events (user_id, created_at desc);
create index if not exists simulation_events_session_created_idx on public.simulation_events (session_id, created_at desc);
create index if not exists simulation_events_round_idx on public.simulation_events (session_id, round_number);

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------
alter table public.worker_nodes enable row level security;
alter table public.session_leases enable row level security;
alter table public.simulation_commands enable row level security;
alter table public.simulation_events enable row level security;

-- worker_nodes/session_leases: no public policies. Service role bypasses RLS.
-- Users may read lease status for their own sessions through a narrow view-like policy.
drop policy if exists "session_leases_select_own" on public.session_leases;
create policy "session_leases_select_own" on public.session_leases
  for select using (auth.uid() = user_id);

-- Commands: users can enqueue and read their own commands. Workers use service role.
drop policy if exists "simulation_commands_select_own" on public.simulation_commands;
create policy "simulation_commands_select_own" on public.simulation_commands
  for select using (auth.uid() = user_id);

drop policy if exists "simulation_commands_insert_own" on public.simulation_commands;
create policy "simulation_commands_insert_own" on public.simulation_commands
  for insert with check (
    auth.uid() = user_id
    and exists (
      select 1 from public.simulation_sessions s
      where s.id = session_id and s.user_id = auth.uid()
    )
  );

-- Events: owner read only. Inserts are performed by worker service role or RPC.
drop policy if exists "simulation_events_select_own" on public.simulation_events;
create policy "simulation_events_select_own" on public.simulation_events
  for select using (auth.uid() = user_id);

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
create or replace function public._is_service_role()
returns boolean
language sql
stable
as $$
  select coalesce(auth.role() = 'service_role', false);
$$;

create or replace function public._require_service_role()
returns void
language plpgsql
stable
as $$
begin
  if not public._is_service_role() then
    raise exception 'service_role required';
  end if;
end;
$$;
-- ---------------------------------------------------------------------------
-- Worker registration / heartbeat
-- ---------------------------------------------------------------------------
create or replace function public.worker_register(
  p_name text,
  p_version text default '2.0.0',
  p_host text default null,
  p_pid integer default null,
  p_metadata jsonb default '{}'::jsonb
)
returns public.worker_nodes
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.worker_nodes;
begin
  perform public._require_service_role();
  insert into public.worker_nodes (name, version, host, pid, metadata, status, last_heartbeat_at)
  values (p_name, coalesce(p_version,'2.0.0'), p_host, p_pid, coalesce(p_metadata,'{}'::jsonb), 'healthy', now())
  returning * into v_row;
  return v_row;
end;
$$;

create or replace function public.worker_heartbeat(
  p_worker_id uuid,
  p_status text default 'healthy',
  p_metadata jsonb default '{}'::jsonb
)
returns public.worker_nodes
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.worker_nodes;
begin
  perform public._require_service_role();
  update public.worker_nodes
  set status = case when p_status in ('starting','healthy','draining','stopped','dead') then p_status else status end,
      last_heartbeat_at = now(),
      metadata = coalesce(metadata,'{}'::jsonb) || coalesce(p_metadata,'{}'::jsonb),
      stopped_at = case when p_status in ('stopped','dead') then now() else stopped_at end
  where id = p_worker_id
  returning * into v_row;
  if not found then raise exception 'Worker not found'; end if;
  return v_row;
end;
$$;

-- ---------------------------------------------------------------------------
-- Command enqueue (user-scoped, idempotent)
-- ---------------------------------------------------------------------------
create or replace function public.enqueue_simulation_command(
  p_session_id uuid,
  p_command_type text,
  p_idempotency_key text,
  p_payload jsonb default '{}'::jsonb
)
returns public.simulation_commands
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_session public.simulation_sessions;
  v_existing public.simulation_commands;
  v_row public.simulation_commands;
begin
  if v_uid is null then raise exception 'Authentication required'; end if;
  if p_command_type not in ('START','STOP','PAUSE','RESUME','RESET','RECONCILE','UPDATE_STRATEGY','UPDATE_RISK') then
    raise exception 'Invalid command type';
  end if;
  if p_idempotency_key is null or length(trim(p_idempotency_key)) = 0 then
    raise exception 'idempotency_key required';
  end if;

  select * into v_session from public.simulation_sessions where id = p_session_id and user_id = v_uid;
  if not found then raise exception 'Session not found'; end if;

  select * into v_existing
  from public.simulation_commands
  where user_id = v_uid and idempotency_key = p_idempotency_key;
  if found then
    return v_existing;
  end if;

  insert into public.simulation_commands (user_id, session_id, command_type, payload, idempotency_key, status)
  values (v_uid, p_session_id, p_command_type, coalesce(p_payload,'{}'::jsonb), p_idempotency_key, 'pending')
  returning * into v_row;

  insert into public.simulation_events (user_id, session_id, command_id, event_type, level, message, payload)
  values (v_uid, p_session_id, v_row.id, 'command_enqueued', 'info', 'Command enqueued: ' || p_command_type,
    jsonb_build_object('commandType', p_command_type, 'idempotencyKey', p_idempotency_key));

  return v_row;
end;
$$;

-- ---------------------------------------------------------------------------
-- Lease acquire/renew/release (service role worker only, atomic)
-- ---------------------------------------------------------------------------
create or replace function public.acquire_session_lease(
  p_session_id uuid,
  p_worker_id uuid,
  p_ttl_seconds integer default 30
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_session public.simulation_sessions;
  v_lease public.session_leases;
  v_worker public.worker_nodes;
  v_now timestamptz := now();
  v_expires timestamptz := now() + make_interval(secs => greatest(10, least(coalesce(p_ttl_seconds,30), 300)));
  v_fence bigint;
begin
  perform public._require_service_role();

  select * into v_worker from public.worker_nodes where id = p_worker_id;
  if not found then raise exception 'Worker not found'; end if;
  if v_worker.status not in ('starting','healthy','draining') then
    raise exception 'Worker not eligible for lease';
  end if;

  select * into v_session from public.simulation_sessions where id = p_session_id for update;
  if not found then raise exception 'Session not found'; end if;

  select * into v_lease from public.session_leases where session_id = p_session_id for update;

  if found and v_lease.status = 'active' and v_lease.expires_at > v_now and v_lease.worker_id <> p_worker_id then
    return jsonb_build_object('ok', false, 'reason', 'lease_held', 'worker_id', v_lease.worker_id, 'expires_at', v_lease.expires_at, 'fencing_token', v_lease.fencing_token);
  end if;

  if found and v_lease.status = 'active' and v_lease.expires_at > v_now and v_lease.worker_id = p_worker_id then
    update public.session_leases
      set renewed_at = v_now, heartbeat_at = v_now, expires_at = v_expires, status = 'active'
      where session_id = p_session_id
      returning * into v_lease;
    update public.simulation_sessions
      set lease_worker_id = p_worker_id, lease_expires_at = v_expires, last_worker_heartbeat_at = v_now, worker_status = 'running'
      where id = p_session_id;
    return jsonb_build_object('ok', true, 'renewed', true, 'worker_id', p_worker_id, 'fencing_token', v_lease.fencing_token, 'expires_at', v_lease.expires_at);
  end if;

  v_fence := coalesce(v_session.lease_fencing_token, 0) + 1;

  insert into public.session_leases (session_id, user_id, worker_id, fencing_token, acquired_at, renewed_at, expires_at, heartbeat_at, released_at, status, metadata)
  values (p_session_id, v_session.user_id, p_worker_id, v_fence, v_now, v_now, v_expires, v_now, null, 'active',
          jsonb_build_object('previous_worker_id', v_lease.worker_id, 'previous_fencing_token', v_lease.fencing_token))
  on conflict (session_id) do update
    set user_id = excluded.user_id,
        worker_id = excluded.worker_id,
        fencing_token = excluded.fencing_token,
        acquired_at = excluded.acquired_at,
        renewed_at = excluded.renewed_at,
        expires_at = excluded.expires_at,
        heartbeat_at = excluded.heartbeat_at,
        released_at = null,
        status = 'active',
        metadata = excluded.metadata
  returning * into v_lease;

  update public.simulation_sessions
    set lease_worker_id = p_worker_id,
        lease_fencing_token = v_fence,
        lease_expires_at = v_expires,
        last_worker_heartbeat_at = v_now,
        worker_status = 'leased'
  where id = p_session_id;

  insert into public.simulation_events (user_id, session_id, worker_id, event_type, level, message, payload)
  values (v_session.user_id, p_session_id, p_worker_id, 'lease_acquired', 'info', 'Worker acquired session lease',
    jsonb_build_object('workerId', p_worker_id, 'fencingToken', v_fence, 'expiresAt', v_expires));

  return jsonb_build_object('ok', true, 'renewed', false, 'worker_id', p_worker_id, 'fencing_token', v_fence, 'expires_at', v_expires);
end;
$$;

create or replace function public.renew_session_lease(
  p_session_id uuid,
  p_worker_id uuid,
  p_fencing_token bigint,
  p_ttl_seconds integer default 30
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lease public.session_leases;
  v_now timestamptz := now();
  v_expires timestamptz := now() + make_interval(secs => greatest(10, least(coalesce(p_ttl_seconds,30), 300)));
begin
  perform public._require_service_role();
  select * into v_lease from public.session_leases where session_id = p_session_id for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'lease_not_found'); end if;
  if v_lease.worker_id <> p_worker_id or v_lease.fencing_token <> p_fencing_token or v_lease.status <> 'active' then
    return jsonb_build_object('ok', false, 'reason', 'fencing_mismatch', 'worker_id', v_lease.worker_id, 'fencing_token', v_lease.fencing_token, 'status', v_lease.status);
  end if;
  if v_lease.expires_at <= v_now then
    update public.session_leases set status = 'expired' where session_id = p_session_id;
    return jsonb_build_object('ok', false, 'reason', 'lease_expired');
  end if;

  update public.session_leases
    set renewed_at = v_now, heartbeat_at = v_now, expires_at = v_expires
    where session_id = p_session_id;
  update public.simulation_sessions
    set lease_expires_at = v_expires, last_worker_heartbeat_at = v_now, lease_worker_id = p_worker_id
    where id = p_session_id and lease_fencing_token = p_fencing_token;

  return jsonb_build_object('ok', true, 'worker_id', p_worker_id, 'fencing_token', p_fencing_token, 'expires_at', v_expires);
end;
$$;

create or replace function public.release_session_lease(
  p_session_id uuid,
  p_worker_id uuid,
  p_fencing_token bigint,
  p_reason text default 'released'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lease public.session_leases;
  v_session public.simulation_sessions;
begin
  perform public._require_service_role();
  select * into v_lease from public.session_leases where session_id = p_session_id for update;
  if not found then return jsonb_build_object('ok', true, 'released', false, 'reason', 'not_found'); end if;
  if v_lease.worker_id <> p_worker_id or v_lease.fencing_token <> p_fencing_token then
    return jsonb_build_object('ok', false, 'reason', 'fencing_mismatch');
  end if;
  update public.session_leases
    set status = 'released', released_at = now(), heartbeat_at = now(), metadata = coalesce(metadata,'{}'::jsonb) || jsonb_build_object('releaseReason', p_reason)
    where session_id = p_session_id;
  update public.simulation_sessions
    set lease_worker_id = null, lease_expires_at = null, worker_status = 'idle', last_worker_heartbeat_at = now()
    where id = p_session_id and lease_fencing_token = p_fencing_token;
  select * into v_session from public.simulation_sessions where id = p_session_id;
  insert into public.simulation_events (user_id, session_id, worker_id, event_type, level, message, payload)
  values (v_session.user_id, p_session_id, p_worker_id, 'lease_released', 'info', 'Worker released session lease',
    jsonb_build_object('workerId', p_worker_id, 'fencingToken', p_fencing_token, 'reason', p_reason));
  return jsonb_build_object('ok', true, 'released', true);
end;
$$;
-- ---------------------------------------------------------------------------
-- Command claim/ack (atomic; worker only)
-- ---------------------------------------------------------------------------
create or replace function public.claim_next_simulation_command(
  p_worker_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cmd public.simulation_commands;
  v_session public.simulation_sessions;
  v_now timestamptz := now();
begin
  perform public._require_service_role();

  -- mark stale claimed/running commands as failed if their lease/session expired (safety net)
  update public.simulation_commands c
    set status = 'failed', error_message = coalesce(error_message,'Worker lease expired before command completion'), completed_at = v_now
  where c.status in ('claimed','running')
    and c.claimed_at < v_now - interval '5 minutes'
    and not exists (
      select 1 from public.session_leases l
      where l.session_id = c.session_id and l.worker_id = c.worker_id and l.status = 'active' and l.expires_at > v_now
    );

  select * into v_cmd
  from public.simulation_commands
  where status = 'pending' and available_at <= v_now
  order by requested_at asc
  for update skip locked
  limit 1;

  if not found then
    return jsonb_build_object('ok', true, 'command', null);
  end if;

  select * into v_session from public.simulation_sessions where id = v_cmd.session_id for update;
  if not found then
    update public.simulation_commands set status='failed', error_message='Session not found', completed_at=v_now where id = v_cmd.id;
    return jsonb_build_object('ok', true, 'command', null);
  end if;

  -- Don't claim user commands for sessions leased by another active worker.
  if v_session.lease_worker_id is not null and v_session.lease_worker_id <> p_worker_id
     and v_session.lease_expires_at is not null and v_session.lease_expires_at > v_now then
    update public.simulation_commands
      set available_at = v_now + interval '2 seconds'
      where id = v_cmd.id;
    return jsonb_build_object('ok', true, 'command', null, 'deferred', true);
  end if;

  update public.simulation_commands
    set status = 'claimed', worker_id = p_worker_id, claimed_at = v_now, started_at = coalesce(started_at, v_now), fencing_token = v_session.lease_fencing_token
    where id = v_cmd.id and status = 'pending'
    returning * into v_cmd;

  if not found then
    return jsonb_build_object('ok', true, 'command', null);
  end if;

  return jsonb_build_object('ok', true, 'command', to_jsonb(v_cmd), 'session', to_jsonb(v_session));
end;
$$;

create or replace function public.ack_simulation_command(
  p_command_id uuid,
  p_worker_id uuid,
  p_status text,
  p_result jsonb default '{}'::jsonb,
  p_error_message text default null
)
returns public.simulation_commands
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cmd public.simulation_commands;
  v_status text := upper(coalesce(p_status,''));
begin
  perform public._require_service_role();
  if v_status not in ('RUNNING','COMPLETED','FAILED','CANCELLED') then
    raise exception 'Invalid command ack status';
  end if;

  select * into v_cmd from public.simulation_commands where id = p_command_id for update;
  if not found then raise exception 'Command not found'; end if;
  if v_cmd.worker_id is not null and v_cmd.worker_id <> p_worker_id then
    raise exception 'Command owned by different worker';
  end if;
  if v_cmd.status in ('completed','failed','cancelled') then
    return v_cmd; -- idempotent ack
  end if;

  update public.simulation_commands
    set status = lower(v_status),
        worker_id = coalesce(worker_id, p_worker_id),
        started_at = case when v_status = 'RUNNING' then coalesce(started_at, now()) else started_at end,
        completed_at = case when v_status in ('COMPLETED','FAILED','CANCELLED') then now() else completed_at end,
        result = coalesce(result,'{}'::jsonb) || coalesce(p_result,'{}'::jsonb),
        error_message = case when v_status = 'FAILED' then coalesce(p_error_message, error_message) else p_error_message end
    where id = p_command_id
    returning * into v_cmd;

  insert into public.simulation_events (user_id, session_id, command_id, worker_id, event_type, level, message, payload)
  values (v_cmd.user_id, v_cmd.session_id, v_cmd.id, p_worker_id, 'command_' || lower(v_status),
    case when v_status='FAILED' then 'error' when v_status='CANCELLED' then 'warn' else 'info' end,
    'Command ' || v_cmd.command_type || ' ' || lower(v_status),
    jsonb_build_object('commandType', v_cmd.command_type, 'status', lower(v_status), 'error', p_error_message));

  return v_cmd;
end;
$$;
-- ---------------------------------------------------------------------------
-- Authoritative worker-side state transitions (fenced)
-- ---------------------------------------------------------------------------
create or replace function public.worker_apply_session_patch(
  p_session_id uuid,
  p_worker_id uuid,
  p_fencing_token bigint,
  p_patch jsonb,
  p_expected_status text default null
)
returns public.simulation_sessions
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lease public.session_leases;
  v_session public.simulation_sessions;
  v_patch jsonb := coalesce(p_patch,'{}'::jsonb);
begin
  perform public._require_service_role();

  select * into v_lease from public.session_leases where session_id = p_session_id for update;
  if not found then raise exception 'Lease not found'; end if;
  if v_lease.worker_id <> p_worker_id or v_lease.fencing_token <> p_fencing_token or v_lease.status <> 'active' or v_lease.expires_at <= now() then
    raise exception 'Lease/fencing validation failed';
  end if;

  select * into v_session from public.simulation_sessions where id = p_session_id for update;
  if not found then raise exception 'Session not found'; end if;
  if p_expected_status is not null and v_session.status <> p_expected_status then
    raise exception 'Session status mismatch (expected % got %)', p_expected_status, v_session.status;
  end if;

  update public.simulation_sessions
  set status = coalesce(v_patch->>'status', status),
      desired_state = coalesce(v_patch->>'desired_state', desired_state),
      worker_status = coalesce(v_patch->>'worker_status', worker_status),
      halted_reason = case when v_patch ? 'halted_reason' then nullif(v_patch->>'halted_reason','') else halted_reason end,
      active_bet = case when v_patch ? 'active_bet' then v_patch->'active_bet' else active_bet end,
      config = case when v_patch ? 'config' then v_patch->'config' else config end,
      last_round_number = coalesce((v_patch->>'last_round_number')::int, last_round_number),
      next_round_number = coalesce((v_patch->>'next_round_number')::int, next_round_number),
      current_balance = coalesce((v_patch->>'current_balance')::numeric, current_balance),
      initial_balance = coalesce((v_patch->>'initial_balance')::numeric, initial_balance),
      session_net = coalesce((v_patch->>'session_net')::numeric, session_net),
      session_bets = coalesce((v_patch->>'session_bets')::int, session_bets),
      consecutive_losses = coalesce((v_patch->>'consecutive_losses')::int, consecutive_losses),
      last_worker_heartbeat_at = now(),
      lease_worker_id = p_worker_id,
      lease_fencing_token = p_fencing_token
  where id = p_session_id
  returning * into v_session;

  return v_session;
end;
$$;

-- Fenced round upsert (idempotent by session_id + round_number unique constraint)
create or replace function public.worker_upsert_round(
  p_session_id uuid,
  p_worker_id uuid,
  p_fencing_token bigint,
  p_round_number integer,
  p_phase text,
  p_crash_multiplier numeric default null,
  p_started_at timestamptz default null,
  p_ended_at timestamptz default null,
  p_metadata jsonb default '{}'::jsonb
)
returns public.simulation_rounds
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lease public.session_leases;
  v_session public.simulation_sessions;
  v_round public.simulation_rounds;
begin
  perform public._require_service_role();
  if p_phase not in ('BETTING','RUNNING','ENDED','STOPPED','ERROR') then raise exception 'Invalid phase'; end if;
  select * into v_lease from public.session_leases where session_id = p_session_id for update;
  if not found or v_lease.worker_id <> p_worker_id or v_lease.fencing_token <> p_fencing_token or v_lease.status <> 'active' or v_lease.expires_at <= now() then
    raise exception 'Lease/fencing validation failed';
  end if;
  select * into v_session from public.simulation_sessions where id = p_session_id for update;
  if not found then raise exception 'Session not found'; end if;

  insert into public.simulation_rounds (session_id, user_id, round_number, crash_multiplier, phase, started_at, ended_at, metadata)
  values (
    p_session_id, v_session.user_id, p_round_number, coalesce(p_crash_multiplier, 1), p_phase,
    coalesce(p_started_at, now()), p_ended_at, coalesce(p_metadata,'{}'::jsonb)
  )
  on conflict (session_id, round_number) do update
    set crash_multiplier = coalesce(excluded.crash_multiplier, public.simulation_rounds.crash_multiplier),
        phase = excluded.phase,
        ended_at = coalesce(excluded.ended_at, public.simulation_rounds.ended_at),
        metadata = coalesce(public.simulation_rounds.metadata,'{}'::jsonb) || coalesce(excluded.metadata,'{}'::jsonb)
  returning * into v_round;

  update public.simulation_sessions
    set last_round_number = greatest(coalesce(last_round_number,0), p_round_number),
        next_round_number = greatest(coalesce(next_round_number,1), p_round_number + 1),
        last_worker_heartbeat_at = now()
  where id = p_session_id;

  return v_round;
end;
$$;

-- Fenced event insert (idempotent by natural key in payload when caller provides one).
create or replace function public.worker_record_event(
  p_session_id uuid,
  p_worker_id uuid,
  p_fencing_token bigint,
  p_event_type text,
  p_level text,
  p_message text,
  p_payload jsonb default '{}'::jsonb,
  p_round_number integer default null,
  p_command_id uuid default null
)
returns public.simulation_events
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lease public.session_leases;
  v_session public.simulation_sessions;
  v_event public.simulation_events;
  v_idem text := nullif(coalesce(p_payload,'{}'::jsonb)->>'idempotencyKey','');
begin
  perform public._require_service_role();
  select * into v_lease from public.session_leases where session_id = p_session_id for update;
  if not found or v_lease.worker_id <> p_worker_id or v_lease.fencing_token <> p_fencing_token or v_lease.status <> 'active' or v_lease.expires_at <= now() then
    raise exception 'Lease/fencing validation failed';
  end if;
  select user_id into v_session from public.simulation_sessions where id = p_session_id;
  if not found then raise exception 'Session not found'; end if;

  if v_idem is not null then
    select * into v_event from public.simulation_events
      where session_id = p_session_id and event_type = p_event_type and payload->>'idempotencyKey' = v_idem
      limit 1;
    if found then return v_event; end if;
  end if;

  insert into public.simulation_events (user_id, session_id, command_id, worker_id, round_number, event_type, level, message, payload)
  values (v_session.user_id, p_session_id, p_command_id, p_worker_id, p_round_number, p_event_type, coalesce(p_level,'info'), p_message, coalesce(p_payload,'{}'::jsonb))
  returning * into v_event;
  return v_event;
end;
$$;
-- ---------------------------------------------------------------------------
-- Authoritative fenced bet placement / settlement / reconciliation
-- (Worker uses service role; these enforce lease + fencing token.)
-- ---------------------------------------------------------------------------
create or replace function public.worker_place_simulated_bet(
  p_session_id uuid,
  p_worker_id uuid,
  p_fencing_token bigint,
  p_amount numeric,
  p_round_number integer,
  p_multiplier_target numeric,
  p_idempotency_key text,
  p_metadata jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lease public.session_leases;
  v_session public.simulation_sessions%rowtype;
  v_new_balance numeric(14,2);
  v_tx_id uuid;
  v_existing uuid;
begin
  perform public._require_service_role();
  if p_amount is null or p_amount <= 0 then raise exception 'Invalid bet amount'; end if;
  if p_idempotency_key is null or length(trim(p_idempotency_key)) = 0 then raise exception 'idempotency_key required'; end if;

  select * into v_lease from public.session_leases where session_id = p_session_id for update;
  if not found or v_lease.worker_id <> p_worker_id or v_lease.fencing_token <> p_fencing_token or v_lease.status <> 'active' or v_lease.expires_at <= now() then
    raise exception 'Lease/fencing validation failed';
  end if;

  select * into v_session from public.simulation_sessions where id = p_session_id for update;
  if not found then raise exception 'Session not found'; end if;
  if v_session.status <> 'running' then raise exception 'Session is not running'; end if;
  if v_session.halted_reason is not null then raise exception 'Session halted: %', v_session.halted_reason; end if;
  if v_session.active_bet is not null then raise exception 'An active bet already exists for this session'; end if;
  if v_session.current_balance < p_amount then raise exception 'Insufficient simulated balance'; end if;
  if (v_session.current_balance - p_amount) < coalesce((v_session.config->>'minBalanceReserve')::numeric, 0) then
    raise exception 'Minimum balance reserve would be breached';
  end if;

  select id into v_existing from public.transactions where user_id = v_session.user_id and idempotency_key = p_idempotency_key;
  if found then
    return jsonb_build_object('ok', true, 'duplicate', true, 'transaction_id', v_existing);
  end if;

  v_new_balance := round((v_session.current_balance - p_amount)::numeric, 2);

  insert into public.transactions (
    user_id, session_id, round_number, transaction_type, amount, balance_after, idempotency_key, metadata
  ) values (
    v_session.user_id, p_session_id, p_round_number, 'BET_PLACED', round(p_amount,2), v_new_balance,
    p_idempotency_key, coalesce(p_metadata,'{}'::jsonb) || jsonb_build_object('workerId', p_worker_id, 'fencingToken', p_fencing_token)
  ) returning id into v_tx_id;

  update public.simulation_sessions
  set current_balance = v_new_balance,
      session_bets = session_bets + 1,
      active_bet = jsonb_build_object(
        'roundNumber', p_round_number,
        'amount', round(p_amount,2),
        'cashOutAt', p_multiplier_target,
        'placedAt', now(),
        'transactionId', v_tx_id,
        'status', 'open'
      ),
      last_worker_heartbeat_at = now(),
      updated_at = now()
  where id = p_session_id;

  return jsonb_build_object('ok', true, 'duplicate', false, 'transaction_id', v_tx_id, 'balance_after', v_new_balance);
end;
$$;

create or replace function public.worker_settle_simulated_bet(
  p_session_id uuid,
  p_worker_id uuid,
  p_fencing_token bigint,
  p_round_number integer,
  p_outcome text,
  p_multiplier numeric,
  p_idempotency_key text,
  p_metadata jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lease public.session_leases;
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
  v_max_loss numeric;
  v_max_profit numeric;
  v_max_consec integer;
begin
  perform public._require_service_role();
  if p_outcome not in ('WIN','LOSS') then raise exception 'Invalid outcome'; end if;
  if p_idempotency_key is null or length(trim(p_idempotency_key)) = 0 then raise exception 'idempotency_key required'; end if;

  select * into v_lease from public.session_leases where session_id = p_session_id for update;
  if not found or v_lease.worker_id <> p_worker_id or v_lease.fencing_token <> p_fencing_token or v_lease.status <> 'active' or v_lease.expires_at <= now() then
    raise exception 'Lease/fencing validation failed';
  end if;

  select * into v_session from public.simulation_sessions where id = p_session_id for update;
  if not found then raise exception 'Session not found'; end if;

  select id into v_existing from public.transactions where user_id = v_session.user_id and idempotency_key = p_idempotency_key;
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
  v_new_net := round((v_session.session_net + v_net)::numeric, 2);
  v_new_consecutive := case when v_net < 0 then v_session.consecutive_losses + 1 else 0 end;

  v_max_loss := coalesce((v_session.config->>'maxSessionLoss')::numeric, 100);
  v_max_profit := coalesce((v_session.config->>'maxSessionProfit')::numeric, 200);
  v_max_consec := coalesce((v_session.config->>'maxConsecutiveLosses')::int, 5);

  v_halt := v_session.halted_reason;
  if v_new_net <= -v_max_loss then v_halt := 'Session loss limit reached.';
  elsif v_new_net >= v_max_profit then v_halt := 'Session profit target reached.';
  elsif v_new_consecutive >= v_max_consec then v_halt := 'Maximum consecutive losses reached.';
  end if;

  insert into public.transactions (
    user_id, session_id, round_number, transaction_type, amount, credit, net,
    balance_after, multiplier, outcome, idempotency_key, metadata
  ) values (
    v_session.user_id, p_session_id, p_round_number, 'BET_SETTLED', v_amount, v_credit, v_net,
    v_new_balance, p_multiplier, p_outcome, p_idempotency_key,
    coalesce(p_metadata,'{}'::jsonb) || jsonb_build_object('workerId', p_worker_id, 'fencingToken', p_fencing_token)
  ) returning id into v_tx_id;

  update public.simulation_sessions
  set current_balance = v_new_balance,
      session_net = v_new_net,
      consecutive_losses = v_new_consecutive,
      active_bet = null,
      halted_reason = v_halt,
      status = case when v_halt is not null then 'halted' else status end,
      desired_state = case when v_halt is not null then 'halted' else desired_state end,
      last_worker_heartbeat_at = now(),
      updated_at = now()
  where id = p_session_id;

  return jsonb_build_object(
    'ok', true, 'duplicate', false, 'transaction_id', v_tx_id,
    'balance_after', v_new_balance, 'net', v_net, 'halted_reason', v_halt
  );
end;
$$;

create or replace function public.worker_mark_bet_reconciliation_required(
  p_session_id uuid,
  p_worker_id uuid,
  p_fencing_token bigint,
  p_reason text
)
returns public.simulation_sessions
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lease public.session_leases;
  v_session public.simulation_sessions;
  v_bet jsonb;
begin
  perform public._require_service_role();
  select * into v_lease from public.session_leases where session_id = p_session_id for update;
  if not found or v_lease.worker_id <> p_worker_id or v_lease.fencing_token <> p_fencing_token or v_lease.status <> 'active' or v_lease.expires_at <= now() then
    raise exception 'Lease/fencing validation failed';
  end if;
  select * into v_session from public.simulation_sessions where id = p_session_id for update;
  if not found then raise exception 'Session not found'; end if;
  v_bet := v_session.active_bet;
  if v_bet is null then return v_session; end if;
  if coalesce(v_bet->>'status','open') <> 'open' then return v_session; end if;

  v_bet := v_bet || jsonb_build_object('status', 'needs_reconciliation', 'reconciliationReason', p_reason, 'reconciledAt', null);
  update public.simulation_sessions
    set active_bet = v_bet,
        status = 'paused',
        desired_state = 'paused',
        halted_reason = 'Unresolved bet requires reconciliation after interruption.',
        last_worker_heartbeat_at = now()
  where id = p_session_id
  returning * into v_session;

  insert into public.simulation_events (user_id, session_id, worker_id, round_number, event_type, level, message, payload)
  values (v_session.user_id, p_session_id, p_worker_id, nullif(v_bet->>'roundNumber','')::int,
    'bet_reconciliation_required', 'warn', p_reason, jsonb_build_object('bet', v_bet));

  return v_session;
end;
$$;

create or replace function public.worker_void_unresolved_bet(
  p_session_id uuid,
  p_worker_id uuid,
  p_fencing_token bigint,
  p_idempotency_key text,
  p_reason text default 'void_unresolved_bet'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lease public.session_leases;
  v_session public.simulation_sessions;
  v_bet jsonb;
  v_amount numeric(14,2);
  v_new_balance numeric(14,2);
  v_existing uuid;
  v_tx_id uuid;
begin
  perform public._require_service_role();
  if p_idempotency_key is null or length(trim(p_idempotency_key)) = 0 then raise exception 'idempotency_key required'; end if;

  select * into v_lease from public.session_leases where session_id = p_session_id for update;
  if not found or v_lease.worker_id <> p_worker_id or v_lease.fencing_token <> p_fencing_token or v_lease.status <> 'active' or v_lease.expires_at <= now() then
    raise exception 'Lease/fencing validation failed';
  end if;

  select * into v_session from public.simulation_sessions where id = p_session_id for update;
  if not found then raise exception 'Session not found'; end if;
  v_bet := v_session.active_bet;
  if v_bet is null or coalesce(v_bet->>'status','') <> 'needs_reconciliation' then
    raise exception 'No unresolved bet to reconcile';
  end if;

  select id into v_existing from public.transactions where user_id = v_session.user_id and idempotency_key = p_idempotency_key;
  if found then
    return jsonb_build_object('ok', true, 'duplicate', true, 'transaction_id', v_existing);
  end if;

  v_amount := round((v_bet->>'amount')::numeric, 2);
  if v_amount <= 0 then raise exception 'Invalid unresolved bet amount'; end if;
  v_new_balance := round((v_session.current_balance + v_amount)::numeric, 2);

  insert into public.transactions (
    user_id, session_id, round_number, transaction_type, amount, credit, net,
    balance_after, multiplier, outcome, idempotency_key, metadata
  ) values (
    v_session.user_id, p_session_id, nullif(v_bet->>'roundNumber','')::int, 'ADJUSTMENT',
    v_amount, v_amount, 0, v_new_balance, null, 'VOIDED', p_idempotency_key,
    jsonb_build_object('reason', p_reason, 'bet', v_bet, 'simulated', true, 'workerId', p_worker_id, 'fencingToken', p_fencing_token)
  ) returning id into v_tx_id;

  update public.simulation_sessions
    set current_balance = v_new_balance,
        active_bet = null,
        halted_reason = 'Stopped by user.',
        status = 'stopped',
        desired_state = 'stopped',
        worker_status = 'idle',
        last_worker_heartbeat_at = now()
  where id = p_session_id;

  insert into public.simulation_events (user_id, session_id, worker_id, event_type, level, message, payload)
  values (v_session.user_id, p_session_id, p_worker_id, 'reconciliation', 'warn',
    'Unresolved bet voided; stake returned.', jsonb_build_object('bet', v_bet, 'amount', v_amount, 'transactionId', v_tx_id));

  return jsonb_build_object('ok', true, 'duplicate', false, 'transaction_id', v_tx_id, 'balance_after', v_new_balance);
end;
$$;
-- ---------------------------------------------------------------------------
-- Session discovery / recovery helpers
-- ---------------------------------------------------------------------------
create or replace function public.worker_claimable_sessions(p_worker_id uuid, p_limit integer default 20)
returns setof public.simulation_sessions
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := now();
begin
  perform public._require_service_role();
  return query
  select s.*
  from public.simulation_sessions s
  left join public.session_leases l on l.session_id = s.id
  where (
      -- session wants to run and no active unexpired lease
      (s.desired_state = 'running' and (l.session_id is null or l.status <> 'active' or l.expires_at <= v_now or l.worker_id = p_worker_id))
      -- or this worker already owns it
      or (l.worker_id = p_worker_id and l.status = 'active')
      -- or expired lease needs recovery (paused/stopped desired? still recover)
      or (l.status = 'active' and l.expires_at <= v_now)
    )
  order by s.updated_at asc
  limit greatest(1, least(coalesce(p_limit,20), 100));
end;
$$;

create or replace function public.worker_expire_stale_leases()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := now();
  v_count integer := 0;
  v_row record;
begin
  perform public._require_service_role();
  for v_row in
    select l.session_id, l.worker_id, l.fencing_token, s.user_id, s.active_bet
    from public.session_leases l
    join public.simulation_sessions s on s.id = l.session_id
    where l.status = 'active' and l.expires_at <= v_now
    for update of l, s
  loop
    update public.session_leases
      set status = 'expired', released_at = v_now,
          metadata = coalesce(metadata,'{}'::jsonb) || jsonb_build_object('expiredAt', v_now)
      where session_id = v_row.session_id and status = 'active' and expires_at <= v_now;

    update public.simulation_sessions
      set lease_worker_id = null,
          lease_expires_at = null,
          worker_status = 'idle',
          status = case
            when active_bet is not null and coalesce(active_bet->>'status','') = 'open' then 'paused'
            when desired_state = 'running' then 'paused'
            else status
          end,
          desired_state = case
            when active_bet is not null and coalesce(active_bet->>'status','') = 'open' then 'paused'
            when desired_state = 'running' then 'paused'
            else desired_state
          end,
          active_bet = case
            when active_bet is not null and coalesce(active_bet->>'status','') = 'open'
              then active_bet || jsonb_build_object('status','needs_reconciliation','reconciliationReason','Worker lease expired before settlement.','reconciledAt',null)
            else active_bet
          end,
          halted_reason = case
            when active_bet is not null and coalesce(active_bet->>'status','') = 'open' then 'Unresolved bet requires reconciliation after interruption.'
            when desired_state = 'running' then 'Paused after worker lease expiry. Resume explicitly.'
            else halted_reason
          end,
          last_worker_heartbeat_at = v_now
    where id = v_row.session_id;

    insert into public.simulation_events (user_id, session_id, worker_id, event_type, level, message, payload)
    values (
      v_row.user_id, v_row.session_id, v_row.worker_id, 'lease_expired', 'warn',
      'Worker lease expired; session marked for safe recovery.',
      jsonb_build_object('workerId', v_row.worker_id, 'fencingToken', v_row.fencing_token, 'hadOpenBet', v_row.active_bet is not null)
    );
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

-- Fenced reset (worker/service role). Preserves history; resets session state.
create or replace function public.worker_reset_session(
  p_session_id uuid,
  p_worker_id uuid,
  p_fencing_token bigint,
  p_config jsonb default '{}'::jsonb,
  p_idempotency_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lease public.session_leases;
  v_session public.simulation_sessions;
  v_starting_balance numeric(14,2);
  v_tx_id uuid;
  v_existing uuid;
  v_reset_key text;
begin
  perform public._require_service_role();
  select * into v_lease from public.session_leases where session_id = p_session_id for update;
  if not found or v_lease.worker_id <> p_worker_id or v_lease.fencing_token <> p_fencing_token or v_lease.status <> 'active' or v_lease.expires_at <= now() then
    raise exception 'Lease/fencing validation failed';
  end if;

  select * into v_session from public.simulation_sessions where id = p_session_id for update;
  if not found then raise exception 'Session not found'; end if;
  if v_session.active_bet is not null and coalesce(v_session.active_bet->>'status','') = 'open' then
    raise exception 'Cannot reset: an unresolved bet exists. Reconcile it first.';
  end if;
  if v_session.active_bet is not null and coalesce(v_session.active_bet->>'status','') = 'needs_reconciliation' then
    raise exception 'Cannot reset: unresolved bet requires reconciliation first.';
  end if;

  v_starting_balance := round(coalesce((p_config->>'startingBalance')::numeric, v_session.initial_balance, 1000)::numeric, 2);
  v_reset_key := coalesce(nullif(p_idempotency_key,''), 'reset:' || p_session_id::text || ':' || extract(epoch from now())::text);

  select id into v_existing from public.transactions where user_id = v_session.user_id and idempotency_key = v_reset_key;
  if found then
    return jsonb_build_object('ok', true, 'duplicate', true, 'transaction_id', v_existing);
  end if;

  insert into public.transactions (user_id, session_id, transaction_type, balance_after, idempotency_key, metadata)
  values (v_session.user_id, p_session_id, 'SESSION_RESET', v_starting_balance, v_reset_key,
    jsonb_build_object('startingBalance', v_starting_balance, 'simulated', true, 'workerId', p_worker_id, 'fencingToken', p_fencing_token))
  returning id into v_tx_id;

  update public.simulation_sessions
    set initial_balance = v_starting_balance,
        current_balance = v_starting_balance,
        session_net = 0,
        session_bets = 0,
        consecutive_losses = 0,
        halted_reason = null,
        active_bet = null,
        status = 'stopped',
        desired_state = 'stopped',
        worker_status = 'idle',
        config = case when p_config is null or p_config = '{}'::jsonb then config else p_config end,
        last_worker_heartbeat_at = now(),
        next_round_number = greatest(coalesce(next_round_number,1), coalesce(last_round_number,0) + 1)
  where id = p_session_id
  returning * into v_session;

  return jsonb_build_object('ok', true, 'duplicate', false, 'transaction_id', v_tx_id, 'session', to_jsonb(v_session));
end;
$$;
