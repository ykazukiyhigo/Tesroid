import type { StreamingState } from "../state/index.js";
import { ProtocolError } from "../types/errors.js";
import type { ClientMetricsSample, TelemetryEventInput } from "../types/observability.js";
import {
  isBoolean,
  isFiniteNumber,
  isPowerState,
  isPrimaryPlaybackModeOrNull,
  isRecord,
  isSessionRole,
  isSpecialKey,
  isString,
  isTelemetryCategory,
} from "./codec-guards.js";
import type {
  ClientControlMessage,
  ServerControlMessage,
  TelemetryBatchPayload,
} from "./messages.js";

function assertValidStreamingState(value: unknown): asserts value is StreamingState {
  if (!isRecord(value) || !isString(value.kind) || !isFiniteNumber(value.streamEpoch)) {
    throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid STREAM_STATE payload");
  }
  switch (value.kind) {
    case "STANDBY":
      if (
        value.reason !== "UNAUTHENTICATED" &&
        value.reason !== "REAR_STANDBY" &&
        value.reason !== "SLEEP_PAUSED"
      ) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid STANDBY reason");
      }
      return;
    case "INTERACTIVE":
      if (!isFiniteNumber(value.lastInteractionAtMs)) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid INTERACTIVE lastInteractionAtMs");
      }
      return;
    case "LIVE":
      return;
    case "CATCHUP":
      if (!isFiniteNumber(value.targetBufferMs) || !isFiniteNumber(value.resumePtsUs)) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid CATCHUP state fields");
      }
      return;
    case "BUFFER_HOLD":
      if (!isFiniteNumber(value.holdSinceMs)) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid BUFFER_HOLD state fields");
      }
      return;
    default:
      throw new ProtocolError(
        "INVALID_CONTROL_JSON",
        `Unknown streaming state kind: ${value.kind}`,
      );
  }
}

export function assertValidClientControlMessage(
  value: unknown,
): asserts value is ClientControlMessage {
  if (!isRecord(value) || !isString(value.type)) {
    throw new ProtocolError("INVALID_CONTROL_JSON", "Client control message must be an object");
  }
  switch (value.type) {
    case "PING":
      if (!isFiniteNumber(value.clientTimestampMs)) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid PING clientTimestampMs");
      }
      return;
    case "PLAYBACK_FEEDBACK":
      if (
        !isFiniteNumber(value.streamEpoch) ||
        !isFiniteNumber(value.renderedPtsUs) ||
        !isFiniteNumber(value.videoBufferedMs) ||
        !isFiniteNumber(value.audioBufferedMs)
      ) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid PLAYBACK_FEEDBACK fields");
      }
      return;
    case "SET_ZOOM":
      if (!isFiniteNumber(value.scale)) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid SET_ZOOM scale");
      }
      return;
    case "NAVIGATE":
      if (!isString(value.url)) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid NAVIGATE url");
      }
      return;
    case "INPUT_TEXT":
      if (!isString(value.text)) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid INPUT_TEXT text");
      }
      return;
    case "INPUT_KEY":
      if (!isSpecialKey(value.key)) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid INPUT_KEY key");
      }
      return;
    case "HISTORY_BACK":
    case "HISTORY_FORWARD":
    case "RELOAD":
    case "TOGGLE_FULLSCREEN":
    case "PAUSE_BROWSER":
    case "RESUME_BROWSER":
    case "RESTART_BROWSER":
    case "DISCONNECT":
      return;
    default:
      throw new ProtocolError("INVALID_CONTROL_JSON", `Unknown client control type: ${value.type}`);
  }
}

