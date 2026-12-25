import {
  carCredentialProtocol,
  DATACHANNEL_MEDIA_LABEL_PREFIX,
  DATACHANNEL_RPC_LABEL,
  DataChannelReassembler,
  decodeRpcResponse,
  encodeRpc,
  fragmentMessage,
  type PeerSignal,
  type PlaybackStateKind,
  parsePeerSignal,
  type RpcResponse,
  SIGNAL_SUBPROTOCOL,
  SignalCloseCode,
  type SignalServerMessage,
} from "@tesroid/shared";
import { type ClientClock, type ClientTimerHandle, createBrowserClock } from "../ports.js";
import { isPrivateCandidate } from "./candidate-filter.js";
import { CarLogBuffer, currentNavigationType } from "./car-log.js";
import { type LinkStats, readLinkStats, type TransportRoute } from "./link-stats.js";
import type { RemoteTransportParams } from "./remote-params.js";
import { RpcQueue } from "./rpc-queue.js";
import type { RpcSender } from "./rtc-fetch.js";

const STUN: RTCIceServer[] = [{ urls: "stun:stun.cloudflare.com:3478" }];
const KEEPALIVE_MS = 10_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 10_000;
const DISCONNECTED_GRACE_MS = 5_000;

export { selectedRoute, type TransportRoute } from "./link-stats.js";

export interface RtcSessionDeps {
  readonly createWebSocket?: (url: string, protocols: string[]) => WebSocket;
  readonly createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
  readonly clock?: ClientClock;
  readonly onRouteChange?: (route: TransportRoute | null) => void;
  readonly onDeviceRevoked?: () => void;
  // Spec: docs/specs/12-webrtc-transport.md#2.11
  readonly carLog?: CarLogBuffer;
  readonly navigationType?: () => "navigate" | "reload" | "back_forward" | "prerender";
  // What the player shows, for car_stats (spec 12 §2.11).
  readonly playbackProbe?: () => { state: PlaybackStateKind; bufferedMs: number; fps: number };
}

const CAR_STATS_INTERVAL_MS = 30_000;
const PONG_LATE_MS = 25_000;

// Spec: docs/specs/12-webrtc-transport.md#2.2 / #2.8 / #2.9
export class RtcSession {
  private readonly clock: ClientClock;
  private readonly createWebSocket: (url: string, protocols: string[]) => WebSocket;
  private readonly createPeerConnection: (config: RTCConfiguration) => RTCPeerConnection;
  private readonly onRouteChange: (route: TransportRoute | null) => void;
  private readonly onDeviceRevoked: () => void;
  readonly carLog: CarLogBuffer;
  private readonly playbackProbe: RtcSessionDeps["playbackProbe"];
  private lastPongAtMs = 0;
  private pongLateNoted = false;
  private carStatsTimer: ReturnType<typeof setInterval> | null = null;
  private lastBytesReceived = 0;
  // Spec: docs/specs/12-webrtc-transport.md#2.11 — the home decides whether the car sends its record.
  private diagnosticsEnabled = false;
  private signal: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private rpcChannel: RTCDataChannel | null = null;
  private iceServers: RTCIceServer[] | null = null;
  private homePresent = false;
  private remoteDescriptionSet = false;
  private pendingCandidates: RTCIceCandidateInit[] = [];
  private mediaSeq = 0;
  private mediaChannels = new Set<RTCDataChannel>();
  private mediaWaiters: Array<(pc: RTCPeerConnection) => void> = [];
  private rpcSeq = 0;
  private readonly rpcQueue = new RpcQueue();
  private keepalive: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ClientTimerHandle | null = null;
  private disconnectedTimer: ClientTimerHandle | null = null;
  private reconnectDelayMs = RECONNECT_MIN_MS;
  private route: TransportRoute | null = null;
  private disposed = false;

  constructor(
    private readonly params: RemoteTransportParams,
    deps: RtcSessionDeps = {},
  ) {
    this.clock = deps.clock ?? createBrowserClock();
    this.createWebSocket =
      deps.createWebSocket ?? ((url, protocols) => new WebSocket(url, protocols));
    this.createPeerConnection =
      deps.createPeerConnection ?? ((config) => new RTCPeerConnection(config));
    this.onRouteChange = deps.onRouteChange ?? (() => {});
    this.onDeviceRevoked = deps.onDeviceRevoked ?? (() => {});
    this.carLog = deps.carLog ?? new CarLogBuffer();
    this.playbackProbe = deps.playbackProbe;
    this.carLog.record({
      event: "page_load",
      navigation: (deps.navigationType ?? currentNavigationType)(),
    });
  }

