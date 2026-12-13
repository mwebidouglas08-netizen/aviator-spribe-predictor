import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { roundMoney, nowIso, isPlainObject } from "./utils.js";

const MAX_TRANSACTIONS = 20000;
const MAX_EVENTS = 5000;

function clone(value, label = "value") {
  try {
    return structuredClone(value);
  } catch (error) {
    // Never allow snapshot/response cloning to crash the process.
    console.error("[store] structuredClone failed", { label, message: error?.message || String(error) });
    try {
      return JSON.parse(JSON.stringify(value));
    } catch (jsonError) {
      console.error("[store] JSON clone fallback failed", { label, message: jsonError?.message || String(jsonError) });
      return null;
    }
  }
}

function normalizeCtx(ctx) {
  if (typeof ctx === "string") return { userId: ctx, accessToken: null };
  return ctx && ctx.userId ? ctx : { userId: "local-user", accessToken: null };
}

function emptyDb(startingBalance = 1000) {
  const sessionId = crypto.randomUUID();
  const now = nowIso();
  return {
    version: 2,
    users: {
      "local-user": { id: "local-user", email: "local@aviator-sim.local", created_at: now, updated_at: now }
    },
    sessions: {
      [sessionId]: {
        id: sessionId,
        user_id: "local-user",
        name: "Default session",
        status: "stopped",
        initial_balance: startingBalance,
        current_balance: startingBalance,
        session_net: 0,
        session_bets: 0,
        consecutive_losses: 0,
        halted_reason: null,
        active_bet: null,
        config: null,
        last_round_number: 0,
        current_round: null,
        created_at: now,
        updated_at: now
      }
    },
    transactions: [
      {
        id: crypto.randomUUID(),
        user_id: "local-user",
        session_id: sessionId,
        round_id: null,
        round_number: null,
        transaction_type: "SESSION_RESET",
        amount: null,
        credit: null,
        net: null,
        balance_after: startingBalance,
        multiplier: null,
        outcome: null,
        idempotency_key: `reset:${sessionId}:init`,
        metadata: { startingBalance },
        created_at: now
      }
    ],
    rounds: [],
    strategy_configurations: [],
    application_events: [],
    claim_events: []
  };
}

export class LocalStore {
  constructor(filePath, startingBalance = 1000) {
    this.filePath = filePath;
    this.startingBalance = startingBalance;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.db = this.#load();
  }

