// Acceptance checks that need the real asset routing and two browsers (spec 11 AC-01, AC-18, AC-19).
// Run against `cf dev` or a deployed Worker:
//   SIGNAL_BASE_URL=http://127.0.0.1:8797 E2E_PAIRING_TOKEN=... E2E_HOME_SECRET=... node e2e/signaling.e2e.mjs
import assert from "node:assert/strict";
import { chromium } from "playwright";

const base = process.env.SIGNAL_BASE_URL ?? "http://127.0.0.1:8797";
const pairingToken = process.env.E2E_PAIRING_TOKEN;
const homeSecret = process.env.E2E_HOME_SECRET;
assert.ok(pairingToken && homeSecret, "E2E_PAIRING_TOKEN and E2E_HOME_SECRET are required");

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(`PASS ${name}`);
  } catch (e) {
    results.push(`FAIL ${name}: ${e.message}`);
  }
}

await check("仕様 11 AC-01 静的ページの配信", async () => {
  const res = await fetch(`${base}/signal-check/`);
  const body = await res.text();
  assert.equal(res.status, 200);
  assert.ok(body.includes("シグナリング開通確認"));
  for (const secret of [pairingToken, homeSecret])
    assert.ok(!body.includes(secret), "page leaks a secret");
});

await check("仕様 11 AC-19 クライアントの配信", async () => {
  const res = await fetch(`${base}/`);
  const body = await res.text();
  assert.equal(res.status, 200);
  assert.ok(body.includes('id="app"'), "root must serve the Tesroid client");
  for (const secret of [pairingToken, homeSecret])
    assert.ok(!body.includes(secret), "page leaks a secret");
});

await check("仕様 11 AC-18 2 ブラウザ間の DataChannel 開通", async () => {
  const browser = await chromium.launch();
  try {
    const open = async (role, secret) => {
      const page = await (await browser.newContext()).newPage();
      await page.goto(`${base}/signal-check/`);
      await page.click(`#role-${role}`);
      await page.fill("#secret", secret);
      await page.click("#connect");
      return page;
    };
    const home = await open("home", homeSecret);
    const car = await open("car", pairingToken);
    for (const page of [home, car]) {
      await page.waitForFunction(
        () => document.querySelector("#dc-state")?.textContent === "open",
        null,
        { timeout: 20000 },
      );
    }
    assert.equal(await car.textContent("#received"), "hello from home");
    assert.equal(await home.textContent("#received"), "hello from car");
  } finally {
    await browser.close();
  }
});

console.log(results.join("\n"));
process.exit(results.every((r) => r.startsWith("PASS")) ? 0 : 1);
