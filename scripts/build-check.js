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
const hasApiRewrite = (config.rewrites || []).some((rule) =>
  String(rule.source || "").includes("/api")
);
if (hasApiRewrite && !(config.rewrites || []).filter((r) => String(r.source || "").includes("/api")).every((r) => String(r.destination || "").startsWith("/api"))) {
  problems.push("vercel.json rewrites an /api path to a non-API destination; API routes would be shadowed");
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
