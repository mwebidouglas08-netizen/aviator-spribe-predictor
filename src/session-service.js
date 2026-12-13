import { DEFAULT_CONFIG, validateConfig } from "./config.js";
import { roundMoney, nowIso } from "./utils.js";
import { StrategyEngine } from "./strategy.js";
import { SimulatedGameConnector, ROUND_PHASES } from "./simulator.js";

export class SessionService {
  constructor({ store, userId = "local-user", config = DEFAULT_CONFIG }) {
    this.store = store;
    this.userId = userId;
    this.config = validateConfig(config);
    this.strategy = new StrategyEngine(this.config);
    this.connector = new SimulatedGameConnector(this.config);
    this.session = null;
    this.botEnabled = false;
    this.history = [];
    this.lastEvent = "Ready. Simulation only.";
    this.pendingSettlements = new Set(); // idempotency guard in-memory
    this._sseClients = new Set();
    this._bound = false;
  }

  async init() {
    this.session = await this.store.getOrCreateDefaultSession(this.userId, this.config);
    // Restore config from session if present.
    if (this.session.config) {
      try { this.config = validateConfig({ ...this.config, ...this.session.config }); } catch {}
      this.strategy = new StrategyEngine(this.config);
      this.connector.updateConfig(this.config);
    }
    // Recover unresolved active bet: mark as needs_reconciliation, do not guess outcome.
    if (this.session.active_bet && this.session.active_bet.status === "open") {
      await this.#recoverUnresolvedBet("Application restarted before bet settlement.");
    }
    // Ensure halted/running status is sane after restart.
    if (this.session.status === "running") {
      // We cannot assume background continuity; pause safely.
      await this.store.updateSession(this.userId, this.session.id, { status: "paused", halted_reason: this.session.halted_reason || "Paused after restart. Resume explicitly." });
      this.session = await this.store.getSession(this.userId, this.session.id);
      await this.#log("recovery", "warn", "Session was running during restart; moved to paused for safe recovery.", { sessionId: this.session.id });
    }
    this.#bindConnector();
    return this.snapshot();
  }

