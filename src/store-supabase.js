import { createClient } from "@supabase/supabase-js";
import { env, hasSupabasePublic } from "./env.js";
import { roundMoney, nowIso } from "./utils.js";
import crypto from "node:crypto";

/*
 Supabase-backed store for production (Vercel).
 Uses RLS-bound user client for normal operations.
 Requires SUPABASE_URL and SUPABASE_ANON_KEY. User access token required.
*/
export class SupabaseStore {
  constructor() {
    if (!hasSupabasePublic()) throw new Error("Supabase is not configured.");
    this.public = createClient(env.supabaseUrl, env.supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
  }

  clientForToken(accessToken) {
    return createClient(env.supabaseUrl, env.supabaseAnonKey, {
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
      auth: { persistSession: false, autoRefreshToken: false }
    });
  }

  // The service methods below accept (userId, tokenOrClient). For simplicity in this codebase
  // we pass a "ctx" object: { userId, accessToken }.
  #c(ctx) { return this.clientForToken(ctx.accessToken); }

  async getOrCreateDefaultSession(ctx, config) {
    const c = this.#c(ctx);
    const { data: existing, error } = await c
      .from("simulation_sessions")
      .select("*")
      .eq("user_id", ctx.userId)
      .order("updated_at", { ascending: false })
      .limit(1);
    if (error) throw error;
    if (existing && existing.length) return existing[0];
    const startingBalance = roundMoney(Number(config?.startingBalance ?? 1000));
    const payload = {
      user_id: ctx.userId,
      name: "Default session",
      status: "stopped",
      initial_balance: startingBalance,
      current_balance: startingBalance,
      session_net: 0,
      session_bets: 0,
      consecutive_losses: 0,
      halted_reason: null,
      active_bet: null,
      config: config || {},
      last_round_number: 0,
    };
    const { data, error: insErr } = await c.from("simulation_sessions").insert(payload).select("*").single();
    if (insErr) throw insErr;
    await c.from("transactions").insert({
      user_id: ctx.userId,
      session_id: data.id,
      transaction_type: "SESSION_RESET",
      balance_after: startingBalance,
      idempotency_key: `reset:${data.id}:init`,
      metadata: { startingBalance },
    });
    return data;
  }

  async getSession(ctx, sessionId) {
    const c = this.#c(ctx);
    const { data, error } = await c.from("simulation_sessions").select("*").eq("id", sessionId).eq("user_id", ctx.userId).maybeSingle();
    if (error) throw error;
    return data;
  }

  async listSessions(ctx) {
    const c = this.#c(ctx);
    const { data, error } = await c.from("simulation_sessions").select("*").eq("user_id", ctx.userId).order("updated_at", { ascending: false });
    if (error) throw error;
    return data || [];
  }

  async updateSession(ctx, sessionId, patch) {
    const c = this.#c(ctx);
    const { data, error } = await c.from("simulation_sessions").update({ ...patch }).eq("id", sessionId).eq("user_id", ctx.userId).select("*").single();
    if (error) throw error;
    return data;
  }

  async resetSession(ctx, sessionId, config) {
    const c = this.#c(ctx);
    const session = await this.getSession(ctx, sessionId);
    if (!session) throw new Error("Session not found.");
    if (session.active_bet && session.active_bet.status === "open") throw new Error("Cannot reset: an unresolved bet exists. Reconcile it first.");
    const startingBalance = roundMoney(Number(config?.startingBalance ?? session.initial_balance ?? 1000));
    const { data, error } = await c.from("simulation_sessions").update({
      initial_balance: startingBalance,
      current_balance: startingBalance,
      session_net: 0,
      session_bets: 0,
      consecutive_losses: 0,
      halted_reason: null,
      active_bet: null,
      status: "stopped",
      config: config || session.config || {},
    }).eq("id", sessionId).eq("user_id", ctx.userId).select("*").single();
    if (error) throw error;
    const tx = { user_id: ctx.userId, session_id: sessionId, transaction_type: "SESSION_RESET", balance_after: startingBalance, idempotency_key: `reset:${sessionId}:${Date.now()}:${crypto.randomUUID()}`, metadata: { startingBalance } };
    const { data: txRow } = await c.from("transactions").insert(tx).select("*").single();
    return { session: data, transaction: txRow };
  }

  async createSession(ctx, config) {
    const startingBalance = roundMoney(Number(config?.startingBalance ?? 1000));
    const c = this.#c(ctx);
    const payload = {
      user_id: ctx.userId, name: "New session", status: "stopped",
      initial_balance: startingBalance, current_balance: startingBalance,
      session_net: 0, session_bets: 0, consecutive_losses: 0,
      halted_reason: null, active_bet: null, config: config || {}, last_round_number: 0
    };
    const { data, error } = await c.from("simulation_sessions").insert(payload).select("*").single();
    if (error) throw error;
    await c.from("transactions").insert({ user_id: ctx.userId, session_id: data.id, transaction_type: "SESSION_RESET", balance_after: startingBalance, idempotency_key: `reset:${data.id}:init`, metadata: { startingBalance } });
    return { session: data };
  }

  async listTransactions(ctx, { sessionId = null, limit = 50, offset = 0, type = null, outcome = null, q = null, from = null, to = null } = {}) {
    const c = this.#c(ctx);
    let query = c.from("transactions").select("*", { count: "exact" }).eq("user_id", ctx.userId).order("created_at", { ascending: false }).range(offset, offset + limit - 1);
    if (sessionId) query = query.eq("session_id", sessionId);
    if (type) query = query.eq("transaction_type", type);
    if (outcome) query = query.eq("outcome", outcome);
    if (from) query = query.gte("created_at", from);
    if (to) query = query.lte("created_at", to);
    // q: simple ilike on transaction_type/outcome; metadata search is limited client-side for safety
    if (q) query = query.or(`transaction_type.ilike.%${q}%,outcome.ilike.%${q}%`);
    const { data, error, count } = await query;
    if (error) throw error;
    return { items: data || [], total: count || 0, limit, offset };
  }

  async recordEvent(ctx, { sessionId = null, eventType, level = "info", message, metadata = {} }) {
    const c = this.#c(ctx);
    const { data, error } = await c.from("application_events").insert({
      user_id: ctx.userId, session_id: sessionId, event_type: eventType, level, message, metadata
    }).select("*").single();
    if (error) throw error;
    return data;
  }

  async listEvents(ctx, { sessionId = null, limit = 50 } = {}) {
    const c = this.#c(ctx);
    let q = c.from("application_events").select("*").eq("user_id", ctx.userId).order("created_at", { ascending: false }).limit(limit);
    if (sessionId) q = q.eq("session_id", sessionId);
    const { data, error } = await q;
    if (error) throw error;
    return data || [];
  }

  async placeBet(ctx, { sessionId, roundNumber, amount, cashOutAt, idempotencyKey, metadata = {} }) {
    const c = this.#c(ctx);
    const { data, error } = await c.rpc("place_simulated_bet", {
      p_session_id: sessionId,
      p_amount: amount,
      p_round_number: roundNumber,
      p_multiplier_target: cashOutAt,
      p_idempotency_key: idempotencyKey,
      p_metadata: metadata
    });
    if (error) throw error;
    const session = await this.getSession(ctx, sessionId);
    return { duplicate: Boolean(data?.duplicate), transaction: { id: data?.transaction_id }, session };
  }

  async settleBet(ctx, { sessionId, roundNumber, outcome, multiplier = null, idempotencyKey, metadata = {} }) {
    const c = this.#c(ctx);
    const { data, error } = await c.rpc("settle_simulated_bet", {
      p_session_id: sessionId,
      p_round_number: roundNumber,
      p_outcome: outcome,
      p_multiplier: multiplier,
      p_idempotency_key: idempotencyKey,
      p_metadata: metadata
    });
    if (error) throw error;
    const session = await this.getSession(ctx, sessionId);
    return { duplicate: Boolean(data?.duplicate), transaction: { id: data?.transaction_id, net: data?.net }, session, haltedReason: data?.halted_reason ?? null };
  }

  async recordRound(ctx, { sessionId, roundNumber, crashMultiplier, phase, startedAt, endedAt, metadata = {} }) {
    const c = this.#c(ctx);
    const { data } = await c.from("simulation_rounds").select("*").eq("session_id", sessionId).eq("round_number", roundNumber).maybeSingle();
    if (data) {
      const { data: upd, error } = await c.from("simulation_rounds").update({ crash_multiplier: crashMultiplier ?? data.crash_multiplier, phase, ended_at: endedAt ?? data.ended_at, metadata: { ...(data.metadata||{}), ...metadata } }).eq("id", data.id).select("*").single();
      if (error) throw error;
      return upd;
    }
    const { data: ins, error } = await c.from("simulation_rounds").insert({
      session_id: sessionId, user_id: ctx.userId, round_number: roundNumber,
      crash_multiplier: crashMultiplier ?? 1, phase, started_at: startedAt || nowIso(), ended_at: endedAt || null, metadata
    }).select("*").single();
    if (error) throw error;
    return ins;
  }

  async listRounds(ctx, { sessionId, limit = 50 } = {}) {
    const c = this.#c(ctx);
    let q = c.from("simulation_rounds").select("*").eq("user_id", ctx.userId).order("round_number", { ascending: false }).limit(limit);
    if (sessionId) q = q.eq("session_id", sessionId);
    const { data, error } = await q;
    if (error) throw error;
    return data || [];
  }

  async saveStrategyConfig(ctx, { strategyName, configuration, isActive = true }) {
    const c = this.#c(ctx);
    if (isActive) {
      await c.from("strategy_configurations").update({ is_active: false }).eq("user_id", ctx.userId).eq("is_active", true);
    }
    const { data, error } = await c.from("strategy_configurations").insert({ user_id: ctx.userId, strategy_name: strategyName, configuration, is_active: isActive }).select("*").single();
    if (error) throw error;
    return data;
  }

  async getActiveStrategyConfig(ctx) {
    const c = this.#c(ctx);
    const { data, error } = await c.from("strategy_configurations").select("*").eq("user_id", ctx.userId).eq("is_active", true).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (error) throw error;
    return data;
  }

  async getStats(ctx, { sessionId = null } = {}) {
    const c = this.#c(ctx);
    let q = c.from("transactions").select("transaction_type, outcome, net").eq("user_id", ctx.userId);
    if (sessionId) q = q.eq("session_id", sessionId);
    const { data, error } = await q;
    if (error) throw error;
    const txs = data || [];
    const settled = txs.filter(t => t.transaction_type === "BET_SETTLED");
    const wins = settled.filter(t => t.outcome === "WIN" || Number(t.net) > 0);
    const losses = settled.filter(t => t.outcome === "LOSS" || Number(t.net) < 0);
    const net = settled.reduce((a,t) => roundMoney(a + Number(t.net || 0)), 0);
    return { totalTransactions: txs.length, settledBets: settled.length, wins: wins.length, losses: losses.length, winRate: settled.length ? Math.round((wins.length/settled.length)*100) : 0, netProfit: net };
  }

  async exportState(ctx) {
    return { sessions: await this.listSessions(ctx), transactions: (await this.listTransactions(ctx, { limit: 1000 })).items, events: await this.listEvents(ctx, { limit: 200 }) };
  }
}
