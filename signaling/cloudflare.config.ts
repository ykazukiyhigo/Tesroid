import { bindings, defineConfig, exports } from "cf/config";
import {
  SIGNAL_AUTH_ATTEMPTS_PER_MINUTE,
  SIGNAL_STALE_PEER_MS,
} from "../shared/src/signaling/constants.ts";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

declare const process: { env: Record<string, string | undefined> };

const LOCAL_WORKER_NAME = "tesroid-signal-local";
const PAIRING_CODE_TTL_MS = 5 * 60 * 1000;
const ADMIN_INVITE_TTL_MS = 10 * 60 * 1000;
const DNS_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

function workerDomains(): string[] {
  const domain = process.env.TESROID_WORKER_DOMAIN?.trim();
  if (!domain) return [];
  if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) {
    throw new Error(`TESROID_WORKER_DOMAIN "${domain}" is not a valid lowercase hostname`);
  }
  return [domain];
}

// Spec: docs/specs/13-remote-installer.md#2.3 — a custom domain replaces workers.dev unless asked to keep both.
function workersDevEnabled(): boolean {
  const flag = process.env.TESROID_WORKERS_DEV?.trim().toLowerCase();
  if (flag === "true") return true;
  if (flag === "false") return false;
  return workerDomains().length === 0;
}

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
    assets: { runWorkerFirst: ["/ws", "/", "/index.html", "/pair/api/*"] },
    domains: workerDomains(),
    workersDev: workersDevEnabled(),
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
      PAIRING_CODE_TTL_MS: bindings.text(String(PAIRING_CODE_TTL_MS)),
      ADMIN_INVITE_TTL_MS: bindings.text(String(ADMIN_INVITE_TTL_MS)),
      ASSETS: bindings.assets(),
      LIMITER: bindings.rateLimit({
        namespace: "4101",
        simple: { limit: SIGNAL_AUTH_ATTEMPTS_PER_MINUTE, period: 60 },
      }),
    },
  },
});
