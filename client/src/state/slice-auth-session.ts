import {
  AUTH_SECURITY_CONSTANTS,
  type AuthPayload,
  encodeAuthFrame,
  type SetupRequestInput,
  WS_CLOSE_CODE,
} from "@tesroid/shared";
import type { ClientTimerHandle, WsCloseEventInfo } from "../transport/ports.js";
import {
  DISCONNECT_RELOAD_DELAY_MS,
  isPrimaryAuthorityRole,
  LOCAL_SURVIVAL_MIN_BUFFERED_MS,
} from "./app-state.js";
import type {
  AuthFailedFrame,
  AuthOkFrame,
  AuthRequiredFrame,
  AuthSessionContext,
  PrimarySessionStatusFrame,
  SessionRoleChangedFrame,
} from "./store-kernel.js";

export class AuthSessionSlice {
  private pendingAuth: AuthPayload | null = null;
  // 接続試行（ソケット生成）単位で認証フレームの送信済みを追う。AUTH_REQUIRED は同一接続で複数届き得るため、応答は 1 回に限定する（仕様 01 AC-08）
  private authFrameSentOnCurrentConnection = false;
  private reloadTimer: ClientTimerHandle | null = null;

  constructor(private readonly ctx: AuthSessionContext) {}

  // Spec: docs/specs/01-auth-security.md#2.2
  async bootstrap(): Promise<void> {
    this.ctx.dispatch({ type: "SET_ROUTE", route: "CONNECTING" });
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });

    const statusResult = await this.ctx.deps.rest.getStatus();
    if (this.ctx.isDisposed()) {
      return;
    }
    if (!statusResult.ok) {
      this.ctx.dispatch({ type: "SET_ROUTE", route: "CONNECTION_ERROR" });
      this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: statusResult.error });
      return;
    }

    const status = statusResult.data;
    this.ctx.dispatch({ type: "SET_SYSTEM_STATUS", status });
    this.ctx.dispatch({ type: "SET_PIN_ATTEMPTS", remainingAttempts: status.remainingAttempts });
    this.ctx.dispatch({ type: "SET_POWER_STATE", powerState: status.powerState });

    if (
      status.isLocked ||
      status.consecutiveFailures >= AUTH_SECURITY_CONSTANTS.maxConsecutiveFailures
    ) {
      this.ctx.dispatch({ type: "SET_ROUTE", route: "LOCKED" });
      return;
    }

    if (status.legacyDataDetected === true) {
      this.ctx.dispatch({ type: "SET_ROUTE", route: "LEGACY_MIGRATION" });
      return;
    }

    if (!status.isSetupCompleted) {
      this.ctx.dispatch({ type: "SET_ROUTE", route: "SETUP" });
      void this.ctx.fetchHealth();
      return;
    }

    const stored = this.ctx.deps.sessionStorage.load();
    if (stored !== null) {
      this.ctx.deps.rest.setToken(stored.token);
      this.ctx.dispatch({ type: "SET_ROLE", role: stored.role });
      this.connectWithAuthPayload({ kind: "TOKEN", token: stored.token });
      return;
    }

    // Spec: docs/specs/12-webrtc-transport.md#2.10 — try the remembered car before asking for the PIN.
    if (this.ctx.deps.rememberedDevice?.isPaused() === false) {
      this.connectWithAuthPayload({ kind: "DEVICE" });
      return;
    }

    this.ctx.dispatch({ type: "SET_ROUTE", route: "PIN" });
  }
  // Spec: docs/specs/12-webrtc-transport.md#2.10
  loginRememberedDevice(): void {
    this.ctx.dispatch({ type: "SET_ROUTE", route: "CONNECTING" });
    this.connectWithAuthPayload({ kind: "DEVICE" });
  }
  // Spec: docs/specs/01-auth-security.md#2.3
  async submitSetup(input: SetupRequestInput): Promise<boolean> {
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
    const result = await this.ctx.deps.rest.completeSetup(input);
    if (this.ctx.isDisposed()) {
      return false;
    }
    if (!result.ok) {
      this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: result.error });
      return false;
    }

    this.ctx.applyAuthoritativeSettings(result.data);
    const systemStatus = this.ctx.getState().systemStatus;
    if (systemStatus !== null) {
      this.ctx.dispatch({
        type: "SET_SYSTEM_STATUS",
        status: { ...systemStatus, isSetupCompleted: true },
      });
    }
    this.ctx.dispatch({ type: "SET_ROUTE", route: "PIN" });
    return true;
  }
  // Spec: docs/specs/02-session-multidisplay.md#2.2
  async loginPrimaryPin(pin: string): Promise<void> {
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
    this.ctx.dispatch({ type: "SET_ROUTE", route: "CONNECTING" });
    this.connectWithAuthPayload({ kind: "PRIMARY_PIN", pin });
  }
  // Spec: docs/specs/02-session-multidisplay.md#2.2
  async loginSecondaryPin(pin: string): Promise<void> {
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
    this.ctx.dispatch({ type: "SET_ROUTE", route: "CONNECTING" });
    this.connectWithAuthPayload({ kind: "SECONDARY_PIN", pin });
  }
  // Spec: docs/specs/02-session-multidisplay.md#2.3
  disconnectExplicit(): void {
    this.ctx.sendControl({ type: "DISCONNECT" });
    this.pendingAuth = null;
    this.ctx.clearOperationalTimers();
    this.ctx.deps.metrics?.stop();
    this.ctx.deps.telemetry?.setEnabled(false);
    this.ctx.deps.sessionStorage.clear();
    this.ctx.deps.rest.setToken(null);
    this.ctx.dispatch({ type: "SET_AUTHENTICATED", authenticated: false });
    this.ctx.dispatch({ type: "SET_ROLE", role: null });
    this.ctx.dispatch({ type: "CLOSE_MODAL" });
    this.ctx.deps.transport.disconnect(WS_CLOSE_CODE.NORMAL, "User disconnected");
    this.ctx.dispatch({ type: "SET_WS_STATUS", wsStatus: "DISCONNECTED" });
    this.ctx.dispatch({ type: "SET_ROUTE", route: "PIN" });

    this.clearReloadTimer();
    this.reloadTimer = this.ctx.clock.setTimeout(() => {
      this.reloadTimer = null;
      if (this.ctx.deps.onReload !== undefined) {
        this.ctx.deps.onReload();
        return;
      }
      const loc = Object.getOwnPropertyDescriptor(globalThis, "location")?.value as
        | { reload?: () => void }
        | undefined;
      loc?.reload?.();
    }, DISCONNECT_RELOAD_DELAY_MS);
  }
  // Spec: docs/specs/01-auth-security.md#2.1
  openSettingsWithAuthCheck(initialPin = ""): void {
    if (!this.ctx.getState().isAuthenticated) {
      this.ctx.openModal({ kind: "pin_reauth", initialPin });
      return;
    }
    this.ctx.openModal({ kind: "settings", activeTab: "browser" });
    void this.ctx.fetchHealth();
    void this.ctx.refreshSettings();
  }
  // Spec: docs/specs/01-auth-security.md#2.1
  async submitPinReauth(pin: string): Promise<boolean> {
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
    const result = await this.ctx.deps.rest.verifyPin(pin);
    if (this.ctx.isDisposed()) {
      return false;
    }
    if (!result.ok || !result.data.ok || typeof result.data.token !== "string") {
      const remaining =
        !result.ok && typeof result.data?.remainingAttempts === "number"
          ? result.data.remainingAttempts
          : this.ctx.getState().remainingPinAttempts;
      this.ctx.dispatch({ type: "SET_PIN_ATTEMPTS", remainingAttempts: remaining });
      const message = !result.ok ? result.error : (result.data.error ?? "PIN 認証に失敗しました");
      this.ctx.dispatch({ type: "SET_ERROR_BANNER", message });
      if (remaining <= 0) {
        this.ctx.clearOperationalTimers();
        this.ctx.deps.transport.disconnect();
        this.ctx.dispatch({ type: "CLOSE_MODAL" });
        this.ctx.dispatch({ type: "SET_ROUTE", route: "LOCKED" });
      }
      return false;
    }

    const role = result.data.role ?? this.ctx.getState().role ?? "PRIMARY";
    this.ctx.deps.rest.setToken(result.data.token);
    this.ctx.deps.sessionStorage.save({ token: result.data.token, role });
    this.ctx.dispatch({ type: "SET_AUTHENTICATED", authenticated: true });
    this.ctx.dispatch({
      type: "SET_PIN_ATTEMPTS",
      remainingAttempts: AUTH_SECURITY_CONSTANTS.maxConsecutiveFailures,
    });
    this.ctx.openModal({ kind: "settings", activeTab: "browser" });
    void this.ctx.fetchHealth();
    void this.ctx.refreshSettings();
    return true;
  }
  // Spec: docs/specs/02-session-multidisplay.md#2.2
  reconnectFromSuperseded(): void {
    const stored = this.ctx.deps.sessionStorage.load();
    if (stored === null) {
      this.returnToPin();
      return;
    }
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
    this.ctx.dispatch({ type: "SET_ROUTE", route: "CONNECTING" });
    this.ctx.deps.rest.setToken(stored.token);
    this.connectWithAuthPayload({ kind: "TOKEN", token: stored.token });
  }
  // Spec: docs/specs/02-session-multidisplay.md#2.2
  returnToPin(): void {
    this.pendingAuth = null;
    this.clearAuthenticatedSessionState();
    this.ctx.dispatch({ type: "SET_LAST_CLOSE_REASON", reason: null });
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
    this.ctx.dispatch({ type: "SET_ROUTE", route: "PIN" });
  }
  private clearAuthenticatedSessionState(): void {
    this.ctx.clearOperationalTimers();
    this.ctx.deps.metrics?.stop();
    this.ctx.deps.telemetry?.setEnabled(false);
    this.ctx.deps.sessionStorage.clear();
    this.ctx.deps.rest.setToken(null);
    this.ctx.deps.transport.disconnect();
    this.ctx.deps.playback.dispatchStreamingEvent({
      type: "ENTER_STANDBY",
      reason: "UNAUTHENTICATED",
    });
    this.ctx.syncPlaybackStateFromController();
    this.ctx.dispatch({ type: "SET_WS_STATUS", wsStatus: "DISCONNECTED" });
    this.ctx.dispatch({ type: "SET_LOCAL_BUFFER_SURVIVAL", active: false });
    this.ctx.dispatch({ type: "SET_AUTHENTICATED", authenticated: false });
    this.ctx.dispatch({ type: "SET_ROLE", role: null });
  }
  private connectWithAuthPayload(payload: AuthPayload): void {
    this.pendingAuth = payload;
    this.ctx.dispatch({ type: "SET_WS_STATUS", wsStatus: "CONNECTING" });

    this.ctx.deps.transport.connect(this.ctx.wsUrl, {
      onOpen: () => {
        if (this.ctx.isDisposed()) {
          return;
        }
        this.authFrameSentOnCurrentConnection = false;
        this.ctx.dispatch({ type: "SET_WS_STATUS", wsStatus: "CONNECTED" });
        this.ctx.dispatch({ type: "SET_LOCAL_BUFFER_SURVIVAL", active: false });
        if (this.ctx.deps.playback.getStreamingState().kind !== "STANDBY") {
          // 仕様 04 AC-18: 再接続で切断ギャップを跨いだ旧キュー・音声スケジュール・旧クロックを継承しない。
          this.ctx.deps.playback.dispatchStreamingEvent({ type: "TRANSPORT_RECONNECTED" });
        }
        const authPayload = this.resolveReconnectAuthPayload();
        if (
          authPayload !== null &&
          this.ctx.deps.transport.sendBinary(encodeAuthFrame(authPayload))
        ) {
          this.pendingAuth = authPayload;
          this.authFrameSentOnCurrentConnection = true;
        }
      },
      onBinaryMessage: (data) => {
        if (!this.ctx.isDisposed()) {
          this.ctx.handleWsBinaryMessage(data);
        }
      },
      onClose: (info) => {
        if (!this.ctx.isDisposed()) {
          this.handleWsClose(info);
        }
      },
      onError: () => {
        if (!this.ctx.isDisposed()) {
          this.ctx.syncPlaybackHudMetrics();
        }
      },
    });
  }
  private resolveReconnectAuthPayload(): AuthPayload | null {
    if (this.pendingAuth !== null) {
      return this.pendingAuth;
    }
    const stored = this.ctx.deps.sessionStorage.load();
    if (stored !== null) {
      return { kind: "TOKEN", token: stored.token };
    }
    return null;
  }
  private handleWsClose(info: WsCloseEventInfo): void {
    this.ctx.dispatch({
      type: "SET_WS_STATUS",
      wsStatus: info.terminal ? "TERMINAL_CLOSED" : "DISCONNECTED",
    });

    if (info.code === WS_CLOSE_CODE.POLICY_VIOLATION) {
      this.pendingAuth = null;
      this.ctx.clearOperationalTimers();
      this.ctx.deps.metrics?.stop();
      this.ctx.deps.transport.disconnect();
      this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: info.reason || null });
      this.ctx.dispatch({ type: "SET_ROUTE", route: "LOCKED" });
      return;
    }

    if (
      info.code === WS_CLOSE_CODE.SESSION_SUPERSEDED ||
      info.code === WS_CLOSE_CODE.SESSION_CONFLICT
    ) {
      this.pendingAuth = null;
      this.ctx.clearOperationalTimers();
      this.ctx.deps.metrics?.stop();
      this.ctx.dispatch({ type: "SET_LAST_CLOSE_REASON", reason: info.reason || null });
      this.ctx.dispatch({
        type: "SET_ROUTE",
        route: info.code === WS_CLOSE_CODE.SESSION_SUPERSEDED ? "SUPERSEDED_4000" : "CONFLICT_4009",
      });
      return;
    }

    this.pendingAuth = null;
    const stats = this.ctx.deps.playback.getStatsSnapshot();
    const survival = stats.localVideoBufferedMs > LOCAL_SURVIVAL_MIN_BUFFERED_MS;
    this.ctx.dispatch({ type: "SET_LOCAL_BUFFER_SURVIVAL", active: survival });
    this.ctx.syncPlaybackHudMetrics({ rttMs: null });
  }
  clearReloadTimer(): void {
    if (this.reloadTimer !== null) {
      this.ctx.clock.clearTimeout(this.reloadTimer);
      this.reloadTimer = null;
    }
  }

  handleAuthRequired(message: AuthRequiredFrame): void {
    if (this.authFrameSentOnCurrentConnection) {
      return;
    }
    const authPayload = this.resolveReconnectAuthPayload();
    if (authPayload !== null) {
      if (this.ctx.deps.transport.sendBinary(encodeAuthFrame(authPayload))) {
        this.pendingAuth = authPayload;
        this.authFrameSentOnCurrentConnection = true;
      }
      return;
    }
    this.ctx.dispatch({
      type: "SET_ROUTE",
      route: message.isSetupCompleted ? "PIN" : "SETUP",
    });
    return;
  }

  handleAuthOk(message: AuthOkFrame): void {
    this.pendingAuth = { kind: "TOKEN", token: message.token };
    this.ctx.deps.sessionStorage.save({ token: message.token, role: message.role });
    if (message.deviceToken) void this.ctx.deps.rememberedDevice?.remember(message.deviceToken);
    this.ctx.deps.rest.setToken(message.token);
    this.ctx.dispatch({ type: "SET_AUTHENTICATED", authenticated: true });
    this.ctx.dispatch({ type: "SET_ROLE", role: message.role });
    this.ctx.dispatch({ type: "SET_POWER_STATE", powerState: message.powerState });
    this.ctx.dispatch({
      type: "SET_PIN_ATTEMPTS",
      remainingAttempts: AUTH_SECURITY_CONSTANTS.maxConsecutiveFailures,
    });
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: null });
    this.ctx.dispatch({ type: "SET_LAST_CLOSE_REASON", reason: null });
    this.ctx.dispatch({ type: "SET_AUDIO_UNLOCK_NEEDED", needed: false });
    this.ctx.dispatch({ type: "SET_ROUTE", route: "STREAMING" });
    this.ctx.applyAuthoritativeSettings(message.settings);

    const primaryAuthority = isPrimaryAuthorityRole(message.role);
    this.ctx.deps.playback.setPrimaryAuthority(primaryAuthority);
    this.ctx.deps.playback.setAudioEnabled(primaryAuthority);
    // サーバー再起動を跨いだ未リロードタブの再認証で旧大きい epoch に閉じないよう、認証確立時はサーバー正典へ再同期する（仕様 04 AC-41）。
    this.ctx.deps.playback.rebaselineEpoch(message.streamEpoch);

    if (message.role === "SECONDARY_STANDBY") {
      this.ctx.deps.playback.dispatchStreamingEvent({
        type: "ENTER_STANDBY",
        reason: "REAR_STANDBY",
      });
    } else if (message.powerState === "SLEEP_PAUSED") {
      this.ctx.deps.playback.dispatchStreamingEvent({ type: "POWER_SLEEP" });
    } else {
      this.ctx.deps.playback.dispatchStreamingEvent({
        type: "SESSION_ACTIVATED",
        streamEpoch: message.streamEpoch,
      });
    }

    this.ctx.syncPlaybackStateFromController();
    this.ctx.deps.metrics?.start();
    this.ctx.startPingTicker();
    this.ctx.rearmAutoDimTimer();
    if (primaryAuthority) {
      this.ctx.deps.onPrimaryAuthorityActivated?.();
    }
    return;
  }

  handleAuthFailed(message: AuthFailedFrame): void {
    const failedKind = this.pendingAuth?.kind;
    this.pendingAuth = null;
    if (failedKind === "DEVICE") {
      this.returnToPin(); // not remembered (yet): no error banner (spec 12 §2.10)
      return;
    }
    if (message.remainingAttempts !== null) {
      this.ctx.dispatch({ type: "SET_PIN_ATTEMPTS", remainingAttempts: message.remainingAttempts });
    }
    this.ctx.dispatch({ type: "SET_ERROR_BANNER", message: message.reason });
    if (failedKind === "TOKEN") {
      this.clearAuthenticatedSessionState();
      this.ctx.closeModal();
    }
    // LOCKED 遷移は PIN 試行回数に紐づく失敗（数値で 0 以下）のみ。null は残回数を保持したまま PIN 画面へ復帰する（仕様 02 AC-12）。
    if (message.remainingAttempts !== null && message.remainingAttempts <= 0) {
      this.ctx.clearOperationalTimers();
      this.ctx.deps.transport.disconnect();
      this.ctx.dispatch({ type: "SET_ROUTE", route: "LOCKED" });
      return;
    }
    this.ctx.dispatch({ type: "SET_ROUTE", route: "PIN" });
    return;
  }

  handleSessionRoleChanged(message: SessionRoleChangedFrame): void {
    const prevRole = this.ctx.getState().role;
    this.ctx.dispatch({ type: "SET_ROLE", role: message.role });
    const stored = this.ctx.deps.sessionStorage.load();
    if (stored !== null) {
      this.ctx.deps.sessionStorage.save({ token: stored.token, role: message.role });
    }
    const primaryAuthority = isPrimaryAuthorityRole(message.role);
    this.ctx.deps.playback.setPrimaryAuthority(primaryAuthority);
    this.ctx.deps.playback.setAudioEnabled(primaryAuthority);
    // サーバー再起動を跨いだ未リロードタブの再認証で旧大きい epoch に閉じないよう、認証確立時はサーバー正典へ再同期する（仕様 04 AC-41）。
    this.ctx.deps.playback.rebaselineEpoch(message.streamEpoch);
    this.ctx.deps.playback.resetForNewEpoch(message.streamEpoch);
    if (message.role === "ACTING_PRIMARY" && prevRole !== "ACTING_PRIMARY") {
      this.ctx.dispatch({ type: "SET_AUDIO_UNLOCK_NEEDED", needed: true });
    } else if (!primaryAuthority) {
      this.ctx.dispatch({ type: "SET_AUDIO_UNLOCK_NEEDED", needed: false });
    }
    if (message.role === "SECONDARY_STANDBY") {
      this.ctx.deps.playback.dispatchStreamingEvent({
        type: "ENTER_STANDBY",
        reason: "REAR_STANDBY",
      });
    } else {
      this.ctx.deps.playback.dispatchStreamingEvent({
        type: "SESSION_ACTIVATED",
        streamEpoch: message.streamEpoch,
      });
    }
    this.ctx.syncPlaybackStateFromController();
    if (primaryAuthority) {
      this.ctx.deps.onPrimaryAuthorityActivated?.();
    }
    return;
  }

  handlePrimarySessionStatus(message: PrimarySessionStatusFrame): void {
    if (message.active) {
      if (this.ctx.getState().role === "SECONDARY_STANDBY") {
        this.ctx.dispatch({ type: "SET_ROLE", role: "SECONDARY_STREAMING" });
        const stored = this.ctx.deps.sessionStorage.load();
        if (stored !== null) {
          this.ctx.deps.sessionStorage.save({ token: stored.token, role: "SECONDARY_STREAMING" });
        }
      }
      if (!isPrimaryAuthorityRole(this.ctx.getState().role)) {
        this.ctx.deps.playback.dispatchStreamingEvent({
          type: "SESSION_ACTIVATED",
          streamEpoch: message.streamEpoch,
        });
        this.ctx.syncPlaybackStateFromController();
      }
      return;
    }

    if (this.ctx.getState().role === "SECONDARY_STREAMING") {
      this.ctx.dispatch({ type: "SET_ROLE", role: "SECONDARY_STANDBY" });
      const stored = this.ctx.deps.sessionStorage.load();
      if (stored !== null) {
        this.ctx.deps.sessionStorage.save({ token: stored.token, role: "SECONDARY_STANDBY" });
      }
      this.ctx.deps.playback.dispatchStreamingEvent({
        type: "ENTER_STANDBY",
        reason: "REAR_STANDBY",
      });
      this.ctx.syncPlaybackStateFromController();
    }
    return;
  }
}
