/**
 * Hides the original content of one outline section, and shows or restores it again. Nothing is
 * removed: elements get an attribute that the inline stylesheet hides, and loose text, which has no
 * element of its own, is moved into a wrapper element that is taken apart on restore.
 */
import {
  attributeOf,
  childNodesOf,
  contains,
  detach,
  firstChildOf,
  insertBefore,
  localNameOf,
  nextSiblingOf,
  parentElementOf,
  parentNodeOf,
  previousSiblingOf,
  query,
  removeAttribute,
  setAttribute,
  textContentOf,
} from "./dom"
import type { ScrollTarget } from "./walk"

/** On every original node inline view hides: "" hidden, "shown" revealed, "lead" always hidden. */
export const HIDDEN_ATTRIBUTE = "data-osz-inline-hidden"
/** The element loose text is wrapped in to be hidden. */
export const WRAP_TAG = "osz-text"

/** What one section hid. */
export type Hidden = {
  /** The outermost hidden elements and wrappers, in document order. */
  readonly tops: readonly Element[]
  /** The wrappers among `tops`, each around exactly one text node of the page. */
  readonly wraps: readonly Element[]
  /** The node the section's injected heading goes in front of. */
  readonly anchor: Node
  /** The node its gist and points go in front of; `anchor` when they follow the heading. */
  readonly body: Node
  /** The value the page itself had put in our attribute on a hidden element, to put back. */
  readonly previous: ReadonlyMap<Element, string>
}

const NON_SPACE = /\S/u
// Parents whose children must be rows, items or cells: a heading or paragraph placed in one would
// render out of place and take on the list's or table's styling.
const STRUCTURAL = new Set([
  "colgroup",
  "dl",
  "menu",
  "ol",
  "optgroup",
  "select",
  "table",
  "tbody",
  "tfoot",
  "thead",
  "tr",
  "ul",
])
const MEDIA = "img, picture, video, audio, svg, canvas, iframe, object, embed, hr, input"

// Nothing a reader sees: a comment, whitespace, or an empty element such as `<a name="top"></a>`.
const isIgnorable = (node: Node): boolean => {
  if (node instanceof Comment) {
    return true
  }
  if (node instanceof Element) {
    return !NON_SPACE.test(textContentOf(node) ?? "") && query(node, MEDIA) === null
  }
  return !NON_SPACE.test(textContentOf(node) ?? "")
}

const onlyIgnorable = (from: Node | null, step: (node: Node) => Node | null): boolean => {
  for (let node = from; node !== null; node = step(node)) {
    if (!isIgnorable(node)) {
      return false
    }
  }
  return true
}

export const startNodeOf = (target: ScrollTarget): Node => {
  if (target instanceof Element) {
    return target
  }
  const container = target.startContainer
  return container instanceof CharacterData
    ? container
    : (childNodesOf(container)[target.startOffset] ?? container)
}

const endNodeOf = (target: ScrollTarget): Node => {
  if (target instanceof Element) {
    return target
  }
  const container = target.endContainer
  return container instanceof CharacterData
    ? container
    : (childNodesOf(container)[target.endOffset - 1] ?? container)
}

const isRootLevel = (element: Element): boolean => {
  const name = localNameOf(element)
  return name === "body" || name === "html"
}

// Widens `node` to its parent while the parent holds nothing else before it (or after it, for the
// end), so the wrapper of a heading goes with the heading. Never past an element holding the
// section's `other` end, which keeps the section's nodes inside its own common ancestor, and never
// past one holding a block of another section.
const widen = (
  node: Node,
  other: Node,
  outside: readonly Node[],
  step: (node: Node) => Node | null
): Node => {
  let widest = node
  for (;;) {
    const parent = parentElementOf(widest)
    if (
      parent === null ||
      isRootLevel(parent) ||
      (contains(parent, other) && !contains(widest, other)) ||
      outside.some((block) => contains(parent, block)) ||
      !onlyIgnorable(step(widest), step)
    ) {
      return widest
    }
    widest = parent
  }
}

