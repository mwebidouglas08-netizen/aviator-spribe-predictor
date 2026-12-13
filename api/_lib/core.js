import { getSupabaseEnv, userClient } from "./auth.js";
import { createClient } from "@supabase/supabase-js";

const DEFAULT_CONFIG = {
  startingBalance: 1000, betAmount: 10, cashOutAt: 1.8, bettingWindowMs: 5000, tickMs: 100,
  maxBetsPerSession: 100, maxSessionLoss: 100, maxSessionProfit: 200, maxConsecutiveLosses: 5,
  minBalanceReserve: 0, strategy: "fixed", simulationSpeed: 1
};
const LIMITS = {
  startingBalance: [10, 1000000], betAmount: [0.1, 100000], cashOutAt: [1.01, 100],
  bettingWindowMs: [1000, 15000], tickMs: [50, 1000], maxBetsPerSession: [1, 10000],
  maxSessionLoss: [1, 1000000], maxSessionProfit: [1, 1000000], maxConsecutiveLosses: [1, 100],
  minBalanceReserve: [0, 1000000], simulationSpeed: [0.25, 5]
};
const STRATEGIES = ["fixed", "conservative"];

export function validateConfig(input) {
  const result = { ...DEFAULT_CONFIG };
  const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  for (const [key, value] of Object.entries(source)) {
    if (!(key in LIMITS) && key !== "strategy") continue;
    if (key === "strategy") {
      if (!STRATEGIES.includes(value)) throw new Error("Unknown strategy.");
      result.strategy = value; continue;
    }
    const number = Number(value);
    const [min, max] = LIMITS[key];
    if (!Number.isFinite(number) || number < min || number > max) throw new Error(`${key} must be between ${min} and ${max}.`);
    result[key] = ["maxBetsPerSession","maxConsecutiveLosses","bettingWindowMs","tickMs"].includes(key) ? Math.round(number) : number;
  }
  if (result.minBalanceReserve >= result.startingBalance) throw new Error("minBalanceReserve must be less than startingBalance.");
  if (result.betAmount > result.startingBalance) throw new Error("betAmount must not exceed startingBalance.");
  return result;
}

export function roundMoney(value) { return Math.round((Number(value) + Number.EPSILON) * 100) / 100; }

export function dbForToken(token) {
  const { url, anon, configured } = getSupabaseEnv();
  if (!configured) return null;
  return createClient(url, anon, { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false, autoRefreshToken: false } });
}

export async function getOrCreateSession(supabase, userId, config) {
  const { data: existing, error } = await supabase.from("simulation_sessions").select("*").eq("user_id", userId).order("updated_at", { ascending: false }).limit(1);
  if (error) throw error;
  if (existing && existing.length) return existing[0];
  const startingBalance = roundMoney(Number(config?.startingBalance ?? 1000));
  const payload = { user_id: userId, name: "Default session", status: "stopped", initial_balance: startingBalance, current_balance: startingBalance, session_net: 0, session_bets: 0, consecutive_losses: 0, halted_reason: null, active_bet: null, config: config || DEFAULT_CONFIG, last_round_number: 0 };
  const { data, error: insErr } = await supabase.from("simulation_sessions").insert(payload).select("*").single();
  if (insErr) throw insErr;
  await supabase.from("transactions").insert({ user_id: userId, session_id: data.id, transaction_type: "SESSION_RESET", balance_after: startingBalance, idempotency_key: `reset:${data.id}:init`, metadata: { startingBalance } });
  return data;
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

export function decideStrategy(config, balance) {
  const minReserve = Number(config.minBalanceReserve ?? 0);
  const maxStake = Math.max(0, balance - minReserve);
  const base = config.strategy === "conservative" ? Math.min(config.betAmount, Math.max(0.1, balance * 0.01)) : config.betAmount;
  const amount = roundMoney(Math.min(base, maxStake));
  if (!Number.isFinite(amount) || amount < 0.1) return { action: "SKIP", reason: "Insufficient balance after reserve." };
  return { action: "BET", stakeAmount: amount, cashOutAt: config.cashOutAt, decisionRationale: config.strategy === "conservative" ? "Conservative 1% sizing." : "Fixed stake and configured cash-out." };
}

export function sampleCrashPoint() {
  // ILLUSTRATIVE ONLY. Not Spribe/Aviator algorithm. Not predictive.
  const u = Math.max(1e-9, cryptoRandom() );
  return Math.min(100, Math.max(1, Math.floor((0.99 / (1 - u)) * 100) / 100));
}
function cryptoRandom() {
  // Use Web Crypto if available (Vercel edge/node). Node 20+ has globalThis.crypto.
  const arr = new Uint32Array(1);
  globalThis.crypto.getRandomValues(arr);
  return Math.max(1e-9, arr[0] / 4294967296);
}

export { DEFAULT_CONFIG };
