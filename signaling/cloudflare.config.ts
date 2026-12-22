import { bindings, defineConfig, exports } from "cf/config";
import {
  SIGNAL_AUTH_ATTEMPTS_PER_MINUTE,
  SIGNAL_STALE_PEER_MS,
} from "../shared/src/signaling/constants.ts";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

declare const process: { env: Record<string, string | undefined> };

const LOCAL_WORKER_NAME = "tesroid-signal-local";
const DNS_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

function workerName(): string {
  const name = process.env.TESROID_WORKER_NAME?.trim() || LOCAL_WORKER_NAME;
  if (!DNS_LABEL.test(name)) {
    throw new Error(
      `TESROID_WORKER_NAME "${name}" must be 1-63 lowercase letters, digits or hyphens, not starting or ending with a hyphen`,
    );
  }
  return name;
}

export default defineConfig({
  worker: {
    name: workerName(),
    compatibilityDate: "2026-12-17",
    entrypoint,
    assets: { runWorkerFirst: ["/ws"] },
    exports: {
      SignalingRoom: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      PAIRING_TOKEN: bindings.secret(),
      HOME_SECRET: bindings.secret(),
      TURN_KEY_ID: bindings.secret(),
      TURN_KEY_API_TOKEN: bindings.secret(),
      TURN_API_BASE: bindings.text("https://rtc.live.cloudflare.com/v1/turn/keys"),
      STALE_PEER_MS: bindings.text(String(SIGNAL_STALE_PEER_MS)),
      LIMITER: bindings.rateLimit({
        namespace: "4101",
        simple: { limit: SIGNAL_AUTH_ATTEMPTS_PER_MINUTE, period: 60 },
      }),
    },
  },
});
