export const MAX_PENDING_PAIRINGS = 20;
export const MAX_PENDING_INVITES = 5;
export const DEVICE_NAME_MAX = 32;

export type DeviceKind = "car" | "admin";

export interface DeviceRecord {
  readonly id: string;
  readonly kind: DeviceKind;
  readonly name: string;
  readonly pinless: boolean;
  readonly createdAt: number;
  readonly lastSeen: number;
}

export interface PendingPairing {
  readonly id: string;
  readonly code: string;
  readonly hint: string;
  readonly expiresAt: number;
}

export type PairingStatus =
  | { readonly state: "pending" | "expired" | "unknown" }
  | { readonly state: "approved"; readonly deviceId: string };

export interface StartedPairing {
  readonly id: string;
  readonly code: string;
  readonly expiresAt: number;
}

export interface NewDevice {
  readonly kind: DeviceKind;
  readonly name: string;
  readonly pinless: boolean;
}

const DEFAULT_CAR: NewDevice = { kind: "car", name: "", pinless: true };

type DeviceRow = {
  id: string;
  kind: string;
  name: string;
  pinless: number;
  created_at: number;
  last_seen: number;
};

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function randomCode(): string {
  const [value = 0] = crypto.getRandomValues(new Uint32Array(1));
  return String(value % 1_000_000).padStart(6, "0");
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function normalizeDeviceName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  const printable = [...name].every((ch) => ch.charCodeAt(0) >= 0x20);
  return name.length <= DEVICE_NAME_MAX && printable ? name : null;
}

function toRecord(row: DeviceRow): DeviceRecord {
  return {
    id: row.id,
    kind: row.kind === "admin" ? "admin" : "car",
    name: row.name,
    pinless: row.pinless !== 0,
    createdAt: row.created_at,
    lastSeen: row.last_seen,
  };
}

// Spec: docs/specs/11-webrtc-signaling.md#2.6
export class DeviceRegistry {
  constructor(private readonly sql: SqlStorage) {
    sql.exec(
      "CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS pairings (id TEXT PRIMARY KEY, code TEXT NOT NULL, expires_at INTEGER NOT NULL, device_id TEXT)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS admin_invites (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)",
    );
    // Columns added after the first deployment (spec 11 §2.7); existing devices become cars.
    this.addColumn("devices", "kind", "TEXT NOT NULL DEFAULT 'car'");
    this.addColumn("devices", "name", "TEXT NOT NULL DEFAULT ''");
    this.addColumn("devices", "pinless", "INTEGER NOT NULL DEFAULT 1");
    this.addColumn("pairings", "hint", "TEXT NOT NULL DEFAULT ''");
  }

