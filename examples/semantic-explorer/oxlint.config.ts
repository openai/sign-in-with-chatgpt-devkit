import { defineConfig } from "oxlint"
import antiSlop from "ultracite/oxlint/anti-slop"
import core from "ultracite/oxlint/core"
import react from "ultracite/oxlint/react"

export default defineConfig({
  extends: [core, react, antiSlop],
  ignorePatterns: [
    ...(core.ignorePatterns ?? []),
    "apps/extension/e2e/fixtures/**",
    // shadcn/ui components, vendored as the CLI generates them.
    "apps/extension/src/components/ui/**",
  ],
  rules: {
    "anti-slop/require-readable-spacing": "off",
    "typescript/consistent-type-definitions": ["error", "type"],
  },
})
