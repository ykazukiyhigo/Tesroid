import { describe, expect, it } from "vitest";
import { takeWebRtcConfig } from "../../src/interfaces/webrtc/config.js";

describe("仕様 12 AC-02 未設定時の無効化", () => {
  it("SIGNAL_URL か SIGNAL_HOME_SECRET のどちらかが欠けると WebRTC 経路の設定を返さない", () => {
    expect(takeWebRtcConfig({ SIGNAL_URL: "wss://signal.example/ws" })).toBeNull();
    expect(takeWebRtcConfig({ SIGNAL_HOME_SECRET: "secret" })).toBeNull();
    expect(takeWebRtcConfig({})).toBeNull();
  });
});

describe("仕様 12 AC-03 自宅鍵の環境変数からの除去", () => {
  it("設定を読み取ると SIGNAL_HOME_SECRET が環境から消える", () => {
    const env: Record<string, string | undefined> = {
      SIGNAL_URL: "wss://signal.example/ws",
      SIGNAL_HOME_SECRET: "secret",
    };
    expect(takeWebRtcConfig(env)).toEqual({
      signalUrl: "wss://signal.example/ws",
      homeSecret: "secret",
    });
    expect(env.SIGNAL_HOME_SECRET).toBeUndefined();
  });
});
