import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export class RiskManager {
  constructor(config, ledger, statePath = null) {
    this.config = config;
    this.ledger = ledger;
    this.statePath = statePath;

    this.state = this.#loadState();

    this.consecutiveLosses = this.state.consecutiveLosses;
    this.sessionBets = this.state.sessionBets;
    this.sessionNet = this.state.sessionNet;
    this.haltedReason = this.state.haltedReason;
    this.sessionId = this.state.sessionId;
  }

  #defaultState() {
    return {
      sessionId: crypto.randomUUID(),
      consecutiveLosses: 0,
      sessionBets: 0,
      sessionNet: 0,
      haltedReason: null,
      updatedAt: new Date().toISOString()
    };
  }

  #loadState() {
    if (!this.statePath || !fs.existsSync(this.statePath)) {
      return this.#defaultState();
    }

    let state;

    try {
      state = JSON.parse(fs.readFileSync(this.statePath, "utf8"));
    } catch {
      throw new Error("Risk session file is corrupted. Manual recovery is required.");
    }

    if (
      !state ||
      typeof state !== "object" ||
      Array.isArray(state) ||
      typeof state.sessionId !== "string" ||
      !state.sessionId ||
      !Number.isInteger(state.consecutiveLosses) ||
      state.consecutiveLosses < 0 ||
      !Number.isInteger(state.sessionBets) ||
      state.sessionBets < 0 ||
      !Number.isFinite(state.sessionNet) ||
      (state.haltedReason !== null && typeof state.haltedReason !== "string")
    ) {
      throw new Error("Risk session file contains invalid state.");
    }

    return state;
  }

  #save() {
    if (!this.statePath) return;

    const nextState = {
      sessionId: this.sessionId,
      consecutiveLosses: this.consecutiveLosses,
      sessionBets: this.sessionBets,
      sessionNet: this.sessionNet,
      haltedReason: this.haltedReason,
      updatedAt: new Date().toISOString()
    };

    const directory = path.dirname(this.statePath);
    fs.mkdirSync(directory, { recursive: true });

    const temp = `${this.statePath}.${process.pid}.${crypto.randomUUID()}.tmp`;

    try {
      fs.writeFileSync(temp, JSON.stringify(nextState, null, 2), {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx"
      });

      fs.renameSync(temp, this.statePath);
      this.state = nextState;
    } catch (error) {
      try {
        if (fs.existsSync(temp)) fs.unlinkSync(temp);
      } catch {}

      throw new Error(`Unable to persist risk session: ${error.message}`);
    }
  }

  canBet(amount) {
    if (!Number.isFinite(amount) || amount <= 0) {
      return this.#halt("Invalid simulated bet amount.");
    }

    if (this.haltedReason) {
      return { allowed: false, reason: this.haltedReason };
    }

    const balance = this.ledger.snapshot().balance;

    if (this.sessionBets >= this.config.maxBetsPerSession) {
      return this.#halt("Maximum bets per session reached.");
    }

    if (this.consecutiveLosses >= this.config.maxConsecutiveLosses) {
      return this.#halt("Maximum consecutive losses reached.");
    }

    if (this.sessionNet <= -this.config.maxSessionLoss) {
      return this.#halt("Session loss limit reached.");
    }

    if (this.sessionNet >= this.config.maxSessionProfit) {
      return this.#halt("Session profit target reached.");
    }

    if (balance - amount < this.config.minBalanceReserve) {
      return this.#halt("Minimum balance reserve would be breached.");
    }

    if (balance < amount) {
      return this.#halt("Insufficient simulated balance.");
    }

    return { allowed: true };
  }

  onBet() {
    if (this.haltedReason) {
      throw new Error("Cannot register a bet while the risk manager is halted.");
    }

    this.sessionBets += 1;
    this.#save();
  }

  onSettlement(net) {
    if (!Number.isFinite(net)) {
      throw new Error("Invalid settlement amount.");
    }

    this.sessionNet = Math.round((this.sessionNet + net) * 100) / 100;

    this.consecutiveLosses = net < 0
      ? this.consecutiveLosses + 1
      : 0;

    if (this.sessionNet <= -this.config.maxSessionLoss) {
      this.haltedReason = "Session loss limit reached.";
    } else if (this.sessionNet >= this.config.maxSessionProfit) {
      this.haltedReason = "Session profit target reached.";
    } else if (this.consecutiveLosses >= this.config.maxConsecutiveLosses) {
      this.haltedReason = "Maximum consecutive losses reached.";
    }

    this.#save();
  }

  #halt(reason) {
    this.haltedReason = reason;
    this.#save();

    return {
      allowed: false,
      reason
    };
  }

  stop(reason = "Stopped by user.") {
    this.haltedReason = reason;
    this.#save();
  }

  clear() {
    this.haltedReason = null;
    this.#save();
  }

  resetSession() {
    const fresh = this.#defaultState();

    this.sessionId = fresh.sessionId;
    this.consecutiveLosses = 0;
    this.sessionBets = 0;
    this.sessionNet = 0;
    this.haltedReason = null;

    this.#save();
  }

  stats() {
    return {
      sessionId: this.sessionId,
      sessionBets: this.sessionBets,
      sessionNet: this.sessionNet,
      consecutiveLosses: this.consecutiveLosses,
      haltedReason: this.haltedReason
    };
  }
}