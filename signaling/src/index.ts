import { env } from "cloudflare:workers";
import { parseCredentialProtocols, SIGNAL_SUBPROTOCOL } from "../../shared/src/signaling/index.ts";
import { verifyCredential } from "./auth.ts";
import { deviceCookie, signedDeviceId } from "./device.ts";
import { DEVICE_HEADER, ROLE_HEADER } from "./room.ts";

export { SignalingRoom } from "./room.ts";

const ROOM_NAME = "home";
const NO_STORE = { "cache-control": "no-store" };
const encoder = new TextEncoder();

function room(ctx: ExecutionContext) {
  return ctx.exports.SignalingRoom.getByName(ROOM_NAME);
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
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

async function handleSignal(request: Request, ctx: ExecutionContext): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("Upgrade Required", { status: 426 });
  }
  if (await rateLimited(request)) return new Response("Too Many Requests", { status: 429 });

  const protocolHeader = request.headers.get("Sec-WebSocket-Protocol");
  const forwarded = new Request(request);
  forwarded.headers.set("Sec-WebSocket-Protocol", SIGNAL_SUBPROTOCOL);
  forwarded.headers.delete(DEVICE_HEADER);

  if (protocolHeader?.trim() === SIGNAL_SUBPROTOCOL) {
    const deviceId = await signedDeviceId(request.headers.get("Cookie"), env.PAIRING_TOKEN);
    if (deviceId === null) return new Response("Unauthorized", { status: 401 });
    forwarded.headers.set(ROLE_HEADER, "car");
    forwarded.headers.set(DEVICE_HEADER, deviceId);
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
  if (!role) return new Response("Unauthorized", { status: 401 });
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

// Spec: docs/specs/11-webrtc-signaling.md#2.6
async function handlePairing(
  request: Request,
  ctx: ExecutionContext,
  path: string,
): Promise<Response> {
  if (path === "/pair/api/status" && request.method === "GET") {
    const id = new URL(request.url).searchParams.get("id") ?? "";
    if (!/^[0-9a-f]{32}$/.test(id)) return json({ state: "unknown" });
    const status = await room(ctx).pairingStatus(id);
    if (status.state !== "approved" || !env.PAIRING_TOKEN) return json({ state: status.state });
    return json({ state: "approved" }, 200, {
      "Set-Cookie": await deviceCookie(env.PAIRING_TOKEN, status.deviceId),
    });
  }
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  if (await rateLimited(request)) return new Response("Too Many Requests", { status: 429 });

  if (path === "/pair/api/start") {
    const started = await room(ctx).startPairing();
    return started ? json(started, 201) : json({ error: "too many pending pairings" }, 429);
  }
  if (!hasBearerPairingToken(request) || !env.PAIRING_TOKEN) {
    return new Response("Unauthorized", { status: 401 });
  }
  if (path === "/pair/api/approve") {
    const body = (await request.json().catch(() => null)) as { code?: unknown } | null;
    const code = typeof body?.code === "string" ? body.code : "";
    if (!/^\d{6}$/.test(code)) return json({ error: "code must be 6 digits" }, 400);
    return (await room(ctx).approvePairing(code)) ? json({ ok: true }) : json({ ok: false }, 404);
  }
  if (path === "/pair/api/register") {
    const deviceId = await room(ctx).addDevice();
    return json({ ok: true }, 201, {
      "Set-Cookie": await deviceCookie(env.PAIRING_TOKEN, deviceId),
    });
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
