import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

function waitForServer(proc, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => {
      reject(new Error("Server did not start in time. Output:\n" + out));
    }, timeoutMs);
    const onData = (chunk) => {
      out += String(chunk);
      const m = out.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        clearTimeout(timer);
        proc.stdout.off("data", onData);
        proc.stderr.off("data", onData);
        resolve({ port: Number(m[1]), out });
      }
    };
    proc.stdout.on("data", onData);
    proc.stderr.on("data", onData);
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error("Server exited early with code " + code + ". Output:\n" + out));
    });
  });
}

function req(port, pathName, { method = "GET", body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({
      hostname: "127.0.0.1",
      port,
      path: pathName,
      method,
      headers: { ...(data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}), ...headers }
    }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (c) => buf += c);
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: buf }));
    });
    r.on("error", reject);
    if (data) r.write(data);
    r.end();
  });
}

async function startServer({ ledger, startingBalance } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aviator-api-test-"));
  const dataFile = path.join(dir, "ledger.json");
  if (ledger) fs.writeFileSync(dataFile, JSON.stringify(ledger, null, 2));
  const proc = spawn(process.execPath, ["server.js"], {
    cwd: path.resolve("."),
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1", DATA_FILE: dataFile },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const { port } = await waitForServer(proc);
  return { proc, port, dir, dataFile };
}

async function stopServer(proc) {
  if (!proc || proc.killed) return;
  proc.kill("SIGTERM");
  await new Promise((resolve) => {
    const t = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} resolve(); }, 2000);
    proc.on("exit", () => { clearTimeout(t); resolve(); });
  });
}

test("GET /api/health returns healthy status", async (t) => {
  const { proc, port } = await startServer();
  t.after(() => stopServer(proc));
  const res = await req(port, "/api/health");
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.status, "healthy");
  assert.equal(body.mode, "SIMULATION_ONLY");
});

test("GET /api/state returns 200 snapshot with core fields", async (t) => {
  const { proc, port } = await startServer();
  t.after(() => stopServer(proc));
  const res = await req(port, "/api/state");
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.mode, "SIMULATION_ONLY");
  assert.equal(typeof body.balance, "number");
  assert.equal(typeof body.initialBalance, "number");
  assert.ok(body.session);
  assert.ok(Array.isArray(body.transactions));
  assert.ok(body.risk);
});

test("GET /api/state works with populated legacy transaction history", async (t) => {
  const ledger = {
    balance: 980,
    initialBalance: 1000,
    transactions: [
      { id: "t1", timestamp: "2026-12-12T10:00:00.000Z", type: "BET_PLACED", amount: 20, balanceAfter: 980, roundId: 1 },
      { id: "t0", timestamp: "2026-12-12T09:59:00.000Z", type: "SESSION_RESET", startingBalance: 1000 }
    ]
  };
  const { proc, port } = await startServer({ ledger });
  t.after(() => stopServer(proc));
  const res = await req(port, "/api/state");
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.balance, 980);
  assert.equal(body.initialBalance, 1000);
  assert.ok(body.transactions.length >= 1);
  assert.equal(body.stats.totalTransactions >= 2, true);
});

test("GET /api/events establishes SSE and sends initial snapshot", async (t) => {
  const { proc, port } = await startServer();
  t.after(() => stopServer(proc));
  const result = await new Promise((resolve, reject) => {
    const r = http.request({ hostname: "127.0.0.1", port, path: "/api/events", method: "GET", headers: { Accept: "text/event-stream" } }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buf += chunk;
        if (buf.includes("\ndata:")) {
          resolve({ status: res.statusCode, contentType: res.headers["content-type"], buf });
          r.destroy();
        }
      });
    });
    r.on("error", (e) => { if (e.code !== "ECONNRESET") reject(e); });
    setTimeout(() => reject(new Error("No SSE data received")), 5000);
    r.end();
  });
  assert.equal(result.status, 200);
  assert.match(String(result.contentType), /text\/event-stream/);
  const dataLine = result.buf.split("\n").find((l) => l.startsWith("data: "));
  assert.ok(dataLine, "SSE data line present");
  const snap = JSON.parse(dataLine.slice(6));
  assert.equal(snap.mode, "SIMULATION_ONLY");
  assert.equal(typeof snap.balance, "number");
});

test("snapshot generation works with empty and populated histories and does not mutate persisted state", async (t) => {
  const ledger = {
    balance: 990,
    initialBalance: 1000,
    transactions: [
      { id: "t2", timestamp: "2026-12-12T10:01:00.000Z", type: "BET_SETTLED", amount: 10, credit: 18, net: 8, balanceAfter: 1008, roundId: 1, outcome: "WIN" },
      { id: "t1", timestamp: "2026-12-12T10:00:00.000Z", type: "BET_PLACED", amount: 10, balanceAfter: 990, roundId: 1 },
      { id: "t0", timestamp: "2026-12-12T09:59:00.000Z", type: "SESSION_RESET", startingBalance: 1000 }
    ]
  };
  const { proc, port, dataFile } = await startServer({ ledger });
  t.after(() => stopServer(proc));
  const before = fs.readFileSync(dataFile, "utf8");
  const res1 = await req(port, "/api/state?txLimit=10");
  assert.equal(res1.status, 200);
  const snap = JSON.parse(res1.body);
  assert.equal(snap.initialBalance, 1000);
  assert.ok(Array.isArray(snap.transactions));
  assert.ok(snap.transactions.length >= 1);
  // mutate response object should not affect next snapshot / persisted file
  snap.balance = 1;
  snap.transactions.push({ hacked: true });
  const res2 = await req(port, "/api/state?txLimit=10");
  assert.equal(res2.status, 200);
  const snap2 = JSON.parse(res2.body);
  assert.notEqual(snap2.balance, 1);
  const after = fs.readFileSync(dataFile, "utf8");
  assert.equal(after, before);
});

test("corrupt store file produces controlled startup failure (not hang/crash loop)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aviator-api-test-"));
  const dataFile = path.join(dir, "ledger.json");
  fs.writeFileSync(dataFile, "{not-json");
  const proc = spawn(process.execPath, ["server.js"], {
    cwd: path.resolve("."),
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1", DATA_FILE: dataFile },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  proc.stdout.on("data", (c) => out += String(c));
  proc.stderr.on("data", (c) => out += String(c));
  const code = await new Promise((resolve) => {
    const t = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} resolve("timeout"); }, 5000);
    proc.on("exit", (c) => { clearTimeout(t); resolve(c); });
  });
  assert.notEqual(code, "timeout");
  assert.notEqual(code, 0);
  assert.match(out, /Local store file is invalid|Unexpected token|JSON/i);
});
