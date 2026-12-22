import {
  DATACHANNEL_RPC_TIMEOUT_MS,
  encodeCloseFrame,
  fragmentMessage,
  type RpcResponse,
} from "@tesroid/shared";
import { describe, expect, it } from "vitest";
import {
  type ClientDataChannel,
  createDataChannelFetch,
  DataChannelWebSocket,
  isPrivateCandidate,
  parseRemoteTransportParams,
  RpcQueue,
  type RpcSender,
} from "../src/transport/index.js";
import { FakeClock } from "./helpers/ui-harness.js";

type Handler<K extends "onopen" | "onmessage" | "onclose"> = NonNullable<ClientDataChannel[K]>;

// Stands in for the browser's RTCDataChannel (an external I/O boundary).
class FakeDataChannel implements ClientDataChannel {
  binaryType: BinaryType = "blob";
  readyState: RTCDataChannelState = "connecting";
  readonly sent: unknown[] = [];
  onopen: ClientDataChannel["onopen"] = null;
  onmessage: ClientDataChannel["onmessage"] = null;
  onclose: ClientDataChannel["onclose"] = null;

  send(data: string | Blob | ArrayBuffer | ArrayBufferView<ArrayBuffer>): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    queueMicrotask(() => this.fire("onclose", new Event("close")));
  }

  open(): void {
    this.readyState = "open";
    this.fire("onopen", new Event("open"));
  }

  deliver(frame: Uint8Array): void {
    const data = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
    this.fire("onmessage", new MessageEvent("message", { data }));
  }

  private fire<K extends "onopen" | "onmessage" | "onclose">(key: K, event: Event): void {
    const handler = this[key] as Handler<K> | null;
    (handler as ((this: unknown, ev: Event) => void) | null)?.call(this, event);
  }
}

async function flush(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
}

const page = (hash: string, protocol = "https:", host = "worker.example") => ({
  protocol,
  host,
  hash,
});

describe("仕様 12 AC-11 経路の選択", () => {
  it("pair が無ければ WebRTC 経路を使わない", () => {
    expect(parseRemoteTransportParams(page("#signal=wss%3A%2F%2Fsignal.example%2Fws"))).toBeNull();
    expect(parseRemoteTransportParams(page(""))).toBeNull();
    expect(parseRemoteTransportParams(page("#pair=bad%20token"))).toBeNull();
  });
});

describe("仕様 12 AC-24 Worker 配信時の Cookie 認証", () => {
  it("印があれば pair なしでも、同じオリジンにトークンなしで接続する", () => {
    expect(parseRemoteTransportParams(page(""), true)).toEqual({
      signalUrl: "wss://worker.example/ws",
      pairingToken: null,
      forceRelay: false,
    });
    expect(parseRemoteTransportParams(page("#relay=1"), true)?.forceRelay).toBe(true);
  });
});

describe("仕様 12 AC-17 同一オリジンのシグナリング", () => {
  it("pair だけなら、ページと同じオリジンの /ws（https なら wss）に接続する", () => {
    expect(parseRemoteTransportParams(page("#pair=abc123"))).toEqual({
      signalUrl: "wss://worker.example/ws",
      pairingToken: "abc123",
      forceRelay: false,
    });
    expect(
      parseRemoteTransportParams(
        page("#signal=wss%3A%2F%2Fsignal.example%2Fws&pair=abc123", "http:", "127.0.0.1:18090"),
      )?.signalUrl,
    ).toBe("wss://signal.example/ws");
  });
});

describe("仕様 12 AC-18 TURN 強制", () => {
  it("relay=1 なら TURN 中継だけを使う設定になる", () => {
    expect(parseRemoteTransportParams(page("#pair=abc123&relay=1"))?.forceRelay).toBe(true);
    expect(parseRemoteTransportParams(page("#pair=abc123&relay=0"))?.forceRelay).toBe(false);
  });
});

