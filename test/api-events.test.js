import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// api/events.js is the Vercel (serverless) counterpart to the open-ended SSE stream
// in server.js. It must:
//   - be a real event-stream, not JSON, or EventSource treats it as an error stream
//   - send exactly the snapshot shape the frontend's renderSnapshot consumes
//   - never be cached, since every value is the caller's own account data
//   - close cleanly rather than hanging until the platform kills it
//
// A previous state had no /api/events function at all on Vercel, so every SSE
// attempt 404'd and the dashboard silently fell back to 2s polling.

function mockRes() {
  const res = new EventEmitter();
  res.headers = {};
  res.statusCode = 0;
  res.chunks = [];
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  // api/_lib/http.js uses the Express/Vercel res.status(...) idiom.
  res.status = (code) => { res.statusCode = code; return res; };
  res.write = (c) => { res.chunks.push(String(c)); return true; };
  res.end = (body) => {
    if (body) res.chunks.push(String(body));
    res.writableEnded = true;
  };
  return res;
}

function mockReq(path = "/api/events") {
  return { method: "GET", url: path, headers: { host: "localhost:3000" } };
}

async function loadHandler() {
  const mod = await import("../api/events.js");
  return mod.default;
}

test("api/events returns a JSON error and commits no SSE headers when the snapshot fails", async (t) => {
  // The critical ordering invariant: dashboardPayload is awaited BEFORE any SSE
  // header is written. If it were the other way round, a failure would send a 200
  // event-stream that immediately closes, and the frontend could not tell an auth
  // or backend failure apart from a normal reconnect.
  //
  // With Supabase unconfigured there is no db, so the payload cannot be built —
  // exactly the failure we want to observe.
  const saved = { url: process.env.SUPABASE_URL, anon: process.env.SUPABASE_ANON_KEY, vercel: process.env.VERCEL };
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  delete process.env.VERCEL;
  t.after(() => {
    if (saved.url !== undefined) process.env.SUPABASE_URL = saved.url;
    if (saved.anon !== undefined) process.env.SUPABASE_ANON_KEY = saved.anon;
    if (saved.vercel !== undefined) process.env.VERCEL = saved.vercel;
  });

  const handler = await loadHandler();
  const res = mockRes();
  await handler(mockReq(), res);

  // Not a 200 event stream.
  assert.notEqual(res.statusCode, 200);
  assert.doesNotMatch(String(res.headers["content-type"] || ""), /event-stream/);
  // A parseable JSON error the frontend can act on.
  assert.match(String(res.headers["content-type"] || ""), /application\/json/);
  const body = JSON.parse(res.chunks.join(""));
  assert.ok(body.error, "error body must carry a message");
  // No secrets or stack traces leak to the client.
  assert.doesNotMatch(JSON.stringify(body), /service_role|SUPABASE_SERVICE|at Object\.|node:internal/);
});

test("api/events never lets a failed snapshot reach the client as a 200 stream", async (t) => {
  const saved = { url: process.env.SUPABASE_URL, anon: process.env.SUPABASE_ANON_KEY, vercel: process.env.VERCEL };
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  delete process.env.VERCEL;
  t.after(() => {
    if (saved.url !== undefined) process.env.SUPABASE_URL = saved.url;
    if (saved.anon !== undefined) process.env.SUPABASE_ANON_KEY = saved.anon;
    if (saved.vercel !== undefined) process.env.VERCEL = saved.vercel;
  });

  const handler = await loadHandler();
  const res = mockRes();
  await handler(mockReq(), res);
  const body = res.chunks.join("");
  assert.doesNotMatch(body, /^data: /m, "a failed request must not emit an SSE data frame");
});

test("api/events closes the response instead of holding the socket", async (t) => {
  const saved = { url: process.env.SUPABASE_URL, anon: process.env.SUPABASE_ANON_KEY, vercel: process.env.VERCEL };
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  delete process.env.VERCEL;
  t.after(() => {
    if (saved.url !== undefined) process.env.SUPABASE_URL = saved.url;
    if (saved.anon !== undefined) process.env.SUPABASE_ANON_KEY = saved.anon;
    if (saved.vercel !== undefined) process.env.VERCEL = saved.vercel;
  });

  const handler = await loadHandler();
  const res = mockRes();
  await handler(mockReq(), res);
  assert.equal(res.writableEnded, true, "handler must end the response, not leave it open");
});

