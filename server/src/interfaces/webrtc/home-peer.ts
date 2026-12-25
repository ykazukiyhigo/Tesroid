import {
  CAR_LOG_MAX_PER_MINUTE,
  type CarEvent,
  DATACHANNEL_MEDIA_LABEL_PREFIX,
  DATACHANNEL_RPC_LABEL,
  type PeerSignal,
  parseCarLog,
  parsePeerSignal,
  type SignalIceServer,
  type SignalServerMessage,
} from "@tesroid/shared";
import type { RemoteDevice } from "../../domains/session/ports.js";
import {
  attachMediaChannel,
  attachRpcChannel,
  type RpcHandler,
  type ServerDataChannel,
  type WsSessionSink,
} from "./channels.js";

export interface ServerIceServer {
  readonly hostname: string;
  readonly port: number;
  readonly username?: string;
  readonly password?: string;
  readonly relayType?: "TurnUdp" | "TurnTcp" | "TurnTls";
}

export interface ServerPeerConnection {
  onLocalDescription(cb: (sdp: string, type: string) => void): void;
  onLocalCandidate(cb: (candidate: string, mid: string) => void): void;
  onStateChange(cb: (state: string) => void): void;
  onDataChannel(cb: (channel: ServerDataChannel & { getLabel(): string }) => void): void;
  setRemoteDescription(sdp: string, type: "offer"): void;
  addRemoteCandidate(candidate: string, mid: string): void;
  close(): void;
  // Spec: docs/specs/12-webrtc-transport.md#2.2 — optional so test doubles can omit them.
  getSelectedCandidatePair?(): {
    local: { type: string; transportType?: string };
    remote: { type: string };
  } | null;
  rtt?(): number;
  bytesSent?(): number;
  bytesReceived?(): number;
}

const STATS_INTERVAL_MS = 30_000;

// Spec: docs/specs/12-webrtc-transport.md#2.2 — candidate types only, never addresses.
export function describeRoute(
  pair:
    | { local: { type: string; transportType?: string }; remote: { type: string } }
    | null
    | undefined,
): { route: "TURN" | "P2P"; local: string; remote: string; transport?: "udp" | "tcp" } | null {
  if (!pair) return null;
  const local = pair.local.type;
  const remote = pair.remote.type;
  const transportType = pair.local.transportType?.toLowerCase();
  return {
    route: local === "relay" || remote === "relay" ? "TURN" : "P2P",
    local,
    remote,
    ...(transportType === undefined
      ? {}
      : { transport: transportType.includes("tcp") ? "tcp" : "udp" }),
  };
}

const CAR_LOG_WINDOW_MS = 60_000;

export type PeerConnectionFactory = (
  iceServers: readonly (string | ServerIceServer)[],
) => ServerPeerConnection;

export interface SignalingLink {
  send(message: object): void;
  ping(): void;
  close(): void;
}

export interface SignalingLinkHandlers {
  onOpen(): void;
  onMessage(message: SignalServerMessage): void;
  onClose(): void;
}

export type SignalingConnector = (handlers: SignalingLinkHandlers) => SignalingLink;

