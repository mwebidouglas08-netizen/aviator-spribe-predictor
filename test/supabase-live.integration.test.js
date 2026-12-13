/**
 * Live integration tests against the real Supabase project.
 *
 * These are NETWORK tests. They are skipped unless the environment provides a
 * project, so `npm test` stays hermetic and CI stays green without secrets.
 *
 *   SUPABASE_URL=... SUPABASE_ANON_KEY=... SUPABASE_SERVICE_ROLE_KEY=... \
 *   RUN_SUPABASE_LIVE_TESTS=1 npm test
 *
 * What this proves that a mock cannot:
 *   - the migrations really applied (tables, RPCs, constraints exist)
 *   - registration creates a profile via the auth trigger
 *   - two independent users are genuinely isolated by RLS
 *   - accounting RPCs are idempotent and never double-debit
 *   - worker-only RPCs reject an ordinary authenticated caller
 *
 * Cleanup: every fixture user is prefixed live-test- and is deleted in `after`.
 * Rows cascade from auth.users, so nothing is left behind.
 */
import test from "node:test";
import assert from "node:assert/strict";

const URL = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "";
const ANON = process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
const SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const LIVE = process.env.RUN_SUPABASE_LIVE_TESTS === "1" && Boolean(URL && ANON);

const createdUserIds = [];
const createdEmails = [];

let mod = null;
async function loadClients() {
  if (mod) return mod;
  const { createClient } = await import("@supabase/supabase-js");
  mod = {
    anon: createClient(URL, ANON, { auth: { persistSession: false, autoRefreshToken: false } }),
    admin: SERVICE ? createClient(URL, SERVICE, { auth: { persistSession: false, autoRefreshToken: false } }) : null,
    createClient,
  };
  return mod;
}

function uniqueEmail(tag) {
  const email = `live-test-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.invalid`;
  createdEmails.push(email);
  return email;
}

