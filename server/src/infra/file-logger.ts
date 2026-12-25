import * as fs from "node:fs";
import path from "node:path";
import type { ServerLogEvent, ServerLogFields, StructuredLogger } from "./logger.js";

const KEEP_DAYS = 14;
const FILE = /^tesroid-(\d{4}-\d{2}-\d{2})\.jsonl$/;

// Spec: docs/specs/12-webrtc-transport.md#2.12 — keeps the structured log across container rebuilds.
export class FileTeeStructuredLogger implements StructuredLogger {
  private day: string | null = null;
  private stream: fs.WriteStream | null = null;

  constructor(
    private readonly inner: StructuredLogger,
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  info(event: ServerLogEvent, fields: ServerLogFields): void {
    this.inner.info(event, fields);
    const at = this.now();
    try {
      this.streamFor(at).write(`${JSON.stringify({ event, at: at.toISOString(), ...fields })}\n`);
    } catch {
      // Writing the file must never stop streaming; stdout still has the line.
    }
  }

  close(): Promise<void> {
    const stream = this.stream;
    this.stream = null;
    return new Promise((resolve) => (stream ? stream.end(resolve) : resolve()));
  }

  private streamFor(at: Date): fs.WriteStream {
    const day = at.toISOString().slice(0, 10);
    if (this.stream !== null && this.day === day) return this.stream;
    this.stream?.end();
    fs.mkdirSync(this.dir, { recursive: true });
    this.day = day;
    this.stream = fs.createWriteStream(path.join(this.dir, `tesroid-${day}.jsonl`), { flags: "a" });
    this.stream.on("error", () => {
      this.stream = null;
    });
    this.removeOld(at);
    return this.stream;
  }

  private removeOld(at: Date): void {
    const cutoff = new Date(at.getTime() - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
    for (const name of fs.readdirSync(this.dir)) {
      const day = FILE.exec(name)?.[1];
      if (day !== undefined && day < cutoff) fs.rmSync(path.join(this.dir, name), { force: true });
    }
  }
}
