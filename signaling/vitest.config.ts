import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
  plugins: [
    cloudflareTest({
      config: true,
      miniflare: {
        bindings: {
          PAIRING_TOKEN: "test-car-token",
          HOME_SECRET: "test-home-secret",
          TURN_KEY_ID: "test-key-id",
          TURN_KEY_API_TOKEN: "test-key-token",
          TURN_API_BASE: "https://turn.test/v1/turn/keys",
          STALE_PEER_MS: "1000",
          PAIRING_CODE_TTL_MS: "1500",
          ADMIN_INVITE_TTL_MS: "1500",
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
  },
});
