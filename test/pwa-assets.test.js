/**
 * Static guarantees for the PWA layer.
 *
 * The service worker is the one file in this project that can leak one user's
 * financial data to another: caches are per-origin and per-device, not per-user.
 * If a single authenticated response ever lands in a cache, a shared device
 * serves the previous user's balance. That is a data-disclosure bug that no
 * amount of application-code correctness can undo, so it is asserted here at the
 * source level in addition to being checked in the browser.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

test("manifest is valid JSON with the fields installability requires", () => {
  const raw = read("public/manifest.webmanifest");
  // A BOM or trailing comma here makes the app silently uninstallable.
  const manifest = JSON.parse(raw);

  for (const field of ["name", "short_name", "description", "start_url", "scope", "display", "theme_color", "background_color"]) {
    assert.ok(manifest[field], `manifest.${field} must be present`);
  }
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "/?source=pwa");
  assert.equal(manifest.scope, "/");
});

test("manifest icons cover 192, 512 and a maskable variant", () => {
  const manifest = JSON.parse(read("public/manifest.webmanifest"));
  const sizes = manifest.icons.map((i) => i.sizes);
  assert.ok(sizes.includes("192x192"));
  assert.ok(sizes.includes("512x512"));
  assert.ok(manifest.icons.some((i) => String(i.purpose).includes("maskable")));
});

test("every declared icon exists and is a real PNG", () => {
  const manifest = JSON.parse(read("public/manifest.webmanifest"));
  for (const icon of manifest.icons) {
    const file = path.join(root, "public", icon.src.replace(/^\//, ""));
    assert.ok(fs.existsSync(file), `${icon.src} must exist`);
    const buf = fs.readFileSync(file);
    assert.ok(buf.length > 500, `${icon.src} must not be an empty placeholder`);
    assert.equal(
      buf.subarray(0, 8).toString("hex"),
      "89504e470d0a1a0a",
      `${icon.src} must be a real PNG (required by iOS home-screen installation)`
    );
  }
});

test("service worker excludes /api/ from every cache path", () => {
  const sw = read("public/service-worker.js");
  assert.match(sw, /pathname\.startsWith\(\s*["']\/api\/["']\s*\)/);
  assert.match(sw, /isUncacheable/);
});

test("service worker never caches cross-origin requests", () => {
  const sw = read("public/service-worker.js");
  assert.match(sw, /url\.origin\s*!==\s*self\.location\.origin/);
});

test("service worker ignores non-GET requests entirely", () => {
  const sw = read("public/service-worker.js");
  // Commands are POSTs. Intercepting them could replay or cache a mutation.
  assert.match(sw, /request\.method\s*!==\s*["']GET["']/);
});

test("service worker is versioned and prunes older caches", () => {
  const sw = read("public/service-worker.js");
  assert.match(sw, /const VERSION\s*=/);
  assert.match(sw, /caches\.keys\(\)/);
  assert.match(sw, /caches\.delete\(/);
});

test("the precache list contains no private or API paths", () => {
  const sw = read("public/service-worker.js");
  const list = sw.match(/const PRECACHE = \[([\s\S]*?)\];/);
  assert.ok(list, "PRECACHE list must exist");
  assert.ok(!/\/api\//.test(list[1]), "PRECACHE must not contain API routes");
});

test("offline page never claims a simulation is running", () => {
  const offline = read("public/offline.html");
  assert.match(offline, /No simulation is running/i);
  assert.ok(!/is running(?! while)/i.test(offline.replace(/No simulation is running/gi, "")));
});

test("startup screen always has a hard deadline", () => {
  const startup = read("public/startup.js");
  assert.match(startup, /MAX_MS\s*=\s*\d+/);
  // The deadline must actually be armed, not just declared.
  assert.match(startup, /deadlineTimer\s*=\s*setTimeout/);
});

test("startup screen exposes a failure path with a way out", () => {
  const startup = read("public/startup.js");
  assert.match(startup, /function fail\(/);
  assert.match(startup, /startupRetry/);
});

test("startup respects reduced-motion preferences", () => {
  const startup = read("public/startup.js");
  assert.match(startup, /prefers-reduced-motion/);
  const css = read("public/styles.css");
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]{0,400}\.startup/);
});

test("startup does not present a fake percentage", () => {
  const startup = read("public/startup.js");
  const html = read("public/index.html");

  // No numeric progress is computed in script. Comments are stripped first: the
  // file legitimately *discusses* not showing a percentage, and matching the
  // word in prose would be a false positive.
  const code = startup
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*\/\/.*$/gm, " ");
  assert.ok(!/\bpercent(age)?\b/i.test(code), "startup.js code must not compute a percentage");
  assert.ok(!/progress\s*=\s*\d/.test(code), "startup.js code must not assign a numeric progress value");

  // Nor rendered as text in the curtain's visible copy. Strip markup so that
  // attribute values and comments cannot produce a false positive, then look
  // only at the text a user would actually read.
  const start = html.indexOf('id="startupScreen"');
  const end = html.indexOf('id="offlineBanner"');
  assert.ok(start > -1 && end > start, "curtain section must be locatable");
  const section = html.slice(start, end);
  const visibleText = section
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
  assert.ok(!/\d+\s*%/.test(visibleText), `curtain text must not show a percentage, got: ${visibleText.slice(0, 160)}`);
});

test("startup shows once per session, not on every navigation", () => {
  const startup = read("public/startup.js");
  assert.match(startup, /sessionStorage/);
  assert.match(startup, /aviator-startup-shown/);
});

test("[hidden] is authoritative across the stylesheet", () => {
  const css = read("public/styles.css");
  // Regression: `.startup-actions { display: flex }` beat the UA [hidden] rule
  // and showed error buttons during a normal boot.
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
});

test("install prompt is not offered repeatedly after dismissal", () => {
  const pwa = read("public/pwa.js");
  assert.match(pwa, /aviator-pwa-install-dismissed/);
  assert.match(pwa, /beforeinstallprompt/);
  assert.match(pwa, /appinstalled/);
});

test("iOS gets real installation instructions rather than a dead button", () => {
  const pwa = read("public/pwa.js");
  assert.match(pwa, /isIos/);
  assert.match(pwa, /Add to Home Screen/i);
});

test("installed display mode handles safe areas", () => {
  const css = read("public/styles.css");
  assert.match(css, /@media \(display-mode: standalone\)/);
  assert.match(css, /env\(safe-area-inset-top\)/);
});

test("served files contain no service-role credentials", () => {
  const files = ["public/service-worker.js", "public/pwa.js", "public/startup.js", "public/offline.html", "public/index.html"];
  for (const file of files) {
    const text = read(file);
    assert.ok(!/SUPABASE_SERVICE_ROLE_KEY|sb_secret_/.test(text), `${file} must not reference service-role credentials`);
  }
});
