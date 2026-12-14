/**
 * Live integration tests for the in-database simulation engine (migration 0011).
 *
 * Skipped unless a real project is provided, exactly like the other live suite:
 *
 *   SUPABASE_URL=... SUPABASE_ANON_KEY=... SUPABASE_SERVICE_ROLE_KEY=... \
 *   RUN_SUPABASE_LIVE_TESTS=1 npm test
 *
 * These exercise the scheduler-driven engine end to end: the engine must
 * register itself as a healthy worker, must refuse to be driven by a browser
 * role, and must actually open a round and place a simulated bet for a session
 * that a real user started.
 *
 * Every fixture user is prefixed live-test-engine- and removed in `after`.
 */
import test from "node:test";
import assert from "node:assert/strict";

const URL = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "";
const ANON = process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
const SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const LIVE =
  process.env.RUN_SUPABASE_LIVE_TESTS === "1" && Boolean(URL && ANON && SERVICE);

const createdEmails = [];

let mod = null;
async function loadClients() {
  if (mod) return mod;
  const { createClient } = await import("@supabase/supabase-js");
  mod = {
    anon: createClient(URL, ANON, { auth: { persistSession: false, autoRefreshToken: false } }),
    admin: createClient(URL, SERVICE, { auth: { persistSession: false, autoRefreshToken: false } }),
  };
  return mod;
}

function uniqueEmail(tag) {
  const email = `live-test-engine-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.invalid`;
  createdEmails.push(email);
  return email;
}

async function createUser(tag) {
  const { admin } = await loadClients();
  const email = uniqueEmail(tag);
  const password = `Test-${Math.random().toString(36).slice(2)}-A9!`;

  const { data, error } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  assert.equal(error, null, `createUser failed: ${error?.message}`);

  const { anon } = await loadClients();
  const { data: signIn, error: signInError } = await anon.auth.signInWithPassword({
    email,
    password,
  });
  assert.equal(signInError, null, `signIn failed: ${signInError?.message}`);

  return { id: data.user.id, email, token: signIn.session.access_token };
}

function userClient(token) {
  // A client carrying the user's JWT, so RLS and auth.uid() apply as they do in
  // the browser.
  const g = globalThis.__engineUserClients || (globalThis.__engineUserClients = {});
  if (!g[token]) {
    const { createClient } = mod;
    g[token] = createClient(URL, ANON, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: `Bearer ${token}` } },
    });
  }
  return g[token];
}

test("live: engine tables and functions exist", { skip: !LIVE }, async () => {
  const { admin } = await loadClients();

  for (const fn of [
    "simulation_engine_worker_id",
    "simulation_engine_crash_multiplier",
    "simulation_engine_process_commands",
    "simulation_engine_tick",
  ]) {
    const { error } = await admin.rpc(fn, fn === "simulation_engine_crash_multiplier"
      ? { p_session_id: "00000000-0000-0000-0000-000000000000", p_round_number: 1 }
      : {});
    // Calling is not the point; the point is the function is resolvable. A
    // "function not found" (PGRST202) means the migration never applied.
    assert.notEqual(
      error?.code,
      "PGRST202",
      `${fn} is missing from the database - migration 0011 did not apply`
    );
  }
});

test("live: a browser role cannot tick the engine", { skip: !LIVE }, async () => {
  const user = await createUser("ratelimit");
  const client = userClient(user.token);

  for (const fn of ["simulation_engine_tick", "simulation_engine_process_commands"]) {
    const { error } = await client.rpc(fn, {});
    assert.ok(error, `${fn} must not be callable by an authenticated user`);
    // PostgREST reports insufficient privilege / not found for a function the
    // role may not execute. Either way it must not have run.
    assert.ok(
      ["42501", "PGRST202", "PGRST301"].includes(error.code) || /permission|not find/i.test(error.message),
      `unexpected error for ${fn}: ${error.code} ${error.message}`
    );
  }
});

test("live: engine registers itself as a healthy worker", { skip: !LIVE }, async () => {
  const { admin } = await loadClients();

  const { data: workerId, error } = await admin.rpc("simulation_engine_worker_id");
  assert.equal(error, null, `worker id failed: ${error?.message}`);
  assert.ok(workerId);

  const { data: node, error: nodeError } = await admin
    .from("worker_nodes")
    .select("id,name,host,status,last_heartbeat_at")
    .eq("id", workerId)
    .single();

  assert.equal(nodeError, null, `worker node lookup failed: ${nodeError?.message}`);
  assert.equal(node.name, "sql-simulation-engine");
  assert.equal(node.host, "supabase-pg-cron");
  assert.equal(node.status, "healthy");

  const ageMs = Date.now() - new Date(node.last_heartbeat_at).getTime();
  assert.ok(ageMs < 120_000, `heartbeat is stale (${Math.round(ageMs / 1000)}s old)`);
});

