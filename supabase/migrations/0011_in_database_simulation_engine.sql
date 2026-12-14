-- ============================================================================
-- 0011 — in-database simulation engine
--
-- Why this exists
-- ---------------
-- Phases 1-10 shipped a complete simulation backend (sessions, leases, fencing,
-- commands, bets, transactions) and a worker (worker.js) that can drive it. The
-- production database has never executed a single round, because the worker had
-- nowhere to run: Vercel serverless functions are the wrong place for a
-- long-lived simulation loop (and are explicitly out of scope for this project).
--
-- pg_cron is available on this project and fires reliably at 5 second
-- granularity, so the loop can live inside Postgres instead. This migration
-- adds a thin scheduler-driven engine that reuses the *existing* worker RPCs
-- (worker_upsert_round, worker_place_simulated_bet, worker_settle_simulated_bet,
-- acquire/release_session_lease, worker_record_event, claim/ack command). No
-- table is created, dropped, truncated or rewritten, and no business rule is
-- reimplemented: leases, fencing and idempotency stay exactly where they were.
--
-- What is simulated here is simulated only. Nothing in this file talks to
-- Aviator, Spribe, OdiBet or any real-money service.
--
-- Safety properties
-- -----------------
--   * Every engine entry point is SECURITY DEFINER and executable by
--     service_role only. The functions are NOT reachable by anon or
--     authenticated (see the grants at the bottom), so a browser cannot tick
--     the engine or cash out on demand.
--   * The engine drives sessions through the same lease + fencing-token
--     protocol as the external worker, so worker.js remains a valid replacement
--     and the two can never write concurrently for one session.
--   * A round is only settled after the simulated multiplier has genuinely
--     passed the stored crash point. If a tick is late (the scheduler was
--     behind), the round is resolved at the crash point that was actually
--     recorded, never by guessing.
--   * The crash point is persisted the first time a round is opened, so
--     repeated ticks and a failover to worker.js agree on one outcome.
-- ============================================================================

create extension if not exists pg_cron with schema extensions;

-- ---------------------------------------------------------------------------
-- worker identity
--
-- worker_nodes has no unique constraint on (name, host) - only a primary key -
-- so ON CONFLICT cannot be used. Resolve the row explicitly instead. Each call
-- doubles as a heartbeat, which is what makes the engine visibly alive to the
-- dashboard and to `npm run worker:status`.
-- ---------------------------------------------------------------------------
create or replace function public.simulation_engine_worker_id()
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  select id into v_id
  from public.worker_nodes
  where name = 'sql-simulation-engine'
    and host = 'supabase-pg-cron'
  order by created_at asc
  limit 1;

  if v_id is not null then
    update public.worker_nodes
       set status = 'healthy',
           pid = 0,
           last_heartbeat_at = now(),
           updated_at = now()
     where id = v_id;
    return v_id;
  end if;

  insert into public.worker_nodes (name, version, host, pid, status, metadata, last_heartbeat_at)
  values ('sql-simulation-engine', '1.1.0', 'supabase-pg-cron', 0, 'healthy',
          jsonb_build_object('engine', 'pg_cron', 'simulated', true), now())
  returning id into v_id;

  return v_id;
end;
$$;

comment on function public.simulation_engine_worker_id() is
  'Registers/heartbeats the in-database simulation engine as a worker node.';

-- ---------------------------------------------------------------------------
-- crash point
--
-- Same illustrative generator as worker.js: mult = min(100, max(1, floor(
-- (0.99 / (1 - u)) * 100) / 100)) with u ~ U(0,1). This is a simulation-only
-- curve; it is not modelled on, and must not be presented as, Spribe's.
--
-- simulation_rounds.crash_multiplier is NOT NULL CHECK (>= 1) with no default,
-- so a round row cannot be inserted without a value. This helper does not
-- insert; it decides and stores the crash point for an *existing* round.
-- ---------------------------------------------------------------------------
create or replace function public.simulation_engine_crash_multiplier(p_session_id uuid, p_round_number integer)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_existing numeric;
  v_mult numeric;
begin
  select crash_multiplier into v_existing
  from public.simulation_rounds
  where session_id = p_session_id
    and round_number = p_round_number;

  -- A value above 1 was written by a previous tick (or by worker.js): honour it
  -- so the round cannot change outcome halfway through.
  if v_existing is not null and v_existing > 1 then
    return v_existing;
  end if;

  v_mult := least(100, greatest(1,
    floor((0.99 / (1 - greatest(1e-9, random()))) * 100) / 100));

  update public.simulation_rounds
     set crash_multiplier = v_mult
   where session_id = p_session_id
     and round_number = p_round_number;

  return v_mult;
