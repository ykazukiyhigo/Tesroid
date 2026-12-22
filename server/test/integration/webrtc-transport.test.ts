import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CHANNEL_ID,
  DATACHANNEL_RPC_LABEL,
  decodeRpcResponse,
  decodeServerControlFrame,
  encodeAuthFrame,
  encodeRpc,
  type RpcResponse,
  type ServerControlMessage,
  WS_CLOSE_CODE,
} from "@tesroid/shared";
import nodeDataChannel from "node-datachannel";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContainer } from "../../src/app/container.js";
import type { SessionConnectionId, SessionTransportPort } from "../../src/domains/session/ports.js";
import { SERVER_ENV_DEFAULTS, type ServerEnvConfig } from "../../src/infra/env.js";
import { NoopStructuredLogger } from "../../src/infra/logger.js";
import { createHttpServer } from "../../src/interfaces/http/server.js";
import {
  attachMediaChannel,
  attachRpcChannel,
  createInjectRpcHandler,
  type WsSessionSink,
} from "../../src/interfaces/webrtc/channels.js";
import { HomePeer } from "../../src/interfaces/webrtc/home-peer.js";
import { FakeClock } from "../helpers/fakes.js";
import { CarChannel, connectPeerPair, FakeSignalingHub, waitFor } from "../helpers/webrtc-peers.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function makeEnv(dataDir: string): ServerEnvConfig {
  return {
    port: SERVER_ENV_DEFAULTS.port,
    dataDir,
    display: SERVER_ENV_DEFAULTS.display,
    locale: SERVER_ENV_DEFAULTS.locale,
    timezone: SERVER_ENV_DEFAULTS.timezone,
    encoderMode: "auto",
    vaapiDevice: null,
    libvaDriverName: null,
    telemetryLogDir: path.join(dataDir, "telemetry"),
    clientDistPath: path.resolve(dataDir, "client-dist-unused"),
    bufferHoldExpireMinutes: SERVER_ENV_DEFAULTS.bufferHoldExpireMinutes,
    playbackBufferSeconds: SERVER_ENV_DEFAULTS.playbackBufferSeconds,
    playbackBufferMaxBytes: SERVER_ENV_DEFAULTS.playbackBufferMaxBytes,
    allowFileUrl: SERVER_ENV_DEFAULTS.allowFileUrl,
  };
}

async function startApp() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "tesroid-webrtc-"));
  const container = createAppContainer(makeEnv(dataDir), {
    clock: new FakeClock(1_700_000_000_000),
    logger: new NoopStructuredLogger(),
  });
  await container.coordinator.initialize();
  const app = createHttpServer(container);
  await app.ready();
  const setup = await app.inject({ method: "POST", url: "/api/setup", payload: { pin: "1234" } });
  expect(setup.statusCode).toBe(200);
  cleanups.push(async () => {
    await app.close();
    await container.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  return { app, container };
}

class RecordingSink implements WsSessionSink {
  transport: SessionTransportPort | null = null;
  readonly received: Uint8Array[] = [];
  closedWith: number | null = null;

  handleWsOpen(transport: SessionTransportPort): void {
    this.transport = transport;
  }

  async handleWsBinaryMessage(_id: SessionConnectionId, payload: Uint8Array): Promise<void> {
    this.received.push(payload);
  }

  handleWsClose(_id: SessionConnectionId, closeCode: number): void {
    this.closedWith = closeCode;
  }
}

async function openMediaPair() {
  const pair = connectPeerPair();
  cleanups.push(() => pair.close());
  const car = new CarChannel(pair.car.createDataChannel("tesroid-media:1"));
  const home = await pair.homeChannel("tesroid-media:1");
  const sink = new RecordingSink();
  attachMediaChannel("rtc-test", home, sink, (phase, error) => {
    throw new Error(`${phase}: ${String(error)}`);
  });
  await car.opened();
  const transport = await waitFor(() => sink.transport ?? undefined);
  return { car, home, sink, transport };
}

async function openRpcPair(app: Awaited<ReturnType<typeof startApp>>["app"]) {
  const pair = connectPeerPair();
  cleanups.push(() => pair.close());
  const car = new CarChannel(pair.car.createDataChannel(DATACHANNEL_RPC_LABEL));
  const home = await pair.homeChannel(DATACHANNEL_RPC_LABEL);
  attachRpcChannel(home, createInjectRpcHandler(app), (phase, error) => {
    throw new Error(`${phase}: ${String(error)}`);
  });
  await car.opened();
  let nextId = 1;
  return async (
    method: string,
    requestPath: string,
    headers: Record<string, string> = {},
    body: string | null = null,
  ): Promise<RpcResponse> => {
    const id = nextId++;
    car.send(encodeRpc({ id, method, path: requestPath, headers, body }));
    const response = decodeRpcResponse(
      await car.nextMessage((data) => decodeRpcResponse(data)?.id === id),
    );
    if (response === null) throw new Error("undecodable rpc response");
    return response;
  };
}

function patterned(size: number, seed: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 13 + seed) & 0xff;
  return out;
}

