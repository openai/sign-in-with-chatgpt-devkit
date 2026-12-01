# Semantic Explorer

Reading a long web page forces a choice: read everything from top to bottom, or skim and miss the structure. **Semantic Explorer** turns any web page into an interactive outline in Chrome's side panel so you can see the whole page at a glance, zoom into the sections you care about, or zoom out to find related pages.

An OpenAI model writes the outline using your own ChatGPT plan through Sign in with ChatGPT. You don't configure an API key, and the project runs no server.

Semantic Explorer is an independent open-source project. It isn't affiliated with or endorsed by OpenAI.

## How it works

Think of a page as a nested tree of bullets, like an outliner (Roam or Workflowy). Each level gives you a different altitude over the same page:

```text
- Page title  (one-sentence summary of the whole page)
  • Section heading  (one-sentence gist)
    + Short point from that section
      + Sourced bullet from the web  (with link)
```

- **Page.** The top node shows the page's title and a one-sentence summary. Clicking the title scrolls the page to the top.
- **Sections.** Under the page sit its main sections, each with a heading and a one-sentence gist. Clicking a heading scrolls the page to that section and highlights it.
- **Points.** Expanding a section asks the model for up to 10 short points tied to the exact paragraphs behind them. Clicking a point scrolls the page to those paragraphs.
- **Explore.** Expanding a point (or any bullet under it) runs a web search and adds 4 to 6 sourced bullets with links that open in a new tab.
- **Related pages.** Collapsing the page node zooms out: the model searches the web and adds related pages beside the current page in your tab's trail.

The side panel never duplicates the page's raw prose. Instead, it acts as a live map where clicking any row jumps straight to the text on the page.

## Install

The extension isn't on the Chrome Web Store. Download the latest prebuilt zip from GitHub Releases (or build it from source) and load it as an unpacked extension in Chrome 120 or later.

### Download the latest release

