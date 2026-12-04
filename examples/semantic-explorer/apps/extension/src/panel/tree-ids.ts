/** The tree id of the current page's node, the root of everything drawn from the page. */
export const PAGE = "page"

const TRAIL = "trail:"

/** The tree id of the trail's page at `url`, other than the current one. */
export const trailId = (url: string): string => `${TRAIL}${url}`

/** Whether `id` is a page of the trail other than the current one. */
export const isTrail = (id: string): boolean => id.startsWith(TRAIL)

/** The URL of a trail page's id. */
export const trailURL = (id: string): string => id.slice(TRAIL.length)

/**
 * Whether `id` is a section's: its start as a string. Every other id is a page's (above) or a
 * point's or explore bullet's path, which always has a slash in it.
 */
export const isSection = (id: string): boolean => /^\d+$/u.test(id)
