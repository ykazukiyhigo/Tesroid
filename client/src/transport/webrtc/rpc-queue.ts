import type { RpcResponse } from "@tesroid/shared";

interface RpcEntry {
  readonly method: string;
  readonly frames: readonly Uint8Array<ArrayBuffer>[];
  sent: boolean;
  resolve(response: RpcResponse): void;
  reject(error: Error): void;
}

const RESENDABLE_METHODS = new Set(["GET", "HEAD"]);

// Spec: docs/specs/12-webrtc-transport.md#2.8
export class RpcQueue {
  private readonly entries = new Map<number, RpcEntry>();

  add(id: number, entry: Omit<RpcEntry, "sent">): void {
    this.entries.set(id, { ...entry, sent: false });
  }

  takeUnsent(): Uint8Array<ArrayBuffer>[] {
    const frames: Uint8Array<ArrayBuffer>[] = [];
    for (const entry of this.entries.values()) {
      if (entry.sent) continue;
      entry.sent = true;
      frames.push(...entry.frames);
    }
    return frames;
  }

  settle(response: RpcResponse): void {
    this.entries.get(response.id)?.resolve(response);
    this.entries.delete(response.id);
  }

  cancel(id: number): void {
    this.entries.delete(id);
  }

  channelLost(): void {
    for (const [id, entry] of this.entries) {
      if (!entry.sent || RESENDABLE_METHODS.has(entry.method)) {
        entry.sent = false;
        continue;
      }
      entry.reject(new TypeError("Failed to fetch: WebRTC peer connection closed"));
      this.entries.delete(id);
    }
  }

  rejectAll(): void {
    for (const entry of this.entries.values()) {
      entry.reject(new TypeError("Failed to fetch: WebRTC session closed"));
    }
    this.entries.clear();
  }
}
