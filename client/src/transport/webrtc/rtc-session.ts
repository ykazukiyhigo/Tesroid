import {
  carCredentialProtocol,
  DATACHANNEL_MEDIA_LABEL_PREFIX,
  DATACHANNEL_RPC_LABEL,
  DataChannelReassembler,
  decodeRpcResponse,
  encodeRpc,
  fragmentMessage,
  type PeerSignal,
  parsePeerSignal,
  type RpcResponse,
  SIGNAL_SUBPROTOCOL,
  type SignalServerMessage,
} from "@tesroid/shared";
import { type ClientClock, type ClientTimerHandle, createBrowserClock } from "../ports.js";
import type { RemoteTransportParams } from "./remote-params.js";
import type { RpcSender } from "./rtc-fetch.js";

const STUN: RTCIceServer[] = [{ urls: "stun:stun.cloudflare.com:3478" }];
const KEEPALIVE_MS = 10_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

export interface RtcSessionDeps {
  readonly createWebSocket?: (url: string, protocols: string[]) => WebSocket;
  readonly createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
  readonly clock?: ClientClock;
}

type PendingRpc = { resolve(res: RpcResponse): void; reject(error: Error): void };

// Spec: docs/specs/12-webrtc-transport.md#2.2
export class RtcSession {
  private readonly clock: ClientClock;
  private readonly createWebSocket: (url: string, protocols: string[]) => WebSocket;
  private readonly createPeerConnection: (config: RTCConfiguration) => RTCPeerConnection;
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
  private readonly rpcPending = new Map<number, PendingRpc>();
  private rpcOutbox: Uint8Array<ArrayBuffer>[] = [];
  private keepalive: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ClientTimerHandle | null = null;
  private reconnectDelayMs = RECONNECT_MIN_MS;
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
  }

  connect(): void {
    this.openSignal();
  }

  dispose(): void {
    this.disposed = true;
    if (this.reconnectTimer !== null) this.clock.clearTimeout(this.reconnectTimer);
    this.stopKeepalive();
    this.closePeer();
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
    const response = new Promise<RpcResponse>((resolve, reject) => {
      this.rpcPending.set(id, { resolve, reject });
    });
    for (const frame of fragmentMessage(encodeRpc({ id, ...request }))) this.rpcSend(frame);
    return { response, cancel: () => this.rpcPending.delete(id) };
  };

  private openSignal(): void {
    if (this.disposed) return;
    const ws = this.createWebSocket(this.params.signalUrl, [
      SIGNAL_SUBPROTOCOL,
      carCredentialProtocol(this.params.pairingToken),
    ]);
    this.signal = ws;
    ws.onopen = () => {
      this.reconnectDelayMs = RECONNECT_MIN_MS;
      this.stopKeepalive();
      this.keepalive = setInterval(() => ws.send("ping"), KEEPALIVE_MS);
    };
    ws.onmessage = (event) => {
      if (typeof event.data !== "string" || event.data === "pong") return;
      try {
        this.onSignalMessage(JSON.parse(event.data) as SignalServerMessage);
      } catch {
        // the signaling Worker only sends JSON besides "pong"
      }
    };
    ws.onclose = () => {
      if (this.signal !== ws) return;
      this.signal = null;
      this.stopKeepalive();
      this.closePeer();
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.disposed) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(delay * 2, RECONNECT_MAX_MS);
    this.reconnectTimer = this.clock.setTimeout(() => {
      this.reconnectTimer = null;
      this.openSignal();
    }, delay);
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

  private onSignalMessage(message: SignalServerMessage): void {
    switch (message.type) {
      case "welcome":
        this.homePresent = message.peer === "present";
        this.signal?.send(JSON.stringify({ type: "turn-request" }));
        return;
      case "turn":
        this.iceServers = message.iceServers;
        if (this.homePresent) this.startPeer();
        return;
      case "turn-unavailable":
        this.iceServers = STUN;
        if (this.homePresent) this.startPeer();
        return;
      case "peer":
        this.homePresent = message.state === "joined";
        if (this.homePresent && this.iceServers !== null) this.startPeer();
        else if (!this.homePresent) this.closePeer();
        return;
      case "signal": {
        const signal = parsePeerSignal(message.data);
        if (signal) void this.onPeerSignal(signal);
        return;
      }
      case "peer-absent":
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
    if (this.remoteDescriptionSet) await pc.addIceCandidate(signal.candidate).catch(() => {});
    else this.pendingCandidates.push(signal.candidate);
  }

  private startPeer(): void {
    this.closePeer();
    const pc = this.createPeerConnection({ iceServers: this.iceServers ?? STUN });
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
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" && this.pc === pc && this.homePresent) this.startPeer();
    };
    this.attachRpc(pc.createDataChannel(DATACHANNEL_RPC_LABEL));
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

  private attachRpc(channel: RTCDataChannel): void {
    this.rpcChannel = channel;
    channel.binaryType = "arraybuffer";
    const reassembler = new DataChannelReassembler();
    channel.onopen = () => {
      const outbox = this.rpcOutbox;
      this.rpcOutbox = [];
      for (const frame of outbox) channel.send(frame);
    };
    channel.onmessage = (event) => {
      if (!(event.data instanceof ArrayBuffer)) return;
      const frame = reassembler.push(new Uint8Array(event.data));
      if (frame?.kind !== "message") return;
      const response = decodeRpcResponse(frame.data);
      if (response === null) return;
      this.rpcPending.get(response.id)?.resolve(response);
      this.rpcPending.delete(response.id);
    };
  }

  private rpcSend(frame: Uint8Array<ArrayBuffer>): void {
    if (this.rpcChannel?.readyState === "open") this.rpcChannel.send(frame);
    else this.rpcOutbox.push(frame);
  }

  private closePeer(): void {
    const pc = this.pc;
    if (pc === null) return;
    this.pc = null;
    this.rpcChannel = null;
    this.rpcOutbox = [];
    for (const pending of this.rpcPending.values()) {
      pending.reject(new TypeError("Failed to fetch: WebRTC peer connection closed"));
    }
    this.rpcPending.clear();
    // Closing the connection alone does not fire "close" on its channels in every browser.
    for (const channel of this.mediaChannels) channel.close();
    this.mediaChannels = new Set();
    pc.close();
  }
}
