import type { ExploreBullet } from "@semantic-explorer/outline/explore-parser"

import { childPath, parentPath, parseExplorePath, pointPath } from "./explore-path"
import type { ExplorePath } from "./explore-path"
import { pageTitle } from "./page-title"
import { currentNode } from "./store"
import type { PanelState } from "./store"
import { isSection, isTrail, PAGE, trailURL } from "./tree-ids"
import { webURL } from "./web-link"

// Nested lists step in by two spaces, which Notion, Obsidian and Roam all read as one level.
const INDENT = "  "

// A backtick span, captured, so splitting on it keeps the spans at odd positions. The model marks
// identifiers this way, and the spans are already Markdown, so they're copied as they are and
// nothing inside them is escaped (an escape there would show as a backslash).
const CODE_SPAN = /(?<code>`[^`\n]+`)/u

// What would turn the start of a list item's text into another block: a heading, a quote, a
// nested bullet, a numbered item or a task box.
const BLOCK_START = /^(?:#{1,6}(?:\s|$)|>|[-+*](?:\s|$)|\[[ xX]\]\s)/u
const NUMBERED_START = /^(?<number>\d+)(?<mark>[.)])(?=\s|$)/u

// A backtick with no partner would swallow the rest of the line into code; the panel drops it
// from final text too (`withInlineCode`).
const withoutStrayTick = (text: string): string => {
  if (text.split("`").length % 2 === 1) {
    return text
  }
  const last = text.lastIndexOf("`")
  return `${text.slice(0, last)}${text.slice(last + 1)}`
}

const outsideCode = (text: string, escape: (plain: string) => string): string =>
  text
    .split(CODE_SPAN)
    .map((part, position) => (position % 2 === 1 ? part : escape(part)))
    .join("")

// An HTML tag in model text ("the <main> element") would vanish in Obsidian, which renders HTML.
const escapeTags = (plain: string): string => plain.replaceAll(/<(?=[A-Za-z/!])/gu, String.raw`\<`)

const escapeStart = (text: string): string => {
  if (BLOCK_START.test(text)) {
    return `\\${text}`
  }
  return text.replace(NUMBERED_START, "$<number>\\$<mark>")
}

// Model text on one line: whitespace runs (newlines among them) become one space, so the text
// can't leave its list item.
const oneLine = (text: string): string => withoutStrayTick(text.replaceAll(/\s+/gu, " ").trim())

// Model text inside a line, where only an HTML tag needs escaping.
const inline = (text: string): string => outsideCode(oneLine(text), escapeTags)

/**
 * Model text that starts a list item or a paragraph, as one line of Markdown. Only what would
 * change the document's structure is escaped; emphasis and links the text happens to spell are
 * left alone, and so is everything Roam would show as a stray backslash.
 */
const markdownText = (text: string): string => escapeStart(inline(text))

// A heading is set in bold, which a `*` of its own would end early.
const boldText = (text: string): string =>
  outsideCode(oneLine(text), (plain) => escapeTags(plain).replaceAll("*", String.raw`\*`))

const linkText = (text: string): string =>
  outsideCode(oneLine(text), (plain) => escapeTags(plain.replaceAll(/[[\]]/gu, String.raw`\$&`)))

// Parentheses end a link's destination early; Wikipedia's URLs have them.
const linkURL = (url: string): string => url.replaceAll("(", "%28").replaceAll(")", "%29")

/** `[text](url)` for an http(s) address, else the text alone; "" when both are empty. */
const link = (text: string, url: string): string => {
  const href = webURL(url)
  const label = linkText(text)
  if (href === undefined) {
    return label
  }
  return `[${label === "" ? linkText(href) : label}](${linkURL(href)})`
}

const item = (depth: number, text: string): string => `${INDENT.repeat(depth)}- ${text}`

const bulletText = (bullet: ExploreBullet): string => {
  const own = markdownText(bullet.text)
  // The source is shown, and so copied, only when it is a web address.
  const { link: source } = bullet
  const linked =
    source === undefined || webURL(source.url) === undefined ? "" : link(source.title, source.url)
  return [own, linked].filter((part) => part !== "").join(" ")
}

