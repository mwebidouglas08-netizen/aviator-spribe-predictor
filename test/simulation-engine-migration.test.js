/**
 * Static guarantees for the in-database simulation engine migration (0011).
 *
 * These are hermetic: they read the migration text, not a database. They exist
 * because the failures that actually bit this project were structural, not
 * logic typos - a Scheduler that could never reach the engine, a function that
 * silently wrote NULL into a NOT NULL column, and a round that was reopened on
 * every tick. Each test below pins one of those invariants so a future edit
 * cannot quietly undo it.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const MIGRATION = path.join(
  process.cwd(),
  "supabase",
  "migrations",
  "0011_in_database_simulation_engine.sql"
);

const sql = fs.readFileSync(MIGRATION, "utf8");
const lower = sql.toLowerCase();

test("engine migration is forward-only: no destructive statements", () => {
  // The project rule is that production data is never dropped, truncated or
  // recreated by a migration. Unschedule and revoke are fine; DDL that removes
  // data is not.
  assert.equal(/\bdrop\s+table\b/.test(lower), false, "must not drop tables");
  assert.equal(/\btruncate\b/.test(lower), false, "must not truncate");
  assert.equal(/\bdrop\s+schema\b/.test(lower), false, "must not drop schemas");
  assert.equal(/\bdrop\s+database\b/.test(lower), false, "must not drop databases");
});

test("engine migration only adds functions inside the simulation schema", () => {
  const executable = sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");

  const created =
    executable.match(/create\s+or\s+replace\s+function\s+public\.([a-z0-9_]+)/gi) || [];
  const names = created.map((line) => line.split(".").pop().toLowerCase());

  assert.deepEqual(names.sort(), [
    "simulation_engine_crash_multiplier",
    "simulation_engine_process_commands",
    "simulation_engine_tick",
    "simulation_engine_worker_id",
  ]);

  // Every one of them is SECURITY DEFINER with a pinned search_path. A definer
  // function without a fixed search_path is a privilege-escalation foot-gun.
  const definerCount = (executable.match(/security definer/gi) || []).length;
  const searchPathCount = (executable.match(/set search_path = public/gi) || []).length;
  assert.equal(definerCount, names.length);
  assert.equal(searchPathCount, names.length);
});

test("engine entry points are not executable by browser roles", () => {
  // A browser must never be able to tick the engine or settle a bet.
  for (const fn of [
    "simulation_engine_worker_id\\(\\)",
    "simulation_engine_crash_multiplier\\(uuid, integer\\)",
    "simulation_engine_process_commands\\(integer\\)",
    "simulation_engine_tick\\(integer\\)",
  ]) {
    const revoke = new RegExp(`revoke all on function public\\.${fn} from public, anon, authenticated`, "i");
    const grant = new RegExp(`grant execute on function public\\.${fn} to service_role, postgres`, "i");
    assert.match(sql, revoke, `missing revoke for ${fn}`);
    assert.match(sql, grant, `missing service_role grant for ${fn}`);
  }
});

test("engine reuses the existing worker RPCs instead of reimplementing them", () => {
  // Leases, fencing and idempotency live in the worker RPCs. The engine must
  // delegate to them so worker.js stays a drop-in replacement and the two can
  // never write concurrently for one session.
  for (const rpc of [
    "acquire_session_lease",
    "release_session_lease",
    "worker_upsert_round",
    "worker_place_simulated_bet",
    "worker_settle_simulated_bet",
    "worker_record_event",
    "claim_next_simulation_command",
    "ack_simulation_command",
  ]) {
    assert.ok(lower.includes(`public.${rpc}(`), `engine must call public.${rpc}`);
  }
});

test("engine never writes rounds directly around the NOT NULL crash_multiplier", () => {
  // simulation_rounds.crash_multiplier is NOT NULL CHECK (>= 1) with no
  // default, so a raw INSERT without it fails. Rounds must be created through
  // worker_upsert_round, which supplies coalesce(p_crash_multiplier, 1).
  assert.equal(
    /insert\s+into\s+public\.simulation_rounds/i.test(sql),
    false,
    "rounds must be created via worker_upsert_round, not a raw insert"
  );
});

test("engine resumes the in-flight round instead of opening a new one per tick", () => {
  // worker_upsert_round advances next_round_number as soon as a round exists.
  // Keying the round off next_round_number therefore opened a fresh round on
  // every scheduler window; the engine must look for an open round first.
  assert.match(
    sql,
    /phase\s+in\s*\('BETTING',\s*'RUNNING'\)/i,
    "tick must select the in-flight round by phase"
  );
  assert.match(
    sql,
    /order\s+by\s+round_number\s+desc/i,
    "tick must take the highest open round"
  );
});

test("engine only settles a bet once the multiplier reached the crash point", () => {
  // Guessing an outcome is how a paper balance becomes wrong. A LOSS may only
  // be written after the simulated multiplier has actually reached the stored
  // crash value, and a WIN only while still below it.
  assert.match(sql, /v_target\s*<\s*v_crash/i, "win must require multiplier below crash");
  assert.match(sql, /if\s+v_mult\s*<\s*v_crash\s+then/i, "round continues while below crash");
});

test("engine crash curve mirrors the worker's illustrative generator", () => {
  // Both drivers must agree on the curve, otherwise a failover changes outcomes.
  assert.match(sql, /0\.99\s*\/\s*\(1\s*-/i);
  assert.match(sql, /least\(100,\s*greatest\(1,/i);
  assert.match(sql, /exp\(v_elapsed\s*\/\s*10\.0\)/i);
});

test("engine schedules both jobs idempotently at 5 second granularity", () => {
  assert.match(lower, /cron\.schedule\(\s*'simulation_engine_process_commands'/);
  assert.match(lower, /cron\.schedule\(\s*'simulation_engine_tick'/);
  assert.equal(
    (sql.match(/'5 seconds'/g) || []).length,
    2,
    "both jobs must run every 5 seconds"
  );

  // cron.unschedule raises when the job is absent, so each call needs a guard.
  const guarded = (sql.match(/exception when others then/g) || []).length;
  assert.ok(guarded >= 2, "unschedule calls must swallow a missing job");
});

test("engine is explicitly simulation-only", () => {
  const banned = [/spribe/i, /odibet/i, /aviator\./i, /api\./i, /http/i];
  for (const pattern of banned) {
    const matches = sql.match(pattern) || [];
    // The words may appear in the header comment explaining scope, but never in
    // executable SQL.
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    assert.equal(
      pattern.test(executable),
      false,
      `engine SQL must not reference ${pattern}`
    );
    assert.ok(Array.isArray(matches));
  }
});
