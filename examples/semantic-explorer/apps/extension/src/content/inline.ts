/**
 * Inline view: the page's main content replaced, in place, by the outline, written with the page's
 * own elements so the page's CSS sets its type. The panel owns the outline and sends snapshots;
 * this module renders them incrementally and turns the reader's clicks into intents for the panel.
 *
 * The originals are hidden, never removed (see `inline-hide.ts`), and the extractor always sees
 * the page as it was: {@link InlineView.measure} takes inline view off for the length of one
 * synchronous extraction, before the browser paints.
 */
import type { Block } from "@semantic-explorer/outline/block"

import type {
  InlineBullet,
  InlineExplore,
  InlineIntent,
  InlineOffResponse,
  InlineResponse,
  InlineSection,
  InlineSnapshot,
} from "../messages"
import {
  attributeOf,
  bodyOf,
  closest,
  contains,
  hasAttribute,
  detach,
  insertBefore,
  isConnected,
  localNameOf,
  parentElementOf,
  parentNodeOf,
  query,
  rectOf,
  removeAttribute,
  rootOf,
  scrollingElementOf,
  scrollTopOf,
  setAttribute,
  targetRectOf,
} from "./dom"
import type { Extraction } from "./extract"
import { flashHighlight } from "./highlight"
import type { Hidden, Span } from "./inline-hide"
import {
  HIDDEN_ATTRIBUTE,
  hideSpan,
  pinRanges,
  restoreHidden,
  revealHidden,
  startNodeOf,
  suspendWraps,
} from "./inline-hide"
import { VIEW_ATTRIBUTE, adoptInlineStyles, dropInlineStyles } from "./inline-style"
import { scrollContainerOf, scrollToTarget } from "./scroll"
import type { ScrollTarget } from "./walk"

const INLINE = "data-osz-inline"
const ACTION = "data-osz-inline-action"
const TEXT = "data-osz-inline-text"
const STATUS = "data-osz-inline-status"
const PENDING = "data-osz-inline-pending"
const MINE = `[${INLINE}], [data-osz-inline-hidden]`
const EDITABLE = '[contenteditable]:not([contenteditable="false"])'
/** A text block this long is body text: the gist goes in front of the first one. */
const FULL_PARAGRAPH = 120
/** Attributes a copied page element must not carry: identity, behaviour, and our own marks. */
const UNCOPIED =
  /^(?:id|name|hidden|tabindex|contenteditable|autofocus|href|target|download|ping|rel|src|srcset|action|formaction|on.*|data-osz-.*)$/iu
/** Elements that act when clicked. A copy of one is rebuilt as a plain element. */
const INTERACTIVE = new Set(["a", "area", "button", "details", "label", "select", "summary"])
/** What a plain rebuild keeps: how the element looks, nothing it does. */
const PRESENTATION = ["class", "style", "lang", "dir"]
/** The page undoing inline view this often within {@link REPAIR_WINDOW_MS} ends it. */
const MAX_REPAIRS = 4
const REPAIR_WINDOW_MS = 5000
/** A caret click the panel has not answered stops looking pending after this long. */
const PENDING_MS = 4000

/** A point or explore bullet. */
type ItemView = {
  readonly path: string
  readonly li: HTMLLIElement
  readonly caret: HTMLButtonElement
  readonly label: HTMLSpanElement
  readonly text: Text
  /** Whether its explore bullets are open, as the last snapshot said. */
  open: boolean
  /** Its explore request's status, as the last snapshot said. */
  status: InlineExplore["status"]
  /** A point's source blocks; `undefined` for an explore bullet. */
  range: { readonly start: number; readonly end: number } | undefined
  link: HTMLAnchorElement | undefined
  children: ListView | undefined
}

type ListView = {
  readonly ul: HTMLUListElement
  readonly depth: number
  items: ItemView[]
  bulletsChecked: boolean
}

type SectionView = {
  readonly start: number
  end: number
  /** The outermost injected node of the heading: the heading, or a copy of its wrapper. */
  frame: Element
  readonly heading: Element
  readonly headingText: Text
  readonly caret: HTMLButtonElement
  readonly toggle: HTMLButtonElement
  readonly gist: HTMLParagraphElement
  readonly gistText: Text
  points: ListView | undefined
  hidden: Hidden
  revealed: boolean
  /** Whether its points are open, as the last snapshot said. */
  open: boolean
  pointsStatus: InlineSection["pointsStatus"]
}

/** One item of a list as the snapshot gives it. */
type Entry = {
  readonly path: string
  readonly text: string
  readonly link: InlineBullet["link"]
  readonly range: { readonly start: number; readonly end: number } | undefined
}

/** What inline view needs from the content script around it. */
export type InlineDeps = {
  /** Sends `intent` about the view of the extraction `fingerprint`. */
  readonly emit: (intent: InlineIntent, fingerprint: string) => void
  /** Inline view moved what the reader sees: scroll sync must take its stand-ins again. */
  readonly changed: () => void
  /** Extracts the page as it is now (inline view is off at that moment) and makes it current. */
  readonly reextract: () => Extraction
}

