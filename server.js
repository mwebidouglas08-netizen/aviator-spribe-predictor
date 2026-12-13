import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONFIG } from "./src/config.js";
import { LocalStore } from "./src/store.js";
import { SessionService } from "./src/session-service.js";
import { json, readJsonBody, applyCors, setSecurityHeaders, sameOriginOk, canWriteHeaders, canWriteBody } from "./src/http.js";
import { env, publicConfig } from "./src/env.js";
import { requireAuth } from "./src/auth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT !== undefined && process.env.PORT !== "" ? Number(process.env.PORT) : 3000;
const HOST = process.env.HOST || "127.0.0.1";
const DATA_FILE = process.env.DATA_FILE ? path.resolve(process.env.DATA_FILE) : path.join(__dirname, "data", "ledger.json");

const store = new LocalStore(DATA_FILE, DEFAULT_CONFIG.startingBalance);
// Single-user local service. In production/Vercel multi-user, use per-request auth + DB store.
const service = new SessionService({ store, userId: "local-user", config: { ...DEFAULT_CONFIG } });
await service.init();

// --- simple in-memory rate limit (per IP+route bucket) ---
const rateBuckets = new Map();
function rateLimit(req, res) {
  const ip = req.socket?.remoteAddress || "unknown";
  const key = `${ip}:${new URL(req.url, "http://localhost").pathname}`;
  const now = Date.now();
  const windowMs = env.rateLimitWindowMs;
  const max = env.rateLimitMax;
  const entry = rateBuckets.get(key) || { count: 0, reset: now + windowMs };
  if (now > entry.reset) { entry.count = 0; entry.reset = now + windowMs; }
  entry.count += 1;
  rateBuckets.set(key, entry);
  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets) if (v.reset < now) rateBuckets.delete(k);
  }
  if (entry.count > max) {
    json(res, 429, { error: "Too many requests. Please slow down." }, { "retry-after": String(Math.ceil((entry.reset - now) / 1000)) });
    return false;
  }
  return true;
}

function requireSameOrigin(req, res) {
  // Allow non-browser tools (no origin) but block cross-origin browser mutations.
  if (!sameOriginOk(req)) {
    json(res, 403, { error: "Cross-origin request blocked." });
    return false;
  }
  return true;
}

function audit(req, event, meta = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), event, method: req.method, url: req.url, ip: req.socket?.remoteAddress, ...meta });
  console.log(line);
}

function safeJson(res, status, data, headers) {
  return json(res, status, data, headers);
}

function handleApiError(req, res, error) {
  const status = error?.statusCode || error?.status || (String(error?.message || "").toLowerCase().includes("not found") ? 404 : 400);
  const safeStatus = status >= 400 && status < 600 ? status : 500;
  const isServerError = safeStatus >= 500;
  const logPayload = {
    ts: new Date().toISOString(),
    level: isServerError ? "error" : "warn",
    method: req.method,
    url: req.url,
    status: safeStatus,
    message: error?.message || String(error),
  };
  if (isServerError) console.error("[api]", logPayload);
  else console.warn("[api]", logPayload);

  if (res.headersSent || res.writableEnded) {
    // Response already started (e.g. SSE). Do not attempt a second response.
    if (!res.writableEnded) {
      try { res.end(); } catch {}
    }
    return;
  }
  safeJson(res, safeStatus, { error: isServerError ? "Internal server error." : (error?.message || "Request failed.") });
}