/** Register a confirmed user and return a client carrying that user's JWT. */
async function signUpUser(tag) {
  const { anon, admin, createClient } = await loadClients();
  assert.ok(admin, "service role key required to confirm the test user");
  const email = uniqueEmail(tag);
  const password = "Test-password-12345";

  const { data: signUp, error: signUpError } = await anon.auth.signUp({ email, password });
  assert.equal(signUpError, null, `signUp failed: ${signUpError?.message}`);
  const userId = signUp.user.id;
  createdUserIds.push(userId);

  // Auto-confirm so the test does not depend on an inbox.
  const { error: confirmError } = await admin.auth.admin.updateUserById(userId, { email_confirm: true });
  assert.equal(confirmError, null, `confirm failed: ${confirmError?.message}`);

  const { data: signIn, error: signInError } = await anon.auth.signInWithPassword({ email, password });
  assert.equal(signInError, null, `signIn failed: ${signInError?.message}`);
  const token = signIn.session.access_token;
  assert.ok(token, "expected an access token");

  const db = createClient(URL, ANON, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return { email, password, token, db, userId };
}

test.after(async () => {
  if (!LIVE || !SERVICE || createdUserIds.length === 0) return;
  const { admin } = await loadClients();
  for (const id of createdUserIds) {
    // Deleting the auth user cascades to profiles / sessions / transactions.
    await admin.auth.admin.deleteUser(id).catch(() => {});
  }
});

test("live: auth trigger creates exactly one profile per new user", { skip: !LIVE }, async () => {
  const { db, userId } = await signUpUser("profile");
  const { data, error } = await db.from("profiles").select("id,email,role,account_status");
  assert.equal(error, null, error?.message);
  assert.equal(data.length, 1, "RLS must expose only the caller's own profile");
  assert.equal(data[0].id, userId);
  assert.equal(data[0].role, "user", "a new user must never self-assign a privileged role");
});

test("live: a new user is isolated from another user's data", { skip: !LIVE }, async () => {
  const a = await signUpUser("iso-a");
  const b = await signUpUser("iso-b");

  // A initialises their own simulated account.
  const { data: init, error: initError } = await a.db.rpc("initialize_user_simulation", { p_starting_balance: 1000 });
  assert.equal(initError, null, initError?.message);
  assert.equal(init.data.created, true);

  // B sees none of it.
  const { data: bSessions, error: bErr } = await b.db.from("simulation_sessions").select("id");
  assert.equal(bErr, null, bErr?.message);
  assert.equal(bSessions.length, 0, "B must not see A's sessions");

  const { data: bTx, error: bTxErr } = await b.db.from("transactions").select("id");
  assert.equal(bTxErr, null, bTxErr?.message);
  assert.equal(bTx.length, 0, "B must not see A's transactions");

  // And B cannot read A's session by guessing its id.
  const aSessionId = init.data.session.id;
  const { data: stolen } = await b.db.from("simulation_sessions").select("id").eq("id", aSessionId);
  assert.equal(stolen.length, 0, "RLS must block a direct id lookup of another user's session");
});

test("live: initialize_user_simulation is idempotent", { skip: !LIVE }, async () => {
  const a = await signUpUser("idem");
  const first = await a.db.rpc("initialize_user_simulation", { p_starting_balance: 500 });
  assert.equal(first.error, null, first.error?.message);
  const second = await a.db.rpc("initialize_user_simulation", { p_starting_balance: 500 });
  assert.equal(second.error, null, second.error?.message);
  assert.equal(second.data.session.id, first.data.session.id, "must not create a second session");

  const { data: sessions } = await a.db.from("simulation_sessions").select("id");
  assert.equal(sessions.length, 1);

  const { data: initTx } = await a.db.from("transactions").select("id,transaction_type").eq("transaction_type", "SESSION_INIT");
  assert.equal(initTx.length, 1, "the opening ledger row must exist exactly once");
});

test("live: a user cannot move their own balance with a direct update", { skip: !LIVE }, async () => {
  const a = await signUpUser("balance");
  const { data: init } = await a.db.rpc("initialize_user_simulation", { p_starting_balance: 1000 });
  const sessionId = init.session.id;

  // No UPDATE privilege is granted on simulation_sessions, so PostgREST fails
  // the request outright. Either a privilege error or an empty write is a pass;
  // a changed balance is a failure.
  await a.db.from("simulation_sessions").update({ current_balance: 999999 }).eq("id", sessionId);
  const { data: after } = await a.db.from("simulation_sessions").select("current_balance").eq("id", sessionId).single();
  assert.equal(Number(after.current_balance), 1000, "a browser must not be able to set its own balance");
});

test("live: worker-only RPCs are refused for a normal user", { skip: !LIVE }, async () => {
  const a = await signUpUser("worker-guard");
  const { data: init } = await a.db.rpc("initialize_user_simulation", { p_starting_balance: 1000 });
  const sessionId = init.session.id;

  const calls = [
    ["worker_register", { p_name: "attacker" }],
    ["acquire_session_lease", { p_session_id: sessionId, p_worker_id: "00000000-0000-4000-8000-000000000000", p_ttl_seconds: 30 }],
    ["worker_expire_stale_leases", {}],
    ["claim_next_simulation_command", { p_worker_id: "00000000-0000-4000-8000-000000000000" }],
  ];

  for (const [fn, args] of calls) {
    const { error } = await a.db.rpc(fn, args);
    assert.ok(error, `${fn} must not be callable by an ordinary user`);
  }
});

test("live: legacy self-service accounting RPCs are refused for a normal user", { skip: !LIVE }, async () => {
  // Regression test for a verified privilege-escalation bug.
  //
  // Before migration 0010, `settle_simulated_bet` was executable by
  // `authenticated` and trusted a caller-supplied p_multiplier. A signed-in user
  // could settle their own bet as WIN at any multiplier and mint simulated
  // credits (verified live: 1000.00 -> 5999.00 with stake 1 at 5000x).
  // src/store-supabase.js is dead code, so revoking access cost nothing.
  const a = await signUpUser("legacy-rpc");
  const { data: init } = await a.db.rpc("initialize_user_simulation", { p_starting_balance: 1000 });
  const sessionId = init.session.id;

  const calls = [
    ["place_simulated_bet", { p_session_id: sessionId, p_amount: 1, p_round_number: 1, p_multiplier_target: 1.8, p_idempotency_key: "legacy-place", p_metadata: {} }],
    ["settle_simulated_bet", { p_session_id: sessionId, p_round_number: 1, p_outcome: "WIN", p_multiplier: 5000, p_idempotency_key: "legacy-settle", p_metadata: {} }],
    ["save_simulation", { p_simulation: { balance: 999999 } }],
  ];

  for (const [fn, args] of calls) {
    const { error } = await a.db.rpc(fn, args);
    assert.ok(error, `${fn} must not be callable by an ordinary user (it can move balance)`);
  }

  // The balance must be untouched, and the legitimate queue path must still work.
  const { data: after } = await a.db.from("simulation_sessions").select("current_balance").eq("id", sessionId).single();
  assert.equal(Number(after.current_balance), 1000, "legacy RPCs must not be able to change the balance");

  const { error: enqueueError } = await a.db.rpc("enqueue_simulation_command", {
    p_session_id: sessionId,
    p_command_type: "PAUSE",
    p_idempotency_key: "legacy-after-revoke",
    p_payload: {},
  });
  assert.ok(!enqueueError, "the legitimate command path must keep working after the revoke");
});

test("live: enqueue_simulation_command is idempotent per key", { skip: !LIVE }, async () => {
  const a = await signUpUser("cmd");
  const { data: init } = await a.db.rpc("initialize_user_simulation", { p_starting_balance: 1000 });
  const sessionId = init.session.id;
  const key = `test-${Date.now()}`;

  const first = await a.db.rpc("enqueue_simulation_command", {
    p_session_id: sessionId, p_command_type: "START", p_idempotency_key: key, p_payload: {},
  });
  assert.equal(first.error, null, first.error?.message);

  const second = await a.db.rpc("enqueue_simulation_command", {
    p_session_id: sessionId, p_command_type: "START", p_idempotency_key: key, p_payload: {},
  });
  assert.equal(second.error, null, second.error?.message);
  assert.equal(second.data.id, first.data.id, "same idempotency key must return the original command");

  const { data: rows } = await a.db.from("simulation_commands").select("id").eq("idempotency_key", key);
  assert.equal(rows.length, 1);
});

test("live: a user cannot enqueue a command against another user's session", { skip: !LIVE }, async () => {
  const a = await signUpUser("hijack-a");
  const b = await signUpUser("hijack-b");
  const { data: init } = await a.db.rpc("initialize_user_simulation", { p_starting_balance: 1000 });

  const { error } = await b.db.rpc("enqueue_simulation_command", {
    p_session_id: init.session.id,
    p_command_type: "START",
    p_idempotency_key: `hijack-${Date.now()}`,
    p_payload: {},
  });
  assert.ok(error, "B must not be able to enqueue a command for A's session");
});

test("live: statistics view is owner-scoped and derived from the ledger", { skip: !LIVE }, async () => {
  const a = await signUpUser("stats");
  const b = await signUpUser("stats-other");
  const { data: init } = await a.db.rpc("initialize_user_simulation", { p_starting_balance: 1000 });

  const { data: aStats, error } = await a.db.from("simulation_session_stats").select("*").eq("session_id", init.session.id);
  assert.equal(error, null, error?.message);
  assert.equal(aStats.length, 1);
  assert.equal(Number(aStats[0].settled_bets), 0);
  assert.equal(Number(aStats[0].win_rate_pct), 0, "no bets settled means 0% win rate, not a divide-by-zero");

  const { data: bStats } = await b.db.from("simulation_session_stats").select("*");
  assert.equal(bStats.length, 0, "the stats view must honour the caller's RLS");
});