1. Download [semantic-explorer.zip](https://github.com/CyrusNuevoDia/semantic-explorer/releases/latest/download/semantic-explorer.zip) and unzip it into a folder (for example, `semantic-explorer`).
2. In Chrome, open `chrome://extensions`.
3. Turn on **Developer mode** in the top right.
4. Click **Load unpacked** and select the unzipped folder.
5. Pin **Semantic Explorer** from Chrome's **Extensions** menu so it stays on your toolbar.

### Set up with an AI agent

If you use a coding agent, point it at this repository and ask it to set up the extension. The repository includes [AGENTS.md](AGENTS.md) with the commands to download and unzip the latest release (or build from source) and the Chrome load steps.

### Build from source

You need Chrome 120 or later and either [mise](https://mise.jdx.dev) (which installs the pinned versions of `bun`, `just`, and `node` from `mise.toml`) or [Bun](https://bun.sh) 1.4 or later.

If `mise` isn't activated in your shell, prefix each command with `mise exec --` (for example, `mise exec -- just build`).

To build the extension, follow these steps:

1. Clone this repository and open its root directory.
2. If you use `mise`, install the pinned tools:

   ```sh
   mise trust && mise install
   ```

3. Install the dependencies:

   ```sh
   bun install
   ```

4. Build the extension into `apps/extension/dist`:

   ```sh
   just build
   ```

   If you don't have `just` installed, run `bun run build` instead.

5. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and select `apps/extension/dist`.

After you rebuild the extension, click the reload button for **Semantic Explorer** on `chrome://extensions`.

## Sign in

To sign in and outline your first page, follow these steps:

1. Open any `http` or `https` page that you want to outline.
2. Click **Semantic Explorer** on the Chrome toolbar.
3. In the side panel, click **Sign in with ChatGPT**.
4. Approve the request on OpenAI's sign-in page. The sign-in tab closes, Chrome returns to your page, and the panel outlines it.

Plan usage through Sign in with ChatGPT requires an eligible ChatGPT plan. For eligibility details, see [OpenAI's article about Sign in with ChatGPT](https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt). Every model request counts toward your plan's usage. If your account isn't eligible or you reach your usage limit, the panel explains why and links to your usage settings on `chatgpt.com`.

## Use

After you sign in, clicking **Semantic Explorer** outlines the active tab. While the panel is open, it follows whichever tab you switch to. If a page already has a cached outline, the panel shows it immediately. Otherwise, the page appears as a collapsed node with its description, and expanding that node outlines it.

If a page is still loading behind a bot check or slow client render when you click, the panel waits up to 90 seconds for a check or 10 seconds for slow content, then outlines the page once it appears. Click **Stop** to end the wait early.

Every node has a toggle on its left: a dot (with a halo when collapsed) for page and section nodes, and a `+` or `-` for web-search nodes. Click a toggle to expand or collapse a row, or navigate with the keyboard: Up and Down move between rows, Right expands, and Left collapses.

Content images on the page, such as charts and screenshots, are sent with the text so gists and points can describe what an image shows.

### Copy as Markdown

To copy a node and its subtree as Markdown, hover over the row and click the copy button, or select the row with the arrow keys and press Command+C (Ctrl+C on Windows and Linux). Copying a page or section expands any unloaded sections and points needed to cover the article (without running web searches) and copies the full subtree, including any web-search bullets you already opened.

### Zoom out to related pages

To find pages related to the one you're reading, collapse the page node. The panel runs a web search and adds related pages as sibling nodes after the current page, each with a title, a one-sentence gist, and its host.

Click a related page's dot to navigate the tab there and outline it. The page you left stays in the tab's trail with its cached outline, so returning with Chrome's **Back** button restores it without a new request. Links to arXiv papers automatically open their HTML versions so the extension can extract them cleanly.

### Settings

Click the **Settings** button in the panel's top bar to open settings. Click the back arrow or press Escape to return to the outline.

| Section or control | What it does |
| --- | --- |
| **Account** | Shows the signed-in account and **Sign out**, which removes local tokens, asks OpenAI to revoke the refresh token, and clears cached outlines, usage totals, and trails. |
| **Usage** | Shows cumulative token totals for the signed-in account: total input tokens, cached input tokens (with cache-hit percentage), and total output tokens. |
| **Model** | Selects one of the models offered by your account. Outlines are cached per model, so switching models shows that model's cached outline or a collapsed page node. |
| **Effort** | Selects one of the reasoning efforts offered by the selected model. |
| **Speed** | Selects one of the service tiers offered by the selected model. **Default** uses the standard tier. |
| **Font** and **Font size** | Sets the panel's typeface (a preset or any CSS font family under **Custom**) and text size (14 to 28 pixels). |

Changes to **Model**, **Effort**, and **Speed** apply to requests that start after the change.

## What the extension sends and stores

Because the extension can read any `http` or `https` page you open, this section documents what leaves your browser and what stays local.

### How the extension reads pages

A content script extracts the page's main text and content images. The script isn't declared in the manifest; the panel injects it on demand only while the panel is open. Reading a page sends nothing over the network—the panel uses the extracted text to compute a fingerprint and look up a cached outline.

### Requests to OpenAI

Model requests go to `api.openai.com` under your ChatGPT sign-in with `store: false`. OpenAI's terms for your account govern how OpenAI handles those requests.

| Request | Starts when you | Contains |
| --- | --- | --- |
| Outline and gists | Click **Semantic Explorer**, expand an unoutlined page node, click **Try again**, or open a page from the trail | Extracted page text (trimmed per block) and up to 6 content images per window |
| Points | Expand a section | That section's text (code and table blocks trimmed to 400 characters) and up to 4 images |
| Explore | Expand a point or explore bullet | Page title and URL, section heading, parent bullet trail, backing text, and up to 12 links; uses OpenAI's web search tool with no images |
| Related pages | Collapse the page node | Page title and URL, section headings and gists (or opening text), and links from the page; uses OpenAI's web search tool with no images |

Opening the panel, hovering, scrolling, and restoring a cached outline send no model requests. While you're signed in, the extension also fetches your account's model list from `api.openai.com` and refreshes access tokens on `auth.openai.com` when they're within a minute of expiring.

To attach page images, the panel downloads them without cookies and encodes them as JPEG data URLs (at most 1,024 pixels on the longest side), falling back to reading from the page if a download fails.

### Local storage

The extension keeps the following data in your Chrome profile:

- **Tokens.** Access and refresh tokens in `chrome.storage.local`, restricted to extension pages and the service worker so content scripts can't read them.
- **Outline cache.** Up to 200 cached pages (LRU), keyed by account, URL without fragment, text fingerprint, model, and prompt version.
- **Usage totals.** Cumulative input, cached input, and output token counts for the signed-in account.
- **Settings and model list.** Your model, effort, speed, and appearance preferences, plus the last fetched model list.
- **Sign-in records.** A random installation ID, issued OAuth client ID, and the last signed-in account's ID, email address, and name.
- **Session data.** In-progress sign-in state, latest toolbar click, and each tab's trail of up to 50 pages in `chrome.storage.session` (cleared when Chrome closes).

Signing out removes tokens, requests refresh-token revocation from OpenAI, and clears the outline cache, model list, usage totals, and trails.

### Permissions

| Permission | Reason |
| --- | --- |
| `sidePanel` | Displays the side panel. |
| `scripting` | Injects the content script into the active tab and detects PDFs. |
| `storage` | Stores tokens, settings, usage totals, cache, and trails. |
| `unlimitedStorage` | Lifts the 10 MB `chrome.storage.local` limit for cached outlines. |
| `webNavigation` | Detects the OAuth loopback redirect on `127.0.0.1` and distinguishes document loads from in-page route changes. |
| `http://*/*`, `https://*/*` | Lets the content script read pages you outline, downloads page images, and calls `auth.openai.com` and `api.openai.com`. |

## Repository layout

The repository is a Bun monorepo with three workspaces:

| Path | Contents |
| --- | --- |
| `apps/extension` | The Chrome extension: service worker (`src/background.ts`), React side panel and Zustand store (`src/panel`), content script (`src/content`), request pipeline (`src/pipeline`), cache, settings, and Playwright tests (`e2e`). |
| `packages/outline` | Prompts, XML prompt context, window and part planners, incremental stream parsers, arXiv URL rewriting, and verifiers. Pure TypeScript with no dependencies. |
| `packages/chatgpt` | Sign in with ChatGPT OAuth flow, ID token verification, token refresh and revocation, model listing, and OpenAI SDK factory. |

The extension imports both packages directly as TypeScript source, so neither package has a separate build step.

## Development and testing

| Command | What it does | Model usage |
| --- | --- | --- |
| `just dev` | Rebuilds `apps/extension/dist` on every change. | None |
| `just build` | Builds the extension once (`bun run build` without `just`). | None |
| `just package` | Builds and writes `apps/extension/semantic-explorer.zip`. | None |
| `just test` | Runs unit tests across all workspaces (`bun run test`). | None |
| `just typecheck` | Typechecks every workspace (`bun run typecheck`). | None |
| `just fmt` | Runs `ultracite fix` (`oxfmt` and `oxlint`). | None |
| `just check` | Runs `just fmt`, linter, typechecker, and unit tests. | None |
| `just e2e` | Builds the extension and runs Playwright browser tests. | Yes, if signed in |
| `just bench` | Runs the speed benchmark and prints median and worst timings. | Yes |

To run browser tests, install Playwright's Chromium once from `apps/extension`:

```sh
mise exec -- bunx playwright install chromium
```

Without a saved terminal sign-in, `just e2e` runs the offline suites only. To include live-model suites or run `just bench`, sign in from `apps/extension` (this saves the session to `~/.config/semantic-explorer/store.json`):

```sh
mise exec -- bun e2e/sign-in.ts
mise exec -- bun e2e/sign-in.ts status
mise exec -- bun e2e/sign-in.ts sign-out
```

Optional test environment variables:

- `OSZ_SPEED=default` runs live-model suites on the default service tier instead of the fastest tier.
- `OSZ_LIVE=1` includes tests against live pages on `paulgraham.com`.
- `OSZ_OUT_DIR=PATH` builds and loads the extension from `PATH` (relative to `apps/extension`) instead of `apps/extension/dist`.

## Limitations

- **Chromium only.** Requires Chrome 120 or later for the side panel API.
- **Restricted pages.** Chrome blocks extensions from reading `chrome://` pages, the Chrome Web Store, the built-in PDF viewer, and local `file://` URLs.
- **Regular DOM only.** Extraction reads the top frame's regular DOM and skips iframes, shadow DOM, canvases, images inside tables or headings, images smaller than 160 pixels on either side, and more than 40 images per page.
- **Model output varies.** Headings, gists, points, and web-search links come from the selected model and aren't independently verified.
- **Web searches take several seconds.** Explore and related-pages requests search the web before streaming results.
- **Inline view is hidden.** Inline rendering code lives in `src/content` and is enabled only when the panel URL includes `?inline=1`.
- **Plan usage applies.** Every outline, expanded section, explore bullet, and related-pages search is a separate model request. Sign in with ChatGPT is intended for open-source tools and local personal projects; see OpenAI's terms if you build a hosted or paid app.

## License

Released under the [MIT License](LICENSE). Test fixtures in `apps/extension/e2e/fixtures` keep their own licenses; see [Test fixtures](apps/extension/e2e/fixtures/README.md).
