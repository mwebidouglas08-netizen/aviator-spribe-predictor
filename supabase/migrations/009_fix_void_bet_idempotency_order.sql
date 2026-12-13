-- 009_fix_void_bet_idempotency_order.sql
-- Forward-only repair of the second instance of the idempotency-ordering defect
-- (see 007 for the first, in worker_place_simulated_bet).
--
-- DEFECT
-- public.worker_void_unresolved_bet evaluates its state guard first:
--
--     v_bet := v_session.active_bet;
--     if v_bet is null or coalesce(v_bet->>'status','') <> 'needs_reconciliation' then
--       raise exception 'No unresolved bet to reconcile';
--     end if;
--     ...
--     select id into v_existing from public.transactions
--       where user_id = ... and idempotency_key = p_idempotency_key;
--
-- A successful void clears active_bet. The very next retry therefore fails the
-- guard and raises 'No unresolved bet to reconcile' instead of reporting
-- duplicate=true. For a reconciliation operation this is the worst possible
-- failure mode: the operator sees an error, cannot tell whether the stake was
-- actually returned, and is pushed toward retrying with a fresh idempotency key
-- — which would credit the stake a second time.
--
-- FIX
-- Perform the idempotency lookup immediately after the session row is locked,
-- before any state guard. A retried void now returns the original transaction id
-- with duplicate=true and changes nothing.
--
-- Ownership, lease and fencing enforcement are unchanged and still run first.
--
-- Verified live: first void returns the stake once, retry reports duplicate=true,
-- and the balance moves from 985 back to exactly 1000.
--
-- No schema or data change. Idempotent. simulation-only.

begin;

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

  -- Idempotency BEFORE the state guard: a retried reconciliation must report the
  -- original adjustment, never a spurious "nothing to reconcile" failure.
  select id into v_existing from public.transactions where user_id = v_session.user_id and idempotency_key = p_idempotency_key;
  if found then
    return jsonb_build_object('ok', true, 'duplicate', true, 'transaction_id', v_existing);
  end if;

  v_bet := v_session.active_bet;
  if v_bet is null or coalesce(v_bet->>'status','') <> 'needs_reconciliation' then
    raise exception 'No unresolved bet to reconcile';
  end if;

  v_amount := round((v_bet->>'amount')::numeric, 2);
  if v_amount <= 0 then raise exception 'Invalid unresolved bet amount'; end if;
  -- The stake was already debited when the bet was placed; returning it cannot
  -- invent a round outcome, which is why void is the only safe resolution.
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

revoke all on function public.worker_void_unresolved_bet(uuid,uuid,bigint,text,text) from public, anon, authenticated;
grant execute on function public.worker_void_unresolved_bet(uuid,uuid,bigint,text,text) to service_role;

commit;