describe("仕様 12 AC-14 クローズ通知の WebSocketLike への反映", () => {
  it("code=4009 のクローズ通知で onclose が同じ code と reason で 1 回だけ発火する", async () => {
    const channel = new FakeDataChannel();
    const socket = new DataChannelWebSocket(Promise.resolve(channel));
    const closes: { code: number; reason: string }[] = [];
    socket.onclose = (event) => closes.push({ code: event.code, reason: event.reason });
    await flush();
    channel.open();

    const message = new Uint8Array(40 * 1024).fill(7);
    const received: Uint8Array[] = [];
    socket.onmessage = (event) => received.push(new Uint8Array(event.data as ArrayBuffer));
    for (const frame of fragmentMessage(message)) channel.deliver(frame);
    expect(received).toEqual([message]);

    channel.deliver(encodeCloseFrame(4009, "reason"));
    await flush();
    expect(closes).toEqual([{ code: 4009, reason: "reason" }]);
  });
});

function fakeSender(respond: (request: Parameters<RpcSender>[0]) => RpcResponse | null): RpcSender {
  return (request) => {
    const response = respond(request);
    return {
      response: response === null ? new Promise<RpcResponse>(() => {}) : Promise.resolve(response),
      cancel: () => {},
    };
  };
}

describe("仕様 12 AC-15 FetchLike の応答変換", () => {
  it("status 200 と JSON 本文の応答が同じ status と本文の Response になる", async () => {
    const seen: Parameters<RpcSender>[0][] = [];
    const fetchLike = createDataChannelFetch(
      fakeSender((request) => {
        seen.push(request);
        return {
          id: 1,
          status: 200,
          headers: { "content-type": "application/json" },
          body: '{"ok":true}',
        };
      }),
      new FakeClock(),
    );
    const res = await fetchLike("/api/status", { headers: { Authorization: "Bearer t" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(seen[0]).toMatchObject({ method: "GET", path: "/api/status", body: null });
    expect(seen[0]?.headers.authorization).toBe("Bearer t");
  });
});

describe("仕様 12 AC-16 RPC 応答の時間切れ", () => {
  it("30 秒以内に応答が来なければ例外で失敗する", async () => {
    const clock = new FakeClock();
    const fetchLike = createDataChannelFetch(
      fakeSender(() => null),
      clock,
    );
    const pending = fetchLike("/api/status");
    clock.advanceBy(DATACHANNEL_RPC_TIMEOUT_MS);
    await expect(pending).rejects.toThrow(TypeError);
  });
});

describe("仕様 12 AC-22 作り直し時の REST 要求の扱い", () => {
  it("未送信と GET は再送対象に戻り、送信済みの POST だけが失敗する", async () => {
    const queue = new RpcQueue();
    const frame = (n: number) => new Uint8Array([n]);
    const outcomes: string[] = [];
    const entry = (name: string, method: string, n: number) => ({
      method,
      frames: [frame(n)],
      resolve: () => outcomes.push(`${name}:ok`),
      reject: () => outcomes.push(`${name}:failed`),
    });
    queue.add(1, entry("get", "GET", 1));
    queue.add(2, entry("post", "POST", 2));
    expect(queue.takeUnsent()).toEqual([frame(1), frame(2)]);
    queue.add(3, entry("unsent", "PUT", 3));

    queue.channelLost();

    expect(outcomes).toEqual(["post:failed"]);
    expect(queue.takeUnsent()).toEqual([frame(1), frame(3)]);
    queue.settle({ id: 1, status: 200, headers: {}, body: "" });
    expect(outcomes).toEqual(["post:failed", "get:ok"]);
  });
});

describe("仕様 12 AC-23 TURN 強制時のプライベート候補の除外", () => {
  it("プライベート IP の候補だけを除外対象と判定する", () => {
    const v4 = (...octets: number[]) => octets.join(".");
    const cand = (address: string) => `candidate:1 1 udp 2122260223 ${address} 50000 typ host`;
    const privateAddresses = [
      v4(10, 1, 2, 3),
      v4(172, 20, 1, 2),
      v4(192, 168, 7, 9),
      v4(169, 254, 1, 1),
      "fd12::1",
      "fe80::1",
    ];
    for (const address of privateAddresses) {
      expect(isPrivateCandidate(cand(address))).toBe(true);
    }
    for (const address of [v4(203, 0, 113, 7), v4(172, 32, 0, 1), "2001:db8::1"]) {
      expect(isPrivateCandidate(cand(address))).toBe(false);
    }
    expect(isPrivateCandidate(`a=${cand(v4(192, 168, 7, 9))}`)).toBe(true);
  });
});
