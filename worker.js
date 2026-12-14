import crypto from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { env, hasSupabaseAdmin } from "./src/env.js";
import { DEFAULT_CONFIG, validateConfig } from "./src/config.js";
import { SimulatedGameConnector } from "./src/simulator.js";
import { evaluateRisk, normalizeSessionConfig, planLeaseSlices } from "./src/worker-core.js";
import { LocalWorkerCoordinationStore } from "./src/worker-coordination.js";
import { roundMoney, nowIso, sleep } from "./src/utils.js";

const WORKER_NAME = process.env.WORKER_NAME || `aviator-worker-${process.pid}`;
const WORKER_VERSION = process.env.WORKER_VERSION || "2.0.0";
const POLL_MS = Math.max(500, Number(process.env.WORKER_POLL_MS || 1000));
const HEARTBEAT_MS = Math.max(2000, Number(process.env.WORKER_HEARTBEAT_MS || 5000));
const LEASE_TTL_SECONDS = Math.max(15, Number(process.env.WORKER_LEASE_TTL_SECONDS || 30));
const COMMAND_LIMIT = Math.max(1, Number(process.env.WORKER_COMMAND_LIMIT || 10));
const SESSION_SCAN_LIMIT = Math.max(1, Number(process.env.WORKER_SESSION_SCAN_LIMIT || 20));
const LOCAL_COORDINATION_FILE = process.env.WORKER_COORDINATION_FILE || "./data/worker-coordination.json";

