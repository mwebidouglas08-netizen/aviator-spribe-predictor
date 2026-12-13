import { route } from "./_lib/route.js";
import { dashboardPayload } from "./_lib/sessions.js";

/**
 * GET /api/state[?sessionId=uuid][&txLimit=n]
 *
 * The dashboard payload. Every figure comes from the authenticated user's own
 * rows; a concurrent browser refresh changes nothing because nothing is cached.
 */
export default route({
  methods: ["GET"],
  handler: async (req, res, ctx) => {
    const url = new URL(req.url, "http://localhost");
    const sessionId = url.searchParams.get("sessionId") || undefined;
    return { ok: true, data: await dashboardPayload(ctx, sessionId) };
  },
});
