import { isStrictYouTubeUrl } from "@tesroid/shared";
import type { AppAction, AppState } from "./app-state-types.js";

export function reduceAppState(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case "SET_ROUTE":
      return state.route === action.route ? state : { ...state, route: action.route };
    case "SET_SYSTEM_STATUS":
      return { ...state, systemStatus: action.status };
    case "SET_WS_STATUS":
      return state.wsStatus === action.wsStatus ? state : { ...state, wsStatus: action.wsStatus };
    case "SET_TRANSPORT_ROUTE":
      return state.transportRoute === action.route
        ? state
        : { ...state, transportRoute: action.route };
    case "SET_POWER_STATE":
      return state.powerState === action.powerState
        ? state
        : { ...state, powerState: action.powerState };
    case "SET_STREAMING_STATE":
      return { ...state, streamingState: action.streamingState };
    case "SET_ROLE":
      return state.role === action.role ? state : { ...state, role: action.role };
    case "SET_AUTHENTICATED":
      return state.isAuthenticated === action.authenticated
        ? state
        : { ...state, isAuthenticated: action.authenticated };
    case "SET_SETTINGS":
      return { ...state, settings: action.settings };
    case "SET_HEALTH":
      return { ...state, health: action.health };
    case "SET_METRICS_SUMMARY":
      return { ...state, metricsSummary: action.summary };
    case "SET_DRAWER":
      return state.hud.drawer === action.drawer
        ? state
        : { ...state, hud: { ...state.hud, drawer: action.drawer } };
    case "SET_HUD_DIMMED":
      return state.hud.dimmed === action.dimmed
        ? state
        : { ...state, hud: { ...state.hud, dimmed: action.dimmed } };
    case "OPEN_MODAL":
      return { ...state, activeModal: action.modal };
    case "CLOSE_MODAL":
      return state.activeModal.kind === "none"
        ? state
        : { ...state, activeModal: { kind: "none" } };
    case "SET_PIN_ATTEMPTS":
      return state.remainingPinAttempts === action.remainingAttempts
        ? state
        : { ...state, remainingPinAttempts: action.remainingAttempts };
    case "SET_ERROR_BANNER":
      return state.errorBanner === action.message
        ? state
        : { ...state, errorBanner: action.message };
    case "SET_LAST_CLOSE_REASON":
      return state.lastCloseReason === action.reason
        ? state
        : { ...state, lastCloseReason: action.reason };
    case "SET_AUDIO_UNLOCK_NEEDED":
      return state.audioUnlockNeeded === action.needed
        ? state
        : { ...state, audioUnlockNeeded: action.needed };
    case "SET_LOCAL_BUFFER_SURVIVAL":
      return state.localBufferSurvivalActive === action.active
        ? state
        : { ...state, localBufferSurvivalActive: action.active };
    case "SET_LAST_RESET_CLICKED_AT":
      return state.hud.lastResetClickedAtMs === action.atMs
        ? state
        : { ...state, hud: { ...state.hud, lastResetClickedAtMs: action.atMs } };
    case "UPDATE_HUD_TELEMETRY": {
      const patch = action.patch;
      const hud = state.hud;
      let changed = false;
      for (const key of Object.keys(patch) as (keyof typeof patch)[]) {
        if (patch[key] !== undefined && hud[key] !== patch[key]) {
          changed = true;
          break;
        }
      }
      return changed ? { ...state, hud: { ...hud, ...patch } } : state;
    }
    case "UPDATE_PAGE_INFO": {
      const isYouTubePage = action.url !== null && isStrictYouTubeUrl(action.url);
      const nextDrawer =
        !isYouTubePage && state.hud.drawer === "youtube_search" ? "none" : state.hud.drawer;
      if (
        state.hud.currentUrl === action.url &&
        state.hud.currentTitle === action.title &&
        state.hud.isYouTubePage === isYouTubePage &&
        state.hud.drawer === nextDrawer
      ) {
        return state;
      }
      return {
        ...state,
        hud: {
          ...state.hud,
          currentUrl: action.url,
          currentTitle: action.title,
          isYouTubePage,
          drawer: nextDrawer,
        },
      };
    }
  }
}