// The bullets explored from `path` that are loaded, open or not, each with what was explored
// from it in turn. A search that failed or was stopped keeps the bullets it had.
const bulletLines = (state: PanelState, path: ExplorePath, depth: number): string[] =>
  (state.explore.get(path)?.bullets ?? []).flatMap((bullet, index) => {
    const text = bulletText(bullet)
    return text === ""
      ? []
      : [item(depth, text), ...bulletLines(state, childPath(path, index), depth + 1)]
  })

// The text a point or explore bullet shows, by its path.
const nodeText = (state: PanelState, path: ExplorePath): string => {
  const parsed = parseExplorePath(path)
  if (parsed === null) {
    return ""
  }
  const parent = parentPath(path)
  if (parent === null) {
    const point = state.compact.get(parsed.start)?.parts[parsed.part]?.[parsed.index]
    return markdownText(point?.text ?? "")
  }
  const bullet = state.explore.get(parent)?.bullets[parsed.bullets.at(-1) ?? -1]
  return bullet === undefined ? "" : bulletText(bullet)
}

const nodeLines = (state: PanelState, path: ExplorePath, depth: number): string[] => {
  const text = nodeText(state, path)
  return text === "" ? [] : [item(depth, text), ...bulletLines(state, path, depth + 1)]
}

// A section's line, and its points if they were fetched. A section whose gist is still to come
// is its heading alone.
const sectionLines = (state: PanelState, start: number, depth: number): string[] => {
  const row = state.outline.rows.get(start)
  if (row === undefined) {
    return []
  }
  const heading = boldText(row.heading)
  const gist = inline(row.gist)
  const own =
    heading === "" ? markdownText(row.gist) : `**${heading}**${gist === "" ? "" : `: ${gist}`}`
  if (own === "") {
    return []
  }
  const points = (state.compact.get(start)?.parts ?? []).flatMap((part, partIndex) =>
    part.flatMap((_, index) => nodeLines(state, pointPath(start, partIndex, index), depth + 1))
  )
  return [item(depth, own), ...points]
}

// A page as a document: its title as the heading, linked to the page, then its gist as a
// paragraph, then whatever list follows.
const pageDocument = (
  title: string,
  url: string,
  gist: string | null,
  list: readonly string[]
): string => {
  const shown = pageTitle(title)
  const heading = `# ${link(shown === "" ? url : shown, url)}`
  return [heading, markdownText(gist ?? ""), list.join("\n")]
    .filter((block) => block !== "")
    .join("\n\n")
}

const currentPage = (state: PanelState): string => {
  const node = currentNode(state)
  const title = node?.title ?? (state.page.state === "extracted" ? state.page.title : "")
  const sections = state.outline.keys.flatMap((start) => sectionLines(state, start, 0))
  return pageDocument(title, state.currentURL ?? "", node?.gist ?? null, sections)
}

const trailPage = (state: PanelState, url: string): string => {
  const node = state.trail.find((candidate) => candidate.url === url)
  return node === undefined ? "" : pageDocument(node.title, url, node.gist, [])
}

/**
 * Whether copying `id` needs to fetch unloaded outline sections or section points first in order
 * to cover the original article (never triggers web search).
 */
export const needsCopyExpansion = (state: PanelState, id: string): boolean => {
  if (id === PAGE) {
    if (state.page.state !== "extracted") {
      return false
    }
    if (state.run.state === "none" || state.run.state === "outlining") {
      return true
    }
    return state.outline.keys.some((start) => state.compact.get(start)?.status !== "ready")
  }
  if (isSection(id)) {
    const start = Number(id)
    return state.outline.rows.has(start) && state.compact.get(start)?.status !== "ready"
  }
  return false
}

/**
 * The tree node `id` and everything under it that is loaded, open on screen or not, as Markdown.
 * Placeholders, pending searches and error rows aren't content and are left out; nothing is
 * fetched. A page is a document (`# [Title](url)`, its gist, its sections as a list); any other
 * node is a list item at the top level, with its children nested two spaces per level.
 */
export const markdownOf = (state: PanelState, id: string): string => {
  if (id === PAGE) {
    return currentPage(state)
  }
  if (isTrail(id)) {
    return trailPage(state, trailURL(id))
  }
  const lines = isSection(id) ? sectionLines(state, Number(id), 0) : nodeLines(state, id, 0)
  return lines.join("\n")
}
