import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"
import webExtension from "vite-plugin-web-extension"

import { includeThirdPartyNotices } from "../../../../scripts/vite-notices.mjs"

export default defineConfig({
  // `OSZ_OUT_DIR` builds somewhere else, so that looking at work in progress never rewrites the
  // `dist` a person may have loaded in their own browser.
  build: { outDir: process.env.OSZ_OUT_DIR ?? "dist" },
  plugins: [
    react(),
    tailwindcss(),
    includeThirdPartyNotices({
      includeDevKitFonts: false,
      licenseFile: "examples/semantic-explorer/LICENSE",
    }),
    webExtension({
      // The content script is injected on demand with chrome.scripting, so it is not in the manifest.
      additionalInputs: ["src/content/main.ts"],
      disableAutoLaunch: true,
    }),
  ],
  resolve: { alias: { "@": new URL("src", import.meta.url).pathname } },
})
