import { isFiniteNumber, isRecord, textDecoder, textEncoder } from "../protocol/codec-guards.js";

export const DATACHANNEL_CHUNK_BYTES = 16 * 1024;
export const DATACHANNEL_MEDIA_LABEL_PREFIX = "tesroid-media:";
export const DATACHANNEL_RPC_LABEL = "tesroid-rpc";
export const DATACHANNEL_RPC_TIMEOUT_MS = 30_000;
export const DATACHANNEL_ABNORMAL_CLOSE_CODE = 1006;

export const DataChannelFrameKind = {
  More: 0x00,
  Final: 0x01,
  Close: 0x02,
} as const;

export type DataChannelFrame =
  | { readonly kind: "message"; readonly data: Uint8Array }
  | { readonly kind: "close"; readonly code: number; readonly reason: string };

export function fragmentMessage(
  payload: Uint8Array,
  chunkBytes: number = DATACHANNEL_CHUNK_BYTES,
): Uint8Array<ArrayBuffer>[] {
  const frames: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  do {
    const end = Math.min(offset + chunkBytes, payload.byteLength);
    const frame = new Uint8Array(1 + end - offset);
    frame[0] = end === payload.byteLength ? DataChannelFrameKind.Final : DataChannelFrameKind.More;
    frame.set(payload.subarray(offset, end), 1);
    frames.push(frame);
    offset = end;
  } while (offset < payload.byteLength);
  return frames;
}

export function encodeCloseFrame(code: number, reason: string): Uint8Array<ArrayBuffer> {
  const body = textEncoder.encode(JSON.stringify({ code, reason }));
  const frame = new Uint8Array(1 + body.byteLength);
  frame[0] = DataChannelFrameKind.Close;
  frame.set(body, 1);
  return frame;
}

export class DataChannelReassembler {
  private parts: Uint8Array[] = [];
  private pendingBytes = 0;

  push(frame: Uint8Array): DataChannelFrame | null {
    const kind = frame[0];
    const body = frame.subarray(1);
    if (kind === DataChannelFrameKind.Close) {
      this.reset();
      return decodeClose(body);
    }
    if (kind !== DataChannelFrameKind.More && kind !== DataChannelFrameKind.Final) {
      throw new Error(`unknown datachannel frame kind: ${String(kind)}`);
    }
    this.parts.push(body.slice());
    this.pendingBytes += body.byteLength;
    if (kind === DataChannelFrameKind.More) return null;
    const data = new Uint8Array(this.pendingBytes);
    let offset = 0;
    for (const part of this.parts) {
      data.set(part, offset);
      offset += part.byteLength;
    }
    this.reset();
    return { kind: "message", data };
  }

  private reset(): void {
    this.parts = [];
    this.pendingBytes = 0;
  }
}

function decodeClose(body: Uint8Array): DataChannelFrame {
  try {
    const value: unknown = JSON.parse(textDecoder.decode(body));
    if (isRecord(value) && isFiniteNumber(value.code)) {
      return {
        kind: "close",
        code: value.code,
        reason: typeof value.reason === "string" ? value.reason : "",
      };
    }
  } catch {
    // fall through to the abnormal close below
  }
  return { kind: "close", code: DATACHANNEL_ABNORMAL_CLOSE_CODE, reason: "" };
}

export interface RpcRequest {
  readonly id: number;
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
}

export interface RpcResponse {
  readonly id: number;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export function encodeRpc(message: RpcRequest | RpcResponse): Uint8Array {
  return textEncoder.encode(JSON.stringify(message));
}

export function decodeRpcRequest(bytes: Uint8Array): RpcRequest | null {
  const value = parseJson(bytes);
  if (
    !isRecord(value) ||
    !isFiniteNumber(value.id) ||
    typeof value.method !== "string" ||
    typeof value.path !== "string" ||
    !isStringRecord(value.headers) ||
    !(typeof value.body === "string" || value.body === null)
  ) {
    return null;
  }
  return {
    id: value.id,
    method: value.method,
    path: value.path,
    headers: value.headers,
    body: value.body,
  };
}

export function decodeRpcResponse(bytes: Uint8Array): RpcResponse | null {
  const value = parseJson(bytes);
  if (
    !isRecord(value) ||
    !isFiniteNumber(value.id) ||
    !isFiniteNumber(value.status) ||
    !isStringRecord(value.headers) ||
    typeof value.body !== "string"
  ) {
    return null;
  }
  return { id: value.id, status: value.status, headers: value.headers, body: value.body };
}

export function isRpcPathAllowed(path: string): boolean {
  return path.startsWith("/api/");
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(textDecoder.decode(bytes));
  } catch {
    return null;
  }
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((v) => typeof v === "string");
}
