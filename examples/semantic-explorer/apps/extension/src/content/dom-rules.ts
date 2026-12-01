import { DESCRIPTION_SOURCES, pickDescription } from "./description"
/**
 * Rules about what an element is to the extractor. Nothing here writes to the DOM, and the only
 * layout-dependent reads are `checkVisibility` and, for the few elements it cannot settle, computed
 * style; both reuse the style and layout the page already has.
 */
import {
  attributeOf,
  checkVisibility,
  closest,
  hasAttribute,
  localNameOf,
  namespaceOf,
  parentElementOf,
  query,
  rootOf,
  textContentOf,
  titleOf,
} from "./dom"

/** How the walker treats an element. */
export type ElementRole = "skip" | "break" | "inline" | "heading" | "code" | "table" | "block"

/** Why a block and its subtree are left out. Only "hidden" and "navigation" are never relaxed. */
export type Exclusion = "hidden" | "navigation" | "backdrop" | "aside" | "landmark" | "words"

/** A block is left out, or kept with a box of its own, or kept without one (`display: contents`). */
export type Verdict = Exclusion | "box" | "boxless"

/**
 * Which exclusion rules a walk applies. Extraction starts with all of them and relaxes them when
 * they leave next to nothing, because a page with the wrong extras beats an empty one.
 */
export type Rules = {
  /** Leave out containers whose class or id names page chrome. */
  readonly words: boolean
  /** Leave out asides, page headers and footers, small forms, dialogs and widget roles. */
  readonly landmarks: boolean
  /** Regions kept although they are an aside, `aria-hidden` or `inert`: they hold most of the text. */
  readonly kept: ReadonlySet<Element>
  /** The page header that holds the page's only h1, which makes it the article's title block. */
  readonly preface: Element | null
}

const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml"
const MATHML_NAMESPACE = "http://www.w3.org/1998/Math/MathML"

const withRole = (role: ElementRole, names: readonly string[]): [string, ElementRole][] =>
  names.map((name) => [name, role])

const ROLES = new Map<string, ElementRole>([
  ...withRole("skip", [
    "audio",
    "button",
    "canvas",
    "datalist",
    "dialog",
    "embed",
    "iframe",
    "img",
    "input",
    "label",
    "map",
    "meter",
    "noscript",
    "object",
    "option",
    "progress",
    "script",
    "select",
    "source",
    "style",
    "template",
    "textarea",
    "track",
    "video",
  ]),
  ...withRole("inline", [
    "a",
    "abbr",
    "acronym",
    "b",
    "bdi",
    "bdo",
    "big",
    "cite",
    "code",
    "data",
    "del",
    "dfn",
    "em",
    "font",
    "i",
    "ins",
    "kbd",
    "mark",
    "nobr",
    "picture",
    "q",
    "rp",
    "rt",
    "ruby",
    "s",
    "samp",
    "small",
    "span",
    "strike",
    "strong",
    "sub",
    "sup",
    "time",
    "tt",
    "u",
    "var",
    "wbr",
  ]),
  ...withRole("block", [
    "address",
    "article",
    "aside",
    "blockquote",
    "body",
    "caption",
    "center",
    "dd",
    "details",
    "dir",
    "div",
    "dl",
    "dt",
    "fieldset",
    "figcaption",
    "figure",
    "footer",
    "form",
    "header",
    "hgroup",
    "hr",
    "legend",
    "li",
    "main",
    "menu",
    "nav",
    "ol",
    "p",
    "search",
    "section",
    "summary",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "tr",
    "ul",
  ]),
  ...withRole("heading", ["h1", "h2", "h3", "h4", "h5", "h6"]),
  ["br", "break"],
  ["pre", "code"],
  ["table", "table"],
])

/** True when the element's computed `display` puts it in a line of text rather than on its own. */
export const flowsInline = (element: Element): boolean => {
  const { display } = getComputedStyle(element)
  return display.startsWith("inline") || display.startsWith("ruby") || display === "contents"
}

/**
 * The walker's role for `element`. Tags the list does not know, custom elements above all, take
 * their role from how the page displays them: a custom element is inline unless styled otherwise,
 * and treating one as a block would cut the paragraph around it in three.
 */
