import { preferArxivHTML } from "./arxiv-url.ts"
import { createBulletParser } from "./explore-parser.ts"
import type { ExploreBullet, ExploreEvent } from "./explore-parser.ts"

/** A page beside the one being read: a node the reader could open next. */
export type RelatedPage = {
  /** The page's title, as the model titled its link, or the site's host name when it wrote none. */
  readonly title: string
  /** One sentence on what the page says or offers. May be empty when the model wrote only a link. */
  readonly gist: string
  /** An absolute http(s) URL, with tracking parameters removed. */
  readonly url: string
}

/**
 * A line of the model's output that was left out, and why.
 *
 * - `unlinked`: the line had no usable http(s) link, so it was dropped: a node needs a destination.
 *   A preamble or a closing remark is dropped this way.
 * - `same-page`: the line linked the page being read, or the same page under another fragment.
 * - `repeated`: the line linked a page already listed.
 * - `same-site`: the line was a third page from one site, past the two allowed.
 */
export type RelatedRepair = "unlinked" | "same-page" | "repeated" | "same-site"

/**
 * An incremental parser for one related-pages response. Every call returns the pages it finished,
 * in order, and only finished pages: a line is known to be complete, and its link to be its last,
 * only when the next line starts or the stream ends, so each page arrives one line late.
 */
export type RelatedParser = {
  /** Feeds the next text delta, of any size, and returns the pages it finished. */
  readonly push: (delta: string) => RelatedPage[]
  /** Ends a stream that ran to its end (`response.completed`) and returns the last pages. */
  readonly end: () => RelatedPage[]
  /**
   * Ends a stream that was cut off. A line that was still arriving is dropped unless its link had
   * already closed. Returns the last pages, as `end` does.
   */
  readonly abort: () => RelatedPage[]
  /** The pages finished so far. */
  readonly pages: () => RelatedPage[]
  /** Every line left out so far, in order. Empty when the model followed the format and the rules. */
  readonly repairs: () => RelatedRepair[]
}

/** The most pages taken from one site. */
export const MAX_PAGES_PER_SITE = 2

/** A URL as the same document: without its fragment, normalizing arXiv paper links to HTML. */
const documentOf = (url: string): string => {
  const normalized = preferArxivHTML(url)
  if (!URL.canParse(normalized)) {
    return normalized
  }

  const parsed = new URL(normalized)
  parsed.hash = ""

  return parsed.href
}

const siteOf = (url: string): string => new URL(url).hostname.replace(/^www\./u, "")

/**
 * Creates an incremental parser for the related-pages format: the explore format, one sentence
 * and one markdown link per line, where every line must carry a link.
 *
 * ```
 * - What the page says or offers. [Its title](https://example.org/path)
 * ```
 *
 * `pageURL` is the page being read; a line that links it is dropped. Like the explore parser, it
 * never throws on model output and gives the same pages at every chunking.
 */
export const createRelatedParser = (pageURL: string): RelatedParser => {
  // Every line is a page at once: a model that drops the markers still streams its pages, and a
  // preamble has no link, so it is dropped like any other line without one.
  const bullets = createBulletParser("bullet")
  const pages: RelatedPage[] = []
  const dropped: RelatedRepair[] = []
  const page = documentOf(pageURL)
  const listed = new Set<string>()
  const perSite = new Map<string, number>()

  const ruleBroken = (url: string): RelatedRepair | undefined => {
    const document = documentOf(url)

    if (document === page) {
      return "same-page"
    }

    if (listed.has(document)) {
      return "repeated"
    }

    return (perSite.get(siteOf(url)) ?? 0) >= MAX_PAGES_PER_SITE ? "same-site" : undefined
  }

  const accept = ({ link, text }: ExploreBullet): RelatedPage | undefined => {
    if (link === undefined) {
      dropped.push("unlinked")
      return undefined
    }

    const broken = ruleBroken(link.url)

    if (broken !== undefined) {
      dropped.push(broken)
      return undefined
    }

    listed.add(documentOf(link.url))
    perSite.set(siteOf(link.url), (perSite.get(siteOf(link.url)) ?? 0) + 1)

    return { gist: text, title: link.title, url: link.url }
  }

  const take = (events: readonly ExploreEvent[]): RelatedPage[] => {
    const finished: RelatedPage[] = []

    for (const event of events) {
      const accepted = event.type === "close" ? accept(event.bullet) : undefined

      if (accepted !== undefined) {
        finished.push(accepted)
      }
    }

    pages.push(...finished)

    return finished
  }

  return {
    abort: () => take(bullets.abort()),
    end: () => take(bullets.end()),
    pages: () => [...pages],
    push: (delta) => take(bullets.push(delta)),
    repairs: () => [...dropped],
  }
}
