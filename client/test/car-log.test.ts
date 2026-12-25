import { afterEach, describe, expect, it, vi } from "vitest";
import { CarLogBuffer, PlaybackStallWatch } from "../src/transport/webrtc/car-log.js";
import { RtcSession } from "../src/transport/webrtc/rtc-session.js";

class FakeSocket {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  readonly sent: string[] = [];
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  deliver(message: object): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  carEvents(): Record<string, unknown>[] {
    return this.sent
      .filter((s) => s.startsWith("{"))
      .map((s) => JSON.parse(s) as { data?: { carLog?: Record<string, unknown>[] } })
      .flatMap((m) => m.data?.carLog ?? []);
  }
}

class FakePc {
  connectionState = "new";
  onconnectionstatechange: (() => void) | null = null;
  onicecandidate: unknown = null;
  localDescription = { type: "offer", sdp: "v=0" };
  bytesReceived = 0;
  createDataChannel() {
    return { readyState: "connecting", binaryType: "", close() {} };
  }
  async createOffer() {
    return { type: "offer", sdp: "v=0" };
  }
  async setLocalDescription() {}
  close() {}
  async getStats() {
    return new Map<string, Record<string, unknown>>([
      ["t", { type: "transport", selectedCandidatePairId: "p" }],
      [
        "p",
        {
          type: "candidate-pair",
          localCandidateId: "l",
          remoteCandidateId: "r",
          currentRoundTripTime: 0.071,
          bytesReceived: this.bytesReceived,
        },
      ],
      ["l", { type: "local-candidate", candidateType: "relay", relayProtocol: "tls" }],
      ["r", { type: "remote-candidate", candidateType: "srflx" }],
    ]);
  }
}

function startSession(options: { navigation?: "reload" | "navigate" } = {}) {
  const socket = new FakeSocket();
  const pc = new FakePc();
  const session = new RtcSession(
    { signalUrl: "wss://worker.example/ws", pairingToken: null, forceRelay: false },
    {
      createWebSocket: () => socket as unknown as WebSocket,
      createPeerConnection: () => pc as unknown as RTCPeerConnection,
      navigationType: () => options.navigation ?? "navigate",
      playbackProbe: () => ({ state: "LIVE", bufferedMs: 1234, fps: 30 }),
    },
  );
  session.connect();
  return { session, socket, pc };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("仕様 12 AC-34 車の画面の出来事の送信", () => {
  it("自宅ピアが在席してからまとめて送り、送った分は消える。不在のあいだはためる", () => {
    const { session, socket } = startSession();
    socket.open();
    session.noteCar({ event: "network", online: true });
    expect(socket.carEvents()).toEqual([]);
    expect(session.carLog.size).toBe(3);
    socket.deliver({ type: "welcome", role: "car", peer: "present" });
    expect(socket.carEvents()).toEqual([]);
    socket.deliver({ type: "signal", data: { diagnostics: true } });
    expect(socket.carEvents().map((e) => e.event)).toEqual(["page_load", "signal_open", "network"]);
    expect(session.carLog.size).toBe(0);
    session.dispose();
  });
});

describe("仕様 12 AC-35 ページの読み込み方の記録", () => {
  it("再読み込みで開いたページの最初の出来事は page_load / reload", () => {
    const { session } = startSession({ navigation: "reload" });
    const [first] = session.carLog.take();
    expect(first).toMatchObject({ event: "page_load", navigation: "reload", seq: 0 });
    session.dispose();
  });
});

describe("仕様 12 AC-37 車の出来事の上限", () => {
  it("201 件目でいちばん古い 1 件が捨てられ、200 件のまま", () => {
    const log = new CarLogBuffer();
    for (let i = 0; i < 201; i += 1) log.record({ event: "signal_open" });
    expect(log.size).toBe(200);
    expect(log.take()[0]?.seq).toBe(1);
  });
});

describe("仕様 12 AC-38 車側の状態と再生の止まりの記録", () => {
  it("描画が 2 秒以上止まると start、再開で durationMs 付きの end", () => {
    const events: Record<string, unknown>[] = [];
    const watch = new PlaybackStallWatch((e) => events.push(e as Record<string, unknown>));
    watch.frameRendered(0);
    watch.tick(1_000, "LIVE", 800, false);
    expect(events).toEqual([]);
    watch.tick(2_500, "CATCHUP", 600, false);
    watch.tick(3_000, "CATCHUP", 500, false);
    watch.frameRendered(3_000);
    expect(events).toEqual([
      { event: "playback_stall", phase: "start", bufferedMs: 600, state: "CATCHUP" },
      {
        event: "playback_stall",
        phase: "end",
        bufferedMs: 500,
        state: "CATCHUP",
        durationMs: 3_000,
      },
    ]);
  });

  it("静止画面の判定中や再生していない状態では止まりと数えない", () => {
    const events: unknown[] = [];
    const watch = new PlaybackStallWatch((e) => events.push(e));
    watch.frameRendered(0);
    watch.tick(5_000, "LIVE", 0, true);
    watch.tick(9_000, "BUFFER_HOLD", 0, false);
    expect(events).toEqual([]);
  });

  it("接続中は 30 秒ごとに car_stats を送り、経路の詳細も記録する", async () => {
    vi.useFakeTimers();
    const { session, socket, pc } = startSession();
    socket.open();
    socket.deliver({ type: "welcome", role: "car", peer: "present" });
    socket.deliver({ type: "signal", data: { diagnostics: true } });
    socket.deliver({ type: "turn-unavailable" });
    pc.connectionState = "connected";
    pc.onconnectionstatechange?.();
    await vi.advanceTimersByTimeAsync(10);
    pc.bytesReceived = 3_750_000;
    await vi.advanceTimersByTimeAsync(30_000);
    const events = socket.carEvents();
    expect(events.find((e) => e.event === "route")).toMatchObject({
      route: "TURN",
      local: "relay",
      remote: "srflx",
      relayProtocol: "tls",
    });
    expect(events.find((e) => e.event === "car_stats")).toMatchObject({
      rttMs: 71,
      recvKbps: 1000,
      fps: 30,
      bufferedMs: 1234,
      state: "LIVE",
    });
    session.dispose();
  });
});

describe("仕様 12 AC-39 シグナリングの応答の遅れの記録", () => {
  it("pong が 25 秒を超えて届かないと 1 回だけ記録し、接続は閉じない", async () => {
    vi.useFakeTimers();
    const { session, socket } = startSession();
    socket.open();
    socket.deliver({ type: "welcome", role: "car", peer: "absent" });
    await vi.advanceTimersByTimeAsync(60_000);
    const late = session.carLog.take().filter((e) => e.event === "signal_pong_late");
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({ event: "signal_pong_late" });
    expect((late[0] as { sinceMs: number }).sinceMs).toBeGreaterThan(25_000);
    expect(socket.readyState).toBe(1);
    session.dispose();
  });
});

describe("仕様 12 AC-41 記録の有効・無効", () => {
  it("自宅が diagnostics: false を送ると、車の画面は出来事を送らない", () => {
    const { session, socket } = startSession();
    socket.open();
    socket.deliver({ type: "welcome", role: "car", peer: "present" });
    socket.deliver({ type: "signal", data: { diagnostics: false } });
    session.noteCar({ event: "network", online: false });
    expect(socket.carEvents()).toEqual([]);
    expect(session.carLog.size).toBeGreaterThan(0);
    session.dispose();
  });
});