end;
$$;

comment on function public.simulation_engine_crash_multiplier(uuid, integer) is
  'Chooses and persists an illustrative simulation-only crash multiplier. Stable after the first call.';

-- ---------------------------------------------------------------------------
-- command processing
--
-- Consumes queued user commands exactly as worker.js does: claim -> act -> ack.
-- Runs before the tick in the same scheduler window so a Start clicked in the
-- browser is acted on within ~5 seconds rather than waiting a full round.
--
-- claim_next_simulation_command() returns jsonb (not a row), so the command is
-- materialised with jsonb_populate_record instead of a bare select ... into.
-- ---------------------------------------------------------------------------
create or replace function public.simulation_engine_process_commands(p_max_commands integer default 10)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_worker_id uuid := public.simulation_engine_worker_id();
  v_claim jsonb;
  v_cmd public.simulation_commands%rowtype;
  v_session public.simulation_sessions%rowtype;
  v_payload jsonb;
  v_lease jsonb;
  v_done integer := 0;
  v_failed integer := 0;
  v_errors jsonb := '[]'::jsonb;
begin
  for i in 1 .. greatest(1, coalesce(p_max_commands, 10)) loop
    v_claim := public.claim_next_simulation_command(v_worker_id);

    if v_claim is null
       or v_claim->'command' is null
       or jsonb_typeof(v_claim->'command') = 'null' then
      exit;
    end if;

    v_cmd := jsonb_populate_record(null::public.simulation_commands, v_claim->'command');

    begin
      select * into v_session
      from public.simulation_sessions
      where id = v_cmd.session_id;

      if not found then
        raise exception 'Session not found';
      end if;

      v_payload := coalesce(v_cmd.payload, '{}'::jsonb);

      if v_cmd.command_type in ('START', 'RESUME') then
        -- Refuse to run a session whose previous round left an unknown outcome.
        -- Guessing here is exactly how a paper balance becomes wrong.
        if coalesce(v_session.active_bet->>'status', '') = 'needs_reconciliation' then
          raise exception 'Cannot start: unresolved bet requires reconciliation';
        end if;

        update public.simulation_sessions
           set status = 'running',
               desired_state = 'running',
               halted_reason = null,
               updated_at = now()
         where id = v_session.id;

      elsif v_cmd.command_type = 'STOP' then
        update public.simulation_sessions
           set status = 'stopped',
               desired_state = 'stopped',
               halted_reason = 'Stopped by user.',
               updated_at = now()
         where id = v_session.id;

      elsif v_cmd.command_type = 'PAUSE' then
        update public.simulation_sessions
           set status = 'paused',
               desired_state = 'paused',
               halted_reason = 'Paused by user.',
               updated_at = now()
         where id = v_session.id;

      elsif v_cmd.command_type = 'RESET' then
        v_lease := public.acquire_session_lease(v_session.id, v_worker_id, 60);

        if not coalesce((v_lease->>'ok')::boolean, false) then
          raise exception 'Could not acquire lease to reset session: %', v_lease->>'reason';
        end if;

        perform public.worker_reset_session(
          v_session.id,
          v_worker_id,
          (v_lease->>'fencing_token')::bigint,
          coalesce(v_payload->'config', '{}'::jsonb),
          format('cmd:%s:reset', v_cmd.id)
        );

        perform public.release_session_lease(
          v_session.id,
          v_worker_id,
          (v_lease->>'fencing_token')::bigint,
          'command-complete'
        );

      elsif v_cmd.command_type = 'RECONCILE' then
        v_lease := public.acquire_session_lease(v_session.id, v_worker_id, 60);

        if not coalesce((v_lease->>'ok')::boolean, false) then
          raise exception 'Could not acquire lease to reconcile session: %', v_lease->>'reason';
        end if;

        perform public.worker_void_unresolved_bet(
          v_session.id,
          v_worker_id,
          (v_lease->>'fencing_token')::bigint,
          format('reconcile:void:%s', v_cmd.id),
          'void_unresolved_bet'
        );

        perform public.release_session_lease(
          v_session.id,
          v_worker_id,
          (v_lease->>'fencing_token')::bigint,
          'command-complete'
        );

      elsif v_cmd.command_type in ('UPDATE_STRATEGY', 'UPDATE_RISK') then
        update public.simulation_sessions
           set config = coalesce(config, '{}'::jsonb)
                        || coalesce(v_payload->'config', v_payload),
               updated_at = now()
         where id = v_session.id;

      else
        raise exception 'Unsupported command type: %', v_cmd.command_type;
      end if;

      perform public.ack_simulation_command(
        v_cmd.id,
        v_worker_id,
        'COMPLETED',
        jsonb_build_object('engine', 'pg_cron', 'commandType', v_cmd.command_type),
        null
      );

      v_done := v_done + 1;

    exception
      when others then
        v_failed := v_failed + 1;
        v_errors := v_errors || jsonb_build_object('command', v_cmd.id, 'error', sqlerrm);

        -- Ack as failed so the command does not stay claimed forever and the
        -- dashboard can show a real reason instead of a spinner.
        begin
          perform public.ack_simulation_command(
            v_cmd.id,
            v_worker_id,
            'FAILED',
            jsonb_build_object('engine', 'pg_cron'),
            sqlerrm
          );
        exception when others then
          null;
        end;
    end;
  end loop;

  return jsonb_build_object(
    'ok', true,
    'workerId', v_worker_id,
    'completed', v_done,
    'failed', v_failed,
    'errors', v_errors,
    'at', now()
  );
