/**
 * One pass over the DOM that turns every rendered, non-chrome piece of text into a draft block.
 *
 * The walk reads styles only through `checkVisibility` and computed style and never writes to the
 * DOM, so the browser computes style and layout at most once for the whole pass.
 */
import type { BlockKind } from "@semantic-explorer/outline/block"

import {
  attributeOf,
  firstChildOf,
  hasAttribute,
  localNameOf,
  nextSiblingOf,
  parentElementOf,
  query,
  queryAll,
  textContentOf,
} from "./dom"
import type { Exclusion, Rules } from "./dom-rules"
import {
  blockVerdict,
  elementRole,
  flowsInline,
  isDataTable,
  isExcludedInline,
  isSetApart,
} from "./dom-rules"
import { imageIdentity, imageSource, imageUse } from "./images"

/** Where the page scrolls to for a block: its own element, or a range over its text nodes. */
export type ScrollTarget = Element | Range

/** A block found by the walk, before the content root is chosen. */
export type Draft = {
  readonly kind: BlockKind
  readonly level: number
  readonly text: string
  target: ScrollTarget
  /**
   * The range over the block's own text, kept when `target` became the surrounding container: a
   * container whose only child floats has no height of its own.
   */
  fallback: ScrollTarget | undefined
  /** The element the block belongs to, used to weigh its ancestors when the root is chosen. */
  readonly anchor: Element
  /** Raw character counts, for the content-root heuristic and link density. */
  readonly chars: number
  readonly linkChars: number
  /** Link-dense with no word outside its links: a bare link, or a row of them. */
  readonly linkOnly: boolean
  /** Most of the text sits inside `<cite>`: an entry of a reference list. */
  readonly cited: boolean
  /** The links the block's text runs through, in document order. */
  readonly anchors: readonly LinkDraft[]
  /** For an "image" block, the picture; `undefined` for every other kind. */
  readonly image: ImageDraft | undefined
}

/** A link inside a draft: its element, and the pieces of its text that the block took in. */
export type LinkDraft = { readonly element: Element; readonly parts: string[] }

/** The picture behind an "image" draft. */
export type ImageDraft = {
  readonly element: HTMLImageElement
  /** Where its bytes can be fetched from, if anywhere: see `imageSource`. */
  readonly src: string | undefined
  /** What identifies it in the fingerprint: see `imageIdentity`. */
  readonly identity: string
}

/**
 * A region the walk left out as page chrome. `at` is how many drafts came before it, which places
 * it between two drafts.
 */
export type Skipped = { readonly element: Element; readonly reason: Exclusion; readonly at: number }

/** What one walk found: the drafts in document order, and the regions it left out. */
export type Walk = { readonly drafts: Draft[]; readonly skipped: Skipped[] }

type TextKind = "text" | "list-item" | "quote"

// Script-built DOM can be deeper than the JavaScript call stack. Each cursor holds the next
// sibling and the work to finish after visiting the parent's last child.
type Cursor<T> = {
  readonly context: T
  next: ChildNode | null
  previous: Element | null
  readonly finish?: () => void
}

const visitChildren = <T>(
  cursors: Cursor<T>[],
  text: (node: Text, context: T) => void,
  element: (node: Element, context: T, previous: Element | null) => Element | null
): void => {
  for (let cursor = cursors.at(-1); cursor !== undefined; cursor = cursors.at(-1)) {
    const node = cursor.next
    if (node === null) {
      cursors.pop()
      cursor.finish?.()
    } else {
      cursor.next = nextSiblingOf(node)
      if (node instanceof Text) {
        text(node, cursor.context)
        cursor.previous = null
      } else if (node instanceof Element) {
        cursor.previous = element(node, cursor.context, cursor.previous)
      }
    }
  }
}

type WalkState = Walk & {
  readonly rules: Rules
  readonly cursors: Cursor<Run>[]
  linkDepth: number
  citeDepth: number
  /** The innermost link being walked, for blocks that sit wholly inside one (a linked card). */
  link: Element | undefined
}

