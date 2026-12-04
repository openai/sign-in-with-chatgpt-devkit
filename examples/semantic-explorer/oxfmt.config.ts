import { defineConfig } from "oxfmt"
import ultracite from "ultracite/oxfmt"

export default defineConfig({
  ...ultracite,
  // Fixtures are saved copies of third-party pages and must stay byte-for-byte.
  ignorePatterns: [...(ultracite.ignorePatterns ?? []), "apps/extension/e2e/fixtures/**"],
  printWidth: 100,
  semi: false,
})
