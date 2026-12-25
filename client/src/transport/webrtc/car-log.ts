import {
  CAR_LOG_BATCH,
  CAR_LOG_MAX_BUFFER,
  type CarEvent,
  type CarEventBody,
  type PlaybackStateKind,
} from "@tesroid/shared";

// Spec: docs/specs/12-webrtc-transport.md#2.11 — the car's own record of its connection, sent home later.
export class CarLogBuffer {
  private readonly events: CarEvent[] = [];
  private seq = 0;

  constructor(private readonly now: () => Date = () => new Date()) {}

  record(body: CarEventBody): void {
    this.events.push({ ...body, at: this.now().toISOString(), seq: this.seq } as CarEvent);
    this.seq += 1;
    if (this.events.length > CAR_LOG_MAX_BUFFER) this.events.shift();
  }

  get size(): number {
    return this.events.length;
  }

  // Removes and returns the oldest batch.
  take(): CarEvent[] {
    return this.events.splice(0, CAR_LOG_BATCH);
  }
}

// Spec: docs/specs/12-webrtc-transport.md#2.11
export function currentNavigationType(): "navigate" | "reload" | "back_forward" | "prerender" {
  try {
    const entry = globalThis.performance?.getEntriesByType?.("navigation")[0] as
      | { type?: string }
      | undefined;
    const type = entry?.type;
    return type === "reload" || type === "back_forward" || type === "prerender" ? type : "navigate";
  } catch {
    return "navigate";
  }
}

const STALL_AFTER_MS = 2_000;
const PLAYING = new Set<PlaybackStateKind>(["LIVE", "INTERACTIVE", "CATCHUP"]);

// Spec: docs/specs/12-webrtc-transport.md#2.11 — a stall is 2 s without a drawn frame while playing.
export class PlaybackStallWatch {
  private lastFrameAtMs: number | null = null;
  private stalledSinceMs: number | null = null;
  private lastState: PlaybackStateKind = "LIVE";
  private lastBufferedMs = 0;

  constructor(private readonly note: (body: CarEventBody) => void) {}

  frameRendered(nowMs: number): void {
    this.lastFrameAtMs = nowMs;
    if (this.stalledSinceMs === null) return;
    const durationMs = Math.round(nowMs - this.stalledSinceMs);
    this.stalledSinceMs = null;
    this.note({
      event: "playback_stall",
      phase: "end",
      bufferedMs: this.lastBufferedMs,
      state: this.lastState,
      durationMs,
    });
  }

  tick(nowMs: number, state: PlaybackStateKind, bufferedMs: number, isStaticScreen: boolean): void {
    this.lastState = state;
    this.lastBufferedMs = Math.round(bufferedMs);
    if (this.stalledSinceMs !== null || this.lastFrameAtMs === null) return;
    if (!PLAYING.has(state) || isStaticScreen) {
      this.lastFrameAtMs = nowMs;
      return;
    }
    if (nowMs - this.lastFrameAtMs < STALL_AFTER_MS) return;
    this.stalledSinceMs = this.lastFrameAtMs;
    this.note({
      event: "playback_stall",
      phase: "start",
      bufferedMs: Math.round(bufferedMs),
      state,
    });
  }
}
