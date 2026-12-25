import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FileTeeStructuredLogger } from "../../src/infra/file-logger.js";
import type { StructuredLogger } from "../../src/infra/logger.js";
import type { WsSessionSink } from "../../src/interfaces/webrtc/channels.js";
import {
  describeRoute,
  HomePeer,
  type SignalingLinkHandlers,
} from "../../src/interfaces/webrtc/home-peer.js";

const sink: WsSessionSink = {
  handleWsOpen: () => {},
  handleWsBinaryMessage: async () => {},
  handleWsClose: () => {},
};

function startPeer(diagnostics = true) {
  const sent: object[] = [];
  const logs: { phase: string; fields?: Readonly<Record<string, string | number>> }[] = [];
  let handlers: SignalingLinkHandlers | null = null;
  const peer = new HomePeer({
    connect: (h) => {
      handlers = h;
      return { send: (m: object) => sent.push(m), ping: () => {}, close: () => {} };
    },
    createPeerConnection: () => {
      throw new Error("not used");
    },
    sink,
    rpc: async (request) => ({ id: request.id, status: 404, headers: {}, body: "" }),
    log: (phase, fields) => logs.push({ phase, fields }),
    diagnostics,
    timers: {
      setTimeout: () => 0,
      clearTimeout: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
    },
  });
  peer.start();
  return { peer, logs, sent, handlers: handlers as unknown as SignalingLinkHandlers };
}

describe("仕様 12 AC-36 自宅での車の出来事の記録", () => {
  it("既知の出来事だけを残し、未知の項目と未知の event は捨てる", () => {
    const { peer, logs, handlers } = startPeer();
    handlers.onMessage({
      type: "signal",
      data: {
        carLog: [
          { event: "page_load", navigation: "reload", at: "2026-12-25T07:00:00.000Z", seq: 0 },
          {
            event: "route",
            route: "TURN",
            local: "relay",
            relayProtocol: "tls",
            ip: "198.51.100.7",
            at: "2026-12-25T07:00:01.000Z",
            seq: 1,
          },
          { event: "network", online: false, at: "2026-12-25T07:00:02.000Z", seq: 2 },
          { event: "exfiltrate", secret: "x", at: "2026-12-25T07:00:03.000Z", seq: 3 },
        ],
      },
    });
    const car = logs.filter((l) => l.phase === "car_event").map((l) => l.fields);
    expect(car).toEqual([
      { carEvent: "page_load", carAt: "2026-12-25T07:00:00.000Z", carSeq: 0, navigation: "reload" },
      {
        carEvent: "route",
        carAt: "2026-12-25T07:00:01.000Z",
        carSeq: 1,
        route: "TURN",
        local: "relay",
        relayProtocol: "tls",
      },
      { carEvent: "network", carAt: "2026-12-25T07:00:02.000Z", carSeq: 2, online: "false" },
    ]);
    expect(JSON.stringify(logs)).not.toContain("198.51.100.7");
    peer.dispose();
  });

  it("1 分あたり 300 件を超えた分は捨てる", () => {
    const { peer, logs, handlers } = startPeer();
    for (let batch = 0; batch < 7; batch += 1) {
      handlers.onMessage({
        type: "signal",
        data: {
          carLog: Array.from({ length: 50 }, (_, i) => ({
            event: "signal_open",
            at: "2026-12-25T07:00:00.000Z",
            seq: batch * 50 + i,
          })),
        },
      });
    }
    expect(logs.filter((l) => l.phase === "car_event")).toHaveLength(300);
    peer.dispose();
  });

  it("自宅側の peer_route に通信方式を付ける", () => {
    expect(
      describeRoute({ local: { type: "srflx", transportType: "UDP" }, remote: { type: "relay" } }),
    ).toEqual({ route: "TURN", local: "srflx", remote: "relay", transport: "udp" });
  });
});

describe("仕様 12 AC-40 構造化ログのファイル保存", () => {
  it("日付ごとのファイルに 1 行 JSON で追記し、14 日より古いファイルを消す", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tesroid-log-"));
    fs.writeFileSync(path.join(dir, "tesroid-2026-12-01.jsonl"), "{}\n");
    fs.writeFileSync(path.join(dir, "keep-me.txt"), "x");
    const lines: string[] = [];
    const inner: StructuredLogger = { info: (event) => lines.push(event) };
    let now = new Date("2026-12-24T23:59:59.000Z");
    const logger = new FileTeeStructuredLogger(inner, dir, () => now);
    logger.info("power_transition", { from: "ACTIVE", to: "BUFFER_HOLD" });
    now = new Date("2026-12-25T00:00:01.000Z");
    logger.info("webrtc_lifecycle", { phase: "peer_route", route: "P2P" });
    await logger.close();
    const day1 = fs
      .readFileSync(path.join(dir, "tesroid-2026-12-24.jsonl"), "utf8")
      .trim()
      .split("\n");
    const day2 = fs
      .readFileSync(path.join(dir, "tesroid-2026-12-25.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(JSON.parse(day1[0] ?? "{}")).toMatchObject({
      event: "power_transition",
      to: "BUFFER_HOLD",
    });
    expect(JSON.parse(day2[0] ?? "{}")).toMatchObject({ event: "webrtc_lifecycle", route: "P2P" });
    expect(fs.existsSync(path.join(dir, "tesroid-2026-12-01.jsonl"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "keep-me.txt"))).toBe(true);
    expect(lines).toEqual(["power_transition", "webrtc_lifecycle"]);
  });
});

describe("仕様 12 AC-41 記録の有効・無効（自宅）", () => {
  it("無効なら diagnostics: false を伝え、届いた carLog も記録しない。有効なら true を伝える", () => {
    const off = startPeer(false);
    off.handlers.onMessage({ type: "welcome", role: "home", peer: "present" });
    off.handlers.onMessage({
      type: "signal",
      data: { carLog: [{ event: "signal_open", at: "2026-12-25T07:00:00.000Z", seq: 0 }] },
    });
    expect(off.sent).toContainEqual({ type: "signal", data: { diagnostics: false } });
    expect(off.logs.filter((l) => l.phase === "car_event")).toHaveLength(0);
    off.peer.dispose();

    const on = startPeer(true);
    on.handlers.onMessage({ type: "peer", state: "joined" });
    expect(on.sent).toContainEqual({ type: "signal", data: { diagnostics: true } });
    on.peer.dispose();
  });
});
