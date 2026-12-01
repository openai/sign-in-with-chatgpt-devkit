/**
 * Chooses which of the drafts the walk found under `body` are the page's main content (chrome
 * regions are already gone by then). The drafts are in document order, so the drafts under any
 * element are one stretch of the list, and the choice is a start and an end in it.
 */
import { childrenOf, parentElementOf, queryAll } from "./dom"
import type { Draft } from "./walk"

/** A landmark must hold this share of the page's text to be trusted over the whole body. */
const MAIN_SHARE = 0.3
/** A single article inside the root wins when it holds this share of the root's text. */
const ARTICLE_SHARE = 0.6
/** Without landmarks, the root narrows to a child holding this share of its text. */
const DESCENT_SHARE = 0.7
/** How far above a body its title can sit: the heading, then at most a standfirst and a byline. */
const MAX_LEAD = 3
/** A standfirst or byline is short; anything longer above the body is a part the descent drops. */
const LEAD_TEXT_MAX = 300

/** The drafts under one element: `drafts.slice(start, end)`, and their summed weight. */
type Span = { start: number; end: number; weight: number }

type Spans = ReadonlyMap<Element, Span>

/** The stretch of the draft list that is the page's content: `drafts.slice(start, end)`. */
export type ContentSpan = { readonly start: number; readonly end: number }

/** How much a draft counts toward the text held by its ancestors. */
export type DraftWeight = (draft: Draft) => number

/** An ancestor whose drafts are still arriving, and the weight seen since it was opened. */
type Frame = { readonly element: Element; weight: number }

const closeFrame = (frames: Frame[], spans: Map<Element, Span>): void => {
  const frame = frames.pop()
  const parent = frames.at(-1)
  const span = frame === undefined ? undefined : spans.get(frame.element)
  if (frame === undefined || span === undefined) {
    return
  }
  span.weight += frame.weight
  const above = parent === undefined ? undefined : spans.get(parent.element)
  if (parent !== undefined && above !== undefined) {
    parent.weight += frame.weight
    above.end = Math.max(above.end, span.end)
  }
}

/**
 * The span of every element between `body` and a draft's anchor. One pass keeps the chain of
 * ancestors of the current draft open and closes an ancestor when the drafts leave it, so the cost
 * is one step per ancestor in the whole tree rather than one walk to the body per draft.
 */
const measure = (body: Element, drafts: readonly Draft[], weightOf: DraftWeight): Spans => {
  const spans = new Map<Element, Span>([[body, { end: drafts.length, start: 0, weight: 0 }]])
  const frames: Frame[] = [{ element: body, weight: 0 }]
  const open = new Set<Element>([body])
  for (const [index, draft] of drafts.entries()) {
    const entering: Element[] = []
    let element: Element | null = draft.anchor
    while (element !== null && !open.has(element)) {
      entering.push(element)
      element = parentElementOf(element)
    }
    // Every anchor is inside the body, so the climb always ends on an open ancestor.
    if (element === null) {
      continue
    }
    for (
      let top = frames.at(-1);
      top !== undefined && top.element !== element;
      top = frames.at(-1)
    ) {
      closeFrame(frames, spans)
      open.delete(top.element)
    }
    for (const entered of entering.toReversed()) {
      frames.push({ element: entered, weight: 0 })
      open.add(entered)
      // An inline element can be left and entered again; its span then covers both visits.
      if (!spans.has(entered)) {
        spans.set(entered, { end: index, start: index, weight: 0 })
      }
    }
    const frame = frames.at(-1)
    const span = spans.get(draft.anchor)
    if (frame !== undefined && span !== undefined) {
      frame.weight += weightOf(draft)
      span.end = index + 1
    }
  }
  while (frames.length > 0) {
    closeFrame(frames, spans)
  }
  return spans
}

const heaviest = (candidates: Iterable<Element>, spans: Spans): [Element, Span] | undefined => {
  let best: [Element, Span] | undefined
  for (const candidate of candidates) {
    const span = spans.get(candidate)
    if (span !== undefined && span.weight > (best?.[1].weight ?? 0)) {
      best = [candidate, span]
    }
  }
  return best
}

const holds = (span: ContentSpan, index: number): boolean => index >= span.start && index < span.end

// Narrowing must not drop the page title: if an h1 sits inside the current root but outside the
// candidate, the candidate is only part of the content.
const dropsTitle = (from: ContentSpan, to: ContentSpan, titles: readonly number[]): boolean =>
  titles.some((title) => holds(from, title) && !holds(to, title))

