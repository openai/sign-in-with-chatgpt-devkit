# Intent

Semantic Explorer is a Chrome side-panel extension that turns any web page into an interactive, zoomable outline—built like an outliner (Workflowy or Roam), powered by the user's own ChatGPT plan through Sign in with ChatGPT, with no backend server and no API key setup.

## Core idea

Long web pages force a binary choice: read every paragraph in order, or skim and lose the structure. Semantic Explorer sits beside the page as a live map so you can choose your altitude:

- **Zoom out (trail of pages).** The top level of the tree is a trail of page nodes. Collapsing the current page searches the web for adjacent pages—primary sources, responses, related essays, later developments—and inserts them as sibling page nodes. Opening one navigates the tab there while keeping the page you left in the trail.
- **Page & sections.** The page node holds the title and a one-sentence summary. Under it sit the page's main sections, each with a heading and a one-sentence gist that cover the document contiguously from start to finish.
- **Points.** Expanding a section generates terse, self-contained child bullets tied to the exact source paragraphs behind them.
- **Explore.** Expanding any point (or deeper bullet) searches the web and the page's own links to add sourced child bullets with links to outside reading.

The panel never duplicates the page's raw prose. The page itself is the original; every section and point maps to a range of blocks on the page, and clicking any row scrolls and highlights that passage.

## Writing & content principles

- **Direct and concise.** Bullets state the claim or fact itself, never meta-commentary ("the author argues", "this section covers", "the screenshot shows").
- **Multimodal.** Content images (charts, diagrams, screenshots) are extracted alongside text and sent to the model as data URLs so headings, gists, and points reflect what the visuals show.
- **No level tabs or modes in the tree.** There are no named levels ("Outline", "Compact", "Original")—just one unified tree that expands and collapses in place.

## Architectural & privacy invariants

- **No server, no API key.** Requests go directly from the extension to `api.openai.com` using the user's ChatGPT OAuth session (`store: false`).
- **No unrequested model calls.** Opening the panel, hovering, scrolling, switching tabs, or restoring a cached outline never triggers a model request. Every generation—outlining a page, expanding a section, exploring a point, or zooming out to related pages—starts only from an explicit user click.
- **On-demand page reading.** The content script is injected only when the panel is open and never runs model calls.
- **Account-scoped local state.** Tokens, cached outlines (LRU), model lists, cumulative token usage, and tab trails are scoped to the signed-in account and cleared on sign-out, alongside refresh-token revocation.
- **No hardcoded models.** Available models, reasoning efforts, and service tiers come dynamically from the signed-in account's `/models` list.
- **TypeScript packages as source.** Model-facing logic (`packages/outline`, `packages/chatgpt`) lives in zero-build workspace packages consumed directly by `apps/extension`.