  private addColumn(table: string, column: string, definition: string): void {
    const columns = this.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray();
    if (!columns.some((c) => c.name === column)) {
      this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  device(deviceId: string): DeviceRecord | null {
    const row = this.sql
      .exec<DeviceRow>("SELECT * FROM devices WHERE id = ?", deviceId)
      .toArray()[0];
    return row === undefined ? null : toRecord(row);
  }

  // Returns the device and records the visit, or null for an unknown id or another kind.
  touch(deviceId: string, kind: DeviceKind, nowMs: number): DeviceRecord | null {
    const found = this.device(deviceId);
    if (found?.kind !== kind) return null;
    this.sql.exec("UPDATE devices SET last_seen = ? WHERE id = ?", nowMs, deviceId);
    return found;
  }

  addDevice(nowMs: number, device: NewDevice = DEFAULT_CAR): string {
    const id = crypto.randomUUID();
    this.sql.exec(
      "INSERT INTO devices (id, created_at, last_seen, kind, name, pinless) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      nowMs,
      nowMs,
      device.kind,
      device.name,
      device.pinless ? 1 : 0,
    );
    return id;
  }

  listDevices(): DeviceRecord[] {
    return this.sql
      .exec<DeviceRow>("SELECT * FROM devices ORDER BY created_at")
      .toArray()
      .map(toRecord);
  }

  // Spec: docs/specs/11-webrtc-signaling.md#2.7
  updateCar(
    deviceId: string,
    change: { readonly name?: string; readonly pinless?: boolean },
  ): DeviceRecord | null {
    const found = this.device(deviceId);
    if (found?.kind !== "car") return null;
    const name = change.name ?? found.name;
    const pinless = change.pinless ?? found.pinless;
    this.sql.exec(
      "UPDATE devices SET name = ?, pinless = ? WHERE id = ?",
      name,
      pinless ? 1 : 0,
      deviceId,
    );
    return { ...found, name, pinless };
  }

  removeDevice(deviceId: string): boolean {
    if (this.device(deviceId) === null) return false;
    this.sql.exec("DELETE FROM devices WHERE id = ?", deviceId);
    return true;
  }

  startPairing(nowMs: number, ttlMs: number, hint = ""): StartedPairing | null {
    this.sql.exec("DELETE FROM pairings WHERE expires_at < ? AND device_id IS NULL", nowMs);
    const pending = this.sql
      .exec<{ code: string }>("SELECT code FROM pairings WHERE device_id IS NULL")
      .toArray();
    if (pending.length >= MAX_PENDING_PAIRINGS) return null;
    const used = new Set(pending.map((row) => row.code));
    let code = randomCode();
    while (used.has(code)) code = randomCode();
    const id = randomHex(16);
    const expiresAt = nowMs + ttlMs;
    this.sql.exec(
      "INSERT INTO pairings (id, code, expires_at, device_id, hint) VALUES (?, ?, ?, NULL, ?)",
      id,
      code,
      expiresAt,
      hint,
    );
    return { id, code, expiresAt };
  }

  // Spec: docs/specs/11-webrtc-signaling.md#2.7
  pendingPairings(nowMs: number): PendingPairing[] {
    return this.sql
      .exec<{ id: string; code: string; hint: string; expires_at: number }>(
        "SELECT id, code, hint, expires_at FROM pairings WHERE device_id IS NULL AND expires_at >= ? ORDER BY expires_at",
        nowMs,
      )
      .toArray()
      .map((row) => ({ id: row.id, code: row.code, hint: row.hint, expiresAt: row.expires_at }));
  }

  pairingStatus(id: string, nowMs: number): PairingStatus {
    const row = this.sql
      .exec<{ expires_at: number; device_id: string | null }>(
        "SELECT expires_at, device_id FROM pairings WHERE id = ?",
        id,
      )
      .toArray()[0];
    if (row === undefined) return { state: "unknown" };
    if (row.device_id !== null) {
      this.sql.exec("DELETE FROM pairings WHERE id = ?", id);
      return { state: "approved", deviceId: row.device_id };
    }
    if (row.expires_at < nowMs) {
      this.sql.exec("DELETE FROM pairings WHERE id = ?", id);
      return { state: "expired" };
    }
    return { state: "pending" };
  }

  approvePairing(code: string, nowMs: number): boolean {
    const row = this.sql
      .exec<{ id: string }>(
        "SELECT id FROM pairings WHERE code = ? AND device_id IS NULL AND expires_at >= ?",
        code,
        nowMs,
      )
      .toArray()[0];
    return row !== undefined && this.approvePairingById(row.id, nowMs, DEFAULT_CAR);
  }

  // Spec: docs/specs/11-webrtc-signaling.md#2.7
  approvePairingById(id: string, nowMs: number, device: NewDevice): boolean {
    const row = this.sql
      .exec<{ id: string }>(
        "SELECT id FROM pairings WHERE id = ? AND device_id IS NULL AND expires_at >= ?",
        id,
        nowMs,
      )
      .toArray()[0];
    if (row === undefined) return false;
    this.sql.exec(
      "UPDATE pairings SET device_id = ? WHERE id = ?",
      this.addDevice(nowMs, device),
      id,
    );
    return true;
  }

  // Spec: docs/specs/11-webrtc-signaling.md#2.7
  async createInvite(
    nowMs: number,
    ttlMs: number,
  ): Promise<{ invite: string; expiresAt: number } | null> {
    this.sql.exec("DELETE FROM admin_invites WHERE expires_at < ?", nowMs);
    const pending = this.sql.exec("SELECT hash FROM admin_invites").toArray().length;
    if (pending >= MAX_PENDING_INVITES) return null;
    const invite = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const expiresAt = nowMs + ttlMs;
    this.sql.exec(
      "INSERT INTO admin_invites (hash, expires_at) VALUES (?, ?)",
      await sha256Hex(invite),
      expiresAt,
    );
    return { invite, expiresAt };
  }

  // Spec: docs/specs/11-webrtc-signaling.md#2.7
  async redeemInvite(invite: string, nowMs: number): Promise<string | null> {
    const hash = await sha256Hex(invite);
    const row = this.sql
      .exec<{ expires_at: number }>("SELECT expires_at FROM admin_invites WHERE hash = ?", hash)
      .toArray()[0];
    if (row === undefined) return null;
    this.sql.exec("DELETE FROM admin_invites WHERE hash = ?", hash);
    if (row.expires_at < nowMs) return null;
    return this.addDevice(nowMs, { kind: "admin", name: "", pinless: false });
  }
}
