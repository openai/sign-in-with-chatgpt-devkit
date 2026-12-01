/** The panel's color scheme preference. */
export type Theme = "system" | "light" | "dark"

/** The theme to apply, from what was saved, defaulting to system. */
export const themeOf = (saved: string | null | undefined): Theme =>
  saved === "light" || saved === "dark" ? saved : "system"

/** The panel's type size when the reader has set none, in pixels. */
export const DEFAULT_FONT_SIZE = 17

/**
 * The sizes the reader can choose, in pixels. Below 14 the panel's small text (14/16 of the body)
 * would fall under 12 px.
 */
export const FONT_SIZE_RANGE = { max: 28, min: 14 } as const

/** The size to show, from what was saved: a whole number of pixels in range, or the default. */
export const fontSizeOf = (saved: string | null | undefined): number => {
  const size = Number(saved)
  const usable =
    saved !== null &&
    saved !== undefined &&
    Number.isInteger(size) &&
    size >= FONT_SIZE_RANGE.min &&
    size <= FONT_SIZE_RANGE.max
  return usable ? size : DEFAULT_FONT_SIZE
}

// Characters that have no business in a list of font names and could end a declaration or open a
// block if the value were ever pasted into a stylesheet.
const UNSAFE = /[;{}<>\\@]/gu

/**
 * A font family list the reader typed, trimmed and stripped of characters a `font-family` value
 * never needs, or null for the default. The browser still decides whether the rest is valid: the
 * caller sets it through the CSSOM, which ignores a value it cannot parse.
 */
export const fontFamilyOf = (saved: string | null | undefined): string | null => {
  const cleaned = (saved ?? "").replaceAll(UNSAFE, "").trim()
  return cleaned === "" ? null : cleaned
}