export const elementRole = (element: Element): ElementRole => {
  // SVG shares a few tag names with HTML (a, style), but its root is skipped before any of them.
  const role = ROLES.get(localNameOf(element))
  if (role !== "skip" && attributeOf(element, "role") === "heading") {
    return "heading"
  }
  if (role !== undefined) {
    return role
  }
  const namespace = namespaceOf(element)
  if (namespace !== HTML_NAMESPACE) {
    return namespace === MATHML_NAMESPACE ? "inline" : "skip"
  }
  return flowsInline(element) ? "inline" : "block"
}

/**
 * True when one of two adjacent inline-role elements is laid out as a block (a `display: block`
 * span, a flex item), so the reader sees them apart although no whitespace separates them.
 */
export const isSetApart = (previous: Element, element: Element): boolean =>
  !(flowsInline(previous) && flowsInline(element))

// Words that name page chrome in class and id attributes, after Readability's "unlikely
// candidates", plus MediaWiki's navigation boxes, hatnotes and citation lists (back matter that
// would dominate the outline). They catch chrome on pages without landmarks.
const CHROME_WORDS = new Set([
  "ad",
  "agegate",
  "banner",
  "breadcrumb",
  "bibliography",
  "catlinks",
  "citation",
  "combx",
  "comment",
  "community",
  "consent",
  "cookie",
  "disqus",
  "editsection",
  "footer",
  "gdpr",
  "hatnote",
  "header",
  "legends",
  "menu",
  "navbox",
  "newsletter",
  "noprint",
  "pager",
  "pagination",
  "popup",
  "promo",
  "refbegin",
  "references",
  "reflist",
  "related",
  "remark",
  "replies",
  "rss",
  "share",
  "shoutbox",
  "sidebar",
  "skyscraper",
  "social",
  "sponsor",
  "subscribe",
  "supplemental",
])
// A cheap substring test that nearly every element fails, before the attribute is cut into words.
const MAYBE_CHROME = new RegExp([...CHROME_WORDS].join("|"), "iu")
// Wrappers such as "main-header-content" are not chrome whatever else their name says.
const NEVER_CHROME = /article|body|column|content|main|shadow/iu
// Reference lists are named for what they hold, and no layout word next to the name makes them
// anything else: MediaWiki's is "refbegin refbegin-columns references-column-width".
const BACK_MATTER = new Set(["bibliography", "citation", "refbegin", "references", "reflist"])
// Class and id names join words with punctuation ("site-footer", "post__header") or capitals.
const WORD_BREAK = /[^\p{L}\p{N}]+|(?<=\p{Ll})(?=\p{Lu})/u
const NOT_ALPHANUMERIC = /[^\p{L}\p{N}]+/gu

// Elements that are content by their own tag, whatever a stylesheet hook on them is called. Markdown
// renderers give headings the slug of their text as an id, so a page about cookies or comments has
// `<h2 id="comments">`.
const CONTENT_TAGS = new Set([
  "blockquote",
  "dd",
  "dt",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "li",
  "p",
  "pre",
])
const HEADINGS = "h1, h2, h3, h4, h5, h6"
const HEADING_CHILD =
  ":scope > :is(h1, h2, h3, h4, h5, h6), :scope > :is(header, hgroup) > :is(h1, h2, h3, h4, h5, h6)"

// Inline chrome that sits inside a block's text: edit links, screen-reader-only labels.
const INLINE_CHROME = /editsection|sr-only|screen-reader|visually-?hidden|visuallyhidden/iu

/** Roles that mark widgets and page furniture rather than content. */
const LANDMARK_ROLES = new Set([
  "alert",
  "alertdialog",
  "banner",
  "contentinfo",
  "dialog",
  "doc-bibliography",
  "doc-endnotes",
  "menu",
  "menubar",
  "search",
  "tablist",
  "toolbar",
  "tooltip",
])

/** The chrome words in a class or id attribute, matched as whole words and in the plural. */
/**
 * The members of `words` that a class or id attribute names, matched as whole words and in the
 * plural: "site-footer" and "siteFooters" name "footer", "footnote" does not.
 */
