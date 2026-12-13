import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

function ensureDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

export function readJsonFile(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

export function writeJsonAtomic(filePath, data) {
  ensureDir(filePath);
  const temp = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  try {
    fs.writeFileSync(temp, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(temp, filePath);
  } catch (error) {
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch {}
    throw error;
  }
}

export function nowIso() {
  return new Date().toISOString();
}

export function uid(prefix = "") {
  return prefix ? `${prefix}_${crypto.randomUUID()}` : crypto.randomUUID();
}

export function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

export function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

export function toNumber(value, fallback = NaN) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj && Object.prototype.hasOwnProperty.call(obj, k)) out[k] = obj[k];
  return out;
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