end;
$$;

comment on function public.simulation_engine_process_commands(integer) is
  'Claims and executes queued simulation commands using the existing worker RPCs.';

-- ---------------------------------------------------------------------------
-- the tick
--
-- One pass over every session that should be running. The round lifecycle
-- mirrors worker.js exactly:
--
--   1. BETTING   round row opened via worker_upsert_round, betting window
--                elapsed, one bet placed if the session has no open bet
--   2. RUNNING   clock restarts when the phase flips; multiplier is
--                exp(elapsed/10) until it either passes the bet's cash-out
--                target (WIN) or reaches the stored crash point (LOSS)
--   3. ENDED     crash point, ended_at and next_round_number persisted
--
-- A tick that arrives "late" still resolves correctly because the crash point
-- is fixed when the round opens: an elapsed time past the crash simply means
-- the round is over, not that it should be skipped.
-- ---------------------------------------------------------------------------
create or replace function public.simulation_engine_tick(p_max_sessions integer default 10)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_worker_id uuid := public.simulation_engine_worker_id();
  v_lease_ttl constant integer := 60;
  v_session public.simulation_sessions%rowtype;
  v_config jsonb;
  v_lease jsonb;
  v_fence bigint;
  v_round_number integer;
  v_round public.simulation_rounds%rowtype;
  v_crash numeric;
  v_elapsed numeric;
  v_mult numeric;
  v_bet jsonb;
  v_target numeric;
  v_amount numeric;
  v_speed numeric;
  v_betting_window numeric;
  v_processed integer := 0;
  v_placed integer := 0;
  v_settlements integer := 0;
  v_advanced integer := 0;
  v_skipped integer := 0;
  v_errors jsonb := '[]'::jsonb;
