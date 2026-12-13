export function safeJsonParse(s, fallback = null) {
  try { return JSON.parse(s); } catch { return fallback; }
}

export function makeIdempotencyKey(parts) {
  return parts.map((p) => String(p ?? "")).join(":");
}

export function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
