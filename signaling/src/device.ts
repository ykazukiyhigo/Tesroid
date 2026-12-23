export const DEVICE_COOKIE = "tesroid_device";
export const ADMIN_COOKIE = "tesroid_admin";
export const TRUST_COOKIE = "tesroid_trust";
export const DEVICE_COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;

const encoder = new TextEncoder();
const TRUST_TOKEN = /^[0-9a-f]{64}$/;

interface CookieKind {
  readonly name: string;
  readonly purpose: string;
  readonly path: string;
}

const DEVICE: CookieKind = { name: DEVICE_COOKIE, purpose: "device", path: "/" };
const ADMIN: CookieKind = { name: ADMIN_COOKIE, purpose: "admin", path: "/pair/" };

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function mac(pairingToken: string, purpose: string, deviceId: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(pairingToken),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signed = await crypto.subtle.sign("HMAC", key, encoder.encode(`${purpose}:${deviceId}`));
  return base64url(new Uint8Array(signed));
}

function cookieAttributes(path: string): string {
  return `Path=${path}; HttpOnly; Secure; SameSite=Strict; Max-Age=${DEVICE_COOKIE_MAX_AGE_SECONDS}`;
}

export function readCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  return (
    cookieHeader
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${name}=`))
      ?.slice(name.length + 1) ?? null
  );
}

async function signedCookie(kind: CookieKind, pairingToken: string, id: string): Promise<string> {
  const value = `${id}.${await mac(pairingToken, kind.purpose, id)}`;
  return `${kind.name}=${value}; ${cookieAttributes(kind.path)}`;
}

async function signedId(
  kind: CookieKind,
  cookieHeader: string | null,
  pairingToken: string | undefined,
): Promise<string | null> {
  if (!pairingToken) return null;
  const raw = readCookie(cookieHeader, kind.name);
  const match = raw ? /^([0-9a-f-]{36})\.([A-Za-z0-9_-]+)$/.exec(raw) : null;
  if (!match?.[1] || !match[2]) return null;
  const a = encoder.encode(match[2]);
  const b = encoder.encode(await mac(pairingToken, kind.purpose, match[1]));
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b) ? match[1] : null;
}

// Spec: docs/specs/11-webrtc-signaling.md#2.6
export function deviceCookie(pairingToken: string, deviceId: string): Promise<string> {
  return signedCookie(DEVICE, pairingToken, deviceId);
}

// Spec: docs/specs/11-webrtc-signaling.md#2.6
export function signedDeviceId(
  cookieHeader: string | null,
  pairingToken: string | undefined,
): Promise<string | null> {
  return signedId(DEVICE, cookieHeader, pairingToken);
}

// Spec: docs/specs/11-webrtc-signaling.md#2.7
export function adminCookie(pairingToken: string, deviceId: string): Promise<string> {
  return signedCookie(ADMIN, pairingToken, deviceId);
}

// Spec: docs/specs/11-webrtc-signaling.md#2.7
export function signedAdminId(
  cookieHeader: string | null,
  pairingToken: string | undefined,
): Promise<string | null> {
  return signedId(ADMIN, cookieHeader, pairingToken);
}

// Spec: docs/specs/11-webrtc-signaling.md#2.8
export function isTrustToken(value: unknown): value is string {
  return typeof value === "string" && TRUST_TOKEN.test(value);
}

// Spec: docs/specs/11-webrtc-signaling.md#2.8
export function trustCookie(token: string): string {
  return `${TRUST_COOKIE}=${token}; ${cookieAttributes("/ws")}`;
}

// Spec: docs/specs/11-webrtc-signaling.md#2.8
export function trustFromCookie(cookieHeader: string | null): string | null {
  const raw = readCookie(cookieHeader, TRUST_COOKIE);
  return isTrustToken(raw) ? raw : null;
}
