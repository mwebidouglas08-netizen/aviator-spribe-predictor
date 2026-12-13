import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export class Ledger {
  constructor(filePath, startingBalance) {
    if (!Number.isFinite(startingBalance) || startingBalance <= 0) {
      throw new Error("Invalid starting balance.");
    }

    this.filePath = filePath;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.state = this.#load(startingBalance);
  }

  #load(startingBalance) {
    let parsed;

    try {
      parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") {
        return {
          balance: startingBalance,
          initialBalance: startingBalance,
          transactions: []
        };
      }

      throw new Error(`Unable to load ledger: ${error.message}`);
    }

    // Support migrated v2 store shape by extracting active session view if present.
    if (parsed && parsed.version === 2 && parsed.sessions && parsed.transactions) {
      const sessions = Object.values(parsed.sessions);
      const session = sessions.sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")))[0];
      if (!session) {
        return { balance: startingBalance, initialBalance: startingBalance, transactions: [] };
      }
      const txs = parsed.transactions
        .filter((t) => t.session_id === session.id)
        .map((t) => ({
          id: t.id,
          timestamp: t.created_at,
          type: t.transaction_type,
          amount: t.amount ?? undefined,
          credit: t.credit ?? undefined,
          balanceAfter: t.balance_after ?? undefined,
          net: t.net ?? undefined,
          roundId: t.round_number ?? undefined,
          multiplier: t.multiplier ?? undefined,
          outcome: t.outcome ?? undefined,
          simulated: t.metadata?.simulated ?? true,
        }));
      return {
        balance: Number(session.current_balance),
        initialBalance: Number(session.initial_balance),
        transactions: txs,
      };
    }

    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      !Number.isFinite(parsed.balance) ||
      parsed.balance < 0 ||
      !Number.isFinite(parsed.initialBalance) ||
      parsed.initialBalance <= 0 ||
      !Array.isArray(parsed.transactions) ||
      parsed.transactions.length > 50000
    ) {
      throw new Error("Ledger file contains invalid state.");
    }

    for (const transaction of parsed.transactions) {
      if (
        !transaction ||
        typeof transaction !== "object" ||
        Array.isArray(transaction) ||
        typeof transaction.id !== "string" ||
        !transaction.id ||
        typeof transaction.type !== "string" ||
        !transaction.type ||
        typeof transaction.timestamp !== "string" ||
        !Number.isFinite(Date.parse(transaction.timestamp))
      ) {
        throw new Error("Ledger contains an invalid transaction.");
      }

      for (const field of ["amount", "credit", "balanceAfter", "net"]) {
        if (
          transaction[field] !== undefined &&
          !Number.isFinite(transaction[field])
        ) {
          throw new Error(`Invalid transaction field: ${field}.`);
        }
      }
    }

    return parsed;
  }

  snapshot() {
    try {
      return structuredClone(this.state);
    } catch (error) {
      console.error("[ledger] structuredClone failed", { message: error?.message || String(error) });
      return JSON.parse(JSON.stringify(this.state));
    }
  }

  #createTransaction(type, details = {}) {
    if (typeof type !== "string" || !type.trim()) {
      throw new Error("Transaction type is required.");
    }

    if (!details || typeof details !== "object" || Array.isArray(details)) {
      throw new Error("Invalid transaction details.");
    }

    return {
      ...details,
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      type
    };
  }

  #commit(nextState) {
    const temp = `${this.filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;

    try {
      fs.writeFileSync(
        temp,
        JSON.stringify(nextState, null, 2),
        {
          encoding: "utf8",
          mode: 0o600,
          flag: "wx"
        }
      );

      fs.renameSync(temp, this.filePath);

      // Update memory only after the disk write succeeds.
      this.state = nextState;
    } catch (error) {
      try {
        if (fs.existsSync(temp)) {
          fs.unlinkSync(temp);
        }
      } catch {}

      throw new Error(`Unable to commit ledger transaction: ${error.message}`);
    }
  }

  record(type, details = {}) {
    const transaction = this.#createTransaction(type, details);

    const nextState = {
      ...this.state,
      transactions: [
        transaction,
        ...this.state.transactions
      ].slice(0, 50000)
    };

    this.#commit(nextState);
    return transaction;
  }

  debit(amount, details = {}) {
    if (!Number.isFinite(amount) || amount <= 0 || amount > this.state.balance) {
      throw new Error("Invalid debit or insufficient simulated balance.");
    }

    const debitAmount = round(amount);

    if (debitAmount <= 0) {
      throw new Error("Debit amount is too small.");
    }

    const newBalance = round(this.state.balance - debitAmount);

    if (newBalance < 0) {
      throw new Error("Debit would create a negative balance.");
    }

    const transaction = this.#createTransaction("BET_PLACED", {
      ...details,
      amount: debitAmount,
      balanceAfter: newBalance
    });

    const nextState = {
      ...this.state,
      balance: newBalance,
      transactions: [
        transaction,
        ...this.state.transactions
      ].slice(0, 50000)
    };

    this.#commit(nextState);
    return transaction;
  }

  credit(amount, details = {}) {
    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error("Invalid credit.");
    }

    const creditAmount = round(amount);
    const newBalance = round(this.state.balance + creditAmount);

    if (!Number.isFinite(newBalance)) {
      throw new Error("Credit would exceed the supported balance.");
    }

    const transaction = this.#createTransaction("BET_SETTLED", {
      ...details,
      credit: creditAmount,
      balanceAfter: newBalance
    });

    const nextState = {
      ...this.state,
      balance: newBalance,
      transactions: [
        transaction,
        ...this.state.transactions
      ].slice(0, 50000)
    };

    this.#commit(nextState);
    return transaction;
  }

  reset(startingBalance) {
    if (!Number.isFinite(startingBalance) || startingBalance <= 0) {
      throw new Error("Invalid reset balance.");
    }

    const balance = round(startingBalance);

    const transaction = this.#createTransaction("SESSION_RESET", {
      startingBalance: balance
    });

    const nextState = {
      balance,
      initialBalance: balance,
      transactions: [transaction]
    };

    this.#commit(nextState);
  }
}

export function round(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}