/** How text is gathered: prose collapses whitespace, code keeps its line breaks. */
type TextMode = "prose" | "code"

/** Text gathered for one block, with how much of it sits inside links. */
type TextSink = {
  parts: string[]
  plain: string[]
  anchors: LinkDraft[]
  chars: number
  linkChars: number
  citeChars: number
}

/** How a leaf block's text is gathered. */
type Collector = {
  readonly sink: TextSink
  readonly mode: TextMode
  readonly rules: Rules
  /**
   * Read what stands in for a heading's text when it has none of its own: the label of a button,
   * which is otherwise a control, and the alt text of an image.
   */
  readonly standIns: boolean
  pendingCodeBreak?: boolean
}

/** One visual line of loose text, ended by a single `<br>`. */
type Line = TextSink & { first: Text | undefined; last: Text | undefined }

/**
 * Loose text and inline elements of one container. A run is one paragraph: `<br><br>` ends it, a
 * single `<br>` only ends a line within it.
 */
type Run = {
  readonly container: Element
  readonly kind: TextKind
  lines: Line[]
  line: Line
  breaks: number
  /** Images with alt text outside links; they become a block only when the run has no text. */
  images: HTMLImageElement[]
  /** The block immediately before or after this run is a code sample. */
  besideCode: boolean
}

/** Share of a block's characters inside links above which it counts as a list of links. */
export const LINK_DENSITY = 0.6

/** Share of a block's characters inside `<cite>` above which it is a bibliographic citation. */
const CITED_SHARE = 0.5

/** A paragraph needs this many lines, nearly all links, to be read as a list of links. */
const MIN_LINK_LINES = 3
const LINK_LINE_SHARE = 0.8

// Joiners and non-joiners change emoji and script shaping, even inside code literals.
const ZERO_WIDTH = /[\u200B\u2060\uFEFF]/gu
const WHITESPACE = /\s+/gu
const NON_SPACE = /\S/u
const LINE_BREAK = /\r\n?|\n/u
// Something a reader can see: not whitespace, not a format or filler character (direction marks,
// soft hyphens, the Hangul and Braille blanks pages use as spacers).
const VISIBLE = /[^\p{Default_Ignorable_Code_Point}\s⠀]/u
const WORD = /\p{L}{2}/u
/** The text of an image block whose image has neither a caption nor alt text. */
const NO_DESCRIPTION = "(image)"
const SENTENCE_END = /[.!?…。！？]$/u
const UNSPACED_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u

/** Collapses whitespace and drops zero-width characters, which `\s` does not cover. */
export const normalizeText = (raw: string): string =>
  raw.replaceAll(ZERO_WIDTH, "").replaceAll(WHITESPACE, " ").trim()

/**
 * Keeps a code block's lines and indentation: trailing spaces are trimmed per line and blank lines
 * at either end are dropped. Non-breaking spaces become spaces.
 */
export const normalizeCode = (raw: string): string => {
  const lines = raw.replaceAll(ZERO_WIDTH, "").replaceAll("\u00A0", " ").split(LINE_BREAK)
  const trimmed = lines.map((line) => line.trimEnd())
  const start = trimmed.findIndex((line) => line !== "")
  const end = trimmed.findLastIndex((line) => line !== "")
  return start === -1 ? "" : trimmed.slice(start, end + 1).join("\n")
}

const headingLevel = (element: Element): number => {
  const level = Number(attributeOf(element, "aria-level"))
  if (Number.isInteger(level) && level >= 1 && level <= 6) {
    return level
  }
  const name = localNameOf(element)
  return /^h[1-6]$/u.test(name) ? Number(name[1]) : 2
}

const containerKind = (element: Element, inherited: TextKind): TextKind => {
  switch (localNameOf(element)) {
    case "li": {
      return "list-item"
    }
    case "blockquote": {
      return "quote"
    }
    case "td":
    case "th": {
      return "text"
    }
    default: {
      return inherited
    }
  }
}

