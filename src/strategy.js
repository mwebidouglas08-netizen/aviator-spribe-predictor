export class StrategyEngine {
  constructor(config) { this.config = config; }

  decide({ roundId, balance, risk, config = this.config }) {
    if (!risk.allowed) {
      return { action: "SKIP", reason: risk.reason, stakeAmount: 0, cashOutAt: config.cashOutAt, riskValidationStatus: "blocked" };
    }
    const minBalanceReserve = Number(config.minBalanceReserve ?? 0);
    const maxStake = Math.max(0, balance - minBalanceReserve);
    const baseStake = config.strategy === "conservative"
      ? Math.min(config.betAmount, Math.max(0.1, balance * 0.01))
      : config.betAmount;
    const amount = Math.round(Math.min(baseStake, maxStake) * 100) / 100;

    if (!Number.isFinite(amount) || amount <= 0) {
      return { action: "SKIP", reason: "Insufficient simulated balance after reserve.", stakeAmount: 0, cashOutAt: config.cashOutAt, riskValidationStatus: "blocked" };
    }
    if (amount < 0.1) {
      return { action: "SKIP", reason: "Stake below minimum.", stakeAmount: 0, cashOutAt: config.cashOutAt, riskValidationStatus: "blocked" };
    }

    return {
      action: "BET",
      roundId,
      stakeAmount: amount,
      amount, // back-compat
      cashOutAt: config.cashOutAt,
      decisionRationale: config.strategy === "conservative"
        ? "Conservative sizing: capped at 1% of current paper balance and reserve-aware."
        : "Fixed stake with configured cash-out target.",
      rationale: config.strategy === "conservative"
        ? "Conservative sizing: capped at 1% of current paper balance."
        : "Fixed stake and fixed cash-out threshold.",
      riskValidationStatus: "allowed"
    };
  }
}
