import type { SignalIceServer } from "../../shared/src/signaling/index.ts";

export type IssuedTurn = { iceServers: SignalIceServer[]; username: string; expiresAt: number };

export type TurnPort = {
  issue(ttlSeconds: number, nowSeconds: number): Promise<IssuedTurn | null>;
  revoke(username: string): Promise<void>;
};

export type TurnEnv = { TURN_KEY_ID?: string; TURN_KEY_API_TOKEN?: string; TURN_API_BASE: string };

export function cloudflareTurn(env: TurnEnv): TurnPort | null {
  const keyId = env.TURN_KEY_ID;
  const token = env.TURN_KEY_API_TOKEN;
  if (!keyId || !token) return null;
  const base = `${env.TURN_API_BASE.replace(/\/+$/, "")}/${encodeURIComponent(keyId)}`;
  const auth = { authorization: `Bearer ${token}` };
  return {
    async issue(ttlSeconds, nowSeconds) {
      const res = await fetch(`${base}/credentials/generate-ice-servers`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ ttl: ttlSeconds }),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { iceServers?: SignalIceServer[] | SignalIceServer };
      const iceServers = Array.isArray(body.iceServers)
        ? body.iceServers
        : body.iceServers
          ? [body.iceServers]
          : [];
      const username = iceServers.find((s) => s.username && s.credential)?.username;
      return username ? { iceServers, username, expiresAt: nowSeconds + ttlSeconds } : null;
    },
    async revoke(username) {
      await fetch(`${base}/credentials/${encodeURIComponent(username)}/revoke`, {
        method: "POST",
        headers: auth,
      });
    },
  };
}
