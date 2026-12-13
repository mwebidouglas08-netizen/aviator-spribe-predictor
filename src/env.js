export function getEnv(name, { required = false, defaultValue = undefined } = {}) {
  const value = process.env[name] ?? defaultValue;
  if (required && (value === undefined || value === "")) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export const env = {
  nodeEnv: process.env.NODE_ENV || "development",
  isProduction: process.env.NODE_ENV === "production",
  isVercel: Boolean(process.env.VERCEL),
  supabaseUrl: process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "",
  supabaseAnonKey: process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "",
  supabaseServiceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY || "",
  appUrl: process.env.APP_URL || "",
  allowedOrigin: process.env.ALLOWED_ORIGIN || "",
  rateLimitWindowMs: Number(process.env.RATE_LIMIT_WINDOW_MS || 60000),
  rateLimitMax: Number(process.env.RATE_LIMIT_MAX || 120),
};

export function hasSupabasePublic() {
  return Boolean(env.supabaseUrl && env.supabaseAnonKey);
}

export function hasSupabaseAdmin() {
  return Boolean(env.supabaseUrl && env.supabaseServiceRoleKey);
}

export function assertProductionReady() {
  const missing = [];
  if (!env.supabaseUrl) missing.push("SUPABASE_URL");
  if (!env.supabaseAnonKey) missing.push("SUPABASE_ANON_KEY");
  // Service role is only needed for server-side admin/migration scripts, not browser.
  if (missing.length) {
    throw new Error(`Production configuration incomplete: ${missing.join(", ")}`);
  }
}

export function publicConfig() {
  return {
    supabaseUrl: env.supabaseUrl,
    supabaseAnonKey: env.supabaseAnonKey,
    appUrl: env.appUrl,
    isProduction: env.isProduction,
    hasSupabase: hasSupabasePublic(),
  };
}
