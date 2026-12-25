import type { CandidateType, RelayProtocol } from "@tesroid/shared";

export type TransportRoute = "P2P" | "TURN";

export interface LinkStats {
  readonly route: TransportRoute;
  readonly local?: CandidateType;
  readonly remote?: CandidateType;
  readonly relayProtocol?: RelayProtocol;
  readonly rttMs?: number;
  readonly bytesReceived: number;
}

const CANDIDATE_TYPES = new Set(["host", "srflx", "prflx", "relay"]);
const RELAY_PROTOCOLS = new Set(["udp", "tcp", "tls"]);

type CandidateStats = { candidateType?: string; relayProtocol?: string };

// Spec: docs/specs/12-webrtc-transport.md#2.9 / #2.11 — candidate types and timings only, never addresses.
export async function readLinkStats(pc: RTCPeerConnection): Promise<LinkStats | null> {
  const stats = await pc.getStats();
  let pair: RTCIceCandidatePairStats | undefined;
  stats.forEach((s) => {
    if (s.type === "transport" && s.selectedCandidatePairId) {
      pair = stats.get(s.selectedCandidatePairId) as RTCIceCandidatePairStats | undefined;
    }
  });
  if (pair === undefined) {
    stats.forEach((s) => {
      if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded") pair = s;
    });
  }
  if (pair === undefined) return null;
  const local = stats.get(pair.localCandidateId) as CandidateStats | undefined;
  const remote = stats.get(pair.remoteCandidateId) as CandidateStats | undefined;
  if (local?.candidateType === undefined) return null;
  const localType = CANDIDATE_TYPES.has(local.candidateType)
    ? (local.candidateType as CandidateType)
    : undefined;
  const remoteType =
    remote?.candidateType && CANDIDATE_TYPES.has(remote.candidateType)
      ? (remote.candidateType as CandidateType)
      : undefined;
  const relayProtocol =
    local.candidateType === "relay" &&
    local.relayProtocol &&
    RELAY_PROTOCOLS.has(local.relayProtocol)
      ? (local.relayProtocol as RelayProtocol)
      : undefined;
  const rtt = pair.currentRoundTripTime;
  return {
    route: local.candidateType === "relay" ? "TURN" : "P2P",
    ...(localType ? { local: localType } : {}),
    ...(remoteType ? { remote: remoteType } : {}),
    ...(relayProtocol ? { relayProtocol } : {}),
    ...(typeof rtt === "number" ? { rttMs: Math.round(rtt * 1000) } : {}),
    bytesReceived: pair.bytesReceived ?? 0,
  };
}

export async function selectedRoute(pc: RTCPeerConnection): Promise<TransportRoute | null> {
  return (await readLinkStats(pc))?.route ?? null;
}
