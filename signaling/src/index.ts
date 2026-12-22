import { env } from "cloudflare:workers";
import { parseCredentialProtocols, SIGNAL_SUBPROTOCOL } from "../../shared/src/signaling/index.ts";
import { verifyCredential } from "./auth.ts";
import { ROLE_HEADER } from "./room.ts";

export { SignalingRoom } from "./room.ts";

const ROOM_NAME = "home";

export default {
  async fetch(request, _env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/ws") return new Response("Not Found", { status: 404 });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Upgrade Required", { status: 426 });
    }

    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    const { success } = await env.LIMITER.limit({ key: ip });
    if (!success) return new Response("Too Many Requests", { status: 429 });

    const credential = parseCredentialProtocols(request.headers.get("Sec-WebSocket-Protocol"));
    const role =
      credential &&
      (await verifyCredential(
        credential,
        { pairingToken: env.PAIRING_TOKEN, homeSecret: env.HOME_SECRET },
        Math.floor(Date.now() / 1000),
      ));
    if (!role) return new Response("Unauthorized", { status: 401 });

    const forwarded = new Request(request);
    forwarded.headers.set("Sec-WebSocket-Protocol", SIGNAL_SUBPROTOCOL);
    forwarded.headers.set(ROLE_HEADER, role);
    return ctx.exports.SignalingRoom.getByName(ROOM_NAME).fetch(forwarded);
  },
} satisfies ExportedHandler<Env>;