const narrowTo = (
  root: Element,
  selector: string,
  share: number,
  spans: Spans,
  titles: readonly number[],
  keepPeers = false
): Element | undefined => {
  const from = spans.get(root)
  const candidates = queryAll(root, selector)
  const best = heaviest(candidates, spans)
  if (from === undefined || best === undefined) {
    return undefined
  }
  // A feed can have one long story and several short ones. Sibling articles still belong to it.
  if (keepPeers) {
    for (const candidate of candidates) {
      const peer = spans.get(candidate)
      if (peer !== undefined && (peer.end <= best[1].start || peer.start >= best[1].end)) {
        return root
      }
    }
  }
  return best[1].weight < share * from.weight || dropsTitle(from, best[1], titles)
    ? undefined
    : best[0]
}

/**
 * Where the content starts when the root narrows from `from` to `to`: at `to`, or at the heading
 * that directly precedes it, with at most a short standfirst and byline between. A title set
 * beside the body rather than inside it is the commonest reason narrowing loses it. A body that
 * opens with a heading of its own at that level has its title already.
 */
const leadStart = (drafts: readonly Draft[], from: ContentSpan, to: ContentSpan): number => {
  const opening = drafts[to.start]
  for (let index = to.start - 1; index >= Math.max(from.start, to.start - MAX_LEAD); index -= 1) {
    const draft = drafts[index]
    if (draft === undefined) {
      break
    }
    if (draft.kind === "heading") {
      const hasOwnTitle = opening?.kind === "heading" && opening.level <= draft.level
      return hasOwnTitle ? to.start : index
    }
    // A lead image often sits between the title and the body.
    const isLead =
      draft.kind === "image" || (draft.kind === "text" && draft.text.length <= LEAD_TEXT_MAX)
    if (!isLead) {
      break
    }
  }
  return to.start
}

const descend = (
  start: Element,
  drafts: readonly Draft[],
  spans: Spans,
  titles: readonly number[]
): ContentSpan | undefined => {
  let root = start
  for (;;) {
    const from = spans.get(root)
    const best = heaviest(childrenOf(root), spans)
    if (
      from === undefined ||
      best === undefined ||
      best[1].weight < DESCENT_SHARE * from.weight ||
      // One block is not a page: a long paragraph outweighs the heading and the lines around it.
      best[1].end - best[1].start < 2 ||
      dropsTitle(from, best[1], titles)
    ) {
      return from
    }
    const lead = leadStart(drafts, from, best[1])
    if (lead < best[1].start) {
      return { end: best[1].end, start: lead }
    }
    ;[root] = best
  }
}

/**
 * The stretches of `drafts` that are the page's content, in order. Landmarks first: the heaviest
 * `main` when it holds a fair share of the text, narrowed to a dominant `article`. Without
 * landmarks, descend from the body into the child holding most of the text until no single child
 * dominates. `preface` is the page header kept as the article's title block (see `titleHeader`):
 * it comes first whatever the root is, and its h1 does not hold the root back.
 */
export const chooseContent = (
  body: Element,
  drafts: readonly Draft[],
  weightOf: DraftWeight,
  preface: Element | null
): ContentSpan[] => {
  const spans = measure(body, drafts, weightOf)
  const opening = preface === null ? undefined : spans.get(preface)
  const titles = drafts.flatMap((draft, index) =>
    draft.kind === "heading" &&
    draft.level === 1 &&
    !(opening !== undefined && holds(opening, index))
      ? [index]
      : []
  )
  const main = narrowTo(body, "main, [role=main]", MAIN_SHARE, spans, titles)
  const scope = main ?? body
  const article = narrowTo(scope, "article, [role=article]", ARTICLE_SHARE, spans, titles, true)
  const landmark = article ?? main
  const root =
    (landmark === undefined ? descend(body, drafts, spans, titles) : spans.get(landmark)) ??
    ({ end: drafts.length, start: 0 } satisfies ContentSpan)
  // A main landmark can put the headline and standfirst immediately above its article.
  const mainSpan = main === undefined ? undefined : spans.get(main)
  const content =
    mainSpan !== undefined && article !== undefined && article !== main
      ? { end: root.end, start: leadStart(drafts, mainSpan, root) }
      : root
  if (opening === undefined || holds(content, opening.start)) {
    return [content]
  }
  if (holds(opening, content.start)) {
    return [opening]
  }
  return opening.start < content.start ? [opening, content] : [content, opening]
}
