import { getSupabaseAnonClient, getSupabaseUserClient } from "./supabase.js";
import { getBearerToken } from "./http.js";
import { hasSupabasePublic } from "./env.js";

const LOCAL_DEV_USER = { id: "local-user", email: "local@aviator-sim.local", role: "local" };

export async function requireAuth(req) {
  // Local/dev fallback when Supabase is not configured.
  if (!hasSupabasePublic()) {
    return { user: LOCAL_DEV_USER, accessToken: null, mode: "local" };
  }
  const token = getBearerToken(req);
  if (!token) {
    const err = new Error("Authentication required.");
    err.statusCode = 401;
    throw err;
  }
  const supabase = getSupabaseAnonClient();
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) {
    const err = new Error("Invalid or expired session.");
    err.statusCode = 401;
    throw err;
  }
  return { user: data.user, accessToken: token, mode: "supabase", supabase: getSupabaseUserClient(token) };
}

export function getAuthMode() {
  return hasSupabasePublic() ? "supabase" : "local";
}
