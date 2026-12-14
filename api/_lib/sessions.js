import { ApiError, dbError } from "./context.js";

/*
 * Shared session/state helpers.
 *
 * Every function here operates on a token-scoped client, so RLS is the ownership
 * check. Where an explicit ownership predicate is also cheap we add it anyway —
 * defence in depth, never defence in place of RLS.
 *
 * Read paths only. Mutations go through RPCs or the command queue.
 */

const SESSION_FIELDS = [
  "id", "user_id", "name", "status", "desired_state", "worker_status",
  "initial_balance", "current_balance", "session_net", "session_bets",
  "consecutive_losses", "halted_reason", "active_bet", "config",
  "last_round_number", "next_round_number",
  "lease_worker_id", "lease_expires_at", "last_worker_heartbeat_at",
  "created_at", "updated_at",
].join(",");

export const DEFAULT_CONFIG = Object.freeze({
  startingBalance: 1000,
  betAmount: 10,
  cashOutAt: 1.8,
  bettingWindowMs: 5000,
  tickMs: 100,
  maxBetsPerSession: 100,
  maxSessionLoss: 100,
  maxSessionProfit: 200,
  maxConsecutiveLosses: 5,
  minBalanceReserve: 0,
  strategy: "fixed",
  simulationSpeed: 1,
});

export function mergeConfig(sessionConfig) {
  return { ...DEFAULT_CONFIG, ...(sessionConfig && typeof sessionConfig === "object" ? sessionConfig : {}) };
}

/**
 * Ensure the caller has a session, creating and seeding it exactly once.
 * Delegates to the SECURITY DEFINER RPC so the frontend can never choose a
 * balance that the database did not authorise.
 */
export async function ensureSession(ctx) {
  const { data, error } = await ctx.db.rpc("initialize_user_simulation", {
    p_starting_balance: DEFAULT_CONFIG.startingBalance,
  });
  if (error) throw dbError(error, "Could not initialise your simulation account.");
  if (!data?.session) throw new ApiError(500, "Account initialisation returned no session.");
  return data.session;
}

export async function listSessions(ctx) {
  const { data, error } = await ctx.db
    .from("simulation_sessions")
    .select(SESSION_FIELDS)
    .eq("user_id", ctx.user.id)
    .order("updated_at", { ascending: false });
  if (error) throw dbError(error, "Could not load your sessions.");
  return data || [];
}

/** Resolve the target session, defaulting to the caller's most recent one. */
export async function resolveSession(ctx, sessionId) {
  if (sessionId) {
    const { data, error } = await ctx.db
      .from("simulation_sessions")
      .select(SESSION_FIELDS)
      .eq("id", sessionId)
      .eq("user_id", ctx.user.id)
      .maybeSingle();
    if (error) throw dbError(error, "Could not load that session.");
    // A missing row and a row owned by somebody else are intentionally
    // indistinguishable: never confirm that another user's session exists.
    if (!data) throw new ApiError(404, "Session not found.");
    return data;
  }
  return ensureSession(ctx);
}

export async function getProfile(ctx) {
  const { data, error } = await ctx.db
    .from("profiles")
    .select("id,email,username,display_name,avatar_url,role,account_status,created_at,updated_at")
    .eq("id", ctx.user.id)
    .maybeSingle();
  if (error) throw dbError(error, "Could not load your profile.");
  return data;
}

export async function listTransactions(ctx, { sessionId = null, limit = 50, offset = 0 } = {}) {
  let query = ctx.db
    .from("transactions")
    .select("id,session_id,round_number,transaction_type,amount,credit,net,balance_after,multiplier,outcome,metadata,created_at", { count: "exact" })
    .eq("user_id", ctx.user.id)
    .order("created_at", { ascending: false })
    .range(offset, offset + Math.max(0, limit - 1));
  if (sessionId) query = query.eq("session_id", sessionId);
  const { data, error, count } = await query;
  if (error) throw dbError(error, "Could not load transactions.");
  return { items: data || [], total: count ?? 0 };
}

export async function listRounds(ctx, { sessionId = null, limit = 50 } = {}) {
  let query = ctx.db
    .from("simulation_rounds")
    .select("id,session_id,round_number,crash_multiplier,phase,started_at,ended_at,metadata,created_at")
    .eq("user_id", ctx.user.id)
    .order("round_number", { ascending: false })
    .limit(limit);
  if (sessionId) query = query.eq("session_id", sessionId);
  const { data, error } = await query;
  if (error) throw dbError(error, "Could not load rounds.");
  return data || [];
}

