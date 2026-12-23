import { CHANNEL_ID, DEFAULT_APP_SETTINGS, toPublicSettings } from "@tesroid/shared";
import { describe, expect, it } from "vitest";
import { AppStore } from "../src/state/index.js";
import { BrowserTabSessionStorage } from "../src/state/session-storage.js";
import {
  BrowserRememberedDevice,
  type RememberedDevicePort,
} from "../src/transport/webrtc/remembered-device.js";
import {
  FakeClock,
  FakeMemoryStorage,
  FakePlaybackController,
  FakeRestClient,
  FakeWsTransport,
} from "./helpers/ui-harness.js";

class FakeRemembered implements RememberedDevicePort {
  paused = false;
  readonly remembered: string[] = [];
  isPaused(): boolean {
    return this.paused;
  }
  setPaused(paused: boolean): void {
    this.paused = paused;
  }
  async remember(token: string): Promise<void> {
    this.remembered.push(token);
  }
}

function setup(remembered: RememberedDevicePort | undefined) {
  const transport = new FakeWsTransport();
  const rawStorage = new FakeMemoryStorage();
  const clock = new FakeClock(10_000);
  let reloaded = false;
  const store = new AppStore({
    rest: new FakeRestClient(),
    transport,
    playback: new FakePlaybackController(),
    sessionStorage: new BrowserTabSessionStorage(rawStorage),
    clock,
    wsUrl: "wss://example.test/ws",
    onReload: () => {
      reloaded = true;
    },
    ...(remembered === undefined ? {} : { rememberedDevice: remembered }),
  });
  const authFrames = () =>
    transport.sentFrames
      .filter((f) => f[0] === CHANNEL_ID.AUTH)
      .map((f) => new TextDecoder().decode(f.subarray(1)));
  return { store, transport, rawStorage, clock, authFrames, wasReloaded: () => reloaded };
}

function authOk(deviceToken?: string) {
  return {
    type: "AUTH_OK" as const,
    role: "PRIMARY" as const,
    token: "tok-1",
    streamEpoch: 1,
    settings: toPublicSettings(DEFAULT_APP_SETTINGS),
    powerState: "ACTIVE" as const,
    ...(deviceToken === undefined ? {} : { deviceToken }),
  };
}

describe("仕様 12 AC-29 クライアントの PIN 省略の試行", () => {
  it("Worker 配信ならタブのセッションがなくても PIN 画面の前に DEVICE: を送る", async () => {
    const { store, transport, authFrames } = setup(new FakeRemembered());
    await store.bootstrap();
    expect(store.getState().route).toBe("CONNECTING");
    transport.triggerOpen();
    expect(authFrames()).toEqual(["DEVICE:"]);
  });

  it("DEVICE: が AUTH_FAILED ならエラー表示なしで PIN 画面になる", async () => {
    const { store, transport } = setup(new FakeRemembered());
    await store.bootstrap();
    transport.triggerOpen();
    transport.triggerControl({
      type: "AUTH_FAILED",
      reason: "DEVICE_NOT_TRUSTED",
      remainingAttempts: null,
    });
    expect(store.getState().route).toBe("PIN");
    expect(store.getState().errorBanner).toBeNull();
    expect(store.getState().remainingPinAttempts).toBe(10);
  });

  it("paused=1 なら DEVICE: を送らず PIN 画面になり、「PIN なしで接続」で送る", async () => {
    const remembered = new FakeRemembered();
    remembered.paused = true;
    const { store, transport, authFrames } = setup(remembered);
    await store.bootstrap();
    expect(store.getState().route).toBe("PIN");
    expect(store.canLoginWithoutPin()).toBe(true);
    store.loginRememberedDevice();
    expect(remembered.paused).toBe(false);
    transport.triggerOpen();
    expect(authFrames()).toEqual(["DEVICE:"]);
  });

  it("Worker 配信でなければ DEVICE: を送らない", async () => {
    const { store } = setup(undefined);
    await store.bootstrap();
    expect(store.getState().route).toBe("PIN");
    expect(store.canLoginWithoutPin()).toBe(false);
  });
});

describe("仕様 12 AC-30 記憶トークンの Cookie 化", () => {
  it("deviceToken 付きの AUTH_OK でトークンを Worker へ送り、ストレージには残さない", async () => {
    const remembered = new FakeRemembered();
    const { store, transport, rawStorage } = setup(remembered);
    const token = "cd".repeat(32);
    await store.loginPrimaryPin("1234");
    transport.triggerOpen();
    transport.triggerControl(authOk(token));
    expect(remembered.remembered).toEqual([token]);
    for (const value of rawStorage.map.values()) expect(value).not.toContain(token);
  });

  it("BrowserRememberedDevice は同じオリジンの /pair/api/trust へ POST する", async () => {
    const calls: { input: string; init: RequestInit }[] = [];
    const device = new BrowserRememberedDevice({
      location: { hash: "", pathname: "/", search: "" },
      history: { replaceState: () => {} },
      fetch: async (input, init) => {
        calls.push({ input, init });
        return { ok: true };
      },
    });
    await device.remember("ef".repeat(32));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toBe("/pair/api/trust");
    expect(calls[0]?.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ token: "ef".repeat(32) });
  });
});

describe("仕様 12 AC-31 切断直後の自動接続の抑止", () => {
  it("明示的な切断で paused=1 を付けてから再読み込みする", async () => {
    const remembered = new FakeRemembered();
    const { store, transport, clock, wasReloaded } = setup(remembered);
    await store.loginPrimaryPin("1234");
    transport.triggerOpen();
    transport.triggerControl(authOk());
    store.disconnectExplicit();
    expect(remembered.paused).toBe(true);
    expect(wasReloaded()).toBe(false);
    clock.advanceBy(100);
    expect(wasReloaded()).toBe(true);
  });

  it("BrowserRememberedDevice の paused はほかのフラグメントを残して付け外しする", () => {
    let url = "/#relay=1";
    const location = { hash: "#relay=1", pathname: "/", search: "" };
    const device = new BrowserRememberedDevice({
      location,
      history: {
        replaceState: (_d, _u, next) => {
          url = next;
          location.hash = next.includes("#") ? next.slice(next.indexOf("#")) : "";
        },
      },
      fetch: async () => ({ ok: true }),
    });
    device.setPaused(true);
    expect(url).toBe("/#relay=1&paused=1");
    expect(device.isPaused()).toBe(true);
    device.setPaused(false);
    expect(url).toBe("/#relay=1");
    expect(device.isPaused()).toBe(false);
  });
});