begin
  for v_session in
    select s.*
    from public.simulation_sessions s
    where s.desired_state = 'running'
      and s.status = 'running'
      and coalesce(s.active_bet->>'status', '') <> 'needs_reconciliation'
    order by s.updated_at asc nulls first
    limit greatest(1, coalesce(p_max_sessions, 10))
  loop
    v_processed := v_processed + 1;
    v_fence := null;

    begin
      v_lease := public.acquire_session_lease(v_session.id, v_worker_id, v_lease_ttl);

      if not coalesce((v_lease->>'ok')::boolean, false) then
        -- Another engine instance (or worker.js) owns this session right now.
        v_skipped := v_skipped + 1;
        continue;
      end if;

      v_fence := (v_lease->>'fencing_token')::bigint;
      v_config := coalesce(v_session.config, '{}'::jsonb);
      v_speed := greatest(0.25, coalesce((v_config->>'simulationSpeed')::numeric, 1));

      -- Resume the round that is already in flight. Selecting by
      -- next_round_number would open a brand new round on every tick, because
      -- worker_upsert_round advances next_round_number as soon as a round is
      -- created.
      select * into v_round
      from public.simulation_rounds
      where session_id = v_session.id
        and phase in ('BETTING', 'RUNNING')
      order by round_number desc
      limit 1;

      if found then
        v_round_number := v_round.round_number;
      end if;

      -- 1. open the round if none is in flight
      if not found then
        v_round_number := greatest(coalesce(v_session.last_round_number, 0) + 1, 1);

        v_round := public.worker_upsert_round(
          v_session.id, v_worker_id, v_fence, v_round_number, 'BETTING',
          null, now(), null,
          jsonb_build_object('simulated', true, 'engine', 'pg_cron')
        );

        perform public.worker_record_event(
          v_session.id, v_worker_id, v_fence, 'round_betting', 'info',
          format('Round %s betting opened.', v_round_number),
          jsonb_build_object('roundNumber', v_round_number, 'engine', 'pg_cron'),
          v_round_number, null
        );

        v_advanced := v_advanced + 1;
        perform public.release_session_lease(v_session.id, v_worker_id, v_fence, 'tick-complete');
        continue;
      end if;

      v_crash := public.simulation_engine_crash_multiplier(v_session.id, v_round_number);

      -- 2. betting window: place exactly one bet, then start the round
      if v_round.phase = 'BETTING' then
        v_betting_window := greatest(0,
          coalesce((v_config->>'bettingWindowMs')::numeric, 5000) / 1000.0) / v_speed;
        v_elapsed := extract(epoch from (now() - v_round.started_at));

        if v_elapsed < v_betting_window then
          v_skipped := v_skipped + 1;
          perform public.release_session_lease(v_session.id, v_worker_id, v_fence, 'waiting');
          continue;
        end if;

        v_bet := v_session.active_bet;

        if v_bet is null or coalesce(v_bet->>'status', '') <> 'open' then
          v_amount := round(
            greatest(0.1, coalesce((v_config->>'betAmount')::numeric, 10))::numeric, 2);

          if v_amount <= v_session.current_balance then
            perform public.worker_place_simulated_bet(
              v_session.id, v_worker_id, v_fence, v_amount, v_round_number,
              greatest(1.01, coalesce((v_config->>'cashOutAt')::numeric, 1.8)),
              format('bet:%s:%s:place', v_session.id, v_round_number),
              jsonb_build_object('simulated', true, 'engine', 'pg_cron',
                                 'strategy', v_config->>'strategy')
            );
            v_placed := v_placed + 1;
          end if;
        end if;

        -- The running clock starts now, not when the round was created.
        v_round := public.worker_upsert_round(
          v_session.id, v_worker_id, v_fence, v_round_number, 'RUNNING',
          v_crash, now(), null,
          jsonb_build_object('simulated', true, 'engine', 'pg_cron')
        );

        perform public.worker_record_event(
          v_session.id, v_worker_id, v_fence, 'round_running', 'info',
          format('Round %s running.', v_round_number),
          jsonb_build_object('roundNumber', v_round_number, 'engine', 'pg_cron'),
          v_round_number, null
        );

        v_advanced := v_advanced + 1;
        perform public.release_session_lease(v_session.id, v_worker_id, v_fence, 'tick-complete');
        continue;
      end if;

      -- 3. running: multiplier follows worker.js's curve from the RUNNING clock
      if v_round.phase = 'RUNNING' then
        v_elapsed := extract(epoch from (now() - v_round.started_at));
        v_mult := least(100, greatest(1, round(exp(v_elapsed / 10.0)::numeric, 2)));

        v_bet := null;
        select s.active_bet into v_bet
        from public.simulation_sessions s
        where s.id = v_session.id;

        if v_bet is not null
           and coalesce(v_bet->>'status', '') = 'open'
           and coalesce((v_bet->>'roundNumber')::int, -1) = v_round_number then

          v_target := coalesce((v_bet->>'cashOutAt')::numeric, null);

          -- Cash out only while the multiplier is still below the crash point.
          if v_target is not null and v_mult >= v_target and v_target < v_crash then
            perform public.worker_settle_simulated_bet(
              v_session.id, v_worker_id, v_fence, v_round_number, 'WIN', v_target,
              format('bet:%s:%s:settle', v_session.id, v_round_number),
              jsonb_build_object('simulated', true, 'engine', 'pg_cron', 'autoCashOut', true)
            );

            v_settlements := v_settlements + 1;

            perform public.worker_record_event(
              v_session.id, v_worker_id, v_fence, 'bet_settled', 'info',
              format('Paper cash-out at %sx.', round(v_target, 2)),
              jsonb_build_object('roundNumber', v_round_number, 'outcome', 'WIN',
                                 'multiplier', v_target, 'engine', 'pg_cron'),
              v_round_number, null
            );

            v_bet := null;
          end if;
        end if;

        if v_mult < v_crash then
          -- Round is still climbing; settle the bet later.
          update public.simulation_sessions
             set last_worker_heartbeat_at = now(),
                 updated_at = now()
           where id = v_session.id;

          v_advanced := v_advanced + 1;
          perform public.release_session_lease(v_session.id, v_worker_id, v_fence, 'tick-complete');
          continue;
        end if;

        -- The multiplier reached the stored crash point: the round is over.
        if v_bet is not null
           and coalesce(v_bet->>'status', '') = 'open'
           and coalesce((v_bet->>'roundNumber')::int, -1) = v_round_number then
          perform public.worker_settle_simulated_bet(
            v_session.id, v_worker_id, v_fence, v_round_number, 'LOSS', null,
            format('bet:%s:%s:settle', v_session.id, v_round_number),
            jsonb_build_object('simulated', true, 'engine', 'pg_cron', 'crashAt', v_crash)
          );

          v_settlements := v_settlements + 1;

          perform public.worker_record_event(
            v_session.id, v_worker_id, v_fence, 'bet_settled', 'info',
            format('Round %s crashed at %sx before cash-out.', v_round_number, round(v_crash, 2)),
            jsonb_build_object('roundNumber', v_round_number, 'outcome', 'LOSS',
                               'crashAt', v_crash, 'engine', 'pg_cron'),
            v_round_number, null
          );
        end if;
      end if;

      -- 4. end the round (also covers a round that was already past its crash)
      perform public.worker_upsert_round(
        v_session.id, v_worker_id, v_fence, v_round_number, 'ENDED',
        v_crash, v_round.started_at, now(),
        jsonb_build_object('simulated', true, 'engine', 'pg_cron')
      );

      perform public.worker_record_event(
        v_session.id, v_worker_id, v_fence, 'round_ended', 'info',
        format('Round %s ended at %sx.', v_round_number, round(v_crash, 2)),
        jsonb_build_object('roundNumber', v_round_number, 'crashAt', v_crash, 'engine', 'pg_cron'),
        v_round_number, null
      );

      update public.simulation_sessions
         set last_round_number = greatest(coalesce(last_round_number, 0), v_round_number),
             next_round_number  = greatest(coalesce(next_round_number, 1), v_round_number + 1),
             last_worker_heartbeat_at = now(),
             updated_at = now()
       where id = v_session.id;

      v_advanced := v_advanced + 1;
      perform public.release_session_lease(v_session.id, v_worker_id, v_fence, 'tick-complete');

    exception
      when others then
        -- One bad session must never stop the others from running.
        v_errors := v_errors || jsonb_build_object('session', v_session.id, 'error', sqlerrm);

        begin
          if v_fence is not null then
            perform public.release_session_lease(v_session.id, v_worker_id, v_fence, 'tick-error');
          end if;
        exception when others then
          null;
        end;
    end;
  end loop;

  return jsonb_build_object(
    'ok', true,
    'workerId', v_worker_id,
    'processed', v_processed,
    'advanced', v_advanced,
    'placed', v_placed,
    'settlements', v_settlements,
    'skipped', v_skipped,
    'errors', v_errors,
    'at', now()
  );
