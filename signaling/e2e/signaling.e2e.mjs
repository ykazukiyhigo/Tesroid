// Acceptance checks that need the real asset routing and two browsers (spec 11 AC-01, AC-18, AC-19, AC-25, AC-27, AC-28, AC-36).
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

async function registeredCookie() {
  const registered = await fetch(`${base}/pair/api/register`, {
    method: "POST",
    headers: { Authorization: `Bearer ${pairingToken}` },
  });
  assert.equal(registered.status, 201);
  const cookie = (registered.headers.get("set-cookie") ?? "").split(";")[0];
  assert.match(cookie, /^tesroid_device=/);
  return cookie;
}

await check("仕様 11 AC-19 クライアントの配信", async () => {
  const res = await fetch(`${base}/`, {
    headers: { Cookie: await registeredCookie() },
    redirect: "manual",
  });
  const body = await res.text();
  assert.equal(res.status, 200);
  assert.ok(
    body.includes('id="app"') && body.includes('name="tesroid-remote"'),
    "root must serve the marked client",
  );
  for (const secret of [pairingToken, homeSecret])
    assert.ok(!body.includes(secret), "page leaks a secret");
});

await check("仕様 11 AC-27 トークンによる自己登録と AC-25 Cookie の期限延長", async () => {
  const cookie = await registeredCookie();
  const app = await fetch(`${base}/`, { headers: { Cookie: cookie }, redirect: "manual" });
  assert.equal(app.status, 200);
  assert.ok(
    (await app.text()).includes('name="tesroid-remote"'),
    "worker-served client carries the marker",
  );
  assert.match(app.headers.get("set-cookie") ?? "", /^tesroid_device=.*Max-Age=34560000/);
});

await check("仕様 11 AC-28 確認コードでの端末登録の通し", async () => {
  const browser = await chromium.launch();
  try {
    const car = await (await browser.newContext()).newPage();
    await car.goto(`${base}/`);
    await car.waitForURL(/\/pair\/$/, { timeout: 15000 });
    const codeEl = car.locator('[data-testid="pair-code"]');
    await car.waitForFunction(
      () => /^\d{6}$/.test(document.querySelector('[data-testid="pair-code"]')?.textContent ?? ""),
      null,
      { timeout: 15000 },
    );
    const code = (await codeEl.textContent()).trim();
    const phone = await (await browser.newContext()).newPage();
    await phone.goto(`${base}/pair/#pair=${encodeURIComponent(pairingToken)}`);
    await phone.fill('[data-testid="approve-code"]', code);
    await phone.click('[data-testid="approve-button"]');
    await phone.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="approve-status"]')
          ?.textContent?.includes("承認しました"),
      null,
      { timeout: 10000 },
    );
    await car.waitForURL((url) => url.pathname === "/", { timeout: 20000 });
    await car.waitForSelector("#app", { timeout: 15000 });
    assert.ok(
      await car.locator('meta[name="tesroid-remote"]').count(),
      "car must land on the Tesroid client",
    );
  } finally {
    await browser.close();
  }
});

await check("仕様 11 AC-36 管理用スマホでの端末登録の通し", async () => {
  const invited = await fetch(`${base}/pair/api/admin/invite`, {
    method: "POST",
    headers: { Authorization: `Bearer ${pairingToken}` },
  });
  assert.equal(invited.status, 201);
  const { invite } = await invited.json();
  const browser = await chromium.launch();
  try {
    const phone = await (await browser.newContext()).newPage();
    await phone.goto(`${base}/pair/admin/#invite=${invite}`);
    await phone.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="admin-notice"]')
          ?.textContent?.includes("登録しました"),
      null,
      { timeout: 15000 },
    );
    assert.equal(new URL(phone.url()).hash, "", "the invite must not stay in the address bar");

    const car = await (await browser.newContext()).newPage();
    await car.goto(`${base}/`);
    await car.waitForURL(/\/pair\/$/, { timeout: 15000 });
    await car.waitForFunction(
      () => /^\d{6}$/.test(document.querySelector('[data-testid="pair-code"]')?.textContent ?? ""),
      null,
      { timeout: 15000 },
    );
    const code = (await car.locator('[data-testid="pair-code"]').textContent()).trim();
    const approve = phone.locator(`[data-testid="admin-approve"][data-code="${code}"]`);
    await approve.waitFor({ timeout: 15000 });
    await approve.click();
    await car.waitForURL((url) => url.pathname === "/", { timeout: 20000 });
    await car.locator("#app").waitFor({ state: "attached", timeout: 15000 });
    await phone.waitForFunction(
      () => document.querySelectorAll('[data-testid="admin-device"][data-kind="car"]').length > 0,
      null,
      { timeout: 10000 },
    );
  } finally {
    await browser.close();
  }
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