  connect(): void {
    globalThis.addEventListener?.("online", this.onOnline);
    globalThis.addEventListener?.("offline", this.onOffline);
    globalThis.document?.addEventListener?.("visibilitychange", this.onVisibility);
    this.openSignal();
  }

  dispose(): void {
    this.disposed = true;
    globalThis.removeEventListener?.("online", this.onOnline);
    globalThis.removeEventListener?.("offline", this.onOffline);
    globalThis.document?.removeEventListener?.("visibilitychange", this.onVisibility);
    if (this.reconnectTimer !== null) this.clock.clearTimeout(this.reconnectTimer);
    this.stopKeepalive();
    this.closePeer();
    this.rpcQueue.rejectAll();
    this.signal?.close(1000, "dispose");
  }

  openMediaChannel(): Promise<RTCDataChannel> {
    return new Promise((resolve) => {
      const create = (pc: RTCPeerConnection) => {
        this.mediaSeq += 1;
        const channel = pc.createDataChannel(`${DATACHANNEL_MEDIA_LABEL_PREFIX}${this.mediaSeq}`);
        this.mediaChannels.add(channel);
        resolve(channel);
      };
      if (this.pc !== null) create(this.pc);
      else this.mediaWaiters.push(create);
    });
  }

  readonly sendRpc: RpcSender = (request) => {
    this.rpcSeq += 1;
    const id = this.rpcSeq;
    const frames = fragmentMessage(encodeRpc({ id, ...request }));
    const response = new Promise<RpcResponse>((resolve, reject) => {
      this.rpcQueue.add(id, { method: request.method, frames, resolve, reject });
    });
    this.flushRpc();
    return { response, cancel: () => this.rpcQueue.cancel(id) };
  };

  private readonly onOffline = (): void => {
    this.noteCar({ event: "network", online: false });
  };

  private readonly onVisibility = (): void => {
    this.noteCar({ event: "visibility", hidden: globalThis.document?.hidden === true });
  };

  // Spec: docs/specs/12-webrtc-transport.md#2.11 — also used by the player for playback_stall.
  noteCar(body: Parameters<CarLogBuffer["record"]>[0]): void {
    this.carLog.record(body);
    this.flushCarLog();
  }

  private flushCarLog(): void {
    while (
      this.diagnosticsEnabled &&
      this.homePresent &&
      this.signal?.readyState === WebSocket.OPEN &&
      this.carLog.size > 0
    ) {
      this.signal.send(JSON.stringify({ type: "signal", data: { carLog: this.carLog.take() } }));
    }
  }

  private readonly onOnline = (): void => {
    this.noteCar({ event: "network", online: true });
    if (this.signal !== null || this.disposed) return;
    if (this.reconnectTimer !== null) this.clock.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.reconnectDelayMs = RECONNECT_MIN_MS;
    this.openSignal();
  };

  private openSignal(): void {
    if (this.disposed) return;
    const token = this.params.pairingToken;
    const protocols =
      token === null ? [SIGNAL_SUBPROTOCOL] : [SIGNAL_SUBPROTOCOL, carCredentialProtocol(token)];
    const ws = this.createWebSocket(this.params.signalUrl, protocols);
    this.signal = ws;
    ws.onopen = () => {
      this.noteCar({ event: "signal_open" });
      this.reconnectDelayMs = RECONNECT_MIN_MS;
      this.stopKeepalive();
      this.lastPongAtMs = this.clock.nowMs();
      this.pongLateNoted = false;
      this.keepalive = setInterval(() => {
        ws.send("ping");
        this.checkPong();
      }, KEEPALIVE_MS);
    };
    ws.onmessage = (event) => {
      if (event.data === "pong") {
        this.lastPongAtMs = this.clock.nowMs();
        this.pongLateNoted = false;
        return;
      }
      if (typeof event.data !== "string") return;
      try {
        this.onSignalMessage(JSON.parse(event.data) as SignalServerMessage);
      } catch {
        // the signaling Worker only sends JSON besides "pong"
      }
    };
    // The media path does not depend on signaling, so a healthy PeerConnection survives this.
    ws.onclose = (event) => {
      if (this.signal !== ws) return;
      this.signal = null;
      this.stopKeepalive();
      this.carLog.record({ event: "signal_close", code: event?.code ?? 1006 });
      if (event?.code === SignalCloseCode.DeviceRevoked) {
        this.closePeer();
        this.onDeviceRevoked();
        return;
      }
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.disposed) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(delay * 2, RECONNECT_MAX_MS);
    this.carLog.record({ event: "signal_retry", delayMs: delay });
    this.reconnectTimer = this.clock.setTimeout(() => {
      this.reconnectTimer = null;
      this.openSignal();
    }, delay);
  }

