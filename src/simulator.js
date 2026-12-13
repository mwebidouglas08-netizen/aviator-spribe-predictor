import { EventEmitter } from "node:events";
import crypto from "node:crypto";

export const ROUND_PHASES = Object.freeze({
  IDLE: "IDLE",
  BETTING: "BETTING",
  RUNNING: "RUNNING",
  ENDED: "ENDED",
  STOPPED: "STOPPED",
  ERROR: "ERROR",
});

export class SimulatedGameConnector extends EventEmitter {
  constructor(config) {
    super();
    this.config = { ...config };
    this.running = false;
    this.roundId = 0;
    this.timer = null;
    this.currentRound = null;
    this._generation = 0;
  }

  updateConfig(config) {
    this.config = { ...this.config, ...config };
  }

  start() {
    if (this.running) return { ok: true, alreadyRunning: true };
    this.running = true;
    this._generation += 1;
    this.#nextRound(this._generation);
    return { ok: true };
  }

  stop(reason = "Stopped") {
    this.running = false;
    this._generation += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.currentRound && this.currentRound.phase !== ROUND_PHASES.ENDED) {
      this.currentRound = { ...this.currentRound, phase: ROUND_PHASES.STOPPED, endedAt: new Date().toISOString(), stopReason: reason };
      this.emit("phase", { phase: ROUND_PHASES.STOPPED, roundId: this.currentRound.roundId, reason });
    }
    this.emit("status", { running: false, reason });
    return { ok: true };
  }

  #schedule(fn, ms, generation) {
    if (this.timer) clearTimeout(this.timer);
    const delay = Math.max(10, ms / Math.max(0.25, Number(this.config.simulationSpeed) || 1));
    this.timer = setTimeout(() => {
      this.timer = null;
      if (generation !== this._generation || !this.running) return;
      try {
        fn();
      } catch (error) {
        this.#error(error);
      }
    }, delay);
  }

  #error(error) {
    this.running = false;
    this._generation += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const roundId = this.currentRound?.roundId ?? this.roundId;
    this.currentRound = this.currentRound ? { ...this.currentRound, phase: ROUND_PHASES.ERROR, error: error.message } : { roundId, phase: ROUND_PHASES.ERROR, error: error.message };
    this.emit("error_event", { roundId, message: error.message });
    this.emit("phase", { phase: ROUND_PHASES.ERROR, roundId, message: error.message });
  }

  #nextRound(generation) {
    if (!this.running || generation !== this._generation) return;
    // Prevent overlapping rounds.
    if (this.currentRound && ![ROUND_PHASES.ENDED, ROUND_PHASES.STOPPED, ROUND_PHASES.ERROR].includes(this.currentRound.phase)) {
      return;
    }
    this.roundId += 1;
    const crashAt = this.#sampleCrashPoint();
    this.currentRound = {
      roundId: this.roundId,
      phase: ROUND_PHASES.BETTING,
      multiplier: 1,
      crashAt,
      startedAt: new Date().toISOString(),
      endedAt: null,
      settled: false,
    };
    this.emit("round", this.publicRound());
    this.emit("phase", { phase: ROUND_PHASES.BETTING, roundId: this.roundId });
    this.#schedule(() => this.#runRound(generation), this.config.bettingWindowMs, generation);
  }

  #runRound(generation) {
    if (!this.running || !this.currentRound || generation !== this._generation) return;
    if (this.currentRound.phase !== ROUND_PHASES.BETTING) return;
    this.currentRound.phase = ROUND_PHASES.RUNNING;
    this.emit("phase", { phase: ROUND_PHASES.RUNNING, roundId: this.roundId });
    const started = Date.now();
    const tick = () => {
      if (!this.running || !this.currentRound || generation !== this._generation) return;
      if (this.currentRound.phase !== ROUND_PHASES.RUNNING) return;
      const elapsed = Date.now() - started;
      const raw = Math.exp(elapsed / 10000);
      if (raw >= this.currentRound.crashAt) {
        this.currentRound.multiplier = this.currentRound.crashAt;
        this.currentRound.phase = ROUND_PHASES.ENDED;
        this.currentRound.endedAt = new Date().toISOString();
        this.emit("multiplier", { roundId: this.roundId, multiplier: this.currentRound.multiplier, phase: ROUND_PHASES.ENDED });
        this.emit("crash", { roundId: this.roundId, crashAt: this.currentRound.crashAt });
        this.emit("phase", { phase: ROUND_PHASES.ENDED, roundId: this.roundId, crashAt: this.currentRound.crashAt });
        // Next round only after END has been emitted.
        this.#schedule(() => this.#nextRound(generation), 1800, generation);
        return;
      }
      this.currentRound.multiplier = Math.round(raw * 100) / 100;
      this.emit("multiplier", { roundId: this.roundId, multiplier: this.currentRound.multiplier, phase: ROUND_PHASES.RUNNING });
      this.#schedule(tick, this.config.tickMs, generation);
    };
    tick();
  }

  #sampleCrashPoint() {
    // ILLUSTRATIVE SIMULATION ONLY.
    // This is NOT Spribe's algorithm and NOT a prediction of real Aviator outcomes.
    // Uses a simple heavy-tail transform for demo/testing.
    const u = Math.max(1e-9, crypto.randomInt(1, 1_000_000) / 1_000_000);
    const value = 0.99 / (1 - u);
    return Math.min(100, Math.max(1, Math.floor(value * 100) / 100));
  }

  publicRound() {
    if (!this.currentRound) return null;
    const { crashAt, ...safe } = this.currentRound;
    // Do not expose crashAt before END for realism/cleanliness in monitor; include after end.
    return {
      ...safe,
      crashAt: this.currentRound.phase === ROUND_PHASES.ENDED ? crashAt : undefined,
    };
  }

  snapshot() {
    return {
      running: this.running,
      roundId: this.roundId,
      round: this.publicRound(),
      config: { bettingWindowMs: this.config.bettingWindowMs, tickMs: this.config.tickMs, simulationSpeed: this.config.simulationSpeed },
    };
  }
}
