import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";

// scripts/worker-status.js is the only sanctioned way to answer "is the worker live?".
// Its contract matters more than its output: it must never report LIVE without a real,
// recent heartbeat, and it must fail closed when it cannot check.

const script = path.resolve(import.meta.dirname, "..", "scripts", "worker-status.js");

function run(env, args = []) {
  // Strip any ambient Supabase credentials so the test controls configuration.
  const base = { ...process.env };
  delete base.SUPABASE_URL;
  delete base.SUPABASE_SERVICE_ROLE_KEY;
  return spawnSync(process.execPath, [script, ...args], {
    env: { ...base, ...env },
    encoding: "utf8",
  });
}

test("exits 2 and names the missing variables when unconfigured", () => {
  const r = run({});
  assert.equal(r.status, 2);
  assert.match(r.stderr, /SUPABASE_URL/);
  assert.match(r.stderr, /SUPABASE_SERVICE_ROLE_KEY/);
});

test("exits 2 rather than guessing when only one credential is present", () => {
  assert.equal(run({ SUPABASE_URL: "https://x.supabase.co" }).status, 2);
  assert.equal(run({ SUPABASE_SERVICE_ROLE_KEY: "k" }).status, 2);
});

test("rejects a nonsensical staleness threshold instead of silently using it", () => {
  const env = { SUPABASE_URL: "https://x.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "k" };
  for (const bad of ["abc", "0", "-5"]) {
    const r = run(env, ["--max-age", bad]);
    assert.equal(r.status, 2, `--max-age ${bad} should be rejected`);
  }
});

// The critical rule from the project brief: never claim the worker is live without a
// verified heartbeat. Unreachable Supabase must be exit 2 (cannot determine), never
// exit 0 (live) and never exit 1 (which would assert "definitely not running").
test("fails closed with exit 2 when the database cannot be reached", () => {
  const r = run(
    // Reserved TEST-NET-1 address: guaranteed not to be a real Supabase endpoint.
    { SUPABASE_URL: "https://192.0.2.1.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "not-a-key" },
    ["--json"]
  );
  assert.equal(r.status, 2, `expected exit 2, got ${r.status}: ${r.stderr}`);
  assert.doesNotMatch(r.stdout, /"verdict":\s*"LIVE"/);
});
