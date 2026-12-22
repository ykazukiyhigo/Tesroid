import {
  DATACHANNEL_ABNORMAL_CLOSE_CODE,
  DataChannelReassembler,
  encodeCloseFrame,
  fragmentMessage,
} from "@tesroid/shared";
import {
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
  WS_READY_STATE,
} from "../ports.js";

export type ClientDataChannel = Pick<
  RTCDataChannel,
  "binaryType" | "readyState" | "send" | "close" | "onopen" | "onmessage" | "onclose"
>;

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

// Spec: docs/specs/12-webrtc-transport.md#2.5
export class DataChannelWebSocket implements WebSocketLike {
  binaryType = "arraybuffer";
  readyState: number = WS_READY_STATE.CONNECTING;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: WebSocketMessageEventLike) => void) | null = null;
  onclose: ((event: WebSocketCloseEventLike) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  private channel: ClientDataChannel | null = null;
  private readonly reassembler = new DataChannelReassembler();
  private closeInfo: WebSocketCloseEventLike | null = null;

  constructor(channel: Promise<ClientDataChannel>) {
    channel.then(
      (dc) => this.attach(dc),
      () => this.finish({ code: DATACHANNEL_ABNORMAL_CLOSE_CODE, reason: "" }),
    );
  }

  send(data: Uint8Array | ArrayBuffer): void {
    if (this.readyState !== WS_READY_STATE.OPEN || this.channel === null) return;
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    for (const frame of fragmentMessage(bytes)) this.channel.send(frame);
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState >= WS_READY_STATE.CLOSING) return;
    this.closeInfo = { code, reason };
    this.readyState = WS_READY_STATE.CLOSING;
    if (this.channel?.readyState === "open") this.channel.send(encodeCloseFrame(code, reason));
    this.channel?.close();
    if (this.channel === null) this.finish(this.closeInfo);
  }

  private attach(dc: ClientDataChannel): void {
    if (this.readyState >= WS_READY_STATE.CLOSING) {
      dc.close();
      return;
    }
    this.channel = dc;
    dc.binaryType = "arraybuffer";
    const open = () => {
      if (this.readyState !== WS_READY_STATE.CONNECTING) return;
      this.readyState = WS_READY_STATE.OPEN;
      this.onopen?.({});
    };
    dc.onopen = open;
    dc.onmessage = (event) => {
      const bytes = toBytes(event.data);
      if (bytes === null) return;
      const frame = this.reassembler.push(bytes);
      if (frame === null) return;
      if (frame.kind === "close") {
        this.closeInfo = { code: frame.code, reason: frame.reason };
        dc.close();
        this.finish(this.closeInfo);
        return;
      }
      const data = frame.data.buffer.slice(
        frame.data.byteOffset,
        frame.data.byteOffset + frame.data.byteLength,
      );
      this.onmessage?.({ data });
    };
    dc.onclose = () =>
      this.finish(this.closeInfo ?? { code: DATACHANNEL_ABNORMAL_CLOSE_CODE, reason: "" });
    if (dc.readyState === "open") open();
  }

  private finish(info: WebSocketCloseEventLike): void {
    if (this.readyState === WS_READY_STATE.CLOSED) return;
    this.readyState = WS_READY_STATE.CLOSED;
    this.onclose?.(info);
  }
}
