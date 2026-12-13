import { route, ApiError } from "./_lib/route.js";
import { getProfile } from "./_lib/sessions.js";
import { dbError } from "./_lib/context.js";
import { z } from "zod";

/**
 * GET   /api/account  -> the caller's profile
 * PATCH /api/account  -> update display fields only
 *
 * Deliberately narrow: `role`, `account_status` and `email` are NOT writable
 * here. Role changes are blocked at the database level by the
 * protect_profile_role() trigger, and email changes must go through Supabase
 * Auth so they are re-verified. Letting the API accept them would create a path
 * around both controls.
 */
const patchSchema = z
  .object({
    display_name: z.string().trim().min(1).max(60).optional(),
    username: z
      .string()
      .trim()
      .min(3)
      .max(30)
      .regex(/^[a-zA-Z0-9_.-]+$/, "Only letters, numbers, dot, underscore and hyphen.")
      .optional(),
    avatar_url: z.string().url().max(500).nullable().optional(),
  })
  .strict();

export default route({
  methods: ["GET", "PATCH"],
  handler: async (req, res, ctx) => {
    if (ctx.mode !== "supabase") throw new ApiError(503, "Account management requires Supabase.");
    if (req.method === "GET") return { ok: true, profile: await getProfile(ctx) };

    const raw = await readJson(req);
    const parsed = patchSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ApiError(422, "Invalid profile update.", parsed.error.issues.map((i) => ({
        field: i.path.join(".") || "(body)",
        message: i.message,
      })));
    }
    if (Object.keys(parsed.data).length === 0) throw new ApiError(422, "No updatable fields supplied.");

    const { data, error } = await ctx.db
      .from("profiles")
      .update(parsed.data)
      .eq("id", ctx.user.id)
      .select("id,email,username,display_name,avatar_url,role,account_status,updated_at")
      .maybeSingle();
    if (error) {
      if (error.code === "23505") throw new ApiError(409, "That username is already taken.");
      throw dbError(error, "Could not update your profile.");
    }
    return { ok: true, profile: data };
  },
});

async function readJson(req) {
  if (req.body && typeof req.body === "object") return req.body;
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 50_000) throw new ApiError(413, "Request body too large.");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw new ApiError(400, "Invalid JSON body."); }
}
