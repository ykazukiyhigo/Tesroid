import type {
  ClientControlMessage,
  PublicAppSettings,
  ResizeFrame,
  SettingsUpdateInput,
  SetupRequestInput,
  SpecialKey,
  TouchFrame,
} from "@tesroid/shared";
import { type ClientClock, createBrowserClock } from "../transport/ports.js";
import {
  type ActiveModalState,
  type AppAction,
  type AppState,
  type AppStateListener,
  type AppStoreDeps,
  createInitialAppState,
  defaultWsUrl,
  type HudDrawerState,
  reduceAppState,
} from "./app-state.js";
import { AuthSessionSlice } from "./slice-auth-session.js";
import { HudPresentationSlice } from "./slice-hud-presentation.js";
import { PowerCommandsSlice } from "./slice-power-commands.js";
import { SettingsSyncSlice } from "./slice-settings-sync.js";
import { SystemResetSlice } from "./slice-system-reset.js";
import { WsFramesSlice } from "./slice-ws-frames.js";
import type {
  AuthFailedFrame,
  AuthOkFrame,
  AuthRequiredFrame,
  HudMetricsOverrides,
  PongFrame,
  PrimarySessionStatusFrame,
  SessionRoleChangedFrame,
} from "./store-kernel.js";

// Spec: docs/architecture.md#3.3
export class AppStore {
  readonly deps: AppStoreDeps;
  readonly clock: ClientClock;
  readonly wsUrl: string;

  private readonly listeners = new Set<AppStateListener>();
  private state: AppState = createInitialAppState();
  private disposed = false;

  private readonly settings: SettingsSyncSlice;
  private readonly hud: HudPresentationSlice;
  private readonly ws: WsFramesSlice;
  private readonly auth: AuthSessionSlice;
  private readonly power: PowerCommandsSlice;
  private readonly systemReset: SystemResetSlice;

  // Spec: docs/architecture.md#3.3
  constructor(deps: AppStoreDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? createBrowserClock();
    this.wsUrl = deps.wsUrl ?? defaultWsUrl();
    this.settings = new SettingsSyncSlice(this);
    this.hud = new HudPresentationSlice(this);
    this.ws = new WsFramesSlice(this);
    this.auth = new AuthSessionSlice(this);
    this.power = new PowerCommandsSlice(this);
    this.systemReset = new SystemResetSlice(this);
  }

  // Spec: docs/architecture.md#3.3
  getState(): AppState {
    return this.state;
  }

