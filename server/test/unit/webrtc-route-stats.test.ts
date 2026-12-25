import { describe, expect, it } from "vitest";
import type { WsSessionSink } from "../../src/interfaces/webrtc/channels.js";
import {
  describeRoute,
  HomePeer,
  type HomePeerTimers,
  type ServerPeerConnection,
  type SignalingLinkHandlers,
} from "../../src/interfaces/webrtc/home-peer.js";

class FakeTimers implements HomePeerTimers {
  private next = 1;
  readonly intervals = new Map<number, () => void>();
  setTimeout(): unknown {
    this.next += 1;
    return this.next;
  }
  clearTimeout(): void {}
  setInterval(cb: () => void): unknown {
    this.next += 1;
    this.intervals.set(this.next, cb);
    return this.next;
  }
  clearInterval(handle: unknown): void {
    this.intervals.delete(handle as number);
  }
  // Fires every live interval except the signaling keepalive (registered first).
  tickStats(): void {
    const [, ...stats] = [...this.intervals.values()];
    for (const cb of stats) cb();
  }
}

class FakePc implements ServerPeerConnection {
  stateCb: (state: string) => void = () => {};
  sent = 0;
  pair: { local: { type: string }; remote: { type: string } } | null = null;
  onLocalDescription(): void {}
  onLocalCandidate(): void {}
  onStateChange(cb: (state: string) => void): void {
    this.stateCb = cb;
  }
  onDataChannel(): void {}
  setRemoteDescription(): void {}
  addRemoteCandidate(): void {}
  close(): void {}
  getSelectedCandidatePair() {
    return this.pair;
  }
  rtt(): number {
    return 42;
  }
  bytesSent(): number {
    return this.sent;
  }
  bytesReceived(): number {
    return 0;
  }
}

const sink: WsSessionSink = {
  handleWsOpen: () => {},
  handleWsBinaryMessage: async () => {},
  handleWsClose: () => {},
};

function startPeer() {
  const timers = new FakeTimers();
  const pc = new FakePc();
  const logs: { phase: string; fields?: Readonly<Record<string, string | number>> }[] = [];
  let handlers: SignalingLinkHandlers | null = null;
  const peer = new HomePeer({
    connect: (h) => {
      handlers = h;
      return { send: () => {}, ping: () => {}, close: () => {} };
    },
    createPeerConnection: () => pc,
    sink,
    rpc: async (request) => ({ id: request.id, status: 404, headers: {}, body: "" }),
    log: (phase, fields) => logs.push({ phase, fields }),
    timers,
    diagnostics: true,
  });
  peer.start();
  handlers!.onOpen();
  handlers!.onMessage({ type: "signal", data: { sdp: { type: "offer", sdp: "v=0" } } });
  return { peer, pc, timers, logs, handlers: handlers! };
}

describe("仕様 12 AC-32 経路の記録", () => {
  it("どちらかが relay なら TURN、そうでなければ P2P を、候補の種類だけで記録する", () => {
    const { pc, logs } = startPeer();
    pc.pair = { local: { type: "host" }, remote: { type: "relay" } };
    pc.stateCb("connected");
    const route = logs.find((l) => l.phase === "peer_route");
    expect(route?.fields).toEqual({ route: "TURN", local: "host", remote: "relay" });
    expect(JSON.stringify(route)).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
    expect(describeRoute({ local: { type: "srflx" }, remote: { type: "srflx" } })?.route).toBe(
      "P2P",
    );
    expect(describeRoute(null)).toBeNull();
  });
});

describe("仕様 12 AC-33 回線の状態の定期記録", () => {
  it("30 秒ごとに rttMs と送受信量を記録し、閉じたあとは記録しない", () => {
    const { peer, pc, timers, logs, handlers } = startPeer();
    pc.pair = { local: { type: "relay" }, remote: { type: "relay" } };
    pc.stateCb("connected");
    pc.sent = 3_750_000;
    timers.tickStats();
    expect(logs.filter((l) => l.phase === "peer_stats").at(-1)?.fields).toEqual({
      rttMs: 42,
      sentKbps: 1000,
      receivedKbps: 0,
    });
    handlers.onMessage({ type: "peer", state: "left" });
    const before = logs.filter((l) => l.phase === "peer_stats").length;
    timers.tickStats();
    expect(logs.filter((l) => l.phase === "peer_stats").length).toBe(before);
    peer.dispose();
  });
});
