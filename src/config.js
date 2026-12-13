export const DEFAULT_CONFIG = Object.freeze({
  startingBalance: 1000,
  betAmount: 10,
  cashOutAt: 1.8,
  bettingWindowMs: 5000,
  tickMs: 100,
  maxBetsPerSession: 100,
  maxSessionLoss: 100,
  maxSessionProfit: 200,
  maxConsecutiveLosses: 5,
  minBalanceReserve: 0,
  strategy: "fixed",
  simulationSpeed: 1
});

const LIMITS = {
  startingBalance: [10, 1_000_000],
  betAmount: [0.1, 100_000],
  cashOutAt: [1.01, 100],
  bettingWindowMs: [1000, 15000],
  tickMs: [50, 1000],
  maxBetsPerSession: [1, 10000],
  maxSessionLoss: [1, 1_000_000],
  maxSessionProfit: [1, 1_000_000],
  maxConsecutiveLosses: [1, 100],
  minBalanceReserve: [0, 1_000_000],
  simulationSpeed: [0.25, 5]
};

export const STRATEGIES = Object.freeze(["fixed", "conservative"]);

export function validateConfig(input) {
  const result = { ...DEFAULT_CONFIG };
  const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  for (const [key, value] of Object.entries(source)) {
    if (!(key in LIMITS) && key !== "strategy") continue;
    if (key === "strategy") {
      if (!STRATEGIES.includes(value)) throw new Error("Unknown strategy.");
      result.strategy = value;
      continue;
    }
    const number = Number(value);
    const [min, max] = LIMITS[key];
    if (!Number.isFinite(number) || number < min || number > max) {
      throw new Error(`${key} must be between ${min} and ${max}.`);
    }
    // integers for count-like fields
    if (["maxBetsPerSession", "maxConsecutiveLosses", "bettingWindowMs", "tickMs"].includes(key)) {
      result[key] = Math.round(number);
    } else {
      result[key] = number;
    }
  }
  if (result.minBalanceReserve >= result.startingBalance) {
    throw new Error("minBalanceReserve must be less than startingBalance.");
  }
  if (result.betAmount > result.startingBalance) {
    throw new Error("betAmount must not exceed startingBalance.");
  }
  return result;
}

export function sanitizeConfigForClient(config) {
  return validateConfig(config);
}