  #bindConnector() {
    if (this._bound) return;
    this._bound = true;
    this.connector.on("round", (round) => {
      this.#pushHistory("round", `Round ${round.roundId} opened for betting.`, { roundId: round.roundId });
      void this.#onRoundOpen(round);
    });
    this.connector.on("phase", (evt) => {
      this.#pushHistory("phase", `Round ${evt.roundId}: ${evt.phase}.`, evt);
      if (evt.phase === ROUND_PHASES.ENDED) void this.#onRoundEnded(evt);
    });
    this.connector.on("multiplier", (evt) => {
      void this.#onMultiplier(evt);
    });
    this.connector.on("crash", (evt) => {
      this.#pushHistory("crash", `Round ${evt.roundId} ended at ${Number(evt.crashAt).toFixed(2)}x.`, { roundId: evt.roundId, crashAt: evt.crashAt });
      this.#broadcast();
    });
    this.connector.on("error_event", (evt) => {
      this.#pushHistory("error", `Simulation error: ${evt.message}`, evt);
      void this.store.recordEvent(this.userId, { sessionId: this.session?.id, eventType: "simulation_error", level: "error", message: evt.message, metadata: evt }).catch(() => {});
      this.#broadcast();
    });
  }

  async #refreshSession() {
    if (!this.session) return null;
    this.session = await this.store.getSession(this.userId, this.session.id);
    return this.session;
  }

  async #recoverUnresolvedBet(reason) {
    const bet = this.session.active_bet;
    if (!bet || bet.status !== "open") return;
    // Mark unresolved - do NOT settle as win/loss.
    const unresolved = { ...bet, status: "needs_reconciliation", reconciliationReason: reason, reconciledAt: null };
    await this.store.updateSession(this.userId, this.session.id, {
      active_bet: unresolved,
      status: "paused",
      halted_reason: "Unresolved bet requires reconciliation after interruption."
    });
    await this.store.recordEvent(this.userId, {
      sessionId: this.session.id,
      eventType: "bet_reconciliation_required",
      level: "warn",
      message: reason,
      metadata: { bet }
    });
    this.session = await this.store.getSession(this.userId, this.session.id);
    this.#pushHistory("warning", `Unresolved bet on round ${bet.roundNumber} requires reconciliation. ${reason}`);
  }

  #pushHistory(type, message, extra = {}) {
    const item = { timestamp: nowIso(), type, message, ...extra };
    this.history.unshift(item);
    if (this.history.length > 200) this.history.length = 200;
    this.lastEvent = message;
  }

  async #log(eventType, level, message, metadata = {}) {
    this.#pushHistory(eventType, message, metadata);
    try {
      await this.store.recordEvent(this.userId, { sessionId: this.session?.id, eventType, level, message, metadata });
    } catch {}
  }

  snapshot() {
    const s = this.session;
    const stats = {
      totalTransactions: 0, settledBets: 0, wins: 0, losses: 0, winRate: 0, netProfit: s?.session_net ?? 0
    };
    // Stats are filled async in fullSnapshot; keep cheap sync snapshot here.
    return {
      mode: "SIMULATION_ONLY",
      simulationDisclaimer: "Illustrative simulation only. Not connected to Aviator, Spribe, OdiBet, or any real-money service. Outcomes are not predictions.",
      botEnabled: this.botEnabled,
      session: s ? {
        id: s.id,
        status: s.status,
        initialBalance: s.initial_balance,
        currentBalance: s.current_balance,
        sessionNet: s.session_net,
        sessionBets: s.session_bets,
        consecutiveLosses: s.consecutive_losses,
        haltedReason: s.halted_reason,
        activeBet: s.active_bet,
        lastRoundNumber: s.last_round_number,
      } : null,
      balance: s?.current_balance ?? this.config.startingBalance,
      initialBalance: s?.initial_balance ?? this.config.startingBalance,
      config: this.config,
      risk: this.#riskStats(),
      round: this.connector.publicRound(),
      activeBet: s?.active_bet?.status === "open" ? s.active_bet : null,
      stats,
      history: this.history.slice(0, 30),
      lastEvent: this.lastEvent,
      health: { ok: true, store: this.store.constructor.name, timestamp: nowIso() }
    };
  }

  async fullSnapshot({ txLimit = 50, txOffset = 0, txFilters = {} } = {}) {
    await this.#refreshSession();
    const base = this.snapshot();
    const [tx, stats, events] = await Promise.all([
      this.store.listTransactions(this.userId, { sessionId: this.session?.id, limit: txLimit, offset: txOffset, ...txFilters }),
      this.store.getStats(this.userId, { sessionId: this.session?.id }),
      this.store.listEvents(this.userId, { sessionId: this.session?.id, limit: 30 }),
    ]);
    base.stats = stats;
    base.transactions = tx.items;
    base.transactionsTotal = tx.total;
    base.transactionsLimit = tx.limit;
    base.transactionsOffset = tx.offset;
    base.events = events;
    base.risk = this.#riskStats();
    base.balance = this.session?.current_balance ?? base.balance;
    base.initialBalance = this.session?.initial_balance ?? base.initialBalance;
    base.activeBet = this.session?.active_bet?.status === "open" ? this.session.active_bet : null;
    base.session = this.session ? {
      id: this.session.id,
      status: this.session.status,
      initialBalance: this.session.initial_balance,
      currentBalance: this.session.current_balance,
      sessionNet: this.session.session_net,
      sessionBets: this.session.session_bets,
      consecutiveLosses: this.session.consecutive_losses,
      haltedReason: this.session.halted_reason,
      activeBet: this.session.active_bet,
      lastRoundNumber: this.session.last_round_number,
      updatedAt: this.session.updated_at,
      createdAt: this.session.created_at,
    } : null;
    return base;
  }

  #riskStats() {
    const s = this.session;
    return {
      sessionId: s?.id ?? null,
      sessionBets: s?.session_bets ?? 0,
      sessionNet: s?.session_net ?? 0,
      consecutiveLosses: s?.consecutive_losses ?? 0,
      haltedReason: s?.halted_reason ?? null,
      maxBetsPerSession: this.config.maxBetsPerSession,
      maxSessionLoss: this.config.maxSessionLoss,
      maxSessionProfit: this.config.maxSessionProfit,
      maxConsecutiveLosses: this.config.maxConsecutiveLosses,
      minBalanceReserve: this.config.minBalanceReserve,
    };
  }

  canBet(amount) {
    const s = this.session;
    if (!s) return { allowed: false, reason: "No active session." };
    if (s.status !== "running") return { allowed: false, reason: `Session is ${s.status}.` };
    if (s.halted_reason) return { allowed: false, reason: s.halted_reason };
    if (s.active_bet && s.active_bet.status === "open") return { allowed: false, reason: "An active bet is already open." };
    if (!Number.isFinite(amount) || amount <= 0) return { allowed: false, reason: "Invalid simulated bet amount." };
    if (s.session_bets >= this.config.maxBetsPerSession) return this.#haltSyncReason("Maximum bets per session reached.");
    if (s.consecutive_losses >= this.config.maxConsecutiveLosses) return this.#haltSyncReason("Maximum consecutive losses reached.");
    if (s.session_net <= -this.config.maxSessionLoss) return this.#haltSyncReason("Session loss limit reached.");
    if (s.session_net >= this.config.maxSessionProfit) return this.#haltSyncReason("Session profit target reached.");
    if (roundMoney(s.current_balance - amount) < this.config.minBalanceReserve) return this.#haltSyncReason("Minimum balance reserve would be breached.");
    if (s.current_balance < amount) return this.#haltSyncReason("Insufficient simulated balance.");
    return { allowed: true };
  }

  #haltSyncReason(reason) {
    // Persist asynchronously via caller when possible; return blocked now.
    return { allowed: false, reason };
  }

  async #halt(reason) {
    if (!this.session) return;
    await this.store.updateSession(this.userId, this.session.id, { halted_reason: reason, status: "halted" });
    await this.#refreshSession();
    this.botEnabled = false;
    this.connector.stop(reason);
    this.#pushHistory("halt", `Halted: ${reason}`);
    await this.store.recordEvent(this.userId, { sessionId: this.session.id, eventType: "risk_halt", level: "warn", message: reason, metadata: {} }).catch(() => {});
    this.#broadcast();
  }

  async startBot() {
    await this.#refreshSession();
    const s = this.session;
    if (!s) throw new Error("No session.");
    if (s.active_bet?.status === "needs_reconciliation") {
      throw new Error("Cannot start: unresolved bet requires reconciliation.");
    }
    if (s.halted_reason && s.halted_reason !== "Stopped by user." && s.halted_reason !== "Paused after restart. Resume explicitly.") {
      throw new Error(`Reset or create a new session before restarting: ${s.halted_reason}`);
    }
    if (s.status === "running" && this.botEnabled) return this.fullSnapshot();
    // Clear stoppage reason if user-initiated stop/pause.
    await this.store.updateSession(this.userId, s.id, { status: "running", halted_reason: null });
    await this.#refreshSession();
    this.botEnabled = true;
    this.connector.updateConfig(this.config);
    this.connector.start();
    await this.#log("start", "info", "Paper-trading bot started.", { config: this.config });
    this.#broadcast();
    return this.fullSnapshot();
  }

  async stopBot(reason = "Stopped by user.") {
    this.botEnabled = false;
    this.connector.stop(reason);
    if (this.session) {
      await this.store.updateSession(this.userId, this.session.id, { status: "stopped", halted_reason: reason });
      await this.#refreshSession();
      await this.#log("stop", "info", `Bot stopped: ${reason}`, {});
    }
    this.#broadcast();
    return this.fullSnapshot();
  }

  async pauseBot(reason = "Paused by user.") {
    this.botEnabled = false;
    this.connector.stop(reason);
    if (this.session) {
      await this.store.updateSession(this.userId, this.session.id, { status: "paused", halted_reason: reason });
      await this.#refreshSession();
      await this.#log("pause", "info", `Bot paused: ${reason}`, {});
    }
    this.#broadcast();
    return this.fullSnapshot();
  }

  async resetSession() {
    if (this.botEnabled || this.connector.running) throw new Error("Stop the bot before resetting.");
    await this.#refreshSession();
    if (this.session?.active_bet?.status === "open") throw new Error("Cannot reset while a bet is open.");
    if (this.session?.active_bet?.status === "needs_reconciliation") {
      throw new Error("Cannot reset: unresolved bet requires reconciliation first.");
    }
    const result = await this.store.resetSession(this.userId, this.session.id, this.config);
    this.session = result.session;
    this.history = [];
    this.lastEvent = "Session reset.";
    this.pendingSettlements.clear();
    this.connector = new SimulatedGameConnector(this.config);
    this._bound = false;
    this.#bindConnector();
    await this.#log("reset", "info", "Simulation session reset.", { startingBalance: this.session.initial_balance });
    this.#broadcast();
    return this.fullSnapshot();
  }

  async updateConfig(input) {
    if (this.botEnabled || this.connector.running) throw new Error("Stop the simulation before changing settings.");
    const next = validateConfig(input);
    this.config = next;
    this.strategy = new StrategyEngine(this.config);
    this.connector.updateConfig(this.config);
    if (this.session) {
      await this.store.updateSession(this.userId, this.session.id, { config: this.config });
      await this.#refreshSession();
    }
    await this.store.saveStrategyConfig(this.userId, { strategyName: this.config.strategy, configuration: this.config, isActive: true }).catch(() => {});
    await this.#log("config", "info", "Configuration updated.", { config: this.config });
    this.#broadcast();
    return this.fullSnapshot();
  }

  async #onRoundOpen(round) {
    await this.#refreshSession();
    const s = this.session;
    if (!s) return;
    try {
      await this.store.recordRound(this.userId, {
        sessionId: s.id,
        roundNumber: round.roundId,
        crashMultiplier: 1,
        phase: "BETTING",
        startedAt: round.startedAt,
        endedAt: null,
        metadata: { simulated: true }
      });
    } catch {}
    if (this.botEnabled) {
      await this.#attemptBet(round.roundId);
    }
    this.#broadcast();
  }

  async #attemptBet(roundId) {
    await this.#refreshSession();
    const s = this.session;
    if (!s || !this.botEnabled) return;
    if (s.active_bet?.status === "open") return;

    const decision = this.strategy.decide({
      roundId,
      balance: s.current_balance,
      risk: this.canBet(this.config.betAmount),
      config: this.config
    });

    if (decision.action !== "BET") {
      await this.#log("risk", "info", `Bet skipped: ${decision.reason}`, { roundId, decision });
      // If risk limit is structural, halt.
      const blocked = this.canBet(this.config.betAmount);
      if (!blocked.allowed && ["Maximum bets per session reached.", "Maximum consecutive losses reached.", "Session loss limit reached.", "Session profit target reached.", "Minimum balance reserve would be breached.", "Insufficient simulated balance."].includes(blocked.reason)) {
        await this.#halt(blocked.reason);
      }
      return;
    }

    // Re-validate amount against risk manager at execution time (server-side authority).
    const riskCheck = this.canBet(decision.stakeAmount);
    if (!riskCheck.allowed) {
      await this.#log("risk", "warn", `Bet blocked by risk manager: ${riskCheck.reason}`, { roundId, decision });
      await this.#halt(riskCheck.reason);
      return;
    }

    const idempotencyKey = `bet:${s.id}:${roundId}:place`;
    try {
      const result = await this.store.placeBet(this.userId, {
        sessionId: s.id,
        roundNumber: roundId,
        amount: decision.stakeAmount,
        cashOutAt: decision.cashOutAt,
        idempotencyKey,
        metadata: { strategy: this.config.strategy, rationale: decision.decisionRationale || decision.rationale, simulated: true }
      });
      this.session = result.session;
      if (!result.duplicate) {
        await this.#log("bet", "info", `Paper bet accepted: ${roundMoney(decision.stakeAmount).toFixed(2)} at target ${Number(decision.cashOutAt).toFixed(2)}x (round ${roundId}).`, {
          roundId, amount: decision.stakeAmount, cashOutAt: decision.cashOutAt
        });
      }
    } catch (error) {
      await this.#log("error", "error", `Bet placement failed: ${error.message}`, { roundId });
      await this.#halt(error.message);
    }
    this.#broadcast();
  }

  async #onMultiplier(evt) {
    await this.#refreshSession();
    const s = this.session;
    const bet = s?.active_bet;
    if (!this.botEnabled || !bet || bet.status !== "open") return;
    if (Number(bet.roundNumber) !== Number(evt.roundId)) return;
    const multiplier = Number(evt.multiplier);
    // Update in-memory view for UI only (no DB churn per tick).
    bet.currentMultiplier = multiplier;
    if (multiplier >= Number(bet.cashOutAt)) {
      await this.#settle(evt.roundId, "WIN", multiplier);
    } else {
      // lightweight broadcast; no DB write
      this.#broadcast();
    }
  }

  async #onRoundEnded(evt) {
    await this.#refreshSession();
    const s = this.session;
    const bet = s?.active_bet;
    if (bet && bet.status === "open" && Number(bet.roundNumber) === Number(evt.roundId)) {
      await this.#settle(evt.roundId, "LOSS", null);
    }
    try {
      await this.store.recordRound(this.userId, {
        sessionId: s.id,
        roundNumber: evt.roundId,
        crashMultiplier: evt.crashAt ?? null,
        phase: "ENDED",
        startedAt: null,
        endedAt: nowIso(),
        metadata: { simulated: true }
      });
    } catch {}
    this.#broadcast();
  }

  async #settle(roundId, outcome, multiplier) {
    const key = `settle:${this.session?.id}:${roundId}`;
    if (this.pendingSettlements.has(key)) return;
    this.pendingSettlements.add(key);
    try {
      await this.#refreshSession();
      const s = this.session;
      const bet = s?.active_bet;
      if (!bet || bet.status !== "open" || Number(bet.roundNumber) !== Number(roundId)) return;
      const idempotencyKey = `bet:${s.id}:${roundId}:settle`;
      const result = await this.store.settleBet(this.userId, {
        sessionId: s.id,
        roundNumber: roundId,
        outcome,
        multiplier,
        idempotencyKey,
        metadata: { simulated: true }
      });
      this.session = result.session;
      if (!result.duplicate) {
        if (outcome === "WIN") {
          await this.#log("win", "info", `Paper cash-out at ${Number(multiplier).toFixed(2)}x. Net +${Number(result.transaction.net).toFixed(2)}.`, { roundId, multiplier, net: result.transaction.net });
        } else {
          await this.#log("loss", "info", `Round ${roundId} crashed before cash-out. Net ${Number(result.transaction.net).toFixed(2)}.`, { roundId, net: result.transaction.net });
        }
      }
      if (result.haltedReason) {
        this.botEnabled = false;
        this.connector.stop(result.haltedReason);
        await this.#log("halt", "warn", `Halted: ${result.haltedReason}`, {});
      }
    } catch (error) {
      // Do not guess outcome; mark for reconciliation if state is inconsistent.
      await this.#log("error", "error", `Settlement error: ${error.message}`, { roundId, outcome, multiplier });
      try {
        await this.#refreshSession();
        if (this.session?.active_bet?.status === "open" && Number(this.session.active_bet.roundNumber) === Number(roundId)) {
          await this.#recoverUnresolvedBet(`Settlement failed: ${error.message}`);
          this.botEnabled = false;
          this.connector.stop("Settlement error");
        }
      } catch {}
    } finally {
      this.pendingSettlements.delete(key);
      this.#broadcast();
    }
  }

  // SSE support for local server
  addSseClient(res) {
    this._sseClients.add(res);
  }
  removeSseClient(res) {
    this._sseClients.delete(res);
  }
  async #broadcast() {
    if (this._sseClients.size === 0) return;
    let payload;
    try {
      payload = `data: ${JSON.stringify(await this.fullSnapshot({ txLimit: 30 }))}\n\n`;
    } catch (error) {
      console.error("[sse] broadcast snapshot failed", { message: error?.message || String(error) });
      return;
    }
    for (const client of [...this._sseClients]) {
      if (!client || client.writableEnded || client.destroyed) {
        this._sseClients.delete(client);
        continue;
      }
      try {
        client.write(payload);
      } catch {
        this._sseClients.delete(client);
        try { client.end(); } catch {}
      }
    }
  }

  async getHealth() {
    const dbOk = Boolean(this.store && this.session);
    return {
      ok: dbOk,
      status: dbOk ? "healthy" : "degraded",
      timestamp: nowIso(),
      checks: {
        store: { ok: dbOk, type: this.store?.constructor?.name || "unknown" },
        session: { ok: Boolean(this.session), id: this.session?.id || null, status: this.session?.status || null },
        simulator: { ok: true, running: this.connector.running, round: this.connector.publicRound()?.roundId ?? null },
      },
      version: "2.0.0",
      mode: "SIMULATION_ONLY"
    };
  }

  async reconcileUnresolvedBet(action = "void") {
    await this.#refreshSession();
    const s = this.session;
    const bet = s?.active_bet;
    if (!bet || bet.status !== "needs_reconciliation") throw new Error("No unresolved bet to reconcile.");
    if (action !== "void") throw new Error("Unsupported reconciliation action.");
    // Return stake to balance (conservative manual reconciliation) and record adjustment.
    const amount = roundMoney(Number(bet.amount));
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("Invalid unresolved bet amount.");
    const newBalance = roundMoney(Number(s.current_balance) + amount);
    if (this.botEnabled || this.connector.running) throw new Error("Stop the simulation before reconciling.");
    await this.store.updateSession(this.userId, s.id, { active_bet: null, current_balance: newBalance, halted_reason: "Stopped by user.", status: "stopped" });
    if (typeof this.store.recordAdjustment === "function") {
      await this.store.recordAdjustment(this.userId, {
        sessionId: s.id,
        roundNumber: bet.roundNumber ?? null,
        amount,
        credit: amount,
        net: 0,
        balanceAfter: newBalance,
        reason: "void_unresolved_bet",
        idempotencyKey: `reconcile:void:${s.id}:${bet.roundNumber ?? "na"}:${bet.transactionId ?? "na"}`,
        metadata: { bet, simulated: true }
      });
    }
    await this.store.recordEvent(this.userId, { sessionId: s.id, eventType: "reconciliation", level: "warn", message: `Unresolved bet voided; stake ${amount.toFixed(2)} returned.`, metadata: { bet } });
    await this.#refreshSession();
    this.#pushHistory("reconciliation", `Unresolved bet voided and stake returned (${amount.toFixed(2)}).`);
    this.#broadcast();
    return this.fullSnapshot();
  }
}