const pushText = (sink: TextSink, data: string, inLink: boolean, inCite = false): void => {
  sink.parts.push(data)
  sink.chars += data.length
  sink.citeChars += inCite ? data.length : 0
  if (inLink) {
    sink.linkChars += data.length
    sink.anchors.at(-1)?.parts.push(data)
  } else {
    sink.plain.push(data)
  }
}

const isLinkDense = (sink: TextSink): boolean => sink.linkChars > LINK_DENSITY * sink.chars

// "See the specification." is a sentence with a link in it; "Next: Chapter 2" with the whole of it
// linked, or a row of links between bullets, is navigation.
const isLinkOnly = (linkChars: number, chars: number, plain: readonly string[]): boolean =>
  linkChars > LINK_DENSITY * chars && !WORD.test(plain.join(" "))

// Block children separate words in prose and start a new line in code (highlighters that wrap
// each line in a <div> emit no newline characters of their own).
const separate = (sink: TextSink, mode: TextMode): void => {
  if (mode === "prose") {
    sink.parts.push(" ")
  } else if (sink.parts.length > 0 && sink.parts.at(-1)?.endsWith("\n") !== true) {
    sink.parts.push("\n")
  }
}

/** Appends the rendered text under `element` to the collector's sink, as a leaf block's text. */
const collectText = (element: Element, collector: Collector, inLink: boolean): void => {
  const cursors: Cursor<boolean>[] = [
    { context: inLink, next: firstChildOf(element), previous: null },
  ]
  visitChildren(
    cursors,
    (node, linked) => {
      if (collector.pendingCodeBreak && node.data.length > 0) {
        if (!node.data.startsWith("\n") && !node.data.startsWith("\r")) {
          separate(collector.sink, "code")
        }
        collector.pendingCodeBreak = false
      }
      pushText(collector.sink, node.data, linked)
    },
    (node, linked, previous) => collectElementText(node, collector, linked, previous, cursors)
  )
}

// A heading drawn as a picture has its words in the image's alt text.
const pushAltStandIn = (element: Element, collector: Collector): void => {
  if (
    collector.standIns &&
    element instanceof HTMLImageElement &&
    !isExcludedInline(element, collector.rules)
  ) {
    collector.sink.parts.push(" ", element.alt, " ")
  }
}

// Remembers a link the block's text runs through; extraction offers a block's links as leads.
const noteAnchor = (element: Element, name: string, sink: TextSink): void => {
  if (name === "a") {
    sink.anchors.push({ element, parts: [] })
  }
}

// Returns the element when its text flowed inline, for the next sibling to compare itself with.
const collectElementText = (
  element: Element,
  collector: Collector,
  inLink: boolean,
  previous: Element | null,
  cursors: Cursor<boolean>[]
): Element | null => {
  const { mode, sink } = collector
  const role = elementRole(element)
  if (role === "break") {
    if (!isExcludedInline(element, collector.rules)) {
      if (collector.pendingCodeBreak) {
        separate(sink, "code")
        collector.pendingCodeBreak = false
      }
      sink.parts.push(mode === "code" ? "\n" : " ")
    }
    return null
  }
  const name = localNameOf(element)
  const isButton = collector.standIns && name === "button"
  if ((role === "skip" && !isButton) || isExcludedInline(element, collector.rules)) {
    pushAltStandIn(element, collector)
    return null
  }
  noteAnchor(element, name, sink)
  // In code the tag says little about layout: highlighters set type hints in inline `<div>`s,
  // and a line break there would cut a line of code in two.
  const flows = mode === "code" ? flowsInline(element) : role === "inline" || isButton
  if (mode === "code" && !flows) {
    collector.pendingCodeBreak = true
  } else if (mode === "prose" && (!flows || (previous !== null && isSetApart(previous, element)))) {
    separate(sink, mode)
  }
  cursors.push({
    context: inLink || name === "a",
    finish: () => {
      if (!flows) {
        if (mode === "code") {
          collector.pendingCodeBreak = true
        } else {
          sink.parts.push(" ")
        }
      }
    },
    next: firstChildOf(element),
    previous: null,
  })
  return flows ? element : null
}

