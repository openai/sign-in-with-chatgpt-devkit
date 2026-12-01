/** Turns the live document into the main content's blocks and their scroll targets. */
import type { Block, BlockLink } from "@semantic-explorer/outline/block"

import type { DraftWeight } from "./content-root"
import { chooseContent } from "./content-root"
import {
  bodyOf,
  clientWidthOf,
  closest,
  contains,
  parentElementOf,
  queryAll,
  scrollLeftOf,
  scrollingElementOf,
  scrollWidthOf,
  targetRectOf,
  textContentOf,
} from "./dom"
import type { Exclusion, Rules } from "./dom-rules"
import { titleHeader } from "./dom-rules"
import { fingerprintBlocks } from "./fingerprint"
import type { Draft, LinkDraft, ScrollTarget, Skipped } from "./walk"
import { LINK_DENSITY, normalizeText, walkDrafts } from "./walk"

/**
 * One extraction: blocks, and `targets[index - 1]` is where block `index` lives on the page.
 * `images[index - 1]` is the picture of an image block and `undefined` for every other block.
 */
export type Extraction = {
  readonly blocks: readonly Block[]
  readonly targets: readonly ScrollTarget[]
  readonly images: readonly (HTMLImageElement | undefined)[]
  /** What identified each image block's picture when it was extracted; "" for other blocks. */
  readonly identities: readonly string[]
  readonly fingerprint: string
  readonly durationMs: number
}

/** What one walk under one set of rules produced. */
type Attempt = {
  readonly blocks: Block[]
  readonly targets: ScrollTarget[]
  readonly images: (HTMLImageElement | undefined)[]
  /** What identifies each image block's picture in the fingerprint; "" for other blocks. */
  readonly identities: string[]
  /** Characters of block text, the measure of how much the rules left. */
  readonly kept: number
  readonly skipped: readonly Skipped[]
}

/**
 * When link-dense blocks hold at least this share of the text, links are the content (an index of
 * essays, a table of contents, search results) rather than hatnotes and "see also" lists around
 * prose. On the fixtures, link-dense blocks are under a tenth of the Wikipedia article's and the
 * Vite docs' text and nearly all of the link index's, so a third leaves a wide margin on both sides.
 */
const LIST_PAGE_SHARE = 1 / 3
/** On a prose page a block that is nothing but a link is dropped only when it is this short. */
const LINK_ONLY_MAX = 120
/** A block repeated right after itself is an accident (a title set twice) only when this long. */
const REPEAT_MIN = 40
/**
 * A result with this much text is never thin, whatever share of the page it is. It spares every
 * long page the reading of what the rules left out.
 */
const THIN_CHARS = 20_000
/** A thin result is retried when it is under this share of what a rule left out. */
const THIN_SHARE = 0.05
/** When citations hold this share of the text, the page is a bibliography and keeps them. */
const CITED_PAGE_SHARE = 0.8
/** The most image blocks one page yields, so a gallery cannot crowd out the text. */
const MAX_IMAGES = 40
/** The most links one block carries. */
const MAX_LINKS = 6
/** Link text longer than this is cut; it labels a lead, it is not the content. */
const LINK_TEXT_MAX = 120
const HAS_LETTER = /\p{L}/u
/** A region with this share of the page's text is the page, whatever its markup calls it. */
const MAJORITY_SHARE = 0.5

const isLinkFarm = (draft: Draft): boolean =>
  draft.kind !== "heading" && draft.linkChars > LINK_DENSITY * draft.chars

const linkFarmShare = (drafts: readonly Draft[]): number => {
  let farm = 0
  let total = 0
  for (const draft of drafts) {
    total += draft.chars
    farm += isLinkFarm(draft) ? draft.chars : 0
  }
  return total === 0 ? 0 : farm / total
}

// On prose pages only non-link text weighs, so menus and link footers count for almost nothing
// when choosing the root; on list pages the links are what the root must contain.
const proseWeight: DraftWeight = (draft) => Math.max(0, draft.chars - draft.linkChars)
const listWeight: DraftWeight = (draft) => draft.chars

// How far the element can scroll toward its left edge. An RTL scroller starts at its right edge,
// with an offset of zero there and negative offsets to its left.
const leftwardTravel = (element: Element): number => {
  const left = scrollLeftOf(element)
  const overflow = scrollWidthOf(element) - clientWidthOf(element)
  if (overflow <= 0) {
    return left
  }
  const { direction, overflowX } = getComputedStyle(element)
  const scrolls =
    element === scrollingElementOf(document) || (overflowX !== "visible" && overflowX !== "clip")
  return direction === "rtl" && scrolls ? left + overflow : left
}

