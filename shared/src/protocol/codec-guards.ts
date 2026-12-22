import { ProtocolError } from "../types/errors.js";
import { TELEMETRY_CATEGORIES, type TelemetryCategory } from "../types/observability.js";
import { POWER_STATES, type PowerState } from "../types/power.js";
import { type PrimaryPlaybackMode, SESSION_ROLES, type SessionRole } from "../types/session.js";
import {
  type ChannelId,
  SPECIAL_KEYS,
  type SpecialKey,
  TERMINAL_WS_CLOSE_CODES,
} from "./constants.js";

interface TextEncoderLike {
  encode(input: string): Uint8Array;
}

interface TextDecoderLike {
  decode(input: Uint8Array): string;
}

type TextEncoderCtor = new () => TextEncoderLike;
type TextDecoderCtor = new (label?: string, options?: { fatal?: boolean }) => TextDecoderLike;

function isConstructor<T>(value: unknown): value is T {
  return typeof value === "function";
}

function getTextEncoder(): TextEncoderLike {
  // Workers expose TextEncoder as an accessor, so read it through the property, not its descriptor.
  const ctor: unknown = Reflect.get(globalThis, "TextEncoder");
  if (!isConstructor<TextEncoderCtor>(ctor)) {
    throw new ProtocolError("INVALID_CONTROL_JSON", "TextEncoder is unavailable");
  }
  return new ctor();
}

function getTextDecoder(): TextDecoderLike {
  const ctor: unknown = Reflect.get(globalThis, "TextDecoder");
  if (!isConstructor<TextDecoderCtor>(ctor)) {
    throw new ProtocolError("INVALID_CONTROL_JSON", "TextDecoder is unavailable");
  }
  return new ctor("utf-8", { fatal: true });
}

export const textEncoder = getTextEncoder();
export const textDecoder = getTextDecoder();

const SPECIAL_KEY_SET = new Set<string>(SPECIAL_KEYS);
const SESSION_ROLE_SET = new Set<string>(SESSION_ROLES);
const POWER_STATE_SET = new Set<string>(POWER_STATES);
const PRIMARY_MODE_SET = new Set<string>(["INTERACTIVE", "LIVE", "CATCHUP", "BUFFER_HOLD"]);
const TELEMETRY_CATEGORY_SET = new Set<string>(TELEMETRY_CATEGORIES);
export const TERMINAL_CLOSE_CODE_SET = new Set<number>(TERMINAL_WS_CLOSE_CODES);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isString(value: unknown): value is string {
  return typeof value === "string";
}

export function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

export function isSpecialKey(value: unknown): value is SpecialKey {
  return isString(value) && SPECIAL_KEY_SET.has(value);
}

export function isSessionRole(value: unknown): value is SessionRole {
  return isString(value) && SESSION_ROLE_SET.has(value);
}

export function isPowerState(value: unknown): value is PowerState {
  return isString(value) && POWER_STATE_SET.has(value);
}

export function isPrimaryPlaybackModeOrNull(value: unknown): value is PrimaryPlaybackMode | null {
  return value === null || (isString(value) && PRIMARY_MODE_SET.has(value));
}

export function isTelemetryCategory(value: unknown): value is TelemetryCategory {
  return isString(value) && TELEMETRY_CATEGORY_SET.has(value);
}

export function encodeChannelText(channel: ChannelId, text: string): Uint8Array {
  const payload = textEncoder.encode(text);
  const frame = new Uint8Array(1 + payload.byteLength);
  frame[0] = channel;
  frame.set(payload, 1);
  return frame;
}

export function decodeChannelPayload(buffer: Uint8Array, expectedChannel: ChannelId): Uint8Array {
  if (buffer.byteLength === 0) {
    throw new ProtocolError("FRAME_TOO_SHORT", "Empty frame");
  }
  const channel = buffer[0];
  if (channel !== expectedChannel) {
    throw new ProtocolError(
      "UNKNOWN_CHANNEL",
      `Expected channel 0x${expectedChannel.toString(16)}, got 0x${(channel ?? 0).toString(16)}`,
    );
  }
  if (buffer.byteLength < 2) {
    throw new ProtocolError("FRAME_TOO_SHORT", "Frame payload missing");
  }
  return buffer.subarray(1);
}

export function decodeUtf8Json(payload: Uint8Array): unknown {
  let text: string;
  try {
    text = textDecoder.decode(payload);
  } catch {
    throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid UTF-8 in JSON control frame");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ProtocolError("INVALID_CONTROL_JSON", "Malformed JSON in control frame");
  }
}