export const wordsNamed = (attribute: string, words: ReadonlySet<string>): string[] =>
  attribute.split(WORD_BREAK).flatMap((part) => {
    const word = part.toLowerCase()
    const singular = word.endsWith("s") ? word.slice(0, -1) : word
    if (words.has(word)) {
      return [word]
    }
    return words.has(singular) ? [singular] : []
  })

const chromeWordsIn = (attribute: string): string[] => wordsNamed(attribute, CHROME_WORDS)

const slugOf = (text: string): string => text.toLowerCase().replaceAll(NOT_ALPHANUMERIC, "")

// Document generators put a section's slug on its wrapper: `<section id="comments"><h2>Comments`.
const isHeadingSlug = (element: Element, id: string): boolean => {
  const heading = query(element, HEADING_CHILD)
  return heading !== null && slugOf(textContentOf(heading) ?? "") === slugOf(id)
}

// Class names describe layout as often as role: VitePress wraps the whole document in
// "VPContent has-sidebar". A wrapper around the main landmark or the page title is never chrome.
const holdsMainContent = (element: Element): boolean =>
  query(element, "main, article, [role=main], h1") !== null

const isNamedChrome = (element: Element, name: string): boolean => {
  if (CONTENT_TAGS.has(name)) {
    return false
  }
  const classes = attributeOf(element, "class") ?? ""
  const id = attributeOf(element, "id") ?? ""
  const marker = `${classes} ${id}`
  // A section that opens with its own heading is a part of the document.
  if (
    !MAYBE_CHROME.test(marker) ||
    (name === "section" && query(element, HEADING_CHILD) !== null)
  ) {
    return false
  }
  const words = [
    ...chromeWordsIn(classes),
    ...(isHeadingSlug(element, id) ? [] : chromeWordsIn(id)),
  ]
  const isExcepted = NEVER_CHROME.test(marker) && !words.some((word) => BACK_MATTER.has(word))
  if (words.length === 0 || isExcepted || holdsMainContent(element)) {
    return false
  }
  // "header" names a section's title block ("section-header", "entry-header") as often as the
  // site's banner, and only the title block has a heading in it.
  return !(words.every((word) => word === "header") && query(element, HEADINGS) !== null)
}

const isOutside = (element: Element, selector: string): boolean => {
  const parent = parentElementOf(element)
  return parent !== null && closest(parent, selector) === null
}

// Per ARIA, header and footer are page chrome only when they are not scoped to sectioning content.
// A header inside main keeps the article title (Wikipedia puts its h1 there), while a footer inside
// main is usually "edit this page" and pager chrome, so footers stay only inside article or section,
// and inside a quotation, where the footer is the attribution.
const isPageHeader = (element: Element): boolean =>
  isOutside(element, "article, aside, main, nav, section, [role=main], [role=article]")
const isPageFooter = (element: Element): boolean =>
  isOutside(element, "article, blockquote, section, [role=article]")

// Comment and search forms are chrome, but some sites (ASP.NET WebForms) wrap the whole page in one
// form, so only small forms with text entry are dropped.
const isSmallForm = (element: Element): boolean =>
  (textContentOf(element)?.length ?? 0) < 2000 &&
  query(element, "textarea, input:not([type=hidden])") !== null

const isLandmark = (element: Element, name: string, role: string, rules: Rules): boolean =>
  name === "search" ||
  (name === "header" && element !== rules.preface && isPageHeader(element)) ||
  (name === "footer" && isPageFooter(element)) ||
  (name === "form" && isSmallForm(element)) ||
  attributeOf(element, "aria-modal") === "true" ||
  LANDMARK_ROLES.has(role)

// Modal libraries mark everything behind an open dialog `aria-hidden` or `inert`.
const isHiddenFromReaders = (element: Element, rules: Rules): boolean =>
  !rules.kept.has(element) &&
  (hasAttribute(element, "inert") || attributeOf(element, "aria-hidden") === "true")

