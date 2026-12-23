// Builds the Worker's static assets: the Tesroid client at "/", the pairing page at "/pair/", the admin page at "/pair/admin/"
// and the check page at "/signal-check/".
// Run the client build first (`npm run build` at the repository root).
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
mkdirSync(join(out, "pair", "admin"), { recursive: true });
cpSync(clientDist, out, { recursive: true });
cpSync(join(here, "signal-check", "index.html"), join(out, "signal-check", "index.html"));
cpSync(join(here, "pair", "index.html"), join(out, "pair", "index.html"));
cpSync(join(here, "pair", "admin", "index.html"), join(out, "pair", "admin", "index.html"));

// The marker tells the client it was served by the Worker: signal on the same origin, authenticate by cookie.
const indexPath = join(out, "index.html");
const html = readFileSync(indexPath, "utf8");
if (!html.includes("<head>")) throw new Error("client index.html has no <head>");
writeFileSync(indexPath, html.replace("<head>", '<head>\n<meta name="tesroid-remote" content="same-origin">'));
console.log(`assembled ${out}`);
