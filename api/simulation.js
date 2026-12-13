import { route } from "./_lib/route.js";
import { resolveSession, mergeConfig } from "./_lib/sessions.js";
import { dbError, idempotencyKey } from "./_lib/context.js";
import { ApiError } from "./_lib/route.js";

/**
 * POST /api/simulation/[action]
 * action: start | stop | pause | resume | reset | reconcile
 *
 * Every action is an enqueued command, never an in-function state change:
 * Vercel functions are stateless and may not host the simulation loop. The
 * response says the command was ACCEPTED; the UI must then read back the
 * authoritative session state before claiming anything is running.
 */
const ACTIONS = {
  start: "START",
  stop: "STOP",
  pause: "PAUSE",
  resume: "RESUME",
  reset: "RESET",
  reconcile: "RECONCILE",
};

export default route({
  methods: ["POST"],
  handler: async (req, res, ctx) => {
    const url = new URL(req.url, "http://localhost");
    // Supports both /api/simulation/start and /api/simulation?action=start
    const segment = url.pathname.split("/").filter(Boolean).pop();
    const action = (segment && ACTIONS[segment] ? segment : url.searchParams.get("action") || "").toLowerCase();
    const type = ACTIONS[action];
    if (!type) throw new ApiError(404, `Unknown simulation action. Expected one of: ${Object.keys(ACTIONS).join(", ")}.`);

    const body = await readJson(req).catch(() => ({}));
    const session = await resolveSession(ctx, body?.sessionId);

    // Server-side business rules. The frontend cannot bypass these by calling
    // the endpoint directly.
    const reconciliationPending = session.active_bet && session.active_bet.status === "needs_reconciliation";
    if (type === "RESUME" && reconciliationPending) {
      throw new ApiError(409, "An unresolved bet must be reconciled before resuming.");
    }
    if (type === "START" && reconciliationPending) {
      throw new ApiError(409, "An unresolved bet must be reconciled before starting again.");
    }
    if (type === "RESET" && reconciliationPending) {
      throw new ApiError(409, "An unresolved bet must be reconciled before resetting.");
    }
    if (type === "RECONCILE" && !reconciliationPending) {
      throw new ApiError(409, "There is no unresolved bet to reconcile.");
    }

    const payload = {};
    if (type === "RESET" && body?.config) payload.config = body.config;

    const { data, error } = await ctx.db.rpc("enqueue_simulation_command", {
      p_session_id: session.id,
      p_command_type: type,
      p_idempotency_key: idempotencyKey(req, body?.idempotencyKey),
      p_payload: payload,
    });
    if (error) throw dbError(error, `Could not queue the ${action} command.`);

    return {
      status: 202,
      body: {
        ok: true,
        action,
        command: { id: data.id, type: data.command_type, status: data.status },
        sessionId: session.id,
        config: mergeConfig(session.config),
        note: "Command accepted. State changes when the worker applies it.",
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
