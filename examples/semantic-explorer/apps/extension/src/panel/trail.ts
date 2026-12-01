import { preferArxivHTML } from "@semantic-explorer/outline/arxiv-url"
import type { RelatedPage } from "@semantic-explorer/outline/related-parser"

import { pageURL } from "../cache/page-cache"

/**
 * One page at the top level of the tree. The tab's current page is one of these, and so is every
 * page the reader has been to in the tab or found by zooming out. URLs are kept without their
 * fragment, as the cache keys pages.
 */
export type PageNode = {
  readonly url: string
  readonly title: string
  /**
   * What the page is about: the outline's one sentence on the whole page once it was outlined,
   * else what zooming out found, else the page's own description once it was read; null when
   * none of these is known.
   */
  readonly gist: string | null
  /** True when this page joined the trail as a related-page search result. */
  readonly related?: boolean | undefined
}

/** The most page nodes a tab keeps. Past it the earliest node that is not current goes. */
export const MAX_TRAIL = 50

/** A URL as a page node keys it, or null when it is not a web page (http or https). */
export const nodeURL = (url: string): string | null => {
  if (!URL.canParse(url)) {
    return null
  }
  const { protocol } = new URL(url)
  return protocol === "http:" || protocol === "https:" ? pageURL(url) : null
}

// A URL's host, standing in for a title until the page has been read.
const hostOf = (url: string): string => new URL(url).hostname.replace(/^www\./u, "")

const capped = (trail: readonly PageNode[], current: string | null): readonly PageNode[] => {
  if (trail.length <= MAX_TRAIL) {
    return trail
  }
  const dropped = trail.findIndex((node) => node.url !== current)
  return capped(trail.toSpliced(dropped, 1), current)
}

const indexOf = (trail: readonly PageNode[], url: string): number =>
  trail.findIndex((node) => node.url === url)

/** The node for `url`, if the trail has one. */
export const nodeAt = (trail: readonly PageNode[], url: string | null): PageNode | undefined =>
  url === null ? undefined : trail.find((node) => node.url === url)

/**
 * The trail after the tab arrived at `url`. A page already in the trail becomes current where it
 * is, and takes `title` once the page has been read, and `description` as its gist when it has
 * none yet. A new page is placed right after the page the reader came from, or at the end when
 * there was none.
 */
export const arriveAt = (
  trail: readonly PageNode[],
  from: string | null,
  url: string,
  title: string | null,
  description = ""
): readonly PageNode[] => {
  const known = trail.findIndex((node) => node.url === url)
  const gist = description === "" ? null : description
  if (known !== -1) {
    const node = trail[known]
    if (node === undefined) {
      return trail
    }
    const read = { ...node, gist: node.gist ?? gist, title: title ?? node.title }
    return read.title === node.title && read.gist === node.gist ? trail : trail.with(known, read)
  }
  const after = trail.findIndex((node) => node.url === from)
  const node: PageNode = { gist, title: title ?? hostOf(url), url }
  return capped(trail.toSpliced(after === -1 ? trail.length : after + 1, 0, node), url)
}

/**
 * The trail with the outline's sentence on the page at `url` as that page's gist, in place of what
 * it had. An empty sentence (an outline that did not write one) changes nothing.
 */
export const withPageGist = (
  trail: readonly PageNode[],
  url: string,
  gist: string
): readonly PageNode[] => {
  const at = indexOf(trail, url)
  const node = trail[at]
  return node === undefined || gist === "" || node.gist === gist
    ? trail
    : trail.with(at, { ...node, gist })
}

/**
 * The trail with `node` moved to another URL: a page that redirected on the way. When the trail
 * already has the new URL, the node going there is dropped instead.
 */
export const redirect = (
  trail: readonly PageNode[],
  from: string,
  to: string
): readonly PageNode[] => {
  const at = trail.findIndex((node) => node.url === from)
  const node = trail[at]
  if (node === undefined) {
    return trail
  }
  return nodeAt(trail, to) === undefined
    ? trail.with(at, { ...node, url: to })
    : trail.toSpliced(at, 1)
}

/** What inserting related pages left: the trail, and the URL to insert the next ones after. */
export type Inserted = { readonly trail: readonly PageNode[]; readonly after: string }

/**
 * Inserts the pages beside the current one into the trail after `after` (the current page, or
 * the last page this request inserted), in order. A page already in the trail stays where it is.
 */
export const insertRelated = (
  trail: readonly PageNode[],
  after: string,
  pages: readonly RelatedPage[],
  current: string | null
): Inserted => {
  let next = trail
  let anchor = after
  for (const page of pages) {
    const url = nodeURL(preferArxivHTML(page.url))
    if (url !== null && nodeAt(next, url) === undefined) {
      const at = indexOf(next, anchor)
      const node: PageNode = {
        gist: page.gist === "" ? null : page.gist,
        related: true,
        title: page.title,
        url,
      }
      next = next.toSpliced(at === -1 ? next.length : at + 1, 0, node)
      anchor = url
    }
  }
  return { after: anchor, trail: capped(next, current) }
}
