import { z } from "zod";

/*
 * Server-side validation. The frontend validates for usability; this is the
 * authoritative check. Per the task rules we never trust a browser-supplied
 * risk or financial figure.
 *
 * These limits mirror src/config.js and the CHECK constraints in Supabase.
 * Keep the three in sync.
 */

export const LIMITS = Object.freeze({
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
  simulationSpeed: [0.25, 5],
});

const INT_KEYS = ["maxBetsPerSession", "maxConsecutiveLosses", "bettingWindowMs", "tickMs"];

export const STRATEGIES = ["fixed", "conservative"];

const numeric = (key) => {
  const [min, max] = LIMITS[key];
  return z
    .number({ invalid_type_error: `${key} must be a number.` })
    .finite(`${key} must be a finite number.`)
    .min(min, `${key} must be at least ${min}.`)
    .max(max, `${key} must be at most ${max}.`);
};

export const sessionConfigSchema = z
  .object({
    startingBalance: numeric("startingBalance"),
    betAmount: numeric("betAmount"),
    cashOutAt: numeric("cashOutAt"),
    bettingWindowMs: numeric("bettingWindowMs"),
    tickMs: numeric("tickMs"),
    maxBetsPerSession: numeric("maxBetsPerSession"),
    maxSessionLoss: numeric("maxSessionLoss"),
    maxSessionProfit: numeric("maxSessionProfit"),
    maxConsecutiveLosses: numeric("maxConsecutiveLosses"),
    minBalanceReserve: numeric("minBalanceReserve"),
    simulationSpeed: numeric("simulationSpeed"),
    strategy: z.enum(STRATEGIES, { errorMap: () => ({ message: `Unknown strategy.` }) }),
  })
  .partial()
  .strict()
  .superRefine((value, ctx) => {
    if (value.minBalanceReserve !== undefined && value.startingBalance !== undefined
        && value.minBalanceReserve >= value.startingBalance) {
      ctx.addIssue({ code: "custom", message: "minBalanceReserve must be less than startingBalance." });
    }
    if (value.betAmount !== undefined && value.startingBalance !== undefined
        && value.betAmount > value.startingBalance) {
      ctx.addIssue({ code: "custom", message: "betAmount must not exceed startingBalance." });
    }
    for (const key of INT_KEYS) {
      if (value[key] !== undefined && !Number.isInteger(value[key])) {
        ctx.addIssue({ code: "custom", message: `${key} must be a whole number.` });
      }
    }
  });

export const COMMAND_TYPES = Object.freeze([
  "START", "STOP", "PAUSE", "RESUME", "RESET", "RECONCILE", "UPDATE_STRATEGY", "UPDATE_RISK",
]);

export const commandSchema = z.object({
  type: z.enum(COMMAND_TYPES, { errorMap: () => ({ message: "Unknown command type." }) }),
  sessionId: z.string().uuid("sessionId must be a UUID.").optional(),
  idempotencyKey: z
    .string()
    .min(8, "idempotencyKey must be at least 8 characters.")
    .max(200, "idempotencyKey is too long.")
    .optional(),
  config: sessionConfigSchema.optional(),
});

/**
 * Validate and describe a failure in a shape the client can act on.
 * Returns { ok: true, data } or { ok: false, status, details }.
 */
export function parse(schema, input) {
  const result = schema.safeParse(input);
  if (result.success) return { ok: true, data: result.data };
  return {
    ok: false,
    status: 422,
    details: result.error.issues.map((i) => ({
      field: i.path.join(".") || "(body)",
      message: i.message,
    })),
  };
}
