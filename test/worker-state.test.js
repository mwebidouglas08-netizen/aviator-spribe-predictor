/**
 * workerState() dictates the single sentence the dashboard shows about whether
 * a simulation is actually executing. Getting it wrong is a correctness bug,
 * not a cosmetic one: it either claims progress that is not happening or denies
 * progress that is.
 *
 * The subtle case is the in-database engine. It ticks every 5 seconds and
 * releases its lease between ticks, so a genuinely running session usually has
 * *no lease* when the dashboard polls. Lease state alone would report "idle"
 * while rounds advance.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { workerState } from "../api/_lib/sessions.js";

const ctx = { db: null, user: { id: "u1" } };

function session(overrides) {
  return {
    id: "s1",
    lease_worker_id: null,
    lease_expires_at: null,
    last_worker_heartbeat_at: null,
    ...overrides,
  };
}

test("a live lease is online", async () => {
  const state = await workerState(ctx, session({
    lease_worker_id: "w1",
    lease_expires_at: new Date(Date.now() + 30_000).toISOString(),
    last_worker_heartbeat_at: new Date().toISOString(),
  }));
  assert.equal(state.state, "online");
  assert.equal(state.workerId, "w1");
});

test("an expired lease is not online", async () => {
  const state = await workerState(ctx, session({
    lease_worker_id: "w1",
    lease_expires_at: new Date(Date.now() - 30_000).toISOString(),
    last_worker_heartbeat_at: new Date(Date.now() - 40_000).toISOString(),
  }));
  assert.equal(state.state, "lease-expired");
});

test("a fresh heartbeat with no held lease is reported as alive, not idle", async () => {
  // This is the in-database engine's steady state between ticks.
  const state = await workerState(ctx, session({
    last_worker_heartbeat_at: new Date(Date.now() - 2_000).toISOString(),
  }));
  assert.equal(state.state, "heartbeat");
  assert.equal(state.heartbeatAt !== null, true);
});

test("a stale heartbeat is reported as idle, not alive", async () => {
  const state = await workerState(ctx, session({
    last_worker_heartbeat_at: new Date(Date.now() - 5 * 60_000).toISOString(),
  }));
  assert.equal(state.state, "idle");
});

test("a session that never ran is idle", async () => {
  const state = await workerState(ctx, session({}));
  assert.equal(state.state, "idle");
  assert.equal(state.heartbeatAt, null);
});

test("a missing session does not throw", async () => {
  const state = await workerState(ctx, null);
  assert.equal(state.state, "idle");
});