end;
$$;

comment on function public.simulation_engine_tick(integer) is
  'Advances every running simulation session by one step. Simulated paper trading only.';

-- ---------------------------------------------------------------------------
-- privileges
--
-- service_role (and the postgres owner that pg_cron runs as) only. anon and
-- authenticated must never be able to tick the engine or settle a bet.
-- ---------------------------------------------------------------------------
revoke all on function public.simulation_engine_worker_id() from public, anon, authenticated;
revoke all on function public.simulation_engine_crash_multiplier(uuid, integer) from public, anon, authenticated;
revoke all on function public.simulation_engine_process_commands(integer) from public, anon, authenticated;
revoke all on function public.simulation_engine_tick(integer) from public, anon, authenticated;

grant execute on function public.simulation_engine_worker_id() to service_role, postgres;
grant execute on function public.simulation_engine_crash_multiplier(uuid, integer) to service_role, postgres;
grant execute on function public.simulation_engine_process_commands(integer) to service_role, postgres;
grant execute on function public.simulation_engine_tick(integer) to service_role, postgres;

-- ---------------------------------------------------------------------------
-- scheduling
--
-- pg_cron accepts the interval form "5 seconds". Both jobs are re-created
-- idempotently: cron.unschedule() raises when the job is absent, so each call
-- is wrapped in a guard instead of failing the migration on a fresh project.
--
-- Commands run first so a Start click takes effect before the tick reads state.
-- ---------------------------------------------------------------------------
do $$
begin
  begin
    perform cron.unschedule('simulation_engine_process_commands');
  exception when others then
    null;
  end;

  begin
    perform cron.unschedule('simulation_engine_tick');
  exception when others then
    null;
  end;
end;
$$;

select cron.schedule(
  'simulation_engine_process_commands',
  '5 seconds',
  $job$ select public.simulation_engine_process_commands(10) $job$
);

select cron.schedule(
  'simulation_engine_tick',
  '5 seconds',
  $job$ select public.simulation_engine_tick(10) $job$
);
