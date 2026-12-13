import { json, handleOptions, requireMethod, setCors, securityHeaders, errorJson } from "./_lib/http.js";
import { requireUser } from "./_lib/auth.js";

export default async function handler(req, res) {
  setCors(req, res); securityHeaders(res);
  if (handleOptions(req, res)) return;
  if (!requireMethod(req, res, ["GET"])) return;
  try {
    const auth = await requireUser(req).catch(() => ({ mode: "none", user: null }));
    const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "";
    const anon = process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
    return json(res, 200, {
      hasSupabase: Boolean(url && anon),
      supabaseUrl: url,
      supabaseAnonKey: anon, // anon key is public by design
      authMode: auth.mode === "supabase" ? "supabase" : (url && anon ? "supabase" : "local"),
      mode: "SIMULATION_ONLY"
    });
  } catch (e) { return errorJson(res, e); }
}
