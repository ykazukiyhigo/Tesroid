// Page the remote Chrome loads during the WebRTC E2E; it reports page loads and touches.
import http from "node:http";

const events = [];

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>WebRTC E2E touch target</title>
<style>html,body{margin:0;height:100%;background:#2a6;color:#fff;font:48px sans-serif}</style></head>
<body><div id="target" style="height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center">touch me<div id="tick">0</div></div>
<script>
let n = 0;
setInterval(() => { document.getElementById("tick").textContent = String(++n); }, 100);
const report = (kind) => fetch("/__e2e/event", { method: "POST", body: kind, keepalive: true });
report("load");
addEventListener("touchstart", () => report("touchstart"), { capture: true, passive: true });
addEventListener("pointerdown", () => report("pointerdown"), { capture: true });
</script></body></html>`;

http
  .createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && pathname === "/__e2e/state") return sendJson(res, 200, { events });
    if (req.method === "POST" && pathname === "/__e2e/reset") {
      events.length = 0;
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === "POST" && pathname === "/__e2e/event") {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        events.push({ kind: body.slice(0, 32), at: Date.now() });
        sendJson(res, 200, { ok: true });
      });
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(PAGE);
  })
  .listen(Number(process.env.PORT ?? 80));
