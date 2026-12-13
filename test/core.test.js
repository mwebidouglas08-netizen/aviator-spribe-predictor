import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { validateConfig } from "../src/config.js";
import { StrategyEngine } from "../src/strategy.js";
import { Ledger } from "../src/ledger.js";

test("config rejects unsafe cash-out threshold", () => {
  assert.throws(() => validateConfig({ cashOutAt: 1.001 }));
});

test("fixed strategy returns configured stake and target", () => {
  const config = validateConfig({ betAmount: 12, cashOutAt: 2 });
  const strategy = new StrategyEngine(config);

  const decision = strategy.decide({
    roundId: 7,
    balance: 100,
    risk: { allowed: true }
  });

  assert.equal(decision.action, "BET");
  assert.equal(decision.amount, 12);
  assert.equal(decision.cashOutAt, 2);
});

test("conservative strategy caps stake at one percent of balance", () => {
  const config = validateConfig({
    strategy: "conservative",
    betAmount: 50
  });

  const decision = new StrategyEngine(config).decide({
    roundId: 1,
    balance: 200,
    risk: { allowed: true }
  });

  assert.equal(decision.amount, 2);
});

test("strategy skips when risk manager blocks betting", () => {
  const strategy = new StrategyEngine(validateConfig({}));

  const decision = strategy.decide({
    roundId: 1,
    balance: 100,
    risk: { allowed: false, reason: "Loss limit" }
  });

  assert.equal(decision.action, "SKIP");
});

function createTestLedger(t) {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "aviator-ledger-test-")
  );

  const file = path.join(directory, "ledger.json");

  t.after(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  return { ledger: new Ledger(file, 1000), file };
}

test("ledger rejects invalid persisted balances", t => {
  const { file } = createTestLedger(t);

  fs.writeFileSync(file, JSON.stringify({
    balance: -100,
    initialBalance: 1000,
    transactions: []
  }));

  assert.throws(
    () => new Ledger(file, 1000),
    /invalid state/i
  );
});

test("ledger rejects malformed transaction entries", t => {
  const { file } = createTestLedger(t);

  fs.writeFileSync(file, JSON.stringify({
    balance: 1000,
    initialBalance: 1000,
    transactions: [{ id: "bad-entry" }]
  }));

  assert.throws(
    () => new Ledger(file, 1000),
    /invalid transaction/i
  );
});

test("debit protects accounting fields from supplied details", t => {
  const { ledger } = createTestLedger(t);

  const transaction = ledger.debit(10, {
    amount: 9999,
    balanceAfter: 9999
  });

  assert.equal(transaction.amount, 10);
  assert.equal(transaction.balanceAfter, 990);
  assert.equal(ledger.snapshot().balance, 990);
});

test("ledger rejects debits exceeding available balance", t => {
  const { ledger } = createTestLedger(t);

  assert.throws(
    () => ledger.debit(2000),
    /invalid debit/i
  );

  assert.equal(ledger.snapshot().balance, 1000);
});

test("credit protects accounting fields from supplied details", t => {
  const { ledger } = createTestLedger(t);

  const transaction = ledger.credit(50, {
    credit: 9999,
    balanceAfter: 9999
  });

  assert.equal(transaction.credit, 50);
  assert.equal(transaction.balanceAfter, 1050);
  assert.equal(ledger.snapshot().balance, 1050);
});

test("ledger persists valid transactions across reloads", t => {
  const { ledger, file } = createTestLedger(t);

  ledger.debit(25, { roundId: 1 });

  const reloaded = new Ledger(file, 1000);

  assert.equal(reloaded.snapshot().balance, 975);
  assert.equal(reloaded.snapshot().transactions.length, 1);
});
test("ledger preserves in-memory state when disk commit fails", t => {
  const { ledger, file } = createTestLedger(t);

  ledger.record("TEST_INITIAL");

  const originalState = ledger.snapshot();
  const backupFile = `${file}.preserved`;

  fs.renameSync(file, backupFile);
  fs.mkdirSync(file);

  try {
    assert.throws(
      () => ledger.debit(10),
      /unable to commit ledger transaction/i
    );

    assert.deepEqual(ledger.snapshot(), originalState);
  } finally {
    fs.rmSync(file, { recursive: true, force: true });
    fs.renameSync(backupFile, file);
  }

  const reloaded = new Ledger(file, 1000);

  assert.deepEqual(reloaded.snapshot(), originalState);
});

test("ledger rejects debit amounts that round to zero", t => {
  const { ledger } = createTestLedger(t);

  assert.throws(
    () => ledger.debit(0.001),
    /too small/i
  );

  assert.equal(ledger.snapshot().balance, 1000);
});