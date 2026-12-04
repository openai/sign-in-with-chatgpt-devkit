// What sites put between a page's own title and their name: `Features | Vite`, `Essay — Site`.
const SITE_SEPARATOR = / (?:\||—|–|-) /u

/**
 * A page's title as the panel shows it: without the site's name after it. The part before the
 * first separator is the page's own in the usual order; a title with no such part, or with
 * nothing before the separator, is shown whole.
 */
export const pageTitle = (title: string): string => {
  const own = title.split(SITE_SEPARATOR)[0]?.trim() ?? ""

  return own === "" ? title.trim() : own
}