// Catches screen-reader-only text clipped to a pixel and skip links parked off to the left.
const occupiesSpace = (target: ScrollTarget): boolean => {
  const rect = targetRectOf(target)
  if (rect.width < 2 || rect.height < 2) {
    return false
  }
  let { right } = rect
  if (right <= 0) {
    // A block scrolled off the left edge is still reachable at an earlier scroll position.
    const start = target instanceof Range ? target.startContainer : target
    let parent =
      target instanceof Range && start instanceof Element ? start : parentElementOf(start)
    while (parent !== null && right <= 0) {
      right += leftwardTravel(parent)
      parent = parentElementOf(parent)
    }
  }
  return right > 0
}

const visibleTarget = (draft: Draft): ScrollTarget | undefined => {
  if (occupiesSpace(draft.target)) {
    return draft.target
  }
  return draft.fallback !== undefined && occupiesSpace(draft.fallback) ? draft.fallback : undefined
}

const listOf = (draft: Draft): Element | null => closest(draft.anchor, "ul, ol, menu")

// Lists with at least one item that is more than a link. Their linked items are entries of the
// same list, not navigation.
const listsWithProse = (content: readonly Draft[]): ReadonlySet<Element> => {
  const lists = new Set<Element>()
  if (!content.some((draft) => draft.kind === "list-item" && draft.linkOnly)) {
    return lists
  }
  for (const draft of content) {
    const list = draft.kind === "list-item" && !draft.linkOnly ? listOf(draft) : null
    if (list !== null) {
      lists.add(list)
    }
  }
  return lists
}

/**
 * On a prose page, a short block that is nothing but links is navigation set among the text: a
 * "see also" list, a "read next" line. A definition's term, an item of a list that also has prose
 * items, and any sentence with words outside its link are content.
 */
const isLooseLink = (draft: Draft, prose: ReadonlySet<Element>): boolean => {
  if (
    !draft.linkOnly ||
    draft.kind === "heading" ||
    draft.text.length > LINK_ONLY_MAX ||
    closest(draft.anchor, "dt, dd") !== null
  ) {
    return false
  }
  const list = draft.kind === "list-item" ? listOf(draft) : null
  return list === null || !prose.has(list)
}

const isRepeat = (draft: Draft, previous: Block | undefined): boolean =>
  draft.kind !== "code" &&
  draft.kind !== "image" &&
  draft.text.length >= REPEAT_MIN &&
  draft.text === previous?.text &&
  draft.kind === previous.kind &&
  draft.level === previous.level

/** A draft inside the content, its place among all drafts, and what the rules made of it. */
type Entry = {
  readonly draft: Draft
  readonly at: number
  /** "dropped" by a rule about its content; "unseen" when it takes up no space on the page. */
  fate: "kept" | "dropped" | "unseen"
  target: ScrollTarget | undefined
}

// A reference list entry: a list item or paragraph that is mostly one `<cite>`. A quotation's
// attribution is a cite too, and stays with its quotation.
const isCitation = (draft: Draft): boolean =>
  draft.cited && (draft.kind === "text" || draft.kind === "list-item")

const citedShare = (content: readonly Draft[]): number => {
  let cited = 0
  let total = 0
  for (const draft of content) {
    total += draft.chars
    cited += isCitation(draft) ? draft.chars : 0
  }
  return total === 0 ? 0 : cited / total
}

/** For each position among the drafts, how many skipped regions lie at or before it. */
const countSkipped = (skipped: readonly Skipped[], drafts: number): number[] => {
  const upTo = Array.from({ length: drafts + 2 }, () => 0)
  for (const { at } of skipped) {
    upTo[at] = (upTo[at] ?? 0) + 1
  }
  for (let position = 1; position < upTo.length; position += 1) {
    upTo[position] = (upTo[position] ?? 0) + (upTo[position - 1] ?? 0)
  }
  return upTo
}

// True when everything under the heading at `index`, up to the next heading at its level or
// above, was there and was dropped: reference entries, a list of links, a region left out as
// chrome. A heading with nothing under it at all (a collapsed accordion) is left alone.
const isEmptiedHeading = (
  entries: readonly Entry[],
  index: number,
  skippedUpTo: readonly number[]
): boolean => {
  const heading = entries[index]
  if (heading === undefined) {
    return false
  }
  let dropped = false
  let end = index + 1
  for (; end < entries.length; end += 1) {
    const next = entries[end]
    if (
      next === undefined ||
      (next.draft.kind === "heading" && next.draft.level <= heading.draft.level)
    ) {
      break
    }
    if (next.fate === "kept") {
      return false
    }
    dropped ||= next.fate === "dropped"
  }
  const sectionEnd = entries[end]?.at ?? (entries.at(-1)?.at ?? heading.at) + 1
  return dropped || (skippedUpTo[sectionEnd] ?? 0) > (skippedUpTo[heading.at] ?? 0)
}

