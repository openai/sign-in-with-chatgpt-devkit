import { singleLine, truncate } from "./block-line.ts"
import type { Block, BlockLink } from "./block.ts"
import { formatRange } from "./movement.ts"
import type { BlockRange } from "./movement.ts"
import { buildPrompt, escapePromptTags, renderPageContent } from "./prompt-context.ts"
import type { RenderedPrompt } from "./prompt-context.ts"

/** Static task instructions for an explore call (placed inside `<instructions>`). */
export const EXPLORE_TASK_INSTRUCTIONS = `Search the web first, then expand the named point from <content> into 4 to 6 outline bullets bringing what the page does not give.

OUTPUT FORMAT
4 to 6 bullets, one per line, and nothing else. Each bullet ends with one markdown link to its source, titled with the source's own title:
- <self-contained sentence>. [<Source Title>](<url>)`

/** Tips and examples for an explore call (placed inside `<tips>`). */
export const EXPLORE_TIPS = `BULLETS
- Each bullet is one self-contained statement of at most 18 words that makes sense read alone and is worth expanding further.
- Each carries one concrete thing from its source: a finding with its numbers, a named study or experiment and its result, a definition, a mechanism, a few words quoted from a primary source, a counter-argument, a later development. Prefer who, what, when and how much to a general statement.
- Bring what the page does not give. Never restate the point or the page.
- Order the bullets from the more basic to the more specific, so the first ones give what the later ones build on.
- Cut history and caveats that do not move understanding forward.
- No invented scenarios or hypotheticals ("Imagine…", "Suppose…", "Say you…"), no "you", no bullet that refers back to another ("That second question…", "This means…"), and no bullet that sums up the others.
- Wrong: "An article explains how the opposition decides pawn endings." Right: "In a king-and-pawn ending, the side that must move from the opposition gives way and loses."
- Keep names, dates, numbers and titles exact, and say only what the linked source supports.
- Plain text in sentence case, ending with a period, then the link: no bold, no italics, in the bullet or in the link's title.

SOURCES
- Every bullet ends with one link to the source it comes from. The link's text is that source's own title, or the publication or site name when the title is long, never a description you wrote.
- Draw the links from at least two different sources, meaning different works or authors and not two pages of one, whenever search turns up more than one sound source. Link one source throughout only when it is the only sound one.
- Follow the page's own links first when they bear on the point.
- Prefer primary texts and substantive essays, papers, talks and documentation over encyclopedia entries and summaries. Use an encyclopedia only to pin down a definition or a date.
- Never link the page itself, and link only URLs that came back from search or that appear in the input. Never write a URL from memory.
- Never link an unofficial copy of a copyrighted book, paper or article, such as a PDF on a personal, course or file-hosting site: link the author's or publisher's own page for the work or a library or archive record, and when search finds only an unofficial copy, link a page about the work instead.

EXAMPLE OUTPUT
- Kings one square apart on a line block each other; that standoff is called the opposition. [The opposition](https://example.org/endgames/opposition)
- In a king-and-pawn ending, the side that must move from the opposition gives way and loses. [The opposition](https://example.org/endgames/opposition)
- A king that reaches a key square in front of its pawn wins, whoever is to move. [Key squares](https://example.net/endgames/key-squares)
- Capablanca's 1921 primer teaches these endings in its opening chapters, before any opening theory. [Chess Fundamentals](https://example.com/capablanca-chess-fundamentals)
- Every position with seven pieces or fewer was solved in 2012, so perfect play is known. [Lomonosov tablebases](https://tablebases.example/lomonosov)`

/** What an explore call expands, and where on the page it comes from. */
export type ExploreRequest = {
  readonly pageTitle: string
  readonly pageURL: string
  /** The heading of the section the point is in. */
  readonly heading: string
  /**
   * The bullets from the section's point down to the one to expand, outermost first. The last one
   * is the bullet being expanded; for a point directly under a section it is the only one.
   */
  readonly trail: readonly string[]
  /** The blocks behind the section's point: the range of the first bullet in `trail`. */
  readonly range: BlockRange
}

/** The input for one explore call, and the links offered from the point's blocks. */
export type ExploreInput = RenderedPrompt & {
  /** The page's own links that were offered to the model, in the order listed. */
  readonly links: readonly BlockLink[]
}

/** The most page links offered to one explore call. */
export const MAX_EXPLORE_LINKS = 12

const MAX_LINK_TEXT_CHARS = 80

/** The links of a run of blocks, each URL once, in page order, with their text cut short. */
export const linksIn = (blocks: readonly Block[]): BlockLink[] => {
  const byURL = new Map<string, BlockLink>()

  for (const block of blocks) {
    for (const link of block.links ?? []) {
      if (!byURL.has(link.href)) {
        byURL.set(link.href, {
          href: link.href,
          text: truncate(singleLine(link.text), MAX_LINK_TEXT_CHARS),
        })
      }
    }
  }

  return [...byURL.values()]
}

/**
 * Renders an explore request as canonical `<content>` (full text of the page, no images) followed
 * by `<instructions>` naming the section, block range, parent trail, point to expand, and links,
 * plus `<tips>`.
 */
export const renderExploreInput = (
  blocks: readonly Block[],
  request: ExploreRequest
): ExploreInput => {
  const { start, end } = request.range
  const own = blocks.filter((block) => block.index >= start && block.index <= end)
  const links = linksIn(own).slice(0, MAX_EXPLORE_LINKS)
  const content = renderPageContent(blocks, {
    maxImages: 0,
    page: { title: request.pageTitle, url: request.pageURL },
  })
  const above = request.trail
    .slice(0, -1)
    .map((bullet) => `- ${escapePromptTags(singleLine(bullet))}`)
  const instructions = [
    EXPLORE_TASK_INSTRUCTIONS,
    "",
    `Section: ${escapePromptTags(singleLine(request.heading))}`,
    `Blocks: ${formatRange(request.range)}`,
    ...(above.length === 0 ? [] : ["Above it:", ...above]),
    `Expand: ${escapePromptTags(singleLine(request.trail.at(-1) ?? ""))}`,
    ...(links.length === 0
      ? []
      : [
          "",
          "Links in this text:",
          ...links.map(
            (link) => `- ${escapePromptTags(link.text)}: ${escapePromptTags(link.href)}`
          ),
        ]),
  ].join("\n")

  return {
    ...buildPrompt(content, instructions, EXPLORE_TIPS),
    links,
  }
}
