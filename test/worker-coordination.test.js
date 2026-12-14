import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LocalWorkerCoordinationStore } from "../src/worker-coordination.js";

function makeStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aviator-worker-test-"));
  const file = path.join(dir, "coordination.json");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new LocalWorkerCoordinationStore(file);
}

test("worker registration and heartbeat update", (t) => {
  const store = makeStore(t);
  const worker = store.registerWorker({ name: "w1", version: "2.0.0", host: "test", pid: 123 });
  assert.ok(worker.id);
  assert.equal(worker.status, "healthy");
  const hb = store.heartbeatWorker(worker.id, { status: "draining", metadata: { tick: 1 } });
  assert.equal(hb.status, "draining");
  assert.equal(hb.metadata.tick, 1);
});

test("lease acquisition, renewal, expiry, and fencing token", async (t) => {
  const store = makeStore(t);
  const w1 = store.registerWorker({ name: "w1" });
  const w2 = store.registerWorker({ name: "w2" });
  const session = store.ensureSession({ userId: "u1", config: { startingBalance: 1000 } });

  const l1 = store.acquireLease(session.id, w1.id, 30);
  assert.equal(l1.ok, true);
  assert.equal(l1.renewed, false);
  assert.equal(l1.fencing_token, 1);

  const renewed = store.renewLease(session.id, w1.id, l1.fencing_token, 30);
  assert.equal(renewed.ok, true);
  assert.equal(renewed.fencing_token, 1);

  const blocked = store.acquireLease(session.id, w2.id, 30);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "lease_held");

  // expire by forcing expiry in persisted state then reload
  const raw = JSON.parse(fs.readFileSync(store.filePath, "utf8"));
  raw.leases[session.id].expires_at = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(store.filePath, JSON.stringify(raw, null, 2));
  const store2 = new LocalWorkerCoordinationStore(store.filePath);
  const expiredCount = store2.expireStaleLeases();
  assert.equal(expiredCount, 1);
  const lease2 = store2.acquireLease(session.id, w2.id, 30);
  assert.equal(lease2.ok, true);
  assert.equal(lease2.fencing_token, 2);
});

test("lease expiry marks open bet for reconciliation and increments fencing on takeover", (t) => {
  const store = makeStore(t);
  const w1 = store.registerWorker({ name: "w1" });
  const w2 = store.registerWorker({ name: "w2" });
  const session = store.ensureSession({ userId: "u1", config: { startingBalance: 1000 } });

  const l1 = store.acquireLease(session.id, w1.id, 30);
  assert.equal(l1.ok, true);

  // simulate running session with open bet
  store.applySessionPatch(session.id, w1.id, l1.fencing_token, {
    status: "running", desired_state: "running", worker_status: "running",
    active_bet: { roundNumber: 7, amount: 10, cashOutAt: 1.8, placedAt: new Date().toISOString(), transactionId: "tx1", status: "open" }
  });

  // force expiry
  const raw = JSON.parse(fs.readFileSync(store.filePath, "utf8"));
  raw.leases[session.id].expires_at = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(store.filePath, JSON.stringify(raw, null, 2));
  // reload
  const store2 = new LocalWorkerCoordinationStore(store.filePath);
  const expired = store2.expireStaleLeases();
  assert.equal(expired, 1);
  const after = store2.getSession(session.id);
  assert.equal(after.active_bet.status, "needs_reconciliation");
  assert.equal(after.status, "paused");
  assert.equal(after.desired_state, "paused");
  assert.match(after.halted_reason, /reconciliation/i);

  const l2 = store2.acquireLease(session.id, w2.id, 30);
  assert.equal(l2.ok, true);
  assert.equal(l2.fencing_token, 2); // incremented
});

test("stale worker cannot write after fencing token changes", (t) => {
  const store = makeStore(t);
  const w1 = store.registerWorker({ name: "w1" });
  const w2 = store.registerWorker({ name: "w2" });
  const session = store.ensureSession({ userId: "u1", config: { startingBalance: 1000 } });
  const l1 = store.acquireLease(session.id, w1.id, 30);
  store.applySessionPatch(session.id, w1.id, l1.fencing_token, { status: "running", desired_state: "running" });

  // Force expire and takeover
  const raw = JSON.parse(fs.readFileSync(store.filePath, "utf8"));
  raw.leases[session.id].expires_at = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(store.filePath, JSON.stringify(raw, null, 2));
  const store2 = new LocalWorkerCoordinationStore(store.filePath);
  store2.expireStaleLeases();
  const l2 = store2.acquireLease(session.id, w2.id, 30);
  assert.equal(l2.fencing_token, 2);

  assert.throws(() => {
    store2.applySessionPatch(session.id, w1.id, l1.fencing_token, { status: "running" });
  }, /Lease\/fencing validation failed/);

  // new worker can write
  const patched = store2.applySessionPatch(session.id, w2.id, l2.fencing_token, { worker_status: "running" });
  assert.equal(patched.worker_status, "running");
});