// A block or line that starts inside a link (a card that is one link, a link broken over two
// lines) has not met the link's own element, so it is told which link its text belongs to.
const noteEnclosingLink = (state: WalkState, sink: TextSink): void => {
  if (state.link !== undefined && sink.anchors.length === 0) {
    sink.anchors.push({ element: state.link, parts: [] })
  }
}

const emptySink = (): TextSink => ({
  anchors: [],
  chars: 0,
  citeChars: 0,
  linkChars: 0,
  parts: [],
  plain: [],
})

// A boxless element (`display: contents`) cannot be measured or scrolled to; its contents can.
const contentsOf = (element: Element): Range => {
  const range = new Range()
  range.selectNodeContents(element)
  return range
}

const pushDraft = (
  state: WalkState,
  element: Element,
  kind: BlockKind,
  level: number,
  sink: TextSink,
  boxless: boolean
): void => {
  const raw = sink.parts.join("")
  const text = kind === "code" ? normalizeCode(raw) : normalizeText(raw)
  if (VISIBLE.test(text)) {
    const { chars, linkChars } = sink
    state.drafts.push({
      anchor: element,
      anchors: sink.anchors,
      chars,
      cited: false,
      fallback: undefined,
      image: undefined,
      kind,
      level,
      linkChars,
      linkOnly: isLinkOnly(linkChars, chars, sink.plain),
      target: boxless ? contentsOf(element) : element,
      text,
    })
  }
}

const emitLeaf = (
  state: WalkState,
  element: Element,
  kind: "heading" | "code",
  level: number,
  boxless: boolean
): void => {
  const collect = (standIns: boolean): TextSink => {
    const sink = emptySink()
    const collector: Collector = {
      standIns,
      mode: kind === "code" ? "code" : "prose",
      rules: state.rules,
      sink,
    }
    noteEnclosingLink(state, sink)
    collectText(element, collector, state.linkDepth > 0)
    return sink
  }
  const sink = collect(false)
  // An accordion's heading is a button around its title: `<h3><button>Question</button></h3>`,
  // and a heading drawn as a picture has its words in the alt text.
  const hasStandIn =
    kind === "heading" &&
    !VISIBLE.test(sink.parts.join("")) &&
    query(element, "button, img") !== null
  pushDraft(state, element, kind, level, hasStandIn ? collect(true) : sink, boxless)
}

// One block per data table: cells are separated by " | " and rows by " ; " so the flattened text
// still reads as a table.
const emitTable = (state: WalkState, table: HTMLTableElement, boxless: boolean): void => {
  const sink = emptySink()
  const collector = {
    mode: "prose",
    rules: state.rules,
    sink,
    standIns: false,
  } as const
  // Separators describe the table but cannot make a blank table into a block.
  let hasText = false
  const collectCell = (cell: Element, separator: string): void => {
    if (isExcludedInline(cell, state.rules)) {
      return
    }
    const start = sink.parts.length
    collectText(cell, collector, false)
    hasText ||= sink.parts.slice(start).some((part) => VISIBLE.test(part))
    sink.parts.push(separator)
  }
  if (table.caption !== null) {
    collectCell(table.caption, " ; ")
  }
  for (const row of table.rows) {
    const group = parentElementOf(row)
    if (
      !isExcludedInline(row, state.rules) &&
      (group === null || group === table || !isExcludedInline(group, state.rules))
    ) {
      for (const cell of row.cells) {
        collectCell(cell, " | ")
      }
      sink.parts.push(" ; ")
    }
  }
  if (hasText) {
    pushDraft(state, table, "table", 0, sink, boxless)
  }
}

