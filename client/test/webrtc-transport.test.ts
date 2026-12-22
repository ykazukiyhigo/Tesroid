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
  parseRemoteTransportParams,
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

describe("仕様 12 AC-11 経路の選択", () => {
  it("signal と pair の片方しかなければ WebRTC 経路を使わない", () => {
    expect(parseRemoteTransportParams("#signal=wss%3A%2F%2Fsignal.example%2Fws")).toBeNull();
    expect(parseRemoteTransportParams("#pair=abc123")).toBeNull();
    expect(parseRemoteTransportParams("")).toBeNull();
    expect(
      parseRemoteTransportParams("#signal=wss%3A%2F%2Fsignal.example%2Fws&pair=abc123"),
    ).toEqual({ signalUrl: "wss://signal.example/ws", pairingToken: "abc123" });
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
