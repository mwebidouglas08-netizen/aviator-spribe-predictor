#!/usr/bin/env node
/**
 * Worker liveness check.
 *
 * "The worker is deployed" and "the worker is running" are different claims, and
 * only the database can settle the second one. This script answers it from
 * authoritative state — worker_nodes.last_heartbeat_at — instead of trusting a
 * hosting dashboard, which will happily show a green service whose process is
 * crashing on boot.
 *
 * Usage:
 *   node scripts/worker-status.js                 # human-readable report
 *   node scripts/worker-status.js --json          # machine-readable
 *   node scripts/worker-status.js --max-age 120   # staleness threshold, seconds
 *
 * Exit codes:
 *   0  at least one worker heartbeat is within the threshold
 *   1  no worker is live (no rows, or every heartbeat is stale)
 *   2  configuration or connectivity problem (cannot determine)
 *
 * Requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY. The service-role key never
 * leaves this process; nothing secret is printed.
 */

import { createClient } from "@supabase/supabase-js";

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const maxAgeIdx = args.indexOf("--max-age");
// A heartbeat older than this means the worker is not running. The worker's default
// heartbeat interval is 5s; 90s tolerates a slow tick without hiding a dead process.
const maxAgeSeconds = maxAgeIdx !== -1 ? Number(args[maxAgeIdx + 1]) : 90;

function parseMaxAge() {
  if (maxAgeIdx === -1) return 90;
  const n = Number(args[maxAgeIdx + 1]);
  if (!Number.isFinite(n) || n <= 0) {
    console.error("--max-age requires a positive number of seconds");
    process.exit(2);
  }
  return n;
}
const threshold = parseMaxAge();

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!url || !key) {
  const missing = [!url && "SUPABASE_URL", !key && "SUPABASE_SERVICE_ROLE_KEY"].filter(Boolean);
  console.error(`Cannot check worker status: missing ${missing.join(", ")}.`);
  console.error("These are the same variables the worker itself needs.");
  process.exit(2);
}

const db = createClient(url, key, { auth: { persistSession: false } });

const { data: workers, error: workersError } = await db
  .from("worker_nodes")
  .select("id, name, status, host, version, last_heartbeat_at, created_at")
  .order("created_at", { ascending: false })
  .limit(20);

if (workersError) {
  console.error(`Cannot read worker_nodes: ${workersError.message}`);
  process.exit(2);
}

const { data: leases, error: leaseError } = await db
  .from("session_leases")
  .select("session_id, worker_id, fencing_token, status, expires_at")
  .eq("status", "active");

if (leaseError) {
  console.error(`Cannot read session_leases: ${leaseError.message}`);
  process.exit(2);
}

const now = Date.now();
const annotated = (workers || []).map((w) => {
  const last = w.last_heartbeat_at ? new Date(w.last_heartbeat_at).getTime() : null;
  const ageSeconds = last ? Math.round((now - last) / 1000) : null;
  return {
    ...w,
    heartbeat_age_seconds: ageSeconds,
    live: ageSeconds !== null && ageSeconds <= threshold,
    // A worker that stopped cleanly is reported as such rather than "dead".
    reason: ageSeconds === null ? "never_heartbeated" : ageSeconds <= threshold ? "live" : "stale",
  };
});

const live = annotated.filter((w) => w.live && w.status !== "stopped");
const activeLeases = (leases || []).filter((l) => new Date(l.expires_at).getTime() > now);

const verdict = live.length > 0 ? "LIVE" : "NOT LIVE";

const report = {
  verdict,
  checked_at: new Date(now).toISOString(),
  stale_threshold_seconds: threshold,
  live_workers: live.length,
  total_worker_rows: annotated.length,
  active_leases: activeLeases.length,
  workers: annotated,
  leases: activeLeases,
};

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(live.length > 0 ? 0 : 1);
}

console.log(`Worker status: ${verdict}`);
console.log(`  checked:        ${report.checked_at}`);
console.log(`  stale after:    ${threshold}s without a heartbeat`);
console.log(`  worker rows:    ${annotated.length}`);
console.log(`  live workers:   ${live.length}`);
console.log(`  active leases:  ${activeLeases.length}`);

if (annotated.length === 0) {
  console.log("");
  console.log("No worker has ever registered. A worker is only live once it has written");
  console.log("a worker_nodes row and is refreshing last_heartbeat_at. See");
  console.log("PRODUCTION_DEPLOYMENT.md §7 for the deployment steps.");
} else {
  console.log("");
  for (const w of annotated) {
    const age = w.heartbeat_age_seconds === null ? "never" : `${w.heartbeat_age_seconds}s ago`;
    console.log(`  ${w.live ? "LIVE " : "dead "} ${w.name} (${w.status}) last heartbeat ${age}`);
  }
}

process.exit(live.length > 0 ? 0 : 1);
