import fs from "node:fs";
import path from "node:path";

// Build check: ensure required files exist, frontend assets are present and
// every committed JSON config is BOM-free strict JSON.
//
// Context: a UTF-8 BOM in package.json previously passed locally but broke the
// Vercel build with "Could not read /vercel/build/package.json: Unexpected
// token '\ufeff'". Vercel cannot parse or ignore a BOM in package.json, so this
// check must fail the build before the deploy is attempted.
const root = process.cwd();
const required = [
  "server.js",
  "public/index.html",
  "public/app.js",
  "public/styles.css",
  "src/session-service.js",
  "src/store.js",
  "src/simulator.js",
  "src/config.js",
  "supabase/migrations/001_initial_schema.sql",
  "supabase/migrations/002_atomic_operations.sql",
  "vercel.json",
  ".env.example",
  "README.md"
];
const missing = required.filter((p) => !fs.existsSync(path.join(root, p)));
if (missing.length) {
  console.error("Build check failed. Missing files:");
  for (const m of missing) console.error(" - " + m);
  process.exit(1);
}

// Strict JSON configs that tooling (Vercel, npm) parses without BOM tolerance.
const jsonConfigs = ["package.json", "package-lock.json", "vercel.json"];
const problems = [];
for (const file of jsonConfigs) {
  const full = path.join(root, file);
  if (!fs.existsSync(full)) continue;
  const bytes = fs.readFileSync(full);
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    problems.push(`${file} starts with a UTF-8 BOM (EF BB BF); remove it`);
    continue;
  }
  try {
    JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    problems.push(`${file} is not valid strict JSON: ${error.message}`);
  }
}

const config = JSON.parse(fs.readFileSync(path.join(root, "vercel.json"), "utf8"));
if ("version" in config) problems.push("vercel.json uses the deprecated top-level \"version\" property");
if ("builds" in config) problems.push("vercel.json uses the deprecated \"builds\" property");
if (config.outputDirectory !== "public") problems.push("vercel.json outputDirectory must be \"public\"");

// The dashboard "Node.js" preset treats the project as a single server-entrypoint
// app: it ignores api/ zero-config detection and bundles one root entrypoint
// instead. That is what made Vercel deploy public/app.js as the only function,
// where it threw "ReferenceError: document is not defined". "framework: null"
// selects the "Other" preset, which deploys public/ as static plus every
// api/**/*.js file as its own Vercel Function.
if (config.framework !== null) {
  problems.push("vercel.json must set \"framework\": null (the \"Other\" preset) so api/**/*.js is deployed as Vercel Functions");
}

// The SPA fallback runs after the filesystem phase, so static assets are safe,
// but an unguarded catch-all still rewrites /api/* to index.html when no
// function matches. The rewrite must exclude the whole /api namespace.
const spaFallback = (config.rewrites || []).find((rule) => String(rule.destination || "") === "/index.html");
if (!spaFallback) {
  problems.push("vercel.json is missing the /index.html SPA fallback rewrite");
} else if (!String(spaFallback.source || "").includes("(?!api")) {
  problems.push(
    `vercel.json SPA fallback "${spaFallback.source}" does not exclude /api; API requests would be rewritten to index.html`
  );
}
// HTTP header names are case-insensitive and Vercel accepts mixed case, so only
// structural problems are treated as errors here.
for (const rule of config.headers || []) {
  if (!rule.source || typeof rule.source !== "string") problems.push("vercel.json header rule is missing a source pattern");
  for (const header of rule.headers || []) {
    if (!header.key || typeof header.key !== "string") problems.push("vercel.json header entry is missing a key");
    if (header.value === undefined || typeof header.value !== "string") problems.push(`vercel.json header "${header.key}" is missing a string value`);
  }
}

// ---------------------------------------------------------------------------
// Secret-leak guard.
//
// The service-role key bypasses Row Level Security entirely. If it ever reaches
// a file served to the browser, or a NEXT_PUBLIC_/VITE_ variable, the database
// security model is void regardless of how correct the policies are. That makes
// this a build-blocking check rather than a code-review convention.
// ---------------------------------------------------------------------------
const servedDirs = ["public"];
const secretPatterns = [
  { name: "service_role JWT payload", re: /"role"\s*:\s*"service_role"/ },
  { name: "service_role env var reference", re: /SUPABASE_SERVICE_ROLE_KEY/ },
  { name: "service-role secret key", re: /sb_secret_[A-Za-z0-9_-]{8,}/ },
];

for (const dir of servedDirs) {
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!/\.(js|mjs|html|css|json|map|txt)$/i.test(entry.name)) continue;
      const text = fs.readFileSync(full, "utf8");
      for (const { name, re } of secretPatterns) {
        if (re.test(text)) {
          problems.push(`${path.relative(root, full)} appears to expose the ${name}; the browser bundle must never contain it`);
        }
      }
    }
  };
  if (fs.existsSync(path.join(root, dir))) walk(path.join(root, dir));
}