const nextOutside = (node: Node): Node | null => {
  let current: Node | null = node
  while (current !== null && nextSiblingOf(current) === null) {
    current = parentNodeOf(current)
  }
  return current === null ? null : nextSiblingOf(current)
}

/** The outermost nodes from `first` to `last`, inclusive, in document order. */
const topsBetween = (first: Node, last: Node): Node[] => {
  const tops: Node[] = []
  let node: Node | null = first
  while (node !== null) {
    if (node !== last && contains(node, last)) {
      node = firstChildOf(node)
    } else {
      tops.push(node)
      node = node === last ? null : nextOutside(node)
    }
  }
  return tops
}

const wrap = (text: Node): Element | undefined => {
  const parent = parentNodeOf(text)
  if (parent === null) {
    return undefined
  }
  // Off the prototype, like every document read: a page element can shadow it by name.
  const createElement: (this: Document, tagName: string) => HTMLElement =
    Document.prototype.createElement
  const wrapper = createElement.call(document, WRAP_TAG)
  insertBefore(parent, wrapper, text)
  insertBefore(wrapper, text, null)
  return wrapper
}

const hoisted = (anchor: Node): Node => {
  let node = anchor
  for (
    let parent = parentElementOf(node);
    parent !== null && STRUCTURAL.has(localNameOf(parent));
    parent = parentElementOf(node)
  ) {
    node = parent
  }
  return node
}

/** Where a section's blocks are, and which of them is its own heading. */
export type Span = {
  /** The scroll targets of the section's blocks, in order. */
  readonly blocks: readonly ScrollTarget[]
  /** The section's heading element, when its first block is one. */
  readonly lead: Element | undefined
  /** Which of `blocks` the gist and points go in front of: the section's first real paragraph. */
  readonly body: number
  /** The blocks just before and just after the section, which belong to its neighbours. */
  readonly neighbours: readonly ScrollTarget[]
}

// The outermost node among `tops` that holds `inner`.
const topHolding = (tops: ReadonlySet<Node>, inner: Node): Node | undefined => {
  for (let node: Node | null = inner; node !== null; node = parentNodeOf(node)) {
    if (tops.has(node)) {
      return node
    }
  }
  return undefined
}

// The outermost node among `tops` that holds where `target` starts.
const topOf = (tops: ReadonlySet<Node>, target: ScrollTarget): Node | undefined =>
  topHolding(tops, startNodeOf(target))

// Every one of `nodes` that a block's range runs through: a paragraph of loose text with an
// `<em>` in it is three outer nodes, and all three are the block.
const holdingBlocks = (nodes: readonly Node[], blocks: readonly ScrollTarget[]): Set<Node> => {
  const set = new Set(nodes)
  const holding = new Set<Node>()
  for (const target of blocks) {
    const from = topOf(set, target)
    const to = topHolding(set, endNodeOf(target))
    const first = from === undefined ? -1 : nodes.indexOf(from)
    const last = to === undefined ? first : nodes.indexOf(to)
    for (const node of nodes.slice(Math.max(first, 0), first < 0 ? 0 : last + 1)) {
      holding.add(node)
    }
  }
  return holding
}

// Which of `nodes` to hide: those that hold a block, and what lies between two of those under
// the same parent (an ad or a hatnote between paragraphs). What lies past the last block under a
// parent is the page's furniture around the section (a title bar's language menu), and stays.
const toHide = (nodes: readonly Node[], holding: ReadonlySet<Node>): boolean[] => {
  const bounds = new Map<Node | null, { first: number; last: number }>()
  for (const [position, node] of nodes.entries()) {
    if (holding.has(node)) {
      const parent = parentNodeOf(node)
      bounds.set(parent, { first: bounds.get(parent)?.first ?? position, last: position })
    }
  }
  return nodes.map((node, position) => {
    const bound = bounds.get(parentNodeOf(node))
    const isBetween = bound !== undefined && bound.first < position && position < bound.last
    const isVisible = node instanceof Element || (node instanceof Text && NON_SPACE.test(node.data))
    return isVisible && (holding.has(node) || isBetween)
  })
}

