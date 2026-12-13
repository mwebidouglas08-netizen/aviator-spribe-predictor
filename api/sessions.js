import { route } from "./_lib/route.js";
import { listSessions, ensureSession } from "./_lib/sessions.js";

/**
 * GET /api/sessions
 *
 * Every session belonging to the authenticated user, newest first. RLS scopes
 * the query; the explicit user_id filter is defence in depth.
 */
export default route({
  methods: ["GET"],
  handler: async (req, res, ctx) => {
    // Guarantee at least one session exists so the dashboard is never empty.
    await ensureSession(ctx);
    const sessions = await listSessions(ctx);
    return { ok: true, count: sessions.length, sessions };
  },
});
