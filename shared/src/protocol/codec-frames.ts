import { ProtocolError } from "../types/errors.js";
import type { ClientMetricsSample } from "../types/observability.js";
import {
  assertValidClientControlMessage,
  assertValidMetricsSample,
  assertValidServerControlMessage,
  assertValidTelemetryBatch,
} from "./codec-asserts.js";
import {
  decodeChannelPayload,
  decodeUtf8Json,
  encodeChannelText,
  TERMINAL_CLOSE_CODE_SET,
  textDecoder,
} from "./codec-guards.js";
import { AUTH_PREFIX, CHANNEL_ID, FRAME_SIZE, RECONNECT_BACKOFF } from "./constants.js";
import type {
  AuthPayload,
  ClientControlMessage,
  ServerControlMessage,
  TelemetryBatchPayload,
} from "./messages.js";

// Spec: docs/specs/03-streaming-transport.md#2.1
export function encodeAuthFrame(payload: AuthPayload): Uint8Array {
  let raw: string;
  switch (payload.kind) {
    case "PRIMARY_PIN":
      if (
        payload.pin.length === 0 ||
        payload.pin.startsWith(AUTH_PREFIX.TOKEN) ||
        payload.pin.startsWith(AUTH_PREFIX.SECONDARY) ||
        payload.pin.startsWith(AUTH_PREFIX.DEVICE)
      ) {
        throw new ProtocolError("INVALID_BINARY_FRAME", "Invalid PRIMARY_PIN auth payload");
      }
      raw = payload.pin;
      break;
    case "SECONDARY_PIN":
      if (payload.pin.length === 0) {
        throw new ProtocolError("INVALID_BINARY_FRAME", "Empty SECONDARY_PIN auth payload");
      }
      raw = `${AUTH_PREFIX.SECONDARY}${payload.pin}`;
      break;
    case "TOKEN":
      if (payload.token.length === 0) {
        throw new ProtocolError("INVALID_BINARY_FRAME", "Empty TOKEN auth payload");
      }
      raw = `${AUTH_PREFIX.TOKEN}${payload.token}`;
      break;
    case "DEVICE":
      raw = AUTH_PREFIX.DEVICE;
      break;
  }
  return encodeChannelText(CHANNEL_ID.AUTH, raw);
}

// Spec: docs/specs/03-streaming-transport.md#2.1
export function decodeAuthFrame(buffer: Uint8Array): AuthPayload {
  const payload = decodeChannelPayload(buffer, CHANNEL_ID.AUTH);
  let text: string;
  try {
    text = textDecoder.decode(payload);
  } catch {
    throw new ProtocolError("INVALID_BINARY_FRAME", "Invalid UTF-8 in auth frame");
  }
  if (text.length === 0) {
    throw new ProtocolError("FRAME_TOO_SHORT", "Empty auth payload");
  }
  if (text.startsWith(AUTH_PREFIX.TOKEN)) {
    const token = text.slice(AUTH_PREFIX.TOKEN.length);
    if (token.length === 0) {
      throw new ProtocolError("INVALID_BINARY_FRAME", "Empty token in auth frame");
    }
    return { kind: "TOKEN", token };
  }
  if (text === AUTH_PREFIX.DEVICE) {
    return { kind: "DEVICE" };
  }
  if (text.startsWith(AUTH_PREFIX.SECONDARY)) {
    const pin = text.slice(AUTH_PREFIX.SECONDARY.length);
    if (pin.length === 0) {
      throw new ProtocolError("INVALID_BINARY_FRAME", "Empty secondary PIN in auth frame");
    }
    return { kind: "SECONDARY_PIN", pin };
  }
  return { kind: "PRIMARY_PIN", pin: text };
}

// Spec: docs/specs/03-streaming-transport.md#2.1
export function encodeClientControlFrame(message: ClientControlMessage): Uint8Array {
  assertValidClientControlMessage(message);
  return encodeChannelText(CHANNEL_ID.CONTROL_COMMAND, JSON.stringify(message));
}

