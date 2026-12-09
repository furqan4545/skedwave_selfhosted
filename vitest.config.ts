import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Tests run inside the real Workers runtime (workerd) with real Durable Objects.
// Meta's Graph API is faked per test, see test/helpers.ts.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          META_APP_SECRET: "test-app-secret",
          META_VERIFY_TOKEN: "test-verify-token",
          ADMIN_PASSWORD: "correct horse battery",
          ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef",
          META_APP_ID: "APP1",
          // A small hourly limit keeps the budget tests fast. Production default is 750.
          DM_PER_HOUR: "20",
          // No gap between DMs in tests, so a drain sends the whole queue; the gap has its own test.
          DM_MIN_GAP_SECONDS: "0",
          COMMENT_DELAY_SECONDS: "0",
          // Local .dev.vars may point at a fake Graph server for previews; tests mock fetch instead.
          GRAPH_BASE_OVERRIDE: "",
        },
      },
    }),
  ],
});
