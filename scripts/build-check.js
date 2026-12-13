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

if (problems.length) {
  console.error("Build check failed. Configuration problems:");
  for (const p of problems) console.error(" - " + p);
  process.exit(1);
}

const index = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
for (const marker of ["Aviator Simulation Console", "id=\"view-overview\"", "id=\"claimTestArea\"", "/app.js"]) {
  if (!index.includes(marker)) {
    console.error(`Build check failed: index.html missing marker: ${marker}`);
    process.exit(1);
  }
}
console.log("Build check passed.");