/** Inline view in one page. */
export type InlineView = {
  readonly active: () => boolean
  readonly apply: (snapshot: InlineSnapshot, extraction: Extraction) => InlineResponse
  readonly off: () => InlineOffResponse
  /** Runs `read` against the page without inline view, and takes its targets as current. */
  readonly measure: (read: () => Extraction) => Extraction
  /** For each block, what scroll sync measures in its place: what the reader sees of it. */
  readonly standIns: (targets: readonly ScrollTarget[]) => ScrollTarget[]
  /**
   * Where to scroll for blocks `start`..`end`, revealing their source when they are inside a
   * section, and what to highlight there.
   */
  readonly scrollPlan: (
    start: number,
    end: number,
    targets: readonly ScrollTarget[]
  ) => { readonly first: ScrollTarget | undefined; readonly highlighted: readonly ScrollTarget[] }
}

// Read off the prototype: a page element named "createElement" shadows the document's own. The
// annotation picks the tag-map overload, which `call` would otherwise lose.
const createElement: <K extends keyof HTMLElementTagNameMap>(
  this: Document,
  tag: K
) => HTMLElementTagNameMap[K] = Document.prototype.createElement

const make = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  role: string | undefined
): HTMLElementTagNameMap[K] => {
  const element = createElement.call<Document, [K], HTMLElementTagNameMap[K]>(document, tag)
  if (role !== undefined) {
    element.setAttribute(INLINE, role)
  }
  return element
}

const setText = (text: Text, value: string): void => {
  if (text.data !== value) {
    text.data = value
  }
}

const setOwn = (element: Element, name: string, value: string): void => {
  if (element.getAttribute(name) !== value) {
    element.setAttribute(name, value)
  }
}

const textSpan = (value: string) => {
  const span = make("span", undefined)
  span.setAttribute(TEXT, "")
  const text = Document.prototype.createTextNode.call(document, value)
  span.append(text)
  return { span, text }
}

const caretButton = (action: "toggle" | "explore", label: string): HTMLButtonElement => {
  const button = make("button", undefined)
  button.type = "button"
  button.setAttribute(ACTION, action)
  button.setAttribute("aria-expanded", "false")
  button.setAttribute("aria-label", label)
  return button
}

// The tag a rebuilt interactive heading takes: its ARIA level, else a section heading.
const headingTag = (element: Element): "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
  const level = Number(attributeOf(element, "aria-level"))
  const tags = ["h1", "h2", "h3", "h4", "h5", "h6"] as const
  return tags[Math.min(Math.max(Number.isInteger(level) ? level : 2, 1), 6) - 1] ?? "h2"
}

// A copy of a page element without its children, its identity or its behaviour, so it matches
// the page's selectors for that element (tag, class, attributes) and nothing else. A link or a
// button (`<a role="heading" href>`, a link around a heading) becomes a plain element with its
// presentation only, so clicking the outline never follows the page's link.
const copyOf = (element: Element, plain: () => Element): Element => {
  if (INTERACTIVE.has(localNameOf(element))) {
    const rebuilt = plain()
    for (const name of PRESENTATION) {
      const value = attributeOf(element, name)
      if (value !== null) {
        rebuilt.setAttribute(name, value)
      }
    }
    return rebuilt
  }
  const copy = Node.prototype.cloneNode.call(element, false)
  if (!(copy instanceof Element)) {
    return plain()
  }
  for (const name of copy.getAttributeNames()) {
    if (UNCOPIED.test(name)) {
      copy.removeAttribute(name)
    }
  }
  return copy
}

const elementOf = (target: ScrollTarget): Element | null =>
  target instanceof Element ? target : parentElementOf(target.startContainer)

const HEADING_TAG = /^h[1-6]$/u

// The heading element of a section whose first block is a heading.
const leadOf = (
  blocks: readonly Block[],
  targets: readonly ScrollTarget[],
  start: number
): Element | undefined => {
  const target = targets[start - 1]
  const isHeading =
    blocks[start - 1]?.kind === "heading" &&
    target instanceof Element &&
    (HEADING_TAG.test(localNameOf(target)) || attributeOf(target, "role") === "heading")
  return isHeading ? target : undefined
}

// Copies of the wrappers the page puts between `top` and its heading `lead`, around `heading`, so
// a heading styled by its wrapper (MediaWiki's `.mw-heading2`) looks the same.
const frameAround = (heading: Element, lead: Element | undefined, top: Element | undefined) => {
  let frame = heading
  if (lead === undefined || top === undefined || top === lead || !contains(top, lead)) {
    return frame
  }
  for (let parent = parentElementOf(lead); parent !== null; parent = parentElementOf(parent)) {
    const wrapper = copyOf(parent, () => make("div", undefined))
    wrapper.setAttribute(INLINE, "frame")
    wrapper.append(frame)
    frame = wrapper
    if (parent === top) {
      break
    }
  }
  return frame
}

