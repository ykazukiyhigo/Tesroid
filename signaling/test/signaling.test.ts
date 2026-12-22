import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { SIGNAL_SUBPROTOCOL, SIGNAL_TURN_TTL_SECONDS } from "../../shared/src/signaling/index.ts";
import {
  carCredential,
  connect,
  freshIp,
  HOME_SECRET,
  homeCredential,
  type Peer,
  sleep,
  upgrade,
} from "./peer.ts";

const open: Peer[] = [];

async function join(credential: string, ip?: string): Promise<Peer> {
  const peer = await connect(credential, ip);
  open.push(peer);
  return peer;
}

afterEach(async () => {
  for (const peer of open.splice(0)) peer.close();
  // Closing triggers TURN revocation; keep the fake API in place until it has run.
  await sleep(200);
  vi.restoreAllMocks();
});

function fakeTurnApi(status = 201) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/credentials/generate-ice-servers")) {
      if (status !== 201) return new Response("upstream error", { status });
      return Response.json(
        {
          iceServers: [
            { urls: ["stun:stun.cloudflare.com:3478"] },
            {
              urls: ["turn:turn.cloudflare.com:3478?transport=udp"],
              username: "turn-user-1",
              credential: "turn-pass-1",
            },
          ],
        },
        { status: 201 },
      );
    }
    return new Response(null, { status: 204 });
  });
}

describe("仕様 11 AC-02 WebSocket 以外の /ws 拒否", () => {
  it("Upgrade ヘッダーなしの GET /ws は 426", async () => {
    const res = await exports.default.fetch("https://signal.test/ws");
    expect(res.status).toBe(426);
  });
});

describe("仕様 11 AC-03 車載ピアのトークン不一致拒否", () => {
  it("異なるペアリングトークンは 401 でアップグレードされない", async () => {
    const res = await upgrade(carCredential("wrong-token"));
    expect(res.status).toBe(401);
    expect(res.webSocket).toBeNull();
  });
});

describe("仕様 11 AC-04 自宅ピアの署名不正拒否", () => {
  it("誤った鍵の署名は 401", async () => {
    const res = await upgrade(await homeCredential("wrong-secret"));
    expect(res.status).toBe(401);
  });
});

describe("仕様 11 AC-05 自宅ピアの時刻差超過拒否", () => {
  it("61 秒前の時刻への正しい署名は 401", async () => {
    const res = await upgrade(
      await homeCredential(HOME_SECRET, Math.floor(Date.now() / 1000) - 61),
    );
    expect(res.status).toBe(401);
  });
});

describe("仕様 11 AC-06 接続試行のレート制限", () => {
  it("同一 IP の 21 回目は資格が正しくても 429", async () => {
    const ip = freshIp();
    for (let i = 0; i < 20; i++) {
      expect((await upgrade(carCredential("wrong-token"), ip)).status).toBe(401);
    }
    expect((await upgrade(carCredential(), ip)).status).toBe(429);
  });
});

describe("仕様 11 AC-07 受理時の welcome", () => {
  it("空の部屋に車載ピアが入ると、サブプロトコル付きで受理され welcome を受け取る", async () => {
    const car = await join(carCredential());
    expect(car.protocol).toBe(SIGNAL_SUBPROTOCOL);
    expect(await car.next("welcome")).toEqual({ type: "welcome", role: "car", peer: "absent" });
  });
});

describe("仕様 11 AC-08 相手着席の通知", () => {
  it("車載ピアの在席中に自宅ピアが入ると、車載ピアへ joined が届く", async () => {
    const car = await join(carCredential());
    await car.next("welcome");
    const home = await join(await homeCredential());
    expect(await home.next("welcome")).toEqual({ type: "welcome", role: "home", peer: "present" });
    expect(await car.next("peer")).toEqual({ type: "peer", state: "joined" });
  });
});

describe("仕様 11 AC-09 シグナルの相手席への転送", () => {
  it("車載ピアの signal が同一の data で自宅ピアに届き、送信者には返らない", async () => {
    const car = await join(carCredential());
    const home = await join(await homeCredential());
    await home.next("welcome");
    const data = { sdp: { type: "offer", sdp: "v=0\r\n" }, n: [1, 2, 3] };
    car.send({ type: "signal", data });
    expect(await home.next("signal")).toEqual({ type: "signal", data });
    await sleep(100);
    expect(car.messages.filter((m) => m.type === "signal")).toEqual([]);
  });
});

