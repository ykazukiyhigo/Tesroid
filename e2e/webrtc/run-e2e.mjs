// Spec 12 AC-12 / AC-19 / AC-20: a browser uses Tesroid entirely over the WebRTC path.
// Start the stack first (docker compose -f docker-compose.e2e.yml up -d --build), then run:
//   E2E_PAIRING_TOKEN=... [E2E_CLIENT_BASE=https://<worker>] [E2E_SIGNAL_URL=wss://<worker>/ws] \
//   [E2E_RELAY=1] [E2E_RECOVERY=1] node run-e2e.mjs
// E2E_CLIENT_BASE defaults to the Tesroid HTTP server, which then needs E2E_SIGNAL_URL.
// With E2E_RECOVERY=1 the runner writes <E2E_HANDSHAKE_DIR>/drop-now, and the caller must cut the
// home container's network, restore it, and then create <E2E_HANDSHAKE_DIR>/restored.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const TESROID_URL = process.env.E2E_TESROID_URL ?? "http://127.0.0.1:18090";
const CLIENT_BASE = process.env.E2E_CLIENT_BASE ?? TESROID_URL;
const TOUCH_URL = process.env.E2E_TOUCH_URL ?? "http://127.0.0.1:18091";
// The address the remote Chrome uses for the touch page (a host-network run has no touch.test alias).
const TOUCH_PAGE = process.env.E2E_TOUCH_PAGE ?? "http://touch.test/";
const SIGNAL_URL = process.env.E2E_SIGNAL_URL ?? "";
const PAIRING_TOKEN = process.env.E2E_PAIRING_TOKEN;
const RELAY = process.env.E2E_RELAY === "1";
const RECOVERY = process.env.E2E_RECOVERY === "1";
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR ?? "./screenshots";
const HANDSHAKE_DIR = process.env.E2E_HANDSHAKE_DIR ?? SCREENSHOT_DIR;
const PIN = "1234";
assert.ok(PAIRING_TOKEN, "E2E_PAIRING_TOKEN is required");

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

// The HUD and modals re-render on state updates, which can detach a located element mid-action.
async function tap(locator) {
  for (let attempt = 1; ; attempt++) {
    try {
      await locator.waitFor({ state: "visible", timeout: 30_000 });
      await locator.scrollIntoViewIfNeeded({ timeout: 5_000 });
      await locator.tap({ timeout: 5_000 });
      return;
    } catch (error) {
      if (attempt >= 3) throw error;
      await sleep(500);
    }
  }
}

async function touchEvents() {
  const res = await fetch(`${TOUCH_URL}/__e2e/state`);
  return (await res.json()).events.map((e) => e.kind);
}

async function canvasSample(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector("#stream-canvas");
    if (!canvas || canvas.width === 0 || canvas.height === 0) return null;
    const copy = document.createElement("canvas");
    copy.width = 64;
    copy.height = 36;
    const ctx = copy.getContext("2d");
    ctx.drawImage(canvas, 0, 0, copy.width, copy.height);
    const { data } = ctx.getImageData(0, 0, copy.width, copy.height);
    const colors = new Set();
    let hash = 0;
    for (let i = 0; i < data.length; i += 4) {
      colors.add(`${data[i] >> 4},${data[i + 1] >> 4},${data[i + 2] >> 4}`);
      hash = (hash * 31 + data[i] + data[i + 1] * 7 + data[i + 2] * 13) >>> 0;
    }
    return { painted: colors.size > 8, hash };
  });
}

// Hashes the centre of the canvas at full resolution, where the touch page's counter ticks.
async function centreHash(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector("#stream-canvas");
    if (!canvas || canvas.width === 0 || canvas.height === 0) return null;
    const w = Math.floor(canvas.width / 3);
    const h = Math.floor(canvas.height / 3);
    const copy = document.createElement("canvas");
    copy.width = w;
    copy.height = h;
    const ctx = copy.getContext("2d");
    ctx.drawImage(canvas, w, h, w, h, 0, 0, w, h);
    const { data } = ctx.getImageData(0, 0, w, h);
    let hash = 0;
    for (let i = 0; i < data.length; i += 4) {
      hash = (hash * 31 + data[i] + data[i + 1] * 7 + data[i + 2] * 13) >>> 0;
    }
    return hash;
  });
}

async function framesAreMoving(page) {
  const first = await centreHash(page);
  await sleep(1_000);
  const second = await centreHash(page);
  return first !== null && second !== null && first !== second;
}