test("command queue is idempotent and claims are atomic by status", (t) => {
  const store = makeStore(t);
  const w1 = store.registerWorker({ name: "w1" });
  const w2 = store.registerWorker({ name: "w2" });
  const session = store.ensureSession({ userId: "u1", config: { startingBalance: 1000 } });

  const c1 = store.enqueueCommand({ userId: "u1", sessionId: session.id, commandType: "START", idempotencyKey: "cmd:start:1", payload: {} });
  const c1dup = store.enqueueCommand({ userId: "u1", sessionId: session.id, commandType: "START", idempotencyKey: "cmd:start:1", payload: {} });
  assert.equal(c1.id, c1dup.id);
  assert.equal(store.listCommands(session.id).length, 1);

  const claim1 = store.claimNextCommand(w1.id);
  assert.equal(claim1.command.id, c1.id);
  const claim2 = store.claimNextCommand(w2.id);
  assert.equal(claim2.command, null); // already claimed

  const ack = store.ackCommand(c1.id, w1.id, "completed", { ok: true });
  assert.equal(ack.status, "completed");
  const ackDup = store.ackCommand(c1.id, w1.id, "completed", { ok: true });
  assert.equal(ackDup.status, "completed"); // idempotent ack
});

test("place/settle bet is fenced and idempotent; duplicate settlement prevented", (t) => {
  const store = makeStore(t);
  const w1 = store.registerWorker({ name: "w1" });
  const session = store.ensureSession({ userId: "u1", config: { startingBalance: 1000 } });
  const lease = store.acquireLease(session.id, w1.id, 30);
  store.applySessionPatch(session.id, w1.id, lease.fencing_token, { status: "running", desired_state: "running", worker_status: "running" });

  const place = store.placeBet(session.id, w1.id, lease.fencing_token, { roundNumber: 1, amount: 10, cashOutAt: 2, idempotencyKey: "bet:s:1:place", metadata: {} });
  assert.equal(place.ok, true);
  assert.equal(place.duplicate, false);
  const placeDup = store.placeBet(session.id, w1.id, lease.fencing_token, { roundNumber: 1, amount: 10, cashOutAt: 2, idempotencyKey: "bet:s:1:place", metadata: {} });
  assert.equal(placeDup.duplicate, true);

  const settled = store.settleBet(session.id, w1.id, lease.fencing_token, { roundNumber: 1, outcome: "WIN", multiplier: 2, idempotencyKey: "bet:s:1:settle", metadata: {} });
  assert.equal(settled.duplicate, false);
  const settledDup = store.settleBet(session.id, w1.id, lease.fencing_token, { roundNumber: 1, outcome: "WIN", multiplier: 2, idempotencyKey: "bet:s:1:settle", metadata: {} });
  assert.equal(settledDup.duplicate, true);

  const txs = store.listTransactions(session.id).filter((tx) => tx.transaction_type === "BET_SETTLED");
  assert.equal(txs.length, 1);
  const after = store.getSession(session.id);
  assert.equal(after.current_balance, 1010);
});

test("reconciliation void is idempotent and returns stake without guessing outcome", (t) => {
  const store = makeStore(t);
  const w1 = store.registerWorker({ name: "w1" });
  const session = store.ensureSession({ userId: "u1", config: { startingBalance: 1000 } });
  const lease = store.acquireLease(session.id, w1.id, 30);
  store.applySessionPatch(session.id, w1.id, lease.fencing_token, { status: "running", desired_state: "running", worker_status: "running" });
  store.placeBet(session.id, w1.id, lease.fencing_token, { roundNumber: 9, amount: 25, cashOutAt: 2, idempotencyKey: "bet:s:9:place", metadata: {} });
  store.markBetReconciliationRequired(session.id, w1.id, lease.fencing_token, "Worker crashed");

  const before = store.getSession(session.id);
  assert.equal(before.active_bet.status, "needs_reconciliation");
  assert.equal(before.current_balance, 975);

  const r1 = store.voidUnresolvedBet(session.id, w1.id, lease.fencing_token, "reconcile:void:s:9:tx", "void_unresolved_bet");
  assert.equal(r1.duplicate, false);
  const r2 = store.voidUnresolvedBet(session.id, w1.id, lease.fencing_token, "reconcile:void:s:9:tx", "void_unresolved_bet");
  assert.equal(r2.duplicate, true);

  const after = store.getSession(session.id);
  assert.equal(after.current_balance, 1000);
  assert.equal(after.active_bet, null);
  const adjs = store.listTransactions(session.id).filter((t) => t.transaction_type === "ADJUSTMENT");
  assert.equal(adjs.length, 1);
  assert.equal(adjs[0].outcome, "VOIDED");
});

