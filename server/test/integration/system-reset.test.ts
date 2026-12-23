import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AUTH_SECURITY_CONSTANTS,
  STREAM_EPOCH_INITIAL,
  type SystemResetResponse,
  type SystemStatusResponse,
  WS_CLOSE_CODE,
} from "@tesroid/shared";
import bcrypt from "bcryptjs";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContainer } from "../../src/app/container.js";
import type { BrowserControlPort } from "../../src/domains/browser/ports.js";
import type { EncoderControlPort } from "../../src/domains/encoder/ports.js";
import type { SessionServicePort } from "../../src/domains/session/ports.js";
import { parseServerEnv, SERVER_ENV_DEFAULTS, type ServerEnvConfig } from "../../src/infra/env.js";
import { createHttpServer } from "../../src/interfaces/http/server.js";
import { FakeClock, FakeProcessExit, FakeProcessExitError } from "../helpers/fakes.js";

const tempDirs: string[] = [];

async function makeTempDataDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tesroid-reset-int-"));
  tempDirs.push(dir);
  return dir;
}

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

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

function createTrackingSubsystems() {
  let encoderProbeCount = 0;
  let encoderStopCount = 0;
  let browserStopCount = 0;
  const closedSockets: Array<{ code: number; reason?: string }> = [];
  const notUsed = (): never => {
    throw new Error("UNEXPECTED_CALL");
  };

  const browser: BrowserControlPort = {
    start: notUsed,
    stop: async () => {
      browserStopCount += 1;
    },
    freezeTree: notUsed,
    resumeTree: notUsed,
    restartBrowser: notUsed,
    setMonitoringPaused: () => {},
    getCurrentPageInfo: () => ({ url: null, title: null }),
    navigate: notUsed,
    goBack: notUsed,
    goForward: notUsed,
    reload: notUsed,
    toggleFullscreen: notUsed,
    setDisplayScale: async () => {},
    applyUserAgentSettings: async () => {},
    resizeViewport: async () => {},
    getCurrentViewport: () => ({ width: 1280, height: 720 }),
    injectTouch: notUsed,
    injectText: notUsed,
    injectKey: notUsed,
  };

  const encoder: EncoderControlPort = {
    ensureDualRunning: notUsed,
    stopAll: async () => {
      encoderStopCount += 1;
    },
    advanceEpochAndResetClock: () => STREAM_EPOCH_INITIAL,
    pauseWithTimelineComp: notUsed,
    clearTimelineComp: () => {},
    getCurrentEpoch: () => STREAM_EPOCH_INITIAL,
    detectBackend: async () => {
      encoderProbeCount += 1;
      return {
        backend: "software",
        vaapiDevice: null,
        vaapiDriver: null,
        reason: "fake",
      };
    },
    getActiveBackend: () => "software",
    getRenderNode: () => null,
    getVaapiDriver: () => null,
    getHealthStatus: notUsed,
    reconfigureDimensions: notUsed,
    applySettingsUpdate: async () => {},
    restartVideoOnly: notUsed,
    restartAudioOnly: notUsed,
    reemitCachedAudioConfig: () => {},
    subscribePackets: () => () => {},
  };

  const session: SessionServicePort = {
    hasActivePrimaryOrActing: () => true,
    demoteAllStreamingToStandby: () => {},
    promoteStandbyToStreaming: () => {},
    authenticatePrimaryPin: notUsed,
    authenticatePrimaryDevice: notUsed,
    authenticateSecondaryPin: notUsed,
    authenticateToken: notUsed,
    handleDisconnect: notUsed,
    getSession: () => null,
    getPrimaryAuthority: () => null,
    getStreamingSecondaries: () => [],
    getAllSessions: () => [
      {
        id: "conn-1",
        token: "tok-1",
        role: "PRIMARY",
        connectedAtMs: 0,
        transport: {
          id: "conn-1",
          sendBinary: () => {},
          getBufferedAmount: () => 0,
          close: (code, reason) => {
            closedSockets.push({ code, reason });
          },
        },
      },
    ],
    recordPrimaryFeedback: () => {},
    clearPrimaryFeedback: () => {},
    clearSessionContinuationToken: () => {},
    getPrimaryConfirmedPtsUs: () => null,
    getPrimarySyncMetadata: () => ({
      primaryRenderedPts: null,
      primaryFeedbackAgeMs: null,
      primaryTargetBufferMs: 0,
      primaryMode: null,
    }),
    closeAllWithPolicyViolation: () => {},
    revokeAllSessionsForReauth: () => [],
    dispose: () => {},
  };

  return {
    browser,
    encoder,
    session,
    getEncoderProbeCount: () => encoderProbeCount,
    getEncoderStopCount: () => encoderStopCount,
    getBrowserStopCount: () => browserStopCount,
    closedSockets,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("仕様 01 AC-13 (V0.X 残留データ検知と軽量待機モード)", () => {
  it("detects legacy config.json with bcrypt pinHash, skips encoder probe, and rejects POST /api/setup with HTTP 409", async () => {
    const dataDir = await makeTempDataDir();
    const legacyHash = await bcrypt.hash("2468", 4);
    await fs.writeFile(
      path.join(dataDir, "config.json"),
      JSON.stringify({ isSetupCompleted: true, pinHash: legacyHash }),
      "utf8",
    );
    await fs.mkdir(path.join(dataDir, "browser-profile"), { recursive: true });

    const clock = new FakeClock(1_700_000_000_000);
    const subsystems = createTrackingSubsystems();
    const container = createAppContainer(makeEnv(dataDir), {
      clock,
      browser: subsystems.browser,
      encoder: subsystems.encoder,
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      expect(subsystems.getEncoderProbeCount()).toBe(0);

      const statusRes = await app.inject({ method: "GET", url: "/api/status" });
      expect(statusRes.statusCode).toBe(200);
      const status = statusRes.json() as SystemStatusResponse;
      expect(status.legacyDataDetected).toBe(true);
      expect(status.legacyPinRequired).toBe(true);
      expect(status.isSetupCompleted).toBe(false);

      const setupRes = await app.inject({
        method: "POST",
        url: "/api/setup",
        payload: { pin: "1234" },
      });
      expect(setupRes.statusCode).toBe(409);
    } finally {
      await app.close();
      await container.dispose();
    }
  });

  it("detects legacy browser-profile without valid pinHash as legacyPinRequired=false", async () => {
    const dataDir = await makeTempDataDir();
    await fs.mkdir(path.join(dataDir, "browser-profile"), { recursive: true });
    await fs.writeFile(path.join(dataDir, "config.json"), "{broken-json", "utf8");

    const container = createAppContainer(makeEnv(dataDir), {
      clock: new FakeClock(1_700_000_000_000),
    });
    await container.coordinator.initialize();
    const status = container.coordinator.getSystemStatus();
    expect(status.legacyDataDetected).toBe(true);
    expect(status.legacyPinRequired).toBe(false);
    await container.dispose();
  });
});

describe("仕様 01 AC-14 (V0.X 残留リセットの旧 PIN 照合・ホワイトリスト完全削除・再起動)", () => {
  it("verifies legacy PIN, deletes only whitelisted Tesroid entries, preserves unrelated files, and schedules exit(0)", async () => {
    const dataDir = await makeTempDataDir();
    const legacyHash = await bcrypt.hash("2468", 4);
    await fs.writeFile(
      path.join(dataDir, "config.json"),
      JSON.stringify({ isSetupCompleted: true, pinHash: legacyHash }),
      "utf8",
    );
    await fs.mkdir(path.join(dataDir, "browser-profile/Default"), { recursive: true });
    await fs.writeFile(path.join(dataDir, "browser-profile/Default/Preferences"), "{}", "utf8");
    await fs.writeFile(path.join(dataDir, "custom-user-note.txt"), "keep-me", "utf8");

    const clock = new FakeClock(1_700_000_000_000);
    const processExit = new FakeProcessExit();
    const container = createAppContainer(makeEnv(dataDir), { clock, processExit });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      const emptyPinRes = await app.inject({
        method: "POST",
        url: "/api/system/reset-legacy",
        payload: { pin: "" },
      });
      expect(emptyPinRes.statusCode).toBe(400);

      const wrongPinRes = await app.inject({
        method: "POST",
        url: "/api/system/reset-legacy",
        payload: { pin: "9999" },
      });
      expect(wrongPinRes.statusCode).toBe(401);
      expect((wrongPinRes.json() as { remainingAttempts: number }).remainingAttempts).toBe(9);
      expect(await pathExists(path.join(dataDir, "config.json"))).toBe(true);

      const okRes = await app.inject({
        method: "POST",
        url: "/api/system/reset-legacy",
        payload: { pin: "2468" },
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json() as SystemResetResponse).toEqual({ ok: true, restarting: true });

      expect(await pathExists(path.join(dataDir, "config.json"))).toBe(false);
      expect(await pathExists(path.join(dataDir, "browser-profile"))).toBe(false);
      expect(await pathExists(path.join(dataDir, "lockout.json"))).toBe(false);
      expect(await pathExists(path.join(dataDir, "custom-user-note.txt"))).toBe(true);

      expect(processExit.exitCodes).toEqual([]);
      expect(() => clock.advanceByMs(AUTH_SECURITY_CONSTANTS.lockoutShutdownDelayMs)).toThrow(
        FakeProcessExitError,
      );
      expect(processExit.exitCodes).toEqual([0]);
    } finally {
      await app.close();
      await container.dispose();
    }
  });

  it("rejects POST /api/system/reset-legacy with HTTP 409 when no legacy data is detected", async () => {
    const dataDir = await makeTempDataDir();
    const container = createAppContainer(makeEnv(dataDir), {
      clock: new FakeClock(1_700_000_000_000),
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      const res = await app.inject({
        method: "POST",
        url: "/api/system/reset-legacy",
        payload: {},
      });
      expect(res.statusCode).toBe(409);
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 01 AC-15 (稼働中の保存データ完全リセット)", () => {
  it("requires Bearer auth and current PIN, stops browser/encoder, closes WS with NORMAL(1000), wipes whitelisted data, and schedules exit(0)", async () => {
    const dataDir = await makeTempDataDir();
    const clock = new FakeClock(1_700_000_000_000);
    const processExit = new FakeProcessExit();
    const subsystems = createTrackingSubsystems();

    const container = createAppContainer(makeEnv(dataDir), {
      clock,
      processExit,
      browser: subsystems.browser,
      encoder: subsystems.encoder,
      session: subsystems.session,
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      await app.inject({
        method: "POST",
        url: "/api/setup",
        payload: { pin: "4321" },
      });
      await fs.mkdir(path.join(dataDir, "chrome-profile/Default"), { recursive: true });
      await fs.writeFile(path.join(dataDir, "chrome-profile/Default/Cookies"), "data", "utf8");
      await fs.writeFile(path.join(dataDir, "keep-unrelated.txt"), "safe", "utf8");

      const unauthRes = await app.inject({
        method: "POST",
        url: "/api/system/factory-reset",
        payload: { pin: "4321" },
      });
      expect(unauthRes.statusCode).toBe(401);

      const loginRes = await app.inject({
        method: "POST",
        url: "/api/auth/verify",
        payload: { pin: "4321" },
      });
      const token = (loginRes.json() as { token: string }).token;

      const wrongPinRes = await app.inject({
        method: "POST",
        url: "/api/system/factory-reset",
        headers: { authorization: `Bearer ${token}` },
        payload: { pin: "0000" },
      });
      expect(wrongPinRes.statusCode).toBe(401);
      expect((wrongPinRes.json() as { remainingAttempts: number }).remainingAttempts).toBe(9);
      expect(await pathExists(path.join(dataDir, "settings.json"))).toBe(true);

      const okRes = await app.inject({
        method: "POST",
        url: "/api/system/factory-reset",
        headers: { authorization: `Bearer ${token}` },
        payload: { pin: "4321" },
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json() as SystemResetResponse).toEqual({ ok: true, restarting: true });

      expect(subsystems.closedSockets).toEqual([
        { code: WS_CLOSE_CODE.NORMAL, reason: "Factory reset in progress" },
      ]);
      expect(subsystems.getEncoderStopCount()).toBe(1);
      expect(subsystems.getBrowserStopCount()).toBe(1);
      expect(await pathExists(path.join(dataDir, "settings.json"))).toBe(false);
      expect(await pathExists(path.join(dataDir, "chrome-profile"))).toBe(false);
      expect(await pathExists(path.join(dataDir, "keep-unrelated.txt"))).toBe(true);

      expect(() => clock.advanceByMs(AUTH_SECURITY_CONSTANTS.lockoutShutdownDelayMs)).toThrow(
        FakeProcessExitError,
      );
      expect(processExit.exitCodes).toEqual([0]);
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});

describe("仕様 01 AC-18 (V0.X ボリューム全体と旧 compose 環境変数でのアップグレード起動・初期化完了)", () => {
  it("initializes with full V0.X data volume and V0.X compose env vars, preserves lockout failure count, and completes reset-legacy", async () => {
    const dataDir = await makeTempDataDir();
    const legacyHash = await bcrypt.hash("2468", 4);
    await fs.writeFile(
      path.join(dataDir, "config.json"),
      JSON.stringify({
        isSetupCompleted: true,
        pinHash: legacyHash,
        timezone: "Asia/Tokyo",
        stream: { bitrate: 1_000_000, maxFps: 30, maxSize: 1_280 },
      }),
      "utf8",
    );
    await fs.mkdir(path.join(dataDir, "browser-profile/Default"), { recursive: true });
    await fs.writeFile(path.join(dataDir, "browser-profile/Default/Preferences"), "{}", "utf8");
    await fs.writeFile(
      path.join(dataDir, "lockout.json"),
      JSON.stringify({
        consecutiveFailures: 3,
        lastFailureTimestamp: 1_700_000_000_000,
        isLocked: false,
      }),
      "utf8",
    );
    await fs.mkdir(path.join(dataDir, "telemetry"), { recursive: true });
    await fs.writeFile(
      path.join(dataDir, "telemetry/session-20260101-000000-abcd1234.jsonl"),
      '{"category":"log","event":"old"}\n',
      "utf8",
    );
    await fs.writeFile(path.join(dataDir, "unrelated-user-file.txt"), "keep", "utf8");

    const env = parseServerEnv({
      PORT: "8080",
      DATA_DIR: dataDir,
      NODE_ENV: "production",
      TUNNEL_TOKEN: "",
      BROWSER_URL: "https://www.youtube.com",
      DISPLAY_WIDTH: "1280",
      DISPLAY_HEIGHT: "720",
      FPS: "30",
      VIDEO_BITRATE: "1000k",
      ENCODER_MODE: "auto",
      VAAPI_DEVICE: "",
      LIBVA_DRIVER_NAME: "",
    });

    const clock = new FakeClock(1_700_000_000_000);
    const processExit = new FakeProcessExit();
    const subsystems = createTrackingSubsystems();
    const container = createAppContainer(env, {
      clock,
      processExit,
      browser: subsystems.browser,
      encoder: subsystems.encoder,
    });
    await container.coordinator.initialize();
    const app = createHttpServer(container);

    try {
      expect(subsystems.getEncoderProbeCount()).toBe(0);

      const statusRes = await app.inject({ method: "GET", url: "/api/status" });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json() as SystemStatusResponse).toMatchObject({
        legacyDataDetected: true,
        legacyPinRequired: true,
        isSetupCompleted: false,
        consecutiveFailures: 3,
        remainingAttempts: 7,
        isLocked: false,
      });

      const wrongPinRes = await app.inject({
        method: "POST",
        url: "/api/system/reset-legacy",
        payload: { pin: "9999" },
      });
      expect(wrongPinRes.statusCode).toBe(401);
      expect((wrongPinRes.json() as { remainingAttempts: number }).remainingAttempts).toBe(6);

      const okRes = await app.inject({
        method: "POST",
        url: "/api/system/reset-legacy",
        payload: { pin: "2468" },
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json() as SystemResetResponse).toEqual({ ok: true, restarting: true });

      expect(await pathExists(path.join(dataDir, "config.json"))).toBe(false);
      expect(await pathExists(path.join(dataDir, "browser-profile"))).toBe(false);
      expect(await pathExists(path.join(dataDir, "lockout.json"))).toBe(false);
      expect(await pathExists(path.join(dataDir, "telemetry"))).toBe(false);
      expect(await pathExists(path.join(dataDir, "unrelated-user-file.txt"))).toBe(true);

      expect(processExit.exitCodes).toEqual([]);
      expect(() => clock.advanceByMs(AUTH_SECURITY_CONSTANTS.lockoutShutdownDelayMs)).toThrow(
        FakeProcessExitError,
      );
      expect(processExit.exitCodes).toEqual([0]);
    } finally {
      await app.close();
      await container.dispose();
    }
  });
});
