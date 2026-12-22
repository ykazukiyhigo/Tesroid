import { isRecord } from "../protocol/codec-guards.js";

export type PeerSignal =
  | { readonly sdp: { readonly type: "offer" | "answer"; readonly sdp: string } }
  | {
      readonly candidate: {
        readonly candidate: string;
        readonly sdpMid: string | null;
        readonly sdpMLineIndex: number | null;
      };
    };

export function parsePeerSignal(data: unknown): PeerSignal | null {
  if (!isRecord(data)) return null;
  const sdp = data.sdp;
  if (
    isRecord(sdp) &&
    (sdp.type === "offer" || sdp.type === "answer") &&
    typeof sdp.sdp === "string"
  ) {
    return { sdp: { type: sdp.type, sdp: sdp.sdp } };
  }
  const candidate = data.candidate;
  if (isRecord(candidate) && typeof candidate.candidate === "string") {
    return {
      candidate: {
        candidate: candidate.candidate,
        sdpMid: typeof candidate.sdpMid === "string" ? candidate.sdpMid : null,
        sdpMLineIndex: typeof candidate.sdpMLineIndex === "number" ? candidate.sdpMLineIndex : null,
      },
    };
  }
  return null;
}
