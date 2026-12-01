import { OUTLINE_STUB_CHARS, renderBlockLine } from "./block-line.ts"
import type { LineCaps } from "./block-line.ts"
import type { Block } from "./block.ts"
import { formatRange } from "./movement.ts"
import type { BlockRange } from "./movement.ts"
import { buildPrompt, renderPageContent } from "./prompt-context.ts"
import type { PageMetadata, RenderedPrompt } from "./prompt-context.ts"

/**
 * The default per-block cap used when `window` planning estimates outline sizes. Rendering itself
 * uses `PAGE_CONTENT_CAPS` by default so outline, structure, gist, and compact share `<content>`.
 */
export const DEFAULT_MAX_BLOCK_CHARS = 300

/** One outline call's share of a page, as `planWindows` plans it. */
export type OutlineWindow = {
  /** The blocks this call outlines: the bounds to give its `createOutlineParser`. */
  readonly range: BlockRange
  /** About how many movements the call should yield. */
  readonly movementTarget: number
  /** This window's 1-based position among the page's windows. */
  readonly part: number
  /** How many windows the page was split into. */
  readonly parts: number
  /**
   * Where the window's gists come from. `"inline"`: the outline call writes each gist under its
   * heading. `"separate"`: the outline call writes ranges and headings only, and each movement's
   * gist is written by its own call as soon as the movement closes. Separate gists are how a long
   * stretch with no headings to cut at is still outlined in parallel.
   */
  readonly gists: "inline" | "separate"
}

/** Static task instructions for an inline outline call (placed inside `<instructions>`). */
export const OUTLINE_TASK_INSTRUCTIONS = `Divide the named block range of <content> into movements: stages of an argument, sections of an article, or groups of related entries. Each outline row links into the page, so the block ranges matter as much as the words.

OUTPUT FORMAT
Write the page line when asked below, then two lines per movement, in page order, and nothing else:
page: <one-sentence takeaway of the whole page>
## <start>..<end> · <Heading>
gist: <one-sentence gist of the movement>`

/**
 * Static task instructions for a structure-only outline call (placed inside `<instructions>` for
 * windows planned with `gists: "separate"`).
 */
export const STRUCTURE_TASK_INSTRUCTIONS = `Divide the named block range of <content> into movements: stages of an argument, sections of an article, or groups of related entries. Each outline row links into the page, so the block ranges matter as much as the words.

OUTPUT FORMAT
Write the page line when asked below, then one line per movement, in page order, and nothing else:
page: <one-sentence takeaway of the whole page>
## <start>..<end> · <Heading>`

const SHARED_OUTLINE_TIPS = `RANGES
- start..end are block indices, both inclusive. A movement of one block is written ## 7 · Heading.
- The first movement starts at the first block named, each movement starts at the block after the previous one's end, and the last movement ends at the last block named. Every block in the named range is in exactly one movement.
- A movement that opens with a heading block starts on that heading, not on the block after it.

PAGE LINE
- Write it only when asked below, as the first line, before the first movement.
- One sentence, 12 to 25 words: what a reader takes away from the whole page, its claim, finding or answer, in plain words.
- Say the thing itself. Wrong: "This essay looks at why endgames matter." Right: "Endgames teach chess better than openings, because their principles hold in positions never seen."
- In the language of the page. No attribution to the page's author, no opinion, and names and numbers exact. Plain text ending with a period.

MOVEMENTS
- Follow the page's own structure where it has one: movements usually begin on its section headings. Fold several small sections into one movement, and split a long section where its subject turns. Where the page has no headings, find the turns in the text.
- Make about as many movements as asked for below. The number sets the grain, so go one over or under when the page's structure calls for it. Outline only the named block range, even when <content> includes more of the page.
- Material that trails the main text, such as references, footnotes, link lists or comments, gets one final movement however long it is.

HEADINGS
- If the movement starts on a heading block and stays within that heading's section, use the heading's exact text.
- If it folds several sections together, or starts on no heading, write a short title in the page's own vocabulary that states the movement's claim, like "Openings are memorized, endgames are understood". A title that only names a topic or announces a list ("Opening theory", "Five lessons") is wrong when a claim is available. Sentence case, no closing period.`

