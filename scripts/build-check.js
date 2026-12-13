import fs from "node:fs";
import path from "node:path";

// Build check: ensure required files exist and frontend assets are present.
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
const index = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
for (const marker of ["Aviator Simulation Console", "id=\"view-overview\"", "id=\"claimTestArea\"", "/app.js"]) {
  if (!index.includes(marker)) {
    console.error(`Build check failed: index.html missing marker: ${marker}`);
    process.exit(1);
  }
}
console.log("Build check passed.");