const isMine = (node: Node): boolean =>
  node instanceof Element &&
  (hasAttribute(node, INLINE) ||
    hasAttribute(node, "data-osz-inline-hidden") ||
    query(node, MINE) !== null)

const markBullets = (list: ListView): void => {
  const [first] = list.items
  if (list.bulletsChecked || first === undefined) {
    return
  }
  list.bulletsChecked = true
  // A page that styles every list without markers would leave points looking like paragraphs.
  if (getComputedStyle(first.li).listStyleType === "none") {
    list.ul.dataset.oszInlineBullets = ""
  }
}

const newList = (role: "points" | "explore-list", depth: number): ListView => {
  const ul = make("ul", role)
  ul.dataset.oszInlineDepth = String(depth)
  return { bulletsChecked: false, depth, items: [], ul }
}

const newItem = (entry: Entry, depth: number): ItemView => {
  const li = make("li", depth === 2 ? "point" : "explore")
  li.dataset.oszPath = entry.path
  const caret = caretButton("explore", "Explore")
  const { span, text } = textSpan(entry.text)
  if (entry.range !== undefined) {
    span.setAttribute(ACTION, "goto")
    span.setAttribute("role", "button")
    span.tabIndex = 0
  }
  li.append(caret, span)
  return {
    caret,
    children: undefined,
    label: span,
    li,
    link: undefined,
    open: false,
    path: entry.path,
    status: "idle",
    range: entry.range,
    text,
  }
}

const setLink = (item: ItemView, link: InlineBullet["link"]): void => {
  if (link === undefined) {
    item.link?.remove()
    item.link = undefined
    return
  }
  if (item.link === undefined) {
    item.link = make("a", undefined)
    item.link.target = "_blank"
    item.link.rel = "noopener noreferrer"
    item.li.insertBefore(item.link, item.children?.ul ?? null)
  }
  if (item.link.getAttribute("href") !== link.url) {
    item.link.href = link.url
  }
  if (item.link.textContent !== link.title) {
    item.link.textContent = link.title
  }
}

const exploreEntries = (path: string, bullets: readonly InlineBullet[]): Entry[] =>
  bullets.map((bullet, index) => ({
    link: bullet.link,
    path: `${path}/${index}`,
    range: undefined,
    text: bullet.text,
  }))

const scroller = (): Element | null => scrollingElementOf(document)

const pageTop = (): number => {
  const page = scroller()
  return page === null ? 0 : scrollTopOf(page)
}

