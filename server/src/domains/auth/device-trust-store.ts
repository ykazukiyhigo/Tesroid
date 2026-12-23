import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { AtomicJsonStore, Clock } from "../../infra/index.js";

export interface DeviceTrustStoreDeps {
  readonly clock: Clock;
  readonly store: AtomicJsonStore;
  readonly filePath: string;
}

interface TrustRecord {
  readonly tokenSha256: string;
  readonly issuedAtMs: number;
}

interface TrustFile {
  readonly version: 1;
  readonly devices: Record<string, TrustRecord>;
}

const DEVICE_ID = /^[0-9a-f-]{36}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

function sha256(text: string): Buffer {
  return createHash("sha256").update(text).digest();
}

function parseFile(value: unknown): Map<string, TrustRecord> {
  const records = new Map<string, TrustRecord>();
  if (typeof value !== "object" || value === null) return records;
  const devices = (value as { devices?: unknown }).devices;
  if (typeof devices !== "object" || devices === null) return records;
  for (const [id, record] of Object.entries(devices)) {
    const { tokenSha256, issuedAtMs } = (record ?? {}) as Partial<TrustRecord>;
    if (DEVICE_ID.test(id) && typeof tokenSha256 === "string" && SHA256_HEX.test(tokenSha256)) {
      records.set(id, { tokenSha256, issuedAtMs: Number(issuedAtMs) || 0 });
    }
  }
  return records;
}

// Spec: docs/specs/12-webrtc-transport.md#2.10 — remembered cars; only token hashes are persisted.
export class DeviceTrustStore {
  private records: Map<string, TrustRecord> | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly deps: DeviceTrustStoreDeps) {}

  private async loaded(): Promise<Map<string, TrustRecord>> {
    if (this.records === null) {
      // A corrupt file only costs a PIN entry, so it is treated as empty rather than fatal.
      const raw = await this.deps.store.readJson<unknown>(this.deps.filePath).catch(() => null);
      this.records ??= parseFile(raw);
    }
    return this.records;
  }

  private persist(): Promise<void> {
    const records = this.records ?? new Map<string, TrustRecord>();
    const data: TrustFile = { version: 1, devices: Object.fromEntries(records) };
    this.writing = this.writing
      .catch(() => undefined)
      .then(() => this.deps.store.writeJsonAtomic(this.deps.filePath, data));
    return this.writing;
  }

  async issue(deviceId: string): Promise<string> {
    const records = await this.loaded();
    const token = randomBytes(32).toString("hex");
    records.set(deviceId, {
      tokenSha256: sha256(token).toString("hex"),
      issuedAtMs: this.deps.clock.nowMs(),
    });
    await this.persist();
    return token;
  }

  async verify(deviceId: string, token: string): Promise<boolean> {
    const record = (await this.loaded()).get(deviceId);
    if (record === undefined) return false;
    const expected = Buffer.from(record.tokenSha256, "hex");
    return timingSafeEqual(sha256(token), expected);
  }

  async revoke(deviceId: string): Promise<void> {
    const records = await this.loaded();
    if (records.delete(deviceId)) await this.persist();
  }

  // Synchronous in memory so a PIN change takes effect before any later frame is handled.
  revokeAll(): Promise<void> {
    this.records = new Map();
    return this.persist();
  }
}
