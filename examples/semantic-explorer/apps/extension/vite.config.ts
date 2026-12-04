import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"
import webExtension from "vite-plugin-web-extension"

import { extensionNotices } from "./build-notices.ts"

// `OSZ_OUT_DIR` builds separately from the extension a person may have loaded in Chrome.
const outDir = process.env.OSZ_OUT_DIR ?? "dist"

export default defineConfig({
  // Clear the default output so removed files cannot end up in a new package.
  build: { outDir, emptyOutDir: outDir === "dist" },
  plugins: [
    react(),
    tailwindcss(),
    webExtension({
      // The content script is injected on demand with chrome.scripting, so it is not in the manifest.
      additionalInputs: ["src/content/main.ts"],
      disableAutoLaunch: true,
    }),
    extensionNotices(),
  ],
  resolve: { alias: { "@": new URL("src", import.meta.url).pathname } },
})