function controlOf(data: Uint8Array): ServerControlMessage | null {
  return data[0] === CHANNEL_ID.CONTROL_RESPONSE ? decodeServerControlFrame(data) : null;
}

describe("仕様 12 AC-04 media チャネルのセッション登録", () => {
  it("車載ピアが tesroid-media:1 を開くと coordinator に登録され、WebSocket と同じ認証フローが動く", async () => {
    const { app, container } = await startApp();
    const hub = new FakeSignalingHub();
    cleanups.push(() => hub.close());
    const home = new HomePeer({
      connect: hub.connector,
      createPeerConnection: (iceServers) =>
        new nodeDataChannel.PeerConnection("home", { iceServers: [...iceServers] }),
      sink: container.coordinator,
      rpc: createInjectRpcHandler(app),
      log: () => {},
    });
    home.start();
    cleanups.push(() => home.dispose());

    const car = hub.openCarChannel("tesroid-media:1");
    await car.opened();
    const required = await car.nextMessage((data) => controlOf(data)?.type === "AUTH_REQUIRED");
    expect(controlOf(required)?.type).toBe("AUTH_REQUIRED");

    car.send(encodeAuthFrame({ kind: "PRIMARY_PIN", pin: "0000" }));
    const failed = controlOf(
      await car.nextMessage((data) => controlOf(data)?.type === "AUTH_FAILED"),
    );
    expect(failed?.type === "AUTH_FAILED" && failed.reason).toBe("INVALID_PIN");
  });
});

describe("仕様 12 AC-05 media チャネルの双方向転送", () => {
  it("双方の 100 KiB のメッセージが相手側で同一のバイト列として 1 件ずつ届く", async () => {
    const { car, sink, transport } = await openMediaPair();
    const fromCar = patterned(100 * 1024, 1);
    const fromHome = patterned(100 * 1024, 2);

    car.send(fromCar);
    transport.sendBinary(fromHome);

    expect(await waitFor(() => sink.received[0])).toEqual(fromCar);
    expect(await car.nextMessage()).toEqual(fromHome);
    expect(sink.received).toHaveLength(1);
  });
});

describe("仕様 12 AC-06 クローズ通知の送信", () => {
  it("サーバーが close(4009, reason) で閉じると、車側にその code と reason が届く", async () => {
    const { car, sink, transport } = await openMediaPair();
    transport.close(WS_CLOSE_CODE.SESSION_CONFLICT, "reason");
    expect(await car.nextClose()).toEqual({
      code: WS_CLOSE_CODE.SESSION_CONFLICT,
      reason: "reason",
    });
    expect(await waitFor(() => sink.closedWith ?? undefined)).toBe(WS_CLOSE_CODE.SESSION_CONFLICT);
  });
});

describe("仕様 12 AC-07 送信待ち量の反映", () => {
  it("getBufferedAmount が DataChannel の bufferedAmount と一致する", async () => {
    const { home, transport } = await openMediaPair();
    transport.sendBinary(patterned(2 * 1024 * 1024, 3));
    expect(transport.getBufferedAmount()).toBe(home.bufferedAmount());
  });
});

describe("仕様 12 AC-08 REST の運搬", () => {
  it("GET /api/status が HTTP と同じ status と本文で返る", async () => {
    const { app } = await startApp();
    const rpc = await openRpcPair(app);
    const viaRpc = await rpc("GET", "/api/status");
    const viaHttp = await app.inject({ method: "GET", url: "/api/status" });
    expect(viaRpc.status).toBe(viaHttp.statusCode);
    expect(JSON.parse(viaRpc.body)).toEqual(JSON.parse(viaHttp.body));
  });
});

describe("仕様 12 AC-09 REST の認証ヘッダー透過", () => {
  it("Authorization 付きなら認証の要るルートが通り、無ければ 401 になる", async () => {
    const { app } = await startApp();
    const rpc = await openRpcPair(app);
    const login = await rpc(
      "POST",
      "/api/auth/verify",
      { "content-type": "application/json" },
      JSON.stringify({ pin: "1234" }),
    );
    expect(login.status).toBe(200);
    const token = (JSON.parse(login.body) as { token: string }).token;

    expect((await rpc("GET", "/api/settings", { authorization: `Bearer ${token}` })).status).toBe(
      200,
    );
    expect((await rpc("GET", "/api/settings")).status).toBe(401);
  });
});

describe("仕様 12 AC-10 /api/ 以外の拒否", () => {
  it("path が / の要求は 400", async () => {
    const { app } = await startApp();
    const rpc = await openRpcPair(app);
    expect((await rpc("GET", "/")).status).toBe(400);
  });
});

describe("仕様 12 AC-13 REST のループバック扱いの禁止", () => {
  it("トークンなしの GET /api/metrics/summary は、HTTP のループバックでは通っても RPC では 401", async () => {
    const { app } = await startApp();
    const rpc = await openRpcPair(app);
    expect((await app.inject({ method: "GET", url: "/api/metrics/summary" })).statusCode).toBe(200);
    expect(
      (await rpc("GET", "/api/metrics/summary", { "x-forwarded-for": "127.0.0.1" })).status,
    ).toBe(401);
  });
});