async function routeBadge(page) {
  const badge = page.locator('[data-testid="hud-route-badge"]');
  if ((await badge.count()) === 0) return "";
  return ((await badge.textContent()) ?? "").trim();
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
const directCalls = [];
let exitCode = 0;
try {
  const context = await browser.newContext({ viewport: { width: 773, height: 553 }, hasTouch: true });
  const page = await context.newPage();
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (url.pathname.startsWith("/api/")) directCalls.push(`${req.method()} ${url.origin}${url.pathname}`);
  });
  page.on("websocket", (ws) => {
    const url = new URL(ws.url());
    const isSignal = SIGNAL_URL ? ws.url() === SIGNAL_URL : url.host === new URL(CLIENT_BASE).host;
    if (!isSignal || url.host === new URL(TESROID_URL).host) directCalls.push(`WS ${ws.url()}`);
  });

  if (SIGNAL_URL) {
    const params = new URLSearchParams({ pair: PAIRING_TOKEN, signal: SIGNAL_URL });
    if (RELAY) params.set("relay", "1");
    await page.goto(`${CLIENT_BASE}/#${params.toString()}`, { waitUntil: "domcontentloaded" });
  } else {
    // Served by the signaling Worker: register this browser once (spec 11 §2.6), then use the cookie.
    await page.goto(`${CLIENT_BASE}/pair/#pair=${encodeURIComponent(PAIRING_TOKEN)}`);
    await tap(page.locator('[data-testid="register-button"]'));
    await page.waitForURL((url) => url.pathname === "/", { timeout: 20_000 });
    if (RELAY) await page.goto(`${CLIENT_BASE}/#relay=1`, { waitUntil: "domcontentloaded" });
  }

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
    await waitUntil(
      async () => (await page.locator(".viewport-overlay").count()) === 0,
      "stream overlay to clear",
      90_000,
    );
    await waitUntil(async () => (await canvasSample(page))?.painted, "a painted canvas", 30_000);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, "stream.png") });
  });

  await check(RELAY ? "AC-20" : "AC-21", `経路の表示が ${RELAY ? "TURN" : "P2P"} になる`, async () => {
    const expected = RELAY ? "TURN" : "P2P";
    await waitUntil(async () => (await routeBadge(page)) === expected, `route badge ${expected}`, 20_000);
  });

  await check("AC-12c", "タップ操作がリモートのブラウザに届く", async () => {
    await fetch(`${TOUCH_URL}/__e2e/reset`, { method: "POST" });
    await tap(page.locator('[data-testid="hud-settings-btn"]'));
    await page.locator('[data-testid="settings-modal"]').waitFor({ state: "visible", timeout: 15_000 });
    await tap(page.locator('[data-settings-tab="browser"]'));
    await page.locator('[data-testid="settings-direct-url-input"]').fill(TOUCH_PAGE);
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
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, "after-tap.png") });
  });

  if (RECOVERY) {
    await check("AC-19", "自宅側の回線断（15 秒）から復帰して映像が動く", async () => {
      await waitUntil(() => framesAreMoving(page), "live frames before the drop", 20_000);
      fs.writeFileSync(path.join(HANDSHAKE_DIR, "drop-now"), String(Date.now()));
      await waitUntil(
        () => fs.existsSync(path.join(HANDSHAKE_DIR, "restored")),
        "the caller to restore the network",
        120_000,
      );
      const restoredAt = Date.now();
      await waitUntil(() => framesAreMoving(page), "live frames after the restore", 120_000);
      results.push(`INFO AC-19 frames moving again ${Date.now() - restoredAt} ms after restore`);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "after-recovery.png") });
    });
  }

  await check("AC-12d", "/api や Tesroid への WebSocket を直接呼んでいない（すべて WebRTC 経由）", async () => {
    assert.deepEqual(directCalls, []);
  });

  if (!SIGNAL_URL) {
    // A new tab has no tab session, so only the remembered-device path can skip the PIN screen.
    await check("AC-26", "記憶済みの車は新しいタブでも PIN なしで映像が出る", async () => {
      await page.close();
      const again = await context.newPage();
      await again.goto(`${CLIENT_BASE}/${RELAY ? "#relay=1" : ""}`, { waitUntil: "domcontentloaded" });
      await again
        .locator('[data-testid="hud-settings-btn"]')
        .waitFor({ state: "visible", timeout: 60_000 });
      assert.equal(await again.locator('[data-testid="route-pin"]').count(), 0);
      await waitUntil(async () => (await canvasSample(again))?.painted, "a painted canvas", 60_000);
      await again.screenshot({ path: path.join(SCREENSHOT_DIR, "remembered.png") });
    });
  }
} catch {
  exitCode = 1;
} finally {
  await browser.close();
}

console.log(results.join("\n"));
process.exit(exitCode);
