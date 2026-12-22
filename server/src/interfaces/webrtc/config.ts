export interface WebRtcGatewayConfig {
  readonly signalUrl: string;
  readonly homeSecret: string;
}

// Spec: docs/specs/12-webrtc-transport.md#2.1
export function takeWebRtcConfig(
  env: Record<string, string | undefined> = process.env,
): WebRtcGatewayConfig | null {
  const signalUrl = env.SIGNAL_URL?.trim() ?? "";
  const homeSecret = env.SIGNAL_HOME_SECRET?.trim() ?? "";
  // Chrome and FFmpeg inherit this process's environment, so the secret must not stay in it.
  delete env.SIGNAL_HOME_SECRET;
  if (!/^wss?:\/\/\S+$/.test(signalUrl) || homeSecret.length === 0) {
    return null;
  }
  return { signalUrl, homeSecret };
}