test("two workers competing: only lease owner can mutate; loser gets fencing_mismatch", (t) => {
  const store = makeStore(t);
  const w1 = store.registerWorker({ name: "w1" });
  const w2 = store.registerWorker({ name: "w2" });
  const session = store.ensureSession({ userId: "u1", config: { startingBalance: 1000 } });
  const l1 = store.acquireLease(session.id, w1.id, 30);
  assert.equal(l1.ok, true);
  const l2 = store.acquireLease(session.id, w2.id, 30);
  assert.equal(l2.ok, false);

  store.applySessionPatch(session.id, w1.id, l1.fencing_token, { status: "running", desired_state: "running" });
  assert.throws(() => store.placeBet(session.id, w2.id, 999, { roundNumber: 1, amount: 10, cashOutAt: 2, idempotencyKey: "x", metadata: {} }), /Lease\/fencing validation failed/);
});


// Regression: long betting windows outlive the lease TTL unless the wait is sliced
// and the lease renewed mid-wait. Previously a single sleep() let the lease expire,
// allowing a second worker to claim the session mid-round (duplicate rounds, or a
// settlement written with a stale fencing token).
test("long waits are sliced so the lease is renewed before it can expire", async (t) => {
  const { planLeaseSlices } = await import("../src/worker-core.js");
  const ttl = 30;

  // Default config (5s window, speed 1) finishes well inside one lease.
  const normal = planLeaseSlices(5000, ttl);
  assert.equal(normal.renewals, 0);
  assert.ok(normal.slices * normal.sliceMs <= 10000);

  // Worst case from validateConfig: 15s window at speed 0.25 = 60s wait.
  const worst = planLeaseSlices(15000 / 0.25, ttl);
  assert.equal(worst.sliceMs, 10000); // TTL/3
  assert.ok(worst.renewals >= 5, `expected >=5 renewals, got ${worst.renewals}`);

  // Every slice must be strictly shorter than the lease TTL, or it could expire mid-slice.
  assert.ok(worst.sliceMs < ttl * 1000);

  // A zero/negative wait must not schedule renewals.
  assert.equal(planLeaseSlices(0, ttl).slices, 0);
  assert.equal(planLeaseSlices(-5, ttl).renewals, 0);
});

// End-to-end proof against the real coordination store: renewing in TTL/3 slices keeps
// ownership for the whole window, so a competing worker can never steal the session.
// (Before the fix, a single 60s sleep against a 30s lease let worker B take over mid-round.)
test("sliced wait renews the lease and keeps a competing worker out", async (t) => {
  const { planLeaseSlices } = await import("../src/worker-core.js");
  const store = makeStore(t);
  const wa = store.registerWorker({ name: "wa", version: "2.0.0", host: "test", pid: 1 });
  const wb = store.registerWorker({ name: "wb", version: "2.0.0", host: "test", pid: 2 });
  const session = store.ensureSession({ userId: "u1" });
  const sessionId = session.id;
  const ttl = 15;

  // Drive the store's clock explicitly instead of sleeping 45s of real time.
  let clock = Date.now();
  store.now = () => new Date(clock);

  const lease = store.acquireLease(sessionId, wa.id, ttl);
  assert.equal(lease.ok, true);

  const { sliceMs, renewals } = planLeaseSlices(ttl * 3 * 1000, ttl);
  assert.ok(renewals > 0, "a 3x-TTL wait must require renewals");
  assert.ok(sliceMs < ttl * 1000, "a slice must never outlast the lease");

  for (let i = 0; i < renewals; i++) {
    // Mid-wait: worker B must be refused while worker A still holds a live lease.
    const steal = store.acquireLease(sessionId, wb.id, ttl);
    assert.equal(steal.ok, false, `steal must fail at slice ${i}`);
    assert.equal(steal.reason, "lease_held");

    clock += sliceMs;
    const renewed = store.renewLease(sessionId, wa.id, lease.fencing_token, ttl);
    assert.equal(renewed.ok, true, `renewal ${i} must succeed`);
  }

  // Control: stop renewing and the lease really does lapse, proving the test is sensitive.
  clock += (ttl + 1) * 1000;
  const stealAfterLapse = store.acquireLease(sessionId, wb.id, ttl);
  assert.equal(stealAfterLapse.ok, true, "without renewal the lease lapses");
  assert.notEqual(stealAfterLapse.fencing_token, lease.fencing_token);
});