  // Spec: docs/architecture.md#3.3
  subscribe(listener: AppStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // Spec: docs/architecture.md#3.3
  dispatch(action: AppAction): void {
    if (this.disposed) {
      return;
    }
    const prevState = this.state;
    const nextState = reduceAppState(this.state, action);
    if (nextState === this.state) {
      return;
    }
    this.state = nextState;
    if (prevState.powerState !== nextState.powerState) {
      this.hud.syncOverlayHealthPolling(nextState.powerState);
    }
    for (const listener of [...this.listeners]) {
      listener(this.state);
    }
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  // Spec: docs/specs/01-auth-security.md#2.2
  bootstrap(): Promise<void> {
    return this.auth.bootstrap();
  }

  // Spec: docs/specs/01-auth-security.md#2.3
  submitSetup(input: SetupRequestInput): Promise<boolean> {
    return this.auth.submitSetup(input);
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.5 (AC-17)
  submitLegacyReset(pin?: string): Promise<boolean> {
    return this.systemReset.submitLegacyReset(pin);
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.4 (AC-18)
  submitFactoryReset(pin: string): Promise<boolean> {
    return this.systemReset.submitFactoryReset(pin);
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.5 (AC-17)
  retryRestartCheck(): Promise<void> {
    return this.systemReset.retryRestartCheck();
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.2
  loginPrimaryPin(pin: string): Promise<void> {
    return this.auth.loginPrimaryPin(pin);
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.2
  loginSecondaryPin(pin: string): Promise<void> {
    return this.auth.loginSecondaryPin(pin);
  }

  // Spec: docs/specs/12-webrtc-transport.md#2.10
  canLoginWithoutPin(): boolean {
    return this.deps.rememberedDevice !== undefined;
  }

  // Spec: docs/specs/12-webrtc-transport.md#2.10
  loginRememberedDevice(): void {
    this.deps.rememberedDevice?.setPaused(false);
    this.dispatch({ type: "SET_ERROR_BANNER", message: null });
    this.auth.loginRememberedDevice();
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.3
  disconnectExplicit(): void {
    // Spec: docs/specs/12-webrtc-transport.md#2.10 — the reload must not log straight back in.
    this.deps.rememberedDevice?.setPaused(true);
    this.auth.disconnectExplicit();
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  requestStreamReset(): Promise<void> {
    return this.power.requestStreamReset();
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  cycleFps(): Promise<void> {
    return this.settings.cycleFps();
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  cycleBitrate(): Promise<void> {
    return this.settings.cycleBitrate();
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.4
  saveSettings(patch: SettingsUpdateInput): Promise<boolean> {
    return this.settings.saveSettings(patch);
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  navigateToUrl(url: string): void {
    this.ws.navigateToUrl(url);
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  navigateBack(): void {
    this.ws.navigateBack();
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  navigateHome(): void {
    this.ws.navigateHome();
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  sendInputText(text: string): void {
    this.ws.sendInputText(text);
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  sendInputKey(key: SpecialKey): void {
    this.ws.sendInputKey(key);
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  toggleDrawer(target: Exclude<HudDrawerState, "none">): void {
    this.hud.toggleDrawer(target);
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  closeDrawer(): void {
    this.hud.closeDrawer();
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  recordHudActivity(): void {
    this.hud.recordHudActivity();
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.2
  openModal(modal: ActiveModalState): void {
    this.hud.openModal(modal);
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.2
  closeModal(): void {
    this.hud.closeModal();
  }

  // Spec: docs/specs/01-auth-security.md#2.1
  openSettingsWithAuthCheck(initialPin = ""): void {
    this.auth.openSettingsWithAuthCheck(initialPin);
  }

  // Spec: docs/specs/01-auth-security.md#2.1
  submitPinReauth(pin: string): Promise<boolean> {
    return this.auth.submitPinReauth(pin);
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.2
  sleepSystem(): Promise<void> {
    return this.power.sleepSystem();
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.1
  resumeSystem(): Promise<void> {
    return this.power.resumeSystem();
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.2
  restartBrowser(): Promise<void> {
    return this.power.restartBrowser();
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.2
  reconnectFromSuperseded(): void {
    this.auth.reconnectFromSuperseded();
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.2
  returnToPin(): void {
    this.auth.returnToPin();
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.4
  fetchHealth(): Promise<void> {
    return this.settings.fetchHealth();
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.4
  refreshSettings(): Promise<void> {
    return this.settings.refreshSettings();
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.4
  fetchMetricsSummary(): Promise<void> {
    return this.settings.fetchMetricsSummary();
  }

  // Spec: docs/specs/07-ui-hud-settings.md#2.4
  deleteTelemetryLogs(): Promise<boolean> {
    return this.settings.deleteTelemetryLogs();
  }

  // Spec: docs/specs/02-session-multidisplay.md#4
  async unlockAudioOnGesture(): Promise<void> {
    await this.deps.playback.unlockAudioOnGesture();
    if (!this.disposed && this.state.audioUnlockNeeded) {
      this.dispatch({ type: "SET_AUDIO_UNLOCK_NEEDED", needed: false });
    }
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.2
  sendTouchFrame(frame: TouchFrame): void {
    this.ws.sendTouchFrame(frame);
  }

  // Spec: docs/specs/06-browser-input-cdp.md#2.2
  notifyUserInteraction(atMs: number): void {
    this.ws.notifyUserInteraction(atMs);
  }

  // Spec: docs/specs/03-streaming-transport.md#2.1
  sendResizeFrame(frame: ResizeFrame): void {
    this.ws.sendResizeFrame(frame);
  }

  // Spec: docs/architecture.md#3.3
  dispose(): void {
    this.disposed = true;
    this.clearOperationalTimers();
    this.auth.clearReloadTimer();
    this.systemReset.clearResetTimers();
    this.deps.metrics?.stop();
    this.deps.telemetry?.setEnabled(false);
    this.listeners.clear();
  }

  clearOperationalTimers(): void {
    this.hud.clearHudTimers();
    this.settings.clearSettingsTimers();
  }

  handleWsBinaryMessage(data: Uint8Array): void {
    this.ws.handleWsBinaryMessage(data);
  }

  sendControl(message: ClientControlMessage): boolean {
    return this.ws.sendControl(message);
  }

  applyAuthoritativeSettings(settings: PublicAppSettings): void {
    this.settings.applyAuthoritativeSettings(settings);
  }

  rearmAutoDimTimer(): void {
    this.hud.rearmAutoDimTimer();
  }

  startPingTicker(): void {
    this.hud.startPingTicker();
  }

  syncPlaybackStateFromController(): void {
    this.hud.syncPlaybackStateFromController();
  }

  syncPlaybackHudMetrics(overrides?: HudMetricsOverrides): void {
    this.hud.syncPlaybackHudMetrics(overrides);
  }

  noteVideoFrameArrived(): void {
    this.hud.noteVideoFrameArrived();
  }

  handlePong(message: PongFrame): void {
    this.hud.handlePong(message);
  }

  handleAuthRequired(message: AuthRequiredFrame): void {
    this.auth.handleAuthRequired(message);
  }

  handleAuthOk(message: AuthOkFrame): void {
    this.auth.handleAuthOk(message);
  }

  handleAuthFailed(message: AuthFailedFrame): void {
    this.auth.handleAuthFailed(message);
  }

  handleSessionRoleChanged(message: SessionRoleChangedFrame): void {
    this.auth.handleSessionRoleChanged(message);
  }

  handlePrimarySessionStatus(message: PrimarySessionStatusFrame): void {
    this.auth.handlePrimarySessionStatus(message);
  }
}
