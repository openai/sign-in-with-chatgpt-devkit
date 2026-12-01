import type { Block } from "./block.ts"

/** How many characters of a block's text reach the model, by what the block is. */
export type LineCaps = {
  /** Headings, paragraphs, list items and quotes. `Infinity` sends them whole. */
  readonly prose: number
  /** Code and table blocks, which the model only needs to recognize, not read. */
  readonly stub: number
}

/** Characters of a code or table block the outline prompt shows: enough to tell what it is. */
export const OUTLINE_STUB_CHARS = 60

/** Characters of a code or table block the compact prompt shows: enough to describe it. */
export const COMPACT_STUB_CHARS = 400

/**
 * An image block whose image goes with an input: the block's index and the image's URL. A
 * renderer returns these in the order the images must be attached, which is the order of the
 * `(image N)` numbers in its text.
 */
export type InputImage = {
  readonly index: number
  readonly src: string
}

/** The lines of a run of blocks, and the images those lines number. */
export type BlockLines = {
  readonly lines: string[]
  readonly images: InputImage[]
}

/** How many images go with one canonical page prefix unless the caller says otherwise. */
export const DEFAULT_OUTLINE_IMAGES = 6

const MARKERS = {
  code: "(code) ",
  heading: "",
  image: "(image) ",
  "list-item": "- ",
  quote: "> ",
  table: "(table) ",
  text: "",
} as const satisfies Record<Block["kind"], string>

// U+0085 (next line) ends a line for a reader but is not whitespace to a JavaScript regex.
const WHITESPACE_RUN = /[\s\u0085]+/gu

// What the renderer itself writes at the start of a line to mark a block's kind.
const LOOKS_MARKED = /^(?:#|[->] |\((?:code|table|image(?: \d+)?)\))/u

const MIN_HEADING_LEVEL = 1
const MAX_HEADING_LEVEL = 6

/** Code and tables are shown as stubs: the model needs to know what they are, not read them. */
export const isStub = (block: Block): boolean => block.kind === "code" || block.kind === "table"

/** The character cap that applies to this block's text. */
export const lineCap = (block: Block, caps: LineCaps): number =>
  isStub(block) ? Math.min(caps.stub, caps.prose) : caps.prose

/**
 * A heading block's level as a whole number from 1 to 6. A block's level comes from the page, and
 * a level that is missing, fractional or out of range must not reach code that repeats or
 * compares by it.
 */
export const headingLevel = (block: Block): number => {
  const level = Math.trunc(block.level)

  return level >= MIN_HEADING_LEVEL ? Math.min(level, MAX_HEADING_LEVEL) : MIN_HEADING_LEVEL
}

/** Collapses source or model text to one physical line in a prompt. */
export const singleLine = (text: string): string => text.replaceAll(WHITESPACE_RUN, " ").trim()

/**
 * A block's text as it goes on one line: every run of whitespace, line breaks of every kind
 * included, becomes one space. Code blocks keep their line breaks for the Original level, and no
 * kind is trusted to arrive without any, because a line break here would split the `[index] text`
 * line the model reads and let page text pose as another block.
 */
export const lineText = (block: Block): string => singleLine(block.text)

/** Cuts text to its first `maxChars` characters and, when that cut anything, adds an ellipsis. */
export const truncate = (text: string, maxChars: number): string => {
  if (text.length <= maxChars) {
    return text
  }

  // A cut between the two halves of a surrogate pair would leave half a character behind.
  const splitsPair = (text.codePointAt(maxChars - 1) ?? 0) > 0xff_ff
  const cut = splitsPair ? maxChars - 1 : maxChars

  return `${text.slice(0, Math.max(cut, 0)).trimEnd()}…`
}

/**
 * Renders one block as the line the model reads: `[index] text`.
 *
 * Headings carry one `#` per level so the model can see and reuse the page's own structure; list
 * items, quotes, code and tables carry a short marker, and only they do: block text can neither
 * break the line nor start with a marker of its own. The index is the block's global index, so a
 * line reads the same whether the whole page or one window of it is rendered.
 *
 * `imageNumber` is for an image block whose image is attached to the request: the line then reads
 * `(image N)`, and without it `(image)`, which tells the model there is only the text to go on.
 */
export const renderBlockLine = (block: Block, caps: LineCaps, imageNumber?: number): string => {
  const numbered = imageNumber === undefined ? MARKERS[block.kind] : `(image ${imageNumber}) `
  const marker = block.kind === "heading" ? `${"#".repeat(headingLevel(block))} ` : numbered
  const text = truncate(lineText(block), lineCap(block, caps))
  // A plain text block has no marker, so text that opens like one would read as a heading, a list
  // item, a quote or a stub. A backslash keeps the markers something only this function writes.
  const escape = block.kind === "text" && LOOKS_MARKED.test(text) ? "\\" : ""

  return `[${block.index}] ${marker}${escape}${text}`
}

/**
 * Renders a run of blocks as lines and numbers its images. The first `maxImages` image blocks
 * that have a `src` are numbered from 1 in page order and returned, so the caller can attach
 * exactly those images in exactly that order; any further image is rendered by its text alone.
 */
export const renderBlockLines = (
  blocks: readonly Block[],
  caps: LineCaps,
  maxImages: number
): BlockLines => {
  const lines: string[] = []
  const images: InputImage[] = []

  for (const block of blocks) {
    if (block.kind === "image" && block.src !== undefined && images.length < maxImages) {
      images.push({ index: block.index, src: block.src })
      lines.push(renderBlockLine(block, caps, images.length))
    } else {
      lines.push(renderBlockLine(block, caps))
    }
  }

  return { images, lines }
}
