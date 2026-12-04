/**
 * Briefly highlights blocks with the CSS Custom Highlight API. Highlights paint over text without
 * touching the page's elements or layout. The highlight registry and the adopted stylesheet list
 * belong to the document, though, so the page's own scripts can see, restyle or remove both.
 */
import { firstChildOf, sheetsOf } from "./dom"
import type { ScrollTarget } from "./walk"

const HIGHLIGHT_NAME = "semantic-explorer"
// The first block of the range, where reading starts, is marked more strongly than the rest.
const LEAD_NAME = "semantic-explorer-lead"
const HIGHLIGHT_MS = 1600

// The panel's accent as a wash: enough to find the place, not enough to read as a marker pen.
const ACCENT = "154 91 63"
const RANGE_ALPHA = 0.13
const LEAD_ALPHA = 0.28

// A highlight cannot be transitioned, so it fades in steps: the share of its strength left at
// each moment after it appears, ending when it is removed at HIGHLIGHT_MS.
const FADE: readonly (readonly [afterMs: number, strength: number])[] = [
  [1150, 0.7],
  [1300, 0.45],
  [1450, 0.2],
]

/**
 * The most blocks one highlight covers. A range can span the whole page, but the reader sees the
 * screenful where it starts, and a highlight of every block of a huge page costs more than it shows.
 */
export const MAX_HIGHLIGHTED = 200

let sheet: CSSStyleSheet | undefined
let active: Highlight | undefined
let previous: Highlight | undefined
let clearTimer: ReturnType<typeof setTimeout> | undefined
let fadeTimers: ReturnType<typeof setTimeout>[] = []

const rules = (strength: number): string =>
  `::highlight(${HIGHLIGHT_NAME}) { background-color: rgb(${ACCENT} / ${(RANGE_ALPHA * strength).toFixed(3)}); color: inherit; } ` +
  `::highlight(${LEAD_NAME}) { background-color: rgb(${ACCENT} / ${(LEAD_ALPHA * strength).toFixed(3)}); color: inherit; }`

// A constructed stylesheet is adopted rather than a <style> element inserted, so nothing appears in
// the page's DOM and strict style-src policies have no inline element to block.
const createSheet = (): CSSStyleSheet => {
  const created = new CSSStyleSheet()
  created.replaceSync(rules(1))
  return created
}

// Checked on every use: a page that assigns `document.adoptedStyleSheets` drops this sheet from it.
const adoptStyles = (): void => {
  sheet ??= createSheet()
  const sheets = sheetsOf(document)
  if (!sheets.includes(sheet)) {
    sheets.push(sheet)
  }
}

const rangeFor = (target: ScrollTarget): Range => {
  if (target instanceof Range) {
    return target
  }
  const range = new Range()
  // An element without children (an image standing in for a title) is highlighted as a whole.
  if (firstChildOf(target) === null) {
    range.selectNode(target)
  } else {
    range.selectNodeContents(target)
  }
  return range
}

/** Removes the highlight, if one is showing. */
export const clearHighlight = (): void => {
  clearTimeout(clearTimer)
  for (const timer of fadeTimers) {
    clearTimeout(timer)
  }
  fadeTimers = []
  CSS.highlights.delete(LEAD_NAME)
  sheet?.replaceSync(rules(1))
  if (active !== undefined && CSS.highlights.get(HIGHLIGHT_NAME) === active) {
    if (previous === undefined) {
      CSS.highlights.delete(HIGHLIGHT_NAME)
    } else {
      CSS.highlights.set(HIGHLIGHT_NAME, previous)
    }
  }
  const sheets = sheetsOf(document)
  const index = sheet === undefined ? -1 : sheets.indexOf(sheet)
  if (index >= 0) {
    sheets.splice(index, 1)
  }
  active = undefined
  previous = undefined
}

/**
 * Washes the first {@link MAX_HIGHLIGHTED} of `targets` in the panel's accent for a moment, the
 * first of them more strongly, then fades the wash out. Replaces any highlight already showing.
 */
export const flashHighlight = (targets: readonly ScrollTarget[]): void => {
  clearHighlight()
  adoptStyles()
  const highlight = new Highlight()
  for (const target of targets.slice(0, MAX_HIGHLIGHTED)) {
    highlight.add(rangeFor(target))
  }
  previous = CSS.highlights.get(HIGHLIGHT_NAME)
  CSS.highlights.set(HIGHLIGHT_NAME, highlight)
  active = highlight
  const [first] = targets
  if (first !== undefined) {
    const lead = new Highlight(rangeFor(first))
    // Painted over the range's own wash where the two overlap.
    lead.priority = 1
    CSS.highlights.set(LEAD_NAME, lead)
  }
  fadeTimers = FADE.map(([afterMs, strength]) =>
    setTimeout(() => sheet?.replaceSync(rules(strength)), afterMs)
  )
  clearTimer = setTimeout(clearHighlight, HIGHLIGHT_MS)
}
