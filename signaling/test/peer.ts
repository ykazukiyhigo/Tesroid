import { exports } from "cloudflare:workers";
import {
  carCredentialProtocol,
  homeCredentialProtocol,
  SIGNAL_SUBPROTOCOL,
  type SignalServerMessage,
} from "../../shared/src/signaling/index.ts";
import { homeMac } from "../src/auth.ts";

export const CAR_TOKEN = "test-car-token";
export const HOME_SECRET = "test-home-secret";

let ipSeq = 0;
export function freshIp(): string {
  ipSeq += 1;
  return `198.51.${Math.floor(ipSeq / 250)}.${ipSeq % 250}`;
}

export async function upgrade(credential?: string, ip = freshIp()): Promise<Response> {
  const headers: Record<string, string> = { Upgrade: "websocket", "CF-Connecting-IP": ip };
  if (credential) headers["Sec-WebSocket-Protocol"] = `${SIGNAL_SUBPROTOCOL}, ${credential}`;
  return exports.default.fetch("https://signal.test/ws", { headers });
}

export async function homeCredential(secret = HOME_SECRET, ts = Math.floor(Date.now() / 1000)) {
  return homeCredentialProtocol(ts, await homeMac(secret, ts));
}

export function carCredential(token = CAR_TOKEN): string {
  return carCredentialProtocol(token);
}

export class Peer {
  readonly messages: SignalServerMessage[] = [];
  closeCode: number | null = null;

  constructor(
    readonly ws: WebSocket,
    readonly protocol: string | null,
  ) {
    ws.addEventListener("message", (e) => {
      if (e.data !== "pong") this.messages.push(JSON.parse(String(e.data)) as SignalServerMessage);
    });
    ws.addEventListener("close", (e) => {
      this.closeCode = e.code;
    });
  }

  send(value: unknown): void {
    this.ws.send(typeof value === "string" ? value : JSON.stringify(value));
  }

  async next(type: SignalServerMessage["type"], timeoutMs = 2000): Promise<SignalServerMessage> {
    const found = await waitFor(() => this.messages.find((m) => m.type === type), timeoutMs);
    if (!found) throw new Error(`no "${type}" message; got ${JSON.stringify(this.messages)}`);
    this.messages.splice(this.messages.indexOf(found), 1);
    return found;
  }

  async closed(timeoutMs = 2000): Promise<number> {
    const code = await waitFor(() => this.closeCode ?? undefined, timeoutMs);
    if (code === undefined) throw new Error("socket did not close");
    return code;
  }

  close(): void {
    if (this.closeCode === null) this.ws.close(1000, "test done");
  }
}

export async function connect(credential: string, ip?: string): Promise<Peer> {
  const res = await upgrade(credential, ip);
  if (res.status !== 101 || !res.webSocket) throw new Error(`upgrade failed: ${res.status}`);
  res.webSocket.accept();
  return new Peer(res.webSocket, res.headers.get("Sec-WebSocket-Protocol"));
}

export async function waitFor<T>(
  probe: () => T | undefined,
  timeoutMs: number,
): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) return undefined;
    await new Promise((r) => setTimeout(r, 10));
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