export function assertValidServerControlMessage(
  value: unknown,
): asserts value is ServerControlMessage {
  if (!isRecord(value) || !isString(value.type)) {
    throw new ProtocolError("INVALID_CONTROL_JSON", "Server control message must be an object");
  }
  switch (value.type) {
    case "AUTH_REQUIRED":
      if (!isBoolean(value.isSetupCompleted)) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid AUTH_REQUIRED fields");
      }
      return;
    case "AUTH_OK":
      if (
        !isSessionRole(value.role) ||
        !isString(value.token) ||
        !isFiniteNumber(value.streamEpoch) ||
        !isRecord(value.settings) ||
        !isPowerState(value.powerState) ||
        (value.deviceToken !== undefined && !isString(value.deviceToken))
      ) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid AUTH_OK fields");
      }
      return;
    case "AUTH_FAILED":
      if (
        !isString(value.reason) ||
        !(value.remainingAttempts === null || isFiniteNumber(value.remainingAttempts))
      ) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid AUTH_FAILED fields");
      }
      return;
    case "SESSION_CONFLICT":
      if (!isString(value.reason)) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid SESSION_CONFLICT fields");
      }
      return;
    case "SESSION_ROLE_CHANGED":
      if (!isSessionRole(value.role) || !isFiniteNumber(value.streamEpoch)) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid SESSION_ROLE_CHANGED fields");
      }
      return;
    case "PRIMARY_SESSION_STATUS":
      if (!isBoolean(value.active) || !isFiniteNumber(value.streamEpoch)) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid PRIMARY_SESSION_STATUS fields");
      }
      return;
    case "PONG":
      if (
        !isFiniteNumber(value.clientTimestampMs) ||
        !isFiniteNumber(value.serverTimestampMs) ||
        !isFiniteNumber(value.latestMediaPtsUs) ||
        !isPrimaryPlaybackModeOrNull(value.mode) ||
        !isFiniteNumber(value.serverRemainingBufferMs) ||
        !(value.primaryRenderedPts === null || isFiniteNumber(value.primaryRenderedPts)) ||
        !(value.primaryFeedbackAgeMs === null || isFiniteNumber(value.primaryFeedbackAgeMs)) ||
        !isFiniteNumber(value.primaryTargetBufferMs) ||
        !isPrimaryPlaybackModeOrNull(value.primaryMode)
      ) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid PONG fields");
      }
      return;
    case "STREAM_STATE":
      assertValidStreamingState(value.state);
      return;
    case "BUFFER_HOLD":
      if (!isBoolean(value.active) || !isFiniteNumber(value.streamEpoch)) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid BUFFER_HOLD fields");
      }
      return;
    case "BROWSER_STATUS":
      if (!isPowerState(value.powerState) || !isFiniteNumber(value.streamEpoch)) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid BROWSER_STATUS fields");
      }
      return;
    case "PAGE_INFO":
      if (!isString(value.url) || !isString(value.title)) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid PAGE_INFO fields");
      }
      return;
    case "SERVER_STATS":
      if (
        !isRecord(value.stats) ||
        !isFiniteNumber(value.stats.timestamp) ||
        !isFiniteNumber(value.stats.encodeFps) ||
        !isFiniteNumber(value.stats.sendBitrateKbps) ||
        !isFiniteNumber(value.stats.audioPps) ||
        !isPowerState(value.stats.powerState)
      ) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid SERVER_STATS fields");
      }
      return;
    case "SETTINGS_UPDATED":
      if (!isRecord(value.settings)) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid SETTINGS_UPDATED fields");
      }
      return;
    case "ERROR":
      if (!isString(value.code) || !isString(value.message)) {
        throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid ERROR fields");
      }
      return;
    default:
      throw new ProtocolError("INVALID_CONTROL_JSON", `Unknown server control type: ${value.type}`);
  }
}

const METRICS_NUMERIC_FIELDS: readonly (keyof ClientMetricsSample)[] = [
  "timestamp",
  "windowMs",
  "fps",
  "minFps",
  "maxFps",
  "droppedFrames",
  "decoderErrors",
  "totalRenderedFrames",
  "videoPackets",
  "videoBytes",
  "audioPackets",
  "bitrateKbps",
  "frameTimeP50Ms",
  "frameTimeP95Ms",
  "decodeQueueSize",
  "rttMs",
  "avDriftMs",
  "displayWidth",
  "displayHeight",
  "dpr",
];

export function assertValidMetricsSample(value: unknown): asserts value is ClientMetricsSample {
  if (!isRecord(value)) {
    throw new ProtocolError("INVALID_CONTROL_JSON", "Metrics payload must be an object");
  }
  for (const field of METRICS_NUMERIC_FIELDS) {
    if (!isFiniteNumber(value[field])) {
      throw new ProtocolError("INVALID_CONTROL_JSON", `Invalid metrics field: ${field}`);
    }
  }
}

function assertValidTelemetryEvent(value: unknown): asserts value is TelemetryEventInput {
  if (!isRecord(value)) {
    throw new ProtocolError("INVALID_CONTROL_JSON", "Telemetry event must be an object");
  }
  if (!isTelemetryCategory(value.category) || !isString(value.event)) {
    throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid telemetry event category or name");
  }
  if (value.timestamp !== undefined && !isFiniteNumber(value.timestamp)) {
    throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid telemetry event timestamp");
  }
  if (value.data !== undefined && !isRecord(value.data)) {
    throw new ProtocolError("INVALID_CONTROL_JSON", "Invalid telemetry event data");
  }
}

export function assertValidTelemetryBatch(value: unknown): asserts value is TelemetryBatchPayload {
  if (!isRecord(value) || !Array.isArray(value.events)) {
    throw new ProtocolError("INVALID_CONTROL_JSON", "Telemetry batch must contain events array");
  }
  for (const entry of value.events) {
    assertValidTelemetryEvent(entry);
  }
}
