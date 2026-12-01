import { singleLine } from "./block-line.ts"
import type { Block } from "./block.ts"
import { formatRange } from "./movement.ts"
import type { Movement } from "./movement.ts"
import { buildPrompt, escapePromptTags, renderPageContent } from "./prompt-context.ts"
import type { PageMetadata, RenderedPrompt } from "./prompt-context.ts"

/** Static task instructions for a gist call (placed inside `<instructions>`). */
export const GIST_TASK_INSTRUCTIONS = `Write the one-sentence gist of the named section and block range in <content>.

OUTPUT FORMAT
Output only the single gist sentence and nothing else.`

/** Tips and contrast example for a gist call (placed inside `<tips>`). */
export const GIST_TIPS = `- One sentence on one line, 10 to 18 words and never more than 50: the section's whole point, landed in plain words.
- Wrong: "This section discusses the value of the rook." Right: "A rook is worth five pawns until the endgame, then more."
- Plain text in sentence case, ending with a period: no bold, no italics, no links.
- Add to the heading; do not repeat it.
- No label, no quotation marks around the sentence, no preamble.`

/** The input for one movement's gist call. */
export type GistInput = RenderedPrompt

/** Options for rendering a gist prompt. */
export type GistRenderOptions = {
  readonly maxImages?: number | undefined
  readonly page?: PageMetadata | undefined
}

/**
 * Renders one movement as a gist prompt: canonical full-page `<content>` followed by
 * `<instructions>` naming the section heading and block range, and `<tips>`.
 */
export const renderGistInput = (
  blocks: readonly Block[],
  movement: Movement,
  options: GistRenderOptions = {}
): GistInput => {
  const content = renderPageContent(blocks, options)
  const heading = escapePromptTags(singleLine(movement.heading))
  const instructions = [
    GIST_TASK_INSTRUCTIONS,
    "",
    `Section: ${heading}`,
    `Blocks: ${formatRange(movement.range)}`,
  ].join("\n")

  return buildPrompt(content, instructions, GIST_TIPS)
}
