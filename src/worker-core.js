import crypto from "node:crypto";
import { roundMoney } from "./utils.js";
import { DEFAULT_CONFIG, validateConfig } from "./config.js";
import { StrategyEngine } from "./strategy.js";

export function computeDecision(session, config) {
  const strategy = new StrategyEngine(config);
  const risk = evaluateRisk(session, config, config.betAmount);
  return { decision: strategy.decide({ roundId: session.next_round_number, balance: session.current_balance, risk, config }), risk };
}

export function evaluateRisk(session, config, amount) {
  if (!session) return { allowed: false, reason: "No active session." };
  if (session.status !== "running") return { allowed: false, reason: `Session is ${session.status}.` };
  if (session.halted_reason) return { allowed: false, reason: session.halted_reason };
  if (session.active_bet && session.active_bet.status === "open") return { allowed: false, reason: "An active bet is already open." };
  if (!Number.isFinite(amount) || amount <= 0) return { allowed: false, reason: "Invalid simulated bet amount." };
  if (session.session_bets >= config.maxBetsPerSession) return { allowed: false, reason: "Maximum bets per session reached." };
  if (session.consecutive_losses >= config.maxConsecutiveLosses) return { allowed: false, reason: "Maximum consecutive losses reached." };
  if (session.session_net <= -config.maxSessionLoss) return { allowed: false, reason: "Session loss limit reached." };
  if (session.session_net >= config.maxSessionProfit) return { allowed: false, reason: "Session profit target reached." };
  if (roundMoney(session.current_balance - amount) < Number(config.minBalanceReserve || 0)) return { allowed: false, reason: "Minimum balance reserve would be breached." };
  if (session.current_balance < amount) return { allowed: false, reason: "Insufficient simulated balance." };
  return { allowed: true, reason: null };
}

export function sampleCrashPoint() {
  // ILLUSTRATIVE ONLY. Not Spribe/Aviator algorithm. Not predictive.
  const arr = new Uint32Array(1);
  crypto.webcrypto.getRandomValues(arr);
  const u = Math.max(1e-9, arr[0] / 4294967296);
  return Math.min(100, Math.max(1, Math.floor((0.99 / (1 - u)) * 100) / 100));
}

export function settleMath({ bet, config, outcome, multiplier }) {
  const amount = roundMoney(Number(bet.amount));
  let credit = 0;
  let net = 0;
  let m = null;
  if (outcome === "WIN") {
    m = Number(multiplier);
    if (!Number.isFinite(m) || m <= 0) throw new Error("Win settlement requires multiplier.");
    credit = roundMoney(amount * m);
    net = roundMoney(credit - amount);
  } else if (outcome === "LOSS") {
    credit = 0;
    net = roundMoney(-amount);
  } else {
    throw new Error("Invalid outcome.");
  }
  return { amount, credit, net, multiplier: m };
}

export function normalizeSessionConfig(session) {
  try {
    return validateConfig({ ...DEFAULT_CONFIG, ...(session?.config || {}) });
  } catch {
    return validateConfig({ ...DEFAULT_CONFIG });
  }
}

/**
 * Plan a long blocking wait into lease-renewal slices.
 *
 * The worker's betting window can be 15s at speed 0.25 (= 60s) against a default
 * 30s lease TTL. A single uninterruptible sleep lets the lease expire, so a second
 * worker can claim the session while the first is still mid-round. Renewing in
 * slices of TTL/3 keeps ownership continuous.
 *
 * Returns { sliceMs, slices } for a total of ms.
 */
export function planLeaseSlices(ms, ttlSeconds) {
  const total = Math.max(0, Math.floor(Number(ms) || 0));
  const sliceMs = Math.max(250, Math.floor((Math.max(1, Number(ttlSeconds) || 1) * 1000) / 3));
  if (total === 0) return { sliceMs, slices: 0, renewals: 0 };
  // Renewals happen *between* slices, so the last chunk needs no renewal after it.
  const slices = Math.ceil(total / sliceMs);
  return { sliceMs, slices, renewals: Math.max(0, slices - 1) };
}
