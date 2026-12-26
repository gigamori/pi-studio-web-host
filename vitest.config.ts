import { createRequire } from "node:module";
import path from "node:path";
import { defineConfig } from "vitest/config";

const require = createRequire(import.meta.url);
const { llamaExtensionPath } = require("pi-studio/scripts/llama-extension-path.cjs") as {
  llamaExtensionPath(piStudioRoot: string): string;
};

// See pi-studio's docs/dev/test-constraints.md, "Three environment variables relocate the config and session trees".
export default defineConfig({
  resolve: {
    alias: {
      "virtual:pi-coding-agent/llama-extension": llamaExtensionPath(
        path.dirname(require.resolve("pi-studio/package.json")),
      ),
    },
  },
  test: {
    setupFiles: ["./src/test-setup.ts"],
  },
});