export async function listEvents(ctx, { sessionId = null, limit = 50 } = {}) {
  let query = ctx.db
    .from("simulation_events")
    .select("id,session_id,round_number,event_type,level,message,payload,created_at")
    .eq("user_id", ctx.user.id)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (sessionId) query = query.eq("session_id", sessionId);
  const { data, error } = await query;
  if (error) throw dbError(error, "Could not load simulation events.");
  return data || [];
}

/**
 * Derived statistics, computed from the authoritative ledger in SQL so they can
 * never drift from transaction history.
 */
export async function getStats(ctx, sessionId) {
  const { data, error } = await ctx.db
    .from("simulation_session_stats")
    .select("*")
    .eq("session_id", sessionId)
    .maybeSingle();
  if (error) throw dbError(error, "Could not load statistics.");
  if (!data) {
    return {
      session_id: sessionId, settled_bets: 0, winning_bets: 0, losing_bets: 0,
      total_staked: 0, total_payout: 0, ledger_net: 0, win_rate_pct: 0,
      avg_winning_multiplier: null,
    };
  }
  return data;
}

/** Worker liveness for this session only — no global worker state is exposed. */
// How long a driver heartbeat stays meaningful. The in-database engine ticks
// every 5 seconds and writes last_worker_heartbeat_at on each tick, so anything
// older than this means the scheduler really has stopped.
const WORKER_HEARTBEAT_TTL_MS = 60_000;

export async function workerState(ctx, session) {
  const heartbeatAt = session?.last_worker_heartbeat_at ?? null;

  if (!session?.lease_worker_id || !session?.lease_expires_at) {
    // A lease is held only while a driver is actively working a step, and the
    // in-database engine releases it between ticks. Lease state alone therefore
    // cannot say whether a driver is alive: a running session can legitimately
    // have no lease at the instant we look. Fall back to the heartbeat, which
    // the engine writes on every tick, so we never claim "idle" or "not
    // executing" while rounds are actually advancing.
    const fresh = heartbeatAt ? Date.now() - new Date(heartbeatAt).getTime() < WORKER_HEARTBEAT_TTL_MS : false;
    return {
      state: fresh ? "heartbeat" : "idle",
      workerId: null,
      leaseExpiresAt: null,
      heartbeatAt,
    };
  }

  const live = new Date(session.lease_expires_at).getTime() > Date.now();
  return {
    state: live ? "online" : "lease-expired",
    workerId: session.lease_worker_id,
    leaseExpiresAt: session.lease_expires_at,
    heartbeatAt,
  };
}

/**
 * The single dashboard payload. Authoritative state only: nothing here is
 * derived from what the browser last asked for.
 */
export async function dashboardPayload(ctx, sessionId) {
  const session = await resolveSession(ctx, sessionId);
  const [profile, stats, transactions, rounds, events, worker] = await Promise.all([
    getProfile(ctx),
    getStats(ctx, session.id),
    listTransactions(ctx, { sessionId: session.id, limit: 25 }),
    listRounds(ctx, { sessionId: session.id, limit: 20 }),
    listEvents(ctx, { sessionId: session.id, limit: 20 }),
    workerState(ctx, session),
  ]);

  const pending = await pendingCommands(ctx, session.id);
  const reconciliation = session.active_bet && session.active_bet.status === "needs_reconciliation";

  return {
    mode: "SIMULATION_ONLY",
    source: "supabase",
    user: { id: ctx.user.id, email: ctx.user.email },
    profile: profile || null,
    session,
    config: mergeConfig(session.config),
    stats,
    worker,
    reconciliation: {
      required: Boolean(reconciliation),
      reason: reconciliation ? session.active_bet.reconciliationReason ?? null : null,
      roundNumber: reconciliation ? session.active_bet.roundNumber ?? null : null,
    },
    pendingCommands: pending,
    recent: {
      transactions: transactions.items,
      rounds,
      events,
    },
    totals: { transactions: transactions.total },
  };
}

export async function pendingCommands(ctx, sessionId) {
  const { data, error } = await ctx.db
    .from("simulation_commands")
    .select("id,command_type,status,requested_at,claimed_at,completed_at,error_message")
    .eq("user_id", ctx.user.id)
    .eq("session_id", sessionId)
    .in("status", ["pending", "claimed", "running"])
    .order("requested_at", { ascending: false })
    .limit(10);
  if (error) throw dbError(error, "Could not load pending commands.");
  return data || [];
}