// The last of `count` things, in page order, whose top is above the viewport's top edge.
const lastAbove = (count: number, top: (index: number) => number): number => {
  let low = 0
  let high = count - 1
  let found = -1
  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    if (top(middle) <= 0) {
      found = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return found
}

const scrollToElement = (element: Element | null | undefined): void => {
  if (element !== null && element !== undefined) {
    Element.prototype.scrollIntoView.call(element, { block: "start" })
  }
}

// Chrome keeps the reader's place when content above grows, unless the page turned scroll
// anchoring off; then inline view does it, by the first section at or below the top edge.
const hasNativeAnchoring = (): boolean => {
  const root: HTMLElement | null = rootOf(document)
  const body: HTMLElement | null = bodyOf(document)
  return [root, body].every(
    (element) => element === null || getComputedStyle(element).overflowAnchor !== "none"
  )
}

/** Creates inline view for this page, initially off. */
export const createInlineView = (deps: InlineDeps): InlineView => {
  const views = new Map<number, SectionView>()
  const pendingFrom = new WeakMap<Element, boolean>()
  let on = false
  let lastSeq = Number.NEGATIVE_INFINITY
  let snapshot: InlineSnapshot | undefined
  let blocks: readonly Block[] = []
  let targets: readonly ScrollTarget[] = []
  let restore: HTMLParagraphElement | undefined
  let repairs: number[] = []
  let gotos = 0
  /** What the page had in our root attribute before inline view went on, to put back. */
  let rootBefore: string | null = null
  /** Where the reader's place is kept by hand; decided once per showing. */
  let box: { readonly manual: Element | undefined } | undefined
  /** While our own DOM changes run: puts the extraction's ranges back on their nodes. */
  let repin: (() => void) | undefined
  let frame: number | undefined

  /** The fingerprint of the extraction the view on the page shows. */
  const shown = (): string => snapshot?.fingerprint ?? ""

  const ordered = (): SectionView[] => [...views.values()].toSorted((a, b) => a.start - b.start)

  const viewAt = (index: number): SectionView | undefined =>
    ordered().find((view) => view.start <= index && index <= view.end)

  const nodesOf = (view: SectionView): Element[] =>
    view.points === undefined ? [view.frame, view.gist] : [view.frame, view.gist, view.points.ul]

  // The heading goes where the section's heading was, the gist and points where its text starts,
  // so each sits in the container whose CSS styles that kind of text.
  const place = (view: SectionView): void => {
    const { anchor, body } = view.hidden
    const [heading, ...rest] = nodesOf(view)
    const headingParent = parentNodeOf(anchor)
    const bodyParent = parentNodeOf(body)
    if (heading !== undefined && headingParent !== null) {
      insertBefore(headingParent, heading, anchor)
    }
    if (bodyParent !== null) {
      for (const node of rest) {
        insertBefore(bodyParent, node, body)
      }
    }
  }

  const unplace = (view: SectionView): void => {
    for (const node of nodesOf(view)) {
      detach(node)
    }
  }

  const placeRestore = (): void => {
    const [first] = ordered()
    if (first === undefined) {
      if (restore !== undefined) {
        detach(restore)
      }
      return
    }
    if (restore === undefined) {
      restore = make("p", "restore")
      const button = make("button", undefined)
      button.type = "button"
      button.setAttribute(ACTION, "restore")
      button.textContent = "Show original page"
      restore.append(button)
      controls.set(button, () => end("user"))
      listen(restore)
    }
    const parent = parentNodeOf(first.frame)
    if (parent !== null && first.frame.previousSibling !== restore) {
      insertBefore(parent, restore, first.frame)
    }
  }

  // The block the gist stands in front of: the section's first full paragraph, else its first
  // block that is not a heading. A title bar or a date line takes other type than body text.
  const paragraphAt = (start: number, end: number): number => {
    let fallback = 0
    for (let index = start; index <= end; index += 1) {
      const block = blocks[index - 1]
      if (block?.kind === "text" && block.text.length >= FULL_PARAGRAPH) {
        return index - start
      }
      if (fallback === 0 && index > start && block?.kind !== "heading") {
        fallback = index - start
      }
    }
    return fallback
  }

  const spanOf = (start: number, end: number): Span | undefined => {
    const first = targets[start - 1]
    const host = first === undefined ? null : elementOf(first)
    // Never inside something the reader can type in.
    if (host === null || closest(host, EDITABLE) !== null) {
      return undefined
    }
    return {
      blocks: targets.slice(start - 1, end),
      body: paragraphAt(start, end),
      lead: leadOf(blocks, targets, start),
      neighbours: [targets[start - 2], targets[end]].filter((target) => target !== undefined),
    }
  }

  // ---- Observer: the page undoing inline view ----

  // A heading the page took out of its frame leaves the frame connected but empty.
  const isWhole = (view: SectionView): boolean => contains(view.frame, view.heading)

  const isBroken = (): boolean =>
    (restore !== undefined && views.size > 0 && !isConnected(restore)) ||
    ordered().some(
      (view) =>
        !isWhole(view) ||
        nodesOf(view).some((node) => !isConnected(node)) ||
        view.hidden.tops.some((top) => !isConnected(top))
    )

  const repair = (): void => {
    frame = undefined
    if (!on || !isBroken()) {
      return
    }
    const now = performance.now()
    repairs = [...repairs.filter((at) => now - at < REPAIR_WINDOW_MS), now]
    if (repairs.length > MAX_REPAIRS) {
      end("unstable")
      return
    }
    const originalsThere = ordered().every(
      (view) => isWhole(view) && view.hidden.tops.every((top) => isConnected(top))
    )
    if (originalsThere) {
      // Only our own nodes went: put them back.
      mutate(() => {
        for (const view of ordered()) {
          place(view)
        }
        placeRestore()
      })
      deps.changed()
      return
    }
    // The page rendered its content again. Start over from the page as it is now.
    const kept = snapshot
    takeDown()
    const fresh = deps.reextract()
    if (kept === undefined || fresh.fingerprint !== kept.fingerprint) {
      finish()
      // Said about the view that ended, which the panel knows by the old fingerprint.
      deps.emit({ kind: "off", reason: "replaced" }, kept?.fingerprint ?? fresh.fingerprint)
      return
    }
    build(kept, fresh)
    deps.changed()
  }

  const observer = new MutationObserver((records) => {
    const touched = records.some((record) => [...record.removedNodes].some((node) => isMine(node)))
    if (touched && frame === undefined) {
      frame = requestAnimationFrame(repair)
    }
  })

  // Runs our own DOM changes: the extraction's ranges keep their nodes, and the observer does not
  // hear us.
  const mutate = (change: () => void): void => {
    const unpin = pinRanges(targets)
    repin = unpin
    try {
      change()
    } finally {
      repin = undefined
      unpin()
      observer.takeRecords()
    }
  }

  // ---- Rendering ----

  const setExpanded = (button: HTMLButtonElement, open: boolean): void => {
    setOwn(button, "aria-expanded", String(open))
    const from = pendingFrom.get(button)
    if (from !== undefined && from !== open) {
      pendingFrom.delete(button)
      button.removeAttribute(PENDING)
    }
  }

  const boundItem = (entry: Entry, depth: number): ItemView => {
    const item = newItem(entry, depth)
    bindItem(item)
    return item
  }

  // Brings `list` up to `entries`, reusing each item by path and moving only what is out of place.
  const syncList = (
    list: ListView,
    entries: readonly Entry[],
    explore: ReadonlyMap<string, InlineExplore>
  ): void => {
    const byPath = new Map(list.items.map((item) => [item.path, item]))
    const items: ItemView[] = []
    let cursor = list.ul.firstChild
    for (const entry of entries) {
      const item = byPath.get(entry.path) ?? boundItem(entry, list.depth)
      byPath.delete(entry.path)
      syncItem(item, entry, list.depth, explore)
      if (item.li === cursor) {
        cursor = item.li.nextSibling
      } else {
        list.ul.insertBefore(item.li, cursor)
      }
      items.push(item)
    }
    for (const gone of byPath.values()) {
      gone.li.remove()
    }
    list.items = items
    markBullets(list)
  }

  const syncItem = (
    item: ItemView,
    entry: Entry,
    depth: number,
    explore: ReadonlyMap<string, InlineExplore>
  ): void => {
    setText(item.text, entry.text)
    if (entry.range !== undefined) {
      setOwn(item.li, "data-osz-start", String(entry.range.start))
      setOwn(item.li, "data-osz-end", String(entry.range.end))
    }
    setLink(item, entry.link)
    item.range = entry.range
    const node = explore.get(item.path)
    const open = node?.open ?? false
    item.open = open
    item.status = node?.status ?? "idle"
    setExpanded(item.caret, open)
    if (node === undefined || !open) {
      item.children?.ul.remove()
      item.children = undefined
      return
    }
    if (item.children === undefined) {
      item.children = newList("explore-list", depth + 1)
      item.li.append(item.children.ul)
    }
    setOwn(item.children.ul, STATUS, node.status)
    syncList(item.children, exploreEntries(item.path, node.bullets), explore)
  }

  const syncSection = (
    view: SectionView,
    section: InlineSection,
    explore: ReadonlyMap<string, InlineExplore>
  ): void => {
    setText(view.headingText, section.heading)
    setOwn(view.heading, "data-osz-end", String(section.end))
    setText(view.gistText, section.gist)
    setOwn(view.gist, STATUS, section.gistStatus)
    view.open = section.open
    view.pointsStatus = section.pointsStatus
    setExpanded(view.caret, section.open)
    if (!section.open) {
      view.points?.ul.remove()
      view.points = undefined
      return
    }
    if (view.points === undefined) {
      view.points = newList("points", 2)
      listen(view.points.ul)
      const parent = parentNodeOf(view.gist)
      if (parent !== null) {
        insertBefore(parent, view.points.ul, view.gist.nextSibling)
      }
    }
    setOwn(view.points.ul, STATUS, section.pointsStatus)
    const entries = section.points.map((point): Entry => ({
      link: undefined,
      path: point.path,
      range: { end: point.end, start: point.start },
      text: point.text,
    }))
    syncList(view.points, entries, explore)
  }

  const reveal = (view: SectionView, revealed: boolean): void => {
    if (view.revealed === revealed) {
      return
    }
    view.revealed = revealed
    revealHidden(view.hidden, revealed)
    view.toggle.textContent = revealed ? "Hide source" : "Show source"
    view.toggle.setAttribute("aria-expanded", String(revealed))
    observer.takeRecords()
    deps.changed()
  }

  const newSection = (
    section: InlineSection,
    span: Span,
    model: Element | undefined
  ): SectionView | undefined => {
    const hidden = hideSpan(span)
    if (hidden === undefined) {
      return undefined
    }
    try {
      return viewFor(section, span, model, hidden)
    } catch (error) {
      // The section's originals are already hidden: show them again before giving up.
      restoreHidden(hidden)
      throw error
    }
  }

  const viewFor = (
    section: InlineSection,
    span: Span,
    model: Element | undefined,
    hidden: Hidden
  ): SectionView => {
    const [top] = hidden.tops
    const source = span.lead ?? model
    const heading =
      source === undefined
        ? make("h2", undefined)
        : copyOf(source, () => make(headingTag(source), undefined))
    heading.setAttribute(INLINE, "section")
    setAttribute(heading, "data-osz-start", String(section.start))
    const caret = caretButton("toggle", "Points")
    const { span: label, text: headingText } = textSpan(section.heading)
    const toggle = make("button", "source-toggle")
    toggle.type = "button"
    toggle.setAttribute(ACTION, "source")
    toggle.setAttribute("aria-expanded", "false")
    toggle.textContent = "Show source"
    heading.append(caret, label, toggle)
    const gist = make("p", "gist")
    const gistText = Document.prototype.createTextNode.call(document, "")
    gist.append(gistText)
    const view: SectionView = {
      caret,
      end: section.end,
      frame: frameAround(heading, span.lead, top),
      gist,
      gistText,
      heading,
      headingText,
      hidden,
      points: undefined,
      open: false,
      pointsStatus: "idle",
      revealed: false,
      start: section.start,
      toggle,
    }
    bindSection(view)
    // On the heading, not its frame: the frame is rebuilt when the section's end moves.
    listen(heading)
    listen(gist)
    try {
      place(view)
    } catch (error) {
      unplace(view)
      throw error
    }
    return view
  }

  // The section's end moved while the outline streamed: hide the new stretch, keep the nodes.
  const respan = (view: SectionView, span: Span): boolean => {
    unplace(view)
    restoreHidden(view.hidden)
    // Unwrapping moved text nodes, which collapses the ranges on them; the new span is read from
    // those ranges, so they go back on their nodes first.
    repin?.()
    const hidden = hideSpan(span)
    if (hidden === undefined) {
      views.delete(view.start)
      return false
    }
    view.hidden = hidden
    const [top] = hidden.tops
    view.frame = frameAround(view.heading, span.lead, top)
    revealHidden(hidden, view.revealed)
    place(view)
    return true
  }

  const takeDownView = (view: SectionView): void => {
    unplace(view)
    restoreHidden(view.hidden)
    repin?.()
    views.delete(view.start)
  }

  // The tag the page's sections are headed with, as one of its headings: the model for sections
  // that do not start with a heading of their own.
  const modelHeading = (sections: readonly InlineSection[]): Element | undefined => {
    const counts = new Map<string, { count: number; element: Element }>()
    for (const section of sections) {
      const lead = leadOf(blocks, targets, section.start)
      const name = lead === undefined ? "" : localNameOf(lead)
      const seen = counts.get(name)
      if (lead !== undefined) {
        counts.set(name, { count: (seen?.count ?? 0) + 1, element: seen?.element ?? lead })
      }
    }
    return [...counts.values()].toSorted((a, b) => b.count - a.count)[0]?.element
  }

  const render = (next: InlineSnapshot): boolean => {
    const sections = next.sections.filter((section) => section.end <= blocks.length)
    const explore = new Map(next.explore.map((node) => [node.path, node]))
    const wanted = new Set(sections.map((section) => section.start))
    let moved = false
    for (const view of ordered()) {
      if (!wanted.has(view.start)) {
        takeDownView(view)
        moved = true
      }
    }
    const model = modelHeading(sections)
    for (const section of sections) {
      const span = spanOf(section.start, section.end)
      let view = views.get(section.start)
      if (span !== undefined && view === undefined) {
        view = newSection(section, span, model)
        if (view !== undefined) {
          views.set(section.start, view)
        }
        moved = true
      } else if (span !== undefined && view !== undefined && view.end !== section.end) {
        view = respan(view, span) ? view : undefined
        if (view !== undefined) {
          view.end = section.end
        }
        moved = true
      }
      if (view !== undefined) {
        syncSection(view, section, explore)
      }
    }
    placeRestore()
    return moved
  }

  // ---- Keeping the reader's place across on and off ----

  // ---- Turning on and off ----

  const takeDown = (): void => {
    mutate(() => {
      for (const view of ordered()) {
        takeDownView(view)
      }
      if (restore !== undefined) {
        detach(restore)
      }
    })
  }

  const putRootBack = (root: Element): void => {
    if (rootBefore === null) {
      removeAttribute(root, VIEW_ATTRIBUTE)
    } else {
      setAttribute(root, VIEW_ATTRIBUTE, rootBefore)
    }
  }

  const finish = (): void => {
    const root: HTMLElement | null = rootOf(document)
    if (root !== null) {
      putRootBack(root)
    }
    dropInlineStyles()
    observer.disconnect()
    on = false
    snapshot = undefined
    lastSeq = Number.NEGATIVE_INFINITY
    repairs = []
    if (frame !== undefined) {
      cancelAnimationFrame(frame)
      frame = undefined
    }
    deps.changed()
  }

  const off = (): InlineOffResponse => {
    if (!on) {
      return { durationMs: 0, wasOn: false }
    }
    const started = performance.now()
    const sections = ordered()
    const at =
      pageTop() > 0
        ? lastAbove(sections.length, (index) => {
            const view = sections[index]
            return view === undefined ? 0 : rectOf(view.heading).top
          })
        : -1
    const back = sections[at]
    takeDown()
    finish()
    if (back !== undefined) {
      const target = targets[back.start - 1]
      scrollToElement(target === undefined ? undefined : elementOf(target))
    }
    const durationMs = performance.now() - started
    performance.mark("osz:inline-off", { detail: { durationMs } })
    return { durationMs, wasOn: true }
  }

  const end = (reason: "user" | "replaced" | "unstable"): void => {
    const fingerprint = shown()
    off()
    deps.emit({ kind: "off", reason }, fingerprint)
  }

  const build = (next: InlineSnapshot, extraction: Extraction): boolean => {
    snapshot = next
    ;({ blocks, targets } = extraction)
    adoptInlineStyles()
    let moved = false
    mutate(() => {
      moved = render(next)
    })
    return moved
  }

  // The container the outline scrolls in, when it does not keep the reader's place by itself
  // (scroll anchoring turned off there); found once the first section is on the page.
  const anchorBox = (): Element | undefined => {
    if (box !== undefined) {
      return box.manual
    }
    const [first] = ordered()
    if (first === undefined) {
      return undefined
    }
    const container = scrollContainerOf(first.heading)
    const isRoot = container === scroller() || container === rootOf(document)
    const isNative = isRoot
      ? hasNativeAnchoring()
      : getComputedStyle(container).overflowAnchor !== "none"
    box = { manual: isNative ? undefined : container }
    return box.manual
  }

  // Holds the reader's place across an update: by the first section heading at or below the
  // container's top edge, or, reading the last section, by its heading above that edge.
  const heldPlace = (): (() => void) | undefined => {
    const container = anchorBox()
    if (container === undefined || scrollTopOf(container) === 0) {
      return undefined
    }
    const edge = container === scroller() ? 0 : rectOf(container).top
    const sections = ordered()
    const above = lastAbove(sections.length, (index) => {
      const view = sections[index]
      return view === undefined ? 0 : rectOf(view.heading).top - edge
    })
    const anchor = (sections[above + 1] ?? sections[above])?.heading
    if (anchor === undefined) {
      return undefined
    }
    const before = rectOf(anchor).top
    return () => {
      const moved = rectOf(anchor).top - before
      if (moved !== 0 && isConnected(anchor)) {
        container.scrollTop = scrollTopOf(container) + moved
      }
    }
  }

  const apply = (next: InlineSnapshot, extraction: Extraction): InlineResponse => {
    if (next.fingerprint !== extraction.fingerprint) {
      return { ok: false, reason: "stale" }
    }
    if (on && next.seq <= lastSeq) {
      return { durationMs: 0, ok: true }
    }
    const started = performance.now()
    lastSeq = next.seq
    const turningOn = !on
    // lib.dom types the root element as always present, but a page can remove it.
    const root: HTMLElement | null = rootOf(document)
    const at =
      turningOn && pageTop() > 0
        ? lastAbove(extraction.targets.length, (i) => {
            const target = extraction.targets[i]
            return target === undefined ? 0 : targetRectOf(target).top
          })
        : -1
    if (turningOn) {
      on = true
      repairs = []
      box = undefined
      if (root !== null) {
        rootBefore = attributeOf(root, VIEW_ATTRIBUTE)
        setAttribute(root, VIEW_ATTRIBUTE, "on")
      }
      // The whole document, so a page that replaces its body is noticed too.
      observer.observe(document, { childList: true, subtree: true })
    }
    const held = turningOn ? undefined : heldPlace()
    let moved = false
    try {
      moved = build(next, extraction)
    } catch (error) {
      // Turning on is all or nothing: a page it fails on is left as it was.
      if (turningOn) {
        takeDown()
        finish()
      }
      throw error
    }
    held?.()
    if (at >= 0) {
      scrollToElement(viewAt(at + 1)?.heading)
    }
    if (moved || turningOn) {
      deps.changed()
    }
    const durationMs = performance.now() - started
    if (turningOn) {
      performance.mark("osz:inline-on", { detail: { durationMs } })
    }
    return { durationMs, ok: true }
  }

  // ---- The reader's clicks ----

  const markPending = (control: Element, open: boolean): void => {
    pendingFrom.set(control, open)
    control.setAttribute(PENDING, "")
    setTimeout(() => {
      if (pendingFrom.get(control) === open) {
        pendingFrom.delete(control)
        control.removeAttribute(PENDING)
      }
    }, PENDING_MS)
  }

  const viewOf = (control: Element): SectionView | undefined =>
    ordered().find(
      (view) =>
        contains(view.frame, control) ||
        (view.points !== undefined && contains(view.points.ul, control))
    )

  // Where a point's source shows once revealed: its first block outside the section's own
  // heading, which stays hidden, or the outline's heading when the point is that heading alone.
  const sourceOf = (view: SectionView, start: number, last: number): ScrollTarget => {
    const leads = view.hidden.tops.filter((top) => attributeOf(top, HIDDEN_ATTRIBUTE) === "lead")
    const visible = targets
      .slice(start - 1, last)
      .find((target) => !leads.some((lead) => contains(lead, startNodeOf(target))))
    return visible ?? view.heading
  }

  const goTo = (view: SectionView, start: number, last: number): void => {
    const target = sourceOf(view, start, last)
    reveal(view, true)
    gotos += 1
    const mine = gotos
    const isLatest = (): boolean => on && mine === gotos
    void (async () => {
      const rect = await scrollToTarget(target, isLatest)
      if (rect !== undefined && isLatest()) {
        flashHighlight(targets.slice(start - 1, last))
      }
    })()
  }

  // What each live control does, held here rather than read back from the page's DOM, where the
  // page could rewrite a path, a state or an action, or put the attribute on anything it likes.
  const controls = new WeakMap<Element, () => void>()

  const bindSection = (view: SectionView): void => {
    controls.set(view.caret, () => {
      // Open points that failed: the arrow, as the error says, asks again.
      if (view.open && view.pointsStatus === "error") {
        deps.emit({ kind: "retry-points", start: view.start }, shown())
        return
      }
      markPending(view.caret, view.open)
      deps.emit({ kind: "toggle-section", start: view.start }, shown())
    })
    controls.set(view.toggle, () => reveal(view, !view.revealed))
  }

  const bindItem = (item: ItemView): void => {
    controls.set(item.caret, () => {
      // An open node whose search failed is asked again, which `explore` does for a failed node.
      const isRetry = item.open && item.status === "error"
      markPending(item.caret, item.open && !isRetry)
      deps.emit(
        item.open && !isRetry
          ? { kind: "collapse", path: item.path }
          : { kind: "explore", path: item.path },
        shown()
      )
    })
    controls.set(item.label, () => {
      const view = viewOf(item.li)
      if (view !== undefined && item.range !== undefined) {
        goTo(view, item.range.start, item.range.end)
      }
    })
  }

  // The control the event happened in, up to the node that heard it.
  const controlOf = (event: Event): Element | undefined => {
    const { currentTarget, target } = event
    for (
      let node = target instanceof Element ? target : null;
      node !== null;
      node = parentElementOf(node)
    ) {
      if (controls.has(node)) {
        return node
      }
      if (node === currentTarget) {
        return undefined
      }
    }
    return undefined
  }

  const onClick = (event: Event): void => {
    // The page's own click handlers (routers, analytics) never see clicks on inline view.
    event.stopPropagation()
    const control = controlOf(event)
    if (control === undefined) {
      return
    }
    event.preventDefault()
    // Only the reader acts: a click the page's script made could spend the reader's quota.
    if (event.isTrusted) {
      controls.get(control)?.()
    }
  }

  // Buttons answer Enter and Space with a click; the point texts, which are not buttons, here.
  const onKey = (event: Event): void => {
    const control = controlOf(event)
    const isKey = event instanceof KeyboardEvent && (event.key === "Enter" || event.key === " ")
    if (!isKey || control === undefined || control instanceof HTMLButtonElement) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    if (event.isTrusted) {
      controls.get(control)?.()
    }
  }

  const listen = (node: Element): void => {
    node.addEventListener("click", onClick)
    node.addEventListener("keydown", onKey)
  }

  // ---- Measuring the page as it is ----

  const measure = (read: () => Extraction): Extraction => {
    if (!on) {
      return read()
    }
    const root: HTMLElement | null = rootOf(document)
    const page = scroller()
    const before = page === null ? 0 : scrollTopOf(page)
    const keepRanges = pinRanges(targets)
    for (const view of views.values()) {
      unplace(view)
    }
    // Loose text goes back into its own parent for the read, as the page has it.
    const rewraps = ordered().map((view) => suspendWraps(view.hidden))
    keepRanges()
    if (restore !== undefined) {
      detach(restore)
    }
    if (root !== null) {
      putRootBack(root)
    }
    let result: Extraction | undefined
    try {
      result = read()
    } finally {
      const during = page === null ? 0 : scrollTopOf(page)
      const unpin = pinRanges(result === undefined ? targets : [...targets, ...result.targets])
      for (const rewrap of rewraps) {
        rewrap()
      }
      if (root !== null) {
        setAttribute(root, VIEW_ATTRIBUTE, "on")
      }
      for (const view of ordered()) {
        place(view)
      }
      placeRestore()
      unpin()
      observer.takeRecords()
      if (page !== null && during !== before) {
        page.scrollTop = before
      }
    }
    ;({ blocks, targets } = result)
    return result
  }

  const standIns = (all: readonly ScrollTarget[]): ScrollTarget[] => {
    if (!on) {
      return [...all]
    }
    const sections = ordered()
    return all.map((target, position) => {
      const index = position + 1
      const view = sections.find((candidate) => candidate.start <= index && index <= candidate.end)
      if (view === undefined) {
        return target
      }
      const isLead = index === view.start && leadOf(blocks, all, index) !== undefined
      return view.revealed && !isLead ? target : view.heading
    })
  }

  const scrollPlan = (start: number, last: number, all: readonly ScrollTarget[]) => {
    const highlighted = all.slice(start - 1, last)
    const view = on ? viewAt(start) : undefined
    if (view === undefined) {
      return { first: all[start - 1], highlighted }
    }
    if (start === view.start && !view.revealed) {
      return { first: view.heading, highlighted: [view.heading] }
    }
    reveal(view, true)
    const isHeading = start === view.start && leadOf(blocks, all, start) !== undefined
    return isHeading ? { first: view.heading, highlighted } : { first: all[start - 1], highlighted }
  }

  return { active: () => on, apply, measure, off, scrollPlan, standIns }
}