/** Why a rendered element is page chrome under `rules`, if it is. */
const regionExclusion = (element: Element, rules: Rules): Exclusion | undefined => {
  const name = localNameOf(element)
  const role = attributeOf(element, "role") ?? ""
  if (name === "nav" || role === "navigation") {
    return "navigation"
  }
  if (isHiddenFromReaders(element, rules)) {
    return "backdrop"
  }
  if (
    rules.landmarks &&
    !rules.kept.has(element) &&
    (name === "aside" || role === "complementary")
  ) {
    return "aside"
  }
  if (rules.landmarks && isLandmark(element, name, role, rules)) {
    return "landmark"
  }
  return rules.words && isNamedChrome(element, name) ? "words" : undefined
}

// These option names also work in Chrome 120, the oldest supported version.
const VISIBLE: CheckVisibilityOptions = { checkOpacity: true, checkVisibilityCSS: true }

/** Whether an element has a rendered box that CSS visibility and opacity allow the reader to see. */
export const hasVisibleBox = (element: Element): boolean => checkVisibility(element, VISIBLE)

// `checkVisibility` is false for an element without a box of its own. `display: contents` is such
// an element, and it is as rendered as its children are: frameworks wrap whole pages in one.
const isBoxless = (element: Element): boolean => {
  const { display, visibility } = getComputedStyle(element)
  return display === "contents" && visibility !== "hidden"
}

/** Whether a block-level element and its subtree are main content, and if not, why not. */
export const blockVerdict = (element: Element, rules: Rules): Verdict => {
  const boxed = hasVisibleBox(element)
  if (hasAttribute(element, "hidden") || !(boxed || isBoxless(element))) {
    return "hidden"
  }
  const fallback = boxed ? "box" : "boxless"
  return regionExclusion(element, rules) ?? fallback
}

/**
 * True when an inline element inside a block's text should not contribute its text: hidden by
 * attribute, display, visibility or opacity, or named as screen-reader-only chrome.
 */
export const isExcludedInline = (element: Element, rules: Rules): boolean => {
  if (
    hasAttribute(element, "hidden") ||
    INLINE_CHROME.test(`${attributeOf(element, "class") ?? ""} ${attributeOf(element, "id") ?? ""}`)
  ) {
    return true
  }
  if (!(hasVisibleBox(element) || isBoxless(element))) {
    return true
  }
  // An element that is inline only by its display (a custom element) can still be a region.
  return ROLES.has(localNameOf(element)) && !hasAttribute(element, "role")
    ? isHiddenFromReaders(element, rules)
    : regionExclusion(element, rules) !== undefined
}

/**
 * True for tables that hold data rather than lay out the page. Layout tables (old hand-written
 * pages put the whole page in one) are walked like any other container.
 */
export const isDataTable = (table: HTMLTableElement): boolean => {
  const role = attributeOf(table, "role")
  if (role === "presentation" || role === "none") {
    return false
  }
  return (
    table.caption !== null ||
    table.tHead !== null ||
    query(table, ":scope > :is(thead, tbody, tfoot) > tr > th, :scope > tr > th") !== null
  )
}

// A site's name in its banner links home; an article's title does not.
const linksHome = (title: Element): boolean => {
  const link = query(title, "a[href]")
  return (
    link instanceof HTMLAnchorElement &&
    URL.canParse(link.href) &&
    new URL(link.href).pathname === "/"
  )
}

/**
 * The page header that is really the article's title block: it holds the page's only h1, and that
 * h1 is not the site's name. Simple pages and document generators put the title, author and date in
 * a body-level `<header>`, which would otherwise go the way of every site banner.
 */
export const titleHeader = (document: Document): Element | null => {
  const titles = Document.prototype.querySelectorAll.call(document, "h1")
  const [title] = titles
  if (title === undefined || titles.length !== 1 || linksHome(title)) {
    return null
  }
  const header = closest(title, "header")
  return header !== null && isPageHeader(header) ? header : null
}

/** What the page says about itself in its meta tags, or "" when it says nothing of use. */
export const descriptionOf = (document: Document): string => {
  // lib.dom types the root element as always present, but a page can remove it.
  const root: HTMLElement | null = rootOf(document)
  if (root === null) {
    return ""
  }
  const candidates = DESCRIPTION_SOURCES.map((selector) => {
    const meta = query(root, selector)
    return meta === null ? null : attributeOf(meta, "content")
  })
  return pickDescription(candidates, titleOf(document))
}
