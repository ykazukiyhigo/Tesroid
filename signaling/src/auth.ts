import {
  homeAuthPayload,
  isHomeTimestampFresh,
  type PeerCredential,
  type PeerRole,
} from "../../shared/src/signaling/index.ts";

const encoder = new TextEncoder();

export type AuthSecrets = { pairingToken?: string; homeSecret?: string };

export async function verifyCredential(
  credential: PeerCredential,
  secrets: AuthSecrets,
  nowSeconds: number,
): Promise<PeerRole | null> {
  if (credential.role === "car") {
    return secrets.pairingToken && constantTimeEqual(credential.pairingToken, secrets.pairingToken)
      ? "car"
      : null;
  }
  if (!secrets.homeSecret || !isHomeTimestampFresh(credential.ts, nowSeconds)) return null;
  const expected = await homeMac(secrets.homeSecret, credential.ts);
  return constantTimeEqual(credential.mac, expected) ? "home" : null;
}

export async function homeMac(homeSecret: string, ts: number): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(homeSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(homeAuthPayload(ts)));
  return base64url(new Uint8Array(mac));
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function constantTimeEqual(a: string, b: string): boolean {
  const ea = encoder.encode(a);
  const eb = encoder.encode(b);
  return ea.byteLength === eb.byteLength && crypto.subtle.timingSafeEqual(ea, eb);
}