test("api/events rejects non-GET with 405", async (t) => {
  const saved = { url: process.env.SUPABASE_URL, anon: process.env.SUPABASE_ANON_KEY, vercel: process.env.VERCEL };
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  delete process.env.VERCEL;
  t.after(() => {
    if (saved.url !== undefined) process.env.SUPABASE_URL = saved.url;
    if (saved.anon !== undefined) process.env.SUPABASE_ANON_KEY = saved.anon;
    if (saved.vercel !== undefined) process.env.VERCEL = saved.vercel;
  });

  const handler = await loadHandler();
  const res = mockRes();
  await handler({ method: "POST", url: "/api/events", headers: { host: "localhost:3000" } }, res);
  assert.equal(res.statusCode, 405);
});

// Exercise the success path with a stubbed dashboard payload, so the 200 branch and
// the SSE framing are actually executed rather than assumed.
test("api/events emits a well-formed snapshot on the success path", async (t) => {
  const saved = { url: process.env.SUPABASE_URL, anon: process.env.SUPABASE_ANON_KEY, vercel: process.env.VERCEL };
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  delete process.env.VERCEL;
  t.after(() => {
    if (saved.url !== undefined) process.env.SUPABASE_URL = saved.url;
    if (saved.anon !== undefined) process.env.SUPABASE_ANON_KEY = saved.anon;
    if (saved.vercel !== undefined) process.env.VERCEL = saved.vercel;
  });

  // Build a throwaway module tree that mirrors api/ but stubs only the payload
  // source, so the real route wrapper and the real handler body both run.
  //   <tmp>/_lib/route.js   -> symlink to the real wrapper
  //   <tmp>/_lib/sessions.js-> stub returning a fixed payload
  //   <tmp>/events.js       -> copy of the real api/events.js
  const apiDir = new URL("../api/", import.meta.url);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aviator-events-"));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmpRoot, "_lib"));
  fs.symlinkSync(fileURLToPath(new URL("_lib/route.js", apiDir)), path.join(tmpRoot, "_lib", "route.js"));
  fs.writeFileSync(path.join(tmpRoot, "_lib", "sessions.js"), `export async function dashboardPayload() {
  return { mode: "SIMULATION_ONLY", session: { id: "s1" }, worker: { available: false },
           reconciliation: { required: false }, recent: { transactions: [] } };
}\n`);
  fs.copyFileSync(fileURLToPath(new URL("events.js", apiDir)), path.join(tmpRoot, "events.js"));

  const handler = (await import(path.join(tmpRoot, "events.js"))).default;

  const res = mockRes();
  await handler(mockReq(), res);

  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers["content-type"]), /text\/event-stream/);
  assert.match(String(res.headers["cache-control"]), /no-store/);

  const body = res.chunks.join("");
  const dataLine = body.split("\n").find((l) => l.startsWith("data: "));
  assert.ok(dataLine, "no SSE data frame emitted");
  const snap = JSON.parse(dataLine.slice(6));
  assert.equal(snap.mode, "SIMULATION_ONLY");
  assert.equal(snap.session.id, "s1");
  assert.equal(res.writableEnded, true, "success path must close the response");
  // Two frames: the open comment and one data frame.
  assert.equal(body.match(/data: /g).length, 1);
});

// Security: when Supabase is configured (i.e. real production), an unauthenticated
// caller must get a 401 JSON error — never an event-stream, and never a data frame.
// The local-dev identity fallback only exists when Supabase is unconfigured, so this
// asserts the deployed configuration is the one that rejects.
test("api/events returns 401 and no data frame when Supabase is configured but no token is sent", async (t) => {
  const saved = { url: process.env.SUPABASE_URL, anon: process.env.SUPABASE_ANON_KEY, vercel: process.env.VERCEL };
  process.env.VERCEL = "1";
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_ANON_KEY = "anon-placeholder";
  t.after(() => {
    for (const [k, v] of [["SUPABASE_URL", saved.url], ["SUPABASE_ANON_KEY", saved.anon], ["VERCEL", saved.vercel]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  const handler = await loadHandler();
  const res = mockRes();
  await handler(mockReq(), res);

  assert.equal(res.statusCode, 401);
  assert.match(String(res.headers["content-type"]), /application\/json/);
  assert.doesNotMatch(String(res.headers["content-type"]), /event-stream/);
  const body = res.chunks.join("");
  assert.doesNotMatch(body, /^data: /m, "an unauthenticated request must not emit an SSE frame");
  assert.ok(!/supabase\.co|anon-placeholder/.test(body), "must not echo configuration");
});
