import { STREAM_BOUNDS } from "@tesroid/shared";
import { attachGlobalAudioUnlock } from "./input/audio-unlock.js";
import { TouchInputProcessor, ViewportResizeReporter } from "./input/index.js";
import { type CanvasElementLike, PlaybackController } from "./media/index.js";
import { ClientMetricsCollector, ClientTelemetryReporter } from "./observability/index.js";
import { AppStore, BrowserTabSessionStorage } from "./state/index.js";
import {
  createBrowserClock,
  createDataChannelFetch,
  DataChannelWebSocket,
  FetchRestApiClient,
  parseRemoteTransportParams,
  ReconnectingWsClient,
  RtcSession,
} from "./transport/index.js";
import { PlaybackStallWatch } from "./transport/webrtc/car-log.js";
import { BrowserRememberedDevice } from "./transport/webrtc/remembered-device.js";
import {
  AppModalsView,
  HudBarView,
  LegacyResetView,
  PinAndStatusViews,
  SettingsModalView,
  SetupWizardView,
  ViewportOverlayView,
} from "./ui/index.js";

export interface ClientAppHandle {
  readonly store: AppStore;
  dispose(): void;
}

// Spec: docs/architecture.md#1.3
export function bootstrapClientApp(root: HTMLElement): ClientAppHandle {
  const doc = root.ownerDocument ?? globalThis.document;
  const hudRoot = root.querySelector("#hud-root") as HTMLElement | null;
  const viewportRoot = root.querySelector("#viewport-root") as HTMLElement | null;
  const canvas = root.querySelector("#stream-canvas") as HTMLCanvasElement | null;
  const overlayRoot = root.querySelector("#overlay-root") as HTMLElement | null;
  const modalRoot = root.querySelector("#modal-root") as HTMLElement | null;

  // Spec 12 §2.7: the WebRTC path is used only when the URL fragment carries both parameters.
  const servedBySignalingWorker =
    doc.querySelector('meta[name="tesroid-remote"][content="same-origin"]') !== null;
  const remote =
    globalThis.location === undefined
      ? null
      : parseRemoteTransportParams(globalThis.location, servedBySignalingWorker);
  let storeRef: AppStore | null = null;
  let playbackRef: PlaybackController | null = null;
  const rtc =
    remote === null
      ? null
      : new RtcSession(remote, {
          onRouteChange: (route) => storeRef?.dispatch({ type: "SET_TRANSPORT_ROUTE", route }),
          // Spec 11 §2.8: a revoked car goes back to the pairing page.
          onDeviceRevoked: () => globalThis.location.replace("/"),
          // Spec 12 §2.11: what the player shows, for car_stats.
          playbackProbe: () => {
            const stats = playbackRef?.getStatsSnapshot();
            return {
              state: storeRef?.getState().streamingState.kind ?? "STANDBY",
              bufferedMs: stats?.localVideoBufferedMs ?? 0,
              fps: stats?.renderedFps ?? 0,
            };
          },
        });
  rtc?.connect();
  // Spec 12 §2.11: playback stalls go into the car's connection record.
  const stallWatch = rtc === null ? null : new PlaybackStallWatch((body) => rtc.noteCar(body));
  const rest = new FetchRestApiClient(
    "",
    rtc === null
      ? undefined
      : { fetchImpl: createDataChannelFetch(rtc.sendRpc, createBrowserClock()) },
  );
  const transport = new ReconnectingWsClient(
    rtc === null
      ? undefined
      : { createSocket: () => new DataChannelWebSocket(rtc.openMediaChannel()) },
  );
  const sessionStorage = new BrowserTabSessionStorage();
  const metrics = new ClientMetricsCollector({ transport });
  const telemetry = new ClientTelemetryReporter({ transport });

  let resizeReporter: ViewportResizeReporter | null = null;
  // Spec 06 §2.2: タッチ正規化空間は有効レイアウト寸法（共有 alignLayoutDimensions の結果）。設定変更でも再適用する。
  let lastRawViewport: {
    readonly width: number;
    readonly height: number;
    readonly dpr: number;
  } | null = null;
  let applyEffectiveTouchSpace: () => void = () => {};
  const playback = new PlaybackController({
    transport,
    onRequestStreamReset: () => {
      void storeRef?.requestStreamReset();
    },
    observer: {
      onFrameRendered: (durationMs) => {
        metrics.recordFrameRendered(durationMs);
        stallWatch?.frameRendered(Date.now());
      },
      onDroppedFrames: (count) => metrics.recordDroppedFrames(count),
      onDecoderError: () => metrics.recordDecoderError(),
      emitTelemetry: (category, event, data) => telemetry.record(category, event, data),
      recordThrottledSync: (event, data) => telemetry.recordThrottledSync(event, data),
    },
  });

  const store = new AppStore({
    rest,
    transport,
    playback,
    sessionStorage,
    ...(remote !== null && remote.pairingToken === null
      ? {
          rememberedDevice: new BrowserRememberedDevice({
            location: globalThis.location,
            history: globalThis.history,
            fetch: (input, init) => globalThis.fetch(input, init),
          }),
        }
      : {}),
    telemetry,
    metrics,
    onSettingsUpdated: () => {
      applyEffectiveTouchSpace();
    },
    onPrimaryAuthorityActivated: () => {
      resizeReporter?.triggerImmediate();
    },
  });
  storeRef = store;
  playbackRef = playback;
  if (stallWatch !== null) {
    setInterval(() => {
      const stats = playback.getStatsSnapshot();
      stallWatch.tick(
        Date.now(),
        store.getState().streamingState.kind,
        stats.localVideoBufferedMs,
        stats.isStaticScreen,
      );
    }, 500);
  }

  if (canvas !== null) {
    playback.attachCanvas(canvas as unknown as CanvasElementLike);
  }

  const touchProcessor = new TouchInputProcessor({
    onTouchFrame: (frame) => {
      store.sendTouchFrame(frame);
    },
    onUserInteraction: (atMs) => {
      store.notifyUserInteraction(atMs);
    },
  });
  if (canvas !== null) {
    touchProcessor.attach(canvas);
  }

  // 仕様 04 §2.2: 解禁は UI 全域の単一 pointerdown 経路でのみ保証する（二重経路を置かない）。
  attachGlobalAudioUnlock(document, () => {
    void store.unlockAudioOnGesture();
  });

  applyEffectiveTouchSpace = () => {
    if (lastRawViewport === null) {
      return;
    }
    const maxSize = store.getState().settings?.stream.maxSize ?? STREAM_BOUNDS.maxSize.default;
    touchProcessor.updateStreamDimensions(lastRawViewport.width, lastRawViewport.height, {
      dpr: lastRawViewport.dpr,
      maxSize,
    });
  };

  resizeReporter = new ViewportResizeReporter({
    onResizeFrame: (frame) => {
      store.sendResizeFrame(frame);
      lastRawViewport = {
        width: frame.width,
        height: frame.height,
        dpr: frame.dprX100 / 100,
      };
      touchProcessor.invalidateRect();
      applyEffectiveTouchSpace();
      metrics.setViewportMetrics(frame.width, frame.height, frame.dprX100 / 100);
    },
  });
  if (viewportRoot !== null) {
    resizeReporter.attach(viewportRoot);
  }

  const setupHost = doc.createElement("div");
  setupHost.setAttribute("data-testid", "setup-screen-host");
  root.appendChild(setupHost);

  const legacyResetHost = doc.createElement("div");
  legacyResetHost.setAttribute("data-testid", "legacy-reset-screen-host");
  root.appendChild(legacyResetHost);

  const pinStatusHost = doc.createElement("div");
  pinStatusHost.setAttribute("data-testid", "pin-status-screen-host");
  root.appendChild(pinStatusHost);

  const appModalHost = doc.createElement("div");
  appModalHost.setAttribute("data-testid", "app-modal-host");
  const settingsModalHost = doc.createElement("div");
  settingsModalHost.setAttribute("data-testid", "settings-modal-host");
  if (modalRoot !== null) {
    modalRoot.appendChild(appModalHost);
    modalRoot.appendChild(settingsModalHost);
  }

  const hudView = new HudBarView(store);
  const overlayView = new ViewportOverlayView(store);
  const setupView = new SetupWizardView(store);
  const legacyResetView = new LegacyResetView(store);
  const pinStatusView = new PinAndStatusViews(store);
  const modalsView = new AppModalsView(store);
  const settingsView = new SettingsModalView(store);

  if (hudRoot !== null) {
    hudView.mount(hudRoot);
  }
  if (overlayRoot !== null) {
    overlayView.mount(overlayRoot);
  }
  setupView.mount(setupHost);
  legacyResetView.mount(legacyResetHost);
  pinStatusView.mount(pinStatusHost);
  if (modalRoot !== null) {
    modalsView.mount(appModalHost);
    settingsView.mount(settingsModalHost);
  }

  let prevState = store.getState();
  const unsubscribe = store.subscribe((nextState) => {
    const prev = prevState;
    prevState = nextState;

    if (
      prev.route !== nextState.route ||
      prev.wsStatus !== nextState.wsStatus ||
      prev.role !== nextState.role ||
      prev.settings !== nextState.settings ||
      prev.hud !== nextState.hud ||
      prev.errorBanner !== nextState.errorBanner
    ) {
      hudView.render(nextState);
    }

    if (
      prev.route !== nextState.route ||
      prev.powerState !== nextState.powerState ||
      prev.wsStatus !== nextState.wsStatus ||
      prev.role !== nextState.role ||
      prev.health !== nextState.health ||
      prev.audioUnlockNeeded !== nextState.audioUnlockNeeded ||
      prev.localBufferSurvivalActive !== nextState.localBufferSurvivalActive ||
      prev.hud.waitingForKeyframe !== nextState.hud.waitingForKeyframe
    ) {
      overlayView.render(nextState);
    }

    if (
      prev.route !== nextState.route ||
      prev.systemStatus !== nextState.systemStatus ||
      prev.errorBanner !== nextState.errorBanner
    ) {
      setupView.render(nextState);
    }

    if (
      prev.route !== nextState.route ||
      prev.systemStatus !== nextState.systemStatus ||
      prev.remainingPinAttempts !== nextState.remainingPinAttempts ||
      prev.errorBanner !== nextState.errorBanner
    ) {
      legacyResetView.render(nextState);
    }

    if (
      prev.route !== nextState.route ||
      prev.systemStatus !== nextState.systemStatus ||
      prev.remainingPinAttempts !== nextState.remainingPinAttempts ||
      prev.errorBanner !== nextState.errorBanner ||
      prev.lastCloseReason !== nextState.lastCloseReason
    ) {
      pinStatusView.render(nextState);
    }

    if (
      prev.route !== nextState.route ||
      prev.activeModal !== nextState.activeModal ||
      prev.powerState !== nextState.powerState ||
      prev.role !== nextState.role ||
      prev.errorBanner !== nextState.errorBanner ||
      prev.remainingPinAttempts !== nextState.remainingPinAttempts
    ) {
      modalsView.render(nextState);
    }

    if (
      prev.route !== nextState.route ||
      prev.activeModal !== nextState.activeModal ||
      prev.role !== nextState.role ||
      prev.settings !== nextState.settings ||
      prev.health !== nextState.health ||
      prev.metricsSummary !== nextState.metricsSummary ||
      prev.errorBanner !== nextState.errorBanner
    ) {
      settingsView.render(nextState);
    }
  });

  void store.bootstrap();

  return {
    store,
    dispose: () => {
      unsubscribe();
      hudView.unmount();
      overlayView.unmount();
      setupView.unmount();
      legacyResetView.unmount();
      pinStatusView.unmount();
      modalsView.unmount();
      settingsView.unmount();
      touchProcessor.detach();
      resizeReporter.detach();
      playback.dispose();
      telemetry.dispose();
      store.dispose();
      rtc?.dispose();
    },
  };
}

if (typeof globalThis.document !== "undefined") {
  const mountRoot = globalThis.document.getElementById("app");
  if (mountRoot !== null) {
    bootstrapClientApp(mountRoot);
  }
}