export interface HomePeerTimers {
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(cb: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface HomePeerDeps {
  readonly connect: SignalingConnector;
  readonly createPeerConnection: PeerConnectionFactory;
  readonly sink: WsSessionSink;
  readonly rpc: RpcHandler;
  readonly log: (phase: string, fields?: Readonly<Record<string, string | number>>) => void;
  readonly timers?: HomePeerTimers;
  // Spec: docs/specs/12-webrtc-transport.md#2.10
  readonly onDeviceRevoked?: (deviceId: string) => void;
  // Spec: docs/specs/12-webrtc-transport.md#2.11 — car_event and peer_stats; off by default.
  readonly diagnostics?: boolean;
}

const STUN_ONLY: readonly string[] = ["stun:stun.cloudflare.com:3478"];
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const KEEPALIVE_MS = 10_000;

const defaultTimers: HomePeerTimers = {
  setTimeout: (cb, ms) => setTimeout(cb, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  setInterval: (cb, ms) => setInterval(cb, ms),
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
};

// Spec: docs/specs/12-webrtc-transport.md#2.2
export function toServerIceServers(
  servers: readonly SignalIceServer[],
): (string | ServerIceServer)[] {
  const out: (string | ServerIceServer)[] = [];
  for (const server of servers) {
    for (const url of [server.urls].flat()) {
      const stun = /^stun:([^:?]+):(\d+)$/.exec(url);
      if (stun) {
        out.push(url);
        continue;
      }
      // libjuice relays over UDP only; the in-car side carries the TCP/TLS fallbacks.
      const turn = /^turn:([^:?]+):(\d+)\?transport=udp$/.exec(url);
      if (turn?.[1] && turn[2] && server.username && server.credential) {
        out.push({
          hostname: turn[1],
          port: Number(turn[2]),
          username: server.username,
          password: server.credential,
          relayType: "TurnUdp",
        });
      }
    }
  }
  return out;
}

// Spec: docs/specs/12-webrtc-transport.md#2.2
export class HomePeer {
  private readonly timers: HomePeerTimers;
  private link: SignalingLink | null = null;
  private iceServers: readonly (string | ServerIceServer)[] = STUN_ONLY;
  private peer: {
    pc: ServerPeerConnection;
    closeMedia: Set<() => void>;
    remoteSet: boolean;
    device: RemoteDevice | null;
    stats: unknown;
  } | null = null;
  private carDevice: RemoteDevice | null = null;
  private carLogWindow = { startMs: 0, count: 0 };
  private pendingCandidates: { candidate: string; mid: string }[] = [];
  private reconnectDelayMs = RECONNECT_MIN_MS;
  private reconnectTimer: unknown = null;
  private keepalive: unknown = null;
  private mediaSeq = 0;
  private disposed = false;

  constructor(private readonly deps: HomePeerDeps) {
    this.timers = deps.timers ?? defaultTimers;
  }

  start(): void {
    this.openLink();
  }

  dispose(): void {
    this.disposed = true;
    if (this.reconnectTimer !== null) this.timers.clearTimeout(this.reconnectTimer);
    this.stopKeepalive();
    this.closePeer();
    this.link?.close();
    this.link = null;
  }

  private openLink(): void {
    if (this.disposed) return;
    this.link = this.deps.connect({
      onOpen: () => {
        this.reconnectDelayMs = RECONNECT_MIN_MS;
        this.startKeepalive();
        this.deps.log("signal_open");
      },
      onMessage: (message) => this.onSignalMessage(message),
      onClose: () => {
        this.stopKeepalive();
        this.link = null;
        this.scheduleReconnect();
      },
    });
  }

  private scheduleReconnect(): void {
    if (this.disposed) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, RECONNECT_MAX_MS);
    this.deps.log("signal_reconnect", { delayMs: delay });
    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = null;
      this.openLink();
    }, delay);
  }

  private startKeepalive(): void {
    this.stopKeepalive();
    this.keepalive = this.timers.setInterval(() => this.link?.ping(), KEEPALIVE_MS);
  }

  private stopKeepalive(): void {
    if (this.keepalive !== null) this.timers.clearInterval(this.keepalive);
    this.keepalive = null;
  }

  private onSignalMessage(message: SignalServerMessage): void {
    switch (message.type) {
      case "welcome":
        this.link?.send({ type: "turn-request" });
        if (message.peer === "present") this.announceDiagnostics();
        return;
      case "turn":
        this.iceServers = toServerIceServers(message.iceServers);
        return;
      case "turn-unavailable":
        this.iceServers = STUN_ONLY;
        return;
      case "peer":
        if (message.state === "joined") this.announceDiagnostics();
        if (message.state === "left") {
          this.carDevice = null;
          this.closePeer();
        }
        return;
      case "car-device":
        this.carDevice = message.device;
        // A pinless change applies to media channels opened later on the same connection.
        if (this.peer && this.peer.device?.id === message.device?.id) {
          this.peer.device = message.device;
        }
        return;
      case "device-revoked":
        this.deps.onDeviceRevoked?.(message.id);
        if (this.carDevice?.id === message.id || this.peer?.device?.id === message.id) {
          this.carDevice = null;
          this.closePeer();
        }
        return;
      case "signal": {
        const carLog = parseCarLog(message.data);
        if (carLog !== null) {
          if (this.deps.diagnostics === true) this.recordCarLog(carLog);
          return;
        }
        const signal = parsePeerSignal(message.data);
        if (signal) this.onPeerSignal(signal);
        return;
      }
      case "peer-absent":
        return;
    }
  }

  private onPeerSignal(signal: PeerSignal): void {
    if ("sdp" in signal) {
      if (signal.sdp.type === "offer") this.acceptOffer(signal.sdp.sdp);
      return;
    }
    const { candidate, sdpMid } = signal.candidate;
    const entry = { candidate, mid: sdpMid ?? "0" };
    if (this.peer?.remoteSet) this.addCandidate(entry);
    else this.pendingCandidates.push(entry);
  }

