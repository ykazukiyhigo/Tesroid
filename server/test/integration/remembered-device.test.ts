import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CHANNEL_ID,
  decodeServerControlFrame,
  encodeAuthFrame,
  type ServerControlMessage,
} from "@tesroid/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContainer } from "../../src/app/container.js";
import type {
  RemoteDevice,
  SessionConnectionId,
  SessionTransportPort,
} from "../../src/domains/session/ports.js";
import { SERVER_ENV_DEFAULTS, type ServerEnvConfig } from "../../src/infra/env.js";
import { NoopStructuredLogger } from "../../src/infra/logger.js";
import { createHttpServer } from "../../src/interfaces/http/server.js";
import type { WsSessionSink } from "../../src/interfaces/webrtc/channels.js";
import { HomePeer } from "../../src/interfaces/webrtc/home-peer.js";
import {
  FakeCdpClient,
  FakeClock,
  FakeGpuHardwareProbe,
  FakeProcessRunner,
  FakeProcessTreeController,
} from "../helpers/fakes.js";
import { FakeSignalingHub, waitFor } from "../helpers/webrtc-peers.js";

const CAR_A = "11111111-1111-4111-8111-111111111111";
const CAR_B = "22222222-2222-4222-8222-222222222222";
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
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "tesroid-remembered-"));
  // Process, browser and GPU fakes keep a primary login from starting the real pipeline.
  const container = createAppContainer(makeEnv(dataDir), {
    clock: new FakeClock(1_700_000_000_000),
    logger: new NoopStructuredLogger(),
    processRunner: new FakeProcessRunner(),
    processTree: new FakeProcessTreeController(),
    cdp: new FakeCdpClient(),
    gpuProbe: new FakeGpuHardwareProbe(),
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
  let seq = 0;

  // Authenticates one connection and returns the first AUTH_OK / AUTH_FAILED it receives.
  async function login(
    payload: Parameters<typeof encodeAuthFrame>[0],
    remoteDevice: RemoteDevice | null,
  ): Promise<ServerControlMessage> {
    seq += 1;
    const id = `remembered-${seq}`;
    const frames: ServerControlMessage[] = [];
    const transport: SessionTransportPort = {
      id,
      remoteDevice,
      sendBinary: (data) => {
        if (data[0] === CHANNEL_ID.CONTROL_RESPONSE) frames.push(decodeServerControlFrame(data));
      },
      getBufferedAmount: () => 0,
      close: () => {},
    };
    container.coordinator.handleWsOpen(transport);
    await container.coordinator.handleWsBinaryMessage(id, encodeAuthFrame(payload));
    const result = await waitFor(() =>
      frames.find((f) => f.type === "AUTH_OK" || f.type === "AUTH_FAILED"),
    );
    container.coordinator.handleWsClose(id, 1000);
    return result;
  }

  async function issue(deviceId: string): Promise<string> {
    const ok = await login(
      { kind: "PRIMARY_PIN", pin: "1234" },
      { id: deviceId, pinless: true, trust: null },
    );
    if (ok.type !== "AUTH_OK" || ok.deviceToken === undefined) throw new Error("no deviceToken");
    return ok.deviceToken;
  }

  async function failures(): Promise<number> {
    const res = await app.inject({ method: "GET", url: "/api/status" });
    return (JSON.parse(res.body) as { consecutiveFailures: number }).consecutiveFailures;
  }

  return { app, container, dataDir, login, issue, failures };
}

describe("仕様 12 AC-25 記憶トークンの発行", () => {
  it("pinless の端末情報がある接続だけに deviceToken を返し、ファイルには SHA-256 だけが残る", async () => {
    const { login, dataDir } = await startApp();
    const remembered = await login(
      { kind: "PRIMARY_PIN", pin: "1234" },
      { id: CAR_A, pinless: true, trust: null },
    );
    expect(remembered.type).toBe("AUTH_OK");
    const token = remembered.type === "AUTH_OK" ? remembered.deviceToken : undefined;
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    const text = await fs.readFile(path.join(dataDir, "trusted-devices.json"), "utf8");
    expect(text).not.toContain(token);
    expect(text).toContain(createHash("sha256").update(String(token)).digest("hex"));

    const plain = await login({ kind: "PRIMARY_PIN", pin: "1234" }, null);
    expect(plain.type === "AUTH_OK" && plain.deviceToken).toBe(undefined);
    const notPinless = await login(
      { kind: "PRIMARY_PIN", pin: "1234" },
      { id: CAR_B, pinless: false, trust: null },
    );
    expect(notPinless.type === "AUTH_OK" && notPinless.deviceToken).toBe(undefined);
  });
});

describe("仕様 12 AC-26 記憶済み端末の PIN 省略", () => {
  it("記憶トークンを trust に持つ接続は DEVICE: だけでプライマリになる", async () => {
    const { login, issue } = await startApp();
    const trust = await issue(CAR_A);
    const result = await login({ kind: "DEVICE" }, { id: CAR_A, pinless: true, trust });
    expect(result).toMatchObject({ type: "AUTH_OK", role: "PRIMARY" });
  });

  it("自宅ピアが car-device を受けたあとに開いた media チャネルの接続が端末情報を持つ", async () => {
    const hub = new FakeSignalingHub();
    cleanups.push(() => hub.close());
    const opened: SessionTransportPort[] = [];
    const sink: WsSessionSink = {
      handleWsOpen: (t) => {
        opened.push(t);
      },
      handleWsBinaryMessage: async (_id: SessionConnectionId) => {},
      handleWsClose: () => {},
    };
    const nodeDataChannel = (await import("node-datachannel")).default;
    const peer = new HomePeer({
      connect: hub.connector,
      createPeerConnection: (iceServers) =>
        new nodeDataChannel.PeerConnection("home-test", { iceServers: [...iceServers] }),
      sink,
      rpc: async (request) => ({ id: request.id, status: 404, headers: {}, body: "" }),
      log: () => {},
    });
    peer.start();
    cleanups.push(() => peer.dispose());
    await new Promise((r) => setTimeout(r, 10));
    const device = { id: CAR_A, pinless: true, trust: "ab".repeat(32) };
    hub.deliver({ type: "car-device", device });
    const car = hub.openCarChannel("tesroid-media:1");
    await car.opened();
    const transport = await waitFor(() => opened[0]);
    expect(transport.remoteDevice).toEqual(device);
  });
});

describe("仕様 12 AC-27 記憶済み端末として扱わない場合", () => {
  it("pinless 偽・trust 誤り・端末情報なしは DEVICE_NOT_TRUSTED で、失敗回数は増えない", async () => {
    const { login, issue, failures } = await startApp();
    const trust = await issue(CAR_A);
    const rejected = { type: "AUTH_FAILED", reason: "DEVICE_NOT_TRUSTED", remainingAttempts: null };
    expect(await login({ kind: "DEVICE" }, { id: CAR_A, pinless: false, trust })).toEqual(rejected);
    expect(
      await login({ kind: "DEVICE" }, { id: CAR_A, pinless: true, trust: "0".repeat(64) }),
    ).toEqual(rejected);
    expect(await login({ kind: "DEVICE" }, { id: CAR_B, pinless: true, trust })).toEqual(rejected);
    expect(await login({ kind: "DEVICE" }, null)).toEqual(rejected);
    expect(await failures()).toBe(0);
  });
});

describe("仕様 12 AC-28 記憶トークンの失効", () => {
  it("device-revoked でその 1 台、PIN 変更で全台が使えなくなる", async () => {
    const { app, container, login, issue } = await startApp();
    const trustA = await issue(CAR_A);
    const trustB = await issue(CAR_B);

    const hub = new FakeSignalingHub();
    cleanups.push(() => hub.close());
    const sink: WsSessionSink = {
      handleWsOpen: () => {},
      handleWsBinaryMessage: async () => {},
      handleWsClose: () => {},
    };
    const peer = new HomePeer({
      connect: hub.connector,
      createPeerConnection: () => {
        throw new Error("no peer connection in this test");
      },
      sink,
      rpc: async (request) => ({ id: request.id, status: 404, headers: {}, body: "" }),
      log: () => {},
      onDeviceRevoked: (id) => {
        void container.auth.revokeDeviceTrust(id);
      },
    });
    peer.start();
    cleanups.push(() => peer.dispose());
    await new Promise((r) => setTimeout(r, 10));
    hub.deliver({ type: "device-revoked", id: CAR_A });

    const deviceA = { id: CAR_A, pinless: true, trust: trustA };
    const deviceB = { id: CAR_B, pinless: true, trust: trustB };
    await expect
      .poll(async () => (await login({ kind: "DEVICE" }, deviceA)).type)
      .toBe("AUTH_FAILED");
    expect((await login({ kind: "DEVICE" }, deviceB)).type).toBe("AUTH_OK");

    const verify = await app.inject({
      method: "POST",
      url: "/api/auth/verify",
      payload: { pin: "1234" },
    });
    const { token } = JSON.parse(verify.body) as { token: string };
    const change = await app.inject({
      method: "PUT",
      url: "/api/settings",
      headers: { authorization: `Bearer ${token}` },
      payload: { pin: "5678" },
    });
    expect(change.statusCode).toBe(200);
    expect(await login({ kind: "DEVICE" }, deviceB)).toMatchObject({
      type: "AUTH_FAILED",
      reason: "DEVICE_NOT_TRUSTED",
    });
  });
});
