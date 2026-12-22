export const MAX_PENDING_PAIRINGS = 20;

export type PairingStatus =
  | { readonly state: "pending" | "expired" | "unknown" }
  | { readonly state: "approved"; readonly deviceId: string };

export interface StartedPairing {
  readonly id: string;
  readonly code: string;
  readonly expiresAt: number;
}

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function randomCode(): string {
  const [value = 0] = crypto.getRandomValues(new Uint32Array(1));
  return String(value % 1_000_000).padStart(6, "0");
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
  }

  isDevice(deviceId: string, nowMs: number): boolean {
    const found =
      this.sql.exec("SELECT 1 FROM devices WHERE id = ?", deviceId).toArray().length > 0;
    if (found) this.sql.exec("UPDATE devices SET last_seen = ? WHERE id = ?", nowMs, deviceId);
    return found;
  }

  addDevice(nowMs: number): string {
    const id = crypto.randomUUID();
    this.sql.exec(
      "INSERT INTO devices (id, created_at, last_seen) VALUES (?, ?, ?)",
      id,
      nowMs,
      nowMs,
    );
    return id;
  }

  startPairing(nowMs: number, ttlMs: number): StartedPairing | null {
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
      "INSERT INTO pairings (id, code, expires_at, device_id) VALUES (?, ?, ?, NULL)",
      id,
      code,
      expiresAt,
    );
    return { id, code, expiresAt };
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
    if (row === undefined) return false;
    this.sql.exec("UPDATE pairings SET device_id = ? WHERE id = ?", this.addDevice(nowMs), row.id);
    return true;
  }
}
