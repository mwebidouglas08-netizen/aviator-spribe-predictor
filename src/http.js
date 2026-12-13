import crypto from "node:crypto";

export function canWriteHeaders(res) {
  return Boolean(res) && !res.writableEnded && !res.headersSent && !res.destroyed;
}

export function canWriteBody(res) {
  return Boolean(res) && !res.writableEnded && !res.destroyed;
}

export function json(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  if (res.headersSent || res.writableEnded || res.destroyed) {
    console.error("[http] Attempted to send JSON after response was already sent", {
      status,
      headersSent: Boolean(res.headersSent),
      writableEnded: Boolean(res.writableEnded),
      destroyed: Boolean(res.destroyed),
    });
    return false;
  }
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(body);
  return true;
}

export function noContent(res, status = 204) {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    console.error("[http] Attempted to send empty response after response was already sent", { status });
    return false;
  }
  res.statusCode = status;
  res.end();
  return true;
}

export async function readJsonBody(req, limitBytes = 1_000_000) {
  // Vercel may pre-parse body
  if (req.body && typeof req.body === "object") return req.body;
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limitBytes) throw Object.assign(new Error("Request body too large."), { statusCode: 413 });
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw Object.assign(new Error("Invalid JSON body."), { statusCode: 400 }); }
}

export function getBearerToken(req) {
  const h = req.headers?.authorization || req.headers?.Authorization || "";
  const m = String(h).match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

export function getCookie(req, name) {
  const header = req.headers?.cookie || "";
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

export function setSecurityHeaders(res, { origin = null, allowCredentials = false } = {}) {
  if (res.headersSent || res.writableEnded || res.destroyed) return false;
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("x-frame-options", "DENY");
  res.setHeader("referrer-policy", "strict-origin-when-cross-origin");
  res.setHeader("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=()");
  res.setHeader("cross-origin-opener-policy", "same-origin");
  res.setHeader("cross-origin-resource-policy", "same-origin");
  // CSP: allow self. Inline styles not used; scripts are local.
  res.setHeader("content-security-policy", [
    "default-src 'self'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "img-src 'self' data: blob:",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "script-src 'self'",
    "connect-src 'self' https://*.supabase.co wss://*.supabase.co",
    "object-src 'none'",
  ].join("; "));
  if (origin) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("vary", "Origin");
    if (allowCredentials) res.setHeader("access-control-allow-credentials", "true");
  }
  return true;
}

export function applyCors(req, res, { allowedOrigins = [] } = {}) {
  const origin = req.headers?.origin;
  const allow = origin && (allowedOrigins.length === 0 || allowedOrigins.includes(origin)) ? origin : null;
  if (allow && !res.headersSent && !res.writableEnded) {
    res.setHeader("access-control-allow-origin", allow);
    res.setHeader("access-control-allow-credentials", "true");
    res.setHeader("vary", "Origin");
  }
  if (!res.headersSent && !res.writableEnded) {
    res.setHeader("access-control-allow-methods", "GET,POST,PATCH,PUT,DELETE,OPTIONS");
    res.setHeader("access-control-allow-headers", "content-type,authorization,x-requested-with");
    res.setHeader("access-control-max-age", "86400");
  }
  if (req.method === "OPTIONS") {
    if (!res.headersSent && !res.writableEnded) {
      res.statusCode = 204;
      res.end();
    }
    return true;
  }
  return false;
}

export function sameOriginOk(req) {
  // For same-origin browser requests, Origin may be present; for server-to-server/no-browser it may not.
  const origin = req.headers?.origin;
  if (!origin) return true; // non-browser / same-origin simple requests
  const host = req.headers?.host;
  if (!host) return false;
  try {
    const o = new URL(origin);
    return o.host === host;
  } catch {
    return false;
  }
}

export function requestId() {
  return crypto.randomUUID();
}

export function errorResponse(res, error, fallbackStatus = 500) {
  const status = error?.statusCode || error?.status || fallbackStatus;
  const message = status >= 500 ? "Internal server error." : (error?.message || "Request failed.");
  const payload = { error: message };
  if (status < 500 && error?.code) payload.code = error.code;
  return json(res, status, payload);
}
