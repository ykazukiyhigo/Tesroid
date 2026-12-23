import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { SIGNAL_SUBPROTOCOL, type SignalServerMessage } from "../../shared/src/signaling/index.ts";
import { CAR_TOKEN, connect, freshIp, homeCredential, Peer, sleep } from "./peer.ts";

const BASE = "https://signal.test";
const TESLA_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/148.0 Tesla/2026.28.3.2";
const TRUST = "ab".repeat(32);
const open: Peer[] = [];

afterEach(async () => {
  for (const peer of open.splice(0)) peer.close();
  await sleep(100);
});

function call(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("CF-Connecting-IP", freshIp());
  return exports.default.fetch(`${BASE}${path}`, { ...init, headers });
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return call(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function cookieOf(res: Response): string {
  return (res.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
}

function invite(token = CAR_TOKEN): Promise<Response> {
  return call("/pair/api/admin/invite", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
}

async function adminCookie(): Promise<string> {
  const { invite: code } = (await (await invite()).json()) as { invite: string };
  const res = await post("/pair/api/admin/enroll", { invite: code });
  expect(res.status).toBe(201);
  return cookieOf(res);
}

type AdminState = {
  pending: { id: string; code: string; hint: string }[];
  devices: { id: string; kind: string; name: string; pinless: boolean; current: boolean }[];
};

async function adminState(cookie: string): Promise<AdminState> {
  const res = await call("/pair/api/admin/state", { headers: { Cookie: cookie } });
  expect(res.status).toBe(200);
  return (await res.json()) as AdminState;
}

async function registeredCar(): Promise<{ cookie: string; id: string }> {
  const res = await call("/pair/api/register", {
    method: "POST",
    headers: { Authorization: `Bearer ${CAR_TOKEN}` },
  });
  const cookie = cookieOf(res);
  return { cookie, id: cookie.slice("tesroid_device=".length, "tesroid_device=".length + 36) };
}

async function seatCar(cookie: string): Promise<Peer> {
  const res = await call("/ws", {
    headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": SIGNAL_SUBPROTOCOL, Cookie: cookie },
  });
  expect(res.status).toBe(101);
  res.webSocket?.accept();
  const peer = new Peer(res.webSocket as WebSocket, res.headers.get("Sec-WebSocket-Protocol"));
  open.push(peer);
  await peer.next("welcome");
  return peer;
}

async function seatHome(): Promise<Peer> {
  const peer = await connect(await homeCredential());
  open.push(peer);
  await peer.next("welcome");
  return peer;
}

describe("仕様 11 AC-29 管理用スマホの招待にはトークンが必要", () => {
  it("トークンなし・誤りは 401、正しいトークンなら 201 で招待コード", async () => {
    expect((await call("/pair/api/admin/invite", { method: "POST" })).status).toBe(401);
    expect((await invite("wrong-token")).status).toBe(401);
    const ok = await invite();
    expect(ok.status).toBe(201);
    expect(((await ok.json()) as { invite: string }).invite).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe("仕様 11 AC-30 招待による管理用スマホの登録は 1 回だけ", () => {
  it("1 回目は Path=/pair/ の管理 Cookie、2 回目は 404", async () => {
    const { invite: code } = (await (await invite()).json()) as { invite: string };
    const first = await post("/pair/api/admin/enroll", { invite: code });
    expect(first.status).toBe(201);
    const setCookie = first.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toMatch(/^tesroid_admin=[0-9a-f-]{36}\.[A-Za-z0-9_-]+;/);
    for (const attr of ["Path=/pair/", "HttpOnly", "Secure", "SameSite=Strict"])
      expect(setCookie).toContain(attr);
    expect((await post("/pair/api/admin/enroll", { invite: code })).status).toBe(404);
  });
});

describe("仕様 11 AC-31 管理 API には管理 Cookie が必要", () => {
  it("Cookie なし・登録 Cookie だけは 401、管理 Cookie なら 200", async () => {
    expect((await call("/pair/api/admin/state")).status).toBe(401);
    const car = await registeredCar();
    const asCar = await call("/pair/api/admin/state", { headers: { Cookie: car.cookie } });
    expect(asCar.status).toBe(401);
    const admin = await adminCookie();
    expect((await call("/pair/api/admin/state", { headers: { Cookie: admin } })).status).toBe(200);
    // The admin cookie does not open the client either.
    expect((await call("/", { redirect: "manual", headers: { Cookie: admin } })).status).toBe(302);
  });
});

describe("仕様 11 AC-32 管理画面での登録待ちの承認", () => {
  it("登録待ちがコードとヒントつきで並び、名前と pinless を付けて承認できる", async () => {
    const admin = await adminCookie();
    const started = await call("/pair/api/start", {
      method: "POST",
      headers: { "User-Agent": TESLA_UA },
    });
    const { id, code } = (await started.json()) as { id: string; code: string };
    const listed = (await adminState(admin)).pending.find((p) => p.id === id);
    expect(listed).toMatchObject({ code, hint: "Tesla" });

    const approve = await post(
      "/pair/api/admin/approve",
      { id, name: "Model Y", pinless: false },
      { Cookie: admin },
    );
    expect(approve.status).toBe(200);
    const status = await call(`/pair/api/status?id=${id}`);
    expect(await status.json()).toEqual({ state: "approved" });
    const carId = cookieOf(status).slice("tesroid_device=".length).split(".")[0];
    const state = await adminState(admin);
    expect(state.devices.find((d) => d.id === carId)).toMatchObject({
      kind: "car",
      name: "Model Y",
      pinless: false,
      current: false,
    });
    expect(state.devices.filter((d) => d.current)).toHaveLength(1);
  });
});

describe("仕様 11 AC-33 端末の解除", () => {
  it("着席中の車載ピアが 4401 で閉じられ、自宅ピアに device-revoked が届く", async () => {
    const admin = await adminCookie();
    const car = await registeredCar();
    const home = await seatHome();
    const carPeer = await seatCar(car.cookie);
    const revoke = await post("/pair/api/admin/revoke", { id: car.id }, { Cookie: admin });
    expect(revoke.status).toBe(200);
    expect(await carPeer.closed()).toBe(4401);
    expect(await home.next("device-revoked")).toEqual({ type: "device-revoked", id: car.id });
    const app = await call("/", { redirect: "manual", headers: { Cookie: car.cookie } });
    expect(app.status).toBe(302);
    expect((await post("/pair/api/admin/revoke", { id: car.id }, { Cookie: admin })).status).toBe(
      404,
    );
  });
});

describe("仕様 11 AC-34 端末情報の自宅への通知", () => {
  it("着席時と pinless の変更時に car-device が届く（自宅があとから着席しても届く）", async () => {
    const admin = await adminCookie();
    const car = await registeredCar();
    const cookie = `${car.cookie}; tesroid_trust=${TRUST}`;

    const home = await seatHome();
    const carPeer = await seatCar(cookie);
    expect(await home.next("car-device")).toEqual({
      type: "car-device",
      device: { id: car.id, pinless: true, trust: TRUST },
    });
    await post("/pair/api/admin/update", { id: car.id, pinless: false }, { Cookie: admin });
    const changed = (await home.next("car-device")) as Extract<
      SignalServerMessage,
      { type: "car-device" }
    >;
    expect(changed.device).toMatchObject({ id: car.id, pinless: false });

    home.close();
    await sleep(100);
    const lateHome = await connect(await homeCredential());
    open.push(lateHome);
    expect(await lateHome.next("car-device")).toMatchObject({
      device: { id: car.id, pinless: false, trust: TRUST },
    });
    carPeer.close();
  });

  it("トークンで着席した車載ピアの device は null", async () => {
    const home = await seatHome();
    const { carCredential } = await import("./peer.ts");
    const carPeer = await connect(carCredential());
    open.push(carPeer);
    expect(await home.next("car-device")).toEqual({ type: "car-device", device: null });
  });
});

describe("仕様 11 AC-35 記憶トークン Cookie の発行", () => {
  it("登録 Cookie があれば Path=/ws の Cookie を 204、なければ 401", async () => {
    const car = await registeredCar();
    const ok = await post("/pair/api/trust", { token: TRUST }, { Cookie: car.cookie });
    expect(ok.status).toBe(204);
    const setCookie = ok.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toMatch(new RegExp(`^tesroid_trust=${TRUST};`));
    for (const attr of ["Path=/ws", "HttpOnly", "Secure", "SameSite=Strict"])
      expect(setCookie).toContain(attr);
    expect((await post("/pair/api/trust", { token: TRUST })).status).toBe(401);
    const bad = await post("/pair/api/trust", { token: "xyz" }, { Cookie: car.cookie });
    expect(bad.status).toBe(400);
  });
});
