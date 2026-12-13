import { route, ApiError } from "./_lib/route.js";
import { parse, commandSchema } from "./_lib/validate.js";
import { resolveSession } from "./_lib/sessions.js";
import { dbError, idempotencyKey } from "./_lib/context.js";

/**
 * POST /api/command
 * Body: { type, sessionId?, idempotencyKey?, config? }
 *
 * Enqueues a simulation command. The API is stateless and does NOT run the
 * simulation: it records intent, and the separately hosted worker claims and
 * executes it under a fenced lease.
 *
 * `command.status` in the response is the authoritative processing state — a
 * `pending` reply means "accepted, not yet running", which is exactly what the
 * dashboard must show.
 */
export default route({
  methods: ["POST"],
  handler: async (req, res, ctx) => {
    const body = await readJson(req);
    const parsed = parse(commandSchema, body);
    if (!parsed.ok) throw new ApiError(parsed.status, "Invalid command.", parsed.details);

    const { type, sessionId, config } = parsed.data;
    const session = await resolveSession(ctx, sessionId);

    if (type === "RECONCILE" && !(session.active_bet && session.active_bet.status === "needs_reconciliation")) {
      throw new ApiError(409, "There is no unresolved bet to reconcile.");
    }
    if (type === "RESUME" && session.active_bet && session.active_bet.status === "needs_reconciliation") {
      throw new ApiError(409, "Reconcile the unresolved bet before resuming.");
    }

    const payload = config ? { config } : {};
    const key = idempotencyKey(req, parsed.data.idempotencyKey);

    const { data, error } = await ctx.db.rpc("enqueue_simulation_command", {
      p_session_id: session.id,
      p_command_type: type,
      p_idempotency_key: key,
      p_payload: payload,
    });
    if (error) throw dbError(error, "Could not enqueue that command.");

    return {
      status: 202,
      body: {
        ok: true,
        command: {
          id: data.id,
          type: data.command_type,
          status: data.status,
          requestedAt: data.requested_at,
          idempotencyKey: data.idempotency_key,
        },
        sessionId: session.id,
        note: "Accepted. The worker applies this asynchronously; poll /api/command-status for progress.",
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
  try {
    return JSON.parse(raw);
  } catch {
    throw new ApiError(400, "Invalid JSON body.");
  }
}
