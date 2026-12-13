import { createClient } from "@supabase/supabase-js";

export function getSupabaseEnv() {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "";
  const anon = process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  return { url, anon, service, configured: Boolean(url && anon) };
}

export function anonClient() {
  const { url, anon } = getSupabaseEnv();
  if (!url || !anon) return null;
  return createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false } });
}

export function userClient(token) {
  const { url, anon } = getSupabaseEnv();
  if (!url || !anon) return null;
  return createClient(url, anon, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false }
  });
}

export async function requireUser(req) {
  const { configured } = getSupabaseEnv();
  if (!configured) {
    return { mode: "local", user: { id: "local-user", email: "local@aviator-sim.local" }, token: null };
  }
  const h = req.headers?.authorization || "";
  const m = String(h).match(/^Bearer\s+(.+)$/i);
  if (!m) {
    const err = new Error("Authentication required.");
    err.statusCode = 401;
    throw err;
  }
  const token = m[1].trim();
  const supabase = anonClient();
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) {
    const err = new Error("Invalid or expired session.");
    err.statusCode = 401;
    throw err;
  }
  return { mode: "supabase", user: data.user, token, supabase: userClient(token) };
}
