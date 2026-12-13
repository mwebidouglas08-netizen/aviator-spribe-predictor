export function json(res, status, data, headers = {}) {
  res.status(status);
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(JSON.stringify(data));
}

export async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 1_000_000) throw Object.assign(new Error("Request body too large."), { statusCode: 413 });
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw Object.assign(new Error("Invalid JSON body."), { statusCode: 400 }); }
}

export function getBearerToken(req) {
  const h = req.headers?.authorization || "";
  const m = String(h).match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

export function setCors(req, res) {
  const origin = req.headers?.origin;
  if (origin) {
    const allowed = process.env.ALLOWED_ORIGIN;
    if (!allowed || allowed === origin) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("vary", "Origin");
      res.setHeader("access-control-allow-credentials", "true");
    }
  }
  res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
  res.setHeader("access-control-allow-headers", "content-type,authorization,x-requested-with");
  res.setHeader("access-control-max-age", "86400");
}

export function securityHeaders(res) {
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("x-frame-options", "DENY");
  res.setHeader("referrer-policy", "strict-origin-when-cross-origin");
  res.setHeader("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=()");
}

export function handleOptions(req, res) {
  setCors(req, res);
  if (req.method === "OPTIONS") { res.status(204).end(); return true; }
  return false;
}

export function requireMethod(req, res, methods) {
  if (methods.includes(req.method)) return true;
  res.setHeader("allow", methods.join(", "));
  json(res, 405, { error: "Method not allowed." });
  return false;
}

export function errorJson(res, error) {
  const status = error?.statusCode || error?.status || 500;
  const message = status >= 500 ? "Internal server error." : (error?.message || "Request failed.");
  if (status >= 500) console.error(error);
  return json(res, status, { error: message });
}
