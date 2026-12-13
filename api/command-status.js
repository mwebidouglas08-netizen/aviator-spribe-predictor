import { route, ApiError } from "./_lib/route.js";
import { dbError } from "./_lib/context.js";

/**
 * GET /api/command-status?commandId=uuid
 * GET /api/command-status?sessionId=uuid
 *
 * Reports the real processing state of enqueued commands so the UI can show
 * "queued / claimed / running / done" instead of optimistically claiming the
 * simulation started.
 */
export default route({
  methods: ["GET"],
  handler: async (req, res, ctx) => {
    const url = new URL(req.url, "http://localhost");
    const commandId = url.searchParams.get("commandId");
    const sessionId = url.searchParams.get("sessionId");

    let query = ctx.db
      .from("simulation_commands")
      .select("id,session_id,command_type,status,requested_at,claimed_at,completed_at,error_message,result")
      .eq("user_id", ctx.user.id)
      .order("requested_at", { ascending: false })
      .limit(sessionId ? 20 : 1);

    if (commandId) query = query.eq("id", commandId);
    if (sessionId) query = query.eq("session_id", sessionId);
    if (!commandId && !sessionId) throw new ApiError(400, "Provide commandId or sessionId.");

    const { data, error } = await query;
    if (error) throw dbError(error, "Could not load command status.");
    if (commandId && (!data || data.length === 0)) throw new ApiError(404, "Command not found.");

    return {
      ok: true,
      commands: (data || []).map((c) => ({
        id: c.id,
        sessionId: c.session_id,
        type: c.command_type,
        status: c.status,
        pending: ["pending", "claimed", "running"].includes(c.status),
        terminal: ["completed", "failed", "cancelled"].includes(c.status),
        requestedAt: c.requested_at,
        claimedAt: c.claimed_at,
        completedAt: c.completed_at,
        error: c.error_message,
        result: c.result,
      })),
    };
  },
});
