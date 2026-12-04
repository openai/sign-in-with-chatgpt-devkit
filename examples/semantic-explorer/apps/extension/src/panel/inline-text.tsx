import type { ReactNode } from "react"

// A span between backticks on one line. Nothing else of Markdown is read.
const CODE_SPAN = /`(?<code>[^`\n]+)`/u

// A backtick with no partner never reaches the screen. While the text is still arriving, the
// span it opens is held back until it closes; in text that is final, the stray mark is dropped.
const withoutOpenSpan = (text: string, arriving: boolean): string => {
  const last = text.lastIndexOf("`")
  const paired = text.split("`").length % 2 === 1
  if (paired) {
    return text
  }
  return arriving ? text.slice(0, last) : `${text.slice(0, last)}${text.slice(last + 1)}`
}

/**
 * Text the model wrote, with its backtick spans shown as inline code and the backticks dropped.
 * The model marks identifiers that way on documentation pages, and shown raw the marks read as
 * noise. `arriving` says the text is still being written.
 */
export const withInlineCode = (text: string, arriving = false): ReactNode => {
  if (!text.includes("`")) {
    return text
  }
  // Splitting on a pattern with one group alternates plain text and the group's matches.
  return withoutOpenSpan(text, arriving)
    .split(CODE_SPAN)
    .map((part, position) =>
      position % 2 === 1 ? <code key={`${position}:${part}`}>{part}</code> : part
    )
}
