/** What a block of page content is, as far as the outline cares. */
export type BlockKind = "heading" | "text" | "list-item" | "quote" | "code" | "table" | "image"

/** A link found inside a block: its visible text and where it goes. */
export type BlockLink = {
  readonly text: string
  /** Absolute http(s) URL. */
  readonly href: string
}

/**
 * One block of a page's main content, in document order.
 *
 * `index` is 1-based and contiguous. It is the only id the model ever sees, and the content script
 * maps it back to the element to scroll to, so it must be stable for the lifetime of one extraction.
 */
export type Block = {
  readonly index: number
  readonly kind: BlockKind
  /** Heading level 1–6, or 0 when `kind` is not "heading". */
  readonly level: number
  /**
   * Visible text, never empty. Whitespace is collapsed to single spaces, except in "code" blocks,
   * which keep their line breaks and indentation. An "image" block's text is its alt text, its
   * caption, or both, and "(image)" when it has neither.
   */
  readonly text: string
  /**
   * Where the image is: an absolute http(s) URL, or a `data:` URL when the page holds the image
   * inline. Only "image" blocks have it, and not all of them: an image with no usable URL (a
   * `blob:` URL, a page saved without its images) has none, and is then known by its text alone.
   * The caller attaches the image to the model request; the model never sees the URL.
   */
  readonly src?: string
  /**
   * The links inside a block that is not an image, in document order: at most a handful, each an
   * absolute http(s) URL, each URL once. Absent when the block has none. An explore request offers them to the model as the
   * page's own leads.
   */
  readonly links?: readonly BlockLink[]
}