// True for a list item that only labels a nested list whose every entry was dropped, such as a
// publisher's name above its citations.
const isEmptiedLabel = (entries: readonly Entry[], index: number): boolean => {
  const label = entries[index]
  const first = entries[index + 1]
  if (
    label === undefined ||
    first?.fate !== "dropped" ||
    first.draft.anchor === label.draft.anchor ||
    !contains(label.draft.anchor, first.draft.anchor)
  ) {
    return false
  }
  for (let inner = index + 2; inner < entries.length; inner += 1) {
    const next = entries[inner]
    if (next === undefined || !contains(label.draft.anchor, next.draft.anchor)) {
      break
    }
    if (next.fate === "kept") {
      return false
    }
  }
  return true
}

// Drops the headings and list labels left with nothing under them. Runs from the end, so a
// subsection emptied here counts as dropped when its parent section's turn comes.
const dropEmptied = (entries: readonly Entry[], skippedUpTo: readonly number[]): void => {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    const isEmptied =
      entry?.fate === "kept" &&
      ((entry.draft.kind === "heading" && isEmptiedHeading(entries, index, skippedUpTo)) ||
        (entry.draft.kind === "list-item" && isEmptiedLabel(entries, index)))
    if (entry !== undefined && isEmptied) {
      entry.fate = "dropped"
    }
  }
}

// A link worth offering as a lead: it goes to another web page and its text has words. Links
// within the page (footnote marks, "back to top"), `mailto:` and `javascript:` are not leads.
const linkOf = ({ element: anchor, parts }: LinkDraft, page: string): BlockLink | undefined => {
  if (!(anchor instanceof HTMLAnchorElement) || !URL.canParse(anchor.href)) {
    return undefined
  }
  const url = new URL(anchor.href)
  url.hash = ""
  const text = normalizeText(parts.join(""))
  const isWeb = url.protocol === "https:" || url.protocol === "http:"
  if (!isWeb || url.href === page || !HAS_LETTER.test(text)) {
    return undefined
  }
  return { href: anchor.href, text: text.slice(0, LINK_TEXT_MAX) }
}

/** The first few distinct links the draft's text runs through, in document order. */
const linksOf = (draft: Draft, page: string): BlockLink[] => {
  const links: BlockLink[] = []
  const seen = new Set<string>()
  for (const anchor of draft.anchors) {
    const link = links.length < MAX_LINKS ? linkOf(anchor, page) : undefined
    if (link !== undefined && !seen.has(link.href)) {
      seen.add(link.href)
      links.push(link)
    }
  }
  return links
}

/** A block while it is being put together. */
type BlockInTheMaking = { -readonly [Key in keyof Block]: Block[Key] }

// Optional properties are left off when there is nothing to put in them.
const blockOf = (draft: Draft, index: number, page: string): Block => {
  const block: BlockInTheMaking = {
    index,
    kind: draft.kind,
    level: draft.level,
    text: draft.text,
  }
  const links = draft.kind === "image" ? [] : linksOf(draft, page)
  if (draft.image?.src !== undefined) {
    block.src = draft.image.src
  }
  if (links.length > 0) {
    block.links = links
  }
  return block
}

/** The address of this page without its fragment, as `linkOf` compares links with it. */
const pageAddress = (): string => {
  const url = new URL(location.href)
  url.hash = ""
  return url.href
}

const attemptWith = (body: Element, rules: Rules): Attempt => {
  const { drafts, skipped } = walkDrafts(body, rules)
  const weightOf = linkFarmShare(drafts) >= LIST_PAGE_SHARE ? listWeight : proseWeight
  const entries = chooseContent(body, drafts, weightOf, rules.preface).flatMap((span) =>
    drafts.slice(span.start, span.end).map((draft, offset): Entry => ({
      at: span.start + offset,
      draft,
      fate: "kept",
      target: undefined,
    }))
  )
  const content = entries.map((entry) => entry.draft)
  // Loose links are dropped only when link-dense blocks are a minority of the root's text, and
  // citations unless the page is little else: then the links or the references are the content.
  const keepLinks = linkFarmShare(content) >= LIST_PAGE_SHARE
  const keepCitations = citedShare(content) >= CITED_PAGE_SHARE
  const prose = keepLinks
    ? new Set<Element>()
    : listsWithProse(content.filter((draft) => keepCitations || !isCitation(draft)))
  let pictures = 0
  for (const entry of entries) {
    const { draft } = entry
    if ((!keepCitations && isCitation(draft)) || (!keepLinks && isLooseLink(draft, prose))) {
      entry.fate = "dropped"
    } else {
      entry.target = visibleTarget(draft)
      entry.fate = entry.target === undefined ? "unseen" : "kept"
    }
    pictures += entry.fate === "kept" && draft.kind === "image" ? 1 : 0
    if (draft.kind === "image" && pictures > MAX_IMAGES) {
      entry.fate = "dropped"
    }
  }
  dropEmptied(entries, countSkipped(skipped, drafts.length))
  const page = pageAddress()
  const blocks: Block[] = []
  const targets: ScrollTarget[] = []
  const images: (HTMLImageElement | undefined)[] = []
  const identities: string[] = []
  let kept = 0
  for (const { draft, fate, target } of entries) {
    if (fate === "kept" && target !== undefined && !isRepeat(draft, blocks.at(-1))) {
      blocks.push(blockOf(draft, blocks.length + 1, page))
      targets.push(target)
      images.push(draft.image?.element)
      identities.push(draft.image?.identity ?? "")
      kept += draft.text.length
    }
  }
  return { blocks, identities, images, kept, skipped, targets }
}

