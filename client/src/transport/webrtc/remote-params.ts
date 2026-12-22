export interface RemoteTransportParams {
  readonly signalUrl: string;
  readonly pairingToken: string;
  readonly forceRelay: boolean;
}

export interface PageLocationLike {
  readonly protocol: string;
  readonly host: string;
  readonly hash: string;
}

// Spec: docs/specs/12-webrtc-transport.md#2.7
export function parseRemoteTransportParams(page: PageLocationLike): RemoteTransportParams | null {
  const params = new URLSearchParams(page.hash.replace(/^#/, ""));
  const pairingToken = params.get("pair")?.trim() ?? "";
  if (!/^[A-Za-z0-9_-]+$/.test(pairingToken)) return null;
  const explicit = params.get("signal")?.trim();
  const signalUrl =
    explicit && explicit.length > 0
      ? explicit
      : `${page.protocol === "https:" ? "wss:" : "ws:"}//${page.host}/ws`;
  if (!/^wss?:\/\/\S+$/.test(signalUrl)) return null;
  return { signalUrl, pairingToken, forceRelay: params.get("relay") === "1" };
}
