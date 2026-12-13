import { json, handleOptions, requireMethod, setCors, securityHeaders, errorJson } from "./_lib/http.js";
import { requireUser } from "./_lib/auth.js";

export default async function handler(req, res) {
  setCors(req, res); securityHeaders(res);
  if (handleOptions(req, res)) return;
  if (!requireMethod(req, res, ["GET"])) return;
  try {
    const auth = await requireUser(req).catch(() => null);
    return json(res, 200, { authenticated: Boolean(auth && auth.user), user: auth?.user ? { id: auth.user.id, email: auth.user.email } : null, mode: auth?.mode || "none" });
  } catch (e) { return errorJson(res, e); }
}
