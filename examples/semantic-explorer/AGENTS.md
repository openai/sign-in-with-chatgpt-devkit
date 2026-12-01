# AGENTS.md

Instructions for AI coding agents setting up, building, testing, or modifying **Semantic Explorer**.

## Quick setup for a user

When a user asks you to install or set up this repository so they can use the Chrome extension:

### Option A: Download the latest release (default)

Prefer downloading the prebuilt zip from GitHub Releases unless the user wants to modify the extension or is offline:

1. Download and unzip the latest release into a local folder:
   ```sh
   curl -fsSL https://github.com/CyrusNuevoDia/semantic-explorer/releases/latest/download/semantic-explorer.zip -o semantic-explorer.zip
   unzip -q -o semantic-explorer.zip -d semantic-explorer
   ```
   Verify `semantic-explorer/manifest.json` exists.
2. Hand off the Chrome load step to the user with the exact absolute path to the unzipped `semantic-explorer` directory (see step 4 below).

### Option B: Build from source

1. **Check the toolchain.** Use Node.js 22.12 or later and npm.
2. **Install dependencies.** Run `npm ci` from the DevKit root.
3. **Build the extension.** Run `npm run build -w @semantic-explorer/extension` from the DevKit root. The extension builds to `examples/semantic-explorer/apps/extension/dist/`.

4. **Hand off the Chrome load step to the user.** Chrome does not allow loading unpacked extensions via CLI into a user's regular profile. Tell the user the exact absolute path to the unzipped release folder (or `<repo>/apps/extension/dist` when building from source) and give them these steps:
   1. Open `chrome://extensions` in Chrome (version 120 or later).
   2. Enable **Developer mode** (top right).
   3. Click **Load unpacked** and select that directory.
   4. Pin **Semantic Explorer** to the toolbar, open any web page, click the extension icon, and click **Sign in with ChatGPT**.

5. **After any code change**, rebuild (`npm run build`) and remind the user to click the reload icon for **Semantic Explorer** on `chrome://extensions`.

## Repository layout

DevKit npm workspaces under this directory:

- `apps/extension` — Chrome MV3 extension built with Vite (`vite-plugin-web-extension`), React 19, Tailwind CSS v4, shadcn/ui (Base UI primitives), Zustand, and `@headless-tree/react`.
  - `src/background.ts` — MV3 service worker (OAuth sign-in/sign-out, token refresh, click recording, account data cleanup).
  - `src/panel/` — Side panel UI, Zustand store (`store.ts`), controller (`controller.ts`), page session (`page-session.ts`), tree rows (`tree-row.tsx`, `outline-list.tsx`, `page-node.tsx`, `points.tsx`, `explore.tsx`), copy-as-Markdown (`copy.tsx`, `markdown.ts`), and settings screen (`settings-screen.tsx`, `usage-settings.tsx`, `model-settings.tsx`, `type-settings.tsx`).
  - `src/content/` — On-demand injected content script for DOM extraction, image reading, scroll sync, highlighting, and hidden inline view.
  - `src/pipeline/` — Streaming OpenAI Responses API calls (`sdk-stream.ts`, `model-stream.ts`), rate/concurrency limiter, frame batching, and image loading.
  - `src/settings/` — Settings resolution (`settings.ts`), appearance (`appearance.ts`), storage (`settings-storage.ts`), and per-account token usage storage (`usage-storage.ts`).
  - `src/cache/` — `chrome.storage.local` LRU outline cache (up to 200 pages) and prompt-version hashing.
  - `e2e/` — Playwright Chromium browser tests and speed benchmarks.
- `packages/outline` — Zero-dependency TypeScript library for prompts, XML prompt context, window/part planning, incremental stream parsers, arXiv URL rewriting, and verifiers. Consumed as TS source (no build step).
- `packages/chatgpt` — Sign in with ChatGPT OAuth PKCE flow, ID token verification, token refresh/revocation, model list fetching, and OpenAI SDK factory. Consumed as TS source (no build step).

## Commands

Run the direct commands from `examples/semantic-explorer` unless a different directory is specified.

| Task | With `just` | Direct npm command | Spends ChatGPT usage? |
| --- | --- | --- | --- |
| Build extension | `just build` | `npm run build` | No |
| Watch & rebuild | `just dev` | `npm run dev -w @semantic-explorer/extension` | No |
| Package zip | `just package` | Build then zip `apps/extension/dist` | No |
| Format & autofix | `just fmt` | `npx ultracite fix` | No |
| Lint check | — | `npx ultracite check` (or `npx oxlint`) | No |
| Typecheck all workspaces | `just typecheck` | `npm run typecheck` | No |
| Unit tests (all workspaces) | `just test` | `npm test` | No |
| Full local check | `just check` | `npx ultracite fix && npx ultracite check && npm run typecheck && npm test` | No |
| Browser E2E tests | `just e2e` | `npm run build && npm run e2e -w @semantic-explorer/extension` | Only if signed in |
| Speed benchmark | `just bench` | `npm run build && npm run bench -w @semantic-explorer/extension` | Yes |

### E2E browser setup (optional)

Playwright's Chromium is not installed by `npm ci`. Install once before running E2E tests:

```sh
cd apps/extension && npx playwright install chromium
```

- Without a saved terminal sign-in, E2E runs offline suites only.
- To run live-model E2E suites or benchmarks (spends the user's ChatGPT plan usage — ask before running):
  ```sh
  cd apps/extension && npm run sign-in
  ```
- Useful env vars: `OSZ_SPEED=default`, `OSZ_LIVE=1`, `OSZ_OUT_DIR=PATH` (relative to `apps/extension`).

## Codebase conventions

- **Linting & formatting:** Ultracite (`oxlint` + `oxfmt`) with `anti-slop` rules (`oxlint.config.ts`). Use `type` rather than `interface` (`typescript/consistent-type-definitions`). Always add the `u` flag to RegExps.
- **No hardcoded model options:** Never hardcode model slugs, reasoning efforts, or service tiers. Everything comes from the signed-in account's `/models` list.
- **Account-scoped data:** Anything tied to the signed-in account (outline cache, cached model list, cumulative token usage in `usage-storage.ts`, tab trails) must be keyed/checked against `accountId` and cleared in `clearAccountData` (`apps/extension/src/background.ts`) on sign-out.
- **Model requests:** Always set `store: false`. Every completed stream event reports `TokenUsage` (`inputTokens`, `cachedInputTokens`, `outputTokens`) which `controller.ts` records via `recordUsage`.
- **Verification before finishing:** Run `npx ultracite check`, `npm run typecheck`, `npm test`, and `npm run build`.
