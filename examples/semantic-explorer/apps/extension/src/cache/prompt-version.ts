import * as arxivURL from "@semantic-explorer/outline/arxiv-url?raw"
import * as blockLine from "@semantic-explorer/outline/block-line?raw"
import * as compactParser from "@semantic-explorer/outline/compact-parser?raw"
import * as compactParts from "@semantic-explorer/outline/compact-parts?raw"
import * as compactPrompt from "@semantic-explorer/outline/compact-prompt?raw"
import * as exploreParser from "@semantic-explorer/outline/explore-parser?raw"
import * as explorePrompt from "@semantic-explorer/outline/explore-prompt?raw"
import * as gistLine from "@semantic-explorer/outline/gist-line?raw"
import * as gistParser from "@semantic-explorer/outline/gist-parser?raw"
import * as gistPrompt from "@semantic-explorer/outline/gist-prompt?raw"
import * as limits from "@semantic-explorer/outline/limits?raw"
import * as lineFeed from "@semantic-explorer/outline/line-feed?raw"
import * as movement from "@semantic-explorer/outline/movement?raw"
import * as outlineParser from "@semantic-explorer/outline/outline-parser?raw"
import * as outlinePrompt from "@semantic-explorer/outline/outline-prompt?raw"
import * as promptContext from "@semantic-explorer/outline/prompt-context?raw"
import * as relatedParser from "@semantic-explorer/outline/related-parser?raw"
import * as relatedPrompt from "@semantic-explorer/outline/related-prompt?raw"
import * as sectionSplit from "@semantic-explorer/outline/section-split?raw"
import * as textFlow from "@semantic-explorer/outline/text-flow?raw"
import * as windows from "@semantic-explorer/outline/windows?raw"
import * as words from "@semantic-explorer/outline/words?raw"

/**
 * Identifies the fixed instructions, the code that plans and renders each prompt's input, and the
 * parsers and limits, because what is cached is what the parsers made of the responses. A change
 * to any of them makes every cached page a miss; the package is settled, so that is rare.
 */
export const versionOfPrompts = async (sources: readonly string[]): Promise<string> => {
  const bytes = new TextEncoder().encode(JSON.stringify(sources))
  const digest = await crypto.subtle.digest("SHA-256", bytes)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

/** Computed once as the panel opens, in parallel with reading settings and extracting the page. */
export const PROMPT_VERSION = versionOfPrompts(
  [
    arxivURL,
    blockLine,
    compactParser,
    compactParts,
    compactPrompt,
    exploreParser,
    explorePrompt,
    gistLine,
    gistParser,
    gistPrompt,
    limits,
    lineFeed,
    movement,
    outlineParser,
    outlinePrompt,
    promptContext,
    relatedParser,
    relatedPrompt,
    sectionSplit,
    textFlow,
    windows,
    words,
  ].map((source) => source.default)
)
