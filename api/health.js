import { json, handleOptions, requireMethod, setCors, securityHeaders, errorJson } from "./_lib/http.js";
import { supabaseEnv } from "./_lib/context.js";

/**
 * GET /api/health
 *
 * Liveness probe. Unauthenticated and deliberately low-detail: it reports
 * whether the dependency is reachable, never schema, row counts or credentials.
 */
export default async function handler(req, res) {
  setCors(req, res); securityHeaders(res);
  if (handleOptions(req, res)) return;
  if (!requireMethod(req, res, ["GET"])) return;
  try {
    const { url, anon, configured } = supabaseEnv();
    if (!configured) {
      return json(res, 200, {
        ok: true,
        status: "healthy",
        mode: "local",
        message: "Supabase is not configured; local file mode.",
        timestamp: new Date().toISOString(),
        checks: { api: { ok: true }, store: { ok: true, type: "local-json" } },
      });
    }
    let dbOk = false;
    let dbError = null;
    try {
      const response = await fetch(`${url}/auth/v1/health`, {
        headers: { apikey: anon },
        signal: AbortSignal.timeout(4000),
      });
      dbOk = response.ok;
      if (!response.ok) dbError = `auth health ${response.status}`;
    } catch (error) {
      dbError = error?.name === "TimeoutError" ? "timeout" : "unreachable";
    }
    return json(res, dbOk ? 200 : 503, {
      ok: dbOk,
      status: dbOk ? "healthy" : "degraded",
      timestamp: new Date().toISOString(),
      mode: "supabase",
      checks: {
        api: { ok: true },
        store: { ok: dbOk, type: "supabase" },
        db: { ok: dbOk, error: dbError },
      },
    });
  } catch (e) { return errorJson(res, e); }
}