function log(level, message, meta = {}) {
  const line = JSON.stringify({ ts: nowIso(), level, worker: WORKER_NAME, message, ...meta });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

function resolveLocalPath(p) {
  if (!p) return p;
  if (p.match(/^[A-Za-z]:[\\/]/) || p.startsWith("\\\\")) return p;
  return new URL(p, new URL(`file://${process.cwd().replace(/\\/g, "/")}/`)).pathname.replace(/^\/([A-Za-z]:)/, "$1");
}

class SupabaseWorkerStore {
  constructor() {
    if (!hasSupabaseAdmin()) throw new Error("Supabase admin env vars required for worker.");
    this.db = createClient(env.supabaseUrl, env.supabaseServiceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
  }
  async registerWorker(input) { const { data, error } = await this.db.rpc("worker_register", { p_name: input.name, p_version: input.version, p_host: input.host, p_pid: input.pid, p_metadata: input.metadata || {} }); if (error) throw error; return data; }
  async heartbeatWorker(workerId, input = {}) { const { data, error } = await this.db.rpc("worker_heartbeat", { p_worker_id: workerId, p_status: input.status || "healthy", p_metadata: input.metadata || {} }); if (error) throw error; return data; }
  async expireStaleLeases() { const { data, error } = await this.db.rpc("worker_expire_stale_leases"); if (error) throw error; return data; }
  async claimNextCommand(workerId) { const { data, error } = await this.db.rpc("claim_next_simulation_command", { p_worker_id: workerId }); if (error) throw error; return data; }
  async ackCommand(commandId, workerId, status, result = {}, errorMessage = null) { const { data, error } = await this.db.rpc("ack_simulation_command", { p_command_id: commandId, p_worker_id: workerId, p_status: status.toUpperCase(), p_result: result, p_error_message: errorMessage }); if (error) throw error; return data; }
  async acquireLease(sessionId, workerId, ttlSeconds) { const { data, error } = await this.db.rpc("acquire_session_lease", { p_session_id: sessionId, p_worker_id: workerId, p_ttl_seconds: ttlSeconds }); if (error) throw error; return data; }
  async renewLease(sessionId, workerId, fencingToken, ttlSeconds) { const { data, error } = await this.db.rpc("renew_session_lease", { p_session_id: sessionId, p_worker_id: workerId, p_fencing_token: fencingToken, p_ttl_seconds: ttlSeconds }); if (error) throw error; return data; }
  async releaseLease(sessionId, workerId, fencingToken, reason) { const { data, error } = await this.db.rpc("release_session_lease", { p_session_id: sessionId, p_worker_id: workerId, p_fencing_token: fencingToken, p_reason: reason }); if (error) throw error; return data; }
  async getSession(sessionId) { const { data, error } = await this.db.from("simulation_sessions").select("*").eq("id", sessionId).maybeSingle(); if (error) throw error; return data; }
  async patchSession(sessionId, workerId, fencingToken, patch) { const { data, error } = await this.db.rpc("worker_apply_session_patch", { p_session_id: sessionId, p_worker_id: workerId, p_fencing_token: fencingToken, p_patch: patch, p_expected_status: null }); if (error) throw error; return data; }
  async upsertRound(sessionId, workerId, fencingToken, round) { const { data, error } = await this.db.rpc("worker_upsert_round", { p_session_id: sessionId, p_worker_id: workerId, p_fencing_token: fencingToken, p_round_number: round.roundNumber, p_phase: round.phase, p_crash_multiplier: round.crashMultiplier ?? null, p_started_at: round.startedAt ?? null, p_ended_at: round.endedAt ?? null, p_metadata: round.metadata || {} }); if (error) throw error; return data; }
  async recordEvent(sessionId, workerId, fencingToken, event) { const { data, error } = await this.db.rpc("worker_record_event", { p_session_id: sessionId, p_worker_id: workerId, p_fencing_token: fencingToken, p_event_type: event.eventType, p_level: event.level || "info", p_message: event.message, p_payload: event.payload || {}, p_round_number: event.roundNumber ?? null, p_command_id: event.commandId ?? null }); if (error) throw error; return data; }
  async placeBet(sessionId, workerId, fencingToken, input) { const { data, error } = await this.db.rpc("worker_place_simulated_bet", { p_session_id: sessionId, p_worker_id: workerId, p_fencing_token: fencingToken, p_amount: input.amount, p_round_number: input.roundNumber, p_multiplier_target: input.cashOutAt, p_idempotency_key: input.idempotencyKey, p_metadata: input.metadata || {} }); if (error) throw error; return data; }
  async settleBet(sessionId, workerId, fencingToken, input) { const { data, error } = await this.db.rpc("worker_settle_simulated_bet", { p_session_id: sessionId, p_worker_id: workerId, p_fencing_token: fencingToken, p_round_number: input.roundNumber, p_outcome: input.outcome, p_multiplier: input.multiplier ?? null, p_idempotency_key: input.idempotencyKey, p_metadata: input.metadata || {} }); if (error) throw error; return data; }
  async markReconciliation(sessionId, workerId, fencingToken, reason) { const { data, error } = await this.db.rpc("worker_mark_bet_reconciliation_required", { p_session_id: sessionId, p_worker_id: workerId, p_fencing_token: fencingToken, p_reason: reason }); if (error) throw error; return data; }
  async voidUnresolvedBet(sessionId, workerId, fencingToken, idempotencyKey, reason) { const { data, error } = await this.db.rpc("worker_void_unresolved_bet", { p_session_id: sessionId, p_worker_id: workerId, p_fencing_token: fencingToken, p_idempotency_key: idempotencyKey, p_reason: reason || "void_unresolved_bet" }); if (error) throw error; return data; }
  async resetSession(sessionId, workerId, fencingToken, config, idempotencyKey) { const { data, error } = await this.db.rpc("worker_reset_session", { p_session_id: sessionId, p_worker_id: workerId, p_fencing_token: fencingToken, p_config: config || {}, p_idempotency_key: idempotencyKey || null }); if (error) throw error; return data; }
  async listClaimableSessions(workerId, limit = 20) { const { data, error } = await this.db.rpc("worker_claimable_sessions", { p_worker_id: workerId, p_limit: limit }); if (error) throw error; return data || []; }
}

class LocalWorkerStoreAdapter {
  constructor(filePath) { this.store = new LocalWorkerCoordinationStore(filePath); }
  async registerWorker(input) { return this.store.registerWorker(input); }
  async heartbeatWorker(workerId, input) { return this.store.heartbeatWorker(workerId, input); }
  async expireStaleLeases() { return this.store.expireStaleLeases(); }
  async claimNextCommand(workerId) { return this.store.claimNextCommand(workerId); }
  async ackCommand(commandId, workerId, status, result, errorMessage) { return this.store.ackCommand(commandId, workerId, status, result, errorMessage); }
  async acquireLease(sessionId, workerId, ttlSeconds) { return this.store.acquireLease(sessionId, workerId, ttlSeconds); }
  async renewLease(sessionId, workerId, fencingToken, ttlSeconds) { return this.store.renewLease(sessionId, workerId, fencingToken, ttlSeconds); }
  async releaseLease(sessionId, workerId, fencingToken, reason) { return this.store.releaseLease(sessionId, workerId, fencingToken, reason); }
  async getSession(sessionId) { return this.store.getSession(sessionId); }
  async patchSession(sessionId, workerId, fencingToken, patch) { return this.store.applySessionPatch(sessionId, workerId, fencingToken, patch); }
  async upsertRound(sessionId, workerId, fencingToken, round) { return this.store.recordRound(sessionId, workerId, fencingToken, round); }
  async recordEvent(sessionId, workerId, fencingToken, event) { return this.store.recordEvent(sessionId, workerId, fencingToken, event); }
  async placeBet(sessionId, workerId, fencingToken, input) { return this.store.placeBet(sessionId, workerId, fencingToken, input); }
  async settleBet(sessionId, workerId, fencingToken, input) { return this.store.settleBet(sessionId, workerId, fencingToken, input); }
  async markReconciliation(sessionId, workerId, fencingToken, reason) { return this.store.markBetReconciliationRequired(sessionId, workerId, fencingToken, reason); }
  async voidUnresolvedBet(sessionId, workerId, fencingToken, idempotencyKey, reason) { return this.store.voidUnresolvedBet(sessionId, workerId, fencingToken, idempotencyKey, reason); }
  async resetSession(sessionId, workerId, fencingToken, config, idempotencyKey) { return this.store.resetSession(sessionId, workerId, fencingToken, config, idempotencyKey); }
  async listClaimableSessions(workerId, limit = 20) { return this.store.listClaimableSessions(workerId, limit); }
  get local() { return this.store; }
}

async function main() {
  const mode = hasSupabaseAdmin() ? "supabase" : "local";

  // A production worker must never coordinate through a local JSON file.
  //
  // The file store has no cross-process locking, no fencing tokens that survive a
  // restart, and no shared source of truth — so two workers, or a worker plus a
  // redeploy, silently corrupt each other's state and duplicate settlements.
  // Failing fast here is the only safe behaviour: an unconfigured worker should
  // be loudly broken, not quietly wrong.
  if (mode === "local" && process.env.NODE_ENV === "production") {
    log("error", "refusing to start in production without Supabase admin credentials", {
      hint: "Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY. Local JSON coordination is dev-only.",
    });
    process.exit(1);
  }

  const store = mode === "supabase"
    ? new SupabaseWorkerStore()
    : new LocalWorkerStoreAdapter(LOCAL_COORDINATION_FILE);

  const worker = await store.registerWorker({
    name: WORKER_NAME,
    version: WORKER_VERSION,
    host: process.env.HOSTNAME || "local",
    pid: process.pid,
    metadata: { mode, startedAt: nowIso() },
  });
  const workerId = worker.id;
  log("info", "worker registered", { mode, workerId, leaseTtlSeconds: LEASE_TTL_SECONDS, pollMs: POLL_MS });

  let stopping = false;
  let draining = false;
  const activeRuns = new Map(); // sessionId -> { abort: fn, promise }

  async function heartbeatLoop() {
    while (!stopping) {
      try {
        await store.heartbeatWorker(workerId, { status: draining ? "draining" : "healthy", metadata: { activeSessions: activeRuns.size, ts: nowIso() } });
        await store.expireStaleLeases();
      } catch (error) {
        log("error", "heartbeat/lease-expiry tick failed", { error: error.message });
      }
      await sleep(HEARTBEAT_MS);
    }
  }

  async function processCommand(cmd) {
    const commandId = cmd.id;
    const sessionId = cmd.session_id;
    await store.ackCommand(commandId, workerId, "running", { startedBy: workerId });
    const lease = await store.acquireLease(sessionId, workerId, LEASE_TTL_SECONDS);
    if (!lease.ok) {
      await store.ackCommand(commandId, workerId, "failed", {}, `Could not acquire lease: ${lease.reason || "unknown"}`);
      return;
    }
    const fencingToken = lease.fencing_token;
    try {
      const session = await store.getSession(sessionId);
      if (!session) throw new Error("Session not found");
      const config = normalizeSessionConfig(session);
      const commandType = cmd.command_type;
      const payload = cmd.payload || {};

      if (commandType === "START" || commandType === "RESUME") {
        if (session.active_bet?.status === "needs_reconciliation") throw new Error("Cannot start: unresolved bet requires reconciliation.");
        if (session.halted_reason && !["Stopped by user.", "Paused by user.", "Paused after restart. Resume explicitly.", "Paused after worker lease expiry. Resume explicitly."].includes(session.halted_reason)) {
          throw new Error(`Reset or create a new session before restarting: ${session.halted_reason}`);
        }
        await store.patchSession(sessionId, workerId, fencingToken, { status: "running", desired_state: "running", halted_reason: null, worker_status: "running", config });
        await store.recordEvent(sessionId, workerId, fencingToken, { eventType: "session_started", level: "info", message: "Simulation started by command.", payload: { commandId, commandType }, commandId });
        await store.ackCommand(commandId, workerId, "completed", { status: "running" });
        // run loop in background (leased)
        if (!activeRuns.has(sessionId)) {
          const controller = { stop: false };
          const p = runSessionLoop({ store, workerId, sessionId, fencingToken, controller })
            .catch((e) => log("error", "session loop failed", { sessionId, error: e.message }))
            .finally(() => { if (activeRuns.get(sessionId)?.controller === controller) activeRuns.delete(sessionId); });
          activeRuns.set(sessionId, { controller, promise: p });
        }
        return;
      }

      if (commandType === "STOP") {
        await stopActiveRun(sessionId, "Stopped by user.");
        await store.patchSession(sessionId, workerId, fencingToken, { status: "stopped", desired_state: "stopped", halted_reason: "Stopped by user.", worker_status: "idle" });
        await store.recordEvent(sessionId, workerId, fencingToken, { eventType: "session_stopped", level: "info", message: "Simulation stopped by command.", payload: { commandId }, commandId });
        await store.ackCommand(commandId, workerId, "completed", { status: "stopped" });
        return;
      }

      if (commandType === "PAUSE") {
        await stopActiveRun(sessionId, "Paused by user.");
        await store.patchSession(sessionId, workerId, fencingToken, { status: "paused", desired_state: "paused", halted_reason: "Paused by user.", worker_status: "idle" });
        await store.recordEvent(sessionId, workerId, fencingToken, { eventType: "session_paused", level: "info", message: "Simulation paused by command.", payload: { commandId }, commandId });
        await store.ackCommand(commandId, workerId, "completed", { status: "paused" });
        return;
      }

      if (commandType === "RESET") {
        await stopActiveRun(sessionId, "Reset by user.");
        const nextConfig = payload.config ? validateConfig({ ...DEFAULT_CONFIG, ...config, ...payload.config }) : config;
        await store.resetSession(sessionId, workerId, fencingToken, nextConfig, `cmd:${commandId}:reset`);
        await store.recordEvent(sessionId, workerId, fencingToken, { eventType: "session_reset", level: "info", message: "Session reset by command.", payload: { commandId }, commandId });
        await store.ackCommand(commandId, workerId, "completed", { status: "stopped" });
        return;
      }

      if (commandType === "UPDATE_STRATEGY" || commandType === "UPDATE_RISK") {
        if (session.status === "running" || activeRuns.has(sessionId)) throw new Error("Stop the simulation before changing settings.");
        const merged = validateConfig({ ...DEFAULT_CONFIG, ...config, ...(payload.config || payload || {}) });
        await store.patchSession(sessionId, workerId, fencingToken, { config: merged });
        await store.recordEvent(sessionId, workerId, fencingToken, { eventType: "config_updated", level: "info", message: "Configuration updated by command.", payload: { commandId, config: merged }, commandId });
        await store.ackCommand(commandId, workerId, "completed", { config: merged });
        return;
      }

      if (commandType === "RECONCILE") {
        if (session.status === "running" || activeRuns.has(sessionId)) throw new Error("Stop the simulation before reconciling.");
        const action = payload.action === "void" ? "void" : "void";
        if (action !== "void") throw new Error("Unsupported reconciliation action.");
        const bet = session.active_bet;
        if (!bet || bet.status !== "needs_reconciliation") throw new Error("No unresolved bet to reconcile.");
        const idem = `reconcile:void:${sessionId}:${bet.roundNumber ?? "na"}:${bet.transactionId ?? "na"}`;
        await store.voidUnresolvedBet(sessionId, workerId, fencingToken, idem, "void_unresolved_bet");
        await store.ackCommand(commandId, workerId, "completed", { reconciled: true, action });
        return;
      }

      throw new Error(`Unsupported command type: ${commandType}`);
    } catch (error) {
      log("warn", "command failed", { commandId, sessionId, error: error.message });
      try { await store.recordEvent(sessionId, workerId, fencingToken, { eventType: "command_error", level: "error", message: error.message, payload: { commandId, commandType: cmd.command_type }, commandId }); } catch {}
      await store.ackCommand(commandId, workerId, "failed", {}, error.message).catch(() => {});
    } finally {
      // Release if we are not actively running this session loop.
      if (!activeRuns.has(sessionId)) {
        await store.releaseLease(sessionId, workerId, fencingToken, "command-complete").catch(() => {});
      }
    }
  }

  async function stopActiveRun(sessionId, reason) {
    const run = activeRuns.get(sessionId);
    if (run) {
      run.controller.stop = true;
      run.controller.reason = reason;
      try { await run.promise; } catch {}
      activeRuns.delete(sessionId);
    }
  }

  async function runSessionLoop({ store, workerId, sessionId, fencingToken, controller }) {
    log("info", "session loop started", { sessionId, fencingToken });
    let localFence = fencingToken;
    try {
      while (!controller.stop && !stopping) {
        const renewed = await store.renewLease(sessionId, workerId, localFence, LEASE_TTL_SECONDS);
        if (!renewed.ok) { log("warn", "lease renewal failed, stopping loop", { sessionId, reason: renewed.reason }); return; }
        const session = await store.getSession(sessionId);
        if (!session) return;
        if (session.desired_state !== "running") return;
        if (session.status === "halted" || session.status === "stopped" || session.status === "paused") return;
        if (session.active_bet?.status === "needs_reconciliation") return;
        if (session.active_bet?.status === "open") {
          // Recovery: unresolved open bet from crashed mid-flight execution.
          await store.markReconciliation(sessionId, workerId, localFence, "Worker recovered session with unresolved open bet; settlement outcome unknown.");
          return;
        }

        const config = normalizeSessionConfig(session);
        const roundNumber = Math.max(Number(session.next_round_number || 1), Number(session.last_round_number || 0) + 1);
        await executeOneRound({ store, workerId, sessionId, fencingToken: localFence, config, roundNumber, controller });
      }
    } finally {
      // mark paused/stopped state is already persisted by command handlers; only release lease.
      await store.releaseLease(sessionId, workerId, localFence, controller.stop ? (controller.reason || "stopped") : "loop-exit").catch(() => {});
      log("info", "session loop ended", { sessionId, fencingToken: localFence, stop: controller.stop, reason: controller.reason || null });
    }
  }

  // Lease-aware sleep. Long blocking waits (betting window up to 15s / speed 0.25 = 60s,
  // plus the inter-round pause) outlive the default 30s lease TTL. Without renewing during
  // the wait the lease expires, a second worker can claim the session mid-flight, and the
  // session ends up with duplicate or conflicting rounds. Renew in slices of TTL/3 instead.
  async function leaseAwareSleep(ms, { store, sessionId, workerId, fencingToken, controller }) {
    const { sliceMs } = planLeaseSlices(ms, LEASE_TTL_SECONDS);
    let remaining = Math.max(0, Number(ms) || 0);
    while (remaining > 0) {
      if (controller?.stop || stopping) break;
      const chunk = Math.min(remaining, sliceMs);
      await sleep(chunk);
      remaining -= chunk;
      if (remaining <= 0 || controller?.stop || stopping) break;
      const renewed = await store.renewLease(sessionId, workerId, fencingToken, LEASE_TTL_SECONDS);
      if (!renewed || !renewed.ok) return { ok: false, reason: renewed?.reason || "lease_renewal_failed" };
    }
    return { ok: true };
  }

  async function executeOneRound({ store, workerId, sessionId, fencingToken, config, roundNumber, controller }) {
    const startedAt = nowIso();
    const crashAt = (() => {
      // Use local illustrative generator (not Spribe). Persisted as part of round record.
      const buf = crypto.randomBytes(4);
      const u = Math.max(1e-9, buf.readUInt32BE(0) / 4294967296);
      return Math.min(100, Math.max(1, Math.floor((0.99 / (1 - u)) * 100) / 100));
    })();

    await store.patchSession(sessionId, workerId, fencingToken, { last_round_number: roundNumber, next_round_number: roundNumber + 1, worker_status: "running" });
    await store.upsertRound(sessionId, workerId, fencingToken, { roundNumber, phase: "BETTING", crashMultiplier: null, startedAt, endedAt: null, metadata: { simulated: true } });
    await store.recordEvent(sessionId, workerId, fencingToken, { eventType: "round_betting", level: "info", message: `Round ${roundNumber} betting opened.`, payload: { roundNumber }, roundNumber });

    // betting window (keeps the lease alive for slow-speed / long-window configs)
    const bettingWait = await leaseAwareSleep(
      Math.max(50, Number(config.bettingWindowMs || 5000) / Math.max(0.25, Number(config.simulationSpeed || 1))),
      { store, sessionId, workerId, fencingToken, controller }
    );
    if (!bettingWait.ok) {
      // Do not write with a stale fence. The successor worker owns this session now.
      log("warn", "lease lost during betting window; abandoning round", { sessionId, roundNumber, reason: bettingWait.reason });
      return;
    }

    // re-check control state
    let session = await store.getSession(sessionId);
    if (!session || session.desired_state !== "running" || controller.stop || stopping) {
      await store.upsertRound(sessionId, workerId, fencingToken, { roundNumber, phase: "STOPPED", crashMultiplier: null, startedAt, endedAt: nowIso(), metadata: { simulated: true, reason: "stopped" } });
      return;
    }

    // place bet if strategy/risk allows (authoritative risk check at execution)
    const risk = evaluateRisk(session, config, config.betAmount);
    let betPlaced = false;
    let bet = null;
    if (risk.allowed) {
      const strategy = new (await import("./src/strategy.js")).StrategyEngine(config);
      const decision = strategy.decide({ roundId: roundNumber, balance: session.current_balance, risk, config });
      if (decision.action === "BET") {
        const stake = roundMoney(decision.amount);
        const execRisk = evaluateRisk(session, config, stake);
        if (execRisk.allowed) {
          const placeKey = `bet:${sessionId}:${roundNumber}:place`;
          const placed = await store.placeBet(sessionId, workerId, fencingToken, { roundNumber, amount: stake, cashOutAt: decision.cashOutAt, idempotencyKey: placeKey, metadata: { strategy: config.strategy, simulated: true, decisionRationale: decision.decisionRationale } });
          betPlaced = !placed.duplicate;
          session = await store.getSession(sessionId);
          bet = session?.active_bet;
          if (betPlaced) {
            await store.recordEvent(sessionId, workerId, fencingToken, { eventType: "bet_placed", level: "info", message: `Paper bet accepted: ${stake.toFixed(2)} at target ${Number(decision.cashOutAt).toFixed(2)}x (round ${roundNumber}).`, payload: { roundNumber, amount: stake, cashOutAt: decision.cashOutAt, transactionId: placed.transaction_id }, roundNumber });
          }
        } else {
          await store.recordEvent(sessionId, workerId, fencingToken, { eventType: "risk_blocked", level: "warn", message: `Bet blocked by risk manager: ${execRisk.reason}`, payload: { roundNumber, reason: execRisk.reason }, roundNumber });
          if (["Maximum bets per session reached.", "Maximum consecutive losses reached.", "Session loss limit reached.", "Session profit target reached.", "Minimum balance reserve would be breached.", "Insufficient simulated balance."].includes(execRisk.reason)) {
            await store.patchSession(sessionId, workerId, fencingToken, { status: "halted", desired_state: "halted", halted_reason: execRisk.reason, worker_status: "idle" });
            return;
          }
        }
      } else {
        await store.recordEvent(sessionId, workerId, fencingToken, { eventType: "bet_skipped", level: "info", message: `Bet skipped: ${decision.reason}`, payload: { roundNumber, reason: decision.reason }, roundNumber });
      }
    } else {
      await store.recordEvent(sessionId, workerId, fencingToken, { eventType: "risk_blocked", level: "info", message: `Bet blocked: ${risk.reason}`, payload: { roundNumber, reason: risk.reason }, roundNumber });
      if (["Maximum bets per session reached.", "Maximum consecutive losses reached.", "Session loss limit reached.", "Session profit target reached.", "Minimum balance reserve would be breached.", "Insufficient simulated balance."].includes(risk.reason)) {
        await store.patchSession(sessionId, workerId, fencingToken, { status: "halted", desired_state: "halted", halted_reason: risk.reason, worker_status: "idle" });
        return;
      }
    }

    await store.upsertRound(sessionId, workerId, fencingToken, { roundNumber, phase: "RUNNING", crashMultiplier: null, startedAt, endedAt: null, metadata: { simulated: true } });
    await store.recordEvent(sessionId, workerId, fencingToken, { eventType: "round_running", level: "info", message: `Round ${roundNumber} running.`, payload: { roundNumber }, roundNumber });

    // simulate multiplier progression until cashout or crash
    const tickMs = Math.max(50, Number(config.tickMs || 100));
    const speed = Math.max(0.25, Number(config.simulationSpeed || 1));
    const started = Date.now();
    let settled = false;
    // Whether the multiplier actually reached crashAt. If the loop exits for any
    // other reason (shutdown, stop, state change, lease loss) the round was
    // interrupted: its true outcome was never observed, so it must not be settled.
    let crashed = false;
    while (!controller.stop && !stopping) {
      const renewed = await store.renewLease(sessionId, workerId, fencingToken, LEASE_TTL_SECONDS);
      if (!renewed.ok) {
        // Do NOT guess outcome. If bet is open, mark reconciliation.
        const fresh = await store.getSession(sessionId);
        if (fresh?.active_bet?.status === "open" && Number(fresh.active_bet.roundNumber) === roundNumber) {
          try { await store.markReconciliation(sessionId, workerId, fencingToken, "Lease lost during in-flight round; settlement outcome unknown."); } catch {}
        }
        return;
      }
      session = await store.getSession(sessionId);
      if (!session || session.desired_state !== "running") { controller.stop = true; controller.reason = "state-changed"; break; }
      const elapsed = Date.now() - started;
      const raw = Math.exp(elapsed / 10000);
      if (raw >= crashAt) { crashed = true; break; } // genuine crash at crashAt
      const multiplier = Math.round(raw * 100) / 100;
      const activeBet = session.active_bet;
      if (!settled && activeBet && activeBet.status === "open" && Number(activeBet.roundNumber) === roundNumber && multiplier >= Number(activeBet.cashOutAt)) {
        const settleKey = `bet:${sessionId}:${roundNumber}:settle`;
        const settledResult = await store.settleBet(sessionId, workerId, fencingToken, { roundNumber, outcome: "WIN", multiplier, idempotencyKey: settleKey, metadata: { simulated: true } });
        settled = true;
        await store.recordEvent(sessionId, workerId, fencingToken, { eventType: "bet_settled", level: "info", message: `Paper cash-out at ${Number(multiplier).toFixed(2)}x.`, payload: { roundNumber, outcome: "WIN", multiplier, transactionId: settledResult.transaction_id, net: settledResult.net }, roundNumber });
        const after = await store.getSession(sessionId);
        if (after?.halted_reason) {
          await store.patchSession(sessionId, workerId, fencingToken, { status: "halted", desired_state: "halted", worker_status: "idle" });
          await store.recordEvent(sessionId, workerId, fencingToken, { eventType: "session_halted", level: "warn", message: `Halted: ${after.halted_reason}`, payload: { roundNumber, reason: after.halted_reason }, roundNumber });
        }
        // continue to round end for realistic round lifecycle
      }
      await sleep(Math.max(20, tickMs / speed));
    }

    // crash/end
    session = await store.getSession(sessionId);
    const activeBet = session?.active_bet;
    const interruptedBet = Boolean(session && activeBet && activeBet.status === "open" && Number(activeBet.roundNumber) === roundNumber);

    if (interruptedBet && !crashed) {
      // The round was cut short (worker shutdown, stop, lease loss). We never saw
      // whether the bet would have cashed out, so settling it as a loss would be a
      // fabricated result. Park it for explicit reconciliation instead; the
      // dashboard shows this state and the user resolves it.
      const reason = controller.stop ? (controller.reason || "Round interrupted.") : "Round interrupted before outcome was known.";
      try {
        await store.markReconciliation(sessionId, workerId, fencingToken, reason);
        await store.recordEvent(sessionId, workerId, fencingToken, {
          eventType: "reconciliation_required", level: "warn",
          message: `Round ${roundNumber} interrupted; outcome unknown, reconciliation required.`,
          payload: { roundNumber, reason }, roundNumber
        });
      } catch (error) {
        log("error", "failed to mark interrupted round for reconciliation", { sessionId, roundNumber, error: error.message });
      }
      // "ERROR" is the only phase the schema allows for a round that did not reach a
      // real crash (BETTING/RUNNING/ENDED/STOPPED/ERROR). It is also the honest label:
      // the round errored out, it did not end. Note simulation_rounds.crash_multiplier
      // is NOT NULL-able in effect (defaults to 1, CHECK >= 1), so `interrupted` in
      // metadata is the flag that marks this round as not having a real outcome.
      await store.upsertRound(sessionId, workerId, fencingToken, { roundNumber, phase: "ERROR", crashMultiplier: null, startedAt, endedAt: nowIso(), metadata: { simulated: true, interrupted: true, reason } }).catch(() => {});
      return;
    }

    if (session && activeBet && activeBet.status === "open" && Number(activeBet.roundNumber) === roundNumber) {
      const settleKey = `bet:${sessionId}:${roundNumber}:settle`;
      const settledResult = await store.settleBet(sessionId, workerId, fencingToken, { roundNumber, outcome: "LOSS", multiplier: null, idempotencyKey: settleKey, metadata: { simulated: true, crashAt } });
      await store.recordEvent(sessionId, workerId, fencingToken, { eventType: "bet_settled", level: "info", message: `Round ${roundNumber} crashed before cash-out.`, payload: { roundNumber, outcome: "LOSS", crashAt, transactionId: settledResult.transaction_id, net: settledResult.net }, roundNumber });
      session = await store.getSession(sessionId);
      if (session?.halted_reason) {
        await store.patchSession(sessionId, workerId, fencingToken, { status: "halted", desired_state: "halted", worker_status: "idle" });
        await store.recordEvent(sessionId, workerId, fencingToken, { eventType: "session_halted", level: "warn", message: `Halted: ${session.halted_reason}`, payload: { roundNumber, reason: session.halted_reason }, roundNumber });
      }
    }

    await store.upsertRound(sessionId, workerId, fencingToken, { roundNumber, phase: "ENDED", crashMultiplier: crashAt, startedAt, endedAt: nowIso(), metadata: { simulated: true } });
    await store.recordEvent(sessionId, workerId, fencingToken, { eventType: "round_ended", level: "info", message: `Round ${roundNumber} ended at ${Number(crashAt).toFixed(2)}x.`, payload: { roundNumber, crashAt }, roundNumber });
    await leaseAwareSleep(
      Math.max(100, 1800 / Math.max(0.25, Number(config.simulationSpeed || 1))),
      { store, sessionId, workerId, fencingToken, controller }
    );
  }

  const heartbeat = heartbeatLoop().catch((e) => log("error", "heartbeat loop crashed", { error: e.message }));

  async function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    draining = true;
    log("warn", "shutdown requested", { signal, activeSessions: activeRuns.size });
    try { await store.heartbeatWorker(workerId, { status: "draining", metadata: { signal } }); } catch {}
    for (const [sessionId, run] of activeRuns) {
      run.controller.stop = true;
      run.controller.reason = `Worker shutdown (${signal})`;
      try { await run.promise; } catch {}
      activeRuns.delete(sessionId);
    }
    try { await store.heartbeatWorker(workerId, { status: "stopped", metadata: { signal, stoppedAt: nowIso() } }); } catch (e) { log("error", "failed to mark worker stopped", { error: e.message }); }
    log("info", "worker stopped", { signal });
    process.exit(0);
  }

  process.on("SIGINT", () => { void shutdown("SIGINT"); });
  process.on("SIGTERM", () => { void shutdown("SIGTERM"); });

  // Main poll loop
  while (!stopping) {
    try {
      if (!draining) {
        for (let i = 0; i < COMMAND_LIMIT; i++) {
          const claimed = await store.claimNextCommand(workerId);
          const cmd = claimed?.command;
          if (!cmd) break;
          await processCommand(cmd);
        }
        // Resume sessions that desire running but have no active loop (restart recovery).
        const sessions = await store.listClaimableSessions(workerId, SESSION_SCAN_LIMIT);
        for (const s of sessions) {
          if (stopping || draining) break;
          if (activeRuns.has(s.id)) continue;
          if (s.desired_state !== "running") continue;
          const lease = await store.acquireLease(s.id, workerId, LEASE_TTL_SECONDS);
          if (!lease.ok) continue;
          const fencingToken = lease.fencing_token;
          const fresh = await store.getSession(s.id);
          if (!fresh) { await store.releaseLease(s.id, workerId, fencingToken, "missing-session").catch(() => {}); continue; }
          if (fresh.active_bet?.status === "open") {
            await store.markReconciliation(s.id, workerId, fencingToken, "Worker recovered session with unresolved open bet; settlement outcome unknown.").catch(() => {});
            await store.releaseLease(s.id, workerId, fencingToken, "reconciliation-required").catch(() => {});
            continue;
          }
          await store.patchSession(s.id, workerId, fencingToken, { status: "running", worker_status: "running", halted_reason: fresh.halted_reason === "Paused after worker lease expiry. Resume explicitly." ? null : fresh.halted_reason }).catch(() => {});
          const controller = { stop: false };
          const p = runSessionLoop({ store, workerId, sessionId: s.id, fencingToken, controller })
            .catch((e) => log("error", "resumed session loop failed", { sessionId: s.id, error: e.message }))
            .finally(() => { if (activeRuns.get(s.id)?.controller === controller) activeRuns.delete(s.id); });
          activeRuns.set(s.id, { controller, promise: p });
        }
      }
    } catch (error) {
      log("error", "worker poll loop error", { error: error.message, stack: error.stack });
    }
    await sleep(POLL_MS);
  }

  await heartbeat;
}

main().catch((error) => {
  log("error", "worker fatal", { error: error.message, stack: error.stack });
  process.exit(1);
});