/** Tips and examples for an inline outline call (placed inside `<tips>`). */
export const OUTLINE_TIPS = `${SHARED_OUTLINE_TIPS}

GISTS
- One sentence on one line, 10 to 18 words and never more than 50: the movement's whole point, landed in plain words.
- Wrong: "This section discusses the value of the rook." Right: "A rook is worth five pawns until the endgame, then more."
- Plain text in sentence case, ending with a period: no bold, no italics, no links.
- Add to the heading; do not repeat it.

EXAMPLE OUTPUT
page: Endgames teach chess better than openings, because their principles hold in positions never seen.
## 1..18 · Start with the endgame
gist: With three pieces on the board, a beginner sees what each piece can do.
## 19..49 · Openings are memorized, endgames are understood
gist: A memorized opening fails at the first surprise; an endgame principle holds in positions never seen.`

/** Tips and examples for a structure-only outline call (placed inside `<tips>`). */
export const STRUCTURE_TIPS = `${SHARED_OUTLINE_TIPS}

EXAMPLE OUTPUT
page: Endgames teach chess better than openings, because their principles hold in positions never seen.
## 1..18 · Start with the endgame
## 19..49 · Openings are memorized, endgames are understood`

/** What the first window's request adds, asking for the page's summary line. */
export const PAGE_LINE_REQUEST = "Begin with the page line."

/** The input for one outline call, plus block statistics for logging. */
export type OutlineInput = RenderedPrompt & {
  /** How many blocks were rendered. */
  readonly blockCount: number
  /** How many of them were cut at their cap. */
  readonly truncatedCount: number
}

/** Options for rendering an outline prompt. */
export type OutlineRenderOptions = {
  readonly maxImages?: number | undefined
  readonly page?: PageMetadata | undefined
  readonly maxBlockChars?: number | undefined
}

const outlineCaps = (maxBlockChars: number): LineCaps => ({
  prose: maxBlockChars,
  stub: OUTLINE_STUB_CHARS,
})

/**
 * The characters one block adds to an outline estimate, its newline included. Window planning sums
 * this, so a window's budget stays proportional to rendered size.
 */
export const outlineLineChars = (block: Block, maxBlockChars: number): number =>
  renderBlockLine(block, outlineCaps(maxBlockChars)).length + 1

/**
 * Renders an outline prompt for `window`: canonical full-page `<content>` followed by
 * `<instructions>` (naming the window's range, movement target, split position, and optional page
 * line) and `<tips>`.
 */
export const renderOutlineInput = (
  blocks: readonly Block[],
  window: OutlineWindow,
  options: OutlineRenderOptions = {}
): OutlineInput => {
  const { range, movementTarget, part, parts } = window
  const content = renderPageContent(blocks, options)
  const movements = movementTarget === 1 ? "1 movement" : `${movementTarget} movements`
  const asked = `Outline blocks ${formatRange(range)} in about ${movements}.`
  const scoped = parts > 1 ? `${asked} They are part ${part} of ${parts} of a longer page.` : asked
  // Only the first window writes the page's summary line, so a page costs one line however split.
  const requestLine = part === 1 ? `${scoped} ${PAGE_LINE_REQUEST}` : scoped
  const baseTask =
    window.gists === "separate" ? STRUCTURE_TASK_INSTRUCTIONS : OUTLINE_TASK_INSTRUCTIONS
  const tips = window.gists === "separate" ? STRUCTURE_TIPS : OUTLINE_TIPS
  const rendered = buildPrompt(content, `${baseTask}\n\n${requestLine}`, tips)

  return {
    ...rendered,
    blockCount: content.blockCount,
    truncatedCount: content.truncatedCount,
  }
}
