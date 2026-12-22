import { describe, expect, it } from "vitest";
import {
  DATACHANNEL_CHUNK_BYTES,
  DataChannelReassembler,
  fragmentMessage,
} from "../src/signaling/index.js";

function roundTrip(payload: Uint8Array): Uint8Array | null {
  const reassembler = new DataChannelReassembler();
  let out: Uint8Array | null = null;
  for (const frame of fragmentMessage(payload)) {
    const result = reassembler.push(frame);
    if (result?.kind === "message") out = result.data;
  }
  return out;
}

describe("仕様 12 AC-01 断片化と復元", () => {
  it("16 KiB を超えるバイト列が断片に分かれ、元と同じバイト列に戻る", () => {
    const payload = new Uint8Array(100 * 1024 + 7);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;
    expect(fragmentMessage(payload).length).toBe(
      Math.ceil(payload.length / DATACHANNEL_CHUNK_BYTES),
    );
    expect(roundTrip(payload)).toEqual(payload);
  });

  it("空のメッセージも 1 断片で往復する", () => {
    expect(roundTrip(new Uint8Array(0))).toEqual(new Uint8Array(0));
  });
});
