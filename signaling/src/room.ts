import { DurableObject } from "cloudflare:workers";
import {
  type PeerRole,
  parseClientMessage,
  SIGNAL_SUBPROTOCOL,
  SIGNAL_TURN_TTL_SECONDS,
  type SignalCarDevice,
  SignalCloseCode,
  type SignalServerMessage,
} from "../../shared/src/signaling/index.ts";
import {
  type DeviceRecord,
  DeviceRegistry,
  type NewDevice,
  type PairingStatus,
  type PendingPairing,
  type StartedPairing,
} from "./device-registry.ts";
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
export const TRUST_HEADER = "x-tesroid-signal-trust";

type Attachment = {
  connId: string;
  role: PeerRole;
  joinedAtMs: number;
  status: "seated" | "evicted";
  // Set when a car joined with its registration cookie (spec 11 §2.8).
  deviceId?: string | null;
  trust?: string | null;
};

export interface AdminState {
  readonly pending: PendingPairing[];
  readonly devices: (DeviceRecord & { readonly current: boolean })[];
}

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
    if (deviceId !== null && this.devices.touch(deviceId, "car", Date.now()) === null) {
      return new Response("Unauthorized", { status: 401 });
    }
    const trust = deviceId === null ? null : request.headers.get(TRUST_HEADER);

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
      this.applyJoin(effects, server, role, nowMs, { deviceId, trust });
      this.notifyCarDevice();
      this.ctx.waitUntil(this.revokeOrphanedTurn());
    }
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: { "Sec-WebSocket-Protocol": SIGNAL_SUBPROTOCOL },
    });
  }

  isDevice(deviceId: string): boolean {
    return this.devices.touch(deviceId, "car", Date.now()) !== null;
  }

  isAdmin(deviceId: string): boolean {
    return this.devices.touch(deviceId, "admin", Date.now()) !== null;
  }

  addDevice(): string {
    return this.devices.addDevice(Date.now());
  }

  startPairing(hint: string): StartedPairing | null {
    return this.devices.startPairing(Date.now(), Number(this.env.PAIRING_CODE_TTL_MS), hint);
  }

  createAdminInvite(): Promise<{ invite: string; expiresAt: number } | null> {
    return this.devices.createInvite(Date.now(), Number(this.env.ADMIN_INVITE_TTL_MS));
  }

  redeemAdminInvite(invite: string): Promise<string | null> {
    return this.devices.redeemInvite(invite, Date.now());
  }

  // Spec: docs/specs/11-webrtc-signaling.md#2.7
  adminState(adminId: string): AdminState {
    return {
      pending: this.devices.pendingPairings(Date.now()),
      devices: this.devices.listDevices().map((d) => ({ ...d, current: d.id === adminId })),
    };
  }

  approvePairingById(id: string, device: NewDevice): boolean {
    return this.devices.approvePairingById(id, Date.now(), device);
  }

  // Spec: docs/specs/11-webrtc-signaling.md#2.8
  updateCar(id: string, change: { name?: string; pinless?: boolean }): boolean {
    const updated = this.devices.updateCar(id, change);
    if (updated === null) return false;
    if (this.seatedCarDeviceId() === id) this.notifyCarDevice();
    return true;
  }

  // Spec: docs/specs/11-webrtc-signaling.md#2.8
  revokeDevice(id: string): boolean {
    if (!this.devices.removeDevice(id)) return false;
    const car = this.seated("car");
    if (car && this.attachment(car)?.deviceId === id) {
      car.close(SignalCloseCode.DeviceRevoked, "device revoked");
      this.ctx.waitUntil(this.handleLeave(car));
    }
    const home = this.seated("home");
    if (home) send(home, { type: "device-revoked", id });
    return true;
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

  private seatedCarDeviceId(): string | null {
    const car = this.seated("car");
    return (car && this.attachment(car)?.deviceId) ?? null;
  }

  // Tells the home peer which registered device sits in the car seat (spec 11 §2.8).
  private notifyCarDevice(): void {
    const home = this.seated("home");
    const car = this.seated("car");
    const att = car && this.attachment(car);
    if (!home || !att) return;
    const record = att.deviceId ? this.devices.device(att.deviceId) : null;
    const device: SignalCarDevice | null =
      record === null ? null : { id: record.id, pinless: record.pinless, trust: att.trust ?? null };
    send(home, { type: "car-device", device });
  }

  private applyJoin(
    effects: RoomEffect[],
    server: WebSocket,
    role: PeerRole,
    nowMs: number,
    device: { deviceId: string | null; trust: string | null },
  ): void {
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
            deviceId: role === "car" ? device.deviceId : null,
            trust: role === "car" ? device.trust : null,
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
