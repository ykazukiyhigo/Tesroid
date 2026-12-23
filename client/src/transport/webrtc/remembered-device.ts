// Spec: docs/specs/12-webrtc-transport.md#2.10 — PIN-less login for a car registered with the signaling Worker.
export interface RememberedDevicePort {
  // True after an explicit disconnect, so the reload does not log straight back in.
  isPaused(): boolean;
  setPaused(paused: boolean): void;
  // Hands the home-issued token to the Worker, which keeps it in an HttpOnly cookie.
  remember(token: string): Promise<void>;
}

export interface RememberedDeviceEnv {
  readonly location: { readonly hash: string; readonly pathname: string; readonly search: string };
  readonly history: { replaceState(data: unknown, unused: string, url: string): void };
  readonly fetch: (input: string, init: RequestInit) => Promise<{ ok: boolean }>;
}

const PAUSED = "paused";

export class BrowserRememberedDevice implements RememberedDevicePort {
  constructor(private readonly env: RememberedDeviceEnv) {}

  isPaused(): boolean {
    return new URLSearchParams(this.env.location.hash.replace(/^#/, "")).get(PAUSED) === "1";
  }

  setPaused(paused: boolean): void {
    const params = new URLSearchParams(this.env.location.hash.replace(/^#/, ""));
    if (paused) params.set(PAUSED, "1");
    else params.delete(PAUSED);
    const hash = params.toString();
    const { pathname, search } = this.env.location;
    this.env.history.replaceState(null, "", `${pathname}${search}${hash ? `#${hash}` : ""}`);
  }

  async remember(token: string): Promise<void> {
    await this.env
      .fetch("/pair/api/trust", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
        credentials: "same-origin",
      })
      .catch(() => undefined);
  }
}
