import { json, handleOptions, requireMethod, setCors, securityHeaders, errorJson } from "./_lib/http.js";
import { supabaseEnv } from "./_lib/context.js";

/**
 * GET /api/public-config
 *
 * Runtime bootstrap for the browser. Unauthenticated by design: the anon key is
 * a public identifier, and nothing here is user data.
 *
 * Only these two values are ever exposed. The service-role key must never
 * appear in a response, a bundle, or a NEXT_PUBLIC_/VITE_ variable.
 */
export default async function handler(req, res) {
  setCors(req, res); securityHeaders(res);
  if (handleOptions(req, res)) return;
  if (!requireMethod(req, res, ["GET"])) return;
  try {
    const { url, anon, configured } = supabaseEnv();
    return json(res, 200, {
      mode: "SIMULATION_ONLY",
      hasSupabase: configured,
      supabaseUrl: url,
      supabaseAnonKey: anon, // publishable by design
      authMode: configured ? "supabase" : "local",
    });
  } catch (e) { return errorJson(res, e); }
}