  // Spec: docs/specs/12-webrtc-transport.md#2.11 — records only; the socket is left as it is.
  private checkPong(): void {
    const sinceMs = this.clock.nowMs() - this.lastPongAtMs;
    if (sinceMs <= PONG_LATE_MS || this.pongLateNoted) return;
    this.pongLateNoted = true;
    this.noteCar({ event: "signal_pong_late", sinceMs: Math.round(sinceMs) });
  }

  // Spec: docs/specs/12-webrtc-transport.md#2.11
  private async sampleCarStats(pc: RTCPeerConnection): Promise<void> {
    const link = await readLinkStats(pc).catch(() => null);
    if (this.pc !== pc || link === null) return;
    const seconds = CAR_STATS_INTERVAL_MS / 1000;
    const recvKbps = Math.max(
      0,
      Math.round(((link.bytesReceived - this.lastBytesReceived) * 8) / 1000 / seconds),
    );
    this.lastBytesReceived = link.bytesReceived;
    const play = this.playbackProbe?.() ?? { state: "STANDBY", bufferedMs: 0, fps: 0 };
    this.noteCar({
      event: "car_stats",
      recvKbps,
      fps: Math.round(play.fps),
      bufferedMs: Math.round(play.bufferedMs),
      state: play.state,
      ...(link.rttMs !== undefined ? { rttMs: link.rttMs } : {}),
    });
  }

  private stopCarStats(): void {
    if (this.carStatsTimer !== null) clearInterval(this.carStatsTimer);
    this.carStatsTimer = null;
  }

  private stopKeepalive(): void {
    if (this.keepalive !== null) clearInterval(this.keepalive);
    this.keepalive = null;
  }

  private sendSignal(data: PeerSignal): void {
    if (this.signal?.readyState === WebSocket.OPEN) {
      this.signal.send(JSON.stringify({ type: "signal", data }));
    }
  }

  private isPeerHealthy(): boolean {
    const state = this.pc?.connectionState;
    return state === "new" || state === "connecting" || state === "connected";
  }

  private onSignalMessage(message: SignalServerMessage): void {
    switch (message.type) {
      case "welcome":
        this.homePresent = message.peer === "present";
        this.flushCarLog();
        this.signal?.send(JSON.stringify({ type: "turn-request" }));
        return;
      case "turn":
      case "turn-unavailable":
        this.iceServers = message.type === "turn" ? message.iceServers : STUN;
        if (this.homePresent && !this.isPeerHealthy()) {
          if (this.pc !== null) this.carLog.record({ event: "peer_rebuild", reason: "signal" });
          this.startPeer();
        }
        return;
      case "peer":
        this.homePresent = message.state === "joined";
        this.flushCarLog();
        if (this.homePresent && this.iceServers !== null) this.startPeer();
        else if (!this.homePresent) this.closePeer();
        return;
      case "signal": {
        const diagnostics = (message.data as { diagnostics?: unknown } | null)?.diagnostics;
        if (typeof diagnostics === "boolean") {
          this.diagnosticsEnabled = diagnostics;
          this.flushCarLog();
          return;
        }
        const signal = parsePeerSignal(message.data);
        if (signal) void this.onPeerSignal(signal);
        return;
      }
      case "peer-absent":
      case "car-device":
      case "device-revoked":
        return;
    }
  }

  private async onPeerSignal(signal: PeerSignal): Promise<void> {
    const pc = this.pc;
    if (pc === null) return;
    if ("sdp" in signal) {
      if (signal.sdp.type !== "answer") return;
      await pc.setRemoteDescription(signal.sdp);
      this.remoteDescriptionSet = true;
      const queued = this.pendingCandidates;
      this.pendingCandidates = [];
      for (const candidate of queued) await pc.addIceCandidate(candidate).catch(() => {});
      return;
    }
    // Cloudflare TURN refuses to relay to private addresses, and Chrome fails ICE early on such pairs.
    if (this.params.forceRelay && isPrivateCandidate(signal.candidate.candidate)) return;
    if (this.remoteDescriptionSet) await pc.addIceCandidate(signal.candidate).catch(() => {});
    else this.pendingCandidates.push(signal.candidate);
  }