// Public env prefixes are inlined into the client bundle by Vercel and bundlers,
// so a service-role key stored under one of them is effectively published.
const envExample = fs.existsSync(path.join(root, ".env.example"))
  ? fs.readFileSync(path.join(root, ".env.example"), "utf8")
  : "";
for (const line of envExample.split("\n")) {
  const m = line.match(/^\s*(NEXT_PUBLIC_|VITE_|REACT_APP_)(\w+)\s*=/);
  if (m && /SERVICE_ROLE|SECRET/i.test(m[2])) {
    problems.push(`.env.example exposes ${m[1]}${m[2]}; service-role secrets must not use a public env prefix`);
  }
}

const index = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
for (const marker of [
  "Aviator Simulation Console",
  "id=\"view-overview\"",
  "id=\"claimTestArea\"",
  "/app.js",
  "/auth.js",
  "/supabase-state.js",
  "id=\"authGate\"",
  'rel="manifest"',
  "/startup.js",
  "id=\"startupScreen\"",
  "/pwa.js",
]) {
  if (!index.includes(marker)) {
    console.error(`Build check failed: index.html missing marker: ${marker}`);
    process.exit(1);
  }
}
// --- PWA assets ------------------------------------------------------------
// An unparsable manifest or a missing icon makes the app silently
// uninstallable, so treat these as build failures rather than warnings.
const manifestPath = path.join(root, "public/manifest.webmanifest");
if (!fs.existsSync(manifestPath)) {
  problems.push("public/manifest.webmanifest is missing; the app would not be installable");
} else {
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    problems.push(`public/manifest.webmanifest is not valid JSON: ${error.message}`);
  }
  if (manifest) {
    for (const field of ["name", "short_name", "start_url", "display", "theme_color", "background_color"]) {
      if (!manifest[field]) problems.push(`manifest is missing required field: ${field}`);
    }
    if (!Array.isArray(manifest.icons) || manifest.icons.length === 0) {
      problems.push("manifest declares no icons; install prompts require at least a 192px and 512px icon");
    } else {
      const sizes = manifest.icons.map((i) => String(i.sizes || ""));
      if (!sizes.some((s) => s.includes("192"))) problems.push("manifest has no 192x192 icon");
      if (!sizes.some((s) => s.includes("512"))) problems.push("manifest has no 512x512 icon");
      if (!manifest.icons.some((i) => String(i.purpose || "").includes("maskable"))) {
        problems.push("manifest has no maskable icon; Android will letterbox the icon on the home screen");
      }
      for (const icon of manifest.icons) {
        const rel = String(icon.src || "").replace(/^\//, "");
        if (!rel) { problems.push("manifest icon entry has no src"); continue; }
        const iconPath = path.join(root, "public", rel);
        if (!fs.existsSync(iconPath)) {
          problems.push(`manifest references a missing icon file: public/${rel}`);
        } else if (fs.statSync(iconPath).size < 500) {
          problems.push(`icon public/${rel} looks like an empty placeholder (${fs.statSync(iconPath).size} bytes)`);
        }
      }
    }
  }
}

// The service worker must exist and must never cache authenticated API traffic.
const swPath = path.join(root, "public/service-worker.js");
if (!fs.existsSync(swPath)) {
  problems.push("public/service-worker.js is missing; offline support and installation would not work");
} else {
  const sw = fs.readFileSync(swPath, "utf8");
  // Match the actual exclusion logic, not a mention of "/api/" in a comment.
  // Both forms matter: the explicit pathname guard and the early return in the
  // fetch handler that keeps API requests out of every cache path.
  const excludesApi = /pathname\.startsWith\(\s*["']\/api\/["']\s*\)/.test(sw);
  if (!excludesApi) {
    problems.push("service-worker.js does not exclude /api/ requests from caching; authenticated responses must never be cached");
  }
  // A cacheable API route would defeat the guard above regardless.
  if (/caches?\.open|cache\.put/.test(sw) && !excludesApi) {
    problems.push("service-worker.js writes to a cache without excluding /api/");
  }
  if (!/caches\.keys\(\)/.test(sw)) {
    problems.push("service-worker.js does not prune old caches; cache versioning would leak storage");
  }
}

for (const asset of ["public/offline.html", "public/startup.js", "public/pwa.js"]) {
  if (!fs.existsSync(path.join(root, asset))) problems.push(`${asset} is missing`);
}

// All configuration and secret-leak problems are reported together so one run
// surfaces every issue rather than only the first.
if (problems.length) {
  console.error("Build check failed. Problems:");
  for (const problem of problems) console.error(" - " + problem);
  process.exit(1);
}

console.log("Build check passed.");