// A wrapped text node's wrapper is what comes first in its place.
const outerOf = (node: Node, wraps: readonly Element[]): Node => {
  const parent = parentNodeOf(node)
  return parent instanceof Element && wraps.includes(parent) ? parent : node
}

/**
 * Hides the section's blocks from the start of the first to the end of the last, with whatever the
 * extraction skipped between them (ads, edit links, unkept images), so it all comes back with
 * "Show source". Content around that stretch stays on the page.
 */
export const hideSpan = (span: Span): Hidden | undefined => {
  const [firstBlock] = span.blocks
  const lastBlock = span.blocks.at(-1)
  if (firstBlock === undefined || lastBlock === undefined) {
    return undefined
  }
  const startNode = startNodeOf(firstBlock)
  const endNode = endNodeOf(lastBlock)
  const outside = span.neighbours.map((target) => startNodeOf(target))
  const first = widen(startNode, endNode, outside, previousSiblingOf)
  const last = widen(endNode, first, outside, nextSiblingOf)
  const nodes = topsBetween(first, last)
  const set = new Set(nodes)
  const holding = holdingBlocks(nodes, span.blocks)
  const bodyTop = span.body > 0 ? topOf(set, span.blocks[span.body] ?? firstBlock) : undefined
  const hide = toHide(nodes, holding)
  const tops: Element[] = []
  const wraps: Element[] = []
  const previous = new Map<Element, string>()
  const anchor = hoisted(first)
  try {
    hideAll({ hide, nodes, previous, span, tops, wraps })
  } catch (error) {
    // Nothing half done stays on the page.
    restoreHidden({ anchor, body: anchor, previous, tops, wraps })
    throw error
  }
  const anchorAfter = hoisted(outerOf(first, wraps))
  const body =
    bodyTop === undefined || bodyTop === first ? anchorAfter : hoisted(outerOf(bodyTop, wraps))
  return { anchor: anchorAfter, body, previous, tops, wraps }
}

// Marks or wraps each of `nodes` that `hide` says to, recording each change as it is made.
/** What `hideAll` reads, and the lists it records each change in as it makes it. */
type Hiding = {
  readonly nodes: readonly Node[]
  readonly hide: readonly boolean[]
  readonly span: Span
  readonly tops: Element[]
  readonly wraps: Element[]
  readonly previous: Map<Element, string>
}

const hideAll = ({ hide, nodes, previous, span, tops, wraps }: Hiding): void => {
  for (const [position, node] of nodes.entries()) {
    const element = node instanceof Element ? node : undefined
    const hidden = hide[position] === true ? (element ?? wrap(node)) : undefined
    if (hidden !== undefined) {
      const isLead =
        tops.length === 0 &&
        span.lead !== undefined &&
        contains(hidden, span.lead) &&
        span.blocks.slice(1).every((target) => !contains(hidden, startNodeOf(target)))
      tops.push(hidden)
      if (element === undefined) {
        wraps.push(hidden)
      }
      const prior = attributeOf(hidden, HIDDEN_ATTRIBUTE)
      if (prior !== null) {
        previous.set(hidden, prior)
      }
      setAttribute(hidden, HIDDEN_ATTRIBUTE, isLead ? "lead" : "")
    }
  }
}

/** Shows the hidden nodes, all but the section's own heading, or hides them again. */
export const revealHidden = (hidden: Hidden, revealed: boolean): void => {
  for (const top of hidden.tops) {
    if (attributeOf(top, HIDDEN_ATTRIBUTE) !== "lead") {
      setAttribute(top, HIDDEN_ATTRIBUTE, revealed ? "shown" : "")
    }
  }
}

/** Puts the page back as it was before {@link hideSpan}: attributes off, wrappers taken apart. */
export const restoreHidden = (hidden: Hidden): void => {
  const wraps = new Set(hidden.wraps)
  for (const top of hidden.tops) {
    const prior = hidden.previous.get(top)
    if (prior !== undefined) {
      setAttribute(top, HIDDEN_ATTRIBUTE, prior)
    } else if (!wraps.has(top)) {
      removeAttribute(top, HIDDEN_ATTRIBUTE)
    }
  }
  // Everything in a wrapper goes back, in order: the page may have split its text or added to it
  // while it was hidden.
  for (const wrapper of hidden.wraps) {
    const parent = parentNodeOf(wrapper)
    if (parent !== null) {
      for (let child = firstChildOf(wrapper); child !== null; child = firstChildOf(wrapper)) {
        insertBefore(parent, child, wrapper)
      }
    }
    detach(wrapper)
  }
}