const emptyLine = (): Line => ({ ...emptySink(), first: undefined, last: undefined })

const openRun = (container: Element, kind: TextKind): Run => ({
  breaks: 0,
  container,
  besideCode: false,
  images: [],
  kind,
  line: emptyLine(),
  lines: [],
})

// A one-word run beside a code block is a label such as its language tag or a "Copy" control.
// Anything that reads as a sentence, or is written in a script without spaces, is not one.
const isLabel = (run: Run, text: string): boolean =>
  run.besideCode &&
  run.kind === "text" &&
  text.length < 16 &&
  !text.includes(" ") &&
  !SENTENCE_END.test(text) &&
  !UNSPACED_SCRIPT.test(text)

const closeLine = (run: Run): void => {
  if (run.line.first !== undefined) {
    run.lines.push(run.line)
  }
  run.line = emptyLine()
}

const pushRunDraft = (run: Run, state: WalkState, lines: readonly Line[]): void => {
  const [first] = lines
  const last = lines.at(-1)
  const text = normalizeText(lines.map((line) => line.parts.join("")).join(" "))
  if (
    first?.first === undefined ||
    last?.last === undefined ||
    !VISIBLE.test(text) ||
    isLabel(run, text)
  ) {
    return
  }
  const range = new Range()
  range.setStart(first.first, 0)
  range.setEnd(last.last, last.last.length)
  let chars = 0
  let linkChars = 0
  let citeChars = 0
  for (const line of lines) {
    chars += line.chars
    linkChars += line.linkChars
    citeChars += line.citeChars
  }
  state.drafts.push({
    anchor: run.container,
    anchors: lines.flatMap((line) => line.anchors),
    chars,
    cited: citeChars > CITED_SHARE * chars,
    fallback: undefined,
    image: undefined,
    kind: run.kind,
    level: 0,
    linkChars,
    linkOnly: isLinkOnly(
      linkChars,
      chars,
      lines.flatMap((line) => line.plain)
    ),
    target: range,
    text,
  })
}

// Old index pages list one link per line with single <br>s; each such line is its own block.
const isListOfLinks = (lines: readonly Line[]): boolean =>
  lines.length >= MIN_LINK_LINES &&
  lines.filter((line) => isLinkDense(line)).length >= LINK_LINE_SHARE * lines.length

// A paragraph made only of images (a legacy page's title drawn as a GIF) reads as their alt text.
const pushImageDraft = (run: Run, state: WalkState): void => {
  const [first] = run.images
  const last = run.images.at(-1)
  const text = normalizeText(run.images.map((image) => image.alt).join(" "))
  if (first === undefined || last === undefined || !VISIBLE.test(text)) {
    return
  }
  const range = new Range()
  range.setStartBefore(first)
  range.setEndAfter(last)
  state.drafts.push({
    anchor: run.container,
    anchors: [],
    chars: text.length,
    cited: false,
    fallback: undefined,
    image: undefined,
    kind: run.kind,
    level: 0,
    linkChars: 0,
    linkOnly: false,
    target: first === last ? first : range,
    text,
  })
}

const flushRun = (run: Run, state: WalkState): void => {
  closeLine(run)
  if (run.lines.length === 0) {
    pushImageDraft(run, state)
  } else if (isListOfLinks(run.lines)) {
    for (const line of run.lines) {
      pushRunDraft(run, state, [line])
    }
  } else {
    pushRunDraft(run, state, run.lines)
  }
  run.besideCode = false
  run.lines = []
  run.images = []
  run.breaks = 0
}

