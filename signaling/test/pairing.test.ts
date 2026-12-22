import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { SIGNAL_SUBPROTOCOL } from "../../shared/src/signaling/index.ts";
import { CAR_TOKEN, freshIp, Peer, sleep } from "./peer.ts";

const BASE = "https://signal.test";
const open: Peer[] = [];

afterEach(async () => {
  for (const peer of open.splice(0)) peer.close();
  await sleep(50);
});

function call(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("CF-Connecting-IP", freshIp());
  return exports.default.fetch(`${BASE}${path}`, { ...init, headers });
}

function cookieOf(res: Response): string {
  const setCookie = res.headers.get("Set-Cookie") ?? "";
  return setCookie.split(";")[0] ?? "";
}

async function startPairing(): Promise<{ id: string; code: string }> {
  const res = await call("/pair/api/start", { method: "POST" });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; code: string };
}

function approve(code: string, token = CAR_TOKEN): Promise<Response> {
  return call("/pair/api/approve", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ code }),
  });
}

async function status(id: string): Promise<Response> {
  return call(`/pair/api/status?id=${id}`);
}

async function registeredCookie(): Promise<string> {
  const res = await call("/pair/api/register", {
    method: "POST",
    headers: { Authorization: `Bearer ${CAR_TOKEN}` },
  });
  expect(res.status).toBe(201);
  return cookieOf(res);
}

describe("仕様 11 AC-20 未登録端末の転送", () => {
  it("登録 Cookie のない GET / は /pair/ へ 302", async () => {
    const res = await call("/", { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/pair/");
  });
});

describe("仕様 11 AC-21 確認コードの発行", () => {
  it("6 桁の数字のコードと要求 ID が返り、status は pending", async () => {
    const { id, code } = await startPairing();
    expect(code).toMatch(/^\d{6}$/);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(await (await status(id)).json()).toEqual({ state: "pending" });
  });
});

describe("仕様 11 AC-22 承認にはトークンが必要", () => {
  it("トークンなし・誤りは 401 で、status は pending のまま", async () => {
    const { id, code } = await startPairing();
    const noToken = await call("/pair/api/approve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    expect(noToken.status).toBe(401);
    expect((await approve(code, "wrong-token")).status).toBe(401);
    expect(await (await status(id)).json()).toEqual({ state: "pending" });
  });
});

describe("仕様 11 AC-23 承認後の Cookie 発行は 1 回だけ", () => {
  it("1 回目は approved と HttpOnly・Secure・SameSite=Strict の Cookie、2 回目は unknown", async () => {
    const { id, code } = await startPairing();
    expect((await approve(code)).status).toBe(200);
    const first = await status(id);
    expect(await first.json()).toEqual({ state: "approved" });
    const setCookie = first.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toMatch(/^tesroid_device=[0-9a-f-]{36}\.[A-Za-z0-9_-]+;/);
    for (const attr of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"])
      expect(setCookie).toContain(attr);
    expect(await (await status(id)).json()).toEqual({ state: "unknown" });
  });
});

describe("仕様 11 AC-24 確認コードの期限切れ", () => {
  it("期限を過ぎたコードは承認できず、status は expired", async () => {
    const { id, code } = await startPairing();
    await sleep(1_700);
    expect((await approve(code)).status).toBe(404);
    expect(await (await status(id)).json()).toEqual({ state: "expired" });
  });
});

describe("仕様 11 AC-25 登録済み端末の利用", () => {
  it("Cookie だけで /ws に車載ピアとして入れる", async () => {
    const cookie = await registeredCookie();
    const res = await call("/ws", {
      headers: {
        Upgrade: "websocket",
        "Sec-WebSocket-Protocol": SIGNAL_SUBPROTOCOL,
        Cookie: cookie,
      },
    });
    expect(res.status).toBe(101);
    res.webSocket?.accept();
    const peer = new Peer(res.webSocket as WebSocket, res.headers.get("Sec-WebSocket-Protocol"));
    open.push(peer);
    expect(await peer.next("welcome")).toMatchObject({ type: "welcome", role: "car" });
  });
});

describe("仕様 11 AC-26 不正な Cookie の拒否", () => {
  it("署名が誤った Cookie では / は転送され、/ws は 401", async () => {
    const cookie = await registeredCookie();
    const tampered = cookie.replace(
      /\.[A-Za-z0-9_-]+$/,
      ".AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    );
    expect((await call("/", { redirect: "manual", headers: { Cookie: tampered } })).status).toBe(
      302,
    );
    const ws = await call("/ws", {
      headers: {
        Upgrade: "websocket",
        "Sec-WebSocket-Protocol": SIGNAL_SUBPROTOCOL,
        Cookie: tampered,
      },
    });
    expect(ws.status).toBe(401);
  });

  it("一覧にない端末 ID の正しく署名された Cookie でも /ws は 401", async () => {
    const res = await call("/ws", {
      headers: {
        Upgrade: "websocket",
        "Sec-WebSocket-Protocol": SIGNAL_SUBPROTOCOL,
        Cookie: await unregisteredButSignedCookie(),
      },
    });
    expect(res.status).toBe(401);
  });
});

async function unregisteredButSignedCookie(): Promise<string> {
  const { deviceCookie } = await import("../src/device.ts");
  return (await deviceCookie(CAR_TOKEN, crypto.randomUUID())).split(";")[0] ?? "";
}