async function handleApi(req, res, url) {
  setSecurityHeaders(res);
  if (applyCors(req, res, { allowedOrigins: env.allowedOrigin ? [env.allowedOrigin] : [] })) return;
  if (!rateLimit(req, res)) return;

  const method = req.method || "GET";
  const pathname = url.pathname;

  // Public config (no secrets)
  if (method === "GET" && pathname === "/api/public-config") {
    return void safeJson(res, 200, { ...publicConfig(), authMode: (await import("./src/auth.js")).getAuthMode() });
  }

  // Auth/session info
  if (method === "GET" && pathname === "/api/me") {
    const auth = await requireAuth(req).catch(() => null);
    return void safeJson(res, 200, { authenticated: Boolean(auth), user: auth ? { id: auth.user.id, email: auth.user.email } : null, mode: auth?.mode || "none" });
  }

  // Health (public, no secrets)
  if (method === "GET" && pathname === "/api/health") {
    const health = await service.getHealth();
    return void safeJson(res, health.ok ? 200 : 503, health);
  }

  // State
  if (method === "GET" && pathname === "/api/state") {
    const txLimit = Math.min(100, Math.max(1, Number(url.searchParams.get("txLimit") || 30)));
    const txOffset = Math.max(0, Number(url.searchParams.get("txOffset") || 0));
    const txFilters = {
      type: url.searchParams.get("type") || null,
      outcome: url.searchParams.get("outcome") || null,
      q: url.searchParams.get("q") || null,
      from: url.searchParams.get("from") || null,
      to: url.searchParams.get("to") || null,
    };
    const snap = await service.fullSnapshot({ txLimit, txOffset, txFilters });
    return void safeJson(res, 200, snap);
  }

  // SSE events
  if (method === "GET" && pathname === "/api/events") {
    // Build snapshot BEFORE committing SSE headers so failures return a normal JSON error.
    const initial = await service.fullSnapshot({ txLimit: 30 });
    if (!canWriteHeaders(res)) return;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "connection": "keep-alive",
      "x-content-type-options": "nosniff",
    });
    if (res.writableEnded || res.destroyed) return;

    const safeWrite = (chunk) => {
      if (!canWriteBody(res)) return false;
      try { res.write(chunk); return true; } catch { return false; }
    };

    if (!safeWrite(`: connected ${Date.now()}\n\n`)) return;
    if (!safeWrite(`data: ${JSON.stringify(initial)}\n\n`)) return;

    service.addSseClient(res);
    const heartbeat = setInterval(() => {
      if (!safeWrite(`: ping ${Date.now()}\n\n`)) {
        clearInterval(heartbeat);
        service.removeSseClient(res);
      }
    }, 15000);
    const cleanup = () => { clearInterval(heartbeat); service.removeSseClient(res); };
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
    return;
  }

  // Mutations require same-origin
  if (["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
    if (!requireSameOrigin(req, res)) return;
  }

  if (method === "POST" && pathname === "/api/simulation/start") {
    audit(req, "simulation.start");
    const snap = await service.startBot();
    return void safeJson(res, 200, snap);
  }
  if (method === "POST" && pathname === "/api/simulation/stop") {
    audit(req, "simulation.stop");
    const snap = await service.stopBot("Stopped by user.");
    return void safeJson(res, 200, snap);
  }
  if (method === "POST" && pathname === "/api/simulation/pause") {
    audit(req, "simulation.pause");
    const snap = await service.pauseBot("Paused by user.");
    return void safeJson(res, 200, snap);
  }
  if (method === "POST" && pathname === "/api/simulation/reset") {
    audit(req, "simulation.reset");
    const snap = await service.resetSession();
    return void safeJson(res, 200, snap);
  }
  if (method === "POST" && pathname === "/api/simulation/config") {
    const body = await readJsonBody(req);
    const snap = await service.updateConfig(body);
    return void safeJson(res, 200, snap);
  }
  if (method === "POST" && pathname === "/api/simulation/reconcile") {
    const body = await readJsonBody(req).catch(() => ({}));
    const action = body?.action === "void" ? "void" : "void";
    const snap = await service.reconcileUnresolvedBet(action);
    return void safeJson(res, 200, snap);
  }

  // Back-compat endpoints
  if (method === "POST" && pathname === "/api/start") { const snap = await service.startBot(); return void safeJson(res, 200, snap); }
  if (method === "POST" && pathname === "/api/stop") { const snap = await service.stopBot("Stopped by user."); return void safeJson(res, 200, snap); }
  if (method === "POST" && pathname === "/api/reset") { const snap = await service.resetSession(); return void safeJson(res, 200, snap); }
  if (method === "POST" && pathname === "/api/config") { const body = await readJsonBody(req); const snap = await service.updateConfig(body); return void safeJson(res, 200, snap); }

  // Transactions
  if (method === "GET" && pathname === "/api/transactions") {
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 50)));
    const offset = Math.max(0, Number(url.searchParams.get("offset") || 0));
    const result = await store.listTransactions("local-user", {
      sessionId: service.session?.id || null,
      limit, offset,
      type: url.searchParams.get("type") || null,
      outcome: url.searchParams.get("outcome") || null,
      q: url.searchParams.get("q") || null,
      from: url.searchParams.get("from") || null,
      to: url.searchParams.get("to") || null,
    });
    return void safeJson(res, 200, result);
  }

  // Events / monitoring
  if (method === "GET" && pathname === "/api/events-log") {
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 50)));
    const items = await store.listEvents("local-user", { sessionId: service.session?.id || null, limit });
    return void safeJson(res, 200, { items });
  }

  // Sessions
  if (method === "GET" && pathname === "/api/sessions") {
    const items = await store.listSessions("local-user");
    return void safeJson(res, 200, { items });
  }

  // Strategy
  if (method === "GET" && pathname === "/api/strategy") {
    const active = await store.getActiveStrategyConfig("local-user");
    return void safeJson(res, 200, { active, config: service.config });
  }

  // Export (for backup/migration)
  if (method === "GET" && pathname === "/api/export") {
    const data = await store.exportState("local-user");
    return void safeJson(res, 200, { exportedAt: new Date().toISOString(), ...data });
  }

  return void safeJson(res, 404, { error: "Not found." });
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function serveFile(res, filePath, contentType, cacheControl) {
  if (!canWriteHeaders(res)) return;
  fs.readFile(filePath, (error, content) => {
    if (error) {
      if (res.headersSent || res.writableEnded) return;
      safeJson(res, 404, { error: "Not found" });
      return;
    }
    if (!canWriteHeaders(res)) return;
    res.writeHead(200, {
      "content-type": contentType,
      "cache-control": cacheControl,
      "x-content-type-options": "nosniff",
    });
    if (res.destroyed) return;
    try { res.end(content); } catch {}
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || `localhost:${PORT}`}`);

  try {
    if (url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url);
      return;
    }

    // Static files
    setSecurityHeaders(res);
    const assetPath = url.pathname === "/" ? "/index.html" : url.pathname;
    const publicDir = path.resolve(__dirname, "public");
    const fullPath = path.resolve(publicDir, "." + assetPath);
    if (!fullPath.startsWith(publicDir + path.sep) && fullPath !== publicDir) {
      return void safeJson(res, 403, { error: "Forbidden" });
    }
    fs.stat(fullPath, (err, stat) => {
      if (err || !stat.isFile()) {
        // SPA fallback for client-side routes
        if (!path.extname(assetPath)) {
          const indexPath = path.join(publicDir, "index.html");
          return serveFile(res, indexPath, "text/html; charset=utf-8", "no-cache");
        }
        if (!res.headersSent && !res.writableEnded) safeJson(res, 404, { error: "Not found" });
        return;
      }
      const ext = path.extname(fullPath).toLowerCase();
      serveFile(res, fullPath, MIME[ext] || "application/octet-stream", ext === ".html" ? "no-cache" : "public, max-age=3600");
    });
    return;
  } catch (error) {
    if (url.pathname.startsWith("/api/")) {
      return handleApiError(req, res, error);
    }
    console.error("[server] Request handling error", { method: req.method, url: req.url, message: error?.message || String(error) });
    if (!res.headersSent && !res.writableEnded) safeJson(res, 500, { error: "Internal server error." });
  }
});

server.on("clientError", (err, socket) => {
  // Malformed HTTP etc. Avoid crashing process.
  try {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  } catch {}
  if (err?.code !== "ECONNRESET") console.warn("[server] clientError", err?.message || String(err));
});

process.on("unhandledRejection", (reason) => {
  console.error("[process] unhandledRejection", reason);
});
process.on("uncaughtException", (error) => {
  console.error("[process] uncaughtException", error);
});

server.listen(PORT, HOST, () => {
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : PORT;
  console.log(`Aviator simulator dashboard: http://${HOST}:${actualPort}`);
  console.log("SIMULATION ONLY - no real Aviator/Spribe/OdiBet connection, no real-money betting.");
  console.log(`Data store: ${DATA_FILE}`);
});

function shutdown(signal) {
  console.log(`Shutting down (${signal})...`);
  try { service.connector.stop(`Server shutdown (${signal})`); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
