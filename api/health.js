import { json, handleOptions, requireMethod, setCors, securityHeaders, errorJson } from "./_lib/http.js";
import { requireUser } from "./_lib/auth.js";
import { dbForToken, getOrCreateSession, DEFAULT_CONFIG } from "./_lib/core.js";

export default async function handler(req, res) {
  setCors(req, res); securityHeaders(res);
  if (handleOptions(req, res)) return;
  if (!requireMethod(req, res, ["GET"])) return;
  try {
    const auth = await requireUser(req);
    if (auth.mode !== "supabase") {
      return json(res, 200, { ok: true, status: "healthy", mode: "local", message: "Use local server (npm start) for local mode.", timestamp: new Date().toISOString(), checks: { api: { ok: true }, store: { ok: true, type: "local-json" } } });
    }
    const supabase = dbForToken(auth.token);
    // lightweight check
    const { error } = await supabase.from("simulation_sessions").select("id").limit(1);
    return json(res, error ? 503 : 200, { ok: !error, status: error ? "degraded" : "healthy", timestamp: new Date().toISOString(), mode: "supabase", checks: { api: { ok: true }, store: { ok: !error, type: "supabase" }, db: { ok: !error, error: error?.message || null } } });
  } catch (e) { return errorJson(res, e); }
}
