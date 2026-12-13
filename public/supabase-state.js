/*
 * Adapts the persisted /api/state payload onto the snapshot shape the existing
 * renderers already consume.
 *
 * Why an adapter instead of rewriting the renderers: the responsive redesign and
 * its 46 browser tests depend on the current DOM contract. Keeping that contract
 * and translating the persisted row into it means the entire dashboard becomes
 * database-backed without touching layout code or breaking those tests.
 *
 * Everything here is derived from authoritative rows — nothing is invented,
 * defaulted to a "running" state, or carried over from the previous render.
 */
(() => {
  function normalizeSession(raw) {
    if (!raw) return null;
    const num = (v) => (v == null ? null : Number(v));
    return {
      id: raw.id,
      status: raw.status,
      desiredState: raw.desired_state,
      workerStatus: raw.worker_status,
      name: raw.name,
      initialBalance: num(raw.initial_balance),
      currentBalance: num(raw.current_balance),
      sessionNet: num(raw.session_net),
      sessionBets: Number(raw.session_bets ?? 0),
      consecutiveLosses: Number(raw.consecutive_losses ?? 0),
      haltedReason: raw.halted_reason ?? null,
      activeBet: raw.active_bet ?? null,
      lastRoundNumber: Number(raw.last_round_number ?? 0),
      nextRoundNumber: Number(raw.next_round_number ?? 1),
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
    };
  }

  /**
   * Map SQL-derived statistics onto the names the renderers expect.
   * `settled_bets` counts BET_SETTLED ledger rows, which is the only honest
   * source for win-rate — it cannot be inflated by the UI.
   */
  function normalizeStats(raw) {
    const s = raw || {};
    const settled = Number(s.settled_bets ?? 0);
    const wins = Number(s.winning_bets ?? 0);
    const losses = Number(s.losing_bets ?? 0);
    return {
      totalTransactions: Number(s.settled_bets ?? 0),
      settledBets: settled,
      wins,
      losses,
      winRate: Number(s.win_rate_pct ?? 0),
      netProfit: Number(s.net_profit_loss ?? s.ledger_net ?? 0),
      totalStaked: Number(s.total_staked ?? 0),
      totalPayout: Number(s.total_payout ?? 0),
      avgWinningMultiplier: s.avg_winning_multiplier == null ? null : Number(s.avg_winning_multiplier),
    };
  }

  /** Latest round becomes the "current round" the live views display. */
  function currentRound(rounds) {
    if (!Array.isArray(rounds) || rounds.length === 0) {
      return { roundId: null, phase: "IDLE", multiplier: 1 };
    }
    const latest = rounds.reduce((best, r) =>
      Number(r.round_number ?? 0) > Number(best.round_number ?? 0) ? r : best, rounds[0]);
    return {
      roundId: latest.round_number ?? null,
      phase: latest.phase ?? "IDLE",
      multiplier: latest.crash_multiplier == null ? 1 : Number(latest.crash_multiplier),
      startedAt: latest.started_at,
      endedAt: latest.ended_at,
      at: latest.created_at,
    };
  }

  /**
   * Build the renderer snapshot from the API payload.
   *
   * `payload` is the server's `data` object (see api/_lib/sessions.js).
   */
  function toSnapshot(payload, previous) {
    if (!payload) return null;
    const session = normalizeSession(payload.session);
    const stats = normalizeStats(payload.stats);
    const recent = payload.recent || {};
    const rounds = Array.isArray(recent.rounds) ? recent.rounds : [];
    const events = Array.isArray(recent.events) ? recent.events : [];
    const transactions = Array.isArray(recent.transactions) ? recent.transactions : [];
    const worker = payload.worker || { state: "idle" };
    const pending = Array.isArray(payload.pendingCommands) ? payload.pendingCommands : [];
    const reconciliation = payload.reconciliation || { required: false };

    // Command state is surfaced so the UI can say "queued" rather than lie about
    // a state the worker has not reached yet.
    const inFlight = pending.find((c) => ["pending", "claimed", "running"].includes(c.status)) || null;

    return {
      mode: payload.mode || "SIMULATION_ONLY",
      source: payload.source || "supabase",
      user: payload.user || null,
      session,
      stats,
      config: payload.config || {},
      // The renderers read `snap.session.*` and a few flattened aliases.
      balance: session?.currentBalance ?? 0,
      initialBalance: session?.initialBalance ?? 0,
      round: currentRound(rounds),
      activeBet: session?.activeBet ?? null,
      risk: {
        halted: Boolean(session?.haltedReason),
        haltedReason: session?.haltedReason ?? null,
      },
      worker,
      reconciliation: {
        required: Boolean(reconciliation.required),
        reason: reconciliation.reason ?? null,
        roundNumber: reconciliation.roundNumber ?? null,
      },
      pendingCommand: inFlight
        ? { id: inFlight.id, type: inFlight.command_type, status: inFlight.status, requestedAt: inFlight.requested_at }
        : null,
      // Human-readable status line; when a command is in flight we say so.
      lastEvent: inFlight
        ? `${inFlight.command_type} queued — waiting for the worker…`
        : (events[0]?.message ?? "Ready."),
      roundHistory: rounds,
      transactions,
      events,
    };
  }

  window.SupabaseState = { toSnapshot, normalizeSession, normalizeStats, currentRound };
})();
