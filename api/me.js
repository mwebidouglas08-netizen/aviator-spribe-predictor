import { route } from "./_lib/route.js";
import { getProfile } from "./_lib/sessions.js";
import { supabaseEnv } from "./_lib/context.js";

/**
 * GET /api/me
 *
 * Reports the verified identity and the caller's own profile row. The profile is
 * read with the caller's token, so RLS guarantees it is theirs.
 */
export default route({
  methods: ["GET"],
  handler: async (req, res, ctx) => {
    const { configured } = supabaseEnv();
    const profile = ctx.mode === "supabase" ? await getProfile(ctx) : null;
    return {
      ok: true,
      authenticated: true,
      mode: ctx.mode,
      supabaseConfigured: configured,
      user: { id: ctx.user.id, email: ctx.user.email },
      profile,
    };
  },
});
