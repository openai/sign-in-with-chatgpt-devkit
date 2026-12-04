import { preferArxivHTML } from "@semantic-explorer/outline/arxiv-url"
import type { KeyboardEvent } from "react"

/**
 * A link the model wrote, as a web address, or undefined when it is not an http(s) one. arXiv
 * paper links are rewritten to their `/html/` page so opening them loads readable HTML.
 */
export const webURL = (url: string): string | undefined => {
  if (!URL.canParse(url)) {
    return undefined
  }
  const parsed = new URL(url)
  return parsed.protocol === "https:" || parsed.protocol === "http:"
    ? preferArxivHTML(parsed.href)
    : undefined
}

/**
 * Enter on a row whose link is not a focus stop of its own (so that Tab leaves the tree in one
 * press) follows the link, in a new tab.
 */
export const followOnEnter =
  (href: string | undefined) =>
  (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === "Enter" && href !== undefined) {
      event.preventDefault()
      window.open(href, "_blank", "noopener,noreferrer")
    }
  }
