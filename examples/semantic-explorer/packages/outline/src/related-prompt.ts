import { singleLine } from "./block-line.ts"
import type { Block, BlockLink } from "./block.ts"
import { MAX_EXPLORE_LINKS, linksIn } from "./explore-prompt.ts"
import { buildPrompt, escapePromptTags, renderPageContent } from "./prompt-context.ts"
import type { RenderedPrompt } from "./prompt-context.ts"

/** Static task instructions for a related-pages call (placed inside `<instructions>`). */
export const RELATED_TASK_INSTRUCTIONS = `Search the web first, then find 5 to 8 related pages a reader of <content> would want open beside it. When the reader zooms out, the page folds into one node and these pages appear beside it as its neighbours.

OUTPUT FORMAT
5 to 8 lines, one page per line, and nothing else. Each line states what that page says or offers, followed by one markdown link titled with that page's own title:
- <one-sentence claim or offering>. [<Page Title>](<url>)`

/** Tips and examples for a related-pages call (placed inside `<tips>`). */
export const RELATED_TIPS = `WHICH PAGES
- An adjacent page is one this page leans on, answers or leads to. Aim for a mix: the work the page responds to or builds on, other writing by the same author on the same thread, the strongest piece that argues the other side, a primary source or reference for its central concept, and a notable later development. Leave out a kind that has no good page.
- Take the page's own links first when they are one of these.
- Prefer primary texts and substantive essays, papers, talks and documentation over encyclopedia entries, summaries, lists and aggregator pages.
- Never the page itself or another address on it, never one page twice, and at most two pages from any one site.
- Link only URLs that came back from search or that appear in the input. Never write a URL from memory.
- Never link an unofficial copy of a copyrighted book, paper or article, such as a PDF on a personal, course or file-hosting site: link the author's or publisher's own page for the work or a library or archive record, and when search finds only an unofficial copy, link a page about the work instead.

EACH LINE
- One sentence of at most 20 words carrying what the linked page claims, finds, teaches or offers, so the reader can decide from it whether to open the page. Never restate this page.
- Wrong: "This essay discusses why openings matter more than endgames." Right: "Three prepared replies to 1.e4 save more club games than any amount of endgame study."
- Name a person only when who holds the view matters, as with the other side of a debate or a primary source. Names, numbers and titles exact, and only what the linked page supports.
- Plain text in sentence case, ending with a period, then the link: no bold, no italics, no other links or citations.

EXAMPLE OUTPUT
- Capablanca teaches king-and-pawn endings before openings, because they show what each piece can do. [Chess Fundamentals](https://example.org/capablanca-chess-fundamentals)
- Three prepared replies to 1.e4 save more club games than any amount of endgame study. [Why openings still matter](https://example.com/essays/openings-still-matter)
- In a level pawn ending, the side that does not have to move from the standoff wins. [The opposition](https://example.net/endgames/opposition)
- Every position with seven pieces or fewer has been solved, so perfect endgame play is now known. [Seven-piece tablebases](https://tablebases.example/seven-piece)`

/** One section of the page's finished outline, as the related call sees it. */
export type RelatedSection = { readonly heading: string; readonly gist: string }

/** What a related-pages call is about: the page the reader is zooming out of. */
export type RelatedRequest = {
  readonly pageTitle: string
  readonly pageURL: string
  /** The page's finished outline when available, appended inside `<instructions>`. */
  readonly sections: readonly RelatedSection[]
}

/** The input for one related-pages call, and the links offered from the page. */
export type RelatedInput = RenderedPrompt & {
  /** The page's own links that were offered to the model, in the order listed. */
  readonly links: readonly BlockLink[]
}

const hostOf = (url: string): string =>
  URL.canParse(url) ? new URL(url).hostname.replace(/^www\./u, "") : ""

/**
 * The page's links to offer, off-site ones first. A link to another site is more often what the
 * page builds on or answers, while links within the site lean towards its own navigation and, on
 * an encyclopedia, towards other entries.
 */
const offeredLinks = (blocks: readonly Block[], pageURL: string): BlockLink[] => {
  const home = hostOf(pageURL)
  const offSite: BlockLink[] = []
  const onSite: BlockLink[] = []

  for (const link of linksIn(blocks)) {
    if (hostOf(link.href) === home) {
      onSite.push(link)
    } else {
      offSite.push(link)
    }
  }

  return [...offSite, ...onSite].slice(0, MAX_EXPLORE_LINKS)
}

/**
 * Renders a related-pages prompt: canonical `<content>` (full text of the page, no images)
 * followed by `<instructions>` naming any finished outline sections and prioritized links, plus
 * `<tips>`.
 */
export const renderRelatedInput = (
  blocks: readonly Block[],
  request: RelatedRequest
): RelatedInput => {
  const links = offeredLinks(blocks, request.pageURL)
  const content = renderPageContent(blocks, {
    maxImages: 0,
    page: { title: request.pageTitle, url: request.pageURL },
  })
  const outlineLines =
    request.sections.length === 0
      ? []
      : [
          "",
          "Outline:",
          ...request.sections.map(({ heading, gist }) => {
            const cleanHeading = escapePromptTags(singleLine(heading))
            const cleanGist = escapePromptTags(singleLine(gist))
            // A section whose gist has not arrived yet goes by its heading alone.
            return cleanGist === "" ? `- ${cleanHeading}` : `- ${cleanHeading}: ${cleanGist}`
          }),
        ]
  const linkLines =
    links.length === 0
      ? []
      : [
          "",
          "Links on the page:",
          ...links.map(
            (link) => `- ${escapePromptTags(link.text)}: ${escapePromptTags(link.href)}`
          ),
        ]
  const instructions = [RELATED_TASK_INSTRUCTIONS, ...outlineLines, ...linkLines].join("\n")

  return {
    ...buildPrompt(content, instructions, RELATED_TIPS),
    links,
  }
}
