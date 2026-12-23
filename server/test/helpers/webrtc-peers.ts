import {
  type DataChannelFrame,
  DataChannelReassembler,
  fragmentMessage,
  type SignalServerMessage,
} from "@tesroid/shared";
import nodeDataChannel, { type DataChannel, type PeerConnection } from "node-datachannel";
import type { ServerDataChannel } from "../../src/interfaces/webrtc/channels.js";
import type {
  SignalingConnector,
  SignalingLinkHandlers,
} from "../../src/interfaces/webrtc/home-peer.js";

export async function waitFor<T>(probe: () => T | undefined, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function toBytes(message: string | ArrayBuffer | Buffer): Uint8Array | null {
  if (typeof message === "string") return null;
  return message instanceof Uint8Array ? message : new Uint8Array(message);
}

export class CarChannel {
  readonly frames: DataChannelFrame[] = [];
  private readonly reassembler = new DataChannelReassembler();
  closedByPeer = false;

  constructor(readonly dc: DataChannel) {
    dc.onMessage((message) => {
      const bytes = toBytes(message);
      if (bytes === null) return;
      const frame = this.reassembler.push(bytes);
      if (frame !== null) this.frames.push(frame);
    });
    dc.onClosed(() => {
      this.closedByPeer = true;
    });
  }

  async opened(): Promise<void> {
    await waitFor(() => (this.dc.isOpen() ? true : undefined));
  }

  send(payload: Uint8Array): void {
    for (const frame of fragmentMessage(payload)) this.dc.sendMessageBinary(frame);
  }

  async nextMessage(match: (data: Uint8Array) => boolean = () => true): Promise<Uint8Array> {
    const frame = await waitFor(() =>
      this.frames.find((f) => f.kind === "message" && match(f.data)),
    );
    this.frames.splice(this.frames.indexOf(frame), 1);
    if (frame.kind !== "message") throw new Error("unreachable");
    return frame.data;
  }

  async nextClose(): Promise<{ code: number; reason: string }> {
    const frame = await waitFor(() => this.frames.find((f) => f.kind === "close"));
    if (frame.kind !== "close") throw new Error("unreachable");
    return { code: frame.code, reason: frame.reason };
  }
}

export interface PeerPair {
  readonly car: PeerConnection;
  readonly home: PeerConnection;
  homeChannel(label: string): Promise<ServerDataChannel & { getLabel(): string }>;
  close(): void;
}

// Two real libdatachannel peers in one process, linked without a signaling server.
export function connectPeerPair(): PeerPair {
  const car = new nodeDataChannel.PeerConnection("test-car", { iceServers: [] });
  const home = new nodeDataChannel.PeerConnection("test-home", { iceServers: [] });
  const homeChannels: DataChannel[] = [];
  car.onLocalDescription((sdp, type) => home.setRemoteDescription(sdp, type));
  home.onLocalDescription((sdp, type) => car.setRemoteDescription(sdp, type));
  car.onLocalCandidate((candidate, mid) => home.addRemoteCandidate(candidate, mid));
  home.onLocalCandidate((candidate, mid) => car.addRemoteCandidate(candidate, mid));
  home.onDataChannel((dc) => homeChannels.push(dc));
  return {
    car,
    home,
    homeChannel: (label) => waitFor(() => homeChannels.find((dc) => dc.getLabel() === label)),
    close: () => {
      car.close();
      home.close();
    },
  };
}

// Stands in for the signaling Worker: an external network boundary.
export class FakeSignalingHub {
  private home: SignalingLinkHandlers | null = null;
  private readonly car: PeerConnection;
  readonly sentByHome: object[] = [];

  constructor() {
    this.car = new nodeDataChannel.PeerConnection("hub-car", { iceServers: [] });
    this.car.onLocalDescription((sdp, type) =>
      this.toHome({ type: "signal", data: { sdp: { type, sdp } } }),
    );
    this.car.onLocalCandidate((candidate, mid) =>
      this.toHome({
        type: "signal",
        data: { candidate: { candidate, sdpMid: mid, sdpMLineIndex: null } },
      }),
    );
  }

  readonly connector: SignalingConnector = (handlers) => {
    this.home = handlers;
    queueMicrotask(() => {
      handlers.onOpen();
      handlers.onMessage({ type: "welcome", role: "home", peer: "present" });
    });
    return {
      send: (message) => this.fromHome(message),
      ping: () => {},
      close: () => {},
    };
  };

  // Delivers a Worker message to the home peer, e.g. car-device (spec 11 §2.8).
  deliver(message: SignalServerMessage): void {
    this.toHome(message);
  }

  openCarChannel(label: string): CarChannel {
    return new CarChannel(this.car.createDataChannel(label));
  }

  close(): void {
    this.car.close();
  }

  private toHome(message: SignalServerMessage): void {
    this.home?.onMessage(message);
  }

  private fromHome(message: object): void {
    this.sentByHome.push(message);
    const m = message as {
      type?: string;
      data?: {
        sdp?: { type: string; sdp: string };
        candidate?: { candidate: string; sdpMid: string | null };
      };
    };
    if (m.type === "turn-request") {
      this.toHome({ type: "turn-unavailable" });
    } else if (m.type === "signal" && m.data?.sdp) {
      this.car.setRemoteDescription(m.data.sdp.sdp, m.data.sdp.type as "answer");
    } else if (m.type === "signal" && m.data?.candidate) {
      this.car.addRemoteCandidate(m.data.candidate.candidate, m.data.candidate.sdpMid ?? "0");
    }
  }
}
