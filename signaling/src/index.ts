import { env } from "cloudflare:workers";
import { parseCredentialProtocols, SIGNAL_SUBPROTOCOL } from "../../shared/src/signaling/index.ts";
import { verifyCredential } from "./auth.ts";
import {
  adminCookie,
  deviceCookie,
  isTrustToken,
  signedAdminId,
  signedDeviceId,
  trustCookie,
  trustFromCookie,
} from "./device.ts";
import { normalizeDeviceName } from "./device-registry.ts";
import { DEVICE_HEADER, ROLE_HEADER, TRUST_HEADER } from "./room.ts";

export { SignalingRoom } from "./room.ts";

const ROOM_NAME = "home";
const NO_STORE = { "cache-control": "no-store" };
const encoder = new TextEncoder();
const DEVICE_ID = /^[0-9a-f-]{36}$/;
const PAIRING_ID = /^[0-9a-f]{32}$/;

function room(ctx: ExecutionContext) {
  return ctx.exports.SignalingRoom.getByName(ROOM_NAME);
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

const unauthorized = () => new Response("Unauthorized", { status: 401 });
const notFound = () => json({ ok: false }, 404);

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const body = (await request.json().catch(() => null)) as unknown;
  return typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}

async function rateLimited(request: Request): Promise<boolean> {
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  return !(await env.LIMITER.limit({ key: ip })).success;
}

function hasBearerPairingToken(request: Request): boolean {
  const given = /^Bearer\s+(\S+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  const expected = env.PAIRING_TOKEN;
  if (!given || !expected) return false;
  const a = encoder.encode(given);
  const b = encoder.encode(expected);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

// Spec: docs/specs/11-webrtc-signaling.md#2.6 (signature first, so only signed cookies reach the room)
async function registeredDevice(request: Request, ctx: ExecutionContext): Promise<string | null> {
  const deviceId = await signedDeviceId(request.headers.get("Cookie"), env.PAIRING_TOKEN);
  if (deviceId === null) return null;
  return (await room(ctx).isDevice(deviceId)) ? deviceId : null;
}

// Spec: docs/specs/11-webrtc-signaling.md#2.7
async function registeredAdmin(request: Request, ctx: ExecutionContext): Promise<string | null> {
  const adminId = await signedAdminId(request.headers.get("Cookie"), env.PAIRING_TOKEN);
  if (adminId === null) return null;
  return (await room(ctx).isAdmin(adminId)) ? adminId : null;
}

async function handleSignal(request: Request, ctx: ExecutionContext): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("Upgrade Required", { status: 426 });
  }
  if (await rateLimited(request)) return new Response("Too Many Requests", { status: 429 });

  const protocolHeader = request.headers.get("Sec-WebSocket-Protocol");
  const forwarded = new Request(request);
  forwarded.headers.set("Sec-WebSocket-Protocol", SIGNAL_SUBPROTOCOL);
  forwarded.headers.delete(DEVICE_HEADER);
  forwarded.headers.delete(TRUST_HEADER);

  if (protocolHeader?.trim() === SIGNAL_SUBPROTOCOL) {
    const cookies = request.headers.get("Cookie");
    const deviceId = await signedDeviceId(cookies, env.PAIRING_TOKEN);
    if (deviceId === null) return unauthorized();
    forwarded.headers.set(ROLE_HEADER, "car");
    forwarded.headers.set(DEVICE_HEADER, deviceId);
    const trust = trustFromCookie(cookies);
    if (trust !== null) forwarded.headers.set(TRUST_HEADER, trust);
    return room(ctx).fetch(forwarded);
  }

  const credential = parseCredentialProtocols(protocolHeader);
  const role =
    credential &&
    (await verifyCredential(
      credential,
      { pairingToken: env.PAIRING_TOKEN, homeSecret: env.HOME_SECRET },
      Math.floor(Date.now() / 1000),
    ));
  if (!role) return unauthorized();
  forwarded.headers.set(ROLE_HEADER, role);
  return room(ctx).fetch(forwarded);
}

async function handleApp(request: Request, ctx: ExecutionContext): Promise<Response> {
  const deviceId = await registeredDevice(request, ctx);
  if (deviceId === null || !env.PAIRING_TOKEN) {
    return new Response(null, { status: 302, headers: { ...NO_STORE, Location: "/pair/" } });
  }
  const asset = await env.ASSETS.fetch(request);
  const response = new Response(asset.body, asset);
  response.headers.set("cache-control", "no-store");
  response.headers.append("Set-Cookie", await deviceCookie(env.PAIRING_TOKEN, deviceId));
  return response;
}

function pairingHint(request: Request): string {
  return /\bTesla\//.test(request.headers.get("User-Agent") ?? "") ? "Tesla" : "ブラウザ";
}

