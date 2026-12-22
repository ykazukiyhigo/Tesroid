import { DurableObject } from "cloudflare:workers";
import {
  type PeerRole,
  parseClientMessage,
  SIGNAL_SUBPROTOCOL,
  SIGNAL_TURN_TTL_SECONDS,
  SignalCloseCode,
  type SignalServerMessage,
} from "../../shared/src/signaling/index.ts";
import { DeviceRegistry, type PairingStatus, type StartedPairing } from "./device-registry.ts";
import {
  EMPTY_ROOM,
  otherRole,
  type RoomEffect,
  type RoomState,
  transitionRoom,
} from "./room-state.ts";
import { cloudflareTurn } from "./turn.ts";

export const ROLE_HEADER = "x-tesroid-signal-role";
export const DEVICE_HEADER = "x-tesroid-signal-device";

type Attachment = {
  connId: string;
  role: PeerRole;
  joinedAtMs: number;
  status: "seated" | "evicted";
};

const ROLES: readonly PeerRole[] = ["home", "car"];
const encoder = new TextEncoder();

export class SignalingRoom extends DurableObject<Env> {
  private readonly devices: DeviceRegistry;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.devices = new DeviceRegistry(ctx.storage.sql);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS turn_credentials (username TEXT PRIMARY KEY, conn_id TEXT NOT NULL)",
    );
  }

  override async fetch(request: Request): Promise<Response> {
    const role = request.headers.get(ROLE_HEADER);
    if (role !== "home" && role !== "car") return new Response("Bad Request", { status: 400 });
    const deviceId = request.headers.get(DEVICE_HEADER);
    if (deviceId !== null && !this.devices.isDevice(deviceId, Date.now())) {
      return new Response("Unauthorized", { status: 401 });
    }

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    const nowMs = Date.now();
    const { effects } = transitionRoom(this.roomState(), {
      kind: "join",
      role,
      nowMs,
      staleAfterMs: Number(this.env.STALE_PEER_MS),
    });

    const rejection = effects.find((e) => e.kind === "reject-newcomer");
    if (rejection) {
      server.accept();
      server.close(rejection.code, "seat occupied");
    } else {
      this.applyJoin(effects, server, role, nowMs);
      this.ctx.waitUntil(this.revokeOrphanedTurn());
    }
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: { "Sec-WebSocket-Protocol": SIGNAL_SUBPROTOCOL },
    });
  }

  isDevice(deviceId: string): boolean {
    return this.devices.isDevice(deviceId, Date.now());
  }

  addDevice(): string {
    return this.devices.addDevice(Date.now());
  }

  startPairing(): StartedPairing | null {
    return this.devices.startPairing(Date.now(), Number(this.env.PAIRING_CODE_TTL_MS));
  }

  pairingStatus(id: string): PairingStatus {
    return this.devices.pairingStatus(id, Date.now());
  }

  approvePairing(code: string): boolean {
    return this.devices.approvePairing(code, Date.now());
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const me = this.attachment(ws);
    if (me?.status !== "seated") return;
    if (typeof message !== "string") {
      ws.close(SignalCloseCode.InvalidMessage, "binary not allowed");
      return;
    }
    const parsed = parseClientMessage(message, encoder.encode(message).byteLength);
    if (!parsed.ok) {
      ws.close(parsed.closeCode, "invalid message");
      return;
    }
    if (parsed.message.type === "signal") {
      const peer = this.seated(otherRole(me.role));
      if (peer) send(peer, { type: "signal", data: parsed.message.data });
      else send(ws, { type: "peer-absent" });
      return;
    }
    send(ws, await this.issueTurn(me.connId));
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    await this.handleLeave(ws);
    try {
      ws.close(code === 1005 ? 1000 : code, "closed");
    } catch {
      // already closed by the runtime
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.handleLeave(ws);
  }

  private applyJoin(effects: RoomEffect[], server: WebSocket, role: PeerRole, nowMs: number): void {
    for (const effect of effects) {
      switch (effect.kind) {
        case "evict-seated": {
          const seated = this.seated(effect.role);
          const att = seated && this.attachment(seated);
          if (seated && att) {
            seated.serializeAttachment({ ...att, status: "evicted" } satisfies Attachment);
            seated.close(effect.code, "replaced");
            this.ctx.waitUntil(this.revokeTurnFor(att.connId));
          }
          break;
        }
        case "seat-newcomer": {
          this.ctx.acceptWebSocket(server, [role]);
          server.serializeAttachment({
            connId: crypto.randomUUID(),
            role,
            joinedAtMs: nowMs,
            status: "seated",
          } satisfies Attachment);
          break;
        }
        case "send-newcomer":
          send(server, effect.message);
          break;
        case "send-seated": {
          const seated = this.seated(effect.role);
          if (seated) send(seated, effect.message);
          break;
        }
        case "reject-newcomer":
          break;
      }
    }
  }

  private async handleLeave(ws: WebSocket): Promise<void> {
    const me = this.attachment(ws);
    if (me?.status !== "seated") return;
    ws.serializeAttachment({ ...me, status: "evicted" } satisfies Attachment);
    const state: RoomState = {
      ...this.roomState(),
      [me.role]: { kind: "occupied", lastSeenMs: 0 },
    };
    const { effects } = transitionRoom(state, { kind: "leave", role: me.role, nowMs: Date.now() });
    for (const effect of effects) {
      if (effect.kind !== "send-seated") continue;
      const seated = this.seated(effect.role);
      if (seated) send(seated, effect.message);
    }
    await this.revokeTurnFor(me.connId);
  }

  private roomState(): RoomState {
    const state: Record<PeerRole, RoomState[PeerRole]> = { ...EMPTY_ROOM };
    for (const role of ROLES) {
      const ws = this.seated(role);
      const att = ws && this.attachment(ws);
      if (!ws || !att) continue;
      const pong = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
      state[role] = { kind: "occupied", lastSeenMs: Math.max(att.joinedAtMs, pong) };
    }
    return state;
  }

  private seated(role: PeerRole): WebSocket | undefined {
    return this.ctx.getWebSockets(role).find((ws) => this.attachment(ws)?.status === "seated");
  }

  private attachment(ws: WebSocket): Attachment | null {
    return ws.deserializeAttachment() as Attachment | null;
  }

  private async issueTurn(connId: string): Promise<SignalServerMessage> {
    const turn = cloudflareTurn(this.env);
    const issued = await turn
      ?.issue(SIGNAL_TURN_TTL_SECONDS, Math.floor(Date.now() / 1000))
      .catch(() => null);
    if (!issued) return { type: "turn-unavailable" };
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO turn_credentials (username, conn_id) VALUES (?, ?)",
      issued.username,
      connId,
    );
    return { type: "turn", iceServers: issued.iceServers, expiresAt: issued.expiresAt };
  }

  private async revokeTurnFor(connId: string): Promise<void> {
    const rows = this.ctx.storage.sql
      .exec<{ username: string }>("SELECT username FROM turn_credentials WHERE conn_id = ?", connId)
      .toArray();
    await this.revoke(rows.map((r) => r.username));
  }

  private async revokeOrphanedTurn(): Promise<void> {
    const live = new Set(
      ROLES.flatMap((role) => {
        const ws = this.seated(role);
        const att = ws && this.attachment(ws);
        return att ? [att.connId] : [];
      }),
    );
    const rows = this.ctx.storage.sql
      .exec<{ username: string; conn_id: string }>("SELECT username, conn_id FROM turn_credentials")
      .toArray();
    await this.revoke(rows.filter((r) => !live.has(r.conn_id)).map((r) => r.username));
  }

  private async revoke(usernames: string[]): Promise<void> {
    const turn = cloudflareTurn(this.env);
    for (const username of usernames) {
      await turn?.revoke(username).catch(() => undefined);
      this.ctx.storage.sql.exec("DELETE FROM turn_credentials WHERE username = ?", username);
    }
  }
}

function send(ws: WebSocket, message: SignalServerMessage): void {
  try {
    ws.send(JSON.stringify(message));
  } catch {
    // the peer closed between lookup and send; its close handler cleans up
  }
}