const addText = (run: Run, node: Text, state: WalkState): void => {
  const { data } = node
  if (!NON_SPACE.test(data)) {
    if (run.line.parts.length > 0) {
      run.line.parts.push(" ")
    }
    return
  }
  // Two line breaks between runs of text are a paragraph break on pages that never use <p>.
  if (run.breaks >= 2) {
    flushRun(run, state)
  } else if (run.breaks === 1) {
    closeLine(run)
  }
  run.breaks = 0
  noteEnclosingLink(state, run.line)
  pushText(run.line, data, state.linkDepth > 0, state.citeDepth > 0)
  run.line.first ??= node
  run.line.last = node
}

const walkInline = (element: Element, run: Run, state: WalkState): void => {
  const name = localNameOf(element)
  const isLink = name === "a"
  const isCite = name === "cite"
  const enclosing = state.link
  state.linkDepth += isLink ? 1 : 0
  state.citeDepth += isCite ? 1 : 0
  state.link = isLink ? element : enclosing
  noteAnchor(element, name, run.line)
  state.cursors.push({
    context: run,
    finish: () => {
      state.linkDepth -= isLink ? 1 : 0
      state.citeDepth -= isCite ? 1 : 0
      state.link = enclosing
    },
    next: firstChildOf(element),
    previous: null,
  })
}

// An image that is content: a block of its own, whose text is what the page says about it. The
// caption and the alt text often say different things (what it means, and what it shows), so both
// are kept when they differ.
const pushImage = (
  state: WalkState,
  image: HTMLImageElement,
  target: Element,
  caption: string
): void => {
  const described = [...new Set([caption, normalizeText(image.alt)])].filter((part) =>
    VISIBLE.test(part)
  )
  const text = described.length === 0 ? NO_DESCRIPTION : described.join(" — ")
  state.drafts.push({
    anchor: target,
    anchors: [],
    chars: text.length,
    cited: false,
    fallback: undefined,
    image: { element: image, identity: imageIdentity(image), src: imageSource(image) },
    kind: "image",
    level: 0,
    linkChars: 0,
    linkOnly: false,
    target,
    text,
  })
}

// True when the figure is one picture and, at most, its caption: nothing else in it has text.
// A figure with several images, or with its caption in some other element, is walked like any
// container, so each image and every piece of text still comes out.
const isPictureFigure = (figure: Element): boolean => {
  if (queryAll(figure, "img").length !== 1 || query(figure, "figure") !== null) {
    return false
  }
  for (let node = firstChildOf(figure); node !== null; node = nextSiblingOf(node)) {
    const name = node instanceof Element ? localNameOf(node) : ""
    const isAllowed = name === "figcaption" || name === "noscript" || name === "script"
    if (!isAllowed && VISIBLE.test(textContentOf(node) ?? "")) {
      return false
    }
  }
  return true
}

// A figure that is a picture with its caption is one image block. Returns whether it was one.
const visitPictureFigure = (figure: Element, state: WalkState): boolean => {
  const caption = query(figure, "figcaption")
  const image = isPictureFigure(figure) ? query(figure, "img") : null
  if (
    !(image instanceof HTMLImageElement) ||
    imageUse(image, caption !== null, state.rules) !== "content"
  ) {
    return false
  }
  const sink = emptySink()
  if (caption !== null && !isExcludedInline(caption, state.rules)) {
    collectText(caption, { mode: "prose", rules: state.rules, sink, standIns: false }, false)
  }
  pushImage(state, image, figure, normalizeText(sink.parts.join("")))
  return true
}

// What an image met in running text becomes: a block of its own when it is content, part of an
// image-only paragraph read as its alt text when it is a small picture of words (a title drawn as
// a GIF), and nothing otherwise.
const visitImage = (image: HTMLImageElement, run: Run, state: WalkState): void => {
  const use = imageUse(image, false, state.rules)
  if (use === "content") {
    // A picture stands between the text before it and the text after it.
    flushRun(run, state)
    pushImage(state, image, image, "")
  } else if (use === "label" && state.linkDepth === 0 && VISIBLE.test(image.alt)) {
    // After <br><br> the image starts a new paragraph, so the previous one is complete.
    if (run.breaks >= 2) {
      flushRun(run, state)
    }
    run.images.push(image)
  }
}

