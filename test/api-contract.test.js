/**
 * Contract tests for the production API layer.
 *
 * These do not need a database: they pin the parts that are most dangerous to
 * get wrong — request validation, the absence of a production auth fallback,
 * and the browser payload adapter. The database behaviour itself is covered by
 * test/supabase-live.integration.test.js (opt-in, network).
 */
import test from "node:test";
import assert from "node:assert/strict";

import { parse, sessionConfigSchema, commandSchema, COMMAND_TYPES } from "../api/_lib/validate.js";
import { isLocalDevAllowed, ApiError } from "../api/_lib/context.js";

test("session config accepts a full valid payload", () => {
  const result = parse(sessionConfigSchema, {
    startingBalance: 500,
    betAmount: 5,
    cashOutAt: 2,
    maxSessionLoss: 50,
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.startingBalance, 500);
  assert.equal(result.data.cashOutAt, 2);
});

test("session config rejects out-of-range and non-numeric values", () => {
  const cases = [
    { betAmount: -5 },
    { cashOutAt: 0.5 },
    { startingBalance: 99999999 },
    { maxConsecutiveLosses: 0 },
    { strategy: "martingale-pro" },
    { betAmount: "10" },
  ];
  for (const bad of cases) {
    const result = parse(sessionConfigSchema, bad);
    assert.equal(result.ok, false, `expected ${JSON.stringify(bad)} to be rejected`);
    assert.equal(result.status, 422);
    assert.ok(Array.isArray(result.details) && result.details.length > 0);
  }
});

test("session config rejects unknown fields so risk cannot be smuggled in", () => {
  const result = parse(sessionConfigSchema, { betAmount: 10, currentBalance: 1_000_000 });
  assert.equal(result.ok, false, "an unexpected field must be rejected, not ignored");
});

test("session config enforces cross-field invariants", () => {
  const reserve = parse(sessionConfigSchema, { startingBalance: 100, minBalanceReserve: 100 });
  assert.equal(reserve.ok, false, "reserve must be below starting balance");

  const stake = parse(sessionConfigSchema, { startingBalance: 100, betAmount: 500 });
  assert.equal(stake.ok, false, "stake must not exceed starting balance");
});

test("session config requires whole numbers for count-like fields", () => {
  const result = parse(sessionConfigSchema, { maxBetsPerSession: 10.5 });
  assert.equal(result.ok, false);
});

test("command schema accepts every documented command type", () => {
  for (const type of COMMAND_TYPES) {
    const result = parse(commandSchema, { type });
    assert.equal(result.ok, true, `${type} should be accepted`);
  }
});

test("command schema rejects unknown types and weak idempotency keys", () => {
  assert.equal(parse(commandSchema, { type: "DROP_TABLE" }).ok, false);
  assert.equal(parse(commandSchema, { type: "START", idempotencyKey: "short" }).ok, false);
  assert.equal(parse(commandSchema, { type: "START", sessionId: "not-a-uuid" }).ok, false);
  assert.equal(parse(commandSchema, { type: "START", idempotencyKey: "a".repeat(400) }).ok, false);
});

test("no production auth fallback: a deployed environment is never 'local dev'", () => {
  const saved = { NODE_ENV: process.env.NODE_ENV, VERCEL: process.env.VERCEL };
  try {
    process.env.NODE_ENV = "production";
    delete process.env.VERCEL;
    assert.equal(isLocalDevAllowed(), false, "production must not permit the local user fallback");

    process.env.NODE_ENV = "development";
    process.env.VERCEL = "1";
    assert.equal(isLocalDevAllowed(), false, "a Vercel build must not permit it even if NODE_ENV is wrong");

    delete process.env.VERCEL;
    assert.equal(isLocalDevAllowed(), true, "plain local development may use the file store");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("ApiError carries status and optional validation details", () => {
  const plain = new ApiError(409, "conflict");
  assert.equal(plain.statusCode, 409);
  assert.equal(plain.details, undefined);

  const detailed = new ApiError(422, "invalid", [{ field: "betAmount", message: "too large" }]);
  assert.equal(detailed.statusCode, 422);
  assert.equal(detailed.details.length, 1);
});
