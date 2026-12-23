import {
  AUTH_SECURITY_CONSTANTS,
  createInitialStreamingState,
  type HealthResponse,
  type HudModeBadge,
  type MetricsSummary,
  type PowerState,
  type PublicAppSettings,
  type SessionRole,
  type StreamingState,
  type SystemStatusResponse,
} from "@tesroid/shared";
import type { PlaybackControllerPort } from "../media/ports.js";
import type { ClientMetricsCollector } from "../observability/metrics-collector.js";
import type { ClientTelemetryReporter } from "../observability/telemetry-client.js";
import type {
  ClientClock,
  RestApiClientPort,
  WsConnectionStatus,
  WsTransportPort,
} from "../transport/ports.js";
import type { RememberedDevicePort } from "../transport/webrtc/remembered-device.js";
import type { TabSessionStoragePort } from "./session-storage.js";

export type AppRoute =
  | "CONNECTING"
  | "CONNECTION_ERROR"
  | "LEGACY_MIGRATION"
  | "RESTARTING"
  | "SETUP"
  | "PIN"
  | "STREAMING"
  | "LOCKED"
  | "SUPERSEDED_4000"
  | "CONFLICT_4009";

export type HudDrawerState = "none" | "keyboard" | "favorites" | "youtube_search";

export type SettingsTabId = "browser" | "general" | "metrics";

export type ActiveModalState =
  | { readonly kind: "none" }
  | { readonly kind: "onboarding_guide" }
  | { readonly kind: "power_control" }
  | { readonly kind: "restart_confirm" }
  | { readonly kind: "factory_reset_confirm" }
  | { readonly kind: "pin_reauth"; readonly initialPin?: string }
  | { readonly kind: "settings"; readonly activeTab: SettingsTabId };

export type SignalQualityLevel = "disconnected" | "reconnecting" | "stall" | "degraded" | "good";

export interface HudUiState {
  readonly drawer: HudDrawerState;
  readonly dimmed: boolean;
  readonly modeBadge: HudModeBadge;
  readonly localBufferedMs: number;
  readonly serverBufferedMs: number;
  readonly rttMs: number | null;
  readonly signalLevel: SignalQualityLevel;
  readonly renderedFps: number;
  readonly isStaticScreen: boolean;
  readonly waitingForKeyframe: boolean;
  readonly liveLatencyOffsetMs: number;
  readonly currentUrl: string | null;
  readonly currentTitle: string | null;
  readonly isYouTubePage: boolean;
  readonly lastResetClickedAtMs: number;
}

// Spec 12 §2.9: null means the WebSocket path, or WebRTC before a candidate pair is selected.
export type TransportRouteLabel = "P2P" | "TURN" | null;

export interface AppState {
  readonly route: AppRoute;
  readonly wsStatus: WsConnectionStatus;
  readonly powerState: PowerState;
  readonly streamingState: StreamingState;
  readonly role: SessionRole | null;
  readonly isAuthenticated: boolean;
  readonly systemStatus: SystemStatusResponse | null;
  readonly settings: PublicAppSettings | null;
  readonly health: HealthResponse | null;
  readonly metricsSummary: MetricsSummary | null;
  readonly activeModal: ActiveModalState;
  readonly hud: HudUiState;
  readonly transportRoute: TransportRouteLabel;
  readonly remainingPinAttempts: number;
  readonly errorBanner: string | null;
  readonly lastCloseReason: string | null;
  readonly audioUnlockNeeded: boolean;
  readonly localBufferSurvivalActive: boolean;
}

export type AppAction =
  | { readonly type: "SET_ROUTE"; readonly route: AppRoute }
  | { readonly type: "SET_SYSTEM_STATUS"; readonly status: SystemStatusResponse }
  | { readonly type: "SET_WS_STATUS"; readonly wsStatus: WsConnectionStatus }
  | { readonly type: "SET_TRANSPORT_ROUTE"; readonly route: TransportRouteLabel }
  | { readonly type: "SET_POWER_STATE"; readonly powerState: PowerState }
  | { readonly type: "SET_STREAMING_STATE"; readonly streamingState: StreamingState }
  | { readonly type: "SET_ROLE"; readonly role: SessionRole | null }
  | { readonly type: "SET_AUTHENTICATED"; readonly authenticated: boolean }
  | { readonly type: "SET_SETTINGS"; readonly settings: PublicAppSettings }
  | { readonly type: "SET_HEALTH"; readonly health: HealthResponse | null }
  | { readonly type: "SET_METRICS_SUMMARY"; readonly summary: MetricsSummary | null }
  | { readonly type: "SET_DRAWER"; readonly drawer: HudDrawerState }
  | { readonly type: "SET_HUD_DIMMED"; readonly dimmed: boolean }
  | { readonly type: "OPEN_MODAL"; readonly modal: ActiveModalState }
  | { readonly type: "CLOSE_MODAL" }
  | { readonly type: "SET_PIN_ATTEMPTS"; readonly remainingAttempts: number }
  | { readonly type: "SET_ERROR_BANNER"; readonly message: string | null }
  | { readonly type: "SET_LAST_CLOSE_REASON"; readonly reason: string | null }
  | { readonly type: "SET_AUDIO_UNLOCK_NEEDED"; readonly needed: boolean }
  | { readonly type: "SET_LOCAL_BUFFER_SURVIVAL"; readonly active: boolean }
  | { readonly type: "SET_LAST_RESET_CLICKED_AT"; readonly atMs: number }
  | {
      readonly type: "UPDATE_HUD_TELEMETRY";
      readonly patch: Partial<
        Pick<
          HudUiState,
          | "modeBadge"
          | "localBufferedMs"
          | "serverBufferedMs"
          | "rttMs"
          | "signalLevel"
          | "renderedFps"
          | "isStaticScreen"
          | "waitingForKeyframe"
          | "liveLatencyOffsetMs"
        >
      >;
    }
  | {
      readonly type: "UPDATE_PAGE_INFO";
      readonly url: string | null;
      readonly title: string | null;
    };

