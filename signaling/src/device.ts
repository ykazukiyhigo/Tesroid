export const DEVICE_COOKIE = "tesroid_device";
export const DEVICE_COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;

const encoder = new TextEncoder();

async function deviceMac(pairingToken: string, deviceId: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(pairingToken),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(`device:${deviceId}`)),
  );
  let binary = "";
  for (const b of mac) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Spec: docs/specs/11-webrtc-signaling.md#2.6
export async function deviceCookie(pairingToken: string, deviceId: string): Promise<string> {
  const value = `${deviceId}.${await deviceMac(pairingToken, deviceId)}`;
  return `${DEVICE_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${DEVICE_COOKIE_MAX_AGE_SECONDS}`;
}

// Spec: docs/specs/11-webrtc-signaling.md#2.6
export async function signedDeviceId(
  cookieHeader: string | null,
  pairingToken: string | undefined,
): Promise<string | null> {
  if (!cookieHeader || !pairingToken) return null;
  const raw = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${DEVICE_COOKIE}=`))
    ?.slice(DEVICE_COOKIE.length + 1);
  const match = raw ? /^([0-9a-f-]{36})\.([A-Za-z0-9_-]+)$/.exec(raw) : null;
  if (!match?.[1] || !match[2]) return null;
  const expected = await deviceMac(pairingToken, match[1]);
  const a = encoder.encode(match[2]);
  const b = encoder.encode(expected);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b) ? match[1] : null;
}