  #load() {
    if (!fs.existsSync(this.filePath)) {
      const db = emptyDb(this.startingBalance);
      this.#persist(db);
      return db;
    }
    const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
    if (raw && typeof raw === "object" && !raw.version && Array.isArray(raw.transactions) && ("balance" in raw)) {
      return this.#migrateLegacy(raw);
    }
    if (!raw || raw.version !== 2 || !isPlainObject(raw.sessions) || !Array.isArray(raw.transactions)) {
      throw new Error("Local store file is invalid.");
    }
    return raw;
  }

  #migrateLegacy(legacy) {
    const now = nowIso();
    const sessionId = crypto.randomUUID();
    const balance = roundMoney(Number(legacy.balance));
    const initial = roundMoney(Number(legacy.initialBalance || balance || this.startingBalance));
    const txs = (legacy.transactions || []).map((t) => ({
      id: t.id || crypto.randomUUID(),
      user_id: "local-user",
      session_id: sessionId,
      round_id: null,
      round_number: t.roundId ?? t.round_number ?? null,
      transaction_type: t.type || t.transaction_type || "UNKNOWN",
      amount: t.amount ?? null,
      credit: t.credit ?? null,
      net: t.net ?? null,
      balance_after: t.balanceAfter ?? t.balance_after ?? null,
      multiplier: t.multiplier ?? null,
      outcome: t.outcome ?? null,
      idempotency_key: t.id ? `legacy:${t.id}` : null,
      metadata: { ...(isPlainObject(t) ? t : {}), migrated: true },
      created_at: t.timestamp || now,
    }));
    let sessionBets = 0;
    let sessionNet = 0;
    let consecutiveLosses = 0;
    const chronological = [...txs].reverse();
    for (const t of chronological) {
      if (t.transaction_type === "BET_PLACED") sessionBets += 1;
      if (t.transaction_type === "BET_SETTLED") {
        const net = Number(t.net || 0);
        sessionNet = roundMoney(sessionNet + net);
        consecutiveLosses = net < 0 ? consecutiveLosses + 1 : 0;
      }
      if (t.transaction_type === "SESSION_RESET") { sessionBets = 0; sessionNet = 0; consecutiveLosses = 0; }
    }
    const db = {
      version: 2,
      users: { "local-user": { id: "local-user", email: "local@aviator-sim.local", created_at: now, updated_at: now } },
      sessions: {
        [sessionId]: {
          id: sessionId, user_id: "local-user", name: "Migrated session", status: "stopped",
          initial_balance: initial, current_balance: balance, session_net: sessionNet,
          session_bets: sessionBets, consecutive_losses: consecutiveLosses,
          halted_reason: null, active_bet: null, config: null, last_round_number: 0, current_round: null,
          created_at: txs.length ? txs[txs.length - 1].created_at : now, updated_at: now
        }
      },
      transactions: txs.slice(0, MAX_TRANSACTIONS),
      rounds: [],
      strategy_configurations: [],
      application_events: [{ id: crypto.randomUUID(), user_id: "local-user", session_id: sessionId, event_type: "migration", level: "info", message: "Migrated legacy ledger.json to structured local store.", metadata: { source: "legacy-ledger", transactionCount: txs.length }, created_at: now }],
      claim_events: []
    };
    try {
      const backup = this.filePath.replace(/\.json$/, ".legacy-backup.json");
      if (!fs.existsSync(backup)) fs.writeFileSync(backup, JSON.stringify(legacy, null, 2));
    } catch {}
    this.#persist(db);
    return db;
  }

  #persist(db = this.db) {
    const temp = `${this.filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(db, null, 2), { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(temp, this.filePath);
    this.db = db;
  }
  #save() { this.#persist(this.db); }

  #snapshotDb() {
    return clone(this.db, "db-snapshot");
  }
  #restoreDb(snapshot) {
    if (snapshot && typeof snapshot === "object") this.db = snapshot;
  }

  async getOrCreateDefaultSession(ctx, config) {
    const { userId } = normalizeCtx(ctx);
    const sessions = Object.values(this.db.sessions).filter((s) => s.user_id === userId);
    let session = sessions.sort((a,b) => (b.updated_at || "").localeCompare(a.updated_at || ""))[0];
    if (!session) {
      session = this.#newSession(userId, config);
      this.db.sessions[session.id] = session;
      this.#save();
    }
    if (config && !session.config) { session.config = config; session.updated_at = nowIso(); this.#save(); }
    return clone(session, 'session');
  }

  #newSession(userId, config) {
    const now = nowIso();
    const startingBalance = roundMoney(Number(config?.startingBalance ?? this.startingBalance));
    const id = crypto.randomUUID();
    return {
      id, user_id: userId, name: "Default session", status: "stopped",
      initial_balance: startingBalance, current_balance: startingBalance,
      session_net: 0, session_bets: 0, consecutive_losses: 0,
      halted_reason: null, active_bet: null, config: config ? { ...config } : null,
      last_round_number: 0, current_round: null, created_at: now, updated_at: now,
    };
  }

  async getSession(ctx, sessionId) {
    const { userId } = normalizeCtx(ctx);
    const s = this.db.sessions[sessionId];
    if (!s || s.user_id !== userId) return null;
    return clone(s, 'session');
  }

  async listSessions(ctx) {
    const { userId } = normalizeCtx(ctx);
    return Object.values(this.db.sessions).filter(s => s.user_id === userId).map(s => clone(s, 'session'));
  }

  async updateSession(ctx, sessionId, patch) {
    const { userId } = normalizeCtx(ctx);
    const s = this.db.sessions[sessionId];
    if (!s || s.user_id !== userId) throw new Error("Session not found.");
    const snapshot = this.#snapshotDb();
    try {
      Object.assign(s, patch, { updated_at: nowIso() });
      this.#save();
      return clone(s, 'session');
    } catch (error) {
      this.#restoreDb(snapshot);
      throw error;
    }
  }

  async resetSession(ctx, sessionId, config) {
    const { userId } = normalizeCtx(ctx);
    const s = this.db.sessions[sessionId];
    if (!s || s.user_id !== userId) throw new Error("Session not found.");
    if (s.active_bet && s.active_bet.status === "open") throw new Error("Cannot reset: an unresolved bet exists. Reconcile it first.");
    if (s.active_bet && s.active_bet.status === "needs_reconciliation") throw new Error("Cannot reset: unresolved bet requires reconciliation first.");
    const startingBalance = roundMoney(Number(config?.startingBalance ?? s.initial_balance ?? this.startingBalance));
    const snapshot = this.#snapshotDb();
    try {
      s.initial_balance = startingBalance;
      s.current_balance = startingBalance;
      s.session_net = 0;
      s.session_bets = 0;
      s.consecutive_losses = 0;
      s.halted_reason = null;
      s.active_bet = null;
      s.status = "stopped";
      s.current_round = null;
      s.config = config ? { ...config } : s.config;
      s.updated_at = nowIso();
      const tx = this.#tx({ user_id: userId, session_id: sessionId, round_number: null, transaction_type: "SESSION_RESET", amount: null, credit: null, net: null, balance_after: startingBalance, multiplier: null, outcome: null, idempotency_key: `reset:${sessionId}:${Date.now()}:${crypto.randomUUID()}`, metadata: { startingBalance } });
      this.#save();
      return { session: clone(s, 'session'), transaction: tx };
    } catch (error) {
      this.#restoreDb(snapshot);
      throw error;
    }
  }

  async createSession(ctx, config) {
    const { userId } = normalizeCtx(ctx);
    const snapshot = this.#snapshotDb();
    try {
      const s = this.#newSession(userId, config);
      this.db.sessions[s.id] = s;
      const tx = this.#tx({ user_id: userId, session_id: s.id, round_number: null, transaction_type: "SESSION_RESET", amount: null, credit: null, net: null, balance_after: s.initial_balance, multiplier: null, outcome: null, idempotency_key: `reset:${s.id}:init`, metadata: { startingBalance: s.initial_balance } });
      this.#save();
      return { session: clone(s, 'session'), transaction: tx };
    } catch (error) {
      this.#restoreDb(snapshot);
      throw error;
    }
  }

  #tx(row) {
    const tx = { id: crypto.randomUUID(), created_at: nowIso(), ...row };
    if (tx.idempotency_key) {
      const existing = this.db.transactions.find(t => t.user_id === tx.user_id && t.idempotency_key === tx.idempotency_key);
      if (existing) return clone(existing, 'transaction');
    }
    this.db.transactions.unshift(tx);
    if (this.db.transactions.length > MAX_TRANSACTIONS) this.db.transactions.length = MAX_TRANSACTIONS;
    return clone(tx, 'transaction');
  }

  async listTransactions(ctx, { sessionId = null, limit = 50, offset = 0, type = null, outcome = null, q = null, from = null, to = null } = {}) {
    const { userId } = normalizeCtx(ctx);
    let items = this.db.transactions.filter(t => t.user_id === userId);
    if (sessionId) items = items.filter(t => t.session_id === sessionId);
    if (type) items = items.filter(t => t.transaction_type === type);
    if (outcome) items = items.filter(t => t.outcome === outcome);
    if (q) { const needle = String(q).toLowerCase(); items = items.filter(t => JSON.stringify(t).toLowerCase().includes(needle)); }
    if (from) { const d = new Date(from).getTime(); if (Number.isFinite(d)) items = items.filter(t => new Date(t.created_at).getTime() >= d); }
    if (to) { const d = new Date(to).getTime(); if (Number.isFinite(d)) items = items.filter(t => new Date(t.created_at).getTime() <= d); }
    const total = items.length;
    return { items: items.slice(offset, offset + limit).map((item) => clone(item, 'transaction')), total, limit, offset };
  }

  async recordEvent(ctx, { sessionId = null, eventType, level = "info", message, metadata = {} }) {
    const { userId } = normalizeCtx(ctx);
    const snapshot = this.#snapshotDb();
    try {
      const event = { id: crypto.randomUUID(), user_id: userId, session_id: sessionId, event_type: eventType, level, message, metadata, created_at: nowIso() };
      this.db.application_events.unshift(event);
      if (this.db.application_events.length > MAX_EVENTS) this.db.application_events.length = MAX_EVENTS;
      this.#save();
      return clone(event, 'event');
    } catch (error) {
      this.#restoreDb(snapshot);
      throw error;
    }
  }

  async listEvents(ctx, { sessionId = null, limit = 50 } = {}) {
    const { userId } = normalizeCtx(ctx);
    let items = this.db.application_events.filter(e => e.user_id === userId);
    if (sessionId) items = items.filter(e => e.session_id === sessionId);
    return items.slice(0, limit).map((item) => clone(item, 'event'));
  }

  async placeBet(ctx, { sessionId, roundNumber, amount, cashOutAt, idempotencyKey, metadata = {} }) {
    const { userId } = normalizeCtx(ctx);
    const s = this.db.sessions[sessionId];
    if (!s || s.user_id !== userId) throw new Error("Session not found.");
    if (s.status !== "running") throw new Error("Session is not running.");
    if (s.halted_reason) throw new Error(`Session halted: ${s.halted_reason}`);
    if (s.active_bet && s.active_bet.status === "open") throw new Error("An active bet already exists for this session.");
    const amt = roundMoney(amount);
    if (!Number.isFinite(amt) || amt <= 0) throw new Error("Invalid bet amount.");
    if (amt > s.current_balance) throw new Error("Insufficient simulated balance.");
    const reserve = Number(s.config?.minBalanceReserve ?? 0);
    if (roundMoney(s.current_balance - amt) < reserve) throw new Error("Minimum balance reserve would be breached.");
    if (idempotencyKey) {
      const existing = this.db.transactions.find(t => t.user_id === userId && t.idempotency_key === idempotencyKey);
      if (existing) return { duplicate: true, transaction: clone(existing, 'transaction'), session: clone(s, 'session') };
    }
    const snapshot = this.#snapshotDb();
    try {
      const newBalance = roundMoney(s.current_balance - amt);
      const tx = this.#tx({ user_id: userId, session_id: sessionId, round_number: roundNumber, transaction_type: "BET_PLACED", amount: amt, credit: null, net: null, balance_after: newBalance, multiplier: null, outcome: null, idempotency_key: idempotencyKey || null, metadata: { ...metadata, cashOutAt, simulated: true } });
      s.current_balance = newBalance;
      s.session_bets += 1;
      s.active_bet = { roundNumber, amount: amt, cashOutAt, placedAt: nowIso(), transactionId: tx.id, status: "open" };
      s.updated_at = nowIso();
      this.#save();
      return { duplicate: false, transaction: tx, session: clone(s, 'session') };
    } catch (error) {
      this.#restoreDb(snapshot);
      throw error;
    }
  }

  async settleBet(ctx, { sessionId, roundNumber, outcome, multiplier = null, idempotencyKey, metadata = {} }) {
    const { userId } = normalizeCtx(ctx);
    const s = this.db.sessions[sessionId];
    if (!s || s.user_id !== userId) throw new Error("Session not found.");
    const bet = s.active_bet;
    if (!bet || bet.status !== "open") throw new Error("No active bet to settle.");
    if (Number(bet.roundNumber) !== Number(roundNumber)) throw new Error("Active bet round mismatch.");
    if (!["WIN", "LOSS"].includes(outcome)) throw new Error("Invalid outcome.");
    if (idempotencyKey) {
      const existing = this.db.transactions.find(t => t.user_id === userId && t.idempotency_key === idempotencyKey);
      if (existing) return { duplicate: true, transaction: clone(existing, 'transaction'), session: clone(s, 'session') };
    }
    const amount = roundMoney(bet.amount);
    let credit = 0, net = 0, m = null;
    if (outcome === "WIN") {
      m = Number(multiplier);
      if (!Number.isFinite(m) || m <= 0) throw new Error("Win settlement requires multiplier.");
      credit = roundMoney(amount * m); net = roundMoney(credit - amount);
    } else { credit = 0; net = roundMoney(-amount); m = null; }
    const newBalance = roundMoney(s.current_balance + credit);
    const newNet = roundMoney(s.session_net + net);
    const newConsec = net < 0 ? (s.consecutive_losses + 1) : 0;
    const maxLoss = Number(s.config?.maxSessionLoss ?? 100);
    const maxProfit = Number(s.config?.maxSessionProfit ?? 200);
    const maxConsec = Number(s.config?.maxConsecutiveLosses ?? 5);
    let halt = s.halted_reason;
    if (newNet <= -maxLoss) halt = "Session loss limit reached.";
    else if (newNet >= maxProfit) halt = "Session profit target reached.";
    else if (newConsec >= maxConsec) halt = "Maximum consecutive losses reached.";
    const snapshot = this.#snapshotDb();
    try {
      const tx = this.#tx({ user_id: userId, session_id: sessionId, round_number: roundNumber, transaction_type: "BET_SETTLED", amount, credit, net, balance_after: newBalance, multiplier: m, outcome, idempotency_key: idempotencyKey || null, metadata: { ...metadata, simulated: true, cashOutAt: bet.cashOutAt } });
      s.current_balance = newBalance; s.session_net = newNet; s.consecutive_losses = newConsec; s.active_bet = null; s.halted_reason = halt;
      if (halt) s.status = "halted";
      s.updated_at = nowIso();
      this.#save();
      return { duplicate: false, transaction: tx, session: clone(s, 'session'), haltedReason: halt };
    } catch (error) {
      this.#restoreDb(snapshot);
      throw error;
    }
  }

  async recordRound(ctx, { sessionId, roundNumber, crashMultiplier, phase, startedAt, endedAt, metadata = {} }) {
    const { userId } = normalizeCtx(ctx);
    const existing = this.db.rounds.find(r => r.session_id === sessionId && r.round_number === roundNumber);
    if (existing) {
      Object.assign(existing, { crash_multiplier: crashMultiplier ?? existing.crash_multiplier, phase, ended_at: endedAt ?? existing.ended_at, metadata: { ...existing.metadata, ...metadata } });
      this.#save(); return clone(existing, 'transaction');
    }
    const row = { id: crypto.randomUUID(), session_id: sessionId, user_id: userId, round_number: roundNumber, crash_multiplier: crashMultiplier, phase, started_at: startedAt || nowIso(), ended_at: endedAt || null, metadata, created_at: nowIso() };
    this.db.rounds.unshift(row);
    if (this.db.rounds.length > 5000) this.db.rounds.length = 5000;
    const s = this.db.sessions[sessionId];
    if (s && s.user_id === userId) { s.last_round_number = Math.max(s.last_round_number || 0, Number(roundNumber) || 0); s.updated_at = nowIso(); }
    this.#save(); return clone(row, 'row');
  }

  async listRounds(ctx, { sessionId, limit = 50 } = {}) {
    const { userId } = normalizeCtx(ctx);
    return this.db.rounds.filter(r => r.user_id === userId && (!sessionId || r.session_id === sessionId)).slice(0, limit).map((item) => clone(item, 'round'));
  }

  async saveStrategyConfig(ctx, { strategyName, configuration, isActive = true }) {
    const { userId } = normalizeCtx(ctx);
    if (isActive) { for (const c of this.db.strategy_configurations) if (c.user_id === userId) c.is_active = false; }
    const row = { id: crypto.randomUUID(), user_id: userId, strategy_name: strategyName, configuration, is_active: isActive, created_at: nowIso(), updated_at: nowIso() };
    this.db.strategy_configurations.unshift(row); this.#save(); return clone(row, 'row');
  }

  async getActiveStrategyConfig(ctx) {
    const { userId } = normalizeCtx(ctx);
    const row = this.db.strategy_configurations.find(c => c.user_id === userId && c.is_active);
    return row ? clone(row, 'row') : null;
  }

  async getStats(ctx, { sessionId = null } = {}) {
    const { userId } = normalizeCtx(ctx);
    const txs = this.db.transactions.filter(t => t.user_id === userId && (!sessionId || t.session_id === sessionId));
    const settled = txs.filter(t => t.transaction_type === "BET_SETTLED");
    const wins = settled.filter(t => t.outcome === "WIN" || Number(t.net) > 0);
    const losses = settled.filter(t => t.outcome === "LOSS" || Number(t.net) < 0);
    const net = settled.reduce((a,t) => roundMoney(a + Number(t.net || 0)), 0);
    return { totalTransactions: txs.length, settledBets: settled.length, wins: wins.length, losses: losses.length, winRate: settled.length ? Math.round((wins.length / settled.length) * 100) : 0, netProfit: net };
  }

  async exportState(ctx) {
    const { userId } = normalizeCtx(ctx);
    return { sessions: await this.listSessions({ userId }), transactions: (await this.listTransactions({ userId }, { limit: 1000 })).items, events: await this.listEvents({ userId }, { limit: 200 }) };
  }

  async recordAdjustment(ctx, { sessionId, roundNumber = null, amount, credit = null, net = 0, balanceAfter, reason, metadata = {}, idempotencyKey = null }) {
    const { userId } = normalizeCtx(ctx);
    const snapshot = this.#snapshotDb();
    try {
      const tx = this.#tx({
        user_id: userId, session_id: sessionId, round_number: roundNumber,
        transaction_type: "ADJUSTMENT", amount, credit: credit ?? amount, net,
        balance_after: balanceAfter, multiplier: null, outcome: "VOIDED",
        idempotency_key: idempotencyKey || `adjustment:${sessionId}:${reason}:${roundNumber ?? "na"}`,
        metadata: { ...metadata, reason, simulated: true },
      });
      this.#save();
      return tx;
    } catch (error) {
      this.#restoreDb(snapshot);
      throw error;
    }
  }
}
