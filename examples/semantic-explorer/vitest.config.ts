import { fileURLToPath } from "node:url"

import { defineConfig } from "vitest/config"

export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL("apps/extension/src/", import.meta.url)) },
  },
  test: { hookTimeout: 30_000 },
})
