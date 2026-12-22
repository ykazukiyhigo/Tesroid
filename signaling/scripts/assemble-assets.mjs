// Builds the Worker's static assets: the Tesroid client at "/" and the check page at "/signal-check/".
// Run the client build first (`npm run build` at the repository root).
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url)));
const clientDist = join(here, "..", "client", "dist");
const out = join(here, ".assets");

if (!existsSync(join(clientDist, "index.html"))) {
  console.error(`client build not found at ${clientDist}; run "npm run build" at the repository root`);
  process.exit(1);
}
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "signal-check"), { recursive: true });
cpSync(clientDist, out, { recursive: true });
cpSync(join(here, "signal-check", "index.html"), join(out, "signal-check", "index.html"));
console.log(`assembled ${out}`);
