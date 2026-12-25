export * from "./constants.js";

import {
  HOME_AUTH_MAX_SKEW_SECONDS,
  SIGNAL_MAX_MESSAGE_BYTES,
  SIGNAL_SUBPROTOCOL,
  SignalCloseCode,
} from "./constants.js";

export type PeerRole = "home" | "car";

export type PeerCredential =
  | { role: "car"; pairingToken: string }
  | { role: "home"; ts: number; mac: string };

export type SignalClientMessage = { type: "signal"; data: unknown } | { type: "turn-request" };

export type SignalIceServer = { urls: string | string[]; username?: string; credential?: string };

export type SignalServerMessage =
  | { type: "welcome"; role: PeerRole; peer: "present" | "absent" }
  | { type: "peer"; state: "joined" | "left" }
  | { type: "signal"; data: unknown }
  | { type: "peer-absent" }
  | { type: "turn"; iceServers: SignalIceServer[]; expiresAt: number }
  | { type: "turn-unavailable" }
  | { type: "car-device"; device: SignalCarDevice | null }
  | { type: "device-revoked"; id: string };

// Spec: docs/specs/11-webrtc-signaling.md#2.8
export interface SignalCarDevice {
  id: string;
  pinless: boolean;
  trust: string | null;
}

const BASE64URL = /^[A-Za-z0-9_-]+$/;

export function homeAuthPayload(ts: number): string {
  return `home:${ts}`;
}

export function carCredentialProtocol(pairingToken: string): string {
  return `car.${pairingToken}`;
}

export function homeCredentialProtocol(ts: number, mac: string): string {
  return `home.${ts}.${mac}`;
}

export function parseCredentialProtocols(header: string | null): PeerCredential | null {
  if (!header) return null;
  const [first, second, ...rest] = header.split(",").map((s) => s.trim());
  if (first !== SIGNAL_SUBPROTOCOL || !second || rest.length > 0) return null;
  if (second.startsWith("car.")) {
    const pairingToken = second.slice(4);
    return BASE64URL.test(pairingToken) ? { role: "car", pairingToken } : null;
  }
  const home = /^home\.(\d{1,12})\.([A-Za-z0-9_-]+)$/.exec(second);
  if (home?.[1] && home[2]) return { role: "home", ts: Number(home[1]), mac: home[2] };
  return null;
}

export function isHomeTimestampFresh(ts: number, nowSeconds: number): boolean {
  return Math.abs(nowSeconds - ts) <= HOME_AUTH_MAX_SKEW_SECONDS;
}

export type ParsedClientMessage =
  | { ok: true; message: SignalClientMessage }
  | { ok: false; closeCode: (typeof SignalCloseCode)["InvalidMessage" | "MessageTooBig"] };

export function parseClientMessage(raw: string, byteLength: number): ParsedClientMessage {
  if (byteLength > SIGNAL_MAX_MESSAGE_BYTES) {
    return { ok: false, closeCode: SignalCloseCode.MessageTooBig };
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, closeCode: SignalCloseCode.InvalidMessage };
  }
  if (typeof value !== "object" || value === null) {
    return { ok: false, closeCode: SignalCloseCode.InvalidMessage };
  }
  const record = value as Record<string, unknown>;
  if (record.type === "signal" && "data" in record) {
    return { ok: true, message: { type: "signal", data: record.data } };
  }
  if (record.type === "turn-request") {
    return { ok: true, message: { type: "turn-request" } };
  }
  return { ok: false, closeCode: SignalCloseCode.InvalidMessage };
}

export * from "./car-log.js";
export * from "./datachannel.js";
export * from "./peer-signal.js";