// Inline elements are flattened into the surrounding run, so <font>a<br><br>b</font> still splits
// into two paragraphs; any block element ends the current run. Returns the element when its text
// joined the run, for the next sibling to compare itself with (see `isSetApart`).
const walkChild = (
  node: Element,
  run: Run,
  state: WalkState,
  previous: Element | null
): Element | null => {
  const role = elementRole(node)
  if (role === "skip") {
    if (node instanceof HTMLImageElement) {
      visitImage(node, run, state)
    }
    return null
  }
  if (role === "break") {
    if (!isExcludedInline(node, state.rules)) {
      run.breaks += 1
    }
    return null
  }
  if (role === "inline") {
    if (isExcludedInline(node, state.rules)) {
      return null
    }
    if (previous !== null && run.line.parts.length > 0 && isSetApart(previous, node)) {
      run.line.parts.push(" ")
    }
    walkInline(node, run, state)
    return node
  }
  run.besideCode ||= role === "code"
  flushRun(run, state)
  run.besideCode = role === "code"
  const verdict = blockVerdict(node, state.rules)
  if (verdict === "box" || verdict === "boxless") {
    visitBlock(node, run.kind, state, verdict === "boxless")
  } else if (verdict !== "hidden") {
    state.skipped.push({ at: state.drafts.length, element: node, reason: verdict })
  }
  return null
}

const visitContainer = (
  container: Element,
  kind: TextKind,
  state: WalkState,
  boxless: boolean
): void => {
  const before = state.drafts.length
  const run = openRun(container, kind)
  state.cursors.push({
    context: run,
    finish: () => {
      flushRun(run, state)
      // A container whose whole content became one block scrolls to the container itself.
      const only = state.drafts[before]
      if (!boxless && state.drafts.length === before + 1 && only?.anchor === container) {
        only.fallback = only.target
        only.target = container
      }
    },
    next: firstChildOf(container),
    previous: null,
  })
}

// What a closed <details> shows is its summary. The rest is in the DOM but not on the page, and
// loose text there has no element of its own to fail a rendering check.
const visitClosedDetails = (details: Element, kind: TextKind, state: WalkState): void => {
  const summary = query(details, ":scope > summary")
  if (summary === null) {
    return
  }
  const verdict = blockVerdict(summary, state.rules)
  if (verdict === "box" || verdict === "boxless") {
    visitContainer(summary, kind, state, verdict === "boxless")
  }
}

const visitBlock = (element: Element, kind: TextKind, state: WalkState, boxless: boolean): void => {
  const role = elementRole(element)
  if (role === "heading") {
    emitLeaf(state, element, "heading", headingLevel(element), boxless)
  } else if (role === "code") {
    emitLeaf(state, element, "code", 0, boxless)
  } else if (element instanceof HTMLTableElement && isDataTable(element)) {
    emitTable(state, element, boxless)
  } else if (localNameOf(element) === "details" && !hasAttribute(element, "open")) {
    visitClosedDetails(element, kind, state)
  } else if (localNameOf(element) !== "figure" || !visitPictureFigure(element, state)) {
    visitContainer(element, containerKind(element, kind), state, boxless)
  }
}

/**
 * Walks `root` under `rules` and returns every block of rendered, non-chrome text in document
 * order, with the regions the rules left out.
 */
export const walkDrafts = (root: Element, rules: Rules): Walk => {
  const state: WalkState = {
    citeDepth: 0,
    link: undefined,
    cursors: [],
    drafts: [],
    linkDepth: 0,
    rules,
    skipped: [],
  }
  visitContainer(root, "text", state, false)
  visitChildren(
    state.cursors,
    (node, run) => addText(run, node, state),
    (node, run, previous) => walkChild(node, run, state, previous)
  )
  return { drafts: state.drafts, skipped: state.skipped }
}
