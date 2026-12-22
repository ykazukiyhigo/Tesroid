// Spec 12 AC-12: a LAN PC browser uses Tesroid entirely over the WebRTC path.
// Start the stack first (docker compose -f docker-compose.e2e.yml up -d --build), then run:
//   E2E_SIGNAL_URL=wss://<worker>/ws E2E_PAIRING_TOKEN=... node run-e2e.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import { chromium } from "playwright-core";

const TESROID_URL = process.env.E2E_TESROID_URL ?? "http://127.0.0.1:18090";
const TOUCH_URL = process.env.E2E_TOUCH_URL ?? "http://127.0.0.1:18091";
const SIGNAL_URL = process.env.E2E_SIGNAL_URL;
const PAIRING_TOKEN = process.env.E2E_PAIRING_TOKEN;
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR ?? "./screenshots";
const PIN = "1234";
assert.ok(SIGNAL_URL && PAIRING_TOKEN, "E2E_SIGNAL_URL and E2E_PAIRING_TOKEN are required");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(probe, description, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await sleep(300);
  }
}

async function tap(locator) {
  await locator.waitFor({ state: "visible", timeout: 30_000 });
  await locator.scrollIntoViewIfNeeded();
  await locator.tap();
}

async function touchEvents() {
  const res = await fetch(`${TOUCH_URL}/__e2e/state`);
  return (await res.json()).events.map((e) => e.kind);
}

async function canvasIsPainted(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector("#stream-canvas");
    if (!canvas || canvas.width === 0 || canvas.height === 0) return false;
    const copy = document.createElement("canvas");
    copy.width = 64;
    copy.height = 36;
    const ctx = copy.getContext("2d");
    ctx.drawImage(canvas, 0, 0, copy.width, copy.height);
    const { data } = ctx.getImageData(0, 0, copy.width, copy.height);
    const colors = new Set();
    for (let i = 0; i < data.length; i += 4) colors.add(`${data[i] >> 4},${data[i + 1] >> 4},${data[i + 2] >> 4}`);
    return colors.size > 8;
  });
}

const results = [];
async function check(id, name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push(`PASS ${id} ${name} (${Date.now() - started} ms)`);
  } catch (error) {
    results.push(`FAIL ${id} ${name}: ${error.message}`);
    throw error;
  }
}

fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
const browser = await chromium.launch({ headless: true });
const httpToTesroid = [];
let exitCode = 0;
try {
  const context = await browser.newContext({ viewport: { width: 773, height: 553 }, hasTouch: true });
  const page = await context.newPage();
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (url.origin === TESROID_URL && (url.pathname.startsWith("/api/") || url.pathname === "/ws")) {
      httpToTesroid.push(`${req.method()} ${url.pathname}`);
    }
  });
  page.on("websocket", (ws) => {
    if (new URL(ws.url()).host === new URL(TESROID_URL).host) httpToTesroid.push(`WS ${ws.url()}`);
  });

  const fragment = `#signal=${encodeURIComponent(SIGNAL_URL)}&pair=${encodeURIComponent(PAIRING_TOKEN)}`;
  await page.goto(`${TESROID_URL}/${fragment}`, { waitUntil: "domcontentloaded" });

  await check("AC-12a", "初期設定と PIN ログイン（REST と WS を DataChannel で運ぶ）", async () => {
    await page.locator('[data-testid="setup-wizard"]').waitFor({ state: "visible", timeout: 60_000 });
    await tap(page.locator('[data-action="setup-next"]'));
    await page.locator('[data-testid="setup-pin-input"]').fill(PIN);
    const cpuBalanced = page.locator('[data-testid="setup-server-preset-cpu_balanced"]');
    if ((await cpuBalanced.count()) > 0) await tap(cpuBalanced);
    await tap(page.locator('[data-action="setup-submit"]'));
    await page.locator('[data-testid="route-pin"]').waitFor({ state: "visible", timeout: 30_000 });
    for (const ch of PIN) await tap(page.locator(`[data-pin-key="${ch}"]`));
    await tap(page.locator('[data-action="login-primary"]'));
    await page.locator('[data-testid="hud-settings-btn"]').waitFor({ state: "visible", timeout: 60_000 });
  });

  await check("AC-12b", "映像の描画", async () => {
    await waitUntil(async () => (await page.locator(".viewport-overlay").count()) === 0, "stream overlay to clear", 90_000);
    await waitUntil(() => canvasIsPainted(page), "a painted canvas", 30_000);
    await page.screenshot({ path: `${SCREENSHOT_DIR}/stream.png` });
  });

  await check("AC-12c", "タップ操作がリモートのブラウザに届く", async () => {
    await fetch(`${TOUCH_URL}/__e2e/reset`, { method: "POST" });
    await tap(page.locator('[data-testid="hud-settings-btn"]'));
    await page.locator('[data-testid="settings-modal"]').waitFor({ state: "visible", timeout: 15_000 });
    await tap(page.locator('[data-settings-tab="browser"]'));
    await page.locator('[data-testid="settings-direct-url-input"]').fill("http://touch.test/");
    // Right after setup the remote Chrome may not have attached CDP yet, and navigation is dropped by design.
    await waitUntil(
      async () => {
        await tap(page.locator('[data-action="settings-navigate-url"]'));
        await sleep(3_000);
        return (await touchEvents()).includes("load");
      },
      "the touch page to load",
      60_000,
    );
    if (await page.locator('[data-testid="settings-modal"]').isVisible()) {
      await tap(page.locator('[data-action="close-settings"]'));
    }
    await waitUntil(
      async () => !(await page.locator('[data-testid="settings-modal"]').isVisible()),
      "settings modal to close",
      10_000,
    );
    await sleep(1500);
    const box = await page.locator("#stream-canvas").boundingBox();
    assert.ok(box, "stream canvas must be visible");
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await waitUntil(
      async () => (await touchEvents()).some((k) => k === "touchstart" || k === "pointerdown"),
      "a touch to reach the remote page",
      20_000,
    );
    await page.screenshot({ path: `${SCREENSHOT_DIR}/after-tap.png` });
  });

  await check("AC-12d", "Tesroid への HTTP の /api・/ws アクセスが無い（すべて WebRTC 経由）", async () => {
    assert.deepEqual(httpToTesroid, []);
  });
} catch {
  exitCode = 1;
} finally {
  await browser.close();
}

console.log(results.join("\n"));
process.exit(exitCode);