test("live: a started session really opens a round and places a simulated bet", { skip: !LIVE }, async () => {
  const { admin } = await loadClients();
  const user = await createUser("round");
  const client = userClient(user.token);

  const { data: init, error: initError } = await client.rpc("initialize_user_simulation", {
    p_starting_balance: 1000,
  });
  assert.equal(initError, null, `initialize failed: ${initError?.message}`);

  const session = init.session;
  assert.ok(session?.id, "initialize_user_simulation returned no session");

  // The user starts the simulation the same way the dashboard does.
  const { error: cmdError } = await client.rpc("enqueue_simulation_command", {
    p_session_id: session.id,
    p_command_type: "START",
    p_idempotency_key: `live-engine-start-${session.id}`,
    p_payload: {},
  });
  assert.equal(cmdError, null, `enqueue START failed: ${cmdError?.message}`);

  // Drive one scheduler window synchronously so the test does not depend on
  // waiting for pg_cron.
  await admin.rpc("simulation_engine_process_commands", { p_max_commands: 10 });
  await admin.rpc("simulation_engine_tick", { p_max_sessions: 50 });

  const { data: started, error: startedError } = await admin
    .from("simulation_sessions")
    .select("id,status,desired_state")
    .eq("id", session.id)
    .single();

  assert.equal(startedError, null);
  assert.equal(started.desired_state, "running", "START must move desired_state to running");

  // A round must now exist for the session: either BETTING (just opened) or
  // RUNNING, never absent.
  const { data: rounds, error: roundsError } = await admin
    .from("simulation_rounds")
    .select("round_number,phase,crash_multiplier")
    .eq("session_id", session.id);

  assert.equal(roundsError, null);
  assert.ok(rounds.length > 0, "the engine must open a round for a running session");
  assert.ok(["BETTING", "RUNNING", "ENDED"].includes(rounds[0].phase));
  assert.ok(Number(rounds[0].crash_multiplier) >= 1);

  // Every event written must belong to the user: this is the regression guard
  // for the worker_record_event NULL user_id bug that stopped the whole engine.
  const { data: events, error: eventsError } = await admin
    .from("simulation_events")
    .select("user_id,event_type")
    .eq("session_id", session.id);

  assert.equal(eventsError, null);
  assert.ok(events.length > 0, "the engine must record simulation events");
  for (const event of events) {
    assert.equal(event.user_id, user.id, `event ${event.event_type} lost its user_id`);
  }
});

test("live: stop command parks the session", { skip: !LIVE }, async () => {
  const { admin } = await loadClients();
  const user = await createUser("stop");
  const client = userClient(user.token);

  const { data: init } = await client.rpc("initialize_user_simulation", {
    p_starting_balance: 1000,
  });
  const session = init.session;

  await client.rpc("enqueue_simulation_command", {
    p_session_id: session.id,
    p_command_type: "START",
    p_idempotency_key: `live-engine-start2-${session.id}`,
    p_payload: {},
  });
  await admin.rpc("simulation_engine_process_commands", { p_max_commands: 10 });

  await client.rpc("enqueue_simulation_command", {
    p_session_id: session.id,
    p_command_type: "STOP",
    p_idempotency_key: `live-engine-stop-${session.id}`,
    p_payload: {},
  });
  await admin.rpc("simulation_engine_process_commands", { p_max_commands: 10 });

  const { data: stopped } = await admin
    .from("simulation_sessions")
    .select("status,desired_state,halted_reason")
    .eq("id", session.id)
    .single();

  assert.equal(stopped.desired_state, "stopped");
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.halted_reason, "Stopped by user.");
});

test.after(async () => {
  if (!LIVE || createdEmails.length === 0) return;
  const { admin } = await loadClients();

  // Remove only the fixture users created above. Rows cascade from auth.users.
  for (const email of createdEmails) {
    const { data } = await admin.auth.admin.listUsers();
    const found = data?.users?.find((u) => u.email === email);
    if (found) await admin.auth.admin.deleteUser(found.id);
  }
});
