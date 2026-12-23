import {
  DATACHANNEL_ABNORMAL_CLOSE_CODE,
  DataChannelReassembler,
  decodeRpcRequest,
  encodeCloseFrame,
  encodeRpc,
  fragmentMessage,
  isRpcPathAllowed,
  type RpcRequest,
  type RpcResponse,
  type WsCloseCode,
} from "@tesroid/shared";
import type {
  RemoteDevice,
  SessionConnectionId,
  SessionTransportPort,
} from "../../domains/session/ports.js";

export interface ServerDataChannel {
  sendMessageBinary(data: Uint8Array): boolean;
  bufferedAmount(): number;
  isOpen(): boolean;
  close(): void;
  onMessage(cb: (message: string | ArrayBuffer | Uint8Array) => void): void;
  onClosed(cb: () => void): void;
}

export interface WsSessionSink {
  handleWsOpen(transport: SessionTransportPort): void;
  handleWsBinaryMessage(connectionId: SessionConnectionId, payload: Uint8Array): Promise<void>;
  handleWsClose(connectionId: SessionConnectionId, closeCode: number): void;
}

export type RpcHandler = (request: RpcRequest) => Promise<RpcResponse>;

function toBytes(message: string | ArrayBuffer | Uint8Array): Uint8Array | null {
  if (typeof message === "string") return null;
  return message instanceof Uint8Array ? message : new Uint8Array(message);
}

function sendFramed(channel: ServerDataChannel, payload: Uint8Array): void {
  if (!channel.isOpen()) return;
  for (const frame of fragmentMessage(payload)) channel.sendMessageBinary(frame);
}

// Spec: docs/specs/12-webrtc-transport.md#2.5
export class DataChannelTransportAdapter implements SessionTransportPort {
  constructor(
    readonly id: SessionConnectionId,
    private readonly channel: ServerDataChannel,
    private readonly onLocalClose: (code: number) => void = () => {},
    readonly remoteDevice: RemoteDevice | null = null,
  ) {}

  sendBinary(data: Uint8Array): void {
    sendFramed(this.channel, data);
  }

  getBufferedAmount(): number {
    return this.channel.bufferedAmount();
  }

  close(code: WsCloseCode, reason?: string): void {
    if (!this.channel.isOpen()) return;
    this.onLocalClose(code);
    this.channel.sendMessageBinary(encodeCloseFrame(code, reason ?? ""));
    this.channel.close();
  }
}

// Spec: docs/specs/12-webrtc-transport.md#2.5
export function attachMediaChannel(
  id: SessionConnectionId,
  channel: ServerDataChannel,
  sink: WsSessionSink,
  onError: (phase: string, error: unknown) => void,
  remoteDevice: RemoteDevice | null = null,
): () => void {
  const reassembler = new DataChannelReassembler();
  let closeCode: number = DATACHANNEL_ABNORMAL_CLOSE_CODE;
  let closed = false;
  let chain = Promise.resolve();

  const finish = () => {
    if (closed) return;
    closed = true;
    chain = chain.then(() => sink.handleWsClose(id, closeCode)).catch((e) => onError("close", e));
  };

  sink.handleWsOpen(
    new DataChannelTransportAdapter(
      id,
      channel,
      (code) => {
        closeCode = code;
      },
      remoteDevice,
    ),
  );
  channel.onMessage((message) => {
    const bytes = toBytes(message);
    if (bytes === null || closed) return;
    const frame = reassembler.push(bytes);
    if (frame === null) return;
    if (frame.kind === "close") {
      closeCode = frame.code;
      channel.close();
      finish();
      return;
    }
    chain = chain
      .then(() => sink.handleWsBinaryMessage(id, frame.data))
      .catch((e) => onError("message", e));
  });
  channel.onClosed(finish);
  return finish;
}

// Spec: docs/specs/12-webrtc-transport.md#2.6
export function attachRpcChannel(
  channel: ServerDataChannel,
  handle: RpcHandler,
  onError: (phase: string, error: unknown) => void,
): void {
  const reassembler = new DataChannelReassembler();
  channel.onMessage((message) => {
    const bytes = toBytes(message);
    if (bytes === null) return;
    const frame = reassembler.push(bytes);
    if (frame?.kind !== "message") return;
    const request = decodeRpcRequest(frame.data);
    if (request === null) return;
    handle(request)
      .then((response) => sendFramed(channel, encodeRpc(response)))
      .catch((e) => onError("rpc", e));
  });
}

const RPC_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const RPC_FORWARDED_HEADERS = new Set(["authorization", "content-type", "accept"]);
// TEST-NET-1 (RFC 5737): never loopback, so loopback-only shortcuts still demand a bearer token.
export const RPC_REMOTE_ADDRESS = "192.0.2.1";

export interface InjectLike {
  inject(options: {
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    url: string;
    headers: Record<string, string>;
    payload?: string;
    remoteAddress: string;
  }): Promise<{ statusCode: number; headers: Record<string, unknown>; body: string }>;
}

// Spec: docs/specs/12-webrtc-transport.md#2.6
export function createInjectRpcHandler(app: InjectLike): RpcHandler {
  return async (request) => {
    const method = request.method.toUpperCase();
    if (!isRpcPathAllowed(request.path) || !RPC_METHODS.has(method)) {
      return {
        id: request.id,
        status: 400,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ error: "Bad request", code: "BAD_REQUEST" }),
      };
    }
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (RPC_FORWARDED_HEADERS.has(name.toLowerCase())) headers[name.toLowerCase()] = value;
    }
    const response = await app.inject({
      method: method as "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
      url: request.path,
      headers,
      ...(request.body === null ? {} : { payload: request.body }),
      remoteAddress: RPC_REMOTE_ADDRESS,
    });
    const contentType = response.headers["content-type"];
    const responseHeaders: Record<string, string> = {};
    if (typeof contentType === "string") responseHeaders["content-type"] = contentType;
    return {
      id: request.id,
      status: response.statusCode,
      headers: responseHeaders,
      body: response.body,
    };
  };
}
