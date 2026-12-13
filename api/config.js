import { route, ApiError } from "./_lib/route.js";
import { parse, sessionConfigSchema } from "./_lib/validate.js";
import { resolveSession, mergeConfig } from "./_lib/sessions.js";
import { dbError, idempotencyKey } from "./_lib/context.js";

/**
 * GET  /api/config?sessionId=uuid   -> current strategy + risk configuration
 * POST /api/config                  -> enqueue an UPDATE_RISK/UPDATE_STRATEGY command
 *
 * Why a command and not a direct UPDATE: changing risk parameters while the
 * simulation is running is a state transition the worker must observe, and it
 * must happen under the session's fenced lease so two workers cannot disagree
 * about which limits are in force. The API therefore validates and enqueues.
 */
export default route({
  methods: ["GET", "POST"],
  handler: async (req, res, ctx) => {
    const url = new URL(req.url, "http://localhost");
    const body = req.method === "POST" ? await readJson(req) : {};
    const sessionIdFromBody = req.method === "POST" ? body?.sessionId : undefined;
    const session = await resolveSession(ctx, sessionIdFromBody || url.searchParams.get("sessionId") || undefined);

    if (req.method === "GET") {
      return { ok: true, sessionId: session.id, config: mergeConfig(session.config) };
    }

    const parsed = parse(sessionConfigSchema, body?.config ?? body);
    if (!parsed.ok) throw new ApiError(parsed.status, "Invalid configuration.", parsed.details);
    const config = parsed.data;
    if (Object.keys(config).length === 0) throw new ApiError(422, "No configuration fields supplied.");

    const effective = mergeConfig({ ...session.config, ...config });
    if (effective.minBalanceReserve >= effective.startingBalance) {
      throw new ApiError(422, "minBalanceReserve must be less than startingBalance.", [
        { field: "minBalanceReserve", message: "Must be less than startingBalance." },
      ]);
    }

    // Only the risk-shaped subset is a risk command; anything touching strategy
    // selection is a strategy command. The worker treats both as fenced patches.
    const type = config.strategy !== undefined ? "UPDATE_STRATEGY" : "UPDATE_RISK";

    const { data, error } = await ctx.db.rpc("enqueue_simulation_command", {
      p_session_id: session.id,
      p_command_type: type,
      p_idempotency_key: idempotencyKey(req, body?.idempotencyKey),
      p_payload: { config, validatedBy: "api" },
    });
    if (error) throw dbError(error, "Could not update configuration.");

    return {
      status: 202,
      body: {
        ok: true,
        sessionId: session.id,
        command: { id: data.id, type: data.command_type, status: data.status },
        requestedConfig: config,
        effectiveConfig: effective,
      },
    };
  },
});

async function readJson(req) {
  if (req.body && typeof req.body === "object") return req.body;
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 100_000) throw new ApiError(413, "Request body too large.");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw new ApiError(400, "Invalid JSON body."); }
}
