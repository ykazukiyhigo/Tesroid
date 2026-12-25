import { createHmac } from "node:crypto";
import {
  homeAuthPayload,
  homeCredentialProtocol,
  SIGNAL_SUBPROTOCOL,
  type SignalServerMessage,
} from "@tesroid/shared";
import nodeDataChannel from "node-datachannel";
import { WebSocket } from "ws";
import type { AppContainer } from "../../app/index.js";
import { createInjectRpcHandler, type InjectLike } from "./channels.js";
import type { WebRtcGatewayConfig } from "./config.js";
import { HomePeer, type PeerConnectionFactory, type SignalingConnector } from "./home-peer.js";

export { takeWebRtcConfig, type WebRtcGatewayConfig } from "./config.js";

// Spec: docs/specs/11-webrtc-signaling.md#2.2
export function homeSignalProtocols(homeSecret: string, nowSeconds: number): string[] {
  const mac = createHmac("sha256", homeSecret)
    .update(homeAuthPayload(nowSeconds))
    .digest("base64url");
  return [SIGNAL_SUBPROTOCOL, homeCredentialProtocol(nowSeconds, mac)];
}

function wsSignalingConnector(config: WebRtcGatewayConfig): SignalingConnector {
  return (handlers) => {
    const socket = new WebSocket(
      config.signalUrl,
      homeSignalProtocols(config.homeSecret, Math.floor(Date.now() / 1000)),
    );
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      handlers.onClose();
    };
    socket.on("open", handlers.onOpen);
    socket.on("message", (raw, isBinary) => {
      if (isBinary) return;
      const text = raw.toString();
      if (text === "pong") return;
      try {
        handlers.onMessage(JSON.parse(text) as SignalServerMessage);
      } catch {
        // the signaling Worker only sends JSON besides "pong"
      }
    });
    socket.on("close", close);
    socket.on("error", close);
    return {
      send: (message) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
      },
      ping: () => {
        if (socket.readyState === WebSocket.OPEN) socket.send("ping");
      },
      close: () => socket.close(1000, "shutdown"),
    };
  };
}

const nodePeerConnectionFactory: PeerConnectionFactory = (iceServers) =>
  new nodeDataChannel.PeerConnection("tesroid-home", {
    iceServers: [...iceServers],
    maxMessageSize: 262_144,
  });

// Spec: docs/specs/12-webrtc-transport.md#2.2
export function startWebRtcGateway(
  app: InjectLike,
  container: AppContainer,
  config: WebRtcGatewayConfig,
): { dispose(): void } {
  const peer = new HomePeer({
    connect: wsSignalingConnector(config),
    createPeerConnection: nodePeerConnectionFactory,
    sink: container.coordinator,
    rpc: createInjectRpcHandler(app),
    log: (phase, fields) => container.logger.info("webrtc_lifecycle", { phase, ...fields }),
    diagnostics: container.env.webrtcDiagnostics === true,
    onDeviceRevoked: (deviceId) => {
      container.auth.revokeDeviceTrust(deviceId).catch(() => undefined);
    },
  });
  peer.start();
  return {
    dispose: () => {
      peer.dispose();
      nodeDataChannel.cleanup();
    },
  };
}
