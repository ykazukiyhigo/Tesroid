export interface RemoteTransportParams {
  readonly signalUrl: string;
  // null: the signaling Worker served this page and authenticates the device by its cookie.
  readonly pairingToken: string | null;
  readonly forceRelay: boolean;
}

export interface PageLocationLike {
  readonly protocol: string;
  readonly host: string;
  readonly hash: string;
}

// Spec: docs/specs/12-webrtc-transport.md#2.7
export function parseRemoteTransportParams(
  page: PageLocationLike,
  servedBySignalingWorker = false,
): RemoteTransportParams | null {
  const params = new URLSearchParams(page.hash.replace(/^#/, ""));
  const pair = params.get("pair")?.trim() ?? "";
  if (pair !== "" && !/^[A-Za-z0-9_-]+$/.test(pair)) return null;
  if (pair === "" && !servedBySignalingWorker) return null;
  const explicit = params.get("signal")?.trim();
  const signalUrl =
    explicit && explicit.length > 0
      ? explicit
      : `${page.protocol === "https:" ? "wss:" : "ws:"}//${page.host}/ws`;
  if (!/^wss?:\/\/\S+$/.test(signalUrl)) return null;
  return {
    signalUrl,
    pairingToken: pair === "" ? null : pair,
    forceRelay: params.get("relay") === "1",
  };
}
