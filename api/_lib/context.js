import { randomUUID } from "node:crypto";
import { z } from "zod";

/*
 * Authenticated request context for the serverless API.
 *
 * SECURITY CONTRACT
 *   * The user identity ALWAYS comes from a verified Supabase access token.
 *     It is never read from a request body, query string, or header the caller
 *     controls.
 *   * All database access is performed with the caller's own token, so every
 *     query is subject to RLS. The service-role key is deliberately NOT used in
 *     the Vercel functions: nothing here needs to bypass row security, because
 *     money movement happens inside owner-scoped SECURITY DEFINER RPCs or inside
 *     the worker (which holds the lease).
 */

const bearer = z.string().regex(/^Bearer\s+(.+)$/i);

export class ApiError extends Error {
  constructor(status, message, details) {
    super(message);
    this.statusCode = status;
    this.details = details;
  }
}

export function supabaseEnv() {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "";
  const anon = process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
  return { url, anon, configured: Boolean(url && anon) };
}

/** True only when running the local file-backed server, never on Vercel. */
export function isLocalDevAllowed() {
  return process.env.NODE_ENV !== "production" && !process.env.VERCEL;
}

async function createClient() {
  const mod = await import("@supabase/supabase-js");
  return mod.createClient;
}

/**
 * Verify the caller and return a token-scoped Supabase client.
 *
 * On Vercel with Supabase configured, a missing or invalid token is a hard 401 —
 * there is no fallback identity. The local-development fallback only exists when
 * Supabase is unconfigured AND we are demonstrably not in a deployed environment.
 */
export async function requireAuth(req) {
  const { url, anon, configured } = supabaseEnv();

  const header = req.headers?.authorization || req.headers?.Authorization || "";
  const match = String(header).match(bearer);

  if (!configured) {
    if (!isLocalDevAllowed()) {
      throw new ApiError(503, "Supabase is not configured for this deployment.");
    }
    return {
      mode: "local",
      user: { id: "local-user", email: "local@aviator-sim.local" },
      token: null,
      db: null,
    };
  }

  if (!match) throw new ApiError(401, "Authentication required.");

  const token = match[1].trim();
  const createClientWith = await createClient();

  const verifier = createClientWith(url, anon, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  const { data, error } = await verifier.auth.getUser(token);
  if (error || !data?.user) throw new ApiError(401, "Invalid or expired session.");

  const db = createClientWith(url, anon, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  return { mode: "supabase", user: data.user, token, db };
}

/** Supabase RPC/PostgREST errors carry useful hints but leak internals if echoed. */
export function dbError(error, fallback = "Database request failed.") {
  const code = error?.code;
  const message = String(error?.message || "");
  // Our RPCs raise plain-text exceptions for expected business rejections.
  if (!code && message && !/relation|column|syntax|permission/i.test(message)) {
    return new ApiError(409, message);
  }
  if (code === "23514" || code === "23505" || code === "23503") {
    return new ApiError(409, "That change conflicts with the current state of the session.");
  }
  if (code === "42501") return new ApiError(403, "You do not have access to that resource.");
  console.error(fallback, error);
  return new ApiError(500, fallback);
}

/**
 * Extract a client-supplied idempotency key, or mint one.
 * The key is opaque to the server; its only job is to make retries safe.
 */
export function idempotencyKey(req, provided) {
  const fromHeader = req.headers?.["idempotency-key"] || req.headers?.["Idempotency-Key"];
  const key = provided || (typeof fromHeader === "string" ? fromHeader : null) || randomUUID();
  return String(key).slice(0, 200);
}
