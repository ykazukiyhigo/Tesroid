import { isRecord } from "../protocol/codec-guards.js";

// Spec: docs/specs/12-webrtc-transport.md#2.11 — what the car's page reports about its connection.
export const CAR_LOG_MAX_BUFFER = 200;
export const CAR_LOG_BATCH = 50;
export const CAR_LOG_MAX_PER_MINUTE = 300;

const NAVIGATION = ["navigate", "reload", "back_forward", "prerender"] as const;
const PEER_STATES = ["new", "connecting", "connected", "disconnected", "failed", "closed"] as const;
const REBUILD_REASONS = ["failed", "disconnected", "signal"] as const;
const ROUTES = ["P2P", "TURN"] as const;
const CANDIDATE_TYPES = ["host", "srflx", "prflx", "relay"] as const;
const RELAY_PROTOCOLS = ["udp", "tcp", "tls"] as const;
const PLAYBACK_STATES = ["STANDBY", "LIVE", "INTERACTIVE", "CATCHUP", "BUFFER_HOLD"] as const;

export type CandidateType = (typeof CANDIDATE_TYPES)[number];
export type RelayProtocol = (typeof RELAY_PROTOCOLS)[number];
export type PlaybackStateKind = (typeof PLAYBACK_STATES)[number];

export type CarEventBody =
  | { readonly event: "page_load"; readonly navigation: (typeof NAVIGATION)[number] }
  | { readonly event: "signal_open" }
  | { readonly event: "signal_close"; readonly code: number }
  | { readonly event: "signal_retry"; readonly delayMs: number }
  | { readonly event: "peer_state"; readonly state: (typeof PEER_STATES)[number] }
  | { readonly event: "peer_rebuild"; readonly reason: (typeof REBUILD_REASONS)[number] }
  | {
      readonly event: "route";
      readonly route: (typeof ROUTES)[number];
      readonly local?: CandidateType;
      readonly remote?: CandidateType;
      readonly relayProtocol?: RelayProtocol;
    }
  | { readonly event: "signal_pong_late"; readonly sinceMs: number }
  | {
      readonly event: "car_stats";
      readonly rttMs?: number;
      readonly recvKbps: number;
      readonly fps: number;
      readonly bufferedMs: number;
      readonly state: PlaybackStateKind;
    }
  | {
      readonly event: "playback_stall";
      readonly phase: "start" | "end";
      readonly bufferedMs: number;
      readonly state: PlaybackStateKind;
      readonly durationMs?: number;
    }
  | { readonly event: "network"; readonly online: boolean }
  | { readonly event: "visibility"; readonly hidden: boolean };

export type CarEvent = CarEventBody & { readonly at: string; readonly seq: number };

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

function oneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (list as readonly string[]).includes(value);
}

function isInt(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

// Spec: docs/specs/12-webrtc-transport.md#2.11 — keeps only the known fields of a known event.
export function sanitizeCarEvent(raw: unknown): CarEvent | null {
  if (!isRecord(raw) || typeof raw.at !== "string" || !ISO.test(raw.at)) return null;
  if (!isInt(raw.seq, 0, Number.MAX_SAFE_INTEGER)) return null;
  const base = { at: raw.at, seq: raw.seq };
  switch (raw.event) {
    case "page_load":
      return oneOf(NAVIGATION, raw.navigation)
        ? { ...base, event: "page_load", navigation: raw.navigation }
        : null;
    case "signal_open":
      return { ...base, event: "signal_open" };
    case "signal_close":
      return isInt(raw.code, 0, 4999) ? { ...base, event: "signal_close", code: raw.code } : null;
    case "signal_retry":
      return isInt(raw.delayMs, 0, 600_000)
        ? { ...base, event: "signal_retry", delayMs: raw.delayMs }
        : null;
    case "peer_state":
      return oneOf(PEER_STATES, raw.state)
        ? { ...base, event: "peer_state", state: raw.state }
        : null;
    case "peer_rebuild":
      return oneOf(REBUILD_REASONS, raw.reason)
        ? { ...base, event: "peer_rebuild", reason: raw.reason }
        : null;
    case "route": {
      if (!oneOf(ROUTES, raw.route)) return null;
      return {
        ...base,
        event: "route",
        route: raw.route,
        ...(oneOf(CANDIDATE_TYPES, raw.local) ? { local: raw.local } : {}),
        ...(oneOf(CANDIDATE_TYPES, raw.remote) ? { remote: raw.remote } : {}),
        ...(oneOf(RELAY_PROTOCOLS, raw.relayProtocol) ? { relayProtocol: raw.relayProtocol } : {}),
      };
    }
    case "signal_pong_late":
      return isInt(raw.sinceMs, 0, 86_400_000)
        ? { ...base, event: "signal_pong_late", sinceMs: raw.sinceMs }
        : null;
    case "car_stats":
      if (
        !isInt(raw.recvKbps, 0, 1_000_000) ||
        !isInt(raw.fps, 0, 240) ||
        !isInt(raw.bufferedMs, 0, 600_000) ||
        !oneOf(PLAYBACK_STATES, raw.state)
      ) {
        return null;
      }
      return {
        ...base,
        event: "car_stats",
        recvKbps: raw.recvKbps,
        fps: raw.fps,
        bufferedMs: raw.bufferedMs,
        state: raw.state,
        ...(isInt(raw.rttMs, 0, 600_000) ? { rttMs: raw.rttMs } : {}),
      };
    case "playback_stall":
      if (
        (raw.phase !== "start" && raw.phase !== "end") ||
        !isInt(raw.bufferedMs, 0, 600_000) ||
        !oneOf(PLAYBACK_STATES, raw.state)
      ) {
        return null;
      }
      return {
        ...base,
        event: "playback_stall",
        phase: raw.phase,
        bufferedMs: raw.bufferedMs,
        state: raw.state,
        ...(raw.phase === "end" && isInt(raw.durationMs, 0, 86_400_000)
          ? { durationMs: raw.durationMs }
          : {}),
      };
    case "network":
      return typeof raw.online === "boolean"
        ? { ...base, event: "network", online: raw.online }
        : null;
    case "visibility":
      return typeof raw.hidden === "boolean"
        ? { ...base, event: "visibility", hidden: raw.hidden }
        : null;
    default:
      return null;
  }
}

// Spec: docs/specs/12-webrtc-transport.md#2.11
export function parseCarLog(data: unknown): CarEvent[] | null {
  if (!isRecord(data) || !Array.isArray(data.carLog)) return null;
  return data.carLog
    .slice(0, CAR_LOG_BATCH)
    .map(sanitizeCarEvent)
    .filter((e): e is CarEvent => e !== null);
}
