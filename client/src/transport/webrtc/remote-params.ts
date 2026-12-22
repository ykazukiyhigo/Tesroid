export interface RemoteTransportParams {
  readonly signalUrl: string;
  readonly pairingToken: string;
}

// Spec: docs/specs/12-webrtc-transport.md#2.7
export function parseRemoteTransportParams(hash: string): RemoteTransportParams | null {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const signalUrl = params.get("signal")?.trim() ?? "";
  const pairingToken = params.get("pair")?.trim() ?? "";
  if (!/^wss?:\/\/\S+$/.test(signalUrl) || !/^[A-Za-z0-9_-]+$/.test(pairingToken)) {
    return null;
  }
  return { signalUrl, pairingToken };
}