  private startPeer(): void {
    this.closePeer();
    const pc = this.createPeerConnection({
      iceServers: this.iceServers ?? STUN,
      iceTransportPolicy: this.params.forceRelay ? "relay" : "all",
    });
    this.pc = pc;
    this.remoteDescriptionSet = false;
    pc.onicecandidate = (event) => {
      if (event.candidate) {
        const { candidate, sdpMid, sdpMLineIndex } = event.candidate.toJSON();
        if (candidate) {
          this.sendSignal({
            candidate: { candidate, sdpMid: sdpMid ?? null, sdpMLineIndex: sdpMLineIndex ?? null },
          });
        }
      }
    };
    pc.onconnectionstatechange = () => this.onConnectionState(pc);
    this.attachRpc(pc, pc.createDataChannel(DATACHANNEL_RPC_LABEL));
    const waiters = this.mediaWaiters;
    this.mediaWaiters = [];
    for (const create of waiters) create(pc);
    void pc
      .createOffer()
      .then((offer) => pc.setLocalDescription(offer))
      .then(() => {
        const local = pc.localDescription;
        if (local && this.pc === pc && local.type === "offer") {
          this.sendSignal({ sdp: { type: "offer", sdp: local.sdp } });
        }
      });
  }

  // Spec: docs/specs/12-webrtc-transport.md#2.8
  private onConnectionState(pc: RTCPeerConnection): void {
    if (this.pc !== pc) return;
    if (this.disconnectedTimer !== null) this.clock.clearTimeout(this.disconnectedTimer);
    this.disconnectedTimer = null;
    this.noteCar({ event: "peer_state", state: pc.connectionState });
    switch (pc.connectionState) {
      case "connected":
        void this.refreshRoute(pc);
        this.stopCarStats();
        this.lastBytesReceived = 0;
        this.carStatsTimer = setInterval(() => void this.sampleCarStats(pc), CAR_STATS_INTERVAL_MS);
        return;
      case "disconnected":
        this.disconnectedTimer = this.clock.setTimeout(() => {
          this.disconnectedTimer = null;
          if (this.pc === pc && pc.connectionState === "disconnected") {
            this.restartPeer("disconnected");
          }
        }, DISCONNECTED_GRACE_MS);
        return;
      case "failed":
        this.restartPeer("failed");
        return;
      default:
        return;
    }
  }

  private restartPeer(reason: "failed" | "disconnected"): void {
    this.carLog.record({ event: "peer_rebuild", reason });
    this.closePeer();
    if (this.homePresent && this.signal?.readyState === WebSocket.OPEN) this.startPeer();
  }

  private async refreshRoute(pc: RTCPeerConnection): Promise<void> {
    const link = await readLinkStats(pc).catch(() => null);
    if (this.pc === pc) this.setRoute(link?.route ?? null, link);
  }

  private setRoute(route: TransportRoute | null, link: LinkStats | null = null): void {
    if (route === this.route) return;
    this.route = route;
    if (route !== null) {
      this.noteCar({
        event: "route",
        route,
        ...(link?.local ? { local: link.local } : {}),
        ...(link?.remote ? { remote: link.remote } : {}),
        ...(link?.relayProtocol ? { relayProtocol: link.relayProtocol } : {}),
      });
    }
    this.onRouteChange(route);
  }

  private attachRpc(pc: RTCPeerConnection, channel: RTCDataChannel): void {
    this.rpcChannel = channel;
    channel.binaryType = "arraybuffer";
    const reassembler = new DataChannelReassembler();
    channel.onopen = () => {
      this.flushRpc();
      void this.refreshRoute(pc);
    };
    channel.onmessage = (event) => {
      if (!(event.data instanceof ArrayBuffer)) return;
      const frame = reassembler.push(new Uint8Array(event.data));
      if (frame?.kind !== "message") return;
      const response = decodeRpcResponse(frame.data);
      if (response !== null) this.rpcQueue.settle(response);
    };
  }

  private flushRpc(): void {
    const channel = this.rpcChannel;
    if (channel?.readyState !== "open") return;
    for (const frame of this.rpcQueue.takeUnsent()) channel.send(frame);
  }

  private closePeer(): void {
    const pc = this.pc;
    if (pc === null) return;
    this.pc = null;
    this.rpcChannel = null;
    this.stopCarStats();
    this.rpcQueue.channelLost();
    if (this.disconnectedTimer !== null) this.clock.clearTimeout(this.disconnectedTimer);
    this.disconnectedTimer = null;
    // Closing the connection alone does not fire "close" on its channels in every browser.
    for (const channel of this.mediaChannels) channel.close();
    this.mediaChannels = new Set();
    pc.close();
    this.setRoute(null);
  }
}
