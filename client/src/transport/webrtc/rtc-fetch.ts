import { DATACHANNEL_RPC_TIMEOUT_MS, type RpcRequest, type RpcResponse } from "@tesroid/shared";
import type { ClientClock, FetchLike } from "../ports.js";

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

export type RpcSender = (request: Omit<RpcRequest, "id">) => {
  readonly response: Promise<RpcResponse>;
  cancel(): void;
};

function headersToRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(headers).forEach((value, name) => {
    out[name] = value;
  });
  return out;
}

// Spec: docs/specs/12-webrtc-transport.md#2.6
export function createDataChannelFetch(send: RpcSender, clock: ClientClock): FetchLike {
  return (input, init) => {
    const url = new URL(input, "http://tesroid.invalid");
    const body = typeof init?.body === "string" ? init.body : null;
    const pending = send({
      method: (init?.method ?? "GET").toUpperCase(),
      path: `${url.pathname}${url.search}`,
      headers: headersToRecord(init?.headers),
      body,
    });
    return new Promise<Response>((resolve, reject) => {
      const timer = clock.setTimeout(() => {
        pending.cancel();
        reject(new TypeError("Failed to fetch: WebRTC RPC timed out"));
      }, DATACHANNEL_RPC_TIMEOUT_MS);
      pending.response.then(
        (res) => {
          clock.clearTimeout(timer);
          const body = NULL_BODY_STATUSES.has(res.status) ? null : res.body;
          resolve(new Response(body, { status: res.status, headers: res.headers }));
        },
        (error: unknown) => {
          clock.clearTimeout(timer);
          reject(error);
        },
      );
    });
  };
}
