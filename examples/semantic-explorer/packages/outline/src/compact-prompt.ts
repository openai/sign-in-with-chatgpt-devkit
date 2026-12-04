import { singleLine } from "./block-line.ts"
import type { Block } from "./block.ts"
import { formatRange } from "./movement.ts"
import type { BlockRange, Movement } from "./movement.ts"
import { buildPrompt, escapePromptTags, renderPageContent } from "./prompt-context.ts"
import type { PageMetadata, RenderedPrompt } from "./prompt-context.ts"

/** Static task instructions for a points (compact) call (placed inside `<instructions>`). */
export const COMPACT_TASK_INSTRUCTIONS = `Turn the named section (or block part) of <content> into terse outline points, one per line. Each point stands in for the section for a reader who may never read it and links into the page, so its block range matters as much as its words.

OUTPUT FORMAT
One point per line, each starting with the block or range of blocks it comes from ([index] or [start..end]), and nothing else.`

/** Tips and examples for a points (compact) call (placed inside `<tips>`). */
export const COMPACT_TIPS = `POINTS
- A point is one plain statement of at most 16 words that carries one piece of real information: a claim, finding, number, mechanism, step, definition, example or conclusion. One idea per point.
- As many points as the named blocks have distinct claims, steps or facts, usually 3 to 8 and two to four for a short section, but never more than 10. When the range holds more, keep the points it turns on and drop the rest. Never pad, and never flatten a multi-part argument into two points.
- Keep page order, and choose and word the points so that they build: begin where the range begins, and let each point make sense given the ones above it. Where the page gives the reason for something, keep the reason.
- Do not restate the Section or Gist line. The gist is where the points land; the points are how the section gets there.
- Wrong: "The section lists three endgame skills." Right: "Three skills decide most club endgames: king activity, the opposition, a passed pawn." A point that only names a topic or announces a list is wrong: say the thing.
- Cut what does not move understanding forward: history, caveats, asides, transitions. Keep an edge case only when leaving it out would give a wrong picture.
- No attribution to the page's author; name a person only when it is someone else and it matters. No opinion, no hedges, nothing that is not in the named blocks, and names, numbers and identifiers exact.
- Code and tables: what the code does or the table establishes, naming its key identifiers or values.
- Plain text in sentence case, each point ending with a period: no bold, no italics, no links. Typographic quotes where the page quotes; backticks only around code identifiers.

RANGES
- A range is the block, or the run of blocks, the point comes from: [22] or [19..21], indices within the target blocks given below, both inclusive.
- Ranges never go backwards: each point starts at or after the block the point before it starts at.
- Points may share blocks. A dense block can yield two or three points; repeat its index on each.

EXAMPLE OUTPUT
[19..21] Club players study openings because their losses seem to start there.
[21] Most of those games are still level at move thirty.
[22] They are lost later, in positions the player never practised.
[23..25] Three skills decide most club endgames: king activity, the opposition, a passed pawn.
[26] \`rateGame(pgn)\` returns the move where the evaluation first drops below -1.
[27] Win rate climbs from 31% to 58% after twenty hours of endgame drills.`

/** The input for one points call. */
export type CompactInput = RenderedPrompt

/** Options for rendering a points prompt. */
export type CompactRenderOptions = {
  readonly maxImages?: number | undefined
  readonly page?: PageMetadata | undefined
}

/**
 * Renders a movement, or one part of it, as a points prompt: canonical full-page `<content>`
 * followed by `<instructions>` naming the section, optional gist, target blocks, and `<tips>`.
 */
export const renderCompactInput = (
  blocks: readonly Block[],
  movement: Movement,
  part: BlockRange = movement.range,
  options: CompactRenderOptions = {}
): CompactInput => {
  const content = renderPageContent(blocks, options)
  const isWhole = part.start === movement.range.start && part.end === movement.range.end
  const heading = escapePromptTags(singleLine(movement.heading))
  const gist = escapePromptTags(singleLine(movement.gist))
  const instructions = [
    COMPACT_TASK_INSTRUCTIONS,
    "",
    `Section: ${heading}`,
    // A movement the model gave no gist still gets its points; the heading alone orients it.
    ...(gist === "" ? [] : [`Gist: ${gist}`]),
    `Blocks: ${formatRange(part)}`,
    ...(isWhole
      ? []
      : [`Part: blocks ${formatRange(part)} of the section's ${formatRange(movement.range)}`]),
  ].join("\n")

  return buildPrompt(content, instructions, COMPACT_TIPS)
}
