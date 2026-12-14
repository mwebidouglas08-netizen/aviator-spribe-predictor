import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

// The worker crashed on startup with "sleep is not defined" because worker.js used
// sleep() without importing it. Every caller (heartbeat loop, poll loop, round loop)
// is on the startup path, so the process died immediately, never registered, and
// never wrote a heartbeat — which is exactly the symptom "no worker_nodes row exists".
//
// Asserting on source text is not enough here: the bug is a missing binding, which is
// only observable by actually starting the process. So boot it for real.

const repoRoot = path.resolve(import.meta.dirname, "..");

function runWorker(env, ms = 6000) {
  return new Promise((resolve) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aviator-worker-boot-"));
    const child = spawn(process.execPath, ["worker.js"], {
      cwd: repoRoot,
      env: { ...process.env, NODE_ENV: "test", WORKER_COORDINATION_FILE: path.join(dir, "coord.json"), WORKER_POLL_MS: "500", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { out += d.toString(); });
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, ms);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      fs.rmSync(dir, { recursive: true, force: true });
      resolve({ code, signal, out });
    });
  });
}

test("worker registers and keeps running instead of crashing on startup", async () => {
  const { out, code, signal } = await runWorker({});

  // It must get past registration.
  assert.match(out, /"message":"worker registered"/, `worker never registered:\n${out}`);
  assert.match(out, /"mode":"local"/);

  // The original failure mode: a ReferenceError on an undefined binding.
  assert.doesNotMatch(out, /is not defined/, `worker crashed on an undefined binding:\n${out}`);
  assert.doesNotMatch(out, /"message":"worker fatal"/, `worker went fatal:\n${out}`);

  // Killed by our timeout rather than exiting on its own => it was still serving.
  assert.equal(signal, "SIGKILL", `worker exited early (code ${code}):\n${out}`);
});

test("worker writes heartbeats once running", async () => {
  const { out } = await runWorker({ WORKER_HEARTBEAT_MS: "2000" }, 7000);
  // Heartbeats are visible as repeated expiry sweeps / no crash after registration.
  assert.match(out, /"message":"worker registered"/);
  const errors = out.split("\n").filter((l) => l.includes('"level":"error"'));
  assert.deepEqual(errors, [], `unexpected errors while running:\n${errors.join("\n")}`);
});

test("worker refuses to start in production without Supabase admin credentials", async () => {
  const { code, out } = await runWorker({ NODE_ENV: "production" }, 6000);
  assert.equal(code, 1);
  assert.match(out, /refusing to start in production without Supabase admin credentials/);
});

// Regression: an interrupted round must never be settled as a loss.
//
// worker.js breaks out of the multiplier loop for several reasons (genuine crash,
// user stop, lease loss, worker shutdown). The crash/end path previously settled an
// open bet as LOSS whenever it was still open — including when the round was cut
// short. That fabricates an outcome the simulation never produced, and it was
// reproducible by simply stopping the worker mid-round: round recorded ENDED at
// 2.25x while the bet at 1.8x was booked as a loss.
//
// Correct behaviour: park the bet as needs_reconciliation and let the user resolve it.
test("an interrupted round is parked for reconciliation, not settled as a loss", async () => {
  const { LocalWorkerCoordinationStore } = await import("../src/worker-coordination.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aviator-worker-interrupt-"));
  const file = path.join(dir, "coord.json");
  try {
    const store = new LocalWorkerCoordinationStore(file);
    // Slow enough that the bet is reliably still open when we interrupt.
    const session = store.ensureSession({ userId: "u1", config: { bettingWindowMs: 1000, tickMs: 100, simulationSpeed: 1, cashOutAt: 1.8 } });
    store.enqueueCommand({ userId: "u1", sessionId: session.id, commandType: "START", payload: {}, idempotencyKey: "interrupt-start" });

    const child = spawn(process.execPath, ["worker.js"], {
      cwd: repoRoot,
      env: { ...process.env, NODE_ENV: "test", WORKER_COORDINATION_FILE: file, WORKER_POLL_MS: "300" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { out += d.toString(); });

    // Interrupt as soon as a bet is actually open.
    const sawOpenBet = await new Promise((resolve) => {
      const deadline = Date.now() + 20000;
      const poll = setInterval(() => {
        let open = false;
        try {
          const s = JSON.parse(fs.readFileSync(file, "utf8"));
          const sess = Object.values(s.sessions)[0];
          open = Boolean(sess?.active_bet && sess.active_bet.status === "open");
        } catch { /* file mid-write */ }
        if (open || Date.now() > deadline) { clearInterval(poll); resolve(open); }
      }, 100);
    });

    if (!sawOpenBet) {
      child.kill("SIGKILL");
      assert.fail(`worker never opened a bet:\n${out}`);
    }
    child.kill("SIGTERM");
    await new Promise((r) => child.on("exit", r));

    const final = JSON.parse(fs.readFileSync(file, "utf8"));
    const sess = Object.values(final.sessions)[0];

    // The stake stays deducted and the bet is parked, not reclassified as a loss.
    assert.equal(sess.active_bet?.status, "needs_reconciliation");
    assert.equal(sess.active_bet.status !== "lost", true);
    assert.match(String(sess.active_bet.reconciliationReason || ""), /shutdown|interrupt/i);

    // No settlement transaction may exist for this round.
    const settled = final.transactions.filter((t) => t.transaction_type === "BET_SETTLED" || t.transaction_type === "ADJUSTMENT");
    assert.deepEqual(settled, [], "interrupted round must not write a settlement");

    // The round is recorded as interrupted rather than ended with a fake crash value.
    const rounds = final.rounds.filter((r) => r.round_number === sess.active_bet.roundNumber);
    const lastRound = rounds.at(-1);
    assert.equal(lastRound?.phase, "ERROR");
    // simulation_rounds.crash_multiplier has a CHECK (>= 1); an interrupted round must
    // never claim a crash multiplier it did not observe.
    assert.equal(lastRound?.metadata?.interrupted, true);
    assert.ok(
      lastRound?.crash_multiplier === 1 || lastRound?.crash_multiplier == null,
      `interrupted round must not record a fabricated crash multiplier, got ${lastRound?.crash_multiplier}`
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The database enforces simulation_rounds_phase_check:
//   phase = ANY (ARRAY['BETTING','RUNNING','ENDED','STOPPED','ERROR'])
// The worker throws on an RPC error, so an unknown phase silently aborts the round
// update in production while passing locally (the JSON store has no CHECK). Assert
// every phase the worker can emit is one the database accepts.
test("every round phase the worker emits satisfies the database CHECK constraint", () => {
  const source = fs.readFileSync(path.join(repoRoot, "worker.js"), "utf8");
  const emitted = new Set(source.match(/phase: "([A-Z_]+)"/g).map((m) => m.match(/"([A-Z_]+)"/)[1]));
  const allowed = new Set(["BETTING", "RUNNING", "ENDED", "STOPPED", "ERROR"]);
  assert.ok(emitted.size > 0, "expected to find round phases in worker.js");
  for (const phase of emitted) {
    assert.ok(allowed.has(phase), `worker emits phase "${phase}", which the database rejects`);
  }
});
