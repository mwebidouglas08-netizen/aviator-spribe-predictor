-- 002_atomic_operations.sql
-- Atomic RPC helpers for bet placement and settlement.
-- These run with the caller's auth.uid() and enforce ownership.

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
security invoker
set search_path = public
as $$
declare
  v_session public.simulation_sessions%rowtype;
  v_balance numeric(14,2);
  v_new_balance numeric(14,2);
  v_tx_id uuid;
  v_existing uuid;
begin
  if p_amount is null or p_amount <= 0 then
    raise exception 'Invalid bet amount';
  end if;

  select * into v_session
  from public.simulation_sessions
  where id = p_session_id and user_id = auth.uid()
  for update;

  if not found then
    raise exception 'Session not found';
  end if;

  if v_session.status <> 'running' then
    raise exception 'Session is not running';
  end if;
  if v_session.halted_reason is not null then
    raise exception 'Session halted: %', v_session.halted_reason;
  end if;
  if v_session.active_bet is not null then
    raise exception 'An active bet already exists for this session';
  end if;
  if v_session.current_balance < p_amount then
    raise exception 'Insufficient simulated balance';
  end if;
  if (v_session.current_balance - p_amount) < coalesce((v_session.config->>'minBalanceReserve')::numeric, 0) then
    raise exception 'Minimum balance reserve would be breached';
  end if;

  if p_idempotency_key is not null then
    select id into v_existing from public.transactions
      where user_id = auth.uid() and idempotency_key = p_idempotency_key;
    if found then
      return jsonb_build_object('ok', true, 'duplicate', true, 'transaction_id', v_existing);
    end if;
  end if;

  v_balance := v_session.current_balance;
  v_new_balance := round((v_balance - p_amount)::numeric, 2);

  insert into public.transactions (
    user_id, session_id, round_number, transaction_type, amount, balance_after,
    idempotency_key, metadata
  ) values (
    auth.uid(), p_session_id, p_round_number, 'BET_PLACED', round(p_amount,2), v_new_balance,
    p_idempotency_key, coalesce(p_metadata,'{}'::jsonb)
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
      updated_at = now()
  where id = p_session_id;

  return jsonb_build_object('ok', true, 'transaction_id', v_tx_id, 'balance_after', v_new_balance);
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
security invoker
set search_path = public
as $$
declare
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
  if p_outcome not in ('WIN','LOSS') then
    raise exception 'Invalid outcome';
  end if;

  select * into v_session
  from public.simulation_sessions
  where id = p_session_id and user_id = auth.uid()
  for update;

  if not found then
    raise exception 'Session not found';
  end if;

  v_bet := v_session.active_bet;
  if v_bet is null then
    raise exception 'No active bet to settle';
  end if;
  if (v_bet->>'roundNumber')::int <> p_round_number then
    raise exception 'Active bet round mismatch';
  end if;
  if coalesce(v_bet->>'status','open') <> 'open' then
    raise exception 'Active bet is not open';
  end if;

  if p_idempotency_key is not null then
    select id into v_existing from public.transactions
      where user_id = auth.uid() and idempotency_key = p_idempotency_key;
    if found then
      return jsonb_build_object('ok', true, 'duplicate', true, 'transaction_id', v_existing);
    end if;
  end if;

  v_amount := (v_bet->>'amount')::numeric;
  if p_outcome = 'WIN' then
    if p_multiplier is null or p_multiplier <= 0 then
      raise exception 'Win settlement requires multiplier';
    end if;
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
  if v_new_net <= -v_max_loss then
    v_halt := 'Session loss limit reached.';
  elsif v_new_net >= v_max_profit then
    v_halt := 'Session profit target reached.';
  elsif v_new_consecutive >= v_max_consec then
    v_halt := 'Maximum consecutive losses reached.';
  end if;

  insert into public.transactions (
    user_id, session_id, round_number, transaction_type, amount, credit, net,
    balance_after, multiplier, outcome, idempotency_key, metadata
  ) values (
    auth.uid(), p_session_id, p_round_number, 'BET_SETTLED', v_amount, v_credit, v_net,
    v_new_balance, p_multiplier, p_outcome, p_idempotency_key, coalesce(p_metadata,'{}'::jsonb)
  ) returning id into v_tx_id;

  update public.simulation_sessions
  set current_balance = v_new_balance,
      session_net = v_new_net,
      consecutive_losses = v_new_consecutive,
      active_bet = null,
      halted_reason = v_halt,
      status = case when v_halt is not null then 'halted' else status end,
      updated_at = now()
  where id = p_session_id;

  return jsonb_build_object(
    'ok', true,
    'transaction_id', v_tx_id,
    'balance_after', v_new_balance,
    'net', v_net,
    'halted_reason', v_halt
  );
end;
$$;