/**
 * Takes the section's wrappers out of the page for a moment, their text back where it was, and
 * returns a function that wraps it again in the same wrappers. A wrapper is an element, so while
 * it is there it changes what `:first-child` and `> p + p` match in the page's CSS.
 */
export const suspendWraps = (hidden: Hidden): (() => void) => {
  const suspended = hidden.wraps.flatMap((wrapper) => {
    const parent = parentNodeOf(wrapper)
    const children = [...childNodesOf(wrapper)]
    if (parent === null) {
      return []
    }
    for (const child of children) {
      insertBefore(parent, child, wrapper)
    }
    detach(wrapper)
    return [{ children, parent, wrapper }]
  })
  return () => {
    for (const { children, parent, wrapper } of suspended) {
      const [first] = children
      const at = first === undefined ? null : first
      if (at === null || parentNodeOf(at) === parent) {
        insertBefore(parent, wrapper, at)
        for (const child of children) {
          insertBefore(wrapper, child, null)
        }
      }
    }
  }
}

/** A range boundary, held by the nodes next to it rather than by an offset that moves. */
type Pin =
  | { readonly at: "text"; readonly node: Node; readonly offset: number }
  | { readonly at: "before" | "after"; readonly node: Node }
  | { readonly at: "start" | "end"; readonly node: Node }

const pinStart = (container: Node, offset: number): Pin => {
  if (container instanceof CharacterData) {
    return { at: "text", node: container, offset }
  }
  const next = childNodesOf(container)[offset]
  return next === undefined ? { at: "end", node: container } : { at: "before", node: next }
}

const pinEnd = (container: Node, offset: number): Pin => {
  if (container instanceof CharacterData) {
    return { at: "text", node: container, offset }
  }
  const previous = childNodesOf(container)[offset - 1]
  return previous === undefined ? { at: "start", node: container } : { at: "after", node: previous }
}

const place = (range: Range, pin: Pin, edge: "start" | "end"): void => {
  const setAt = (node: Node, offset: number): void => {
    if (edge === "start") {
      range.setStart(node, offset)
    } else {
      range.setEnd(node, offset)
    }
  }
  switch (pin.at) {
    case "text": {
      setAt(pin.node, pin.offset)
      break
    }
    case "before": {
      if (edge === "start") {
        range.setStartBefore(pin.node)
      } else {
        range.setEndBefore(pin.node)
      }
      break
    }
    case "after": {
      if (edge === "start") {
        range.setStartAfter(pin.node)
      } else {
        range.setEndAfter(pin.node)
      }
      break
    }
    case "start": {
      setAt(pin.node, 0)
      break
    }
    case "end": {
      setAt(pin.node, childNodesOf(pin.node).length)
      break
    }
    default: {
      pin satisfies never
    }
  }
}

/**
 * Remembers where each range of `targets` starts and ends by its neighbouring nodes, and returns
 * a function that puts the ranges back there. Live ranges follow offsets, not nodes: moving a text
 * node into a wrapper collapses a range on it, and a node inserted at a range's start offset ends
 * up inside the range.
 */
export const pinRanges = (targets: readonly ScrollTarget[]): (() => void) => {
  const pins = targets.flatMap((target) =>
    target instanceof Range
      ? [
          {
            end: pinEnd(target.endContainer, target.endOffset),
            range: target,
            start: pinStart(target.startContainer, target.startOffset),
          },
        ]
      : []
  )
  return () => {
    for (const { end, range, start } of pins) {
      // A node the page has since removed cannot hold a boundary; the range stays as it is.
      if (parentNodeOf(start.node) !== null && parentNodeOf(end.node) !== null) {
        place(range, start, "start")
        place(range, end, "end")
      }
    }
  }
}