// Spec: docs/specs/11-webrtc-signaling.md#2.7
async function handleAdmin(
  request: Request,
  ctx: ExecutionContext,
  path: string,
  token: string,
): Promise<Response> {
  if (path === "/pair/api/admin/invite") {
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
    if (await rateLimited(request)) return new Response("Too Many Requests", { status: 429 });
    if (!hasBearerPairingToken(request)) return unauthorized();
    const invite = await room(ctx).createAdminInvite();
    return invite ? json(invite, 201) : json({ error: "too many pending invites" }, 429);
  }
  if (path === "/pair/api/admin/enroll") {
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
    if (await rateLimited(request)) return new Response("Too Many Requests", { status: 429 });
    const { invite } = await readJson(request);
    if (typeof invite !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(invite)) return notFound();
    const adminId = await room(ctx).redeemAdminInvite(invite);
    if (adminId === null) return notFound();
    return json({ ok: true }, 201, { "Set-Cookie": await adminCookie(token, adminId) });
  }

  if (path === "/pair/api/admin/state" && request.method === "GET") {
    const adminId = await registeredAdmin(request, ctx);
    if (adminId === null) return unauthorized();
    return json(await room(ctx).adminState(adminId), 200, {
      "Set-Cookie": await adminCookie(token, adminId),
    });
  }
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  if (await rateLimited(request)) return new Response("Too Many Requests", { status: 429 });
  if ((await registeredAdmin(request, ctx)) === null) return unauthorized();
  const body = await readJson(request);
  const id = typeof body.id === "string" ? body.id : "";

  if (path === "/pair/api/admin/approve") {
    const name = normalizeDeviceName(body.name ?? "");
    if (!PAIRING_ID.test(id) || name === null || typeof (body.pinless ?? true) !== "boolean") {
      return json({ error: "invalid request" }, 400);
    }
    const pinless = (body.pinless ?? true) as boolean;
    const ok = await room(ctx).approvePairingById(id, { kind: "car", name, pinless });
    return ok ? json({ ok: true }) : notFound();
  }
  if (path === "/pair/api/admin/update") {
    const name = body.name === undefined ? undefined : normalizeDeviceName(body.name);
    const pinless = body.pinless;
    if (
      !DEVICE_ID.test(id) ||
      name === null ||
      (pinless !== undefined && typeof pinless !== "boolean")
    ) {
      return json({ error: "invalid request" }, 400);
    }
    const change: { name?: string; pinless?: boolean } = {};
    if (name !== undefined) change.name = name;
    if (pinless !== undefined) change.pinless = pinless;
    return (await room(ctx).updateCar(id, change)) ? json({ ok: true }) : notFound();
  }
  if (path === "/pair/api/admin/revoke") {
    if (!DEVICE_ID.test(id)) return json({ error: "invalid request" }, 400);
    return (await room(ctx).revokeDevice(id)) ? json({ ok: true }) : notFound();
  }
  return new Response("Not Found", { status: 404 });
}

// Spec: docs/specs/11-webrtc-signaling.md#2.6
async function handlePairing(
  request: Request,
  ctx: ExecutionContext,
  path: string,
): Promise<Response> {
  const token = env.PAIRING_TOKEN;
  if (!token) return unauthorized();
  if (path.startsWith("/pair/api/admin/")) return handleAdmin(request, ctx, path, token);

  if (path === "/pair/api/status" && request.method === "GET") {
    const id = new URL(request.url).searchParams.get("id") ?? "";
    if (!PAIRING_ID.test(id)) return json({ state: "unknown" });
    const status = await room(ctx).pairingStatus(id);
    if (status.state !== "approved") return json({ state: status.state });
    return json({ state: "approved" }, 200, {
      "Set-Cookie": await deviceCookie(token, status.deviceId),
    });
  }
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  if (await rateLimited(request)) return new Response("Too Many Requests", { status: 429 });

  if (path === "/pair/api/start") {
    const started = await room(ctx).startPairing(pairingHint(request));
    return started ? json(started, 201) : json({ error: "too many pending pairings" }, 429);
  }
  // Spec: docs/specs/11-webrtc-signaling.md#2.8
  if (path === "/pair/api/trust") {
    if ((await registeredDevice(request, ctx)) === null) return unauthorized();
    const { token: trust } = await readJson(request);
    if (!isTrustToken(trust)) return json({ error: "invalid token" }, 400);
    return new Response(null, {
      status: 204,
      headers: { ...NO_STORE, "Set-Cookie": trustCookie(trust) },
    });
  }
  if (!hasBearerPairingToken(request)) return unauthorized();
  if (path === "/pair/api/approve") {
    const { code } = await readJson(request);
    if (typeof code !== "string" || !/^\d{6}$/.test(code)) {
      return json({ error: "code must be 6 digits" }, 400);
    }
    return (await room(ctx).approvePairing(code)) ? json({ ok: true }) : notFound();
  }
  if (path === "/pair/api/register") {
    const deviceId = await room(ctx).addDevice();
    return json({ ok: true }, 201, { "Set-Cookie": await deviceCookie(token, deviceId) });
  }
  return new Response("Not Found", { status: 404 });
}

export default {
  async fetch(request, _env, ctx): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/ws") return handleSignal(request, ctx);
    if (path === "/" || path === "/index.html") return handleApp(request, ctx);
    if (path.startsWith("/pair/api/")) return handlePairing(request, ctx, path);
    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
