import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { nowIso, roundMoney } from "./utils.js";
import { DEFAULT_CONFIG, validateConfig } from "./config.js";

/**
 * Local file-backed coordination store for tests/CI (no Supabase credentials).
 * Mirrors production invariants: atomic file commits, unique command ids,
 * idempotency keys, lease fencing tokens, and explicit reconciliation on restart.
 */
export class LocalWorkerCoordinationStore {
  constructor(filePath) {
    this.filePath = filePath;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.state = this.#load();
  }

  #defaultState() {
    return { version: 1, workers: {}, sessions: {}, leases: {}, commands: [], events: [], transactions: [], rounds: [] };
  }

  #load() {
    if (!fs.existsSync(this.filePath)) {
      const s = this.#defaultState();
      this.#persist(s);
      return s;
    }
    const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
    if (!raw || raw.version !== 1) throw new Error("Invalid coordination store.");
    return raw;
  }

  #persist(state = this.state) {
    const tmp = `${this.filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, this.filePath);
    this.state = state;
  }

  #mutate(fn) {
    const clone = JSON.parse(JSON.stringify(this.state));
    const result = fn(clone);
    this.#persist(clone);
    return result;
  }

  now() { return new Date(); }
  nowIso() { return this.now().toISOString(); }

  ensureSession({ sessionId = crypto.randomUUID(), userId = "local-user", config = DEFAULT_CONFIG } = {}) {
    return this.#mutate((s) => {
      if (!s.sessions[sessionId]) {
        const startingBalance = roundMoney(Number(config.startingBalance ?? 1000));
        s.sessions[sessionId] = {
          id: sessionId, user_id: userId, status: "stopped", desired_state: "stopped", worker_status: "idle",
          initial_balance: startingBalance, current_balance: startingBalance, session_net: 0, session_bets: 0,
          consecutive_losses: 0, halted_reason: null, active_bet: null,
          config: validateConfig({ ...DEFAULT_CONFIG, ...config }),
          last_round_number: 0, next_round_number: 1,
          lease_worker_id: null, lease_fencing_token: 0, lease_expires_at: null, last_worker_heartbeat_at: null,
          created_at: this.nowIso(), updated_at: this.nowIso(),
        };
        s.transactions.push({
          id: crypto.randomUUID(), user_id: userId, session_id: sessionId, transaction_type: "SESSION_RESET",
          balance_after: startingBalance, idempotency_key: `reset:${sessionId}:init`, metadata: { startingBalance }, created_at: this.nowIso()
        });
      }
      return JSON.parse(JSON.stringify(s.sessions[sessionId]));
    });
  }

  getSession(sessionId) { const s = this.state.sessions[sessionId]; return s ? JSON.parse(JSON.stringify(s)) : null; }
  listEvents(sessionId, limit = 100) { return this.state.events.filter((e) => e.session_id === sessionId).slice(-limit).reverse().map((e) => JSON.parse(JSON.stringify(e))); }
  listCommands(sessionId) { return this.state.commands.filter((c) => c.session_id === sessionId).map((c) => JSON.parse(JSON.stringify(c))); }
  listTransactions(sessionId) { return this.state.transactions.filter((t) => t.session_id === sessionId).map((t) => JSON.parse(JSON.stringify(t))); }
  listRounds(sessionId) { return this.state.rounds.filter((r) => r.session_id === sessionId).map((r) => JSON.parse(JSON.stringify(r))); }

  registerWorker({ name, version = "2.0.0", host = "local", pid = process.pid, metadata = {} }) {
    return this.#mutate((s) => {
      const row = { id: crypto.randomUUID(), name, version, host, pid, metadata, status: "healthy", started_at: this.nowIso(), last_heartbeat_at: this.nowIso(), stopped_at: null };
      s.workers[row.id] = row;
      return row;
    });
  }

  heartbeatWorker(workerId, { status = "healthy", metadata = {} } = {}) {
    return this.#mutate((s) => {
      const w = s.workers[workerId];
      if (!w) throw new Error("Worker not found");
      w.status = status; w.last_heartbeat_at = this.nowIso(); w.metadata = { ...(w.metadata || {}), ...metadata };
      if (["stopped", "dead"].includes(status)) w.stopped_at = this.nowIso();
      return JSON.parse(JSON.stringify(w));
    });
  }

  enqueueCommand({ userId, sessionId, commandType, payload = {}, idempotencyKey }) {
    if (!idempotencyKey) throw new Error("idempotency_key required");
    return this.#mutate((s) => {
      const session = s.sessions[sessionId];
      if (!session || session.user_id !== userId) throw new Error("Session not found");
      const existing = s.commands.find((c) => c.user_id === userId && c.idempotency_key === idempotencyKey);
      if (existing) return JSON.parse(JSON.stringify(existing));
      const row = { id: crypto.randomUUID(), user_id: userId, session_id: sessionId, command_type: commandType, payload, idempotency_key: idempotencyKey, status: "pending", worker_id: null, fencing_token: null, requested_at: this.nowIso(), available_at: this.nowIso(), claimed_at: null, started_at: null, completed_at: null, error_message: null, result: {}, created_at: this.nowIso(), updated_at: this.nowIso() };
      s.commands.push(row);
      s.events.push({ id: crypto.randomUUID(), user_id: userId, session_id: sessionId, command_id: row.id, event_type: "command_enqueued", level: "info", message: `Command enqueued: ${commandType}`, payload: { commandType, idempotencyKey }, created_at: this.nowIso() });
      return JSON.parse(JSON.stringify(row));
    });
  }

  claimNextCommand(workerId) {
    return this.#mutate((s) => {
      const now = this.now();
      for (const c of s.commands) {
        if (["claimed", "running"].includes(c.status) && c.claimed_at && (now - new Date(c.claimed_at)) > 5 * 60 * 1000) {
          const lease = s.leases[c.session_id];
          const leaseActive = lease && lease.status === "active" && new Date(lease.expires_at) > now && lease.worker_id === c.worker_id;
          if (!leaseActive) { c.status = "failed"; c.error_message = "Worker lease expired before command completion"; c.completed_at = this.nowIso(); c.updated_at = this.nowIso(); }
        }
      }
      const cmd = s.commands.filter((c) => c.status === "pending" && new Date(c.available_at) <= now).sort((a, b) => a.requested_at.localeCompare(b.requested_at))[0];
      if (!cmd) return { ok: true, command: null };
      const session = s.sessions[cmd.session_id];
      if (!session) { cmd.status = "failed"; cmd.error_message = "Session not found"; cmd.completed_at = this.nowIso(); return { ok: true, command: null }; }
      const lease = s.leases[cmd.session_id];
      if (lease && lease.status === "active" && new Date(lease.expires_at) > now && lease.worker_id !== workerId) {
        cmd.available_at = new Date(now.getTime() + 2000).toISOString();
        return { ok: true, command: null, deferred: true };
      }
      cmd.status = "claimed"; cmd.worker_id = workerId; cmd.claimed_at = this.nowIso(); cmd.started_at = cmd.started_at || this.nowIso(); cmd.fencing_token = session.lease_fencing_token; cmd.updated_at = this.nowIso();
      return { ok: true, command: JSON.parse(JSON.stringify(cmd)), session: JSON.parse(JSON.stringify(session)) };
    });
  }

  ackCommand(commandId, workerId, status, result = {}, errorMessage = null) {
    const st = String(status).toLowerCase();
    if (!["running", "completed", "failed", "cancelled"].includes(st)) throw new Error("Invalid command ack status");
    return this.#mutate((s) => {
      const cmd = s.commands.find((c) => c.id === commandId);
      if (!cmd) throw new Error("Command not found");
      if (cmd.worker_id && cmd.worker_id !== workerId) throw new Error("Command owned by different worker");
      if (["completed", "failed", "cancelled"].includes(cmd.status)) return JSON.parse(JSON.stringify(cmd));
      cmd.status = st; cmd.worker_id = cmd.worker_id || workerId;
      if (st === "running") cmd.started_at = cmd.started_at || this.nowIso();
      if (["completed", "failed", "cancelled"].includes(st)) cmd.completed_at = this.nowIso();
      cmd.result = { ...(cmd.result || {}), ...result };
      if (st === "failed") cmd.error_message = errorMessage || cmd.error_message; else if (errorMessage !== null) cmd.error_message = errorMessage;
      cmd.updated_at = this.nowIso();
      s.events.push({ id: crypto.randomUUID(), user_id: cmd.user_id, session_id: cmd.session_id, command_id: cmd.id, worker_id: workerId, event_type: `command_${st}`, level: st === "failed" ? "error" : st === "cancelled" ? "warn" : "info", message: `Command ${cmd.command_type} ${st}`, payload: { commandType: cmd.command_type, status: st, error: errorMessage }, created_at: this.nowIso() });
      return JSON.parse(JSON.stringify(cmd));
    });
  }

  acquireLease(sessionId, workerId, ttlSeconds = 30) {
    return this.#mutate((s) => {
      const worker = s.workers[workerId]; if (!worker) throw new Error("Worker not found");
      if (!["starting", "healthy", "draining"].includes(worker.status)) throw new Error("Worker not eligible for lease");
      const session = s.sessions[sessionId]; if (!session) throw new Error("Session not found");
      const now = this.now();
      const expires = new Date(now.getTime() + Math.max(10, Math.min(ttlSeconds, 300)) * 1000).toISOString();
      const lease = s.leases[sessionId];
      if (lease && lease.status === "active" && new Date(lease.expires_at) > now && lease.worker_id !== workerId) {
        return { ok: false, reason: "lease_held", worker_id: lease.worker_id, expires_at: lease.expires_at, fencing_token: lease.fencing_token };
      }
      if (lease && lease.status === "active" && new Date(lease.expires_at) > now && lease.worker_id === workerId) {
        lease.renewed_at = this.nowIso(); lease.heartbeat_at = this.nowIso(); lease.expires_at = expires; lease.status = "active";
        session.lease_worker_id = workerId; session.lease_expires_at = expires; session.last_worker_heartbeat_at = this.nowIso(); session.worker_status = "running"; session.updated_at = this.nowIso();
        return { ok: true, renewed: true, worker_id: workerId, fencing_token: lease.fencing_token, expires_at: expires };
      }
      const fencingToken = Number(session.lease_fencing_token || 0) + 1;
      s.leases[sessionId] = { session_id: sessionId, user_id: session.user_id, worker_id: workerId, fencing_token: fencingToken, acquired_at: this.nowIso(), renewed_at: this.nowIso(), expires_at: expires, heartbeat_at: this.nowIso(), released_at: null, status: "active", metadata: { previous_worker_id: lease?.worker_id ?? null, previous_fencing_token: lease?.fencing_token ?? null } };
      session.lease_worker_id = workerId; session.lease_fencing_token = fencingToken; session.lease_expires_at = expires; session.last_worker_heartbeat_at = this.nowIso(); session.worker_status = "leased"; session.updated_at = this.nowIso();
      s.events.push({ id: crypto.randomUUID(), user_id: session.user_id, session_id: sessionId, worker_id: workerId, event_type: "lease_acquired", level: "info", message: "Worker acquired session lease", payload: { workerId, fencingToken, expiresAt: expires }, created_at: this.nowIso() });
      return { ok: true, renewed: false, worker_id: workerId, fencing_token: fencingToken, expires_at: expires };
    });
  }

  renewLease(sessionId, workerId, fencingToken, ttlSeconds = 30) {
    return this.#mutate((s) => {
      const lease = s.leases[sessionId]; const now = this.now();
      if (!lease) return { ok: false, reason: "lease_not_found" };
      if (lease.worker_id !== workerId || Number(lease.fencing_token) !== Number(fencingToken) || lease.status !== "active") return { ok: false, reason: "fencing_mismatch", worker_id: lease.worker_id, fencing_token: lease.fencing_token, status: lease.status };
      if (new Date(lease.expires_at) <= now) { lease.status = "expired"; return { ok: false, reason: "lease_expired" }; }
      const expires = new Date(now.getTime() + Math.max(10, Math.min(ttlSeconds, 300)) * 1000).toISOString();
      lease.renewed_at = this.nowIso(); lease.heartbeat_at = this.nowIso(); lease.expires_at = expires;
      const session = s.sessions[sessionId]; if (session) { session.lease_expires_at = expires; session.last_worker_heartbeat_at = this.nowIso(); session.lease_worker_id = workerId; }
      return { ok: true, worker_id: workerId, fencing_token: fencingToken, expires_at: expires };
    });
  }

  releaseLease(sessionId, workerId, fencingToken, reason = "released") {
    return this.#mutate((s) => {
      const lease = s.leases[sessionId];
      if (!lease) return { ok: true, released: false, reason: "not_found" };
      if (lease.worker_id !== workerId || Number(lease.fencing_token) !== Number(fencingToken)) return { ok: false, reason: "fencing_mismatch" };
      lease.status = "released"; lease.released_at = this.nowIso(); lease.heartbeat_at = this.nowIso(); lease.metadata = { ...(lease.metadata || {}), releaseReason: reason };
      const session = s.sessions[sessionId];
      if (session && Number(session.lease_fencing_token) === Number(fencingToken)) { session.lease_worker_id = null; session.lease_expires_at = null; session.worker_status = "idle"; session.last_worker_heartbeat_at = this.nowIso(); session.updated_at = this.nowIso(); }
      s.events.push({ id: crypto.randomUUID(), user_id: session?.user_id || "local-user", session_id: sessionId, worker_id: workerId, event_type: "lease_released", level: "info", message: "Worker released session lease", payload: { workerId, fencingToken, reason }, created_at: this.nowIso() });
      return { ok: true, released: true };
    });
  }

  #assertLease(s, sessionId, workerId, fencingToken) {
    const lease = s.leases[sessionId];
    if (!lease || lease.worker_id !== workerId || Number(lease.fencing_token) !== Number(fencingToken) || lease.status !== "active" || new Date(lease.expires_at) <= this.now()) throw new Error("Lease/fencing validation failed");
    const session = s.sessions[sessionId]; if (!session) throw new Error("Session not found");
    return { lease, session };
  }
  expireStaleLeases() {
    return this.#mutate((s) => {
      const now = this.now();
      let count = 0;
      for (const lease of Object.values(s.leases)) {
        if (lease.status !== "active" || new Date(lease.expires_at) > now) continue;
        lease.status = "expired"; lease.released_at = this.nowIso(); lease.metadata = { ...(lease.metadata || {}), expiredAt: this.nowIso() };
        const session = s.sessions[lease.session_id];
        if (session) {
          const hadOpenBet = session.active_bet && session.active_bet.status === "open";
          session.lease_worker_id = null; session.lease_expires_at = null; session.worker_status = "idle"; session.last_worker_heartbeat_at = this.nowIso();
          if (hadOpenBet) {
            session.active_bet = { ...session.active_bet, status: "needs_reconciliation", reconciliationReason: "Worker lease expired before settlement.", reconciledAt: null };
            session.status = "paused"; session.desired_state = "paused"; session.halted_reason = "Unresolved bet requires reconciliation after interruption.";
          } else if (session.desired_state === "running") {
            session.status = "paused"; session.desired_state = "paused"; session.halted_reason = "Paused after worker lease expiry. Resume explicitly.";
          }
          s.events.push({ id: crypto.randomUUID(), user_id: session.user_id, session_id: session.id, worker_id: lease.worker_id, event_type: "lease_expired", level: "warn", message: "Worker lease expired; session marked for safe recovery.", payload: { workerId: lease.worker_id, fencingToken: lease.fencing_token, hadOpenBet }, created_at: this.nowIso() });
        }
        count++;
      }
      return count;
    });
  }

  applySessionPatch(sessionId, workerId, fencingToken, patch) {
    return this.#mutate((s) => {
      const { session } = this.#assertLease(s, sessionId, workerId, fencingToken);
      for (const [k, v] of Object.entries(patch || {})) session[k] = v;
      session.last_worker_heartbeat_at = this.nowIso(); session.updated_at = this.nowIso(); session.lease_worker_id = workerId; session.lease_fencing_token = fencingToken;
      return JSON.parse(JSON.stringify(session));
    });
  }

  recordRound(sessionId, workerId, fencingToken, { roundNumber, phase, crashMultiplier = null, startedAt = null, endedAt = null, metadata = {} }) {
    return this.#mutate((s) => {
      const { session } = this.#assertLease(s, sessionId, workerId, fencingToken);
      let row = s.rounds.find((r) => r.session_id === sessionId && Number(r.round_number) === Number(roundNumber));
      if (row) { row.crash_multiplier = crashMultiplier ?? row.crash_multiplier; row.phase = phase; row.ended_at = endedAt ?? row.ended_at; row.metadata = { ...(row.metadata || {}), ...metadata }; }
      else { row = { id: crypto.randomUUID(), session_id: sessionId, user_id: session.user_id, round_number: roundNumber, crash_multiplier: crashMultiplier ?? 1, phase, started_at: startedAt || this.nowIso(), ended_at: endedAt, metadata, created_at: this.nowIso() }; s.rounds.push(row); }
      session.last_round_number = Math.max(Number(session.last_round_number || 0), Number(roundNumber));
      session.next_round_number = Math.max(Number(session.next_round_number || 1), Number(roundNumber) + 1);
      session.last_worker_heartbeat_at = this.nowIso(); session.updated_at = this.nowIso();
      return JSON.parse(JSON.stringify(row));
    });
  }

  recordEvent(sessionId, workerId, fencingToken, { eventType, level = "info", message, payload = {}, roundNumber = null, commandId = null }) {
    return this.#mutate((s) => {
      const { session } = this.#assertLease(s, sessionId, workerId, fencingToken);
      const idem = payload?.idempotencyKey;
      if (idem) { const existing = s.events.find((e) => e.session_id === sessionId && e.event_type === eventType && e.payload?.idempotencyKey === idem); if (existing) return JSON.parse(JSON.stringify(existing)); }
      const row = { id: crypto.randomUUID(), user_id: session.user_id, session_id: sessionId, command_id: commandId, worker_id: workerId, round_number: roundNumber, event_type: eventType, level, message, payload, created_at: this.nowIso() };
      s.events.push(row); return JSON.parse(JSON.stringify(row));
    });
  }

  placeBet(sessionId, workerId, fencingToken, { roundNumber, amount, cashOutAt, idempotencyKey, metadata = {} }) {
    if (!idempotencyKey) throw new Error("idempotency_key required");
    return this.#mutate((s) => {
      const { session } = this.#assertLease(s, sessionId, workerId, fencingToken);
      const existing = s.transactions.find((t) => t.user_id === session.user_id && t.idempotency_key === idempotencyKey);
      if (existing) return { ok: true, duplicate: true, transaction_id: existing.id };
      if (session.status !== "running") throw new Error("Session is not running");
      if (session.halted_reason) throw new Error(`Session halted: ${session.halted_reason}`);
      if (session.active_bet && session.active_bet.status === "open") throw new Error("An active bet already exists for this session");
      const amt = roundMoney(amount);
      if (!Number.isFinite(amt) || amt <= 0) throw new Error("Invalid bet amount");
      if (session.current_balance < amt) throw new Error("Insufficient simulated balance");
      const reserve = Number(session.config?.minBalanceReserve ?? 0);
      if (roundMoney(session.current_balance - amt) < reserve) throw new Error("Minimum balance reserve would be breached");
      const newBalance = roundMoney(session.current_balance - amt);
      const tx = { id: crypto.randomUUID(), user_id: session.user_id, session_id: sessionId, round_number: roundNumber, transaction_type: "BET_PLACED", amount: amt, credit: null, net: null, balance_after: newBalance, multiplier: null, outcome: null, idempotency_key: idempotencyKey, metadata: { ...metadata, workerId, fencingToken, simulated: true }, created_at: this.nowIso() };
      s.transactions.push(tx);
      session.current_balance = newBalance; session.session_bets += 1; session.active_bet = { roundNumber, amount: amt, cashOutAt, placedAt: this.nowIso(), transactionId: tx.id, status: "open" }; session.last_worker_heartbeat_at = this.nowIso(); session.updated_at = this.nowIso();
      return { ok: true, duplicate: false, transaction_id: tx.id, balance_after: newBalance };
    });
  }

  settleBet(sessionId, workerId, fencingToken, { roundNumber, outcome, multiplier = null, idempotencyKey, metadata = {} }) {
    if (!idempotencyKey) throw new Error("idempotency_key required");
    if (!["WIN", "LOSS"].includes(outcome)) throw new Error("Invalid outcome");
    return this.#mutate((s) => {
      const { session } = this.#assertLease(s, sessionId, workerId, fencingToken);
      const existing = s.transactions.find((t) => t.user_id === session.user_id && t.idempotency_key === idempotencyKey);
      if (existing) return { ok: true, duplicate: true, transaction_id: existing.id, net: existing.net, balance_after: existing.balance_after, halted_reason: session.halted_reason };
      const bet = session.active_bet;
      if (!bet) throw new Error("No active bet to settle");
      if (Number(bet.roundNumber) !== Number(roundNumber)) throw new Error("Active bet round mismatch");
      if (bet.status !== "open") throw new Error("Active bet is not open");
      const amount = roundMoney(Number(bet.amount));
      let credit = 0; let net = 0; let m = null;
      if (outcome === "WIN") { m = Number(multiplier); if (!Number.isFinite(m) || m <= 0) throw new Error("Win settlement requires multiplier"); credit = roundMoney(amount * m); net = roundMoney(credit - amount); }
      else { credit = 0; net = roundMoney(-amount); m = null; }
      const newBalance = roundMoney(session.current_balance + credit);
      const newNet = roundMoney(session.session_net + net);
      const newConsec = net < 0 ? (Number(session.consecutive_losses) + 1) : 0;
      const maxLoss = Number(session.config?.maxSessionLoss ?? 100);
      const maxProfit = Number(session.config?.maxSessionProfit ?? 200);
      const maxConsec = Number(session.config?.maxConsecutiveLosses ?? 5);
      let halt = session.halted_reason;
      if (newNet <= -maxLoss) halt = "Session loss limit reached.";
      else if (newNet >= maxProfit) halt = "Session profit target reached.";
      else if (newConsec >= maxConsec) halt = "Maximum consecutive losses reached.";
      const tx = { id: crypto.randomUUID(), user_id: session.user_id, session_id: sessionId, round_number: roundNumber, transaction_type: "BET_SETTLED", amount, credit, net, balance_after: newBalance, multiplier: m, outcome, idempotency_key: idempotencyKey, metadata: { ...metadata, workerId, fencingToken, simulated: true, cashOutAt: bet.cashOutAt }, created_at: this.nowIso() };
      s.transactions.push(tx);
      session.current_balance = newBalance; session.session_net = newNet; session.consecutive_losses = newConsec; session.active_bet = null; session.halted_reason = halt;
      if (halt) { session.status = "halted"; session.desired_state = "halted"; }
      session.last_worker_heartbeat_at = this.nowIso(); session.updated_at = this.nowIso();
      return { ok: true, duplicate: false, transaction_id: tx.id, balance_after: newBalance, net, halted_reason: halt };
    });
  }

  markBetReconciliationRequired(sessionId, workerId, fencingToken, reason) {
    return this.#mutate((s) => {
      const { session } = this.#assertLease(s, sessionId, workerId, fencingToken);
      const bet = session.active_bet;
      if (!bet || bet.status !== "open") return JSON.parse(JSON.stringify(session));
      session.active_bet = { ...bet, status: "needs_reconciliation", reconciliationReason: reason, reconciledAt: null };
      session.status = "paused"; session.desired_state = "paused"; session.halted_reason = "Unresolved bet requires reconciliation after interruption."; session.last_worker_heartbeat_at = this.nowIso(); session.updated_at = this.nowIso();
      s.events.push({ id: crypto.randomUUID(), user_id: session.user_id, session_id: sessionId, worker_id: workerId, round_number: bet.roundNumber ?? null, event_type: "bet_reconciliation_required", level: "warn", message: reason, payload: { bet: session.active_bet }, created_at: this.nowIso() });
      return JSON.parse(JSON.stringify(session));
    });
  }

  voidUnresolvedBet(sessionId, workerId, fencingToken, idempotencyKey, reason = "void_unresolved_bet") {
    if (!idempotencyKey) throw new Error("idempotency_key required");
    return this.#mutate((s) => {
      const { session } = this.#assertLease(s, sessionId, workerId, fencingToken);
      const existing = s.transactions.find((t) => t.user_id === session.user_id && t.idempotency_key === idempotencyKey);
      if (existing) return { ok: true, duplicate: true, transaction_id: existing.id, balance_after: existing.balance_after };
      const bet = session.active_bet;
      if (!bet || bet.status !== "needs_reconciliation") throw new Error("No unresolved bet to reconcile");
      const amount = roundMoney(Number(bet.amount));
      if (!Number.isFinite(amount) || amount <= 0) throw new Error("Invalid unresolved bet amount");
      const newBalance = roundMoney(Number(session.current_balance) + amount);
      const tx = { id: crypto.randomUUID(), user_id: session.user_id, session_id: sessionId, round_number: bet.roundNumber ?? null, transaction_type: "ADJUSTMENT", amount, credit: amount, net: 0, balance_after: newBalance, multiplier: null, outcome: "VOIDED", idempotency_key: idempotencyKey, metadata: { reason, bet, simulated: true, workerId, fencingToken }, created_at: this.nowIso() };
      s.transactions.push(tx);
      session.current_balance = newBalance; session.active_bet = null; session.halted_reason = "Stopped by user."; session.status = "stopped"; session.desired_state = "stopped"; session.worker_status = "idle"; session.last_worker_heartbeat_at = this.nowIso(); session.updated_at = this.nowIso();
      s.events.push({ id: crypto.randomUUID(), user_id: session.user_id, session_id: sessionId, worker_id: workerId, event_type: "reconciliation", level: "warn", message: "Unresolved bet voided; stake returned.", payload: { bet, amount, transactionId: tx.id }, created_at: this.nowIso() });
      return { ok: true, duplicate: false, transaction_id: tx.id, balance_after: newBalance };
    });
  }

  resetSession(sessionId, workerId, fencingToken, config = {}, idempotencyKey = null) {
    return this.#mutate((s) => {
      const { session } = this.#assertLease(s, sessionId, workerId, fencingToken);
      if (session.active_bet && session.active_bet.status === "open") throw new Error("Cannot reset: an unresolved bet exists. Reconcile it first.");
      if (session.active_bet && session.active_bet.status === "needs_reconciliation") throw new Error("Cannot reset: unresolved bet requires reconciliation first.");
      const startingBalance = roundMoney(Number(config?.startingBalance ?? session.initial_balance ?? 1000));
      const resetKey = idempotencyKey || `reset:${sessionId}:${Date.now()}:${crypto.randomUUID()}`;
      const existing = s.transactions.find((t) => t.user_id === session.user_id && t.idempotency_key === resetKey);
      if (existing) return { ok: true, duplicate: true, transaction_id: existing.id, session: JSON.parse(JSON.stringify(session)) };
      const tx = { id: crypto.randomUUID(), user_id: session.user_id, session_id: sessionId, transaction_type: "SESSION_RESET", balance_after: startingBalance, idempotency_key: resetKey, metadata: { startingBalance, simulated: true, workerId, fencingToken }, created_at: this.nowIso() };
      s.transactions.push(tx);
      session.initial_balance = startingBalance; session.current_balance = startingBalance; session.session_net = 0; session.session_bets = 0; session.consecutive_losses = 0; session.halted_reason = null; session.active_bet = null; session.status = "stopped"; session.desired_state = "stopped"; session.worker_status = "idle"; session.config = (config && Object.keys(config).length) ? validateConfig({ ...DEFAULT_CONFIG, ...config }) : session.config; session.last_worker_heartbeat_at = this.nowIso(); session.next_round_number = Math.max(Number(session.next_round_number || 1), Number(session.last_round_number || 0) + 1); session.updated_at = this.nowIso();
      return { ok: true, duplicate: false, transaction_id: tx.id, session: JSON.parse(JSON.stringify(session)) };
    });
  }

  listClaimableSessions(workerId, limit = 20) {
    const now = this.now();
    return Object.values(this.state.sessions).filter((s) => {
      const lease = this.state.leases[s.id];
      const leaseActive = lease && lease.status === "active" && new Date(lease.expires_at) > now;
      const owned = leaseActive && lease.worker_id === workerId;
      const expired = lease && lease.status === "active" && new Date(lease.expires_at) <= now;
      const wantsRun = s.desired_state === "running" && (!leaseActive || owned);
      return wantsRun || owned || expired;
    }).sort((a, b) => (a.updated_at || "").localeCompare(b.updated_at || "")).slice(0, limit).map((s) => JSON.parse(JSON.stringify(s)));
  }
}