export type AppStateListener = (state: AppState) => void;

export type AppTelemetryPort = Pick<ClientTelemetryReporter, "setEnabled">;

export type AppMetricsPort = Pick<
  ClientMetricsCollector,
  | "start"
  | "stop"
  | "recordRttSample"
  | "recordVideoPacket"
  | "recordAudioPacket"
  | "setAvDriftMs"
  | "setDecodeQueueSize"
  | "setViewportMetrics"
>;

export interface AppStoreDeps {
  readonly rest: RestApiClientPort;
  readonly transport: WsTransportPort;
  readonly playback: PlaybackControllerPort;
  readonly sessionStorage: TabSessionStoragePort;
  readonly clock?: ClientClock;
  readonly wsUrl?: string;
  readonly telemetry?: AppTelemetryPort;
  readonly metrics?: AppMetricsPort;
  readonly onReload?: () => void;
  readonly onSettingsUpdated?: (settings: PublicAppSettings) => void;
  readonly onPrimaryAuthorityActivated?: () => void;
  // Spec: docs/specs/12-webrtc-transport.md#2.10 — present only when the signaling Worker served the page.
  readonly rememberedDevice?: RememberedDevicePort;
}

export const HUD_AUTO_DIM_MS = 4_000;
export const HUD_RESET_DEBOUNCE_MS = 1_000;
export const HUD_QUICK_TOGGLE_DEBOUNCE_MS = 300;
export const RESUME_DEBOUNCE_MS = 800;
export const STATIC_SCREEN_THRESHOLD_MS = 1_500;
export const SIGNAL_STALL_THRESHOLD_MS = 1_200;
export const SIGNAL_DEGRADED_THRESHOLD_MS = 400;
export const SIGNAL_DEGRADED_RTT_MS = 90;
export const LOCAL_SURVIVAL_MIN_BUFFERED_MS = 250;
export const DISCONNECT_RELOAD_DELAY_MS = 50;
export const SETTINGS_UPDATED_EVENT_NAME = "tesroid:settings-updated";

// Spec: docs/specs/02-session-multidisplay.md#2.1
export function isPrimaryAuthorityRole(role: SessionRole | null): boolean {
  return role === "PRIMARY" || role === "ACTING_PRIMARY";
}

// Spec: docs/specs/07-ui-hud-settings.md#2.4 (AC-21)
export function isSecondaryReadOnlyRole(role: SessionRole | null): boolean {
  return role === "SECONDARY_STREAMING" || role === "SECONDARY_STANDBY";
}

export function defaultWsUrl(): string {
  // 実ブラウザの location はアクセッサプロパティであり、値ディスクリプタ経由の読み出しでは必ず undefined になる（仕様 03 AC-15）
  const loc = (
    globalThis as { readonly location?: { readonly protocol?: string; readonly host?: string } }
  ).location;
  if (loc !== undefined && typeof loc.host === "string" && loc.host.length > 0) {
    const wsProtocol = loc.protocol === "https:" ? "wss:" : "ws:";
    return `${wsProtocol}//${loc.host}/ws`;
  }
  return "ws://127.0.0.1/ws";
}

export function createInitialHudState(): HudUiState {
  return {
    drawer: "none",
    dimmed: false,
    modeBadge: "STANDBY",
    localBufferedMs: 0,
    serverBufferedMs: 0,
    rttMs: null,
    signalLevel: "disconnected",
    renderedFps: 0,
    isStaticScreen: false,
    waitingForKeyframe: false,
    liveLatencyOffsetMs: 0,
    currentUrl: null,
    currentTitle: null,
    isYouTubePage: false,
    lastResetClickedAtMs: -HUD_RESET_DEBOUNCE_MS,
  };
}

export function createInitialAppState(): AppState {
  return {
    route: "CONNECTING",
    wsStatus: "DISCONNECTED",
    powerState: "STOPPED",
    streamingState: createInitialStreamingState(),
    role: null,
    isAuthenticated: false,
    systemStatus: null,
    settings: null,
    health: null,
    metricsSummary: null,
    activeModal: { kind: "none" },
    hud: createInitialHudState(),
    transportRoute: null,
    remainingPinAttempts: AUTH_SECURITY_CONSTANTS.maxConsecutiveFailures,
    errorBanner: null,
    lastCloseReason: null,
    audioUnlockNeeded: false,
    localBufferSurvivalActive: false,
  };
}

export function dispatchSettingsUpdatedDomEvent(settings: PublicAppSettings): void {
  const dispatchEventFn = Object.getOwnPropertyDescriptor(globalThis, "dispatchEvent")?.value;
  const customEventCtor = Object.getOwnPropertyDescriptor(globalThis, "CustomEvent")?.value;
  if (typeof dispatchEventFn === "function" && typeof customEventCtor === "function") {
    try {
      const ctor = customEventCtor as new (type: string, init?: { detail?: unknown }) => Event;
      dispatchEventFn(new ctor(SETTINGS_UPDATED_EVENT_NAME, { detail: settings }));
    } catch {
      // Ignore environments without DOM CustomEvent support.
    }
  }
}
