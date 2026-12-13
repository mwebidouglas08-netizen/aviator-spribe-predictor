-- 007_fix_place_bet_idempotency_order.sql
-- Forward-only repair of a genuine idempotency defect found by live testing.
--
-- DEFECT
-- public.worker_place_simulated_bet (migration 003) evaluates the state guards
-- before the idempotency lookup:
--
--     if v_session.active_bet is not null then
--       raise exception 'An active bet already exists for this session';
--     end if;
--     ...
--     select id into v_existing from public.transactions
--       where user_id = ... and idempotency_key = p_idempotency_key;
--     if found then return jsonb_build_object('duplicate', true, ...);
--
-- The first successful call sets active_bet. Any RETRY of that same call — which
-- is exactly what an at-least-once worker does after a timeout or dropped
-- connection — therefore hits the active-bet guard and raises a hard error
-- instead of being recognised as an already-applied duplicate.
--
-- Consequences if left in place:
--   * the worker treats a benign retry as a fatal command failure;
--   * a command can be marked FAILED while its bet actually succeeded, pushing
--     the session into a spurious reconciliation state;
--   * operators are tempted to "fix" it by retrying with a NEW idempotency key,
--     which would debit the stake twice.
--
-- FIX
-- Move the idempotency lookup ahead of every state guard, immediately after the
-- session row is locked. A retried request now returns the original transaction
-- id with duplicate=true and changes nothing. Signature, return shape and the
-- lease/fencing enforcement are all unchanged.
--
-- Verified live: duplicate place returns duplicate=true and the balance is
-- debited exactly once.
--
-- No schema or data change. Idempotent. simulation-only.

begin;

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

  -- Lease + fencing token must still be valid, and must remain the FIRST check:
  -- a stale worker may not even learn whether its write was applied.
  select * into v_lease from public.session_leases where session_id = p_session_id for update;
  if not found or v_lease.worker_id <> p_worker_id or v_lease.fencing_token <> p_fencing_token or v_lease.status <> 'active' or v_lease.expires_at <= now() then
    raise exception 'Lease/fencing validation failed';
  end if;

  select * into v_session from public.simulation_sessions where id = p_session_id for update;
  if not found then raise exception 'Session not found'; end if;

  -- Idempotency BEFORE any state guard. A retry of an applied bet must be
  -- reported as a duplicate, never as a new failure.
  select id into v_existing from public.transactions
    where user_id = v_session.user_id and idempotency_key = p_idempotency_key;
  if found then
    return jsonb_build_object('ok', true, 'duplicate', true, 'transaction_id', v_existing);
  end if;

  -- State guards for genuinely new bets.
  if v_session.status <> 'running' then raise exception 'Session is not running'; end if;
  if v_session.halted_reason is not null then raise exception 'Session halted: %', v_session.halted_reason; end if;
  if v_session.active_bet is not null then raise exception 'An active bet already exists for this session'; end if;
  if v_session.current_balance < p_amount then raise exception 'Insufficient simulated balance'; end if;
  if (v_session.current_balance - p_amount) < coalesce((v_session.config->>'minBalanceReserve')::numeric, 0) then
    raise exception 'Minimum balance reserve would be breached';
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

revoke all on function public.worker_place_simulated_bet(uuid,uuid,bigint,numeric,integer,numeric,text,jsonb) from public, anon, authenticated;
grant execute on function public.worker_place_simulated_bet(uuid,uuid,bigint,numeric,integer,numeric,text,jsonb) to service_role;

commit;
