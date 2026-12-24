import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/* setup.test.ts のほかは本物の実行環境 (workerd) で、setup.test.ts は Node.js で動かす */
export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: {
              bindings: {
                SWITCHBOT_TOKEN: "test-token",
                SWITCHBOT_SECRET: "test-secret",
                ADMIN_PASSWORD: "test-password-0123456789",
              },
            },
          }),
        ],
        test: { name: "worker", include: ["test/worker.test.ts", "test/mcp.test.ts"] },
      },
      { test: { name: "node", include: ["test/setup.test.ts"] } },
    ],
  },
});