describe("仕様 11 AC-10 相手不在時の peer-absent", () => {
  it("車載ピアだけの部屋での signal に peer-absent が返る", async () => {
    const car = await join(carCredential());
    await car.next("welcome");
    car.send({ type: "signal", data: { candidate: "x" } });
    expect(await car.next("peer-absent")).toEqual({ type: "peer-absent" });
  });
});

describe("仕様 11 AC-11 生存席への同ロール接続拒否", () => {
  it("生存中の車載ピアがいると 2 本目は 4409 で閉じられ、1 本目は在席を続ける", async () => {
    const first = await join(carCredential());
    await first.next("welcome");
    first.send("ping");
    const second = await join(carCredential());
    expect(await second.closed()).toBe(4409);
    first.send({ type: "signal", data: 1 });
    expect(await first.next("peer-absent")).toEqual({ type: "peer-absent" });
  });
});

describe("仕様 11 AC-12 無応答席の置き換え", () => {
  it("ping が途絶えた車載ピアは 4410 で閉じられ、新しい車載ピアが welcome を受け取る", async () => {
    const stale = await join(carCredential());
    await stale.next("welcome");
    await sleep(1200);
    const fresh = await join(carCredential());
    expect(await stale.closed()).toBe(4410);
    expect(await fresh.next("welcome")).toEqual({ type: "welcome", role: "car", peer: "absent" });
  });
});

describe("仕様 11 AC-13 相手退席の通知", () => {
  it("自宅ピアが切断すると車載ピアへ left が届く", async () => {
    const car = await join(carCredential());
    const home = await join(await homeCredential());
    await car.next("peer");
    home.close();
    expect(await car.next("peer")).toEqual({ type: "peer", state: "left" });
  });
});

describe("仕様 11 AC-14 不正メッセージでの切断", () => {
  it("JSON でない文字列は 1008 で閉じられる", async () => {
    const car = await join(carCredential());
    await car.next("welcome");
    car.send("not json");
    expect(await car.closed()).toBe(1008);
  });

  it("未知の type は 1008 で閉じられる", async () => {
    const car = await join(carCredential());
    await car.next("welcome");
    car.send({ type: "unknown" });
    expect(await car.closed()).toBe(1008);
  });
});

describe("仕様 11 AC-15 TURN 認証情報の発行", () => {
  it("turn-request に username と credential を含む iceServers と期限が返る", async () => {
    fakeTurnApi();
    const car = await join(carCredential());
    await car.next("welcome");
    car.send({ type: "turn-request" });
    const turn = await car.next("turn");
    if (turn.type !== "turn") throw new Error("unreachable");
    expect(turn.iceServers.some((s) => s.username === "turn-user-1" && s.credential)).toBe(true);
    expect(turn.expiresAt).toBeLessThanOrEqual(
      Math.floor(Date.now() / 1000) + SIGNAL_TURN_TTL_SECONDS,
    );
  });
});

describe("仕様 11 AC-16 退席時の TURN 失効", () => {
  it("TURN を受け取ったピアが切断すると、その username の失効 API が呼ばれる", async () => {
    const api = fakeTurnApi();
    const car = await join(carCredential());
    await car.next("welcome");
    car.send({ type: "turn-request" });
    await car.next("turn");
    car.close();
    await sleep(200);
    const urls = api.mock.calls.map(([input]) =>
      String(input instanceof Request ? input.url : input),
    );
    expect(urls).toContain(
      "https://turn.test/v1/turn/keys/test-key-id/credentials/turn-user-1/revoke",
    );
  });
});

describe("仕様 11 AC-17 TURN 発行失敗時の turn-unavailable", () => {
  it("発行 API が 500 なら turn-unavailable が返り、接続は維持される", async () => {
    fakeTurnApi(500);
    const car = await join(carCredential());
    await car.next("welcome");
    car.send({ type: "turn-request" });
    expect(await car.next("turn-unavailable")).toEqual({ type: "turn-unavailable" });
    car.send({ type: "signal", data: 1 });
    expect(await car.next("peer-absent")).toEqual({ type: "peer-absent" });
  });
});