  private acceptOffer(sdp: string): void {
    this.closePeer();
    const pc = this.deps.createPeerConnection(this.iceServers);
    const peer = {
      pc,
      closeMedia: new Set<() => void>(),
      remoteSet: false,
      device: this.carDevice,
      stats: null as unknown,
    };
    this.peer = peer;
    pc.onLocalDescription((localSdp, type) => {
      this.link?.send({ type: "signal", data: { sdp: { type, sdp: localSdp } } });
    });
    pc.onLocalCandidate((candidate, mid) => {
      this.link?.send({
        type: "signal",
        data: { candidate: { candidate, sdpMid: mid, sdpMLineIndex: null } },
      });
    });
    pc.onStateChange((state) => {
      this.deps.log("peer_state", { state });
      if (state === "connected" && this.peer === peer) this.startStats(peer);
      if ((state === "failed" || state === "closed") && this.peer === peer) this.closePeer();
    });
    pc.onDataChannel((channel) => this.attachChannel(peer, channel));
    pc.setRemoteDescription(sdp, "offer");
    peer.remoteSet = true;
    const queued = this.pendingCandidates;
    this.pendingCandidates = [];
    for (const entry of queued) this.addCandidate(entry);
  }

  private attachChannel(
    peer: NonNullable<HomePeer["peer"]>,
    channel: ServerDataChannel & { getLabel(): string },
  ): void {
    const label = channel.getLabel();
    const onError = (phase: string, error: unknown) =>
      this.deps.log("channel_error", {
        channelPhase: phase,
        message: error instanceof Error ? error.message : String(error),
      });
    if (label === DATACHANNEL_RPC_LABEL) {
      attachRpcChannel(channel, this.deps.rpc, onError);
      return;
    }
    if (label.startsWith(DATACHANNEL_MEDIA_LABEL_PREFIX)) {
      this.mediaSeq += 1;
      const finish = attachMediaChannel(
        `rtc-${this.mediaSeq}`,
        channel,
        this.deps.sink,
        onError,
        peer.device,
      );
      peer.closeMedia.add(finish);
      return;
    }
    channel.close();
  }

  // Spec: docs/specs/12-webrtc-transport.md#2.11 — tells the car whether to send its record.
  private announceDiagnostics(): void {
    this.link?.send({ type: "signal", data: { diagnostics: this.deps.diagnostics === true } });
  }

  // Spec: docs/specs/12-webrtc-transport.md#2.11 — sanitized by parseCarLog, rate-limited here.
  private recordCarLog(events: readonly CarEvent[]): void {
    const nowMs = Date.now();
    if (nowMs - this.carLogWindow.startMs > CAR_LOG_WINDOW_MS) {
      this.carLogWindow = { startMs: nowMs, count: 0 };
    }
    for (const { event, ...fields } of events) {
      if (this.carLogWindow.count >= CAR_LOG_MAX_PER_MINUTE) return;
      this.carLogWindow.count += 1;
      // The car's own clock and sequence; "at" stays the home's time of logging.
      const { at, seq, ...rest } = fields;
      this.deps.log("car_event", { carEvent: event, carAt: at, carSeq: seq, ...flatten(rest) });
    }
  }

  // Spec: docs/specs/12-webrtc-transport.md#2.2
  private startStats(peer: NonNullable<HomePeer["peer"]>): void {
    const route = describeRoute(peer.pc.getSelectedCandidatePair?.());
    if (route) this.deps.log("peer_route", route);
    if (peer.stats !== null) this.timers.clearInterval(peer.stats);
    peer.stats = null;
    if (this.deps.diagnostics !== true) return;
    let lastSent = peer.pc.bytesSent?.() ?? 0;
    let lastReceived = peer.pc.bytesReceived?.() ?? 0;
    peer.stats = this.timers.setInterval(() => {
      const fields: Record<string, number> = {};
      const rtt = peer.pc.rtt?.();
      if (typeof rtt === "number" && rtt >= 0) fields.rttMs = Math.round(rtt);
      const sent = peer.pc.bytesSent?.() ?? 0;
      const received = peer.pc.bytesReceived?.() ?? 0;
      const seconds = STATS_INTERVAL_MS / 1000;
      fields.sentKbps = Math.round(((sent - lastSent) * 8) / 1000 / seconds);
      fields.receivedKbps = Math.round(((received - lastReceived) * 8) / 1000 / seconds);
      lastSent = sent;
      lastReceived = received;
      this.deps.log("peer_stats", fields);
    }, STATS_INTERVAL_MS);
  }

  private addCandidate(entry: { candidate: string; mid: string }): void {
    try {
      this.peer?.pc.addRemoteCandidate(entry.candidate, entry.mid);
    } catch {
      // Candidate strings carry IP addresses, which must not reach the logs.
      this.deps.log("candidate_rejected");
    }
  }

  private closePeer(): void {
    const peer = this.peer;
    if (peer === null) return;
    this.peer = null;
    this.pendingCandidates = [];
    if (peer.stats !== null) this.timers.clearInterval(peer.stats);
    for (const finish of peer.closeMedia) finish();
    try {
      peer.pc.close();
    } catch {
      // the native connection may already be torn down
    }
  }
}

function flatten(fields: Readonly<Record<string, unknown>>): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "string" || typeof value === "number") out[key] = value;
    else if (typeof value === "boolean") out[key] = String(value);
  }
  return out;
}
