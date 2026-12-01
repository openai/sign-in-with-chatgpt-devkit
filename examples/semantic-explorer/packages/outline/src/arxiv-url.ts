// arXiv paper links under `/abs/` or `/pdf/` load either an abstract stub or Chrome's PDF viewer
// (which extensions cannot extract). Rewriting them to `/html/` loads the full HTML paper.
const ARXIV_HOSTS = new Set(["arxiv.org", "www.arxiv.org", "export.arxiv.org"])
const ARXIV_PAPER =
  /^\/(?:abs|pdf)\/(?<id>(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Za-z]{2})?\/\d{7})(?:v\d+)?)(?:\.pdf)?\/?$/u

/**
 * Rewrites an arXiv `/abs/` or `/pdf/` paper link to its `/html/` page, leaving non-arXiv links,
 * existing `/html/` links, and non-paper arXiv pages (search, listings, help) untouched.
 */
export const preferArxivHTML = (raw: string): string => {
  if (!URL.canParse(raw)) {
    return raw
  }
  const url = new URL(raw)
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    !ARXIV_HOSTS.has(url.hostname.toLowerCase())
  ) {
    return raw
  }
  const id = ARXIV_PAPER.exec(url.pathname)?.groups?.id
  if (id === undefined) {
    return raw
  }
  url.protocol = "https:"
  url.hostname = "arxiv.org"
  url.pathname = `/html/${id}`
  return url.href
}