// Spec: docs/specs/03-streaming-transport.md#2.1
export function decodeClientControlFrame(buffer: Uint8Array): ClientControlMessage {
  const payload = decodeChannelPayload(buffer, CHANNEL_ID.CONTROL_COMMAND);
  const parsed = decodeUtf8Json(payload);
  assertValidClientControlMessage(parsed);
  return parsed;
}

// Spec: docs/specs/03-streaming-transport.md#2.1
export function encodeServerControlFrame(message: ServerControlMessage): Uint8Array {
  assertValidServerControlMessage(message);
  return encodeChannelText(CHANNEL_ID.CONTROL_RESPONSE, JSON.stringify(message));
}

// Spec: docs/specs/03-streaming-transport.md#2.1
export function decodeServerControlFrame(buffer: Uint8Array): ServerControlMessage {
  const payload = decodeChannelPayload(buffer, CHANNEL_ID.CONTROL_RESPONSE);
  const parsed = decodeUtf8Json(payload);
  assertValidServerControlMessage(parsed);
  return parsed;
}

// Spec: docs/specs/08-observability.md#2.1
export function encodeMetricsFrame(sample: ClientMetricsSample): Uint8Array {
  assertValidMetricsSample(sample);
  return encodeChannelText(CHANNEL_ID.METRICS, JSON.stringify(sample));
}

// Spec: docs/specs/08-observability.md#2.1
export function decodeMetricsFrame(buffer: Uint8Array): ClientMetricsSample {
  const payload = decodeChannelPayload(buffer, CHANNEL_ID.METRICS);
  const parsed = decodeUtf8Json(payload);
  assertValidMetricsSample(parsed);
  return parsed;
}

// Spec: docs/specs/08-observability.md#2.2
export function encodeTelemetryFrame(batch: TelemetryBatchPayload): Uint8Array {
  assertValidTelemetryBatch(batch);
  const frame = encodeChannelText(CHANNEL_ID.TELEMETRY, JSON.stringify(batch));
  if (frame.byteLength > FRAME_SIZE.MAX_TELEMETRY_BYTES) {
    throw new ProtocolError(
      "PAYLOAD_TOO_LARGE",
      `Telemetry frame size ${frame.byteLength} exceeds ${FRAME_SIZE.MAX_TELEMETRY_BYTES} bytes`,
    );
  }
  return frame;
}

// Spec: docs/specs/08-observability.md#2.2
export function decodeTelemetryFrame(buffer: Uint8Array): TelemetryBatchPayload {
  const payload = decodeChannelPayload(buffer, CHANNEL_ID.TELEMETRY);
  if (buffer.byteLength > FRAME_SIZE.MAX_TELEMETRY_BYTES) {
    throw new ProtocolError(
      "PAYLOAD_TOO_LARGE",
      `Telemetry frame size ${buffer.byteLength} exceeds ${FRAME_SIZE.MAX_TELEMETRY_BYTES} bytes`,
    );
  }
  const parsed = decodeUtf8Json(payload);
  assertValidTelemetryBatch(parsed);
  return parsed;
}

// Spec: docs/specs/02-session-multidisplay.md#3
export function isTerminalCloseCode(code: number): boolean {
  return TERMINAL_CLOSE_CODE_SET.has(code);
}

// Spec: docs/specs/02-session-multidisplay.md#3
export function calculateReconnectDelayMs(attempt: number): number {
  if (!Number.isFinite(attempt) || attempt <= 0) {
    return RECONNECT_BACKOFF.baseDelayMs;
  }
  const exponent = Math.min(Math.floor(attempt), 30);
  return Math.min(RECONNECT_BACKOFF.baseDelayMs * 2 ** exponent, RECONNECT_BACKOFF.maxDelayMs);
}
