import test from "node:test";
import assert from "node:assert/strict";
import { json, noContent } from "../src/http.js";
import { EventEmitter } from "node:events";

function mockRes() {
  const res = new EventEmitter();
  res.headers = {};
  res.statusCode = 0;
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.end = (body) => {
    if (res.writableEnded) throw new Error("double end");
    if (res.headersSent) throw new Error("headers already sent");
    res.body = body;
    res.headersSent = true;
    res.writableEnded = true;
  };
  return res;
}

test("json sends one response and blocks duplicate send", () => {
  const res = mockRes();
  const ok1 = json(res, 200, { ok: true });
  assert.equal(ok1, true);
  assert.equal(res.statusCode, 200);
  assert.match(String(res.body), /"ok":true/);
  const ok2 = json(res, 500, { error: "late" });
  assert.equal(ok2, false);
  assert.equal(res.statusCode, 200);
});

test("noContent blocks duplicate send after headers sent", () => {
  const res = mockRes();
  assert.equal(noContent(res, 204), true);
  assert.equal(noContent(res, 204), false);
});

test("json does not throw when response is destroyed", () => {
  const res = mockRes();
  res.destroyed = true;
  const ok = json(res, 200, { ok: true });
  assert.equal(ok, false);
});