const collapsedLength = (node: Node): number => normalizeText(textContentOf(node) ?? "").length

// Text a reader could see under `element`, near enough: all of its text but scripts and styles,
// with whitespace collapsed as it is in blocks.
const textLength = (element: Element): number => {
  let length = collapsedLength(element)
  for (const unseen of queryAll(element, "script, style")) {
    length -= collapsedLength(unseen)
  }
  return Math.max(0, length)
}

/**
 * Asides and `aria-hidden` or `inert` regions that hold most of the page's text. Such a region is
 * the article marked up as a sidebar, or the page behind an open dialog, not something to leave out.
 */
const majorityRegions = (body: Element, attempt: Attempt): Set<Element> => {
  const regions = new Set<Element>()
  let bodyLength: number | undefined
  for (const { element, reason } of attempt.skipped) {
    // A region smaller than what was kept cannot be most of the page; this spares the body read.
    if ((reason === "aside" || reason === "backdrop") && textLength(element) > attempt.kept) {
      bodyLength ??= textLength(body)
      if (textLength(element) > MAJORITY_SHARE * bodyLength) {
        regions.add(element)
      }
    }
  }
  return regions
}

// True when the result is next to nothing beside what `reasons` left out, so those rules probably
// took the content with the chrome.
const isThin = (attempt: Attempt, reasons: readonly Exclusion[]): boolean => {
  if (attempt.kept >= THIN_CHARS) {
    return false
  }
  let left = 0
  for (const { element, reason } of attempt.skipped) {
    left += reasons.includes(reason) ? textLength(element) : 0
  }
  return attempt.kept < THIN_SHARE * (attempt.kept + left)
}

const fuller = (current: Attempt, next: Attempt): Attempt =>
  next.kept > current.kept ? next : current

/**
 * Extracts under the full rules, then relaxes them step by step while the result is next to
 * nothing: first for regions that hold most of the page, then the class and id word list, then
 * every landmark but navigation. The rules are heuristics about typical pages, and on the page
 * where one is wrong, content with some chrome in it beats no content.
 */
const extractRelaxing = (body: Element, preface: Element | null): Attempt => {
  let rules: Rules = { kept: new Set(), landmarks: true, preface, words: true }
  let attempt = attemptWith(body, rules)
  const regions = majorityRegions(body, attempt)
  if (regions.size > 0) {
    rules = { ...rules, kept: regions }
    attempt = fuller(attempt, attemptWith(body, rules))
  }
  if (isThin(attempt, ["words"])) {
    rules = { ...rules, words: false }
    attempt = fuller(attempt, attemptWith(body, rules))
  }
  if (isThin(attempt, ["aside", "landmark"])) {
    rules = { ...rules, landmarks: false }
    attempt = fuller(attempt, attemptWith(body, rules))
  }
  return attempt
}

/**
 * Extracts the main content of `document` as 1-based, contiguous blocks. A document without a
 * body (an SVG or XML file in the tab) has no blocks.
 */
export const extractMainContent = (document: Document): Extraction => {
  const started = performance.now()
  // lib.dom types `body` as always present, but it is null outside HTML documents.
  const body: HTMLElement | null = bodyOf(document)
  const { blocks, identities, images, targets } =
    body === null
      ? { blocks: [], identities: [], images: [], targets: [] }
      : extractRelaxing(body, titleHeader(document))
  const fingerprint = fingerprintBlocks(blocks, identities)
  return {
    blocks,
    durationMs: performance.now() - started,
    fingerprint,
    identities,
    images,
    targets,
  }
}
